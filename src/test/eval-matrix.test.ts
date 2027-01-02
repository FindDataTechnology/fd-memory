// Cross-domain evaluation matrix (`memory-eval-matrix/1`) normalizes the
// existing LongMemEval QA, domain retrieval and code retrieval reports so one
// coverage view shows measured metrics and missing slices.

import { test } from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { buildEvalMatrix, loadEvalMatrix } from "../eval-matrix.js";

const bench = (name: string) => fileURLToPath(new URL(`../../bench/${name}`, import.meta.url));

test("eval-matrix joins LongMemEval QA, domain retrieval and code retrieval into one coverage view", () => {
  const m = loadEvalMatrix({
    longMemoryQa: bench("longmemeval-s-qa-report.json"),
    domainRetrieval: bench("domain-eval-report.json"),
    codeRetrieval: bench("code-memory-live-vector-report.json"),
    now: new Date("2027-01-02T00:00:00Z"),
  });
  assert.equal(m.schema, "memory-eval-matrix/1");
  assert.equal(m.generated_at, "2027-01-02T00:00:00.000Z");
  assert.equal(m.long_memory_qa?.questions, 500);
  assert.equal(m.long_memory_qa?.qa_accuracy, 0.684);
  assert.equal(m.long_memory_qa?.abstention.total, 30);
  assert.equal(m.long_memory_qa?.evidence_retrieval.questions, 500);
  assert.ok((m.long_memory_qa?.evidence_retrieval.hit_at_k ?? 0) > 0, "evidence hit@k");

  assert.equal(m.domain_qa, null);
  assert.equal(m.domain_retrieval?.aggregate.questions, 15);
  assert.deepEqual(m.domain_retrieval?.domains.map((d) => d.domain), ["finance", "legal", "erp", "content", "research"]);
  assert.equal(m.domain_retrieval?.domains[0].hit_at_k, 1);
  assert.equal(m.domain_retrieval?.domains[4].hit_at_k, 1);

  assert.equal(m.code_retrieval?.variants.length, 4);
  assert.equal(m.code_retrieval?.active_variant, "keyword+vector+graph");
  assert.equal(m.code_retrieval?.variants.find((v) => v.variant === "keyword+vector+graph")?.questions, 18);

  const byDomain = new Map(m.coverage.map((r) => [r.domain, r]));
  assert.equal(byDomain.get("long-memory-dialogue")?.status, "covered");
  assert.equal(byDomain.get("finance")?.status, "partial");
  assert.equal(byDomain.get("research")?.status, "partial");
  assert.equal(byDomain.get("code")?.status, "partial");
  assert.ok(m.gaps.includes("research: missing answer_qa"));
  assert.ok(!m.gaps.includes("research: missing retrieval, answer_qa"));
  assert.ok(m.gaps.includes("finance: missing answer_qa"));
  assert.ok(m.gaps.includes("code: missing answer_qa"));
});

test("eval-matrix folds the domain QA report into coverage", () => {
  const m = loadEvalMatrix({
    longMemoryQa: bench("longmemeval-s-qa-report.json"),
    domainRetrieval: bench("domain-eval-report.json"),
    domainQa: bench("domain-qa-report.json"),
    codeRetrieval: bench("code-memory-live-vector-report.json"),
    now: new Date("2027-01-02T00:00:00Z"),
  });
  assert.equal(m.domain_qa?.domains.length, 6);
  assert.equal(m.domain_qa?.domains.reduce((n, d) => n + d.questions, 0), m.domain_qa?.aggregate.questions);
  assert.ok((m.domain_qa?.aggregate.questions ?? 0) >= 20);
  assert.deepEqual(m.gaps, []);
  assert.ok(m.coverage.every((r) => r.status === "covered"), "every domain has retrieval + answer QA");
});

test("eval-matrix records missing sources as coverage gaps instead of inventing metrics", () => {
  const m = buildEvalMatrix({ requiredDomains: ["finance", "code"], now: new Date("2027-01-02T00:00:00Z") });
  assert.equal(m.long_memory_qa, null);
  assert.equal(m.domain_retrieval, null);
  assert.equal(m.code_retrieval, null);
  assert.deepEqual(m.gaps, ["finance: missing retrieval, answer_qa", "code: missing retrieval, answer_qa"]);
});

test("eval-matrix folds domain semantic retrieval and finance recompute reports", () => {
  const m = loadEvalMatrix({
    domainSemanticRetrieval: bench("domain-eval-semantic-report.json"),
    financeRecompute: bench("finance-recompute-report.json"),
    now: new Date("2027-01-02T00:00:00Z"),
  });
  assert.equal(m.domain_semantic_retrieval?.domains.length, 5);
  assert.equal(m.domain_semantic_retrieval?.aggregate.questions, 15);
  assert.match(m.domain_semantic_retrieval?.retrieval_face ?? "", /vector/);
  assert.ok(m.domain_semantic_retrieval?.embedding_model.includes("Qwen"));
  assert.equal(m.finance_recompute?.summary.total, 12);
  assert.equal(m.finance_recompute?.summary.failed, 0);
  assert.equal(m.finance_recompute?.summary.timepoint_guard_rate, 1);
});

test("eval-matrix folds the synthetic finance-notes corpus report", () => {
  const m = loadEvalMatrix({ financeNotes: bench("finance-notes-report.json"), now: new Date("2027-01-02T00:00:00Z") });
  assert.equal(m.finance_notes?.corpus.pages, 41);
  assert.equal(m.finance_notes?.corpus.cases, 40);
  assert.equal(m.finance_notes?.corpus.semantic_cases, 12);
  assert.equal(m.finance_notes?.corpus.synthetic, true);
  assert.equal(m.finance_notes?.recompute.total, 40);
  assert.equal(m.finance_notes?.recompute.failed, 0);
  assert.equal(m.finance_notes?.retrieval.keyword?.questions, 40);
  assert.equal(m.finance_notes?.retrieval.keyword?.hit_at_k, 1);
  assert.equal(m.finance_notes?.retrieval.semantic?.questions, 12);
  assert.equal(m.finance_notes?.retrieval.semantic?.hit_at_k, 1);
  assert.ok((m.finance_notes?.retrieval.semantic?.embedding_model ?? "").includes("Qwen"));
});
