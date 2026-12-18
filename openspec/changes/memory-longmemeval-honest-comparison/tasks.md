# tasks

- [x] 1.1 修 runner：逐题 haystack + token-OR 查询 + answer_session_ids 期望集；字段缺失即非零退出。
  > 判据：真数据跑出非平凡分；hollow（删 haystack_*）rc=1；错 haystack 负例 recall=0。
  > 验证：见 commit 2a82dea（`node scripts/longmemeval-retrieval.mjs`）。实测 s 子集约 3m20s，
  > session recall@5=0.875 / @10=0.933、question recall@5=0.968、MRR=0.915；
  > hollow 500 问 rc=1；`--empty-index` rc=0 且 recall=0；错 haystack n=60 recall=0.0000。
- [x] 1.2 测试改为 import 真实现 + 驱动真 CLI，并证过突变会红。
  > 判据：删「0 会话即失败」→ 红；把查询退回整句加引号 → 红。
  > 验证：突变分别 6 pass/1 fail 与 5 pass/2 fail；还原 7/7；全仓 `npm test` 674/674。
- [x] 1.3 两份报告落库 + README 外部对照节（proposal 原承诺）。
  > 验证：`bench/longmemeval-s-report.json`、`bench/longmemeval-oracle-report.json`；
  > README.md / README.zh-CN.md 各 9 处命中 LongMemEval；旧混池报告已删。
- [x] 2.1 修正已归档的 spec 文本（本 change 的 delta），让它不再宣称 oracle 子集可与论文对照。
  > 判据：`openspec validate memory-longmemeval-honest-comparison --strict` 通过；
  > 新 Scenario「each question is searched in its own haystack」与「missing haystack fields fail the run」
  > 都能被上面 1.1 的负例证据咬住。
