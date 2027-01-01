# 永忆（YongYi）

> **属于 [寻数·壹座 Base 线](https://www.finddatatech.cloud/products/base)** — 功能完备的智能体工作台——在网页、桌面与私有部署中组合、管理、迭代并分享你的 AI 工作。<!-- leak-check:allow 壹座 是公开姊妹站品牌（maintainer 96c71e9） -->
>
> [English](README.md) · [简体中文](README.zh-CN.md)

**面向 AI Agent 与 Multi-Agent 平台的长期记忆服务。**
Working memory for agentic platforms — durable, layered, self-distilling memory as a service.

永忆（YongYi，fd-memory 的产品品牌）是一个为**智能体 / 多智能体系统**设计的长期记忆基础设施：把「一个 agent 过去知道的一切」变成**每回合都可召回**的结构化知识，支撑跨平台部署与多 agent 协同。

> **永久免费**：永忆本体自托管免费，无计量面、无付费墙、无 license 检查机制；嵌入与蒸馏的模型成本由运营者自担（BYO 模型）。Free forever — self-host free, no metering, no paywall; bring your own model budget.

> **别和 `FindDataTechnology/finddata-memory` 搞混。** 那个是**我们自己的 agent 记忆账本**
> （Markdown 索引 + 事故取证记录，内部用），不是本产品的代码仓。名字像，内容无关。

## 为什么

Agentic 平台的共同问题：

- **会话边界 = 记忆断点**：换会话、隔天回来，先前的偏好、结论、未竟事项全部重推。
- **多 agent 协同失忆**：fleet 里 3 个成员轮换轮班，每轮还要重推背景；交接写了很少被认领。
- **检索质量波动**：向量检索被关键词限流、长交接淹没正文、慢 embed 悄悄降级。

FD-memory 把这些收敛到一个服务里，让记忆是**案件内层**（L0 observations → L1 handoffs+notes → L2 facts+experiences → L3 profiles），不是插件式敷在会话边上。

## 核心设计

### 四层记忆（L0–L3）

| 层    | 形态            | 价值                               |
|-----|---------------|----------------------------------|
| L0  | observations  | 原始事件流（tool 调用、会话事件）——蒸馏原料      |
| L1  | notes + handoffs | Agent/用户亲笔记、跨成员交接——**写后立即可召回** |
| L2  | facts + experiences | 蒸馏过的结构化知识——**长期、主检索**         |
| L3  | profiles      | 用户偏好画像（路线图）                     |

### 召回三维防护

1. **向量全库扫描**（解除「只对关键词召回的候选打分」的限流，语义独占命中可达）
2. **字段加权关键词**（title×3 / search_keys×2 / body×1）——慢 embed 时也稳
3. **双维 note 召回**（query 相关≤3 + 新近≤5）——写后约 2 分钟自动可召回

### 生产韧性

- **蒸馏产出侧去重**：主题更正自动接替旧结论，旧页文件保留但读面退役，不误导、不堆积
- **Embed 压力管理**：串行闸+单飞合并、代理冷却退避（2→4→8min）、近视冷启动观察窗
- **摘要预算纪律**：每条保留 1500 tokens，handoffs 通知段行级截断、L2/L1 行级 gist、标题帽与去重

### 服务与部署形态

- **单进程 Node**：零外部依赖（内置 SQLite + FTS5），`yongyi serve`
- **可插拔蒸馏器**：不启动 sidecar 也可以用全部读写面；装上后 L2 蒸馏自动分层
- **NPM 包**：`npm pack` 一件脱机交付（src + scripts + Docker + fixtures）；发布面定型 `@finddatatechnology/yongyi`（`yongyi --help`）

## 快速启动（约 2 分钟）

```bash
# 1. 依赖与构建（Node >= 22.5）
npm ci && npm run build

# 2. 本地启动（内置 SQLite+FTS，无外部依赖）
./dist/index.js serve --port 4000 &

# 3. 健康检查
curl http://127.0.0.1:4000/healthz
# → {"status":"ok","service":"fd-memory"}

# 4. CLI 发第一枚 bootstrap token
BOOT=$(./dist/index.js token mint --kind platform --namespace '*' --label bootstrap \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

# 5. 用它再发一枚人根 token
PERSON=$(curl -sX POST http://127.0.0.1:4000/admin/mint \
  -H "authorization: Bearer $BOOT" \
  -H "content-type: application/json" \
  -d '{"namespace":"u/demo"}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

# 6. 问记忆：/digest（人根 token 直接发，无需任何 rootKey）
curl "http://127.0.0.1:4000/digest?project=default&q=%E5%91%A8%E6%8A%A5" \
  -H "authorization: Bearer $PERSON" | python3 -m json.tool
```

`--` 提示：/admin/mint 里的 platform token 就能自举整个权限树（platform → person → deployment），无需任何外网环境变量。

## MCP 工具面（agent 侧）

装载 fd-memory 的标准 MCP agent（streamable-http）可调以下工具：

| 工具                               | 用途                             |
|------------------------------------|--------------------------------|
| `memory_write_page`                | 写一条 note（L1）            |
| `memory_handoff_begin`             | 开一条交接（把情境通知位下一位 agent） |
| `memory_handoff_list / accept / cancel` | 列/认领/取消交接             |
| `memory_query`                     | 全页型 FTS 搜索（note 与 L2 均可查）；带 `profile=<名>` 时按已声明的领域记忆剖面召回，并在 `profile_report` 里给出排除计数（「已按剖面 X 排除 N 条」）；带 `semantic: true` 时改写措辞也能召回（LLM 查询扩展 → 关键词并集 → LLM 重排），每条命中带回 `session_id` 归因；剖面声明了 `mechanisms`（us-mkf-memory-recipes / us-mkf-code-memory）时按声明的机制召回：种子面 `keyword`（缺省）/ `semantic`（扩展+重排，未配置返回 `semantic_unavailable`）/ `vector`（`page_vectors` 上的 embedding 余弦，未配置返回 `vector_unavailable`），修饰机制 `graph`（从已准入种子沿 `page_links` 扩 1–2 跳）与 `temporal`（按 `as_of` 读时点视图）；响应回写 `mechanism`（主种子面）与实际运行的 `applied_mechanisms`；声明 `subject: "code"` 的剖面（如 `code-repo`）改读索引好的代码符号图（`yongyi code-index <repoDir> --root <rootKey> [--embed]`，keyword∪vector 种子 → `code_edges` 1–2 跳调用/包含/导入图 → RRF → 可用 `repo` / `budget` 限定仓库与 token 预算的 repo-map 视图） |
| `memory_profile_declare` / `memory_profile_list` | 声明（逐字段校验，缺项即拒）/ 列出领域记忆剖面（`memory-profile/1`：保留期、召回关系、可见范围、对象 `subject`: pages\|code、机制 `mechanisms`: keyword\|semantic\|vector\|graph\|temporal）。自带领域配方：`docs/memory-recipes/` |
| `memory_recent`                    | 新近页列表                        |
| `memory_read_page` / `memory_overview` | 单页正文（超长按字节分页）/ 分区概览 |
| `memory_handoff_accept / cancel`   | 认领（带完整正文，逐字段自证截断）/ 取消 |

**读面都有上限，且截断会自证。** 每个工具声明自己的上限，被截断时回带 `truncated`
与总量（正文型还回 `next_offset`），不会把截断的返回显示成完整：

| 读面 | 上限 | 自证字段 |
|---|---|---|
| `memory_query` / `memory_recent` | 条数 `[1, 50]`，默认 20 | `total` / `truncated` |
| `memory_read_page` | 单次正文 32 KiB（默认与上限同值） | `truncated` / `total_bytes` / `next_offset` |
| `memory_handoff_list` | 20 条（可到 100），单行 summary 200 字 | `truncated` / `truncated_summaries` |
| `memory_handoff_accept` | summary 4 KiB、列表 20×500 字、文件 200 项 | `truncated_fields` |
| `memory_overview` | 25 个分区 × 每个 3 个标题 | `truncated` / `total_partitions` |
| `/memory/promotions` | 跨分区合计 100 条 | `total` / `truncated` / `total_partitions` |

全部可用环境变量覆盖（如 `FD_MEMORY_LIST_LIMIT_MAX`、`FD_MEMORY_HANDOFF_SUMMARY_CHARS`、
`FD_MEMORY_READ_BODY_MAX_BYTES`），默认值即上表。

**退役页只有一个判定。** 被更新的页通过 `supersedes` 取代的旧页不出现在任何读面
（检索、新近、正文、概览）；需要看历史时显式传 `include_superseded: true`。

## 接入（Integration）

一条命令把 harness 接上永忆：MCP 挂载、回合捕获（hook → `/observe`）、纪律注入、身份绑定一次完成。完整契约与 API 参考见 [`docs/harness-integration.md`](docs/harness-integration.md)。

### Claude Code

```bash
yongyi connect claude-code --url http://localhost:49375 --as you@example.com
```

接入后得到三样东西：

- **MCP 挂载** — streamable-http 方式挂载永忆 MCP 工具面（`memory_write_page` / `memory_query` / …）
- **hook 捕获** — 会话收尾与工具事件经 hook 转发到 `/observe`，落为 L0 observation：记忆捕获由平台担保，不依赖 agent 自觉
- **纪律区块** — CLAUDE.md 注入 `<!-- yongyi:begin --> … <!-- yongyi:end -->` 受管区块；区块外你的自有内容逐字不动，重复运行幂等（条目只存在一份）

断开：

```bash
yongyi disconnect claude-code
```

移除全部受管工件（挂载条目、hook 接线、纪律区块）；已写入的记忆仍在你的 u/ 根下，可召回、可在 Portal 管理——断开工具不删记忆。

### ZCode

```bash
yongyi connect zcode --url http://localhost:49375 --as you@example.com
```

与 claude-code 等价：MCP 挂载 + 捕获接线 + AGENTS.md 受管纪律区块，幂等语义相同；断开用 `yongyi disconnect zcode`。

### 其余 harness（2026-11-28 增补）

harness 的捕获面分三种形态，适配器按形态落地——**形状不同不能套同一个模板**：

| 形态 | harness | 怎么接 |
|---|---|---|
| **shell hook 型** | `workbuddy`、`gemini-cli`、`qwen`、`hermes`、`qoder` | 往客户端自己的配置文件写 `hooks` 条目，命令是 `yongyi hook <harness> <event>` |
| **进程内插件型** | `openclaw`、`opencode`、`pi` | 生成一个**薄桥模块**，由客户端插件机制加载，内部 spawn 同一条 `yongyi hook` |
| **运行后收割型** | `trae` | trae 没有 hook 面；读它跑完写的 `--trajectory-file`，事后交一次 |

```bash
yongyi connect workbuddy --url http://localhost:49375 --as you@example.com
yongyi connect gemini-cli --url http://localhost:49375 --as you@example.com
yongyi connect qwen     --url http://localhost:49375 --as you@example.com
yongyi connect hermes   --url http://localhost:49375 --as you@example.com
yongyi connect qoder    --url http://localhost:49375 --as you@example.com
yongyi connect openclaw --url http://localhost:49375 --as you@example.com
yongyi connect opencode --url http://localhost:49375 --as you@example.com
yongyi connect pi       --url http://localhost:49375 --as you@example.com
yongyi connect trae     --url http://localhost:49375 --as you@example.com
```

**三条所有桥接型共有的性质**（写在这里因为它们决定故障时的行为）：

- **fail-open** — 桥模块跑在客户端进程内。它失败、超时或 `yongyi` 不在 PATH 时，
  **只写 stderr，绝不让宿主的回合失败**。这一点是硬要求：桥坏不能拖垮客户端。
- **有界** — 子进程超时 10 秒，与各家 hook 自己声明的预算一致。
- **幂等** — 重跑 `connect` 不产生第二份；`disconnect` 只删自己创建的目录/条目，
  同目录下别的插件、用户自己的 hook 逐字保留。

**两处与"直觉"不同的行为**：

- **hermes 的 shell hook 有首用确认** —— 每个 `(事件, 命令)` 组合第一次触发时它会问一次。
  这是 hermes 的设计，不是接入失败；`connect` 的输出里会说明。
- **trae 的捕获是事后收割** —— 它没有 hook 面，所以 `connect trae` 写的是
  `~/.trae/yongyi-harvest.mjs`，等 `trae-cli run ... --trajectory-file <json>` 跑完后读那份轨迹。
  **它不是实时钩子**，别按实时钩子的预期去排障。

```bash
yongyi disconnect hermes   # 同理 qoder / workbuddy / gemini-cli / qwen / openclaw / opencode / pi / trae
```

### 任意 MCP 客户端

```bash
yongyi connect mcp --url http://localhost:49375
```

输出可直接粘贴进任意 MCP 客户端的 JSON 配置片段（服务 URL + 令牌引用方式），不写入任何特定工具的配置文件，也不内嵌明文平台令牌。

### Dify

```bash
yongyi connect dify --url http://localhost:49375 --as you@example.com
```

Dify 原生支持 HTTP transport 的 MCP 服务器，所以接入是配置而非适配：命令输出四段配方——① 添加 MCP 服务器的步骤（identifier 钉死 `yongyi`，改名会断掉已有引用）② 认证 header 指引（`Authorization: Bearer …`，令牌从 0600 凭据文件里取，配方正文不出现明文）③ 系统提示词纪律区块（整段粘贴到 Agent 应用）④ 验证清单（工具列表出现 `memory_write_page` / `memory_query` / `memory_recent` / `memory_handoff_begin` / `memory_handoff_list` 即通）。

诚实边界：Dify 没有回合 hook 面，**平台担保的自动捕获在那里不可达**——纪律提示词是 Dify 侧唯一的记忆写路径，记忆靠 agent 自觉写，不是平台担保。

```bash
yongyi disconnect dify
```

本命令给出 Dify UI 里的移除步骤并清理本侧凭据；记忆数据一页不动。

### Coze

```bash
yongyi connect coze --url http://localhost:49375 --as you@example.com
```

现状结论：**coze-studio 开源版没有 MCP client 能力**，平台侧无法把外部 MCP 服务器挂成工具，因此没有可执行的接入路径（跟踪 issue 见 [coze-dev/coze-studio#7](https://github.com/coze-dev/coze-studio/issues/7)、[#2079](https://github.com/coze-dev/coze-studio/issues/2079)、[#628](https://github.com/coze-dev/coze-studio/issues/628)）。这条命令输出的是侦察结论与备料：端点、身份根、person 令牌都先备好并落到 0600 凭据文件，等平台支持时直接用同一套 URL + 请求头，无需重新铸身份。它**不输出接入步骤，也不宣称已支持**。

### 框架（Python：LangChain / CrewAI / LlamaIndex）

用代码写的 agent 框架没有配置文件可改，但它们**有事件面**——所以捕获能在适配层担保：

```bash
pip install "yongyi-agent[langchain]"   # 或 [crewai] / [llamaindex]
```

```python
from yongyi_agent.langchain import callback_handler
handler = callback_handler()            # 令牌按 YONGYI_TOKEN → ~/.yongyi/credentials.json 解析
graph.invoke(inputs, config={"callbacks": [handler]})
```

工具调用与回合收尾自动上报到 `/observe`，不靠 agent 自觉写。核心包零第三方依赖（只用标准库），框架依赖走 extras；MCP 挂载配方（`langchain-mcp-adapters` / `llama-index-tools-mcp`）见 [python/README.md](python/README.md)。

三级捕获担保谱系：

| 级别 | 形态 | 保证 |
| --- | --- | --- |
| 平台担保 | 原生平台 | 平台每回合自动落 L0 |
| 适配层担保 | 框架 handler | 框架事件驱动自动上报 |
| agent 自觉 | UI 型平台（Dify） | 只有提示词纪律 |

### Portal（人面门户）

服务进程自带 `/portal`：浏览器打开、粘贴 person 令牌即登录，无需任何额外安装。

- **浏览 / 筛选**：按 scope / layer / tier / tag / 时间窗分页浏览你的记忆
- **纠错**：对任一记忆页发起更正，生成一条标注「更正」的 note；旧结论经蒸馏自动接替，原文保留可审计
- **晋升**：AI 提议的晋升候选要等你点头——接受才翻 tier（来源标记 human），忽略进冷却

### 换工具不换记忆

`--as` 绑定的是人根身份（`u/<id>`）：同一身份在多个 harness 接入，写入自动合流到同一 u/ 根。Claude Code 会话里记下的部署口径，在 ZCode 新会话的 digest 里直接可召回；跨来源的更正经蒸馏接替旧结论；每页带 harness 来源标注，Portal 可见。断开任何一个工具都不删记忆。合流只发生在同一 person 根内——deployment 根（d/<pack>/<member>）不参与，岗位私有分区不串门。

### 导入已有记忆（接入之前的历史）

接入永忆之前的会话不会自动进来。两个命令解决：**导入**把历史拉进永忆，**送达**把记忆摆到 harness 会读的位置。

```bash
# 1. 先看会导入什么（不写任何东西）
yongyi import claude-code --root <rootKey> --dry-run

# 2. 实际导入（分批、可中断、可重跑）
yongyi import claude-code --root <rootKey> --project default --batch 200 --pause 200

# 3. 把记忆送到 harness 启动时会读的文件
yongyi deliver --root <rootKey> --project default --file /path/to/CLAUDE.md
```

**导入不是全量搬运。** 实测本机 28 个 Claude Code 转录（4.8 万行 / 1 582 条会话回合）筛选后只保留 32 条——因为长期记忆要的是「配方与结论」，不是「说过的话」。筛掉的仍留在源里，调整规则可重跑。

| 规则 | 收什么 |
|---|---|
| `explicit-remember` | 用户显式要求记住的（记住/以后都/必须/always） |
| `conclusion` | 结论性语句（决定/结论/口径/约定） |
| `handoff` | 未竟事项与交接（待办/下一步/未完成） |
| `substantive-user-turn` | 用户提出的实质性问题（长度足够、非纯指令） |

只取**用户侧**：助手复述你的「记住」不算记忆，否则同一件事记两遍还归错因。harness 注入的信封（`<task-notification>`、slash command 回显、skill 正文）一律当噪声丢弃——它们不是你说的。

**送达写的是受管区块**（`<!-- yongyi:memory:begin -->` … `end`），区块外逐字不动，重复送达幂等，`--off` 断开后文件恢复原状且记忆保留。送达**不会**碰 harness 的会话存储——不改 Claude Code 的 JSONL 链，也不往 ZCode 的消息表插数据（那是一个 8.4 GB、30 并发写、`busy_timeout` 仅 25 ms 的库，往里加写入者只会拖垮它）。

**当前支持**：Claude Code、ZCode（提取 + 筛选 + 导入 + 送达）。Cursor / Codex 尚未实现。

ZCode 的提取走它自己的标记，不靠猜：

```bash
yongyi import zcode --root <rootKey> --db ~/.zcode/cli/db/db.sqlite --dry-run
```

| 关卡 | 依据 | 实测效果 |
|---|---|---|
| `part.type == 'text'` | ZCode 的 part 类型（另有 tool / reasoning / step-*） | 只取正文 |
| `part.synthetic != true` | **ZCode 自己打的注入标记** | 滤掉 91.4% 的 user 侧文本（token 计数、工具提醒、hook 上下文） |
| `message.role == 'user'` | 角色在 message、正文在 part | 排除助手推理 |
| 内置规则 | 同 Claude | 3 000 条候选 → 1 034 条 |

全库实测：852 千条消息、8.5 GB，顺序扫描约 46 秒；抽样 3 000 条产出 1 034 条记忆。

**已知局限**：

- harness 已清理的历史无法导入（源里没有就是没有）
- 工具调用的输入输出不入库（体量大、信噪比低）
- 只做单向导入，不把记忆写回 harness 的会话历史

### L0 真源与索引重建

平台侧捕获的回合事件（`/observe`、`/hook`）以 append-only JSONL 为真源（`<project>/observations/_log/<YYYY-MM>.jsonl`），SQLite 的 `observations` 表只是可重建的索引。

索引写失败时**真源仍然落盘**，捕获返回 `degraded` 而非失败——一条记录不该因为索引锁住就丢掉。索引丢了或换后端后用真源重建：

```bash
yongyi replay --root <rootKey>
```

### 长期耐久性（重启 / 索引全量重建 / 真源迁移）

页面在索引里的 `updated_at` 是页面自己的 `generated.at`（frontmatter），不是「谁索引它时的墙上时间」。因此 `reindexFromWiki` 全量重建后逐页时间戳与召回顺序完全相同——老记忆不会被刷成「刚刚」，蒸馏游标也不动。`src/durability.ts` 把这件事变成可验收的契约：

- `takeRecallSnapshot(root, queries)` + `diffRecallSnapshots(before, after)` — A1：服务重启 + 索引全量重建后，召回逐条一致（同序、同 sha256 内容指纹 `type, title, body`），差异为 0
- `migrateTruth(from, to)` → `memory-migration-report/1` — A2：把 wiki 真源迁入新存储并从零重建索引，逐页给出结论行（生成时间、主体、出处、内容指纹均不变）
- `verifyDurability(expected, target)` → `memory-durability-report/1` — A3：全量逐页比对（不抽样）；丢一页即红，并在报告里点名该页

## 配置（生产）

环境变量全部可选（默认懒启动、零蒸馏）。

| 变量                            | 默认                                  | 用途                                     |
|-------------------------------|-------------------------------------|----------------------------------------|
| `FD_MEMORY_DATA`              | `~/Library/Application Support/fd-memory` | 数据目录（markdown 真源 + derived SQLite）   |
| `FD_MEMORY_HOST`              | `127.0.0.1`                         | 绑定地址（容器用 0.0.0.0）                    |
| `FD_MEMORY_PORT`              | `49375`                             | 服务端口                                   |
| `FD_MEMORY_PEPPER`            | dev default                         | token 散列散列（生产必改）                   |
| `FD_MEMORY_DISTILLER_URL`     | *empty*                             | 设了就启用蒸馏端点（不蒸馏整个案子仍然自由）           |
| `FD_MEMORY_DISTILL_ENABLED`   | *empty*                             | 蒸馏要过的第二门（fill 值 `1` 才生效）         |
| `FD_MEMORY_DISTILL_DAILY_TOKENS` | `600000`                     | 每日蒸馏 token 限额（护栏，非对账）            |
| `FD_MEMORY_DISTILL_U`         | *(on)*                              | u/ 根蒸馏开关（0 时人根零蒸馏）             |
| `FD_MEMORY_EMBED_KEEPWARM`    | *(on)*                              | embed 保温器（0 关闭）                    |
| `FD_MEMORY_DIGEST_HANDOFF_MAX_AGE_H` | `48`                        | 摘要交接段新鲜门槛（小时后不再签名通知段）       |
| `FD_MEMORY_DIGEST_EMBED_DEADLINE_MS` | `3500`                    | embed 内管 deadline（超了直接降至关键词）    |
| `FD_MEMORY_SEMANTIC_URL` | *空* | Anthropic 兼容 `/v1/messages` 端点基址——与 KEY 同时配置后启用 `memory_query semantic=true`（改写措辞也能召回） |
| `FD_MEMORY_SEMANTIC_KEY` | *空* | 语义端点 API key；URL 与 KEY 缺一即返回 `semantic_unavailable` |
| `FD_MEMORY_SEMANTIC_MODEL` | `deepseek-flash` | 语义端点请求的模型 id |
| `FD_MEMORY_DISTILLER_URL` / `DISTILLER_SHARED_TOKEN` | *空* | `vector` 机制用的 embed 边车（`/embed`）；同时受既有 `FD_MEMORY_EMBED` 开关控制，未配置时返回 `vector_unavailable` |

常用起法：

```bash
# 最小只读服务
FD_MEMORY_DATA=/var/lib/fdmm FD_MEMORY_HOST=0.0.0.0 yongyi serve

# 完整（含蒸馏）
FD_MEMORY_DATA=/var/lib/fdmm FD_MEMORY_HOST=0.0.0.0 \
FD_MEMORY_DISTILLER_URL=http://fd-memory-distiller:8100 \
FD_MEMORY_DISTILL_ENABLED=1 \
yongyi serve

# Docker（仓库内现成 Dockerfile）
docker build -t fd-memory . && docker run -v fdmm-data:/data -p 49375:49375 fd-memory
```

## 结构与测试

```
src/
  digest.ts            # 渲染器（预算纪律、行级 gist、去副、标题帽、接续去重、superseded 过滤）
  distill-scheduler.ts # 蒸馏器（write-trigger + fallback 扫描 + echo dedup + 磁盘发现式扫描）
  http.ts              # 全部服务面（/digest /pages /admin /mcp /metrics /forget /digest）
  mcp.ts               # MCP 工具定义与权限
  auth.ts / store.ts / db.ts / okf.ts / sanitize.ts / metrics.ts / embed-gate.ts / keepwarm.ts
scripts/
  eval-continue.mjs    # 继续性评估 harness（评估一个场景集，出硬门）
distiller/             # Python sidecar（LLM/嵌入调用——可以装起来也可以不装）

测试：`npm test`，495 单测（全部内置、无网络、mock sidecar）。
评估套件跑：`node scripts/eval-continue.mjs`（21 合成场景，判定门：headroom win ≥70% + 全集非劣 ≥70% + note-depth delta ≥1 分）。
```

### 外部对照：LongMemEval 检索面

自建 bench 证明的是「不退化」，证明不了「与业界可比」。[LongMemEval](https://github.com/xiaowu0162/LongMemEval)
（ICLR 2025）是公开参照。本仓测它的两个面：**检索面**（本节）与论文口径的**端到端判答分**（下一节）。

```
node scripts/longmemeval-retrieval.mjs --dataset s --data-dir <放 json 的目录>
node scripts/longmemeval-retrieval.mjs --dataset oracle --data-dir <目录>   # 只当下限
node scripts/longmemeval-retrieval.mjs --empty-index                        # 负例对照
```

`--dataset` 选文件：`s`（约 115k token 的历史，论文的检索集）、`m`（每问约 500 会话）、
`oracle`（只保留证据会话——太容易，只当下限）。报告落在
`bench/longmemeval-{s,oracle}-report.json`，用 `--out` 可改写路径。

2026-12-19 实测 `longmemeval_s_cleaned.json`（trigram FTS、逐词 OR 查询、每题只在自己的
haystack 里检索）：

| 指标 | @5 | @10 |
|---|---|---|
| 会话级召回（官方口径） | 0.875 | 0.933 |
| 问题级任一命中 | 0.968 | 0.983 |
| MRR | 0.915 | |

`longmemeval_oracle.json`（只有答案会话）：会话级召回 0.987 @5、问题级 0.996——这个高分是
结构性的，oracle 文件的 haystack **就是**答案集，所以它只当下限，不当对照。

### LongMemEval 端到端判答分（官方口径）

`scripts/longmemeval-qa.mjs` 把整条链跑通——问题 → 每题自己的 haystack → 关键词检索（k=5）
→ 作答 → LLM 判答——提示词逐字取自 LongMemEval@9e0b455f：作答模板（`run_generation.py`
无 CoT 的 nl 历史格式，含 `Session Date` 段与 `Current Date`）和 `evaluate_qa.py`
`get_anscheck_prompt` 的逐题型判答模板（含弃答模板）。全部 500 题计入（30 道 `_abs` 弃答题
留在各自原题型里统计）。

```
node scripts/longmemeval-qa.mjs --dataset <longmemeval_s_cleaned.json> \
  --answer-model <模型> --judge-model <模型> --concurrency 6 \
  --out bench/longmemeval-s-qa-report.json [--stale-control]
```

报告钉住 `dataset_sha256`、`answer_model`、`judge_model`、`PROMPT_VERSION` /
`answer_prompt_version` / `judge_prompt_version`、`k`、逐题型分数与每题一行。
`--resume` 每 5 行写一次 `<out>.partial.json` 断点；`--stale-control` 跑 A2 对照：把生成的
错误答案伪装成被 supersede 的更早会话轮次（与证据会话同形，作答提示词与 clean 完全一致）。

2027-01-01 实测 `longmemeval_s_cleaned.json`（作答与判答模型均为 deepseek-v4.1-flash，
k=5，trigram 关键词检索，每题只在自身 haystack 内检索）：**判答准确率 342/500 = 0.684**，
0 条错误、0 条判词解析失败。

| 题型 | 准确率 |
|---|---|
| single-session-assistant | 54/56 = 0.964 |
| single-session-user | 66/70 = 0.943 |
| knowledge-update | 62/78 = 0.795 |
| temporal-reasoning | 76/133 = 0.571 |
| multi-session | 72/133 = 0.541 |
| single-session-preference | 12/30 = 0.400 |
| 弃答（`_abs`，已含在上面各题型内） | 25/30 = 0.833 |

读每题明细：答案所在会话进入前 5 条摘录的比例在 multi-session 是 97%、temporal-reasoning 90%、knowledge-update 96%，但在已命中的前提下准确率只有 0.56 / 0.63 / 0.81；preference 题相反（召回 57%，命中后 0.71）。也就是说计数和日期推算上卡住的是 k=5 的摘录窗口，不是检索。

`--stale-control` 对照把每题生成的错误答案伪装成更早的被 supersede 会话轮次、再判答同样 500 题：**0.020（10/500）**，clean 是 0.684，差 -0.664，333 题从对翻错、1 题相反。写得笃定的过期记忆会被照信。

判答模型与作答模型同族，不是论文用的 GPT-4o 裁判：口径可比，不是排行榜成绩。第一版
harness（没有会话日期、强制「不知道就答 I don't know」、一条通用 correct/incorrect 判词、
丢掉弃答题）在 470 题上只有 0.468——差的是口径，不是记忆。

这条 runner 现在防住三个都曾产出「看着合理的数」的坑：

- **把全部题目的会话倒进一个索引**：LongMemEval 是每题一份历史，混池问的是另一个更难的问题，
  真数据上召回会掉到噪声（实测 0.002）。
- **拿整个 haystack 当期望集**：那会让召回恒为 1.0。期望集是 `answer_session_ids`。
- 第三处在判定环本身：`haystack_*` 字段缺失时现在直接非零退出；早前它会写一份零召回报告并
  exit 0，于是「跑过基准」和「什么都没读到」长得一模一样。

## 文档

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — 部署教程（裸机/Docker/systemd/compose/K8s、反代路径封禁、备份升级、安全清单）
- [`docs/harness-integration.md`](docs/harness-integration.md) — Harness 接入指南（/observe API、connect 适配器、客户端 SDK、跨 harness 合流语义）
- [`docs/eval-continue.md`](docs/eval-continue.md) — 继续性评估 runbook（场景形状、门禁、当前成绩）
- [`docs/federation-recipe.md`](docs/federation-recipe.md) — 多 deployment 联邦与跨 deployment 记忆访问
- [`docs/spike-hook-wire.md`](docs/spike-hook-wire.md) — HTML 写入 hook 的开发思路（后续方向）

## 开源路线图

- [x] 代码结构清晰：~15.7k 行 TS，dep 唯一 `yaml`，node:sqlite/node:test 内置，本地一条命令跑起来
- [x] 内部硬编码为零（src/ 无内部 IP/秘密/内部项目名）
- [ ] 公开 CI 通到公开镜像仓库（ghcr.io / Docker Hub）
- [ ] L0-L2 公开开发文档（当前 docs 是生产 runbook，面向运维）
- [x] 公开 NPM 包（已发布 `@finddatatechnology/yongyi`，`yongyi --help`）

## License

MIT — use it, change it, deploy it, sell it. Attribution welcomed but not required.
