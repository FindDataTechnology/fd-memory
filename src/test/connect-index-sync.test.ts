// 回归（2026-12-19）：connect/index/sync.ts 的增量查询曾用 SQLite 的
// json_extract(metadata,'$.description_hash')；PG-only 之后线上定时任务
// com.finddata.yongyi-index-sync 一跑就报
//   function json_extract(text, unknown) does not exist
// 走的是 launchd 日志才发现的（单测没覆盖 syncIndex）。这里钉住三件事：
// 第一次写索引页、第二次靠读回 description_hash 全部跳过、源删了索引页被退休。

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { hasPg } from "./pg-helpers.js";
import { syncIndex } from "../connect/index/sync.js";

test("syncIndex reads description_hash back from PG (incremental skip) and retires disappeared entries", { skip: !hasPg() }, () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-idx-sync-"));
  const src = join(data, "srcmem");
  try {
    mkdirSync(src, { recursive: true });
    const mem = (name: string, description: string) =>
      `---\nname: ${name}\ndescription: ${description}\ntype: project\n---\n正文 ${name}\n`;
    writeFileSync(join(src, "alpha.md"), mem("alpha", "第一条记忆"));
    writeFileSync(join(src, "beta.md"), mem("beta", "第二条记忆"));

    const root = new StoreRoot(data, "u-idxsync");
    const sources = [{ harness: "zcode", dirs: [src] }];

    const r1 = syncIndex(root, "default", sources);
    assert.equal(r1.written, 2, "first sync writes both index pages");
    assert.equal(r1.unchanged, 0);

    // 第二次：description 未变 → 必须读回 description_hash 才能全跳过。
    // json_extract 残留时这里会抛错（而它在 PG 上报错前 r1 也可能先炸）。
    const r2 = syncIndex(root, "default", sources);
    assert.equal(r2.written, 0, "unchanged descriptions are skipped via description_hash");
    assert.equal(r2.unchanged, 2);

    // 改一条 → 只重写那一条
    writeFileSync(join(src, "alpha.md"), mem("alpha", "第一条记忆（改）"));
    const r3 = syncIndex(root, "default", sources);
    assert.equal(r3.written, 1);
    assert.equal(r3.unchanged, 1);

    // 删一条 → 索引页被退休
    unlinkSync(join(src, "beta.md"));
    const r4 = syncIndex(root, "default", sources);
    assert.equal(r4.removed, 1);
    assert.equal(r4.written, 0);
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
