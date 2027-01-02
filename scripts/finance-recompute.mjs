#!/usr/bin/env node
// Run the finance numeric-recompute benchmark against dist/domain-verify.js
// and write bench/finance-recompute-report.json. Exit 1 when any case fails.
//
// Usage: npm run build && node scripts/finance-recompute.mjs

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const datasetPath = resolve(root, "bench/finance-recompute.json");
const reportPath = resolve(root, "bench/finance-recompute-report.json");
const { evaluateFinanceRecompute } = await import(resolve(root, "dist/finance-recompute-eval.js"));
const raw = readFileSync(datasetPath);
const dataset = JSON.parse(raw.toString("utf8"));
const report = evaluateFinanceRecompute(createHash("sha256").update(raw).digest("hex"), dataset, new Date());
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
const s = report.summary;
console.log(`finance-recompute: ${s.passed}/${s.total} passed (verdict_accuracy=${s.verdict_accuracy.toFixed(3)}, wrong_claim_reject_rate=${s.wrong_claim_reject_rate.toFixed(3)}, timepoint_guard_rate=${s.timepoint_guard_rate.toFixed(3)}) -> ${reportPath}`);
process.exit(s.failed > 0 ? 1 : 0);
