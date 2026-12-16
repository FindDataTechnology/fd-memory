# handoff-lifecycle-closure — 交接有始有终

（蓝图故事：paas-tide/product-blueprints/yongyi-memory.yaml `us-ym-handoff-closure`）

## Why（用户三支柱之「交接」，2026-12-17 实测复核）

`handoffs` 已有 open/claimed/cancelled 三态与 accept/cancel，但：

1. **无 TTL**：open 交接没有年龄概念。一份三天没人认领的交接在列表里和一分钟前的
   长得一样——「烂尾」不可见。
2. **无总览计数**：`memory_overview` 不含交接健康度；协调者无法一眼回答
   「现在有几份交接开着、几份滞留」。

## What Changes

1. `memory_handoff_list` 行携带 `age_hours`；超过 TTL（默认 72h，env
   `FD_MEMORY_HANDOFF_TTL_HOURS` 可调）的 open 交接带 `stale: true`。
2. `memory_overview` 新增 `handoffs: {open, stale, claimed, cancelled}` 聚合，
   计数随状态迁移实时变化（不是静态快照）。
3. **负例**：新交接不带 stale；accept 后 open 减一、claimed 加一。

## Out of Scope

- 不做自动过期删除（删除数据要人拍板）；stale 只是点名，处置仍由接手者 accept 或 cancel。
