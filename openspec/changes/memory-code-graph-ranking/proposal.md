---
story: us-mkf-code-memory
domain: code-repo
---
# Proposal: memory-code-graph-ranking

## Why

代码记忆已有 `keyword` / `vector` / `graph` 三面：当前 `graphExpand` 只在「查询 token 命中符号名」或「vector seed」时从至多 8 个 seed 沿 `code_edges` 做 1–2 跳、按 `edgeRank` 顺序展开并给固定 `weight`。这有两个局限：

1. **描述型查询没有图扩展**：查询没有精确符号名时（如自然语言功能描述），keyword 命中再多也不会沿调用/引用图扩散，难以找到 2 跳后的辅助函数。
2. **没有路径权重/多跳衰减/度归一化**：所有边权重近似相同，hub 符号容易淹没结果；也没有可复用的纯函数图排序模块，无法做 RepoGraph / RANGER 式 ego-graph / 迭代检索的对照实验。

## What Changes

1. 新增纯函数模块 `src/code-ego-graph.ts`：RepoGraph 式 ego-graph 扩展与加权迭代传播：
   - 输入 `edges: Array<{from,to,relation}>`、`seeds: string[]`、选项 `maxHops`（默认 3，上限 3）、`maxNodes`（默认 64）、`decay`（默认 0.5）、`edgeWeights`（默认 calls=1.0, references=0.6, imports=0.5, contains=0.4, defines=0.3，未知=0.2）；
   - 从 seed 质量出发按跳传播，每跳乘 `decay`/边权；支持双向边但记录方向；防止环重复计分；节点按 `score desc, hop asc, symId asc` 确定性排序，限制 maxNodes；
   - 返回节点 `{symId, score, hop, via:[{from,relation,hop}]}`（不含 seed 自身，或含但明确标记）。
2. `src/code-recall.ts`：`CodeRecallArgs` 新增 `graphRanking?: "ego" | "legacy"`（默认 `"ego"`）；`graph` 机制接入 `rankEgoGraph`：
   - seed 不再仅限精确 token 名，取融合结果 top K（K 不超过 5，且只取 keyword/vector 命中为 seed）；
   - ego 结果并入现有 RRF 融合（`sources` 含 `"graph"`，`via` 保留 `relation`/`hop` 供现有断言）；graph 统计仍填 `seeds/neighbors/hops/incoming/outgoing`；
   - `graphRanking: "legacy"` 时保留旧 `graphExpand` 路径，防止回归时可回切；现有 `code-memory.test.ts` 断言（`retryLoop` 1 跳、`withRetry` 2 跳、via.calls hop=2、graph 统计）必须继续通过。
3. 测试：新增 `src/test/code-ego-graph.test.ts`：
   - 纯函数：2/3 跳衰减排序正确、边权优先级 calls > references、环不重复计分、maxNodes 截断、确定性 tie-break；
   - 集成 `codeRecall`：一个自然语言描述查询没有精确符号名命中，也能通过 keyword seed + ego 图命中 2 跳邻居（`sources` 含 graph，via hop=2）；`legacy` 路径无法命中作为对照（证明新层有真实增益）。
4. 文档：新增 `docs/memory-recipes/code-ego-graph-ranking.md`，记录算法、参数、与旧 `graphExpand` 的差异、如何切换 `graphRanking` 以及测试判据；明确当前是离线单测/小样本验证，不宣称已提升线上指标。

## 非目标

- 不修改数据库 schema 或 code-index 解析器（属于其他 change）。
- 不运行需要外部 embedding provider 的在线评测；纯 keyword+graph 即可验证。
- 不删除旧 `graphExpand`（保留作 legacy 对照）。

## 判据

- `npm test` 全绿（现有 code-memory 测试 + 新测试）。
- 新测试能证明：描述型查询在 ego 模式命中 2 跳邻居，而 legacy 模式不命中。
- 纯函数测试覆盖衰减、边权、环、上限、确定性排序。
