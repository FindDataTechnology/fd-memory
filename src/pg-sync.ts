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

let globalWorker: Worker | null = null;
let globalSab: SharedArrayBuffer | null = null;
let globalUrl: string | null = null;
let reqSeq = 0;
/** 进程内累计的同步往返次数（测试判据用；生产是零成本的一个自增）。 */
let roundTrips = 0;
export function __pgRoundTrips(): number { return roundTrips; }
export function __resetPgRoundTrips(): void { roundTrips = 0; }
const DEC = new TextDecoder();
const ENC = new TextEncoder();

function bridge(connectionString: string): { worker: Worker; sab: SharedArrayBuffer } {
  if (globalWorker && globalUrl === connectionString) return { worker: globalWorker, sab: globalSab! };
  if (globalWorker) {
    void globalWorker.terminate();
    globalWorker = null;
    globalSab = null;
  }
  const sab = new SharedArrayBuffer(BUF_OFF + HALF * 2);
  const worker = new Worker(path.join(HERE, "pg-sync-worker.js"), {
    workerData: { sab, connectionString },
    execArgv: [],
  });
  worker.on("error", (e) => console.error("[pg-sync] worker error:", (e as Error).message));
  worker.unref();
  globalWorker = worker;
  globalSab = sab;
  globalUrl = connectionString;
  return { worker, sab };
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
      if (globalWorker) {
        void globalWorker.terminate();
        globalWorker = null;
        globalSab = null;
        globalUrl = null;
      }
      throw new Error("pg-sync timeout 120s");
    }
  }
  if (Atomics.load(ctrl, CTRL_REQ) !== CTRL_DONE) throw new Error("pg-sync bad state");
  const len = ctrl[CTRL_LEN];
  if (len > respBuf.length) throw new Error(`pg-sync response too large: ${len}`);
  let resp: { ok: boolean; value?: unknown; error?: string };
  try {
    resp = JSON.parse(DEC.decode(new Uint8Array(respBuf.buffer, respBuf.byteOffset, len)));
  } finally {
    Atomics.store(ctrl, CTRL_REQ, CTRL_IDLE);
    Atomics.notify(ctrl, CTRL_REQ);
  }
  if (!resp.ok) throw new Error(resp.error ?? "pg-sync failed");
  return resp.value;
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
  constructor(readonly connectionString: string, readonly schema: string | null = null) {}

  private schemaReady = false;

  /** 建 schema（幂等）并把 search_path 钉到它——每个连接必须做一次。 */
  private ensureSchema(): void {
    if (this.schemaReady || !this.schema) return;
    const s = this.schema;
    // 标识符不能参数化，只能拼接；safeSchemaName 已把非法字符换成下划线。
    syncCall(this.connectionString, `CREATE SCHEMA IF NOT EXISTS ${s}`, [], "run");
    syncCall(this.connectionString, `SET search_path TO ${s}, public`, [], "run");
    this.schemaReady = true;
  }

  /** SQLite 的 pragma 在 PG 上是连接参数；这里静默接受，不假装生效。 */
  pragma(): unknown[] {
    return [];
  }

  exec(sql: string): unknown {
    // exec 可含多条语句；逐条发，任何一条失败即整体失败。
    //
    // 先剥注释再按 `;` 拆：schema 文件里的说明文字包含 `fts5`、`PRAGMA` 这类
    // 词（它们正是在解释「为什么 PG 上没有对应物」），按 `;` 拆会把注释块当成
    // 一条语句发出去，于是「不支持的构造」检查在注释上误报——实测第一次跑套件
    // 就是这么红的。
    for (const one of splitStatements(sql)) {
      this.prepare(one).run();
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
    if (!nested) syncCall(this.connectionString, "BEGIN", [], "run");
    this.depth += 1;
    try {
      const result = fn(...args);
      this.depth -= 1;
      if (!nested) syncCall(this.connectionString, "COMMIT", [], "run");
      return result;
    } catch (e) {
      this.depth -= 1;
      if (!nested) syncCall(this.connectionString, "ROLLBACK", [], "run");
      throw e;
    }
  }
}

class PgStatement {
  constructor(private readonly db: PgClient, private readonly sql: string) {}

  get(...params: unknown[]): Record<string, unknown> | undefined {
    const rows = syncCall(this.db.connectionString, this.sql, params, "get") as Record<string, unknown>[];
    return rows[0];
  }

  all(...params: unknown[]): Record<string, unknown>[] {
    return syncCall(this.db.connectionString, this.sql, params, "all") as Record<string, unknown>[];
  }

  run(...params: unknown[]): { changes: number; lastInsertRowid: number } {
    return syncCall(this.db.connectionString, this.sql, params, "run") as { changes: number; lastInsertRowid: number };
  }
}
