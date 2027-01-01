// Domain memory mechanism primitives — vector, graph, temporal
// (us-mkf-code-memory / memory-knowledge-fabric-m3).
//
// Blueprint: memory-knowledge-fabric
//   A1  a profile declaring keyword+vector+graph resolves a zero-overlap
//       paraphrase through the vector seed face and returns graph-expanded
//       neighbours; the response names the applied mechanisms
//   A2  temporal: as_of reads the store as it stood then (old conclusion, not
//       the superseded one); without as_of the current conclusion is returned

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";
import { RECALL_MECHANISMS, validateMemoryProfile, effectiveMechanism, profileMechanisms, evaluateMemoryProfile } from "../memory-profile.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");
const RECIPES_DIR = fileURLToPath(new URL("../../docs/memory-recipes", import.meta.url));

const BASE_PROFILE = {
  schema: "memory-profile/1",
  name: "mech-probe",
  domain: "code",
  retention: { kind: "window", days: 30 },
  recallRelations: ["decision"],
  visibility: ["team"],
};

// --- registry: vector, graph, temporal are declared primitives ---------------

test("RECALL_MECHANISMS registers vector, graph and temporal and effectiveMechanism names the seed face", () => {
  for (const m of ["keyword", "semantic", "vector", "graph", "temporal"]) {
    assert.ok((RECALL_MECHANISMS as readonly string[]).includes(m), `RECALL_MECHANISMS is missing ${m}`);
  }
  const v = validateMemoryProfile({ ...BASE_PROFILE, mechanisms: ["keyword", "vector", "graph"] });
  assert.equal(v.ok, true);
  if (!v.ok) return;
  assert.deepEqual(profileMechanisms(v.profile), ["keyword", "vector", "graph"]);
  assert.equal(effectiveMechanism(v.profile), "vector");
  assert.equal(effectiveMechanism({ mechanisms: ["keyword", "semantic"] }), "semantic");
  assert.equal(effectiveMechanism({ mechanisms: ["graph", "temporal"] }), "keyword");

  const now = new Date("2027-01-01T00:00:00Z");
  const { report } = evaluateMemoryProfile(v.profile, [{
    path: "default/notes/x.md",
    metadata: { domain: "code", relation: "decision", audience: "team" },
    updated_at: now.toISOString(),
  }], now);
  assert.equal(report.mechanism, "vector");
  assert.ok(report.rule.includes("mechanisms=keyword|vector|graph"), report.rule);

  const bad = validateMemoryProfile({ ...BASE_PROFILE, mechanisms: ["keyword", "astrology"] });
  assert.equal(bad.ok, false);
  if (!bad.ok) assert.ok(bad.errors.some((e) => e.code === "profile_mechanisms_invalid"));
});

// --- vector: zero-overlap paraphrase + profile filtering ---------------------

const VECTOR_QUERY = "失败之后等待多久再试";

/** Scripted embed sidecar: concept axes, not lexical overlap. */
function embedOf(text: string): number[] {
  if (/backoff/i.test(text)) return [1, 0, 0, 0];
  if (/失败|等待|多久/.test(text)) return [0.98, 0.1, 0.05, 0];
  if (/咖啡/.test(text)) return [0, 1, 0, 0];
  return [0.1, 0.1, 0.8, 0.1];
}

test("a keyword+vector recipe recalls a zero-overlap paraphrase via the vector face and still applies profile filtering", async () => {
  const prevUrl = process.env.FD_MEMORY_DISTILLER_URL;
  const prevToken = process.env.DISTILLER_SHARED_TOKEN;
  const prevEmbed = process.env.FD_MEMORY_EMBED;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const texts = (JSON.parse(body) as { texts?: string[] }).texts ?? [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ vectors: texts.map(embedOf), model: "test-embed", tokens: 1 }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const data = mkdtempSync(join(tmpdir(), "fd-memory-mech-vector-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      root.ensureProject("default");
      const put = (slug: string, title: string, body: string, metadata: Record<string, unknown>) => root.writePage("default", "notes", slug, newPage("note", title, body, { metadata }));
      const code = { domain: "code", relation: "decision", audience: "team" };
      const a = put("backoff", "退避策略", "exponential backoff: retry delay doubles up to 30s", code);
      const b = put("coffee", "咖啡记录", "楼下咖啡和燕麦奶的记录", code);
      put("research", "研究摘录", "exponential backoff research note", { domain: "research", relation: "decision", audience: "team" });
      root.db.setPageVector(a, "test-embed", new Float32Array([1, 0, 0, 0]));
      root.db.setPageVector(b, "test-embed", new Float32Array([0, 1, 0, 0]));
      root.db.setPageVector("default/notes/research.md", "test-embed", new Float32Array([1, 0, 0, 0]));

      // Premise: the keyword face cannot find the paraphrase at all.
      assert.equal(root.db.searchPages(VECTOR_QUERY, 10, ["default"]).length, 0, "keyword search must return nothing for a zero-overlap paraphrase");

      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      const declare = tools.find((t) => t.name === "memory_profile_declare")!;
      const declared = declare.handler({ profile: { ...BASE_PROFILE, name: "vector-probe", mechanisms: ["keyword", "vector"] } }) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(declared.isError === true, false);

      // Unconfigured embed sidecar: named error, never a silent keyword fallback.
      delete process.env.FD_MEMORY_DISTILLER_URL;
      process.env.FD_MEMORY_EMBED = "on";
      const unavailableRaw = memQuery.handler({ q: VECTOR_QUERY, profile: "vector-probe" }) as Promise<{ isError?: boolean; content: Array<{ text: string }> }>;
      const unavailable = await unavailableRaw;
      assert.equal(unavailable.isError, true);
      const unErr = JSON.parse(unavailable.content[0].text) as { error: string; mechanism?: string };
      assert.equal(unErr.error, "vector_unavailable");
      assert.equal(unErr.mechanism, "vector");

      process.env.FD_MEMORY_DISTILLER_URL = `http://127.0.0.1:${port}`;
      process.env.DISTILLER_SHARED_TOKEN = "test-token";
      process.env.FD_MEMORY_EMBED = "on";
      const out = await (memQuery.handler({ q: VECTOR_QUERY, profile: "vector-probe" }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(out.isError === true, false, out.content?.[0]?.text);
      const body = JSON.parse(out.content[0].text) as {
        results: Array<{ path: string; metadata?: Record<string, unknown> }>;
        mechanism: string;
        applied_mechanisms: string[];
        vector: { model: string; dim: number; scanned: number; seeds: number };
        profile_report: { admitted: number; excludedTotal: number; message: string };
      };
      assert.equal(body.mechanism, "vector");
      assert.deepEqual(body.applied_mechanisms, ["keyword", "vector"]);
      assert.equal(body.vector.model, "test-embed");
      assert.equal(body.vector.dim, 4);
      assert.ok(body.vector.scanned >= 3, `scanned was ${body.vector.scanned}`);
      assert.equal(body.results[0].path, "default/notes/backoff.md", "the closest vector is first");
      assert.ok(body.results.every((r) => r.metadata?.domain === "code"), "the research page is filtered out by the profile");
      assert.ok(body.profile_report.excludedTotal >= 1, `excludedTotal was ${body.profile_report.excludedTotal}`);
      assert.ok(String(body.profile_report.message).includes("已按剖面 vector-probe 排除"), body.profile_report.message);

      // Shipped content-preference recipe still validates with the extended registry.
      const recipe = JSON.parse(readFileSync(join(RECIPES_DIR, "content-preference.profile.json"), "utf8"));
      assert.equal(validateMemoryProfile(recipe).ok, true);
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    if (prevUrl === undefined) delete process.env.FD_MEMORY_DISTILLER_URL; else process.env.FD_MEMORY_DISTILLER_URL = prevUrl;
    if (prevToken === undefined) delete process.env.DISTILLER_SHARED_TOKEN; else process.env.DISTILLER_SHARED_TOKEN = prevToken;
    if (prevEmbed === undefined) delete process.env.FD_MEMORY_EMBED; else process.env.FD_MEMORY_EMBED = prevEmbed;
    server.close();
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- graph: page_links expansion over admitted seeds -------------------------

test("a keyword+graph recipe expands from admitted seeds along page_links (2 hops) and counts excluded neighbours", () => {
  const data = mkdtempSync(join(tmpdir(), "fd-memory-mech-graph-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      root.ensureProject("default");
      const put = (slug: string, title: string, body: string, metadata: Record<string, unknown>) => root.writePage("default", "notes", slug, newPage("note", title, body, { metadata }));
      const code = { domain: "code", relation: "decision", audience: "team" };
      const seedRel = put("retry-decision", "重试策略决策", "决策：重试采用指数退避，涉及 `src/retry.ts`。", code);
      put("retry-gotcha", "退避参数踩坑", "踩坑：`src/retry.ts` 的上限写死 30 秒，同时依赖 `src/config.ts` 的配置。", code);
      put("config-note", "配置说明", "配置中心 `src/config.ts` 负责给重试模块提供上限。", code);
      put("other-domain", "别的领域笔记", "`src/retry.ts` 相关的外域记录，不属于本剖面。", { domain: "research", relation: "decision", audience: "team" });

      // Premise: keyword face sees the seed only; links connect seed → gotcha → config-note.
      assert.deepEqual(root.db.searchPages("指数退避", 10, ["default"]).map((r) => r.path), [seedRel]);
      assert.ok(root.db.readPageNeighbors(seedRel).length >= 1, "the shared backtick path must create a page_link");

      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      const declare = tools.find((t) => t.name === "memory_profile_declare")!;
      const declared = declare.handler({ profile: { ...BASE_PROFILE, name: "graph-probe", recallRelations: ["decision", "gotcha"], mechanisms: ["keyword", "graph"] } }) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(declared.isError === true, false);

      const raw = memQuery.handler({ q: "指数退避", profile: "graph-probe" }) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(typeof (raw as { then?: unknown }).then, "undefined", "keyword+graph stays synchronous");
      assert.equal(raw.isError === true, false);
      const body = JSON.parse(raw.content[0].text) as {
        results: Array<{ path: string }>;
        mechanism: string;
        applied_mechanisms: string[];
        graph: { seeds: number; neighbors: number; hops: number };
        profile_report: { excludedTotal: number; message: string };
      };
      const paths = body.results.map((r) => r.path).sort();
      assert.deepEqual(paths, ["default/notes/config-note.md", "default/notes/retry-decision.md", "default/notes/retry-gotcha.md"]);
      assert.ok(!paths.includes("default/notes/other-domain.md"), "a linked page from another domain is excluded, not returned");
      assert.equal(body.mechanism, "keyword");
      assert.deepEqual(body.applied_mechanisms, ["keyword", "graph"]);
      assert.equal(body.graph.hops, 2);
      // 3 neighbours added: gotcha (hop 1), config-note (hop 2) and the other-domain page (also a neighbour, then excluded by profile)
      assert.equal(body.graph.neighbors, 3);
      assert.ok(body.profile_report.excludedTotal >= 1);
      assert.ok(String(body.profile_report.message).includes("已按剖面 graph-probe 排除"), body.profile_report.message);
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- temporal: as_of reads the store as it stood then ------------------------

test("a keyword+temporal recipe honours as_of: old conclusion at as_of, revised conclusion without it", () => {
  const data = mkdtempSync(join(tmpdir(), "fd-memory-mech-temporal-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      root.ensureProject("default");
      const meta = { domain: "code", relation: "decision", audience: "team" };
      const oldAt = new Date(Date.now() - 3_600_000).toISOString();
      const asOf = new Date(Date.now() - 600_000).toISOString();
      root.writePage("default", "notes", "limit-a", newPage("note", "重试上限（旧）", "决策：重试上限 30 秒。", {
        generated: { by: "process:fd-memory/0.1", at: oldAt },
        metadata: meta,
      }));
      root.writePage("default", "notes", "limit-b", newPage("note", "重试上限（新）", "决策：重试上限改为 60 秒，旧结论已修订。", {
        metadata: meta,
        supersedes: ["limit-a"],
      }));

      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      const declare = tools.find((t) => t.name === "memory_profile_declare")!;
      const declared = declare.handler({ profile: { ...BASE_PROFILE, name: "temporal-probe", mechanisms: ["keyword", "temporal"] } }) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(declared.isError === true, false);

      // Today's view: only the revised conclusion is alive.
      const today = JSON.parse((memQuery.handler({ q: "重试上限", profile: "temporal-probe" }) as { content: Array<{ text: string }> }).content[0].text) as {
        results: Array<{ path: string }>;
        applied_mechanisms: string[];
      };
      assert.deepEqual(today.results.map((r) => r.path), ["default/notes/limit-b.md"]);
      assert.deepEqual(today.applied_mechanisms, ["keyword"], "temporal only applies when as_of is given");

      // As-of view: the store as it stood an hour ago — old conclusion visible, revision not yet written.
      const then = JSON.parse((memQuery.handler({ q: "重试上限", profile: "temporal-probe", as_of: asOf }) as { content: Array<{ text: string }> }).content[0].text) as {
        results: Array<{ path: string; superseded_by?: string | null }>;
        applied_mechanisms: string[];
        temporal: { as_of: string };
      };
      assert.deepEqual(then.results.map((r) => r.path), ["default/notes/limit-a.md"]);
      assert.deepEqual(then.applied_mechanisms, ["keyword", "temporal"]);
      assert.equal(then.temporal.as_of, asOf);
      assert.equal(then.results[0].superseded_by, "default/notes/limit-b.md", "the as-of view shows what became of it");
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
