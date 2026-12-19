// handoff-lifecycle-closure 1.1: list rows carry age_hours and a stale marker
// past the TTL; memory_overview counts handoffs by state, recomputed per call.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TokenStore, namespaceParts } from "../auth.js";
import { StoreRoot } from "../store.js";
import { buildTools, handoffAge } from "../mcp.js";

function tmpData(): string {
  return mkdtempSync(join(tmpdir(), "fdm-test-"));
}

function memberTools(data: string, ns: string) {
  const store = new TokenStore(join(data, "tokens.db"), "pepper");
  const minted = store.mint("deployment", ns);
  const scope = store.verify(minted.token)!;
  const { rootKey } = namespaceParts(ns);
  const root = new StoreRoot(data, rootKey);
  const tools = buildTools(scope, root, { allows: () => true });
  const call = (name: string, args: Record<string, unknown> = {}) => {
    const out = tools.find((t) => t.name === name)!.handler(args) as { content: [{ text: string }]; isError?: boolean };
    return { isError: out.isError === true, body: JSON.parse(out.content[0].text) };
  };
  return { root, call };
}

// Insert an open handoff straight into the DB with a chosen created_at — the
// point of the TTL is age, and beginHandoff always stamps "now".
function seedOpen(root: StoreRoot, project: string, createdAt: string, summary: string): string {
  const id = `seed-${Math.random().toString(36).slice(2, 10)}`;
  root.db.upsertHandoff({
    id, project, from_agent: "seed", summary,
    open_questions: "[]", next_steps: "[]", files_touched: "[]",
    to_agent: null, state: "open", accepted_by: null, accepted_at: null, created_at: createdAt,
  });
  return id;
}

const hoursAgo = (h: number): string => new Date(Date.now() - h * 3_600_000).toISOString();

test("handoffAge: rounds to 0.1h and only past the TTL is stale", () => {
  const now = Date.parse("2026-12-17T00:00:00.000Z");
  assert.deepEqual(handoffAge("2026-12-14T00:00:00.000Z", now, 72), { age_hours: 72, stale: false });
  assert.deepEqual(handoffAge("2026-12-13T23:00:00.000Z", now, 72), { age_hours: 73, stale: true });
  assert.deepEqual(handoffAge("2026-12-16T22:00:00.000Z", now, 72), { age_hours: 2, stale: false });
  // A broken timestamp reads fresh — a data defect must not manufacture alarms.
  assert.deepEqual(handoffAge("not-a-date", now, 72), { age_hours: 0, stale: false });
});

test("handoff_list: old open row carries stale + age_hours; a fresh one carries neither", () => {
  const data = tmpData();
  try {
    const a = memberTools(data, "d/pk/stale");
    const oldId = seedOpen(a.root, "stale", hoursAgo(100), "三天没人认的活");
    const fresh = a.call("memory_handoff_begin", { summary: "刚开的交接" });
    const list = a.call("memory_handoff_list", {});
    assert.equal(list.isError, false);
    assert.equal(list.body.total, 2);

    const oldRow = list.body.handoffs.find((h: { id: string }) => h.id === oldId)!;
    assert.equal(oldRow.stale, true, "past TTL is named stale");
    assert.ok(oldRow.age_hours >= 99 && oldRow.age_hours <= 101, `age_hours reasonable, got ${oldRow.age_hours}`);

    const freshRow = list.body.handoffs.find((h: { id: string }) => h.id === fresh.body.handoff_id)!;
    assert.equal(freshRow.stale, undefined, "a fresh handoff must not carry stale");
    assert.ok(freshRow.age_hours < 1, `fresh age_hours ~0, got ${freshRow.age_hours}`);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("overview handoffs: counts follow state transitions, not a snapshot", () => {
  const data = tmpData();
  try {
    const a = memberTools(data, "d/pk/counts");
    const oldId = seedOpen(a.root, "counts", hoursAgo(100), "滞留的交接");
    const freshId = a.call("memory_handoff_begin", { summary: "新交接" }).body.handoff_id;
    const cancelId = a.call("memory_handoff_begin", { summary: "要取消的" }).body.handoff_id;
    a.call("memory_handoff_cancel", { handoff_id: cancelId });

    let o = a.call("memory_overview", {});
    assert.deepEqual(o.body.handoffs, { open: 2, stale: 1, claimed: 0, cancelled: 1 }, "one stale of two open");

    // Negative: claiming the stale one moves open→claimed and drops it from stale.
    assert.equal(a.call("memory_handoff_accept", { handoff_id: oldId, agent: "next" }).body.status, "claimed");
    o = a.call("memory_overview", {});
    assert.deepEqual(o.body.handoffs, { open: 1, stale: 0, claimed: 1, cancelled: 1 }, "accept: open-1 / claimed+1");

    // Claiming the fresh one empties open.
    a.call("memory_handoff_accept", { handoff_id: freshId, agent: "next" });
    o = a.call("memory_overview", {});
    assert.deepEqual(o.body.handoffs, { open: 0, stale: 0, claimed: 2, cancelled: 1 });
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
