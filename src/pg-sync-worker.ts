/**
 * pg-sync 的 worker 端：持有真 PG 连接，跑主线程发来的每条 SQL，把结果写回
 * 共享缓冲区。主线程用 Atomics.wait 阻塞等它——所以对调用方是同步的。
 *
 * 为什么 result 走 JSON 而不是二进制：这里传的是「行」，不是「大块字节」；
 * JSON 让主线程不必知道列类型，且与 paas 版的协议同形。32MB 上限由父侧检查。
 */
import { parentPort, workerData } from "node:worker_threads";
import { Client } from "pg";

const CTRL_REQ = 0;
const CTRL_LEN = 1;
const CTRL_ID = 2;
const CTRL_IDLE = 0;
const CTRL_SEND = 1;
const CTRL_DONE = 2;
const BUF_OFF = 4 * Int32Array.BYTES_PER_ELEMENT;
const HALF = 32 << 20;

const { sab, connectionString } = workerData as { sab: SharedArrayBuffer; connectionString: string };
const ctrl = new Int32Array(sab, 0, 4);
const reqBuf = Buffer.from(sab, BUF_OFF, HALF);
const respBuf = Buffer.from(sab, BUF_OFF + HALF, HALF);
const DEC = new TextDecoder();
const ENC = new TextEncoder();

let client: Client | null = null;
let lastId = 0;

async function connect(): Promise<Client> {
  if (client) return client;
  const c = new Client({ connectionString });
  await c.connect();
  client = c;
  return c;
}

function writeResp(payload: unknown): void {
  const bytes = ENC.encode(JSON.stringify(payload));
  const n = Math.min(bytes.length, respBuf.length);
  respBuf.set(bytes.subarray(0, n));
  ctrl[CTRL_LEN] = n;
  Atomics.store(ctrl, CTRL_REQ, CTRL_DONE);
  Atomics.notify(ctrl, CTRL_REQ);
}

/** INSERT/UPDATE/DELETE 拿 changes + lastInsertRowid（等价 SQLite 的 run 返回）。 */
function runShape(res: { rowCount: number | null; rows: Record<string, unknown>[] }): { changes: number; lastInsertRowid: number } {
  const row = res.rows[0] ?? {};
  const id = row.rowid ?? row.id ?? 0;
  return { changes: res.rowCount ?? 0, lastInsertRowid: Number(id) || 0 };
}

async function handle(sql: string, params: unknown[], mode: "get" | "all" | "run"): Promise<unknown> {
  const c = await connect();
  if (mode === "run") {
    // 需要 lastInsertRowid 时，调用方 SQL 会自带 RETURNING；没有就返回 changes 即可。
    const res = await c.query(sql, params as never[]);
    return runShape({ rowCount: res.rowCount, rows: res.rows as Record<string, unknown>[] });
  }
  const res = await c.query(sql, params as never[]);
  return res.rows;
}

// 主循环：worker 线程**可以**阻塞（只有主线程不能），所以用 Atomics.wait 等信号，
// 而不是 setImmediate 轮询——轮询会在 120s 等待里烧满一个核，且引入毫秒级延迟。
async function loop(): Promise<void> {
  for (;;) {
    // 等到主线程把 CTRL_REQ 置成 SEND
    while (Atomics.load(ctrl, CTRL_REQ) !== CTRL_SEND) {
      Atomics.wait(ctrl, CTRL_REQ, Atomics.load(ctrl, CTRL_REQ), 1000);
    }
    const id = Atomics.load(ctrl, CTRL_ID);
    if (id === lastId) {
      await new Promise((r) => setImmediate(r));
      continue;
    }
    lastId = id;
    const len = ctrl[CTRL_LEN];
    const req = JSON.parse(DEC.decode(new Uint8Array(reqBuf.buffer, reqBuf.byteOffset, len))) as {
      sql: string;
      params: unknown[];
      mode: "get" | "all" | "run";
    };
    try {
      const value = await handle(req.sql, req.params, req.mode);
      writeResp({ ok: true, value });
    } catch (e) {
      writeResp({ ok: false, error: String((e as Error)?.message ?? e) });
    }
  }
}
void loop();
