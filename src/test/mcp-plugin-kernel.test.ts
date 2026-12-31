import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Service } from "../http.js";
import { buildTools } from "../mcp.js";
import type { Scope } from "../auth.js";

const EXISTING_TOOL_NAMES = [
  "memory_handoff_begin",
  "memory_handoff_list",
  "memory_handoff_accept",
  "memory_handoff_cancel",
  "memory_query",
  "memory_profile_list",
  "memory_profile_declare",
  "memory_recent",
  "memory_read_page",
  "memory_write_page",
  "memory_by_domain",
  "memory_overview",
];

test("MCP surface is built from the plugin-backed StoreRoot", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-mcp-plugin-"));
  try {
    const service = new Service({dataDir: data, port: 49375, pepper: "test"});
    const root = service.rootForKey("u-test");
    assert.equal(service.rootForKey("u-test"), root);

    const scope: Scope = {tokenId: "t1", kind: "person", namespace: "u/test"};
    const tools = buildTools(scope, root, {allows: () => true});
    assert.deepEqual(tools.map((t) => t.name), EXISTING_TOOL_NAMES);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
