// Finance time-point restatement / numeric-recompute benchmark.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { evaluateFinanceRecompute, type FinanceRecomputeDataset } from "../finance-recompute-eval.js";

const DATASET = fileURLToPath(new URL("../../bench/finance-recompute.json", import.meta.url));

test("finance recompute benchmark: correct claims pass, wrong/timepoint/insufficient cases reject with named findings", () => {
  const raw = readFileSync(DATASET);
  const dataset = JSON.parse(raw.toString("utf8")) as FinanceRecomputeDataset;
  const report = evaluateFinanceRecompute(createHash("sha256").update(raw).digest("hex"), dataset);
  assert.equal(report.schema, "finance-recompute-report/1");
  assert.equal(report.summary.total, 12);
  assert.equal(report.summary.failed, 0, JSON.stringify(report.cases.filter((c) => !c.passed), null, 1));
  assert.equal(report.summary.verdict_accuracy, 1);
  assert.equal(report.summary.correct_claim_pass_rate, 1);
  assert.equal(report.summary.wrong_claim_reject_rate, 1);
  assert.equal(report.summary.timepoint_guard_rate, 1);
  assert.equal(report.summary.finding_recall, 1);
  assert.ok(report.summary.correct_claims >= 4);
  assert.ok(report.summary.wrong_claims >= 5);
  assert.equal(report.summary.timepoint_cases, 1);
});

test("finance recompute benchmark catches a wrong oracle (no silent all-pass)", () => {
  const raw = readFileSync(DATASET);
  const dataset = JSON.parse(raw.toString("utf8")) as FinanceRecomputeDataset;
  const mutated = structuredClone(dataset);
  const c = mutated.cases.find((x) => x.id === "rev-sum-wrong")!;
  c.expect = { verdict: "pass" };
  const report = evaluateFinanceRecompute("mutated", mutated);
  assert.equal(report.summary.failed, 1);
  assert.match(report.cases.find((x) => x.id === "rev-sum-wrong")?.problems?.[0] ?? "", /verdict: expected pass/);
});
