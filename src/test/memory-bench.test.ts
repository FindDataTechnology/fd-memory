// memory-recall-bench 1.1 判据：干净跑确定性 + 三分数在 [0,1] + 四个阶段真的动过数据。
//
// 这里刻意区分「分数恰好是 1」与「指标能区分好坏」：一个恒 1 的指标和恒 0 一样没用
// （criterion-must-fire-on-real-data）。所以除了确定性，还要断言
//   · 删除阶段删掉的页真的不出现在任何返回里；
//   · 修改阶段落的 supersede 边真的让被取代页在 includeSuperseded 面出现、默认面隐藏；
//   · noise_rate 在干净跑里非 0（邻实体交叉引用真的漏进过结果），否则它量不出东西。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { runBench, scoreResults, type BenchAsked, type BenchQuestion } from "../bench/memory-bench.js";
import { RootDb } from "../db.js";

const SMALL = { entities: 10, versions: 5, recall: 4, temporal: 4 };
const CLI = fileURLToPath(new URL("../bench/memory-bench.js", import.meta.url));

function bench() {
  const dir = mkdtempSync(join(tmpdir(), "fd-bench-test-"));
  try {
    return { dir, report: runBench(dir, SMALL) };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
  }
});

test("same corpus twice → scores identical, bit for bit", () => {
  const a = bench();
  const b = bench();
  try {
    assert.deepEqual(a.report.scores, b.report.scores);
    assert.deepEqual(a.report.asked, b.report.asked, "per-question returned rows must match too");
  } finally {
    rmSync(a.dir, { recursive: true, force: true });
    rmSync(b.dir, { recursive: true, force: true });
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
    const db = new RootDb(join(dir, "owners", "u-bench", "db", "memory.sqlite"));
    try {
      const n = Number((db.db.prepare("SELECT COUNT(*) AS n FROM superseded_edges").get() as { n: number }).n);
      assert.ok(n >= SMALL.entities, `expected >= ${SMALL.entities} supersede edges, got ${n}`);
    } finally {
      db.db.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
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
    rmSync(dir, { recursive: true, force: true });
  }
});
