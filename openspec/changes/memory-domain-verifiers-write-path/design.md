# Design: memory-domain-verifiers-write-path

## 模块

`src/domain-write-gate.ts`（纯函数，无 IO）：

```ts
export const DOMAIN_WRITE_GATE_SCHEMA = "domain-verification-gate/1";
export const DOMAIN_WRITE_GATE_DOMAINS = ["finance", "legal", "erp", "preferences"] as const;
export const DOMAIN_WRITE_GATE_MODES = ["enforce", "record"] as const;

export interface DomainWriteGateRecord {
  schema: "domain-verification-gate/1";
  domain: DomainWriteGateDomain;
  mode: "enforce" | "record";
  passed: boolean;
  verdict?: string;   // finance/legal/preferences
  decision?: string;  // erp
  findings: Finding[];
  checked_at: string;
}

export type DomainWriteGateResult =
  | { ok: true; record: DomainWriteGateRecord }
  | { ok: false; error: { code: "invalid_verification" | "unknown_verification_domain" | "invalid_verification_mode" | "domain_verification_error" | "domain_verification_failed"; message: string; record?: DomainWriteGateRecord } };

export function evaluateDomainWriteGate(raw: unknown, opts?: { now?: string }): DomainWriteGateResult;
export function domainWriteGateHttpStatus(code: string): number; // failed=422, verifier error=500, else 400
```

判定：

- 非普通对象、`domain` 非字符串、`input` 缺失或非普通对象、`mode` 非字符串 → `invalid_verification`。
- 未知 domain → `unknown_verification_domain`；未知 mode → `invalid_verification_mode`（即使 mode 非法也先校验，均 fail-closed）。
- 分派：finance→`verifyFinanceRestatement`（pass 才 passed）；legal→`verifyLegalCitations`（pass）；erp→`verifyErpReadOnlyAction`（allow）；preferences→`verifyContentPreferences`（pass；`conflicts` 映射为 `findings`）。
- 校验器抛异常 → `domain_verification_error`（500），不放行。
- 未通过时：`mode === "enforce"` 返回 `domain_verification_failed` + record；`mode === "record"` 返回 ok + record（`passed:false` 保留 findings）。
- `checked_at` 默认当前 UTC ISO；测试可注入 `now` 固定值。

## HTTP 接入（`src/http.ts` `/pages/write`）

- body 类型增加 `verification?: unknown`；在 `newPage(...)` 之前调用 gate。
- gate 失败：`res.writeHead(domainWriteGateHttpStatus(code))`，JSON `{error, message, ...(record ? {domain_verification: record} : {})}`，不建页不写盘。
- gate 通过：`extra.domain_verification = record`（`newPage` 写进 frontmatter），201 JSON 追加 `domain_verification`。
- 未传 `verification`：不调用 gate，响应 shape 保持 `{path, created:true}` 不变。

## MCP 接入（`src/mcp.ts` `memory_write_page`）

- inputSchema 顶层新增 `verification`（`domain` enum、`input` object、`mode` enum；required `domain`,`input`）。不塞进 `metadata`，因为 `normalizeMetadata` 只接受标量/标量数组，嵌套对象会被丢弃/拒绝。
- handler 在 `writePage` 前调用 gate；失败 `return err(code, {message, ...(record?{domain_verification:record}:{})})`，不写页、不 notify。
- 成功：`extra.domain_verification = record`；`text({...})` 在普通返回与 `domain_hint` 分支都按条件展开 `domain_verification`，未传时字段不出现。

## 测试（`src/test/domain-write-gate.test.ts`）

- 纯函数：四域通过判定（含固定 `checked_at`）、enforce 拒绝 finance/erp/preferences（检查 finding code 与 422 映射）、record 模式 `passed:false` + findings、畸形/未知 domain/坏 mode 的 fail-closed 错误码。
- MCP：真实 `TokenStore` + `StoreRoot` + `buildTools`；失败 `isError:true`、notes 目录文件数不变；成功 frontmatter `domain_verification` 持久化；record 模式落页且 `passed:false`；未知 domain 拒绝；不带 verification 响应无该字段。
- HTTP：真实 `Service` + `createServer` + platform token；失败 422 且 `readPageByRel` 为空；通过 201 且页面 frontmatter 存在；record 模式 201 且 `passed:false`/`decision:"deny"`；未知 domain 400 不落页。

## 兼容与风险

- 完全 opt-in，旧调用方零影响。
- 校验器只验证调用方给的 `input`；系统不会自动从页面正文抽取事实，来源真实性仍由上层 recipe 负责（文档边界已写明）。
