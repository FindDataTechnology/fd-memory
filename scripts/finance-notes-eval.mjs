#!/usr/bin/env node
// Run the larger finance report + notes corpus benchmark against
// dist/finance-notes-eval.js and write bench/finance-notes-report.json.
// Exit 1 when any recompute case fails or retrieval misses are below any
// configured gate (no hard gate by default: this is a benchmark report).
//
// Usage:
//   npm run build && node scripts/finance-notes-eval.mjs
//   npm run build && node scripts/finance-notes-eval.mjs --semantic
//     (requires FD_MEMORY_DISTILLER_URL + DISTILLER_SHARED_TOKEN + FD_MEMORY_EMBED=on)

import { readFileSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const argValue = (flag, fallback) => {
  const i = process.argv.indexOf(flag);
  return i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--") ? process.argv[i + 1] : fallback;
};
const datasetPath = resolve(root, argValue("--dataset", "bench/finance-notes-corpus.json"));
const reportPath = resolve(root, argValue("--out", "bench/finance-notes-report.json"));
const recipePath = resolve(root, argValue("--recipe", "docs/memory-recipes/finance-facts.profile.json"));
const k = Number(argValue("--k", "5")) || 5;
const semantic = process.argv.includes("--semantic");

const { evaluateFinanceNotesCorpus } = await import(resolve(root, "dist/finance-notes-eval.js"));
const { profileEmbedFromEnv } = await import(resolve(root, "dist/profile-recall.js"));
const embed = semantic ? profileEmbedFromEnv() : null;
if (semantic && !embed) {
  console.error("--semantic needs an embed lane: set FD_MEMORY_DISTILLER_URL (and DISTILLER_SHARED_TOKEN) with FD_MEMORY_EMBED not off");
  process.exit(2);
}
const raw = readFileSync(datasetPath);
const dataset = JSON.parse(raw.toString("utf8"));
const recipe = JSON.parse(readFileSync(recipePath, "utf8"));
const report = await evaluateFinanceNotesCorpus(createHash("sha256").update(raw).digest("hex"), dataset, recipe, {
  k,
  now: new Date(),
  ...(embed ? { embed } : {}),
});
writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
const r = report.recompute;
const kw = report.retrieval.keyword;
const sem = report.retrieval.semantic;
const fmt = (x) => (typeof x === "number" ? x.toFixed(3) : String(x));
console.log(
  `finance-notes: ${r.summary.passed}/${r.summary.total} recompute passed (verdict_accuracy=${fmt(r.summary.verdict_accuracy)}), ` +
  `keyword hit@1=${fmt(kw.hit_at_1)} hit@${k}=${fmt(kw.hit_at_k)} mrr=${fmt(kw.mrr)} recall@${k}=${fmt(kw.recall_at_k)}` +
  (sem ? `, semantic hit@1=${fmt(sem.hit_at_1)} hit@${k}=${fmt(sem.hit_at_k)} mrr=${fmt(sem.mrr)} recall@${k}=${fmt(sem.recall_at_k)}` : "") +
  ` -> ${reportPath}`,
);
process.exit(r.summary.failed > 0 ? 1 : 0);
