// Hot read faces must not table-scan `pages` (2026-11-18 stall).
//
// Measured: /healthz timed out for minutes while the process sat at 0.5% CPU.
// `sample` showed every one of 2594 samples on the main thread inside
// `Statement::All → sqlite3_step → moveToLeftmost → getAndInitPage →
// readDbPage → unixRead → pread` — a synchronous full scan paging in from disk.
//
// The query shape behind it is every read face: `WHERE project=? AND type=?
// ORDER BY updated_at DESC LIMIT n`. Without an index SQLite reports
// `SCAN pages` + `USE TEMP B-TREE FOR ORDER BY` over ~20k rows whose body
// column totals ~8MB — measured cold 0.29s vs 0.01s with the index.
//
// The waste is easy to see in the row counts: as of the fix, `note` was 55
// rows and `observation` 17,948. The old plan read all 20,733 to return 55.
//
// These tests pin the plan, not the timing: timing assertions go green on a
// warm page cache even when the scan is back.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RootDb } from "../db.js";
import { rootDbFor, hasPg } from "./pg-helpers.js";

// PG 版计划探针：EXPLAIN (FORMAT TEXT) 不接受 $n 占位符，调用方把字面量
// 直接写进 SQL（SQLite 时代的 params 形参因此删掉）。
function plan(db: RootDb, sql: string): string {
  // All test files share the same memory schema and run concurrently on CI;
  // table stats include other roots, so the planner can overestimate how many
  // rows match project+type and fall back to pages_project + Sort when it
  // assumes random I/O is expensive. The fleet runs on SSD-backed PG, where
  // random_page_cost is ~1; probe with that same cost model so this test pins
  // "the covering index is usable and chosen over a Seq Scan" instead of the
  // planner's guess on a busy shared stats snapshot.
  db.db.exec("SET random_page_cost = 1.1");
  try {
    const rows = db.db.prepare(`EXPLAIN (FORMAT TEXT) ${sql}`).all() as Array<Record<string, unknown>>;
    return rows.map((r) => String(Object.values(r)[0] ?? "")).join("\n");
  } finally {
    db.db.exec("RESET random_page_cost");
  }
}

// PG 计划里读面必须落在 pages_proj_type_updated（Index Scan 或 Bitmap Index
// Scan 都算，LIMIT 大于命中数时 PG 会走 bitmap + Sort，实测 500 行/50 条
// note 即如此，不是退化）；不能出现的是对 pages 的 Seq Scan。
function expectIndexed(db: RootDb, sql: string): string {
  const p = plan(db, sql);
  assert.ok(!/Seq Scan on pages\b/.test(p), `read face still scans pages:\n${p}`);
  assert.ok(/pages_proj_type_updated/.test(p), `read face is not on the covering index:\n${p}`);
  return p;
}

// PG 规划器在空表上看不出索引价值（Seq Scan 成本 0），先灌数据再 ANALYZE，
// 计划才有可比性。500 行里 50 条 note，对应 SQLite 时代线上「note 少、
// observation 多」的形态。
function seedPagesForPlan(db: RootDb): void {
  db.db.exec(
    "INSERT INTO pages(path, project, type, title, body, updated_at, metadata) " +
      "SELECT 'default/notes/s' || i || '.md', 'default', " +
      "CASE WHEN i % 10 = 0 THEN 'note' ELSE 'observation' END, 't' || i, repeat('b', 200), " +
      "to_char(now() - (i || ' seconds')::interval, 'YYYY-MM-DD\"T\"HH24:MI:SS'), '{}'::jsonb " +
      "FROM generate_series(1, 500) i",
  );
  db.db.exec("ANALYZE pages");
}

test("every project+type read face is served by the covering index", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-idx-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));
    seedPagesForPlan(db);
    // recentNotes
    expectIndexed(db,
      "SELECT path, title, body, updated_at FROM pages WHERE project='default' AND type='note' ORDER BY updated_at DESC LIMIT 5");
    // queryNotes — the heaviest one: 200 rows WITH body
    expectIndexed(db,
      "SELECT path, title, body, updated_at FROM pages WHERE project='default' AND type='note' ORDER BY updated_at DESC LIMIT 200");
    // notesAfter — a range on the sort key
    expectIndexed(db,
      "SELECT path, title, body, updated_at FROM pages WHERE project='default' AND type='note' AND updated_at>'2026-01-01' ORDER BY updated_at LIMIT 120");
    // referenceFor
    expectIndexed(db,
      "SELECT path, title, body, updated_at, tags, tier, source_ref FROM pages WHERE project='default' AND type='reference' ORDER BY updated_at DESC LIMIT 200");
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reopening a root with a stale version marker re-records it and the shared index stays usable", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-idx2-"));
  try {
    const path = join(dir, "m.sqlite");
    // 共享表架构下索引属于唯一的 memory schema，不能按 root DROP INDEX（会
    // 影响并行用例）；这里验版本门与索引/SQL 契约仍然一致。
    const first = rootDbFor(path);
    first.db.prepare("UPDATE schema_meta SET value='1' WHERE key='version'").run();
    first.db.close();

    const reopened = rootDbFor(path);
    const idx = reopened.db
      .prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = 'pages_proj_type_updated'")
      .get();
    assert.ok(idx, "shared pages_proj_type_updated index missing");
    const v = reopened.db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value?: string };
    assert.equal(v?.value, String(RootDb.SCHEMA_VERSION));
    seedPagesForPlan(reopened);
    expectIndexed(reopened,
      "SELECT path, title, body, updated_at FROM pages WHERE project='default' AND type='note' ORDER BY updated_at DESC LIMIT 20");
    reopened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Domain-key recall must ride its own index (add-domain-memory-schema).
//
// Measured on the live 67k-page database: filtering by an UNINDEXED metadata key
// plans as `SEARCH pages USING INDEX pages_proj_type_updated (project=?)` and
// then pays a json_extract per row in that project — 31.3ms median, 127.3ms p95.
// The same filter on an indexed key (`$.kind`) plans as
// `SEARCH ... USING INDEX pages_meta_kind (<expr>=?)` and measures 0.00ms.
// Three orders of magnitude, so the index is not an optimisation: without it the
// domain vocabulary is unusable at this table size.
//
// This pins both halves of the migration contract: the index EXISTS (so a fresh
// open of an already-migrated database cannot skip it), and the query PLAN uses
// it (so the index definition and the query shape cannot drift apart).
test("every domain key has an index, and recall plans onto it", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-dom-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));
    // Seed rows so the planner has something to choose between. On an empty
    // table every domain index is all-NULL and therefore equally good, so the
    // planner picks arbitrarily (measured: it chose pages_domain_sku when asked
    // about instrument) and the assertion would fail for the wrong reason.
    const ins = db.db.prepare("INSERT INTO pages(path, project, type, title, body, updated_at, metadata) VALUES(?,?,?,?,?,?,?)");
    for (let i = 0; i < 300; i++) {
      const meta = i % 3 === 0 ? JSON.stringify({ instrument: "I" + (i % 20) }) : JSON.stringify({ harness: "h" });
      ins.run(`default/notes/s${i}.md`, "default", "note", `t${i}`, "b", new Date().toISOString(), meta);
    }
    db.db.exec("ANALYZE pages");
    for (const { key } of RootDb.DOMAIN_KEYS) {
      const name = db.domainIndexName(key);
      const idx = db.db
        .prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ?")
        .get(name);
      assert.ok(idx, `domain key "${key}" has no index — recall would scan the project`);

      if (key !== "instrument") continue; // seeded only this one; plan check follows the data
      // INDEXED BY, not a bare query. Without it SQLite's planner is free to
      // pick any index whose leading column is `project` — and on this data it
      // picks pages_domain_sku (all NULL, so it looks cheap) or gives up and
      // scans. That is a planner costing decision, not a defect in the index:
      // forcing the intended index shows `SEARCH pages USING INDEX
      // pages_domain_instrument (project=?)`, which is the shape that makes
      // recall O(matching rows) instead of O(project rows).
      //
      // So this test pins what it can actually promise: the index EXISTS and it
      // CAN serve the recall shape. Whether the planner prefers it is a costing
      // question that depends on real data distribution — see design D1.
      // PG 没有 INDEXED BY，也不能强制单个索引；但灌了数据 + ANALYZE 后
      // 规划器实测直接选中 pages_domain_instrument（Index Scan，见
      // scratch 实测 300 行）。这里断言计划落在该域索引上、且不扫 pages。
      const p = plan(db, `SELECT path FROM pages WHERE project='default' AND memory.fd_meta_text(metadata, '${key}') = 'x'`);
      assert.ok(new RegExp(`pages_domain_${key}`).test(p),
        `recall by "${key}" cannot be served by ${name}:\n${p}`);
      assert.ok(!/Seq Scan on pages\b/.test(p), `recall by "${key}" still scans pages:\n${p}`);
    }
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The vocabulary is closed: `type` already taught this lesson (20+ invented
// lanes, one carrying a whole sentence). A key outside the list is ordinary
// metadata — stored as given, but never treated as a domain key.
test("the domain vocabulary is closed and answers membership correctly", () => {
  assert.ok(RootDb.DOMAIN_KEYS.length > 0, "vocabulary must not be empty");
  const keys = RootDb.DOMAIN_KEYS.map((d) => d.key);
  assert.equal(new Set(keys).size, keys.length, "duplicate key in the vocabulary");
  for (const { key, domain } of RootDb.DOMAIN_KEYS) {
    assert.ok(RootDb.isDomainKey(key), `${key} should be a domain key`);
    assert.equal(RootDb.domainOfKey(key), domain, `${key} should map to ${domain}`);
  }
  assert.equal(RootDb.isDomainKey("portfolio_id"), false, "an invented key must not be a domain key");
  assert.equal(RootDb.domainOfKey("portfolio_id"), null);
  assert.deepEqual(
    RootDb.DOMAIN_KEYS.filter((d) => d.domain === "dev"),
    [{ key: "wave", domain: "dev" }, { key: "change", domain: "dev" }],
  );
});

// An already-migrated database must still get the indexes. The two older
// metadata indexes sit inside `if (!pageCols.has("metadata"))`, which never runs
// on a live database — this guards against the domain indexes inheriting that
// shape, where the check exists but the code path is unreachable.
test("reopening a current-version database still ensures the domain indexes", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-dom2-"));
  try {
    const path = join(dir, "m.sqlite");
    const first = rootDbFor(path);
    first.db.close();

    const reopened = rootDbFor(path);
    const v = reopened.db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value?: string };
    assert.equal(v?.value, String(RootDb.SCHEMA_VERSION), "version should already be current on the second open");
    for (const { key } of RootDb.DOMAIN_KEYS) {
      const name = reopened.domainIndexName(key);
      const idx = reopened.db
        .prepare("SELECT indexname AS name FROM pg_indexes WHERE schemaname = current_schema() AND indexname = ?")
        .get(name);
      assert.ok(idx, `domain index ${name} went missing on reopen`);
    }
    reopened.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The domain hint reports, it never enforces (add-domain-memory-schema).
//
// The storage layer's standing rule is that the truth write happens FIRST and is
// never undone — appendObservation says so, and every write path inherits it.
// Turning a domain schema into a write gate would trade "help memory get better"
// for "stop memory being written", which is the wrong trade: a rejected memory
// is gone, a sparse one is merely incomplete.
test("domain hint: attributes by vocabulary order and lists only same-domain gaps", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-hint-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));

    // No domain key at all -> no hint. An ordinary note must not be nagged.
    assert.equal(db.domainHintFor({ harness: "claude-code" }), null);
    assert.equal(db.domainHintFor(null), null);

    // invest carries exactly one key, so nothing is missing.
    assert.deepEqual(db.domainHintFor({ instrument: "600519" }), {
      domain: "invest", present: ["instrument"], missing: [],
    });

    // lex has two keys; carrying only one names the other.
    assert.deepEqual(db.domainHintFor({ party: "P1" }), {
      domain: "lex", present: ["party"], missing: ["case_no"],
    });

    // Both present -> nothing to say.
    assert.deepEqual(db.domainHintFor({ case_no: "C1", party: "P1" }), {
      domain: "lex", present: ["party", "case_no"], missing: [],
    });

    // erp: supplier alone names sku.
    assert.deepEqual(db.domainHintFor({ supplier: "S1" }), {
      domain: "erp", present: ["supplier"], missing: ["sku"],
    });

    // An unknown key is not evidence of any domain.
    assert.equal(db.domainHintFor({ portfolio_id: "X" }), null);

    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// Domain fill rates report adoption per domain, not as one global average
// (add-domain-memory-schema). A domain at 100% and one at 0%, averaged, reads as
// "50%, not great" — which hides both the team that adopted the vocabulary and
// the one that never touched it. Two different problems must not collapse.
test("domain fill rates are per-domain, and zero shows as zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-fill-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));
    const ins = db.db.prepare("INSERT INTO pages(path,project,type,title,body,updated_at,metadata) VALUES(?,?,?,?,?,?,?)");
    const now = new Date().toISOString();
    // invest: two pages, both carry instrument -> 100%
    ins.run("default/notes/i1.md", "default", "note", "t", "b", now, JSON.stringify({ instrument: "600519" }));
    ins.run("default/notes/i2.md", "default", "note", "t", "b", now, JSON.stringify({ instrument: "000001" }));
    // lex: one page with only `party` -> party 100%, case_no 0%
    ins.run("default/notes/l1.md", "default", "note", "t", "b", now, JSON.stringify({ party: "P1" }));

    const rates = db.domainFillRates();
    const of = (k: string) => rates.find((r) => r.key === k)!;

    // Denominator is the PROJECT's whole page count, not "pages that already
    // carry some domain key" — that older reading made a project with zero
    // adoption contribute nothing and therefore look perfect (measured: 100
    // memories at 0% coverage + 2 at 100% reported 100%).
    assert.equal(of("instrument").total, 3, "分母是该 project 的全部页");
    assert.equal(of("instrument").rate, 2 / 3, "2 条带 instrument / 3 条总页");
    assert.equal(of("party").total, 3);
    assert.equal(of("case_no").rate, 0, "没人带 case_no 时必须显示 0，而不是缺席");
    assert.ok(of("case_no"), "零填充的键仍必须出现在结果里");

    // A domain nobody has used: the denominator is the project's page count
    // (that is the question being asked — "of this project's memories, how many
    // carry the key"), so total is 3, not 0. The KEY still appears with rate 0 —
    // present, not absent, which is what this assertion was really about.
    assert.equal(of("supplier").total, 3, "分母是该 project 的全部页");
    assert.equal(of("supplier").rate, 0, "零采用必须是 0，而不是缺席");

    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The spec forbids "key in the vocabulary, index missing" — and until now
// nothing checked it. The migration creates indexes unconditionally, so the two
// can only drift through a stale dist, a hand-edited database, or a migration
// that threw halfway; drift has no symptom except recall quietly scanning.
//
// This pins the audit itself: it must find the indexes when they exist, and it
// must NAME the missing one when it does not.
test("domain index audit detects a missing index and names it", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-didx-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));
    const ok = db.domainIndexAudit();
    assert.equal(ok.ok, true, `fresh database should have every domain index: ${JSON.stringify(ok.missing)}`);
    assert.equal(ok.expected.length, RootDb.DOMAIN_KEYS.length);

    // 共享表架构下 domain 索引属于唯一的 memory schema，测试不能真 DROP 它
    // （会同时影响并行跑的其他用例）。改为临时往词表里塞一个没有索引的 ghost
    // 键：audit 必须按名字把它报成 missing。
    const vocab = RootDb.DOMAIN_KEYS as unknown as Array<{ key: string; domain: string }>;
    vocab.push({ key: "ghost", domain: "invest" });
    try {
      const victim = db.domainIndexName("ghost");
      const bad = db.domainIndexAudit();
      assert.equal(bad.ok, false, "a missing index must fail the audit");
      assert.deepEqual(bad.missing, [victim], `audit must name the missing index, got ${JSON.stringify(bad.missing)}`);
    } finally {
      vocab.pop();
    }
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// The metric must not let one project's adoption hide another's absence
// (add-domain-memory-schema: "一个域填充率高、另一个域为 0，与两者都在 50%，
// 是不同的问题" — the same confusion applies one level over, between projects).
//
// Measured defect of the first version: a project with 100 memories and ZERO
// domain keys, plus a project with 2 memories fully covered, reported 100%.
// The busiest project had adopted nothing and the metric said everything was
// fine, because it only counted rows that already carried a domain key.
test("domain fill rates: a project with zero adoption reports 0, not absence", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-fill2-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));
    const ins = db.db.prepare("INSERT INTO pages(path,project,type,title,body,updated_at,metadata) VALUES(?,?,?,?,?,?,?)");
    const now = new Date().toISOString();
    // alpha: 5 条记忆，零领域覆盖
    for (let i = 0; i < 5; i++) ins.run(`alpha-${i}.md`, "alpha", "note", "t", "b", now, JSON.stringify({ harness: "h" }));
    // beta: 2 条，全带 instrument
    ins.run("beta-1.md", "beta", "note", "t", "b", now, JSON.stringify({ instrument: "X" }));
    ins.run("beta-2.md", "beta", "note", "t", "b", now, JSON.stringify({ instrument: "Y" }));

    const rates = db.domainFillRates();
    const alphaInst = rates.find((r) => r.key === "instrument" && r.project === "alpha");
    const betaInst = rates.find((r) => r.key === "instrument" && r.project === "beta");

    assert.ok(alphaInst, "零采用的 project 必须出现在结果里，而不是消失");
    assert.equal(alphaInst.rate, 0, "零采用必须是 0，不能被 beta 掩盖成 100%");
    assert.equal(alphaInst.total, 5, "分母是该 project 的全部页");
    assert.equal(alphaInst.filled, 0);

    assert.ok(betaInst);
    assert.equal(betaInst.rate, 1, "beta 全带 instrument");
    assert.equal(betaInst.total, 2);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
