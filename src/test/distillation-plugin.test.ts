import { test } from "node:test";
import assert from "node:assert/strict";
import { AutoTieredDistillationPlugin, DistillationOffPlugin, HumanReviewedDistillationPlugin } from "../plugins/distillation.js";
import type { PluginConfig } from "../plugins.js";

const config: PluginConfig = {
  presetId: "agent-work",
  pluginId: "distillation:auto-tiered",
  options: {confidenceThreshold: 0.7, hitThreshold: 10},
  dataDir: "/tmp/fd-memory-distill-plugin",
  rootKey: "u-test",
  identity: {kind: "person", namespace: "u/test"},
};

test("auto-tiered distillation promotes only with both signals", async () => {
  const plugin = new AutoTieredDistillationPlugin(config);
  await plugin.initialize(config);
  assert.equal((await plugin.healthCheck()).healthy, true);

  const both = await plugin.promote({id: "p1"}, {modelConfidence: 0.8, retrievalHits: 12});
  assert.equal(both.action, "promote");
  assert.equal(both.newTier, "stable");

  const confidentOnly = await plugin.promote({id: "p2"}, {modelConfidence: 0.9, retrievalHits: 0});
  assert.equal(confidentOnly.action, "conflict");

  const usedOnly = await plugin.promote({id: "p3"}, {modelConfidence: 0.2, retrievalHits: 50});
  assert.equal(usedOnly.action, "conflict");

  const neither = await plugin.promote({id: "p4"}, {modelConfidence: 0.2, retrievalHits: 0});
  assert.equal(neither.action, "keep-draft");

  const batch = await plugin.distill({count: 3});
  assert.equal(batch.mode, "auto-tiered");
  assert.equal(batch.scheduled, true);
});

test("human-reviewed and off plugins do not auto-promote", async () => {
  const human = new HumanReviewedDistillationPlugin(config);
  const off = new DistillationOffPlugin(config);
  assert.equal((await human.promote({id: "p"}, {modelConfidence: 1, retrievalHits: 999})).action, "keep-draft");
  assert.equal((await off.promote({id: "p"}, {modelConfidence: 1, retrievalHits: 999})).action, "keep-draft");
  assert.equal((await off.distill({count: 5})).mode, "off");
});
