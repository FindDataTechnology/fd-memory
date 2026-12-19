// Observation coalescing (bounded-memory-storage-growth, 2026-12-04).
//
// One tool call per page was the first-order source of unbounded growth. Within
// the coalescing window, events of the same (root, project, type) land on one
// page; the idempotency claim still points every key at the page it reached.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { landObserveEvent, __resetObserveCoalesce, flushObserve, type NormalizedObserveEvent } from "../observe.js";

const dirs: string[] = [];
afterEach(() => {
  __resetObserveCoalesce();
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function root(): StoreRoot {
  const dir = mkdtempSync(join(tmpdir(), "fdm-coalesce-"));
  dirs.push(dir);
  return new StoreRoot(dir, "u-test");
}

const ev = (idempotencyKey: string, type: NormalizedObserveEvent["type"] = "tool_call", title = "工具调用"): NormalizedObserveEvent => ({
  type, idempotencyKey, title, body: `body ${idempotencyKey}`,
});

test("100 same-window events land on far fewer than 100 pages, and replay adds none", () => {
  __resetObserveCoalesce();
  const r = root();
  for (let i = 0; i < 100; i++) landObserveEvent(r, "default", ev(`k${i}`));
  const pages = r.db.countObservationPages("default");
  assert.ok(pages < 100, `coalescing reduced page count (got ${pages})`);
  assert.ok(pages <= 3, `same type/window collapses to a handful of pages (got ${pages})`);

  const replay = landObserveEvent(r, "default", ev("k0"));
  assert.equal(replay.duplicate, true, "an idempotency key replays the page it reached");
  assert.equal(r.db.countObservationPages("default"), pages, "replay adds no page");

  // A different event type opens its own page rather than mixing kinds.
  landObserveEvent(r, "default", ev("x1", "turn_outcome", "回合结论"));
  assert.equal(r.db.countObservationPages("default"), pages + 1, "a new type gets its own page");
});

test("coalesced page carries every event as a bullet", () => {
  __resetObserveCoalesce();
  const r = root();
  landObserveEvent(r, "default", ev("a", "tool_call", "第一次调用"));
  const out = landObserveEvent(r, "default", ev("b", "tool_call", "第二次调用"));
  // Appends are debounced to cut write count; flush before reading.
  flushObserve();
  const page = r.readPageByRel(out.page)!;
  assert.match(page.body, /第一次调用/);
  assert.match(page.body, /第二次调用/);
  assert.notEqual(out.duplicate, true, "a new key is not a duplicate delivery");
});

test("coalescing is off when the window is zero", () => {
  __resetObserveCoalesce();
  const prev = process.env.FD_MEMORY_OBSERVE_COALESCE_MS;
  process.env.FD_MEMORY_OBSERVE_COALESCE_MS = "0";
  try {
    const r = root();
    for (let i = 0; i < 5; i++) landObserveEvent(r, "default", ev(`z${i}`));
    assert.equal(r.db.countObservationPages("default"), 5, "window=0 restores one-page-per-event");
  } finally {
    if (prev === undefined) delete process.env.FD_MEMORY_OBSERVE_COALESCE_MS;
    else process.env.FD_MEMORY_OBSERVE_COALESCE_MS = prev;
  }
});

test("Fix §1(b): coalescing reduces WRITE count, not just page count", () => {
  __resetObserveCoalesce();
  const r = root();
  let writes = 0;
  const orig = r.writePage.bind(r);
  (r as unknown as { writePage: typeof r.writePage }).writePage = ((...args: Parameters<typeof r.writePage>) => {
    writes += 1;
    return orig(...args);
  }) as typeof r.writePage;
  for (let i = 0; i < 100; i++) landObserveEvent(r, "default", ev(`w${i}`));
  flushObserve();
  assert.equal(r.db.countObservationPages("default"), 1, "one page");
  assert.ok(writes <= 3, `100 events cost ${writes} page writes (first delivery + flush)`);
});
