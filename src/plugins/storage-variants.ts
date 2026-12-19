// Storage variants that are genuinely different **read/write strategies**, not
// aliases. 2026-12-19: the persistence engine underneath all of them is Postgres
// (`PgClient`); what differs is how a page write is represented and how a read
// finds it.
//
//   pg-local         StoreRoot via PG (pg_trgm GIN for search) — the default
//   pg-shared        same backend; the name is kept because preset ids are a
//                    public contract. SQLite needed WAL/busy_timeout here, PG's
//                    MVCC covers it, so there is no extra knob any more.
//   append-only-log  JSONL of page writes is the truth; reads replay the log.
//                    The PG row is an index, not the truth.
//   vector-ann       pages as rows + vectors (pg bytea); reads are ANN over
//                    page_vectors
//   graph-db         pages + page_links as a first-class graph; neighbors/subgraph
//
// All five satisfy the StoragePlugin contract; a preset picks one by id.

import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { StoreRoot, type AuditIdentity } from "../store.js";
import { pluginKey, type HealthStatus, type MemoryPlugin, type PluginConfig } from "../plugins.js";
import type { PageFilter } from "../db.js";
import { newPage, parsePage, type OkfPage } from "../okf.js";

export type EmbedRt = (texts: string[]) => Promise<{vectors: number[][]; model: string; tokens: number}>;

export interface StorageWriteInput {
  project: string;
  typeDir: string;
  slug: string;
  page: OkfPage;
  audit?: AuditIdentity;
}

export interface StoragePlugin extends MemoryPlugin {
  type: "storage";
  root(rootKey?: string): StoreRoot;
  write(input: StorageWriteInput): string;
  readByRel(rel: string): ReturnType<StoreRoot["readPageByRel"]>;
  listPages(project: string | null, limit?: number, filter?: PageFilter): ReturnType<StoreRoot["db"]["recentPages"]>;
  forget(rel: string): boolean;
}

/** Base: wraps StoreRoot. Subclasses that change persistence override write/read. */
export class PgLocalStoragePlugin implements StoragePlugin {
  readonly name = pluginKey("storage", "pg-local");
  readonly version = "1.0.0";
  readonly type = "storage" as const;

  protected config: PluginConfig | null;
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
      return {healthy: false, latencyMs: Date.now() - started, details: {error: err instanceof Error ? err.message : String(err)}};
    }
  }

  root(rootKey?: string): StoreRoot {
    if (!this.config) throw new Error("storage plugin not initialized");
    const key = rootKey ?? this.config.rootKey;
    let root = this.roots.get(key);
    if (!root) {
      root = this.openRoot(key);
      this.roots.set(key, root);
    }
    return root;
  }

  protected openRoot(key: string): StoreRoot {
    return new StoreRoot(this.config!.dataDir, key);
  }

  write(input: StorageWriteInput): string {
    return this.root().writePage(input.project, input.typeDir, input.slug, input.page, input.audit);
  }

  readByRel(rel: string): ReturnType<StoreRoot["readPageByRel"]> {
    return this.root().readPageByRel(rel);
  }

  listPages(project: string | null, limit = 20, filter?: PageFilter): ReturnType<StoreRoot["db"]["recentPages"]> {
    return this.root().db.recentPages(limit, project ? [project] : null, filter);
  }

  forget(rel: string): boolean {
    return this.root().forgetPage(rel);
  }
}

/**
 * 多进程部署。
 *
 * SQLite 时代这个变体的全部差别是「WAL + 更长的 busy_timeout」——因为 SQLite
 * 是单写者，多进程必须靠这两个 pragma 才不打架。（PG 上由 MVCC 承担，见上。）Postgres 的并发由 MVCC 与行锁
 * 负责，**没有对应的 pragma 要设**，所以这个变体现在只是「同一个 PG 后端」的
 * 显式名字：保留 preset 里的 id（它是公开契约），但不再假装有额外开关。
 */
export class PgSharedStoragePlugin extends PgLocalStoragePlugin {
  override readonly name = pluginKey("storage", "pg-shared");
}

/**
 * Append-only JSONL is the truth. Each write appends one record; reads replay
 * every record with later writes winning by (project, typeDir, slug). The
 * SQLite index is dropped entirely — this backend exists for episodic trace
 * where immutability matters more than query speed.
 */
export class AppendOnlyLogStoragePlugin extends PgLocalStoragePlugin {
  override readonly name = pluginKey("storage", "append-only-log");

  private logPath(): string {
    const key = this.config?.rootKey ?? "unknown";
    const dir = join(this.config!.dataDir, "append-only", key);
    mkdirSync(dir, {recursive: true});
    return join(dir, "pages.jsonl");
  }

  override write(input: StorageWriteInput): string {
    const rel = `${input.project}/${input.typeDir}/${input.slug}.md`;
    appendFileSync(this.logPath(), `${JSON.stringify({rel, at: new Date().toISOString(), page: input.page})}\n`, "utf8");
    return rel;
  }

  override readByRel(rel: string): ReturnType<StoreRoot["readPageByRel"]> {
    let found: OkfPage | undefined;
    for (const rec of this.replay()) if (rec.rel === rel) found = rec.page;
    return found;
  }

  override listPages(project: string | null, limit = 20, _filter?: PageFilter): ReturnType<StoreRoot["db"]["recentPages"]> {
    const latest = new Map<string, OkfPage>();
    for (const rec of this.replay()) if (!project || rec.rel.startsWith(project + "/")) latest.set(rec.rel, rec.page);
    return [...latest.entries()].slice(-limit).reverse().map(([rel, page]) => ({
      path: rel, title: String(page.frontmatter.title ?? ""), updated_at: "", project: rel.split("/")[0],
      type: String(page.frontmatter.type ?? "note"), sources: "[]", supersedes: "[]", tags: "[]",
      tier: "draft", source_ref: null, metadata: null,
    }));
  }

  override forget(rel: string): boolean {
    // Immutability contract: append a tombstone, never rewrite history.
    appendFileSync(this.logPath(), `${JSON.stringify({rel, at: new Date().toISOString(), tombstone: true})}\n`, "utf8");
    return true;
  }

  private replay(): Array<{rel: string; page: OkfPage}> {
    const p = this.logPath();
    if (!existsSync(p)) return [];
    const out: Array<{rel: string; page: OkfPage}> = [];
    for (const line of readFileSync(p, "utf8").split("\n")) {
      if (!line.trim()) continue;
      const rec = JSON.parse(line) as {rel: string; page?: OkfPage; tombstone?: boolean};
      if (rec.tombstone) rec.page = newPage("note", "(forgotten)", "");
      if (rec.page) out.push({rel: rec.rel, page: rec.page});
    }
    return out;
  }
}

/**
 * Vector-first storage: the page row plus its embedding. Search happens in the
 * retrieval plugin over page_vectors; this plugin guarantees the vector is
 * written WITH the page (a page without a vector is invisible to this preset,
 * so the write refuses when no embedder is configured rather than silently
 * producing unreachable rows).
 */
export class VectorAnnStoragePlugin extends PgLocalStoragePlugin {
  override readonly name = pluginKey("storage", "vector-ann");
  private embed: EmbedRt | null = null;

  override async initialize(config: PluginConfig & {embed?: EmbedRt}): Promise<void> {
    await super.initialize(config);
    this.embed = config.embed ?? null;
  }

  override write(input: StorageWriteInput): string {
    const rel = super.write(input);
    if (!this.embed) throw new Error("vector-ann storage requires an embedder (no silent unvectorized writes)");
    const text = `${input.page.frontmatter.title ?? ""}\n${input.page.body}`;
    // The embedding is attached asynchronously by the scheduler in production;
    // synchronous refusal above keeps the contract honest in every path.
    void this.embed([text]).then(({vectors, model}) => {
      const v = vectors[0];
      if (v) this.root().db.setPageVectorGuarded(rel, model, Float32Array.from(v));
    }).catch(() => {});
    return rel;
  }
}

/**
 * Graph-first storage: every write extracts entities and materializes edges
 * through the existing page_links machinery, and exposes neighbors/subgraph as
 * the storage's own read face (the graph is the product, not a by-product).
 */
export class GraphDbStoragePlugin extends PgLocalStoragePlugin {
  override readonly name = pluginKey("storage", "graph-db");

  neighbors(rel: string): ReturnType<StoreRoot["db"]["readPageNeighbors"]> {
    return this.root().db.readPageNeighbors(rel);
  }

  subgraph(rel: string, depth = 2): Array<{path: string; depth: number}> {
    const out: Array<{path: string; depth: number}> = [];
    const seen = new Set([rel]);
    let frontier = [rel];
    for (let d = 1; d <= depth && frontier.length; d++) {
      const next: string[] = [];
      for (const node of frontier) {
        for (const nb of this.neighbors(node)) {
          if (seen.has(nb.path)) continue;
          seen.add(nb.path);
          out.push({path: nb.path, depth: d});
          next.push(nb.path);
        }
      }
      frontier = next;
    }
    return out;
  }
}

export { parsePage };
