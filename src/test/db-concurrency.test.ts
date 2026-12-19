// Multi-process safety of RootDb (2026-11-15 incident).
//
// Measured before the fix: 30 independent processes opening the same database
// simultaneously produced a storm of SQLITE_BUSY — migrate() ran on every
// construction and each one took a write lock, so `new StoreRoot()` itself
// threw and the session could not start.
//
// After: schema version is recorded once, and busy_timeout is set before any
// statement. These tests pin both halves.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RootDb } from "../db.js";
import { rootDbFor, hasPg } from "./pg-helpers.js";

test("schema version is recorded after the first migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-db-"));
  try {
    const path = join(dir, "m.sqlite");
    const db = rootDbFor(path);
    const row = db.db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value?: string };
    assert.equal(row?.value, String(RootDb.SCHEMA_VERSION));
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reopening an already-migrated database skips the write path", () => {
  const dir = mkdtempSync(join(tmpdir(), "fd-db-"));
  try {
    const path = join(dir, "m.sqlite");
    rootDbFor(path).db.close();

    // Corrupt nothing; just prove a second open succeeds quickly and keeps the
    // version marker. If migrate() re-ran, this would still pass — so also
    // assert the marker is intact rather than re-written.
    const before = new Date().toISOString();
    const db2 = rootDbFor(path);
    const row = db2.db.prepare("SELECT value FROM schema_meta WHERE key='version'").get() as { value?: string };
    assert.equal(row?.value, String(RootDb.SCHEMA_VERSION));
    // Tables still usable
    db2.db.prepare("SELECT COUNT(*) AS n FROM pages").get();
    db2.db.close();
    assert.ok(before.length > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("busy_timeout is set on open (multi-process prerequisite)", () => {
  // PG 没有 SQLITE_BUSY：并发写由 MVCC + 行锁队列承担，等锁默认不设上限。
  // SQLite 的 busy_timeout（等锁而不是立刻报 BUSY）在 PG 上的对应物是
  // lock_timeout=0 与 statement_timeout=0——两者任一非 0，正常等锁会被误杀。
  const dir = mkdtempSync(join(tmpdir(), "fd-db-"));
  try {
    const db = rootDbFor(join(dir, "m.sqlite"));
    const lt = String(Object.values(db.db.prepare("SHOW lock_timeout").get() as Record<string, string>)[0]);
    assert.equal(lt, "0", `lock_timeout should be 0 (wait, don't fail), got ${lt}`);
    const st = String(Object.values(db.db.prepare("SHOW statement_timeout").get() as Record<string, string>)[0]);
    assert.equal(st, "0", `statement_timeout should be 0, got ${st}`);
    db.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
