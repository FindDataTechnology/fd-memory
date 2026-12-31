// Shared-schema bootstrap concurrency — 2026-12-31.
//
// 全量测试（几十个测试进程同时起 root）里抓到过：`ensureSchema` 的
// `CREATE OR REPLACE FUNCTION memory.fd_meta_text` 在两个进程同时首启时撞
// 系统目录同一行，报 `tuple concurrently updated`，retryRaw 5 次重试全撞后
// 抛出，整个用例红。修复是给 bootstrap 段套一把会话级 advisory lock
// （fd-memory-schema-bootstrap），让不同进程的首启串行化。
//
// 这里直接起 N 个**独立进程**同时 new StoreRoot —— 同进程内 mutex 掩盖不了
// 跨进程竞争，只有真进程能复现。每个子进程走完整 ensureSchema + applySchema，
// 都必须 exit 0 且 stderr 不含 tuple concurrently updated / concurrent。

import { test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { hasPg, pgUrl } from "./pg-helpers.js";

const execFileP = promisify(execFile);
const STORE_URL = new URL("../store.js", import.meta.url).href;

test(
  "N fresh processes boot the shared schema at once → all succeed, none hits tuple concurrently updated",
  { skip: !hasPg() },
  async () => {
    const N = 8;
    const script = `
      const { StoreRoot } = await import(${JSON.stringify(STORE_URL)});
      const { mkdtempSync, rmSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const i = Number(process.argv[2]);
      const dir = mkdtempSync(join(tmpdir(), "fd-boot-race-"));
      try {
        const root = new StoreRoot(dir, "u-boot-race-" + process.pid + "-" + i);
        root.db.purgeRootData();
        root.db.close();
      } finally {
        rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      }
    `;
    const results = await Promise.all(
      Array.from({ length: N }, (_, i) =>
        execFileP(process.execPath, ["--input-type=module", "-e", script, String(i)], {
          env: { ...process.env, FD_MEMORY_PG_URL: pgUrl() },
          timeout: 60_000,
        }).then(
          (r) => ({ ok: true as const, stderr: r.stderr }),
          (e) => ({ ok: false as const, stderr: `${e.stderr ?? ""}\n${e.message ?? e}` }),
        ),
      ),
    );
    const failed = results.filter((r) => !r.ok);
    assert.equal(
      failed.length,
      0,
      `${N} concurrent fresh boots must all succeed; failures:\n${failed.map((f) => f.stderr.slice(0, 400)).join("\n---\n")}`,
    );
    for (const r of results) {
      assert.ok(!/tuple concurrently updated/i.test(r.stderr), `bootstrap raced: ${r.stderr.slice(0, 300)}`);
    }
  },
);
