---
story: us-ym-recall-quality
---

# Proposal: memory-longmemeval-retrieval

## Why（goal「顶级水平」的外部对照缺口）

自建确定性 bench（recall@5=1.0 / temporal=1.0 / noise=0.25）证明的是「不退化」，
不能证明「与业界水平可比」。外部公认基准 LongMemEval（ICLR 2025，xiaowu0162）
可达且格式开放（HF `longmemeval-cleaned`，oracle 子集每问带证据会话）。

## What Changes（检索面切片，诚实命名）

1. `scripts/longmemeval-retrieval.mjs`：下载/读取 `longmemeval_oracle.json`，
   把每问的证据会话写入临时 fd-memory root（OKF 页），再以问题文本检索，
   统计 **evidence recall@k（k=5/10）** 与 MRR——只测检索面，不是官方端到端分
   （官方还需 LLM 判答，成本与判定面不同，故不冒充）。
2. 结果落 `bench/longmemeval-report.json`（带数据集 sha256 与参数字段），
   口径进 README 的「外部对照」节。
3. 判据：脚本对真数据集跑通且产出 report；负例 = 故意把索引换成空库 → recall 0。

## 判据（能在真实数据上变红）

- 真数据：oracle 子集 ≥500 问全部跑完，report 含每问命中与聚合分；
- 负例自证：空库跑 → recall@5 = 0（区分度成立）。
