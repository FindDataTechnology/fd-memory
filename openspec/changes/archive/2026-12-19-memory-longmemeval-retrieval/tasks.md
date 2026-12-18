# tasks

- [x] 1.1 检索切片脚本 + 内嵌小样本测试（不联网）+ report 形状。
- [x] 2.1 verify：真 LongMemEval oracle 子集 ≥500 问 + 空库负例 recall=0。
  > 判据：bench/longmemeval-report.json 存在且 questions>=500；report 记数据集 sha256 与参数；空库负例 recall=0。
  > 验证（verify 卡 bl-memory-longmemeval-retrieval--1.1）：tide regate 5/5 pass（acceptance=真数据集 report 500 问 / ci=pass / openspec=pass / file-whitelist=pass），review verdict=pass（round 2），admit 缺失（无）。
  > 实测：report 500 问，recall@5=0.0020 / recall@10=0.0020 / MRR=0.0020（trigram FTS 诚实值）；empty-index 负例 recall=0（区分度成立）。91aabe9 适配真 oracle 字段（haystack_sessions/answer_session_ids）——整段 haystack 当期望会让 recall 恒 1.0 假绿。
