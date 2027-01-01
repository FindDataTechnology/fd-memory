#!/usr/bin/env node
// Run the deterministic domain-verifier fixtures against dist/domain-verify.js
// and write bench/domain-verify-report.json. Exit 1 when any fixture fails.
//
// Usage: npm run build && node scripts/domain-verify.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const fixturesPath = resolve(root, "bench/domain-verify-fixtures.json");
const reportPath = resolve(root, "bench/domain-verify-report.json");

const mod = await import(resolve(root, "dist/domain-verify.js"));
const fixturesRaw = readFileSync(fixturesPath);
const fixtures = JSON.parse(fixturesRaw.toString("utf8"));
const fixturesSha256 = createHash("sha256").update(fixturesRaw).digest("hex");
if (fixtures?.schema !== "domain-verify-fixtures/1" || !Array.isArray(fixtures.cases)) {
  console.error(`invalid fixtures: expected schema domain-verify-fixtures/1 at ${fixturesPath}`);
  process.exit(1);
}

function runCase(c) {
  if (c.kind === "finance") return mod.verifyFinanceRestatement(c.input);
  if (c.kind === "legal") return mod.verifyLegalCitations(c.input);
  if (c.kind === "erp") return mod.verifyErpReadOnlyAction(c.input);
  if (c.kind === "preferences") return mod.verifyContentPreferences(c.input);
  throw new Error(`unknown fixture kind: ${c.kind}`);
}

const results = [];
let failed = 0;
for (const c of fixtures.cases) {
  let actual = null;
  let codes = [];
  let error = null;
  try {
    actual = runCase(c);
    const findings = Array.isArray(actual.findings)
      ? actual.findings
      : Array.isArray(actual.conflicts)
        ? actual.conflicts
        : [];
    codes = findings.map((f) => f.code);
  } catch (err) {
    error = String(err?.stack ?? err);
  }
  const expect = c.expect ?? {};
  const field = c.kind === "erp" ? "decision" : "verdict";
  const problems = [];
  if (error) problems.push(`threw: ${error}`);
  if (actual && expect[field] !== undefined && actual[field] !== expect[field]) {
    problems.push(`${field}: expected ${expect[field]}, got ${actual[field]}`);
  }
  for (const code of expect.findings_include ?? []) {
    if (!codes.includes(code)) problems.push(`missing finding code ${code}`);
  }
  const pass = problems.length === 0;
  if (!pass) failed += 1;
  results.push({
    id: c.id,
    domain: c.domain,
    kind: c.kind,
    expected: { [field]: expect[field], findings_include: expect.findings_include ?? [] },
    actual: actual ? { [field]: actual[field], findings: codes, ...(c.kind === "finance" ? { computed: actual.computed } : {}) } : null,
    pass,
    ...(pass ? {} : { problems }),
  });
}

const report = {
  schema: "domain-verify-report/1",
  generated_at: new Date().toISOString(),
  fixtures_sha256: fixturesSha256,
  summary: { total: results.length, passed: results.length - failed, failed },
  cases: results,
};
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
console.log(`domain-verify: ${report.summary.passed}/${report.summary.total} passed, ${failed} failed -> ${reportPath}`);
process.exit(failed > 0 ? 1 : 0);
