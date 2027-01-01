// Domain memory recipes — mechanism primitives chosen per domain
// (us-mkf-memory-recipes).
//
// Blueprint: memory-knowledge-fabric
//   A1  mechanisms is a declared, machine-checked field of a profile: unknown
//       or empty names are rejected field-by-field; an omitted field means
//       keyword-only (a profile never silently becomes semantic)
//   A2  a profile declaring "semantic" recalls through LLM query expansion +
//       rerank under memory_query profile=<name>, keeps profile filtering and
//       exclusion counts, reports mechanism=semantic; with the semantic LLM
//       unconfigured it is the named error semantic_unavailable (never a
//       silent keyword fallback)
//   A3  the shipped domain recipes (docs/memory-recipes/*.profile.json) all
//       validate, cover keyword-only and semantic domains, and the CLI
//       memory-profile validate/declare/list works on them

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { spawnSync } from "node:child_process";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { validateMemoryProfile, effectiveMechanism, evaluateMemoryProfile } from "../memory-profile.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";
import type { LlmFn } from "../semantic-recall.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");
const RECIPES_DIR = fileURLToPath(new URL("../../docs/memory-recipes", import.meta.url));
const CLI = fileURLToPath(new URL("../index.js", import.meta.url));

const BASE_PROFILE = {
  schema: "memory-profile/1",
  name: "recipe-probe",
  domain: "content",
  retention: { kind: "window", days: 30 },
  recallRelations: ["preference"],
  visibility: ["team"],
};

// --- A1: mechanisms is a declared, machine-checked field -------------------

test("validateMemoryProfile accepts mechanisms and rejects unknown or empty ones", () => {
  // Omitted → keyword-only; the normalized profile carries it explicitly.
  const omitted = validateMemoryProfile(BASE_PROFILE);
  assert.equal(omitted.ok, true);
  if (!omitted.ok) return;
  assert.deepEqual(omitted.profile.mechanisms, ["keyword"]);
  assert.equal(effectiveMechanism(omitted.profile), "keyword");

  // Declared list is preserved (deduplicated, order kept).
  const declared = validateMemoryProfile({ ...BASE_PROFILE, mechanisms: ["keyword", "semantic", "semantic"] });
  assert.equal(declared.ok, true);
  if (!declared.ok) return;
  assert.deepEqual(declared.profile.mechanisms, ["keyword", "semantic"]);
  assert.equal(effectiveMechanism(declared.profile), "semantic");

  // Unknown mechanism → field-level error on mechanisms, no profile produced.
  const unknown = validateMemoryProfile({ ...BASE_PROFILE, mechanisms: ["keyword", "telepathy"] });
  assert.equal(unknown.ok, false);
  if (unknown.ok) return;
  assert.ok(unknown.errors.some((e) => e.field === "mechanisms" && e.code === "profile_mechanisms_invalid" && /telepathy/.test(e.message)));

  // Empty list is not "keyword by stealth" — it is invalid.
  const empty = validateMemoryProfile({ ...BASE_PROFILE, mechanisms: [] });
  assert.equal(empty.ok, false);
  if (empty.ok) return;
  assert.ok(empty.errors.some((e) => e.field === "mechanisms" && e.code === "profile_mechanisms_invalid"));
});

test("effectiveMechanism resolves semantic over keyword and defaults to keyword", () => {
  assert.equal(effectiveMechanism({ mechanisms: ["keyword"] }), "keyword");
  assert.equal(effectiveMechanism({ mechanisms: ["keyword", "semantic"] }), "semantic");
  assert.equal(effectiveMechanism({ mechanisms: ["semantic"] }), "semantic");
  assert.equal(effectiveMechanism({ mechanisms: undefined as unknown as [] }), "keyword");
});

test("evaluateMemoryProfile reports the profile's mechanisms and the applied one", () => {
  const v = validateMemoryProfile({ ...BASE_PROFILE, mechanisms: ["keyword", "semantic"] });
  assert.equal(v.ok, true);
  if (!v.ok) return;
  const now = new Date("2027-01-01T00:00:00Z");
  const candidate = {
    path: "default/notes/a.md",
    metadata: { domain: "content", relation: "preference", audience: "team" },
    updated_at: now.toISOString(),
  };
  const { report } = evaluateMemoryProfile(v.profile, [candidate], now);
  assert.deepEqual(report.mechanisms, ["keyword", "semantic"]);
  assert.equal(report.mechanism, "semantic");
  assert.ok(report.rule.includes("mechanisms=keyword|semantic"), report.rule);
});

// --- A3: shipped domain recipes validate and cover both mechanisms ---------

test("shipped domain recipes all validate and cover keyword-only, semantic, vector, graph and temporal mechanisms", () => {
  const files = readdirSync(RECIPES_DIR).filter((f) => f.endsWith(".profile.json"));
  assert.ok(files.length >= 3, `expected shipped recipes, found ${files.join(",")}`);
  const names = new Set<string>();
  const all: Array<{ name: string; mechanisms: string[] }> = [];
  for (const f of files) {
    const raw = JSON.parse(readFileSync(join(RECIPES_DIR, f), "utf8"));
    const v = validateMemoryProfile(raw);
    assert.equal(v.ok, true, `${f} is not a valid memory-profile/1 recipe: ${v.ok ? "" : JSON.stringify(v.errors)}`);
    if (!v.ok) continue;
    assert.equal(names.has(v.profile.name), false, `duplicate recipe name ${v.profile.name}`);
    names.add(v.profile.name);
    all.push({ name: v.profile.name, mechanisms: v.profile.mechanisms });
  }
  // Six shipped recipes cover the five priority domains plus the research snapshot.
  for (const name of ["content-preference", "research-snapshot", "finance-facts", "legal-dossier", "erp-ops", "code-repo"]) {
    assert.ok(names.has(name), `missing shipped recipe ${name}`);
  }
  assert.ok(all.some((r) => r.mechanisms.includes("semantic")), "no shipped recipe declares semantic");
  assert.ok(all.some((r) => r.mechanisms.includes("vector")), "no shipped recipe declares vector");
  assert.ok(all.some((r) => r.mechanisms.includes("graph")), "no shipped recipe declares graph");
  assert.ok(all.some((r) => r.mechanisms.includes("temporal")), "no shipped recipe declares temporal");
  assert.ok(all.some((r) => r.mechanisms.length === 1 && r.mechanisms[0] === "keyword"), "no shipped keyword-only recipe");
  assert.equal(all.find((r) => r.name === "content-preference")?.mechanisms.join("|"), "keyword|semantic|graph");
  for (const name of ["finance-facts", "legal-dossier", "erp-ops"]) {
    assert.equal(all.find((r) => r.name === name)?.mechanisms.join("|"), "keyword|semantic|graph|temporal", `${name} mechanisms`);
  }
});

// --- A2: a semantic recipe recalls a paraphrase through memory_query ------

const QUESTION = "平时喝咖啡习惯加什么配料？";

function bigrams(s: string): Set<string> {
  const t = s.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

/** Scripted semantic model: expansion terms hit the corpus, rerank puts the oat-milk page first. */
const scriptedLlm: LlmFn = async (prompt) => {
  if (prompt.includes("recall assistant")) {
    return JSON.stringify(["燕麦奶", "espresso", "糖"]);
  }
  if (prompt.includes("selecting memory notes")) {
    let first = -1;
    const rest: number[] = [];
    for (const line of prompt.split("\n")) {
      const m = /^(\d+)\. /.exec(line);
      if (!m) continue;
      const idx = Number(m[1]);
      if (/燕麦奶/.test(line) && !/消费数据/.test(line)) first = first < 0 ? idx : first;
      else if (/两勺糖|espresso|燕麦奶/.test(line)) rest.push(idx);
    }
    return JSON.stringify(first > 0 ? [first, ...rest] : rest);
  }
  return "[]";
};

test("a semantic recipe recalls a zero-overlap paraphrase via memory_query profile= and reports the applied mechanism", async () => {
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const prompt = String(JSON.parse(body).messages?.[0]?.content ?? "");
      void scriptedLlm(prompt).then((t) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ content: [{ type: "text", text: t }], stop_reason: "end_turn" }));
      });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;

  const prevUrl = process.env.FD_MEMORY_SEMANTIC_URL;
  const prevKey = process.env.FD_MEMORY_SEMANTIC_KEY;
  const data = mkdtempSync(join(tmpdir(), "fd-memory-recipes-mcp-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      root.ensureProject("default");
      const put = (slug: string, title: string, body: string, metadata: Record<string, unknown>) =>
        root.writePage("default", "notes", slug, newPage("note", title, body, { metadata }));
      const content = { domain: "content", relation: "preference", audience: "team" };
      put("coffee-1", "日常记录 一", "早上在楼下买了杯 espresso，加了两勺糖。", content);
      put("coffee-2", "日常记录 二", "后来换了做法，现在都倒燕麦奶。", content);

      // Premise: the keyword face cannot find the paraphrase at all.
      const q = bigrams(QUESTION);
      for (const body of ["早上在楼下买了杯 espresso，加了两勺糖。", "后来换了做法，现在都倒燕麦奶。"]) {
        assert.deepEqual([...q].filter((x) => bigrams(body).has(x)), [], "the paraphrase overlaps the corpus — the premise is broken");
      }
      assert.equal(root.db.searchPages(QUESTION, 10, ["default"]).length, 0, "keyword search must return nothing for a zero-overlap paraphrase");

      const tools = buildTools(scope, root, { allows: () => true });
      const memQuery = tools.find((t) => t.name === "memory_query")!;
      const declare = tools.find((t) => t.name === "memory_profile_declare")!;
      const recipe = JSON.parse(readFileSync(join(RECIPES_DIR, "content-preference.profile.json"), "utf8"));
      const declaredOut = declare.handler({ profile: recipe }) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(declaredOut.isError === true, false);
      assert.equal(JSON.parse(declaredOut.content[0].text).declared, true);

      // Unconfigured semantic LLM: named error, never a silent keyword fallback.
      delete process.env.FD_MEMORY_SEMANTIC_URL;
      delete process.env.FD_MEMORY_SEMANTIC_KEY;
      const unavailable = (await memQuery.handler({ q: QUESTION, profile: "content-preference" })) as { isError?: boolean; content: Array<{ text: string }> };
      assert.equal(unavailable.isError, true);
      const unErr = JSON.parse(unavailable.content[0].text) as { error: string; mechanism?: string };
      assert.equal(unErr.error, "semantic_unavailable");
      assert.equal(unErr.mechanism, "semantic");

      process.env.FD_MEMORY_SEMANTIC_URL = `http://127.0.0.1:${port}`;
      process.env.FD_MEMORY_SEMANTIC_KEY = "test-key";

      const out = (await memQuery.handler({ q: QUESTION, profile: "content-preference" })) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(out.isError === true, false, out.content?.[0]?.text);
      const body = JSON.parse(out.content[0].text) as {
        results: Array<{ path: string; metadata?: Record<string, unknown> }>;
        mechanism: string;
        semantic: { expanded_terms: string[]; candidates: number; reranked: boolean };
        profile_report: { mechanism: string; mechanisms: string[]; admitted: number; excludedTotal: number; message: string };
      };
      assert.equal(body.mechanism, "semantic");
      assert.equal(body.profile_report.mechanism, "semantic");
      assert.deepEqual(body.profile_report.mechanisms, ["keyword", "semantic", "graph"]);
      assert.equal(body.results.length, 2);
      assert.equal(body.results[0].path, "default/notes/coffee-2.md", "rerank puts the oat-milk page first");
      assert.ok(body.semantic.expanded_terms.length > 0, "expanded terms are reported");
      assert.equal(body.semantic.reranked, true);
      assert.equal(body.results[0].metadata?.domain, "content");

      // Profile filtering still applies on the semantic face: a page from
      // another domain is excluded and counted, not returned.
      put("research-1", "研究记录", "记录燕麦奶的消费数据", { domain: "research", relation: "snapshot", audience: "desk" });
      const out2 = (await memQuery.handler({ q: QUESTION, profile: "content-preference" })) as { content: Array<{ text: string }> };
      const body2 = JSON.parse(out2.content[0].text) as typeof body;
      assert.equal(body2.results.length, 2);
      assert.ok(body2.results.every((r) => r.metadata?.domain === "content"));
      assert.ok(body2.profile_report.excludedTotal >= 1, `excludedTotal was ${body2.profile_report.excludedTotal}`);
      assert.ok(String(body2.profile_report.message).includes("已按剖面 content-preference 排除"), body2.profile_report.message);

      // A keyword-only recipe stays synchronous and reports mechanism=keyword.
      const kwRecipe = JSON.parse(readFileSync(join(RECIPES_DIR, "research-snapshot.profile.json"), "utf8"));
      const kwDeclared = declare.handler({ profile: kwRecipe }) as { content: Array<{ text: string }> };
      assert.equal(JSON.parse(kwDeclared.content[0].text).declared, true);
      const syncOut = memQuery.handler({ q: "燕麦奶", profile: "research-snapshot" }) as { content: Array<{ text: string }>; isError?: boolean };
      assert.equal(syncOut.isError === true, false);
      const kwBody = JSON.parse(syncOut.content[0].text) as { results: Array<{ path: string }>; mechanism: string; profile_report: { mechanism: string; admitted: number } };
      assert.equal(kwBody.mechanism, "keyword");
      assert.equal(kwBody.profile_report.mechanism, "keyword");
      assert.deepEqual(kwBody.results.map((r) => r.path), ["default/notes/research-1.md"]);
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    if (prevUrl === undefined) delete process.env.FD_MEMORY_SEMANTIC_URL; else process.env.FD_MEMORY_SEMANTIC_URL = prevUrl;
    if (prevKey === undefined) delete process.env.FD_MEMORY_SEMANTIC_KEY; else process.env.FD_MEMORY_SEMANTIC_KEY = prevKey;
    server.close();
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

// --- A3 on the CLI face -----------------------------------------------------

test("memory-profile CLI validates a recipe file, rejects an unknown mechanism, and declares into a root", () => {
  const env = {
    ...process.env,
    FD_MEMORY_DATA: mkdtempSync(join(tmpdir(), "fd-memory-recipes-cli-")),
    FD_MEMORY_PG_URL: process.env.FD_MEMORY_PG_URL ?? "postgresql://fd@127.0.0.1:5432/fd_memory",
  };
  const data = env.FD_MEMORY_DATA;
  const rootKey = `u-recipecli-${Math.random().toString(36).slice(2, 8)}`;
  try {
    const good = spawnSync(process.execPath, [CLI, "memory-profile", "validate", join(RECIPES_DIR, "content-preference.profile.json")], { env, encoding: "utf8" });
    assert.equal(good.status, 0, good.stderr);
    const parsed = JSON.parse(good.stdout) as { valid: boolean; profile: { mechanisms: string[] } };
    assert.equal(parsed.valid, true);
    assert.deepEqual(parsed.profile.mechanisms, ["keyword", "semantic", "graph"]);

    const badFile = join(data, "bad.profile.json");
    writeFileSync(badFile, JSON.stringify({ ...BASE_PROFILE, mechanisms: ["telepathy"] }), "utf8");
    const bad = spawnSync(process.execPath, [CLI, "memory-profile", "validate", badFile], { env, encoding: "utf8" });
    assert.notEqual(bad.status, 0);
    const badBody = JSON.parse(bad.stdout) as { valid: boolean; errors: Array<{ field: string; code: string }> };
    assert.equal(badBody.valid, false);
    assert.ok(badBody.errors.some((e) => e.field === "mechanisms" && e.code === "profile_mechanisms_invalid"));

    const declared = spawnSync(process.execPath, [CLI, "memory-profile", "declare", join(RECIPES_DIR, "content-preference.profile.json"), "--root", rootKey], { env, encoding: "utf8" });
    assert.equal(declared.status, 0, declared.stderr);
    assert.equal(JSON.parse(declared.stdout).declared, true);

    const listed = spawnSync(process.execPath, [CLI, "memory-profile", "list", "--root", rootKey], { env, encoding: "utf8" });
    assert.equal(listed.status, 0, listed.stderr);
    const profiles = JSON.parse(listed.stdout).profiles as Array<{ name: string; mechanisms: string[] }>;
    assert.equal(profiles.length, 1);
    assert.equal(profiles[0].name, "content-preference");
    assert.deepEqual(profiles[0].mechanisms, ["keyword", "semantic", "graph"]);

    // Teardown: drop the PG schema + wiki dir the CLI created for this root.
    try {
      const root = new StoreRoot(data, rootKey);
      root.db.purgeRootData();
      root.db.close();
    } catch { /* best-effort */ }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
