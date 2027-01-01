---
story: us-mkf-domain-memory
domain: domain-verifiers
---
# Proposal: memory-domain-verifiers

## Why

四个领域记忆 recipe 目前主要是「召回/画像偏好」：`domain-eval` 验证的是 profile keyword recall，不等于业务判断正确。领域记忆最容易出错的是**事实口径与约束**：

- 金融：同一指标在错误期间/单位/口径下被复述，或数值加减乘除算错；
- 法律：引用了不存在/未生效/已失效/已被替代的条款，或引文与条文不一致；
- ERP：在关账期间写数、无审批写数、或未知工具效果未 fail-closed；
- 自媒体（内容偏好）：跨会话偏好冲突，旧偏好覆盖新偏好或同时间戳不确定。

这些校验是确定性的、可单测的，应当先行沉淀成通用校验原语，供各领域 recipe 调用，避免把「记忆召回」当成「事实正确」。

## What Changes

新增纯函数模块 `src/domain-verify.ts`，导出四个校验器（输入/输出均为可 JSON 序列化对象，不读 DB、不联网）：

1. `verifyFinanceRestatement(input)`：
   - 输入 `checks[]`（id、op: sum|difference|product|ratio、operands 引用 facts id、claimed number、unit、period、basis?、as_of?、scale?）与 `facts[]`（id、value、unit、period、basis?、as_of?、source?）；
   - 规则：operand 缺失 → `insufficient_evidence`；单位/期间/口径不匹配 → `fail`（code: unit_mismatch / period_mismatch / basis_mismatch）；按 op 重算（ratio 分母为 0 → fail）；与 claimed 差异超过 tolerance（默认 1e-6 相对或绝对）→ `fail`（value_mismatch）；全部通过 → `pass`；
   - 输出 `{verdict, findings, computed: Record<checkId, number|null>}`。
2. `verifyLegalCitations(input)`：
   - 输入 `as_of`（ISO date）、`citations[]`（statute、article?、quote?）、`registry[]`（statute、article?、text?、effective_from、effective_to?、repealed?、superseded_by?）；
   - 规则：找不到匹配 → fail `citation_not_found`；as_of 早于 effective_from → fail `not_yet_effective`；晚于 effective_to 或 repealed → fail `expired_or_repealed`；superseded_by 非空 → fail `superseded`；提供 quote 且 registry.text 为空 → `insufficient_evidence`；quote 不是 text 连续子串（trim 后精确）→ fail `quote_mismatch`；否则 pass；
   - 输出 `{verdict, findings}`（多条 citation 时任一 fail 即整体 fail；有 insufficient 且无 fail 时为 insufficient_evidence）。
3. `verifyErpReadOnlyAction(input)`：
   - 输入 `action`（name、effect: read|write|unknown、period: {id,status: open|closed}、approval?: approved|pending|rejected|null）与 `policy`（readOnly: boolean、writeRequiresApproval: boolean）；
   - 规则：effect=read → allow；effect=unknown → deny `unknown_effect_fail_closed`；effect=write：policy.readOnly → deny `read_only_policy`；period.status=closed → deny `closed_period_write`；policy.writeRequiresApproval 且 approval!=approved → deny `approval_required`；否则 allow；
   - 输出 `{decision: "allow"|"deny", findings}`。
4. `verifyContentPreferences(input)`：
   - 输入 `statements[]`（key、value、polarity: like|dislike|avoid|require、session、at ISO、source?）、`as_of?`；
   - 规则：忽略 at > as_of 的陈述；同一 key 取最新 at（相同 at 不同 value/polarity → `conflict` finding，确定性按 session 字典序最后者获胜或标记 unresolved；需在文档与测试固定行为）；输出 `{preferences: Record<key,{value,polarity,at,session}>, conflicts: Finding[], verdict: "pass"|"conflict"}`；被覆盖的旧值记 warn `superseded_preference`（不阻止 pass）。
5. 脚本 `scripts/domain-verify.mjs`：读取 `bench/domain-verify-fixtures.json`（内置四域正反例），调用 `dist/domain-verify.js`，写 `bench/domain-verify-report.json`（`schema: domain-verify-report/1`，含每 case 预期/实际、summary {total, passed, failed}）；有 failed 时退出 1。
6. 测试 `src/test/domain-verify.test.ts`：四域至少各 3 个用例（正例、关键反例、边界），合计 ≥12 个断言/用例；覆盖单位/期间/口径、legal 状态、ERP 关账/只读/审批、偏好冲突与 as_of。
7. 文档 `docs/memory-recipes/domain-verifiers.md`：契约、判定码表、边界（输入事实由上层采集，本校验器不做真实法规/会计库联网核验）。

## 非目标

- 不把校验器接进生产写路径/HTTP/MCP（下一步可按领域 recipe 绑定）。
- 不提供真实法规库、行情/会计科目映射或 LLM 判答。
- 不修改 index.ts 或 package.json（脚本用 `npm run build` 后直接 `node scripts/domain-verify.mjs` 运行）。

## 判据

- `npm test` 全绿，新增测试 ≥12 用例并覆盖四域正反例。
- `node scripts/domain-verify.mjs` 退出 0，report summary.failed=0 且 total≥12。
- 文档与代码判定码完全一致。
