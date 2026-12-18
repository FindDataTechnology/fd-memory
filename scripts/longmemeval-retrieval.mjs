#!/usr/bin/env node
// LongMemEval retrieval-only runner (memory-longmemeval-retrieval 1.1)
//
// Downloads/reads the oracle subset, writes evidence sessions as OKF pages to a
// temporary fd-memory root, retrieves by question text, and reports evidence
// recall@k (k=5/10) and MRR. Does NOT run the official end-to-end benchmark
// (that requires LLM judging); this is the retrieval slice only.

import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { StoreRoot } from "../dist/store.js";
import { RootDb } from "../dist/db.js";
import { newPage, writePageFile } from "../dist/okf.js";

const HF_DATASET = "xiaowu0162/longmemeval-cleaned";
const ORACLE_FILE = "longmemeval_oracle.json";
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

function loadOracleSubset(dataDir) {
  const oraclePath = join(dataDir, ORACLE_FILE);
  if (!existsSync(oraclePath)) {
    throw new Error(`Oracle file not found at ${oraclePath}. Download from HF dataset ${HF_DATASET} first.`);
  }
  const raw = readFileSync(oraclePath, "utf8");
  const data = JSON.parse(raw);
  // Handle both array and object-with-questions formats
  const questions = Array.isArray(data) ? data : (data.questions ?? data.data ?? []);
  return questions.map(normalizeQuestion);
}

// 2026-12-18：真 oracle（HF longmemeval-cleaned）的题面是
// haystack_sessions / haystack_session_ids / answer_session_ids，而 fixture 与
// 旧 runner 只认 evidence_sessions——fixture 绿、真数据必 TypeError（今晨
// 「假绿揭穿」记录同形态，修复从未落地）。统一归一成 runner 的
// {session_id, turns} 形状；两种来源都可跑。
export function normalizeQuestion(q) {
  if (Array.isArray(q?.evidence_sessions)) return q;
  const ids = Array.isArray(q?.haystack_session_ids) ? q.haystack_session_ids : [];
  const sessions = Array.isArray(q?.haystack_sessions) ? q.haystack_sessions : [];
  const evidence = sessions.map((turns, i) => ({
    session_id: ids[i] ?? `${q?.question_id ?? i}-s${i}`,
    turns: Array.isArray(turns) ? turns : [],
  }));
  return {
    ...q,
    evidence_sessions: evidence,
    // answer_session_ids 是"哪些 session 含答案"——检索面判据的 expected 集
    answer_session_ids: Array.isArray(q?.answer_session_ids) ? q.answer_session_ids : evidence.map((s) => s.session_id),
  };
}

function writeEvidenceSessions(root, project, questions) {
  // Maps question_id -> array of evidence session paths written
  const sessionPathsByQuestion = new Map();
  // Maps question_id -> Map(session_id -> path) — runRetrieval needs the
  // session_id→path mapping to score against answer_session_ids.
  const sessionPathByIdByQuestion = new Map();

  for (const q of questions) {
    const qid = q.question_id ?? `q-${sha256(q.question).slice(0, 8)}`;
    const paths = [];
    const pathById = new Map();

    for (let si = 0; si < q.evidence_sessions.length; si++) {
      const session = q.evidence_sessions[si];
      const sessionId = session.session_id ?? `${qid}-s${si}`;
      const slug = `evidence-${sessionId}`;
      
      // Build the session content from turns
      const bodyLines = [];
      for (const turn of session.turns) {
        const role = turn.role === "user" ? "User" : turn.role === "assistant" ? "Assistant" : turn.role;
        bodyLines.push(`## ${role}\n${turn.content}`);
      }
      const body = bodyLines.join("\n\n");

      const page = newPage(
        "evidence_session",
        `Evidence session ${sessionId} for question ${qid}`,
        body,
        {
          sources: [`longmemeval:${qid}`],
          tags: ["longmemeval", "evidence", qid],
          metadata: {
            longmemeval_question_id: qid,
            longmemeval_session_id: sessionId,
            kind: "evidence",
          },
        }
      );

      const rel = root.writePage(project, "evidence", slug, page);
      paths.push(rel);
      pathById.set(sessionId, rel);
    }
    sessionPathsByQuestion.set(qid, paths);
    sessionPathByIdByQuestion.set(qid, pathById);
  }

  return { sessionPathsByQuestion, sessionPathByIdByQuestion };
}

function runRetrieval(root, project, questions, sessionPathsByQuestion, sessionPathByIdByQuestion, k) {
  const results = [];

  for (const q of questions) {
    const qid = q.question_id ?? `q-${sha256(q.question).slice(0, 8)}`;
    // Expected set = sessions that CONTAIN THE ANSWER, not every written session.
    // 真 oracle 的 haystack 是整段历史（检索池），答案只在 answer_session_ids
    // 指名的少数几个里；把池里全部当期望会让 recall 恒 1.0——判据对检索质量
    // 零区分力（自建 bench 的 poison 在另一仓已证过这个形态）。fixture 无
    // answer_session_ids 时回落到全部 evidence sessions。
    const answerIds = new Set(Array.isArray(q.answer_session_ids) ? q.answer_session_ids : null);
    const pathsBySessionId = sessionPathByIdByQuestion.get(qid) ?? new Map();
    const expectedPaths = (answerIds.size > 0 ? [...answerIds] : [...pathsBySessionId.keys()])
      .map((sid) => pathsBySessionId.get(sid) ?? null)
      .filter(Boolean);
    const expectedSessions = answerIds.size > 0 ? [...answerIds] : [...pathsBySessionId.keys()];

    // Search by question text
    const searchResults = root.db.searchPages(q.question, k, [project], undefined, undefined, { includeSuperseded: false });
    const returnedPaths = searchResults.map((r) => r.path);

    // Check hits: a hit is when an expected evidence session path is in returned
    let hitsAtK = 0;
    let mrr = 0;
    for (let i = 0; i < returnedPaths.length; i++) {
      if (expectedPaths.includes(returnedPaths[i])) {
        hitsAtK++;
        if (mrr === 0) mrr = 1 / (i + 1);
      }
    }

    results.push({
      question_id: qid,
      question: q.question,
      hits_at_5: k === 5 ? hitsAtK : 0, // Will be filled properly after both k runs
      hits_at_10: k === 10 ? hitsAtK : 0,
      mrr: mrr,
      returned_paths: returnedPaths,
      expected_session_ids: expectedSessions,
    });
  }

  return results;
}

function computeAggregate(results, k) {
  if (results.length === 0) return { recall: 0, mrr: 0 };
  let totalHits = 0;
  let totalMrr = 0;
  for (const r of results) {
    const hits = k === 5 ? r.hits_at_5 : r.hits_at_10;
    totalHits += hits > 0 ? 1 : 0; // Recall@k: at least one hit in top-k
    totalMrr += r.mrr;
  }
  return {
    recall: totalHits / results.length,
    mrr: totalMrr / results.length,
  };
}

async function main() {
  const args = process.argv.slice(2);
  const dataDirArg = args.indexOf("--data-dir");
  const dataDir = dataDirArg >= 0 ? args[dataDirArg + 1] : join(tmpdir(), "longmemeval-data");
  const outputPath = join(process.cwd(), "bench", "longmemeval-report.json");
  const emptyIndexMode = args.includes("--empty-index");

  console.log(`[longmemeval-retrieval] dataDir=${dataDir} emptyIndex=${emptyIndexMode}`);

  // Load oracle subset (or use built-in for empty-index mode)
  let questions;
  let datasetSha256;
  if (emptyIndexMode) {
    questions = EMPTY_INDEX_QUESTIONS;
    datasetSha256 = "empty-index-mode";
    console.log(`[longmemeval-retrieval] Empty index mode: using ${questions.length} built-in questions`);
  } else {
    try {
      questions = loadOracleSubset(dataDir);
    } catch (err) {
      console.error(`[longmemeval-retrieval] Failed to load oracle subset: ${err.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`[longmemeval-retrieval] Loaded ${questions.length} questions from oracle subset`);
    // Compute dataset hash
    const oracleRaw = readFileSync(join(dataDir, ORACLE_FILE), "utf8");
    datasetSha256 = sha256(oracleRaw);
  }

  // Create temporary fd-memory root
  const benchDir = mkdtempSync(join(tmpdir(), "fd-longmemeval-bench-"));
  const project = "longmemeval";

  let sessionPathsByQuestion = new Map();
  let sessionPathByIdByQuestion = new Map();

  try {
    const root = new StoreRoot(benchDir, "u-longmemeval");

    if (!emptyIndexMode) {
      // Write evidence sessions as OKF pages
      ({ sessionPathsByQuestion, sessionPathByIdByQuestion } = writeEvidenceSessions(root, project, questions));
      console.log(`[longmemeval-retrieval] Wrote evidence sessions for ${sessionPathsByQuestion.size} questions`);
    } else {
      console.log(`[longmemeval-retrieval] Empty index mode: skipping evidence write`);
    }

    // Run retrieval for each k
    const resultsAt5 = runRetrieval(root, project, questions, sessionPathsByQuestion, sessionPathByIdByQuestion, 5);
    const resultsAt10 = runRetrieval(root, project, questions, sessionPathsByQuestion, sessionPathByIdByQuestion, 10);

    // Merge results (take hits_at_5 from k=5 run, hits_at_10 from k=10 run)
    const mergedResults = resultsAt5.map((r5, i) => {
      const r10 = resultsAt10[i];
      return {
        ...r5,
        hits_at_5: r5.hits_at_5,
        hits_at_10: r10.hits_at_10,
        mrr: r5.mrr, // MRR is same regardless of k (first hit position)
      };
    });

    // Compute aggregates
    const agg5 = computeAggregate(mergedResults, 5);
    const agg10 = computeAggregate(mergedResults, 10);
    const mrrAgg = mergedResults.reduce((sum, r) => sum + r.mrr, 0) / mergedResults.length;

    const report = {
      dataset: HF_DATASET,
      dataset_sha256: datasetSha256,
      oracle_subset_size: questions.length,
      // tasks.yaml 的 real-dataset-retrieval 判据读 r.questions>=500——
      // 与 oracle_subset_size 同值，字段名按判据（改判据需另证）。
      questions: questions.length,
      parameters: {
        k_values: K_VALUES,
        embedding_model: "trigram-fts", // The FTS5 trigram tokenizer
        retrieval_face: "searchPages (FTS5 trigram, default face)",
      },
      aggregate: {
        recall_at_5: agg5.recall,
        recall_at_10: agg10.recall,
        mrr: mrrAgg,
      },
      per_question: mergedResults,
      generated_at: new Date().toISOString(),
    };

    writeFileSync(outputPath, JSON.stringify(report, null, 2));
    console.log(`[longmemeval-retrieval] Report written to ${outputPath}`);
    console.log(`[longmemeval-retrieval] Aggregate: recall@5=${agg5.recall.toFixed(4)} recall@10=${agg10.recall.toFixed(4)} MRR=${mrrAgg.toFixed(4)}`);

    // Exit code: 0 on success, non-zero if empty index produced non-zero recall (should be 0)
    if (emptyIndexMode && (agg5.recall > 0 || agg10.recall > 0)) {
      console.error(`[longmemeval-retrieval] FAIL: empty index should yield zero recall, got recall@5=${agg5.recall} recall@10=${agg10.recall}`);
      process.exitCode = 1;
    }
  } finally {
    // Clean up temp bench directory
    rmSync(benchDir, { recursive: true, force: true });
  }
}

main();
