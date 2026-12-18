import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { migrateDataDir, migrationReport } from "../scripts/migrate-to-plugins.js";

test("report counts existing truth through the plugin-compatible StoreRoot", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-migration-"));
  try {
    const root = new StoreRoot(data, "u-test");
    root.writePage("default", "notes", "migration", newPage("note", "migration", "body"));
    root.beginHandoff("default", "runner", {summary: "migration handoff"});
    const report = migrationReport(data);
    assert.equal(report.migratable, true);
    assert.equal(report.totals.handoffs, 1);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("apply migrates and proves counts unchanged", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-migration-apply-"));
  try {
    const root = new StoreRoot(data, "u-test");
    root.writePage("default", "notes", "m", newPage("note", "m", "body"));
    const before = migrationReport(data).totals;
    const out = migrateDataDir(data);
    assert.equal(out.ok, true);
    assert.ok(out.owners!.every((o) => o.unchanged));
    assert.deepEqual(migrationReport(data).totals, before);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("apply refuses while the instance lock is held", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-migration-lock-"));
  try {
    new StoreRoot(data, "u-test");
    writeFileSync(join(data, ".lock"), JSON.stringify({pid: 1, port: 1, at: new Date().toISOString()}));
    const out = migrateDataDir(data);
    assert.equal(out.ok, false);
    assert.equal(out.error, "service_running");
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
