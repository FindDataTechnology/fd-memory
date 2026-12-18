// Built-in storage plugin: wraps the existing StoreRoot without changing its
// on-disk truth. This is the compatibility seam that lets a preset select a
// storage implementation while old MCP callers keep using the same StoreRoot.

import { StoreRoot, type AuditIdentity } from "../store.js";
import type { HealthStatus, MemoryPlugin, PluginConfig } from "../plugins.js";
import type { PageFilter } from "../db.js";
import { pluginKey } from "../plugins.js";

export interface StorageWriteInput {
  project: string;
  typeDir: string;
  slug: string;
  page: Parameters<StoreRoot["writePage"]>[3];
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

export class SqliteLocalStoragePlugin implements StoragePlugin {
  readonly name = pluginKey("storage", "sqlite-local");
  readonly version = "1.0.0";
  readonly type = "storage" as const;

  private config: PluginConfig | null;
  private readonly roots = new Map<string, StoreRoot>();

  constructor(config?: PluginConfig) {
    this.config = config ?? null;
  }

  async initialize(config: PluginConfig): Promise<void> {
    this.config = config;
    this.root(); // eagerly open the configured root so bad paths fail at boot
  }

  async shutdown(): Promise<void> {
    this.roots.clear();
    this.config = null;
  }

  async healthCheck(): Promise<HealthStatus> {
    const started = Date.now();
    try {
      const db = this.root().db.db;
      db.prepare("SELECT 1 AS ok").get();
      return {healthy: true, latencyMs: Date.now() - started};
    } catch (err) {
      return {
        healthy: false,
        latencyMs: Date.now() - started,
        details: {error: err instanceof Error ? err.message : String(err)},
      };
    }
  }

  root(rootKey?: string): StoreRoot {
    if (!this.config) throw new Error("storage plugin not initialized");
    const key = rootKey ?? this.config.rootKey;
    let root = this.roots.get(key);
    if (!root) {
      root = new StoreRoot(this.config.dataDir, key);
      this.roots.set(key, root);
    }
    return root;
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
