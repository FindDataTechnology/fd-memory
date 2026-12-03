import { test } from "node:test";
import assert from "node:assert/strict";
import {
  normalizeSlice,
  sliceHash,
  sliceToFilter,
  intersectRequest,
  FeedSliceError,
} from "../feed.js";

test("normalizeSlice: 缺省值填充", () => {
  const s = normalizeSlice({});
  assert.deepEqual(s.layers, ["memory", "distill"]);
  assert.deepEqual(s.types, []);
  assert.deepEqual(s.projects, []);
  assert.equal(s.min_tier, "stable");
  assert.equal(s.budget, null);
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

test("normalizeSlice: budget 低于下限被拒", () => {
  try {
    normalizeSlice({ budget: 0 });
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
    assert.equal(e.field, "budget");
  }
  try {
    normalizeSlice({ budget: -1 });
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
  }
  try {
    normalizeSlice({ budget: 1.5 });
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
  }
});

test("normalizeSlice: 缺省 min_tier 为 stable", () => {
  const s = normalizeSlice({});
  assert.equal(s.min_tier, "stable");
});

test("normalizeSlice: min_tier 只接受 stable/draft", () => {
  const s1 = normalizeSlice({ min_tier: "stable" });
  assert.equal(s1.min_tier, "stable");
  const s2 = normalizeSlice({ min_tier: "draft" });
  assert.equal(s2.min_tier, "draft");
  try {
    normalizeSlice({ min_tier: "archived" } as any);
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
    assert.equal(e.field, "min_tier");
  }
});

test("normalizeSlice: layers 去重、过滤空串、验证允许值", () => {
  const s = normalizeSlice({ layers: ["memory", "memory", "distill", "", "handoff"] });
  assert.deepEqual(s.layers, ["memory", "distill", "handoff"]);
  try {
    normalizeSlice({ layers: ["unknown"] } as any);
    assert.fail("应抛出");
  } catch (e) {
    assert.ok(e instanceof FeedSliceError);
    assert.equal(e.field, "layers");
  }
});

test("normalizeSlice: types/projects 去重、过滤空串", () => {
  const s = normalizeSlice({ types: ["session", "session", "note", ""], projects: ["p1", "p1", ""] });
  assert.deepEqual(s.types, ["session", "note"]);
  assert.deepEqual(s.projects, ["p1"]);
});

test("normalizeSlice: filter 缺省空对象", () => {
  const s = normalizeSlice({ filter: { custom: "value" } });
  assert.deepEqual(s.filter, { custom: "value" });
  const s2 = normalizeSlice({});
  assert.deepEqual(s2.filter, {});
});

test("sliceHash: 对键序不敏感", () => {
  const s1 = normalizeSlice({ layers: ["memory"], types: ["a"], projects: ["p1"], min_tier: "stable", budget: 100, filter: { x: 1 } });
  const s2 = normalizeSlice({ types: ["a"], layers: ["memory"], filter: { x: 1 }, projects: ["p1"], budget: 100, min_tier: "stable" });
  assert.equal(sliceHash(s1), sliceHash(s2));
});

test("sliceHash: 切片改动后 hash 变", () => {
  const s1 = normalizeSlice({ min_tier: "stable" });
  const s2 = normalizeSlice({ min_tier: "draft" });
  assert.notEqual(sliceHash(s1), sliceHash(s2));
});

test("sliceToFilter: 转换结构", () => {
  const s = normalizeSlice({ types: ["session"], min_tier: "draft", budget: 500, filter: { a: 1 } });
  const f = sliceToFilter(s);
  assert.deepEqual(f.types, ["session"]);
  assert.equal(f.min_tier, "draft");
  assert.equal(f.budget, 500);
  assert.deepEqual(f.filter, { a: 1 });
});

test("intersectRequest: 切片 budget=1200 + 请求 5000 → clamp 到 1200（不视为 widen）", () => {
  const slice = normalizeSlice({ budget: 1200 });
  const res = intersectRequest(slice, { budget: 5000 });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.budget, 1200);
});

test("intersectRequest: 请求 400 ≤ 切片 1200 → 允许且 effective=400", () => {
  const slice = normalizeSlice({ budget: 1200 });
  const res = intersectRequest(slice, { budget: 400 });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.budget, 400);
});

test("intersectRequest: 请求未提供 budget → 使用切片缺省", () => {
  const slice = normalizeSlice({ budget: 1200 });
  const res = intersectRequest(slice, {});
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.budget, 1200);
});

test("intersectRequest: 切片外 projects → widen 含 projects", () => {
  const slice = normalizeSlice({ projects: ["p1", "p2"] });
  const res = intersectRequest(slice, { projects: ["p1", "p3"] });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("projects"));
});

test("intersectRequest: 请求 types 在切片内 → 允许", () => {
  const slice = normalizeSlice({ types: ["session", "note"] });
  const res = intersectRequest(slice, { types: ["session"] });
  assert.equal(res.ok, true);
});

test("intersectRequest: 请求 types 超出切片 → widen", () => {
  const slice = normalizeSlice({ types: ["session"] });
  const res = intersectRequest(slice, { types: ["session", "unknown"] });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("types"));
});

test("intersectRequest: 切片 types 为空 → 不限制", () => {
  const slice = normalizeSlice({});
  const res = intersectRequest(slice, { types: ["anything"] });
  assert.equal(res.ok, true);
  if (res.ok) assert.deepEqual(res.effective.types, ["anything"]);
});

test("intersectRequest: min_tier 请求 draft、切片 stable → widen", () => {
  const slice = normalizeSlice({ min_tier: "stable" });
  const res = intersectRequest(slice, { min_tier: "draft" });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("min_tier"));
});

test("intersectRequest: min_tier 请求 stable、切片 draft → 允许（stable 更严格）", () => {
  const slice = normalizeSlice({ min_tier: "draft" });
  const res = intersectRequest(slice, { min_tier: "stable" });
  assert.equal(res.ok, true);
  if (res.ok) assert.equal(res.effective.min_tier, "stable");
});

test("intersectRequest: layers 请求超出切片 → widen", () => {
  const slice = normalizeSlice({ layers: ["memory"] });
  const res = intersectRequest(slice, { layers: ["memory", "distill"] });
  assert.equal(res.ok, false);
  if (!res.ok) assert.ok(res.widen.includes("layers"));
});
