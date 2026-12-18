import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const distIndex = new URL("../index.js", import.meta.url).pathname;

function run(data: string, args: string[]): string {
  return execFileSync(process.execPath, [distIndex, ...args], {
    encoding: "utf8",
    env: {...process.env, FD_MEMORY_DATA: data},
  });
}

test("CLI lists builtin plugins and presets", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-plugin-cli-"));
  try {
    const plugins = JSON.parse(run(data, ["plugin", "list"]));
    assert.ok(plugins.plugins.some((p: {id: string}) => p.id === "storage:sqlite-local"));
    assert.equal(plugins.currentPreset, "agent-work");

    const presets = JSON.parse(run(data, ["preset", "list"]));
    assert.deepEqual(presets.map((p: {id: string}) => p.id), [
      "agent-work", "knowledge-curation", "episodic-trace", "graph-rag", "vector-only",
    ]);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("CLI preset set reports a completed switch", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-plugin-cli-set-"));
  try {
    const out = run(data, ["preset", "set", "knowledge-curation"]);
    assert.match(out, /Switched to knowledge-curation in [\d.]+s/);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
