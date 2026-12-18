import { test } from "node:test";
import assert from "node:assert/strict";
import {
  PluginRegistry,
  defaultPluginRegistry,
  MEMORY_PLUGIN_TYPES,
  pluginKey,
  type HealthStatus,
  type MemoryPlugin,
  type MemoryPluginType,
  type PluginConfig,
} from "../plugins.js";

const config: PluginConfig = {
  presetId: "agent-work",
  pluginId: "storage:test",
  options: {},
  dataDir: "/tmp/fd-memory-plugin-test",
  rootKey: "u-test",
  identity: {kind: "person", namespace: "u/test"},
};

class FakePlugin implements MemoryPlugin {
  constructor(
    readonly name: string,
    readonly type: MemoryPluginType,
    readonly version = "1.0.0",
    readonly health: HealthStatus = {healthy: true},
  ) {}
  async initialize(_config: PluginConfig): Promise<void> {}
  async shutdown(): Promise<void> {}
  async healthCheck(): Promise<HealthStatus> { return this.health; }
}

test("plugin types are the seven closed capability classes", () => {
  assert.deepEqual([...MEMORY_PLUGIN_TYPES], [
    "storage", "retrieval", "distillation", "handoff", "feed", "visibility", "domainSchema",
  ]);
});

test("pluginKey accepts short or full ids", () => {
  assert.equal(pluginKey("storage", "sqlite-local"), "storage:sqlite-local");
  assert.equal(pluginKey("storage", "storage:sqlite-local"), "storage:sqlite-local");
});

test("registry registers, filters and rejects duplicates", () => {
  const registry = new PluginRegistry();
  const storage = new FakePlugin("storage:sqlite-local", "storage");
  const retrieval = new FakePlugin("retrieval:hybrid-fts-vector", "retrieval");
  registry.register(storage);
  registry.register(retrieval);
  registry.register(storage); // idempotent same instance

  assert.equal(registry.get("storage", "sqlite-local"), storage);
  assert.equal(registry.get("storage", "storage:sqlite-local"), storage);
  assert.deepEqual(registry.list("storage"), [storage]);
  assert.equal(registry.list().length, 2);
  assert.throws(() => registry.register(new FakePlugin("sqlite-local", "storage")), /duplicate plugin/);
});

test("registry rejects unknown plugin type", () => {
  const registry = new PluginRegistry();
  assert.throws(
    () => registry.register(new FakePlugin("bogus:x", "bogus" as MemoryPluginType)),
    /unknown plugin type/,
  );
});

test("healthCheckAll records plugin health and latency", async () => {
  const registry = new PluginRegistry();
  registry.register(new FakePlugin("storage:ok", "storage"));
  registry.register(new FakePlugin("retrieval:bad", "retrieval", "1.0.0", {healthy: false, details: {reason: "down"}}));
  const health = await registry.healthCheckAll();
  assert.equal(health.get("storage:ok")?.healthy, true);
  assert.equal(health.get("retrieval:bad")?.healthy, false);
  assert.deepEqual(health.get("retrieval:bad")?.details, {reason: "down"});
  assert.ok(typeof health.get("storage:ok")?.latencyMs === "number");
});

test("fake plugin lifecycle contract is usable", async () => {
  const plugin = new FakePlugin("feed:ephemeral-readonly", "feed");
  await plugin.initialize(config);
  await plugin.shutdown();
  assert.equal((await plugin.healthCheck()).healthy, true);
  assert.ok(defaultPluginRegistry.list().length >= 0);
});
