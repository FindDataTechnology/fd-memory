import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Service } from "../http.js";

test("healthz reports the loaded preset plugin count", async () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-healthz-plugins-"));
  const service = new Service({dataDir: data, port: 0, pepper: "test"});
  service.listen();
  try {
    // listen() uses opts.port; find the bound port after start.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const server = service.server;
    assert.ok(server, "service.server must exist after listen()");
    const port = (server.address() as {port: number}).port;
    const res = await fetch(`http://127.0.0.1:${port}/healthz`);
    const body = await res.json() as {plugins: {preset: string; loaded: number; names: string[]}};
    assert.equal(body.plugins.preset, "agent-work");
    assert.equal(body.plugins.loaded, 7);
    assert.equal(body.plugins.names.length, 7);
  } finally {
    service.server?.close();
    rmSync(data, {recursive: true, force: true});
  }
});
