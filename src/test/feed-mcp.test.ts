import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Service } from "../http.js";
import { normalizeSlice } from "../feed.js";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";

function tmpData(): string {
  return mkdtempSync(join(tmpdir(), "fdm-test-"));
}

async function createTestService(): Promise<{ service: Service; dataDir: string }> {
  const dataDir = tmpData();
  const service = new Service({ dataDir, port: 0, pepper: "test-pepper" });
  await new Promise<void>((resolve) => {
    service.listen();
    (service as any).server.once("listening", () => resolve());
  });
  return { service, dataDir };
}

async function request(service: Service, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: any }> {
  const port = (service as any).server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

async function mcp(service: Service, token: string, method: string, params: unknown): Promise<any> {
  const res = await request(service, "POST", "/mcp", token, { jsonrpc: "2.0", id: 1, method, params });
  assert.equal(res.status, 200);
  return res.body.result;
}

function writePage(dataDir: string, rootKey: string, project: string, title: string, body: string) {
  new StoreRoot(dataDir, rootKey).writePage(project, "notes", title.replace(/\s+/g, "-").slice(0, 64), newPage("note", title, body));
}

test("MCP feed face: read tools only, and the visible set is the slice", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const person = service.tokens.mint("person", "u/testuser", "test-person").token;
    writePage(dataDir, "u-testuser", "default", "inside-slice", "visible through the feed");
    writePage(dataDir, "u-testuser", "other", "outside-slice", "must not be visible through the feed");

    const slice = normalizeSlice({ layers: ["L1"], projects: ["default"], min_tier: "draft" });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "mcp-feed", slice);

    // tools/list: no write tool on the feed face
    const listed = await mcp(service, feed.token, "tools/list", {});
    const names = (listed.tools ?? []).map((t: any) => t.name);
    assert.ok(names.includes("memory_query"), "read tools must be listed");
    for (const w of ["memory_write_page", "memory_handoff_begin", "memory_handoff_accept", "memory_handoff_cancel"]) {
      assert.ok(!names.includes(w), `${w} must be removed from the feed face`);
    }

    // tools/call: only the slice project's page comes back
    const recent = await mcp(service, feed.token, "tools/call", { name: "memory_recent", arguments: { limit: 10 } });
    const recentBody = JSON.parse(recent.content[0].text);
    const titles = (recentBody.pages ?? []).map((p: any) => p.title);
    assert.ok(titles.includes("inside-slice"), "slice project page must be visible");
    assert.ok(!titles.includes("outside-slice"), "project outside the slice must be invisible");
    assert.ok(service.tokens.getFeed(feed.id, "u/testuser")!.read_count >= 1, "an MCP read tool call must be counted");

    // HTTP /memory shows the same visible set as MCP
    const http = await request(service, "GET", "/memory?scope=default&limit=50", feed.token);
    assert.equal(http.status, 200);
    const httpTitles = (http.body.items ?? []).filter((i: any) => i.layer !== "L0").map((i: any) => i.title);
    assert.deepEqual(new Set(httpTitles), new Set(titles.filter((t: string) => t === "inside-slice")));

    // a write tool is not callable even by name
    const write = await request(service, "POST", "/mcp", feed.token, {
      jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "memory_write_page", arguments: { title: "x", body: "y" } },
    });
    assert.ok(write.body?.error || write.body?.result?.isError, "write tool must be unknown/error on the feed face");
  } finally {
    (service as any).server?.close?.();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
