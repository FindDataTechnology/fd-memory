# memory-bitemporal-links — Tasks

## 1. 时态

- [x] 1.1 `superseded_edges` 迁移（superseded_at + backfilled）；写路径盖时间；存量回填。
  > 判据：写 B 取代 A 后边上有 superseded_at；迁移旧库后存量行 backfilled=1 且有可解释时间。
  > 验证（1.1 card）：`bash -c 'grep -q "superseded_at" src/db.ts && npm run build && node --test dist/test/bitemporal.test.js'` → 11/11 绿（含负例「无取代→无边」、旧库迁移 backfilled=1）。
  > 追加（2.2 链解析缺口，本 card 补）：多跳 supersede 链解析到最新活页且 via 逐跳、环链 visited guard 不挂死、as-of 观测腿裁剪；三条均以突变（删链走/删 visited guard/HEAD db.ts）证过会红。

- [x] 1.2 `memory_query`/`memory_recent` 的 `as_of` 视角。
  > 判据：A@t1、B@t2（supersede A）；as_of=t1 返回 A 并带 superseded_by；as_of>t2 只返回 B；无 as_of 行为与旧版一致（负例）。
  > 验证（1.2 card）：`bash -c 'grep -q "as_of" src/mcp.ts && npm run build && node --test dist/test/bitemporal.test.js'` → 10/10 绿；基线 mcp.ts grep 计数 0（未修树必红）。

## 2. 链接网络

- [x] 2.1 `page_links` 表 + 实体抽取 + 写路径自动链接。
  > 判据：两页含同一 change 名 → 双向边存在且 evidence=该键；无共同实体 → 无边（负例）。
  > 验证（2.1 card，已在 3c1cafa 交付，本次复核）：`bash -c 'grep -q "page_links" src/db.ts && npm run build && node --test dist/test/page-links.test.js'` → 7/7 绿（含负例「无交集→0 边」、跨 project 不链）。

- [x] 2.2 读面 `with_links` 一跳扩散 + supersede 链解析。
  > 判据：读任一页可拿到邻居；邻居已被取代时解析到最新活页并标 via。
  > 验证（2.2 card）：`bash -c 'grep -q "with_links" src/mcp.ts && npm run build && node --test dist/test/page-links.test.js'` → 7/7 绿。
  > 补记（1.1 card 复核）：该判据不触达功能断言——`page-links.test.ts` 对 `with_links`/`readPageNeighbors` 的引用数为 0；`with_links` 的实现只在**未提交**的 `src/mcp.ts` 里（HEAD 命中数 0）。提交后形状（HEAD mcp.ts）下 bitemporal 11/11 仍绿，但 mcp 面本身仍待 2.2 自己的 card 落 commit。
  > 补记（2.2 mcp 面，本 card 补）：工具边界断言落 `src/test/bitemporal.test.ts` 两条（memory_read_page with_links 一跳+链解析+via+as_of、memory_query/memory_recent as_of 含 invalid_as_of 负例），13/13 绿；突变证过会红——删 `with_links` 分支 → 1 红，`asOfOf` 短路成 no-op → 2 红；还原后 13/13。
  > 补记（bl-memory-bitemporal-links--2.1 card，判据断链接口）：上面那条 gate 跑的是 `page-links.test.js`，而该文件当时对 with_links/readPageNeighbors 引用为 0 —— 判据走不到判事的一环（constraint ②）。本 card 把工具边界断言补进 gate 真跑的 `src/test/page-links.test.ts` 两条（with_links 一跳 D 解析+via+evidence、无交集→[] 负例、不存在路径→not_found 负例；as_of 早于取代→仍见 B 且 via=[]、非法 as_of→invalid_as_of），9/9 绿；突变证过会红——禁用 `supersederOf` → 1 红，删 `with_links` 分支 → 2 红；还原后 page-links 9/9 + bitemporal 13/13 = 22/22。

## 3. 验收

- [ ] 3.1 组合场景端到端（写→改→as-of 问→链接走查）。
