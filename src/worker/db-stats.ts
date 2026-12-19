// Storage scale stats worker (bounded-memory-storage-growth §1(b), 2026-12-04).
//
// `/healthz` must not run a full-database `dbstat` SUM / GROUP BY on the request
// path: on the incident's 478MB root that alone can exceed the 50ms budget. The
// service refreshes a cached snapshot by spawning this worker on a timer, so the
// expensive read happens off the event loop entirely and healthz is O(1).
//
// PG 版（2026-12-19）：SQLite 时这里 statSync 文件 + dbstat 查 pages_fts；现在
// 直接连 PG，按 schema 汇总：
//   · db_bytes  = schema 内全部 relation 的 pg_total_relation_size 之和
//                 （含索引/TOAST——与 SQLite 文件大小同口径：整 root 的占用）
//   · fts_bytes = 检索用的两个 pg_trgm GIN 索引（pages_title_trgm/body）大小
//   · pages_by_type = 该 schema pages 表的类型计数（原样给 healthz）

import { parentPort, workerData } from "node:worker_threads";
import { Client } from "pg";

const { connectionString, schema } = (workerData ?? {}) as { connectionString?: string; schema?: string };

async function run(): Promise<void> {
  if (!connectionString || !schema) throw new Error("db-stats worker needs connectionString + schema");
  const client = new Client({ connectionString });
  await client.connect();
  try {
    const dbRes = await client.query(
      `SELECT COALESCE(SUM(pg_total_relation_size(cl.oid)), 0) AS b
         FROM pg_class cl JOIN pg_namespace n ON n.oid = cl.relnamespace
        WHERE n.nspname = $1 AND cl.relkind IN ('r','p','m')`,
      [schema],
    );
    const ftsRes = await client.query(
      `SELECT COALESCE(SUM(pg_total_relation_size(idx.oid)), 0) AS b
         FROM pg_class idx JOIN pg_namespace n ON n.oid = idx.relnamespace
        WHERE n.nspname = $1 AND idx.relname IN ('pages_title_trgm','pages_body_trgm')`,
      [schema],
    );
    // schema 名来自 safeSchemaName（[a-z0-9_]），这里仍用双引号包起来
    const safe = schema.replace(/"/g, "");
    const byType = await client.query(
      `SELECT COALESCE(type,'note') AS type, COUNT(*)::int AS count FROM "${safe}".pages GROUP BY COALESCE(type,'note')`,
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
