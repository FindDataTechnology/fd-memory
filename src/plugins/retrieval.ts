// Retrieval plugin seam. The default implementation keeps the existing FTS
// path as the durable judge; vector/graph variants can replace this class
// without changing MCP callers.

import { StoreRoot } from "../store.js";
import type { PageFilter } from "../db.js";
import { pluginKey, type HealthStatus, type MemoryPlugin, type PluginConfig } from "../plugins.js";

export interface RetrievalQuery {
  q: string;
  projects?: string[] | null;
  limit?: number;
  filter?: PageFilter;
  includeObservations?: boolean;
  since?: string;
  until?: string;
}

export interface RetrievalHit {
  path: string;
  title?: string;
  snippet?: string;
  project: string;
  type: string;
  layer: "L0" | "L1" | "L2";
}

export interface RetrievalSearchResult {
  results: RetrievalHit[];
  total: number;
  truncated: boolean;
  remaining?: number;
  budgetUsed: number;
  strategy: string;
}

export interface RetrievalPlugin extends MemoryPlugin {
  type: "retrieval";
  search(query: RetrievalQuery): Promise<RetrievalSearchResult>;
  rerank<T>(candidates: T[]): Promise<T[]>;
  explain(result: RetrievalSearchResult): Promise<Record<string, unknown>>;
}

function layerOf(type: string): "L0" | "L1" | "L2" {
  if (type === "observation") return "L0";
  if (type === "fact" || type === "experience" || type === "reference") return "L2";
  return "L1";
}

export class FtsRetrievalPlugin implements RetrievalPlugin {
  readonly name = pluginKey("retrieval", "hybrid-fts-vector");
  readonly version = "1.0.0";
  readonly type = "retrieval" as const;

  private config: PluginConfig | null = null;
  private readonly roots = new Map<string, StoreRoot>();

  constructor(config?: PluginConfig) {
    this.config = config ?? null;
  }

  async initialize(config: PluginConfig): Promise<void> {
    this.config = config;
    this.root();
  }

  async shutdown(): Promise<void> {
    this.roots.clear();
    this.config = null;
  }

  async healthCheck(): Promise<HealthStatus> {
    const started = Date.now();
    try {
      this.root().db.db.prepare("SELECT 1 AS ok").get();
      return {healthy: true, latencyMs: Date.now() - started};
    } catch (err) {
      return {healthy: false, latencyMs: Date.now() - started, details: {error: String(err)}};
    }
  }

  protected root(rootKey?: string): StoreRoot {
    if (!this.config) throw new Error("retrieval plugin not initialized");
    const key = rootKey ?? this.config.rootKey;
    let root = this.roots.get(key);
    if (!root) {
      root = new StoreRoot(this.config.dataDir, key);
      this.roots.set(key, root);
    }
    return root;
  }

  async search(query: RetrievalQuery): Promise<RetrievalSearchResult> {
    const root = this.root();
    const limit = Math.max(1, Math.min(50, Math.floor(query.limit ?? 20)));
    const meta: {total?: number} = {};
    const pages = root.db.searchPages(query.q, limit, query.projects ?? null, query.filter, meta).map((row) => ({
      path: row.path,
      title: row.title,
      snippet: row.snippet,
      project: row.project,
      type: row.type,
      layer: layerOf(row.type),
    }));
    const observations = query.includeObservations
      ? root.db.recentObservations(limit, query.projects ?? null, query.since, query.until).map((row) => ({
          path: `observation:${row.project}/${row.session_id}/${row.created_at}`,
          title: row.summary,
          snippet: row.summary,
          project: row.project,
          type: "observation",
          layer: "L0" as const,
        }))
      : [];
    const results = [...pages, ...observations].slice(0, limit);
    const total = Number(meta.total ?? pages.length) + observations.length;
    const remaining = Math.max(0, total - results.length);
    return {
      results,
      total,
      truncated: remaining > 0,
      ...(remaining > 0 ? {remaining} : {}),
      budgetUsed: results.length,
      strategy: "fts5",
    };
  }

  async rerank<T>(candidates: T[]): Promise<T[]> {
    return candidates;
  }

  async explain(result: RetrievalSearchResult): Promise<Record<string, unknown>> {
    return {path: result.strategy, results: result.results.length, total: result.total, truncated: result.truncated};
  }
}
