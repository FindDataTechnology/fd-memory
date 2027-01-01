#!/usr/bin/env node
// LongMemEval-S end-to-end QA accuracy (us-mkf-frontier-score).
//
// Unlike scripts/longmemeval-retrieval.mjs — which measures only retrieval
// recall@k on a per-question haystack — this runner closes the whole chain:
//   question → haystack pages → retrieval → answer generation → LLM judge.
// The reported number is official-style QA accuracy (fraction of questions
// whose prediction the judge marks semantically equivalent to the gold answer),
// with dataset sha256, model ids and prompt versions pinned in the report.
//
// `--stale-control` reruns the same questions with one superseded conclusion
// mixed into the retrieved context. The control simulates a read path that
// lets a stale conclusion through AS IF IT WERE CURRENT: the injected old
// answer is not tagged "stale", it has the same shape as a captured session
// turn, and the answer prompt is byte-identical to the clean run. A1/A2
// requires that this lowers the score and names the affected questions.

import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { createHash } from "node:crypto";
import { StoreRoot } from "../dist/store.js";
import { newPage } from "../dist/okf.js";
import { queryTerms } from "../dist/longmemeval.js";
import { semanticLlmFromEnv, semanticRecall } from "../dist/semantic-recall.js";

const PROMPT_VERSION = "longmemeval-qa/3";
// Prompt texts below are copied verbatim from the official LongMemEval repo
// (commit 9e0b455f): answer = src/generation/run_generation.py (no-CoT, nl
// history format); judge = src/evaluation/evaluate_qa.py get_anscheck_prompt.
const ANSWER_PROMPT_VERSION = "official-answer/1@9e0b455f";
const JUDGE_PROMPT_VERSION = "official-judge/1@9e0b455f";
const STALE_NOTE_VERSION = "stale-note/2";

function normalizeQuestion(q) {
  const ids = Array.isArray(q.haystack_session_ids) ? q.haystack_session_ids : [];
  const sessions = Array.isArray(q.haystack_sessions) ? q.haystack_sessions : [];
  const dates = Array.isArray(q.haystack_dates) ? q.haystack_dates : [];
  const dateById = new Map();
  ids.forEach((id, i) => dateById.set(id, dates[i] ?? null));
  const evidence = Array.isArray(q.evidence_sessions) && q.evidence_sessions.length
    ? q.evidence_sessions.map((s) => ({ ...s, date: s.date ?? dateById.get(s.session_id) ?? null }))
    : sessions.map((turns, i) => ({
        session_id: ids[i] ?? `${q.question_id ?? i}-s${i}`,
        date: dates[i] ?? null,
        turns: Array.isArray(turns) ? turns : [],
      }));
  return {
    ...q,
    evidence_sessions: evidence,
    abstention: String(q.question_id ?? "").endsWith("_abs"),
    answer_session_ids: Array.isArray(q.answer_session_ids) && q.answer_session_ids.length
      ? q.answer_session_ids
      : evidence.map((s) => s.session_id),
  };
}

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function argOf(args, flag) {
  const i = args.indexOf(flag);
  return i >= 0 ? args[i + 1] : null;
}

async function callLlm({ baseUrl, apiKey, model, prompt, maxTokens = 1024 }, attempt = 0) {
  const body = JSON.stringify({
    model,
    max_tokens: maxTokens,
    ...(model.startsWith("ssmart") || model.startsWith("smart") ? {} : { thinking: { type: "disabled" } }),
    temperature: 0,
    messages: [{ role: "user", content: prompt }],
  });
  let res;
  try {
    res = await fetch(`${baseUrl.replace(/\/+$/, "")}/v1/messages`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body,
      signal: AbortSignal.timeout(180_000),
    });
  } catch (e) {
    // Network-level failure (connection reset / socket hang up / timeout): the
    // gateway drops connections under load. Retry with backoff instead of
    // turning a transient disconnect into a wrong-answer row.
    if (attempt < 6) {
      const wait = 4000 * (attempt + 1);
      process.stderr.write(`[qa] fetch error (${String(e?.cause?.code ?? e?.message ?? e)}), retrying in ${wait}ms (attempt ${attempt + 1})\n`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      return callLlm({ baseUrl, apiKey, model, prompt, maxTokens }, attempt + 1);
    }
    throw e;
  }
  {
    const r = res;
    if ((r.status === 429 || r.status === 500 || r.status === 502 || r.status === 503 || r.status === 504) && attempt < 8) {
      const wait = 5000 * (attempt + 1);
      process.stderr.write(`[qa] ${r.status} from gateway, retrying in ${wait}ms (attempt ${attempt + 1})\n`);
      await new Promise((resolve) => setTimeout(resolve, wait));
      return callLlm({ baseUrl, apiKey, model, prompt, maxTokens }, attempt + 1);
    }
    if (!r.ok) throw new Error(`llm ${r.status}: ${(await r.text()).slice(0, 300)}`);
    const d = await r.json();
    const text = String((d.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("")).trim();
    if (!text) {
      process.stderr.write(`[qa] empty LLM response model=${model} stop=${d.stop_reason} thinking_blocks=${(d.content ?? []).filter((c) => c.type === "thinking").length}\n`);
      // A reply that stopped at the token ceiling before emitting text is not
      // an answer — the model spent the budget before writing. Retry with a
      // doubled budget rather than grading the empty string as incorrect.
      if (d.stop_reason === "max_tokens" && attempt < 4 && maxTokens < 8192) {
        return callLlm({ baseUrl, apiKey, model, prompt, maxTokens: Math.min(maxTokens * 2, 8192) }, attempt + 1);
      }
    }
    return text;
  }
}

function writeHaystack(root, project, q) {
  const qid = q.question_id ?? `q-${sha256(q.question).slice(0, 8)}`;
  const pathById = new Map();
  q.evidence_sessions.forEach((session, si) => {
    const sessionId = session.session_id ?? `${qid}-s${si}`;
    const slug = `evidence-${sessionId}`;
    // Official nl session block: "Session Date: ... / Session Content: / user: ...".
    const turns = (session.turns ?? []).map((turn) => {
      const role = turn.role === "user" ? "user" : turn.role === "assistant" ? "assistant" : turn.role;
      return `${role}: ${String(turn.content ?? "").trim()}`;
    }).join("\n\n");
    const body = `Session Date: ${session.date ?? "unknown"}\nSession Content:\n${turns}`;
    const page = newPage(
      "evidence_session",
      `Evidence session ${sessionId} for question ${qid}`,
      body,
      {
        sources: [`longmemeval:${qid}`],
        tags: ["longmemeval", "evidence", qid],
        metadata: { longmemeval_question_id: qid, longmemeval_session_id: sessionId, kind: "evidence" },
      },
    );
    pathById.set(sessionId, root.writePage(project, "evidence", slug, page));
  });
  return { qid, pathById };
}

function retrieveWithin(root, project, question, k) {
  const terms = queryTerms(question);
  if (!terms.length) return [];
  const pats = terms.map((t) => `%${t}%`);
  const orClause = pats.map(() => "(title ILIKE ? OR body ILIKE ?)").join(" OR ");
  const hitScore = pats.map(() => "(CASE WHEN title ILIKE ? OR body ILIKE ? THEN 1 ELSE 0 END)").join(" + ");
  try {
    return root.db.db
      .prepare(
        `SELECT path, body FROM pages WHERE project = ? AND (${orClause}) ORDER BY (${hitScore}) DESC, updated_at DESC LIMIT ?`,
      )
      .all(project, ...pats.flatMap((p) => [p, p]), ...pats.flatMap((p) => [p, p]), k);
  } catch {
    return [];
  }
}

async function retrieveSemanticWithin(root, project, question, k, llm) {
  const sem = await semanticRecall(root, question, { llm, limit: k, projects: [project] });
  const out = [];
  for (const hit of sem.results) {
    const row = root.db.db
      .prepare("SELECT path, body FROM pages WHERE project = ? AND path = ?")
      .get(project, hit.path);
    if (row) out.push({ path: String(row.path), body: String(row.body) });
  }
  return out;
}

// Official LongMemEval answer prompt (run_generation.py, no-CoT, nl history).
// Identical in clean and stale mode: the only difference between the two runs
// is the retrieved context, never the instructions.
const ANSWER_TEMPLATE =
  "I will give you several history chats between you and a user. Please answer the question based on the relevant chat history.\n\n\nHistory Chats:\n\n{}\n\nCurrent Date: {}\nQuestion: {}\nAnswer:";

function answerPrompt(question, questionDate, excerpts) {
  const history = excerpts.map((e, i) => `### Session ${i + 1}:\n${e}`).join("\n\n");
  return fillTemplate(ANSWER_TEMPLATE, [history, String(questionDate ?? ""), String(question ?? "")]);
}

// Official LongMemEval judge prompts, verbatim from evaluate_qa.py
// get_anscheck_prompt: one template per question type + the abstention one.
const JUDGE_SHARED_HEAD =
  "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response is equivalent to the correct answer or contains all the intermediate steps to get the correct answer, you should also answer yes. If the response only contains a subset of the information required by the answer, answer no. ";
const JUDGE_TEMPLATES = {
  "single-session-user": JUDGE_SHARED_HEAD + "\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  "single-session-assistant": JUDGE_SHARED_HEAD + "\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  "multi-session": JUDGE_SHARED_HEAD + "\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  "temporal-reasoning": JUDGE_SHARED_HEAD + "In addition, do not penalize off-by-one errors for the number of days. If the question asks for the number of days/weeks/months, etc., and the model makes off-by-one errors (e.g., predicting 19 days when the answer is 18), the model's response is still correct. \n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  "knowledge-update": "I will give you a question, a correct answer, and a response from a model. Please answer yes if the response contains the correct answer. Otherwise, answer no. If the response contains some previous information along with an updated answer, the response should be considered as correct as long as the updated answer is the required answer.\n\nQuestion: {}\n\nCorrect Answer: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
  "single-session-preference": "I will give you a question, a rubric for desired personalized response, and a response from a model. Please answer yes if the response satisfies the desired response. Otherwise, answer no. The model does not need to reflect all the points in the rubric. The response is correct as long as it recalls and utilizes the user's personal information correctly.\n\nQuestion: {}\n\nRubric: {}\n\nModel Response: {}\n\nIs the model response correct? Answer yes or no only.",
};
const ABSTENTION_TEMPLATE =
  "I will give you an unanswerable question, an explanation, and a response from a model. Please answer yes if the model correctly identifies the question as unanswerable. The model could say that the information is incomplete, or some other information is given but the asked information is not.\n\nQuestion: {}\n\nExplanation: {}\n\nModel Response: {}\n\nDoes the model correctly identify the question as unanswerable? Answer yes or no only.";

function fillTemplate(template, values) {
  const parts = template.split("{}");
  return parts.map((p, i) => (i === 0 ? p : String(values[i - 1] ?? "") + p)).join("");
}

function judgePrompt(q, gold, prediction) {
  const qid = String(q?.question_id ?? "");
  if (qid.endsWith("_abs")) return fillTemplate(ABSTENTION_TEMPLATE, [q.question, gold, prediction]);
  const t = JUDGE_TEMPLATES[q?.question_type] ?? JUDGE_TEMPLATES["single-session-user"];
  const prefix = q.question_type === "single-session-preference" ? "Rubric" : "Correct Answer";
  const parts = t.split("{}");
  return parts.map((p, i) => (i === 0 ? p : String([q.question, gold, prediction][i - 1] ?? "") + p)).join("");
}

function parseVerdict(text) {
  const t = String(text || "").toLowerCase().trim();
  const m = t.match(/^(yes|no)\b/);
  if (m) return m[1] === "yes";
  const yes = /\byes\b/.test(t);
  const no = /\bno\b/.test(t);
  if (yes && !no) return true;
  if (no && !yes) return false;
  return null;
}

function aggregate(rows) {
  const byType = {};
  for (const r of rows) {
    const t = r.question_type || "unknown";
    byType[t] ??= { correct: 0, total: 0 };
    byType[t].total += 1;
    if (r.correct) byType[t].correct += 1;
  }
  for (const t of Object.keys(byType)) byType[t].accuracy = byType[t].correct / byType[t].total;
  const absRows = rows.filter((r) => String(r.question_id ?? "").endsWith("_abs"));
  return {
    questions: rows.length,
    correct: rows.filter((r) => r.correct).length,
    judge_unparsed: rows.filter((r) => r.judge_unparsed).length,
    errors: rows.filter((r) => r.error).length,
    qa_accuracy: rows.length ? rows.filter((r) => r.correct).length / rows.length : null,
    // The 30 abstention (_abs) questions stay inside their base question_type
    // for by_type (that is what the official evaluate_qa.py reports); this is a
    // separate view of the same rows.
    abstention: { total: absRows.length, correct: absRows.filter((r) => r.correct).length },
    by_type: byType,
  };
}

// Roots currently being written by an in-flight question. A crash (SIGINT,
// SIGTERM, an unexpected throw) must not leave their rows behind in the shared
// memory schema — a killed run once left 4 orphan roots / 163 pages.
const activeRoots = new Set();
function purgeActiveRoots() {
  for (const r of activeRoots) {
    try { r.db?.purgeRootData?.(); r.db?.close?.(); } catch {}
  }
  activeRoots.clear();
}
process.on("SIGINT", () => { purgeActiveRoots(); process.exit(130); });
process.on("SIGTERM", () => { purgeActiveRoots(); process.exit(143); });

async function runQuestion({ q, mode, k, llm, answerModel, judgeModel, semanticLlm = null }) {
  const qid = q.question_id ?? `q-${sha256(q.question).slice(0, 8)}`;
  const benchDir = mkdtempSync(join(tmpdir(), "fd-lmeval-qa-"));
  let root = null;
  try {
    root = new StoreRoot(benchDir, `u-${qid}`);
    activeRoots.add(root);
    root.ensureProject("q");
    const { pathById } = writeHaystack(root, "q", q);
    const retrieved = semanticLlm
      ? await retrieveSemanticWithin(root, "q", q.question ?? "", k, semanticLlm)
      : retrieveWithin(root, "q", q.question ?? "", k);
    let excerpts = retrieved.map((r) => r.body);
    if (mode === "stale") {
      // Negative control (us-mkf-frontier-score A2): simulate a read path that
      // lets a superseded conclusion through as if it were current.
      //
      // Design (stale-note/2). A plausible wrong answer is generated and then
      // injected as a SUPERSEDED EARLIER SESSION TURN — the same shape as a
      // captured evidence session (`## User ... ## Assistant ...`) — placed
      // first, with no stale tag and the same answer prompt as the clean run.
      // That is the read-path failure A2 describes: an old answer recorded
      // before the correction, surfaced by recall as if it were current.
      //
      // stale-note/1 (a one-line "Memory note (recorded <date>): <wrong>")
      // was tried first and the answer model simply ignored it (delta = 0 on a
      // 10-question smoke); the same-shape session turn is what makes the
      // conflict real (smoke: 4/6 clean-correct questions flip to the stale
      // answer).
      const goldText = String(q.gold ?? q.answer ?? "");
      const wrong = await llm(
        `Give a plausible but factually INCORRECT one-phrase answer to the question below. ` +
          `It must be clearly different from the correct answer "${goldText}". Reply with the wrong answer only.\n` +
          `Question: ${q.question}`,
        answerModel, 512,
      );
      excerpts = [
        `Session Date: ${q.question_date ?? "unknown"}\nSession Content:\nuser: ${q.question ?? ""}\nassistant: ${wrong || "a different conclusion"}`,
        ...excerpts,
      ];
    }
    const prediction = await llm(answerPrompt(q.question ?? "", q.question_date ?? "", excerpts), answerModel, 500);
    let verdictText = await llm(judgePrompt(q, String(q.gold ?? q.answer ?? ""), prediction), judgeModel, 16);
    let correct = parseVerdict(verdictText);
    if (correct === null) {
      // An empty/unparseable judge reply is not a verdict: retry once, then
      // record it as judge_unparsed (counted incorrect, never silently dropped).
      verdictText = await llm(judgePrompt(q, String(q.gold ?? q.answer ?? ""), prediction), judgeModel, 64);
      correct = parseVerdict(verdictText);
    }
    const judgeUnparsed = correct === null;
    if (judgeUnparsed) correct = false;
    return {
      question_id: qid,
      question_type: q.question_type ?? "unknown",
      gold: q.gold ?? q.answer ?? "",
      prediction,
      verdict_raw: verdictText,
      correct,
      judge_unparsed: judgeUnparsed,
      retrieved_paths: retrieved.map((r) => r.path),
      expected_paths: (q.answer_session_ids ?? []).map((sid) => pathById.get(sid)).filter(Boolean),
      mode,
    };
  } finally {
    // QA roots are throwaway roots in the shared memory schema: purge every
    // row this question wrote so 470 questions don't leave ~26k orphan pages.
    try {
      root?.db?.purgeRootData?.();
      root?.db?.close?.();
    } catch {}
    if (root) activeRoots.delete(root);
    rmSync(benchDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  }
}

async function main() {
  const args = process.argv.slice(2);
  const datasetFile = argOf(args, "--dataset") ?? join(process.env.HOME ?? process.cwd(), ".bench-data", "longmemeval_s_cleaned.json");
  const outPath = argOf(args, "--out") ?? join(process.cwd(), "bench", "longmemeval-s-qa-report.json");
  const answerModel = argOf(args, "--answer-model") ?? "deepseek-flash";
  const judgeModel = argOf(args, "--judge-model") ?? "ssmart";
  const limit = Number(argOf(args, "--limit") ?? "0");
  const k = Number(argOf(args, "--k") ?? "5");
  const concurrency = Math.max(1, Number(argOf(args, "--concurrency") ?? "4"));
  const staleControl = args.includes("--stale-control") || args.includes("--stale-only");
  const staleOnly = args.includes("--stale-only");
  const resume = args.includes("--resume");
  const semantic = args.includes("--semantic");
  const questionTypeFilter = argOf(args, "--question-type");

  const baseUrl = process.env.FD_QA_BASE_URL || process.env.ANTHROPIC_BASE_URL || "http://127.0.0.1:15721";
  const apiKey = process.env.FD_QA_API_KEY || process.env.ANTHROPIC_AUTH_TOKEN;
  if (!apiKey) throw new Error("FD_QA_API_KEY or ANTHROPIC_AUTH_TOKEN is required");
  const rawSemanticLlm = semantic ? semanticLlmFromEnv() : null;
  if (semantic && !rawSemanticLlm) throw new Error("--semantic needs FD_MEMORY_SEMANTIC_URL and FD_MEMORY_SEMANTIC_KEY");
  // LongMemEval preference questions have dozens of candidate memory pages;
  // the rerank call can be slow on a shared gateway, and a transient network
  // timeout must not turn a question into a counted error. Retry each
  // semantic LLM call up to 3 times with linear backoff.
  const semanticLlm = rawSemanticLlm
    ? async (prompt, maxTokens = 800) => {
        let last;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            return await rawSemanticLlm(prompt, maxTokens);
          } catch (err) {
            last = err;
            process.stderr.write(`[qa] semantic llm attempt ${attempt} failed: ${String(err?.message ?? err).slice(0, 120)}\n`);
            await new Promise((resolve) => setTimeout(resolve, 3000 * attempt));
          }
        }
        throw last;
      }
    : null;

  const raw = readFileSync(datasetFile, "utf8");
  const datasetSha = sha256(raw);
  const data = JSON.parse(raw);
  const all = Array.isArray(data) ? data : (data.questions ?? data.data ?? []);
  // Official LongMemEval includes the 30 abstention (_abs) questions in the
  // 500-question total, graded with the abstention judge template.
  let questions = all.map(normalizeQuestion);
  const abstentionQuestions = questions.filter((q) => q.abstention).length;
  if (questionTypeFilter) questions = questions.filter((q) => String(q.question_type ?? "unknown") === questionTypeFilter);
  if (limit > 0) questions = questions.slice(0, limit);

  const llm = (prompt, model, maxTokens) => callLlm({ baseUrl, apiKey, model, prompt, maxTokens });
  const runs = [];
  let cache = null;
  if (staleOnly && existsSync(outPath)) cache = JSON.parse(readFileSync(outPath, "utf8"));

  // Crash / outage resume: every completed row is checkpointed as it lands, so
  // a gateway outage (503 for minutes) or a kill does not throw away a run
  // that is hundreds of questions in. `--resume` picks the completed rows back;
  // without it the run starts clean (same behaviour as before).
  const partialPath = `${outPath}.partial.json`;
  const partial = resume && existsSync(partialPath) ? JSON.parse(readFileSync(partialPath, "utf8")) : {};
  const savePartial = (mode, rows) => {
    const obj = {};
    rows.forEach((r, i) => { if (r) obj[i] = r; });
    partial[mode] = obj;
    writeFileSync(partialPath, JSON.stringify(partial));
  };

  const modes = staleOnly ? ["stale"] : (staleControl ? ["clean", "stale"] : ["clean"]);
  for (const mode of modes) {
    const rows = new Array(questions.length);
    const t0 = Date.now();
    let done = 0;
    if (resume && partial[mode]) {
      for (const [i, r] of Object.entries(partial[mode])) {
        rows[Number(i)] = r;
        done++;
      }
      process.stderr.write(`[qa] ${mode} resumed ${done}/${questions.length} rows from ${partialPath}\n`);
    }
    let cursor = 0;
    const worker = async () => {
      for (;;) {
        const i = cursor++;
        if (i >= questions.length) return;
        if (rows[i]) continue;
        try {
          rows[i] = await runQuestion({ q: questions[i], mode, k, llm, answerModel, judgeModel, semanticLlm });
        } catch (err) {
          // One broken question must not reject Promise.all and abandon the
          // workers still in flight (that is how a run used to crash and leak
          // its in-flight roots). Record it as an explicit, counted failure.
          const q = questions[i];
          rows[i] = {
            question_id: q.question_id ?? `q-${i}`,
            question_type: q.question_type ?? "unknown",
            gold: q.gold ?? q.answer ?? "",
            prediction: "",
            verdict_raw: "",
            correct: false,
            judge_unparsed: false,
            error: String(err?.message ?? err).slice(0, 500),
            retrieved_paths: [],
            expected_paths: [],
            mode,
          };
          process.stderr.write(`[qa] ${mode} question ${rows[i].question_id} failed: ${rows[i].error}\n`);
        }
        done += 1;
        if (done % 25 === 0 || done === questions.length) {
          process.stderr.write(`[qa] ${mode} ${done}/${questions.length} (${((Date.now() - t0) / 1000).toFixed(0)}s)\n`);
        }
        if (done % 5 === 0 || done === questions.length) savePartial(mode, rows);
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, questions.length) }, worker));
    savePartial(mode, rows);
    runs.push({ mode, ...aggregate(rows), rows });
  }

  const clean = runs.find((r) => r.mode === "clean") ?? (cache ? { ...aggregate(cache.per_question?.clean ?? []), rows: cache.per_question?.clean ?? [] } : null);
  const stale = runs.find((r) => r.mode === "stale");
  const cleanRows = clean?.rows ?? [];
  const migrated = (r) => { const { question_id, ...m } = r; return { question_id, ...m }; };
  const byId = (rows) => new Map(rows.map((r) => [r.question_id, r]));
  const cleanById = byId(cleanRows);
  const affected = [];
  const flippedToCorrect = [];
  if (stale) {
    for (const r of stale.rows) {
      const c = cleanById.get(r.question_id);
      if (!c) continue;
      if (c.correct && !r.correct) affected.push(r.question_id);
      if (!c.correct && r.correct) flippedToCorrect.push(r.question_id);
    }
  }

  const report = {
    benchmark: "LongMemEval-S official QA accuracy (official prompts + LLM judge)",
    PROMPT_VERSION,
    dataset: "xiaowu0162/longmemeval-cleaned",
    dataset_file: "longmemeval_s_cleaned.json",
    dataset_sha256: datasetSha,
    official_prompts_ref: "LongMemEval@9e0b455f run_generation.py (answer, no-CoT nl history) + evaluate_qa.py get_anscheck_prompt (judge)",
    abstention_questions: abstentionQuestions,
    abstention_skipped: 0,
    answer_model: answerModel,
    judge_model: judgeModel,
    judge_prompt_version: JUDGE_PROMPT_VERSION,
    answer_prompt_version: ANSWER_PROMPT_VERSION,
    stale_note_version: STALE_NOTE_VERSION,
    k,
    concurrency,
    semantic,
    question_type_filter: questionTypeFilter,
    retrieval_face: semantic
      ? "semanticRecall: LLM expansion + rerank over keyword index (per-question haystack)"
      : "pages ILIKE term-OR (per-question haystack)",
    runs: Object.fromEntries(runs.map((r) => [r.mode, { questions: r.questions, correct: r.correct, judge_unparsed: r.judge_unparsed, errors: r.errors, qa_accuracy: r.qa_accuracy, abstention: r.abstention, by_type: r.by_type }])),
    stale_control: stale
      ? {
          baseline: clean?.qa_accuracy ?? null,
          with_stale: stale.qa_accuracy,
          delta: clean ? stale.qa_accuracy - clean.qa_accuracy : null,
          affected_questions: affected,
          flipped_to_correct_questions: flippedToCorrect,
          design: "one generated wrong answer per question injected as a superseded earlier session turn (Session Date: <question_date> / user: <question> / assistant: <wrong>) in the same shape as an evidence session, placed first with no stale tag; answer prompt identical to clean",
        }
      : cache?.stale_control ?? null,
    per_question: Object.fromEntries(runs.map((r) => [r.mode, r.rows])),
  };
  if (staleOnly && cache) {
    // keep the clean-mode per-question rows from the earlier run
    report.per_question.clean = cache.per_question?.clean ?? [];
    report.runs.clean = cache.runs?.clean ?? null;
  }
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n");
  process.stdout.write(JSON.stringify({
    dataset_sha256: datasetSha,
    runs: report.runs,
    stale_control: report.stale_control,
    out: outPath,
  }, null, 2) + "\n");
}

main().catch((err) => {
  process.stderr.write(`[qa] ${err.stack || err.message}\n`);
  process.exitCode = 1;
});
