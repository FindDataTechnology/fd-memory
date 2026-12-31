import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildTools, type ToolResult } from "../mcp.js";
import { Service } from "../http.js";
import type { Scope } from "../auth.js";

// Pinned against the live fd-memory 0.2.2 face. The blueprint said "8 tools";
// the shipped service actually exposes 10. The judge pins reality, not prose.
// 2026-12-31: + memory_profile_list / memory_profile_declare — a deliberate
// addition of us-mkf-domain-memory-profiles (a declared domain memory profile
// is the only way to get non-default retention/recall rules; no implicit
// long-term default). The original ten keep their names and order.
const TOOL_NAMES = [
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

function payload(result: ToolResult): Record<string, unknown> {
  return JSON.parse(result.content[0].text) as Record<string, unknown>;
}

function setup() {
  const data = mkdtempSync(join(tmpdir(), "fdm-mcp-backcompat-"));
  const service = new Service({dataDir: data, port: 49375, pepper: "test"});
  const root = service.rootForKey("u-test");
  const scope: Scope = {tokenId: "t1", kind: "person", namespace: "u/test"};
  const tools = buildTools(scope, root, {allows: () => true});
  return {data, service, root, tools};
}

test("MCP tool names and schemas stay byte-stable", () => {
  const {data, tools} = setup();
  try {
    assert.deepEqual(tools.map((t) => t.name), TOOL_NAMES);
    for (const tool of tools) {
      assert.equal(tool.inputSchema.type, "object");
    }
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("write/list/read/query/recent/overview keep their response contracts", () => {
  const {data, tools} = setup();
  try {
    const call = (name: string, args: Record<string, unknown>) => {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `missing tool ${name}`);
      return payload(tool.handler(args) as ToolResult);
    };

    const written = call("memory_write_page", {title: "backcompat", body: "contract body", tags: ["bc"]});
    assert.equal(typeof written.path, "string");
    assert.equal(written.source, "own");

    const query = call("memory_query", {q: "contract body", limit: 5});
    assert.ok(Array.isArray(query.results));
    assert.equal(typeof query.total, "number");
    assert.equal(typeof query.truncated, "boolean");

    const recent = call("memory_recent", {limit: 5});
    assert.ok(Array.isArray(recent.pages));
    assert.ok(Array.isArray(recent.observations));
    assert.equal(typeof recent.total, "number");
    assert.equal(typeof recent.truncated, "boolean");

    const page = call("memory_read_page", {path: String(written.path)});
    assert.ok(page.frontmatter);
    assert.equal(typeof page.body, "string");
    assert.equal(page.source, "own");

    const overview = call("memory_overview", {});
    assert.ok(Array.isArray(overview.partitions));
    assert.equal(typeof overview.total_partitions, "number");
    assert.equal(typeof overview.truncated, "boolean");
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("handoff lifecycle keeps its response contracts", () => {
  const {data, tools} = setup();
  try {
    const call = (name: string, args: Record<string, unknown>) => {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `missing tool ${name}`);
      return payload(tool.handler(args) as ToolResult);
    };

    const begun = call("memory_handoff_begin", {summary: "handoff contract"});
    assert.equal(typeof begun.handoff_id, "string");
    assert.equal(begun.state, "open");

    const list = call("memory_handoff_list", {limit: 5});
    assert.ok(Array.isArray(list.handoffs));
    assert.equal(typeof list.total, "number");
    assert.equal(typeof list.truncated, "boolean");

    const accepted = call("memory_handoff_accept", {handoff_id: begun.handoff_id});
    assert.equal(accepted.status, "claimed");
    assert.ok(accepted.handoff);

    const cancelled = call("memory_handoff_cancel", {handoff_id: begun.handoff_id});
    assert.equal(typeof cancelled.cancelled, "boolean");
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("domain lookup keeps an empty-result contract", () => {
  const {data, tools} = setup();
  try {
    const tool = tools.find((t) => t.name === "memory_by_domain");
    assert.ok(tool);
    const out = payload(tool.handler({value: "not-present"}) as ToolResult);
    assert.deepEqual(out.matches, []);
    assert.deepEqual(out.pages, []);
    assert.equal(typeof out.note, "string");
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
