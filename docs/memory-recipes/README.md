# 领域记忆配方（memory recipes）

一份领域记忆配方 = 一份 `memory-profile/1` 声明：保留期（`retention`）+ 召回关系（`recallRelations`）+ 可见范围（`visibility`）+ **召回机制（`mechanisms`）**。
配方是数据，不是代码分支：同一个内核（关键词索引、语义召回、剖面过滤器）由配方按领域挑机制，而不是每个领域各写一套召回。

## 机制原语（mechanism primitives）

机制注册表在 `src/memory-profile.ts` 的 `RECALL_MECHANISMS`，新增机制只改这一处。

| 机制 | 做什么 | 何时选它 | 依赖 |
|---|---|---|---|
| `keyword` | 走既有全文索引（`searchPages`） | 查询用词与记忆原文重合（法律条款、投研快照、工单编号） | 无（默认） |
| `semantic` | LLM 查询扩展（同义/上位/口语词）→ 关键词并集 → LLM 重排，每条命中带 `session_id` 归因 | 用户措辞与原文不重合（偏好、复盘、跨会话复述） | 服务端配置 `FD_MEMORY_SEMANTIC_URL` / `FD_MEMORY_SEMANTIC_KEY` |
| `vector` | 经嵌入边车把查询变向量，对 `page_vectors` 全量余弦取 Top-N，再按剖面规则过滤 | 零字面重合的改写问句，且已有页面向量 | `FD_MEMORY_DISTILLER_URL` + `DISTILLER_SHARED_TOKEN`（且未设 `FD_MEMORY_EMBED=off`）；未配置返回命名错误 `vector_unavailable` |
| `graph`（修饰器） | 从已准入的种子页沿 `page_links`（共享实体边）扩 1–2 跳，邻居再过一遍剖面并计数 | 知识散在多页、由共享路径/变更名/工单号相连 | 无；与种子面叠加 |
| `temporal`（修饰器） | 让 `memory_query profile=` 采用 `as_of`：按写入时刻 + supersede 时刻读时点视图（keyword 种子面与图扩展都生效） | 要回答「当时怎么说的」、结论被修订过 | 无；不带 `as_of` 时等同当前视图 |

`mechanisms` 写在剖面里，可以列多个。**种子面**（`keyword` / `semantic` / `vector`）决定候选从哪来，响应的 `mechanism` 报主种子面（优先级 `semantic` > `vector` > `keyword`）；**修饰器**（`graph` / `temporal`）叠在种子面上，响应 `applied_mechanisms` 列出本次实际运行的机制。
**不写 `mechanisms` 等价于只有 `keyword`**——剖面不会悄悄升级成语义/向量召回；声明了 `semantic` 或 `vector` 而服务端没配对应依赖时，`memory_query` 返回命名错误 `semantic_unavailable` / `vector_unavailable`，不静默降级。

## 仓库自带的配方样例

| 文件 | 领域 | 保留 | 机制 | 说明 |
|---|---|---|---|---|
| `content-preference.profile.json` | content | decay 120d / floor 0.15 | keyword + semantic | 内容口味：措辞改写大，偏好漂移慢 |
| `research-snapshot.profile.json` | research | window 30d | keyword | 投研时点快照与修订史 |
| `legal-dossier.profile.json` | legal | permanent | keyword | 法律判例/条款永久留存 |
| `code-repo.profile.json` | code（`subject: "code"`） | decay 90d / floor 0.1 | keyword + vector + graph + temporal | 仓库符号图（`yongyi code-index` 派生）+ 代码向量 + 调用/引用图 + 知识页双时态 |

## 使用

```bash
# 校验配方文件（字段级错误直接列出，不写任何状态）
yongyi memory-profile validate docs/memory-recipes/content-preference.profile.json

# 声明（或替换）到某个 root；线上服务每次查询现读该文件，无需重启
yongyi memory-profile declare docs/memory-recipes/content-preference.profile.json --root <rootKey>
yongyi memory-profile list --root <rootKey>
```

MCP 面等价工具：`memory_profile_declare`（`profile` 可带 `mechanisms`）、`memory_profile_list`；检索时 `memory_query { q, profile: "<name>" }`，
响应里的 `mechanism` 是本次实际应用的机制，`profile_report.mechanisms` 是剖面启用的机制清单，`profile_report` 仍给出「已按剖面 X 排除 N 条」的计数。

给一条记忆归到某个领域：在页面 `metadata` 里写 `{ "domain": "...", "relation": "...", "audience": "..." }`（缺任一项都会被该剖面的规则排除并计数）。

### 代码记忆 `code-repo`（`subject: "code"`）

`code-repo.profile.json` 声明 `subject: "code"`，`memory_query profile=code-repo` 读的不是 wiki 页面而是仓库符号图：

```bash
# 索引/增量刷新一个仓库（TS/TSX/JS；按文件 sha256 增量，改动的文件重建符号与边）
yongyi code-index <repoDir> --root <rootKey> --repo <name> [--embed]
```

- 索引落三张表：`code_files`（路径/sha/语言/相对导入）、`code_symbols`（file/class/function/method/interface/type/enum，签名、片段、callee、refs）、`code_edges`（`defines`、`contains`、`imports`、`calls`、`references`）。结构性符号图是随 commit 刷新的派生快照，不进衰减。
- 带 `--embed` 时（或通过 MCP 服务配置 `FD_MEMORY_DISTILLER_URL`）把每个符号的 `name + signature + snippet` 嵌入并写入既有 `page_vectors`，键为 `code:<repo>@<sym_id>`。
- `memory_query { q, profile: "code-repo", repo?: <name>, budget?: 2000 }`：keyword（标识符/路径/签名/片段）∪ vector（余弦 ≥ 0.2 的种子）→ graph 沿 `code_edges` 扩 1–2 跳（callers/callees 分开计数）→ RRF 融合 → token 预算内输出 repo-map 视图（`ref`、`path`、`start_line/end_line`、`signature`、`snippet`、`sources`、`via`）。
- 剖面声明了 `vector` 而服务端没有嵌入边车（或 `FD_MEMORY_EMBED=off`）时返回 `vector_unavailable`，不静默降级；只想跑 keyword+graph 时另声明 `mechanisms: ["keyword","graph"]` 的 code 剖面（同步、不需要边车）。
- 知识页（decision/gotcha/convention）通过页面 `metadata.code_refs: ["<repo>/<sym_id>", ...]` 挂到符号：`graph` 开启时它们并入结果（`kind: "knowledge"`、`via.relation: "knowledge"`），仍走 `pages` 的 supersede/as_of 语义；code 剖面声明 `temporal` 时，带 `as_of` 的查询返回当时生效的旧结论（带 `superseded_by`）。
- 仍未做：代码检索消融评测（见 `domain-memory-solutions.md` 与 change `memory-knowledge-fabric-m3` 的 A3）；Python/Go 语法解析。

## 后续可加的机制（不属于当前已实现范围）

`vector`、`graph`（`page_links` 共享实体一跳/两跳）、`temporal`（`as_of`）已登记并接入 `memory_query profile=`（`src/profile-recall.ts`，测试 `src/test/memory-mechanisms.test.ts`）。
代码符号图索引（`src/code-index.ts`，ast-grep AST 抽 defines/contains/calls/references/imports）与 `code-repo` 召回（`src/code-recall.ts`，测试 `src/test/code-memory.test.ts`）已落地 A1。
仍属后续：代码知识页挂符号与消融评测（A2/A3）、聚合/计数、衰减加权排序——每个新原语都要先登记到 `RECALL_MECHANISMS`、在剖面里可声明，并在它针对的题型上给出对照增益（例如 `bench/longmemeval-s-qa-report.json` 的 `single-session-preference` 子集）。

五个急需领域（金融 / 法律 / ERP / 编程代码 / 自媒体）的现状盘点、方案设计与机制原语缺口见 `domain-memory-solutions.md`（Tide change `memory-knowledge-fabric-m3`）。
