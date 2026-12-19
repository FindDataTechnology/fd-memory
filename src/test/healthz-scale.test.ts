// /healthz scale fields (bounded-memory-storage-growth, 2026-12-04).
//
// The health probe must expose the outage's numbers with stable types so an
// external reader can alert on them. Backward compatibility: `status` stays.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Service } from "../http.js";

test("/healthz exposes storage-scale and write-health fields", async () => {
  const dir = mkdtempSync(join(tmpdir(), "fdm-healthz-"));
  const svc = new Service({ dataDir: dir, port: 0, pepper: "p" });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(req: unknown, res: unknown): Promise<void> }).route(req as never, res as never);
  });
  try {
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const res = await fetch(`${base}/healthz`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as Record<string, unknown>;
    assert.equal(body.status, "ok", "backward-compatible status field");
    assert.equal(typeof body.db_bytes, "number");
    assert.equal(typeof body.fts_bytes, "number");
    assert.ok(Array.isArray(body.pages_by_type), "pages_by_type is a list");
    assert.equal(typeof body.stalls, "number");
    assert.equal(typeof body.write_p99_ms, "number");
    assert.equal(typeof body.writer_mode, "string");
    assert.equal(typeof body.provider_fail_count, "number");
    assert.equal(typeof body.event_loop_max_ms, "number");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
