# memory-recall-bench — 召回质量可度量

（蓝图故事：paas-tide/product-blueprints/yongyi-memory.yaml `us-ym-recall-quality`）

## Why

「达到全球顶级」目前是自述不是分数。Mem0 用 LOCOMO 基准、Zep 用 DMR/LongMemEval
公开对比；我们没有任何固定基准——蒸馏/召回的任何改动只能靠感觉判断好坏，
退化不可见。

## What Changes

1. `src/bench/memory-bench.ts` + `scripts/memory-bench.mjs`：在临时 root 上跑
   **写—改—删—问四阶段**固定语料（≥50 条记忆、20 问，语料与问题由确定性生成器
   产出，不依赖网络/LLM），输出三项分数：
   - `recall_at_k`：问题命中预期页的比例（k=5，FTS 面）。
   - `temporal_accuracy`：问「现行结论」时返回的是最新版而非被取代旧版的比例
     （依赖 memory-bitemporal-links；未合并时该项以 include_superseded 近似并注明）。
   - `noise_rate`：返回结果中与问题实体无关的页占比。
2. 基线文件 `bench/baseline.json`：每次运行与基线比对，任一指标劣化超过容差
   （2pp）→ 退出码 1 并点名劣化项。
3. **毒输入自证**（criterion-must-fire-on-real-data）：测试内置变异模式
   `--poison`——把一条已被 supersede 的旧结论强注回现行结果，`temporal_accuracy`
   必须下降且点名该条；不降则测试红（判据自身会响）。

## Out of Scope

- 不接 LOCOMO 原始数据集（许可与体积问题）；生成器语料先证明机制可用。
- 不测 LLM 蒸馏质量（那是 distill 评测的域）；本基准测召回面。
