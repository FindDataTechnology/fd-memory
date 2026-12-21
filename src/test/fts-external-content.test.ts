// pages_fts external-content migration + O(log n) point-delete
// (bounded-memory-storage-growth, 2026-12-04).
//
// Pins the two properties the incident fix depends on: the FTS table is an
// external-content table over `pages` (so `p.rowid = f.rowid` is authoritative),
// and a page rewrite removes the OLD tokens rather than leaving a stale row.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RootDb } from "../db.js";
import { rootDbFor, hasPg } from "./pg-helpers.js";

function tmpDb(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "fdm-fts-"));
  return { dir, path: join(dir, "m.sqlite") };
}

test("fresh DB: pg_trgm GIN indexes over pages serve recall and page count is consistent", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    // PG 上检索索引不是 fts5 虚表：pg_trgm 的 GIN 索引挂在 pages 自己的
    // title/body 上（见 src/pg-schema.sql 的 pages_title_trgm / pages_body_trgm）。
    const idx = (db.db
      .prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname IN ('pages_title_trgm','pages_body_trgm')")
      .all() as Array<{ name: string }>).map((r) => r.name).sort();
    assert.deepEqual(idx, ["pages_body_trgm", "pages_title_trgm"], "trigram GIN indexes declared");

    for (let i = 0; i < 25; i++) {
      db.indexPage("default", `default/notes/n${i}.md`, "note", `标题${i}`, `正文第${i}号 alpha${i}`);
    }
    assert.deepEqual(db.ftsRowidAligned(), { pages: 25, aligned: 25, ok: true });

    const hits = db.searchPages("正文第7号");
    assert.ok(hits.some((h) => h.path.endsWith("n7.md")), "trigram substring recall intact (ILIKE over pg_trgm)");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("rewriting a page point-deletes the old index entry (no stale FTS rows)", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    db.indexPage("default", "default/notes/a.md", "note", "旧标题", "旧正文内容 zzz");
    assert.ok(db.searchPages("旧正文内容").length > 0, "old tokens were indexed");

    db.indexPage("default", "default/notes/a.md", "note", "新标题", "新正文内容 yyy");
    assert.equal(db.searchPages("旧正文内容").length, 0, "old tokens removed by FTS5 'delete'");
    assert.ok(db.searchPages("新正文内容").length > 0, "new tokens indexed");
    assert.deepEqual(db.ftsRowidAligned(), { pages: 1, aligned: 1, ok: true }, "page count and FTS rows stay consistent");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("deleting a page removes its index row (row counts stay equal)", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    db.indexPage("default", "default/notes/a.md", "note", "甲", "甲正文");
    db.indexPage("default", "default/notes/b.md", "note", "乙", "乙正文");
    db.deletePageIndex("default/notes/a.md");
    assert.deepEqual(db.ftsRowidAligned(), { pages: 1, aligned: 1, ok: true });
    assert.equal(db.searchPages("甲正文").length, 0, "deleted page's tokens are gone");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("Fix B (PG 形态): a stale DDL marker triggers schema re-apply on reopen", () => {
  // 共享表架构下 16 张表和索引属于唯一的 memory schema，测试不能 DROP 共享
  // 索引（会同时影响并行运行的其他用例）。等效的可测形态：把 schema 的 DDL
  // 版本 COMMENT 改成过期值，重开时 applySchema 必须发现标记不匹配、重放
  // pg-schema.sql 并恢复索引/策略契约。
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    for (let i = 0; i < 5; i++) db.indexPage("default", `default/notes/h${i}.md`, "note", `标题${i}`, `正文内容${i}`);
    db.db.exec("COMMENT ON SCHEMA memory IS 'fd-memory-ddl-stale'");
    db.db.close();

    const healed = rootDbFor(path); // applySchema 发现标记过期 → 重放 DDL
    const marker = healed.db
      .prepare("SELECT obj_description(n.oid, 'pg_namespace') AS marker FROM pg_namespace n WHERE n.nspname='memory'")
      .get() as { marker?: string } | undefined;
    assert.equal(marker?.marker, `fd-memory-ddl-v${RootDb.SCHEMA_VERSION}`, "reopen restored the DDL marker");
    const back = healed.db.prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_body_trgm'").get();
    assert.ok(back, "trigram index present after re-apply");
    assert.deepEqual(healed.ftsRowidAligned(), { pages: 5, aligned: 5, ok: true }, "page count consistent after reopen");
    assert.ok(healed.searchPages("正文内容3").length > 0, "search works after re-apply");
    healed.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
