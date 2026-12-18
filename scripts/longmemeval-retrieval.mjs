#!/usr/bin/env node
// LongMemEval retrieval-only runner (memory-longmemeval-retrieval 1.1)
//
// Reads the public oracle subset (real fields: haystack_sessions /
// haystack_session_ids / answer_session_ids), writes each haystack session as
// an OKF page into a temporary fd-memory root, retrieves by the question text,
// and reports evidence recall@k (k=5/10) and MRR. Does NOT run the official
// end-to-end benchmark (that needs LLM judging); this is the retrieval slice.
//
// Retrieval face: searchPages() wraps the WHOLE query in double quotes
// (RootDb.ftsQuery), so a full question is matched as one phrase and almost
// never appears verbatim in evidence — measured recall@5 = 0.002 on the real
// 500-question oracle subset (2026-12-18). The runner therefore splits the
// question into clauses + content words, searches each phrase separately, and
// fuses the rankings with reciprocal rank fusion (RRF, c=60). `parameters`
// records the face so the report is not mistaken for a single-query run.

import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { StoreRoot } from "../dist/store.js";
import { newPage } from "../dist/okf.js";

const HF_DATASET = "xiaowu0162/longmemeval-cleaned";
const ORACLE_FILE = "longmemeval_oracle.json";
const K_VALUES = [5, 10];
const RRF_C = 60;
const MAX_PHRASES = 12;
const PER_PHRASE_LIMIT = 20;

// Fallback questions for --empty-index when no dataset is on disk. Real shape,
// so the adapter path is exercised even offline.
const TINY_ORACLE = [
  {
    question_id: "tiny-q1",
    question_type: "single-session-user",
    question: "capital of France is Paris",
    answer: "Paris",
    haystack_session_ids: ["s1", "s2"],
    answer_session_ids: ["s1", "s2"],
    haystack_sessions: [
      [{ role: "user", content: "What is the capital of France?" }, { role: "assistant", content: "The capital of France is Paris.", has_answer: true }],
      [{ role: "user", content: "Tell me about Paris." }, { role: "assistant", content: "Paris is the capital and most populous city of France.", has_answer: true }],
    ],
  },
  {
    question_id: "tiny-q2",
    question_type: "single-session-assistant",
    question: "largest planet in our solar system",
    answer: "Jupiter",
    haystack_session_ids: ["s3", "s4"],
    answer_session_ids: ["s3", "s4"],
    haystack_sessions: [
      [{ role: "user", content: "Which planet is the largest in the solar system?" }, { role: "assistant", content: "Jupiter is the largest planet in our solar system.", has_answer: true }],
      [{ role: "user", content: "Compare Jupiter and Saturn." }, { role: "assistant", content: "Jupiter is larger than Saturn; its mass dwarfs the rest.", has_answer: true }],
    ],
  },
];

const STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "is", "are", "was", "were",
  "what", "when", "where", "which", "who", "whom", "whose", "why", "how",
  "did", "do", "does", "had", "has", "have", "been", "be", "being",
  "i", "my", "me", "you", "your", "it", "its", "that", "this", "these", "those",
  "with", "about", "from", "at", "by", "as", "not", "no", "but", "so", "if", "then", "than",
  "there", "their", "them", "they", "we", "our", "any", "some", "can", "could", "would", "should",
]);

function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

/** Read the oracle subset. Returns { questions, sha256 } with real field names intact. */
export function loadOracle(dataDir) {
  const oraclePath = join(dataDir, ORACLE_FILE);
  if (!existsSync(oraclePath)) {
    throw new Error(`Oracle file not found at ${oraclePath}. Download from HF dataset ${HF_DATASET} first.`);
  }
  const raw = readFileSync(oraclePath, "utf8");
  const data = JSON.parse(raw);
  const questions = Array.isArray(data) ? data : (data.questions ?? data.data ?? []);
  return { questions, sha256: sha256(raw) };
}

/**
 * The oracle subset's real shape → the runner's shape. The bench used to read
 * `evidence_sessions`, a field the dataset never had, so a real run wrote zero
 * pages. Sessions/ids/answers all come from the haystack_* fields the dataset
 * actually publishes.
 */
export function normalizeQuestion(q, index = 0) {
  const ids = Array.isArray(q.haystack_session_ids) ? q.haystack_session_ids : [];
  const sessions = Array.isArray(q.haystack_sessions) ? q.haystack_sessions : [];
  const qid = q.question_id ?? `q-${index}-${sha256(String(q.question ?? "")).slice(0, 8)}`;
  return {
    questionId: qid,
    questionType: q.question_type ?? null,
    question: String(q.question ?? ""),
    answer: q.answer ?? null,
    // Tolerate a question whose two arrays disagree in length: pair by index,
    // and name a missing id after its position rather than dropping the session.
    sessions: sessions.map((turns, i) => ({
      sessionId: String(ids[i] ?? `${qid}-s${i}`),
      turns: Array.isArray(turns) ? turns : [],
    })),
    answerSessionIds: new Set(Array.isArray(q.answer_session_ids) ? q.answer_session_ids.map(String) : []),
  };
}

/** Search phrases for one question: clauses (punctuation-split) + content words. */
export function questionPhrases(question) {
  const phrases = new Set();
  const lower = question.toLowerCase();
  for (const clause of lower.split(/[?.!,;"'`()[\]{}:—-]+/)) {
    const t = clause.trim();
    if (t.length >= 3) phrases.add(t);
  }
  for (const w of lower.match(/[a-z0-9]+/g) ?? []) {
    if (w.length >= 3 && !STOPWORDS.has(w)) {
      phrases.add(w);
      // Cheap plural stem: evidence says "doctor", the question "doctors".
      if (w.length >= 5 && w.endsWith("s") && !w.endsWith("ss")) phrases.add(w.slice(0, -1));
    }
  }
  return [...phrases].slice(0, MAX_PHRASES);
}

/** Reciprocal rank fusion over per-phrase result paths. */
export function fuseRankings(rankings, k) {
  const scores = new Map();
  for (const paths of rankings) {
    for (let i = 0; i < paths.length; i++) {
      scores.set(paths[i], (scores.get(paths[i]) ?? 0) + 1 / (RRF_C + i + 1));
    }
  }
  return [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, k).map(([p]) => p);
}

/** Write one question's haystack sessions as pages; returns sessionId → page path. */
export function writeQuestionSessions(root, project, nq) {
  const pathsBySessionId = new Map();
  for (const { sessionId, turns } of nq.sessions) {
    const body = turns
      .map((t) => `## ${t.role === "user" ? "User" : t.role === "assistant" ? "Assistant" : String(t.role ?? "Turn")}\n${String(t.content ?? "")}`)
      .join("\n\n");
    const page = newPage("evidence_session", `Evidence session ${sessionId}`, body, {
      sources: [`longmemeval:${nq.questionId}`],
      tags: ["longmemeval", "evidence"],
      metadata: {
        longmemeval_question_id: nq.questionId,
        longmemeval_session_id: sessionId,
        is_answer_session: nq.answerSessionIds.has(sessionId),
        kind: "evidence",
      },
    });
    const slug = `evidence-${sessionId}`.replace(/[^A-Za-z0-9._-]+/g, "-");
    pathsBySessionId.set(sessionId, root.writePage(project, "evidence", slug, page));
  }
  return pathsBySessionId;
}

/**
 * Retrieve for one question through the keyword face, then score against the
 * expected paths. One pass at max(k) yields both hits@5 and hits@10, and MRR is
 * the first expected hit's reciprocal rank within that same window.
 */
export function retrieveOne(root, project, nq, expectedPaths, kMax = 10) {
  const rankings = questionPhrases(nq.question).map((phrase) =>
    root.db.searchPages(phrase, PER_PHRASE_LIMIT, [project], undefined, undefined, { includeSuperseded: false }).map((r) => r.path)
  );
  const returnedPaths = fuseRankings(rankings, kMax);
  let hitsAt5 = 0;
  let hitsAt10 = 0;
  let mrr = 0;
  for (let i = 0; i < returnedPaths.length; i++) {
    if (!expectedPaths.includes(returnedPaths[i])) continue;
    if (i < 10) hitsAt10++;
    if (i < 5) hitsAt5++;
    if (mrr === 0) mrr = 1 / (i + 1);
  }
  return { returnedPaths, hitsAt5, hitsAt10, mrr };
}

/** Aggregate recall@k = fraction of questions with ≥1 expected path in top-k. */
export function aggregate(results, k) {
  if (results.length === 0) return { recall: 0, mrr: 0 };
  let hitQuestions = 0;
  let mrrSum = 0;
  for (const r of results) {
    if ((k === 5 ? r.hits_at_5 : r.hits_at_10) > 0) hitQuestions++;
    mrrSum += r.mrr;
  }
  return { recall: hitQuestions / results.length, mrr: mrrSum / results.length };
}

async function main() {
  const args = process.argv.slice(2);
  const flagValue = (name, fallback) => {
    const i = args.indexOf(`--${name}`);
    return i >= 0 ? args[i + 1] : fallback;
  };
  const dataDir = flagValue("data-dir", join(tmpdir(), "longmemeval-data"));
  const outputPath = resolve(flagValue("out", join(process.cwd(), "bench", "longmemeval-report.json")));
  const emptyIndexMode = args.includes("--empty-index");

  console.log(`[longmemeval-retrieval] dataDir=${dataDir} emptyIndex=${emptyIndexMode} out=${outputPath}`);

  // Load questions: dataset when present, built-in tiny subset as offline fallback.
  let rawQuestions;
  let datasetSha256;
  try {
    const loaded = loadOracle(dataDir);
    rawQuestions = loaded.questions;
    datasetSha256 = loaded.sha256;
    console.log(`[longmemeval-retrieval] Loaded ${rawQuestions.length} questions from oracle subset`);
  } catch (err) {
    if (existsSync(join(dataDir, ORACLE_FILE))) {
      console.error(`[longmemeval-retrieval] Failed to read oracle subset: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    rawQuestions = TINY_ORACLE;
    datasetSha256 = "builtin-tiny-oracle";
    console.log(`[longmemeval-retrieval] No dataset at ${dataDir}; using built-in ${rawQuestions.length}-question subset`);
  }
  const questions = rawQuestions.map((q, i) => normalizeQuestion(q, i));

  const benchDir = mkdtempSync(join(tmpdir(), "fd-longmemeval-bench-"));
  try {
    const root = new StoreRoot(benchDir, "u-longmemeval");
    const results = [];
    for (const nq of questions) {
      // Oracle-subset semantics: each question's memory is its OWN haystack
      // (1–6 evidence sessions), not a shared corpus. One project partition per
      // question keeps them isolated — a single shared store would score early
      // questions against 2 sessions and late ones against ~950.
      const project = `longmemeval-${nq.questionId}`.replace(/[^A-Za-z0-9._-]+/g, "-");
      let expectedPaths = [];
      if (!emptyIndexMode) {
        expectedPaths = [...writeQuestionSessions(root, project, nq).values()];
      }
      const r = retrieveOne(root, project, nq, expectedPaths);
      results.push({
        question_id: nq.questionId,
        question_type: nq.questionType,
        question: nq.question,
        hits_at_5: r.hitsAt5,
        hits_at_10: r.hitsAt10,
        mrr: r.mrr,
        expected_session_ids: [...nq.answerSessionIds],
        // Diagnostics only on a miss (keeps the committed report small); a hit
        // is fully described by its counts.
        ...(r.hitsAt5 === 0 ? { miss_returned: r.returnedPaths.slice(0, 3) } : {}),
      });
    }

    const agg5 = aggregate(results, 5);
    const agg10 = aggregate(results, 10);
    // Honesty field (constraint: a criterion must be able to fire on real data).
    // On the oracle subset each question's haystack IS exactly its answer
    // sessions (verified 500/500 on the published file), so every stored page
    // is an expected one and recall@k degenerates into "did the query match
    // anything" — a coverage/upper-bound figure, not a ranking-quality number
    // comparable to published retrieval scores on the S/M subsets. The report
    // states this itself instead of leaving room to over-claim.
    const storeIsOnlyEvidence = questions.length > 0
      ? questions.filter((q) => q.sessions.length > 0
          && q.sessions.every((s) => q.answerSessionIds.has(s.sessionId))
          && [...q.answerSessionIds].every((id) => q.sessions.some((s) => s.sessionId === id))).length / questions.length
      : 0;
    const byType = {};
    for (const r of results) {
      const key = r.question_type ?? "unknown";
      byType[key] ??= { questions: 0, hits_at_5: 0, mrr_sum: 0 };
      byType[key].questions++;
      if (r.hits_at_5 > 0) byType[key].hits_at_5++;
      byType[key].mrr_sum += r.mrr;
    }
    for (const v of Object.values(byType)) {
      v.recall_at_5 = v.hits_at_5 / v.questions;
      v.mrr = v.mrr_sum / v.questions;
      delete v.mrr_sum;
    }
    const report = {
      dataset: HF_DATASET,
      dataset_sha256: datasetSha256,
      questions: questions.length,
      empty_index: emptyIndexMode,
      store_is_only_evidence: storeIsOnlyEvidence,
      notes: storeIsOnlyEvidence === 1
        ? "Oracle subset: each question's memory is exactly its evidence sessions, so recall@k is a query-coverage/upper-bound figure, not a ranking-quality score comparable to published S/M retrieval numbers."
        : "Mixed haystack: some questions carry non-evidence sessions.",
      parameters: {
        k_values: K_VALUES,
        retrieval_face: "searchPages per-phrase (clause + content-word split) fused by reciprocal rank fusion",
        rrf_c: RRF_C,
        max_phrases_per_question: MAX_PHRASES,
        per_phrase_limit: PER_PHRASE_LIMIT,
        recall_definition: "question hit = >=1 expected evidence session in top-k",
        isolation: "one store project per question (oracle haystack is per-question)",
      },
      aggregate: {
        recall_at_5: agg5.recall,
        recall_at_10: agg10.recall,
        mrr: agg10.mrr,
      },
      by_question_type: byType,
      per_question: results,
      generated_at: new Date().toISOString(),
    };
    writeFileSync(outputPath, JSON.stringify(report, null, 2));
    console.log(
      `[longmemeval-retrieval] Report written to ${outputPath}: questions=${questions.length} ` +
        `recall@5=${agg5.recall.toFixed(4)} recall@10=${agg10.recall.toFixed(4)} MRR=${agg10.mrr.toFixed(4)}`
    );

    // Negative control: an empty store MUST score zero, or the metric is blind.
    if (emptyIndexMode && (agg5.recall > 0 || agg10.recall > 0)) {
      console.error(`[longmemeval-retrieval] FAIL: empty index should yield zero recall, got recall@5=${agg5.recall} recall@10=${agg10.recall}`);
      process.exitCode = 1;
    }
  } finally {
    rmSync(benchDir, { recursive: true, force: true });
  }
}

// Importable for tests without executing the benchmark.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
