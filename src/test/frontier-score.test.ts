// frontier-score (us-mkf-frontier-score) — 2026-12-31.
//
// Blueprint: memory-knowledge-fabric
//   A1  LongMemEval-S (dataset sha256 recorded) + a pinned judge model → an
//       end-to-end QA accuracy report with per-question-type scores, carrying
//       dataset sha / model ids / prompt versions — reproducible
//   A2  one superseded old conclusion is mixed into the live recall and the
//       same evaluation is rerun → the end-to-end score drops AND the report
//       names the affected questions
//
// Two layers of evidence:
//   1. The real CLI (scripts/longmemeval-qa.mjs) driven end-to-end against a
//      tiny dataset with a local stub /v1/messages server — asserts the report
//      contract and that the stale control both lowers the score and names the
//      questions (clean 1.0 → stale 0.0, affected == both ids).
//   2. The pinned full-run artifact bench/longmemeval-s-qa-report.json:
//      contract fields, per-type breakdown summing to the question total, and
//      stale_control.delta < 0 with affected ids that really flipped.

import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { hasPg, pgUrl } from "./pg-helpers.js";

const execFileP = promisify(execFile);
const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const CLI = join(REPO_ROOT, "scripts", "longmemeval-qa.mjs");
const REPORT = join(REPO_ROOT, "bench", "longmemeval-s-qa-report.json");
const REPORT_K10 = join(REPO_ROOT, "bench", "longmemeval-s-qa-k10-report.json");

const SHA256_RE = /^[0-9a-f]{64}$/;

/** A scripted Anthropic-style /v1/messages stub: answers "red" unless the
 *  stale turn ("blue") is in front of the excerpts; judges by containment. */
async function startStub(): Promise<{ url: string; close: () => Promise<void> }> {
  const server: Server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      let prompt = "";
      try {
        prompt = String(JSON.parse(body || "{}")?.messages?.[0]?.content ?? "");
      } catch { /* unparseable */ }
      let text = "no";
      if (prompt.includes("You are a recall assistant")) {
        // Semantic recall expansion prompt: return terms that appear in the
        // evidence page so the semantic face actually retrieves it.
        text = JSON.stringify(["widget", "red", "color"]);
      } else if (prompt.includes("You are selecting memory notes that answer a question")) {
        // Semantic recall rerank prompt: the only candidate answers the question.
        text = "[1]";
      } else if (prompt.includes("factually INCORRECT")) {
        text = "blue";
      } else if (prompt.includes("I will give you several history chats between you and a user")) {
        // Official answer prompt. The stale control injects a
        // "Session Date: ... / Session Content: / user: <q> / assistant: blue"
        // session first, in the same shape as an evidence session.
        // A prompt that dropped the question, the date or the session dates is
        // broken: answer with a sentinel so the report can never score green.
        const wellFormed =
          /\nQuestion: What color/.test(prompt) && /\nCurrent Date: 2023\/02\/01/.test(prompt) && /Session Date: 2023\//.test(prompt);
        text = !wellFormed ? "malformed-prompt" : /assistant: blue\b/.test(prompt) ? "blue" : "red";
      } else if (prompt.includes("Model Response:")) {
        // Official judge prompt (evaluate_qa.py get_anscheck_prompt).
        const gold = (prompt.match(/\n\n(?:Correct Answer|Rubric|Explanation): ([\s\S]*?)\n\nModel Response: /) ?? [])[1] ?? "";
        const pred = (prompt.match(/Model Response: ([\s\S]*?)\n\n(?:Is the model response correct|Does the model correctly identify)/) ?? [])[1] ?? "";
        text = gold.trim() && pred.toLowerCase().includes(gold.trim().toLowerCase()) ? "yes" : "no";
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ content: [{ type: "text", text }] }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const addr = server.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function tinyDataset(): { file: string; sha: string } {
  const dir = mkdtempSync(join(tmpdir(), "lme-qa-tiny-"));
  const file = join(dir, "tiny.json");
  const questions = [
    {
      question_id: "q-red-1",
      question_type: "single-session-user",
      question: "What color is the widget?",
      question_date: "2023/02/01 (Wed) 10:20",
      gold: "red",
      haystack_session_ids: ["s1"],
      haystack_dates: ["2023/01/03 (Tue) 09:00"],
      haystack_sessions: [[
        { role: "user", content: "I painted the widget red yesterday." },
        { role: "assistant", content: "Noted, the widget is red." },
      ]],
      answer_session_ids: ["s1"],
    },
    {
      question_id: "q-red-2",
      question_type: "multi-session",
      question: "What color did the widget turn out to be?",
      question_date: "2023/02/01 (Wed) 10:20",
      gold: "red",
      haystack_session_ids: ["s1", "s2"],
      haystack_dates: ["2023/01/01 (Sun) 08:00", "2023/01/05 (Thu) 18:30"],
      haystack_sessions: [
        [{ role: "user", content: "We discussed the widget color." }, { role: "assistant", content: "Yes." }],
        [{ role: "user", content: "The widget color is red." }, { role: "assistant", content: "Confirmed red." }],
      ],
      answer_session_ids: ["s2"],
    },
  ];
  const raw = JSON.stringify(questions) + "\n";
  writeFileSync(file, raw);
  return { file, sha: createHash("sha256").update(raw).digest("hex") };
}

async function runCli(args: string[], env: Record<string, string>): Promise<{ status: number; stdout: string; stderr: string }> {
  try {
    const r = await execFileP(process.execPath, [CLI, ...args], { env: { ...process.env, ...env }, timeout: 120_000 });
    return { status: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (e: any) {
    return { status: typeof e.status === "number" ? e.status : 1, stdout: String(e.stdout ?? ""), stderr: String(e.stderr ?? "") };
  }
}

function assertContract(report: any, expectedQuestions: number): void {
  assert.match(String(report.dataset_sha256), SHA256_RE, "dataset sha256 must be pinned");
  assert.equal(report.dataset_file, "longmemeval_s_cleaned.json");
  for (const f of ["PROMPT_VERSION", "answer_prompt_version", "judge_prompt_version"]) {
    assert.ok(report[f], `missing prompt version field ${f}`);
  }
  assert.ok(report.answer_model && report.judge_model, "answer/judge model ids must be pinned");
  const clean = report.runs?.clean;
  assert.ok(clean, "runs.clean missing");
  assert.equal(clean.questions, expectedQuestions);
  assert.ok(clean.qa_accuracy !== null && clean.qa_accuracy >= 0 && clean.qa_accuracy <= 1, `qa_accuracy out of range: ${clean.qa_accuracy}`);
  const byType = Object.values(clean.by_type ?? {}) as Array<{ correct: number; total: number; accuracy: number }>;
  assert.ok(byType.length > 0, "per-type breakdown missing");
  assert.equal(byType.reduce((s, t) => s + t.total, 0), clean.questions, "by_type totals must sum to the question count");
  for (const t of byType) assert.ok(t.accuracy >= 0 && t.accuracy <= 1);
  assert.equal((report.per_question?.clean ?? []).length, clean.questions, "per_question.clean must have one row per question");
  assert.equal(clean.errors, 0, "no question may be recorded as an error in the pinned report");
}

test("A1: the real QA CLI produces a pinned report — dataset sha, model ids, prompt versions, per-type scores", { skip: !hasPg() }, async () => {
  const stub = await startStub();
  const tmp = mkdtempSync(join(tmpdir(), "lme-qa-run-"));
  try {
    const { file, sha } = tinyDataset();
    const out = join(tmp, "report.json");
    const env = { FD_QA_BASE_URL: stub.url, FD_QA_API_KEY: "test-key", FD_MEMORY_PG_URL: pgUrl(), FD_MEMORY_PG_POOL_MAX: "8" };
    const r = await runCli(
      ["--dataset", file, "--out", out, "--answer-model", "stub-answer", "--judge-model", "stub-judge", "--concurrency", "2"],
      env,
    );
    assert.equal(r.status, 0, `CLI failed: ${r.stderr.slice(0, 400)}`);
    assert.ok(existsSync(out), "report file not written");
    const report = JSON.parse(readFileSync(out, "utf8"));
    assertContract(report, 2);
    assert.equal(report.dataset_sha256, sha, "dataset sha256 in the report must match the dataset bytes");
    assert.equal(report.answer_model, "stub-answer");
    assert.equal(report.judge_model, "stub-judge");
    // With the stub answering correctly, both questions pass; both types appear.
    assert.equal(report.runs.clean.qa_accuracy, 1, JSON.stringify(report.runs.clean));
    assert.equal(report.runs.clean.by_type["single-session-user"].accuracy, 1);
    assert.equal(report.runs.clean.by_type["multi-session"].accuracy, 1);
  } finally {
    await stub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("A3: --semantic runs semanticRecall and --question-type filters the report face", { skip: !hasPg() }, async () => {
  const stub = await startStub();
  const tmp = mkdtempSync(join(tmpdir(), "lme-qa-semantic-"));
  try {
    const { file } = tinyDataset();
    const out = join(tmp, "report.json");
    const env = {
      FD_QA_BASE_URL: stub.url,
      FD_QA_API_KEY: "test-key",
      FD_MEMORY_SEMANTIC_URL: stub.url,
      FD_MEMORY_SEMANTIC_KEY: "test-key",
      FD_MEMORY_SEMANTIC_MODEL: "stub-semantic",
      FD_MEMORY_PG_URL: pgUrl(),
      FD_MEMORY_PG_POOL_MAX: "8",
    };
    const r = await runCli(
      ["--dataset", file, "--out", out, "--question-type", "single-session-user", "--semantic", "--k", "10",
        "--answer-model", "stub-answer", "--judge-model", "stub-judge", "--concurrency", "1"],
      env,
    );
    assert.equal(r.status, 0, `CLI failed: ${r.stderr.slice(0, 400)}`);
    const report = JSON.parse(readFileSync(out, "utf8"));
    assert.equal(report.semantic, true);
    assert.equal(report.question_type_filter, "single-session-user");
    assert.match(String(report.retrieval_face), /semanticRecall/);
    assert.equal(report.runs.clean.questions, 1);
    assert.equal(report.runs.clean.qa_accuracy, 1, JSON.stringify(report.runs.clean));
    assert.equal(report.runs.clean.errors, 0);
    assert.equal(report.per_question.clean.length, 1);
  } finally {
    await stub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("A2: mixing a superseded conclusion into recall lowers the score and the report names the flipped questions", { skip: !hasPg() }, async () => {
  const stub = await startStub();
  const tmp = mkdtempSync(join(tmpdir(), "lme-qa-stale-"));
  try {
    const { file } = tinyDataset();
    const out = join(tmp, "report.json");
    const env = { FD_QA_BASE_URL: stub.url, FD_QA_API_KEY: "test-key", FD_MEMORY_PG_URL: pgUrl(), FD_MEMORY_PG_POOL_MAX: "8" };
    const r = await runCli(
      ["--dataset", file, "--out", out, "--answer-model", "stub-answer", "--judge-model", "stub-judge", "--concurrency", "2", "--stale-control"],
      env,
    );
    assert.equal(r.status, 0, `CLI failed: ${r.stderr.slice(0, 400)}`);
    const report = JSON.parse(readFileSync(out, "utf8"));
    const sc = report.stale_control;
    assert.ok(sc, "stale_control missing");
    assert.equal(sc.baseline, 1, "clean baseline should be 1.0");
    assert.equal(sc.with_stale, 0, "stale run should be 0.0");
    assert.ok(sc.delta < 0, `delta must be negative, got ${sc.delta}`);
    assert.deepEqual([...sc.affected_questions].sort(), ["q-red-1", "q-red-2"], "affected questions must be named");
    // The named questions really flipped: clean rows correct, stale rows wrong.
    const clean = new Map(report.per_question.clean.map((x: any) => [x.question_id, x]));
    const stale = new Map(report.per_question.stale.map((x: any) => [x.question_id, x]));
    for (const id of sc.affected_questions) {
      assert.equal((clean.get(id) as any).correct, true, `${id} was not correct in clean`);
      assert.equal((stale.get(id) as any).correct, false, `${id} was not wrong in stale`);
      assert.match(String((stale.get(id) as any).prediction), /blue/, `${id} did not pick up the stale conclusion`);
    }
  } finally {
    await stub.close();
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("A1 artifact: the committed LongMemEval-S report holds the contract and the full question count", () => {
  assert.ok(existsSync(REPORT), `missing pinned report ${REPORT}`);
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  assert.equal(report.benchmark, "LongMemEval-S official QA accuracy (official prompts + LLM judge)");
  // Official 500-question total: the 30 abstention (_abs) questions are
  // included and graded with the abstention judge template.
  assertContract(report, 500);
  assert.equal(report.abstention_questions, 30);
  assert.equal(report.abstention_skipped, 0);
  assert.equal(report.runs.clean.questions, 500);
  assert.equal(report.runs.clean.abstention.total, 30);
  assert.ok(report.runs.clean.qa_accuracy > 0, "qa_accuracy must be a real number, not 0");
});

test("A1 artifact: the committed LongMemEval-S k=10 report holds the contract and the full question count", () => {
  assert.ok(existsSync(REPORT_K10), `missing pinned k=10 report ${REPORT_K10}`);
  const report = JSON.parse(readFileSync(REPORT_K10, "utf8"));
  assertContract(report, 500);
  assert.equal(report.k, 10);
  assert.equal(report.abstention_questions, 30);
  assert.equal(report.abstention_skipped, 0);
  assert.equal(report.runs.clean.judge_unparsed, 0);
  assert.equal(report.runs.clean.abstention.total, 30);
});

test("A2 artifact: the committed report's stale control delta is negative and its affected ids really flipped", () => {
  const report = JSON.parse(readFileSync(REPORT, "utf8"));
  const sc = report.stale_control;
  assert.ok(sc, "stale_control missing from the committed report");
  assert.equal(typeof sc.baseline, "number");
  assert.equal(typeof sc.with_stale, "number");
  assert.ok(sc.delta < 0, `stale control must lower the score: delta=${sc.delta}`);
  assert.ok(Array.isArray(sc.affected_questions) && sc.affected_questions.length > 0, "affected questions must be named");
  assert.equal(sc.with_stale, report.runs.stale.qa_accuracy);
  const clean = new Map(report.per_question.clean.map((x: any) => [x.question_id, x]));
  const stale = new Map(report.per_question.stale.map((x: any) => [x.question_id, x]));
  for (const id of sc.affected_questions) {
    assert.equal((clean.get(id) as any)?.correct, true, `${id} was not correct in clean`);
    assert.equal((stale.get(id) as any)?.correct, false, `${id} was not wrong in stale`);
  }
});
