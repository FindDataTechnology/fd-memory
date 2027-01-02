# 代码向量模型迁移 runbook（`yongyi code-index --reembed`）

适用变更：`memory-code-embed-reembed`（`us-mkf-code-memory`）。先看 `README.md` 的「代码记忆 `code-repo`」一节。

## 为什么需要

代码符号向量存在 `page_vectors`，key 是 `code:<repo>@<sym_id>`，并且整个 store 只有一个 embedding 模型（`setPageVectorGuarded` 默认 `policy: "reject"`，`dominantVectorModel()` 是全 store 级的）。

- 普通 `code-index --embed` 只给「本次文件 sha 变了」的符号写向量：换模型后未变化文件的符号永远拿不到新向量，新向量还会被 guard 全部拒绝。
- `--reembed` 是一次性迁移/回填：**忽略文件 sha 增量跳过，把该 repo 当前全部符号重新嵌入**；要么整批成功并切换模型，要么原样保留旧向量，不留半迁移状态。

## 前置条件

1. 新的 embedding 边车已就绪，且返回的 `model` 字段稳定（同一轮迁移内不变）。
2. 运行环境有 `FD_MEMORY_DISTILLER_URL`（需要鉴权时加 `DISTILLER_SHARED_TOKEN`），且 `FD_MEMORY_EMBED` 不是 `off`/`0`/`false`/`no`。
3. 新代码已构建：`npm run build`（`yongyi` 入口是 `dist/index.js`）。
4. 选低峰窗口或暂停对该 root 的 `code-index` 写入，避免与在线任务并发改同一个 repo 的符号表（停写）。
5. 大批量/高负载时设置 `FD_MEMORY_EMBED_TIMEOUT_MS`（默认 30000ms，上限 600000ms）：Qwen 4096 维实测 32 符号/批在高负载下可超过 30s 默认超时，本次 live 迁移用 `190000`；边车 keep-alive 连接被对端关闭时 `sidecarEmbed` 会重试一次。

## 迁移步骤

```bash
# 1) 构建
npm run build

# 2) 配置新 embedding provider（示例：本机边车）
export FD_MEMORY_DISTILLER_URL=http://127.0.0.1:8100
export DISTILLER_SHARED_TOKEN=<token>        # 边车需要鉴权时
export FD_MEMORY_EMBED=on                     # 不能是 off/0/false/no
export FD_MEMORY_EMBED_TIMEOUT_MS=190000      # 可选：大批量/高负载下放宽默认 30s 超时（≤600000）

# 3) 对目标 repo 做全量 reembed（--reembed 单独出现即开启 embedding，不必再写 --embed）
yongyi code-index <repoDir> --root <rootKey> --repo <name> --reembed
# 等价
node dist/index.js code-index <repoDir> --root <rootKey> --repo <name> --reembed
```

真实 usage（`node dist/index.js code-index` 无参数，退出码 2）：

```
usage: yongyi code-index <repoDir> --root <rootKey> [--repo <name>] [--embed] [--reembed]
```

`--embed` 或 `--reembed` 但 provider 缺失时（stderr，退出码 2）：

```
--embed/--reembed needs FD_MEMORY_DISTILLER_URL (+ DISTILLER_SHARED_TOKEN) and FD_MEMORY_EMBED not off
```

成功时 stdout 输出一行 JSON（`indexed: true` + `CodeIndexStats`）：

| 字段 | reembed 时的含义 |
|---|---|
| `reembed` | 恒为 `true`（只有带 `--reembed` 才会出现） |
| `vectorModel` | 本次写入的模型名（新模型） |
| `vectorsCleared` | 删除的旧 `code:<repo>@%` 向量数 |
| `vectors` | 新写入的向量数（= 该 repo 当前符号数） |
| `vectorsSkipped` | 被 guard 拒绝/缺向量的条数（成功时通常为 0） |
| `vectorError` | 仅失败时出现：中止原因；出现它时旧向量未被删除，CLI 退出码 1 |

结构化符号更新（`code_files` / `code_symbols` / `code_edges`）仍按文件 sha 增量，`filesChanged` / `symbols` / `edges` 的口径不变。

## 迁移后复核

```bash
# 用同一 root 跑有向量消融：vector 变体应为 available 并给出真实 NDCG
yongyi code-eval <dataset.json> --root <rootKey> --embed --out report.json
```

- 直接查库确认模型分布只有新模型（如 `SELECT model, COUNT(*) FROM page_vectors GROUP BY model`）：该 repo 的 `code:<repo>@%` 不应再有旧模型行。
- 迁移后再跑一次普通 `code-index ... --embed` 应无变化（`filesChanged: 0`、`vectors: 0`）。
- 大索引读回复核：`allPageVectors` 按 256 行分页读取（4096 维 × 约 2k 符号超过 pg-sync 的 32MB JSON 响应上限时不再截断），并在进程内缓存 30s（同一 RootDb 写入/删除即失效）。

## 冲突处理（`code_vector_model_conflict`）

同一个 store 里，除了本 repo 的 `code:<repo>@%` 之外还有别的 `page_vectors` 行（其他 repo 的 `code:<otherRepo>@…`，或 distiller 写的页面向量）且它们的模型 ≠ 新模型时，reembed 会在**删除任何旧向量之前**拒绝：

- 库 API：抛 `CodeVectorModelConflictError`（`code = "code_vector_model_conflict"`，带 `dominantModel`、`requestedModel`）。
- CLI：stderr 打印如下并以退出码 1 结束；`dominantModel` 是冲突方（非本 repo 前缀、且模型不同的行里最多的那个模型）：

```
code-index --reembed refused (code_vector_model_conflict): reembed refused: store holds vectors outside code:<repo>@ for model "<dominantModel>" (requested model "<requestedModel>"); old code vectors were kept
  dominantModel=<dominantModel> requestedModel=<requestedModel>; no vectors were deleted
```

处理方式（不要手工 `DELETE FROM page_vectors`）：

1. 让 store 回到单模型：换回 `dominantModel` 的 provider 再跑 `--reembed`（或保持原模型不迁移）。
2. 确实要整体换模型：先把**其他**前缀的向量迁到新模型（页面向量走既有蒸馏/重嵌入流程），再对本 repo 跑 `--reembed`。
3. 用独立 root 承载新模型：换 `--root <another-rootKey>` 重新 `code-index --reembed`，不与旧模型混存。

## 失败与回滚

**失败语义（全批预计算，全有或全无）**

- 任一批 embedding 抛错、返回空、某条向量缺失、或批间 `model` 变了：中止，**不删任何旧向量**。stats 带 `vectorError`、`vectorsSkipped`（= 待嵌入符号数）、`vectorsCleared: 0`、`vectorModel: null`；CLI 打印 JSON 后在 stderr 提示 `code-index --reembed aborted, old vectors kept: …` 并以退出码 1 结束。
- 失败后旧模型向量仍可查询；修复 provider 后直接重跑同一条 `--reembed` 命令即可（幂等）。
- 失败本身不需要回滚动作。注意：不要先跑普通 `--embed` 再跑 `--reembed`——普通增量路径在改动文件上会先删旧向量再撞 guard 拒绝，那部分符号要等 `--reembed` 成功后才恢复向量。

**成功后的回退**

- 迁移成功后 `code:<repo>@%` 已是新模型。要退回旧模型：换回旧 provider，再执行同一条 `--reembed`（同样是全量重写，同样先预计算再删除）。
- 旧模型 provider 已不可用时没有在线回退路径：`page_vectors` 是派生数据，只能等旧模型可用后重跑 `--reembed`，不要手工改 `model` 列。

## 边界

- 只删除 `code:<repo>@%` 前缀的行：其他 repo 的代码向量、知识页面向量都不动。
- `page_vectors` 的「一 store 一模型」约束不变，reembed 不自动清空页面向量。
- 全批预计算会在内存里暂存该 repo 全部新向量（32 条/批）。当前上线仓库约 1.9k 符号可接受；10 万+ 符号需要另做 staging 表 / 双写代际。
- 生产 embedding 走独立 `MEMORY_EMBED_*` 车道（不是 chat 网关 `/v1/models`）；provider 缺失时 CLI 直接退出 2，不会伪造向量。边车须返回稳定的模型名（本次临时侧车把上游大小写抖动固定为 `Qwen/Qwen3-Embedding-8B`，否则会触发 `embedding model changed mid-run`）。

## 实测记录（2027-01-01，本机真实 PG）

- `node --test dist/test/code-memory.test.js`：tests 12 / pass 12 / fail 0 / skipped 0（约 197s，真实 PG + 本地 mock embed sidecar）；新增 5 条覆盖：A→B reembed 全量重写（含未变化文件符号）、非 reembed 增量被 guard 拒绝的既有行为、其他前缀模型冲突抛 `CodeVectorModelConflictError` 且保留全部旧向量、第 2 批 embedding 失败保留旧向量、CLI `--reembed`（usage / 缺 provider 退出 2 / `--reembed` 单独可用 / 冲突退出 1）。
- `npm run build`：exit 0（tsc 编译通过）。
- `node dist/index.js code-index` 无参数：退出码 2，usage 含 `--reembed`。

## 实测记录（2027-01-02，live root `<live-root>`，Qwen 4096 维）

- 平台专用 embedding 车道实测 `Qwen/Qwen3-Embedding-8B` 返回 200 / 4096 维；因本机 distiller 在高负载下慢/超时，迁移与 A3 期间临时起直连侧车 `127.0.0.1:8102`（转发 `MEMORY_EMBED_*`，每批最多 4 次尝试 × 180s，固定返回常量模型名）。
- `FD_MEMORY_EMBED_TIMEOUT_MS=190000 node dist/index.js code-index <repoDir> --root '<live-root>' --repo fd-memory --reembed`（live server 停写）成功：`{"reembed":true,"vectorModel":"Qwen/Qwen3-Embedding-8B","vectors":1994,"vectorsSkipped":0,"vectorsCleared":0,"filesChanged":0,"symbols":0,"edges":8842,"vectorError":null}`；PG `memory.page_vectors` 实测 `Qwen/Qwen3-Embedding-8B | 1994 行 | dim 4096`（索引 257 文件：TS 196 / JS 39 / Python 22）。
- `code-eval bench/code-memory-internal.json --root '<live-root>' --embed --out bench/code-memory-live-vector-report.json` 成功（18 题，k=10）；A3 数字与 gate 见 README 与 `bench/code-memory-live-vector-ablation.json`。过程中暴露并修复三处：`sidecarEmbed` 30s 硬超时（→ `FD_MEMORY_EMBED_TIMEOUT_MS`）、`allPageVectors` 单次 JSON 超过 pg-sync 32MB 响应上限（→ 256 行分页 + 30s 缓存）、Node fetch keep-alive 旧连接 ECONNRESET（→ 重试一次）。
