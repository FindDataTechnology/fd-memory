// /admin/reembed must never delete a vector it did not rebuild (2026-12-01).
//
// The shipped shape embedded in batches, then ran `DELETE FROM page_vectors`
// and inserted only what was built: a batch that failed midway, or any page
// past the LIMIT cap, lost its vector permanently. These tests pin the rule at
// the route boundary: a failed run leaves every seeded vector intact and says
// so; a root over the cap is refused before anything is touched.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Service } from "../http.js";
import { newPage } from "../okf.js";
import { __resetEmbedGate } from "../embed-gate.js";
import { reembedRootPages } from "../page-reembed.js";

const dirs: string[] = [];
afterEach(async () => {
  // The service can still be flushing git objects when the request resolves;
  // wait/retry briefly so a fast CI filesystem does not turn cleanup into an
  // ENOTEMPTY flake after an otherwise green test.
  for (const dir of dirs.splice(0)) {
    for (let attempt = 0; ; attempt++) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        break;
      } catch (err) {
        if (attempt >= 9) throw err;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }
});

// A fake embed lane: batch N (0-based) fails, later batches succeed.
async function withLane<T>(
  failBatch: number | null,
  env: Record<string, string>,
  fn: (ctx: { base: string; svc: Service; data: string }) => Promise<T>,
): Promise<T> {
  __resetEmbedGate();
  const calls = { n: 0 };
  const lane = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const n = (JSON.parse(raw || "{}").texts ?? [""]).length;
      const answer = () => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ vectors: Array.from({ length: n }, () => [0.5, 0.6]), model: "model-new", tokens: n }));
      };
      if (calls.n++ === failBatch) {
        res.writeHead(502, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ errors: ["upstream down"] }));
      }
      answer();
    });
  });
  await new Promise<void>((r) => lane.listen(0, "127.0.0.1", () => r()));
  const saved: Record<string, string | undefined> = {};
  for (const k of ["FD_MEMORY_DISTILLER_URL", "DISTILLER_SHARED_TOKEN", ...Object.keys(env)]) saved[k] = process.env[k];
  process.env.FD_MEMORY_DISTILLER_URL = `http://127.0.0.1:${(lane.address() as { port: number }).port}`;
  process.env.DISTILLER_SHARED_TOKEN = "t";
  for (const [k, v] of Object.entries(env)) process.env[k] = v;

  const data = mkdtempSync(join(tmpdir(), "fdm-reembed-"));
  dirs.push(data);
  const svc = new Service({ dataDir: data, port: 0, pepper: "p" });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(r: unknown, s: unknown): Promise<void> }).route(req as never, res as never);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    return await fn({ base, svc, data });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    lane.close();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  }
}

// 40 pages = 3 batches of 16 (BATCH is 16 in the route).
function seedPages(svc: Service, n: number): string[] {
  const root = svc.rootForKey("d-probe");
  const paths: string[] = [];
  for (let i = 0; i < n; i++) paths.push(root.writePage("default", "facts", `f${i}`, newPage("fact", `口径 ${i}`, `正文 ${i}`, {})));
  return paths;
}

test("a batch failing midway leaves every seeded vector intact and reports failure", async () => {
  await withLane(1, {}, async ({ base, svc }) => {
    const paths = seedPages(svc, 40);
    const root = svc.rootForKey("d-probe");
    for (const p of paths) root.db.setPageVector(p, "model-old", new Float32Array([1, 0]));
    const platform = svc.tokens.mint("platform", "*").token;
    const r = await fetch(`${base}/admin/reembed`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${platform}` },
      body: JSON.stringify({ rootKey: "d-probe" }),
    });
    const d = (await r.json()) as { reembedded: number; failed: number; committed: boolean; model: string };
    assert.equal(r.status, 502, "a mid-run failure is reported, not a 200 success");
    assert.equal(d.committed, false);
    assert.equal(d.reembedded, 0, "nothing was claimed rebuilt");
    assert.ok(d.failed > 0, "the failed pages are counted");
    assert.deepEqual(root.db.vectorModelCounts().map((c) => ({ ...c })), [{ model: "model-old", n: 40 }], "no seeded vector was deleted");
    assert.equal(root.db.allPageVectors("model-old").length, 40);
  });
});

test("a successful run replaces in place — vectors of pages it rebuilt change model, none vanish", async () => {
  await withLane(null, {}, async ({ base, svc }) => {
    const paths = seedPages(svc, 40);
    const root = svc.rootForKey("d-probe");
    for (const p of paths) root.db.setPageVector(p, "model-old", new Float32Array([1, 0]));
    const platform = svc.tokens.mint("platform", "*").token;
    const r = await fetch(`${base}/admin/reembed`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${platform}` },
      body: JSON.stringify({ rootKey: "d-probe" }),
    });
    const d = (await r.json()) as { reembedded: number; committed: boolean };
    assert.equal(r.status, 200);
    assert.equal(d.reembedded, 40);
    assert.equal(d.committed, true);
    assert.equal(root.db.allPageVectors("model-new").length, 40);
  });
});

test("a root over the cap is refused with 413 and its vectors are untouched", async () => {
  await withLane(null, { FD_MEMORY_REEMBED_MAX_PAGES: "10" }, async ({ base, svc }) => {
    const paths = seedPages(svc, 40);
    const root = svc.rootForKey("d-probe");
    for (const p of paths) root.db.setPageVector(p, "model-old", new Float32Array([1, 0]));
    const platform = svc.tokens.mint("platform", "*").token;
    const r = await fetch(`${base}/admin/reembed`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${platform}` },
      body: JSON.stringify({ rootKey: "d-probe" }),
    });
    const d = (await r.json()) as { error: string; committed: boolean };
    assert.equal(r.status, 413);
    assert.equal(d.error, "page_cap_exceeded");
    assert.equal(d.committed, false);
    assert.equal(root.db.allPageVectors("model-old").length, 40, "the tail past the cap keeps its vectors");
  });
});

test("reembed covers note and reference pages — not only fact/experience — and leaves code vectors alone", async () => {
  await withLane(null, {}, async ({ base, svc }) => {
    const root = svc.rootForKey("d-probe");
    root.writePage("default", "facts", "f0", newPage("fact", "事实 0", "正文 0", {}));
    const notes: string[] = [];
    for (let i = 0; i < 20; i++) notes.push(root.writePage("default", "notes", `n${i}`, newPage("note", `经验 ${i}`, `正文 ${i}`, {})));
    const refs: string[] = [];
    for (let i = 0; i < 2; i++) refs.push(root.writePage("default", "references", `r${i}`, newPage("reference", `资料 ${i}`, `摘录 ${i}`, {})));
    root.writePage("default", "observations", "o0", newPage("observation", "观察 0", "原始观察", {}));
    // A code symbol vector lives in the same companion store but is not a page.
    root.db.setPageVector("code:demo@sym-1", "model-new", new Float32Array([0, 1]));
    const platform = svc.tokens.mint("platform", "*").token;
    const r = await fetch(`${base}/admin/reembed`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${platform}` },
      body: JSON.stringify({ rootKey: "d-probe" }),
    });
    const d = (await r.json()) as { reembedded: number; failed: number; committed: boolean; model: string };
    assert.equal(r.status, 200);
    assert.equal(d.reembedded, 23, "1 fact + 20 notes + 2 references are embedded");
    assert.equal(d.failed, 0);
    assert.equal(d.committed, true);
    for (const p of [...notes, ...refs]) assert.equal(root.db.getPageVector(p)?.model, "model-new", `page vector for ${p}`);
    assert.equal(root.db.getPageVector("code:demo@sym-1")?.model, "model-new", "code symbol vector is untouched");
    assert.equal(root.db.allPageVectors("model-new").length, 24, "23 pages + 1 code vector; observation is not embedded");
  });
});

test("resume mode commits surviving batches, skips failed pages, and a second pass fills only the missing ones", async () => {
  await withLane(1, {}, async ({ svc }) => {
    const root = svc.rootForKey("d-probe");
    for (let i = 0; i < 5; i++) root.writePage("default", "notes", `n${i}`, newPage("note", `经验 ${i}`, `正文 ${i}`, {}));
    const env = { FD_MEMORY_DISTILLER_URL: process.env.FD_MEMORY_DISTILLER_URL ?? "", DISTILLER_SHARED_TOKEN: "t" };
    const opts = { rootKey: "d-probe", batchSize: 2, onlyMissing: true, perBatchCommit: true, splitOnFailure: false, env, log: { warn: () => {}, info: () => {} } };
    const first = await reembedRootPages(root, opts);
    // batch 1 (cue 1) fails; batch 0 (2 pages) and tail batches (2 + 1 pages) commit.
    assert.equal(first.body.committed, true);
    assert.equal(first.body.reembedded, 3);
    assert.equal(first.body.failed, 2);
    assert.equal(root.db.allPageVectors("model-new").length, 3);
    const second = await reembedRootPages(root, opts);
    assert.equal(second.body.reembedded, 2, "second resume only embeds the 2 missing pages");
    assert.equal(second.body.failed, 0);
    assert.equal(second.body.skipped, 3);
    assert.equal(root.db.allPageVectors("model-new").length, 5);
    const third = await reembedRootPages(root, opts);
    assert.equal(third.body.note, "nothing embeddable; existing vectors kept");
    assert.equal(root.db.allPageVectors("model-new").length, 5);
  });
});
