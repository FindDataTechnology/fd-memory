// LongMemEval retrieval test (memory-longmemeval-retrieval 1.1)
//
// Uses an embedded tiny oracle subset (no network) to verify the retrieval
// pipeline: write evidence sessions → search by question → compute recall@k/MRR.
// The acceptance gate runs: node --test dist/test/longmemeval-retrieval.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StoreRoot } from "../store.js";
import { newPage, writePageFile } from "../okf.js";
import { createHash } from "node:crypto";

// --- Tiny embedded oracle subset (2 questions, 2 evidence sessions each) ---
// Questions use phrases that appear verbatim in evidence for FTS phrase matching
const TINY_ORACLE = [
  {
    question_id: "test-q1",
    question: "capital of France is Paris",
    answer: "Paris",
    evidence_sessions: [
      {
        session_id: "s1",
        turns: [
          { role: "user", content: "What is the capital of France?" },
          { role: "assistant", content: "The capital of France is Paris. Paris is a major city." },
        ],
      },
      {
        session_id: "s2",
        turns: [
          { role: "user", content: "Tell me about Paris France." },
          { role: "assistant", content: "Paris is the capital and most populous city of France. Paris France city." },
        ],
      },
    ],
  },
  {
    question_id: "test-q2",
    question: "largest planet in our solar system",
    answer: "Jupiter",
    evidence_sessions: [
      {
        session_id: "s3",
        turns: [
          { role: "user", content: "Which planet is the largest in the solar system?" },
          { role: "assistant", content: "Jupiter is the largest planet in our solar system. Jupiter planet largest." },
        ],
      },
      {
        session_id: "s4",
        turns: [
          { role: "user", content: "Compare Jupiter and Saturn planets." },
          { role: "assistant", content: "Jupiter is larger than Saturn. Jupiter mass is 2.5x all other planets combined." },
        ],
      },
    ],
  },
];

interface OracleQuestion {
  question_id: string;
  question: string;
  answer: string;
  evidence_sessions: Array<{
    session_id: string;
    turns: Array<{ role: string; content: string }>;
  }>;
}

interface RetrievalResult {
  question_id: string;
  question: string;
  hits_at_5: number;
  hits_at_10: number;
  mrr: number;
  returned_paths: string[];
  expected_session_ids: string[];
}

function sha256(data: string): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeEvidenceSessions(root: StoreRoot, project: string, questions: OracleQuestion[]): Map<string, string[]> {
  const sessionPathsByQuestion = new Map<string, string[]>();

  for (const q of questions) {
    const qid = q.question_id;
    const paths: string[] = [];

    for (let si = 0; si < q.evidence_sessions.length; si++) {
      const session = q.evidence_sessions[si];
      const sessionId = session.session_id;
      const slug = `evidence-${sessionId}`;

      const bodyLines: string[] = [];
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
    }
    sessionPathsByQuestion.set(qid, paths);
  }

  return sessionPathsByQuestion;
}

function runRetrieval(
  root: StoreRoot,
  project: string,
  questions: OracleQuestion[],
  sessionPathsByQuestion: Map<string, string[]>,
  k: number
): RetrievalResult[] {
  const results: RetrievalResult[] = [];

  for (const q of questions) {
    const qid = q.question_id;
    const expectedSessions = q.evidence_sessions.map((s) => s.session_id);
    const expectedPaths = sessionPathsByQuestion.get(qid) ?? [];

    const searchResults = root.db.searchPages(q.question, k, [project], undefined, undefined, { includeSuperseded: false });
    const returnedPaths = searchResults.map((r) => r.path);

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
      hits_at_5: k === 5 ? hitsAtK : 0,
      hits_at_10: k === 10 ? hitsAtK : 0,
      mrr: mrr,
      returned_paths: returnedPaths,
      expected_session_ids: expectedSessions,
    });
  }

  return results;
}

function computeRecallAtK(results: RetrievalResult[], k: number): number {
  if (results.length === 0) return 0;
  let hitCount = 0;
  for (const r of results) {
    const hits = k === 5 ? r.hits_at_5 : r.hits_at_10;
    if (hits > 0) hitCount++;
  }
  return hitCount / results.length;
}

function computeMRR(results: RetrievalResult[]): number {
  if (results.length === 0) return 0;
  return results.reduce((sum, r) => sum + r.mrr, 0) / results.length;
}

test("tiny oracle: retrieval finds evidence sessions (recall@5 > 0)", () => {
  const benchDir = mkdtempSync(join(tmpdir(), "fd-longmemeval-test-"));
  const project = "longmemeval";

  try {
    const root = new StoreRoot(benchDir, "u-longmemeval-test");

    // Write evidence sessions
    const sessionPathsByQuestion = writeEvidenceSessions(root, project, TINY_ORACLE);

    // Run retrieval at k=5 and k=10
    const resultsAt5 = runRetrieval(root, project, TINY_ORACLE, sessionPathsByQuestion, 5);
    const resultsAt10 = runRetrieval(root, project, TINY_ORACLE, sessionPathsByQuestion, 10);

    // Merge
    const mergedResults = resultsAt5.map((r5, i) => ({
      ...r5,
      hits_at_5: r5.hits_at_5,
      hits_at_10: resultsAt10[i].hits_at_10,
      mrr: r5.mrr,
    }));

    // Verify each question has at least one hit at k=5
    for (const r of mergedResults) {
      assert.ok(r.hits_at_5 > 0, `Question ${r.question_id} should have at least one hit at k=5, got returned: ${JSON.stringify(r.returned_paths)}, expected: ${JSON.stringify(sessionPathsByQuestion.get(r.question_id))}`);
      assert.ok(r.hits_at_10 >= r.hits_at_5, `hits_at_10 should be >= hits_at_5`);
      assert.ok(r.mrr > 0, `MRR should be > 0 for question ${r.question_id}`);
    }

    const recallAt5 = computeRecallAtK(mergedResults, 5);
    const recallAt10 = computeRecallAtK(mergedResults, 10);
    const mrr = computeMRR(mergedResults);

    assert.ok(recallAt5 > 0, `Overall recall@5 should be > 0, got ${recallAt5}`);
    assert.ok(recallAt10 >= recallAt5, `recall@10 should be >= recall@5`);
    assert.ok(mrr > 0, `Overall MRR should be > 0, got ${mrr}`);

    console.log(`[test] Tiny oracle: recall@5=${recallAt5.toFixed(4)} recall@10=${recallAt10.toFixed(4)} MRR=${mrr.toFixed(4)}`);
  } finally {
    rmSync(benchDir, { recursive: true, force: true });
  }
});

test("empty index: recall is zero (discriminates)", () => {
  const benchDir = mkdtempSync(join(tmpdir(), "fd-longmemeval-empty-"));
  const project = "longmemeval";

  try {
    const root = new StoreRoot(benchDir, "u-longmemeval-empty");

    // Do NOT write any evidence sessions — empty index

    // Run retrieval
    const resultsAt5 = runRetrieval(root, project, TINY_ORACLE, new Map(), 5);
    const resultsAt10 = runRetrieval(root, project, TINY_ORACLE, new Map(), 10);

    const mergedResults = resultsAt5.map((r5, i) => ({
      ...r5,
      hits_at_5: r5.hits_at_5,
      hits_at_10: resultsAt10[i].hits_at_10,
      mrr: r5.mrr,
    }));

    // All hits should be 0
    for (const r of mergedResults) {
      assert.equal(r.hits_at_5, 0, `Empty index: hits_at_5 must be 0 for ${r.question_id}`);
      assert.equal(r.hits_at_10, 0, `Empty index: hits_at_10 must be 0 for ${r.question_id}`);
      assert.equal(r.mrr, 0, `Empty index: MRR must be 0 for ${r.question_id}`);
    }

    const recallAt5 = computeRecallAtK(mergedResults, 5);
    const recallAt10 = computeRecallAtK(mergedResults, 10);
    const mrr = computeMRR(mergedResults);

    assert.equal(recallAt5, 0, `Empty index: recall@5 must be 0`);
    assert.equal(recallAt10, 0, `Empty index: recall@10 must be 0`);
    assert.equal(mrr, 0, `Empty index: MRR must be 0`);

    console.log(`[test] Empty index: recall@5=${recallAt5} recall@10=${recallAt10} MRR=${mrr}`);
  } finally {
    rmSync(benchDir, { recursive: true, force: true });
  }
});

test("evidence session content is searchable by question keywords", () => {
  const benchDir = mkdtempSync(join(tmpdir(), "fd-longmemeval-content-"));
  const project = "longmemeval";

  try {
    const root = new StoreRoot(benchDir, "u-longmemeval-content");

    const sessionPathsByQuestion = writeEvidenceSessions(root, project, TINY_ORACLE);

    // Search for phrase that appears verbatim in q1 evidence
    const resultsFrance = root.db.searchPages("capital of France is Paris", 5, [project], undefined, undefined, { includeSuperseded: false });
    const francePaths = resultsFrance.map((r) => r.path);
    const q1Paths = sessionPathsByQuestion.get("test-q1") ?? [];
    assert.ok(francePaths.some((p) => q1Paths.includes(p)), `Search "capital of France is Paris" should find q1 evidence, got: ${JSON.stringify(francePaths)}`);

    // Search for phrase that appears verbatim in q2 evidence
    const resultsPlanet = root.db.searchPages("largest planet in our solar system", 5, [project], undefined, undefined, { includeSuperseded: false });
    const planetPaths = resultsPlanet.map((r) => r.path);
    const q2Paths = sessionPathsByQuestion.get("test-q2") ?? [];
    assert.ok(planetPaths.some((p) => q2Paths.includes(p)), `Search "largest planet in our solar system" should find q2 evidence, got: ${JSON.stringify(planetPaths)}`);

    // Search for unrelated term — should not find evidence
    const resultsUnrelated = root.db.searchPages("unrelated xyz term", 5, [project], undefined, undefined, { includeSuperseded: false });
    const unrelatedPaths = resultsUnrelated.map((r) => r.path);
    const allEvidencePaths = [...q1Paths, ...q2Paths];
    assert.ok(!unrelatedPaths.some((p) => allEvidencePaths.includes(p)), `Unrelated search should not match evidence sessions`);
  } finally {
    rmSync(benchDir, { recursive: true, force: true });
  }
});
