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

test("Fix B (PG 形态): a dropped trgm index self-heals on reopen", () => {
  // SQLite 的 Fix B 治的是「空的外部内容 fts 表」；PG 没有这张表，对应的
  // 「检索索引丢了」形态是 pages_body_trgm 被删。applySchema 每次打开都按
  // pg-schema.sql 全量 IF NOT EXISTS 应用，所以重开即自愈。
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    for (let i = 0; i < 5; i++) db.indexPage("default", `default/notes/h${i}.md`, "note", `标题${i}`, `正文内容${i}`);
    db.db.exec("DROP INDEX pages_body_trgm");
    const gone = db.db.prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_body_trgm'").get();
    assert.equal(gone, undefined, "precondition: the trigram index is gone");
    db.db.close();

    const healed = rootDbFor(path); // applySchema 重建
    const back = healed.db.prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_body_trgm'").get();
    assert.ok(back, "reopen recreated the trigram index");
    assert.deepEqual(healed.ftsRowidAligned(), { pages: 5, aligned: 5, ok: true }, "page count consistent after reopen");
    assert.ok(healed.searchPages("正文内容3").length > 0, "search works again after self-heal");
    healed.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
