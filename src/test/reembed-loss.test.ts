// /admin/reembed must never delete a vector it did not rebuild (2026-12-01).
//
// The shipped shape embedded in batches, then ran `DELETE FROM page_vectors`
// and inserted only what was built: a batch that failed midway, or any page
// past the LIMIT cap, lost its vector permanently. These tests pin the rule at
// the route boundary: a failed run leaves every seeded vector intact and says
// so; a root over the cap is refused before anything is touched.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Service } from "../http.js";
import { newPage } from "../okf.js";
import { __resetEmbedGate } from "../embed-gate.js";
import { reembedRootPages } from "../page-reembed.js";
import { namespaceParts } from "../auth.js";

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
    void (svc as unknown as { route(r: unknown, s: unknown): Promise<void> }).route(req as never, res as never).catch((e: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "route_threw", detail: String((e as Error)?.stack ?? e) }));
    });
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


async function waitFor(fn: () => boolean, ms = 3000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (fn()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.ok(fn(), "condition not met before timeout");
}

test("write path: new note/reference from /pages/write and person /pages become page vectors without a backfill", async () => {
  await withLane(null, {}, async ({ base, svc }) => {
    const platform = svc.tokens.mint("platform", "*").token;
    const root = svc.rootForKey("d-probe");
    const headers = { "content-type": "application/json", authorization: `Bearer ${platform}` };
    const noteRes = await fetch(`${base}/pages/write?rootKey=d-probe`, {
      method: "POST", headers,
      body: JSON.stringify({ project: "default", type: "note", title: "新的规则", body: "写后即可被语义召回" }),
    });
    assert.equal(noteRes.status, 201);
    const note = (await noteRes.json()) as { path: string };
    await waitFor(() => root.db.getPageVector(note.path)?.model === "model-new");
    assert.equal(root.db.getPageVector(note.path)?.vector.length, 2);

    const refRes = await fetch(`${base}/pages/write?rootKey=d-probe`, {
      method: "POST", headers,
      body: JSON.stringify({ project: "default", type: "reference", title: "资料", body: "摘录正文", source_ref: "doc://1" }),
    });
    assert.equal(refRes.status, 201);
    const ref = (await refRes.json()) as { path: string };
    await waitFor(() => root.db.getPageVector(ref.path)?.model === "model-new");

    // Person POST /pages write face: rootFor(scope) resolves the person root.
    const person = svc.tokens.mint("person", "u/alice").token;
    const proot = svc.rootForKey(namespaceParts("u/alice").rootKey);
    const memRes = await fetch(`${base}/pages`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${person}` },
      body: JSON.stringify({ project: "default", title: "个人笔记", body: "通过个人写入面落的笔记" }),
    });
    assert.equal(memRes.status, 200);
    const mem = (await memRes.json()) as { path: string };
    await waitFor(() => proot.db.getPageVector(mem.path)?.model === "model-new");
  });
});

test("write path: MCP memory_write_page becomes a page vector without a backfill", async () => {
  await withLane(null, {}, async ({ base, svc }) => {
    // MCP is the main session write face (memory_write_page); it must feed
    // the same background vector hook as HTTP /pages/write.
    const person = svc.tokens.mint("person", "u/alice").token;
    const proot = svc.rootForKey(namespaceParts("u/alice").rootKey);
    const res = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${person}` },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method: "tools/call",
        params: { name: "memory_write_page", arguments: { project: "default", title: "MCP 写入", body: "MCP 通道写入也要即时嵌入" } },
      }),
    });
    assert.equal(res.status, 200);
    const rpc = (await res.json()) as { result?: { content?: Array<{ text?: string }> }; error?: unknown };
    const payload = JSON.parse(rpc.result?.content?.[0]?.text ?? "{}") as { path?: string; error?: string };
    assert.ok(payload.path, `unexpected MCP result: ${JSON.stringify(rpc)}`);
    await waitFor(() => proot.db.getPageVector(payload.path!)?.model === "model-new");
    assert.equal(proot.db.getPageVector(payload.path!)?.vector.length, 2);
  });
});

test("a failed write-path embed leaves no vector, then the reconciler fills the missing note", async () => {
  // Batch 0 fails: the /pages/write hook's embed fails (502), page stays missing.
  await withLane(0, { FD_MEMORY_VECTOR_SYNC_INTERVAL_MS: "3600000", FD_MEMORY_VECTOR_SYNC_INITIAL_MS: "" }, async ({ base, svc }) => {
    const platform = svc.tokens.mint("platform", "*").token;
    const root = svc.rootForKey("d-probe");
    const r = await fetch(`${base}/pages/write?rootKey=d-probe`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${platform}` },
      body: JSON.stringify({ project: "default", type: "note", title: "待补偿", body: "第一次嵌入失败" }),
    });
    assert.equal(r.status, 201, "the write itself succeeds even when embedding fails");
    const { path } = (await r.json()) as { path: string };
    await waitFor(() => (svc as unknown as { vectorSyncRunning: boolean }).vectorSyncRunning === false
      && (svc as unknown as { vectorSyncQueue: unknown[] }).vectorSyncQueue.length === 0);
    assert.ok(!root.db.getPageVector(path), "failed embed did not write a vector");

    // Next lane call succeeds; one reconciler pass heals exactly the missing page.
    await (svc as unknown as { reconcilePageVectorsOnce(): Promise<void> }).reconcilePageVectorsOnce();
    assert.equal(root.db.getPageVector(path)?.model, "model-new");
  });
});

test("/admin/reembed async job: per-batch committed, pollable by job_id, a resume fills only what is missing", async () => {
  await withLane(null, {}, async ({ base, svc }) => {
    const root = svc.rootForKey("d-probe");
    for (let i = 0; i < 5; i++) root.writePage("default", "notes", `n${i}`, newPage("note", `经验 ${i}`, `正文 ${i}`, {}));
    const platform = svc.tokens.mint("platform", "*").token;
    const headers = { "content-type": "application/json", authorization: `Bearer ${platform}` };
    const start = await fetch(`${base}/admin/reembed`, {
      method: "POST", headers,
      body: JSON.stringify({ rootKey: "d-probe", async: true, onlyMissing: true, batchSize: 2 }),
    });
    assert.equal(start.status, 202);
    const job = (await start.json()) as { job_id: string; status: string; mode: string };
    assert.equal(job.status, "running");
    assert.equal(job.mode, "missing");
    let status = "";
    let result: { reembedded: number; failed: number } | undefined;
    for (let i = 0; i < 100; i++) {
      const st = await fetch(`${base}/admin/reembed`, { method: "POST", headers, body: JSON.stringify({ rootKey: "d-probe", job_id: job.job_id }) });
      const d = (await st.json()) as { status: string; result?: { reembedded: number; failed: number } };
      status = d.status;
      if (status !== "running") { result = d.result; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(status, "done");
    assert.equal(result?.reembedded, 5);
    assert.equal(result?.failed, 0);
    assert.equal(root.db.allPageVectors("model-new").length, 5);

    // Same job probe is readable again and a second onlyMissing job finds nothing left.
    const again = await fetch(`${base}/admin/reembed`, { method: "POST", headers, body: JSON.stringify({ rootKey: "d-probe", job_id: job.job_id }) });
    assert.equal(again.status, 200);
    const start2 = await fetch(`${base}/admin/reembed`, {
      method: "POST", headers,
      body: JSON.stringify({ rootKey: "d-probe", async: true, onlyMissing: true }),
    });
    const job2 = (await start2.json()) as { job_id: string };
    let status2 = "";
    let result2: { note?: string; reembedded: number } | undefined;
    for (let i = 0; i < 100; i++) {
      const st = await fetch(`${base}/admin/reembed`, { method: "POST", headers, body: JSON.stringify({ rootKey: "d-probe", job_id: job2.job_id }) });
      const d = (await st.json()) as { status: string; result?: { note?: string; reembedded: number } };
      status2 = d.status;
      if (status2 !== "running") { result2 = d.result; break; }
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(status2, "done");
    assert.equal(result2?.note, "nothing embeddable; existing vectors kept");
    assert.equal(root.db.allPageVectors("model-new").length, 5);

    const missing = await fetch(`${base}/admin/reembed`, { method: "POST", headers, body: JSON.stringify({ rootKey: "d-probe", job_id: "no-such" }) });
    assert.equal(missing.status, 404);
  });
});

test("page vector cache: project filtering shares one dirs projection and writes patch it in place", async () => {
  await withLane(null, {}, async ({ svc }) => {
    const root = svc.rootForKey("d-probe");
    const a = root.writePage("default", "notes", "a", newPage("note", "甲", "正文甲", {}));
    const b = root.writePage("other", "notes", "b", newPage("note", "乙", "正文乙", {}));
    root.db.setPageVector(a, "model-new", new Float32Array([1, 0]));
    root.db.setPageVector(b, "model-new", new Float32Array([0, 1]));
    let reads = 0;
    const raw = root.db.db as unknown as { prepare: (sql: string) => unknown };
    const origPrepare = raw.prepare.bind(root.db.db);
    raw.prepare = (sql: string) => {
      if (/^\s*SELECT\b/i.test(sql) && String(sql).includes("FROM page_vectors")) reads += 1;
      return origPrepare(sql);
    };
    const filtered = root.db.pageVectorsForPageDirs("model-new", ["notes"], ["default"]);
    assert.deepEqual(filtered.map((r) => r.page_rel), [a]);
    const all = root.db.pageVectorsForPageDirs("model-new", ["notes"], null);
    assert.equal(all.length, 2);
    assert.equal(reads, 1, "project filter is applied in memory over one cached dirs projection");
    // Incremental write patches the live cache (no synthetic DB read).
    const c = root.writePage("default", "notes", "c", newPage("note", "丙", "正文丙", {}));
    root.db.setPageVector(c, "model-new", new Float32Array([0.5, 0.5]));
    const afterSet = root.db.pageVectorsForPageDirs("model-new", ["notes"], ["default"]);
    assert.deepEqual(afterSet.map((r) => r.page_rel).sort(), [a, c].sort());
    assert.equal(reads, 1, "setPageVector patched the cached rows without clearing");
    root.db.dropPageVector(c);
    const afterDrop = root.db.pageVectorsForPageDirs("model-new", ["notes"], ["default"]);
    assert.deepEqual(afterDrop.map((r) => r.page_rel), [a]);
    assert.equal(reads, 1, "dropPageVector removed the row in place without clearing");
  });
});

test("page vector cache: async cold load avoids the sync bridge and an expired entry serves stale while refreshing", async () => {
  await withLane(null, { FD_MEMORY_VECTOR_CACHE_TTL_MS: "60" }, async ({ svc }) => {
    const root = svc.rootForKey("d-probe");
    const a = root.writePage("default", "notes", "a", newPage("note", "甲", "正文甲", {}));
    root.db.setPageVector(a, "model-new", new Float32Array([1, 0]));
    let syncVectorReads = 0;
    const raw = root.db.db as unknown as { prepare: (sql: string) => unknown };
    const origPrepare = raw.prepare.bind(root.db.db);
    raw.prepare = (sql: string) => {
      if (/^\s*SELECT\b/i.test(sql) && String(sql).includes("FROM page_vectors")) syncVectorReads += 1;
      return origPrepare(sql);
    };
    const first = await root.db.pageVectorsForPageDirsAsync("model-new", ["notes"], null);
    assert.deepEqual(first.map((r) => r.page_rel), [a]);
    assert.equal(syncVectorReads, 0, "cold async load uses the non-blocking pg lane, not the sync bridge");

    // A cross-process-style writer bypasses this RootDb's in-place cache patch.
    const b = root.writePage("default", "notes", "b", newPage("note", "乙", "正文乙", {}));
    const vec = new Float32Array([0, 1]);
    root.db.db
      .prepare("INSERT INTO page_vectors (page_rel, model, dim, vector) VALUES (?,?,?,?) ON CONFLICT(root_key, page_rel) DO UPDATE SET model=excluded.model, dim=excluded.dim, vector=excluded.vector")
      .run(b, "model-new", 2, Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength));
    await new Promise((r) => setTimeout(r, 90));

    const stale = await root.db.pageVectorsForPageDirsAsync("model-new", ["notes"], null);
    assert.deepEqual(stale.map((r) => r.page_rel), [a], "expired cache returns its stale projection immediately");
    for (let i = 0; i < 100; i++) {
      await new Promise((r) => setTimeout(r, 20));
      const after = await root.db.pageVectorsForPageDirsAsync("model-new", ["notes"], null);
      if (after.some((r) => r.page_rel === b)) break;
    }
    const refreshed = await root.db.pageVectorsForPageDirsAsync("model-new", ["notes"], null);
    assert.deepEqual(refreshed.map((r) => r.page_rel).sort(), [a, b].sort(), "background refresh swaps in the new rows");
    assert.equal(syncVectorReads, 0, "refresh stays off the sync bridge");
  });
});

test("vector maintenance scope: only opened roots and the allowlist by default, never every owner dir", async () => {
  const makeOwner = (data: string, rootKey: string, when: Date): void => {
    const dirs = ["", "wiki", join("wiki", "default"), join("wiki", "default", "notes")];
    for (const d of dirs) mkdirSync(join(data, "owners", rootKey, d), { recursive: true });
    for (const d of dirs) utimesSync(join(data, "owners", rootKey, d), when, when);
  };
  await withLane(null, { FD_MEMORY_VECTOR_SYNC_ROOTS: "d-allowed", FD_MEMORY_VECTOR_SYNC_INITIAL_MS: "" }, async ({ svc, data }) => {
    const old = new Date(Date.now() - 10 * 86_400_000);
    makeOwner(data, "d-old", old);
    makeOwner(data, "d-recent", new Date());
    svc.rootForKey("d-open");
    const scope = (svc as unknown as { vectorScopeRoots(): string[] }).vectorScopeRoots();
    assert.ok(scope.includes("d-open"), "opened root is in scope");
    assert.ok(scope.includes("d-allowed"), "explicit allowlist is in scope");
    assert.ok(!scope.includes("d-old"), "old owner dir is not scanned");
    assert.ok(!scope.includes("d-recent"), "recent-mtime scan is opt-in (default off)");
  });
  await withLane(null, { FD_MEMORY_VECTOR_SYNC_RECENT_DAYS: "2", FD_MEMORY_VECTOR_SYNC_INITIAL_MS: "" }, async ({ svc, data }) => {
    makeOwner(data, "d-old", new Date(Date.now() - 10 * 86_400_000));
    makeOwner(data, "d-recent", new Date());
    const scope = (svc as unknown as { vectorScopeRoots(): string[] }).vectorScopeRoots();
    assert.ok(scope.includes("d-recent"), "opt-in recent-activity scan picks fresh owner dirs");
    assert.ok(!scope.includes("d-old"), "opt-in scan still skips stale owner dirs");
  });
});
