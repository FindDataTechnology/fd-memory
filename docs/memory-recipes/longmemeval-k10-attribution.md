# LongMemEval-S 错题归因与 k=10 检索上限（memory-longmemeval-k10-attribution）

> 对应 change：`openspec/changes/memory-longmemeval-k10-attribution`（story `us-mkf-frontier-score`）。
> 纯离线分析：`src/longmemeval-analysis.ts` → `scripts/longmemeval-analysis.mjs` →
> `bench/longmemeval-s-error-analysis.json`（schema `longmemeval-error-analysis/1`）与
> `bench/longmemeval-s-error-analysis.md`。

## 口径（先读这段）

- **输入一** `bench/longmemeval-s-qa-report.json`：LongMemEval-S 全量 500 题的 **k=5 端到端 QA**
  报告（answer/judge 均为 `deepseek-v4.1-flash`，official prompts，检索面 keyword/ILIKE term-OR）。
  `runs.clean`：questions 500、correct 342、wrong 158、qa_accuracy 0.684；abstention 30 题中答对 25。
- **输入二** `bench/longmemeval-s-report.json`：470 道非 abstention 题的**逐题检索明细**
  （`hits_at_5` / `hits_at_10` / `mrr` / `returned_by_k` / `expected_paths`；30 道 abstention 题跳过）。
- **输出** `bench/longmemeval-s-error-analysis.json` + `.md`：把 158 道错题拆成
  「k=5 证据已在上下文仍答错」「k=10 检索可补（检索上限）」「k=10 也检索不到」「缺检索记录」四类，
  并按题型汇总。
- **k=10 端到端 QA 没有实跑**：报告里 `k10_qa_executed=false`。`k10_retrieval_upside=4` 只表示
  「这 4 道错题 k=5 未命中、k=10 命中」，是**检索可达上限**，**不是 k=10 QA 分数**，
  也不能推断 k=10 QA 会答对。本分析不伪造、不估算任何 k=10 QA 准确率。

## 2027-01-02 更新：k=10 端到端 QA 已完成

`bench/longmemeval-s-qa-k10-report.json` 已完成全量 500 题（k=10，answer/judge 均为 `deepseek-v4.1-flash`，数据集 sha256 `d6f21ea9…a442`）：**295/500 正确，qa_accuracy 0.590，0 errors，0 judge_unparsed**；abstention 13/30；evidence hit@k 0.962、recall@k 0.906。逐题型：single-session-user 63/70、multi-session 56/133、single-session-preference 10/30、temporal-reasoning 60/133、knowledge-update 51/78、single-session-assistant 55/56。

与 k=5 基线（342/500，0.684）相比整体下降 0.094（87 题对→错、40 题错→对，净 -47）；`k10_retrieval_upside` 的 4 题（`09d032c9`、`c18a7dc8`、`gpt4_e061b84f`、`gpt4_59149c78`）在 k=10 QA 中仍全部答错。结论：k=10 检索指标提高（hit@k 0.962 / recall@k 0.906）但全量端到端准确率没有提升，不能把 preference 子集的 k=5→10 增益外推到全量；本文下方 2027-01-01 的错误归因与 `k10_qa_executed=false` 只描述当时的离线分析报告，k=10 实跑结果以本段及 `bench/longmemeval-s-qa-k10-report.json` 为准。矩阵 `bench/memory-eval-matrix.json` 已切换到该报告。

## 数据 sha256

| 数据 | sha256 |
| --- | --- |
| `bench/longmemeval-s-qa-report.json`（文件字节） | `ff76d1ab2288d81f18bd5c4a2405f21a2dcb2be2f727f8820ec943f11cd08248` |
| `bench/longmemeval-s-report.json`（文件字节） | `e41a68f424b963356e8d02498daaf28a3e92b8557686ecbad6cad97091ef428d` |
| 数据集 `longmemeval_s_cleaned.json`（两份报告内的 `dataset_sha256`，一致） | `d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442` |

（两份报告文件自身的 sha256 由分析脚本实时计算并写入 Markdown 报告顶部。）

## 结果（2027-01-01）

### 总账

- questions **500** = correct **342** + wrong **158**（qa_accuracy **0.684**）。
- abstention 题 **30** 道（`question_id` 以 `_abs` 结尾）：答对 **25**、答错 **5**；单列，不进入四类错因。
- 非 abstention：470 = correct **317** + wrong **153**。
- 非 abstention 的 153 道错因分布：

| 错因 | 题数 | 占非 abstention 错题 | 含义 |
| --- | ---: | ---: | --- |
| `context_present_answer_wrong` | 141 | 92.2% | k=5 已命中（`hits_at_5=1`）仍答错：证据就在上下文里，属推理/判答 |
| `retrieval_only_at_10` | 4 | 2.6% | k=5 未命中、k=10 命中：k=10 检索可补的上限（`k10_retrieval_upside`） |
| `retrieval_miss_k10` | 8 | 5.2% | k=5 与 k=10 均未命中：k=10 也检索不到，信息缺失 |
| `retrieval_record_missing` | 0 | 0.0% | 非 abstention 题缺检索记录（数据不一致） |

### 按题型

| 题型 | total | correct | wrong | retrieval_only_at_10 | retrieval_miss_k10 | context_present_answer_wrong | retrieval_record_missing |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| single-session-user | 70 | 66 | 4 | 0 | 0 | 4 | 0 |
| multi-session | 133 | 72 | 61 | 1 | 2 | 56 | 0 |
| single-session-preference | 30 | 12 | 18 | 1 | 3 | 14 | 0 |
| temporal-reasoning | 133 | 76 | 57 | 2 | 3 | 50 | 0 |
| knowledge-update | 78 | 62 | 16 | 0 | 0 | 15 | 0 |
| single-session-assistant | 56 | 54 | 2 | 0 | 0 | 2 | 0 |
| **合计** | **500** | **342** | **158** | **4** | **8** | **141** | **0** |

> 口径：`total/correct/wrong` 覆盖该题型全部题目（含 abstention 题）；后四列只统计非 abstention 错题，
> 合计行后四列之和（153）= 非 abstention 错题数，小于 `wrong`（158），差额 5 为 abstention 错题。

### k=10 检索上限的 4 题（`k10_retrieval_upside.question_ids`）

`09d032c9`（single-session-preference）、`c18a7dc8`（multi-session）、
`gpt4_e061b84f`（temporal-reasoning）、`gpt4_59149c78`（temporal-reasoning）。

### 结论

- 错题主因不在 k=5 检索窗口：92.2% 的非 abstention 错题在 k=5 上下文里已经检索到了答案证据，仍然答错
  （推理/判答问题）；把它归因为「检索不到」会误导优化方向。
- 把 k 从 5 扩到 10 的**检索上限**最多再覆盖 4 题（0.8% of 500），另有 8 题连 k=10 也检索不到（信息缺失）。
- 因此 k=10 端到端 QA 应作为「验证这 4 题是否真的由错转对、其余是否回退」的对照实验来跑，
  不能预设 k=10 一定有收益（preference 子集上 k=5→10 的 +0.267 见 `docs/memory-recipes/README.md`，
  那是 30 题子集结论，不外推到全量）。

## 复跑

```sh
npm install --no-audit --no-fund   # 仅当 worktree 无 node_modules
npm run build
node scripts/longmemeval-analysis.mjs
# 或显式指定路径：
# node scripts/longmemeval-analysis.mjs \
#   --qa bench/longmemeval-s-qa-report.json \
#   --retrieval bench/longmemeval-s-report.json \
#   --out-json bench/longmemeval-s-error-analysis.json \
#   --out-md bench/longmemeval-s-error-analysis.md
node --test dist/test/longmemeval-analysis.test.js
```

- 默认参数就是上面的 bench 路径；脚本纯离线，不依赖网络/密钥/LLM。
- 退出码 0 仅当分析成功且恒等校验通过：`correct + wrong = questions`、`sum(by_type.total) = questions`、
  `sum(overall_modes) = non_abstention_wrong`、`runs.clean` 与逐题行一致；任何不一致直接非 0 退出，
  不写半成品报告。
- 报告内 `k10_qa_executed` 恒为 `false`；`k10_retrieval_upside.count` 与 `overall_modes.retrieval_only_at_10` 相等
  （脚本与测试都断言）。

## k=10 端到端 QA 复跑模板（2027-01-02 已完成首次全量）

客户端评测通道已可用，下面模板已实际跑完 500 题（最终结果见上方「2027-01-02 更新」）。复跑或核对时使用：

```sh
# 凭据只放环境变量，不要把真实值写进仓库或报告
export FD_QA_BASE_URL="https://<answer-judge-gateway>"   # 或 ANTHROPIC_BASE_URL（默认 http://127.0.0.1:15721）
export FD_QA_API_KEY="<your-key>"                        # 或 ANTHROPIC_AUTH_TOKEN（必填其一）

node scripts/longmemeval-qa.mjs \
  --dataset "/path/to/longmemeval_s_cleaned.json" \
  --k 10 \
  --answer-model deepseek-v4.1-flash \
  --judge-model deepseek-v4.1-flash \
  --concurrency 6 \
  --out bench/longmemeval-s-qa-k10-report.json
```

- `--dataset` 默认是 `~/.bench-data/longmemeval_s_cleaned.json`（本机路径）；
  运行前对照 `dataset_sha256 = d6f21ea9…a442`。
- 长跑中断后可加 `--resume` 续跑；`--stale-control` 不是本对比所需；`--semantic` 与 `--question-type`
  是另外的消融维度，不要混入本次 k=5→10 对比。
- 若网关上的模型名不同，按实际替换 `--answer-model` / `--judge-model`（k=5 基线用的是 `deepseek-v4.1-flash`）。
- 跑完后对比：整体/按题型准确率 vs `bench/longmemeval-s-qa-report.json`（0.684，342/500）；
  重点看 `k10_retrieval_upside` 的 4 题是否由错转对、`retrieval_miss_k10` 的 8 题是否仍错。
  当前分析脚本只消费 k=5 QA 报告；k=10 QA 报告的对比归因等实跑后再加，本 change 不预估其数字。

## 2027-01-02 k=10 QA 尝试记录（历史：当日早段未完成，随后已完成）

- 环境已具备：本机 provider 配置指向一个可列出 111 个模型的路由网关（仅 chat 模型；embedding 不在其 `/v1/models` 列出，平台专用 embedding 车道另在 `paas/.env` 的 `MEMORY_EMBED_*`，`Qwen/Qwen3-Embedding-8B` 4096 维，2027-01-02 已实测 `/v1/embeddings` 200）；数据集为本机 LongMemEval-S 清洗集（sha256 `d6f21ea9…a442`）。
- 网关健康探测（2027-01-02 05:45–06:20 UTC+8，多次）：`deepseek-v4.1-flash` 首次 41.8s 返回 HTTP 429 `Upstream rate limit exceeded`，其他探测出现 35s 超时、429 或 502 `Upstream request failed`；`deepseek-v4.1-flash-1017` 立即 502；`deepseek-flash` / `qwen3.8-flash` / `glm-5.3-flash` / `minimax-m3.1-flash` / `qwork-advanced` / `gpt-5.4-mini` / `glm-5.3-flashx` / `kimi-k3` 均 502 或 429。其他本地/LAN 入口分别返回 401/502 或未监听，均不可用。
- 按本文件模板用 `--limit 2 --k 10 --concurrency 1 --answer-model deepseek-v4.1-flash --judge-model deepseek-v4.1-flash` 跑探针：脚本在 429/502 退避重试中超过 290s 超时被终止，无任何题完成（`correct=0`、`errors=2` 的临时 probe 报告已删除）；因此**没有 k=10 QA 分数**，`k10_qa_executed` 仍为 `false`。
- 恢复条件：网关对 `deepseek-v4.1-flash` 恢复稳定（无 429/502）后，直接复用上面的命令模板 + `--resume` 长跑（输出用独立 `--out bench/longmemeval-s-qa-k10-report.json`，不要覆盖 k=5 报告）；待具备稳定可用模型时再决定是否更换 answer/judge 模型并同步标注口径。
