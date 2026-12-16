// Shared-entity page links (memory-bitemporal-links 2.1).
//
// Pins the contract task 2.1 is judged on:
//   1. two pages carrying the same change name get a bidirectional
//      `page_links` pair whose evidence is that key;
//   2. negative: pages with no shared entity produce zero edges;
//   3. writes are idempotent (UNIQUE + INSERT OR IGNORE, no duplicate rows);
//   4. a rewrite that drops the shared entity removes the stale edges, and a
//      deleted page leaves no dangling edges.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RootDb, extractLinkEntities } from "../db.js";

function tmpDb(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "fdm-page-links-"));
  return { dir, path: join(dir, "m.sqlite") };
}

type LinkRow = {
  from_path: string;
  to_path: string;
  relation: string;
  evidence: string;
  created_at: string;
};

function linksOf(db: RootDb): LinkRow[] {
  return db.db
    .prepare("SELECT from_path, to_path, relation, evidence, created_at FROM page_links ORDER BY from_path, to_path, relation, evidence")
    .all() as unknown as LinkRow[];
}

test("extractLinkEntities pulls change names, PR numbers, backtick paths and handoff ids", () => {
  const uuid = "0f8fad5b-d9cb-469f-a165-70867728950e";
  const entities = extractLinkEntities(
    "memory-bitemporal-links 复盘",
    `见 \`src/db.ts\` 与 \`finddata/constraints/x.md\`，修复 PR #42，handoff ${uuid}；普通 hyphen-word 不算。`,
  );
  const keys = entities.map((e) => `${e.kind}:${e.key}`);
  assert.ok(keys.includes("change:memory-bitemporal-links"), `expected change name, got ${keys.join(",")}`);
  assert.ok(keys.includes("pr:PR #42"), `expected PR number, got ${keys.join(",")}`);
  assert.ok(keys.includes("path:src/db.ts"), `expected backtick path, got ${keys.join(",")}`);
  assert.ok(keys.includes("path:finddata/constraints/x.md"), `expected nested backtick path, got ${keys.join(",")}`);
  assert.ok(keys.includes(`handoff:${uuid}`), `expected handoff id, got ${keys.join(",")}`);
  assert.ok(!keys.some((k) => k.includes("hyphen-word")), "a two-segment prose token is not a change name");
});

test("two pages sharing a change name get a bidirectional page_links pair with evidence=key", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "本页实现 memory-bitemporal-links 的写路径。");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "本页验收 memory-bitemporal-links 的链接。");

    const links = linksOf(db);
    assert.equal(links.length, 2, "one bidirectional pair = two directed rows");
    const ab = links.find((r) => r.from_path === "default/notes/a.md" && r.to_path === "default/notes/b.md");
    const ba = links.find((r) => r.from_path === "default/notes/b.md" && r.to_path === "default/notes/a.md");
    assert.ok(ab, "A -> B edge exists");
    assert.ok(ba, "B -> A edge exists");
    for (const l of [ab!, ba!]) {
      assert.equal(l.relation, "change");
      assert.equal(l.evidence, "memory-bitemporal-links");
      assert.ok(l.created_at, "created_at is stamped");
    }
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("negative: two pages with no shared entity produce zero page_links rows", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "只聊 memory-bitemporal-links。");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "另一页完全无关，只写了一些普通说明文字。");
    assert.equal(linksOf(db).length, 0, "no common entity → no edge");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rewriting the same pages is idempotent: no duplicate rows (UNIQUE)", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "memory-bitemporal-links 写路径");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "memory-bitemporal-links 链接");
    const before = linksOf(db);
    assert.equal(before.length, 2);

    // Rewrite both pages with the same shared key twice.
    db.indexPage("default", "default/notes/a.md", "note", "结论 A 修订", "memory-bitemporal-links 写路径 v2");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B 修订", "memory-bitemporal-links 链接 v2");
    db.indexPage("default", "default/notes/a.md", "note", "结论 A 修订2", "memory-bitemporal-links 写路径 v3");

    const after = linksOf(db);
    assert.equal(after.length, 2, "still exactly one pair, no duplicates");
    assert.deepEqual(after.map((r) => `${r.from_path}->${r.to_path}:${r.evidence}`), before.map((r) => `${r.from_path}->${r.to_path}:${r.evidence}`));
    assert.equal(after[0].created_at, before[0].created_at, "created_at is preserved across rewrites");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("other entity kinds link too: PR number and backtick path", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "PR 笔记", "修复 PR #42，改动 `src/db.ts`。");
    db.indexPage("default", "default/notes/b.md", "note", "路径笔记", "同样提到 PR #42 与 `src/db.ts`。");
    const links = linksOf(db);
    const ev = new Set(links.map((r) => `${r.relation}:${r.evidence}`));
    assert.ok(ev.has("pr:PR #42"));
    assert.ok(ev.has("path:src/db.ts"));
    // one pair per shared key, both directions
    assert.equal(links.length, 4);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rewrite dropping the shared entity removes stale edges; delete removes dangling edges", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "memory-bitemporal-links 写路径");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "memory-bitemporal-links 链接");
    assert.equal(linksOf(db).length, 2);

    db.indexPage("default", "default/notes/b.md", "note", "结论 B 改写", "不再提及那个 change。");
    assert.equal(linksOf(db).length, 0, "stale edges disappear after B drops the shared entity");

    db.indexPage("default", "default/notes/b.md", "note", "结论 B 回来", "重新提及 memory-bitemporal-links。");
    assert.equal(linksOf(db).length, 2);
    db.deletePageIndex("default/notes/a.md");
    assert.equal(linksOf(db).length, 0, "deleting a page removes edges touching it");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("links stay inside one project partition (negative across projects)", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("alpha", "alpha/notes/a.md", "note", "结论 A", "memory-bitemporal-links");
    db.indexPage("beta", "beta/notes/b.md", "note", "结论 B", "memory-bitemporal-links");
    assert.equal(linksOf(db).length, 0, "same entity in different projects does not link");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});