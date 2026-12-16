// Bitemporal supersede edges (memory-bitemporal-links 1.1).
//
// Pins the three properties task 1.1 is judged on:
//   1. the write path stamps `superseded_at` on the edge (>= the write time)
//      with backfilled=0;
//   2. a legacy database (edges without the two columns, stored version 9)
//      migrates and its existing edges are backfilled from the superseding
//      page's updated_at with backfilled=1;
//   3. negative: no supersede → no edge row.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { RootDb } from "../db.js";

function tmpDb(): { dir: string; path: string } {
  const dir = mkdtempSync(join(tmpdir(), "fdm-bitemporal-"));
  return { dir, path: join(dir, "m.sqlite") };
}

type EdgeRow = {
  superseded_id: string;
  by_path: string;
  project: string;
  superseded_at: string | null;
  backfilled: number;
};

function edgesOf(db: RootDb): EdgeRow[] {
  return db.db
    .prepare("SELECT superseded_id, by_path, project, superseded_at, backfilled FROM superseded_edges ORDER BY superseded_id")
    .all() as unknown as EdgeRow[];
}

test("write B supersedes A: edge carries superseded_at >= B's write time and backfilled=0", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "A 的正文内容");
    const beforeWrite = new Date().toISOString();
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "B 的正文内容", { supersedes: ["a"] });
    const afterWrite = new Date().toISOString();

    const rows = edgesOf(db);
    assert.equal(rows.length, 1, "exactly one edge for the one supersede target");
    const edge = rows[0];
    assert.equal(edge.superseded_id, "a");
    assert.equal(edge.by_path, "default/notes/b.md");
    assert.equal(edge.project, "default");
    assert.equal(edge.backfilled, 0, "a live write-path stamp is not backfilled");
    assert.ok(edge.superseded_at, "superseded_at must be set by the write path");
    assert.ok(edge.superseded_at! >= beforeWrite && edge.superseded_at! <= afterWrite,
      `superseded_at ${edge.superseded_at} must fall within [${beforeWrite}, ${afterWrite}]`);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("negative: a page with no supersedes creates no edge, and the target is untouched", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/c.md", "note", "独立页 C", "C 的正文内容");
    db.indexPage("default", "default/notes/d.md", "note", "独立页 D", "D 的正文内容", { supersedes: [] });
    assert.equal(edgesOf(db).length, 0, "no supersede list → no edge row");

    // Writing B supersedes A, then rewriting B without the supersede must drop the edge.
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "A 的正文内容");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "B 的正文内容", { supersedes: ["a"] });
    assert.equal(edgesOf(db).length, 1, "precondition: the edge exists after the superseding write");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B 重写", "B 的正文内容", { supersedes: [] });
    assert.equal(edgesOf(db).length, 0, "rewriting B without supersedes removes the edge");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rewriting the same superseding page keeps the original superseded_at", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "A 的正文内容");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "B 的正文内容", { supersedes: ["a"] });

    // Pin a known old timestamp so the assertion cannot pass by same-millisecond luck.
    const pinned = "2020-01-01T00:00:00.000Z";
    db.db.prepare("UPDATE superseded_edges SET superseded_at=? WHERE superseded_id='a'").run(pinned);

    // A body edit to B must not move the moment A was superseded.
    db.indexPage("default", "default/notes/b.md", "note", "结论 B 修订", "B 的正文内容 v2", { supersedes: ["a"] });
    const edge = edgesOf(db).find((r) => r.superseded_id === "a");
    assert.ok(edge, "edge survives the rewrite");
    assert.equal(edge!.superseded_at, pinned, "rewrite preserves the original supersede moment");
    assert.equal(edge!.backfilled, 0);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy database (v9, edges without columns): migrate adds columns and backfills existing edges with backfilled=1", () => {
  const { dir, path } = tmpDb();
  try {
    // Build a current DB first so pages/fts exist, then regress only the edge
    // table + version marker to the pre-change shape.
    const first = new RootDb(path);
    first.indexPage("default", "default/notes/a.md", "note", "结论 A", "A 的正文内容");
    first.indexPage("default", "default/notes/b.md", "note", "结论 B", "B 的正文内容", { supersedes: ["a"] });
    first.db.close();

    const legacyWhen = "2026-03-04T05:06:07.890Z";
    const raw = new DatabaseSync(path);
    raw.prepare("UPDATE pages SET updated_at=? WHERE path='default/notes/b.md'").run(legacyWhen);
    raw.exec("DROP TABLE superseded_edges");
    raw.exec(`CREATE TABLE superseded_edges (
      superseded_id TEXT NOT NULL, by_path TEXT NOT NULL, project TEXT NOT NULL,
      PRIMARY KEY (superseded_id, project)
    )`);
    raw.prepare("INSERT INTO superseded_edges (superseded_id, by_path, project) VALUES (?,?,?)")
      .run("a", "default/notes/b.md", "default");
    raw.prepare("UPDATE schema_meta SET value='9' WHERE key='version'").run();
    raw.close();

    const reopened = new RootDb(path); // migrate() runs because 9 < SCHEMA_VERSION
    const cols = (reopened.db.prepare("PRAGMA table_info(superseded_edges)").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes("superseded_at"), "superseded_at column added by migration");
    assert.ok(cols.includes("backfilled"), "backfilled column added by migration");

    const edge = edgesOf(reopened).find((r) => r.superseded_id === "a");
    assert.ok(edge, "the legacy edge row survives migration");
    assert.equal(edge!.superseded_at, legacyWhen, "backfilled from the superseding page's updated_at");
    assert.equal(edge!.backfilled, 1, "legacy rows are marked backfilled=1");
    const v = reopened.db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value?: string };
    assert.equal(v?.value, String(RootDb.SCHEMA_VERSION), "version marker advanced");
    reopened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("rebuildSupersedeEdges reconstructs edges from pages.updated_at and marks backfilled=1", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "A 的正文内容");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "B 的正文内容", { supersedes: ["a"] });
    const pageTime = "2026-02-02T02:02:02.000Z";
    db.db.prepare("UPDATE pages SET updated_at=? WHERE path='default/notes/b.md'").run(pageTime);

    db.rebuildSupersedeEdges();
    const edge = edgesOf(db).find((r) => r.superseded_id === "a");
    assert.ok(edge, "edge rebuilt from the pages index");
    assert.equal(edge!.superseded_at, pageTime, "time comes from the superseding page's updated_at");
    assert.equal(edge!.backfilled, 1, "a reconstructed edge is marked backfilled=1");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});