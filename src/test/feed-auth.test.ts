import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenStore } from "../auth.js";
import { normalizeSlice } from "../feed.js";

function tmpData(): string {
  return mkdtempSync(join(tmpdir(), "fdm-test-"));
}

test("feed key 的 allows 恒 false", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const { token, id } = store.mint("feed", "u/testuser", "test-feed");
    const scope = store.verify(token)!;
    // feed 令牌对任何命名空间的 allows 都应为 false
    assert.equal(store.allows(scope.tokenId, "u/testuser", "r"), false);
    assert.equal(store.allows(scope.tokenId, "u/testuser", "rw"), false);
    assert.equal(store.allows(scope.tokenId, "d/pack1/agent1", "r"), false);
    assert.equal(store.allows(scope.tokenId, "d/pack1", "r"), false);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("mint feed 不写 grant 行", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const { token, id } = store.mint("feed", "u/testuser", "test-feed");
    const scope = store.verify(token)!;
    const grants = store.grantsFor(scope.tokenId);
    assert.equal(grants.length, 0);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("feed id 不复用", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    const f1 = store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    const f2 = store.createFeed("u/testuser", "u/testuser", "feed2", slice);
    assert.notEqual(f1.id, f2.id);
    assert.notEqual(f1.token, f2.token);
    assert.notEqual(f1.tokenId, f2.tokenId);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("rotate 换 token_id 但 id/slice 不变", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({ layers: ["L1"], budget: 100 });
    const feed = store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    const before = store.getFeed(feed.id, "u/testuser")!;
    const rotated = store.rotateFeed(feed.id, "u/testuser")!;
    const after = store.getFeed(feed.id, "u/testuser")!;
    assert.equal(after.id, before.id);
    assert.equal(after.slice_json, before.slice_json);
    assert.notEqual(after.token_id, before.token_id);
    // 旧 token 应该失效
    const oldScope = store.verify(feed.token);
    assert.equal(oldScope, null);
    // 新 token 应该有效
    const newScope = store.verify(rotated.token)!;
    assert.equal(newScope.kind, "feed");
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("noteRead 累加计数", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    const feed = store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    const before = store.getFeed(feed.id, "u/testuser")!;
    assert.equal(before.read_count, 0);
    store.noteRead(feed.id);
    const after = store.getFeed(feed.id, "u/testuser")!;
    assert.equal(after.read_count, 1);
    assert.ok(after.last_used_at !== null);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("createFeed: 无权使用源 root 被拒", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    try {
      // user1 尝试使用 user2 的 root
      store.createFeed("u/user1", "u/user2", "feed1", slice);
      assert.fail("应抛出");
    } catch (e) {
      assert.ok(e instanceof Error);
      assert.ok(e.message.includes("无权使用"));
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("createFeed: 绑定的 d/ root 可建", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    // 先绑定 root_owner
    store.bindRootOwner("d/pack1", "testuser", "test");
    const feed = store.createFeed("u/testuser", "d/pack1", "feed1", slice);
    assert.ok(feed.id);
    assert.ok(feed.token);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("createFeed: 记录里归一化的 source_root 可直接复用", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    const feed = store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    const stored = store.getFeed(feed.id, "u/testuser")!.source_root;
    assert.equal(stored, "u-testuser", "stored root key is the safeSegment form");
    assert.equal(store.canUseRoot("u/testuser", stored), true, "the stored form must still validate");
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("listFeeds: 仅列本人根族的所有入口，不含 key", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    store.createFeed("u/testuser", "u/testuser", "feed2", slice);
    const feeds = store.listFeeds("u/testuser");
    assert.equal(feeds.length, 2);
    // 验证不含 token 字段（只有 token_id）
    for (const f of feeds) {
      assert.ok(!("token" in f));
      assert.ok("token_id" in f);
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("updateFeed: 改 label 和 slice", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice1 = normalizeSlice({ layers: ["L1"] });
    const feed = store.createFeed("u/testuser", "u/testuser", "feed1", slice1);
    const slice2 = normalizeSlice({ layers: ["L1"], budget: 200 });
    const ok = store.updateFeed(feed.id, "u/testuser", { label: "new-label", slice: slice2 });
    assert.equal(ok, true);
    const updated = store.getFeed(feed.id, "u/testuser")!;
    assert.equal(updated.label, "new-label");
    assert.ok(updated.slice_json.includes("L1"));
    assert.ok(updated.slice_json.includes("200"));
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("deleteFeed: 删除 feed 并清理 token", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    const feed = store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    const tokenId = feed.tokenId;
    const ok = store.deleteFeed(feed.id, "u/testuser");
    assert.equal(ok, true);
    // feed 应该不存在
    assert.equal(store.getFeed(feed.id, "u/testuser"), null);
    // token 也应该被删除
    const scope = store.verify(feed.token);
    assert.equal(scope, null);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("disableFeed/enableFeed: 禁用/启用", () => {
  const data = tmpData();
  try {
    const store = new TokenStore(join(data, "test.db"), "pepper");
    const slice = normalizeSlice({});
    const feed = store.createFeed("u/testuser", "u/testuser", "feed1", slice);
    let f = store.getFeed(feed.id, "u/testuser")!;
    assert.equal(f.disabled_at, null);
    store.disableFeed(feed.id, "u/testuser");
    f = store.getFeed(feed.id, "u/testuser")!;
    assert.ok(f.disabled_at !== null);
    store.enableFeed(feed.id, "u/testuser");
    f = store.getFeed(feed.id, "u/testuser")!;
    assert.equal(f.disabled_at, null);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
