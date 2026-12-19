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
    const server = (service as any).server;
    server.once("listening", () => resolve());
  });
  return { service, dataDir };
}

async function request(service: Service, method: string, path: string, token: string, body?: unknown): Promise<{ status: number; body: unknown }> {
  const port = (service as any).server.address().port;
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      "authorization": `Bearer ${token}`,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json: unknown;
  try { json = JSON.parse(text); } catch { json = text; }
  return { status: res.status, body: json };
}

function writeTestPage(dataDir: string, rootKey: string, project: string, type: string, title: string, body: string, metadata?: Record<string, unknown>) {
  const root = new StoreRoot(dataDir, rootKey);
  const page = newPage(type as any, title, body, { metadata });
  root.writePage(project, type === "note" ? "notes" : type === "fact" ? "facts" : "experiences", title.replace(/\s+/g, "-").slice(0, 64), page);
}

function closeService(service: Service) {
  (service as any).server?.close?.();
}

test("feed scope: /digest 返回 feed 自证字段", async () => {
  const { service, dataDir } = await createTestService();
  try {
    // 创建 person token
    const personToken = service.tokens.mint("person", "u/testuser", "test-person").token;
    // 写入一些测试数据
    writeTestPage(dataDir, "u-testuser", "default", "note", "Test Note", "This is a test note body for digest.", { kind: "note" });

    // 创建 feed
    const slice = normalizeSlice({ layers: ["L1"], budget: 100 });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "test-feed", slice);
    const feedToken = feed.token;

    // 用 feed token 读 /digest
    const res = await request(service, "GET", "/digest?project=default&k=5&budget=80", feedToken);
    assert.equal(res.status, 200);
    const body = res.body as any;
    // 验证响应包含 feed 自证字段
    assert.ok(body.feed, "响应应包含 feed 字段");
    assert.ok(body.feed.id, "feed.id 应存在");
    assert.ok(body.feed.slice_hash, "feed.slice_hash 应存在");
    assert.equal(body.feed.id, feed.id);
  } finally {
    closeService(service);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("feed scope: /memory 返回 feed 自证字段", async () => {
  const { service, dataDir } = await createTestService();
  try {
    // 创建 person token
    const personToken = service.tokens.mint("person", "u/testuser", "test-person").token;
    // 写入一些测试数据
    writeTestPage(dataDir, "u-testuser", "default", "note", "Test Note", "This is a test note for memory.", { kind: "note" });

    // 创建 feed
    const slice = normalizeSlice({ layers: ["L1"], budget: 100 });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "test-feed", slice);
    const feedToken = feed.token;

    // 用 feed token 读 /memory
    const res = await request(service, "GET", "/memory?scope=default&limit=10", feedToken);
    assert.equal(res.status, 200);
    const body = res.body as any;
    // 验证响应包含 feed 自证字段
    assert.ok(body.feed, "响应应包含 feed 字段");
    assert.ok(body.feed.id, "feed.id 应存在");
    assert.ok(body.feed.slice_hash, "feed.slice_hash 应存在");
    assert.equal(body.feed.id, feed.id);
  } finally {
    closeService(service);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("feed scope: 写面 /pages/write 被拒 403", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const slice = normalizeSlice({ layers: ["L1"] });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "test-feed", slice);
    const feedToken = feed.token;

    const res = await request(service, "POST", "/pages/write", feedToken, {
      project: "default",
      type: "note",
      title: "Test",
      body: "Body",
    });
    assert.equal(res.status, 403);
    const body = res.body as any;
    assert.equal(body.error, "feed_read_only");
  } finally {
    closeService(service);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("feed scope: 禁用后 403", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const slice = normalizeSlice({ layers: ["L1"] });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "test-feed", slice);
    const feedToken = feed.token;

    // 禁用 feed
    service.tokens.disableFeed(feed.id, "u/testuser");

    const res = await request(service, "GET", "/digest?project=default", feedToken);
    assert.equal(res.status, 403); // feed 禁用后在 feeds 表 disabled_at 不为空，getFeedByTokenId 返回 null
    const body = res.body as any;
    assert.equal(body.error, "feed_not_found_or_disabled");
  } finally {
    closeService(service);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("feed scope: 轮换后旧钥 401 新钥可用", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const slice = normalizeSlice({ layers: ["L1"] });
    const feed = service.tokens.createFeed("u/testuser", "u/testuser", "test-feed", slice);
    const oldToken = feed.token;

    // 轮换
    const rotated = service.tokens.rotateFeed(feed.id, "u/testuser")!;
    const freshKey = rotated.token;

    // 旧钥 401
    const resOld = await request(service, "GET", "/digest?project=default", oldToken);
    assert.equal(resOld.status, 401);

    // 新钥可用
    const resNew = await request(service, "GET", "/digest?project=default", freshKey);
    assert.equal(resNew.status, 200);
    const body = resNew.body as any;
    assert.ok(body.feed);
    assert.equal(body.feed.id, feed.id);
  } finally {
    closeService(service);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
test("GET /feeds 返回 owner_ns（Portal 建入口下拉唯一合法源，缺它只能给占位被 403）", async () => {
  const { service, dataDir } = await createTestService();
  try {
    const person = service.tokens.mint("person", "u/testuser", "test-person").token;
    const res = await request(service, "GET", "/feeds", person);
    assert.equal(res.status, 200);
    const body = res.body as any;
    assert.equal(body.owner_ns, "u/testuser");
    assert.ok(Array.isArray(body.feeds));

    // 拿同一个 owner_ns 建入口必须成功；别的值必须被拒。
    const ok = await request(service, "POST", "/feeds", person, {
      source_root: body.owner_ns, label: "from-portal", slice: { min_tier: "stable" },
    });
    assert.equal(ok.status, 201);
    const bad = await request(service, "POST", "/feeds", person, {
      source_root: "u/current", label: "placeholder", slice: { min_tier: "stable" },
    });
    assert.equal(bad.status, 403);
    assert.equal((bad.body as any).error, "forbidden_source_root");
  } finally {
    closeService(service);
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
