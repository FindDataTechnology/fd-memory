// Client for the storage-stats worker (bounded-memory-storage-growth §1(b)).
// One short-lived worker per refresh; a failure degrades to zeros rather than
// failing the health probe.
//
// PG-only（2026-12-19）：原来的参数是 SQLite 的文件路径（worker 里 statSync
// 文件大小 + dbstat 查 pages_fts 页数）。现在给的是 (连接串, rootKey)：worker
// 连 PG 汇总共享 schema memory 的 relation 大小，并按 root_key 统计该 root 的
// pages 类型计数（共享表改造后 db_bytes 是整 schema 大小，不再按 root 切分）。
// 不改的话 /healthz 在 PG-only 下永远返回 db_bytes=0 / pages_by_type=[]——
// 实测重启后的线上就是这三项全空。

import { Worker } from "node:worker_threads";

export interface StorageScale {
  db_bytes: number;
  fts_bytes: number;
  pages_by_type: Array<{ type: string; count: number }>;
}

export function readStorageScale(connectionString: string, rootKeys: string | string[]): Promise<StorageScale> {
  const keys = Array.isArray(rootKeys) ? rootKeys : [rootKeys];
  return new Promise((resolve) => {
    const empty: StorageScale = { db_bytes: 0, fts_bytes: 0, pages_by_type: [] };
    let settled = false;
    const worker = new Worker(new URL("./worker/db-stats.js", import.meta.url), {
      workerData: { connectionString, rootKeys: keys },
      execArgv: [],
    });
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
