// memory-recall-bench 1.1 — 确定性召回基准：语料生成 + 写—改—删—问四阶段执行 + 三项分数。
//
// 语料由索引算术生成：不读时钟、不掷随机数，同一参数任何两次运行得到逐位相同的分数
// （判据：src/test/memory-bench.test.ts 的双跑对照、CLI rc=0、以及源码无 Date.now /
// Math.random 的自证扫描）。
//
// 读数面口径：
// - recall_at_k：k=5 的 FTS 面，每个问题命中预期页即算命中。
// - temporal_accuracy：双时态读数面（memory-bitemporal-links）合并前，用
//   includeSuperseded 近似——现行页与被取代页同时在候选集里，判「现行页排在被取代页
//   之前」，而不是「旧页已被隐藏」；后者在默认读面上恒真，触发不了。
// - noise_rate：所有问题返回行里主体与问题实体无关的占比（同一实体自己的旧版本是
//   被取代的答案，不算噪声）。语料里的交叉引用笔记保证它在干净跑里就 > 0——一个
//   恒 0 的指标量不出退化。

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { StoreRoot, pgUrlFor, rootSchemaName } from "../store.js";
import { RootDb } from "../db.js";
import type { OkfPage } from "../okf.js";

export const BENCH_ROOT_KEY = "u-bench";
export const BENCH_K = 5;
export const BENCH_DEFAULT = { entities: 10, versions: 5, recall: 10, temporal: 10 } as const;
// 固定时间戳：newPage() 会盖 nowStamp()，语料页因此手工构造以保持确定性。
const BENCH_FIXED_AT = "2026-01-01T00:00:00.000Z";
const PROJECT = "default";

export interface BenchOptions {
  entities?: number;
  versions?: number;
  recall?: number;
  temporal?: number;
  /** 注入被取代页到返回结果前端，制造 temporal_accuracy 严格下降的退化场景。 */
  poison?: boolean;
}

export interface BenchQuestion {
  id: string;
  kind: "recall" | "temporal";
  query: string;
  /** 命中集；temporal 问的 expected[0] 是该实体的现行页。 */
  expected: string[];
  /** 该实体族里已被取代的页——在现行页之前出现，该问即失分。 */
  retired?: string[];
  /** 问题实体自己的页（主体是它）。族外页才是 noise——语义按提案原文「无关」。 */
  related: string[];
}

export interface BenchScores {
  recall_at_k: number;
  temporal_accuracy: number;
  noise_rate: number;
}

export interface BenchAsked {
  question: BenchQuestion;
  returned: string[];
}

export interface BenchReport {
  scores: BenchScores;
  asked: BenchAsked[];
}

const eid = (i: number): string => `e${String(i).padStart(2, "0")}`;
const factPath = (e: string, v: number): string => `${PROJECT}/facts/fact-${e}-v${v}.md`;
const currentPath = (e: string): string => `${PROJECT}/facts/current-${e}.md`;

// 每页一个确定性的生成时间：updated_at 从 generated.at 派生（us-mkf-long-term-durability），
// 若所有页共用同一时刻，recency 排序就退化成并列、基准不再可复现。序号即写入顺序，
// 与旧基准「updated_at=写入时刻」的先后关系逐页一致。
const pad2 = (n: number): string => String(n).padStart(2, "0");
// 纯整数算术，不碰时钟：seq 秒加到 2026-01-01T00:00:00.000Z 上（基准规模 seq < 86400）。
const benchAt = (seq: number): string =>
  `2026-01-01T${pad2(Math.floor(seq / 3600))}:${pad2(Math.floor((seq % 3600) / 60))}:${pad2(seq % 60)}.000Z`;

function page(type: string, title: string, body: string, extra: Record<string, unknown> = {}, seq = 0): OkfPage {
  return {
    frontmatter: { type, title, generated: { by: "bench:fd-memory", at: benchAt(seq) }, ...extra },
    body: `${body}\n`,
  };
}

/**
 * 写—改—删—问四阶段。returns 里既有分数也有逐问返回行——1.2 的 --poison 在
 * scoreResults 之前往 returned 里注入旧页，并用这里的路径点名。
 */
export function runBench(dataDir: string, opts: BenchOptions = {}): BenchReport {
  const n = { ...BENCH_DEFAULT, ...opts };
  // 三位实体号会与前缀互为子串（entity-e001 命中 entity-e00），两位编号上限 100。
  if (!(n.entities >= 1 && n.entities <= 100)) throw new Error(`entities 须在 1..100，收到 ${n.entities}`);
  // versions ≥ 4：v0 被删、尾版被现行页取代，v2 的两侧都得有版本，召回问才打得到
  // 一个在世页。给 3 时 v2 自己就是被取代的尾版，recall_at_k 恒 0。
  if (n.versions < 4) throw new Error(`versions 须 ≥ 4，收到 ${n.versions}`);
  if (n.recall < 0 || n.temporal < 0) throw new Error("recall / temporal 不能为负");

  const root = new StoreRoot(dataDir, BENCH_ROOT_KEY);
  const last = n.versions - 1;
  const entity = (q: number): string => eid(q % n.entities);
  // related = 主体是问题实体的页（全部在世版本）：族外页才算 noise。
  const relatedOf = (e: string): string[] => [
    currentPath(e),
    // v0 已删，不在任何读数面。
    ...Array.from({ length: n.versions - 1 }, (_, v) => factPath(e, v + 1)),
  ];

  // 写：每个实体 n.versions 条历史版本页；正文交叉引用下一实体，给 noise 提供真实来源。
  for (let i = 0; i < n.entities; i++) {
    const e = eid(i);
    const next = eid((i + 1) % n.entities);
    for (let v = 0; v < n.versions; v++) {
      root.writePage(PROJECT, "facts", `fact-${e}-v${v}`,
        page("fact", `entity-${e} 版本 v${v}`, `entity-${e} 版本 v${v}：值为 ${i * n.versions + v}。关联 entity-${next}。`, {}, i * n.versions + v));
    }
  }

  // 改：每个实体写一条现行页，取代其尾版（superseded_edges 由 indexPage 落库）。
  for (let i = 0; i < n.entities; i++) {
    const e = eid(i);
    const next = eid((i + 1) % n.entities);
    root.writePage(PROJECT, "facts", `current-${e}`,
      page("fact", `entity-${e} 现行结论`,
        // 实体词重复三次：现行页必须稳定压过旧版与邻实体交叉引用，否则 temporal 干净跑就亮红。
        `entity-${e} 现行结论：entity-${e} 的最终值为 ${i * n.versions + n.versions}；再次确认 entity-${e}。关联 entity-${next}。`,
        { supersedes: [`fact-${e}-v${last}`] }, n.entities * n.versions + i));
  }

  // 噪声源：一条笔记引述某实体的 v2 短语，但主体是别的记录——族外页。它必然命中
  // v2 问、也必然占一个 k 位：若它不进来，noise_rate 就是结构性的 0（criterion-
  // must-fire-on-real-data）。每个 recall 问写一条；recall > entities 时同路径重写。
  for (let q = 0; q < n.recall; q++) {
    const e = entity(q);
    const neighbour = eid((q + 1) % n.entities);
    root.writePage(PROJECT, "notes", `xref-${e}`,
      page("note", `会议纪要：提及 entity-${e} 与 entity-${neighbour}`,
        `会议纪要（主体：排期）—— 顺带引述 entity-${e} 版本 v2 的表述，并与 entity-${neighbour} 版本 v2 对照。`, {}, n.entities * n.versions + n.entities + q));
  }

  // 删：逻辑删除每个实体的最早版本，删掉的内容不得再出现。删不动就整轮失败——
  // 静默跳过一个阶段的基准等于少测一个阶段，分数会看起来更好。
  for (let i = 0; i < n.entities; i++) {
    if (!root.forgetPage(factPath(eid(i), 0))) throw new Error(`delete 阶段失败：${factPath(eid(i), 0)} 不在或已删`);
  }

  // 问：recall 打唯一短语（v2 页），temporal 打实体词（现行页 vs 被取代页同场竞争）。
  const questions: BenchQuestion[] = [];
  for (let q = 0; q < n.recall; q++) {
    const e = entity(q);
    questions.push({
      id: `recall-${e}`,
      kind: "recall",
      query: `entity-${e} 版本 v2`,
      expected: [factPath(e, 2)],
      related: relatedOf(e),
    });
  }
  for (let q = 0; q < n.temporal; q++) {
    const e = entity(q);
    questions.push({
      id: `temporal-${e}`,
      kind: "temporal",
      query: `entity-${e}`,
      expected: [currentPath(e)],
      retired: [factPath(e, last)],
      related: relatedOf(e),
    });
  }

  const asked: BenchAsked[] = questions.map((question) => ({
    question,
    returned: root.db
      .searchPages(question.query, BENCH_K, null, undefined, undefined, { includeSuperseded: question.kind === "temporal" })
      .map((row) => row.path),
  }));

  // poison：对 temporal 问，把被取代页注入到现行页之前，制造退化。
  if (n.poison) {
    for (const a of asked) {
      if (a.question.kind === "temporal" && a.question.retired && a.question.retired.length > 0) {
        const retired = a.question.retired[0];
        const currentIdx = a.returned.indexOf(a.question.expected[0]);
        if (currentIdx >= 0) {
          // 把被取代页插到现行页之前
          a.returned.splice(currentIdx, 0, retired);
          // 截断到 k
          if (a.returned.length > BENCH_K) a.returned.length = BENCH_K;
        } else {
          // 现行页不在返回里，直接加到前端
          a.returned.unshift(retired);
          if (a.returned.length > BENCH_K) a.returned.length = BENCH_K;
        }
      }
    }
  }

  return { scores: scoreResults(asked), asked };
}

/** 纯函数：分数只取决于逐问返回行，1.2 的注入自证在同一处打分。 */
export function scoreResults(asked: BenchAsked[]): BenchScores {
  let recallHits = 0;
  let recallTotal = 0;
  let temporalPass = 0;
  let temporalTotal = 0;
  let noiseRows = 0;
  let allRows = 0;

  for (const { question, returned } of asked) {
    const expected = new Set(question.expected);
    // noise 的判据是「与问题实体无关」，不是「不等于预期页」：同一实体自己的
    // 旧版本是被取代的答案，不是噪声。按前者计，一个恒 0 的指标量不出退化。
    const related = new Set(question.related);
    noiseRows += returned.filter((p) => !related.has(p)).length;
    allRows += returned.length;

    if (question.kind === "recall") {
      recallTotal++;
      if (returned.some((p) => expected.has(p))) recallHits++;
    } else {
      temporalTotal++;
      const current = returned.indexOf(question.expected[0]);
      const retiredRanks = (question.retired ?? []).map((p) => returned.indexOf(p)).filter((r) => r >= 0);
      const firstRetired = retiredRanks.length > 0 ? Math.min(...retiredRanks) : Infinity;
      if (current >= 0 && current < firstRetired) temporalPass++;
    }
  }

  return {
    recall_at_k: recallTotal > 0 ? recallHits / recallTotal : 0,
    temporal_accuracy: temporalTotal > 0 ? temporalPass / temporalTotal : 0,
    noise_rate: allRows > 0 ? noiseRows / allRows : 0,
  };
}

/**
 * 清掉一次基准临时 dataDir 对应的 root 行。
 *
 * 共享 memory schema + root_key 落地后，rmSync(dataDir) 只删了本地临时目录，
 * 该 root_key 的行仍留在 PG 里；每次基准/测试都会新增一个 u_bench_* root_key，
 * 不清理就会持续堆积。调用方负责在 finally 里调用（CLI 与测试共用）。
 */
export function purgeBenchData(dataDir: string): void {
  const rootKey = rootSchemaName(dataDir, BENCH_ROOT_KEY);
  const db = new RootDb(pgUrlFor(BENCH_ROOT_KEY), { rootKey });
  try {
    db.purgeRootData();
  } finally {
    db.close();
  }
}

function main(): void {
  const dataDir = mkdtempSync(join(tmpdir(), "fd-memory-bench-"));
  try {
    const { scores, asked } = runBench(dataDir);
    console.log(JSON.stringify({ scores, questions: asked.length }, null, 1));
    const outOfRange = Object.entries(scores).filter(([, v]) => !(v >= 0 && v <= 1));
    if (outOfRange.length > 0) {
      console.error(`分数越界: ${outOfRange.map(([k, v]) => `${k}=${v}`).join(", ")}`);
      process.exitCode = 1;
    }
  } finally {
    try {
      purgeBenchData(dataDir);
    } finally {
      rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
