// M2 single-truth defect tests (2026-12-31).
//
// Blueprint: memory-knowledge-fabric
//   us-mkf-single-truth.A1  two observation chains' counts are machine-asserted
//   us-mkf-single-truth.A2  deleting the derived chain and rebuilding restores
//                           identical read results
//
// Measured defect: `memory.observations` had 6 rows (latest 2026-12-30, all
// from a probe) while `/observe` wrote 239 observation pages on 2026-12-31.
// Two live chains, no count relation, no rebuild path from the real truth.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  landObserveEvent, flushObserve, __resetObserveCoalesce,
  rebuildDerivedObservations,
} from "../observe.js";
import { StoreRoot } from "../store.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");

function freshRoot() {
  PG();
  __resetObserveCoalesce();
  const home = mkdtempSync(join(tmpdir(), "fd-single-truth-"));
  const root = new StoreRoot(home, `u-single-truth-${Math.random().toString(36).slice(2)}`);
  root.ensureProject("default");
  return { home, root };
}

test("every landed observation page has exactly one derived row with a source_page pointer", () => {
  // A1: the two chains' counts are equal by construction, and each derived row
  // names its canonical wiki page — no third independent count.
  const { home, root } = freshRoot();
  try {
    for (let i = 0; i < 4; i++) {
      landObserveEvent(root, "default", {
        type: "turn_outcome",
        idempotencyKey: `st-${i}-${Math.random().toString(36).slice(2)}`,
        title: `stop · sess-${i}`,
        body: `session ${i}`,
        harness: "claude-code",
        sessionId: `sess-${i}`,
      });
    }
    flushObserve();
    const pages = root.db.recentPages(100, ["default"]).filter((p) => p.type === "observation");
    assert.equal(pages.length, 4);
    assert.equal(root.db.derivedObservationCount(), 4, "derived count must equal observation page count");
    const rows = root.db.recentObservations(100, ["default"]);
    assert.equal(rows.length, 4);
    for (const r of rows) {
      assert.ok(r.source_page, "each derived row must carry its source page pointer");
      assert.ok(pages.some((p) => p.path === r.source_page), "the pointer must resolve to a real page");
    }
  } finally {
    __resetObserveCoalesce();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("deleting the derived chain and rebuilding restores identical observation reads", () => {
  // A2: deleting the derived projection must not lose anything, because the
  // wiki page is the single truth.
  const { home, root } = freshRoot();
  try {
    for (let i = 0; i < 3; i++) {
      landObserveEvent(root, "default", {
        type: "turn_outcome",
        idempotencyKey: `rb-${i}-${Math.random().toString(36).slice(2)}`,
        title: `stop · rb-${i}`,
        body: `session rb-${i}`,
        harness: "claude-code",
        sessionId: `rb-sess-${i}`,
      });
    }
    flushObserve();
    const before = root.db.recentObservations(100, ["default"])
      .map((r) => [r.session_id, r.event, r.summary, r.source_page])
      .sort();
    assert.equal(before.length, 3);

    const deleted = root.db.clearDerivedObservations();
    assert.equal(deleted, 3);
    assert.equal(root.db.recentObservations(100, ["default"]).length, 0);

    const rebuilt = rebuildDerivedObservations(root);
    assert.equal(rebuilt.rows, 3);
    const after = root.db.recentObservations(100, ["default"])
      .map((r) => [r.session_id, r.event, r.summary, r.source_page])
      .sort();
    assert.deepEqual(after, before, "retrieval over the derived chain must be byte-identical after rebuild");
  } finally {
    __resetObserveCoalesce();
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
