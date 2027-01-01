// Cross-session QA (us-mkf-cross-session-qa) — 2026-12-31.
//
// Blueprint: memory-knowledge-fabric
//   A1  same topic written in 3 different sessions, one conclusion updated
//       (superseded) → a query whose wording shares NO lexical overlap with
//       any of the three texts still returns the latest conclusion and
//       attributes it to the right session_id
//   A2  the same corpus queried with the exact wording returns the same
//       verdict (rewording does not change correctness)
//
// The zero-overlap premise is asserted by the test itself (character-bigram
// intersection == ∅), so a future edit that sneaks a keyword in turns red.
// The LLM steps (expand + rerank) are injected as a scripted double: this test
// pins the retrieval/attribution machinery, not a model's wording.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { semanticRecall, parseTermList, semanticLlmFromEnv, broadenTerms, LlmFn } from "../semantic-recall.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");

const S1 = "上个月把旧相机卖了，换了一台二手富士。";
const S2 = "后来又想了想，还是决定改买索尼相机，富士那台退掉了。";
const S3 = "周末拿新机身出去拍了几卷胶片，还顺手买了个定焦镜头。";
const QUESTION = "摄影器材最终入手的是什么牌子？";
const EXACT = "还是决定改买索尼相机"; // verbatim from S2

function bigrams(s: string): Set<string> {
  const t = s.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  const out = new Set<string>();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}

function overlap(a: Set<string>, b: Set<string>): string[] {
  return [...a].filter((x) => b.has(x));
}

/** Scripted semantic model: expands the paraphrase; reranks by the brand line. */
const scriptedLlm: LlmFn = async (prompt) => {
  if (prompt.includes("recall assistant")) {
    return JSON.stringify(["相机", "机身", "索尼", "富士", "二手", "镜头", "胶片"]);
  }
  if (prompt.includes("selecting memory notes")) {
    const picks: number[] = [];
    for (const line of prompt.split("\n")) {
      const m = /^(\d+)\. /.exec(line);
      if (m && /索尼|退掉/.test(line)) picks.push(Number(m[1]));
    }
    return JSON.stringify(picks);
  }
  return "[]";
};

function freshRoot() {
  PG();
  const home = mkdtempSync(join(tmpdir(), "fd-cross-session-"));
  const root = new StoreRoot(home, `u-cross-session-${Math.random().toString(36).slice(2)}`);
  root.ensureProject("default");
  return { home, root };
}

function dispose(home: string, root: StoreRoot) {
  try { root.db.purgeRootData(); } catch { /* best-effort */ }
  try { root.db.close(); } catch { /* closed */ }
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function put(root: StoreRoot, slug: string, sessionId: string, body: string, supersedes?: string[]) {
  return root.writePage(
    "default",
    "notes",
    slug,
    newPage("note", `器材记录 ${slug}`, body, {
      metadata: { session_id: sessionId },
      ...(supersedes && supersedes.length ? { supersedes } : {}),
    }),
  );
}

function writeCorpus(root: StoreRoot) {
  put(root, "camera-1", "sess-cam-1", S1);
  put(root, "camera-2", "sess-cam-2", S2, ["camera-1"]); // updates the first conclusion
  put(root, "camera-3", "sess-cam-3", S3);
}

test("the paraphrased question shares no character bigram with any of the three conclusions", () => {
  const q = bigrams(QUESTION);
  for (const [name, text] of [["S1", S1], ["S2", S2], ["S3", S3]] as const) {
    assert.deepEqual(overlap(q, bigrams(text)), [], `${name} overlaps the question — the paraphrase premise is broken`);
  }
  // And the keyword face really cannot find it on its own.
  PG();
  const home = mkdtempSync(join(tmpdir(), "fd-cross-session-"));
  const root = new StoreRoot(home, `u-cross-session-${Math.random().toString(36).slice(2)}`);
  try {
    writeCorpus(root);
    const keywordHits = root.db.searchPages(QUESTION, 10, ["default"]);
    assert.equal(keywordHits.length, 0, "keyword search must return nothing for a zero-overlap paraphrase (that is the gap semantic recall fills)");
  } finally {
    dispose(home, root);
  }
});

test("a zero-overlap paraphrase returns the latest conclusion attributed to its session_id", async () => {
  const { home, root } = freshRoot();
  try {
    writeCorpus(root);
    const out = await semanticRecall(root, QUESTION, { llm: scriptedLlm });
    assert.equal(out.results[0].path, "default/notes/camera-2.md", JSON.stringify(out.results.map((r) => r.path)));
    assert.equal(out.results[0].session_id, "sess-cam-2");
    assert.equal(out.results[0].attribution, "metadata.session_id");
    // The superseded first conclusion never comes back, the unrelated session-3
    // note (same topic, no brand answer) does not outrank the answer.
    assert.ok(!out.results.some((r) => r.path === "default/notes/camera-1.md"), "superseded conclusion must stay excluded");
    // Every hit names its session (attribution is not optional in the result).
    assert.ok(out.results.every((r) => typeof r.session_id === "string" && r.session_id.length > 0));
  } finally {
    dispose(home, root);
  }
});

test("a selective reranker is padded with the remaining keyword candidates up to limit", async () => {
  const { home, root } = freshRoot();
  try {
    writeCorpus(root);
    put(root, "camera-4", "sess-cam-4", "后来配了一个新镜头盖和相机背带。");
    const selectiveLlm: LlmFn = async (prompt) => {
      if (prompt.includes("recall assistant")) return JSON.stringify(["相机", "机身", "索尼", "富士", "镜头", "胶片"]);
      if (prompt.includes("selecting memory notes")) {
        const picks: number[] = [];
        for (const line of prompt.split("\n")) {
          const m = /^(\d+)\. /.exec(line);
          if (m && /索尼|退掉/.test(line)) picks.push(Number(m[1]));
        }
        return JSON.stringify(picks);
      }
      return "[]";
    };
    const out = await semanticRecall(root, QUESTION, { llm: selectiveLlm, limit: 3 });
    assert.equal(out.reranked, true);
    assert.equal(out.results[0].path, "default/notes/camera-2.md");
    assert.equal(out.results.length, 3, "reranked top hit plus keyword fallbacks fill the requested limit");
    assert.ok(new Set(out.results.map((r) => r.path)).size === out.results.length, "no duplicate paths after padding");
    assert.ok(out.results.some((r) => r.path !== "default/notes/camera-2.md"));
  } finally {
    dispose(home, root);
  }
});

test("the exact-wording query returns the same verdict as the paraphrase (A2)", async () => {
  const { home, root } = freshRoot();
  try {
    writeCorpus(root);
    const paraphrase = await semanticRecall(root, QUESTION, { llm: scriptedLlm });
    const exact = await semanticRecall(root, EXACT, { llm: scriptedLlm });
    assert.equal(exact.results[0].path, paraphrase.results[0].path, "rewording must not change the answer");
    assert.equal(exact.results[0].session_id, paraphrase.results[0].session_id);
    assert.equal(exact.results[0].session_id, "sess-cam-2");
  } finally {
    dispose(home, root);
  }
});

test("when the expansion model returns only compound phrases that hit nothing, semantic recall broadens to head words instead of returning empty", async () => {
  // Live regression 2027-01-01: the gateway model answered the expansion prompt
  // with 「相机品牌」「镜头型号」「器材清单」… — every term is a compound of a word
  // the corpus uses plus a generic noun, and the keyword face matches phrases
  // in order, so all of them returned 0 rows. Recall must not answer "nothing"
  // when the memory is right there.
  const compoundLlm: LlmFn = async (prompt) => {
    if (prompt.includes("recall assistant")) {
      return JSON.stringify(["相机品牌", "镜头型号", "器材清单", "最终配置", "入手机型", "摄影装备", "机身选择", "镜头搭配"]);
    }
    if (prompt.includes("selecting memory notes")) {
      const picks: number[] = [];
      for (const line of prompt.split("\n")) {
        const m = /^(\d+)\. /.exec(line);
        if (m && /索尼|退掉/.test(line)) picks.push(Number(m[1]));
      }
      return JSON.stringify(picks);
    }
    return "[]";
  };
  const { home, root } = freshRoot();
  try {
    writeCorpus(root);
    const out = await semanticRecall(root, QUESTION, { llm: compoundLlm });
    assert.ok(Array.isArray(out.broadened_terms) && out.broadened_terms.length > 0, "the zero-hit pass must report the derived terms it searched");
    assert.ok(out.broadened_terms!.includes("相机"), JSON.stringify(out.broadened_terms));
    assert.equal(out.results[0]?.path, "default/notes/camera-2.md", JSON.stringify(out.results.map((r) => r.path)));
    assert.equal(out.results[0].session_id, "sess-cam-2");
    assert.ok(!out.results.some((r) => r.path === "default/notes/camera-1.md"), "the superseded conclusion stays excluded after broadening");
  } finally {
    dispose(home, root);
  }
});

test("broadenTerms slides 2-char windows over CJK phrases, keeps latin words, and stays bounded", () => {
  const b = broadenTerms(["相机品牌", "Lens Brand", "x"]);
  assert.ok(b.includes("相机") && b.includes("品牌"), JSON.stringify(b));
  assert.ok(b.includes("lens") && b.includes("brand"), JSON.stringify(b));
  assert.ok(b.length <= 24);
  assert.deepEqual(broadenTerms(["", "  "]), []);
});

test("searchPagesAny is one statement whose pool equals the union of the per-term keyword hits (live only, project-scoped, capped)", () => {
  const { home, root } = freshRoot();
  try {
    writeCorpus(root);
    root.ensureProject("other");
    root.writePage("other", "notes", "elsewhere", newPage("note", "其他项目记录", "索尼相机维修点在华强北。", {}));
    const terms = ["相机", "索尼", "富士", "镜头", "根本不存在的词"];
    const perTerm = new Set<string>();
    for (const t of terms) for (const r of root.db.searchPages(t, 50, ["default"])) perTerm.add(String(r.path));
    const batch = root.db.searchPagesAny(terms, 500, ["default"]);
    const batchPaths = new Set(batch.map((r) => String(r.path)));
    assert.deepEqual(batchPaths, perTerm, "batched union must equal the per-term searchPages union");
    assert.ok(perTerm.size >= 2, "the corpus must actually produce keyword hits");
    assert.ok(!batchPaths.has("default/notes/camera-1.md"), "superseded conclusion must stay out of the pool");
    assert.ok(batchPaths.has("default/notes/camera-2.md"));
    assert.ok([...batchPaths].every((x) => x.startsWith("default/")), "project filter must hold");
    assert.equal(root.db.searchPagesAny(terms, 1, ["default"]).length, 1, "cap is honoured");
    assert.deepEqual(root.db.searchPagesAny([], 10, null), []);
  } finally {
    dispose(home, root);
  }
});

test("parseTermList accepts a JSON array, a fenced one, or a plain list; drops junk and caps the list", () => {
  assert.deepEqual(parseTermList('["相机", "索尼", "机身"]'), ["相机", "索尼", "机身"]);
  assert.deepEqual(parseTermList('Here you go:\n```json\n["a b", "c"]\n```'), ["a b", "c"]);
  assert.deepEqual(parseTermList("1. 相机\n2. 机身\n3. 索尼"), ["相机", "机身", "索尼"]);
  assert.deepEqual(parseTermList(""), []);
  const many = JSON.stringify(Array.from({ length: 30 }, (_, i) => `term${i}`));
  assert.equal(parseTermList(many).length, 16, "term list is capped");
  assert.ok(parseTermList('["x".repeat(100)]').length <= 16);
});

test("semanticLlmFromEnv is null when unconfigured — semantic recall never silently degrades to keyword", () => {
  assert.equal(semanticLlmFromEnv({}), null);
  assert.equal(semanticLlmFromEnv({ FD_MEMORY_SEMANTIC_URL: "http://x" }), null);
  const fn = semanticLlmFromEnv({ FD_MEMORY_SEMANTIC_URL: "http://x", FD_MEMORY_SEMANTIC_KEY: "k" });
  assert.equal(typeof fn, "function");
});

test("memory_query semantic=true goes through the MCP handler (async) and is a named error when unconfigured", async () => {
  // A tiny /v1/messages stub that answers like scriptedLlm, so the whole
  // semanticLlmFromEnv → expand → search → rerank chain is exercised end to end.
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

  const data = mkdtempSync(join(tmpdir(), "fd-cross-session-mcp-"));
  const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
  const minted = tokens.mint("person", "u/alice");
  const scope = tokens.verify(minted.token)!;
  const { rootKey } = namespaceParts(scope.namespace);
  const root = new StoreRoot(data, rootKey);
  const prevUrl = process.env.FD_MEMORY_SEMANTIC_URL;
  const prevKey = process.env.FD_MEMORY_SEMANTIC_KEY;
  try {
    root.ensureProject("default");
    writeCorpus(root);
    const tools = buildTools(scope, root, { allows: () => true });
    const memQuery = tools.find((t) => t.name === "memory_query")!;

    // Unconfigured: named error, never a silent keyword fallback that would
    // return nothing and look like "no such memory".
    delete process.env.FD_MEMORY_SEMANTIC_URL;
    delete process.env.FD_MEMORY_SEMANTIC_KEY;
    const unavailable = memQuery.handler({ q: QUESTION, semantic: true }) as { isError?: boolean; content: Array<{ text: string }> };
    assert.equal(unavailable.isError, true);
    assert.equal(JSON.parse(unavailable.content[0].text).error, "semantic_unavailable");

    process.env.FD_MEMORY_SEMANTIC_URL = `http://127.0.0.1:${port}`;
    process.env.FD_MEMORY_SEMANTIC_KEY = "test-key";
    const out = (await memQuery.handler({ q: QUESTION, semantic: true })) as { content: Array<{ text: string }> };
    const body = JSON.parse(out.content[0].text) as { results: Array<{ path: string; session_id: string }>; expanded_terms: string[]; candidates: number };
    assert.equal(body.results[0].path, "default/notes/camera-2.md");
    assert.equal(body.results[0].session_id, "sess-cam-2");
    assert.ok(body.expanded_terms.length > 0, "expanded terms are reported");
    assert.equal(body.candidates >= 1, true);

    // The default (non-semantic) path stays synchronous and unchanged.
    const plain = memQuery.handler({ q: "相机" }) as { content: Array<{ text: string }> };
    assert.ok(Array.isArray(JSON.parse(plain.content[0].text).results), "keyword path is still a plain sync result");
  } finally {
    if (prevUrl === undefined) delete process.env.FD_MEMORY_SEMANTIC_URL; else process.env.FD_MEMORY_SEMANTIC_URL = prevUrl;
    if (prevKey === undefined) delete process.env.FD_MEMORY_SEMANTIC_KEY; else process.env.FD_MEMORY_SEMANTIC_KEY = prevKey;
    server.close();
    try { root.db.purgeRootData(); } catch { /* best-effort */ }
    try { root.db.close(); } catch { /* closed */ }
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
