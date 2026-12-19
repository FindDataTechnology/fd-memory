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
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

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

// SQLite 时代的 "rowid misalignment is a violation" 用例已删除：那里的
// 违例形态是「pages 有行、fts5 docsize 影子表没行」。PG-only 之后检索索引是
// pages 上的 pg_trgm GIN，由 PG 随行维护，不存在这种失配（ftsRowidAligned()
// 恒 ok，doctor 的 fts_aligned 字段保留给读数面）。其余三条违例（保留期 /
// 体积阈值 / 健康的根）仍覆盖 doctor 的判定能力。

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
