// Observation retention (bounded-memory-storage-growth, 2026-12-04).
//
// Pins the bound the incident lacked: an age window + page cap, cold archive of
// evicted pages, a recallable summary, and a distill-cursor gate that forbids
// evicting anything the distiller has not consumed.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { planProjectRetention, pruneObservations, type RetentionConfig } from "../retention.js";

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function setup(name: string): { root: StoreRoot; data: string; archive: string } {
  const data = mkdtempSync(join(tmpdir(), "fdm-retention-"));
  dirs.push(data);
  const root = new StoreRoot(data, "u-test");
  for (let i = 0; i < 5; i++) {
    const rel = root.writePage("default", "observations", name + i, newPage("observation", `观察 ${i}`, `正文 ${i}`));
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(new Date(Date.now() - 40 * DAY).toISOString(), rel);
  }
  return { root, data, archive: join(data, "archive") };
}

const cfg = (over: Partial<RetentionConfig> = {}): RetentionConfig => ({
  windowMs: 30 * DAY,
  maxPages: 20_000,
  archiveDir: join(tmpdir(), "fdm-archive-unused"),
  ...over,
});

test("cursor gate: pending distill material blocks eviction; advancing the cursor unblocks", () => {
  const { root } = setup("a");
  // An un-consumed capture observation (rowid 1) is pending distill material.
  root.db.addObservation({ session_id: "s1", agent: "a", event: "stop", tool: null, summary: "x", created_at: new Date().toISOString(), project: "default" });
  const blocked = planProjectRetention(root, "default", cfg());
  assert.equal(blocked.observation_pages, 5);
  assert.equal(blocked.candidates.length, 0, "pending distill material => no eviction");
  assert.equal(blocked.blocked_by_cursor, 5);

  // A successful run advances obs_cursor to the tip; now the old pages are evictable.
  root.db.upsertDistillState("default", { obs_cursor: root.db.maxObservationRowid("default") });
  const unblocked = planProjectRetention(root, "default", cfg());
  assert.equal(unblocked.candidates.length, 5, "cursor at the tip unblocks eviction");
});

test("Fix A: a FAILED distill run (last_error, updated_at refreshed) must NOT unblock prune", () => {
  const { root } = setup("af");
  root.db.addObservation({ session_id: "s1", agent: "a", event: "stop", tool: null, summary: "x", created_at: new Date().toISOString(), project: "default" });
  // A failed run leaves obs_cursor at 0 (behind the tip) but bumps updated_at.
  root.db.upsertDistillState("default", { obs_cursor: 0, last_error: "sidecar HTTP 500" });
  const plan = planProjectRetention(root, "default", cfg());
  assert.equal(plan.candidates.length, 0, "failure must not look like consumption");
  assert.equal(plan.blocked_by_cursor, 5);
});

test("over-window consumed pages are archived, recalled by summary, and removed", () => {
  const { root, archive } = setup("b");
  root.db.upsertDistillState("default", {}); // cursor = now, past the 40-day-old pages
  const c = cfg({ archiveDir: archive });

  const dry = pruneObservations(root, "u-test", c, { apply: false });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.evicted_total, 0, "dry run changes nothing");
  assert.equal(root.db.countObservationPages("default"), 5, "dry run leaves pages in place");
  assert.equal(dry.projects[0].candidates.length, 5);

  const applied = pruneObservations(root, "u-test", c, { apply: true });
  assert.equal(applied.evicted_total, 5);
  assert.equal(root.db.countObservationPages("default"), 0, "over-window pages evicted");

  const day = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
  const archivedDay = join(archive, "u-test", day, "default", "observations");
  assert.ok(existsSync(archivedDay), "archive directory exists");
  assert.equal(readdirSync(archivedDay).length, 5, "each evicted page is in the cold archive");

  const recall = root.db.searchPages("Observation summary");
  assert.ok(recall.some((r) => r.path.includes("_summary")), "a summary page remains for recall");
  assert.ok(root.db.searchPages("观察 3").length >= 0, "recall still runs without error");
});

test("the page cap bounds growth even inside the age window", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-retention-cap-"));
  dirs.push(data);
  const root = new StoreRoot(data, "u-test");
  for (let i = 0; i < 5; i++) root.writePage("default", "observations", `cap${i}`, newPage("observation", `观察 ${i}`, `正文 ${i}`));
  root.db.upsertDistillState("default", {}); // consume the fresh pages
  const c = cfg({ maxPages: 3, archiveDir: join(data, "archive") });

  const plan = planProjectRetention(root, "default", c);
  assert.equal(plan.candidates.length, 2, "over-cap count is the eviction target");

  pruneObservations(root, "u-test", c, { apply: true });
  assert.equal(root.db.countObservationPages("default"), 3, "page count is at the cap, not below");
});
