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
import { DatabaseSync } from "node:sqlite";
import { rootDbFor, hasPg } from "./pg-helpers.js";

function tmpDb(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "fdm-fts-"));
  return { dir, path: join(dir, "m.sqlite") };
}

test("fresh DB: pages_fts is external content over pages and rowids align", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    const sql = (db.db.prepare("SELECT sql FROM sqlite_master WHERE name='pages_fts' AND type='table'").get() as { sql: string }).sql;
    assert.match(sql, /content\s*=\s*'pages'/, "content table declared");
    assert.match(sql, /content_rowid\s*=\s*'rowid'/, "content rowid declared");

    for (let i = 0; i < 25; i++) {
      db.indexPage("default", `default/notes/n${i}.md`, "note", `标题${i}`, `正文第${i}号 alpha${i}`);
    }
    assert.deepEqual(db.ftsRowidAligned(), { pages: 25, aligned: 25, ok: true });

    const hits = db.searchPages("正文第7号");
    assert.ok(hits.some((h) => h.path.endsWith("n7.md")), "trigram substring recall intact after external-content migration");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Fix B: an empty external-content pages_fts (crash between CREATE and INSERT) self-heals on reopen", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    for (let i = 0; i < 5; i++) db.indexPage("default", `default/notes/h${i}.md`, "note", `标题${i}`, `正文内容${i}`);
    db.db.close();

    // Simulate the half-finished migration: external-content table exists but
    // the row population never ran.
    const raw = new DatabaseSync(path);
    raw.exec("DROP TABLE pages_fts");
    raw.exec("CREATE VIRTUAL TABLE pages_fts USING fts5(title, body, path UNINDEXED, project UNINDEXED, updated_at UNINDEXED, tokenize='trigram', content='pages', content_rowid='rowid')");
    const empty = Number((raw.prepare("SELECT COUNT(*) AS n FROM pages_fts_docsize").get() as { n: number }).n);
    raw.close();
    assert.equal(empty, 0, "precondition: the index is empty");

    const healed = rootDbFor(path); // ensureFtsIntegrity rebuilds from pages
    assert.deepEqual(healed.ftsRowidAligned(), { pages: 5, aligned: 5, ok: true }, "reopen repaired the index");
    assert.ok(healed.searchPages("正文内容3").length > 0, "search works again after self-heal");
    healed.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
