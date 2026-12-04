# 永忆接入指南（Harness Integration）

面向把 AI harness（Claude Code、ZCode、任意 MCP 客户端、Dify 这类 UI 配置型 Agent 平台、LangChain/CrewAI/LlamaIndex 这类代码级框架、自研 runner/网关）接入永忆的集成者。读完这篇你应当清楚：接入的三件套契约是什么、`/observe` 的完整 API 语义、每个适配器写了什么与断开时还原什么、客户端 SDK 提供什么，以及「换工具不换记忆」是如何被契约保证的。

> 术语对齐：**u/** 人根 · **d/&lt;pack&gt;/&lt;member&gt;** 部署根 · **own/shared** 分区 · **L0–L3** 四层记忆 · **digest** 服务端渲染摘要块 · **蒸馏接替（supersede）** 旧结论退役、原文保留。
>
> 快速路径（只想用，不想读契约）：`yongyi connect claude-code --url http://localhost:49375 --as you@example.com`，然后看本文第 6 节。

---

## 1. 接入契约总览：三件套

任何 harness 的接入都由三件事构成：**身份绑定**、**digest 槽**、**L0 捕获**。适配器（`yongyi connect`）替你把三件事一次配好；自研 runner 直接按本章语义实现。

### 1.1 身份绑定（identity）

- **person 令牌 → u/ 根。** `connect --as <id>` 把 harness 绑定到一个人根 `u/<id>` 并铸出（或复用）person 令牌。同一 `--as` 身份跨 harness 复用同一根——这是跨 harness 合流的前提（见第 5 节）。
- **deployment 令牌 → d/ 根。** 平台侧、舰队/岗位场景用 deployment 令牌，写入按既有 own/shared 分区规则落 `d/<pack>/<member>`。deployment 根与任何 person 根互不互通。
- **凭据纪律。** 令牌权威与永忆既有 token 树一致（platform / person / deployment）。connect 产出的配置只含令牌引用，不内嵌明文平台级令牌；凭据永不进受管区块或粘贴片段。

### 1.2 digest 槽（召回注入）

永忆的服务端渲染 digest 块是召回进入 prompt 的唯一面——原始召回结果从不直接进会话文件。digest 槽有两种实现形态，接入时至少具备其一：

- **agent 拉取**：纪律区块（受管注入，见第 3 节）指引 agent 在回合开始时经 MCP 工具取 digest / 查询记忆。这是 claude-code / zcode 适配的默认形态。
- **宿主注入**：集成方在 prompt 模板里留一个槽位，由 SDK 注入阶梯（`ladder`）把 digest 块写进去——digest 面优先，失败降级标题列表，再降级缺席；任一步失败都以缺席告终，绝不向宿主回合抛错（见第 4 节）。

### 1.3 L0 捕获（/observe）

- harness 的**平台侧**（hooks、网关、runner）把回合事件 POST 到 `/observe`，落为 L0 observation——「记得住」由平台担保，不依赖 agent 自觉。
- agent **自觉**写 note / 交接（经 MCP 工具或 SDK）降级为可选的 L1 观点层：有则更准，无则捕获照常进行。

---

## 2. `/observe` API 参考

L0 平台担保捕获面：任何 harness 的平台侧无需 agent 配合即可写入回合事件。

### 2.1 请求

```
POST /observe
Authorization: Bearer <person 令牌 | deployment 令牌>
Content-Type: application/json
```

| 字段 | 必填 | 说明 |
|------|------|------|
| `type` | 是 | **封闭集**：`turn_outcome`（回合结局）/ `tool_call`（工具调用）/ `health_flip`（健康状态翻转）。未知类型被拒，不落任何页 |
| `idempotency_key` | 是 | 调用方生成的幂等键；同键重放返回首次结果，不新增行 |
| `title` | 是 | 事件标题 |
| `body` | 是 | 事件正文；超过 32KB 上限被截断落盘，页内带截断标注 |
| `subject` | 否 | 主体标识（member/agent） |
| `ts` | 否 | ISO8601 时间戳；缺省取服务端时钟 |
| `harness` | 否 | 来源标注（harness 名）；作为 metadata 一等字段透传，Portal 列表与 digest 证据可读（见第 5 节） |
| `metadata` | 否 | 自由 metadata 对象 |

### 2.2 应答与错误语义

| 情形 | 语义 |
|------|------|
| 成功 | 2xx（202 语义），携带页标识与可选 `truncated` 指示；事件以 observation 类型落在调用方命名空间内，digest 可召回 |
| 未知事件类型 | 4xx 明确错误码，不落任何页 |
| 令牌缺失 / 权限不足 | 4xx，**绝不静默改落他处** |
| 幂等重放 | 2xx：返回首次结果（或等价应答），不新增行、不报错 |
| 正文超限 | 按截断纪律落盘（页内标注截断），请求 2xx 并携带截断指示 |
| 速率超限 | 限流应答并携带重试提示；`/digest`、`/pages`、`/mcp` 等既有读写面不受影响 |

### 2.3 归属与护栏

- **命名空间归属**：person 令牌写入落其 u/ 根；deployment 令牌按 own/shared 分区规则落 d/ 根（岗位私有事件落 own 分区，仅该 deployment 视野可见）。
- **幂等**：服务端按 `(namespace, idempotency_key)` 查重——网络重试导致的重复投递只产生一页。
- **护栏**：逐令牌速率护栏 + 正文 32KB 截断帽，护栏只作用于 observe 自身。

### 2.4 调用方纪律：失败即丢，永不阻塞回合

observe 的失败语义面向调用方降级：明确错误码、有界响应时间。hooks / 网关 / SDK 拿到 5xx 或超时**一律按丢弃处理**——不重试、不排队、不阻塞 harness 回合，无重试风暴。服务端同样保证 observe 队列积压不会延迟 `/digest`、`/pages`、`/mcp`。把 observe 当作「尽力而为的捕获面」来调用，是集成契约的一部分。

---

## 2.5 三种捕获形态（读这一节再挑客户端）

不是每个客户端都能跑实时钩子。形态决定了「捕获怎么发生」和「排障该往哪看」：

| 形态 | harness | 机制 |
|---|---|---|
| **shell hook** | claude-code、zcode、workbuddy、gemini-cli、qwen、hermes、qoder | 客户端自己的 hook 配置里写命令，事件实时转发 |
| **进程内插件** | openclaw、opencode、pi | 生成薄桥模块，客户端加载它，内部 spawn 同一条 hook 命令 |
| **运行后收割** | trae | 无钩子面；读 `--trajectory-file` 的产物，事后交一次 |

进程内插件型的桥 MUST 满足三条（写在这里因为它们决定故障时的行为）：
**fail-open**（失败/超时只写 stderr，绝不让宿主回合失败）、**有界**（子进程 ≤10 秒）、
**幂等**（重跑覆盖自己的受管文件，disconnect 只删自己那份）。

## 2.6 Windows 专有四个坑

这四条在 macOS 上一个都不复现，所以第一次踩到要花掉一天。如果捕获在笔记本上正常、Windows 上不行，按序查：

1. **`HOME` 不生效** —— Node 读 `USERPROFILE`。只设 HOME 的工具会把内容写进**真实用户目录**，而你以为写进了临时目录。
2. **`spawnSync` 不能直接执行 `.cmd`** —— 需要 `shell: true`。没有它调用静默返回空，读起来像「命令什么都没输出」。
3. **开了 `shell: true` 之后命令行是拼接的** —— 任何带空格的路径都要加引号，**包括命令本身**
   （`C:\Program Files\nodejs\node.exe` 会在空格处被切开）。
4. **ESM 的 `import()` 不吃裸 Windows 路径** —— 要先转成 `file://` URL。

## 3. connect：每适配器一节

`yongyi connect <harness> --url <service> --as <id>` 一条命令生成目标 harness 的全部接入工件：MCP 挂载、捕获接线、纪律注入、身份绑定。执行结果会列出写了哪些文件、绑定了哪个身份根。全部写操作先查受管标记再合并，**幂等重跑**：连续运行两次，条目与区块只存在一份。

### 3.1 claude-code

```bash
yongyi connect claude-code --url http://localhost:49375 --as you@example.com
```

写入三类受管工件：

1. **MCP 服务器条目**（streamable-http）——挂载永忆 MCP 工具面；
2. **hook 接线**——会话收尾与工具事件注册到 `yongyi hook claude-code <event>` 命令，转发器读事件、映射为 `{type: turn_outcome | tool_call, …}` POST `/observe`，失败即丢、不阻塞回合；
3. **CLAUDE.md 受管纪律区块**——以 `<!-- yongyi:begin --> … <!-- yongyi:end -->` 包裹；更新只替换区块内字节，**区块外的用户自有内容逐字保留**。

断开：

```bash
yongyi disconnect claude-code
```

还原语义：移除 connect 写入的全部受管工件（挂载条目、hook 接线、受管区块整体），用户自有内容不动，**记忆数据一页不删**。

### 3.2 zcode

```bash
yongyi connect zcode --url http://localhost:49375 --as you@example.com
```

与 claude-code 等价的能力：MCP 挂载、捕获接线、**AGENTS.md 受管纪律区块**；幂等语义、受管区块纪律、断开还原与 claude-code 相同（`yongyi disconnect zcode`）。

### 3.2a gemini-cli / qwen（同族）

```bash
yongyi connect gemini-cli --url http://localhost:49375 --as you@example.com
yongyi connect qwen       --url http://localhost:49375 --as you@example.com
```

这一族把 MCP 条目写在 `~/.<name>/settings.json` 的 `mcpServers` 下，形状是 `{ httpUrl, headers }`
（注意是 `httpUrl` 不是 `url`）；hook 是 `hooks.<Event>` 数组，与 claude-code 同构，注入信封也同构
（`hookSpecificOutput.additionalContext`）。

**各自的坑**：gemini-cli 的 `security.auth.selectedType` 必须是 `gemini-api-key`，否则无头运行直接退出 41；
qwen 0.28+ 把 MCP 卡在 `Pending approval`，要先 `qwen mcp approve <name>` 才能让 agent 看到工具。

### 3.2b workbuddy

```bash
yongyi connect workbuddy --url http://localhost:49375 --as you@example.com
```

MCP 写在 `~/.workbuddy/mcp.json`（项目级 `<dir>/.workbuddy/mcp.json`），形状 `{ type: "http", url, headers }`。

**注意**：这个客户端的 hook **不在用户级 `settings.json` 里** —— 它只从**插件**里跑 hook。
所以 connect 写 MCP 与纪律区块（`CODEBUDDY.md`），但捕获要靠装了携带 hooks 的功能集。
两条路径任一条成立即可；同时存在时靠幂等键去重，不会同一次事件落两页。

### 3.2c hermes

```bash
yongyi connect hermes --url http://localhost:49375 --as you@example.com
```

hermes 把**所有配置放在一个 YAML 文件** `~/.hermes/config.yaml`：

- MCP：`mcp_servers.<name>.{url, headers}`
- hook：顶层 `hooks:` 是**列表**，每项 `{event, command, timeout}`，事件是 `pre_llm_call` / `post_tool_call`
- 注入信封：shell hook 在 **stdout** 输出 JSON，`pre_llm_call` 的形状是 `{"context": "..."}`

**两个必须知道的点**：

1. **首用确认** —— hermes 对每个 `(事件, 命令)` 组合第一次触发时会问一次。这是它的设计，不是接入失败。
2. **`on_session_start` 不能接注入** —— 官方文档写明它的返回值**被忽略**。接上去既注入无效、又对同一会话
   重复捕获，所以只接 `pre_llm_call`（每轮都触发，含第一轮，注入与首轮捕获一条覆盖）。

### 3.2d qoder

```bash
yongyi connect qoder --url http://localhost:49375 --as you@example.com
```

写入 `~/.qoder/settings.json`，形状与 claude-code **完全同构**（`mcpServers` + `hooks.<Event>[]`）——
qoder 自己的 `qodercli hooks migrate` 就是从 Claude Code 导入 hooks 的，所以契约一致。

**账号**：不需要交互登录。PAT 路径是 `QODER_PERSONAL_ACCESS_TOKEN`（在
`qoder.com/account/integrations` 生成），官方注明适用于 CI/CD 与 headless 自动化。

### 3.2e openclaw（进程内插件）

```bash
yongyi connect openclaw --url http://localhost:49375 --as you@example.com
```

openclaw **没有 shell hook 面**：它的内部钩子是跑在网关进程里的 JS 模块，从
`~/.openclaw/hooks/<name>/` 发现（`HOOK.md` 描述 + 默认导出的 handler）。所以适配器写的是一个**薄桥**：

```
~/.openclaw/hooks/yongyi-bridge/HOOK.md      # 订阅 message:received / session:patch
~/.openclaw/hooks/yongyi-bridge/handler.js   # spawn 同一条 `yongyi hook openclaw <event>`
```

**桥 MUST fail-open**：它跑在网关进程内，抛错或卡住会连累其他所有 hook。失败只写 stderr，回合照常继续；
子进程超时 10 秒。MCP 条目在 `~/.openclaw/openclaw.json` 的**顶层 `mcp.servers`**——
写进 `nodeHost.mcp.servers` 只喂 Gateway，`agent exec` 看不到。

### 3.2f opencode（进程内插件，按路径登记）

```bash
yongyi connect opencode --url http://localhost:49375 --as you@example.com
```

opencode 的插件 API 也是进程内 JS，但与 openclaw 不同：**按路径登记**在 `opencode.json` 的 `plugin`
数组里，不是从目录自动发现。适配器写 `~/.config/opencode/plugins/yongyi-bridge.js` 并把路径追加进该数组。

桥注册两个钩子：`ctx.session.hook("prompt")`（每轮的 prompt）与 `ctx.tool.hook("execute.after")`。
MCP 条目在 `opencode.json` 的 `mcp.<name>`，形状 `{ type: "remote", url, headers, enabled: true }`。

**坑**：`opencode run` 在部分机器上会崩（`EUNKNOWN: read` / 超时），排障时改走 server API
（`opencode serve` → `POST /session` → `POST /session/<id>/message`）。隔离测试时
`XDG_CONFIG_HOME` 与 `XDG_DATA_HOME` 要一起指进临时目录，只隔离前者会在会话库撞外键。

### 3.2g pi（进程内插件，扩展目录）

```bash
yongyi connect pi --url http://localhost:49375 --as you@example.com
```

pi 有 `pi.on(session_start | tool_call | message_end)` 的扩展面，扩展放在
`<PI_CODING_AGENT_DIR>/extensions/`（默认 `~/.pi/agent/extensions/`）。

MCP 条目是**扁平**的 `~/.pi/agent/mcp.json`：`<name> -> {url, headers}`，没有外层容器。

**坑**：`pi --print` 是 headless，但**必须**配 `--model <provider>/<id>`，否则默认走它内置的 anthropic
模型 → 403；`models.json` 里的 provider 要 `api: "openai-completions"`。

### 3.2h trae（运行后收割 —— 不是实时钩子）

```bash
yongyi connect trae --url http://localhost:49375 --as you@example.com
```

**trae 没有任何 hook 面**。它唯一的机器可读产物是 `trae-cli run --trajectory-file <json>` 在运行**结束后**
写出的一份轨迹（含每步的 `tool_calls` 与 `tool_results`）。

所以 trae 的捕获是**事后收割**：适配器写 `~/.trae/yongyi-harvest.mjs`，读跑完的轨迹，把 task 与步数/工具摘要
交给共享的 `yongyi hook trae stop`。

**必须说清的性质**：这不是实时钩子，也**没有回合中途的召回**。按实时钩子的预期去排障会一直找不到问题。

**trae 的 MCP 也没有 HTTP 传输**（`http_url` 直接抛 `NotImplementedError`），所以 MCP 条目是 supergateway
的 stdio 桥：`command: npx`、`args: [-y, supergateway, --streamableHttp <url> --oauth2Bearer <key>]`，
且 server 名必须进 `allow_mcp_servers`，否则即使配了也不启用。

**trae 配置的坑**：`trae_config.yaml` 的 `models` 段必须写全 `temperature` / `top_p` / `top_k` /
`max_retries` / `parallel_tool_calls`，缺一个直接 `TypeError` 崩掉。

### 3.3 mcp（通用）

```bash
yongyi connect mcp --url http://localhost:49375
```

输出可直接粘贴进任意 MCP 客户端的 JSON 配置片段（服务 URL + 令牌引用方式）。不写入任何特定工具的配置文件，片段中**不内嵌明文平台令牌**。

### 3.4 dify

```bash
yongyi connect dify --url http://localhost:49375 --as you@example.com
```

Dify 是 UI 配置型平台，没有可合并的配置文件，所以这个适配器是**配方生成器**：不写任何平台配置，输出四段终端指引。

| 段 | 内容 | 依据 |
| --- | --- | --- |
| ① 添加服务器 | Integrations（工具）→ Tools → 添加 MCP 服务器；transport 选 HTTP；URL 填 `…/mcp` | Dify 只支持 HTTP transport 的 MCP 服务器，永忆的 streamable-http 端点原生匹配 |
| ② 认证 header | `Authorization: Bearer <person 令牌>`，每请求携带；令牌用命令从 `$YONGYI_HOME/env` 取，配方正文不落明文 | 静态 header 足够（person 令牌是长期凭据）；动态 OAuth 注册留待后续 |
| ③ 纪律区块 | 整段粘贴到 Agent 应用的系统提示词 | Dify 无回合 hook 面，纪律是此处唯一的记忆写路径 |
| ④ 验证清单 | 工具列表出现五个工具即通：`memory_write_page` / `memory_query` / `memory_recent` / `memory_handoff_begin` / `memory_handoff_list` | 与 MCP 工具面同源核对（`src/mcp.ts`），清单漂移会让测试失败 |

`identifier` 固定为 `yongyi`：Dify 应用按 identifier 引用服务器，改名会断掉所有已有引用，因此配方把它钉死而非留作可选项。

**诚实边界**：Dify 侧的记忆是 agent 自觉写，不是平台担保——`/observe` 的 L0 自动捕获需要回合/工具事件面，Dify 没有，配方与本节都不假装有。幂等：同参数重跑输出一致，并复用同一 person 根。

断开：

```bash
yongyi disconnect dify
```

CLI 代不了 UI 操作，所以输出的是移除步骤（找到 identifier 为 `yongyi` 的服务器并移除、重选工具、删掉提示词里的纪律段落）；本侧只清我们自己的备料——凭据文件里的 dify 绑定与导出的令牌变量。身份根与全部记忆页不动。

### 3.5 coze

```bash
yongyi connect coze --url http://localhost:49375 --as you@example.com
```

**当前不支持，且不说成支持**。勘定（2026-11-07）：coze-studio 开源版没有 MCP client 能力，平台侧无法把外部 MCP 服务器挂成工具；商业版（coze.cn）的 MCP 文档页为 JS 渲染，无法无头勘定，需有账号时实机验证。跟踪：[#7](https://github.com/coze-dev/coze-studio/issues/7)、[#2079](https://github.com/coze-dev/coze-studio/issues/2079)、[#628](https://github.com/coze-dev/coze-studio/issues/628)。

命令输出的是侦察结论 + 备料：端点、身份根、person 令牌（落 0600 凭据文件，`YONGYI_TOKEN_COZE`）。**不含任何接入步骤**——平台支持那天，同一套 URL + `Authorization: Bearer` 即可用，身份不必重铸。勘定日期随 CLI 版本更新，过期可见。

```bash
yongyi disconnect coze
```

coze 没有写入任何平台配置，所以断开只清本侧备料。

### 3.6 框架（Python：LangChain / CrewAI / LlamaIndex）

前三节都是「有配置文件」或「UI 配置」的宿主。代码级框架两样都没有，但它们**有事件面**——所以接入不再依赖 agent 自觉，捕获在适配层担保。三级谱系：

| 级别 | 形态 | 记忆写入的保证 |
| --- | --- | --- |
| 平台担保 | 原生平台 | 平台在每个回合收尾自动落 L0，不依赖 agent |
| 适配层担保 | 框架 handler（本节） | 框架每次工具调用/回合结束都回调，适配层自动上报 |
| agent 自觉 | UI 型平台（Dify，§3.4） | 只有提示词纪律，agent 不写就没有 |

```bash
pip install "yongyi-agent[langchain]"   # 或 [crewai] / [llamaindex]
```

包已发布到 PyPI（0.1.1，2026-11-08）；本仓 `fd-memory/python/` 是它的真源。0.1.0 的 LlamaIndex 段是错的（把 instrumentation 当现役路径），请用 0.1.1 及以上。

**身份**：适配层只消费凭据，不铸造、不改写——令牌按 `YONGYI_TOKEN`（旧名 `FD_MEMORY_TOKEN`）→ `~/.yongyi/credentials.json`（由 `yongyi connect` 写出，须 0600）解析。

**映射表**（三个框架同一套语义）：

| 框架 | 触发点 | 事件 |
| --- | --- | --- |
| LangChain | `on_tool_end` | `tool_call` |
| LangChain | `on_agent_finish`；无 agent 时顶层 `on_chain_end` | `turn_outcome` |
| CrewAI | `ToolUsageFinishedEvent` | `tool_call`（`failure` 非空 → `metadata.outcome`） |
| CrewAI | `CrewKickoffCompletedEvent` / `CrewKickoffFailedEvent` | `turn_outcome`（`total_tokens` / `crew_name` 进 metadata） |
| LlamaIndex | `instrument_tools()`（调用点包装） | `tool_call` |
| LlamaIndex | `instrument_agent()`（调用点包装） | `turn_outcome`（真答案） |
| LlamaIndex | `QueryEndEvent`（instrumentation） | `turn_outcome`（query engine） |

LlamaIndex 那三行是**真跑改的，改过三次**。第一版按上游 main 的 schema 写 `CBEventType.TOOL`——released 的 0.14.25 连这个枚举成员都没有（`tool` 只在 main 分支），core 也不派发，捕获率为零。改用 instrumentation 后以为有现役 `AgentToolCallEvent`，**再跑一次真 agent 回合才发现它同样有类定义、全包无一处实例化**：工具确实执行了，事件流里只有 `LLMChat*` 与 `Workflow*`，`LLMChatEndEvent.response.message.tool_calls` 也是空的。退回 `WorkflowRunOutputEvent` 记回合，**又一次真跑发现它的 `output` 是 `summarize_event(max_length=200)` 截出来的 repr**——推理模型先吐 `ThinkingBlock`，200 字截完答案不在里面，只有思考前缀。

所以工具级与 agent 回合级都改在**调用点**：`instrument_tools()` 包工具、`instrument_agent()` 拦 `agent.run()` 的 await 取 `AgentOutput.response`，两者都不依赖框架事件面（那才是唯一不随小版本漂移的接法）。回合级 instrumentation 只保留 query engine 的 `QueryEndEvent`（实测真会发）。`event_handler()` 默认不落 agent 回合摘要（`agent_turn_summary=True` 可开）——两条都开会给同一次回合落两条 `turn_outcome`（实测 2 条）。旧回调面（`on_event_end` 收 `tool` / `function_call` / `agent_step`）作为低版本兼容保留，映射语义相同。

接线：

```python
# LangChain
from yongyi_agent.langchain import callback_handler
graph.invoke(inputs, config={"callbacks": [callback_handler()]})

# CrewAI —— 监听器必须实例化才注册，丢掉返回值会静默失去捕获
from yongyi_agent.crewai import event_listener, uninstall
listener = event_listener()
# uninstall(listener)   # 停止捕获，已写下的记忆不动

# LlamaIndex（0.14+）—— 调用点包装（工具/回合）+ instrumentation（query engine）
from yongyi_agent.llamaindex import event_handler, instrument_agent, instrument_tools
handler = event_handler()                        # query engine 收尾；uninstall(handler) 摘除
agent = instrument_agent(FunctionAgent(
    tools=instrument_tools([my_tool]),           # 工具调用捕获
    llm=...,
))
answer = await agent.run(user_msg="...")         # 调用方式不变（代理转发 stream_events 等）
# 只想要「回合发生过」、不包 agent 时才开 event_handler(agent_turn_summary=True)

# LlamaIndex（旧版本兼容面）
from llama_index.core.callbacks import CallbackManager
from yongyi_agent.llamaindex import callback_handler
Settings.callback_manager = CallbackManager([callback_handler()])
```

**MCP 挂载配方**（工具面本身仍走 MCP；令牌只给引用）：

```python
# langchain-mcp-adapters
client = MultiServerMCPClient({"fd-memory": {
    "url": "http://127.0.0.1:49375/mcp",
    "transport": "http",
    "headers": {"Authorization": "Bearer ${YONGYI_TOKEN}"},
}})
tools = await client.get_tools()

# llama-index-tools-mcp
client = BasicMCPClient("http://127.0.0.1:49375/mcp")
tools = await McpToolSpec(client=client).to_tool_list_async()
```

CrewAI 的 MCP 集成随版本演进，挂载形态以所装版本为准（要的只是 HTTP transport MCP 客户端 + 自定义 `Authorization` 头）——本节不假装它有一个我们没验证过的固定 API。

**设计底线**（与前面的 harness 适配器同一条）：框架回调体整段包在 try/except 里，任何异常不外泄；投递失败/超时/4xx 全部吞掉、不重试；默认守护线程异步投递，绝不阻塞回合；封闭集之外的事件类型与空标题在构造期就抛错。纪律文本 `yongyi_agent.DISCIPLINE` 与 TypeScript 侧逐字节一致（同一 golden 两侧钉住）。

**已知边界**：LangChain 的 `on_chain_end` 每层 runnable 都触发，适配层只认顶层（`parent_run_id is None`）——不过滤会让一次 agent 运行落十几条 `turn_outcome`。LangChain 的回调管理器还会对**每个**事件调 handler 上的同名方法（真跑 1.7.6 实测：缺方法会被记成 callback 错误打进宿主日志），所以适配层把用不到的入口全部实现成空操作——不是凑数，是消除日志噪声。CrewAI 的 `emit()` 把同步 handler 提交到线程池并返回 Future（不阻塞），所以回调体永远不在调用方线程上；适配层本就 fire-and-forget，不受影响，但自己写测试要等 `future.result()`。LlamaIndex 的 `QueryEndEvent` 未必出现在所有编排里（纯工具编排没有查询收尾），映射层不做「一定会有几次」的假设；agent 路径的**工具调用与回合正文在发布版都没有可用事件**，所以两处都走调用点包装——代价是必须把包装后的工具列表交给 agent、把 agent 交给 `instrument_agent()`，忘了包就少一条观测（不会弄破宿主）。

---

## 4. 客户端 SDK（`@finddatatechnology/yongyi-client`）

独立 npm 包，把经过生产验证的集成通用件交给任何 harness 集成者。**零运行时依赖**：SDK 只依赖永忆内核的 HTTP 面（fetch），与服务端是网络契约而非代码契约，可与服务端版本独立演进；HTTP 客户端经 `fetchImpl` 注入可替换——便于单测打桩、代理环境与自签名场景。

| 模块 | 职责 | 契约要点 |
|------|------|----------|
| `ladder` | 注入阶梯 | digest 面 → 标题列表 → 缺席；超时有界；任一失败以缺席告终，绝不向宿主回合抛错 |
| `discipline` | 纪律文本单源 | 双语单一来源；消费方经编程接口取文本，不手抄副本；更新随 SDK 版本发布 |
| `facts` | 舰队五类事实捕获 | 封闭五类：`turn`、`health` 落 own 分区；`decision-opened`、`decision-resolved`、`swap` 落 shared 分区；带进程内有界幂等去重窗；未知类型计失败，不误落分区 |
| `tokens` | 令牌铸造与缓存 | 经平台令牌铸 person（u/）与 deployment（d/&lt;pack&gt;/&lt;member&gt;）令牌；磁盘缓存 0600、重启稳定、同身份只铸一次；铸造失败抛给调用方计数处理，绝不静默假装成功 |
| `observe` | /observe 客户端 | 幂等键生成、失败即丢（与 2.4 纪律一致） |

---

## 5. 跨 harness 合流语义

「记忆跟着用户走，不跟着工具走」——同一 person 根被多个 harness 绑定时：

- **写读并集**：同一 u/ 根的读面（digest、查询、Portal）呈现全部 harness 写入的并集；任何 harness 写入的记忆对其它 harness 立即可召回。
- **蒸馏接替跨源**：蒸馏消费同根并集；harness A 写入的事实可被 harness B（或 Portal）发起的更正 note 接替，接替语义不因来源不同而变化——旧结论读面退役，原文保留可审计。
- **来源可观测**：跨 harness 写入的页携带 `harness` 来源标识，Portal 列表与 digest 证据以用户可读的来源徽标呈现。
- **隔离边界不被稀释**：合流只发生在同一 person 根内。deployment 根（d/）与其它 person 根不因跨 harness 能力而互通；无显式授权不得跨根读写。
- **断开不弃忆**：页归属人根而非工具。卸载、断开或停用任一 harness，其历史写入照常可召回、可蒸馏、可在 Portal 管理。

---

## 6. 记忆入口（Memory Feed）

记忆入口是一个**可命名、可撤销、有使用证据的窄读视野**。它把「源 root + 切片 + 一把 feed key + 使用证据」打包成一个持久对象，供外部集成方（壹座成员注入、谦面 pack、自研 runner、Dify 等）以**零改造**方式接入：只需把凭证从 person 令牌换成 feed key，URL 与调用形态完全不变。<!-- leak-check:allow 壹座 是公开姊妹站品牌（maintainer 96c71e9） -->

### 6.1 核心契约

| 维度 | 规则 |
|------|------|
| **身份** | feed key 是一种令牌族（`kind: feed`），namespace 复用源 root（`u/<user>` 或 `d/<pack>`），不另造命名空间 |
| **视野** | 有效视野 = `feed.slice ∩ 该 feed key 本来可及的范围`；**只收窄、不放大** |
| **切片键集** | `layers` / `projects` / `min_tier` / `k` / `budget` / `filter` —— 闭合集合，未知键拒收并点名 |
| **缺省值** | `layers: ["L1","L2"]`、`min_tier: "stable"`、`k: null(不限)`、`budget: 1200`、其余空 —— 与产品侧知识画像缺省一致 |
| **放宽草稿** | `min_tier=draft` 必须显式声明，管理面带警示，缺省 `stable` 排除草稿页 |
| **求交拒绝放宽** | 请求参数超出切片（如切片 `budget=1200` 请求 `5000`、切片 `min_tier=stable` 请求 `draft`、请求切片外 `projects`）返回 400 并指名字段，**不静默截断** |
| **只读** | feed key 无 grant 行，`allows()` 恒 false；只放行 `/healthz` `/digest` `/memory` `/pages(GET)` `/mcp` 五个面 |
| **自证** | 每个读取响应回显 `feed: {id, slice_hash}`，切片改动立即生效，`slice_hash` 变化可验证 |
| **使用证据** | 记录 `read_count`、`last_used_at`、`last_reader_hint`，管理面可读，**不含页正文** |
| **轮换/禁用** | 轮换：旧 key 立即 401、新 key 可用，`id` 与切片与证据保持；禁用：读取返回明确禁用错误，入口保留可重新启用 |

### 6.2 HTTP 形态

**管理面（仅 person 令牌）：**

| 端点 | 方法 | 说明 |
|------|------|------|
| `/feeds` | GET | 列出调用者名下所有入口（含使用证据，**不含 key**） |
| `/feeds` | POST | 创建入口，体 `{source_root, label, slice}`，**响应一次性返回 `{feed, key}`**，key 此后不可再取回 |
| `/feeds/:id` | PATCH | 修改 `label` 和/或 `slice` |
| `/feeds/:id` | DELETE | 删除入口（`id` 永不复用） |
| `/feeds/:id/rotate` | POST | 轮换 key，响应返回新 key |
| `/feeds/:id/disable` | POST | 禁用入口 |
| `/feeds/:id/enable` | POST | 重新启用 |

**读面（feed key 或 person 令牌）：**

| 端点 | 方法 | feed key 行为 |
|------|------|---------------|
| `/digest` | GET | 切片前置注入 `projects/k/budget/filter`，响应加 `feed: {id, slice_hash}` |
| `/memory` | GET | 同上，切片收窄请求参数 |
| `/pages` | GET | 同上，仅 GET 放行 |
| `/mcp` | POST | MCP 工具面在切片内工作，**剔除写工具** |

**错误码表（feed 相关）：**

| 错误码 | HTTP 状态 | 触发场景 |
|--------|-----------|----------|
| `feed_read_only` | 403 | feed key 访问写面/管理面/捕获面/共享面等非白名单端点 |
| `feed_not_found_or_disabled` | 403 | feed 已禁用、已删除、或 token 已轮换导致找不到有效 feed 记录 |
| `feed_not_found` | 403 | feed 记录不存在（理论上不应发生，防御性） |
| `无权使用该源 root` | 403 | 创建入口时 `source_root` 非调用者 person root 且非其绑定的 d/ root |
| `未知切片键: <key>` | 400 | slice 包含非闭合集合内的键 |
| `invalid_slice` | 400 | 切片校验失败；响应体含 `field` 与点名文案（未知键、越界值） |
| `budget 必须是 64..2000 的整数` | 400 | budget 越界或非整数（不静默夹到边界） |
| `未知层: <layer>` | 400 | layers 包含非 `L1`/`L2` 值 |
| `request_widens_slice` | 400 | 读取请求参数超出切片（响应体含 `widen: string[]` 指名具体字段） |
| `feed_not_found_or_disabled` | 403 | 禁用入口的读取请求（不返回空块冒充成功） |

### 6.3 MCP 形态

feed key 可直接挂载为 MCP 服务端点（同一 `/mcp` URL，换凭证）：

- **工具面**：与 person 令牌一致的读工具（`memory_query`、`memory_recent`、`memory_read_page`、`memory_overview`、`memory_handoff_list`）
- **无写工具**：`memory_write_page`、`memory_handoff_begin`、`memory_handoff_accept`、`memory_handoff_cancel` **全部剔除**，agent 看不到即不会尝试
- **视野一致性**：同一入口、同一查询，HTTP 与 MCP 返回的可见条目集合一致
- **切片应用**：`readProjects` 返回切片内 `projects`，读工具 filter 前置注入 `sliceToFilter(slice)`

### 6.4 SDK 形态（`@finddatatechnology/yongyi-client`）

```typescript
// tokens.ts: cellMemoryConfig 新增可选 feedKey
export interface CellMemoryConfig {
  url: string;
  personToken?: string;      // 原有：person 令牌路径
  feedKey?: string;          // 新增：feed key 路径（二选一）
  // ... 其他字段不变
}

// ladder.ts: createClusterMemoryClient 接受 feed key
export function createClusterMemoryClient(config: CellMemoryConfig): ClusterMemoryClient;
```

**行为**：
- 传 `feedKey` 时：注入读路（`clusterMemoryFor`、`chatMemoryBlockFor`）使用 feed key，**捕获与写入仍用 person token**（feed 只读）
- 不传 `feedKey` 时：行为与现有逐字节一致，向后兼容

### 6.5 Portal 管理面

浏览器打开 `/portal`，粘贴 person 令牌登录，切换到「记忆入口」页签：

1. **建立入口**：选源 root（自己的 person root 或已绑定的部署根）、填切片（层/最低 tier/分区/召回条数/预算/结构化过筛）、填标签
2. **一次性展示钥匙**：新钥匙与轮换后的新钥匙**只在此刻完整展示一次**，此后只能看到「已签发」与创建时间
3. **使用证据**：调用次数、最后使用时间、最近来源提示
4. **接入片段**：可直接复制的挂载行（`CELL_MEMORY_FEED="fdm_..."`）与等价 HTTP 调用片段
5. **切片三列表**：声明值 / 生效值 / 来源（缺省 / 声明 / 部署默认）——`min_tier=draft` 带警示，缺省 budget 标注「产品侧缺省」
6. **禁用/轮换/删除**：页签内直接操作，禁用后读取返回明确错误，轮换后旧钥 401

### 6.6 切片字段完整参考

| 字段 | 类型 | 缺省 | 说明 | 消费方 |
|------|------|------|------|--------|
| `layers` | `string[]` | `["memory","distill"]` | 读哪些层 | 读面 layer 过滤 |
| `types` | `string[]` | `[]`(不限) | 读哪些 page.type | 读面 type 过滤 |
| `projects` | `string[]` | `[]`(不限) | 读哪些 project | 多分区读取 |
| `min_tier` | `"stable"\|"draft"` | `"stable"` | 最低可见 tier | 页 tier 过滤（SQL 侧） |
| `k` | `number` | 读面上下界 | 召回条数 | hybridCandidates |
| `budget` | `number` | `null`(无限) | 渲染预算 | digest/注入渲染 |
| `filter` | `Record<string,unknown>` | `{}` | 结构化过滤 | PageFilter.metadata |

---

## 7. 最小可跑示例

从零到召回，四步：

```bash
# 0. 构建并启动服务（内置 SQLite + FTS，零外部依赖）
npm ci && npm run build
./dist/index.js serve --port 49375 &

# 1. 连接（claude-code 为例；--as 即人根身份 u/you@example.com）
yongyi connect claude-code --url http://localhost:49375 --as you@example.com
# 输出列出全部写入的配置文件与绑定的身份根

# 2. 模拟一条 hook 上报——hook 转发器在回合收尾时做的正是这条请求。
#    person 令牌由 connect 铸出并写入 harness 配置（此处手动复现同一路径）：
curl -X POST http://localhost:49375/observe \
  -H "authorization: Bearer $PERSON" \
  -H "content-type: application/json" \
  -d '{"type":"turn_outcome","idempotency_key":"r-42","title":"周报初稿完成","body":"本周口径已定稿","harness":"claude-code"}'
# → 2xx {"page":…}

# 3. 召回：这就是 digest 槽拿到的东西
curl "http://localhost:49375/digest?project=default&q=%E5%91%A8%E6%8A%A5" \
  -H "authorization: Bearer $PERSON"
# 该 observation 出现在摘要中，来源标注 harness=claude-code
```

在真实 harness 里，第 2 步由 connect 注册的 hook 自动完成；你只管正常跑回合。之后在浏览器打开服务自带的 `/portal`（粘贴 person 令牌登录），即可浏览、筛选、纠错自己的记忆——Portal 的浏览 / 纠错 / 晋升手势见 README「接入（Integration）」章。
