// Preset registry and runtime. A preset is an atomic selection of one plugin
// per capability type; runtime activation initializes all seven and refuses to
// switch unless every health check passes.

import {
  PluginRegistry,
  type HealthStatus,
  type MemoryPlugin,
  type MemoryPluginType,
  type PluginConfig,
} from "../plugins.js";
import { SqliteLocalStoragePlugin } from "./storage.js";
import { AppendOnlyLogStoragePlugin, GraphDbStoragePlugin, SqliteSharedStoragePlugin, VectorAnnStoragePlugin } from "./storage-variants.js";
import { FtsRetrievalPlugin } from "./retrieval.js";
import {
  AnnOnlyRetrievalPlugin,
  BitemporalRetrievalPlugin,
  GraphVectorHybridRetrievalPlugin,
  StructureAwareRetrievalPlugin,
} from "./retrieval-variants.js";
import {
  AutoTieredDistillationPlugin,
  DistillationOffPlugin,
  HumanReviewedDistillationPlugin,
} from "./distillation.js";
import {
  CuratedSlicesFeedPlugin,
  EphemeralReadonlyFeedPlugin,
  EntityRelationDomainSchemaPlugin,
  FullContextHandoffPlugin,
  GraphSnapshotsFeedPlugin,
  InstrumentPartyCaseDomainSchemaPlugin,
  LightweightHandoffPlugin,
  NoDomainSchemaPlugin,
  PackScopedVisibilityPlugin,
  PrivateOnlyVisibilityPlugin,
  PublicCapableVisibilityPlugin,
  ReplaySlicesFeedPlugin,
  SessionTraceDomainSchemaPlugin,
  StandardHandoffPlugin,
  TaskContextDomainSchemaPlugin,
  VectorSnapshotsFeedPlugin,
} from "./auxiliary.js";

export interface PresetPlugins {
  storage: string;
  retrieval: string;
  distillation: string;
  handoff: string;
  feed: string;
  visibility: string;
  domainSchema: string;
}

export interface PresetDefinition {
  id: string;
  name: string;
  description: string;
  version: number;
  plugins: PresetPlugins;
  knowledge: {types: string[]; audience: string; allowPublic: boolean; feedEnabled: boolean; reviewEnabled: boolean};
  notification: {channels: string[]; profile: string};
}

const ALL_KNOWLEDGE_TYPES = [
  "Decision", "Howto", "Tutorial", "Reference", "Explanation", "Note", "MOC",
  "Runbook", "Index", "Attested Computation", "Source",
];

export const BUILTIN_PRESETS: PresetDefinition[] = [
  {
    id: "agent-work",
    name: "Agent 日常工作",
    description: "交接件优先、预算受控、蒸馏自动",
    version: 1,
    plugins: {
      storage: "storage:sqlite-local", retrieval: "retrieval:hybrid-fts-vector",
      distillation: "distillation:auto-tiered", handoff: "handoff:standard",
      feed: "feed:ephemeral-readonly", visibility: "visibility:pack-scoped",
      domainSchema: "domainSchema:task-context",
    },
    knowledge: {types: ["Decision", "Howto", "Reference", "Note"], audience: "team", allowPublic: false, feedEnabled: true, reviewEnabled: false},
    notification: {channels: ["inbox", "websocket"], profile: "standard"},
  },
  {
    id: "knowledge-curation",
    name: "知识策展",
    description: "完整知库类型、公开发布、审核队列、引用追踪",
    version: 1,
    plugins: {
      storage: "storage:sqlite-shared", retrieval: "retrieval:structure-aware",
      distillation: "distillation:human-reviewed", handoff: "handoff:standard",
      feed: "feed:curated-slices", visibility: "visibility:public-capable",
      domainSchema: "domainSchema:instrument-party-case",
    },
    knowledge: {types: ALL_KNOWLEDGE_TYPES, audience: "public", allowPublic: true, feedEnabled: true, reviewEnabled: true},
    notification: {channels: ["inbox", "email", "mattermost"], profile: "curator"},
  },
  {
    id: "episodic-trace",
    name: "情景记忆追踪",
    description: "L0 全量、时间旅行、因果链",
    version: 1,
    plugins: {
      storage: "storage:append-only-log", retrieval: "retrieval:bitemporal",
      distillation: "distillation:off", handoff: "handoff:standard",
      feed: "feed:replay-slices", visibility: "visibility:private-only",
      domainSchema: "domainSchema:session-trace",
    },
    knowledge: {types: ["Note"], audience: "private", allowPublic: false, feedEnabled: false, reviewEnabled: false},
    notification: {channels: ["inbox", "websocket", "sse"], profile: "realtime"},
  },
  {
    id: "graph-rag",
    name: "GraphRAG 混合检索",
    description: "实体图谱、向量、全文三路召回",
    version: 1,
    plugins: {
      storage: "storage:graph-db", retrieval: "retrieval:graph-vector-hybrid",
      distillation: "distillation:entity-centric", handoff: "handoff:standard",
      feed: "feed:graph-snapshots", visibility: "visibility:pack-scoped",
      domainSchema: "domainSchema:entity-relation",
    },
    knowledge: {types: ["Reference", "Explanation", "Note", "Attested Computation"], audience: "team", allowPublic: false, feedEnabled: true, reviewEnabled: true},
    notification: {channels: ["inbox", "webhook"], profile: "operator"},
  },
  {
    id: "vector-only",
    name: "纯向量检索",
    description: "边缘/移动/离线轻量部署",
    version: 1,
    plugins: {
      storage: "storage:vector-ann", retrieval: "retrieval:ann-only",
      distillation: "distillation:off", handoff: "handoff:standard",
      feed: "feed:vector-snapshots", visibility: "visibility:private-only",
      domainSchema: "domainSchema:none",
    },
    knowledge: {types: ["Note"], audience: "private", allowPublic: false, feedEnabled: false, reviewEnabled: false},
    notification: {channels: ["inbox"], profile: "silent"},
  },
];

export function createBuiltinPluginRegistry(config: PluginConfig): PluginRegistry {
  const registry = new PluginRegistry();
  // Storage variants are REAL backends (see storage-variants.ts): each id maps
  // to a class with its own persistence behavior, not a shared delegate.
  const storages: MemoryPlugin[] = [
    new SqliteLocalStoragePlugin(config),
    new SqliteSharedStoragePlugin(config),
    new AppendOnlyLogStoragePlugin(config),
    new VectorAnnStoragePlugin(config),
    new GraphDbStoragePlugin(config),
  ];
  // Retrieval variants are REAL strategies (retrieval-variants.ts):
  // structure-aware reranks by knowledge type + MOC expansion; bitemporal
  // carries as-of; graph-vector-hybrid expands through page_links; ann-only
  // scores cosine over page_vectors.
  const retrievals: MemoryPlugin[] = [
    new FtsRetrievalPlugin(config),
    new StructureAwareRetrievalPlugin(config),
    new BitemporalRetrievalPlugin(config),
    new GraphVectorHybridRetrievalPlugin(config),
    new AnnOnlyRetrievalPlugin(config),
  ];
  const autoDistill = new AutoTieredDistillationPlugin(config);
  const plugins: MemoryPlugin[] = [
    ...storages,
    ...retrievals,
    autoDistill,
    new HumanReviewedDistillationPlugin(config),
    new DistillationOffPlugin(config),
    new StandardHandoffPlugin(config),
    new LightweightHandoffPlugin(config),
    new FullContextHandoffPlugin(config),
    new EphemeralReadonlyFeedPlugin(config),
    new CuratedSlicesFeedPlugin(config),
    new ReplaySlicesFeedPlugin(config),
    new GraphSnapshotsFeedPlugin(config),
    new VectorSnapshotsFeedPlugin(config),
    new PackScopedVisibilityPlugin(config),
    new PublicCapableVisibilityPlugin(config),
    new PrivateOnlyVisibilityPlugin(config),
    new TaskContextDomainSchemaPlugin(config),
    new InstrumentPartyCaseDomainSchemaPlugin(config),
    new SessionTraceDomainSchemaPlugin(config),
    new EntityRelationDomainSchemaPlugin(config),
    new NoDomainSchemaPlugin(config),
  ];
  for (const plugin of plugins) registry.register(plugin);
  return registry;
}

export class PresetRegistry {
  private readonly byId = new Map(BUILTIN_PRESETS.map((preset) => [preset.id, preset]));

  get(id: string): PresetDefinition | undefined { return this.byId.get(id); }
  list(): PresetDefinition[] { return [...this.byId.values()]; }

  resolve(id: string): PresetDefinition {
    const preset = this.get(id);
    if (!preset) throw new Error(`unknown preset: ${id}`);
    return preset;
  }
}

export interface ActivePreset {
  preset: PresetDefinition;
  plugins: Record<MemoryPluginType, MemoryPlugin>;
  health: Map<string, HealthStatus>;
}

export class PresetRuntime {
  private active: ActivePreset | null = null;

  constructor(
    private readonly presets = new PresetRegistry(),
    private readonly registry: PluginRegistry,
    private readonly config: PluginConfig,
  ) {}

  current(): ActivePreset | null { return this.active; }

  async activate(id: string): Promise<ActivePreset> {
    const preset = this.presets.resolve(id);
    const plugins = {} as Record<MemoryPluginType, MemoryPlugin>;
    for (const type of Object.keys(preset.plugins) as Array<keyof PresetPlugins>) {
      const pluginId = preset.plugins[type];
      const plugin = this.registry.get(type as MemoryPluginType, pluginId);
      if (!plugin) throw new Error(`preset ${id} references missing plugin ${pluginId}`);
      plugins[type as MemoryPluginType] = plugin;
    }
    await Promise.all(Object.values(plugins).map((p) => p.initialize({...this.config, presetId: id, pluginId: p.name})));
    // Health is judged PER PRESET: a variant that honestly reports unhealthy
    // for its own requirements (ann-only without an embedder) must not fail an
    // unrelated preset that never selects it.
    const health = new Map<string, HealthStatus>();
    for (const plugin of Object.values(plugins)) {
      const started = Date.now();
      try {
        const status = await plugin.healthCheck();
        health.set(plugin.name, {...status, latencyMs: status.latencyMs ?? Date.now() - started});
      } catch (err) {
        health.set(plugin.name, {healthy: false, latencyMs: Date.now() - started, details: {error: String(err)}});
      }
    }
    const failed = [...health.entries()].filter(([, status]) => !status.healthy);
    if (failed.length) throw new Error(`preset ${id} health failed: ${failed.map(([name]) => name).join(", ")}`);
    this.active = {preset, plugins, health};
    return this.active;
  }

  async switch(id: string): Promise<ActivePreset> {
    const previous = this.active;
    const next = await this.activate(id);
    if (previous && previous !== next) {
      await Promise.all(Object.values(previous.plugins).map((p) => p.shutdown()));
    }
    return next;
  }
}
