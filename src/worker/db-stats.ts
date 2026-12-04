// Storage scale stats worker (bounded-memory-storage-growth §1(b), 2026-12-04).
//
// `/healthz` must not run a full-database `dbstat` SUM / GROUP BY on the request
// path: on the incident's 478MB root that alone can exceed the 50ms budget. The
// service refreshes a cached snapshot by spawning this worker on a timer, so the
// expensive read happens off the event loop entirely and healthz is O(1).

import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";
import { statSync } from "node:fs";

const dbPath = String((workerData as { dbPath?: unknown })?.dbPath ?? "");

try {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  let dbBytes = 0;
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try { dbBytes += statSync(p).size; } catch { /* absent WAL is normal */ }
  }
  let ftsBytes = 0;
  try {
    ftsBytes = Number((db.prepare("SELECT COALESCE(SUM(pgsize),0) AS b FROM dbstat WHERE name LIKE 'pages_fts%'").get() as { b: number }).b) || 0;
  } catch { /* dbstat unavailable */ }
  const pagesByType = db
    .prepare("SELECT COALESCE(type,'note') AS type, COUNT(*) AS count FROM pages GROUP BY COALESCE(type,'note')")
    .all() as Array<{ type: string; count: number }>;
  db.close();
  parentPort?.postMessage({ ok: true, db_bytes: dbBytes, fts_bytes: ftsBytes, pages_by_type: pagesByType });
} catch (e) {
  parentPort?.postMessage({ ok: false, error: String((e as Error)?.message ?? e) });
}
