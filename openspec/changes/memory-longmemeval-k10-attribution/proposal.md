---
story: us-mkf-frontier-score
domain: memory-bench
---
# Proposal: memory-longmemeval-k10-attribution

## Why

LongMemEval-S 已有两份全量真实报告：

- `bench/longmemeval-s-qa-report.json`：500 题、k=5、keyword 面、answer/judge `deepseek-v4.1-flash`，QA 准确率 0.684（342/500；30 题 abstention 中 25 对）。
- `bench/longmemeval-s-report.json`：470 题非 abstention 的逐题检索明细（含 k=5/10 `hits`、`mrr`、`returned_by_k`、`expected_paths`）。

下一步计划跑全量 500 题 k=10 端到端 QA，但本机当前没有可用的 LLM answer/judge 通道（`FD_QA_BASE_URL`/`ANTHROPIC_BASE_URL`/key 未配置，15721 未监听），不能伪造 k=10 QA 分数。先做**离线错误归因与 k=10 检索上限核算**：把 158 道错题分成「k=5 检索未命中但 k=10 可召回（k=10 检索潜在增量）」「k=10 也检索不到（信息缺失）」「上下文已含答案但答错（推理/判答问题）」，并按题型、abstention 拆解。这样下一次有 LLM 通道时可直接验证 k=10 QA 增益是否真实，并给检索优化定位瓶颈。

## What Changes

1. 新增纯函数模块 `src/longmemeval-analysis.ts`：`analyzeLongMemEval(qaReport, retrievalReport)`：
   - 输入形状兼容真实报告（QA：`per_question.clean[]` 含 `question_id, question_type, correct, expected_paths, retrieved_paths`；retrieval：`per_question: Record<question_id, {question_type, hits_at_5, hits_at_10, mrr, expected_paths, returned_by_k}>`）；
   - 按 question_id 连接：abstention 题（`question_id.endsWith("_abs")` 或 retrieval 无记录）单列；非 abstention 错题分类：
     - `retrieval_only_at_10`：`hits_at_5 === 0 && hits_at_10 === 1`（k=10 检索可补）；
     - `retrieval_miss_k10`：`hits_at_5 === 0 && hits_at_10 === 0`；
     - `context_present_answer_wrong`：`hits_at_5 === 1`（证据已在 k=5 上下文仍答错）；
     - `retrieval_record_missing`：无检索记录（非 abstention 的异常，需计数）；
   - 输出 `{schema:"longmemeval-error-analysis/1", dataset_sha256_qa, dataset_sha256_retrieval, totals:{questions, correct, wrong, abstention_questions, abstention_correct, abstention_wrong}, by_type:{[type]:{total,correct,wrong,retrieval_only_at_10,retrieval_miss_k10,context_present_answer_wrong,retrieval_record_missing}}, overall_modes, k10_retrieval_upside:{count, question_ids[]}, notes[]}`；
   - 必须校验并记录：`totals.correct + totals.wrong === totals.questions === 500`、`sum(by_type.total) === 500`、`overall_modes` 之和等于非 abstention 错题数（或明确含 abstention_wrong 分类），不一致时抛错，防止报告错位。
2. 测试 `src/test/longmemeval-analysis.test.ts`：
   - 用小型合成 QA+retrieval 报告覆盖 4 类错误 + abstention + 排序/计数恒等式；
   - 用真实仓库里的两份 `bench/longmemeval-s-*.json` 读入并断言：questions=500、correct=342、wrong=158、by_type.total 求和=500、abstention_questions=30、k10_retrieval_upside 与人工核对计数一致（测试里不要硬编码未验证的 mode 数，除非先运行脚本得出并写入报告后同步；至少断言恒等式与 500/342/158/30）。
3. 脚本 `scripts/longmemeval-analysis.mjs`：读 `--qa`（默认 bench/longmemeval-s-qa-report.json）、`--retrieval`（默认 bench/longmemeval-s-report.json），写 `bench/longmemeval-s-error-analysis.json` 与 `bench/longmemeval-s-error-analysis.md`（按题型表 + 错因分布表 + top 10 样例题 + 说明：k=10 端到端 QA 未运行、这是检索上限归因）；退出码 0 仅当分析成功且恒等式通过。
4. 文档：新增 `docs/memory-recipes/longmemeval-k10-attribution.md`，写清数据来源 sha256、口径（k=5 QA + k=10 检索上限，不是 k=10 QA 分数）、如何复跑、下一步 k=10 QA 命令模板（使用 `scripts/longmemeval-qa.mjs --k 10` 与所需 env；不写死凭据）。

## 非目标

- 不伪造或估算 k=10 端到端 QA 准确率，不把检索上限写成已通过的 QA 增益。
- 不修改 LongMemEval 数据集、不改 answer/judge prompt。
- 不尝试读取或写入任何 API key/密钥。

## 判据

- `npm test` 全绿；真实报告分析测试断言 500/342/158/30 与各分组求和恒等。
- 运行 `node scripts/longmemeval-analysis.mjs` 生成 JSON + Markdown 报告且退出 0；JSON 中明确 `k10_qa_executed: false`（或等价字段），避免被误读成 k=10 QA 实测。
- 文档与报告口径一致，能直接指导下一次 k=10 QA 实跑。
