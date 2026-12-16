# memory-bitemporal-links — 双时态 + 页链接网络

（蓝图故事：paas-tide/product-blueprints/yongyi-memory.yaml `us-ym-temporal-truth`、`us-ym-links-network`）

## Why（对照世界顶级实现的差距，2026-12-17 实测复核）

1. **无时态**：`superseded_edges` 只记「谁被谁取代」，不记**何时**。`memory_query` 的
   `include_superseded` 只能全有或全无——回答不了「三个月前这个结论是什么」。
   Zep/Graphiti 的核心就是双时态（valid_from/valid_to + recorded_at）。
2. **无链接**：`pages` 有 supersedes 链，但没有页间关联。同一 change 号、同一实体在
   两页里出现，召回全靠全文相似度。A-MEM 的 Zettelkasten 式自动链接是公认解法。
3. 已有基座不用重造：`superseded_edges(superseded_id, by_path, project)`、
   `pages.updated_at`、`memory_query` 的 FTS 面都在，本 change 只加时间维度与一跳跃迁。

## What Changes

1. `superseded_edges` 加 `superseded_at TEXT` + `backfilled INTEGER DEFAULT 0`；
   写路径盖 `now()`；存量行用取代页的 `updated_at` 回填并标 `backfilled=1`。
2. `memory_query` / `memory_recent` 接受 `as_of`（ISO 时间）：返回「该时刻可见」的页
   ——`updated_at <= as_of` 且未被 `superseded_at <= as_of` 的边取代。返回行带
   `superseded_by`/`superseded_at`（as-of 视角仍活但在之后被取代时给出前瞻标注）。
   **负例**：不带 `as_of` 只返回现行版（等价旧行为，字节不变）。
3. 新表 `page_links(from_path, to_path, relation, evidence, created_at,
   UNIQUE(from_path,to_path,relation,evidence))`；写路径抽实体键（change 名、PR 号、
   backtick 路径、handoff id），对已含同键的页落双向边。
4. `memory_read_page` / `memory_query` 接受 `with_links`：一跳邻居并入结果；邻居若
   已被取代，沿 supersede 边走到最新的活页并标 `via`（链接不断链）。

## Out of Scope

- 不做图数据库/向量检索的替换；FTS+一跳扩散先行（规模验证后再谈）。
- 不改 `pack-memory` 投影面（消费方按需跟进）。
