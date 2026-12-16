# handoff-lifecycle-closure — Tasks

## 1. 实现

- [x] 1.1 list 行带 age_hours/stale + overview 计数。
  > 判据：old open 交接 stale=true 且 age_hours 合理；新交接 stale 缺省；accept 后计数迁移（负例齐）。
  > 验证：bash -c 'grep -q "FD_MEMORY_HANDOFF_TTL_HOURS" src/mcp.ts && npm run build && node --test dist/test/handoff-lifecycle.test.js' → 3 pass / 0 fail；把 `stale: ageHours > ttlHours` 突变后 3 fail，还原后 3 pass。相邻 core/agent-memory-foundation/feed-mcp 71 pass。

## 2. 验收

- [ ] 2.1 review + strict validate。
