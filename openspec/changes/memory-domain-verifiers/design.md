# Design: memory-domain-verifiers

## 通用约定

```ts
export type Verdict = "pass" | "fail" | "insufficient_evidence";
export type Decision = "allow" | "deny";
export interface Finding {
  code: string;
  severity: "error" | "warn";
  message: string;
  ref?: string;
}
```

- 纯函数，不读环境/文件/DB；输入输出可 JSON 序列化；不得抛异常处理业务错误（缺字段应返回 insufficient_evidence/fail，编程错误除外）。
- 所有金额/数值比较使用容差：`tolerance` 参数默认 `1e-6`，判定 `|computed - claimed| <= max(tolerance, Math.abs(computed) * tolerance)`（避免浮点误差误报）。
- ISO 时间比较用 `Date.parse`（非法日期 → fail/insufficient，不抛）；日期只比较到日或时间戳均可，字符串 ISO 比较与 Date.parse 二选一但同一模块一致。

## 1. 金融数值复算

```ts
export interface FinanceFact { id: string; value: number; unit: string; period: string; basis?: string; as_of?: string; source?: string; }
export interface FinanceCheck {
  id: string;
  op: "sum" | "difference" | "product" | "ratio";
  operands: string[];
  claimed: number;
  unit: string;
  period: string;
  basis?: string;
  as_of?: string;
  scale?: number; // 重算结果乘以 scale 后与 claimed 比较；默认 1
}
export function verifyFinanceRestatement(input: {
  checks: FinanceCheck[];
  facts: FinanceFact[];
  tolerance?: number;
}): { verdict: Verdict; findings: Finding[]; computed: Record<string, number | null> };
```

规则：
- 每个 check 的 operands 按 id 查 facts；缺任一项 → finding `missing_fact`(error)，computed[id]=null，该 check 计入 insufficient；继续校验其他 check。
- op 操作数数量：sum/product/difference 需 ≥2 个（difference 依次相减），ratio 需恰好 2 个且 denominator ≠ 0（否则 `division_by_zero`）。
- 每个 operand 的 unit 必须等于 check.unit（ratio 除外：ratio 要求两个 operand 单位相同且 claimed 无单位/可按 `rate`/`%`/`ratio` 接受，为简化规定 ratio 的 unit 必须等于 `"ratio"` 或 `"%"`，若 % 则重算值 ×100）；period 必须等于 check.period；若 check.basis 提供则每个 fact.basis 必须等于 check.basis（缺失视为不匹配）；as_of 提供则不晚于 check.as_of（若有）且 fact.as_of 必须存在才可比较？规则：若 check.as_of 存在，fact.as_of 缺失 → `missing_fact_as_of` insufficient；fact.as_of > check.as_of → `stale_fact` fail。
- 计算：sum=Σ；difference=first-rest；product=Π；ratio=first/second（unit "%" 时 ×100）；乘以 scale (默认1)。
- 与 claimed 比较；不匹配 → `value_mismatch` fail。
- 聚合：任一 fail → verdict fail；否则任一 insufficient → insufficient_evidence；否则 pass。

## 2. 法律引证校验

```ts
export interface LegalCitation { statute: string; article?: string; quote?: string; }
export interface LegalRegistryEntry { statute: string; article?: string; text?: string; effective_from: string; effective_to?: string | null; repealed?: boolean; superseded_by?: string | null; }
export function verifyLegalCitations(input: { as_of: string; citations: LegalCitation[]; registry: LegalRegistryEntry[] }): { verdict: Verdict; findings: Finding[] };
```

匹配：statute 精确 + article 若 citation.article 提供则必须相等（registry.article 可缺省表示整部法，但 citation.article 有值时 registry.article 必须等值）。多个匹配时取有效条目优先? 简化：找到任一完全匹配即可；若只找到同 statute/article 但状态不满足的记录，按该记录给 state finding。判定码：`citation_not_found`, `not_yet_effective`, `expired`, `repealed`, `superseded`, `quote_missing_source`, `quote_mismatch`。

## 3. ERP 只读动作校验

```ts
export interface ErpAction { name: string; effect: "read" | "write" | "unknown"; period: { id: string; status: "open" | "closed" }; approval?: "approved" | "pending" | "rejected" | null; }
export interface ErpPolicy { readOnly: boolean; writeRequiresApproval: boolean; }
export function verifyErpReadOnlyAction(input: { action: ErpAction; policy: ErpPolicy }): { decision: "allow" | "deny"; findings: Finding[] };
```

- effect=read → allow（即便 closed/readOnly；无 finding 或 info 不算 finding）。
- effect=unknown → deny `unknown_effect_fail_closed`。
- effect=write：
  - policy.readOnly=true → deny `read_only_policy`；
  - period.status=closed → deny `closed_period_write`；
  - policy.writeRequiresApproval=true 且 action.approval !== "approved" → deny `approval_required`（approval pending/rejected/null 都拒）；
  - 否则 allow。
- 多条 deny 可同时记录（例如 readOnly 且 closed 都记）或按固定优先级只记首条；**固定优先级**：unknown > read_only_policy > closed_period_write > approval_required，测试按这个断言。

## 4. 内容偏好抽取一致性

```ts
export interface PreferenceStatement { key: string; value: string; polarity: "like" | "dislike" | "avoid" | "require"; session: string; at: string; source?: string; }
export function verifyContentPreferences(input: { statements: PreferenceStatement[]; as_of?: string }): {
  preferences: Record<string, { value: string; polarity: string; at: string; session: string }>;
  conflicts: Finding[];
  verdict: "pass" | "conflict";
};
```

- as_of 存在时过滤 `at > as_of` 的陈述；at 相等则按 session 字典序升序，**后者胜**（确定性），并在冲突检测中记录 `conflict_same_timestamp`（warn）？为了让 verdict 更有信号：同一 key 同一 at 但 value/polarity 不同 → finding error `conflicting_preferences`，verdict="conflict"；同 key 不同 at 被覆盖只记 warn `superseded_preference`，不影响 verdict pass。若同一 at 同值则正常胜出。
- 输出 preferences 按 key 排序（对象插入顺序稳定），conflicts 数组按 key 排序。

## 脚本与报告

`scripts/domain-verify.mjs`：
- `import { ... } from "../dist/domain-verify.js"`（先 `npm run build`）。
- 读取 `bench/domain-verify-fixtures.json`，格式：
```json
{ "schema": "domain-verify-fixtures/1", "cases": [ { "id": "fin-sum-pass", "domain": "finance", "kind": "finance", "input": {...}, "expect": { "verdict": "pass" } }, ... ] }
```
- 对 kind=finance/legal/preferences 比较 expect.verdict；erp 比较 expect.decision；写 `bench/domain-verify-report.json` `{schema:"domain-verify-report/1", generated_at, summary:{total,passed,failed}, cases:[...]}`；failed>0 退出 1。

## 测试计划（≥12 用例）

- finance：sum 正确 pass；单位不匹配 fail；未提供 fact insufficient；ratio 正确/% ×100；basis 不匹配 fail；stale fact fail（≥5）。
- legal：生效中+引文匹配 pass；not_found fail；not_yet_effective fail；superseded/repealed fail；quote mismatch fail；quote 无原文 insufficient（≥5）。
- erp：read allow；closed write deny；readOnly write deny；write open+approved允许（policy.readOnly false）；unknown deny；approval required deny（≥5）。
- preferences：最新覆盖旧值 pass；同时间戳冲突 conflict；as_of 过滤未来；同值同时间不冲突（≥4）。
