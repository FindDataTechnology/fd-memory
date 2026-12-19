// Single-writer guard (bounded-memory-storage-growth, 2026-12-04).
//
// The incident had two processes on one data dir. The lock must refuse a second
// live holder and take over a stale one.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireInstanceLock } from "../instance-lock.js";

test("acquire/release round-trip succeeds", () => {
  const dir = mkdtempSync(join(tmpdir(), "fdm-lock-"));
  try {
    const lock = acquireInstanceLock(dir, 49375);
    lock.release();
    const again = acquireInstanceLock(dir, 49375);
    again.release();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a lock held by another live process is refused with its pid", () => {
  const dir = mkdtempSync(join(tmpdir(), "fdm-lock-"));
  try {
    // PID 1 is init/launchd — always alive; use it as the "other instance".
    writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: 1, port: 49375, at: new Date().toISOString() }));
    assert.throws(
      () => acquireInstanceLock(dir, 49376),
      (e: Error & { existing?: { pid: number; port: number | null } }) => {
        assert.match(e.message, /already serving/);
        assert.equal(e.existing?.pid, 1);
        assert.equal(e.existing?.port, 49375);
        return true;
      },
    );
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a stale lock (dead pid) is taken over", () => {
  const dir = mkdtempSync(join(tmpdir(), "fdm-lock-"));
  try {
    writeFileSync(join(dir, ".lock"), JSON.stringify({ pid: 2_147_000_000, port: null, at: new Date().toISOString() }));
    const lock = acquireInstanceLock(dir);
    lock.release();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
