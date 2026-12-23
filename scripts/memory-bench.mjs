#!/usr/bin/env node
// memory-bench CLI: --poison 注入旧页 / --baseline 基线比对（劣化 >2pp → rc=1）

import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runBench, purgeBenchData } from "../dist/bench/memory-bench.js";

const args = process.argv.slice(2);
const usePoison = args.includes("--poison");
const baselineIdx = args.indexOf("--baseline");
const baselinePath = baselineIdx >= 0 ? args[baselineIdx + 1] : null;

function loadBaseline(path) {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  return raw.scores;
}

function compareWithBaseline(current, baseline) {
  const degraded = [];
  for (const [key, currVal] of Object.entries(current)) {
    const baseVal = baseline[key];
    if (baseVal !== undefined && currVal < baseVal - 0.02) {
      degraded.push(`${key}: ${baseVal.toFixed(2)} → ${currVal.toFixed(2)} (Δ${(currVal - baseVal).toFixed(2)})`);
    }
  }
  return { degraded, rc: degraded.length > 0 ? 1 : 0 };
}

function main() {
  const dataDir = mkdtempSync(join(tmpdir(), "fd-memory-bench-"));
  try {
    const opts = { poison: usePoison };
    const { scores, asked } = runBench(dataDir, opts);
    console.log(JSON.stringify({ scores, questions: asked.length }, null, 1));

    if (baselinePath) {
      const baseline = loadBaseline(baselinePath);
      const { degraded, rc } = compareWithBaseline(scores, baseline);
      if (degraded.length > 0) {
        console.error(`基线劣化 (>2pp): ${degraded.join("; ")}`);
        process.exitCode = rc;
      }
    }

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

main();