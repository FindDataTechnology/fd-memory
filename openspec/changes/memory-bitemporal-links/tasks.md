# memory-bitemporal-links — Tasks

## 1. 时态

- [ ] 1.1 `superseded_edges` 迁移（superseded_at + backfilled）；写路径盖时间；存量回填。
  > 判据：写 B 取代 A 后边上有 superseded_at；迁移旧库后存量行 backfilled=1 且有可解释时间。

- [ ] 1.2 `memory_query`/`memory_recent` 的 `as_of` 视角。
  > 判据：A@t1、B@t2（supersede A）；as_of=t1 返回 A 并带 superseded_by；as_of>t2 只返回 B；无 as_of 行为与旧版一致（负例）。

## 2. 链接网络

- [ ] 2.1 `page_links` 表 + 实体抽取 + 写路径自动链接。
  > 判据：两页含同一 change 名 → 双向边存在且 evidence=该键；无共同实体 → 无边（负例）。

- [ ] 2.2 读面 `with_links` 一跳扩散 + supersede 链解析。
  > 判据：读任一页可拿到邻居；邻居已被取代时解析到最新活页并标 via。

## 3. 验收

- [ ] 3.1 组合场景端到端（写→改→as-of 问→链接走查）。
