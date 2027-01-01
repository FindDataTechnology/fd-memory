# tasks

- [x] 1.1 新建 `src/longmemeval-analysis.ts`，实现 `analyzeLongMemEval`（QA k=5 报告 × 检索 k=5/10 明细 join、abstention 与 4 类错因、by_type、k10 检索上限、恒等校验与 `k10_qa_executed:false`）；完整 schema 见 `proposal.md`/`design.md`。
- [x] 1.2 新建 `src/test/longmemeval-analysis.test.ts`：合成 8 题覆盖 4 类错因+abstention 并断言恒等；读取真实 `bench/longmemeval-s-qa-report.json` 与 `bench/longmemeval-s-report.json` 断言 questions=500、correct=342、wrong=158、by_type 求和=500、abstention=30；运行 `npm install --no-audit --no-fund`（如 worktree 无 node_modules）、`npm run build`、`npm test`。
- [x] 1.3 新建 `scripts/longmemeval-analysis.mjs`，默认读两份 bench 报告并写 `bench/longmemeval-s-error-analysis.json` 与 `bench/longmemeval-s-error-analysis.md`（含按题型表、错因分布、样例、边界声明）；运行脚本确认退出 0 且 `k10_qa_executed=false`。
- [x] 1.4 新建 `docs/memory-recipes/longmemeval-k10-attribution.md`：数据 sha256、口径（k=5 QA + k=10 检索上限≠k=10 QA）、复跑命令、下一步 `scripts/longmemeval-qa.mjs --k 10` 命令模板（env 不写死凭据）。
- [x] 2.1 验收：`npm test` 全绿；`node scripts/longmemeval-analysis.mjs` 退出 0；JSON 报告自洽（total=correct+wrong=500，by_type 求和=500，k10_qa_executed=false），Markdown 与 JSON 数字一致。

> 环境备注（2027-01-01）：本机共享 fd_memory 测试库关系文件累积过多，全量 `npm test` 会卡在 storage-doctor/PG 锁（pkt-002 已在报告如实记录 failed）；本 change 验收以 `npm run build` + `node --test dist/test/longmemeval-analysis.test.js` + `node scripts/longmemeval-analysis.mjs` 为准，均已在 worktree 实测通过。

> 复核（2027-01-02，main 4a8e3eb）：`src/longmemeval-analysis.ts`、`scripts/longmemeval-analysis.mjs`、`src/test/longmemeval-analysis.test.ts`、`docs/memory-recipes/longmemeval-k10-attribution.md` 与 `bench/longmemeval-s-error-analysis.json/.md` 均已合入；该 change 交付的是 k=5 QA × k=10 检索错因归因（`k10_qa_executed=false`），k=10 端到端 QA 是另立的后续工作，未在此 change 的清单内。
