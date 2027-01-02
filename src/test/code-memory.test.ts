// Code memory: symbol graph indexer + `code-repo` profile recall
// (us-mkf-code-memory / memory-knowledge-fabric-m3).
//
// Blueprint: memory-knowledge-fabric
//   A1  a code-domain profile declaring keyword+vector+graph recalls symbols
//       through the indexed symbol graph (defines/contains/calls/imports)
//   A2  an incremental re-index skips unchanged files, refreshes changed ones
//       and drops removed files — the graph edges follow
//   A3  the repo-map view is token-budgeted (budget_tokens / used_tokens /
//       truncated) and the shipped code-repo recipe validates

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";
import { validateMemoryProfile } from "../memory-profile.js";
import { indexCodeRepo, loadCodeSymbols, codeVectorKey, parseCodeFile, buildCodeEdges, CodeVectorModelConflictError } from "../code-index.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");
const RECIPES_DIR = fileURLToPath(new URL("../../docs/memory-recipes", import.meta.url));
const CLI = fileURLToPath(new URL("../index.js", import.meta.url));

const RETRY_TS = `import { sleep } from "./util.js";

// 带指数退避的重试：失败后等待，最多重试 tries 次
export function withRetry(fn: () => Promise<void>) {
  return retryLoop(fn, 3);
}

export function retryLoop(fn: () => Promise<void>, tries: number) {
  const wait = computeBackoff(tries);
  return sleep(wait).then(fn);
}

export class RetryClient {
  constructor(private base: string) {}
  async fetchWithRetry(path: string) {
    return withRetry(() => this.get(path));
  }
  private get(path: string) {
    return fetch(this.base + path);
  }
}

export const computeBackoff = (n: number) => Math.pow(2, n) * 100;
`;

const UTIL_TS = `export async function sleep(ms: number) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
`;

const UNRELATED_TS = `export function weekendReport(rows: string[]) {
  return rows.filter((r) => r.includes("ok"));
}
`;

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "fd-memory-code-repo-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "retry.ts"), RETRY_TS);
  writeFileSync(join(dir, "src", "util.ts"), UTIL_TS);
  writeFileSync(join(dir, "src", "unrelated.ts"), UNRELATED_TS);
  return dir;
}

type Edge = { from_ref: string; to_ref: string; relation: string };

function edgesOf(root: StoreRoot, repo: string): Edge[] {
  return root.db.db.prepare("SELECT from_ref, to_ref, relation FROM code_edges WHERE repo=? ORDER BY from_ref, relation, to_ref").all(repo) as unknown as Edge[];
}

async function withRoot<T>(fn: (root: StoreRoot, scope: ReturnType<TokenStore["verify"]> & object) => Promise<T> | T): Promise<T> {
  const data = mkdtempSync(join(tmpdir(), "fd-memory-code-root-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      return await fn(root, scope);
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function declare(tools: ReturnType<typeof buildTools>, profile: Record<string, unknown>): void {
  const declareTool = tools.find((t) => t.name === "memory_profile_declare")!;
  const res = declareTool.handler({ profile }) as { content: Array<{ text: string }>; isError?: boolean };
  assert.equal(res.isError === true, false, res.content?.[0]?.text);
}

function startEmbedServer(embed: (text: string) => number[]): Promise<{ port: number; close: () => void }> {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const texts = (JSON.parse(body) as { texts?: string[] }).texts ?? [];
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ vectors: texts.map(embed), model: "test-embed", tokens: 1 }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ port: (server.address() as { port: number }).port, close: () => server.close() });
    });
  });
}

test("code-index parses TS symbols, resolves relative imports and is incremental by file sha", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root, scope) => {
      const now = new Date("2027-01-01T00:00:00Z");
      const s1 = await indexCodeRepo(root, repoDir, { repo: "demo", now });
      assert.equal(s1.repo, "demo");
      assert.equal(s1.filesScanned, 3);
      assert.equal(s1.filesChanged, 3);
      assert.equal(s1.filesRemoved, 0);
      assert.ok(s1.symbols >= 6, `symbols=${s1.symbols}`);
      assert.ok(s1.edges >= 6, `edges=${s1.edges}`);

      const syms = loadCodeSymbols(root, "demo");
      const byId = new Map(syms.map((s) => [s.symId, s]));
      for (const id of [
        "src/retry.ts#withRetry",
        "src/retry.ts#retryLoop",
        "src/retry.ts#computeBackoff",
        "src/retry.ts#RetryClient",
        "src/retry.ts#RetryClient.fetchWithRetry",
        "src/util.ts#sleep",
      ]) {
        assert.ok(byId.has(id), `missing symbol ${id}`);
      }
      assert.equal(byId.get("src/retry.ts#RetryClient.fetchWithRetry")!.kind, "method");
      assert.equal(byId.get("src/retry.ts#RetryClient.fetchWithRetry")!.parent, "RetryClient");
      assert.ok(byId.get("src/retry.ts#retryLoop")!.startLine >= 8, "line numbers are 1-based");
      assert.ok(byId.get("src/retry.ts#retryLoop")!.calls.includes("computeBackoff"));

      const edges = edgesOf(root, "demo");
      const has = (from: string, to: string, relation: string) =>
        edgesOf(root, "demo").some((e) => e.from_ref === from && e.to_ref === to && e.relation === relation);
      assert.ok(has("file:src/retry.ts", "file:src/util.ts", "imports"), "relative import ./util.js resolves to src/util.ts");
      assert.ok(has("file:src/retry.ts", "sym:src/retry.ts#withRetry", "defines"));
      assert.ok(has("sym:src/retry.ts#RetryClient", "sym:src/retry.ts#RetryClient.fetchWithRetry", "contains"));
      assert.ok(has("sym:src/retry.ts#withRetry", "sym:src/retry.ts#retryLoop", "calls"));
      assert.ok(has("sym:src/retry.ts#retryLoop", "sym:src/retry.ts#computeBackoff", "calls"));
      assert.ok(has("sym:src/retry.ts#RetryClient.fetchWithRetry", "sym:src/retry.ts#withRetry", "calls"));
      assert.ok(has("sym:src/retry.ts#RetryClient.fetchWithRetry", "sym:src/retry.ts#RetryClient.get", "calls"));

      // Unchanged repository: every file is skipped, edges stay intact.
      const s2 = await indexCodeRepo(root, repoDir, { repo: "demo", now });
      assert.equal(s2.filesChanged, 0);
      assert.equal(s2.filesUnchanged, 3);
      assert.equal(s2.filesRemoved, 0);
      assert.equal(s2.symbols, 0);
      assert.equal(s2.edges, s1.edges);

      // One file changes: only that file is re-parsed; the new function joins the graph.
      writeFileSync(join(repoDir, "src", "retry.ts"), RETRY_TS + `\nexport function cancelRetry(n: number) {\n  return retryLoop(async () => {}, n);\n}\n`);
      const s3 = await indexCodeRepo(root, repoDir, { repo: "demo", now });
      assert.equal(s3.filesChanged, 1);
      assert.equal(s3.filesUnchanged, 2);
      assert.ok(s3.symbols >= 1, `changed file re-indexed its symbols (${s3.symbols})`);
      assert.ok(has("sym:src/retry.ts#cancelRetry", "sym:src/retry.ts#retryLoop", "calls"), "new symbol got its call edge");
      assert.equal(loadCodeSymbols(root, "demo").filter((s) => s.name === "cancelRetry").length, 1, "no duplicate symbols after re-index");

      // One file deleted: symbols, file row and edges referencing it are gone.
      unlinkSync(join(repoDir, "src", "unrelated.ts"));
      const s4 = await indexCodeRepo(root, repoDir, { repo: "demo", now });
      assert.equal(s4.filesRemoved, 1);
      assert.equal(loadCodeSymbols(root, "demo").some((s) => s.symId.includes("unrelated.ts")), false);
      assert.equal(edgesOf(root, "demo").some((e) => e.from_ref.includes("unrelated.ts") || e.to_ref.includes("unrelated.ts")), false);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("memory_query profile=code-repo-kg recalls through the symbol graph and honours the repo-map token budget", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root, scope) => {
      await indexCodeRepo(root, repoDir, { repo: "demo", now: new Date("2027-01-01T00:00:00Z") });
      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      declare(tools, {
        schema: "memory-profile/1",
        name: "code-repo-kg",
        domain: "code",
        subject: "code",
        retention: { kind: "decay", halfLifeDays: 90, floor: 0.1 },
        recallRelations: ["definition", "call", "reference"],
        visibility: ["team"],
        mechanisms: ["keyword", "graph"],
      });

      const out = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kg", limit: 10 }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(out.isError === true, false, out.content?.[0]?.text);
      const body = JSON.parse(out.content[0].text) as {
        results: Array<{ ref: string; name: string; path: string; sources: string[]; via?: Array<{ relation: string; hop: number }> }>;
        mechanism: string;
        applied_mechanisms: string[];
        code: { keyword: { tokens: string[]; candidates: number }; graph: { seeds: number; neighbors: number; hops: number; incoming: number; outgoing: number; ranking?: string }; budget_tokens: number; used_tokens: number; repos: string[]; unindexed: boolean };
        truncated: boolean;
      };
      assert.equal(body.mechanism, "keyword");
      assert.ok(body.applied_mechanisms.includes("keyword"));
      assert.ok(body.applied_mechanisms.includes("graph"));
      assert.equal(body.results[0].ref, "demo/src/retry.ts#computeBackoff");
      assert.ok(body.results[0].sources.includes("keyword"));
      const names = body.results.map((r) => r.name);
      assert.ok(names.includes("retryLoop"), `callers expand via graph: ${names.join(",")}`);
      assert.ok(names.includes("withRetry"), `second-hop callers expand via graph: ${names.join(",")}`);
      const withRetry = body.results.find((r) => r.name === "withRetry")!;
      assert.ok(withRetry.sources.includes("graph"), `withRetry must be graph-only: ${withRetry.sources.join(",")}`);
      assert.ok(!withRetry.sources.includes("keyword"), "premise: withRetry has no keyword overlap with computeBackoff");
      assert.ok(withRetry.via?.some((v) => v.relation === "calls" && v.hop === 2), JSON.stringify(withRetry.via));
      assert.ok(body.code.graph.neighbors >= 2, JSON.stringify(body.code.graph));
      assert.ok(body.code.graph.incoming + body.code.graph.outgoing >= 2);
      assert.equal(body.code.unindexed, false);

      // Token budget: a tiny budget admits fewer hits and marks the view truncated.
      const tight = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kg", limit: 10, budget: 80 }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(tight.isError === true, false, tight.content?.[0]?.text);
      const tb = JSON.parse(tight.content[0].text) as { results: unknown[]; truncated: boolean; code: { budget_tokens: number; used_tokens: number } };
      assert.equal(tb.truncated, true);
      assert.ok(tb.results.length < body.results.length, "tight budget returns fewer hits");
      assert.ok(tb.code.used_tokens <= tb.code.budget_tokens, `${tb.code.used_tokens} <= ${tb.code.budget_tokens}`);

      // Repo filter: an unknown repo name yields an empty, unindexed view instead of foreign symbols.
      const other = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kg", repo: "nope" }) as Promise<{ content: Array<{ text: string }> }>);
      const ob = JSON.parse(other.content[0].text) as { results: unknown[]; code: { unindexed: boolean } };
      assert.equal(ob.results.length, 0);

      // PPR is wired through MCP as an opt-in graph_ranking; default stays ego
      // and invalid values fail loudly instead of silently falling back.
      assert.equal(body.code.graph.ranking, "ego");
      const pprRes = await (memQuery.handler({
        q: "computeBackoff", profile: "code-repo-kg", limit: 10, graph_ranking: "ppr", graph_weight: 0.25,
      }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(pprRes.isError === true, false, pprRes.content?.[0]?.text);
      const pb = JSON.parse(pprRes.content[0].text) as { results: Array<{ name: string; sources: string[] }>; code: { graph: { ranking?: string; neighbors: number } } };
      assert.equal(pb.code.graph.ranking, "ppr");
      assert.ok(pb.results.some((r) => r.name === "computeBackoff"), "PPR recall keeps the keyword seed");
      const bad = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kg", graph_ranking: "bogus" }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(bad.isError, true);
      assert.match(bad.content[0].text, /invalid_graph_ranking/);
      const badWeight = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kg", graph_weight: -1 }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(badWeight.isError, true);
      assert.match(badWeight.content[0].text, /invalid_graph_weight/);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("the shipped code-repo recipe recalls a zero-overlap paraphrase via code vectors and degrades loudly without an embedder", async () => {
  const prevUrl = process.env.FD_MEMORY_DISTILLER_URL;
  const prevToken = process.env.DISTILLER_SHARED_TOKEN;
  const prevEmbed = process.env.FD_MEMORY_EMBED;

  const recipe = JSON.parse(readFileSync(join(RECIPES_DIR, "code-repo.profile.json"), "utf8"));
  const v = validateMemoryProfile(recipe);
  assert.equal(v.ok, true, JSON.stringify(v));
  assert.equal((recipe as { subject?: string }).subject, "code");
  assert.deepEqual(recipe.mechanisms, ["keyword", "vector", "graph", "temporal"]);

  // Scripted embed sidecar: concept axes, no lexical overlap with the query.
  const embedOf = (text: string): number[] => {
    if (/computeBackoff|Math\.pow|指数退避/.test(text)) return [1, 0, 0, 0];
    if (/retryLoop|cancelRetry/.test(text)) return [0, 1, 0, 0];
    if (/waiting|delay|等待多久/.test(text)) return [0.97, 0.05, 0.02, 0];
    return [0.05, 0.05, 0.95, 0];
  };
  const server = await startEmbedServer(embedOf);
  const repoDir = makeRepo();
  try {
    process.env.FD_MEMORY_DISTILLER_URL = `http://127.0.0.1:${server.port}`;
    process.env.DISTILLER_SHARED_TOKEN = "test-token";
    process.env.FD_MEMORY_EMBED = "on";
    await withRoot(async (root, scope) => {
      const embed = async (texts: string[]) => {
        const res = await fetch(`http://127.0.0.1:${server.port}/embed`, {
          method: "POST",
          headers: { "content-type": "application/json", authorization: "Bearer test-token" },
          body: JSON.stringify({ texts }),
        });
        return (await res.json()) as { vectors: number[][]; model: string; tokens: number };
      };
      const st = await indexCodeRepo(root, repoDir, { repo: "demo", embed });
      assert.ok(st.vectors >= 6, `vectors=${st.vectors}`);
      assert.equal(st.vectorsSkipped, 0);
      assert.ok(root.db.getPageVector(codeVectorKey("demo", "src/retry.ts#computeBackoff")), "symbol vector stored under code:<repo>@<sym_id>");

      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      declare(tools, recipe);

      // Paraphrase with no identifier overlap: keyword face finds nothing, vector does.
      const q = "等待多久";
      const out = await (memQuery.handler({ q, profile: "code-repo", limit: 10 }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(out.isError === true, false, out.content?.[0]?.text);
      const body = JSON.parse(out.content[0].text) as {
        results: Array<{ ref: string; name: string; sources: string[] }>;
        mechanism: string;
        applied_mechanisms: string[];
        vector: { model: string; dim: number; scanned: number; seeds: number };
        code: { keyword: { candidates: number }; graph: { neighbors: number; hops: number } };
      };
      assert.equal(body.mechanism, "vector");
      assert.ok(body.applied_mechanisms.includes("vector"));
      assert.ok(body.applied_mechanisms.includes("graph"));
      assert.equal(body.vector.model, "test-embed");
      assert.equal(body.vector.dim, 4);
      assert.ok(body.vector.scanned >= 6, `scanned=${body.vector.scanned}`);
      assert.equal(body.code.keyword.candidates, 0, "premise: zero keyword hits for the paraphrase");
      assert.equal(body.results[0].name, "computeBackoff");
      assert.ok(body.results[0].sources.includes("vector"));
      const names = body.results.map((r) => r.name);
      assert.ok(names.includes("retryLoop"), `graph expands from the vector seed: ${names.join(",")}`);
      assert.ok(body.code.graph.neighbors >= 1 && body.code.graph.hops >= 1);

      // Kill switch / missing embedder on a vector-declaring code profile: named error, no silent fallback.
      process.env.FD_MEMORY_EMBED = "off";
      const off = await (memQuery.handler({ q, profile: "code-repo" }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(off.isError, true);
      const err = JSON.parse(off.content[0].text) as { error: string; mechanism?: string };
      assert.equal(err.error, "vector_unavailable");
      assert.equal(err.mechanism, "vector");
    });
  } finally {
    if (prevUrl === undefined) delete process.env.FD_MEMORY_DISTILLER_URL; else process.env.FD_MEMORY_DISTILLER_URL = prevUrl;
    if (prevToken === undefined) delete process.env.DISTILLER_SHARED_TOKEN; else process.env.DISTILLER_SHARED_TOKEN = prevToken;
    if (prevEmbed === undefined) delete process.env.FD_MEMORY_EMBED; else process.env.FD_MEMORY_EMBED = prevEmbed;
    server.close();
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("code-index CLI indexes a repo and skips it on the second run", () => {
  const repoDir = makeRepo();
  const data = mkdtempSync(join(tmpdir(), "fd-memory-code-cli-"));
  const rootKey = `u-codecli-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const env = {
      ...process.env,
      FD_MEMORY_DATA: data,
      FD_MEMORY_PG_URL: process.env.FD_MEMORY_PG_URL ?? "postgresql://fd@127.0.0.1:5432/fd_memory",
    };
    const first = spawnSync(process.execPath, [CLI, "code-index", repoDir, "--root", rootKey, "--repo", "cli-repo"], { env, encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const a = JSON.parse(first.stdout) as { indexed: boolean; filesChanged: number; symbols: number; edges: number; repo: string };
    assert.equal(a.indexed, true);
    assert.equal(a.repo, "cli-repo");
    assert.equal(a.filesChanged, 3);
    assert.ok(a.symbols >= 6, `symbols=${a.symbols}`);
    assert.ok(a.edges >= 6, `edges=${a.edges}`);

    const second = spawnSync(process.execPath, [CLI, "code-index", repoDir, "--root", rootKey, "--repo", "cli-repo"], { env, encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    const b = JSON.parse(second.stdout) as { filesChanged: number; filesUnchanged: number; symbols: number; edges: number };
    assert.equal(b.filesChanged, 0);
    assert.equal(b.filesUnchanged, 3);
    assert.equal(b.symbols, 0);
    assert.equal(b.edges, a.edges);
  } finally {
    try {
      const root = new StoreRoot(data, rootKey);
      root.db.purgeRootData();
      root.db.close();
    } catch { /* best-effort */ }
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("a code profile surfaces symbol-attached knowledge pages and as_of brings back the superseded conclusion", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root, scope) => {
      await indexCodeRepo(root, repoDir, { repo: "demo", now: new Date("2027-01-01T00:00:00Z") });
      root.ensureProject("default");
      const oldAt = new Date(Date.now() - 3_600_000).toISOString();
      const asOf = new Date(Date.now() - 600_000).toISOString();
      const meta = {
        domain: "code",
        relation: "decision",
        audience: "team",
        code_refs: ["demo/src/retry.ts#computeBackoff"],
      };
      root.writePage("default", "notes", "backoff-old", newPage("note", "退避上限（旧）", "决策：退避上限 30 秒。", {
        generated: { by: "process:fd-memory/0.1", at: oldAt },
        metadata: meta,
      }));
      root.writePage("default", "notes", "backoff-new", newPage("note", "退避上限（新）", "决策：退避上限改为 60 秒。", {
        metadata: meta,
        supersedes: ["backoff-old"],
      }));
      // Same code_ref but another domain — excluded by the code profile's domain.
      root.writePage("default", "notes", "other-domain-code", newPage("note", "外域备注", "别的领域的记录", {
        metadata: { domain: "research", relation: "decision", audience: "team", code_refs: ["demo/src/retry.ts#computeBackoff"] },
      }));

      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      declare(tools, {
        schema: "memory-profile/1",
        name: "code-repo-kt",
        domain: "code",
        subject: "code",
        retention: { kind: "decay", halfLifeDays: 90, floor: 0.1 },
        recallRelations: ["definition", "decision"],
        visibility: ["team"],
        mechanisms: ["keyword", "graph", "temporal"],
      });

      type Body = {
        results: Array<{ kind: string; name: string; path: string; ref: string; metadata?: Record<string, unknown>; superseded_by?: string }>;
        applied_mechanisms: string[];
        knowledge_pages: number;
        temporal?: { as_of: string };
      };
      const today = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kt", limit: 10 }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(today.isError === true, false, today.content?.[0]?.text);
      const t = JSON.parse(today.content[0].text) as Body;
      const knowledgeToday = t.results.filter((r) => r.kind === "knowledge");
      assert.deepEqual(knowledgeToday.map((r) => r.path), ["default/notes/backoff-new.md"], "today only the revised conclusion is alive");
      assert.equal((knowledgeToday[0].metadata?.code_refs as string[] | undefined)?.[0], "demo/src/retry.ts#computeBackoff");
      assert.equal(t.knowledge_pages, 1);
      assert.ok(!t.applied_mechanisms.includes("temporal"), "temporal only applies when as_of is given");

      const past = await (memQuery.handler({ q: "computeBackoff", profile: "code-repo-kt", limit: 10, as_of: asOf }) as Promise<{ content: Array<{ text: string }>; isError?: boolean }>);
      assert.equal(past.isError === true, false, past.content?.[0]?.text);
      const p = JSON.parse(past.content[0].text) as Body;
      const knowledgePast = p.results.filter((r) => r.kind === "knowledge");
      assert.deepEqual(knowledgePast.map((r) => r.path), ["default/notes/backoff-old.md"], "as_of returns the conclusion that was in force then");
      assert.equal(knowledgePast[0].superseded_by, "default/notes/backoff-new.md");
      assert.equal(p.knowledge_pages, 1);
      assert.ok(p.applied_mechanisms.includes("temporal"));
      assert.equal(p.temporal?.as_of, asOf);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("parseCodeFile handles TS-only declarations and JS files without invalid ast-grep kinds", () => {
  const ts = parseCodeFile(
    "src/abstract.ts",
    `import { util } from "./util.js";
export abstract class BaseClient {
  abstract send(): void;
  close() { return util(); }
}
export interface Options { retries: number }
export type Retry = (n: number) => number;
export enum Mode { Fast, Safe }
const localArrow = (x: number) => x + 1;
export const exportedArrow = (y: number) => y * 2;
`,
  );
  assert.ok(ts, "TS file parses");
  const names = ts!.symbols.map((x) => x.kind + ":" + x.name).sort();
  assert.ok(names.includes("class:BaseClient"));
  assert.ok(names.includes("interface:Options"));
  assert.ok(names.includes("type:Retry"));
  assert.ok(names.includes("enum:Mode"));
  assert.ok(names.includes("function:localArrow"));
  assert.ok(names.includes("function:exportedArrow"));
  const method = ts!.symbols.find((x) => x.kind === "method" && x.name === "close");
  assert.ok(method && method.parent === "BaseClient");
  const local = ts!.symbols.find((x) => x.name === "localArrow")!;
  assert.ok(local.endLine - local.startLine <= 2, "plain const arrow span is the declaration, not the whole file");

  const js = parseCodeFile("src/plain.js", `import x from "./a.js";
export class B { n() { return x; } }
const f = function () { return 1; };
`);
  assert.ok(js, "JS file parses");
  assert.ok(js!.symbols.some((x) => x.kind === "class" && x.name === "B"));
  assert.ok(js!.symbols.some((x) => x.kind === "method" && x.name === "n"));
  assert.ok(js!.symbols.some((x) => x.kind === "function" && x.name === "f"));
});

const PY_APP = `from .util import helper

class Planner:
    def run(self, task: str) -> str:
        return helper(task)

def dispatch(task: str) -> str:
    return Planner().run(task)
`;

const PY_UTIL = `def helper(task: str) -> str:
    return task.strip()
`;

const GO_MAIN = `package main

import (
  "fmt"
  "example.com/acme/internal/util"
)

type Worker struct { Name string }
type Store interface { Load() string }

func (w *Worker) Run(id int) string {
  return util.Format(fmt.Sprintf("%d", id))
}

func entry() {
  w := &Worker{}
  w.Run(1)
}
`;

const GO_UTIL = `package util

func Format(s string) string {
  return s
}
`;

test("code-index parses Python and Go symbols, resolves their imports and links calls/contains", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "fd-memory-code-polyglot-"));
  mkdirSync(join(repoDir, "pkg"), { recursive: true });
  mkdirSync(join(repoDir, "internal", "util"), { recursive: true });
  writeFileSync(join(repoDir, "pkg", "app.py"), PY_APP);
  writeFileSync(join(repoDir, "pkg", "util.py"), PY_UTIL);
  writeFileSync(join(repoDir, "main.go"), GO_MAIN);
  writeFileSync(join(repoDir, "internal", "util", "format.go"), GO_UTIL);
  try {
    const parsedPy = parseCodeFile("pkg/app.py", PY_APP)!;
    assert.equal(parsedPy.language, "python");
    assert.ok(parsedPy.imports.includes("./util"));
    const planner = parsedPy.symbols.find((s) => s.name === "Planner")!;
    assert.equal(planner.kind, "class");
    const run = parsedPy.symbols.find((s) => s.name === "run")!;
    assert.equal(run.kind, "method");
    assert.equal(run.parent, "Planner");
    assert.equal(run.signature, "def run(self, task: str) -> str");
    assert.ok(run.calls.includes("helper"));

    const parsedGo = parseCodeFile("main.go", GO_MAIN)!;
    assert.equal(parsedGo.language, "go");
    assert.ok(parsedGo.imports.includes("example.com/acme/internal/util"));
    assert.equal(parsedGo.symbols.find((s) => s.name === "Worker")!.kind, "class");
    assert.equal(parsedGo.symbols.find((s) => s.name === "Store")!.kind, "interface");
    const goRun = parsedGo.symbols.find((s) => s.name === "Run")!;
    assert.equal(goRun.kind, "method");
    assert.equal(goRun.parent, "Worker");
    assert.ok(goRun.calls.includes("Format"));
    assert.ok(goRun.calls.includes("Sprintf"));

    const files = [
      { path: "pkg/app.py", imports: parsedPy.imports },
      { path: "pkg/util.py", imports: parseCodeFile("pkg/util.py", PY_UTIL)!.imports },
      { path: "main.go", imports: parsedGo.imports },
      { path: "internal/util/format.go", imports: parseCodeFile("internal/util/format.go", GO_UTIL)!.imports },
    ];
    const symbols = [
      ...parsedPy.symbols,
      ...parseCodeFile("pkg/util.py", PY_UTIL)!.symbols,
      ...parsedGo.symbols,
      ...parseCodeFile("internal/util/format.go", GO_UTIL)!.symbols,
    ];
    const edges = buildCodeEdges(files, symbols);
    assert.ok(edges.some((e) => e.relation === "imports" && e.fromRef === "file:pkg/app.py" && e.toRef === "file:pkg/util.py"));
    assert.ok(edges.some((e) => e.relation === "imports" && e.fromRef === "file:main.go" && e.toRef === "file:internal/util/format.go"));
    assert.ok(edges.some((e) => e.relation === "contains" && e.fromRef === "sym:pkg/app.py#Planner" && e.toRef === "sym:pkg/app.py#Planner.run"));
    assert.ok(edges.some((e) => e.relation === "calls" && e.fromRef === "sym:pkg/app.py#Planner.run" && e.toRef === "sym:pkg/util.py#helper"));
    assert.ok(edges.some((e) => e.relation === "contains" && e.fromRef === "sym:main.go#Worker" && e.toRef === "sym:main.go#Worker.Run"));
    assert.ok(edges.some((e) => e.relation === "calls" && e.fromRef === "sym:main.go#Worker.Run" && e.toRef === "sym:internal/util/format.go#Format"));

    await withRoot(async (root) => {
      const stats = await indexCodeRepo(root, repoDir, { repo: "polyglot", now: new Date("2027-01-01T00:00:00Z") });
      assert.equal(stats.filesScanned, 4);
      assert.equal(stats.filesChanged, 4);
      const langs = root.db.db.prepare("SELECT language, COUNT(*) AS n FROM code_files WHERE repo='polyglot' GROUP BY language ORDER BY language").all() as Array<{ language: string; n: number }>;
      assert.deepEqual(langs.map((r) => [r.language, Number(r.n)]), [["go", 2], ["python", 2]]);
      const storedEdges = edgesOf(root, "polyglot");
      assert.ok(storedEdges.some((e) => e.relation === "imports" && e.from_ref === "file:pkg/app.py" && e.to_ref === "file:pkg/util.py"));
      assert.ok(storedEdges.some((e) => e.relation === "contains" && e.from_ref === "sym:main.go#Worker" && e.to_ref === "sym:main.go#Worker.Run"));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// ── memory-code-embed-reembed: vector model migration ────────────────────────

type EmbedResult = { vectors: number[][]; model: string; tokens: number };
type EmbedFn = (texts: string[]) => Promise<EmbedResult>;

/**
 * Scripted embedder for reembed tests: each batch answers with `model` and
 * deterministic 4-d vectors; `failOnCall` makes that 1-based call throw and
 * `calls.n` counts invocations.
 */
function scriptedEmbed(model: string, opts: { failOnCall?: number; calls?: { n: number } } = {}): EmbedFn {
  return async (texts) => {
    if (opts.calls) opts.calls.n++;
    const call = opts.calls?.n ?? 0;
    if (opts.failOnCall !== undefined && call === opts.failOnCall) throw new Error(`embed sidecar 503 on call ${call}`);
    return { model, vectors: texts.map((t, i) => [1, (t.length % 11) + 1, i + 1, 0.25]), tokens: texts.length };
  };
}

/** Stored model of every `code:<repo>@…` vector row (sorted by key). */
function codeVectorModels(root: StoreRoot, repo: string): string[] {
  const rows = root.db.db.prepare("SELECT model FROM page_vectors WHERE page_rel LIKE ? ESCAPE '\\' ORDER BY page_rel").all(`code:${repo}@%`) as Array<{ model: string }>;
  return rows.map((r) => String(r.model));
}

/** Async CLI spawn: keeps this process's event loop free to serve the mock embed sidecar. */
function runCli(args: string[], env: NodeJS.ProcessEnv): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [CLI, ...args], { env });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.stderr.on("data", (c) => (stderr += c));
    child.on("close", (status) => resolve({ status, stdout, stderr }));
  });
}

test("reembed rewrites every symbol vector to model-B, unchanged files included, and clears model-A", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root) => {
      const now = new Date("2027-01-01T00:00:00Z");
      const a = await indexCodeRepo(root, repoDir, { repo: "demo", now, embed: scriptedEmbed("model-A") });
      const symbolsBefore = loadCodeSymbols(root, "demo").length;
      assert.equal(a.vectors, symbolsBefore);
      assert.equal(root.db.allPageVectors("model-A").length, symbolsBefore);

      // One file changes: the graph refresh stays incremental, but reembed must
      // also re-embed the symbols of the files whose sha did not change.
      writeFileSync(join(repoDir, "src", "retry.ts"), RETRY_TS + `\nexport function cancelRetry(n: number) {\n  return retryLoop(async () => {}, n);\n}\n`);
      const b = await indexCodeRepo(root, repoDir, { repo: "demo", now, embed: scriptedEmbed("model-B"), reembed: true });
      const symbolsAfter = loadCodeSymbols(root, "demo").length;
      assert.ok(symbolsAfter > symbolsBefore, "the changed file added a symbol");
      assert.equal(b.reembed, true);
      assert.equal(b.filesChanged, 1, "structure refresh stays incremental");
      assert.equal(b.vectorModel, "model-B");
      assert.equal(b.vectorsCleared, symbolsBefore);
      assert.equal(b.vectors, symbolsAfter);
      assert.equal(b.vectorsSkipped, 0);
      assert.equal(b.vectorError, undefined);
      assert.equal(root.db.allPageVectors("model-A").length, 0, "no model-A row survives");
      assert.equal(root.db.allPageVectors("model-B").length, symbolsAfter, "every symbol has a model-B vector");
      assert.equal(root.db.getPageVector(codeVectorKey("demo", "src/util.ts#sleep"))?.model, "model-B", "unchanged file symbol got the new model");
      assert.equal(root.db.getPageVector(codeVectorKey("demo", "src/unrelated.ts#weekendReport"))?.model, "model-B");
      assert.ok(codeVectorModels(root, "demo").every((m) => m === "model-B"));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("incremental index with a new model but without reembed is rejected by the model guard (existing behaviour)", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root) => {
      const now = new Date("2027-01-01T00:00:00Z");
      await indexCodeRepo(root, repoDir, { repo: "demo", now, embed: scriptedEmbed("model-A") });
      writeFileSync(join(repoDir, "src", "retry.ts"), RETRY_TS + `\nexport function cancelRetry(n: number) {\n  return retryLoop(async () => {}, n);\n}\n`);
      const inc = await indexCodeRepo(root, repoDir, { repo: "demo", now, embed: scriptedEmbed("model-B") });
      assert.equal(inc.reembed, undefined);
      assert.equal(inc.vectors, 0, "guard rejects the new model outside reembed");
      assert.ok(inc.vectorsSkipped > 0, `vectorsSkipped=${inc.vectorsSkipped}`);
      assert.equal(root.db.allPageVectors("model-B").length, 0);
      assert.equal(root.db.getPageVector(codeVectorKey("demo", "src/util.ts#sleep"))?.model, "model-A", "untouched symbol keeps its model-A vector");
      // The changed file's old vectors were dropped for the re-parse and the new model was refused.
      assert.equal(root.db.getPageVector(codeVectorKey("demo", "src/retry.ts#withRetry")), undefined);
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reembed throws CodeVectorModelConflictError when foreign vectors use another model and keeps every old vector", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root) => {
      const now = new Date("2027-01-01T00:00:00Z");
      await indexCodeRepo(root, repoDir, { repo: "demo", now, embed: scriptedEmbed("model-A") });
      const symbols = loadCodeSymbols(root, "demo").length;
      root.db.setPageVector("notes/keep.md", "model-A", Float32Array.from([0.1, 0.2, 0.3, 0.4]));

      await assert.rejects(
        () => indexCodeRepo(root, repoDir, { repo: "demo", now, embed: scriptedEmbed("model-B"), reembed: true }),
        (e: unknown) => {
          assert.ok(e instanceof CodeVectorModelConflictError, String(e));
          assert.equal(e.code, "code_vector_model_conflict");
          assert.equal(e.dominantModel, "model-A");
          assert.equal(e.requestedModel, "model-B");
          return true;
        },
      );

      assert.equal(root.db.allPageVectors("model-A").length, symbols + 1, "code vectors and the foreign page vector are intact");
      assert.equal(root.db.allPageVectors("model-B").length, 0);
      assert.equal(root.db.getPageVector("notes/keep.md")?.model, "model-A");
      assert.ok(codeVectorModels(root, "demo").every((m) => m === "model-A"));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("reembed aborts before deleting anything when a later embedding batch fails", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "fd-memory-code-many-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "many.ts"), Array.from({ length: 40 }, (_, i) => `export function fn${i}(x: number) {\n  return x + ${i};\n}`).join("\n\n") + "\n");
  try {
    await withRoot(async (root) => {
      const now = new Date("2027-01-01T00:00:00Z");
      const a = await indexCodeRepo(root, repoDir, { repo: "many", now, embed: scriptedEmbed("model-A") });
      const symbols = loadCodeSymbols(root, "many").length;
      assert.ok(symbols > 32, `need a second batch, got ${symbols} symbols`);
      assert.equal(a.vectors, symbols);

      const calls = { n: 0 };
      const failed = await indexCodeRepo(root, repoDir, { repo: "many", now, embed: scriptedEmbed("model-B", { calls, failOnCall: 2 }), reembed: true });
      assert.equal(calls.n, 2, "the second batch was attempted");
      assert.equal(failed.reembed, true);
      assert.equal(failed.vectors, 0);
      assert.equal(failed.vectorsSkipped, symbols);
      assert.equal(failed.vectorsCleared, 0);
      assert.equal(failed.vectorModel, null);
      assert.match(String(failed.vectorError), /batch 2/);
      assert.equal(root.db.allPageVectors("model-B").length, 0, "no partial model-B write");
      assert.equal(root.db.allPageVectors("model-A").length, symbols, "old model-A vectors fully preserved");
      assert.ok(codeVectorModels(root, "many").every((m) => m === "model-A"));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("code-index CLI usage lists --reembed, exits 2 without a provider and accepts --reembed alone", async () => {
  const repoDir = makeRepo();
  const data = mkdtempSync(join(tmpdir(), "fd-memory-code-reembed-cli-"));
  const rootKey = `u-reembed-${Math.random().toString(36).slice(2, 8)}`;
  const server = await startEmbedServer(() => [1, 2, 3, 4]);
  try {
    const baseEnv = { ...process.env, FD_MEMORY_DATA: data, FD_MEMORY_PG_URL: process.env.FD_MEMORY_PG_URL ?? "postgresql://fd@127.0.0.1:5432/fd_memory" };
    const usage = spawnSync(process.execPath, [CLI, "code-index"], { env: baseEnv, encoding: "utf8" });
    assert.notEqual(usage.status, 0);
    assert.ok((usage.stdout + usage.stderr).includes("--reembed"), "usage text mentions --reembed");

    const noProvider = spawnSync(process.execPath, [CLI, "code-index", repoDir, "--root", rootKey, "--reembed"], {
      env: { ...baseEnv, FD_MEMORY_DISTILLER_URL: "", FD_MEMORY_EMBED: "on" },
      encoding: "utf8",
    });
    assert.equal(noProvider.status, 2, noProvider.stderr);
    assert.match(noProvider.stderr, /reembed/);

    // --reembed alone implies embedding (no --embed needed) and writes vectors on a fresh repo.
    // Async spawn: the mock sidecar is served by this process, so spawnSync would block it.
    const providerEnv = { ...baseEnv, FD_MEMORY_DISTILLER_URL: `http://127.0.0.1:${server.port}`, DISTILLER_SHARED_TOKEN: "test-token", FD_MEMORY_EMBED: "on" };
    const first = await runCli(["code-index", repoDir, "--root", rootKey, "--repo", "cli-reembed", "--reembed"], providerEnv);
    assert.equal(first.status, 0, first.stderr);
    const out = JSON.parse(first.stdout) as { indexed: boolean; reembed: boolean; vectorModel: string | null; vectors: number; vectorsCleared: number };
    assert.equal(out.indexed, true);
    assert.equal(out.reembed, true);
    assert.equal(out.vectorModel, "test-embed");
    assert.ok(out.vectors >= 6, `vectors=${out.vectors}`);
    assert.equal(out.vectorsCleared, 0);

    // A second --reembed run clears the repo's code vectors and rewrites the same number.
    const again = await runCli(["code-index", repoDir, "--root", rootKey, "--repo", "cli-reembed", "--reembed"], providerEnv);
    assert.equal(again.status, 0, again.stderr);
    const out2 = JSON.parse(again.stdout) as { vectors: number; vectorsCleared: number };
    assert.equal(out2.vectorsCleared, out.vectors);
    assert.equal(out2.vectors, out.vectors);

    // Conflict: a foreign page vector on another model makes --reembed exit non-zero and delete nothing.
    const seed = new StoreRoot(data, rootKey);
    try {
      seed.db.setPageVector("notes/other.md", "other-model", Float32Array.from([1, 2, 3, 4]));
      const conflict = await runCli(["code-index", repoDir, "--root", rootKey, "--repo", "cli-reembed", "--reembed"], providerEnv);
      assert.equal(conflict.status, 1, conflict.stderr);
      assert.match(conflict.stderr, /code_vector_model_conflict/);
      assert.match(conflict.stderr, /other-model/);
      assert.equal(seed.db.allPageVectors("test-embed").length, out.vectors, "old code vectors kept on conflict");
      assert.equal(seed.db.allPageVectors("other-model").length, 1);
    } finally {
      try { seed.db.close(); } catch { /* already closed */ }
    }
  } finally {
    server.close();
    try {
      const root = new StoreRoot(data, rootKey);
      root.db.purgeRootData();
      root.db.close();
    } catch { /* best-effort */ }
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
