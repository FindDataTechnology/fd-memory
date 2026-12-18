import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FtsRetrievalPlugin } from "../plugins/retrieval.js";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import type { PluginConfig } from "../plugins.js";

function config(dataDir: string): PluginConfig {
  return {presetId: "agent-work", pluginId: "retrieval:hybrid-fts-vector", options: {}, dataDir, rootKey: "u-test", identity: {kind: "person", namespace: "u/test"}};
}

test("retrieval plugin searches pages and reports truncation honestly", async () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-retrieval-plugin-"));
  const plugin = new FtsRetrievalPlugin();
  try {
    await plugin.initialize(config(data));
    const root = new StoreRoot(data, "u-test");
    root.writePage("default", "notes", "retrieval-plugin", newPage("note", "retrieval plugin", "needle alpha"));
    root.writePage("default", "notes", "retrieval-plugin-2", newPage("note", "retrieval plugin two", "needle beta"));

    const result = await plugin.search({q: "needle", limit: 10});
    assert.equal(result.strategy, "fts5");
    assert.ok(result.results.some((r) => r.type === "note"));
    assert.equal(result.truncated, false);
    assert.deepEqual(await plugin.rerank(result.results), result.results);
    assert.equal((await plugin.explain(result)).path, "fts5");

    const capped = await plugin.search({q: "needle", limit: 1});
    assert.equal(capped.budgetUsed, 1);
    assert.equal(capped.truncated, true);
    assert.equal(capped.remaining, 1);

    await plugin.shutdown();
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
