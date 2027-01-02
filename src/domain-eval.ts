// Domain memory recipe evaluation (`memory-domain-eval/1`).
//
// Ingests a snapshot of real domain documents (with provenance hashes) into a
// throwaway root, declares the shipped memory-profile/1 recipe, and measures
// retrieval hit@1 / hit@k / MRR / recall@k through the profile-filtered
// recall path. It makes no claim about semantic/vector quality: those faces
// are measured separately (LongMemEval preference + code-memory A3).

import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "./store.js";
import { newPage } from "./okf.js";

export interface DomainEvalPage {
  slug: string;
  title: string;
  body: string;
  metadata: Record<string, unknown>;
}

export interface DomainEvalCase {
  query: string;
  expected_paths: string[];
}

export interface DomainQaCase {
  id: string;
  question: string;
  reference_answer: string;
  expected_paths: string[];
}

export interface DomainEvalDomain {
  profile: string;
  domain: string;
  source_instance: string;
  source_path: string;
  source_sha256: string;
  title: string;
  version?: string;
  pages: DomainEvalPage[];
  cases: DomainEvalCase[];
  /** Optional end-to-end answer-QA cases consumed by scripts/domain-qa.mjs. */
  qa_cases?: DomainQaCase[];
}

export interface DomainEvalDataset {
  schema: "memory-domain-eval/1";
  description?: string;
  domains: DomainEvalDomain[];
}

export interface DomainEvalCaseResult {
  query: string;
  expected_paths: string[];
  returned_paths: string[];
  ranks: number[];
  hit_at_1: boolean;
  hit_at_k: boolean;
  mrr: number;
  recall_at_k: number;
  admitted: number;
  excluded: number;
}

export interface DomainEvalDomainReport {
  profile: string;
  domain: string;
  source_instance: string;
  source_sha256: string;
  pages_ingested: number;
  questions: number;
  hit_at_1: number;
  hit_at_k: number;
  mrr: number;
  recall_at_k: number;
  cases: DomainEvalCaseResult[];
}

export interface DomainEvalReport {
  schema: "memory-domain-eval-report/1";
  dataset_sha256: string;
  k: number;
  retrieval_face: "profile keyword recall (recallWithProfile)";
  domains: DomainEvalDomainReport[];
  aggregate: { questions: number; hit_at_1: number; hit_at_k: number; mrr: number; recall_at_k: number };
}

export function loadDomainEvalDataset(file: string): DomainEvalDataset {
  const raw = readFileSync(file, "utf8");
  const data = JSON.parse(raw) as DomainEvalDataset;
  if (!data || data.schema !== "memory-domain-eval/1" || !Array.isArray(data.domains)) {
    throw new Error("domain-eval dataset must be { schema: 'memory-domain-eval/1', domains: [...] }");
  }
  for (const d of data.domains) {
    if (!d.profile || !d.domain || !Array.isArray(d.pages) || !Array.isArray(d.cases)) {
      throw new Error(`domain-eval domain invalid: ${JSON.stringify(d.profile ?? d.domain)}`);
    }
  }
  return data;
}

function scoreCase(ranks: number[], k: number): { hit_at_1: boolean; hit_at_k: boolean; mrr: number; recall_at_k: number } {
  const hit1 = ranks.some((r) => r === 1);
  const hitK = ranks.some((r) => r >= 1 && r <= k);
  const first = ranks.find((r) => r >= 1 && r <= k);
  const mrr = first ? 1 / first : 0;
  const recall = ranks.length ? ranks.filter((r) => r >= 1 && r <= k).length / ranks.length : 0;
  return { hit_at_1: hit1, hit_at_k: hitK, mrr, recall_at_k: recall };
}

/**
 * Evaluate one domain recipe in an isolated root (purged afterwards). `recipe`
 * is the raw memory-profile/1 JSON; `dataset` provides pages + queries.
 */
export async function evaluateDomain(
  datasetSha256: string,
  domain: DomainEvalDomain,
  recipe: unknown,
  opts: { k?: number; now?: Date; project?: string } = {},
): Promise<DomainEvalDomainReport> {
  const k = Math.max(1, Math.floor(opts.k ?? 5));
  const project = opts.project ?? "domain-eval";
  const dataDir = mkdtempSync(join(tmpdir(), "fd-memory-domain-eval-"));
  const rootKey = `u-domain-eval-${process.pid}-${createHash("sha256").update(domain.profile + dataDir).digest("hex").slice(0, 8)}`;
  let root: StoreRoot | null = null;
  try {
    root = new StoreRoot(dataDir, rootKey);
    root.ensureProject(project);
    root.declareMemoryProfile(recipe);
    for (const page of domain.pages) {
      root.writePage(
        project,
        "corpus",
        page.slug,
        newPage("note", page.title, page.body, {
          metadata: page.metadata,
          sources: [`domain-eval:${domain.source_instance}`],
        }),
      );
    }
    const cases: DomainEvalCaseResult[] = [];
    const now = opts.now ?? new Date("2027-01-01T00:00:00Z");
    for (const c of domain.cases) {
      const out = root.recallWithProfile(c.query, domain.profile, { limit: k, projects: [project], now });
      const returned = out.results.map((r) => String(r.path));
      const expected = c.expected_paths.map((p) => `${project}/corpus/${p.split("/").pop()}`);
      const ranks = expected.map((e) => {
        const i = returned.indexOf(e);
        return i < 0 ? 0 : i + 1;
      });
      const sc = scoreCase(ranks, k);
      cases.push({
        query: c.query,
        expected_paths: expected,
        returned_paths: returned,
        ranks,
        ...sc,
        admitted: Number(out.report.admitted ?? 0),
        excluded: Number(out.report.excludedTotal ?? 0),
      });
    }
    const n = cases.length || 1;
    return {
      profile: domain.profile,
      domain: domain.domain,
      source_instance: domain.source_instance,
      source_sha256: domain.source_sha256,
      pages_ingested: domain.pages.length,
      questions: cases.length,
      hit_at_1: cases.filter((c) => c.hit_at_1).length / n,
      hit_at_k: cases.filter((c) => c.hit_at_k).length / n,
      mrr: cases.reduce((s, c) => s + c.mrr, 0) / n,
      recall_at_k: cases.reduce((s, c) => s + c.recall_at_k, 0) / n,
      cases,
    };
  } finally {
    try { root?.db?.purgeRootData?.(); } catch { /* best effort */ }
    try { root?.db?.close?.(); } catch { /* already closed */ }
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

export function aggregateDomainReport(datasetSha256: string, k: number, domains: DomainEvalDomainReport[]): DomainEvalReport {
  const questions = domains.reduce((s, d) => s + d.questions, 0);
  const avg = (pick: (d: DomainEvalDomainReport) => number): number => {
    if (!domains.length) return 0;
    const weighted = domains.reduce((s, d) => s + pick(d) * d.questions, 0);
    return questions ? weighted / questions : 0;
  };
  return {
    schema: "memory-domain-eval-report/1",
    dataset_sha256: datasetSha256,
    k,
    retrieval_face: "profile keyword recall (recallWithProfile)",
    domains,
    aggregate: {
      questions,
      hit_at_1: avg((d) => d.hit_at_1),
      hit_at_k: avg((d) => d.hit_at_k),
      mrr: avg((d) => d.mrr),
      recall_at_k: avg((d) => d.recall_at_k),
    },
  };
}
