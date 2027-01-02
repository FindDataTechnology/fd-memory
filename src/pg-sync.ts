/**
 * Postgres 同步客户端（worker + SharedArrayBuffer + Atomics）。
 *
 * 为什么需要「同步」：`RootDb` 的 139 个方法、全部 `StoreRoot` 调用方都是同步
 * 的（`db.prepare(...).get()`）。改成 async 等于把整个调用图改成 Promise——那是
 * 比换存储更大的一次重写，且会波及 MCP 工具、HTTP 路由、CLI 三套入口。
 *
 * 做法与 paas-tide/lib/pg-sync.js 同形（那边已在生产跑 wave ledger）：
 * 主线程把 SQL 写进共享缓冲区，Atomics.wait 阻塞等 worker 跑完并回写结果。
 * 对调用方而言与 better-sqlite3/node:sqlite 的同步调用等价。
 *
 * 与 paas 版的**两处**刻意不同：
 *  1. SQL 先过 `rewriteDialect()`（`?` → `$n`、instr → position 等），因为
 *     fd-memory 的 SQL 是按 SQLite 写的；paas 那边是手写 PG。
 *  2. 不支持的 SQLite 构造（PRAGMA / sqlite_master / fts5 MATCH）在**发出前**
 *     抛错并点名，而不是让 PG 报一个看不懂的语法错误。
 */

import { Worker } from "node:worker_threads";
import { Client } from "pg";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { rewriteDialect, unsupportedInPg } from "./pg-dialect.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CTRL_REQ = 0;
const CTRL_LEN = 1;
const CTRL_ID = 2;
const CTRL_IDLE = 0;
const CTRL_SEND = 1;
const CTRL_DONE = 2;
const BUF_OFF = 4 * Int32Array.BYTES_PER_ELEMENT;
const HALF = 32 << 20; // 每方向 32MB：单次结果集实测最大几 MB，留足余量

/**
 * worker 池：**每个连接串一个 worker**。
 *
 * 共享表架构下（2026-12-22 起）所有 root 仍各自一条 worker 连接：连接串里带
 * `options=-c role=fd_memory_app -c app.root_key=<root>`（连接级 GUC），
 * 同一条连接不能同时服务两个 root——root_key 是会话级状态，混用就会串数据。
 * 所以「一个 root 一个 wire 连接串」的隔离仍然成立，只是隔离从 schema 换成了
 * RLS + 连接级 GUC。
 */
const pool = new Map<string, { worker: Worker; sab: SharedArrayBuffer }>();
/** 进程内 active 事务中的连接串：pool 满时不能淘汰事务中的连接。 */
const activeTx = new Map<string, number>();
/** 同步 worker 连接的进程级上限：防止长生命周期进程或测试建大量 root 时耗尽 PG max_connections。 */
const MAX_POOL = (() => {
  const n = Number(process.env.FD_MEMORY_PG_POOL_MAX ?? "");
  return Number.isFinite(n) && n >= 2 ? Math.floor(n) : 24;
})();
let reqSeq = 0;
/** 进程内累计的同步往返次数（测试判据用；生产是零成本的一个自增）。 */
let roundTrips = 0;
export function __pgRoundTrips(): number { return roundTrips; }
export function __resetPgRoundTrips(): void { roundTrips = 0; }
const DEC = new TextDecoder();
const ENC = new TextEncoder();

function txEnter(key: string): void {
  activeTx.set(key, (activeTx.get(key) ?? 0) + 1);
}
function txLeave(key: string): void {
  const n = (activeTx.get(key) ?? 0) - 1;
  if (n <= 0) activeTx.delete(key);
  else activeTx.set(key, n);
}

function bridge(connectionString: string): { worker: Worker; sab: SharedArrayBuffer } {
  const hit = pool.get(connectionString);
  if (hit) {
    // LRU：命中后移到 Map 尾部
    pool.delete(connectionString);
    pool.set(connectionString, hit);
    return hit;
  }
  if (pool.size >= MAX_POOL) {
    // 淘汰最久未用的空闲 worker：terminate 会关闭其 PG 连接。
    for (const [key, entry] of pool) {
      if (activeTx.has(key)) continue;
      pool.delete(key);
      void entry.worker.terminate();
      break;
    }
  }
  const sab = new SharedArrayBuffer(BUF_OFF + HALF * 2);
  const worker = new Worker(path.join(HERE, "pg-sync-worker.js"), {
    workerData: { sab, connectionString },
    execArgv: [],
  });
  const entry = { worker, sab };
  worker.on("error", (e) => console.error("[pg-sync] worker error:", (e as Error).message));
  worker.on("exit", () => {
    if (pool.get(connectionString) === entry) pool.delete(connectionString);
  });
  worker.unref();
  pool.set(connectionString, entry);
  return entry;
}

type Mode = "get" | "all" | "run";
// Async query lane (2027-01-02): /digest's page-vector projections used to
// cold-load through the synchronous Atomics bridge (~7s event-loop stall).
// Read paths that are already async can use this lane instead: one lazy pg
// Client per wire connection string (same RLS connection-level GUCs), queries
// serialized per connection, idle-closed after 30s so short-lived tests do not
// pin PG connections. The synchronous bridge stays the default for the rest of
// RootDb's 139 sync methods.
type AsyncPgEntry = {
  client: Client | null;
  chain: Promise<unknown>;
  pending: number;
  idle: NodeJS.Timeout | null;
};
const asyncPool = new Map<string, AsyncPgEntry>();
const ASYNC_IDLE_MS = Math.max(1_000, Number(process.env.FD_MEMORY_PG_ASYNC_IDLE_MS ?? "") || 30_000);

function scheduleAsyncIdleClose(key: string, entry: AsyncPgEntry): void {
  if (entry.idle) clearTimeout(entry.idle);
  entry.idle = setTimeout(() => {
    if (entry.pending > 0 || asyncPool.get(key) !== entry) return;
    asyncPool.delete(key);
    const c = entry.client;
    entry.client = null;
    if (c) void c.end().catch(() => {});
  }, ASYNC_IDLE_MS);
  entry.idle.unref?.();
}

async function asyncQueryAll(connectionString: string, sql: string, params: unknown[]): Promise<unknown[]> {
  let entry = asyncPool.get(connectionString);
  if (!entry) {
    entry = { client: null, chain: Promise.resolve(), pending: 0, idle: null };
    asyncPool.set(connectionString, entry);
  }
  if (entry.idle) { clearTimeout(entry.idle); entry.idle = null; }
  entry.pending += 1;
  const run = entry.chain.then(async () => {
    if (!entry!.client) {
      const c = new Client({ connectionString });
      await c.connect();
      entry!.client = c;
    }
    try {
      const res = await entry!.client.query(sql, params as never[]);
      return res.rows as unknown[];
    } catch (e) {
      const dead = entry!.client;
      entry!.client = null;
      if (dead) void dead.end().catch(() => {});
      throw e;
    }
  });
  entry.chain = run.catch(() => undefined);
  run.finally(() => {
    entry!.pending -= 1;
    if (entry!.pending === 0) scheduleAsyncIdleClose(connectionString, entry!);
  }).catch(() => {});
  return run;
}


function syncCall(connectionString: string, sql: string, params: unknown[], mode: Mode): unknown {
  const { sab } = bridge(connectionString);
  const ctrl = new Int32Array(sab, 0, 4);
  const reqBuf = Buffer.from(sab, BUF_OFF, HALF);
  const respBuf = Buffer.from(sab, BUF_OFF + HALF, HALF);

  while (Atomics.load(ctrl, CTRL_REQ) !== CTRL_IDLE) {
    Atomics.wait(ctrl, CTRL_REQ, Atomics.load(ctrl, CTRL_REQ), 100);
  }
  roundTrips += 1;
  const id = ++reqSeq;
  const bytes = ENC.encode(JSON.stringify({ id, sql, params, mode }));
  if (bytes.length > reqBuf.length) throw new Error(`pg-sync request too large: ${bytes.length}`);
  reqBuf.set(bytes);
  ctrl[CTRL_LEN] = bytes.length;
  ctrl[CTRL_ID] = id;
  Atomics.store(ctrl, CTRL_REQ, CTRL_SEND);
  Atomics.notify(ctrl, CTRL_REQ);

  const start = Date.now();
  while (Atomics.load(ctrl, CTRL_REQ) === CTRL_SEND) {
    Atomics.wait(ctrl, CTRL_REQ, CTRL_SEND, 5000);
    if (Date.now() - start > 120_000) {
      Atomics.store(ctrl, CTRL_REQ, CTRL_IDLE);
      Atomics.notify(ctrl, CTRL_REQ);
      const dead = pool.get(connectionString);
      if (dead) {
        void dead.worker.terminate();
        pool.delete(connectionString);
      }
      throw new Error("pg-sync timeout 120s");
    }
  }
  if (Atomics.load(ctrl, CTRL_REQ) !== CTRL_DONE) throw new Error("pg-sync bad state");
  const len = ctrl[CTRL_LEN];
  if (len > respBuf.length) throw new Error(`pg-sync response too large: ${len}`);
  let resp: { ok: boolean; value?: unknown; error?: string };
  let raw = "";
  try {
    raw = DEC.decode(new Uint8Array(respBuf.buffer, respBuf.byteOffset, len));
    resp = JSON.parse(raw);
  } finally {
    Atomics.store(ctrl, CTRL_REQ, CTRL_IDLE);
    Atomics.notify(ctrl, CTRL_REQ);
  }
  if (!resp.ok) throw new Error(resp.error ?? "pg-sync failed");
  // 只有响应里真的带 BYTEA（page_vectors.vector）才走递归还原——大结果集
  //（几千行 pages）不该为不存在的字段付出一次全树遍历。
  return raw.includes(BYTEA_TAG) ? reviveBytea(resp.value) : resp.value;
}

// 与 pg-sync-worker.ts 的 BYTEA_TAG 必须一致：worker 把 BYTEA 折成
// { [BYTEA_TAG]: base64 }，这里还原成 Buffer（root 侧再按 Float32Array 解）。
const BYTEA_TAG = "__pgByteaB64";
function reviveBytea(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(reviveBytea);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    if (typeof o[BYTEA_TAG] === "string" && Object.keys(o).length === 1) {
      return Buffer.from(o[BYTEA_TAG] as string, "base64");
    }
    for (const k of Object.keys(o)) o[k] = reviveBytea(o[k]);
    return o;
  }
  return v;
}

// 剥掉行注释（两个减号）与块注释（斜杠星号 … 星号斜杠），字符串字面量里的不动，
// 再按分号拆分。
//
// 为什么必须先剥注释：schema 文件的说明文字里**提到**这些 SQLite 构造的名字
//（它们正是在解释「为什么 PG 上没有对应物」），不剥掉的话「不支持的构造」检查
// 会在注释上误报——实测第一次跑套件就是这么红的。
export function splitStatements(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    if (quote !== null) {
      cur += ch;
      if (ch === quote) {
        if (sql[i + 1] === quote) { cur += sql[i + 1]; i++; continue; }
        quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') { quote = ch; cur += ch; continue; }
    if (ch === "$") {
      // PostgreSQL dollar-quoted 字符串（DO $$ ... $$ / DO $tag$ ... $tag$）：
      // 里面可以有分号，必须整体保留为一条语句，不能按 ; 切开。
      // `$1` 这类占位符不匹配（tag 必须以字母/下划线开头，或为空 `$$`）。
      const m = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end < 0) { cur += sql.slice(i); i = sql.length - 1; continue; }
        cur += sql.slice(i, end + tag.length);
        i = end + tag.length - 1;
        continue;
      }
    }
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i++;
      cur += "\n";
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      i += 1;
      cur += " ";
      continue;
    }
    if (ch === ";") { out.push(cur.trim()); cur = ""; continue; }
    cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter((s) => s.length > 0);
}

/** schema 名安全化：PG 标识符只允许这些字符，其余换下划线并限长。 */
export function safeSchemaName(rootKey: string): string {
  const base = rootKey.toLowerCase().replace(/[^a-z0-9_]/g, "_").replace(/^([0-9])/, "r_$1");
  return base.slice(0, 48) || "root";
}

/** fd-memory 所有 root 共用的唯一 schema（表用 root_key 列 + RLS 隔离）。 */
export const PG_SHARED_SCHEMA = "memory";
/** 应用连接切换到的受限角色：schema/表 owner，但 FORCE RLS 让 owner 也受策略约束。 */
export const PG_APP_ROLE = "fd_memory_app";
/** 进程内已 bootstrap 过的库地址（去 query），避免每个 root 都多开一条 raw 连接。 */
const bootstrappedDbs = new Set<string>();

/** 把一条 SQLite 方言的 SQL 转成可发往 PG 的 SQL；不支持的构造当场点名。 */
function prepareSql(sql: string): string {
  const bad = unsupportedInPg(sql);
  if (bad) throw new Error(`[pg-sync] 该 SQL 在 Postgres 上无对应物：${bad}\n  SQL: ${sql.slice(0, 200)}`);
  return rewriteDialect(sql);
}

export class PgClient {
  readonly open = true;
  private depth = 0;

  /**
   * @param connectionString PG 连接串（通常是超级用户 fd）
   * @param rootKey 该连接代表哪个 root。共享表 + RLS 架构下（2026-12-22 起）：
   *   wireConnectionString 追加三个连接级 options：
   *     -c search_path=memory,public   → 业务 SQL 解析到唯一的共享 schema
   *     -c role=fd_memory_app          → 受限角色（schema/表 owner，FORCE RLS 仍生效）
   *     -c app.root_key=<rootKey>      → RLS 策略和 root_key 列默认值都读它
   *   连接建立即生效，不依赖后续 SET；同一 root 的语句始终落在同一个 root_key 上。
   *   rootKey 为 null 时保持原始连接（pg-sync.test 的方言探针等非 root 用法）。
   */
  readonly wireConnectionString: string;

  constructor(readonly connectionString: string, readonly rootKey: string | null = null) {
    if (!rootKey) {
      this.wireConnectionString = connectionString;
    } else {
      if (/[\s'"\\]/.test(rootKey)) throw new Error(`[pg-sync] invalid rootKey: ${rootKey}`);
      const options = `-c search_path=${PG_SHARED_SCHEMA},public -c role=${PG_APP_ROLE} -c app.root_key=${rootKey}`;
      const opt = encodeURIComponent(options);
      const sep = connectionString.includes("?") ? "&" : "?";
      this.wireConnectionString = `${connectionString}${sep}options=${opt}`;
    }
  }

  private schemaReady = false;

  private retryRaw(sql: string): void {
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        // 关键：用**原始**连接串（超级用户 fd、不带 options）做 bootstrap。
        syncCall(this.connectionString, sql, [], "run");
        return;
      } catch (e) {
        lastErr = e;
        const msg = String((e as Error)?.message ?? e);
        // 另一个连接/进程刚建好它：目标状态已达成，不是失败。
        if (/already exists|duplicate key|unique violation/i.test(msg)) return;
        if (/permission denied|must be superuser|syntax error/i.test(msg)) throw e;
        // 并发 DDL 在系统目录上的竞争窗口是毫秒级
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1)); } catch { /* ignore */ }
      }
    }
    throw lastErr;
  }

  /**
   * 共享 schema 的 bootstrap（幂等，**每个进程每个库只做一次**）：
   *   1. 角色 fd_memory_app（NOLOGIN；应用连接用 SET ROLE 切过去，不直接登录）
   *   2. schema memory AUTHORIZATION fd_memory_app
   *   3. pg_trgm 扩展钉在 public（避免第一个建表连接以 app 角色建扩展撞权限）
   * 之后所有表 DDL 由 app 角色在 memory schema 内执行，表 owner = fd_memory_app。
   *
   * 进程内缓存按「去 query 的库地址」记：否则每个 root 的 PgClient 都会多占一条
   * 常驻 raw 超级用户连接（原先是每 root 2 条连接：raw + wire）；多进程/多用例
   * 并发时很容易撞 max_connections。
   */
  private ensureSchema(): void {
    if (this.schemaReady || !this.rootKey) return;
    const dbKey = this.connectionString.split("?")[0];
    if (!bootstrappedDbs.has(dbKey)) {
      // 跨进程串行化 bootstrap：并发 CREATE ROLE / SCHEMA / CREATE OR REPLACE
      // FUNCTION 会撞系统目录同一行（tuple concurrently updated），重试 5 次
      // 仍可能全撞（全量测试并发起几十个 root 时实测）。会话级 advisory lock
      // 拿在 raw 连接（池里同一条 worker 连接）上，覆盖整个 bootstrap，并在
      // finally 释放；进程崩溃时连接断开，锁随会话释放。
      syncCall(this.connectionString, "SELECT pg_advisory_lock(hashtext($1))", ["fd-memory-schema-bootstrap"], "run");
      try {
      // 角色、schema、扩展的并发创建都不是原子的（IF NOT EXISTS 仍可能撞
      // 系统目录 duplicate key）；retryRaw 把 duplicate 当成功，其余重试/抛出。
      this.retryRaw(`CREATE ROLE ${PG_APP_ROLE} NOLOGIN`);
      this.retryRaw(`CREATE SCHEMA IF NOT EXISTS ${PG_SHARED_SCHEMA} AUTHORIZATION ${PG_APP_ROLE}`);
      this.retryRaw(`CREATE EXTENSION IF NOT EXISTS pg_trgm SCHEMA public`);
      // 生产库的 public schema 可能已对 PUBLIC 撤销 USAGE（加固）；app 角色需要
      // 解析 public 里的 pg_trgm opclass（gin_trgm_ops）和函数，显式补 USAGE。
      // 只给 USAGE，不给 CREATE，public 里不建任何业务对象。
      this.retryRaw(`GRANT USAGE ON SCHEMA public TO ${PG_APP_ROLE}`);
      // RLS security barrier 下只有 leakproof 表达式能下推到索引；jsonb ->> 非
      // leakproof，所以包一层 PL/pgSQL leakproof 函数（不内联）给表达式索引用。
      // 创建 leakproof 函数需要超级用户，因此放在 raw 连接里做。
      this.retryRaw(`CREATE OR REPLACE FUNCTION ${PG_SHARED_SCHEMA}.fd_meta_text(m text, k text) RETURNS text
        LANGUAGE plpgsql IMMUTABLE LEAKPROOF STRICT PARALLEL SAFE
        AS $fdm$ BEGIN RETURN (m::jsonb) ->> k; END $fdm$`);
      } finally {
        try {
          syncCall(this.connectionString, "SELECT pg_advisory_unlock(hashtext($1))", ["fd-memory-schema-bootstrap"], "run");
        } catch { /* 连接已断：锁随会话释放 */ }
      }
      bootstrappedDbs.add(dbKey);
    }
    this.schemaReady = true;
  }

  /**
   * 读共享 schema 的 DDL 版本标记（COMMENT ON SCHEMA）和 16 张表的存在数量。
   * RootDb.applySchema 用它做快速短路：标记匹配且表齐全就跳过整套 DDL，避免
   * 多进程/多 root 启动时反复对共享表加 ACCESS EXCLUSIVE 锁。
   */
  sharedSchemaState(expectedTables: string[]): { marker: string | null; tables: number } {
    this.ensureSchema();
    if (!this.rootKey) return { marker: null, tables: 0 };
    const rows = syncCall(
      this.wireConnectionString,
      `SELECT obj_description(n.oid, 'pg_namespace') AS marker,
              (SELECT COUNT(*)::int FROM pg_class c
                WHERE c.relnamespace = n.oid AND c.relkind = 'r' AND c.relname = ANY($1)) AS tables
         FROM pg_namespace n WHERE n.nspname = $2`,
      [expectedTables, PG_SHARED_SCHEMA],
      "all",
    ) as Array<{ marker?: string | null; tables?: number }>;
    return { marker: rows[0]?.marker ?? null, tables: Number(rows[0]?.tables ?? 0) };
  }

  /** SQLite 的 pragma 在 PG 上是连接参数；这里静默接受，不假装生效。 */
  pragma(): unknown[] {
    return [];
  }

  /**
   * 多语句执行（schema 应用走这里）。
   *
   * 1. **先显式 SET search_path，再跑 DDL。** 连接串的 options 已带 search_path，
   *    但 DDL 路径再 SET 一次是确定性动作（不依赖驱动是否转发 options）。
   * 2. **整体包在一个事务里。** schema 一半成功一半失败是最难查的形态；带
   *    advisoryLockKey 时在事务内先拿 pg_advisory_xact_lock，多个进程并发升级
   *    共享 schema DDL 会被串行化，不会撞系统目录。
   * 3. schemaComment 在同一事务末尾写 COMMENT ON SCHEMA，作为 DDL 版本标记，
   *    与 DDL 一起提交/回滚。
   */
  exec(sql: string, opts: { advisoryLockKey?: string; schemaComment?: string } = {}): unknown {
    const stmts = splitStatements(sql);
    if (stmts.length === 0) return undefined;
    this.ensureSchema();
    if (this.rootKey) {
      // 幂等；schema 本身由 ensureSchema 建好
      syncCall(this.wireConnectionString, `SET search_path TO ${PG_SHARED_SCHEMA}, public`, [], "run");
    }
    // `CREATE EXTENSION` 先单独裸发（历史实测不能与 DDL 同事务），其余进事务。
    const isExtension = (s: string) => /^\s*create\s+extension/i.test(s);
    for (const one of stmts) {
      if (!isExtension(one)) continue;
      const bad = unsupportedInPg(one);
      if (bad) throw new Error(`[pg-sync] 该 SQL 在 Postgres 上无对应物：${bad}\n  SQL: ${one.slice(0, 200)}`);
      syncCall(this.wireConnectionString, rewriteDialect(one), [], "run");
    }

    const rest = stmts.filter((s) => !isExtension(s));
    if (rest.length === 0) return undefined;
    syncCall(this.wireConnectionString, "BEGIN", [], "run");
    txEnter(this.wireConnectionString);
    try {
      if (opts.advisoryLockKey) {
        syncCall(this.wireConnectionString, "SELECT pg_advisory_xact_lock(hashtext($1))", [opts.advisoryLockKey], "run");
      }
      for (const one of rest) {
        const bad = unsupportedInPg(one);
        if (bad) throw new Error(`[pg-sync] 该 SQL 在 Postgres 上无对应物：${bad}\n  SQL: ${one.slice(0, 200)}`);
        // DO $tag$ ... $tag$ 是纯 PG 方言（PL/pgSQL 策略循环），原样发送。
        const outSql = /^\s*do\b/i.test(one) ? one : rewriteDialect(one);
        syncCall(this.wireConnectionString, outSql, [], "run");
      }
      if (opts.schemaComment) {
        const escaped = opts.schemaComment.replace(/'/g, "''");
        syncCall(this.wireConnectionString, `COMMENT ON SCHEMA ${PG_SHARED_SCHEMA} IS '${escaped}'`, [], "run");
      }
      syncCall(this.wireConnectionString, "COMMIT", [], "run");
    } catch (e) {
      try { syncCall(this.wireConnectionString, "ROLLBACK", [], "run"); } catch { /* already aborted */ }
      throw e;
    } finally {
      txLeave(this.wireConnectionString);
    }
    return undefined;
  }

  /**
   * Async read lane for already-async callers (page-vector cache refresh /
   * cold digest reads). Uses the same rewritten SQL and RLS wire connection as
   * the synchronous bridge, but never blocks the event loop.
   */
  async queryAllAsync(sql: string, params: unknown[] = []): Promise<Array<Record<string, unknown>>> {
    this.ensureSchema();
    const rows = await asyncQueryAll(this.wireConnectionString, prepareSql(sql), params);
    return rows as Array<Record<string, unknown>>;
  }

  prepare(sql: string): PgStatement {
    this.ensureSchema();
    return new PgStatement(this, prepareSql(sql));
  }

  close(): void {
    // 句柄是备注：worker 是进程级单例（同 paas 版）。
  }

  transaction<T>(fn: (...args: unknown[]) => T) {
    const wrapper = (...args: unknown[]) => this.tx(fn, args);
    const w = wrapper as typeof wrapper & { immediate: typeof wrapper; deferred: typeof wrapper; exclusive: typeof wrapper };
    w.immediate = wrapper;
    w.deferred = wrapper;
    w.exclusive = wrapper;
    return w;
  }

  private tx<T>(fn: (...args: unknown[]) => T, args: unknown[]): T {
    const nested = this.depth > 0;
    if (!nested) {
      syncCall(this.wireConnectionString, "BEGIN", [], "run");
      txEnter(this.wireConnectionString);
    }
    this.depth += 1;
    try {
      const result = fn(...args);
      this.depth -= 1;
      if (!nested) syncCall(this.wireConnectionString, "COMMIT", [], "run");
      return result;
    } catch (e) {
      this.depth -= 1;
      if (!nested) syncCall(this.wireConnectionString, "ROLLBACK", [], "run");
      throw e;
    } finally {
      if (!nested) txLeave(this.wireConnectionString);
    }
  }
}

class PgStatement {
  constructor(private readonly db: PgClient, private readonly sql: string) {}

  get(...params: unknown[]): Record<string, unknown> | undefined {
    const rows = syncCall(this.db.wireConnectionString, this.sql, params, "get") as Record<string, unknown>[];
    return rows[0];
  }

  all(...params: unknown[]): Record<string, unknown>[] {
    return syncCall(this.db.wireConnectionString, this.sql, params, "all") as Record<string, unknown>[];
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    return syncCall(this.db.wireConnectionString, this.sql, params, "run") as { changes: number; lastInsertRowid: number };
  }
}
