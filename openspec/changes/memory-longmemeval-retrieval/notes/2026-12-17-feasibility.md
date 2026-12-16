# 可行性证据（2026-12-17 10:2x）

- 仓库可达：https://github.com/xiaowu0162/LongMemEval → 200（本机直连）
- 数据（README 原文）：HF `xiaowu0162/longmemeval-cleaned`，三个子集——
  `longmemeval_oracle.json`（每问带证据会话，最小）、`_s_cleaned`（~115k tokens 历史）、
  `_m_cleaned`。选 oracle 做检索面切片。
- 论文：ICLR 2025 LongMemEval（5 能力维：信息抽取/多会话推理/时序推理/知识更新/弃答）。
- 本 change 只测**检索面**（evidence recall@k + MRR），不冒充官方端到端 LLM 判答分——
  那是另一条（需模型判答，成本/判定面不同）。命名与 report 字段都按此诚实口径。
