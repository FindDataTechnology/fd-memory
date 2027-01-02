// Larger finance report + notes corpus evaluation (`finance-notes-report/1`).
//
// This benchmark is the research-boundary follow-up to domain-eval and
// finance-recompute: one multi-section synthetic annual report (41 statement
// and note pages) evaluated on both faces the finance recipe promises —
// profile-filtered retrieval over notes and point-in-time arithmetic
// recompute over the same corpus. It is deterministic and provenance-pinned;
// every company name and figure is fictional (not real listed-company filings)
// and the recompute half remains LLM-free.

import { evaluateDomain, type DomainEvalDomain, type DomainEvalDomainReport } from "./domain-eval.js";
import type { EmbedFn } from "./profile-recall.js";
import {
  evaluateFinanceRecompute,
  type FinanceRecomputeCase,
  type FinanceRecomputeReport,
} from "./finance-recompute-eval.js";

export interface FinanceNotesPage {
  slug: string;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
}

export interface FinanceNotesCase extends FinanceRecomputeCase {
  retrieval_query?: string;
  expected_paths: string[];
}

export interface FinanceNotesSemanticCase {
  query: string;
  expected_paths: string[];
}

export interface FinanceNotesDataset {
  schema: "finance-notes-eval/1";
  description?: string;
  provenance?: {
    synthetic?: boolean;
    entity?: string;
    disclaimer?: string;
    generator?: string;
  };
  domain: string;
  profile: string;
  title?: string;
  pages: FinanceNotesPage[];
  cases: FinanceNotesCase[];
  semantic_cases?: FinanceNotesSemanticCase[];
}

export interface FinanceNotesReport {
  schema: "finance-notes-report/1";
  dataset_sha256: string;
  generated_at: string;
  k: number;
  corpus: {
    pages: number;
    cases: number;
    semantic_cases: number;
    synthetic: boolean;
    provenance?: FinanceNotesDataset["provenance"];
  };
  retrieval: {
    keyword: Omit<DomainEvalDomainReport, "semantic">;
    semantic?: NonNullable<DomainEvalDomainReport["semantic"]>;
  };
  recompute: FinanceRecomputeReport;
}

function notePath(slug: string): string {
  const leaf = slug.split("/").pop() ?? slug;
  return leaf.endsWith(".md") ? leaf : `${leaf}.md`;
}

export async function evaluateFinanceNotesCorpus(
  datasetSha256: string,
  dataset: FinanceNotesDataset,
  recipe: unknown,
  opts: { k?: number; now?: Date; embed?: EmbedFn; project?: string } = {},
): Promise<FinanceNotesReport> {
  if (dataset?.schema !== "finance-notes-eval/1" || !Array.isArray(dataset.pages) || !Array.isArray(dataset.cases)) {
    throw new Error("finance-notes dataset must be { schema: 'finance-notes-eval/1', pages: [...], cases: [...] }");
  }
  if (!dataset.profile || !dataset.domain) throw new Error("finance-notes dataset needs profile and domain");
  if (dataset.pages.length === 0 || dataset.cases.length === 0) throw new Error("finance-notes dataset is empty");

  const slugs = new Set<string>();
  for (const p of dataset.pages) {
    if (!p.slug || !p.title || typeof p.body !== "string") throw new Error("finance-notes page needs slug/title/body");
    if (slugs.has(p.slug)) throw new Error(`finance-notes duplicate page slug: ${p.slug}`);
    slugs.add(p.slug);
  }
  const caseIds = new Set<string>();
  for (const c of dataset.cases) {
    if (!c.id || !c.question || !Array.isArray(c.expected_paths) || c.expected_paths.length === 0) {
      throw new Error(`finance-notes case ${c.id ?? "(missing id)"} needs question + expected_paths`);
    }
    if (caseIds.has(c.id)) throw new Error(`finance-notes duplicate case id: ${c.id}`);
    caseIds.add(c.id);
    for (const slug of c.expected_paths) {
      if (!slugs.has(slug)) throw new Error(`finance-notes case ${c.id} expects unknown page ${slug}`);
    }
    if (!c.input || !Array.isArray(c.input.facts) || !Array.isArray(c.input.checks) || !c.expect) {
      throw new Error(`finance-notes case ${c.id} needs input.facts/input.checks/expect`);
    }
  }
  for (const sc of dataset.semantic_cases ?? []) {
    if (!sc.query || !Array.isArray(sc.expected_paths) || sc.expected_paths.length === 0) {
      throw new Error("finance-notes semantic case needs query + expected_paths");
    }
    for (const slug of sc.expected_paths) {
      if (!slugs.has(slug)) throw new Error(`finance-notes semantic case expects unknown page ${slug}`);
    }
  }

  const domain: DomainEvalDomain = {
    profile: dataset.profile,
    domain: dataset.domain,
    source_instance: "finance-notes-corpus-synthetic",
    source_path: "bench/finance-notes-corpus.json",
    source_sha256: datasetSha256,
    title: dataset.title ?? "finance notes corpus",
    pages: dataset.pages,
    cases: dataset.cases.map((c) => ({
      query: c.retrieval_query ?? c.question,
      expected_paths: c.expected_paths.map(notePath),
    })),
    ...(dataset.semantic_cases?.length
      ? {
          semantic_cases: dataset.semantic_cases.map((c) => ({
            query: c.query,
            expected_paths: c.expected_paths.map(notePath),
          })),
        }
      : {}),
  };

  const k = Math.max(1, Math.floor(opts.k ?? 5));
  const domainReport = await evaluateDomain(datasetSha256, domain, recipe, {
    k,
    ...(opts.now ? { now: opts.now } : {}),
    ...(opts.embed ? { embed: opts.embed } : {}),
    project: opts.project ?? "domain-eval",
  });
  const { semantic, ...keyword } = domainReport;

  const recompute = evaluateFinanceRecompute(
    datasetSha256,
    {
      schema: "finance-recompute-eval/1",
      description: "Recompute slice of finance-notes-corpus (point-in-time arithmetic).",
      cases: dataset.cases.map((c) => ({
        id: c.id,
        question: c.question,
        as_of: c.as_of,
        claim_kind: c.claim_kind,
        input: c.input,
        expect: c.expect,
      })),
    },
    opts.now ?? new Date(),
  );

  return {
    schema: "finance-notes-report/1",
    dataset_sha256: datasetSha256,
    generated_at: (opts.now ?? new Date()).toISOString(),
    k,
    corpus: {
      pages: dataset.pages.length,
      cases: dataset.cases.length,
      semantic_cases: dataset.semantic_cases?.length ?? 0,
      synthetic: dataset.provenance?.synthetic === true,
      ...(dataset.provenance ? { provenance: dataset.provenance } : {}),
    },
    retrieval: { keyword, ...(semantic ? { semantic } : {}) },
    recompute,
  };
}
