# LongMemEval-S 错题归因与 k=10 检索上限（longmemeval-error-analysis/1）

生成时间：2027-01-01T10:29:42.791Z

数据来源：
- QA 报告：`bench/longmemeval-s-qa-report.json`（文件 sha256 `ff76d1ab2288d81f18bd5c4a2405f21a2dcb2be2f727f8820ec943f11cd08248`，dataset_sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`）
- 检索报告：`bench/longmemeval-s-report.json`（文件 sha256 `e41a68f424b963356e8d02498daaf28a3e92b8557686ecbad6cad97091ef428d`，dataset_sha256 `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442`）

## 结论摘要

- k=5 端到端 QA 准确率：342/500 = 0.684（68.4%）；错题 158 道 = abstention 5 道 + 非 abstention 153 道。
- abstention 题共 30 道：答对 25、答错 5（单列，不进入下方 4 类错因）。
- 非 abstention 153 道错题的错因分布：
  - `retrieval_only_at_10`：4 道（2.6%）
  - `retrieval_miss_k10`：8 道（5.2%）
  - `context_present_answer_wrong`：141 道（92.2%）
  - `retrieval_record_missing`：0 道（0.0%）
- **k=10 检索上限（k10_retrieval_upside）**：4 道——这些题 k=5 未命中、k=10 命中（0.8% of 500，2.6% of 非 abstention 错题）。
- **k10_qa_executed = false**：k=10 端到端 QA 尚未实跑；上面的 4 道只是“证据在 k=10 才可被检索到”的检索可达上限，**不是 k=10 QA 得分，也不代表 k=10 QA 会答对**。

## 按题型

| 题型 | total | correct | wrong | retrieval_only_at_10 | retrieval_miss_k10 | context_present_answer_wrong | retrieval_record_missing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| single-session-user | 70 | 66 | 4 | 0 | 0 | 4 | 0 |
| multi-session | 133 | 72 | 61 | 1 | 2 | 56 | 0 |
| single-session-preference | 30 | 12 | 18 | 1 | 3 | 14 | 0 |
| temporal-reasoning | 133 | 76 | 57 | 2 | 3 | 50 | 0 |
| knowledge-update | 78 | 62 | 16 | 0 | 0 | 15 | 0 |
| single-session-assistant | 56 | 54 | 2 | 0 | 0 | 2 | 0 |
| **合计** | 500 | 342 | 158 | 4 | 8 | 141 | 0 |

> 口径：`total/correct/wrong` 覆盖该题型全部题目（含 abstention 题）；后四列只统计非 abstention 错题，因此合计行的后四列之和 = 非 abstention 错题数，小于 `wrong`（差额为 abstention 错题）。

## 错因分布（非 abstention 错题）

| 错因 | 题数 | 占非 abstention 错题 | 含义 |
| --- | ---: | ---: | --- |
| `retrieval_only_at_10` | 4 | 2.6% | k=5 未命中、k=10 命中（k=10 检索可补，检索上限） |
| `retrieval_miss_k10` | 8 | 5.2% | k=5 与 k=10 均未命中（k=10 也检索不到，信息缺失） |
| `context_present_answer_wrong` | 141 | 92.2% | k=5 已命中仍答错（证据在上下文里，归因于推理/判答） |
| `retrieval_record_missing` | 0 | 0.0% | 非 abstention 题缺检索记录（数据不一致） |

## 样例题（每类最多 10 条）

### retrieval_only_at_10（4 道，展示 4 条）

- `09d032c9`（single-session-preference）：I've been having trouble with the battery life on my phone lately. Any tips?
- `c18a7dc8`（multi-session）：How many years older am I than when I graduated from college?
- `gpt4_e061b84f`（temporal-reasoning）：What is the order of the three sports events I participated in during the past month, from earliest to latest?
- `gpt4_59149c78`（temporal-reasoning）：I mentioned that I participated in an art-related event two weeks ago. Where was that event held at?

### retrieval_miss_k10（8 道，展示 8 条）

- `gpt4_f2262a51`（multi-session）：How many different doctors did I visit?
- `75832dbd`（single-session-preference）：Can you recommend some recent publications or conferences that I might find interesting?
- `06f04340`（single-session-preference）：What should I serve for dinner this weekend with my homegrown ingredients?
- `d6233ab6`（single-session-preference）：I've been feeling nostalgic lately. Do you think it would be a good idea to attend my high school reunion?
- `8e91e7d9`（multi-session）：What is the total number of siblings I have?
- `gpt4_4929293b`（temporal-reasoning）：What was the the life event of one of my relatives that I participated in a week ago?
- `eac54add`（temporal-reasoning）：What was the significant buisiness milestone I mentioned four weeks ago?
- `gpt4_8279ba03`（temporal-reasoning）：What kitchen appliance did I buy 10 days ago?

### context_present_answer_wrong（141 道，展示 10 条）

- `118b2229`（single-session-user）：How long is my daily commute to work?
- `6b168ec8`（single-session-user）：How many bikes do I own?
- `60d45044`（single-session-user）：What type of rice is my favorite?
- `ccb36322`（single-session-user）：What is the name of the music streaming service have I been using lately?
- `0a995998`（multi-session）：How many items of clothing do I need to pick up or return from a store?
- `6d550036`（multi-session）：How many projects have I led or am currently leading?
- `gpt4_59c863d7`（multi-session）：How many model kits have I worked on or bought?
- `b5ef892d`（multi-session）：How many days did I spend on camping trips in the United States this year?
- `e831120c`（multi-session）：How many weeks did it take me to watch all the Marvel Cinematic Universe movies and the main Star Wars films?
- `3a704032`（multi-session）：How many plants did I acquire in the last month?

### retrieval_record_missing（0 道，展示 0 条）

（无）

## 边界说明

这是基于 k=5 QA 报告与 470 题检索明细的离线归因；k=10 QA 未实跑（见 `k10_qa_executed=false`），`k10_retrieval_upside` 只是检索上限，不等于 QA 会答对。
不伪造、不估算任何 k=10 端到端 QA 准确率；未修改 LongMemEval 数据集与 answer/judge prompt。

## 复跑

```sh
npm run build
node scripts/longmemeval-analysis.mjs
```

## 备注（来自分析 notes）

- k10_qa_executed=false：本分析只连接 k=5 端到端 QA 报告与 k=5/10 逐题检索明细；k=10 端到端 QA 尚未运行。k10_retrieval_upside 只是“证据在 k=10 才能被检索到”的检索可达上限，不代表 k=10 QA 会答对，也不是 k=10 QA 分数。
- abstention 题（question_id 以 _abs 结尾，共 30 题，correct 25 / wrong 5）单列，不进入 4 类非 abstention 错因统计；总错题 158 = abstention 5 + 非 abstention 153。

