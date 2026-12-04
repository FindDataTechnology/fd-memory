// Client for the storage-stats worker (bounded-memory-storage-growth §1(b)).
// One short-lived worker per refresh; a failure degrades to zeros rather than
// failing the health probe.

import { Worker } from "node:worker_threads";

export interface StorageScale {
  db_bytes: number;
  fts_bytes: number;
  pages_by_type: Array<{ type: string; count: number }>;
}

export function readStorageScale(dbPath: string): Promise<StorageScale> {
  return new Promise((resolve) => {
    const empty: StorageScale = { db_bytes: 0, fts_bytes: 0, pages_by_type: [] };
    let settled = false;
    const worker = new Worker(new URL("./worker/db-stats.js", import.meta.url), { workerData: { dbPath }, execArgv: [] });
    const finish = (v: StorageScale) => {
      if (settled) return;
      settled = true;
      void worker.terminate();
      resolve(v);
    };
    worker.once("message", (m: StorageScale & { ok?: boolean }) => {
      finish(m?.ok ? { db_bytes: m.db_bytes ?? 0, fts_bytes: m.fts_bytes ?? 0, pages_by_type: m.pages_by_type ?? [] } : empty);
    });
    worker.once("error", () => finish(empty));
    worker.once("exit", (code) => { if (code !== 0) finish(empty); });
  });
}
