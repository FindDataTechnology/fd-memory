import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUILTIN_PRESETS, PresetRegistry, PresetRuntime, createBuiltinPluginRegistry } from "../plugins/presets.js";
import type { PluginConfig } from "../plugins.js";

test("builtin presets cover all five scenarios", () => {
  const presets = new PresetRegistry();
  assert.deepEqual(presets.list().map((p) => p.id), [
    "agent-work", "knowledge-curation", "episodic-trace", "graph-rag", "vector-only",
  ]);
  for (const preset of BUILTIN_PRESETS) {
    assert.equal(Object.keys(preset.plugins).length, 7);
  }
});

test("preset runtime activates and switches seven healthy plugins", async () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-preset-runtime-"));
  const config: PluginConfig = {
    presetId: "agent-work", pluginId: "runtime", options: {}, dataDir: data,
    rootKey: "u-test", identity: {kind: "person", namespace: "u/test"},
  };
  const registry = createBuiltinPluginRegistry(config);
  const runtime = new PresetRuntime(new PresetRegistry(), registry, config);
  try {
    const active = await runtime.activate("agent-work");
    assert.equal(active.preset.id, "agent-work");
    assert.equal(Object.keys(active.plugins).length, 7);
    assert.ok([...active.health.values()].every((h) => h.healthy));

    const started = Date.now();
    const switched = await runtime.switch("knowledge-curation");
    assert.equal(switched.preset.id, "knowledge-curation");
    assert.ok(Date.now() - started < 5000);
    assert.equal(switched.plugins.retrieval.name, "retrieval:structure-aware");
    assert.ok([...switched.health.values()].every((h) => h.healthy));
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("unknown preset is named, not silently defaulted", () => {
  const presets = new PresetRegistry();
  assert.throws(() => presets.resolve("does-not-exist"), /unknown preset: does-not-exist/);
});
