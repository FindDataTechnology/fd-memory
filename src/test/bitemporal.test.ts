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
import { RootDb } from "../db.js";
import { StoreRoot } from "../store.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";
import { rootDbFor, hasPg } from "./pg-helpers.js";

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
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("negative: a page with no supersedes creates no edge, and the target is untouched", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("rewriting the same superseding page keeps the original superseded_at", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("legacy edge row (superseded_at NULL): reopen backfills from the superseding page's updated_at with backfilled=1", () => {
  // PG-only 之后没有「v9 的 ALTER TABLE 加列」可测——schema 文件一次到位，
  // superseded_at / backfilled 两列恒在。仍可复现并钉住的是旧行的形态：
  // 一条没有记录时间的边（SQLite 9→10 迁移前 / 旧 SQLite 导入）。打开 root
  // 时应从 superseding page 的 updated_at 回填，并标 backfilled=1。
  const { dir, path } = tmpDb();
  try {
    const first = rootDbFor(path);
    first.indexPage("default", "default/notes/a.md", "note", "结论 A", "A 的正文内容");
    first.indexPage("default", "default/notes/b.md", "note", "结论 B", "B 的正文内容", { supersedes: ["a"] });
    first.db.close();

    const legacyWhen = "2026-03-04T05:06:07.890Z";
    const legacy = rootDbFor(path);
    legacy.db.prepare("UPDATE pages SET updated_at=? WHERE path='default/notes/b.md'").run(legacyWhen);
    // 模拟旧库：边在，只是没有时间（backfilled 也是旧默认 0）
    legacy.db.prepare("UPDATE superseded_edges SET superseded_at=NULL, backfilled=0 WHERE superseded_id='a'").run();
    legacy.db.close();

    const reopened = rootDbFor(path); // 构造路径上的 backfillSupersedeEdgeTimes 回填
    const cols = (reopened.db.prepare("SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name='superseded_edges'").all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(cols.includes("superseded_at"), "superseded_at column present");
    assert.ok(cols.includes("backfilled"), "backfilled column present");

    const edge = edgesOf(reopened).find((r) => r.superseded_id === "a");
    assert.ok(edge, "the legacy edge row survives");
    assert.equal(edge!.superseded_at, legacyWhen, "backfilled from the superseding page's updated_at");
    assert.equal(Number(edge!.backfilled), 1, "legacy rows are marked backfilled=1");
    const v = reopened.db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value?: string };
    assert.equal(v?.value, String(RootDb.SCHEMA_VERSION), "version marker current");
    reopened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("rebuildSupersedeEdges reconstructs edges from pages.updated_at and marks backfilled=1", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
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
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("as_of: searchPages honours the instant and forward-marks later-retired hits", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("readPageNeighbors: one hop via shared entity; superseded neighbour resolves to the live page with via", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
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
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("readPageNeighbors: a longer supersede chain resolves to the newest live page and via lists every hop", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    // c -> (shared entity) b1 -> b2 -> b3 (live). Only b1 carries the shared
    // key; b2/b3 rewrite the body with other text, so the reader MUST follow
    // supersede edges to reach the live page rather than giving up at b1.
    db.indexPage("default", "default/notes/c.md", "note", "笔记 C", "见 memory-bitemporal-links 的链接面");
    db.indexPage("default", "default/notes/b1.md", "note", "笔记 B1", "实现 memory-bitemporal-links 写路径");
    db.indexPage("default", "default/notes/b2.md", "note", "笔记 B2", "第二版正文，已换主题", { supersedes: ["b1"] });
    db.indexPage("default", "default/notes/b3.md", "note", "笔记 B3", "第三版正文", { supersedes: ["b2"] });

    const fromC = db.readPageNeighbors("default/notes/c.md");
    assert.deepEqual(fromC.map((n) => n.path), ["default/notes/b3.md"], `resolves to the newest live page B3, got ${fromC.map((n) => n.path).join(",")}`);
    assert.deepEqual(fromC[0].via, ["default/notes/b1.md", "default/notes/b2.md"], "via lists each hop in order");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("readPageNeighbors: a cyclic supersede chain terminates (visited guard) instead of hanging", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    // The write path cannot author a cycle (a rewrite drops the edge), so
    // inject one directly: x is retired by y and y by x. The walk must stop
    // at the first repeat, not loop to its hop bound or spin forever.
    db.indexPage("default", "default/notes/c.md", "note", "笔记 C", "见 memory-bitemporal-links 的链接面");
    db.indexPage("default", "default/notes/x.md", "note", "笔记 X", "实现 memory-bitemporal-links 写路径");
    db.indexPage("default", "default/notes/y.md", "note", "笔记 Y", "无关正文");
    const t = new Date().toISOString();
    const ins = db.db.prepare("INSERT OR IGNORE INTO superseded_edges (superseded_id, by_path, project, superseded_at, backfilled) VALUES (?,?,?,?,0)");
    ins.run("x", "default/notes/y.md", "default", t);
    ins.run("y", "default/notes/x.md", "default", t);

    const fromC = db.readPageNeighbors("default/notes/c.md");
    assert.equal(fromC.length, 1, "one resolved neighbour, not a flood of cycle hops");
    assert.ok(["default/notes/x.md", "default/notes/y.md"].includes(fromC[0].path), `resolved target is inside the cycle, got ${fromC[0].path}`);
    assert.ok(fromC[0].via.length <= 1, `the visited guard stops after the first repeat, got via=${JSON.stringify(fromC[0].via)}`);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("as_of cuts the observation leg of search too: an observation recorded after the instant is invisible", () => {
  const { dir, path } = tmpDb();
  try {
    const db = rootDbFor(path);
    // Observations are the synthesized `project/session/event` rows the query
    // face merges in. A page-free probe keeps the assertion on the obs leg:
    // the query matches only observation summaries.
    db.addObservation({ session_id: "s1", agent: "a", event: "probe", tool: null, summary: "zebronics early note", created_at: "2026-01-01T00:00:00.000Z", project: "default" });
    db.addObservation({ session_id: "s1", agent: "a", event: "probe", tool: null, summary: "zebronics late note", created_at: "2026-03-01T00:00:00.000Z", project: "default" });

    const atFeb = db.searchPages("zebronics", 20, null, undefined, undefined, { asOf: "2026-02-01T00:00:00.000Z" });
    const earlyOnly = atFeb.filter((r) => r.type === "observation").map((r) => String(r.path));
    assert.equal(earlyOnly.length, 1, `only the early observation is visible at Feb, got ${JSON.stringify(earlyOnly)}`);
    assert.ok(earlyOnly[0].includes("s1/probe"), `the surviving row is the early one, got ${earlyOnly[0]}`);

    // Negative: no as_of keeps both observations (pre-bitemporal behaviour).
    const plain = db.searchPages("zebronics", 20).filter((r) => r.type === "observation");
    assert.equal(plain.length, 2, "no as_of → both observations visible");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ---------------------------------------------------------------------------
// 2.2 mcp surface: memory_read_page's with_links / as_of argument plumbing.
// The db-level walk is pinned above; these drive the SAME behaviours through
// buildTools + the real write path, because tasks.md's 补记 recorded that the
// tool boundary had zero assertions (page-links.test.ts never mentions it).

function memberTools(data: string) {
  const store = new TokenStore(join(data, "tokens.db"), "pepper");
  const minted = store.mint("deployment", "d/packM/agentA");
  const scope = store.verify(minted.token)!;
  const { rootKey } = namespaceParts(scope.namespace);
  const root = new StoreRoot(data, rootKey);
  const tools = buildTools(scope, root, { allows: (n, m) => store.allows(scope.tokenId, n, m) });
  const call = (name: string, args: Record<string, unknown> = {}) => {
    const out = tools.find((t) => t.name === name)!.handler(args) as { content: [{ text: string }]; isError?: boolean };
    return { isError: out.isError === true, body: JSON.parse(out.content[0].text) };
  };
  return { root, call };
}

test("memory_read_page with_links: one-hop neighbour, supersede chain resolves with via, as_of view", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-bitemporal-mcp-"));
  try {
    const { root, call } = memberTools(data);
    // C and B share change `memory-bitemporal-links`; B is superseded by D,
    // which shares no entity with C — the only route from C to D is the chain.
    const c = call("memory_write_page", { title: "笔记 C", body: "见 memory-bitemporal-links 的链接面" });
    const b = call("memory_write_page", { title: "笔记 B", body: "实现 memory-bitemporal-links 写路径" });
    const dPath = call("memory_write_page", { title: "笔记 D", body: "重写为 memory-links-followup 落地面", supersedes: [String(b.body.path).split("/").pop()!.replace(/\.md$/, "")] });
    assert.ok(c.body.path && b.body.path && dPath.body.path, `writes succeed, got ${JSON.stringify([c.body, b.body, dPath.body])}`);

    // Opt-in: without with_links the response keeps the pre-change shape.
    const plain = call("memory_read_page", { path: c.body.path });
    assert.equal(plain.body.links, undefined, "no with_links → no links key (byte-identical old read)");

    // With with_links: C's neighbour resolves forward through B to the live D.
    const linked = call("memory_read_page", { path: c.body.path, with_links: true });
    const links = linked.body.links as Array<{ path: string; relation: string; evidence: string; via: string[] }>;
    assert.deepEqual(links.map((l) => l.path), [dPath.body.path], `one hop resolves to D, got ${JSON.stringify(links)}`);

    // No simulated clock: pin the stored times the real write path stamped.
    const tB = "2026-01-01T00:00:00.000Z";
    const tD = "2026-03-01T00:00:00.000Z";
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(tB, b.body.path);
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(tD, dPath.body.path);
    root.db.db.prepare("UPDATE superseded_edges SET superseded_at=? WHERE superseded_id=?").run(tD, String(b.body.path).split("/").pop()!.replace(/\.md$/, ""));

    // Re-resolve under the pinned times: same answer.
    const linkedPinned = call("memory_read_page", { path: c.body.path, with_links: true });
    const pinnedLinks = linkedPinned.body.links as Array<{ path: string; via: string[]; evidence: string }>;
    assert.deepEqual(pinnedLinks.map((l) => l.path), [dPath.body.path]);
    assert.deepEqual(pinnedLinks[0].via, [b.body.path], "via names the superseded hop");
    assert.equal(pinnedLinks[0].evidence, "memory-bitemporal-links", "evidence survives the tool boundary");

    // as_of before the supersede: the neighbour is still B, no forward hop.
    const asOfBefore = call("memory_read_page", { path: c.body.path, with_links: true, as_of: "2026-02-01T00:00:00Z" });
    const beforeLinks = asOfBefore.body.links as Array<{ path: string; via: string[] }>;
    assert.deepEqual(beforeLinks.map((l) => l.path), [b.body.path], "an early as_of sees B itself, not the forward page");
    assert.deepEqual(beforeLinks[0].via, []);

    // Unparseable as_of is a named error, not a silent "today" read.
    const bad = call("memory_read_page", { path: c.body.path, with_links: true, as_of: "not-a-date" });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.error, "invalid_as_of");
    root.db.db.close();
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("memory_query / memory_recent as_of: the tool boundary honours the instant and rejects a bad one", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-bitemporal-mcpq-"));
  try {
    const { root, call } = memberTools(data);
    const a = call("memory_write_page", { title: "结论 A", body: "zebra alpha" });
    const aId = String(a.body.path).split("/").pop()!.replace(/\.md$/, "");
    const b = call("memory_write_page", { title: "结论 B", body: "zebra bravo", supersedes: [aId] });
    // Pin the times the real write path stamped so the assertion cannot pass
    // by same-millisecond luck (the ids are the written basenames).
    const t1 = "2026-01-01T00:00:00.000Z";
    const t2 = "2026-02-01T00:00:00.000Z";
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(t1, a.body.path);
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(t2, b.body.path);
    root.db.db.prepare("UPDATE superseded_edges SET superseded_at=? WHERE superseded_id=?").run(t2, aId);

    const old = call("memory_query", { q: "zebra", as_of: t1 });
    const oldPaths = (old.body.results as Array<{ path: string; superseded_by?: string }>).filter((r) => r.path.endsWith(".md"));
    assert.deepEqual(oldPaths.map((r) => r.path), [a.body.path], `as_of=t1: only A, got ${JSON.stringify(oldPaths.map((r) => r.path))}`);
    assert.equal(oldPaths[0].superseded_by, b.body.path, "A is forward-marked at the tool boundary");

    const now = call("memory_query", { q: "zebra", as_of: "2026-03-01T00:00:00Z" });
    const nowPages = (now.body.results as Array<{ path: string; superseded_by?: string }>).filter((r) => r.path.endsWith(".md"));
    assert.deepEqual(nowPages.map((r) => r.path), [b.body.path], "after t2 only B matches");
    assert.equal(nowPages[0].superseded_by, undefined);

    // Negative: no as_of behaves exactly like the old call.
    const plain = call("memory_query", { q: "zebra" });
    const plainPages = (plain.body.results as Array<{ path: string; superseded_by?: string }>).filter((r) => r.path.endsWith(".md"));
    assert.deepEqual(plainPages.map((r) => r.path), nowPages.map((r) => r.path), "no as_of = today's alive view");
    assert.equal(plainPages[0].superseded_by, undefined, "no as_of → no forward annotation");

    const bad = call("memory_recent", { as_of: "nope" });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.error, "invalid_as_of");

    // recent's as_of cuts the observation leg too.
    root.db.addObservation({ session_id: "s1", agent: "a", event: "probe", tool: null, summary: "zebronics early", created_at: t1, project: "agentA" });
    root.db.addObservation({ session_id: "s1", agent: "a", event: "probe", tool: null, summary: "zebronics late", created_at: "2026-03-01T00:00:00.000Z", project: "agentA" });
    const recentFeb = call("memory_recent", { as_of: "2026-02-15T00:00:00Z" });
    const obs = (recentFeb.body.observations as Array<{ summary: string }>).map((o) => o.summary);
    assert.ok(obs.includes("zebronics early"), `the early observation is visible at Feb, got ${JSON.stringify(obs)}`);
    assert.ok(!obs.includes("zebronics late"), `the late observation is invisible at Feb, got ${JSON.stringify(obs)}`);
    root.db.db.close();
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});