// Provider circuit breaker (bounded-memory-storage-growth, 2026-12-04).
//
// A persistently failing provider must stop churning runs after N consecutive
// failures, then half-open after a capped cooldown. The failure count is exposed
// so /healthz reports provider trouble distinctly from "nothing to distill".

import { test } from "node:test";
import assert from "node:assert/strict";
import { ProviderCircuit } from "../provider-circuit.js";

test("open/close lifecycle", () => {
  const c = new ProviderCircuit({ threshold: 3, openMs: 1000 });
  assert.equal(c.isOpen(1000), false, "closed at start");
  assert.equal(c.snapshot(1000).fail_count, 0);

  c.recordFailure(1000, "HTTP 500");
  c.recordFailure(1000, "HTTP 500");
  assert.equal(c.isOpen(1000), false, "still closed below threshold");
  assert.equal(c.snapshot(1000).fail_count, 2);
  assert.equal(c.snapshot(1000).consecutive, 2);

  c.recordFailure(1000, "HTTP 400");
  assert.equal(c.isOpen(1000), true, "opens at the threshold");
  assert.equal(c.isOpen(1999), true, "stays open during the cooldown");
  assert.equal(c.isOpen(2000), false, "half-opens when the cooldown elapses");
  assert.equal(c.snapshot(2000).fail_count, 3, "total failures are still reported");
});

test("a success resets the consecutive count but keeps the lifetime total", () => {
  const c = new ProviderCircuit({ threshold: 2, openMs: 1000 });
  c.recordFailure(10, "x");
  c.recordFailure(10, "y");
  assert.equal(c.isOpen(10), true);
  c.recordSuccess();
  assert.equal(c.snapshot(10).consecutive, 0);
  assert.equal(c.snapshot(10).open, false);
  assert.equal(c.snapshot(10).fail_count, 2);
});

test("Fix D: half-open allows exactly one probe and reports the state", () => {
  const c = new ProviderCircuit({ threshold: 2, openMs: 1000 });
  c.recordFailure(0, "x");
  c.recordFailure(0, "y");
  assert.equal(c.isOpen(0), true, "open immediately after the threshold");
  assert.equal(c.isHalfOpen(0), false, "not half-open while open");
  assert.equal(c.isOpen(500), true);
  assert.equal(c.isHalfOpen(1500), true, "half-open once the cooldown elapses");
  c.recordSuccess();
  assert.equal(c.isHalfOpen(1500), false, "a successful probe closes the breaker");
});
