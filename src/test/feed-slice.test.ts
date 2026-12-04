import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSlice,
  sliceHash,
  sliceToFilter,
  intersectRequest,
  FeedSliceError,
  FEED_BUDGET_DEFAULT,
} from "../feed.js";

test("normalizeSlice: 缺省值填充（budget 与产品侧知识画像一致 1200）", () => {
  const s = normalizeSlice({});
  assert.deepEqual(s.layers, ["L1", "L2"]);
  assert.deepEqual(s.projects, []);
  assert.equal(s.min_tier, "stable");
  assert.equal(s.k, null);
  assert.equal(s.budget, FEED_BUDGET_DEFAULT);
  assert.equal(s.budget, 1200);
  assert.deepEqual(s.filter, {});
});

test("normalizeSlice: 未知键被点名", () => {
  try {
    normalizeSlice({ sources: ["x"] } as any);
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
    assert.equal(e.field, "sources");
    assert.ok(e.message.includes("sources"));
  }
});

test("normalizeSlice: 越界 budget 被拒（不静默夹到边界）", () => {
  for (const bad of [0, 63, 2001, -1, 1.5]) {
    try {
      normalizeSlice({ budget: bad });
      assert.fail(`应抛出 budget=${bad}`);
    } catch (e) {
      assert.ok(e instanceof FeedSliceError);
      assert.equal(e.field, "budget");
    }
  }
});

test("normalizeSlice: 越界 k 被拒", () => {
  for (const bad of [0, 201, 1.5]) {
    try {
      normalizeSlice({ k: bad });
      assert.fail(`应抛出 k=${bad}`);
    } catch (e) {
      assert.ok(e instanceof FeedSliceError);
      assert.equal(e.field, "k");
    }
  }
});

test("normalizeSlice: 缺省 min_tier 为 stable", () => {
  assert.equal(normalizeSlice({}).min_tier, "stable");
});

test("normalizeSlice: min_tier 接受 draft/stable/canonical，其它被拒", () => {
  assert.equal(normalizeSlice({ min_tier: "draft" }).min_tier, "draft");
  assert.equal(normalizeSlice({ min_tier: "canonical" }).min_tier, "canonical");
  try {
    normalizeSlice({ min_tier: "archived" } as any);
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
    assert.equal(e.field, "min_tier");
  }
});

test("normalizeSlice: layers 是 L1/L2 且去重，其它值被拒", () => {
  const s = normalizeSlice({ layers: ["L1", "L1", "L2"] });
  assert.deepEqual(s.layers, ["L1", "L2"]);
  try {
    normalizeSlice({ layers: ["memory"] } as any);
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
    assert.equal(e.field, "layers");
  }
});

test("normalizeSlice: projects 去重、过滤空串", () => {
  const s = normalizeSlice({ projects: ["p1", "p1", ""] });
  assert.deepEqual(s.projects, ["p1"]);
});

test("normalizeSlice: filter 透传", () => {
  assert.deepEqual(normalizeSlice({ filter: { custom: "value" } }).filter, { custom: "value" });
  assert.deepEqual(normalizeSlice({}).filter, {});
});

test("sliceHash: 对键序不敏感", () => {
  const s1 = normalizeSlice({ layers: ["L1"], projects: ["p1"], min_tier: "stable", k: 5, budget: 500, filter: { x: 1 } });
  const s2 = normalizeSlice({ filter: { x: 1 }, budget: 500, k: 5, min_tier: "stable", projects: ["p1"], layers: ["L1"] });
  assert.equal(sliceHash(s1), sliceHash(s2));
});

test("sliceHash: 切片改动后 hash 变", () => {
  assert.notEqual(sliceHash(normalizeSlice({ min_tier: "stable" })), sliceHash(normalizeSlice({ min_tier: "draft" })));
});

test("sliceToFilter: layers 映射到既有 layer→types 词表", () => {
  const l1 = sliceToFilter(normalizeSlice({ layers: ["L1"] }));
  assert.deepEqual([...l1.types!].sort(), ["handoff", "note"]);
  const l2 = sliceToFilter(normalizeSlice({ layers: ["L2"] }));
  assert.deepEqual([...l2.types!].sort(), ["experience", "fact", "reference"]);
  const both = sliceToFilter(normalizeSlice({ layers: ["L1", "L2"] }));
  assert.deepEqual([...both.types!].sort(), ["experience", "fact", "handoff", "note", "reference"]);
});

test("sliceToFilter: min_tier / budget / filter 透传", () => {
  const f = sliceToFilter(normalizeSlice({ min_tier: "canonical", budget: 500, filter: { a: 1 } }));
  assert.equal(f.min_tier, "canonical");
  assert.equal(f.budget, 500);
  assert.deepEqual(f.filter, { a: 1 });
});

test("intersectRequest: 切片 budget=1200 + 请求 5000 → 指名拒绝 budget（不静默截断）", () => {
  const res = intersectRequest(normalizeSlice({ budget: 1200 }), { budget: 5000 });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("budget"));
});

test("intersectRequest: 切片 k=5 + 请求 50 → 指名拒绝 k", () => {
  const res = intersectRequest(normalizeSlice({ k: 5 }), { k: 50 });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("k"));
});

test("intersectRequest: 请求 400 ≤ 切片 1200 → 允许且 effective=400", () => {
  const res = intersectRequest(normalizeSlice({ budget: 1200 }), { budget: 400 });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.budget, 400);
});

test("intersectRequest: 请求未提供 budget → 使用切片值", () => {
  const res = intersectRequest(normalizeSlice({ budget: 1200 }), {});
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.budget, 1200);
});

test("intersectRequest: 切片外 projects → widen 含 projects", () => {
  const res = intersectRequest(normalizeSlice({ projects: ["p1", "p2"] }), { projects: ["p1", "p3"] });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("projects"));
});

test("intersectRequest: 切片 projects 为空 → 不限制", () => {
  const res = intersectRequest(normalizeSlice({}), { projects: ["anything"] });
  assert.equal(res.ok, true);
  if (res.ok) assert.deepEqual(res.effective.projects, ["anything"]);
});

test("intersectRequest: min_tier 请求 draft、切片 stable → widen", () => {
  const res = intersectRequest(normalizeSlice({ min_tier: "stable" }), { min_tier: "draft" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("min_tier"));
});

test("intersectRequest: min_tier 请求 stable、切片 draft → 允许（stable 更严格）", () => {
  const res = intersectRequest(normalizeSlice({ min_tier: "draft" }), { min_tier: "stable" });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.min_tier, "stable");
});

test("intersectRequest: layers 请求超出切片 → widen", () => {
  const res = intersectRequest(normalizeSlice({ layers: ["L1"] }), { layers: ["L1", "L2"] });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("layers"));
});
