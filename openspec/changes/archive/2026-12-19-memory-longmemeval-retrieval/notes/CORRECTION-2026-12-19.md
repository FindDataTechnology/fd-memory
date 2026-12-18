# 更正（2026-12-19 02:20）：本 change 归档时的两项结论是错的

这份归档里的 `tasks.md` 2.1 与交接单都写着「report 500 问，recall@5=0.0020 为 trigram FTS
诚实值」。实测推翻，保留原文作为历史，更正见下：

1. **0.0020 不是诚实值，是两个缺陷的乘积**：runner 把全部 500 题的会话倒进一个索引
   （LongMemEval 是每题一份 haystack），且把整句问题加引号做短语匹配（只有逐字相同的句子才命中）。
   按官方口径（逐题 haystack、期望集 `answer_session_ids`、逐词 OR）实测：
   `longmemeval_s_cleaned.json` session recall@5=0.875 / @10=0.933，question any-hit 0.968/0.983，MRR 0.915。
2. **判据恒真**：伪造 500 条删掉 `haystack_*` 字段的 hollow 文件，旧 runner exit 0、旧验收判据也 exit 0
   ——「跑过基准」与「什么都没读到」不可分辨。现 runner 遇 0 证据会话即 exit 1。

修正在 `2a82dea`（runner/测试/两份报告/README 外部对照节），spec 文本修正在
`9ab9958`（`memory-longmemeval-honest-comparison` 归档）。证据细节见该归档的 proposal.md。
