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

function writePage(dataDir: string, rootKey: string, project: string, title: string) {
  new StoreRoot(dataDir, rootKey).writePage(project, "notes", title, newPage("note", title, "secret body that must never appear in evidence"));
}

test("使用证据：读取后计数 +1、last_used_at 更新，且证据不含正文", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const person = service.tokens.mint("person", "u/testuser", "test-person").token;
    writePage(dataDir, "u-testuser", "default", "evidence-page");
    const slice = normalizeSlice({ layers: ["L1"], projects: ["default"], min_tier: "draft" });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "evidence-feed", slice);

    const before = service.tokens.getFeed(feed.id, "u/testuser")!;
    assert.equal(before.read_count, 0);
    assert.equal(before.last_used_at, null);

    const read = await request(service, "GET", "/memory?scope=default", feed.token);
    assert.equal(read.status, 200);

    const after = service.tokens.getFeed(feed.id, "u/testuser")!;
    assert.equal(after.read_count, 1);
    assert.ok(after.last_used_at, "last_used_at must be stamped");

    const listed = await request(service, "GET", "/feeds", person);
    const row = listed.body.feeds.find((f: any) => f.id === feed.id);
    assert.ok(row, "feed must be listed");
    assert.equal(row.read_count, 1);
    assert.ok(!JSON.stringify(row).includes("secret body"), "evidence must not carry page bodies");
  } finally {
    (service as any).server?.close?.();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("使用证据：noteRead 写失败不阻塞读取", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const person = service.tokens.mint("person", "u/testuser", "test-person").token;
    writePage(dataDir, "u-testuser", "default", "resilient-page");
    const slice = normalizeSlice({ layers: ["L1"], projects: ["default"], min_tier: "draft" });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "resilient-feed", slice);

    // Evidence is best-effort: a broken companion write must not fail the read.
    const original = service.tokens.noteRead.bind(service.tokens);
    (service.tokens as any).noteRead = () => { throw new Error("companion write failed"); };
    try {
      const read = await request(service, "GET", "/memory?scope=default", feed.token);
      assert.equal(read.status, 200);
    } finally {
      (service.tokens as any).noteRead = original;
    }
  } finally {
    (service as any).server?.close?.();
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
