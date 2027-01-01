# Design: memory-longmemeval-k10-attribution

## 输入事实（当前仓库真实文件）

- `bench/longmemeval-s-qa-report.json`：
  - top-level: `benchmark, dataset_sha256, k, answer_model, judge_model, runs, per_question{clean: [...]}`；
  - `runs.clean`: `{questions:500, correct:342, wrong:158, qa_accuracy:0.684, errors:0, judge_unparsed:0, abstention:{total:30, correct:25}, by_type:{...}}`；
  - `per_question.clean[]`：`question_id, question_type, gold, prediction, verdict_raw, correct, judge_unparsed, retrieved_paths, expected_paths, mode`。
- `bench/longmemeval-s-report.json`：
  - `per_question` 是对象，key 为 question_id（500 题中 470 非 abstention 有记录，30 abstention 跳过）；
  - 值含 `question_id, question_type, question, hits_at_5, hits_at_10, mrr, returned_paths, returned_by_k{"5":[...],"10":[...]}, expected_paths, expected_count`。
- `question_id` 以 `_abs` 结尾为 abstention（30 题）；QA report 的 `abstention` 计数 30/25 对。

## 纯函数 API

```ts
export interface LongMemEvalQaQuestion {
  question_id: string;
  question_type: string;
  correct: boolean;
  retrieved_paths?: string[];
  expected_paths?: string[];
}
export interface LongMemEvalQaReport {
  dataset_sha256?: string;
  per_question?: { clean?: LongMemEvalQaQuestion[] };
  runs?: { clean?: { questions?: number; correct?: number; wrong?: number } };
}
export interface LongMemEvalRetrievalQuestion {
  question_id?: string;
  question_type?: string;
  hits_at_5?: number;
  hits_at_10?: number;
  mrr?: number;
  expected_paths?: string[];
  returned_by_k?: Record<string, string[]>;
}
export interface LongMemEvalRetrievalReport {
  dataset_sha256?: string;
  per_question?: Record<string, LongMemEvalRetrievalQuestion>;
}
export interface LongMemEvalAnalysisOptions {
  qaPath?: string;
  retrievalPath?: string;
  now?: Date;
}
export function analyzeLongMemEval(
  qa: LongMemEvalQaReport,
  retrieval: LongMemEvalRetrievalReport,
  opts?: { generatedAt?: string },
): LongMemEvalAnalysis;
```

## 分类规则

对 `per_question.clean` 中每一题：
1. 若 `question_id.endsWith("_abs")` 或 retrieval 中无该题记录：
   - 标记 `abstention`（记录 `abstention_questions++`，若 `correct` true 则 `abstention_correct++`，否则 `abstention_wrong++`）；不进入非 abstention 错因统计（除非 question_id 非 abs 且无 retrieval 记录：这是数据不一致，应记 `retrieval_record_missing` 并在 notes/异常计数中体现；建议对非 abs 无记录也归为 `retrieval_record_missing`，但仍计入总 wrong）。
2. 非 abstention 且 `correct === true` → correct。
3. 非 abstention 且 `correct === false` → 取 `hits_at_5 === 1`? `context_present_answer_wrong`；否则 `hits_at_10 === 1` → `retrieval_only_at_10`；否则 `retrieval_miss_k10`。
4. 若 QA 错题中 `expected_paths` 与 retrieval 的 `expected_paths` 不一致，仅记 note（以 retrieval 的 hits 字段为准）；不因此改变分类。

## 输出结构（schema `longmemeval-error-analysis/1`）

```json
{
  "schema": "longmemeval-error-analysis/1",
  "generated_at": "...",
  "dataset_sha256_qa": "...",
  "dataset_sha256_retrieval": "...",
  "k10_qa_executed": false,
  "qa_k": 5,
  "totals": {
    "questions": 500, "correct": 342, "wrong": 158,
    "abstention_questions": 30, "abstention_correct": 25, "abstention_wrong": 5,
    "non_abstention_questions": 470, "non_abstention_correct": 317, "non_abstention_wrong": 153
  },
  "by_type": {
    "<question_type>": {
      "total": 0, "correct": 0, "wrong": 0,
      "retrieval_only_at_10": 0, "retrieval_miss_k10": 0,
      "context_present_answer_wrong": 0, "retrieval_record_missing": 0
    }
  },
  "overall_modes": {
    "retrieval_only_at_10": 0, "retrieval_miss_k10": 0,
    "context_present_answer_wrong": 0, "retrieval_record_missing": 0
  },
  "k10_retrieval_upside": { "count": 0, "question_ids": [] },
  "sample_cases": {
    "retrieval_only_at_10": [{"question_id":"...","question_type":"...","question":"..."}],
    "retrieval_miss_k10": [...],
    "context_present_answer_wrong": [...]
  },
  "notes": ["..."]
}
```

- `by_type.wrong` 包含该题型所有错题（含非 abs 的 mode 分类）；`overall_modes` 之和 = 非 abstention 错题数（若 `retrieval_record_missing` 也归入 mode 则等于全部非 abs wrong）。测试需断言恒等。
- 注：真实数据中 `non_abstention_correct` 可能 = 342 - 25 = 317（若 abstention 全在 clean 内且 correct 25），非 abstention wrong = 158 - 5 = 153；**实现要以实际遍历计算为准**，若与上述推算不符，记录并在 notes 说明，不可硬改原始数据。测试只断言报告自洽（sum 恒等）与 500/342/158/30 这些来自 `runs.clean`/per_question 的长度事实。
- 最多输出每类 10 条 sample（含 question 文本，从 retrieval report 的 `question` 字段取）。

## Markdown 报告

`bench/longmemeval-s-error-analysis.md`：
- 标题与结论摘要（k=5 QA 0.684；错题 158；k=10 检索可补 X 题；上下文已含仍错 Y 题；检索到 k=10 仍缺 Z 题；abstention 30/25）；
- 按题型表（列：total/correct/wrong/retrieval_only_at_10/retrieval_miss_k10/context_present_answer_wrong）；
- 样例题列表（每类最多 5-10 条）；
- 边界说明：「这是基于 k=5 QA 报告与 470 题检索明细的离线归因；k=10 QA 未实跑（见 k10_qa_executed=false），k10_retrieval_upside 只是检索上限，不等于 QA 会答对。」

## 测试（`src/test/longmemeval-analysis.test.ts`）

- 构造 8 题合成 fixture：correct 4（含 1 abstention correct）、wrong 4（1 abstention wrong、1 retrieval_only_at_10、1 retrieval_miss_k10、1 context_present_answer_wrong），断言 totals/by_type/overall_modes/k10_retrieval_upside 与恒等。
- 读取真实 QA+retrieval 文件（从 `bench/`，编译后 cwd 为仓库根；测试里用 `process.cwd()` 或相对 `bench/` 解析，若 dist 运行时 cwd 不是根则 `fileURLToPath(new URL("../../bench/...", import.meta.url))` 从 dist/test 指向仓库 bench）：
  - `analysis.totals.questions === 500`；
  - `correct === 342`、`wrong === 158`（读取 QA runs/per_question 验证）；
  - `Object.values(by_type).reduce(total) === 500`；
  - `abstention_questions === 30`（来自 `_abs` 或 runs.abstention.total）。
- 脚本 `scripts/longmemeval-analysis.mjs` 用 `--qa`/`--retrieval`/`--out-json`/`--out-md` 默认指向 bench 文件；写文件并打印摘要；不依赖网络/密钥。
