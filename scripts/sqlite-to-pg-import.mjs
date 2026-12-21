#!/usr/bin/env node
// fd-memory SQLite → Postgres 导入器（共享 memory schema + root_key + RLS，2026-12-22）
//
// 旧 SQLite 数据（<dataDir>/owners/<root>/db/memory.sqlite）按 root 搬进**唯一的**
// `memory` schema：每行由连接级 app.root_key 自动填入 root_key，RLS 同时充当
// 导入边界（读取/TRUNCATE/DELETE/校验都只看得到当前 root）。root_key 的值与线上
// StoreRoot 用同一个 rootSchemaName(dataDir, root)，所以导入后服务打开的就是这份行。
//
// 用法：
//   FD_MEMORY_PG_URL=postgresql://fd@127.0.0.1:5432/fd_memory \
//     node scripts/sqlite-to-pg-import.mjs --data "<dataDir>" [--root <key>]... [--apply] [--truncate]
//
// 默认 dry-run：只列每个 root/表的源行数（不连 PG，不写任何东西）。
// --apply   ：共享 schema 16 张表 → 批量 INSERT → 修 identity 序列 → 对拍。
// --truncate：写前只 DELETE 当前 root 在 memory.* 里的行（不是 TRUNCATE 全表）。
//
// 幂等性：不带 --truncate 时目标 root 的各表必须为空（否则 INSERT 会撞主键）。
// 退出码：0 = 全部成功且对拍一致；1 = 有任何不一致/错误。

import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { Client } from "pg";
import { RootDb } from "../dist/db.js";
import { rootSchemaName } from "../dist/store.js";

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

/** 与 PgClient.wireConnectionString 完全相同的连接级 GUC 注入：应用角色 + RLS root。 */
function wireUrl(base, rootKey, appName) {
  if (/[\s'"\\]/.test(rootKey)) throw new Error(`invalid rootKey: ${rootKey}`);
  const sep = base.includes("?") ? "&" : "?";
  const options = `-c search_path=memory,public -c role=fd_memory_app -c app.root_key=${rootKey}`;
  return `${base}${sep}application_name=${encodeURIComponent(appName)}&options=${encodeURIComponent(options)}`;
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

async function pgColumnTypes(client) {
  const rows = (await client.query(
    "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'memory'",
  )).rows;
  const map = new Map();
  for (const r of rows) {
    if (!map.has(r.table_name)) map.set(r.table_name, new Map());
    map.get(r.table_name).set(r.column_name, r.data_type);
  }
  return map;
}

/** 把 SQLite 列映射到 PG 列。oversight_reads 的旧 root_key = 被查看方 → subject_root。 */
function mapColumns(table, sqliteCols, pgCols) {
  const pairs = [];
  const skipped = [];
  for (const sc of sqliteCols) {
    if (sc === "root_key" && table === "oversight_reads") {
      if (pgCols.has("subject_root")) pairs.push({ sqlite: sc, pg: "subject_root" });
      else skipped.push(sc);
      continue;
    }
    // 共享表的隔离列 root_key 永远由连接级 app.root_key 默认值填充，不从源文件取。
    if (sc === "root_key") { skipped.push(sc); continue; }
    if (pgCols.has(sc)) pairs.push({ sqlite: sc, pg: sc });
    else skipped.push(sc);
  }
  return { pairs, skipped };
}

function normalizeParam(v) {
  if (v instanceof Uint8Array) return Buffer.from(v);
  if (typeof v === "bigint") return v.toString();
  return v;
}

async function copyTable(client, sqlite, table, pairs, pgTypes) {
  if (!pairs.length) return 0;
  const srcSql = pairs.map((p) => (p.sqlite === p.pg ? `"${p.sqlite}"` : `"${p.sqlite}" AS "${p.pg}"`)).join(", ");
  const colSql = pairs.map((p) => `"${p.pg}"`).join(", ");
  const pgCols = pgTypes.get(table) ?? new Map();
  const targets = pairs.map((p) => p.pg);
  const types = targets.map((c) => pgCols.get(c) ?? "text");
  const stmt = sqlite.prepare(`SELECT ${srcSql} FROM "${table}"`);
  let inserted = 0;
  let batch = [];
  const flush = async () => {
    if (!batch.length) return;
    const n = targets.length;
    const valuesSql = batch
      .map((_, r) => `(${Array.from({ length: n }, (_, i) => `$${r * n + i + 1}`).join(",")})`)
      .join(",");
    const params = batch.flatMap((row) => row.map(normalizeParam));
    const conflict = table === "schema_meta"
      ? " ON CONFLICT (root_key, key) DO UPDATE SET value = EXCLUDED.value"
      : "";
    await client.query(`INSERT INTO memory."${table}" (${colSql}) VALUES ${valuesSql}${conflict}`, params);
    inserted += batch.length;
    batch = [];
  };
  for (const row of stmt.iterate()) {
    batch.push(targets.map((t, i) => row[pairs[i].sqlite]));
    if (batch.length >= BATCH) await flush();
  }
  await flush();
  return inserted;
}

async function verifyTable(client, sqlite, table, pairs, pgTypes) {
  if (!pairs.length) return null;
  const srcSql = pairs.map((p) => (p.sqlite === p.pg ? `"${p.sqlite}"` : `"${p.sqlite}" AS "${p.pg}"`)).join(", ");
  const colSql = pairs.map((p) => `"${p.pg}"`).join(", ");
  const pgCols = pgTypes.get(table) ?? new Map();
  const types = pairs.map((p) => pgCols.get(p.pg) ?? "text");
  const sAcc = makeAcc();
  for (const row of sqlite.prepare(`SELECT ${srcSql} FROM "${table}"`).iterate()) {
    sAcc.add(pairs.map((p) => row[p.pg]), types);
  }
  const pAcc = makeAcc();
  const res = await client.query(`SELECT ${colSql} FROM memory."${table}"`);
  for (const row of res.rows) pAcc.add(pairs.map((p) => row[p.pg]), types);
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
    const totals = {};
    for (const root of roots) {
      const dbPath = join(dataDir, "owners", root, "db", "memory.sqlite");
      const sqlite = new DatabaseSync(dbPath, { readOnly: true });
      const counts = {};
      for (const t of TABLES) {
        try { counts[t] = Number(sqlite.prepare(`SELECT COUNT(*) AS n FROM "${t}"`).get().n); } catch { counts[t] = null; }
        if (counts[t]) totals[t] = (totals[t] ?? 0) + counts[t];
      }
      const nonEmpty = Object.entries(counts).filter(([, n]) => n).map(([t, n]) => `${t}=${n}`).join(" ");
      console.log(`[import] ${root}: ${nonEmpty || "(empty)"}`);
      sqlite.close();
    }
    console.log(`[import] totals: ${JSON.stringify(totals)}`);
    console.log("[import] dry-run only; pass --apply to write");
    return 0;
  }

  const base = String(process.env.FD_MEMORY_PG_URL ?? "").trim();
  if (!base) {
    console.error("[import] FD_MEMORY_PG_URL is not set — PG-only 之后没有别的目标库");
    return 1;
  }

  let mismatches = 0;
  let importedRows = 0;
  for (const root of roots) {
    const dbPath = join(dataDir, "owners", root, "db", "memory.sqlite");
    const rootKey = rootSchemaName(dataDir, root);
    const sqlite = new DatabaseSync(dbPath, { readOnly: true });
    console.log(`\n[import] === ${root} → root_key ${rootKey} ===`);

    // 1) 共享 schema bootstrap + 该 root 的 schema_meta version 行（RootDb 是唯一权威）。
    const rootDb = new RootDb(base, { rootKey });
    rootDb.db.close();

    const client = new Client({ connectionString: wireUrl(base, rootKey, `fd-memory-import:${root}`) });
    await client.connect();
    try {
      const who = (await client.query(
        "SELECT current_user AS u, current_schema() AS s, current_setting('app.root_key', true) AS rk",
      )).rows[0];
      if (who.u !== "fd_memory_app" || who.s !== "memory" || who.rk !== rootKey) {
        throw new Error(`wire identity mismatch: ${JSON.stringify(who)}`);
      }
      const pgTypes = await pgColumnTypes(client);

      if (args.truncate) {
        for (const t of TABLES) {
          if (!pgTypes.has(t)) continue;
          const r = await client.query(`DELETE FROM memory."${t}"`);
          if (r.rowCount) console.log(`[import]   deleted ${r.rowCount} old row(s) from ${t}`);
        }
      } else {
        const occupied = [];
        for (const t of TABLES) {
          if (!pgTypes.has(t)) continue;
          const where = t === "schema_meta" ? " WHERE key <> 'version'" : "";
          // RootDb 构造时已插入当前 root 的 schema_meta(version) 行；它不算已有数据。
          const r = await client.query(`SELECT COUNT(*)::int AS n FROM memory."${t}"${where}`);
          if (r.rows[0].n > 0) occupied.push([t, r.rows[0].n]);
        }
        if (occupied.length) {
          throw new Error(`target root ${rootKey} already has rows (${occupied.map(([t, n]) => `${t}=${n}`).join(", ")}); pass --truncate to overwrite`);
        }
      }

      // 2) 批量导（连接级 app.root_key 填每一行 root_key，RLS 限制可见范围）
      const plans = new Map();
      for (const t of TABLES) {
        if (!pgTypes.has(t)) continue;
        if (!sqliteColumns(sqlite, t).length) continue;
        const pgCols = pgTypes.get(t);
        const { pairs, skipped } = mapColumns(t, sqliteColumns(sqlite, t), pgCols);
        if (skipped.length) console.log(`[import]   ${t}: skip sqlite-only cols ${skipped.join(",")}`);
        if (!pairs.length) continue;
        plans.set(t, pairs);
        const n = await copyTable(client, sqlite, t, pairs, pgTypes);
        importedRows += n;
        if (n) console.log(`[import]   ${t}: ${n} rows`);
      }

      // 3) 对拍：每表 count + 顺序无关行摘要（RLS 下 PG 只返回该 root 的行）。
      for (const t of TABLES) {
        const pairs = plans.get(t);
        if (!pairs) continue;
        const { sqlite: s, pg } = await verifyTable(client, sqlite, t, pairs, pgTypes);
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

    // 4) 重开一次：observations 主键是 (root_key,id)，历史 schema_meta version=12
    //    由 RootDb.migrate() 抬到当前版本（13→14 的 PK 改造在共享 schema 上幂等）。
    const reopened = new RootDb(base, { rootKey });
    reopened.db.close();
  }

  // 5) observations.id 是全局 IDENTITY，但旧 SQLite 显式带入了各 root 的本地 id。
  //    identity 序列必须推到全库 max(id)，否则新写入会撞 (root_key,id)。
  const admin = new Client({ connectionString: base });
  await admin.connect();
  try {
    const maxRow = (await admin.query("SELECT COALESCE(MAX(id), 0)::bigint AS m FROM memory.observations")).rows[0];
    const maxId = Number(maxRow.m);
    await admin.query(
      "SELECT setval(pg_get_serial_sequence('memory.observations', 'id'), GREATEST($1, 1), $2)",
      [maxId, maxId > 0],
    );
    console.log(`\n[import] observations identity → ${maxId}`);
    const total = await admin.query("SELECT COUNT(*)::int AS n FROM memory.pages");
    console.log(`[import] total rows imported this run=${importedRows}, memory.pages total=${total.rows[0].n}`);
  } finally {
    await admin.end();
  }

  console.log(mismatches === 0 ? "\n[import] DONE — all tables verified" : `\n[import] DONE with ${mismatches} mismatched table(s)`);
  return mismatches === 0 ? 0 : 1;
}

main().then((code) => process.exit(code), (err) => {
  console.error("[import] FAILED:", err?.stack ?? err);
  process.exit(1);
});
