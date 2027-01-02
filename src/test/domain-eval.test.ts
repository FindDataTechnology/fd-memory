// Domain memory recipe evaluation harness (`memory-domain-eval/1`).
// Verifies the provenance-pinned five-domain snapshot loads, ingests into an
// isolated root, declares each shipped recipe and scores profile-filtered
// keyword recall without leaking across domains.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { aggregateDomainReport, evaluateDomain, loadDomainEvalDataset } from "../domain-eval.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");
const BENCH = fileURLToPath(new URL("../../bench/domain-eval.json", import.meta.url));
const RECIPES = fileURLToPath(new URL("../../docs/memory-recipes", import.meta.url));

test("domain-eval ingests real five-domain solution snapshots and scores shipped recipes", async () => {
  PG();
  const datasetFile = BENCH;
  const dataset = loadDomainEvalDataset(datasetFile);
  assert.equal(dataset.domains.length, 5);
  const sha = createHash("sha256").update(readFileSync(datasetFile)).digest("hex");
  const reports = [];
  for (const domain of dataset.domains) {
    assert.match(domain.source_sha256, /^[0-9a-f]{64}$/);
    assert.ok(domain.pages.length >= (domain.domain === "research" ? 4 : 6), `${domain.profile} corpus pages`);
    const qaCases = domain.qa_cases ?? [];
    assert.equal(qaCases.length, 3, `${domain.profile} QA cases`);
    const slugs = new Set(domain.pages.map((p) => `domain-eval/corpus/${p.slug}.md`));
    for (const qc of qaCases) {
      for (const path of qc.expected_paths) assert.ok(slugs.has(path), `${qc.id} expected ${path}`);
    }
    const recipe = JSON.parse(readFileSync(join(RECIPES, `${domain.profile}.profile.json`), "utf8"));
    const report = await evaluateDomain(sha, domain, recipe, { k: 5 });
    assert.equal(report.questions, 3);
    assert.equal(report.pages_ingested, domain.pages.length);
    assert.equal(report.hit_at_1, 1, `${domain.profile} hit@1`);
    assert.equal(report.hit_at_k, 1, `${domain.profile} hit@5`);
    assert.equal(report.mrr, 1, `${domain.profile} MRR`);
    // All pages share one domain/audience, so every hit has admitted >= 1.
    assert.ok(report.cases.every((c) => c.admitted >= 1), `${domain.profile} admitted`);
    reports.push(report);
  }
  const aggregate = aggregateDomainReport(sha, 5, reports);
  assert.equal(aggregate.aggregate.questions, 15);
  assert.equal(aggregate.aggregate.hit_at_k, 1);
  assert.equal(aggregate.domains.map((d) => d.profile).join(","), "finance-facts,legal-dossier,erp-ops,content-preference,research-snapshot");
});
