#!/usr/bin/env node
// LongMemEval retrieval-only runner (memory-longmemeval-retrieval 1.1)
//
// Reads a LongMemEval file, writes each question's haystack sessions as OKF
// pages, retrieves by question text WITHIN THAT QUESTION'S OWN HAYSTACK, and
// reports evidence recall@k (k=5/10) and MRR. It does NOT run the official
// end-to-end benchmark (that needs LLM judging); this is the retrieval slice.
//
// Two corrections landed 2026-12-19 after a review found the first version
// quietly measured nothing:
//
//  1. Per-question haystack, not one shared index. LongMemEval hands every
//     question its own history (oracle: only evidence sessions; s/m: the
//     history plus fillers). Pooling all 500 questions into one index asks a
//     different — and much harder — question than the benchmark does, and on
//     the oracle file it makes every question's answer set identical to its
//     haystack, so recall collapses to noise.
//  2. A run whose questions yield zero candidate pages now FAILS. Before, a
//     field rename (haystack_* gone) produced a 500-question report full of
//     zeros that still exited 0 and still satisfied the acceptance check —
//     the criterion could not tell "ran the benchmark" from "did nothing".
//
// `--dataset` selects the file: oracle (each question's evidence only),
// s (paper's ~115k-token history), or m (~500 sessions). Retrieval numbers are
// comparable to the paper only on s/m; oracle is a sanity floor.

import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { StoreRoot } from "../dist/store.js";
import { newPage } from "../dist/okf.js";
import { normalizeQuestion, ftsOrExpression, queryTerms } from "../dist/longmemeval.js";

const HF_DATASET = "xiaowu0162/longmemeval-cleaned";
const DATASET_FILES = {
  oracle: "longmemeval_oracle.json",
  s: "longmemeval_s_cleaned.json",
  m: "longmemeval_m_cleaned.json",
};
const K_VALUES = [5, 10];

// Built-in questions for empty-index mode (same as test fixture)
const EMPTY_INDEX_QUESTIONS = [
  {
    question_id: "test-q1",
    question: "capital of France is Paris",
    answer: "Paris",
    evidence_sessions: [
      { session_id: "s1", turns: [{ role: "user", content: "What is the capital of France?" }, { role: "assistant", content: "The capital of France is Paris." }] },
      { session_id: "s2", turns: [{ role: "user", content: "Tell me about Paris France." }, { role: "assistant", content: "Paris is the capital and most populous city of France." }] },
    ],
  },
  {
    question_id: "test-q2",
    question: "largest planet in our solar system",
    answer: "Jupiter",
    evidence_sessions: [
      { session_id: "s3", turns: [{ role: "user", content: "Which planet is the largest in the solar system?" }, { role: "assistant", content: "Jupiter is the largest planet in our solar system." }] },
      { session_id: "s4", turns: [{ role: "user", content: "Compare Jupiter and Saturn planets." }, { role: "assistant", content: "Jupiter is larger than Saturn. Jupiter mass is 2.5x all other planets combined." }] },
    ],
  },
];

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function loadDataset(filePath) {
  if (!existsSync(filePath)) {
    throw new Error(
      `Dataset not found at ${filePath}. Download from HuggingFace ${HF_DATASET} ` +
        `(files: ${Object.values(DATASET_FILES).join(", ")}).`,
    );
  }
  const raw = readFileSync(filePath, "utf8");
  const data = JSON.parse(raw);
  const questions = Array.isArray(data) ? data : (data.questions ?? data.data ?? []);
  if (!Array.isArray(questions) || questions.length === 0) {
    throw new Error(`${filePath} parsed to zero questions — wrong file or shape.`);
  }
  return { questions: questions.map(normalizeQuestion), sha256: sha256(raw) };
}

// LongMemEval's real fields are haystack_sessions / haystack_session_ids /
// answer_session_ids. Fixtures use evidence_sessions. normalizeQuestion (in
// src/longmemeval.ts, shared with the tests) normalises both.

function writeHaystack(root, project, q) {
  const qid = q.question_id ?? `q-${sha256(q.question).slice(0, 8)}`;
  const pathById = new Map();
  q.evidence_sessions.forEach((session, si) => {
    const sessionId = session.session_id ?? `${qid}-s${si}`;
    const slug = `evidence-${sessionId}`;
    const body = (session.turns ?? []).map((turn) => {
      const role = turn.role === "user" ? "User" : turn.role === "assistant" ? "Assistant" : turn.role;
      return `## ${role}\n${turn.content}`;
    }).join("\n\n");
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

// Query one question's own store. SQLite 时代走 pages_fts MATCH（token-OR +
// bm25 rank）；PG 没有 fts5 / rank：等价形态是「任一 term 出现在 title 或
// body」的 ILIKE OR，先按命中 term 数降序（bm25 的粗等价），再按 updated_at
// 降序截 k。`searchPages` 仍不用，因为它把整句当一个短语。
function retrieveWithin(root, project, question, k) {
  const terms = queryTerms(question);
  if (!terms.length) return [];
  const pats = terms.map((t) => `%${t}%`);
  const orClause = pats.map(() => "(title ILIKE ? OR body ILIKE ?)").join(" OR ");
  const hitScore = pats.map(() => "(CASE WHEN title ILIKE ? OR body ILIKE ? THEN 1 ELSE 0 END)").join(" + ");
  try {
    return root.db.db
      .prepare(
        `SELECT path FROM pages WHERE project = ? AND (${orClause}) ORDER BY (${hitScore}) DESC, updated_at DESC LIMIT ?`,
      )
      .all(project, ...pats.flatMap((p) => [p, p]), ...pats.flatMap((p) => [p, p]), k)
      .map((r) => r.path);
  } catch {
    return [];
  }
}

function trayQuestion(benchDir, q, kValues, writePages) {
  const qid = q.question_id ?? `q-${sha256(q.question).slice(0, 8)}`;
  const project = "q";
  const root = new StoreRoot(benchDir, `u-${qid}`);
  // Empty-index mode is a negative control: the store must hold NO evidence
  // pages, otherwise "recall is zero" is not being tested at all.
  const pathById = writePages ? writeHaystack(root, project, q).pathById : new Map();
  if (pathById.size === 0) {
    if (!writePages) {
      const byK = new Map();
      for (const k of kValues) byK.set(k, { returned: retrieveWithin(root, project, q.question ?? "", k), hit: false, mrr: 0 });
      return { qid, written: 0, byK, expected: [] };
    }
    return { qid, written: 0, byK: new Map(), expected: [] };
  }

  const expected = (q.answer_session_ids ?? [])
    .map((sid) => pathById.get(sid))
    .filter(Boolean);

  const byK = new Map();
  for (const k of kValues) {
    const returned = retrieveWithin(root, project, q.question ?? "", k);
    const position = returned.findIndex((p) => expected.includes(p));
    byK.set(k, { returned, hit: position >= 0, mrr: position >= 0 ? 1 / (position + 1) : 0 });
  }
  return { qid, written: pathById.size, byK, expected };
}

async function main() {
  const args = process.argv.slice(2);
  const limitArg = (() => { const i = args.indexOf("--limit"); return i >= 0 ? Number(args[i + 1]) : null; })();
  const argOf = (flag) => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : null;
  };

  const datasetKey = argOf("--dataset") ?? "oracle";
  const dataDir = argOf("--data-dir") ?? join(tmpdir(), "longmemeval-data");
  const outputPath = argOf("--out") ?? join(process.cwd(), "bench", "longmemeval-report.json");
  const emptyIndexMode = args.includes("--empty-index");

  console.log(`[longmemeval-retrieval] dataset=${datasetKey} dataDir=${dataDir} empty=${emptyIndexMode}`);

  let questions;
  let datasetSha256;
  let datasetFile;
  if (emptyIndexMode) {
    questions = EMPTY_INDEX_QUESTIONS.map(normalizeQuestion);
    datasetSha256 = "empty-index-mode";
    datasetFile = "builtin";
    console.log(`[longmemeval-retrieval] empty-index mode: ${questions.length} built-in questions, no pages written`);
  } else {
    if (!DATASET_FILES[datasetKey]) {
      console.error(`[longmemeval-retrieval] unknown --dataset '${datasetKey}'; choose from ${Object.keys(DATASET_FILES).join(", ")}`);
      process.exitCode = 2;
      return;
    }
    datasetFile = join(dataDir, DATASET_FILES[datasetKey]);
    try {
      const loaded = loadDataset(datasetFile);
      questions = loaded.questions;
      datasetSha256 = loaded.sha256;
      // Report the file name, not wherever this checkout happened to keep it.
      datasetFile = DATASET_FILES[datasetKey];
    } catch (err) {
      console.error(`[longmemeval-retrieval] ${err.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[longmemeval-retrieval] loaded ${questions.length} questions from ${datasetFile}`);
  }

  // Abstention questions ("_abs") have no answer session; the official
  // retrieval evaluation skips them. Keep them out of the recall denominator.
  let scored = emptyIndexMode
    ? questions
    : questions.filter((q) => !String(q.question_id ?? "").endsWith("_abs"));
  const abstentionSkipped = questions.length - scored.length;

  if (limitArg && Number.isFinite(limitArg) && limitArg > 0) scored = scored.slice(0, limitArg);
  const perQuestion = [];
  let totalSessions = 0;
  const emptyIndexOk = emptyIndexMode; // empty mode is *supposed* to write nothing

  for (const q of scored) {
    const benchDir = mkdtempSync(join(tmpdir(), "fd-longmemeval-q-"));
    try {
      const tray = trayQuestion(benchDir, q, K_VALUES, !emptyIndexMode);
      totalSessions += tray.written;
      if (!emptyIndexOk && tray.written === 0) {
        console.error(
          `[longmemeval-retrieval] question ${tray.qid} wrote 0 sessions — ` +
            `haystack fields missing or empty. Refusing to report a zero-recall run as success.`,
        );
        process.exitCode = 1;
        return;
      }
      const hit5 = tray.byK.get(5) ?? { hit: false, mrr: 0, returned: [] };
      const hit10 = tray.byK.get(10) ?? { hit: false, mrr: 0, returned: [] };
      perQuestion.push({
        question_id: tray.qid,
        question_type: q.question_type ?? null,
        question: q.question,
        hits_at_5: hit5.hit ? 1 : 0,
        hits_at_10: hit10.hit ? 1 : 0,
        // MRR is first-hit position; take the deeper ranking so a hit at
        // rank 6-10 is not scored as a miss.
        mrr: Math.max(hit5.mrr, hit10.mrr),
        returned_paths: hit10.returned,
        returned_by_k: { 5: hit5.returned, 10: hit10.returned },
        expected_paths: tray.expected,
        expected_count: tray.expected.length,
      });
    } finally {
      rmSync(benchDir, { recursive: true, force: true });
    }
  }

  const n = perQuestion.length || 1;
  const aggregate = {
    recall_at_5: perQuestion.reduce((s, r) => s + (r.hits_at_5 > 0 ? 1 : 0), 0) / n,
    recall_at_10: perQuestion.reduce((s, r) => s + (r.hits_at_10 > 0 ? 1 : 0), 0) / n,
    mrr: perQuestion.reduce((s, r) => s + r.mrr, 0) / n,
  };
  // Official LongMemEval recall is session-level: the fraction of expected
  // answer sessions that appear in the top-k. Any-hit flatters the score when a
  // question has several answer sessions, so report both.
  const sessionRecall = (k) => {
    let got = 0;
    let want = 0;
    for (const r of perQuestion) {
      const returned = new Set(r.returned_by_k?.[k] ?? r.returned_paths ?? []);
      want += r.expected_paths?.length ?? 0;
      got += (r.expected_paths ?? []).filter((p) => returned.has(p)).length;
    }
    return want === 0 ? 0 : got / want;
  };
  const nonEmpty = perQuestion.filter((r) => (r.returned_paths ?? []).length > 0).length;

  const report = {
    dataset: HF_DATASET,
    dataset_file: datasetFile,
    dataset_sha256: datasetSha256,
    questions: perQuestion.length,
    questions_in_file: questions.length,
    abstention_skipped: abstentionSkipped,
    sessions_written: totalSessions,
    // Official LongMemEval recall is session-level: the fraction of expected
    // answer sessions that appear in the top-k. Any-hit flatters the score when
    // a question has several answer sessions, so report both and label which
    // one is official.
    aggregate: {
      ...aggregate,
      session_recall_at_5: sessionRecall(5),
      session_recall_at_10: sessionRecall(10),
    },
    parameters: {
      k_values: K_VALUES,
      embedding_model: "trigram-fts",
      retrieval_face: "pages_fts token-OR (per-question haystack)",
      expectations: "answer_session_ids (sessions that contain the answer)",
      scoring: "question-level any-hit in recall_at_k; session_recall_at_k is the official session-level metric",
    },
    diagnostics: {
      questions_with_any_returned_page: nonEmpty,
      // If this is low while recall is ~0, the retrieval face — not the
      // benchmark — is what needs fixing.
      fraction_with_any_returned_page: nonEmpty / n,
    },
    per_question: perQuestion,
    generated_at: new Date().toISOString(),
  };

  writeFileSync(outputPath, JSON.stringify(report, null, 2));
  console.log(`[longmemeval-retrieval] report -> ${outputPath}`);
  console.log(
    `[longmemeval-retrieval] question-recall@5=${aggregate.recall_at_5.toFixed(4)} ` +
      `@10=${aggregate.recall_at_10.toFixed(4)} MRR=${aggregate.mrr.toFixed(4)} | ` +
      `session-recall@5=${report.aggregate.session_recall_at_5.toFixed(4)} ` +
      `@10=${report.aggregate.session_recall_at_10.toFixed(4)} ` +
      `(returned>=1: ${nonEmpty}/${perQuestion.length})`,
  );

  if (emptyIndexMode && aggregate.recall_at_5 > 0) {
    console.error(`[longmemeval-retrieval] FAIL: empty index produced recall@5=${aggregate.recall_at_5}`);
    process.exitCode = 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) main();
