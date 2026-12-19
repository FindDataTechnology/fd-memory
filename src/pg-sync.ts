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
 * 早先这里是单个全局 worker（globalWorker + globalUrl）。在 SQLite 时代没错——库
 * 是文件，句柄切换无所谓。PG-only 之后致命：`search_path` 是**连接级**状态，
 * 第一个 root 把 search_path 设成自己的 schema 后，第二个 root 复用同一个 worker
 * 连接，它的 `CREATE SCHEMA` 建在自己的 schema 里，但 `SET search_path` 覆盖了前者
 * ——于是两边的语句都落到同一个 schema，另一个 root 就报
 * `relation "handoffs" does not exist`（实测：core 4 项、bitemporal 22 项全此形态）。
 *
 * 现在连接串里带 schema（PgClient 负责拼），所以「一个 schema 一个 worker」，
 * 连接级状态天然隔离。
 */
const pool = new Map<string, { worker: Worker; sab: SharedArrayBuffer }>();
let reqSeq = 0;
/** 进程内累计的同步往返次数（测试判据用；生产是零成本的一个自增）。 */
let roundTrips = 0;
export function __pgRoundTrips(): number { return roundTrips; }
export function __resetPgRoundTrips(): void { roundTrips = 0; }
const DEC = new TextDecoder();
const ENC = new TextEncoder();

function bridge(connectionString: string): { worker: Worker; sab: SharedArrayBuffer } {
  const hit = pool.get(connectionString);
  if (hit) return hit;
  const sab = new SharedArrayBuffer(BUF_OFF + HALF * 2);
  const worker = new Worker(path.join(HERE, "pg-sync-worker.js"), {
    workerData: { sab, connectionString },
    execArgv: [],
  });
  worker.on("error", (e) => console.error("[pg-sync] worker error:", (e as Error).message));
  worker.unref();
  const entry = { worker, sab };
  pool.set(connectionString, entry);
  return entry;
}

type Mode = "get" | "all" | "run";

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
   * @param connectionString PG 连接串
   * @param schema 该 root 独占的 PG schema 名。**每个 root 一个 schema**
   *   （而不是每 root 一个库或一张共享表加 root_key 列）：
   *   · SQL 一行不用改（`pages` 解析为 `<schema>.pages`），139 处 prepare 全部照旧；
   *   · 隔离是 PG 原生的（跨 schema 无权限即看不到），不是靠每条 WHERE 都记得带
   *     root_key——那种写法漏一处就是串数据；
   *   · 备份/删除一个 root = 一个 schema 的 DDL，干净。
   */
  /** 实际发给 worker 的连接串：带 schema 时编入 search_path（连接级、建立即生效）。 */
  readonly wireConnectionString: string;

  constructor(readonly connectionString: string, readonly schema: string | null = null) {
    if (!schema) {
      this.wireConnectionString = connectionString;
    } else {
      // libpq 的 options：-c search_path=<schema>,public —— 连接建立时生效，
      // 不依赖「SET 与后续语句在同一连接」。pg 驱动支持 URL 的 ?options=。
      const opt = encodeURIComponent(`-c search_path=${schema},public`);
      const sep = connectionString.includes("?") ? "&" : "?";
      this.wireConnectionString = `${connectionString}${sep}options=${opt}`;
    }
  }

  private schemaReady = false;

  /**
   * 建 schema（幂等）并把 search_path 钉到它——每个连接必须做一次。
   *
   * 并发安全（2026-12-19 实测）：多个 StoreRoot 同时启动时，
   * `CREATE SCHEMA IF NOT EXISTS` 仍会**互相竞争**——两个事务同时通过
   * 「不存在」检查，第二个在系统目录上撞 duplicate key（PG 的已知行为，
   * IF NOT EXISTS 不是原子的）。表现是「relation does not exist」：一个
   * 连接建 schema 后自己的 search_path 还没生效，另一个已经把它删/回滚。
   *
   * 因此：重试 + 收敛。duplicate 是**成功**（schema 现在存在），其余错误
   * 重试两次再抛。pg_advisory_xact_lock 太重——schema 建好之后不再进入这里。
   */
  private ensureSchema(): void {
    if (this.schemaReady || !this.schema) return;
    const s = this.schema;
    // 标识符不能参数化，只能拼接；safeSchemaName 已把非法字符换成下划线。
    let lastErr: unknown = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        // 关键：用**原始**连接串（不带 options=search_path）建 schema。
        // 用 wireConnectionString 时该连接一建立就把 search_path 指向一个尚不
        // 存在的 schema，随后 applySchema 的 CREATE TABLE 全部回落到 public，
        // 业务语句又在 search_path 里找不到 → column "project" does not exist。
        syncCall(this.connectionString, `CREATE SCHEMA IF NOT EXISTS ${s}`, [], "run");
        lastErr = null;
        break;
      } catch (e) {
        lastErr = e;
        const msg = String((e as Error)?.message ?? e);
        // 另一个连接刚建好它：这不是失败，目标状态已达成。
        if (/already exists|duplicate key|unique violation/i.test(msg)) {
          lastErr = null;
          break;
        }
        // 短暂让位——并发 DDL 在系统目录上的竞争窗口是毫秒级
        try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50 * (attempt + 1)); } catch { /* ignore */ }
      }
    }
    if (lastErr) throw lastErr;
    // 不在这里 SET：连接串已带好 search_path（见 wireConnectionString）。
    this.schemaReady = true;
  }

  /** SQLite 的 pragma 在 PG 上是连接参数；这里静默接受，不假装生效。 */
  pragma(): unknown[] {
    return [];
  }

  /**
   * 多语句执行（schema 应用走这里）。
   *
   * 两条纪律，都是被实测咬过的：
   *
   * 1. **先显式 SET search_path，再跑 DDL。** 连接串里的 `options=-c search_path=…`
   *    在 pg 驱动下并不保证生效（实测：DDL 全部落进 public，业务语句按
   *    search_path 找不到 → `column "project" does not exist`，core 46/51 红）。
   *    显式 SET 是同一连接上的确定性动作，不依赖驱动是否转发 options。
   * 2. **整体包在一个事务里。** schema 一半成功一半失败是最难查的形态：下次启动
   *    `IF NOT EXISTS` 会跳过已建的部分，缺的那几张永远不会补。
   */
  exec(sql: string): unknown {
    const stmts = splitStatements(sql);
    if (stmts.length === 0) return undefined;
    // **必须**先 ensureSchema：否则下面的 SET search_path 引用一个还不存在的
    // schema，PG 对不存在的 search_path 项是**静默忽略**（不报错），DDL 于是
    // 落进 public，业务语句按 search_path 找不到 → column "project" does not exist
    //（实测 core 46/51 红）。
    this.ensureSchema();
    if (this.schema) {
      // 幂等；schema 本身由 ensureSchema 建好
      syncCall(this.wireConnectionString, `SET search_path TO ${this.schema}, public`, [], "run");
    }
    // `CREATE EXTENSION` 与 `ALTER TABLE ... ADD COLUMN` 的行为不同：前者**不能**
    // 在事务块里跑（PG 会报 "CREATE EXTENSION cannot run inside a transaction block"），
    // 后者可以且应当原子。所以：扩展语句先单独裸发，其余（DDL + 补列）进事务。
    // 早先整批进事务 ⇒ 第一条 CREATE EXTENSION 就让整批回滚 ⇒ 一张表都没建
    //（实测：39 项 `relation "schema_meta" does not exist`）。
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
    try {
      for (const one of rest) {
        const bad = unsupportedInPg(one);
        if (bad) throw new Error(`[pg-sync] 该 SQL 在 Postgres 上无对应物：${bad}\n  SQL: ${one.slice(0, 200)}`);
        syncCall(this.wireConnectionString, rewriteDialect(one), [], "run");
      }
      syncCall(this.wireConnectionString, "COMMIT", [], "run");
    } catch (e) {
      try { syncCall(this.wireConnectionString, "ROLLBACK", [], "run"); } catch { /* already aborted */ }
      throw e;
    }
    return undefined;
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
    if (!nested) syncCall(this.wireConnectionString, "BEGIN", [], "run");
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
