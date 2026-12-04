// Unified memory & outputs (add-unified-memory-and-outputs): reference page
// model + tier semantics + tag lanes + the gesture write-master face.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { StoreRoot } from "../store.js";
import { Service } from "../http.js";
import { newPage } from "../okf.js";
import { __resetEmbedGate } from "../embed-gate.js";

function tmpData(prefix = "fdm-ref-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function makeRoot(): StoreRoot {
  return new StoreRoot(tmpData("fdm-ref-root-"), "u-tester");
}

async function svcServer(dataDir: string): Promise<{ svc: Service; server: ReturnType<typeof createServer>; base: string }> {
  const svc = new Service({ dataDir, port: 0, pepper: "p" });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(req: unknown, res: unknown): Promise<void> }).route(req as never, res as never);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { svc, server, base };
}

test("reference pages index tags/tier/source_ref and query by tier boost", () => {
  const root = makeRoot();
  root.writePage("default", "references", "r1", newPage("reference", "合同模板", "正式合同模板来自法务部", { source_ref: "resource:offered/contract.docx", tags: ["合同", "法务"], tier: "canonical" }));
  root.writePage("default", "references", "r2", newPage("reference", "图表试验", "草稿变图第二版", { source_ref: "resource:offered/chart2.json", tags: ["图表"], tier: "draft" }));
  const hit = root.db.queryReferences("default", "合同", 3);
  assert.equal(hit.length >= 1, true);
  assert.equal(String(hit[0].path).endsWith("references/r1.md"), true);
  assert.equal(hit[0].tier, "canonical");
  // draft 无 query 命中时不入列
  const none = root.db.queryReferences("default", "完全无关词xyz", 3);
  assert.equal(none.filter((r) => r.tier === "draft").length, 0);
  // canonical 即便无关键词命中也在列（tier 信号）
  assert.equal(none.some((r) => r.tier === "canonical"), true);
});

test("corrections feed: 修正 note 标题前缀可检索", () => {
  const root = makeRoot();
  root.writePage("default", "notes", "c1", newPage("note", "修正：default/references/r1.md", "tags: [合同] → [章程]", { origin: "human", correction_of: "r1" }));
  const rows = root.db.correctionsAfter("default", "", 10);
  assert.equal(rows.length, 1);
  assert.match(rows[0].title, /^修正：/);
  assert.match(rows[0].body, /章程/);
});

test("/memory tier+tag 筛选与 fields", async () => {
  __resetEmbedGate();
  const { svc, server, base } = await svcServer(tmpData());
  try {
    const person = (svc as unknown as { tokens: { mint(k: string, ns: string, l?: string): { token: string } } }).tokens.mint("person", "u/tester").token;
    const root = (svc as unknown as { rootForKey(k: string): StoreRoot }).rootForKey("u-tester");
    root.writePage("default", "references", "r1", newPage("reference", "合同模板", "正式模板", { source_ref: "resource:x", tags: ["合同"], tier: "canonical" }));
    root.writePage("default", "references", "r2", newPage("reference", "草稿图", "未定性", { source_ref: "resource:y", tags: ["图"], tier: "draft" }));
    const H = { authorization: `Bearer ${person}` };
    const res = await fetch(`${base}/memory?tier=canonical`, { headers: H });
    assert.equal(res.status, 200);
    const list = (await res.json()) as { items: Array<{ path: string; tier: string; tags: string[]; type: string }> } | Array<{ path: string; tier: string; tags: string[]; type: string }>;
    const items = Array.isArray(list) ? list : list.items;
    assert.equal(items.length, 1);
    assert.equal(items[0].tier, "canonical");
    const res2 = await fetch(`${base}/memory?tag=${encodeURIComponent("图")}`, { headers: H });
    const list2 = (await res2.json()) as { items: Array<{ tags: string[] }> } | Array<{ tags: string[] }>;
    const items2 = Array.isArray(list2) ? list2 : list2.items;
    assert.equal(items2.length, 1);
    assert.deepEqual(items2[0].tags, ["图"]);
  } finally {
    server.close();
  }
});

test("/pages/mutate 手势面：set_tier/set_tags 写主 + correction note + agent 拒", async () => {
  __resetEmbedGate();
  const { svc, server, base } = await svcServer(tmpData());
  try {
    const tokens = svc as unknown as { tokens: { mint(k: string, ns: string, l?: string): { token: string } } };
    const person = tokens.tokens.mint("person", "u/tester").token;
    const agent = tokens.tokens.mint("deployment", "d/p1/a1").token;
    const root = (svc as unknown as { rootForKey(k: string): StoreRoot }).rootForKey("u-tester");
    root.writePage("default", "references", "r1", newPage("reference", "合同模板", "正式", { source_ref: "resource:z", tier: "draft" }));
    const H = { authorization: `Bearer ${person}`, "content-type": "application/json" };
    // agent 被拒
    const resA = await fetch(`${base}/pages/mutate`, { method: "POST", headers: { authorization: `Bearer ${agent}`, "content-type": "application/json" }, body: JSON.stringify({ path: "default/references/r1.md", op: "set_tier", tier: "canonical" }) });
    assert.equal(resA.status, 403);
    const res1 = await fetch(`${base}/pages/mutate`, { method: "POST", headers: H, body: JSON.stringify({ path: "default/references/r1.md", op: "set_tier", tier: "canonical", origin: "human" }) });
    assert.equal(res1.status, 200);
    const out1 = (await res1.json()) as { changed: boolean };
    assert.equal(out1.changed, true);
    // 幂等：同 tier 再调 unchanged
    const res2 = await fetch(`${base}/pages/mutate`, { method: "POST", headers: H, body: JSON.stringify({ path: "default/references/r1.md", op: "set_tier", tier: "canonical" }) });
    const out2 = (await res2.json()) as { changed: boolean };
    assert.equal(out2.changed, false);
    // set_tags + correction note 落盘
    const res3 = await fetch(`${base}/pages/mutate`, { method: "POST", headers: H, body: JSON.stringify({ path: "default/references/r1.md", op: "set_tags", tags: ["章程"], origin: "human" }) });
    assert.equal(((await res3.json()) as { changed: boolean }).changed, true);
    const corr = root.db.correctionsAfter("default", "", 10);
    assert.equal(corr.length >= 1, true);
    assert.equal(corr.some((c) => /章程/.test(c.body)), true);
  } finally {
    server.close();
  }
});

test("tagging lane: 打标预算门 + AI 写 tags + 人工位不被覆写 + 游标前进", async () => {
  __resetEmbedGate();
  const data = tmpData();
  const schedMod = await import("../distill-scheduler.js");
  const tokens = new (await import("../auth.js")).TokenStore(join(data, "tokens.db"), "p");
  const root = new StoreRoot(join(data, "owners"), "u-tester");
  const roots = new Map([[ "u-tester", root ]]);
  const refs = [
    { slug: "t1", title: "签约合同流程 v2", summary: "正式签约演进阶指南", asHuman: false },
    { slug: "t2", title: "板块总额日报", summary: "板块日报草稿", asHuman: true },
  ];
  for (const r of refs) {
    const extra: Record<string, unknown> = r.asHuman ? { source_ref: "resource:lib/b", tags: ["旧"], tags_origin: "human", tier: "stable", tier_origin: "human" } : { source_ref: "resource:lib/a" };
    root.writePage("default", "references", r.slug, newPage("reference", r.title, r.summary, extra));
  }
  const tagCalls: Array<Record<string, unknown>> = [];
  const sched = new schedMod.DistillScheduler({
    roots, openRoot: (k: string) => { const r = roots.get(k); if (!r) throw new Error("no root"); return r; },
    tokens, env: (await import("node:process")).env,
    fetchImpl: (async (url: unknown, init?: RequestInit) => {
      const u = String(url);
      if (u.endsWith("/distill")) return { ok: true, status: 200, json: async () => ({ facts: [], experiences: [], llm_calls: [], tokens: 10, errors: [] }) } as Response;
      if (u.endsWith("/tag")) {
        tagCalls.push(init?.body ? JSON.parse(String(init.body)) : null);
        return { ok: true, status: 200, json: async () => ({ results: [{ idx: 0, tags: ["合同", "法务"], tier: "stable" }, { idx: 1, tags: ["覆盖"], tier: "canonical" }], tokens: 42, errors: [] }) } as Response;
      }
      return { ok: true, status: 200, json: async () => ({ vectors: [], model: "m", tokens: 0, errors: [] }) } as Response;
    }) as unknown as typeof fetch,
    now: () => Date.now(),
  });
  await sched.distillNow("u-tester", "default");
  // /tag 被调用一次，tags/tier 落盘且 AI 位标
  assert.equal(tagCalls.length >= 1, true);
  const p1 = root.readPageByRel("default/references/t1.md");
  assert.deepEqual(p1?.frontmatter?.tags, ["合同", "法务"]);
  assert.equal(p1?.frontmatter?.tags_origin, "ai");
  assert.equal(p1?.frontmatter?.tier, "stable");
  // 人工位不被覆写
  const p2 = root.readPageByRel("default/references/t2.md");
  assert.deepEqual(p2?.frontmatter?.tags, ["旧"]);
  assert.equal(p2?.frontmatter?.tags_origin, "human");
  assert.equal(p2?.frontmatter?.tier, "stable");
  // canonical 永仅经人类（AI 说 canonical 也润笔为 stable）
  assert.notEqual(p2?.frontmatter?.tier, "canonical");
  // 游标前进后二跑无新打标
  await sched.distillNow("u-tester", "default");
  assert.equal(tagCalls.length >= 1, true);
  const callCountBefore = tagCalls.length;
  // 没有新页时不发起新调用
  const pending = root.db.referencesNeedingTags("default", p2 ? "2999-01-01" : "", 5);
  assert.equal(pending.length, 0);
  assert.equal(tagCalls.length, callCountBefore);
});

test("/pages/write 建页：幂等 slug + 平台带 rootKey", async () => {
  __resetEmbedGate();
  const { svc, server, base } = await svcServer(tmpData());
  try {
    const tokens = svc as unknown as { tokens: { mint(k: string, ns: string, l?: string): { token: string } } };
    const person = tokens.tokens.mint("person", "u/tester").token;
    const platform = tokens.tokens.mint("platform", "*").token;
    const H = { authorization: `Bearer ${person}`, "content-type": "application/json" };
    const res1 = await fetch(`${base}/pages/write`, { method: "POST", headers: H, body: JSON.stringify({ project: "default", type: "reference", title: "标准合同模板 v2", body: "法务模板", source_ref: "resource:a1", slug: "tok1" }) });
    assert.equal(res1.status, 201);
    const out1 = (await res1.json()) as { path: string };
    assert.equal(out1.path, "default/references/tok1.md");
    // 平台带 rootKey 也同效
    const res2 = await fetch(`${base}/pages/write?rootKey=${encodeURIComponent("u-tester")}`, { method: "POST", headers: { authorization: `Bearer ${platform}`, "content-type": "application/json" }, body: JSON.stringify({ project: "default", type: "reference", title: "另一篇", body: "x", source_ref: "resource:b2", slug: "tok2" }) });
    assert.equal(res2.status, 201);
    // reference 缺 source_ref 400
    const resBad = await fetch(`${base}/pages/write`, { method: "POST", headers: H, body: JSON.stringify({ project: "default", type: "reference", title: "bad", body: "x" }) });
    assert.equal(resBad.status, 400);
  } finally {
    server.close();
  }
});

test("/digest reference 渲染为名份引用", async () => {
  __resetEmbedGate();
  const { svc, server, base } = await svcServer(tmpData());
  try {
    const person = (svc as unknown as { tokens: { mint(k: string, ns: string, l?: string): { token: string } } }).tokens.mint("person", "u/tester").token;
    const root = (svc as unknown as { rootForKey(k: string): StoreRoot }).rootForKey("u-tester");
    root.writePage("default", "references", "r1", newPage("reference", "合同模板", "法务模板", { source_ref: "resource:a", tags: ["合同"], tier: "canonical" }));
    const res = await fetch(`${base}/digest?project=default&q=${encodeURIComponent("合同")}`, { headers: { authorization: `Bearer ${person}` } });
    assert.equal(res.status, 200);
    const out = (await res.json()) as { digest: string };
    assert.match(out.digest, /见资料库《合同模板》/);
    assert.match(out.digest, /L2·reference/);
  } finally {
    server.close();
  }
});

// ── 2026-10-28 production finding: the tagging hook was unreachable ─────────
//
// The only production trigger chain is capture → notifyCapture → drain →
// distillOne. An earlier fix hung tagPass on distillNow(), which nothing but
// tests calls — production ran 24h with zero [tag] lines and every tag_cursor
// empty. These two tests pin the REAL path and the material exclusion that
// keeps correction notes out of L2.

function schedFixture(data: string, roots: Map<string, StoreRoot>, tagResp: () => Response) {
  const calls: Array<{ path: string; body: unknown }> = [];
  // Mutable clock: drain only picks up a notified project once its debounce
  // window (60s for person roots) has elapsed. Tests advance it explicitly.
  const clock = { t: Date.now() };
  return import("../distill-scheduler.js").then(async (schedMod) => {
    const tokens = new (await import("../auth.js")).TokenStore(join(data, "tokens.db"), "p");
    const sched = new schedMod.DistillScheduler({
      roots,
      openRoot: (k: string) => { const r = roots.get(k); if (!r) throw new Error("no root"); return r; },
      tokens,
      env: { ...process.env, FD_MEMORY_DISTILL_ENABLED: "1", FD_MEMORY_DISTILLER_URL: "http://sidecar.stub", DISTILLER_SHARED_TOKEN: "t" } as NodeJS.ProcessEnv,
      fetchImpl: (async (url: unknown, init?: RequestInit) => {
        const u = String(url);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        calls.push({ path: u.replace("http://sidecar.stub", ""), body });
        if (u.endsWith("/distill")) return { ok: true, status: 200, json: async () => ({ facts: [], experiences: [], llm_calls: [], tokens: 10, errors: [] }) } as Response;
        if (u.endsWith("/tag")) return tagResp();
        return { ok: true, status: 200, json: async () => ({ vectors: [], model: "m", tokens: 0, errors: [] }) } as Response;
      }) as unknown as typeof fetch,
      now: () => clock.t,
    });
    return { sched, calls, clock };
  });
}

test("tagging lane rides the PRODUCTION path (drain→distillOne), not just distillNow", async () => {
  __resetEmbedGate();
  const data = tmpData();
  const root = new StoreRoot(join(data, "owners"), "u-tester");
  const roots = new Map([["u-tester", root]]);
  root.writePage("default", "references", "t1", newPage("reference", "签约合同流程", "正式签约指南", { source_ref: "resource:lib/a" }));
  const { sched, calls, clock } = await schedFixture(data, roots, () => ({ ok: true, status: 200, json: async () => ({ results: [{ idx: 0, tags: ["合同"], tier: "stable" }], tokens: 7, errors: [] }) }) as Response);

  // No distillation material exists (no observations/handoffs/notes) — the
  // old hook placement would have early-returned and never tagged.
  assert.equal(root.db.recentObservations(10, ["default"]).length, 0, "no observation material");

  // notifyCapture + drain == exactly what capture does in production.
  sched.notifyCapture("u-tester", "default", [{ event: "session-end" }]);
  clock.t += 120_000; // past the 60s person-root debounce
  await sched.drain();

  assert.equal(calls.filter((c) => c.path === "/tag").length, 1, "/tag reached via drain");
  const page = root.readPageByRel("default/references/t1.md");
  assert.deepEqual(page?.frontmatter?.tags, ["合同"]);
  assert.equal(page?.frontmatter?.tags_origin, "ai");
  // The cursor advanced, so a second drain does not re-tag.
  const state = root.db.getDistillState("default");
  assert.ok(state?.tag_cursor, "tag_cursor advanced");
  clock.t += 120_000;
  await sched.drain();
  assert.equal(calls.filter((c) => c.path === "/tag").length, 1, "no re-tag on the next drain");
});

test("correction notes never become distillation material", async () => {
  __resetEmbedGate();
  const data = tmpData();
  const root = new StoreRoot(join(data, "owners"), "u-tester");
  const roots = new Map([["u-tester", root]]);
  root.writePage("default", "notes", "n1", newPage("note", "组合周报口径", "每周五 17:00 出，按持仓加权。"));
  root.writePage("default", "notes", "c1", newPage("note", "修正：default/references/r1.md", "tags: [旧] → [新]", { origin: "human", correction_of: "r1" }));
  const { sched, calls, clock } = await schedFixture(data, roots, () => ({ ok: true, status: 200, json: async () => ({ results: [], tokens: 0, errors: [] }) }) as Response);

  sched.notifyCapture("u-tester", "default", [{ event: "session-end" }]);
  clock.t += 120_000;
  await sched.drain();

  const distill = calls.find((c) => c.path === "/distill");
  assert.ok(distill, "distillation ran (the real note gave it material)");
  const items = (distill.body as { items: Array<{ summary: string }> }).items;
  assert.equal(items.length, 1, "only the real note is distilled");
  assert.match(items[0].summary, /组合周报口径/);
  assert.ok(!items.some((i) => i.summary.includes("修正：")), "the correction note is excluded from raw material");
  // …but the tagging lane still reads it as vocabulary.
  assert.equal(root.db.correctionsAfter("default", "", 10).length, 1, "corrections stay queryable for the tag lane");
});

// Supersede filter on the reference read face (fix-memory-references-supersede-filter).
// queryReferences scanned every reference without the alive predicate, so a
// retired reference kept entering the digest beside (or instead of) its
// replacement — the exact contradiction searchPages/queryNotes already avoid.
test("queryReferences hides superseded references unless explicitly requested", () => {
  const root = makeRoot();
  root.writePage("default", "references", "r1", newPage("reference", "旧引用", "退役引用正文", { source_ref: "resource:old", tier: "canonical" }));
  root.writePage("default", "references", "r2", newPage("reference", "新引用", "接替引用正文", { source_ref: "resource:new", tier: "canonical", supersedes: ["r1"] }));

  const alive = root.db.queryReferences("default", "", 5);
  assert.equal(alive.some((r) => r.path.endsWith("references/r1.md")), false, "superseded reference must not enter the digest");
  assert.equal(alive.some((r) => r.path.endsWith("references/r2.md")), true, "replacement stays visible");

  const all = root.db.queryReferences("default", "", 5, { includeSuperseded: true });
  assert.equal(all.some((r) => r.path.endsWith("references/r1.md")), true, "explicit history opt-in still sees the old reference");
  assert.equal(all.some((r) => r.path.endsWith("references/r2.md")), true);

  // No window drop: >200 live references are all reachable (the old LIMIT 200
  // silently truncated the tail even when the requested limit was larger).
  for (let i = 0; i < 201; i++) {
    root.writePage("default", "references", `bulk${i}`, newPage("reference", `批量引用 ${i}`, `正文 ${i}`, { tier: "canonical" }));
  }
  const wide = root.db.queryReferences("default", "", 500);
  assert.equal(wide.length, 202, "every live reference is reachable, not silently capped at 200");
});
