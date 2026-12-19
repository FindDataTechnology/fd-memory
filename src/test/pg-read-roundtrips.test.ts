// ── 一次读 = 一次往返（2026-12-19 线上「POST /mcp 30–56 秒」的根因）
//
// 病灶：`notePagesRetrieved` 原来对**每个结果行**调用一次 `stmt.run(p)`。在
// PgClient 上每次 run 都是一次**同步 worker 往返**（worker_threads + Atomics）。
// limit=50 就是 50 次串行往返：本地 PG 每次 ~0.3ms 看不出来，跨网络每次 ~100ms
// 就是 5 秒；多面叠加就是那条 30–56 秒。
//
// 判据（本文件钉的）：一次 `searchPages(limit=50)` 的同步往返次数必须是
// **常数级**（不随结果行数增长），而不是 N。
//
// 怎么数往返：PgClient 的每次 prepare/exec 是一次往返。数它需要接缝——用
// `__pgRoundTrips()` 计数器（PgClient 内维护，测试读它）。

import { test, before, after, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { __pgRoundTrips, __resetPgRoundTrips } from "../pg-sync.js";

const PG_URL = process.env.FD_MEMORY_PG_URL;
const skip = PG_URL ? false : "FD_MEMORY_PG_URL 未设置（判不出，不当作通过）";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function rootWithPages(n: number): StoreRoot {
  const d = mkdtempSync(join(tmpdir(), "fdm-rtt-"));
  dirs.push(d);
  const root = new StoreRoot(d, `u-rtt-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`);
  for (let i = 0; i < n; i++) {
    root.writePage("default", "notes", `p${i}`, newPage("note", `note ${i} marker`, `body ${i} marker`));
  }
  return root;
}

test("a read with 50 hits costs a constant number of round-trips (not 50)", { skip }, () => {
  const root = rootWithPages(60);

  // 先测 limit=10 与 limit=50 的往返差：如果按行收费，两者会差 40 次。
  __resetPgRoundTrips();
  const small = root.db.searchPages("marker", 10);
  const rtt10 = __pgRoundTrips();

  __resetPgRoundTrips();
  const big = root.db.searchPages("marker", 50);
  const rtt50 = __pgRoundTrips();

  assert.equal(small.length, 10, "limit=10 应返回 10 行");
  assert.equal(big.length, 50, "limit=50 应返回 50 行（语料足够）");

  const extra = rtt50 - rtt10;
  console.log(`[rtt] limit=10 -> ${rtt10} round-trips; limit=50 -> ${rtt50}`);
  assert.ok(
    extra <= 2,
    `往返次数随行数增长：limit 10→50（+40 行）多花了 ${extra} 次往返。` +
      " 一次读必须是一次往返（批量 UPDATE ... = ANY），否则跨网络时会变成几十秒。",
  );
});
