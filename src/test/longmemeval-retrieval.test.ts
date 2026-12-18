// LongMemEval retrieval runner test (memory-longmemeval-retrieval 1.1)
//
// Spawns the REAL runner against a tiny oracle fixture written in the dataset's
// actual shape (haystack_sessions / haystack_session_ids / answer_session_ids,
// 500-question oracle subset schema) — no network. The question text is a
// paraphrase that never appears verbatim in the evidence, so a whole-sentence
// phrase search scores 0 while the runner's clause/word split finds the
// evidence: recall@5 > 0 here IS the discriminator for the retrieval face
// (measured 0.002 on the real subset under the old whole-question search).
//
// Acceptance gate runs: node --test dist/test/longmemeval-retrieval.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const RUNNER = join(REPO_ROOT, "scripts", "longmemeval-retrieval.mjs");

// Real oracle shape; questions ask about the evidence without quoting it.
const TINY_ORACLE = [
  {
    question_id: "tiny-q1",
    question_type: "single-session-user",
    question: "What was the first issue I had with my new car after its first service?",
    answer: "GPS system not functioning correctly",
    question_date: "2023/04/10 (Mon) 23:07",
    haystack_dates: ["2023/03/15 (Wed) 10:00"],
    haystack_session_ids: ["answer_car_1", "answer_car_2"],
    answer_session_ids: ["answer_car_1", "answer_car_2"],
    haystack_sessions: [
      [
        { role: "user", content: "I just got my car serviced for the first time on March 15th. Any detailers nearby?", has_answer: false },
        { role: "assistant", content: "Congrats on the first service. How did the car drive afterwards?", has_answer: true },
      ],
      [
        { role: "user", content: "The navigation screen kept rebooting while I was driving home.", has_answer: true },
        { role: "assistant", content: "That sounds like a GPS system not functioning correctly; have the dealer check it.", has_answer: true },
      ],
    ],
  },
  {
    question_id: "tiny-q2",
    question_type: "single-session-assistant",
    question: "Which place did I mention for the best pasta in Rome?",
    answer: "Trattoria da Enzo",
    question_date: "2023/05/02 (Tue) 12:00",
    haystack_dates: ["2023/04/20 (Thu) 19:30"],
    haystack_session_ids: ["answer_rome_1", "answer_rome_2"],
    answer_session_ids: ["answer_rome_1", "answer_rome_2"],
    haystack_sessions: [
      [
        { role: "user", content: "I am planning a trip to Italy next month.", has_answer: false },
        { role: "assistant", content: "Italy is wonderful. Which cities are on your list?", has_answer: false },
      ],
      [
        { role: "user", content: "I still dream about the best pasta I had in Rome.", has_answer: true },
        { role: "assistant", content: "You mentioned Trattoria da Enzo for the pasta in Rome.", has_answer: true },
      ],
    ],
  },
];

function writeFixture(dir: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "longmemeval_oracle.json"), JSON.stringify(TINY_ORACLE));
}

interface Report {
  dataset_sha256: string;
  questions: number;
  empty_index: boolean;
  store_is_only_evidence: number;
  notes: string;
  parameters: { k_values: number[]; retrieval_face: string };
  aggregate: { recall_at_5: number; recall_at_10: number; mrr: number };
  by_question_type: Record<string, { questions: number; recall_at_5: number; mrr: number }>;
  per_question: Array<{ question_id: string; hits_at_5: number; hits_at_10: number; mrr: number; returned_paths: string[] }>;
}

function runRunner(args: string[]): { rc: number; stderr: string; report: Report } {
  const runDir = mkdtempSync(join(tmpdir(), "fd-lme-run-"));
  try {
    const dataDir = join(runDir, "data");
    writeFixture(dataDir);
    const out = join(runDir, "report.json");
    const proc = spawnSync(process.execPath, [RUNNER, "--data-dir", dataDir, "--out", out, ...args], {
      encoding: "utf8",
      timeout: 120_000,
    });
    const report = proc.status === 0 ? (JSON.parse(readFileSync(out, "utf8")) as Report) : (null as unknown as Report);
    return { rc: proc.status ?? -1, stderr: `${proc.stdout}\n${proc.stderr}`, report };
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
}

test("real oracle shape: paraphrased questions find evidence (recall@5 > 0)", () => {
  const { rc, stderr, report } = runRunner([]);

  assert.equal(rc, 0, `runner should exit 0, stderr/stdout: ${stderr}`);
  assert.equal(report.questions, TINY_ORACLE.length, "report should cover every fixture question");
  assert.match(report.dataset_sha256, /^[0-9a-f]{64}$/, "report must carry the dataset sha256, not a placeholder");
  assert.equal(report.empty_index, false);

  for (const r of report.per_question) {
    // The discriminator: the question text is a paraphrase absent from the
    // evidence, so only a split query face can hit. Whole-sentence quoting
    // (the old searchPages call) scores 0 here.
    assert.ok(r.hits_at_5 > 0, `${r.question_id} should hit at k=5, returned: ${JSON.stringify(r.returned_paths)}`);
    assert.ok(r.mrr > 0, `${r.question_id} MRR should be > 0`);
  }
  assert.ok(report.aggregate.recall_at_5 > 0, `recall@5 should be > 0, got ${report.aggregate.recall_at_5}`);
  assert.ok(report.aggregate.recall_at_10 >= report.aggregate.recall_at_5, "recall@10 >= recall@5");
  assert.ok(report.aggregate.mrr > 0, "MRR should be > 0");

  // The oracle subset's honesty field: its haystack is exactly the answer
  // sessions, so recall@k is coverage — the report must say that itself.
  assert.equal(report.store_is_only_evidence, 1, "fixture must reproduce the oracle subset's store-is-only-evidence shape");
  assert.match(report.notes, /upper-bound/);
  assert.ok(Object.keys(report.by_question_type).length > 0, "per-type breakdown should be present");
});

test("empty index: recall is zero (the metric discriminates)", () => {
  const { rc, stderr, report } = runRunner(["--empty-index"]);

  assert.equal(rc, 0, `empty-index run should exit 0, stderr/stdout: ${stderr}`);
  assert.equal(report.empty_index, true);
  assert.equal(report.questions, TINY_ORACLE.length);
  for (const r of report.per_question) {
    assert.equal(r.hits_at_5, 0, `${r.question_id}: empty index hits@5 must be 0`);
    assert.equal(r.hits_at_10, 0, `${r.question_id}: empty index hits@10 must be 0`);
    assert.equal(r.mrr, 0, `${r.question_id}: empty index MRR must be 0`);
  }
  assert.equal(report.aggregate.recall_at_5, 0);
  assert.equal(report.aggregate.recall_at_10, 0);
  assert.equal(report.aggregate.mrr, 0);
});

test("missing dataset falls back to the built-in subset instead of crashing", () => {
  const runDir = mkdtempSync(join(tmpdir(), "fd-lme-missing-"));
  try {
    const out = join(runDir, "report.json");
    const proc = spawnSync(process.execPath, [RUNNER, "--data-dir", join(runDir, "no-such-dir"), "--out", out], {
      encoding: "utf8",
      timeout: 120_000,
    });
    assert.equal(proc.status, 0, `fallback run should exit 0, got: ${proc.stdout}\n${proc.stderr}`);
    const report = JSON.parse(readFileSync(out, "utf8")) as Report;
    assert.equal(report.dataset_sha256, "builtin-tiny-oracle");
    assert.ok(report.questions >= 2);
  } finally {
    rmSync(runDir, { recursive: true, force: true });
  }
});
