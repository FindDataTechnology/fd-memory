// Single-writer guard (bounded-memory-storage-growth, 2026-12-04).
//
// The 2026-12-04 incident caught two processes (launchd 49376 + a manual 49375)
// writing the same SQLite files. SQLite tolerates it, but the repeated
// contention and double FTS merges make stalls worse and multiplication of the
// write volume is exactly what the growth bound exists to prevent. One data
// directory must have one writer.
//
// O_EXCL is the primitive: the kernel guarantees only the first creator of
// `<dataDir>/.lock` wins. A second live instance is refused with the holder's
// PID/port; a stale lock (holder PID no longer alive) is taken over.

import { openSync, writeSync, closeSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";

export interface LockHolder {
  pid: number;
  port: number | null;
  at: string;
}

export interface InstanceLock {
  path: string;
  pid: number;
  release: () => void;
}

function readHolder(path: string): LockHolder | null {
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Partial<LockHolder>;
    return typeof raw.pid === "number" ? { pid: raw.pid, port: raw.port ?? null, at: String(raw.at ?? "") } : null;
  } catch {
    return null;
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM means the PID exists but belongs to another user — still alive.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Acquire the single-writer lock for `dataDir`. Throws when a live instance
 * already holds it; the thrown error carries `.existing = {pid, port}` so the
 * caller can print who owns the directory.
 */
export function acquireInstanceLock(dataDir: string, port?: number): InstanceLock {
  const path = join(dataDir, ".lock");
  const payload = JSON.stringify({ pid: process.pid, port: port ?? null, at: new Date().toISOString() });
  // Two attempts: the first may lose to a stale lock, which we clear and retry.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(path, "wx");
      writeSync(fd, payload);
      closeSync(fd);
      return { path, pid: process.pid, release: () => { try { unlinkSync(path); } catch { /* already gone */ } } };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const held = readHolder(path);
      if (held && held.pid !== process.pid && processAlive(held.pid)) {
        const err = new Error(
          `another yongyi instance is already serving ${dataDir} (pid ${held.pid}${held.port ? `, port ${held.port}` : ""}); ` +
          `one data dir allows exactly one writer — stop the other instance or use a different FD_MEMORY_DATA`,
        ) as Error & { existing?: LockHolder };
        err.existing = held;
        throw err;
      }
      // Stale lock (holder is gone, or it is our own PID from a previous crash
      // recycled): clear it and retry once.
      try { unlinkSync(path); } catch { /* raced with another clearer */ }
    }
  }
  throw new Error(`could not acquire instance lock at ${path}`);
}
