// Storage scale stats worker (bounded-memory-storage-growth §1(b), 2026-12-04).
//
// `/healthz` must not run a full-database `dbstat` SUM / GROUP BY on the request
// path: on the incident's 478MB root that alone can exceed the 50ms budget. The
// service refreshes a cached snapshot by spawning this worker on a timer, so the
// expensive read happens off the event loop entirely and healthz is O(1).
//
// PG 共享表版（2026-12-22）：所有 root 共用唯一的 memory schema：
//   · db_bytes  = memory schema 内全部 relation 的 pg_total_relation_size 之和
//                 （整库共享占用；每个 root 读到同一个值，服务层取 max 而不是相加）
//   · fts_bytes = 检索用的两个 pg_trgm GIN 索引（pages_title_trgm/body）大小
//   · pages_by_type = 该 root_key 的 pages 类型计数（WHERE root_key = ANY($1::text[])）

import { parentPort, workerData } from "node:worker_threads";
import { Client } from "pg";
import { PG_SHARED_SCHEMA } from "../pg-sync.js";

const { connectionString, rootKey, rootKeys } = (workerData ?? {}) as {
  connectionString?: string;
  rootKey?: string;
  rootKeys?: string[];
};
const keys = Array.isArray(rootKeys) ? rootKeys : rootKey ? [rootKey] : [];

async function run(): Promise<void> {
  if (!connectionString || keys.length === 0) throw new Error("db-stats worker needs connectionString + rootKey(s)");
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const dbRes = await client.query(
      `SELECT COALESCE(SUM(pg_total_relation_size(cl.oid)), 0) AS b
         FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE n.nspname = $1 AND cl.relkind IN ('r','p','m')`,
      [PG_SHARED_SCHEMA],
    );
    const ftsRes = await client.query(
      `SELECT COALESCE(SUM(pg_total_relation_size(idx.oid)), 0) AS b
         FROM pg_class idx JOIN pg_namespace n ON n.oid = idx.relnamespace
        WHERE n.nspname = $1 AND idx.relname IN ('pages_title_trgm','pages_body_trgm')`,
      [PG_SHARED_SCHEMA],
    );
    // schema 名是代码常量 [a-z_]，root_key 走参数绑定。
    const byType = await client.query(
      `SELECT COALESCE(type,'note') AS type, COUNT(*)::int AS count
         FROM ${PG_SHARED_SCHEMA}.pages WHERE root_key = ANY($1::text[])
        GROUP BY COALESCE(type,'note')`,
      [keys],
    );
    parentPort?.postMessage({
      ok: true,
      db_bytes: Number(dbRes.rows[0]?.b ?? 0),
      fts_bytes: Number(ftsRes.rows[0]?.b ?? 0),
      pages_by_type: byType.rows,
    });
  } finally {
    await client.end();
  }
}

run().catch((e) => {
  parentPort?.postMessage({ ok: false, error: String((e as Error)?.message ?? e) });
});