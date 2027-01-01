// M1 capture-chain defect tests (2026-12-31).
//
// Blueprint: memory-knowledge-fabric
//   us-mkf-capture-no-loss.A2   replay pace derives from the service limit
//   us-mkf-event-provenance.A1  three sessions in one 5 s window stay separate
//   us-mkf-event-provenance.A2  session_id is readable as structured metadata
//   us-mkf-secret-hygiene.A1     spool is 0600 and carries no usable token
//   us-mkf-secret-hygiene.A2     the rate bucket is per harness, not per token
//
// Every case here is written against the measured defect, not against the
// implementation: see the numbers in each comment. A test that would pass on
// the pre-fix tree proves nothing, so each asserts the specific quantity that
// was wrong (pace > limit, one page for three sessions, 0644 mode, one bucket
// for four harnesses).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, readFileSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  spoolAppend, spoolRead, spoolPath, tokenRefFor, spoolRemoveDelivered,
} from "../connect/observe-spool.js";
import {
  observeRateGuard, observeRateKey, observeRateLimit,
  OBSERVE_RATE_WINDOW_MS, OBSERVE_DEFAULT_RATE_PER_WINDOW, __resetObserveRateLimiter,
} from "../observe.js";

const mkEvent = (over: Record<string, unknown> = {}) => ({
  type: "turn_outcome",
  idempotency_key: `k-${Math.random().toString(36).slice(2)}`,
  title: "stop · test",
  body: "body",
  harness: "claude-code",
  ts: new Date().toISOString(),
  ...over,
});

// ── us-mkf-capture-no-loss.A2 ────────────────────────────────────────────────

test("replay pace is derived from the service limit, not a hard-coded 200ms", async () => {
  // Measured defect: the loop slept 200 ms between deliveries = 300/min against
  // the guard's 120/min ceiling. A 429 every 24 s was therefore GUARANTEED, and
  // the give-up rule aborted the run each time — 4,104 entries sat for 23 days.
  //
  // The assertion is the relation, not the number: whatever the limit is, the
  // pace must not exceed it. A hard-coded 200 ms fails this the moment the
  // limit is read from the environment.
  const { replayPaceMs } = await import("../connect/cli.js");
  const prev = process.env.FD_MEMORY_OBSERVE_RATE_LIMIT;
  try {
    for (const limit of [120, 60, 600]) {
      process.env.FD_MEMORY_OBSERVE_RATE_LIMIT = String(limit);
      const pace = replayPaceMs();
      const perMinute = OBSERVE_RATE_WINDOW_MS / pace;
      assert.ok(
        perMinute <= limit,
        `pace ${pace}ms ⇒ ${perMinute.toFixed(1)}/min must not exceed the service limit ${limit}/min`,
      );
    }
  } finally {
    if (prev === undefined) delete process.env.FD_MEMORY_OBSERVE_RATE_LIMIT;
    else process.env.FD_MEMORY_OBSERVE_RATE_LIMIT = prev;
  }
});

test("the default pace is under the default limit with a live-traffic margin", async () => {
  const { replayPaceMs } = await import("../connect/cli.js");
  const prev = process.env.FD_MEMORY_OBSERVE_RATE_LIMIT;
  const prevPace = process.env.YONGYI_REPLAY_PACE_MS;
  try {
    delete process.env.FD_MEMORY_OBSERVE_RATE_LIMIT;
    delete process.env.YONGYI_REPLAY_PACE_MS;
    const perMinute = OBSERVE_RATE_WINDOW_MS / replayPaceMs();
    assert.ok(perMinute < OBSERVE_DEFAULT_RATE_PER_WINDOW,
      `default replay ${perMinute.toFixed(1)}/min must leave headroom under ${OBSERVE_DEFAULT_RATE_PER_WINDOW}/min for live hooks`);
  } finally {
    if (prev === undefined) delete process.env.FD_MEMORY_OBSERVE_RATE_LIMIT; else process.env.FD_MEMORY_OBSERVE_RATE_LIMIT = prev;
    if (prevPace === undefined) delete process.env.YONGYI_REPLAY_PACE_MS; else process.env.YONGYI_REPLAY_PACE_MS = prevPace;
  }
});

test("an explicit pace override still wins", async () => {
  const { replayPaceMs } = await import("../connect/cli.js");
  const prev = process.env.YONGYI_REPLAY_PACE_MS;
  try {
    process.env.YONGYI_REPLAY_PACE_MS = "1234";
    assert.equal(replayPaceMs(), 1234, "an operator pacing a sick service slower must be obeyed");
  } finally {
    if (prev === undefined) delete process.env.YONGYI_REPLAY_PACE_MS; else process.env.YONGYI_REPLAY_PACE_MS = prev;
  }
});

// ── us-mkf-secret-hygiene.A2 ─────────────────────────────────────────────────

test("the rate bucket is per (token, harness): one busy harness cannot shed its siblings", () => {
  // Measured defect: the bucket key was `tokenId` alone, and on this machine one
  // person token is bound to several harnesses (claude-code + opencode share
  // one; another covers four more). A noisy session in one harness pushed the
  // others into 429 through no fault of their own.
  __resetObserveRateLimiter();
  const prev = process.env.FD_MEMORY_OBSERVE_RATE_LIMIT;
  try {
    process.env.FD_MEMORY_OBSERVE_RATE_LIMIT = "3";
    const token = "fdm_shared";
    // Burn harness A's entire window.
    for (let i = 0; i < 3; i++) assert.equal(observeRateGuard(observeRateKey(token, "claude-code")).ok, true);
    assert.equal(observeRateGuard(observeRateKey(token, "claude-code")).ok, false, "A is now over its own ceiling");
    // B must be untouched.
    assert.equal(
      observeRateGuard(observeRateKey(token, "opencode")).ok, true,
      "harness B shares the token but not the bucket — it must not inherit A's 429",
    );
  } finally {
    if (prev === undefined) delete process.env.FD_MEMORY_OBSERVE_RATE_LIMIT; else process.env.FD_MEMORY_OBSERVE_RATE_LIMIT = prev;
    __resetObserveRateLimiter();
  }
});

test("the rate key degrades to the bare token when no harness is present", () => {
  // Old captures carry no harness; they must keep bucketing as they always did
  // rather than silently splitting into an empty-string bucket.
  assert.equal(observeRateKey("fdm_x"), "fdm_x");
  assert.equal(observeRateKey("fdm_x", ""), "fdm_x");
  assert.equal(observeRateKey("fdm_x", "   "), "fdm_x");
  assert.notEqual(observeRateKey("fdm_x", "a"), observeRateKey("fdm_x", "b"));
});

// ── us-mkf-secret-hygiene.A1 ─────────────────────────────────────────────────

test("the spool file is created 0600, never world-readable", () => {
  // Measured defect: 4,099 of 4,104 entries held a working `fdm_…` token in a
  // file created under the default umask (0644), while `~/.yongyi/env` and
  // `credentials.json` — the same secrets — are 0600. Home is 0750, so a group
  // member could read the spool and post as the user.
  const home = mkdtempSync(join(tmpdir(), "fd-spool-mode-"));
  try {
    spoolAppend(home, { url: "http://svc", tokenRef: "abc", event: mkEvent(), at: new Date().toISOString() });
    const mode = statSync(spoolPath(home)).mode & 0o777;
    assert.equal(mode, 0o600, `spool must be 0600, saw 0${mode.toString(8)}`);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("an existing 0644 spool is tightened on the next append", () => {
  // The convergence case: a spool born before the fix keeps its mode forever
  // unless the write path actively corrects it.
  const home = mkdtempSync(join(tmpdir(), "fd-spool-mode-legacy-"));
  try {
    const file = spoolPath(home);
    writeFileSync(file, "", { mode: 0o644 });
    assert.equal(statSync(file).mode & 0o777, 0o644, "precondition: the file starts world-readable");
    spoolAppend(home, { url: "http://svc", tokenRef: "abc", event: mkEvent(), at: new Date().toISOString() });
    assert.equal(statSync(file).mode & 0o777, 0o600, "the next write must tighten it");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("tokenRefFor is stable and non-reversible, and distinguishes tokens", () => {
  const a = tokenRefFor("fdm_aaa");
  const b = tokenRefFor("fdm_bbb");
  assert.equal(a, tokenRefFor("fdm_aaa"), "same token ⇒ same ref (replay must find the credential)");
  assert.notEqual(a, b, "different tokens must not collide");
  assert.ok(!a.includes("fdm_"), "the ref must not carry the token's own prefix");
  assert.equal(a.length, 16);
});

// ── us-mkf-event-provenance.A1 / A2 ───────────────────────────────────────────

test("three sessions' stop events in one coalesce window land as three pages", async () => {
  // Measured defect: the coalesce key was root+project+type, so every session's
  // `stop` inside one 5 s window became ONE page — `e6c8b836.md` on this machine
  // held stops from acp-handshake-ws-qwen, paas-acp-rollout and the local user at
  // once. An observation that cannot be attributed is not an observation.
  const { landObserveEvent } = await import("../observe.js");
  const prevData = process.env.FD_MEMORY_DATA;
  const prevPg = process.env.FD_MEMORY_PG_URL;
  const home = mkdtempSync(join(tmpdir(), "fd-prov-"));
  process.env.FD_MEMORY_DATA = home;
  if (!process.env.FD_MEMORY_PG_URL) process.env.FD_MEMORY_PG_URL = "postgresql://fd@127.0.0.1:5432/fd_memory";
  try {
    const { StoreRoot } = await import("../store.js");
    const root = new StoreRoot(home, "u-prov-test");
    root.ensureProject("default");
    const pages = new Set<string>();
    for (const sid of ["sess-aaa", "sess-bbb", "sess-ccc"]) {
      const out = landObserveEvent(root, "default", {
        type: "turn_outcome",
        idempotencyKey: `idem-${sid}-${Math.random().toString(36).slice(2)}`,
        title: `stop · ${sid}`,
        body: `cwd: /tmp\nsession: ${sid}`,
        harness: "claude-code",
        sessionId: sid,
      });
      pages.add(out.page);
    }
    assert.equal(pages.size, 3, `three sessions must not collapse into one page, got ${pages.size}: ${[...pages].join(", ")}`);
  } finally {
    if (prevData === undefined) delete process.env.FD_MEMORY_DATA; else process.env.FD_MEMORY_DATA = prevData;
    if (prevPg === undefined) delete process.env.FD_MEMORY_PG_URL; else process.env.FD_MEMORY_PG_URL = prevPg;
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("same-session events still coalesce — the fix must not disable batching", async () => {
  // The opposite failure mode: keying per session must not turn every event
  // into its own page, or the write amplification the coalescer exists to
  // prevent comes right back.
  const { landObserveEvent } = await import("../observe.js");
  const prevData = process.env.FD_MEMORY_DATA;
  const prevPg = process.env.FD_MEMORY_PG_URL;
  const home = mkdtempSync(join(tmpdir(), "fd-prov-same-"));
  process.env.FD_MEMORY_DATA = home;
  if (!process.env.FD_MEMORY_PG_URL) process.env.FD_MEMORY_PG_URL = "postgresql://fd@127.0.0.1:5432/fd_memory";
  try {
    const { StoreRoot } = await import("../store.js");
    const root = new StoreRoot(home, "u-prov-same-test");
    root.ensureProject("default");
    const pages = new Set<string>();
    for (let i = 0; i < 3; i++) {
      const out = landObserveEvent(root, "default", {
        type: "turn_outcome",
        idempotencyKey: `same-${i}-${Math.random().toString(36).slice(2)}`,
        title: `stop · same`,
        body: "b",
        harness: "claude-code",
        sessionId: "sess-same",
      });
      pages.add(out.page);
    }
    assert.equal(pages.size, 1, `one session's events must still batch into one page, got ${pages.size}`);
  } finally {
    if (prevData === undefined) delete process.env.FD_MEMORY_DATA; else process.env.FD_MEMORY_DATA = prevData;
    if (prevPg === undefined) delete process.env.FD_MEMORY_PG_URL; else process.env.FD_MEMORY_PG_URL = prevPg;
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("parseObserveEvent accepts session_id and rejects a non-string one", async () => {
  const { parseObserveEvent } = await import("../observe.js");
  const good = parseObserveEvent({
    type: "turn_outcome", idempotency_key: "k1", title: "t", body: "b", session_id: "sess-xyz",
  });
  assert.equal(good.ok, true);
  assert.equal(good.ok && good.event.sessionId, "sess-xyz", "session_id must survive parsing as a field, not just inside the body");

  const bad = parseObserveEvent({
    type: "turn_outcome", idempotency_key: "k2", title: "t", body: "b", session_id: 42,
  });
  assert.equal(bad.ok, false, "a non-string session_id is malformed, not silently dropped");
  assert.equal(bad.ok === false && bad.code, "invalid_session_id");

  const absent = parseObserveEvent({ type: "turn_outcome", idempotency_key: "k3", title: "t", body: "b" });
  assert.equal(absent.ok, true, "captures without a session must still land (backwards compatibility)");
  assert.equal(absent.ok && absent.event.sessionId, undefined);
});

// ── us-mkf-secret-hygiene.A1 (round-trip) ────────────────────────────────────

test("replay removes only delivered entries, preserving concurrent hook appends", () => {
  // Measured defect: replay read the spool at start, then rewrote it from that
  // snapshot at the end. Draining ≥4000 entries takes tens of minutes; during
  // that time live hooks append new events, and the final rewrite erased every
  // one of them — capture loss caused by the repair itself.
  const home = mkdtempSync(join(tmpdir(), "fd-spool-concurrent-"));
  try {
    const a = { url: "http://svc", tokenRef: "abc", event: mkEvent({ idempotency_key: "a" }), at: "2026-12-31T00:00:00.000Z" };
    const b = { url: "http://svc", tokenRef: "abc", event: mkEvent({ idempotency_key: "b" }), at: "2026-12-31T00:00:01.000Z" };
    spoolAppend(home, a);
    spoolAppend(home, b);
    // Simulate a hook appending while a long replay is in flight.
    const fresh = { url: "http://svc", tokenRef: "abc", event: mkEvent({ idempotency_key: "fresh" }), at: "2026-12-31T00:10:00.000Z" };
    spoolAppend(home, fresh);
    const delivered = new Map([[JSON.stringify(a), 1]]);
    const out = spoolRemoveDelivered(home, delivered);
    assert.equal(out.removed, 1);
    assert.deepEqual(spoolRead(home).map((e) => (e.event as { idempotency_key: string }).idempotency_key), ["b", "fresh"]);
    assert.equal(statSync(spoolPath(home)).mode & 0o777, 0o600);
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a spooled entry carries tokenRef, and the secret is not on disk", () => {
  const home = mkdtempSync(join(tmpdir(), "fd-spool-ref-"));
  try {
    const secret = "fdm_e81340cef699dfc01464328ae6cd4f05a98e1341d2be525c";
    spoolAppend(home, { url: "http://svc", tokenRef: tokenRefFor(secret), event: mkEvent(), at: new Date().toISOString() });
    const raw = readFileSync(spoolPath(home), "utf8");
    assert.ok(!raw.includes(secret), "the literal token must never reach the spool file");
    assert.ok(!raw.includes("fdm_"), "no credential-shaped string at all");
    const [entry] = spoolRead(home);
    assert.equal(entry.tokenRef, tokenRefFor(secret), "the ref must round-trip so replay can resolve it");
    assert.equal(entry.token, undefined, "the legacy token field must be absent on new entries");
  } finally {
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
