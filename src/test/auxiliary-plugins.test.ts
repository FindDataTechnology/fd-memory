import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EphemeralReadonlyFeedPlugin,
  PackScopedVisibilityPlugin,
  StandardHandoffPlugin,
  TaskContextDomainSchemaPlugin,
} from "../plugins/auxiliary.js";
import type { PluginConfig } from "../plugins.js";

function config(dataDir: string): PluginConfig {
  return {presetId: "agent-work", pluginId: "aux", options: {}, dataDir, rootKey: "u-test", identity: {kind: "person", namespace: "u/test"}};
}

test("auxiliary plugins provide the four default preset capabilities", async () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-aux-plugins-"));
  const cfg = config(data);
  const handoff = new StandardHandoffPlugin(cfg);
  const feed = new EphemeralReadonlyFeedPlugin(cfg);
  const visibility = new PackScopedVisibilityPlugin(cfg);
  const domain = new TaskContextDomainSchemaPlugin(cfg);
  try {
    for (const plugin of [handoff, feed, visibility, domain]) {
      await plugin.initialize(cfg);
      assert.equal((await plugin.healthCheck()).healthy, true);
    }

    const begun = handoff.begin("default", "plugin handoff");
    assert.equal(handoff.open("default").some((row) => row.id === begun.id), true);
    assert.equal(handoff.claim(begun.id, "verifier").claimed, true);

    assert.deepEqual(feed.describe(), {mode: "readonly", curated: false, maxSlices: 10});
    assert.deepEqual(visibility.resolve("own", "default", false), {project: "default"});
    assert.deepEqual(visibility.resolve("shared", "default", false), {error: "shared_is_deployment_pack_only"});
    assert.deepEqual(domain.tag({task_id: "t1", other: 1}), ["task_id"]);

    for (const plugin of [handoff, feed, visibility, domain]) await plugin.shutdown();
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
