# 真数据集失败证据（2026-12-18 05:40，coordinator 收集）

## 判据

`tasks.yaml` 的 `real-dataset-retrieval`（cls: env-gated）要求 `bench/longmemeval-report.json`
有 `questions>=500`，即真跑 HF `xiaowu0162/longmemeval-cleaned` 的 oracle 子集。

## 实测

数据集已下载（hf-mirror 镜像，15.4MB，500 问，sha256 存 `~/.finddata/.bench-data/longmemeval_oracle.json`）。
跑 `node scripts/longmemeval-retrieval.mjs --data-dir <dir>` 必然失败，根因在 runner 字段契约：

- 真实 oracle 每题字段：`question_id, question_type, question, answer, question_date,
  haystack_dates, haystack_session_ids, haystack_sessions, answer_session_ids`
- `scripts/longmemeval-retrieval.mjs` 只读 `q.evidence_sessions`（fixture 专用字段，
  `EMPTY_INDEX_QUESTIONS` 的私有形状）→ 真数据上 `q.evidence_sessions` 为 undefined，
  `writeEvidenceSessions` 直接 TypeError；即便兜底也因 `expectedSessions` 空而无判据。

## 修法要求（实施岗）

1. runner 适配真实字段：`haystack_sessions[i]`（turn 数组 `{role, content, has_answer}`）
   与 `haystack_session_ids[i]` 配对写 evidence 页；`answer_session_ids` 为期望命中集。
2. 保留 `--empty-index` fixture 模式（现有测试不回归）。
3. 修复后跑真数据集生成 report（questions>=500、aggregate recall@5 有值），
   `bench/longmemeval-report.json` 提交为交付证据。
4. 负例自证：改坏字段名（如读回 `evidence_sessions`）后 runner 必须失败——证明判据真的咬真数据。
