#!/usr/bin/env node
// Cross-session QA live check (us-mkf-cross-session-qa) — 2026-12-31.
//
// Three sessions write conclusions about the same topic; the first conclusion
// is superseded. A paraphrased question (zero character-bigram overlap with
// all three texts) is answered by semanticRecall: LLM query expansion →
// keyword union → LLM rerank → session attribution. Runs against the REAL
// semantic LLM configured by env:
//   FD_MEMORY_SEMANTIC_URL, FD_MEMORY_SEMANTIC_KEY, FD_MEMORY_SEMANTIC_MODEL
//
// Exit 0 only when the top hit is the latest conclusion, attributed to the
// right session. Writes the full report (expanded terms, candidates, hits).

import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { StoreRoot } from "../dist/store.js";
import { newPage } from "../dist/okf.js";
import { semanticRecall, semanticLlmFromEnv } from "../dist/semantic-recall.js";

const S1 = "上个月把旧相机卖了，换了一台二手富士。";
const S2 = "后来又想了想，还是决定改买索尼相机，富士那台退掉了。";
const S3 = "周末拿新机身出去拍了几卷胶片，还顺手买了个定焦镜头。";
const QUESTION = "摄影器材最终入手的是什么牌子？";
const EXACT = "还是决定改买索尼相机";
const EXPECT = { path: "default/notes/camera-2.md", session_id: "sess-cam-2" };

const args = process.argv.slice(2);
const out = (() => { const i = args.indexOf("--out"); return i >= 0 ? args[i + 1] : null; })();

function bigrams(s) {
  const t = s.replace(/[^\u4e00-\u9fffA-Za-z0-9]/g, "");
  const out = new Set();
  for (let i = 0; i + 1 < t.length; i++) out.add(t.slice(i, i + 2));
  return out;
}
function overlapCount(a, b) {
  let n = 0;
  for (const x of a) if (b.has(x)) n++;
  return n;
}

const llm = semanticLlmFromEnv();
if (!llm) {
  process.stderr.write("FD_MEMORY_SEMANTIC_URL / FD_MEMORY_SEMANTIC_KEY not set\n");
  process.exit(2);
}

const home = mkdtempSync(join(tmpdir(), "fd-cross-session-live-"));
const root = new StoreRoot(home, `u-cross-session-live-${Math.random().toString(36).slice(2)}`);
try {
  root.ensureProject("default");
  const put = (slug, sessionId, body, supersedes) =>
    root.writePage("default", "notes", slug, newPage("note", `器材记录 ${slug}`, body, {
      metadata: { session_id: sessionId },
      ...(supersedes ? { supersedes } : {}),
    }));
  put("camera-1", "sess-cam-1", S1);
  put("camera-2", "sess-cam-2", S2, ["camera-1"]);
  put("camera-3", "sess-cam-3", S3);

  const q = bigrams(QUESTION);
  const overlaps = { S1: overlapCount(q, bigrams(S1)), S2: overlapCount(q, bigrams(S2)), S3: overlapCount(q, bigrams(S3)) };
  const keyword = root.db.searchPages(QUESTION, 10, ["default"]).length;

  const paraphrase = await semanticRecall(root, QUESTION, { llm });
  const exact = await semanticRecall(root, EXACT, { llm });
  const pass =
    paraphrase.results[0]?.path === EXPECT.path &&
    paraphrase.results[0]?.session_id === EXPECT.session_id &&
    exact.results[0]?.path === EXPECT.path &&
    exact.results[0]?.session_id === EXPECT.session_id &&
    !paraphrase.results.some((r) => r.path === "default/notes/camera-1.md");

  const report = {
    story: "us-mkf-cross-session-qa",
    date: new Date().toISOString(),
    premise: { question: QUESTION, bigram_overlap_with_conclusions: overlaps, keyword_search_hits: keyword },
    paraphrase: { query: QUESTION, expanded_terms: paraphrase.expanded_terms, candidates: paraphrase.candidates, reranked: paraphrase.reranked, results: paraphrase.results },
    exact: { query: EXACT, expanded_terms: exact.expanded_terms, candidates: exact.candidates, reranked: exact.reranked, results: exact.results },
    expect: EXPECT,
    pass,
  };
  if (out) {
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, JSON.stringify(report, null, 2) + "\n");
  }
  process.stdout.write(JSON.stringify({ pass, overlaps, keyword_hits: keyword, paraphrase_top: paraphrase.results[0], expanded_terms: paraphrase.expanded_terms }, null, 2) + "\n");
  process.exitCode = pass ? 0 : 1;
} finally {
  try { root.db.purgeRootData(); } catch { /* best-effort */ }
  try { root.db.close(); } catch { /* closed */ }
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}
