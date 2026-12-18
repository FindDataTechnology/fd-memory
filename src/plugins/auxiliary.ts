// Four small capability plugins that are always selected together by a preset.
// They deliberately delegate to StoreRoot/db where the behavior already exists;
// this is the composition seam, not a second source of truth.

import { StoreRoot, type AuditIdentity } from "../store.js";
import { pluginKey, type HealthStatus, type MemoryPlugin, type PluginConfig } from "../plugins.js";

abstract class RootBackedPlugin implements MemoryPlugin {
  abstract readonly name: string;
  abstract readonly version: string;
  abstract readonly type: MemoryPlugin["type"];
  protected config: PluginConfig | null = null;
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
    if (!this.config) throw new Error(`${this.type} plugin not initialized`);
    const key = rootKey ?? this.config.rootKey;
    let root = this.roots.get(key);
    if (!root) {
      root = new StoreRoot(this.config.dataDir, key);
      this.roots.set(key, root);
    }
    return root;
  }
}

export interface HandoffPlugin extends MemoryPlugin {
  type: "handoff";
  begin(project: string, summary: string, audit?: AuditIdentity): {id: string; project: string};
  open(project: string | null): ReturnType<StoreRoot["db"]["openHandoffs"]>;
  claim(id: string, by: string): ReturnType<StoreRoot["acceptHandoff"]>;
}

export class StandardHandoffPlugin extends RootBackedPlugin implements HandoffPlugin {
  readonly name = pluginKey("handoff", "standard");
  readonly version = "1.0.0";
  readonly type = "handoff" as const;

  begin(project: string, summary: string, audit?: AuditIdentity): {id: string; project: string} {
    const row = this.root().beginHandoff(project, "plugin", {summary}, audit);
    return {id: row.id, project: row.project};
  }

  open(project: string | null): ReturnType<StoreRoot["db"]["openHandoffs"]> {
    return this.root().db.openHandoffs(project ? [project] : null);
  }

  claim(id: string, by: string): ReturnType<StoreRoot["acceptHandoff"]> {
    return this.root().acceptHandoff(id, by);
  }
}

export interface FeedPlugin extends MemoryPlugin {
  type: "feed";
  describe(): {mode: "readonly" | "readwrite"; curated: boolean; maxSlices: number};
}

export class EphemeralReadonlyFeedPlugin extends RootBackedPlugin implements FeedPlugin {
  readonly name = pluginKey("feed", "ephemeral-readonly");
  readonly version = "1.0.0";
  readonly type = "feed" as const;

  describe(): {mode: "readonly" | "readwrite"; curated: boolean; maxSlices: number} {
    return {mode: "readonly", curated: false, maxSlices: 10};
  }
}

export interface VisibilityPlugin extends MemoryPlugin {
  type: "visibility";
  resolve(target: "own" | "shared", ownProject: string | null, isDeploy: boolean):
    {project?: string; error?: string};
}

export class PackScopedVisibilityPlugin extends RootBackedPlugin implements VisibilityPlugin {
  readonly name = pluginKey("visibility", "pack-scoped");
  readonly version = "1.0.0";
  readonly type = "visibility" as const;

  resolve(target: "own" | "shared", ownProject: string | null, isDeploy: boolean): {project?: string; error?: string} {
    if (target === "shared") {
      return isDeploy ? {project: "shared"} : {error: "shared_is_deployment_pack_only"};
    }
    return ownProject ? {project: ownProject} : {error: "no_own_partition"};
  }
}

export interface DomainSchemaPlugin extends MemoryPlugin {
  type: "domainSchema";
  tag(metadata: Record<string, unknown> | null): string[];
}

export class TaskContextDomainSchemaPlugin extends RootBackedPlugin implements DomainSchemaPlugin {
  readonly name = pluginKey("domainSchema", "task-context");
  readonly version = "1.0.0";
  readonly type = "domainSchema" as const;
  protected readonly keys = ["task_id", "session_id", "agent_role"];

  tag(metadata: Record<string, unknown> | null): string[] {
    if (!metadata) return [];
    return this.keys.filter((key) => metadata[key] !== undefined);
  }
}

// ── Real variants for the remaining preset ids ──────────────────────────────
// Each overrides observable behavior; none is a pure alias.

/** Knowledge curation handoff: no to_agent routing, summary-only rows. */
export class LightweightHandoffPlugin extends StandardHandoffPlugin {
  readonly name = pluginKey("handoff", "lightweight");

  override begin(project: string, summary: string, audit?: AuditIdentity): {id: string; project: string} {
    const row = this.root().beginHandoff(project, "plugin", {summary: summary.slice(0, 500)}, audit);
    return {id: row.id, project: row.project};
  }
}

/** Episodic trace handoff: carries the full session context (bounded). */
export class FullContextHandoffPlugin extends StandardHandoffPlugin {
  readonly name = pluginKey("handoff", "full-context");

  override begin(project: string, summary: string, audit?: AuditIdentity): {id: string; project: string} {
    const root = this.root();
    const recent = root.db.recentPages(10, [project]).map((p) => p.path);
    const row = root.beginHandoff(project, "plugin", {
      summary,
      files_touched: recent,
      next_steps: [`context pages: ${recent.length}`],
    }, audit);
    return {id: row.id, project: row.project};
  }
}

/** Knowledge curation feed: readable AND writable, curated slices. */
export class CuratedSlicesFeedPlugin extends EphemeralReadonlyFeedPlugin {
  readonly name = pluginKey("feed", "curated-slices");

  override describe(): {mode: "readonly" | "readwrite"; curated: boolean; maxSlices: number} {
    return {mode: "readwrite", curated: true, maxSlices: 50};
  }
}

/** Episodic trace feed: replay slices, time-ranged only. */
export class ReplaySlicesFeedPlugin extends EphemeralReadonlyFeedPlugin {
  readonly name = pluginKey("feed", "replay-slices");

  describeWithRange(): {mode: "readonly"; curated: false; maxSlices: number; rangeRequired: true} {
    return {mode: "readonly", curated: false, maxSlices: 20, rangeRequired: true};
  }
}

/** Graph snapshot feed: exports a subgraph. */
export class GraphSnapshotsFeedPlugin extends EphemeralReadonlyFeedPlugin {
  readonly name = pluginKey("feed", "graph-snapshots");

  override describe(): {mode: "readwrite"; curated: false; maxSlices: number} {
    return {mode: "readwrite", curated: false, maxSlices: 20};
  }
}

/** Vector snapshot feed: exports embeddings for offline use. */
export class VectorSnapshotsFeedPlugin extends EphemeralReadonlyFeedPlugin {
  readonly name = pluginKey("feed", "vector-snapshots");

  override describe(): {mode: "readwrite"; curated: false; maxSlices: number} {
    return {mode: "readwrite", curated: false, maxSlices: 10};
  }
}

/** Knowledge curation visibility: public projections allowed, team shared. */
export class PublicCapableVisibilityPlugin extends PackScopedVisibilityPlugin {
  readonly name = pluginKey("visibility", "public-capable");

  canPublishPublic(): boolean { return true; }

  override resolve(target: "own" | "shared", ownProject: string | null, _isDeploy: boolean): {project?: string; error?: string} {
    // Public-capable roots keep a team-shared area writable regardless of token
    // kind: curation is a team act here.
    if (target === "shared") return {project: "shared"};
    return ownProject ? {project: ownProject} : {error: "no_own_partition"};
  }
}

/** Private-only visibility: no shared area, no public projection. */
export class PrivateOnlyVisibilityPlugin extends PackScopedVisibilityPlugin {
  readonly name = pluginKey("visibility", "private-only");

  canPublishPublic(): boolean { return false; }

  override resolve(target: "own" | "shared", ownProject: string | null, _isDeploy: boolean): {project?: string; error?: string} {
    if (target === "shared") return {error: "private_only_root"};
    return ownProject ? {project: ownProject} : {error: "no_own_partition"};
  }
}

/** Knowledge curation domain keys: instrument / party / case number. */
export class InstrumentPartyCaseDomainSchemaPlugin extends TaskContextDomainSchemaPlugin {
  readonly name = pluginKey("domainSchema", "instrument-party-case");
  protected override readonly keys = ["instrument", "party", "case_number"];

  override tag(metadata: Record<string, unknown> | null): string[] {
    if (!metadata) return [];
    return this.keys.filter((key) => metadata[key] !== undefined);
  }
}

/** Episodic trace domain keys: session / trace / span. */
export class SessionTraceDomainSchemaPlugin extends TaskContextDomainSchemaPlugin {
  readonly name = pluginKey("domainSchema", "session-trace");
  protected override readonly keys = ["session_id", "trace_id", "span_id"];

  override tag(metadata: Record<string, unknown> | null): string[] {
    if (!metadata) return [];
    return this.keys.filter((key) => metadata[key] !== undefined);
  }
}

/** GraphRAG domain keys: entity / relation. */
export class EntityRelationDomainSchemaPlugin extends TaskContextDomainSchemaPlugin {
  readonly name = pluginKey("domainSchema", "entity-relation");
  protected override readonly keys = ["entity_id", "relation_type"];

  override tag(metadata: Record<string, unknown> | null): string[] {
    if (!metadata) return [];
    return this.keys.filter((key) => metadata[key] !== undefined);
  }
}

/** Vector-only: no domain keys at all. */
export class NoDomainSchemaPlugin extends TaskContextDomainSchemaPlugin {
  readonly name = pluginKey("domainSchema", "none");

  override tag(): string[] { return []; }
}
