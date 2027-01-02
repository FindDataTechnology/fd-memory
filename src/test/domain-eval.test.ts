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
import { aggregateDomainReport, aggregateDomainSemanticReport, evaluateDomain, loadDomainEvalDataset } from "../domain-eval.js";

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

test("domain-eval semantic face embeds the corpus into page_vectors and scores a pure-vector profile", async () => {
  PG();
  const domain = {
    profile: "finance-facts",
    domain: "finance",
    source_instance: "unit-test",
    source_path: "unit-test.json",
    source_sha256: "0".repeat(64),
    title: "tiny semantic domain",
    pages: [
      { slug: "revenue", title: "收入确认规则", body: "缺少数字时不得凭印象估算。", metadata: { domain: "finance", relation: "fact", audience: "team" } },
      { slug: "contract", title: "合同修订导出", body: "合同痕迹以文件级修订生成。", metadata: { domain: "finance", relation: "note", audience: "team" } },
    ],
    cases: [{ query: "收入确认", expected_paths: ["domain-eval/corpus/revenue.md"] }],
    semantic_cases: [
      { query: "缺数据怎么办", expected_paths: ["domain-eval/corpus/revenue.md"] },
      { query: "合同痕迹怎么生成", expected_paths: ["domain-eval/corpus/contract.md"] },
    ],
  };
  const recipe = JSON.parse(readFileSync(join(RECIPES, "finance-facts.profile.json"), "utf8"));
  const web = (text: string): number[] => (text.includes("收入") || text.includes("缺数据") ? [1, 0, 0, 0] : text.includes("合同") ? [0, 1, 0, 0] : [0, 0, 1, 0]);
  let embedCalls = 0;
  const embed = async (texts: string[]) => {
    embedCalls += 1;
    return { vectors: texts.map(web), model: "fake-embed/4d", tokens: texts.length };
  };
  const report = await evaluateDomain("unit-sha", domain as never, recipe, { k: 2, embed });
  assert.ok(report.semantic, "semantic report present");
  assert.equal(report.semantic.pages_embedded, 2);
  assert.equal(report.semantic.embedding_model, "fake-embed/4d");
  assert.equal(report.semantic.questions, 2);
  assert.equal(report.semantic.hit_at_1, 1);
  assert.equal(report.semantic.hit_at_k, 1);
  assert.equal(report.semantic.mrr, 1);
  assert.ok(embedCalls >= 3, "1 page batch + 1 query embedding per semantic case");
  const aggregate = aggregateDomainSemanticReport("unit-sha", 2, [report]);
  assert.equal(aggregate?.aggregate.questions, 2);
  assert.equal(aggregate?.aggregate.hit_at_k, 1);
  assert.equal(aggregate?.embedding_model, "fake-embed/4d");
});
