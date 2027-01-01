# Design: memory-code-embed-reembed

## 关键事实（当前实现）

- `indexCodeRepo`（`src/code-index.ts`）按 `code_files.sha` 决定 changed 文件，只有 changed 文件的符号进入 `embedQueue`。
- 写入走 `root.db.setPageVectorGuarded(codeVectorKey(repo, symId), res.model, vec, { policy: "reject" })`；`dominantVectorModel()` 是**全 store 级**（读 `page_vectors` 全部行）。
- 向量 key 前缀约定：`code:<repo>@<sym_id>`（`codeVectorKey` / `CODE_VECTOR_PREFIX`）。
- `--embed` 在 CLI 用 `profileEmbedFromEnv()` 获取 `EmbedFn`，无 provider 时退出 2。

## 数据流（reembed）

1. 计算 `files`、`changed`、`removed`，先完成正常代码符号/边更新（这些是可重建投影，不受向量影响）。
2. 收集 `allSymbols = loadCodeSymbols(root, repo)`；`reembed=true` 时 `embedQueue = allSymbols`，否则沿用 changed 文件新增符号。
3. 若 `embedQueue` 非空且 `opts.embed` 存在：
   - 先按 batch（32）调用 `embed`，把每批 `{model, vectors}` 缓存在内存；记录第一个可用 `vectorModel`。
   - 若任何 batch 抛错、无向量或 model 为空：返回统计（`vectorsSkipped += 剩余数量`；`vectorError` 摘要可选），**不触碰旧向量**。
   - 全部 batch 成功后，若 store 中存在非 `code:<repo>@` 前缀且模型 ≠ 新模型的行：抛 `CodeVectorModelConflictError`（带 `dominantModel`/`requestedModel`），**不触碰旧向量**。
   - 无冲突：删除该 repo 的旧 code vectors（`SELECT page_rel FROM page_vectors WHERE page_rel LIKE 'code:<repo>@%'` 后 `dropPageVector`，或等价 SQL），再写入全部新向量（直接 `setPageVectorGuarded`，此时 dominant 只可能是同模型或空）。
4. 非 reembed 路径保持现状：只对 changed 符号写向量；guard 拒绝时 `vectorsSkipped++`。

## 接口与兼容性

```ts
export class CodeVectorModelConflictError extends Error {
  readonly code = "code_vector_model_conflict";
  readonly dominantModel: string;
  readonly requestedModel: string;
  constructor(dominantModel: string, requestedModel: string) { ... }
}
```

`CodeIndexStats` 新增可选字段（不破坏现有调用方）：
```ts
reembed?: boolean;
vectorsCleared?: number;
vectorModel?: string | null;
```

`indexCodeRepo` 选项新增 `reembed?: boolean`。CLI 参数为 `--reembed`，与 `--embed` 一样要求 `profileEmbedFromEnv()` 可用；`--reembed` 单独出现可等价开启 embedding（不需要同时写 `--embed`），但无 provider 必须报错退出 2。

## 删除范围安全

- 只删除 `code:<repo>@` 前缀的行；不同 repo 的代码向量、知识页面向量不受影响。
- 冲突场景（其他前缀模型不同）必须先检查再删除，避免删掉旧代码向量后仍无法写入。
- 失败场景（模型未返回/网络错误）在删除前返回，旧向量保持可查询。

## 测试设计

- 假 `EmbedFn` 按 model 返回固定维度向量（如 4 维），并记录调用次数。
- 建临时 repo（2 个文件、若干符号），先用 model-A 索引；改一个文件再以 model-B + reembed 重索引：
  - 断言 `vectorModel === "model-B"`，`vectorsCleared === symbols-A`，`getPageVector` 每个 key 的 model 为 B；
  - 未变化文件里的符号也拿到 B（通过 `root.db.allPageVectors("model-B").length === symbols`）。
- 冲突：手工 `setPageVector("notes/x.md", "model-A", ...)` 后以 model-B reembed → 捕获 `CodeVectorModelConflictError`，且 `allPageVectors("model-A")` 与代码 key 数量不变。
- 失败：embedding 在第 2 批抛错 → 旧向量模型分布不变。
- CLI 参数解析可抽小函数或在 `src/index.ts` 中确保 `--reembed` 被识别且 provider 缺失时 exit 2（测试至少断言 usage/错误路径不崩溃优先）。

## 边界与后续

- 本 change 不负责生产 embedding 模型接入，也不修改 distiller sidecar 配置。
- 全量迁移大仓库时全批预计算会占用内存；当前 `MAX_FILES`/符号规模（上线仓库 ~1.9k 符号）可接受，若未来 10 万+ 符号再引入 staging 表/双写代际。
