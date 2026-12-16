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

// ---------------------------------------------------------------------------
// 1.2 data layer: as_of read view + forward superseded_by mark, and 2.2 one-hop
// link walk with supersede-chain resolution. The mcp.ts argument plumbing lives
// in task 1.2/2.2 cards; these pin the db surfaces those handlers call.

function at(offsetSeconds = 0): string {
  return new Date(Date.now() + offsetSeconds * 1000).toISOString();
}

/** Pin both the page write times and the edge time (the write path stamps now()). */
function pinTimes(db: RootDb, pageTimes: Record<string, string>, edgeTime?: Record<string, string>): void {
  for (const [p, t] of Object.entries(pageTimes)) {
    db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(t, p);
  }
  for (const [id, t] of Object.entries(edgeTime ?? {})) {
    db.db.prepare("UPDATE superseded_edges SET superseded_at=? WHERE superseded_id=?").run(t, id);
  }
}

test("as_of: A@t1 superseded by B@t2 — as_of=t1 returns A with forward superseded_by, as_of>t2 returns only B", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    const t1 = "2026-01-01T00:00:00.000Z";
    const t2 = "2026-02-01T00:00:00.000Z";
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "alpha body");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "bravo body", { supersedes: ["a"] });
    pinTimes(db, { "default/notes/a.md": t1, "default/notes/b.md": t2 }, { a: t2 });

    // At t1: A alive, B not yet written. A carries the forward mark.
    const old = db.recentPages(20, null, undefined, undefined, { asOf: t1 });
    assert.deepEqual(old.map((r) => r.path), ["default/notes/a.md"], "at t1 only A is visible");
    assert.equal(old[0].superseded_by, "default/notes/b.md", "A is forward-marked with the page that later retired it");
    assert.equal(old[0].superseded_at, t2);

    // After t2: only B, and no forward mark (B is alive).
    const now = db.recentPages(20, null, undefined, undefined, { asOf: at(3600) });
    assert.deepEqual(now.map((r) => r.path), ["default/notes/b.md"], "after t2 only B is visible");
    assert.equal(now[0].superseded_by, undefined, "a live page carries no forward mark");

    // Negative: no as_of behaves like the old call (today's view = alive only).
    const plain = db.recentPages(20);
    assert.deepEqual(plain.map((r) => r.path), ["default/notes/b.md"], "no as_of = today's alive view");
    assert.equal(plain[0].superseded_by, undefined, "no as_of → no forward annotation, byte-identical shape");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("as_of: searchPages honours the instant and forward-marks later-retired hits", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    const t1 = "2026-01-01T00:00:00.000Z";
    const t2 = "2026-02-01T00:00:00.000Z";
    db.indexPage("default", "default/notes/a.md", "note", "结论 A", "zebra alpha");
    db.indexPage("default", "default/notes/b.md", "note", "结论 B", "zebra bravo", { supersedes: ["a"] });
    pinTimes(db, { "default/notes/a.md": t1, "default/notes/b.md": t2 }, { a: t2 });

    const old = db.searchPages("zebra", 20, null, undefined, undefined, { asOf: t1 });
    assert.deepEqual(old.map((r) => r.path), ["default/notes/a.md"], "as_of=t1: only A matched-by-then");
    assert.equal(old[0].superseded_by, "default/notes/b.md");

    const now = db.searchPages("zebra", 20, null, undefined, undefined, { asOf: at(3600) });
    assert.deepEqual(now.map((r) => r.path), ["default/notes/b.md"], "as_of after t2: only B");
    assert.equal(now[0].superseded_by, undefined);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("readPageNeighbors: one hop via shared entity; superseded neighbour resolves to the live page with via", () => {
  const { dir, path } = tmpDb();
  try {
    const db = new RootDb(path);
    // c and b share change `memory-bitemporal-links`; b is superseded by d,
    // and d carries a DIFFERENT change — so c has no direct edge to d: the
    // only way from c to d is through the supersede chain.
    db.indexPage("default", "default/notes/c.md", "note", "笔记 C", "见 memory-bitemporal-links 的链接面");
    db.indexPage("default", "default/notes/b.md", "note", "笔记 B", "实现 memory-bitemporal-links 写路径");
    db.indexPage("default", "default/notes/d.md", "note", "笔记 D", "重写为 memory-links-followup 落地面", { supersedes: ["b"] });

    const fromC = db.readPageNeighbors("default/notes/c.md");
    assert.deepEqual(fromC.map((n) => n.path), ["default/notes/d.md"], `C's neighbour resolves forward to the live D, got ${fromC.map((n) => n.path).join(",")}`);
    assert.deepEqual(fromC[0].via, ["default/notes/b.md"], "via names the superseded hop");
    assert.equal(fromC[0].evidence, "memory-bitemporal-links", "evidence survives the chain walk");

    // Backward: D's own neighbours are empty (it shares no entity with any page).
    assert.deepEqual(db.readPageNeighbors("default/notes/d.md"), [], "a live page with no shared entity has no neighbours");

    // Negative: a page with no shared entity has no neighbours.
    db.indexPage("default", "default/notes/solo.md", "note", "孤立页", "完全无关的正文");
    assert.deepEqual(db.readPageNeighbors("default/notes/solo.md"), [], "no shared entity → no neighbours");
    assert.deepEqual(db.readPageNeighbors("default/notes/missing.md"), [], "unknown path → empty");

    // as_of before the supersede: the neighbour is still b (alive then).
    pinTimes(db, { "default/notes/b.md": "2026-01-01T00:00:00.000Z", "default/notes/d.md": "2026-03-01T00:00:00.000Z" }, { b: "2026-03-01T00:00:00.000Z" });
    const asOfBefore = db.readPageNeighbors("default/notes/c.md", { asOf: "2026-02-01T00:00:00.000Z" });
    assert.deepEqual(asOfBefore.map((n) => n.path), ["default/notes/b.md"], "before the supersede the neighbour is B itself");
    assert.deepEqual(asOfBefore[0].via, []);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});