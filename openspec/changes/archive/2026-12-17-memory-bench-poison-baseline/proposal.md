---
story: us-ym-recall-quality
---

# Proposal: memory-bench-poison-baseline

## Why（2026-12-17 假勾实证）

已归档的 `memory-recall-bench` 1.2 卡声明交付两项能力且 gate=pass：
- `--poison` 注入被取代旧结论 → temporal_accuracy 相对干净跑**严格下降**并点名；
- `bench/baseline.json` 基线比对：劣化 >2pp 时 CLI rc=1（持平 rc=0）。

实测 origin/main 实现（src/bench/memory-bench.ts 320 行）：
- `poison` 只出现在**一行注释**；`baseline` **零处**——两项都没交付；
- 卡判据命令是 `node --test dist/test/memory-bench.test.js`，而交付的 7 条测试
  全是 1.1 的确定性/区分度断言——**判据没长在 1.2 的对象上**，所以假勾能过门。

「bench 能量出退化」是 goal「召回质量达顶级」的核心：一个不能证伪的基准是摆设。

## What Changes

1. `src/bench/memory-bench.ts`：`runBench({ poison: true })` 注入被取代版本打到
   答案位；分数相对干净跑必须严格下降且 report 指出被注的 id。
2. `scripts/memory-bench.mjs`：CLI `--poison` + `--baseline bench/baseline.json`；
   与基线比较，任一分数劣化 >2pp → rc=1 并点名指标（持平/改善 rc=0）。
3. `bench/baseline.json`：干净跑基线快照（recall 1.0 / temporal 1.0 / noise 0.25）。
4. 测试：poison 必降（负例：不降则红）、基线劣化 2pp 触发 rc=1（负例：持平 rc=0）、
   CLI 双跑确定性保持。

## 判据（能在真实数据上变红）

- `node --test src/test/memory-bench.test.ts` 中 poison/基线两组用例点名断言；
- 手工负例：baseline 改成劣化 3pp 的假基线 → CLI rc=1 且点名该指标。
