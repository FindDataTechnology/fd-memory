# 领域记忆配方（memory recipes）

一份领域记忆配方 = 一份 `memory-profile/1` 声明：保留期（`retention`）+ 召回关系（`recallRelations`）+ 可见范围（`visibility`）+ **召回机制（`mechanisms`）**。
配方是数据，不是代码分支：同一个内核（关键词索引、语义召回、剖面过滤器）由配方按领域挑机制，而不是每个领域各写一套召回。

## 机制原语（mechanism primitives）

机制注册表在 `src/memory-profile.ts` 的 `RECALL_MECHANISMS`，新增机制只改这一处。

| 机制 | 做什么 | 何时选它 | 依赖 |
|---|---|---|---|
| `keyword` | 走既有全文索引（`searchPages`） | 查询用词与记忆原文重合（法律条款、投研快照、工单编号） | 无（默认） |
| `semantic` | LLM 查询扩展（同义/上位/口语词）→ 关键词并集 → LLM 重排，每条命中带 `session_id` 归因 | 用户措辞与原文不重合（偏好、复盘、跨会话复述） | 服务端配置 `FD_MEMORY_SEMANTIC_URL` / `FD_MEMORY_SEMANTIC_KEY` |

`mechanisms` 写在剖面里，可以列多个；召回应用其中最强的一个（`semantic` 包含 `keyword` 面：它的候选同样来自关键词索引，只是外加扩展与重排）。
**不写 `mechanisms` 等价于只有 `keyword`**——剖面不会悄悄升级成语义召回；声明了 `semantic` 而服务端没配语义 LLM 时，`memory_query` 返回命名错误 `semantic_unavailable`，不静默降级。

## 仓库自带的配方样例

| 文件 | 领域 | 保留 | 机制 | 说明 |
|---|---|---|---|---|
| `content-preference.profile.json` | content | decay 120d / floor 0.15 | keyword + semantic | 内容口味：措辞改写大，偏好漂移慢 |
| `research-snapshot.profile.json` | research | window 30d | keyword | 投研时点快照与修订史 |
| `legal-dossier.profile.json` | legal | permanent | keyword | 法律判例/条款永久留存 |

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

## 后续可加的机制（不属于当前已实现范围）

`as_of` 时点读取（双时态）、关系图谱扩展、聚合/计数、衰减加权排序——每个新机制都要先登记到 `RECALL_MECHANISMS`、在剖面里可声明，并在它针对的题型上给出对照增益（例如 `bench/longmemeval-s-qa-report.json` 的 `single-session-preference` 子集）。

五个急需领域（金融 / 法律 / ERP / 编程代码 / 自媒体）的现状盘点、方案设计与机制原语缺口见 `domain-memory-solutions.md`（Tide change `memory-knowledge-fabric-m3`）。
