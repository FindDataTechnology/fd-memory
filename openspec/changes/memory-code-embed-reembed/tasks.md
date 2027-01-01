# tasks

- [x] 1.1 在 `src/code-index.ts` 实现 `reembed` 选项、`CodeVectorModelConflictError`、全批预计算后删除旧 `code:<repo>@%` 向量再写入、stats 字段；在 `src/index.ts` 增加 `--reembed` 参数解析与错误退出。完整规格见 `proposal.md` 与 `design.md`。
- [x] 1.2 在 `src/test/code-memory.test.ts` 补四类测试：模型 A→B reembed 全量重写（含未变化文件）、非 reembed 增量被 guard 拒绝的既有行为、其他前缀模型冲突保留旧向量、第二个 batch 失败保留旧向量；运行 `npm install --no-audit --no-fund`（如 worktree 无 node_modules）与 `npm test` 全绿。
- [x] 1.3 新增 `docs/memory-recipes/code-embed-migration.md`，记录迁移/冲突/失败/回滚 runbook（命令须与真实 CLI 一致）。
- [x] 2.1 验收：运行 `npm test` 并检查新测试数量/名称覆盖四类场景；`node dist/index.js code-index 2>&1` 的 usage 包含 `--reembed`；确认没有生产配置/plist 改动。

> 复核（2027-01-02，main 4a8e3eb）：`src/code-index.ts` 的 reembed/guard、`docs/memory-recipes/code-embed-migration.md`、`src/test/code-memory.test.ts` 四类用例均已随 change 合入并作为本轮全量测试的一部分通过；此处仅补勾原未勾清单，无实现缺失。
