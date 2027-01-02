// Finance numeric-recompute evaluation (`finance-recompute-report/1`).
//
// The finance recipe promises "带时点的问答 + 复算对账". This eval pins the
// recompute half: a corpus of restatement claims over point-in-time facts
// (period / basis / unit / as_of) is run through the deterministic
// verifyFinanceRestatement primitive and compared with the expected verdict
// and finding codes. It is deliberately LLM-free and IO-free — answers are
// checked arithmetically, not judged by another model.

import { createHash } from "node:crypto";
import { verifyFinanceRestatement, type FinanceCheck, type FinanceFact } from "./domain-verify.js";

export interface FinanceRecomputeCase {
  id: string;
  question: string;
  as_of: string;
  /** correct = expected pass; wrong_claim = expected fail; timepoint/insufficient are subset labels. */
  claim_kind: "correct" | "wrong_claim" | "timepoint" | "insufficient";
  input: { facts: FinanceFact[]; checks: FinanceCheck[]; tolerance?: number };
  expect: { verdict: "pass" | "fail" | "insufficient_evidence"; findings_include?: string[] };
}

export interface FinanceRecomputeDataset {
  schema: "finance-recompute-eval/1";
  description?: string;
  cases: FinanceRecomputeCase[];
}

export interface FinanceRecomputeCaseResult {
  id: string;
  question: string;
  as_of: string;
  claim_kind: FinanceRecomputeCase["claim_kind"];
  expected: FinanceRecomputeCase["expect"];
  actual: { verdict: string; findings: string[]; computed?: Record<string, number | null> } | null;
  passed: boolean;
  problems?: string[];
}

export interface FinanceRecomputeReport {
  schema: "finance-recompute-report/1";
  dataset_sha256: string;
  generated_at: string;
  summary: {
    total: number;
    passed: number;
    failed: number;
    verdict_accuracy: number;
    correct_claims: number;
    correct_claim_pass_rate: number;
    wrong_claims: number;
    wrong_claim_reject_rate: number;
    timepoint_cases: number;
    timepoint_guard_rate: number;
    finding_recall: number;
  };
  cases: FinanceRecomputeCaseResult[];
}

export function evaluateFinanceRecompute(
  datasetSha256: string,
  dataset: FinanceRecomputeDataset,
  now: Date = new Date(),
): FinanceRecomputeReport {
  if (dataset?.schema !== "finance-recompute-eval/1" || !Array.isArray(dataset.cases)) {
    throw new Error("finance-recompute dataset must be { schema: 'finance-recompute-eval/1', cases: [...] }");
  }
  const results: FinanceRecomputeCaseResult[] = [];
  for (const c of dataset.cases) {
    let actual: FinanceRecomputeCaseResult["actual"] = null;
    let error: string | null = null;
    try {
      const r = verifyFinanceRestatement(c.input);
      actual = { verdict: r.verdict, findings: r.findings.map((f) => f.code), computed: r.computed };
    } catch (e) {
      error = String((e as Error)?.message ?? e);
    }
    const problems: string[] = [];
    if (error) problems.push(`threw: ${error}`);
    if (actual && actual.verdict !== c.expect.verdict) problems.push(`verdict: expected ${c.expect.verdict}, got ${actual.verdict}`);
    for (const code of c.expect.findings_include ?? []) {
      if (actual && !actual.findings.includes(code)) problems.push(`missing finding code ${code}`);
    }
    results.push({
      id: c.id,
      question: c.question,
      as_of: c.as_of,
      claim_kind: c.claim_kind,
      expected: c.expect,
      actual,
      passed: problems.length === 0,
      ...(problems.length ? { problems } : {}),
    });
  }
  const total = results.length;
  const passed = results.filter((r) => r.passed).length;
  const correct = results.filter((r) => r.claim_kind === "correct");
  const wrong = results.filter((r) => r.claim_kind === "wrong_claim");
  const timepoint = results.filter((r) => r.claim_kind === "timepoint");
  const expectedCodes = results.reduce((n, r) => n + (r.expected.findings_include?.length ?? 0), 0);
  const foundCodes = results.reduce((n, r) => n + (r.expected.findings_include ?? []).filter((code) => r.actual?.findings.includes(code)).length, 0);
  return {
    schema: "finance-recompute-report/1",
    dataset_sha256: datasetSha256,
    generated_at: now.toISOString(),
    summary: {
      total,
      passed,
      failed: total - passed,
      verdict_accuracy: total ? passed / total : 0,
      correct_claims: correct.length,
      correct_claim_pass_rate: correct.length ? correct.filter((r) => r.actual?.verdict === "pass").length / correct.length : 0,
      wrong_claims: wrong.length,
      wrong_claim_reject_rate: wrong.length ? wrong.filter((r) => r.actual?.verdict !== "pass").length / wrong.length : 0,
      timepoint_cases: timepoint.length,
      timepoint_guard_rate: timepoint.length ? timepoint.filter((r) => r.actual?.verdict === "fail" && r.actual.findings.includes("stale_fact")).length / timepoint.length : 0,
      finding_recall: expectedCodes ? foundCodes / expectedCodes : 1,
    },
    cases: results,
  };
}

export function financeRecomputeReportSha(report: FinanceRecomputeReport): string {
  return createHash("sha256").update(JSON.stringify(report)).digest("hex");
}
