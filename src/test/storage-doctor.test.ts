// Storage doctor (bounded-memory-storage-growth, 2026-12-04).
//
// The doctor must pass on a healthy root and name each broken invariant with a
// non-zero verdict.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { runStorageDoctor } from "../storage-doctor.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function data(): string {
  const d = mkdtempSync(join(tmpdir(), "fdm-doctor-"));
  dirs.push(d);
  return d;
}

test("healthy root: doctor exits ok", () => {
  const d = data();
  const root = new StoreRoot(d, "u-doc");
  root.writePage("default", "notes", "a", newPage("note", "标题", "正文"));
  const rep = runStorageDoctor(d, { rootKeys: ["u-doc"] });
  assert.equal(rep.ok, true, JSON.stringify(rep.violations));
  assert.equal(rep.roots[0].fts_aligned, true);
  assert.equal(rep.violations.length, 0);
});

test("rowid misalignment is a violation", () => {
  const d = data();
  const root = new StoreRoot(d, "u-doc");
  root.writePage("default", "notes", "a", newPage("note", "甲", "正文甲"));
  // Insert a pages row with no matching FTS row (the shape a bad rebuild leaves).
  root.db.db.exec(
    "INSERT INTO pages(path, project, type, title, body, updated_at, sources, supersedes) " +
    "VALUES('default/notes/b.md','default','note','乙','正文乙','2026-01-01T00:00:00.000Z','[]','[]')",
  );
  const rep = runStorageDoctor(d, { rootKeys: ["u-doc"] });
  assert.equal(rep.ok, false);
  assert.ok(rep.violations.some((v) => v.check.startsWith("fts_rowid:")), JSON.stringify(rep.violations));
});

test("unarchived over-window observations are a violation", () => {
  const d = data();
  const root = new StoreRoot(d, "u-doc");
  const rel = root.writePage("default", "observations", "o1", newPage("observation", "旧观察", "正文"));
  root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(new Date(Date.now() - 90 * 86_400_000).toISOString(), rel);
  root.db.upsertDistillState("default", {});
  const rep = runStorageDoctor(d, { rootKeys: ["u-doc"] });
  assert.equal(rep.ok, false);
  assert.ok(rep.violations.some((v) => v.check.startsWith("retention:")), JSON.stringify(rep.violations));
});

test("size threshold breach is a violation", () => {
  const d = data();
  const root = new StoreRoot(d, "u-doc");
  root.writePage("default", "notes", "a", newPage("note", "标题", "正文"));
  const rep = runStorageDoctor(d, { rootKeys: ["u-doc"], env: { ...process.env, FD_MEMORY_MAX_DB_BYTES: "1" } });
  assert.equal(rep.ok, false);
  assert.ok(rep.violations.some((v) => v.check.startsWith("db_bytes:")), JSON.stringify(rep.violations));
});
