---
story: us-mkf-code-memory
domain: code-repo
---
# Proposal: memory-code-embed-reembed

## Why

代码记忆的符号向量存放在 `page_vectors`，`indexCodeRepo` 目前只给「本次文件哈希变化」的符号写向量，且 `setPageVectorGuarded` 默认拒绝不同模型的向量。真实评测时已出现两个缺口：

1. 换 embedding 模型（例如本机 Jina code → 生产模型）时，旧模型向量会一直占着主模型位置，新向量全部被 guard 拒绝；没有安全的迁移/回填命令。
2. 中途某次 `--embed` 失败或模型切换后，未变化文件的符号没有向量，只能人工清空 `page_vectors` 再全量重建，不可审计、不可复现。

这是「生产 embedding 接入 + 向量模型迁移」的前置机制：先把本地可验证的迁移路径做成代码与测试，生产模型就绪后直接复跑。

## What Changes

1. `src/code-index.ts`：`indexCodeRepo` 新增 `reembed?: boolean`：
   - `reembed: true` 时忽略文件 sha 增量跳过，把该 repo 当前全部符号重新进入 embedding 队列；
   - 先在内存中完成所有 batch 的 embedding（不先删旧向量）；任一批失败则中止并保持旧向量原样，返回 `vectorsSkipped`/失败说明，不产生半迁移状态；
   - 同一 store 中若存在**其他前缀**（非 `code:<repo>@`）的 `page_vectors` 且模型不同，抛出导出错误 `CodeVectorModelConflictError`（`code = "code_vector_model_conflict"`，带 `dominantModel`、`requestedModel`），不删除任何旧向量；
   - 无冲突时原子地删除该 repo 的旧 `code:<repo>@%` 向量，再写入新向量；stats 增加 `reembed`、`vectorsCleared`、`vectorModel`（可空）；
   - 保持非 reembed 的现有增量语义不变（未变化文件不重新 embedding）。
2. `src/index.ts`：`yongyi code-index` 支持 `--reembed`（隐含需要 embedding provider）；冲突或 provider 缺失时打印可读错误并以非 0 退出。
3. 测试：扩展 `src/test/code-memory.test.ts`（不新建同名测试文件）覆盖：
   - 模型 A 索引后换模型 B：非 reembed 的增量路径被 guard 拒绝（旧行为）；`reembed:true` 后全部符号（含未变化文件）变为模型 B，旧模型向量数为 0；
   - 存在其他前缀的模型 A 向量时，模型 B reembed 抛 `CodeVectorModelConflictError` 且旧代码向量完整保留；
   - embedding 在第二个 batch 失败时，旧向量完整保留（全批预计算后再删除）；
   - `--reembed` CLI 参数解析（至少源码层/集成测试可验证；不要求联网）。
4. 文档：新增 `docs/memory-recipes/code-embed-migration.md`，写清迁移步骤（停写 → `npm run build` → 配置新 provider → `yongyi code-index <repo> --root <root> --reembed` → 用 `code-eval --embed` 复核）、冲突处理、回滚方式与实测边界。

## 非目标

- 不实现生产 embedding 网关或新增模型 provider；生产模型不可用仍如实报错。
- 不改变 `page_vectors` 的「一 store 一模型」一致性约束，不自动清空页面向量。
- 不自动在迁移后重跑线上评测；只提供机制、单测与迁移 runbook。

## 判据

- `npm test` 全绿（新增测试覆盖上面 4 类场景）。
- 冲突/失败场景均有断言证明旧向量数量和模型未被破坏。
- reembed 成功场景模型分布只有新模型，且未变化文件的符号也拿到新模型向量。
- 文档中的命令与本仓库真实 CLI 参数一致。
