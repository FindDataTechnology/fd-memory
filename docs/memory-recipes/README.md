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
| `content-preference.profile.json` | content（自媒体） | decay 120d / floor 0.15 | keyword + semantic + graph | 内容口味与链路：措辞改写大走语义，偏好漂移用衰减，选题↔素材↔成稿↔发布↔反馈走图 |
| `research-snapshot.profile.json` | research | window 30d | keyword | 投研时点快照与修订史 |
| `finance-facts.profile.json` | finance（金融/投研） | permanent | keyword + semantic + graph + temporal | 时点事实 `{entity,metric,period,value,unit,source,as_of}`：as_of+supersede 时点视图、科目关键词、公司↔行业↔指标图、纪要语义 |
| `legal-dossier.profile.json` | legal（法律） | permanent | keyword + semantic + graph + temporal | 判例/法条/案卷永久留存；法条号/案号关键词、相似案情语义、引证链图、法条版本双时态 |
| `erp-ops.profile.json` | erp | decay 180d / floor 0.1 | keyword + semantic + graph + temporal | 只存 SOP/字段映射/主数据别名/期间关账状态（业务数据不拷贝进记忆，走只读工具）；SOP 语义、主数据关系图、期间 as_of |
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
# 索引/增量刷新一个仓库（TS/TSX/JS/Python/Go；按文件 sha256 增量，改动的文件重建符号与边）
yongyi code-index <repoDir> --root <rootKey> --repo <name> [--embed]
```

- 索引落三张表：`code_files`（路径/sha/语言/相对导入）、`code_symbols`（file/class/function/method/interface/type/enum，签名、片段、callee、refs）、`code_edges`（`defines`、`contains`、`imports`、`calls`、`references`）。结构性符号图是随 commit 刷新的派生快照，不进衰减。
- 带 `--embed` 时（或通过 MCP 服务配置 `FD_MEMORY_DISTILLER_URL`）把每个符号的 `name + signature + snippet` 嵌入并写入既有 `page_vectors`，键为 `code:<repo>@<sym_id>`。
- 换嵌入模型或全量回填时带 `--reembed`：忽略文件 sha 增量跳过，把该 repo 当前全部符号重新嵌入；全批预计算成功后才删除并重写 `code:<repo>@%` 旧向量（任一批失败保留旧向量并报 `vectorError`；store 里其他前缀的向量模型不同会抛 `CodeVectorModelConflictError` / `code_vector_model_conflict`，同样不删旧向量）。`--reembed` 单独出现即开启 embedding。迁移步骤、冲突与回滚见 [`code-embed-migration.md`](./code-embed-migration.md)。
- `memory_query { q, profile: "code-repo", repo?: <name>, budget?: 2000 }`：keyword（标识符/路径/签名/片段）∪ vector（余弦 ≥ 0.2 的种子）→ graph 默认走 ego 图排序（`rankEgoGraph`：双向遍历、边权 × 每跳 decay、最多 3 跳、环只计一次；callers/callees 分开计数）→ RRF 融合 → token 预算内输出 repo-map 视图（`ref`、`path`、`start_line/end_line`、`signature`、`snippet`、`sources`、`via`）。
- 代码 ego 图排序（2027-01-01）：默认 `graphRanking: "ego"` 从融合结果 top 5 的 keyword/vector 命中起跳，按边权（calls 1.0 > references 0.6 > imports 0.5 > contains 0.4 > defines 0.3 > 未知 0.2）× 每跳 decay 0.5 传播，最多 3 跳（不要求精确符号名，描述型查询也能沿调用链命中 2 跳邻居）；`graphRanking: "legacy"` 保留旧的精确符号名/向量种子 1–2 跳 `graphExpand` 作为回切。2027-01-01 的 Jina 评测报告是 legacy 口径；2027-01-02 的 Qwen 线上消融按默认 ego 重跑（见下）；算法参数与测试判据见 [`code-ego-graph-ranking.md`](./code-ego-graph-ranking.md)。
- 剖面声明了 `vector` 而服务端没有嵌入边车（或 `FD_MEMORY_EMBED=off`）时返回 `vector_unavailable`，不静默降级；只想跑 keyword+graph 时另声明 `mechanisms: ["keyword","graph"]` 的 code 剖面（同步、不需要边车）。
- 知识页（decision/gotcha/convention）通过页面 `metadata.code_refs: ["<repo>/<sym_id>", ...]` 挂到符号：`graph` 开启时它们并入结果（`kind: "knowledge"`、`via.relation: "knowledge"`），仍走 `pages` 的 supersede/as_of 语义；code 剖面声明 `temporal` 时，带 `as_of` 的查询返回当时生效的旧结论（带 `superseded_by`）。
- 代码检索消融评测（A3）：`bench/code-memory-internal.json` 是内部仓库题集（RepoQA 风格 / bug localisation / internal 三类，18 条，ref 形如 `fd-memory/src/code-index.ts#parseCodeFile`）。用 `yongyi code-eval <dataset.json> --root <rootKey> [--embed] [--graph-ranking ego|ppr|legacy] [--graph-weight W] --out report.json` 在同一索引上跑 `keyword` / `keyword+graph` / `keyword+vector` / `keyword+vector+graph`，输出 hit@1、hit@k、recall@k、MRR、NDCG@k、平均 tokens，以及只保留正增益机制的 `gate`（没有 embed 边车时 vector 变体标记 unavailable，不冒充向量召回）。
- 线上实测（2027-01-01 早段，live root `<live-root>`，旧索引 221 文件 / 1531 符号 / 2992 边，无 embed）：`keyword` hit@10 0.833 / recall 0.833 / NDCG 0.637；`keyword+graph` hit@10 0.889 / recall 0.889 / NDCG 0.657；`gate` 保留 `keyword+graph`（NDCG +0.075），`vector` 标 unavailable。历史基线报告 `bench/code-memory-live-report.json`。
- **线上真实向量消融（2027-01-02 完成并刷新，生产 Qwen 模型）**：live root `<live-root>` 的 fd-memory 索引在 PR #10 后经 `code-index --embed` 增量刷新为 **258 文件（TS 196 / JS 40 / Python 22）/ 2015 符号 / 8994 边**，平台独立 embedding 车道 `Qwen/Qwen3-Embedding-8B`（4096 维，`MEMORY_EMBED_*`，非 chat `/v1/models`）的 `page_vectors` 为 **2015/2015 符号 1:1**（`missing=0 extra=0`；一次 32 条批次超时后已分批补齐）。按默认 `graphRanking: "ego"` 跑同一 18 题集（k=10，budget=2000）：

| 变体 | hit@1 | hit@10 | recall@10 | MRR | NDCG@10 | 平均 tokens |
|---|---:|---:|---:|---:|---:|---:|
| keyword | 0.444 | 0.778 | 0.778 | 0.549 | 0.604 | 1062 |
| keyword+graph | 0.444 | 0.778 | 0.778 | 0.549 | 0.604 | 1058 |
| keyword+vector | 0.611 | 0.889 | 0.889 | 0.692 | 0.739 | 1083 |
| keyword+vector+graph | 0.611 | 0.944 | 0.944 | 0.706 | 0.763 | 1076 |

  `gate`：`graph` 单列为 `0.000`（相对 keyword 无增益），但叠在 `keyword+vector` 上 NDCG+recall 合计 +0.079，按与 vector 对称的边际增益口径保留；`vector +0.326`，最终保留 `keyword+graph+vector`。**公平消融口径（2027-01-02 下午修正）**：`code-eval` 现在对每个查询只调用一次 embedding 边车，并在 `keyword+vector` 与 `keyword+vector+graph` 两个向量变体间复用同一向量，避免 Qwen 边车逐次调用的细微波动翻转近分命中、把嵌入噪声误记成 graph 增益。上午 PR #11 的 `keyword+vector+graph` NDCG 0.784 / MRR 0.733（graph +0.100）就是该噪声造成的：当时两个变体分别嵌入查询，`rq-index-repo` 里分数仅差 0.00018 的 `loadCodeSymbols` 与 `indexCodeRepo` 在 graph 变体那次嵌入中翻到了前面；本表为复用同一查询向量的可复现实测。**更重图检索对照**：新增可选 `graphRanking: "ppr"`（加权 seed 先验的 personalized PageRank 图面，非 relational 时沿用 ego 的「已有命中只标注不降分」规则）；同一缓存向量下 `keyword+vector+graph` 为 hit@10 0.944 / MRR 0.710 / NDCG 0.767（唯一变化是 relational caller 题 `internal-who-calls-parse` 从第 4 名升到第 3 名），略高于 ego 的 0.706 / 0.763，但增益太小且查询延迟增加约 0.4s，默认仍保持 `ego`，PPR 作为可对照实现保留。报告：`bench/code-memory-live-vector-report.json`（ego）、`bench/code-memory-live-ppr-report.json`（ppr 对照）、汇总 `bench/code-memory-live-vector-ablation.json`。**历史口径**：同日上午 257 文件/1994 符号/8842 边快照（`keyword+vector` NDCG 0.794、`keyword+vector+graph` NDCG 0.805 / MRR 0.759 / hit@10 0.944）是旧嵌入噪声/索引快照；2027-01-01 Jina 历史基线（245 文件/1885 符号/768 维、legacy graph）的 `keyword+vector` 为 hit@10 0.944/NDCG 0.798。live root 的 2015 条 Qwen 向量真实保留；`page_vectors` 是派生数据可重建。
- 向量工程修复（2027-01-02）：`sidecarEmbed` 支持 `FD_MEMORY_EMBED_TIMEOUT_MS`（默认 30s、上限 600s；本次 Qwen 批用了 190000）并在 pooled keep-alive 连接被对端关闭（ECONNRESET/EPIPE/UND_ERR_SOCKET）时重试一次；`RootDb.allPageVectors` 按 256 行分页（1994×4096 维向量经 pg-sync 会超过 32MB JSON 响应上限而截断）并加 30s 进程内缓存（写入/删除即失效）。`vectors.test.js` + `embed-gate.test.js` 13/13 通过。
- 多语言解析（2027-01-01）：`src/code-index.ts` 用 `@ast-grep/lang-python@0.0.7` 与 `@ast-grep/lang-go@0.0.7` 动态注册 Python/Go，抽取 class/function/method/struct/interface/type 与 import/call/reference 边；Python 相对导入与 Go import 后缀路径可解析到仓库内文件。`src/test/code-memory.test.ts` 新增 polyglot 测试（4 文件，Python 2 / Go 2，验证 imports/contains/calls 边），7/7 通过（真实 PG，Mac 本地）。
- 图检索的口径：默认 `graphRanking: "ego"` 从融合结果 top 5 的 keyword/vector 命中起跳（不要求精确符号名），按边权 × 每跳 decay 传播，最多 3 跳；`graphRanking: "ppr"` 是 2027-01-02 加入的可选更重图检索（加权 seed 先验的 personalized PageRank，默认 `damping=0.65`、最多 60 次幂迭代、top 12 seed；非 relational 查询沿用 ego 的「已有命中只标注不降分」规则），当前 A3 仅比 ego 高 0.004 NDCG（relational caller 4→3），未采用为默认；旧口径 `graphRanking: "legacy"` 才以**精确符号名 token**（或向量种子）锚定、只做 1–2 跳实体锚定扩展，描述型查询不乱扩。三者都在问题明确问「谁调用/调用方」时提升 callers，普通标识符查询不挤掉符号本身；graph 作为独立 RRF 面参与融合，避免 100 个弱关键词候选把它淹没。


### 领域配方真实文档评测 `yongyi domain-eval`

`bench/domain-eval.json` 是从真实领域解决方案实例抽取的 `memory-domain-eval/1` 快照：finance（investment-research）、legal（law-workbench）、erp、content（content-production）以及 research（同一投研实例的时点快照切片，按 `research-snapshot` 剖面声明 snapshot/revision + desk 可见性）。每域带 `source_instance`、`source_path` 与源文件 `source_sha256`，收录该域真实页面的正文与领域元数据（domain/relation/audience），并配 3 条锚点题；共 5 域、15 题。每域另带 `qa_cases`（问题 + 参考答案 + 证据路径）供端到端答案评测使用。

```bash
yongyi domain-eval bench/domain-eval.json --k 5 --out bench/domain-eval-report.json
```

评测在隔离临时 root 内声明对应配方、写入语料、调用 `recallWithProfile`，输出 hit@1 / hit@k / MRR / recall@k、admitted/excluded 与 `retrieval_face: "profile keyword recall (recallWithProfile)"`。当前结果（`bench/domain-eval-report.json`）：15/15 hit@1、MRR=1、recall@k=1。**口径限制**：这是「配方过滤 + 关键词面」的连续中文锚点题，不代表语义泛化或向量质量；semantic/vector 消融另见 LongMemEval preference 与 code-memory A3。

### 领域端到端答案评测 `scripts/domain-qa.mjs`

`bench/domain-eval.json` 的每域 `qa_cases` 加上 `bench/code-qa.json`（5 道代码符号问答题）组成 20 题领域答案评测：领域快照在临时 root 里按 `domain-qa` 的方式做「问题分词 term-OR 关键词召回 + `evaluateMemoryProfile` 过滤」（中文按二字切分并过滤停用词；不依赖向量），取 top-k 页面正文作上下文；代码题直接对 live root 的代码符号图执行 `codeRecall` keyword 召回。传入 `--code-src-root`（或 `FD_MEMORY_QA_CODE_SRC_ROOT`）时，代码题上下文会按符号签名在本地源码检出中定位并读取完整符号体（带前导注释），弥补代码索引 400 字摘要与滞后行号；不传则退化为索引摘要。answer 与 judge 均为 `deepseek-v4.1-flash`（`domain-answer-batch/1`、`domain-judge-batch/1`，temperature 0；每域一次批量回答 + 一次批量判定，JSON 数组解析失败时自动回退逐题独立调用）。报告 `memory-domain-qa-report/1` 记录数据集 sha256、模型、prompt 版本、每题预测/判定/检索路径/证据命中。当前结果：20 题 19 对、`qa_accuracy=0.95`、0 errors / 0 judge_unparsed、`evidence_hit_rate=1`；五个领域快照各 3/3（15/15），代码 4/5（0.8，`code-qa-1` 判定未通过）。支持 `--only-domains code --merge <report>` 增量重跑单个域并合并已有报告。

```bash
FD_QA_BASE_URL=http://127.0.0.1:15721 FD_QA_API_KEY=<api-key> \
FD_MEMORY_QA_CODE_ROOT=<live-root> FD_MEMORY_DATA=<live-data-dir> \
  npm run domain-qa -- --k 5 --concurrency 2 --code-src-root <repo-parent-dir> --out bench/domain-qa-report.json
```

**口径限制**：领域快照 QA 的检索面是词项 OR（不是 `recallWithProfile` 的整串短语匹配，后者会因自然语言中文整句无法命中而只测到检索失败）；`evidence_hit_rate` 只表示 top-k 是否包含参考答案所在页，最终以 LLM judge 的 `qa_accuracy` 为主。代码 QA 只测 keyword 召回面（检索命中 5/5，但答案不是 vector/graph 消融结果，那由 A3 `code-eval` 报告覆盖）；live 代码索引已于 2027-01-02 刷新为 258 文件 / 2015 符号 / 2015 向量（行号与 main 对齐），但符号 `snippet` 仍只存 400 字，因此 QA 上下文需 `--code-src-root` 补完整符号体，否则 `code-qa-4/5` 这类细节题会因截断答不出。

### 跨领域评测矩阵 `yongyi eval-matrix`

`yongyi eval-matrix [--longmemeval FILE] [--domain FILE] [--domain-qa FILE] [--code FILE] [--out bench/memory-eval-matrix.json]` 把报告归一成 `memory-eval-matrix/1`：LongMemEval-S 端到端 QA（含 evidence hit@k / recall@k）、领域检索（finance/legal/erp/content/research）、领域端到端问答（5 域 + code）、代码检索（mechanism variants）；然后给出 `coverage` 与 `gaps`。它不做模型调用，可在长跑 QA 期间随时重建；未传 `--domain-qa` 或报告不存在时，answer_qa 仍如实记为 `missing`。

矩阵报告落盘 `bench/memory-eval-matrix.json`；长跑 `k=10` 报告生成后无需改代码，重新执行命令即自动优先读取 k=10 报告。
当前（2027-01-02）矩阵已重建：LongMemEval-S k=10 500 题、295 正确、`qa_accuracy=0.590`、0 errors / 0 judge_unparsed、evidence hit@k=0.962、recall@k=0.906；领域检索 5 域 15 题 15/15（hit@1/MRR/recall=1）；领域答案评测 20 题 19 对、`qa_accuracy=0.95`（5 域各 3/3，code 4/5）；代码检索 active `keyword+vector+graph` 18 题 hit@10=0.944、NDCG@10=0.784、MRR=0.733（刷新后 258 文件 / 2015 符号 / 2015 Qwen 向量）。coverage：long-memory-dialogue/finance/legal/erp/content/research/code 全部 `covered`，`gaps=[]`。

> 2027-01-02 冷扫描性能：`/digest` 的关键词候选扫描改走 `distillCandidatesDetailedAsync`（`fs/promises` 异步列目录/读页，`src/distill.ts`），避免旧 wiki 数千页文件同步扫描阻塞 HTTP 事件循环；同步 `distillCandidatesDetailed` 保留给 CLI/测试，异步结果与其逐项一致（`src/test/distill-output-contract.test.ts`）。

### LongMemEval-S 偏好子集消融（2027-01-01 实测）

`scripts/longmemeval-qa.mjs` 增加 `--semantic`（需 `FD_MEMORY_SEMANTIC_URL` / `FD_MEMORY_SEMANTIC_KEY`，语义召回面为 LLM 查询扩展 + 重排）与 `--question-type <type>` 过滤；报告记录 `semantic`、`question_type_filter` 与 `retrieval_face`。同一 `single-session-preference` 30 题（数据集 sha256 `d6f21ea9…a442`，answer/judge 均为 `deepseek-v4.1-flash`，全部 0 error / 0 judge_unparsed）四组真实结果见 `bench/longmemeval-s-pref-ablation.json`：

| 变体 | QA 正确 | QA 准确率 | 答案 session 命中 | 平均喂入摘录 |
|---|---:|---:|---:|---:|
| keyword k=5（基线） | 12/30 | 0.400 | 17/30 | 5 |
| keyword k=10 | 20/30 | 0.667 | 25/30 | 10 |
| semantic k=10（LLM 扩展+重排，仅返回重排选中项） | 17/30 | 0.567 | 23/30 | 3.07 |
| semantic k=10（重排后按原候选补足到 limit） | 20/30 | 0.667 | 25/30 | 5.93 |

结论：**k=5→10 是可复现的增益（+0.267）**；语义面（LLM 扩展+重排）首轮只返回约 3 条摘录导致 -0.10，`semanticRecall` 改为「重排结果在前、剩余 keyword 候选补到 limit」后追平到 20/30（5 题翻转获益、5 题翻转变差），相对 keyword k=10 没有净增益。因此 preference 题型的默认建议是 **keyword k=10**，semantic 保留为可声明机制，但不把「语义召回提升偏好 QA」写成已证实结论。报告：`bench/longmemeval-s-pref-keyword-k10.json`、`bench/longmemeval-s-pref-semantic-k10-filtered.json`、`bench/longmemeval-s-pref-semantic-k10.json`、`bench/longmemeval-s-pref-ablation.json`。

### LongMemEval-S 全量错题归因与 k=10 检索上限（2027-01-01 离线分析）

`scripts/longmemeval-analysis.mjs` 把全量 500 题 k=5 QA 报告（0.684，342/500）与 470 题 k=5/10 检索明细逐题连接，输出 `bench/longmemeval-s-error-analysis.json` / `.md`（schema `longmemeval-error-analysis/1`）。非 abstention 的 153 道错因：`context_present_answer_wrong` 141（92.2%，k=5 已命中仍答错）、`retrieval_only_at_10` 4（k=10 检索上限）、`retrieval_miss_k10` 8、`retrieval_record_missing` 0；abstention 30 题（25 对 / 5 错）单列。**口径**：`k10_qa_executed=false`，k=10 端到端 QA 未实跑，`k10_retrieval_upside=4` 只是检索可达上限，不是 k=10 QA 分数。数据 sha256、复跑命令与下一步 `scripts/longmemeval-qa.mjs --k 10` 模板见 `docs/memory-recipes/longmemeval-k10-attribution.md`。

### LongMemEval-S 全量 k=10 端到端 QA（2027-01-02 实测）

`bench/longmemeval-s-qa-k10-report.json` 是 LongMemEval-S 500 题（含 30 道 `_abs` abstention）在 k=10 下的官方口径端到端 QA（answer/judge 均为 `deepseek-v4.1-flash`，数据 sha256 `d6f21ea9…a442`，official-answer/1 + official-judge/1，检索面 keyword/ILIKE term-OR）：

| 指标 | k=5（`bench/longmemeval-s-qa-report.json`） | k=10（`bench/longmemeval-s-qa-k10-report.json`） |
|---|---:|---:|
| QA correct / total | 342/500 | 295/500 |
| qa_accuracy | 0.684 | 0.590 |
| errors / judge_unparsed | 0 / 0 | 0 / 0 |
| abstention | 25/30 | 13/30 |
| evidence hit@k / recall@k | 0.916 / 0.830 | 0.962 / 0.906 |

k=10 按题型：single-session-user 63/70（0.900）、multi-session 56/133（0.421）、single-session-preference 10/30（0.333）、temporal-reasoning 60/133（0.451）、knowledge-update 51/78（0.654）、single-session-assistant 55/56（0.982）。`k10_retrieval_upside` 的 4 题 `09d032c9` / `c18a7dc8` / `gpt4_e061b84f` / `gpt4_59149c78` 在 k=10 端到端 QA 中仍全部答错（检索命中增加没有转化为正确率）；k=5→10 整体从 0.684 降至 0.590（87 题对→错、40 题错→对，净 -47），全量上不支持「k 更大必然更好」。**口径注**：本次 k=10 运行期间网关对长 prompt 偶发忽略 `reasoning_effort=none` 只返回 `reasoning_content`；本地 bridge 禁止把 `reasoning_content` 当答案文本，并对 reasoning-only 回复重试/放大 token 预算，最终 0 error / 0 unparsed；污染首轮报告已备份，不纳入结果。报告已提交，矩阵 `bench/memory-eval-matrix.json` 已切到本报告。

## 后续可加的机制（不属于当前已实现范围）

`vector`、`graph`（`page_links` 共享实体一跳/两跳）、`temporal`（`as_of`）已登记并接入 `memory_query profile=`（`src/profile-recall.ts`，测试 `src/test/memory-mechanisms.test.ts`）。
代码符号图索引（`src/code-index.ts`，ast-grep AST 抽 defines/contains/calls/references/imports）与 `code-repo` 召回（`src/code-recall.ts`，测试 `src/test/code-memory.test.ts`）已落地 A1。
仍属后续：聚合/计数、衰减加权排序——每个新原语都要先登记到 `RECALL_MECHANISMS`、在剖面里可声明，并在它针对的题型上给出对照增益（例如 `bench/longmemeval-s-qa-report.json` 的 `single-session-preference` 子集）。

五个急需领域（金融 / 法律 / ERP / 编程代码 / 自媒体）的现状盘点、方案设计与机制原语缺口见 `domain-memory-solutions.md`（Tide change `memory-knowledge-fabric-m3`）。

### 领域记忆确定性校验原语（2027-01-01）

四个领域配方此前只验证了「能召回/画像」，没有验证「记忆内容在业务判断上正确」。`src/domain-verify.ts` 新增四个纯函数校验器：`verifyFinanceRestatement`（数值/单位/期间/口径复算）、`verifyLegalCitations`（法规生效/废止/替代状态与引文逐字校验）、`verifyErpReadOnlyAction`（只读策略、关账期间、审批、unknown effect fail-closed）、`verifyContentPreferences`（跨会话最新偏好与同时间戳冲突）。它们不联网、不读 DB，由上层采集事实后调用；契约、finding code 表与边界见 `docs/memory-recipes/domain-verifiers.md`。fixture 报告 `bench/domain-verify-report.json`（`schema: domain-verify-report/1`）由 `scripts/domain-verify.mjs` 生成：22/22 通过（四域正反例），单测 `src/test/domain-verify.test.ts` 18 个用例通过。接入生产写路径尚未完成。
