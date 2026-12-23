// memory-recall-bench 1.1 判据：干净跑确定性 + 三分数在 [0,1] + 四个阶段真的动过数据。
//
// 这里刻意区分「分数恰好是 1」与「指标能区分好坏」：一个恒 1 的指标和恒 0 一样没用
// （criterion-must-fire-on-real-data）。所以除了确定性，还要断言
//   · 删除阶段删掉的页真的不出现在任何返回里；
//   · 修改阶段落的 supersede 边真的让被取代页在 includeSuperseded 面出现、默认面隐藏；
//   · noise_rate 在干净跑里非 0（邻实体交叉引用真的漏进过结果），否则它量不出东西。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runBench, purgeBenchData, scoreResults, type BenchAsked, type BenchQuestion } from "../bench/memory-bench.js";
import { RootDb, SHARED_TABLES } from "../db.js";
import { rootSchemaName } from "../store.js";
import { rootDbFor, hasPg, pgUrl } from "./pg-helpers.js";

const SMALL = { entities: 10, versions: 5, recall: 4, temporal: 4 };
const CLI = fileURLToPath(new URL("../bench/memory-bench.js", import.meta.url));
const MEMORY_BENCH_CLI = fileURLToPath(new URL("../../scripts/memory-bench.mjs", import.meta.url));
const BASELINE_PATH = fileURLToPath(new URL("../../bench/baseline.json", import.meta.url));

function cleanup(dir: string): void {
  try {
    if (hasPg()) purgeBenchData(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

function bench(opts: Parameters<typeof runBench>[1] = SMALL) {
  const dir = mkdtempSync(join(tmpdir(), "fd-bench-test-"));
  try {
    return { dir, report: runBench(dir, opts) };
  } catch (err) {
    cleanup(dir);
    throw err;
  }
}

test("clean run: three scores present and inside [0,1]", () => {
  const { dir, report } = bench();
  try {
    const { scores } = report;
    for (const key of ["recall_at_k", "temporal_accuracy", "noise_rate"] as const) {
      assert.equal(typeof scores[key], "number", `${key} missing`);
      assert.ok(scores[key] >= 0 && scores[key] <= 1, `${key} out of range: ${scores[key]}`);
    }
    // 空白基准：答案永远召不回来时所有分数为 0，照样「确定性」——那证明不了基准可用。
    assert.ok(scores.recall_at_k > 0, "recall_at_k must be non-zero on the clean corpus");
    assert.ok(report.asked.length === SMALL.recall + SMALL.temporal, "every question must be asked");
  } finally {
    cleanup(dir);
  }
});

test("same corpus twice → scores identical, bit for bit", () => {
  const a = bench();
  const b = bench();
  try {
    assert.deepEqual(a.report.scores, b.report.scores);
    assert.deepEqual(a.report.asked, b.report.asked, "per-question returned rows must match too");
  } finally {
    cleanup(a.dir);
    cleanup(b.dir);
  }
});

test("corpus generator carries no clock or random source", () => {
  // 确定性自证：双跑对照只能证明「这两次一样」，证明不了语料没有时钟/随机源——
  // 同一毫秒内跑两次就连 Date.now 都一致。直接查源码。
  const src = readFileSync(fileURLToPath(new URL("../../src/bench/memory-bench.ts", import.meta.url)), "utf8");
  const code = src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
  for (const forbidden of ["Date.now", "Math.random", "new Date(", "randomUUID", "performance.now"]) {
    assert.ok(!code.includes(forbidden), `bench must be deterministic, found ${forbidden}`);
  }
});

test("two separate processes print byte-identical scores", () => {
  // 同一进程内双跑抓不到进程级时钟/随机源；隔进程才有差别可抓。
  const one = execFileSync("node", [CLI], { encoding: "utf8" });
  const two = execFileSync("node", [CLI], { encoding: "utf8" });
  assert.equal(one, two);
  const scores = JSON.parse(one).scores;
  assert.ok(Object.keys(scores).length === 3);
});

test("all four phases acted on the corpus", () => {
  const { dir, report } = bench();
  try {
    const e0 = "e00";
    const everyReturned = report.asked.flatMap((a) => a.returned);
    // delete: v0 的唯一短语在删除后不应再被任何问题返回。
    assert.ok(!everyReturned.includes(`default/facts/fact-${e0}-v0.md`), "forgotten page must never come back");
    assert.ok(!everyReturned.some((p) => p.includes(`${e0}-v0`)), "no v0 residue in any answer");

    // modify: 被取代页在 includeSuperseded 的读数面出现（temporal 问走这一面），
    // 在默认面消失（recall 问走这一面）——supersede 边真的落库了。
    const temporalRetired = report.asked
      .filter((a) => a.question.kind === "temporal")
      .flatMap((a) => a.question.retired ?? []);
    assert.ok(
      report.asked.some((a) => a.question.kind === "temporal" && (a.question.retired ?? []).some((p) => a.returned.includes(p))),
      "superseded pages must be visible on the includeSuperseded face, otherwise the temporal race is empty",
    );
    assert.ok(temporalRetired.length > 0);

    // Q&A: 每个 recall 问都至少返回过一行，否则 k 面空了。
    for (const a of report.asked.filter((x) => x.question.kind === "recall")) {
      assert.ok(a.returned.length > 0, `${a.question.id} returned nothing`);
    }

    // 落库证据：superseded_edges 应有每个实体一条。
    // runBench 用 StoreRoot(dataDir,"u-bench") 打开的是 rootSchemaName(dir,"u-bench")
    // 那个 root_key 视界；旧写法用 rootDbFor(伪路径) 会派生到另一个空 root_key（实测 0 条边）。
    const db = new RootDb(pgUrl(), { rootKey: rootSchemaName(dir, "u-bench") });
    try {
      const n = Number((db.db.prepare("SELECT COUNT(*) AS n FROM superseded_edges").get() as { n: number }).n);
      assert.ok(n >= SMALL.entities, `expected >= ${SMALL.entities} supersede edges, got ${n}`);
    } finally {
      db.db.close();
    }
  } finally {
    cleanup(dir);
  }
});

test("teardown purges the temporary bench root rows", () => {
  const { dir } = bench();
  const rootKey = rootSchemaName(dir, "u-bench");
  const count = (table: string): number => {
    const db = new RootDb(pgUrl(), { rootKey });
    try {
      return Number((db.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
    } finally {
      db.close();
    }
  };
  try {
    assert.ok(count("pages") > 0, "bench must write pages before teardown");
  } finally {
    cleanup(dir);
  }
  for (const table of SHARED_TABLES.filter((t) => t !== "schema_meta")) {
    assert.equal(count(table), 0, `${table} still has rows after teardown purge`);
  }
});

test("scorer discriminates: each metric can fall on a worse answer set", () => {
  // 干净语料上三项都是 1 / 0.25，看不出打分器是否真的在判事。这里手工喂三个
  // 「更差」的返回集，逐个证明对应分数会往下走——判据自身会响。
  const q = (kind: "recall" | "temporal"): BenchQuestion => ({
    id: `${kind}-x`,
    kind,
    query: "entity-x",
    expected: [`cur-${kind}.md`],
    retired: kind === "temporal" ? ["old.md"] : undefined,
    related: [`cur-${kind}.md`, "old.md"],
  });
  const perfect = [
    { question: q("recall"), returned: ["cur-recall.md"] },
    { question: q("temporal"), returned: ["cur-temporal.md", "old.md"] },
  ] as BenchAsked[];
  assert.deepEqual(scoreResults(perfect), { recall_at_k: 1, temporal_accuracy: 1, noise_rate: 0 });

  // 召回漏掉预期页 → recall 掉。
  const missed: BenchAsked[] = [{ ...perfect[0], returned: ["other.md"] }, perfect[1]];
  assert.ok(scoreResults(missed).recall_at_k < 1, "recall_at_k must drop when the expected page is absent");

  // 被取代页排到现行页前面 → temporal 掉（这正是 --poison 要制造的形态）。
  const stale: BenchAsked[] = [perfect[0], { ...perfect[1], returned: ["old.md", "cur-temporal.md"] }];
  assert.ok(scoreResults(stale).temporal_accuracy < 1, "temporal_accuracy must drop when a retired page outranks the current one");

  // 族外页混进返回 → noise 涨。
  const noisy: BenchAsked[] = [perfect[0], { ...perfect[1], returned: ["cur-temporal.md", "unrelated.md"] }];
  assert.ok(scoreResults(noisy).noise_rate > 0, "noise_rate must rise when an unrelated page is returned");
});

test("noise metric can fire: clean run still leaks neighbour pages", () => {
  // 交叉引用页（引述别的实体短语）会漏进结果。若 noise_rate 恒 0，它量不出退化。
  const { dir, report } = bench();
  try {
    assert.ok(report.scores.noise_rate > 0, "noise_rate is structurally 0 — the metric cannot fire");
  } finally {
    cleanup(dir);
  }
});

test("poison injects retired pages → temporal_accuracy strictly decreases", () => {
  // --poison 注入被取代页到现行页之前，temporal_accuracy 必须严格下降。
  const clean = bench();
  const poisoned = bench({ ...SMALL, poison: true });
  try {
    assert.ok(
      poisoned.report.scores.temporal_accuracy < clean.report.scores.temporal_accuracy,
      `poison must decrease temporal_accuracy: clean=${clean.report.scores.temporal_accuracy} poisoned=${poisoned.report.scores.temporal_accuracy}`
    );
    // 确认被注入的退休页确实出现在返回里（点名路径）。
    const injected = poisoned.report.asked
      .filter((a) => a.question.kind === "temporal")
      .some((a) => a.returned.includes(a.question.retired?.[0] ?? ""));
    assert.ok(injected, "poisoned run must contain injected retired page in returned rows");
  } finally {
    cleanup(clean.dir);
    cleanup(poisoned.dir);
  }
});

test("poison run is deterministic: two poisoned runs bit-identical", () => {
  const a = bench({ ...SMALL, poison: true });
  const b = bench({ ...SMALL, poison: true });
  try {
    assert.deepEqual(a.report.scores, b.report.scores);
    assert.deepEqual(a.report.asked, b.report.asked);
  } finally {
    cleanup(a.dir);
    cleanup(b.dir);
  }
});

test("baseline comparison: clean run matches baseline (rc=0)", () => {
  // 干净跑与 baseline.json 一致，CLI rc=0。
  const out = execFileSync("node", [MEMORY_BENCH_CLI, "--baseline", BASELINE_PATH], { encoding: "utf8" });
  const { scores } = JSON.parse(out);
  assert.equal(scores.recall_at_k, 1.0);
  assert.equal(scores.temporal_accuracy, 1.0);
  // PG-only 改基线（2026-12-19）：SQLite 时代 FTS 腿是 bm25 排序（命中词频高的
  // 现行页排前，xref 页被挤出 top-5）→ noise_rate 0.25。PG 没有 fts5/rank，
  // 检索面是 ILIKE 候选 + updated_at DESC（最近写的 xref 页排前）→ 实测
  // 0.6375（51/80）。这是检索排序语义的差异，不是打分器或召回退化：
  // recall/temporal 仍为 1.0，noise_rate 仍可触发（>0）。若恢复 bm25 级排序，
  // 应连同本基线一起改回。
  assert.equal(scores.noise_rate, 0.6375);
});

test("baseline comparison: degraded baseline >2pp triggers rc=1", () => {
  // 构造劣化 3pp 的假基线：temporal_accuracy 0.97。跑 poison（temporal≈0）对比该基线，
  // 0.0 < 0.97 - 0.02 → 检测到劣化，rc=1 且点名 temporal_accuracy。
  const { dir } = bench();
  try {
    const degradedBaseline = join(dir, "degraded-baseline.json");
    // baseline: recall=1.0, temporal=1.0, noise=0.25
    // degraded: temporal=0.97 (劣化 3pp)
    writeFileSync(degradedBaseline, JSON.stringify({ scores: { recall_at_k: 1.0, temporal_accuracy: 0.97, noise_rate: 0.25 } }));
    try {
      execFileSync("node", [MEMORY_BENCH_CLI, "--poison", "--baseline", degradedBaseline], { encoding: "utf8" });
      assert.fail("expected non-zero exit code for degraded baseline");
    } catch (err: unknown) {
      const e = err as { status: number; stderr?: string; stdout?: string };
      assert.equal(e.status, 1, "degraded baseline must exit with rc=1");
      const output = (e.stdout ?? "") + (e.stderr ?? "");
      assert.ok(output.includes("temporal_accuracy"), "must name the degraded metric");
      assert.ok(output.includes("劣化") || output.includes("degrad"), "must indicate degradation");
    }
  } finally {
    cleanup(dir);
  }
});

test("baseline comparison: clean run with --poison degrades >2pp on temporal (rc=1)", () => {
  // --poison 跑出来的 temporal_accuracy 会比 baseline 低 >2pp，CLI rc=1 且点名 temporal_accuracy。
  const { dir } = bench();
  try {
    try {
      execFileSync("node", [MEMORY_BENCH_CLI, "--poison", "--baseline", BASELINE_PATH], { encoding: "utf8" });
      assert.fail("expected non-zero exit code for poison run vs baseline");
    } catch (err: unknown) {
      const e = err as { status: number; stderr?: string; stdout?: string };
      assert.equal(e.status, 1, "poison run vs baseline must exit with rc=1");
      const output = (e.stdout ?? "") + (e.stderr ?? "");
      assert.ok(output.includes("temporal_accuracy"), "must name temporal_accuracy as degraded");
    }
  } finally {
    cleanup(dir);
  }
});
