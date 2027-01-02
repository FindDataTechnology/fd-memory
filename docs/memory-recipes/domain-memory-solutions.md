# 领域记忆方案矩阵：金融 / 法律 / ERP / 编程代码 / 自媒体

> 状态：2027-01-01 迭代稿（Python/Go 解析、四域真实文档评测、LongMemEval 偏好子集 keyword/semantic k=10 消融、本机 code 专用嵌入的真实向量消融已完成；Tide change `memory-knowledge-fabric-m3`）；2027-01-02 更正：平台有独立 embedding 车道（`Qwen/Qwen3-Embedding-8B` 4096 维），本机 distiller 与 fd-memory 已接通并实测 `/embed` 返回 4096 维；同日继续验证 fd-memory `/digest` 读路径走通真实向量（`rung=vector`、无降级 `model_note`，`/admin/metrics.embed` samples=3/ok=3/failed=0，p50≈2.4s、max≈11.9s；部署将 `FD_MEMORY_DIGEST_EMBED_DEADLINE_MS` 上限设为 15000ms），详见第 6 节；同日下午补齐 A3 公平消融（同一查询 embedding 在向量变体间复用，修正旧报告嵌入噪声）并实测可选 PPR 图排序对照；同日继续完成页面级 `page_vectors` 正式回填（live root 1012/1012 notes + 2015 code）、五域语义（纯向量）评测与金融时点复算评测，并让 `/digest` 的 note 语义召回走 `rung=vector`（详见 §8）。
> 本文回答两件事：**现在到底有几类「记忆模式/方案」**（不夸大），以及**五个急需领域各自该怎么做**——其中「编程代码」是当前最弱、也最值得先做的一个。

## 0. 现状清单（实测，2027-01-01）

| 层 | 现在有什么 | 说明 |
|---|---|---|
| 全局预设 preset | 5 个：`agent-work`、`knowledge-curation`、`episodic-trace`、`graph-rag`、`vector-only` | `docs/presets-guide.md` 自述：五个预设的插件实现**都由同一组内置类按别名提供**，差异先落在知库策略、通知档案、蒸馏行为上；「专用的向量/图存储实现属于 P2 扩展」。所以它们不是五套领域方案。 |
| 机制原语（`RECALL_MECHANISMS`） | 5 个：`keyword`、`semantic`（LLM 查询扩展 + 重排，**不是**向量）、`vector`（embed 边车 + `page_vectors` 余弦）、`graph`（`page_links` / `code_edges` 1–2 跳）、`temporal`（`as_of` 双时态） | `src/memory-profile.ts` 注册；`vector` 依赖嵌入边车，未配置时返回命名错误 `vector_unavailable`；**2027-01-02 更正**：平台有独立 embedding 车道（`paas/.env` 的 `MEMORY_EMBED_API_KEY`，`group=embedding-interactive`，模型 `Qwen/Qwen3-Embedding-8B` 4096 维），使用专用 embedding key，不是 chat key；chat 路由网关 `/v1/models` 列的是 chat 模型、不列 embedding 属正常，不能据此判定无 embedding。专用 `/v1/embeddings` 此前 502 的根因是嵌入网关上游账号绑定失效代理，修复后实测 200/4096 维；本机 distiller 与 fd-memory 已设 `MEMORY_EMBED=on` 并实测 `/embed` 返回 4096 维，`/digest` 读路径已实测走通向量（`rung=vector`，metrics ok 3/3）；已用本机 code 专用 Jina 模型完成一次真实向量消融（见下） |
| 领域配方（`docs/memory-recipes/`） | 6 份：`content-preference`（keyword+semantic+graph）、`research-snapshot`（keyword-only）、`finance-facts` / `legal-dossier` / `erp-ops`（keyword+semantic+graph+temporal）、`code-repo`（keyword+vector+graph+temporal） | 全部通过 `memory-profile validate` |
| 线上 root | live root `<live-root>` 已声明 7 份剖面：`code-repo`、`code-repo-local`、`finance-facts`、`legal-dossier`、`erp-ops`、`content-preference`、`research-snapshot`；fd-memory 代码索引已刷新为 258 文件（TS 196/JS 40/Python 22）/ 2015 符号 / 8994 边，2015 条 Qwen3-Embedding-8B 4096 维向量与符号 1:1 | `/healthz` ok；旧无 embed 实测 keyword→keyword+graph NDCG 0.637→0.657（`bench/code-memory-live-report.json`）；2027-01-02 刷新后 Qwen 真实向量消融（公平缓存查询向量）：keyword+vector+graph hit@10 0.944、NDCG 0.763、MRR 0.706，gate 保留 keyword+graph+vector（graph +0.079 / vector +0.326；`bench/code-memory-live-vector-report.json`）；可选 PPR 图排序对照 NDCG 0.767 / MRR 0.710（`bench/code-memory-live-ppr-report.json`），默认仍 ego；`page_vectors` 为派生数据但当前 2015 条 Qwen 向量真实保留 |
| 真实文档评测 | `bench/domain-eval.json`（5 域真实 solution 文档快照 + sha256，15 条锚点题 + 15 条语义改写题）→ `bench/domain-eval-report.json`：关键词面 15/15 hit@1、MRR=1；`bench/domain-eval-semantic-report.json`：纯向量面 15 题 hit@1=0.533、hit@5=0.867、MRR=0.656（`Qwen/Qwen3-Embedding-8B`，finance 3/3；legal 0.33/1.0；erp 0.33/0.67；content 0.33/0.67；research 0.67/1.0）；领域端到端答案评测见 §7（19/20，0.95）；金融复算对账 `bench/finance-recompute-report.json` 12/12 | 关键词面口径为 `profile keyword recall (recallWithProfile)`；语义面口径为纯向量 `profile vector recall (keyword seed disabled; page_vectors cosine)`，与关键词面分层报告不混用 |
| LongMemEval preference 消融 | 30 题真实 QA：keyword k=5 12/30=0.400 → keyword k=10 20/30=0.667；semantic k=10 重排过滤 17/30=0.567；补足摘录后 20/30=0.667（0 error） | `bench/longmemeval-s-pref-ablation.json`；k=10 是增益来源，semantic 相对 keyword k=10 无净增益，不写成已证实提升 |

**五个急需领域的真实缺口：**

| 领域 | 现有可用 | 缺什么 |
|---|---|---|
| 编程代码 | TS/TSX/JS/Python/Go 符号图索引（ast-grep AST + 动态语言包、sha256 增量、`yongyi code-index`）、代码向量接口（`--embed` 写 `code:<repo>@<sym_id>`）、`code-repo` 配方（keyword+vector+graph+temporal，实体锚定图 RRF）、repo-map token 预算、A3 消融评测（`yongyi code-eval`；live 无 embed keyword→+graph NDCG 0.637→0.657；本机 Jina code 嵌入真实向量消融 keyword→+vector NDCG 0.610→0.798、hit@10 0.778→0.944，gate 保留 keyword+graph+vector） | 生产 embedding 专用车道已可用（平台 `Qwen/Qwen3-Embedding-8B` 4096 维，本机边车 `/embed` 与 fd-memory `/digest` 均已实测走通），live 代码索引 258 文件 / 2015 符号 / 2015 向量已完成 Qwen 重嵌入并复测 gate（keyword+vector+graph hit@10 0.944、NDCG 0.763、MRR 0.706；PPR 可选对照 NDCG 0.767 / MRR 0.710，因 +0.004 增益且更慢未切默认）；仍缺更大规模真实仓库评测 |
| 金融 / 投研 | `research-snapshot` + `finance-facts` 配方（永久 + keyword/semantic/graph/temporal；时点事实 `{entity,metric,period,value,unit,source,as_of}`）；真实 solution 文档快照关键词评测 3/3 锚点、语义面 3/3 hit@1；`yongyi domain-eval --semantic` 纯向量面；`verifyFinanceRestatement` + `bench/finance-recompute.json` 12 个时点复算用例（正确/错算/单位/期间/口径/过期 `stale_fact`/缺失 `insufficient_evidence`/除零）12/12 | 真实财报/附注更大规模语料与人工标注；语义/向量依赖外部边车（Qwen 车道偶发 15s+ 慢请求） |
| 法律 | `legal-dossier` 升级（永久 + keyword/semantic/graph/temporal；判例/法条/引证/案卷关系）；已接入真实 solution 文档快照评测（3/3 锚点 hit@1） | 更大规模真实案例语料、引用前验证闸、法条版本数据源 |
| ERP | `erp-ops` 配方（decay 180d/floor 0.1 + keyword/semantic/graph/temporal；SOP/映射/别名/期间，业务数据不拷贝进记忆）；已接入真实 solution 文档快照评测（3/3 锚点 hit@1） | 只读业务工具对接、期间关账状态源、权限注入 |
| 自媒体 | `content-preference` 升级（decay 120d/floor 0.15 + keyword/semantic/graph；偏好/品味/风格/选题/素材/发布/反馈）；已接入真实 solution 文档快照评测（3/3 锚点 hit@1） | 发布链路真实数据、风格一致性评测、合规闸外置流程 |

结论：**5 个机制原语 + 6 份可校验配方，线上 root 已声明 7 份剖面；编程代码已覆盖 TS/TSX/JS/Python/Go 并具备编译/解析测试与真实 A3 实测，五域（finance/legal/erp/content/research）已接入真实文档快照检索评测（关键词面 15/15 锚点）与领域答案评测（见 §7），但还不是全球一流——平台专用 embedding 车道已确认并接通本机边车（Qwen3-Embedding-8B 4096 维），代码侧 2015 条 Qwen 向量（2015 符号 1:1）已落库并完成 A3 gate 复测（hit@10 0.944、NDCG 0.763、MRR 0.706，PPR 可选对照 NDCG 0.767）；更重图检索（PPR）已实现并实测但收益仅 +0.004 NDCG（未切默认）；页面级 `page_vectors` 已在 live root 全量回填（1012 notes + 2015 code），五域纯向量语义评测（15 题 hit@1 0.533 / hit@5 0.867 / MRR 0.656）与金融时点复算评测（12/12）已落地，`/digest` note 语义召回实测走通。**

## 1. 要补的机制原语（不是每个领域写一套代码）

| 原语 | 做什么 | 现状 / 落点 |
|---|---|---|
| `keyword` | 全文索引 | 已实现 |
| `semantic` | LLM 扩展 + 重排 | 已实现（非向量） |
| `vector` | dense embedding 召回：经 embed 边车把查询变向量，对 `page_vectors` 全量余弦取 Top-N，再过剖面 | **已实现并登记**（`src/profile-recall.ts`，`memory_query profile=` 走 `vector_unavailable` 命名错误；未配边车或 `FD_MEMORY_EMBED=off` 时按配置禁用）。**2027-01-02 起**：平台专用 embedding 车道已确认（`Qwen/Qwen3-Embedding-8B` 4096 维）；本机 distiller `/embed` 实测返回 4096 维，`com.finddata.yongyi-server` 已设 `FD_MEMORY_EMBED=on` 并重启；fd-memory `/digest` 读路径走通向量（`rung=vector`、无降级 `model_note`）。**页面级回填**：`POST /admin/reembed` 与 `yongyi reembed` 共用 `src/page-reembed.ts`，覆盖 `fact/experience/note/reference` 页面（保持旧语义：全有或全无、旧向量永不删除；CLI 新增 `--resume`/`--batch`，按批提交并跳过失败批）。2027-01-02 下午对 live root `<live-root>` 执行 `yongyi reembed --resume --batch 8`：1012 条 notes 全部回填为 Qwen 4096 维（`note_pages=1012`、`note_vectors=1012`、`note_missing=0`），与 2015 条 code 符号向量合计 3027 条 `page_vectors`；`/digest` 的 L1 note 语义召回实测 `rung=vector note_vec=5`。**代码符号向量**由 `yongyi code-index --embed` 写入 `code:<repo>@<sym_id>`（`src/code-index.ts`） |
| `graph` | 图扩展：从已准入种子沿 `page_links` 扩 1–2 跳（`readPageNeighbors` + supersede 链 + `as_of`）；代码域走 `code_edges`（defines/contains/imports/calls/references） | **已实现并登记**（共享实体图）；**代码符号图已实现**（`src/code-index.ts` 用 ast-grep AST 抽取 TS/TSX/JS/Python/Go，落 `code_files/code_symbols/code_edges`，`yongyi code-index` 按文件 sha256 增量；`src/code-recall.ts` 在 `memory_query profile=code-repo` 里做 keyword∪vector 种子 → 1–2 跳图扩展 → RRF → token 预算 repo-map） |
| `temporal` | `as_of` 时点读取 + `superseded_edges` 双时态（按写入时刻 + 退役时刻看当时视图） | **已实现并登记**为配方修饰机制（keyword 种子面 + graph 扩展生效；semantic 种子面暂不传 `as_of`） |

每个新机制必须先登记到 `RECALL_MECHANISMS`、在配方里可声明，并在它针对的题型上给出对照增益（负/零增益不写进配方）。

## 2. 编程代码（优先做）

### 2.1 主流做法（调研）

- **Aider 风格 repo map**：tree-sitter 抽符号定义/引用 → 文件级带权有向图 → （可按对话中提到的文件加权做个性化）PageRank → 按 token 预算渲染签名级地图。多个独立复刻（repo-mapper、goldfish、repo-map、ctxrank）验证同一路线；ctxrank 还自称可按 query 个性化。
- **RepoGraph（ICLR 2025）**：行级代码图，节点分 def/ref，边 `E_invoke` / `E_contain`；从关键词出发取 ego-graph 子图做检索；作为插件接到 4 个 SWE-bench 方法上都有提升，并在 CrossCodeEval 上验证。
- **RepoHyper**：仓库级语义图（function/method、class、script 节点 + import/call/inherit 关系）+ Search-Expand-Refine 迭代补全。
- **CoRet**：面向代码编辑的 dense retriever，把代码语义 + 仓库结构 + **调用图依赖**编进检索；在 SWE-bench 与 Long Code Arena bug localisation 上召回比现有模型提升 **≥15 个百分点**，调用图带来额外增益。
- **RANGER**：图增强的仓库级 agentic retrieval（迭代式检索）；CodeSearchNet 上 NDCG@10 **0.786** 对最好 embedding 基线 0.725，RepoQA NDCG@10 0.741。
- **Sourcegraph / Cody**：早期混合 dense + sparse；2024-02 公开表态**暂时离开 embeddings**，改用自身关键词搜索 + 代码图（精确代码导航靠 SCIP 索引，默认 search-based）；Cody 上下文引擎论文强调多种上下文来源（关键词、语义向量、代码图）要互补、先高召回再排序。
- **CodeRAG-Bench**：评测 10 个检索器（BM25、BGE、codesage、jina-v2-code、voyage-code-2、OpenAI embedding 等，配 BGE-reranker-base 重排），用于仓库级代码检索选型。
- **RACG 综述（arXiv:2510.04905）**：图基方法普遍用 tree-sitter AST 建图，从「建图」与「检索」两个维度对比。
- **记忆层参考**：Graphiti/Zep 时序知识图谱（双时态，新事实让旧边失效而非删除）、Mem0 混合 vector+BM25+实体匹配（可选 graph/KV）、Cognee 知识图谱 + 向量；面向编程 agent 的 relate-coding-memory（图+向量，`supersedes/refines/contradicts/supports` 边）、total-agent-memory（BM25+dense+KG 的 RRF 融合 + cross-encoder 重排，带 `kg_at` 有效区间）、ChronosGraph（episodic/semantic/procedural 三层 + 衰减）。

### 2.2 我们的设计：`code-repo` 配方 + 代码索引

**两类对象**：
1. **符号节点（结构性、由仓库派生）**：tree-sitter 解析出的 file / class / function / method，带 `defines`、`references`、`calls`、`imports`、`contains` 边；节点文本 = 签名 + docstring + 短片段（可嵌入）。
2. **知识页（人为/agent 写入）**：decision / gotcha / convention / how-to-run，写到同一张图里，用 `page_links` 挂到符号或文件上；修订用 supersede 链，读取时 `as_of` 看到当时视图。

**机制组合**：`keyword`（标识符、路径精确命中）+ `vector`（自然语言描述 → 相关符号/片段）+ `graph`（种子节点沿 callers/callees/def/ref 扩 1–2 跳，受帽）+ 可选 `semantic`（查询改写）。

**检索流水线**：
```
q → keyword 候选 ∪ vector top-k → 种子符号
  → graph 1–2 跳扩展（入边/出边分开计帽）
  → 排序：RRF /（可选）个性化 PageRank /（可选）LLM rerank
  → 输出：token 预算内的 repo-map 视图（签名级）+ 可下钻的片段
```
借鉴：repo map 的 token 预算与 PageRank 思路来自 aider/ctxrank 一系；行级 def/ref 图 + ego-graph 来自 RepoGraph；调用图增强 dense 召回来自 CoRet；多源互补、先召回后排序来自 Sourcegraph/Cody 上下文引擎；混合融合与双时态来自 Graphiti/Mem0/total-agent-memory。

**配方草图**（设计稿；`vector`、`graph` 未登记前**校验会被拒**，现在不放进 `docs/memory-recipes/`，等机制落地再一起提交）：

```json
{
  "schema": "memory-profile/1",
  "name": "code-repo",
  "domain": "code",
  "description": "仓库级代码记忆：符号定义/引用/调用图 + 代码向量 + 标识符关键词",
  "retention": { "kind": "decay", "halfLifeDays": 90, "floor": 0.1 },
  "recallRelations": ["definition", "reference", "call", "import", "decision", "gotcha", "convention"],
  "visibility": ["team"],
  "mechanisms": ["keyword", "vector", "graph"]
}
```

（结构性符号索引是随 commit 刷新的派生快照，不进衰减；衰减只作用于 decision/gotcha 等经验页。）

**评测**（先立靶再实现，负增益的机制不许写进配方）：
- 外部：RepoQA 风格「函数描述 → 找到该函数」、SWE-bench bug localisation 子集、CodeRAG-Bench 的检索器对比口径。
- 内部：在 fd-memory / fd-knowledge / tide 三个仓库上出题（「谁调用 X」「改接口要动哪些文件」「上次这个坑怎么解的」）。
- 消融：`keyword` 基线 vs `+vector` vs `+graph` vs `+vector+graph`，报 Recall@k / NDCG@10 与 token 预算（1k/2k/4k）。

**实施顺序与状态**：① 登记 `vector`/`graph`/`temporal` 机制原语 → ✅（`src/profile-recall.ts`，测试 `memory-mechanisms.test.ts`）；② 符号图索引器 + 增量（按文件哈希）→ ✅ TS/TSX/JS 用 `@ast-grep/napi` AST，Python/Go 用 `@ast-grep/lang-python` / `@ast-grep/lang-go` 动态语言包（`src/code-index.ts`；`code-memory.test.ts` 7/7 含 polyglot 测试，2027-01-01）；③ `code-repo` 配方 + 检索融合 → ✅ A1（`docs/memory-recipes/code-repo.profile.json` + `src/code-recall.ts`，测试 `code-memory.test.ts`）；④ 知识页挂符号 + 双时态（A2）→ ✅（页面 metadata.code_refs 挂 `<repo>/<sym_id>`，`memory_query profile=code-repo` 的 graph 面把 knowledge 页并入结果，`as_of` 生效；测试 `code-memory.test.ts`）；评测集与消融（A3）→ ✅ 已落地并线上实测（`src/code-eval.ts`、`bench/code-memory-internal.json`、`yongyi code-eval`，测试 `code-eval.test.ts`；2027-01-01 live root 实测 keyword NDCG 0.637 → keyword+graph 0.657，gate 保留 graph，vector 无 embed 边车标 unavailable，报告 `bench/code-memory-live-report.json`）；⑤ 再决定是否引入更重的图检索（RepoGraph 式 ego-graph / RANGER 式迭代检索）→ 仍待办；⑥ 真实文档评测 `yongyi domain-eval`（`src/domain-eval.ts`、`bench/domain-eval.json`、`bench/domain-eval-report.json`，已扩为五域 15 题 15/15）→ ✅；⑦ LongMemEval 偏好子集 keyword/semantic k=10 消融 → ✅ 完成（keyword 12/30→20/30；semantic 过滤版 17/30、补足摘录后 20/30，相对 keyword 无净增益；`bench/longmemeval-s-pref-ablation.json`）；⑧ 本机 code 专用嵌入（`jinaai/jina-embeddings-v2-base-code`，fastembed 0.10.1，768d）真实向量消融 → ✅ 完成（live root 245 文件 / 1885 符号 / 1885 向量，keyword NDCG 0.610 → keyword+vector 0.798、hit@10 0.778→0.944，gate 保留 vector；`bench/code-memory-live-vector-report.json` + `bench/code-memory-live-vector-ablation.json`）；（后续复核已更正：平台有独立 embedding 车道并接通 Qwen3-Embedding-8B 4096 维，见 §6；页面级 `page_vectors` 正式回填仍待启用）

## 3. 其余四域的方案要点

> 2027-01-01 第二轮：四个领域的可装载配方已落地到 `docs/memory-recipes/`：`finance-facts.profile.json`（金融/投研，永久事实 + keyword/semantic/graph/temporal）、`legal-dossier.profile.json`（法律升级，判例/法条/案卷永久 + 引证图 + 法条版本双时态）、`erp-ops.profile.json`（ERP：只存 SOP/字段映射/主数据别名/期间关账状态，业务数据不进记忆）、`content-preference.profile.json`（自媒体升级，偏好衰减 + 语义 + 选题到反馈关系图）。四者都通过 `memory-profile validate`；机制组合复用现有原语，不新增分叉代码。

| 领域 | 对象模型 | 机制组合 | 保留 / 可见性 | 关键约束与评测 |
|---|---|---|---|---|
| **金融 / 投研** `finance-facts` | 事实记录：`{entity, metric, period, value, unit, source, as_of}` + 纪要/研报笔记 | keyword（代码/科目）+ temporal（as_of + supersede）+ graph（公司↔行业↔指标）+ semantic（纪要） | 事实页永久；笔记 window/decay；团队可见 | 时点正确（不得用未来修订答过去问题）、数值可回溯出处与口径、可复算；评测用带时点的问答 + 复算对账。参考：Amazon 企业会计多智能体用长期记忆跨 4 个月结账周期把首答正确率从 44.5% 提到 81.3% |
| **法律** `legal-dossier` 升级 | 法条（带生效/修订日期、效力）、判例（案号、法院、援引）、案卷 | keyword（法条号/案号/术语）+ semantic（相似案情）+ graph（法条↔罪名↔判例引证链）+ temporal（法条版本） | 永久；律所可见 | **先验证再存**：LawThinker 的 Explore-Verify-Memorize 用三维度验证（知识准确性/事实与法条相关性/程序合规性）后才持久化；引用必须带版本与出处 |
| **ERP** `erp-ops` | 结构化业务数据**不进记忆**：通过只读工具/参数化查询实时取；记忆只存 SOP、字段映射、主数据别名、关账状态 | keyword/semantic（SOP）+ graph（客户→订单→发票主数据关系）+ temporal（期间/关账） | 约定按团队；不存凭证原文 | 权限/租户由服务端强制注入不写 prompt；模型只产工具名与参数、不直连生产库（腾讯云 ERP 财务 RAG 实践）；写操作永不进记忆 |
| **自媒体** `content-preference` 升级 | 偏好（风格/语气/禁区）+ 选题/素材/结构模板 + 发布记录与效果 | keyword + semantic + graph（选题→素材→成稿→发布→反馈）+ decay | 偏好 decay 120d floor 0.15；公开素材可共享 | 偏好漂移用衰减；发布前合规检查不进记忆（是闸）；评测看偏好召回与风格一致性 |

## 4. 不在本设计内

- 不把「全局 preset」重新包装成领域方案——preset 的专用图/向量存储仍是 P2 扩展。
- 不把 5 个领域做成 5 套代码分支：全部走「机制原语 + 配方数据」。
- ERP 的结构化数据不复制进记忆库（通道分离）。

## 5. 依据（外部）

- Aider repo map 机制：https://hooninedev.com/en/260526 ，复刻：https://github.com/mackenney/repo-mapper ，https://github.com/dereira/goldfish/ ，https://github.com/noambinabout-boop/repo-map ，https://gitlab.com/duncanmarcbentley/ctxrank/-/blob/main/README.md
- RepoGraph (ICLR 2025)：https://proceedings.iclr.cc/paper_files/paper/2025/file/4a4a3c197deac042461c677219efd36c-Paper-Conference.pdf ，https://arxiv.org/pdf/2410.14684v1
- RepoHyper：https://arxiv.org/html/2403.06095v3
- CoRet：https://arxiv.org/pdf/2505.24715.pdf
- RANGER：https://arxiv.org/pdf/2509.25257.pdf
- RACG 综述：https://arxiv.org/html/2510.04905
- CodeRAG-Bench：https://arxiv.org/html/2406.14497
- Sourcegraph Cody：https://sourcegraph.com/blog/how-cody-understands-your-codebase ，https://sourcegraph.com/blog/anatomy-of-a-coding-assistant ，https://sourcegraph.com/docs/admin/architecture ，https://arxiv.org/pdf/2408.05344
- Graphiti/Zep、Mem0、Cognee、coding memory 对比：https://agentpedia.codes/blog/best-ai-agent-memory-tools-2026 ，https://infranodus.com/docs/llm-memory-tools-comparison ，https://www.cognee.ai/ai-agent-memory-architecture
- relate-coding-memory：https://towardsdatascience.com/graph-memory-for-coding-agents-explained-with-a-claude-code-plugin/
- total-agent-memory：https://github.com/vbcherepanov/total-agent-memory
- Amazon 企业会计分析智能体（长期记忆 44.5%→81.3%）：https://cdn.amazon.science/97/5d/d027be664fa2bfa38bb58adececa/building-analyst-like-agents-a-self-improving-multi-agent-framework-for-financial-reasoning-in-the-enterprise-updated.pdf
- 腾讯云 ERP 财务 RAG 实践：https://cloud.tencent.cn/developer/article/2812211
- LawThinker：https://arxiv.org/html/2602.12056v1 ，http://se-office.ruc.edu.cn/xwdt/cade2d604c0b4030a2644b25dbabbf75.htm

## 6. 2027-01-02 复核：写入门禁已接线上，平台专用 embedding 车道已确认并接通本机边车与 /digest 读路径

- **领域校验器已接入写路径**：`memory-domain-verifiers-write-path` 把 finance/legal/erp/preferences 四个确定性校验器接成 HTTP `POST /pages/write` 与 MCP `memory_write_page` 的可选 `verification` 门禁（`domain-verification-gate/1`）：enforce 失败拒绝写入（HTTP 422 / MCP isError）且不落页，record 模式落页并保留 `passed:false` 与 findings，畸形/未知 domain fail-closed；不传 `verification` 时响应形状不变。7 个新测试（真实 Service/StoreRoot/TokenStore），全量 799/799；文档 `domain-verifiers.md`。
- **专用 embedding 提供方（此前复核结论有误，已更正）**：平台有独立 embedding 凭据与 group（`paas/.env` 的 `MEMORY_EMBED_API_KEY`，`group=embedding-interactive`，唯一 serving 模型 `Qwen/Qwen3-Embedding-8B`，4096 维），不是 chat key；chat 路由网关 `/v1/models` 列 111 个 chat 模型且不列 embedding 模型，不能据此判断没有 embedding 能力。此前专用 `/v1/embeddings` 返回 502 `Upstream request failed` 的根因是嵌入网关的上游账号绑在失效代理上，上游 embeddings 请求 EOF；切换至可用代理后，实测专用嵌入端点 `POST /v1/embeddings` HTTP 200、model `qwen/qwen3-embedding-8b`、4096 维（约 2.7s，cost 3e-08）。
- **本机边车与 fd-memory 已接通**：`run-distiller.sh` 从 `paas/.env` 加载专用 `MEMORY_EMBED_*` 且 `MEMORY_EMBED` 默认 `on`；distiller venv 重建并补齐 `openai`；`com.finddata.yongyi-server.plist` 设 `FD_MEMORY_EMBED=on` 并重启；实测 distiller `POST /embed` HTTP 200 返回 `Qwen/Qwen3-Embedding-8B` 4096 维，fd-memory `/healthz` ok。
- **fd-memory `/digest` 向量读路径实测走通**：部署在 plist 中将 `FD_MEMORY_DIGEST_EMBED_DEADLINE_MS` 上限设为 15000ms（默认 3500ms 会在嵌入偶发 10s 级延迟时误判 timeout；`/digest` 仍按近期 p90 自适应，cap 为上限）；重载后 `GET /digest?q=embedding&k=3&project=default` 返回 200、日志 `rung=vector items=7 notes=1 ms=5890`、响应无降级 `model_note`；`POST /admin/metrics` 的 `embed` 为 `samples=3, ok=3, failed=0, ms_p50=2371, ms_p90=11916, ms_max=11916, failure_reasons={}`。（后续已完成：live root 的 1012 条 notes 与 2015 条 code 符号均有 Qwen 4096 维向量，见 §8。）
- **LongMemEval k=10 端到端 QA 复核（已完成）**：500 题中 295 正确，`qa_accuracy=0.590`，0 errors / 0 judge_unparsed，abstention 13/30，evidence hit@k=0.962、recall@k=0.906；较 k=5 基线 342/500=0.684 下降 0.094。by_type：single-session-user 0.900、multi-session 0.421、preference 0.333、temporal 0.451、knowledge-update 0.654、single-session-assistant 0.982。报告 `bench/longmemeval-s-qa-k10-report.json` 与矩阵 `bench/memory-eval-matrix.json` 已更新；PR #8 已合入 main。
- **Qwen3-Embedding-8B 代码向量与 A3 gate（已完成）**：live 代码索引 257 文件 / 1994 符号 / 8842 边，PG 保留 1994 条 4096 维 Qwen 向量；18 题 A3 中 `keyword+vector+graph` hit@10=0.944、recall=0.944、NDCG=0.805，gate 以单列或叠加另一机制的边际增益保留 graph 与 vector；`sidecarEmbed` timeout 环境变量、`allPageVectors` 分页缓存、keep-alive 重试已随 PR #9 合入 main。

## 7. 2027-01-02 下一阶段：领域答案评测与 research 快照补齐

- **research 快照接入**：`bench/domain-eval.json` 新增 `research` 域（`research-snapshot` 剖面：snapshot/revision + desk，window 30d），从真实投研解决方案实例抽取 4 个时点快照页面、3 条检索锚点、3 道答案题；领域检索报告从 4 域 12 题扩到 5 域 15 题，当前 `15/15 hit@1`、MRR=1、recall@k=1。
- **领域端到端答案评测**：`bench/domain-eval.json` 每域新增 3 道 `qa_cases`（问题/参考答案/证据路径），`bench/code-qa.json` 新增 5 道代码符号题；`scripts/domain-qa.mjs` 走「词项 OR 关键词召回 + 剖面过滤 → answer → judge」生成 `bench/domain-qa-report.json`（`memory-domain-qa-report/1`，answer/judge 均为 `deepseek-v4.1-flash`，prompt `domain-answer-batch/1` / `domain-judge-batch/1`，0 errors / 0 judge_unparsed）。**实测**：20 题 19 对、`qa_accuracy=0.95`、`evidence_hit_rate=1`；finance/legal/erp/content/research 各 3/3，code 4/5（0.8；检索命中 5/5，`code-qa-1` judge 判定未过）。代码上下文通过 `--code-src-root` 按符号签名从本地源码检出完整符号体（带注释），规避 live 代码索引 400 字摘要与滞后行号（`code-qa-4` 所需 32MB 缓冲注释与 `code-qa-5` 的 30s/600s 超时上限由此可答）；不传该参数时退化为索引摘要。`eval-matrix` 新增 `--domain-qa` 与 `domain_qa` 归一段并重建 `bench/memory-eval-matrix.json`：7 个域全部 `covered`、`gaps=[]`。
- **`/digest` A2 验证绑定**：新增 800 个旧经验页的异步候选扫描心跳测试（`async candidate scan yields to timers while reading a large legacy corpus`），证明扫描期间事件循环可继续调度计时器；`verification.yaml` 增加 `us-mkf-digest-read-nonblocking` A2 条目。同步 PG 等待仍是已记录的延迟边界（A2 范围只约束候选文件扫描）。
- **live 代码索引刷新与 A3 复测（2027-01-02 补充；同日下午公平消融修正）**：PR #10 后对 live root `fd-memory` 执行增量 `code-index --embed`，索引从 257 文件/1994 符号/8842 边刷到 **258 文件（TS 196/JS 40/Python 22）/ 2015 符号 / 8994 边**，2015/2015 符号有 Qwen3-Embedding-8B 4096 维向量（一次 32 条批次超时后分批补齐，最终 `missing=0 extra=0`；`RootDb.allPageVectors` 的 snippet 也更新为分页+缓存当前实现）。`code-eval` 现对每个查询只嵌入一次并在 `keyword+vector` 与 `keyword+vector+graph` 间复用同一向量（消除边车逐次调用波动）；18 题 k=10 budget=2000、默认 ego graph 的确定性实测：keyword hit@10 0.778/NDCG 0.604；keyword+graph 同；keyword+vector hit@10 0.889/NDCG 0.739/MRR 0.692；keyword+vector+graph hit@10 0.944/NDCG 0.763/MRR 0.706；gate 保留 keyword+graph+vector（graph 边际 +0.079、vector +0.326）。上午 PR #11 报告的 NDCG 0.784 / MRR 0.733 / graph +0.100 是 `keyword+vector` 与 `keyword+vector+graph` 分别调用 embedding 边车时 `rq-index-repo` 近分命中（`loadCodeSymbols` 与 `indexCodeRepo` 分差约 0.00018）被嵌入方差翻转造成的，不是图排序增益。**PPR 图排序对照**：`--graph-ranking ppr`（加权 seed 先验、60 次幂迭代、非 relational 仍不降已有命中分）在同一缓存向量下得到 keyword+vector+graph hit@10 0.944 / NDCG 0.767 / MRR 0.710（唯一变化为 `internal-who-calls-parse` rank 4→3）；增益仅 +0.004 NDCG 且单查询约多 0.4s，默认保持 `ego`。报告 `bench/code-memory-live-vector-report.json`（ego）、`bench/code-memory-live-ppr-report.json`（ppr）、`bench/code-memory-live-vector-ablation.json`、`bench/memory-eval-matrix.json` 已更新。代码 QA 仍建议 `--code-src-root`（符号 snippet 固定 400 字，细节题需完整符号体）。

## 8. 2027-01-02 续：页面级向量回填、五域语义评测、金融复算评测与 /digest note 语义召回

- **页面级 `page_vectors` 正式回填（代码 + live）**：`src/page-reembed.ts` 抽出 HTTP `/admin/reembed` 与 CLI `yongyi reembed` 共用实现；回填类型从 `fact/experience` 扩为 `fact/experience/note/reference`，不动 `code:*` 符号向量、不嵌入 observation/session/handoff，保持旧向量永不被删除与 HTTP all-or-nothing（cap 413 `page_cap_exceeded`）。CLI 新增 `--resume`（`onlyMissing` + 每批提交 + 失败批跳过，失败数>0 退出码 1）、`--batch N`、`--max-pages N`。live root `<live-root>` 回填结果：1012/1012 notes（`note_missing=0`），2015 code + 1012 note = 3027 条 `Qwen/Qwen3-Embedding-8B` 4096 维向量；`/admin/reembed` 不复用 CLI 的跳过语义（显式重建仍按 all-or-nothing）。测试：`reembed-loss.test.ts` 5/5（含 `--resume` 二次补齐仅缺页、旧向量不动）。
- **`/digest` 同步 PG/embed 延迟修复**：`RootDb` 向量缓存从单槽改为多投影 `Map`（all / L2 dirs / notes dirs，TTL 300s，写路径清空），新增 `pageVectorsForPageDirs` / `hasPageVectorsForPageDirs` / `pageVectorsOnly`；`hybridRank` 在无 facts/experiences 向量时不再调用 embed，有向量时只扫 `project/facts|experiences/%`；`/digest` 同一请求的 L2 查询向量与 L1 note 语义查询向量共享 `embedOnce`（一次 sidecar 调用），FTS 命中在前、向量-only 命中追加。live 实测：`GET /digest?q=embedding`（`<live-root>:default`）返回 `rung=vector items=0 notes=5 note_vec=5`；缓存命中请求 2.9s；cold notes 向量扫描约 7.2s（1012×4096d，5 分钟 TTL 内只付一次，旧实现每次扫全量 code+note）。embed 车道偶发 15s+ 慢请求仍是外部依赖边界，记录为已知波动。测试：`digest-lane`、`adaptive-deadline`、`vectors`、`reembed-loss` 相关用例通过（新增 note 语义召回与 `pageVectorsForPageDirs/pageVectorsOnly` 覆盖）。
- **五域语义（纯向量）评测**：`src/domain-eval.ts` 支持 `semantic_cases` + `evaluateDomain(...,{embed})`（将页面 title+1200 字正文嵌入 `page_vectors`，构造 `mechanisms:["vector"]` 克隆剖面调用 `recallProfileVector`，计算 hit@1/hit@k/MRR/recall@k），CLI `yongyi domain-eval --semantic --semantic-out` 输出 `memory-domain-eval-semantic-report/1`；`bench/domain-eval.json` 为五域各加 3 条与目标页零词面重合的改写题（15 条）。live 结果（`Qwen/Qwen3-Embedding-8B`，k=5）：aggregate hit@1=0.533、hit@5=0.867、MRR=0.656、recall@5=0.867；分域 hit@1 / hit@5：finance 1.0/1.0、legal 0.333/1.0、erp 0.333/0.667、content 0.333/0.667、research 0.667/1.0。报告 `bench/domain-eval-semantic-report.json`（与关键词面 `bench/domain-eval-report.json` 15/15 分开口径）。
- **金融时点复算评测**：`src/finance-recompute-eval.ts`（纯函数、无 LLM）+ `bench/finance-recompute.json`（12 用例：sum/difference/ratio 正确断言 4 条、错算/错百分比/单位/期间/口径/除零 6 条、`stale_fact` 时点 1 条、`missing_fact`→`insufficient_evidence` 1 条）+ `scripts/finance-recompute.mjs` → `bench/finance-recompute-report.json`（`finance-recompute-report/1`）。实测 12/12 通过：verdict_accuracy=1、correct_claim_pass_rate=1、wrong_claim_reject_rate=1、timepoint_guard_rate=1、finding_recall=1；测试 `finance-recompute.test.ts` 2/2（含错误 oracle 能被抓住）。
- **评测矩阵**：`eval-matrix` 新增 `domain_semantic_retrieval` 与 `finance_recompute` 两段（默认读取上述两份报告），重建 `bench/memory-eval-matrix.json`：7 域 `covered`、`gaps=[]`，同时保留语义面与复算面摘要。
