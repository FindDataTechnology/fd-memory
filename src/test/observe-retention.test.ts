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

test("cursor gate: with no distill advance, nothing is evictable", () => {
  const { root } = setup("a");
  const plan = planProjectRetention(root, "default", cfg());
  assert.equal(plan.observation_pages, 5);
  assert.equal(plan.candidates.length, 0, "no cursor => no eviction");
  assert.equal(plan.blocked_by_cursor, 5, "everything is blocked by the cursor gate");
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
