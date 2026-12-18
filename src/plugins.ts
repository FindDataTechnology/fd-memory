// Memory plugin kernel: one closed set of capability types, a registry, and a
// lifecycle contract. This module is deliberately free of StoreRoot/http/mcp
// imports so both the service and external plugins can depend on it without a
// cycle.

export const MEMORY_PLUGIN_TYPES = [
  "storage",
  "retrieval",
  "distillation",
  "handoff",
  "feed",
  "visibility",
  "domainSchema",
] as const;

export type MemoryPluginType = (typeof MEMORY_PLUGIN_TYPES)[number];

export interface HealthStatus {
  healthy: boolean;
  details?: Record<string, unknown>;
  latencyMs?: number;
}

export interface CallerIdentity {
  kind: string;
  namespace: string;
  tokenId?: string;
}

export interface PluginConfig {
  presetId: string;
  pluginId: string;
  options: Record<string, unknown>;
  dataDir: string;
  rootKey: string;
  identity: CallerIdentity;
}

export interface MemoryPlugin {
  /** Full id, e.g. `storage:sqlite-local`. */
  readonly name: string;
  readonly version: string;
  readonly type: MemoryPluginType;
  initialize(config: PluginConfig): Promise<void>;
  shutdown(): Promise<void>;
  healthCheck(): Promise<HealthStatus>;
}

export function pluginKey(type: MemoryPluginType, name: string): string {
  const bare = name.startsWith(`${type}:`) ? name.slice(type.length + 1) : name;
  return `${type}:${bare}`;
}

export class PluginRegistry {
  private readonly plugins = new Map<string, MemoryPlugin>();

  register(plugin: MemoryPlugin): void {
    if (!MEMORY_PLUGIN_TYPES.includes(plugin.type)) {
      throw new Error(`unknown plugin type: ${plugin.type}`);
    }
    if (!plugin.name || !plugin.version) {
      throw new Error("plugin name and version are required");
    }
    const key = pluginKey(plugin.type, plugin.name);
    const existing = this.plugins.get(key);
    if (existing) {
      if (existing === plugin) return;
      throw new Error(`duplicate plugin: ${key}`);
    }
    this.plugins.set(key, plugin);
  }

  get(type: MemoryPluginType, name: string): MemoryPlugin | undefined {
    return this.plugins.get(pluginKey(type, name));
  }

  list(type?: MemoryPluginType): MemoryPlugin[] {
    const all = [...this.plugins.values()];
    return type ? all.filter((p) => p.type === type) : all;
  }

  async healthCheckAll(): Promise<Map<string, HealthStatus>> {
    const out = new Map<string, HealthStatus>();
    for (const [key, plugin] of this.plugins) {
      const started = Date.now();
      try {
        const status = await plugin.healthCheck();
        out.set(key, { ...status, latencyMs: status.latencyMs ?? Date.now() - started });
      } catch (err) {
        out.set(key, {
          healthy: false,
          latencyMs: Date.now() - started,
          details: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }
    return out;
  }
}

export const defaultPluginRegistry = new PluginRegistry();
