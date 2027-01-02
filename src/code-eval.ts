// Code memory retrieval evaluation and mechanism ablation (us-mkf-code-memory A3).
//
// Three question families share one machine-checkable shape:
//   repoqa             — natural-language function description → expected symbol refs
//   bug_localisation   — issue/bug description → expected files/symbol refs to inspect
//   internal           — our own repos ("who calls X", "where is the cache written")
//
// The harness runs the same indexed symbol graph under mechanism variants
// (keyword → +graph → +vector → +vector+graph) and reports binary relevance
// metrics (hit@1, hit@k, recall@k, MRR, NDCG@k) plus the repo-map token cost.
// Vector variants require a real embed function; without one the report marks
// them unavailable instead of pretending a lexical fallback is vector recall.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { StoreRoot } from "./store.js";
import { codeRecall, type CodeRecallOutcome } from "./code-recall.js";
import type { EmbedFn } from "./profile-recall.js";

export type CodeEvalFamily = "repoqa" | "bug_localisation" | "internal";

export interface CodeEvalCase {
  id: string;
  family?: CodeEvalFamily;
  query: string;
  /** accepted target refs, in `repo/<path>#<symbol-or-class.method>` form */
  expected: string[];
  tags?: string[];
}

export interface CodeEvalDataset {
  schema?: string;
  repo: string;
  description?: string;
  cases: CodeEvalCase[];
}

export interface CodeEvalVariant {
  name: "keyword" | "keyword+graph" | "keyword+vector" | "keyword+vector+graph";
  mechanisms: string[];
  available: boolean;
  unavailable_reason?: string;
}

export const CODE_EVAL_VARIANTS: CodeEvalVariant[] = [
  { name: "keyword", mechanisms: ["keyword"], available: true },
  { name: "keyword+graph", mechanisms: ["keyword", "graph"], available: true },
  { name: "keyword+vector", mechanisms: ["keyword", "vector"], available: true },
  { name: "keyword+vector+graph", mechanisms: ["keyword", "vector", "graph"], available: true },
];

export interface CodeEvalCaseResult {
  id: string;
  family: CodeEvalFamily;
  query: string;
  expected: string[];
  retrieved: string[];
  first_hit_rank: number | null;
  hit1: number;
  hit_k: number;
  recall: number;
  mrr: number;
  ndcg: number;
  used_tokens: number;
}

export interface CodeEvalSummary {
  variant: string;
  mechanisms: string[];
  available: boolean;
  unavailable_reason?: string;
  cases: number;
  hit1: number;
  hit_k: number;
  recall: number;
  mrr: number;
  ndcg: number;
  avg_tokens: number;
  by_family: Record<string, { cases: number; hit1: number; hit_k: number; recall: number; mrr: number; ndcg: number; avg_tokens: number }>;
}

export interface CodeEvalReport {
  schema: "code-memory-eval/1";
  repo: string;
  k: number;
  budget: number;
  generated_at: string;
  embed_available: boolean;
  graph_ranking: "ego" | "ppr" | "legacy";
  graph_weight?: number;
  variants: CodeEvalSummary[];
  gate: CodeMechanismGate;
  results: Record<string, CodeEvalCaseResult[]>;
}

export interface CodeMechanismGate {
  baseline: string;
  kept_mechanisms: string[];
  dropped_mechanisms: string[];
  reason: string;
}

export interface CodeEvalOptions {
  repo: string;
  cases: CodeEvalCase[];
  k?: number;
  budget?: number;
  embed?: EmbedFn | null;
  asOf?: string;
  now?: Date;
  variants?: Array<Pick<CodeEvalVariant, "name" | "mechanisms">>;
  graphRanking?: "ego" | "ppr" | "legacy";
  graphWeight?: number;
}

function hitMetrics(retrieved: string[], expected: string[], k: number): Pick<CodeEvalCaseResult, "first_hit_rank" | "hit1" | "hit_k" | "recall" | "mrr" | "ndcg"> {
  const exp = new Set(expected);
  const top = retrieved.slice(0, k);
  let first: number | null = null;
  for (let i = 0; i < top.length; i++) {
    if (exp.has(top[i])) { first = i + 1; break; }
  }
  const found = new Set(top.filter((r) => exp.has(r))).size;
  const recall = expected.length ? found / expected.length : 0;
  // Binary relevance NDCG@k: ideal is min(k, |expected|) relevant items.
  let dcg = 0;
  for (let i = 0; i < top.length; i++) if (exp.has(top[i])) dcg += 1 / Math.log2(i + 2);
  const idealN = Math.min(k, expected.length);
  let idcg = 0;
  for (let i = 0; i < idealN; i++) idcg += 1 / Math.log2(i + 2);
  const ndcg = idcg > 0 ? dcg / idcg : 0;
  return {
    first_hit_rank: first,
    hit1: first === 1 ? 1 : 0,
    hit_k: first !== null ? 1 : 0,
    recall,
    mrr: first ? 1 / first : 0,
    ndcg,
  };
}

function average(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0;
}

function summaryFor(
  variant: CodeEvalVariant,
  results: CodeEvalCaseResult[],
): CodeEvalSummary {
  const byFamily: Record<string, { cases: number; hit1: number; hit_k: number; recall: number; mrr: number; ndcg: number; avg_tokens: number }> = {};
  const families = [...new Set(results.map((r) => r.family))];
  for (const fam of families) {
    const rows = results.filter((r) => r.family === fam);
    byFamily[fam] = {
      cases: rows.length,
      hit1: average(rows.map((r) => r.hit1)),
      hit_k: average(rows.map((r) => r.hit_k)),
      recall: average(rows.map((r) => r.recall)),
      mrr: average(rows.map((r) => r.mrr)),
      ndcg: average(rows.map((r) => r.ndcg)),
      avg_tokens: average(rows.map((r) => r.used_tokens)),
    };
  }
  return {
    variant: variant.name,
    mechanisms: variant.mechanisms,
    available: variant.available,
    ...(variant.unavailable_reason ? { unavailable_reason: variant.unavailable_reason } : {}),
    cases: results.length,
    hit1: average(results.map((r) => r.hit1)),
    hit_k: average(results.map((r) => r.hit_k)),
    recall: average(results.map((r) => r.recall)),
    mrr: average(results.map((r) => r.mrr)),
    ndcg: average(results.map((r) => r.ndcg)),
    avg_tokens: average(results.map((r) => r.used_tokens)),
    by_family: byFamily,
  };
}

/** Apply the A3 recipe gate: a mechanism stays only if it improves the ablation over keyword. */
export function codeMechanismGate(variants: CodeEvalSummary[]): CodeMechanismGate {
  const base = variants.find((v) => v.variant === "keyword");
  if (!base) {
    return { baseline: "keyword", kept_mechanisms: ["keyword"], dropped_mechanisms: [], reason: "missing keyword baseline" };
  }
  const kept = ["keyword"];
  const dropped: string[] = [];
  const reasons: string[] = [];
  const graphOnly = variants.find((v) => v.variant === "keyword+graph");
  const vectorOnly = variants.find((v) => v.variant === "keyword+vector");
  const vectorGraph = variants.find((v) => v.variant === "keyword+vector+graph");
  if (graphOnly?.available) {
    const soloGain = graphOnly.ndcg - base.ndcg + (graphOnly.recall - base.recall);
    // Symmetry with the vector gate below: a mechanism earns its place if it
    // helps standalone OR marginally on top of the other mechanism. Under a
    // strong embedding model graph may add nothing over keyword alone while
    // still lifting keyword+vector (2027-01-02 Qwen run: +0.067 ndcg+recall).
    const marginalGain = vectorOnly?.available && vectorGraph?.available
      ? vectorGraph.ndcg - vectorOnly.ndcg + (vectorGraph.recall - vectorOnly.recall)
      : -Infinity;
    const gain = Math.max(soloGain, marginalGain);
    if (gain > 1e-9) {
      kept.push("graph");
      reasons.push(marginalGain > soloGain
        ? `graph +${gain.toFixed(3)} (ndcg+recall, marginal on keyword+vector)`
        : `graph +${gain.toFixed(3)} (ndcg+recall)`);
    } else { dropped.push("graph"); reasons.push(`graph ${gain.toFixed(3)} (no gain)`); }
  }
  if (vectorOnly?.available) {
    const best = Math.max(vectorOnly.ndcg + vectorOnly.recall, vectorGraph?.available ? vectorGraph.ndcg + vectorGraph.recall : -Infinity);
    const gain = best - (base.ndcg + base.recall);
    if (gain > 1e-9) { kept.push("vector"); reasons.push(`vector +${gain.toFixed(3)} (ndcg+recall)`); }
    else { dropped.push("vector"); reasons.push(`vector ${gain.toFixed(3)} (no gain)`); }
  } else {
    reasons.push("vector unavailable (no embed sidecar passed)");
  }
  return { baseline: "keyword", kept_mechanisms: kept, dropped_mechanisms: dropped, reason: reasons.join("; ") };
}

export async function evaluateCodeRecall(root: StoreRoot, opts: CodeEvalOptions): Promise<CodeEvalReport> {
  const k = Math.max(1, Math.floor(opts.k ?? 10));
  const budget = Math.max(10, Math.floor(opts.budget ?? 2000));
  const variantDefs = (opts.variants ?? CODE_EVAL_VARIANTS) as CodeEvalVariant[];
  // Same query is embedded once per vector variant; cache within this eval so
  // keyword+vector and keyword+vector+graph share the sidecar call.
  const embed: EmbedFn | null = opts.embed
    ? (() => {
        const cache = new Map<string, ReturnType<EmbedFn>>();
        return (texts: string[]) => {
          const missing = texts.filter((t) => !cache.has(t));
          if (missing.length > 0) {
            const uniq = [...new Set(missing)];
            const pending = opts.embed!(uniq);
            for (const t of uniq) {
              const one = pending.then((res) => {
                const i = uniq.indexOf(t);
                return { vectors: [res.vectors[i] ?? []], model: res.model, tokens: 1 };
              });
              cache.set(t, one);
            }
          }
          return Promise.all(texts.map((t) => cache.get(t)!)).then((parts) => ({
            vectors: parts.map((x) => x.vectors[0] ?? []),
            model: parts[0]?.model ?? "",
            tokens: parts.reduce((a, b) => a + (b.tokens ?? 0), 0),
          }));
        };
      })()
    : null;
  const summaries: CodeEvalSummary[] = [];
  const results: Record<string, CodeEvalCaseResult[]> = {};
  for (const def of variantDefs) {
    const needsEmbed = def.mechanisms.includes("vector");
    if (needsEmbed && !embed) {
      summaries.push(summaryFor({ ...def, available: false, unavailable_reason: "vector_unavailable: no embed sidecar passed" }, []));
      results[def.name] = [];
      continue;
    }
    const rows: CodeEvalCaseResult[] = [];
    for (const c of opts.cases) {
      const out: CodeRecallOutcome = await codeRecall({
        root,
        query: c.query,
        limit: k,
        mechanisms: def.mechanisms,
        repo: opts.repo,
        embed: embed ?? null,
        budget,
        asOf: opts.asOf,
        now: opts.now,
        graphRanking: opts.graphRanking,
        graphWeight: opts.graphWeight,
      });
      const retrieved = out.hits.map((h) => h.ref);
      rows.push({
        id: c.id,
        family: c.family ?? "internal",
        query: c.query,
        expected: c.expected,
        retrieved,
        ...hitMetrics(retrieved, c.expected, k),
        used_tokens: out.used_tokens,
      });
    }
    results[def.name] = rows;
    summaries.push(summaryFor({ ...def, available: true }, rows));
  }
  return {
    schema: "code-memory-eval/1",
    repo: opts.repo,
    k,
    budget,
    generated_at: (opts.now ?? new Date()).toISOString(),
    embed_available: Boolean(embed),
    graph_ranking: opts.graphRanking ?? "ego",
    ...(opts.graphWeight !== undefined ? { graph_weight: opts.graphWeight } : {}),
    variants: summaries,
    gate: codeMechanismGate(summaries),
    results,
  };
}

export function loadCodeEvalDataset(path: string): CodeEvalDataset {
  const abs = resolve(path);
  if (!existsSync(abs)) throw new Error(`code-eval dataset not found: ${abs}`);
  const raw = JSON.parse(readFileSync(abs, "utf8")) as CodeEvalDataset;
  if (!raw || typeof raw.repo !== "string" || !Array.isArray(raw.cases)) throw new Error("code-eval dataset must have { repo, cases }");
  for (const c of raw.cases) {
    if (!c || typeof c.id !== "string" || typeof c.query !== "string" || !Array.isArray(c.expected) || c.expected.length === 0) {
      throw new Error(`code-eval case invalid: ${JSON.stringify(c)}`);
    }
  }
  return raw;
}

/** Render a compact Markdown table for reports and docs. */
export function renderCodeEvalMarkdown(report: CodeEvalReport): string {
  const lines: string[] = [
    `| 变体 | 可用 | hit@1 | hit@${report.k} | recall@${report.k} | MRR | NDCG@${report.k} | 平均 tokens |`,
    `|---|---|---|---|---|---|---|---|`,
  ];
  for (const v of report.variants) {
    lines.push(`| ${v.variant} | ${v.available ? "是" : "否"} | ${v.hit1.toFixed(3)} | ${v.hit_k.toFixed(3)} | ${v.recall.toFixed(3)} | ${v.mrr.toFixed(3)} | ${v.ndcg.toFixed(3)} | ${v.avg_tokens.toFixed(0)} |`);
  }
  lines.push("", `Gate: kept=${report.gate.kept_mechanisms.join("+")} dropped=${report.gate.dropped_mechanisms.join(",") || "-"} (${report.gate.reason})`);
  return lines.join("\n") + "\n";
}
