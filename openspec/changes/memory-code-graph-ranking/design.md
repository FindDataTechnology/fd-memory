# Design: memory-code-graph-ranking

## 纯函数模块 `src/code-ego-graph.ts`

```ts
export interface EgoEdge { from: string; to: string; relation: string; }
export interface EgoVia { from: string; relation: string; hop: number; direction: "out" | "in"; }
export interface EgoNode { symId: string; score: number; hop: number; via: EgoVia[]; }
export interface EgoGraphOptions {
  seeds: string[];
  maxHops?: number;      // default 3, clamp 1..3
  maxNodes?: number;     // default 64
  decay?: number;        // default 0.5
  edgeWeights?: Record<string, number>;
  maxViaPerNode?: number; // default 3
}
export function rankEgoGraph(edges: EgoEdge[], opts: EgoGraphOptions): EgoNode[];
```

- 默认边权：`calls 1.0, references 0.6, imports 0.5, contains 0.4, defines 0.3`，未知 0.2。
- 邻接：每条边同时可正向与反向遍历；方向仅记录在 `via.direction`，权重相同（后续可调）。
- 传播：seed 初始质量归一化到 1（每个 seed 1/len）；每跳 `mass * edgeWeight * decay`；同一节点若被多条路径到达，只按最高单路径质量计分（防止环/重复计数），合并其它路径到 via（最多 maxViaPerNode 条）。
- 不把 seed 自身作为结果返回；若节点是 seed 不重复入结果，但其质量仍向外传播。
- 排序 `score desc, hop asc, symId asc`；截断至 `maxNodes`。
- 纯函数、无 DB/IO，便于单测和后续复用。

## 集成 `codeRecall`

- `CodeRecallArgs` 增加 `graphRanking?: "ego" | "legacy"`，默认 `"ego"`。
- graph 阶段：
  - 收集 seed：融合表里 `sources` 含 `keyword` 或 `vector` 的条目，按 score 降序取前 5 个 symId（不再要求精确名字）；若空则跳过。
  - `rankEgoGraph` 从 `code_edges` 行取边（`SELECT from_ref,to_ref,relation FROM code_edges WHERE repo=?`，`from_ref/to_ref` 形如 `sym:<id>` 的剥离 `sym:`；非 sym 边忽略）。
  - 返回节点并入 **原 fused 融合**：新节点 `score += weight * (1/(RRF_K+index+1))`；已有节点默认只补 `sources`/`via` 不降原分数（若 relational 查询可给 boost，复用现有规则）；`sources.add("graph")`；`via` 保留 `{from, relation, hop}`，保证现有测试的 `v.relation === "calls" && v.hop === 2` 仍成立（注意 `from` 字段为来源符号 id/节点名，可沿用旧格式）。
  - 统计：`seeds` = seeds 数；`neighbors` = 新加入 fused 的图节点数（可不超过 cap=60）；`hops` = 实际最大 hop；`incoming/outgoing` 按遍历到的边方向计数（或由 via.direction 汇总）。现有测试要求 `neighbors >= 2`、`incoming+outgoing >= 2`。
  - `graphRanking: "legacy"` 走原 `graphExpand` 函数不动。
- 注意现有 `graphExpand` 对 relational 查询（who calls X）会提升已有节点；ego 默认把 seed 周边节点加入 fused，是否替代已有排名由 ordering 自然决定，测试必须跑过现有 `code-memory.test.ts` 第 194 行等断言。

## 测试计划

`src/test/code-ego-graph.test.ts`：
1. 链条 A→B→C（calls）：seed A，B hop1 分数 = 1*1.0*0.5，C hop2 = 0.25；返回排序 B、C。
2. 权重：A→B references、A→C imports 同时，B 分高于 C。
3. 环 A↔B：只出现一次且不因环无限增分。
4. maxNodes=1 只返回最高分；重复调用结果 deepEqual（确定性）。
5. 集成：建临时 repo（或直接插 code_symbols/code_edges 到临时 root），query 为描述性文本只命中 `fetchUser`（无精确名字 token 的办法：seed 名不要出现在 query？keyword 匹配依赖 name/signature/snippet；可让 `fetchUser` 的 snippet 含 query 词如 "load profile"，query "load profile" 无精确 token 等于任何符号名），`fetchUser` calls `normalizeProfile` calls `parseProfile`；`codeRecall` mechanisms=["keyword","graph"], graphRanking="ego" 应返回 `parseProfile`（sources graph, via hop 2）；同查询 `graphRanking:"legacy"` 不返回 `parseProfile`（或至少不将其作为 graph 命中）——若 legacy 因别的路径命中，可调整 fixture 确保对照成立并在测试注释说明。
6. 现有 `code-memory.test.ts` 不修改断言，只允许为兼容做最小必要适配（不得删除测试）。

## 文档

新文件 `docs/memory-recipes/code-ego-graph-ranking.md`：算法/参数/默认值/legacy 切换/已验证项与未验证项（未跑外部向量评测）。
