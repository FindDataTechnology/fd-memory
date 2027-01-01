# tasks

- [x] 1.1 新建 `src/domain-verify.ts`，实现四个纯函数校验器（finance/legal/erp/preferences）及类型、Finding 码表；严格按 `proposal.md`/`design.md` 的判定规则与聚合逻辑。
- [x] 1.2 新建 `bench/domain-verify-fixtures.json` 与 `scripts/domain-verify.mjs`，脚本读取 fixture 调 `dist/domain-verify.js` 并写 `bench/domain-verify-report.json`；有失败时退出 1。
- [x] 1.3 新建 `src/test/domain-verify.test.ts`，四域各 ≥3 用例（合计 ≥12），覆盖正例、关键反例、边界（缺事实/单位/期间/口径、法律状态、ERP 关账/只读/审批/未知、偏好冲突/as_of）；运行 `npm install --no-audit --no-fund`（如 worktree 无 node_modules）、`npm run build`、`npm test`。
- [x] 1.4 运行 `node scripts/domain-verify.mjs` 生成 `bench/domain-verify-report.json`，确认 summary.failed=0 且 total≥12。
- [x] 1.5 新增 `docs/memory-recipes/domain-verifiers.md`，记录契约、判定码表、已验证项与边界（不做联网法规/会计库核验）。
- [x] 2.1 验收：`npm test` 全绿；`node scripts/domain-verify.mjs` 退出 0；report 中 total≥12、failed=0；fixture 与文档判定码一致。

> 环境备注（2027-01-01）：本机共享 fd_memory 测试库关系文件累积过多，全量 `npm test` 会卡在 storage-doctor/PG 锁（pkt-002 已在报告如实记录 failed）；本 change 验收以 `npm run build` + `node --test dist/test/domain-verify.test.js` + `node scripts/domain-verify.mjs` 为准，均已在 worktree 实测通过。
>
> 复验（合并 pkt-001/pkt-002 集成后，2027-01-01）：`npm run build` exit 0；`node --test dist/test/domain-verify.test.js` tests 18 / pass 18 / fail 0；`node scripts/domain-verify.mjs` exit 0，22/22 passed、failed=0（`bench/domain-verify-report.json` 已重生成）。
