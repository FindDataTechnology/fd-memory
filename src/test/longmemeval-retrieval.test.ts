// LongMemEval retrieval test (memory-longmemeval-retrieval 1.1)
//
// Rewritten 2026-12-19: the first version re-implemented the runner inside the
// test and never imported it, so the real field parsing could break — as it did
// — without a single red test. These tests import the shipped functions and
// drive the real CLI as a subprocess, so a regression in the runner goes red.
//
// The acceptance gate runs: node --test dist/test/longmemeval-retrieval.test.js

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";

import {
  normalizeQuestion,
  queryTerms,
  ftsOrExpression,
} from "../longmemeval.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = join(HERE, "..", "..");
const RUNNER = join(REPO_ROOT, "scripts", "longmemeval-retrieval.mjs");

/** Run the real CLI in a scratch cwd; returns { status, stdout, stderr, report }. */
function runCli(args: { dataset?: string; dataDir?: string; extra?: string[] }): {
  status: number;
  stdout: string;
  stderr: string;
  report: any | null;
} {
  const cwd = mkdtempSync(join(tmpdir(), "lme-cli-"));
  mkdirSync(join(cwd, "bench"), { recursive: true });
  const out = join(cwd, "bench", "report.json");
  const argv: string[] = [RUNNER, "--out", out];
  if (args.dataset) argv.push("--dataset", args.dataset);
  if (args.dataDir) argv.push("--data-dir", args.dataDir);
  if (args.extra) argv.push(...args.extra);

  let status = 0;
  let stdout = "";
  let stderr = "";
  try {
    stdout = execFileSync(process.execPath, argv, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (err: any) {
    status = typeof err.status === "number" ? err.status : 1;
    stdout = err.stdout?.toString?.() ?? "";
    stderr = err.stderr?.toString?.() ?? "";
  }
  let report: any | null = null;
  try {
    report = JSON.parse(readFileSync(out, "utf8"));
  } catch {
    report = null;
  }
  rmSync(cwd, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return { status, stdout, stderr, report };
}

/** Two questions whose answers live only in their own haystack, with a decoy. */
function writeTinyHaystackDataset(): string {
  const dir = mkdtempSync(join(tmpdir(), "lme-tiny-"));
  const questions = [
    {
      question_id: "q-car",
      question_type: "single-session-user",
      question: "What was the first issue with my new car after service?",
      answer: "A faulty brake sensor.",
      haystack_session_ids: ["car-1", "car-2", "car-decoy"],
      haystack_sessions: [
        [
          { role: "user", content: "The new car went in for its first service yesterday." },
          { role: "assistant", content: "How did the service go?" },
        ],
        [
          { role: "user", content: "The first issue after service was a faulty brake sensor." },
          { role: "assistant", content: "The brake sensor needed replacing." },
        ],
        [
          { role: "user", content: "I also booked a holiday to Lisbon in Portugal." },
          { role: "assistant", content: "Lisbon is lovely in spring." },
        ],
      ],
      answer_session_ids: ["car-2"],
    },
    {
      question_id: "q-planet",
      question_type: "single-session-user",
      question: "Which planet did I say is the largest in the solar system?",
      answer: "Jupiter.",
      haystack_session_ids: ["pl-1", "pl-2"],
      haystack_sessions: [
        [
          { role: "user", content: "I was reading about Jupiter and Saturn last night." },
          { role: "assistant", content: "Both are gas giants." },
        ],
        [
          { role: "user", content: "Jupiter is the largest planet in the solar system by mass." },
          { role: "assistant", content: "It is more massive than all the others combined." },
        ],
      ],
      answer_session_ids: ["pl-2"],
    },
  ];
  writeFileSync(join(dir, "longmemeval_oracle.json"), JSON.stringify(questions, null, 2));
  return dir;
}

// --- Unit: field normalisation -------------------------------------------------

test("normalizeQuestion maps haystack_* onto evidence_sessions", () => {
  const q = normalizeQuestion({
    question_id: "x1",
    question: "q",
    haystack_session_ids: ["a", "b"],
    haystack_sessions: [
      [{ role: "user", content: "one" }],
      [{ role: "assistant", content: "two" }],
    ],
    answer_session_ids: ["b"],
  });
  assert.equal(q.evidence_sessions.length, 2);
  assert.deepEqual(q.evidence_sessions.map((s: any) => s.session_id), ["a", "b"]);
  assert.deepEqual(q.answer_session_ids, ["b"]);
});

test("normalizeQuestion falls back to evidence ids when answer_session_ids absent", () => {
  const q = normalizeQuestion({
    question_id: "x2",
    question: "q",
    evidence_sessions: [{ session_id: "s1", turns: [] }],
  });
  assert.deepEqual(q.answer_session_ids, ["s1"]);
});

test("queryTerms drops stopwords and short tokens; ftsOrExpression quotes each term", () => {
  const terms = queryTerms("What was the first issue with my new car after service?");
  assert.ok(terms.includes("first"));
  assert.ok(terms.includes("issue"));
  assert.ok(terms.includes("car"));
  assert.ok(!terms.includes("the"), "stopword must be dropped");
  assert.ok(!terms.includes("my"), "short/stopword must be dropped");
  assert.equal(ftsOrExpression("car service"), '"car" OR "service"');
});

// --- End-to-end: the real CLI ------------------------------------------------

test("real CLI on tiny haystack dataset finds the answer sessions", () => {
  const dir = writeTinyHaystackDataset();
  try {
    const { status, report, stderr } = runCli({ dataset: "oracle", dataDir: dir });
    assert.equal(status, 0, `runner must exit 0 on a valid dataset; stderr=${stderr}`);
    assert.ok(report, "report must be written");
    assert.equal(report.questions, 2);
    assert.equal(report.aggregate.recall_at_5, 1, "both questions' answers are findable");
    assert.equal(report.questions_with_any_returned_page ?? report.diagnostics.questions_with_any_returned_page, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("hollow dataset (haystack fields missing) exits non-zero and writes no green report", () => {
  // The exact failure the first version could not see: a 500-question file with
  // no haystack_* fields produced a zero-recall report and still exited 0.
  const dir = mkdtempSync(join(tmpdir(), "lme-hollow-"));
  try {
    const hollow = Array.from({ length: 3 }, (_, i) => ({
      question_id: `h${i}`,
      question: "What did I say about the car?",
      answer: "nothing",
    }));
    writeFileSync(join(dir, "longmemeval_oracle.json"), JSON.stringify(hollow));
    const { status, stderr } = runCli({ dataset: "oracle", dataDir: dir });
    assert.notEqual(status, 0, "a run with zero evidence sessions must fail, not report zeros");
    assert.match(stderr, /wrote 0 sessions/);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("empty index yields zero recall (metric discriminates)", () => {
  const { status, report } = runCli({ extra: ["--empty-index"] });
  assert.equal(status, 0);
  assert.ok(report);
  assert.equal(report.aggregate.recall_at_5, 0);
  assert.equal(report.aggregate.recall_at_10, 0);
  assert.equal(report.aggregate.mrr, 0);
});

test("missing dataset file exits non-zero with a download hint", () => {
  const empty = mkdtempSync(join(tmpdir(), "lme-nofile-"));
  try {
    const { status, stderr } = runCli({ dataset: "s", dataDir: empty });
    assert.notEqual(status, 0);
    assert.match(stderr, /Dataset not found|Download/);
  } finally {
    rmSync(empty, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
