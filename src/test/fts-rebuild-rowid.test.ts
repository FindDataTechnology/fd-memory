// Reindex rowid regression (bounded-memory-storage-growth, 2026-12-04).
//
// The incident's manual rebuild inserted FTS rows without their `pages.rowid`,
// which collapsed `p.rowid = f.rowid` hits from 18,160 to 870. reindexFromWiki
// MUST rebuild with explicit rowids so the join returns every page, and MUST
// stay repeatable.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RootDb } from "../db.js";
import { newPage, dumpPage } from "../okf.js";
import { rootDbFor, hasPg } from "./pg-helpers.js";

test("reindexFromWiki keeps pages and pages_fts rowid-aligned (regression: 18,160 vs 870)", () => {
  const dir = mkdtempSync(join(tmpdir(), "fdm-reindex-"));
  try {
    const wiki = join(dir, "wiki");
    const notes = join(wiki, "default", "notes");
    mkdirSync(notes, { recursive: true });
    const N = 30;
    for (let i = 0; i < N; i++) {
      writeFileSync(join(notes, `p${i}.md`), dumpPage(newPage("note", `标题${i}`, `正文内容 ${i} 号`)), "utf8");
    }

    const db = rootDbFor(join(dir, "m.sqlite"));
    const count = db.reindexFromWiki(wiki);
    assert.equal(count, N, "every markdown page was indexed");

    // PG 没有 pages_fts 虚表可 join：检查同一件事的 PG 形态——每个页都能经
    // 检索面查到（pg_trgm GIN 随 pages 行维护，不存在「有行没进索引」）。
    for (let i = 0; i < N; i++) {
      const hits = db.searchPages(`正文内容 ${i} 号`);
      assert.ok(hits.some((h) => h.path.endsWith(`p${i}.md`)), `page p${i}.md unreachable through search`);
    }
    assert.deepEqual(db.ftsRowidAligned(), { pages: N, aligned: N, ok: true });

    // Repeatable: a second rebuild must not drift.
    db.reindexFromWiki(wiki);
    assert.deepEqual(db.ftsRowidAligned(), { pages: N, aligned: N, ok: true }, "rebuild is idempotent");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
