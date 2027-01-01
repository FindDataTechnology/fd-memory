# tasks

- [x] 1.1 新建 `src/domain-write-gate.ts`：封装四域校验器分派、`domain-verification-gate/1` 记录、enforce/record 语义、畸形/未知输入 fail-closed、HTTP 状态码映射。
- [x] 1.2 接入 HTTP `POST /pages/write`（`src/http.ts`）：可选 `verification`、失败拒绝且不落页、通过/record 写 frontmatter 并在 201 返回记录；不传时保持旧响应。
- [x] 1.3 接入 MCP `memory_write_page`（`src/mcp.ts`）：schema 增加顶层 `verification`、handler 写前 gate、失败 `err()` 不落页、成功带 `domain_verification`（含 `domain_hint` 分支）。
- [x] 1.4 新建 `src/test/domain-write-gate.test.ts`：纯函数 4 域 + fail-closed + record 模式；MCP/HTTP 真实入口拒绝不落页、通过落页并持久化、record 模式写 `passed:false`。
- [x] 1.5 更新 `docs/memory-recipes/domain-verifiers.md`：新增写路径接入章节（语义表、schema、示例、错误码）并更新边界条目。
- [x] 2.1 验收：`npm run build` 通过；`node --test dist/test/domain-write-gate.test.js` 全绿（7/7，2027-01-02 本机实测）；文档/acceptance/verification A2/蓝图同步。
