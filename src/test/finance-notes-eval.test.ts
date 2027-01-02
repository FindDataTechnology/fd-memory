// Larger finance report + notes corpus evaluation (`finance-notes-eval/1`).
// Offline checks the synthetic 41-page / 40-case corpus, its recompute half,
// the committed report, and the semantic face through a fake embedder.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { evaluateFinanceNotesCorpus, type FinanceNotesDataset } from "../finance-notes-eval.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");
const CORPUS = fileURLToPath(new URL("../../bench/finance-notes-corpus.json", import.meta.url));
const REPORT = fileURLToPath(new URL("../../bench/finance-notes-report.json", import.meta.url));
const RECIPE = fileURLToPath(new URL("../../docs/memory-recipes/finance-facts.profile.json", import.meta.url));
const NOW = new Date("2027-01-01T00:00:00Z");

test("finance-notes benchmark: 41 synthetic pages, 40 cases recompute cleanly and keyword retrieval is near-perfect", async () => {
  PG();
  const raw = readFileSync(CORPUS);
  const dataset = JSON.parse(raw.toString("utf8")) as FinanceNotesDataset;
  assert.equal(dataset.schema, "finance-notes-eval/1");
  assert.equal(dataset.provenance?.synthetic, true, "corpus is explicitly synthetic fiction");
  assert.equal(dataset.pages.length, 41);
  assert.equal(dataset.cases.length, 40);
  assert.equal(dataset.semantic_cases?.length, 12);
  assert.equal(new Set(dataset.pages.map((p) => p.slug)).size, 41);
  assert.equal(new Set(dataset.cases.map((c) => c.id)).size, 40);
  const slugs = new Set(dataset.pages.map((p) => p.slug));
  for (const c of dataset.cases) {
    assert.ok(c.retrieval_query && c.retrieval_query.length <= 80, `${c.id} has a short retrieval_query`);
    for (const s of c.expected_paths) assert.ok(slugs.has(s), `${c.id} expects known page ${s}`);
  }
  const recipe = JSON.parse(readFileSync(RECIPE, "utf8"));
  const sha = createHash("sha256").update(raw).digest("hex");
  const report = await evaluateFinanceNotesCorpus(sha, dataset, recipe, { k: 5, now: NOW });
  assert.equal(report.schema, "finance-notes-report/1");
  assert.equal(report.corpus.pages, 41);
  assert.equal(report.corpus.cases, 40);
  assert.equal(report.corpus.semantic_cases, 12);
  assert.equal(report.corpus.synthetic, true);
  assert.equal(report.recompute.summary.total, 40);
  assert.equal(report.recompute.summary.failed, 0, JSON.stringify(report.recompute.cases.filter((c) => !c.passed).slice(0, 3), null, 1));
  assert.equal(report.recompute.summary.verdict_accuracy, 1);
  assert.ok(report.retrieval.keyword.hit_at_k >= 0.999, `keyword hit@5=${report.retrieval.keyword.hit_at_k}`);
  assert.equal(report.retrieval.semantic, undefined, "no embedder means keyword-only report");

  const committed = JSON.parse(readFileSync(REPORT, "utf8"));
  assert.equal(committed.dataset_sha256, sha, "committed report matches the checked-in corpus bytes");
  assert.equal(committed.recompute.summary.failed, 0);
  assert.ok(committed.retrieval.keyword.hit_at_1 >= 0.999, `committed keyword hit@1=${committed.retrieval.keyword.hit_at_1}`);
  assert.ok(committed.retrieval.semantic?.hit_at_k >= 0.999, `committed semantic hit@5=${committed.retrieval.semantic?.hit_at_k}`);
});

test("finance-notes semantic face embeds notes and scores pure-vector recall through the pipeline", async () => {
  PG();
  const full = JSON.parse(readFileSync(CORPUS, "utf8")) as FinanceNotesDataset;
  const revenue = full.pages.find((p) => p.slug === "note-revenue-disaggregation-2026")!;
  const cost = full.pages.find((p) => p.slug === "note-cost-breakdown-2026")!;
  const baseCase = full.cases.find((c) => c.id === "annual-product-revenue-sum")!;
  const dataset: FinanceNotesDataset = {
    schema: "finance-notes-eval/1",
    domain: full.domain,
    profile: full.profile,
    pages: [revenue, cost],
    cases: [{ ...baseCase, expected_paths: [revenue.slug] }],
    semantic_cases: [
      { query: "分产品收入构成", expected_paths: [revenue.slug] },
      { query: "成本构成直接材料", expected_paths: [cost.slug] },
    ],
  };
  const recipe = JSON.parse(readFileSync(RECIPE, "utf8"));
  const vec = (text: string): number[] => (text.includes("成本") ? [0, 1, 0] : text.includes("收入") ? [1, 0, 0] : [0, 0, 1]);
  let embedCalls = 0;
  const embed = async (texts: string[]) => {
    embedCalls += 1;
    return { vectors: texts.map(vec), model: "fake-embed/3d", tokens: texts.length };
  };
  const report = await evaluateFinanceNotesCorpus("unit-sha", dataset, recipe, { k: 2, now: NOW, embed });
  assert.ok(report.retrieval.semantic, "semantic face present");
  assert.equal(report.retrieval.semantic?.embedding_model, "fake-embed/3d");
  assert.equal(report.retrieval.semantic?.hit_at_1, 1);
  assert.equal(report.retrieval.semantic?.hit_at_k, 1);
  assert.equal(report.retrieval.semantic?.mrr, 1);
  assert.equal(report.recompute.summary.failed, 0);
  assert.ok(embedCalls >= 2, "page batch + query embeddings");
});

test("finance-notes benchmark rejects duplicate pages and unknown expected paths", async () => {
  const full = JSON.parse(readFileSync(CORPUS, "utf8")) as FinanceNotesDataset;
  const recipe = JSON.parse(readFileSync(RECIPE, "utf8"));
  const dup = structuredClone(full);
  dup.pages.push(structuredClone(dup.pages[0]));
  await assert.rejects(() => evaluateFinanceNotesCorpus("x", dup, recipe), /duplicate page slug/);
  const bad = structuredClone(full);
  bad.cases[0].expected_paths = ["no-such-page"];
  await assert.rejects(() => evaluateFinanceNotesCorpus("x", bad, recipe), /expects unknown page/);
});
