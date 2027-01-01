# Domain verifiers（领域记忆确定性校验原语）

`src/domain-verify.ts` 提供四个**纯函数、可 JSON 序列化、无 IO/无网络**的领域校验器，补上「召回对了」到「事实/约束正确」之间缺失的一层。它们不读取数据库，也不调用 LLM：输入由上层领域 recipe 从记忆页面/业务系统采集，校验器只按确定规则给 `pass | fail | insufficient_evidence` 或 `allow | deny` 与 finding code。

对应 Tide change：`memory-domain-verifiers`（story `us-mkf-domain-memory`）。

## 契约与判定

### 1. 金融数值复算 `verifyFinanceRestatement`

输入 `{ checks, facts, tolerance? }`，输出 `{ verdict, findings, computed }`。

- `checks[]`: `id`, `op` (`sum|difference|product|ratio`), `operands[]`（引用 `facts[].id`）, `claimed`, `unit`, `period`, `basis?`, `as_of?`, `scale?`。
- `facts[]`: `id`, `value`, `unit`, `period`, `basis?`, `as_of?`, `source?`。
- 规则：operand 缺失/非有限数 → `insufficient_evidence`；`unit`/`period`/`basis` 不匹配 → `fail`；`as_of` 早于 fact 的 `as_of` → `stale_fact` fail；缺 fact `as_of` → `insufficient_evidence`；`ratio` 要求两个同单位 operand，`unit` 只能是 `ratio` 或 `%`（`%` 结果 ×100），分母 0 → fail；重算结果乘 `scale`（默认 1）后与 `claimed` 比较，容差 `max(tolerance, |computed|*tolerance)`，默认 `1e-6`。
- 聚合：任一 check fail → 整体 `fail`；否则任一 insufficient → `insufficient_evidence`；否则 `pass`。`computed[checkId]` 为 `number | null`。

### 2. 法律引证校验 `verifyLegalCitations`

输入 `{ as_of, citations[], registry[] }`，输出 `{ verdict, findings }`。

- `citation`: `statute`, `article?`, `quote?`；`registry`: `statute`, `article?`, `text?`, `effective_from`, `effective_to?`, `repealed?`, `superseded_by?`。
- 查找精确匹配 `statute`（cit 提供 `article` 时要求 registry 同 article）；找不到 → `citation_not_found` fail；`as_of` 早于 `effective_from` → `not_yet_effective`；晚于 `effective_to` → `expired`；`repealed` → `repealed`；`superseded_by` 非空 → `superseded`；提供 `quote` 但 `text` 缺失 → `quote_missing_source` insufficient；trim 后 quote 不是 text 连续子串 → `quote_mismatch` fail。
- 多条 citation：任一 fail → fail；无 fail 且有 insufficient → insufficient_evidence；否则 pass。

### 3. ERP 只读动作 `verifyErpReadOnlyAction`

输入 `{ action, policy }`，输出 `{ decision, findings }`。

- `action`: `name`, `effect` (`read|write|unknown`), `period {id,status}` (`open|closed`), `approval?` (`approved|pending|rejected|null`)；`policy`: `{ readOnly, writeRequiresApproval }`。
- `read` → allow；`unknown`（或缺失）→ deny `unknown_effect_fail_closed`（fail-closed）。
- `write` 固定优先级：`read_only_policy` → `closed_period_write` → `approval_required`；全部满足才 allow。

### 4. 内容偏好一致性 `verifyContentPreferences`

输入 `{ statements[], as_of? }`，输出 `{ preferences, conflicts, verdict }`。

- `statement`: `key`, `value`, `polarity` (`like|dislike|avoid|require`), `session`, `at`, `source?`。
- `as_of` 存在时过滤 `at > as_of`；每 key 取最新 `at`；同一 `at` 不同 `value/polarity` → error `conflicting_preferences`，verdict=`conflict`，胜者按 `session` 字典序最后者（确定性）；同 `at` 同值无冲突；被覆盖的旧值记 warn `superseded_preference`，不阻止 `pass`。

## Finding code 表

`FINDING_CODES` 是单一事实源（`src/domain-verify.ts`），测试断言每个 code 都有描述：

| code | 领域 | 级别 | 含义 |
|---|---|---|---|
| `missing_fact` | finance | error | operand id 不在 facts（insufficient_evidence） |
| `invalid_fact` | finance | error | fact.value 非有限数（insufficient_evidence） |
| `missing_fact_as_of` | finance | error | 检查有 as_of 但 fact 无 as_of（insufficient_evidence） |
| `stale_fact` | finance | error | fact.as_of 晚于 check.as_of（fail） |
| `unit_mismatch` | finance | error | 单位不匹配（fail） |
| `period_mismatch` | finance | error | 期间不匹配（fail） |
| `basis_mismatch` | finance | error | 口径不匹配（fail） |
| `division_by_zero` | finance | error | ratio 分母为 0（fail） |
| `invalid_operands` | finance | error | 操作数数量不符合 op（fail） |
| `invalid_op` | finance | error | 未知 op（fail） |
| `value_mismatch` | finance | error | 重算值与 claimed 差超过容差（fail） |
| `citation_not_found` | legal | error | registry 无匹配法规/条款（fail） |
| `not_yet_effective` | legal | error | as_of 早于生效日（fail） |
| `expired` | legal | error | as_of 晚于失效日（fail） |
| `repealed` | legal | error | 已废止（fail） |
| `superseded` | legal | error | 已被替代（fail） |
| `quote_missing_source` | legal | error | 有引文但 registry 无原文（insufficient_evidence） |
| `quote_mismatch` | legal | error | 引文不是原文连续子串（fail） |
| `unknown_effect_fail_closed` | erp | error | effect 非 read/write，按 fail-closed 拒绝 |
| `read_only_policy` | erp | error | 只读策略下拒绝写入 |
| `closed_period_write` | erp | error | 已关账期间拒绝写入 |
| `approval_required` | erp | error | 需要审批但未 approved |
| `conflicting_preferences` | preferences | error | 同 key 同时间戳不同 value/polarity 冲突 |
| `superseded_preference` | preferences | warn | 旧偏好被新偏好覆盖（非阻断） |
| `invalid_statement` | preferences | error | 畸形偏好语句被跳过并标记冲突 |
| `invalid_date` | common | error | 不可解析的 ISO 日期（按 insufficient/fail 处理） |

## 验证

- 单元测试：`node --test dist/test/domain-verify.test.js`（18 个用例，覆盖四域正例/关键反例/边界）。
- Fixture 报告：`npm run build && node scripts/domain-verify.mjs` 读取 `bench/domain-verify-fixtures.json`（22 个 case），写 `bench/domain-verify-report.json`（`schema: domain-verify-report/1`，`summary.failed` 必须为 0）。

## 边界（未验证/非目标）

- 校验器**不做真实法规库、会计科目映射、行情或 ERP 系统联网核验**；事实/条文/期间/审批状态由上层采集并承担来源真实性。
- `verifyFinanceRestatement` 只验证给定事实的算术/口径一致性，不判断 fact 本身是否符合会计准则。
- `verifyLegalCitations` 只做 registry 快照上的有效性与引文逐字校验，不覆盖司法解释/案例/跨境法域规则。
- 尚未接入生产写路径、HTTP/MCP 或各领域 recipe 的自动调用；接入点与真实业务验收留给后续 change。
- 偏好冲突胜者是确定性规则（session 字典序最后者），不声称语义上「更正确」。
