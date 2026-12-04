// Single-writer guard (bounded-memory-storage-growth, 2026-12-04).
//
// The 2026-12-04 incident caught two processes (launchd 49376 + a manual 49375)
// writing the same SQLite files. One data directory must have one writer.
//
// Fix C (2026-12-04): the lock is created ATOMICALLY by writing the full payload
// to a per-process temp file and `link()`-ing it into place. `open(O_EXCL)` +
// `write` left a window where the lock file existed but was empty; a competing
// starter then read an unparseable file, called it stale, unlinked it, and both
// processes proceeded. With link(2) the lock file appears fully formed or not at
// all. An unreadable `path` is treated as HELD (refuse), never as stale.

import { writeFileSync, linkSync, readFileSync, unlinkSync } from "node:fs";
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

// Create `path` atomically from a fully-written temp file. Returns false when
// the path already exists.
function linkAtomically(path: string, payload: string): boolean {
  const tmp = `${path}.tmp.${process.pid}.${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, payload);
  try {
    linkSync(tmp, path);
    return true;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw e;
  } finally {
    try { unlinkSync(tmp); } catch { /* temp cleanup is best-effort */ }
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
  for (let attempt = 0; attempt < 3; attempt++) {
    if (linkAtomically(path, payload)) {
      return { path, pid: process.pid, release: () => { try { unlinkSync(path); } catch { /* already gone */ } } };
    }
    const held = readHolder(path);
    if (!held) {
      // Unreadable but present: refuse rather than risk a double writer. A
      // genuinely corrupt lock is cleared manually, never auto-unlinked while a
      // race is possible.
      throw new Error(
        `lock file ${path} exists but is unreadable; if no instance is running, remove it and retry`,
      );
    }
    if (held.pid !== process.pid && processAlive(held.pid)) {
      const err = new Error(
        `another yongyi instance is already serving ${dataDir} (pid ${held.pid}${held.port ? `, port ${held.port}` : ""}); ` +
        `one data dir allows exactly one writer — stop the other instance or use a different FD_MEMORY_DATA`,
      ) as Error & { existing?: LockHolder };
      err.existing = held;
      throw err;
    }
    // Holder is not a live other process (dead pid, or our own recycled PID):
    // safe to clear and retry. A live other process was refused above.
    try { unlinkSync(path); } catch { /* raced with another clearer */ }
  }
  throw new Error(`could not acquire instance lock at ${path}`);
}
