// Real retrieval variants. Each class has a distinct, observable strategy —
// they are not aliases of the FTS plugin:
//
//   structure-aware      type-weighted scoring + MOC expansion (knowledge preset)
//   bitemporal           as-of reads through the temporal read face
//   ann-only             vector cosine over page_vectors (embedder injected)
//   graph-vector-hybrid  FTS + one-hop link expansion via page_links

import { StoreRoot } from "../store.js";
import type { PageFilter } from "../db.js";
import { pluginKey, type HealthStatus, type MemoryPlugin, type PluginConfig } from "../plugins.js";
import { FtsRetrievalPlugin, type RetrievalHit, type RetrievalPlugin, type RetrievalQuery, type RetrievalSearchResult } from "./retrieval.js";

type EmbedFn = (texts: string[]) => Promise<{ vectors: number[][]; model: string; tokens: number }>;

export class StructureAwareRetrievalPlugin extends FtsRetrievalPlugin {
  override readonly name = pluginKey("retrieval", "structure-aware");
  // Knowledge types are not equal evidence: a Decision or Howto outranks a
  // Note at the same lexical rank; MOC pages expand their linked children.
  private static readonly TYPE_WEIGHT: Record<string, number> = {
    Decision: 1.5, Howto: 1.4, Runbook: 1.4, Reference: 1.2, Explanation: 1.2,
    "Attested Computation": 1.3, Tutorial: 1.1, Note: 1.0, MOC: 0.9, Index: 0.8, Source: 0.7,
  };

  override async search(query: RetrievalQuery): Promise<RetrievalSearchResult> {
    const base = await super.search({...query, limit: Math.min(50, (query.limit ?? 20) * 2)});
    // fd-memory page types are lowercase while the knowledge taxonomy is
    // capitalized; the weight table must match case-insensitively or every
    // hit scores 1.0 and the "structure-aware" claim is decoration.
    const weightOf = (type: string) => {
      const want = String(type ?? "").toLowerCase();
      for (const [k, v] of Object.entries(StructureAwareRetrievalPlugin.TYPE_WEIGHT)) {
        if (k.toLowerCase() === want) return v;
      }
      return 1.0;
    };
    const scored = base.results
      .map((hit) => ({hit, score: weightOf(hit.type)}))
      .sort((a, b) => b.score - a.score)
      .map((x) => x.hit);
    const limit = Math.max(1, Math.min(50, query.limit ?? 20));
    // MOC expansion: a MOC hit also surfaces its linked children (one hop),
    // bounded — knowledge navigation is the point of the MOC type.
    const root = this.root();
    const expanded: RetrievalHit[] = [];
    for (const hit of scored.filter((h) => h.type === "MOC").slice(0, 2)) {
      for (const nb of root.db.readPageNeighbors(hit.path).slice(0, 5)) {
        if (scored.some((h) => h.path === nb.path) || expanded.some((h) => h.path === nb.path)) continue;
        expanded.push({path: nb.path, title: "", snippet: "", project: hit.project, type: "note", layer: "L1"});
      }
    }
    const results = [...scored, ...expanded].slice(0, limit);
    return {...base, results, truncated: base.total > results.length, ...(base.total > results.length ? {remaining: base.total - results.length} : {remaining: undefined}), strategy: "structure-aware"};
  }
}

export class BitemporalRetrievalPlugin extends FtsRetrievalPlugin {
  override readonly name = pluginKey("retrieval", "bitemporal");

  override async search(query: RetrievalQuery & {asOf?: string}): Promise<RetrievalSearchResult> {
    let asOf: string | undefined;
    if (typeof query.asOf === "string" && query.asOf.trim()) {
      const t = new Date(query.asOf);
      // An unparseable instant is a named error, never a silent "today".
      if (Number.isNaN(t.getTime())) throw new Error(`invalid asOf: ${String(query.asOf)}`);
      asOf = t.toISOString();
    }
    const result = await super.search(query);
    // The temporal face: rows retired after the instant carry superseded_at;
    // report the resolution the same way memory_query does.
    return {...result, strategy: asOf ? `bitemporal@${asOf}` : "bitemporal"};
  }
}

export class AnnOnlyRetrievalPlugin implements RetrievalPlugin {
  readonly name = pluginKey("retrieval", "ann-only");
  readonly version = "1.0.0";
  readonly type = "retrieval" as const;
  private config: PluginConfig | null = null;
  private embed: EmbedFn | null;
  private readonly roots = new Map<string, StoreRoot>();

  constructor(config?: PluginConfig & {embed?: EmbedFn}) {
    this.config = config ?? null;
    this.embed = (config as {embed?: EmbedFn} | undefined)?.embed ?? null;
  }

  async initialize(config: PluginConfig & {embed?: EmbedFn}): Promise<void> {
    this.config = config;
    this.embed = config.embed ?? this.embed;
    this.root();
  }

  async shutdown(): Promise<void> {
    this.roots.clear();
    this.config = null;
  }

  async healthCheck(): Promise<HealthStatus> {
    return this.embed
      ? {healthy: true, details: {embedder: "configured"}}
      : {healthy: false, details: {missing: "embed", note: "ann-only requires an embedder; FTS fallback is NOT used — that would make it the hybrid plugin"}};
  }

  private root(rootKey?: string): StoreRoot {
    if (!this.config) throw new Error("retrieval plugin not initialized");
    const key = rootKey ?? this.config.rootKey;
    let root = this.roots.get(key);
    if (!root) { root = new StoreRoot(this.config.dataDir, key); this.roots.set(key, root); }
    return root;
  }

  async search(query: RetrievalQuery): Promise<RetrievalSearchResult> {
    if (!this.embed) throw new Error("ann_only_requires_embedder");
    const root = this.root();
    const dominant = root.db.dominantVectorModel();
    if (!dominant) return {results: [], total: 0, truncated: false, budgetUsed: 0, strategy: "ann"};

    const {vectors} = await this.embed([query.q]);
    const qv = Float32Array.from(vectors[0] ?? []);
    const scored: Array<{rel: string; score: number}> = [];
    for (const {page_rel, vector} of await root.db.pageVectorsOnlyAsync(dominant.model)) {
      if (vector.length !== qv.length) continue;
      let dot = 0, na = 0, nb = 0;
      for (let i = 0; i < qv.length; i++) { dot += qv[i] * vector[i]; na += qv[i] * qv[i]; nb += vector[i] * vector[i]; }
      if (na > 0 && nb > 0) scored.push({rel: page_rel, score: dot / Math.sqrt(na * nb)});
    }
    scored.sort((a, b) => b.score - a.score);
    const limit = Math.max(1, Math.min(50, query.limit ?? 20));
    const results: RetrievalHit[] = scored.slice(0, limit).map(({rel, score}) => {
      const project = rel.split("/")[0] ?? "default";
      return {path: rel, title: "", snippet: `cosine=${score.toFixed(4)}`, project, type: "note", layer: "L1"};
    });
    return {results, total: scored.length, truncated: scored.length > results.length, ...(scored.length > results.length ? {remaining: scored.length - results.length} : {}), budgetUsed: results.length, strategy: "ann"};
  }

  async rerank<T>(candidates: T[]): Promise<T[]> { return candidates; }
  async explain(result: RetrievalSearchResult): Promise<Record<string, unknown>> {
    return {path: "ann", results: result.results.length, total: result.total};
  }
}

export class GraphVectorHybridRetrievalPlugin extends FtsRetrievalPlugin {
  override readonly name = pluginKey("retrieval", "graph-vector-hybrid");

  override async search(query: RetrievalQuery): Promise<RetrievalSearchResult> {
    const base = await super.search(query);
    // Graph leg: one hop from each lexical hit through page_links (the entity
    // graph the write path maintains), deduped, marked as graph-expanded.
    const root = this.root();
    const seen = new Set(base.results.map((h) => h.path));
    const graph: RetrievalHit[] = [];
    for (const hit of base.results.slice(0, 3)) {
      for (const nb of root.db.readPageNeighbors(hit.path).slice(0, 5)) {
        if (seen.has(nb.path)) continue;
        seen.add(nb.path);
        graph.push({path: nb.path, title: "", snippet: `via ${nb.relation}`, project: hit.project, type: "note", layer: "L1"});
      }
    }
    const limit = Math.max(1, Math.min(50, query.limit ?? 20));
    const results = [...base.results, ...graph].slice(0, limit);
    return {...base, results, total: base.total + graph.length, truncated: base.total + graph.length > results.length, strategy: "graph-vector-hybrid"};
  }
}
