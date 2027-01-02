# 代码 ego 图排序（memory-code-graph-ranking）

代码记忆的 `graph` 面从「只按精确符号名 seed 做 1–2 跳 `graphExpand`」升级为默认的 **ego 图排序**（`rankEgoGraph`）：从融合结果 top K 的 keyword/vector 命中出发，沿 `code_edges` 双向传播，按边权与逐跳衰减打分，支持自然语言描述型查询命中 2 跳邻居。2027-01-02 新增可选的更重图排序 **PPR 图面**（`rankPprGraph`，`graphRanking: "ppr"`：加权 seed 先验的 personalized PageRank），实测只比 ego 高 0.004 NDCG 且更慢，默认仍为 `ego`。旧的 `graphExpand` 保留为 `graphRanking: "legacy"` 回切路径。

## 算法与参数（`src/code-ego-graph.ts`）

纯函数、无 DB/IO：

```ts
export function rankEgoGraph(edges: EgoEdge[], opts: EgoGraphOptions): EgoNode[];
// EgoEdge  { from: string; to: string; relation: string }
// EgoNode  { symId: string; score: number; hop: number; via: EgoVia[] }
// EgoVia   { from: string; relation: string; hop: number; direction: "out" | "in" }
```

| 参数 | 默认 | 说明 |
|---|---|---|
| `seeds` | 必填 | 初始种子；重复项去重；质量归一化，每个 seed 初始 `1/len(seeds)`、`hop=0` |
| `maxHops` | `3` | 从 seed 出发最多走几跳，钳制到 `1..3` |
| `maxNodes` | `64` | 返回节点上限（截断前按 `score desc, hop asc, symId asc` 排序） |
| `decay` | `0.5` | 每跳衰减系数，钳制到 `0..1`；每跳 `mass * edgeWeight * decay` |
| `edgeWeights` | 见下表 | 覆盖默认边权；未列出的 relation 用未知权重 `0.2` |
| `maxViaPerNode` | `3` | 每个节点最多保留的 `via` 条数（按路径质量降序，再按 hop/from/relation/direction 升序） |

默认边权：

| relation | 权重 |
|---|---|
| `calls` | `1.0` |
| `references` | `0.6` |
| `imports` | `0.5` |
| `contains` | `0.4` |
| `defines` | `0.3` |
| 未知 relation | `0.2` |

传播与排序规则：

- **双向遍历**：每条边可正向（`direction: "out"`，`from → to`）与反向（`direction: "in"`，`to → from`）走，权重相同；方向只记录在 `via.direction`。
- **单路径最高分、环只计一次**：同一节点被多条路径到达时，只取最高单路径质量作为 `score`/`hop`，所以 `A↔B` 环不会反复增分。
- **via 合并**：其它到达路径合并进 `via`（最多 `maxViaPerNode` 条）；晚于最佳路径超过 1 跳的到达视为环回声丢弃。
- **seed 不返回**：seed 本身不作为结果节点，但其质量继续向外传播。
- **确定性**：节点按 `score desc, hop asc, symId asc` 排序，同分同跳按 `symId` 升序；同输入重复调用输出完全相同。
- 自环（`from === to`）与非字符串端点忽略。

## 与 `codeRecall` 的集成（`src/code-recall.ts`）

`CodeRecallArgs` 新增：

```ts
graphRanking?: "ego" | "ppr" | "legacy"; // 默认 "ego"
graphWeight?: number; // 可选：覆盖非 relational 查询的图融合权重（默认 0.35；relational 固定 1）
```

`graphRanking: "ego"`（默认）：

1. **seed 选择**：融合表里 `sources` 含 `keyword` 或 `vector` 的条目，按 `score` 降序取前 5 个 `symId`（不再要求符号名与查询 token 精确相等）；为空则跳过 graph 面。
2. **取边**：`SELECT from_ref, to_ref, relation FROM code_edges WHERE repo=?`，两端都形如 `sym:<id>` 且符号存在才进入 ego 图；`file:` 等非符号边忽略。
3. **融合**：`rankEgoGraph` 结果按排序逐一并入原 RRF 融合表——新节点 `score += weight * (1/(RRF_K + order + 1))`（默认 `weight=0.35`，relational 查询 `weight=1` 并给已有节点加权，复用旧规则）；已有关键词/向量命中默认只补 `sources`（含 `"graph"`）与 `via`，不降原分数。新节点上限 `cap=60`。
4. **via**：保留 `{from, relation, hop}`（`from` 为来源符号 id），方向信息用于统计。
5. **统计**：`graph.seeds` = seed 数；`graph.neighbors` = 新加入融合表的图节点数；`graph.hops` = 实际最大 hop；`graph.incoming/outgoing` 由 `via.direction` 汇总。

### PPR 图面（`graphRanking: "ppr"`，可选对照）

`src/code-ego-graph.ts` 导出纯函数 `rankPprGraph(edges, opts)`（`PprGraphOptions` / `PprNode`）：

- **seed 先验**：`seeds` 可为 `string[]`（均分先验）或 `Record<string, number>` 权重（归一化；非正权重忽略；无 seed 或总权重为 0 返回空）。
- **传播**：双向加权边（`calls` 1.0 / `references` 0.6 / `imports` 0.5 / `contains` 0.4 / `defines` 0.3 / 未知 0.2，可用 `edgeWeights` 覆盖）；从节点 u 沿遍历方向的边的贡献为 `score[u] * edgeWeight / weightedDegree[u]`，其中 `weightedDegree` 为该节点所有可遍历边权之和（出边与入边都算），因此随机游走质量守恒、无悬挂节点外泄。
- **迭代**：damped personalized PageRank `p = (1 - damping) * prior + damping * (Pᵀ p)`，默认 `damping=0.65`、`maxIterations=60`（上限 200）、`tolerance=1e-9`（L1 收敛阈值），最多返回 `maxNodes=80` 个非 seed 节点；`includeSeeds=false` 默认不返回 seed。
- **结果字段**：`symId`、`score`（最终 PPR 分数）、`hop`（从 seed 出发的 BFS 最短跳数，用于可解释性）、`via`（入贡献最大的前驱 `{from, relation, direction, hop}`；`direction` 记录 traversal 方向）。排序确定性：`score desc, hop asc, symId asc`。
- **与 `codeRecall` 的融合**：`graphExpandPpr` 取融合表里 `sources` 含 keyword/vector 的前 `seedLimit=12` 个 `symId` 作 seed（按融合分数加权）；非 relational 查询 `weight=0.35`（可用 `graphWeight` 覆盖），relational 查询固定 `weight=1` 且 `boostExisting=true`；与 ego 一致，非 relational 时已有命中只补 `sources/via`、不因图面降分或加分。图面新节点上限 `nodeCap=80`。
- **实测（2027-01-02，live `fd-memory` 258 文件 / 2015 符号 / 8994 边，18 题 k=10）**：同一查询 embedding 缓存下（见下），`keyword+vector+graph` 为 hit@10 0.944 / MRR 0.710 / NDCG 0.767，ego 为 hit@10 0.944 / MRR 0.706 / NDCG 0.763；唯一排名变化是 relational caller 题 `internal-who-calls-parse` 从第 4 名升到第 3 名（PPR 把 `parseCodeFile` 的调用者网络扩散得更深）。60 次幂迭代 warm 约 896ms/query，ego 约 508ms/query。因收益仅 +0.004 NDCG（单题）且更慢，默认保持 `ego`；PPR 作为可选机制保留，报告 `bench/code-memory-live-ppr-report.json`。曾试过「已有节点全部加分 + nonrel weight 0.6」的强融合版本，实测明显退化（`keyword+vector+graph` NDCG 0.621、hit@10 0.697、keyword+graph hit@10 0.556），已改回上述与 ego 一致的保守融合规则。

### 公平消融：查询 embedding 缓存

`src/code-eval.ts` 现在在一次 `evaluateCodeRecall` 内对同一 `query` 只调用一次 embedding 并缓存，`keyword+vector` 与 `keyword+vector+graph` 共享同一向量；`CodeEvalReport` 记录 `graph_ranking`（默认 `"ego"`）和可选 `graph_weight`。2027-01-02 上午旧报告（`keyword+vector+graph` NDCG 0.784 / MRR 0.733、graph 边际 +0.100）不可复现，根因就是两个向量变体各自调用 Qwen 边车，细微嵌入波动让 `rq-index-repo` 里仅差 0.00018 的 `loadCodeSymbols`/`indexCodeRepo` 翻转；缓存后实测为 NDCG 0.763 / MRR 0.706、graph 边际 +0.079（vector +0.326）。`src/test/code-eval.test.ts` 用计数 embedding 断言同一查询在多个变体间只嵌入一次。

`graphRanking: "legacy"`：走原 `graphExpand`（精确 token 名或 vector seed 起跳、1–2 跳、`edgeRank` 排序），用于回归对照与回切。

### 与旧 `graphExpand` 的差异

| 维度 | legacy `graphExpand` | ego `rankEgoGraph`（默认） |
|---|---|---|
| seed | 仅精确符号名 token / vector top 3 | 融合结果 top 5 keyword/vector 命中（描述型查询也能起跳） |
| 跳数 | 1–2 跳 | 1–3 跳（上限 3） |
| 边权 | 近似相同（按 relation 排序） | calls 1.0 > references 0.6 > imports 0.5 > contains 0.4 > defines 0.3 > 未知 0.2 |
| 衰减 | 第 2 跳固定 ×0.5 | 每跳 `edgeWeight * decay`（默认 decay 0.5） |
| 环 | `expanded`/`scored` 集合防重 | 单路径最高分，环不重复计分；其它路径合并 via |
| 排序 | `edgeRank` 顺序 | `score desc, hop asc, symId asc` 确定性排序 |
| 已有命中 | 默认跳过（relational 才 boost） | 默认只补 `sources/via` 不降分（relational 才 boost） |
| 结果 | 不含 seed | 不含 seed |

## 如何切换

- 默认即 ego；回切 legacy：`codeRecall({ root, query, limit, mechanisms, repo, graphRanking: "legacy" })`。
- 切换 PPR 对照：`codeRecall({ root, query, limit, mechanisms, repo, graphRanking: "ppr" })`，或 CLI `yongyi code-eval ... --embed --graph-ranking ppr --out report.json`（非 relational 权重可用 `--graph-weight` / `graphWeight` 覆盖；relational 固定 1）。
- `memory_query`（MCP）已暴露 `graph_ranking`（`ego` 默认 / `ppr` / `legacy`）与 `graph_weight`（可选数字，需为有限非负数）；非法枚举返回 `invalid_graph_ranking`，非法权重返回 `invalid_graph_weight`。`memory_query` 的 code 结果报告实际使用的 `code.graph.ranking`，线上默认仍为 `ego`。

## 测试判据与已跑命令

```bash
# worktree 无 node_modules 时先装依赖
npm install --no-audit --no-fund
# 编译 + 全部测试（含既有 code-memory 断言）
npm test
# 定向：ego 纯函数 + 描述型查询集成对照
node --test dist/test/code-ego-graph.test.js
```

2027-01-02 在本机实跑结果（PPR 加入后）：`npm run build` exit 0；`node --test dist/test/code-eval.test.js dist/test/code-ego-graph.test.js` tests 10 / pass 10 / fail 0（PG 高负载下较慢但全绿）。2027-01-01 基线：`node --test dist/test/code-ego-graph.test.js` tests 5 / pass 5；`code-memory.test.js` 7/7；`npm test` 765 项中 764 通过，唯一失败是 `storage-doctor.test.js` 的「size threshold breach is a violation」——本机共享 `fd_memory` 库累积 18,588 个关系文件（约 747MB）使 `pg_database_size(current_database())` 超过 120s 后异常被 `dbFileBytes` 的 catch 吞掉返回 0，与本变更改动的 code-recall / code-ego-graph 无关（未触碰 storage-doctor / db.ts），待批次 CI 新库复核。不设置 `FD_MEMORY_PG_URL` 时多数 PG 用例会直接报 `FD_MEMORY_PG_URL 未设置`（本测试文件自带默认值）。

`src/test/code-ego-graph.test.ts` 覆盖：

- **衰减与 via 方向**：`A→B→C`（calls）seed A → B=0.5 hop1、C=0.25 hop2；反向 seed C 时 via 方向为 `in`；seed 不出现在结果里。
- **边权**：`references` 0.6 > `imports` 0.5 > 未知 0.2；`calls` 高于 `references`；自定义 `edgeWeights`/`decay` 覆盖默认值。
- **环**：`A↔B` 只出现一次且分数为 0.5（不因环增分）；`A→B→C→B` 中 B 保持 hop1 分数。
- **上限与确定性**：`maxNodes=1` 只返回最高分；同分同跳按 `symId` 升序；`maxHops` 钳制到 3（4 跳链只到 hop3）；多 seed 质量归一化；重复调用 `deepEqual`。
- **集成对照（真实 StoreRoot + PG + ast-grep TS 解析）**：`src/users.ts` 中 `fetchUser -> normalizeUser -> parseUser`（calls 链），查询 `"load profile"` 与任何符号名都不精确相等、仅命中 `fetchUser` 的 snippet；`mechanisms=["keyword","graph"]`、`graphRanking="ego"` 返回 2 跳节点 `parseUser`（`sources` 含 `graph`、`via` 为 `calls` hop=2），`graphRanking="legacy"` 只返回 `fetchUser` 且无 graph 统计。
- **既有断言**：`src/test/code-memory.test.ts` 未改断言，`retryLoop` 1 跳 / `withRetry` 2 跳且 `via.calls hop=2` / `graph` 统计全部保持通过。

## 已验证与未验证边界

已验证（本地离线单测 + 小样本 fixture + 2027-01-02 live 18 题 A3 实测）：

- `rankEgoGraph` 纯函数行为（衰减、边权、环、上限、确定性排序、via 方向）；
- `codeRecall` 默认 ego 路径、可选 PPR 路径与 `legacy` 回切路径的集成对照；
- live 18 题、258 文件/2015 符号/8994 边上 A3 公平消融（ego NDCG 0.763 / MRR 0.706；PPR NDCG 0.767 / MRR 0.710），见 `bench/code-memory-live-vector-report.json` / `bench/code-memory-live-ppr-report.json`；
- `rankPprGraph` 纯函数与 `codeRecall({ graphRanking: "ppr" })` 集成（`src/test/code-ego-graph.test.ts` 新增 2 项，含强 seed 先验/加权传播/确定性/与 ego 的 caller 排序对照）；
- `code-eval` 查询 embedding 缓存（`src/test/code-eval.test.ts` 新增 countingEmbed 断言 3 个查询跨 `keyword+vector` 与 `keyword+vector+graph` 共享缓存、总 embed 调用数等于查询数）；
- 既有 `code-memory` / `code-eval` 测试在默认 ego 下无回归。

未验证（明确不宣称）：

- 未在真实大型仓库（万级符号以上）上跑参数扫描/调参；默认权重、`decay=0.5`、PPR `damping=0.65`/60 次迭代是基于小样本（18 题）的取值，不宣称跨仓库最优；
- 未修改数据库 schema 或 code-index 解析器；`code_edges` 按 repo 全量读取后交给纯函数，超大仓库的边表内存与延迟未做基准；
- MCP `memory_query` 已接入 `graph_ranking` / `graph_weight`（默认仍 ego；非法值有命名错误），PPR 保持可选对照，未设为默认。
