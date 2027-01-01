---
story: us-mkf-domain-memory
domain: domain-verifiers-write-path
---
# Proposal: memory-domain-verifiers-write-path

## Why

`memory-domain-verifiers` 交付了四个确定性校验原语，但它们此前只是可单独调用的库，没有接入任何线上写路径：HTTP `/pages/write` 与 MCP `memory_write_page` 仍然谁传什么就写什么。领域记忆「召回得到」不等于「事实/约束正确」，声明已接入就必须让线上写入口真正跑校验并留下可审计的判定记录。

## What Changes

1. 新增 `src/domain-write-gate.ts`：把 finance/legal/erp/preferences 四个校验器包装成写入门禁。
   - 输入 `verification: { domain, input, mode? }`，`domain` ∈ `finance|legal|erp|preferences`，`mode` ∈ `enforce`（默认）| `record`。
   - 输出统一记录 `{ schema: "domain-verification-gate/1", domain, mode, passed, checked_at, verdict?/decision?, findings }`。
   - 畸形请求、未知 domain、未知 mode、非对象 input 一律 fail-closed 返回错误（两种 mode 都不放行写入）。
   - enforce 下 fail/conflict/deny 返回 `domain_verification_failed` 并带失败记录；record 下放行但持久化 `passed:false` 记录。
   - 映射 HTTP 状态：`domain_verification_failed` → 422，校验器异常 → 500，其余参数错误 → 400。
2. HTTP `POST /pages/write`（`src/http.ts`）：body 增加可选 `verification`；写前调用 gate，失败按状态码返回 `{error, message, domain_verification?}` 且不落页；通过/记录模式将记录写入 frontmatter `domain_verification`，201 响应附带 `domain_verification`。不传 `verification` 时响应与旧版逐字节一致。
3. MCP `memory_write_page`（`src/mcp.ts`）：inputSchema 增加可选 `verification`（独立参数，`metadata` 只允许标量/标量数组）；写前调用 gate，失败 `err(code, {message, domain_verification?})` 不落页；成功写 `extra.domain_verification` 并在返回 JSON 中带上 `domain_verification`；不传时保持旧响应形状。
4. 测试 `src/test/domain-write-gate.test.ts`（7 个用例）：四域通过判定、enforce 拒绝并带 findings（422）、record 模式保留失败记录、畸形输入 fail-closed；MCP 与 HTTP 两条真实入口的「拒绝不落页 / 通过落页并持久化 / record 模式落失败记录 / 未知 domain 拒绝」。
5. 文档 `docs/memory-recipes/domain-verifiers.md`：新增「写路径接入」章节（语义表、记录 schema、HTTP/MCP 示例、错误码），更新边界条目。
6. 蓝图 `memory-knowledge-fabric.yaml`：`us-mkf-domain-memory` 增加 scenario A2（写入门禁）并链接本 change，版本升 13。

## 非目标

- 不自动改写各领域 recipe 的采集逻辑来自动补 `verification`；不接真实法规库/会计系统。
- 不改动未携带 `verification` 的既有写入行为与响应形状。
- 不做批量迁移历史页面的 frontmatter。

## 判据

- `npm run build` 通过；`node --test dist/test/domain-write-gate.test.js` 全绿。
- HTTP 422 拒绝不落页、201 通过写记录、record 模式写 `passed:false`；MCP 同样语义且有测试。
- 文档、acceptance、verification 绑定（A2）与蓝图同步。
