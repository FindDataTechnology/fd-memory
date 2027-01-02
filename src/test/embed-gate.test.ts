// Serial gate + single-flight (2026-10-26 probe: sidecar runs serially but
// accepts unbounded concurrency — 5 parallel = 11.2s vs 1.4s each sequential).

import { test } from "node:test";
import assert from "node:assert/strict";
import { serializeEmbed, __resetEmbedGate, embedLaneCoolingDown, noteEmbedOutcome } from "../embed-gate.js";
import { sidecarEmbed } from "../distill-scheduler.js";

function slowEmbed(ms: number) {
  let active = 0, maxActive = 0, calls = 0;
  const fn = async (texts: string[]) => {
    calls += 1;
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, ms));
    active -= 1;
    return { vectors: texts.map(() => [0.1]), model: "m", tokens: 1 };
  };
  return { fn, stats: () => ({ maxActive, calls }) };
}

test("serial gate: concurrent callers never overlap on the sidecar", async () => {
  __resetEmbedGate();
  const { fn, stats } = slowEmbed(40);
  await Promise.all([serializeEmbed(fn, ["a"]), serializeEmbed(fn, ["b"]), serializeEmbed(fn, ["c"]), serializeEmbed(fn, ["d"])]);
  const s = stats();
  assert.equal(s.maxActive, 1, "one in-flight embed at a time");
  assert.equal(s.calls, 4, "all four distinct queries ran");
});

test("single-flight: identical in-flight queries coalesce to one sidecar call", async () => {
  __resetEmbedGate();
  const { fn, stats } = slowEmbed(40);
  const [a, b, c] = await Promise.all([serializeEmbed(fn, ["same"]), serializeEmbed(fn, ["same"]), serializeEmbed(fn, ["diff"])]);
  const s = stats();
  assert.equal(s.calls, 2, "duplicate coalesced, distinct ran");
  assert.deepEqual(a.vectors, b.vectors);
  assert.ok(c.vectors.length === 1);
});

test("gate: a failing call does not poison the chain", async () => {
  __resetEmbedGate();
  let n = 0;
  const fn = async (texts: string[]) => {
    n += 1;
    if (n === 1) throw new Error("boom");
    return { vectors: [[0.2]], model: "m", tokens: 1 };
  };
  const bad = serializeEmbed(fn, ["x"]);
  await assert.rejects(() => bad, /boom/);
  const ok = await serializeEmbed(fn, ["y"]);
  assert.equal(ok.vectors.length, 1, "next call still runs");
});

test("adaptive skip: two consecutive slow outcomes open a cooldown; success resets the streak", async () => {
  __resetEmbedGate();
  noteEmbedOutcome(true);
  assert.equal(embedLaneCoolingDown(), false);
  noteEmbedOutcome(false);
  assert.equal(embedLaneCoolingDown(), false, "one strike is not enough");
  noteEmbedOutcome(false);
  assert.equal(embedLaneCoolingDown(), true, "two strikes → cool-down");
  assert.equal(embedLaneCoolingDown(Date.now() + 121_000), false, "window expires (2min base)");
  __resetEmbedGate();
  noteEmbedOutcome(false);
  noteEmbedOutcome(true);
  assert.equal(embedLaneCoolingDown(), false, "one success takes a strike off, no cooldown yet");
});

test("sidecarEmbed: retries once when a pooled keep-alive socket resets (ECONNRESET)", async () => {
  let calls = 0;
  const fetchImpl = ((_url: string, _init?: RequestInit) => {
    calls++;
    if (calls === 1) {
      return Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" }) }));
    }
    return Promise.resolve(new Response(JSON.stringify({ vectors: [[1, 2]], model: "m", tokens: 1 }), { status: 200, headers: { "content-type": "application/json" } }));
  }) as unknown as typeof fetch;
  const out = await sidecarEmbed({ FD_MEMORY_DISTILLER_URL: "http://127.0.0.1:9", FD_MEMORY_EMBED_TIMEOUT_MS: "1000" }, ["a"], fetchImpl);
  assert.equal(calls, 2);
  assert.deepEqual(out.vectors, [[1, 2]]);
  assert.equal(out.model, "m");
});

test("sidecarEmbed: FD_MEMORY_EMBED_TIMEOUT_MS overrides the 30s abort for bulk reembed batches", async () => {
  let aborted = false;
  const fetchImpl = ((_url: string, init?: RequestInit) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => {
      aborted = true;
      const e = new Error("aborted");
      e.name = "AbortError";
      reject(e);
    });
  })) as unknown as typeof fetch;
  const t0 = Date.now();
  await assert.rejects(
    () => sidecarEmbed({ FD_MEMORY_DISTILLER_URL: "http://127.0.0.1:9", FD_MEMORY_EMBED_TIMEOUT_MS: "60" }, ["a"], fetchImpl),
    /aborted/,
  );
  const elapsed = Date.now() - t0;
  assert.equal(aborted, true);
  assert.ok(elapsed >= 40 && elapsed < 1000, `uses the configured timeout, not the 30s default (elapsed=${elapsed}ms)`);
});
