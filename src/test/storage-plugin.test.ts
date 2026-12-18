import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteLocalStoragePlugin, type StoragePlugin } from "../plugins/storage.js";
import { newPage } from "../okf.js";
import type { PluginConfig } from "../plugins.js";

function config(dataDir: string): PluginConfig {
  return {
    presetId: "agent-work",
    pluginId: "storage:sqlite-local",
    options: {},
    dataDir,
    rootKey: "u-test",
    identity: {kind: "person", namespace: "u/test"},
  };
}

test("sqlite-local storage plugin wraps StoreRoot without changing truth", async () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-storage-plugin-"));
  const plugin: StoragePlugin = new SqliteLocalStoragePlugin();
  try {
    await plugin.initialize(config(data));
    assert.equal((await plugin.healthCheck()).healthy, true);

    const rel = plugin.write({
      project: "default",
      typeDir: "notes",
      slug: "plugin-storage",
      page: newPage("note", "plugin storage", "body from plugin"),
    });
    assert.equal(rel, "default/notes/plugin-storage.md");
    assert.equal(plugin.readByRel(rel)?.body.trim(), "body from plugin");
    assert.ok(plugin.listPages("default").some((row) => row.path === rel));

    assert.equal(plugin.forget(rel), true);
    assert.equal(plugin.readByRel(rel)?.frontmatter.forgotten_at !== undefined, true);
    assert.equal(plugin.listPages("default").some((row) => row.path === rel), false);

    await plugin.shutdown();
    assert.throws(() => plugin.root(), /not initialized/);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
