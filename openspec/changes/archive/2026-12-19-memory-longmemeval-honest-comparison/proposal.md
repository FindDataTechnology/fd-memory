---
story: us-ym-recall-quality
---

# Proposal: memory-longmemeval-honest-comparison

## Why

`memory-longmemeval-retrieval` archived a spec requirement that says the runner
numbers are "comparable to the published benchmark's retrieval dimension", and a
criterion that accepts any report with `questions >= 500`. Both were false when
archived, and a review round found it (wave_reviews #2440, verdict `block`):

- The runner pooled every question's sessions into ONE index. LongMemEval gives
  each question its own history; a shared index asks a different question and
  drops recall to 0.002 on the real files.
- It scored against the whole haystack. `longmemeval_oracle.json`'s haystack is
  byte-identical to its answer set (`haystack == answer` for 500/500 questions),
  so that reads as recall 1.0 on a benchmark that cannot fail.
- A file with the `haystack_*` fields removed produced a 500-question zero-recall
  report and exited 0, satisfying the acceptance check. `criterion-must-fire-on-
  real-data` names exactly this shape.

The code is fixed (commit 2a82dea). The spec text still asserts the old claim,
and an archived spec is the thing future rounds read.

## What Changes

1. The requirement's claim narrows to what the runner actually measures: a
   retrieval-only score on a named LongMemEval subset, with the subset named and
   the oracle subset labelled as a floor rather than a benchmark comparison.
2. The scenarios gain the two cases that would have caught the defects: a
   per-question haystack (not a pooled index) and a missing-field run that must
   exit non-zero.
3. Add a scenario pinning the negative control: an empty index yields recall 0,
   so a non-zero positive score is evidence the metric discriminates.

## 判据（能在真实数据上变红）

- 真数据 `longmemeval_s_cleaned.json`：session recall@5 = 0.875（本轮实测，
  470 问计分、30 道 abstention 跳过）；报告与 `bench/longmemeval-s-report.json`
  逐字段一致。
- 负例 1（字段缺失）：删除 `haystack_*` 的 500 问文件 → runner exit 1。
- 负例 2（错 haystack）：拿别的题的 haystack 检索 → recall@5 = 0。
- 负例 3（空库）：`--empty-index` → recall@5 = 0。
