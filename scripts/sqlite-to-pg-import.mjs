#!/usr/bin/env node
// fd-memory SQLite → Postgres 导入器（PG-only，2026-12-19）
//
// 旧 SQLite 数据（<dataDir>/owners/<root>/db/memory.sqlite）按 root 搬进该 root 的
// PG schema（schema 名 = rootSchemaName(dataDir, root)，与 StoreRoot 同一套派生，
// 所以导入后服务打开的就是这个 schema），再做「行数 + 逐行摘要（顺序无关）」
// 对拍。
//
// 用法：
//   FD_MEMORY_PG_URL=postgresql://fd@127.0.0.1:30444/fd_memory \
//     node scripts/sqlite-to-pg-import.mjs --data "<dataDir>" [--root <key>]... [--apply] [--truncate]
//
// 默认 dry-run：只列每个 root/表的源行数（不连 PG，不写任何东西）。
// --apply   ：建 schema（RootDb 应用 pg-schema.sql）→ 批量 INSERT → 修 identity 序列 → 对拍。
// --truncate：写前先 TRUNCATE 目标 schema 的全部 16 张表（RESTART IDENTITY）。
//
// 幂等性：不带 --truncate 时目标表必须为空（否则 INSERT 会撞主键，直接失败）。
// 退出码：0 = 全部成功且对拍一致；1 = 有任何不一致/错误。

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { RootDb } from "../dist/db.js";
import { rootSchemaName, pgUrlFor } from "../dist/store.js";

const TABLES = [
  "schema_meta",
  "pages",
  "observations",
  "hook_dedupe",
  "observe_dedupe",
  "handoffs",
  "writes",
  "oversight_reads",
  "superseded_edges",
  "page_links",
  "page_vectors",
  "share_grants",
  "share_reads",
  "distill_state",
  "tier_proposals",
  "memory_policy",
];

const BATCH = 500;

function parseArgs(argv) {
  const out = { data: null, roots: null, apply: false, truncate: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--data") out.data = argv[++i];
    else if (a === "--root") (out.roots ??= []).push(argv[++i]);
    else if (a === "--apply") out.apply = true;
    else if (a === "--truncate") out.truncate = true;
    else if (a === "--help" || a === "-h") {
      console.log("usage: sqlite-to-pg-import.mjs --data <dataDir> [--root <key>]... [--apply] [--truncate]");
      process.exit(0);
    } else {
      console.error(`[import] unknown arg: ${a}`);
      process.exit(2);
    }
  }
  return out;
}

function defaultDataDir() {
  return process.env.FD_MEMORY_DATA || join(homedir(), "Library", "Application Support", "fd-memory");
}

function findRoots(dataDir) {
  const owners = join(dataDir, "owners");
  if (!existsSync(owners)) return [];
  return readdirSync(owners)
    .filter((name) => {
      const f = join(owners, name, "db", "memory.sqlite");
      try { return statSync(f).isFile(); } catch { return false; }
    })
    .sort();
}

/** SQLite 一侧的列名（PRAGMA table_info）——与 PG 共有列的交集用。 */
function sqliteColumns(sqlite, table) {
  return sqlite.prepare(`PRAGMA table_info("${table}")`).all().map((c) => c.name);
}

/** 行级规范串——两边用同一个函数，任何字段差异都会让摘要不同。 */
function canonicalRow(values, types) {
  return JSON.stringify(
    values.map((v, i) => {
      if (v === null || v === undefined) return null;
      const t = types[i];
      if (t === "bytea") return "b64:" + Buffer.from(v).toString("base64");
      if (t === "bigint" || t === "integer" || t === "smallint") return String(Number(v));
      if (typeof v === "bigint") return String(v);
      return String(v);
    }),
  );
}

/** 顺序无关的整表摘要：xor(sha256(每行 canonical)) + count。 */
function makeAcc() {
  const acc = Buffer.alloc(32);
  let count = 0;
  return {
    add(values, types) {
      const h = createHash("sha256").update(canonicalRow(values, types)).digest();
      for (let i = 0; i < 32; i++) acc[i] ^= h[i];
      count += 1;
    },
    result() { return { count, digest: acc.toString("hex") }; },
  };
}

async function pgColumnTypes(client, schema) {
  const rows = (await client.query(
    "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = $1",
    [schema],
  )).rows;
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.table_name)) map.set(r.table_name, new Map());
    map.get(r.table_name).set(r.column_name, r.data_type);
  }
  return map;
}

function normalizeParam(v) {
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "bigint") return v.toString();
  return v;
}

async function copyTable(client, sqlite, table, cols, pgTypes) {
  const colSql = cols.map((c) => `"${c}"`).join(", ");
  const stmt = sqlite.prepare(`SELECT ${colSql} FROM "${table}"`);
  let inserted = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const n = cols.length;
    const valuesSql = batch
      .map((_, r) => `(${Array.from({ length: n }, (_, i) => `$${r * n + i + 1}`).join(",")})`)
      .join(",");
    const params = batch.flatMap((row) => row.map(normalizeParam));
    await client.query(`INSERT INTO "${table}" (${colSql}) VALUES ${valuesSql}`, params);
    inserted += batch.length;
    batch = [];
  };
  for (const row of stmt.iterate()) {
    batch.push(cols.map((c) => row[c]));
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  return inserted;
}

async function verifyTable(client, sqlite, table, cols, pgTypes) {
  const colSql = cols.map((c) => `"${c}"`).join(", ");
  const types = cols.map((c) => pgTypes.get(c) ?? "text");
  const sAcc = makeAcc();
  for (const row of sqlite.prepare(`SELECT ${colSql} FROM "${table}"`).iterate()) {
    sAcc.add(cols.map((c) => row[c]), types);
  }
  const pAcc = makeAcc();
  const res = await client.query(`SELECT ${colSql} FROM "${table}"`);
  for (const row of res.rows) pAcc.add(cols.map((c) => row[c]), types);
  return { sqlite: sAcc.result(), pg: pAcc.result() };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const dataDir = args.data ?? defaultDataDir();
  let roots = findRoots(dataDir);
  if (args.roots) roots = roots.filter((r) => args.roots.includes(r));

  console.log(`[import] dataDir=${dataDir}`);
  console.log(`[import] roots=${roots.length}: ${roots.join(", ")}`);
  if (!args.apply) {
    for (const root of roots) {
      const dbPath = join(dataDir, "owners", root, "db", "memory.sqlite");
      const sqlite = new DatabaseSync(dbPath, { readOnly: true });
      const counts = {};
      for (const t of TABLES) {
        try { counts[t] = Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n); } catch { counts[t] = null; }
      }
      const nonEmpty = Object.entries(counts).filter(([, n]) => n).map(([t, n]) => `${t}=${n}`).join(" ");
      console.log(`[import] ${root}: ${nonEmpty || "(empty)"}`);
      sqlite.close();
    }
    console.log("[import] dry-run only; pass --apply to write");
    return 0;
  }

  if (!process.env.FD_MEMORY_PG_URL) {
    console.error("[import] FD_MEMORY_PG_URL is not set — PG-only 之后没有别的目标库");
    return 1;
  }

  let mismatches = 0;
  for (const root of roots) {
    const dbPath = join(dataDir, "owners", root, "db", "memory.sqlite");
    const schema = rootSchemaName(dataDir, root);
    const url = pgUrlFor(root);
    const sqlite = new DatabaseSync(dbPath, { readOnly: true });
    console.log(`\n[import] === ${root} → schema ${schema} ===`);

    // 1) 建 schema + 应用 pg-schema.sql（全部 IF NOT EXISTS）+ 版本门。RootDb 是
    //    唯一权威：schema 名/表定义和线上服务打开时完全一致。
    const rootDb = new RootDb(url, { schema });
    rootDb.db.close();

    const client = new Client({ connectionString: url });
    await client.connect();
    try {
      await client.query(`SET search_path TO ${schema}, public`);
      const pgTypes = await pgColumnTypes(client, schema);

      // 列集合：SQLite 列 ∩ PG 列（pages.rowid 只有 PG 有，跳过）。
      const colsByTable = new Map();
      for (const t of TABLES) {
        const sCols = sqliteColumns(sqlite, t);
        const pCols = pgTypes.get(t) ?? new Map();
        const cols = sCols.filter((c) => pCols.has(c));
        const missing = sCols.filter((c) => !pCols.has(c));
        if (missing.length) console.log(`[import]   ${t}: skip sqlite-only cols ${missing.join(",")}`);
        colsByTable.set(t, cols);
      }

      if (args.truncate) {
        await client.query(`TRUNCATE TABLE ${TABLES.map((t) => `"${t}"`).join(", ")} RESTART IDENTITY CASCADE`);
        console.log("[import]   truncated all 16 tables");
      }

      // 2) 批量导
      for (const t of TABLES) {
        const cols = colsByTable.get(t);
        if (!cols.length) continue;
        const n = await copyTable(client, sqlite, t, cols, pgTypes.get(t));
        if (n) console.log(`[import]   ${t}: ${n} rows`);
      }

      // 3) observations.id 是显式带进来的 → identity 序列跟到 max(id)。
      const maxObs = Number((await client.query("SELECT COALESCE(MAX(id), 0) AS m FROM observations")).rows[0].m);
      await client.query(
        "SELECT setval(pg_get_serial_sequence('observations', 'id'), GREATEST($1, 1), $2)",
        [maxObs, maxObs > 0],
      );
      if (maxObs > 0) console.log(`[import]   observations identity → ${maxObs}`);

      // 4) 对拍：每表 count + 顺序无关行摘要
      for (const t of TABLES) {
        const cols = colsByTable.get(t);
        if (!cols.length) continue;
        const { sqlite: s, pg } = await verifyTable(client, sqlite, t, cols, pgTypes.get(t));
        const ok = s.count === pg.count && s.digest === pg.digest;
        if (!ok) mismatches += 1;
        if (!ok || s.count > 0) {
          console.log(`[import]   verify ${t}: ${ok ? "OK" : "MISMATCH"} sqlite=${s.count}/${s.digest.slice(0, 10)} pg=${pg.count}/${pg.digest.slice(0, 10)}`);
        }
      }
    } finally {
      await client.end();
      sqlite.close();
    }

    // 5) 重开一次：构造路径上会把 superseded_at 为 NULL 的旧边回填（等价 SQLite
    //    9→10 迁移的 backfill）。此时不阻断打开。
    const reopened = new RootDb(url, { schema });
    reopened.db.close();
  }

  console.log(mismatches === 0 ? "\n[import] DONE — all tables verified" : `\n[import] DONE with ${mismatches} mismatched table(s)`);
  return mismatches === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (err) => {
  console.error("[import] FAILED:", err?.stack ?? err);
  process.exit(1);
});