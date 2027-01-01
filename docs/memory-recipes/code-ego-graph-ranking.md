# 代码 ego 图排序（memory-code-graph-ranking）

代码记忆的 `graph` 面从「只按精确符号名 seed 做 1–2 跳 `graphExpand`」升级为默认的 **ego 图排序**（`rankEgoGraph`）：从融合结果 top K 的 keyword/vector 命中出发，沿 `code_edges` 双向传播，按边权与逐跳衰减打分，支持自然语言描述型查询命中 2 跳邻居。旧的 `graphExpand` 保留为 `graphRanking: "legacy"` 回切路径。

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
graphRanking?: "ego" | "legacy"; // 默认 "ego"
```

`graphRanking: "ego"`（默认）：

1. **seed 选择**：融合表里 `sources` 含 `keyword` 或 `vector` 的条目，按 `score` 降序取前 5 个 `symId`（不再要求符号名与查询 token 精确相等）；为空则跳过 graph 面。
2. **取边**：`SELECT from_ref, to_ref, relation FROM code_edges WHERE repo=?`，两端都形如 `sym:<id>` 且符号存在才进入 ego 图；`file:` 等非符号边忽略。
3. **融合**：`rankEgoGraph` 结果按排序逐一并入原 RRF 融合表——新节点 `score += weight * (1/(RRF_K + order + 1))`（默认 `weight=0.35`，relational 查询 `weight=1` 并给已有节点加权，复用旧规则）；已有关键词/向量命中默认只补 `sources`（含 `"graph"`）与 `via`，不降原分数。新节点上限 `cap=60`。
4. **via**：保留 `{from, relation, hop}`（`from` 为来源符号 id），方向信息用于统计。
5. **统计**：`graph.seeds` = seed 数；`graph.neighbors` = 新加入融合表的图节点数；`graph.hops` = 实际最大 hop；`graph.incoming/outgoing` 由 `via.direction` 汇总。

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
- `memory_query`（MCP）当前按默认 `graphRanking: "ego"` 运行，未暴露该参数；需要对照时直接调用 `codeRecall`。

## 测试判据与已跑命令

```bash
# worktree 无 node_modules 时先装依赖
npm install --no-audit --no-fund
# 编译 + 全部测试（含既有 code-memory 断言）
npm test
# 定向：ego 纯函数 + 描述型查询集成对照
node --test dist/test/code-ego-graph.test.js
```

2027-01-01 在本机实跑结果：`npm run build` exit 0；`node --test dist/test/code-ego-graph.test.js` tests 5 / pass 5 / fail 0（约 7.1s）；`node --test dist/test/code-memory.test.js` tests 7 / pass 7 / fail 0（约 13.0s）；设置 `FD_MEMORY_PG_URL=postgresql://fd@127.0.0.1:5432/fd_memory` 后 `npm test` 共 765 项中 764 通过，唯一失败是 `storage-doctor.test.js` 的「size threshold breach is a violation」——本机共享 `fd_memory` 库累积 18,588 个关系文件（约 747MB）使 `pg_database_size(current_database())` 超过 120s 后异常被 `dbFileBytes` 的 catch 吞掉返回 0，与本变更改动的 code-recall / code-ego-graph 无关（未触碰 storage-doctor / db.ts），孤立重跑同样失败，待批次 CI 新库复核。不设置 `FD_MEMORY_PG_URL` 时多数 PG 用例会直接报 `FD_MEMORY_PG_URL 未设置`（本测试文件自带默认值）。

`src/test/code-ego-graph.test.ts` 覆盖：

- **衰减与 via 方向**：`A→B→C`（calls）seed A → B=0.5 hop1、C=0.25 hop2；反向 seed C 时 via 方向为 `in`；seed 不出现在结果里。
- **边权**：`references` 0.6 > `imports` 0.5 > 未知 0.2；`calls` 高于 `references`；自定义 `edgeWeights`/`decay` 覆盖默认值。
- **环**：`A↔B` 只出现一次且分数为 0.5（不因环增分）；`A→B→C→B` 中 B 保持 hop1 分数。
- **上限与确定性**：`maxNodes=1` 只返回最高分；同分同跳按 `symId` 升序；`maxHops` 钳制到 3（4 跳链只到 hop3）；多 seed 质量归一化；重复调用 `deepEqual`。
- **集成对照（真实 StoreRoot + PG + ast-grep TS 解析）**：`src/users.ts` 中 `fetchUser -> normalizeUser -> parseUser`（calls 链），查询 `"load profile"` 与任何符号名都不精确相等、仅命中 `fetchUser` 的 snippet；`mechanisms=["keyword","graph"]`、`graphRanking="ego"` 返回 2 跳节点 `parseUser`（`sources` 含 `graph`、`via` 为 `calls` hop=2），`graphRanking="legacy"` 只返回 `fetchUser` 且无 graph 统计。
- **既有断言**：`src/test/code-memory.test.ts` 未改断言，`retryLoop` 1 跳 / `withRetry` 2 跳且 `via.calls hop=2` / `graph` 统计全部保持通过。

## 已验证与未验证边界

已验证（本地离线单测 + 小样本 fixture）：

- `rankEgoGraph` 纯函数行为（衰减、边权、环、上限、确定性排序、via 方向）；
- `codeRecall` 默认 ego 路径与 `legacy` 回切路径的集成对照；
- 既有 `code-memory` / `code-eval` 测试在默认 ego 下无回归。

未验证（明确不宣称）：

- 未运行需要外部 embedding provider 的在线评测，也未在真实大型仓库上跑参数扫描/调参；默认权重与 `decay=0.5` 是基于设计先验的取值，不宣称已提升线上 NDCG/recall 指标；
- 未修改数据库 schema 或 code-index 解析器；`code_edges` 按 repo 全量读取后交给纯函数，超大仓库的边表内存与延迟未做基准；
- MCP `memory_query` 未暴露 `graphRanking` 开关，线上请求固定走默认 ego。
