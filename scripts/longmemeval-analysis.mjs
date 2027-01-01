#!/usr/bin/env node
// LongMemEval-S error attribution + k=10 retrieval ceiling
// (`longmemeval-error-analysis/1`).
//
// Reads the committed k=5 QA report and the committed k=5/k=10 retrieval
// report, joins them per question_id via the pure analyzeLongMemEval()
// function and writes:
//   bench/longmemeval-s-error-analysis.json  (machine-readable analysis)
//   bench/longmemeval-s-error-analysis.md    (tables + sample questions)
//
// Offline only: no network, no API keys, no LLM calls. The analysis never
// reports a k=10 QA accuracy — k10_qa_executed is always false and
// k10_retrieval_upside is a retrieval reachability ceiling only.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { analyzeLongMemEval, LONGMEMEVAL_ERROR_MODES } from "../dist/longmemeval-analysis.js";

const ROOT = resolve(fileURLToPath(new URL("..", import.meta.url)));

const DEFAULTS = {
  qa: "bench/longmemeval-s-qa-report.json",
  retrieval: "bench/longmemeval-s-report.json",
  outJson: "bench/longmemeval-s-error-analysis.json",
  outMd: "bench/longmemeval-s-error-analysis.md",
};

function usage() {
  return [
    "Usage: node scripts/longmemeval-analysis.mjs [options]",
    "",
    "  --qa <path>         QA report (default bench/longmemeval-s-qa-report.json)",
    "  --retrieval <path>  retrieval report (default bench/longmemeval-s-report.json)",
    "  --out-json <path>   JSON output (default bench/longmemeval-s-error-analysis.json)",
    "  --out-md <path>     Markdown output (default bench/longmemeval-s-error-analysis.md)",
    "  -h, --help          show this help",
  ].join("\n");
}

function parseArgs(argv) {
  const args = { ...DEFAULTS };
  const map = { "--qa": "qa", "--retrieval": "retrieval", "--out-json": "outJson", "--out-md": "outMd" };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    if (flag === "-h" || flag === "--help") {
      process.stdout.write(`${usage()}\n`);
      process.exit(0);
    }
    const key = map[flag];
    if (!key) throw new Error(`unknown argument: ${flag}`);
    const value = argv[i + 1];
    if (!value || value.startsWith("--")) throw new Error(`missing value for ${flag}`);
    args[key] = value;
    i += 1;
  }
  return args;
}

function rel(p) {
  const r = relative(ROOT, resolve(ROOT, p));
  return r && !r.startsWith("..") ? r : p;
}

function pct(part, whole) {
  return whole > 0 ? `${((100 * part) / whole).toFixed(1)}%` : "0.0%";
}

function mdCell(text) {
  return String(text).replace(/\r?\n/g, " ").replace(/\|/g, "\\|").trim();
}

function truncate(text, max = 220) {
  const flat = mdCell(text);
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function buildMarkdown(analysis, meta) {
  const { totals, by_type: byType, overall_modes: modes, k10_retrieval_upside: upside } = analysis;
  const nonAbsWrong = totals.non_abstention_wrong;
  const accuracy = totals.questions > 0 ? (totals.correct / totals.questions).toFixed(3) : "0.000";
  const lines = [];

  lines.push("# LongMemEval-S 错题归因与 k=10 检索上限（longmemeval-error-analysis/1）");
  lines.push("");
  lines.push(`生成时间：${analysis.generated_at}`);
  lines.push("");
  lines.push("数据来源：");
  lines.push(
    `- QA 报告：\`${rel(meta.qa)}\`（文件 sha256 \`${meta.qaSha}\`，dataset_sha256 \`${analysis.dataset_sha256_qa}\`）`,
  );
  lines.push(
    `- 检索报告：\`${rel(meta.retrieval)}\`（文件 sha256 \`${meta.retrievalSha}\`，dataset_sha256 \`${analysis.dataset_sha256_retrieval}\`）`,
  );
  lines.push("");
  lines.push("## 结论摘要");
  lines.push("");
  lines.push(
    `- k=5 端到端 QA 准确率：${totals.correct}/${totals.questions} = ${accuracy}（${pct(totals.correct, totals.questions)}）；错题 ${totals.wrong} 道 = abstention ${totals.abstention_wrong} 道 + 非 abstention ${nonAbsWrong} 道。`,
  );
  lines.push(
    `- abstention 题共 ${totals.abstention_questions} 道：答对 ${totals.abstention_correct}、答错 ${totals.abstention_wrong}（单列，不进入下方 4 类错因）。`,
  );
  lines.push(`- 非 abstention ${nonAbsWrong} 道错题的错因分布：`);
  for (const mode of LONGMEMEVAL_ERROR_MODES) {
    lines.push(`  - \`${mode}\`：${modes[mode]} 道（${pct(modes[mode], nonAbsWrong)}）`);
  }
  lines.push(
    `- **k=10 检索上限（k10_retrieval_upside）**：${upside.count} 道——这些题 k=5 未命中、k=10 命中（${pct(upside.count, totals.questions)} of ${totals.questions}，${pct(upside.count, nonAbsWrong)} of 非 abstention 错题）。`,
  );
  lines.push(
    `- **k10_qa_executed = ${analysis.k10_qa_executed}**：k=10 端到端 QA 尚未实跑；上面的 ${upside.count} 道只是“证据在 k=10 才可被检索到”的检索可达上限，**不是 k=10 QA 得分，也不代表 k=10 QA 会答对**。`,
  );
  lines.push("");
  lines.push("## 按题型");
  lines.push("");
  lines.push(
    "| 题型 | total | correct | wrong | retrieval_only_at_10 | retrieval_miss_k10 | context_present_answer_wrong | retrieval_record_missing |",
  );
  lines.push("| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
  for (const [type, b] of Object.entries(byType)) {
    lines.push(
      `| ${mdCell(type)} | ${b.total} | ${b.correct} | ${b.wrong} | ${b.retrieval_only_at_10} | ${b.retrieval_miss_k10} | ${b.context_present_answer_wrong} | ${b.retrieval_record_missing} |`,
    );
  }
  lines.push(
    `| **合计** | ${totals.questions} | ${totals.correct} | ${totals.wrong} | ${modes.retrieval_only_at_10} | ${modes.retrieval_miss_k10} | ${modes.context_present_answer_wrong} | ${modes.retrieval_record_missing} |`,
  );
  lines.push("");
  lines.push(
    "> 口径：`total/correct/wrong` 覆盖该题型全部题目（含 abstention 题）；后四列只统计非 abstention 错题，因此合计行的后四列之和 = 非 abstention 错题数，小于 `wrong`（差额为 abstention 错题）。",
  );
  lines.push("");
  lines.push("## 错因分布（非 abstention 错题）");
  lines.push("");
  lines.push("| 错因 | 题数 | 占非 abstention 错题 | 含义 |");
  lines.push("| --- | ---: | ---: | --- |");
  const meaning = {
    retrieval_only_at_10: "k=5 未命中、k=10 命中（k=10 检索可补，检索上限）",
    retrieval_miss_k10: "k=5 与 k=10 均未命中（k=10 也检索不到，信息缺失）",
    context_present_answer_wrong: "k=5 已命中仍答错（证据在上下文里，归因于推理/判答）",
    retrieval_record_missing: "非 abstention 题缺检索记录（数据不一致）",
  };
  for (const mode of LONGMEMEVAL_ERROR_MODES) {
    lines.push(`| \`${mode}\` | ${modes[mode]} | ${pct(modes[mode], nonAbsWrong)} | ${meaning[mode]} |`);
  }
  lines.push("");
  lines.push("## 样例题（每类最多 10 条）");
  lines.push("");
  for (const mode of LONGMEMEVAL_ERROR_MODES) {
    const cases = analysis.sample_cases[mode] ?? [];
    lines.push(`### ${mode}（${modes[mode]} 道，展示 ${cases.length} 条）`);
    lines.push("");
    if (cases.length === 0) {
      lines.push("（无）");
    } else {
      for (const c of cases) {
        lines.push(`- \`${c.question_id}\`（${c.question_type}）：${truncate(c.question)}`);
      }
    }
    lines.push("");
  }
  lines.push("## 边界说明");
  lines.push("");
  lines.push(
    "这是基于 k=5 QA 报告与 470 题检索明细的离线归因；k=10 QA 未实跑（见 `k10_qa_executed=false`），`k10_retrieval_upside` 只是检索上限，不等于 QA 会答对。",
  );
  lines.push("不伪造、不估算任何 k=10 端到端 QA 准确率；未修改 LongMemEval 数据集与 answer/judge prompt。");
  lines.push("");
  lines.push("## 复跑");
  lines.push("");
  lines.push("```sh");
  lines.push("npm run build");
  lines.push("node scripts/longmemeval-analysis.mjs");
  lines.push("```");
  lines.push("");
  lines.push("## 备注（来自分析 notes）");
  lines.push("");
  for (const note of analysis.notes) lines.push(`- ${note}`);
  lines.push("");
  return `${lines.join("\n")}\n`;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`longmemeval-analysis: ${err.message}\n${usage()}\n`);
    process.exit(2);
  }

  const qaFile = resolve(ROOT, args.qa);
  const retrievalFile = resolve(ROOT, args.retrieval);
  const outJson = resolve(ROOT, args.outJson);
  const outMd = resolve(ROOT, args.outMd);

  const qaBytes = readFileSync(qaFile);
  const retrievalBytes = readFileSync(retrievalFile);
  const qa = JSON.parse(qaBytes.toString("utf8"));
  const retrieval = JSON.parse(retrievalBytes.toString("utf8"));

  // Throws when the reports disagree with themselves; the process then exits
  // non-zero without writing a partial/incorrect report.
  const analysis = analyzeLongMemEval(qa, retrieval, { generatedAt: new Date().toISOString() });

  const meta = {
    qa: args.qa,
    retrieval: args.retrieval,
    qaSha: createHash("sha256").update(qaBytes).digest("hex"),
    retrievalSha: createHash("sha256").update(retrievalBytes).digest("hex"),
  };
  const markdown = buildMarkdown(analysis, meta);

  mkdirSync(dirname(outJson), { recursive: true });
  mkdirSync(dirname(outMd), { recursive: true });
  writeFileSync(outJson, `${JSON.stringify(analysis, null, 2)}\n`, "utf8");
  writeFileSync(outMd, markdown, "utf8");

  const { totals, overall_modes: modes, k10_retrieval_upside: upside } = analysis;
  const accuracy = (totals.correct / totals.questions).toFixed(3);
  process.stdout.write(
    [
      `longmemeval error analysis → ${rel(args.outJson)}`,
      `                             ${rel(args.outMd)}`,
      `QA k=${analysis.qa_k}: ${totals.correct}/${totals.questions} correct (${accuracy}), wrong ${totals.wrong}; abstention ${totals.abstention_questions} (correct ${totals.abstention_correct}, wrong ${totals.abstention_wrong})`,
      `non-abstention wrong modes: ${LONGMEMEVAL_ERROR_MODES.map((m) => `${m}=${modes[m]}`).join(", ")}`,
      `k10_qa_executed=${analysis.k10_qa_executed}; k10_retrieval_upside=${upside.count} (retrieval ceiling only, not a QA score)`,
      "",
    ].join("\n"),
  );
}

try {
  main();
} catch (err) {
  process.stderr.write(`longmemeval-analysis failed: ${err instanceof Error ? err.stack ?? err.message : String(err)}\n`);
  process.exit(1);
}
