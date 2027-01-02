// Code memory evaluation + mechanism ablation (us-mkf-code-memory A3).

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { StoreRoot } from "../store.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { indexCodeRepo } from "../code-index.js";
import { codeMechanismGate, evaluateCodeRecall, loadCodeEvalDataset, renderCodeEvalMarkdown } from "../code-eval.js";
import type { EmbedFn } from "../profile-recall.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");
const BENCH_DIR = fileURLToPath(new URL("../../bench", import.meta.url));

const RETRY_TS = `import { sleep } from "./util.js";

// 带指数退避的重试：失败后等待，最多重试 tries 次
export function withRetry(fn: () => Promise<void>) {
  return retryLoop(fn, 3);
}

export function retryLoop(fn: () => Promise<void>, tries: number) {
  const wait = computeBackoff(tries);
  return sleep(wait).then(fn);
}

export const computeBackoff = (n: number) => Math.pow(2, n) * 100;
`;
const UTIL_TS = `export async function sleep(ms: number) { return new Promise((r) => setTimeout(r, ms)); }\n`;

function makeRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "fd-memory-code-eval-repo-"));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "retry.ts"), RETRY_TS);
  writeFileSync(join(dir, "src", "util.ts"), UTIL_TS);
  return dir;
}

async function withRoot<T>(fn: (root: StoreRoot) => Promise<T> | T): Promise<T> {
  const data = mkdtempSync(join(tmpdir(), "fd-memory-code-eval-root-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      return await fn(root);
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

// Scripted embed sidecar: concept axes; "等待多久" has zero lexical overlap with the code.
const scriptedEmbed = (text: string): number[] => {
  if (/computeBackoff|Math\.pow|指数退避/.test(text)) return [1, 0, 0, 0];
  if (/retryLoop|cancelRetry/.test(text)) return [0, 1, 0, 0];
  if (/waiting|delay|等待多久/.test(text)) return [0.97, 0.05, 0.02, 0];
  return [0.05, 0.05, 0.95, 0];
};
const embedFn: EmbedFn = async (texts) => ({ vectors: texts.map(scriptedEmbed), model: "test-embed", tokens: texts.length });

test("code-eval ablates keyword/graph/vector and the gate keeps only positive-gain mechanisms", async () => {
  const repoDir = makeRepo();
  try {
    await withRoot(async (root) => {
      await indexCodeRepo(root, repoDir, { repo: "demo", embed: embedFn, now: new Date("2027-01-01T00:00:00Z") });
      let embedCalls = 0;
      let embeddedTexts = 0;
      const countingEmbed: EmbedFn = async (texts) => {
        embedCalls++;
        embeddedTexts += texts.length;
        return embedFn(texts);
      };
      const report = await evaluateCodeRecall(root, {
        repo: "demo",
        k: 5,
        budget: 2000,
        embed: countingEmbed,
        now: new Date("2027-01-01T00:00:00Z"),
        cases: [
          { id: "kw", family: "repoqa", query: "computeBackoff", expected: ["demo/src/retry.ts#computeBackoff"] },
          { id: "graph", family: "internal", query: "retryLoop", expected: ["demo/src/retry.ts#withRetry", "demo/src/util.ts#sleep"] },
          { id: "vec", family: "repoqa", query: "等待多久", expected: ["demo/src/retry.ts#computeBackoff"] },
        ],
      });
      assert.equal(report.schema, "code-memory-eval/1");
      assert.equal(report.embed_available, true);
      assert.deepEqual(report.variants.map((v) => v.variant), ["keyword", "keyword+graph", "keyword+vector", "keyword+vector+graph"]);
      assert.ok(report.variants.every((v) => v.available && v.cases === 3));
      const by = new Map(report.variants.map((v) => [v.variant, v]));
      const kw = by.get("keyword")!;
      const kg = by.get("keyword+graph")!;
      const kv = by.get("keyword+vector")!;
      const kvg = by.get("keyword+vector+graph")!;
      assert.equal(kw.hit1.toFixed(3), "0.333");
      assert.ok(kg.recall > kw.recall, `graph improves recall: ${kw.recall} -> ${kg.recall}`);
      assert.ok(kv.hit_k > kw.hit_k, `vector finds the paraphrase: ${kw.hit_k} -> ${kv.hit_k}`);
      assert.ok(kvg.ndcg >= kg.ndcg && kvg.ndcg >= kv.ndcg);
      assert.ok(kvg.ndcg > kw.ndcg);
      assert.ok(kvg.mrr > kw.mrr);
      assert.ok(kw.avg_tokens > 0 && kw.avg_tokens <= 2000);
      assert.ok(report.gate.kept_mechanisms.includes("graph"), report.gate.reason);
      assert.ok(report.gate.kept_mechanisms.includes("vector"), report.gate.reason);
      assert.deepEqual(report.gate.dropped_mechanisms, []);
      // Fair ablation: keyword+vector and keyword+vector+graph reuse each
      // query's embedding instead of calling the sidecar twice (whose
      // run-to-run variance can flip near-tied hits and fake a graph gain).
      assert.equal(embeddedTexts, 3, `each distinct query embedded once, got ${embeddedTexts}`);
      assert.equal(embedCalls, 3, "cached across vector variants");
      const md = renderCodeEvalMarkdown(report);
      assert.ok(md.includes("keyword+vector+graph") && md.includes("Gate:"));

      // Without an embed sidecar, vector variants are reported unavailable — not silently downgraded to keyword.
      const noEmbed = await evaluateCodeRecall(root, {
        repo: "demo",
        k: 5,
        cases: [{ id: "kw", family: "repoqa", query: "computeBackoff", expected: ["demo/src/retry.ts#computeBackoff"] }],
      });
      assert.equal(noEmbed.embed_available, false);
      const nv = noEmbed.variants.find((v) => v.variant === "keyword+vector")!;
      assert.equal(nv.available, false);
      assert.match(nv.unavailable_reason ?? "", /vector_unavailable/);
      assert.deepEqual(codeMechanismGate(noEmbed.variants).dropped_mechanisms, ["graph"], "no graph gain on a single keyword case → gate drops graph");
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test("codeMechanismGate keeps graph when its gain is marginal on top of vector (Qwen 2027-01-02 shape)", () => {
  type GateInput = Parameters<typeof codeMechanismGate>[0];
  const base = { variant: "keyword", available: true, ndcg: 0.604, recall: 0.778 };
  const kg = { variant: "keyword+graph", available: true, ndcg: 0.604, recall: 0.778 };
  const kv = { variant: "keyword+vector", available: true, ndcg: 0.794, recall: 0.889 };
  const kvg = { variant: "keyword+vector+graph", available: true, ndcg: 0.805, recall: 0.944 };
  const gate = codeMechanismGate([base, kg, kv, kvg] as unknown as GateInput);
  assert.deepEqual(gate.kept_mechanisms, ["keyword", "graph", "vector"]);
  assert.deepEqual(gate.dropped_mechanisms, []);
  assert.match(gate.reason, /marginal on keyword\+vector/);
});

test("shipped internal code-eval dataset loads with all three families and valid refs shape", () => {
  const ds = loadCodeEvalDataset(join(BENCH_DIR, "code-memory-internal.json"));
  assert.equal(ds.repo, "fd-memory");
  assert.ok(ds.cases.length >= 15);
  const families = new Set(ds.cases.map((c) => c.family));
  assert.ok(families.has("repoqa") && families.has("bug_localisation") && families.has("internal"));
  for (const c of ds.cases) {
    assert.ok(c.expected.every((e) => /^fd-memory\/src\/.+#.+/.test(e)), `bad ref in ${c.id}: ${c.expected.join(",")}`);
  }
});
