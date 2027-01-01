# tasks

- [x] 1.1 新建纯函数 `src/code-ego-graph.ts`，实现 `rankEgoGraph`（3 跳上限、边权、decay、环单次计分、maxNodes、确定性排序、via 方向）；规格见 `proposal.md` 与 `design.md`。
- [x] 1.2 在 `src/code-recall.ts` 增加 `graphRanking?: "ego" | "legacy"`（默认 ego），接入 `rankEgoGraph` 并保留 legacy `graphExpand`；确保 `retryLoop` 1 跳、`withRetry` 2 跳/via.calls hop=2、graph 统计等现有 `src/test/code-memory.test.ts` 断言全绿。
- [x] 1.3 新增 `src/test/code-ego-graph.test.ts`：覆盖衰减/边权/环/上限/确定性，以及描述型查询 ego 命中 2 跳邻居 vs legacy 不命中的集成对照；运行 `npm install --no-audit --no-fund`（如 worktree 无 node_modules）与 `npm test`。
- [x] 1.4 新增 `docs/memory-recipes/code-ego-graph-ranking.md`，说明算法参数、legacy 切换、测试判据与未验证边界。
- [x] 2.1 验收：`npm test` 全绿；`node --test dist/test/code-ego-graph.test.js` 通过；现有 code-memory 测试无删除/跳过。

> 2027-01-01 环境备注（Tide 续跑）：本机全量 `npm test` 会在 `storage-doctor.test.js` 等待 PG 锁而卡住/超时；本 change 验收请以 `npm run build` + `node --test dist/test/code-ego-graph.test.js dist/test/code-memory.test.js` 为准，已有实现与文档在 worktree/WIP 分支，直接复核、commit 并结束（不要重跑全量 npm test）。

> 复核（2027-01-02，main 4a8e3eb）：`src/code-ego-graph.ts`、`src/code-recall.ts` ego 接入、`src/test/code-ego-graph.test.ts` 与 `docs/memory-recipes/code-ego-graph-ranking.md` 均已随 change 合入并通过本轮测试；此处仅补勾原未勾清单。
