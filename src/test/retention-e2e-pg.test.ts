// ── distill 被显式关闭时，retention 必须真的驱逐（端到端，真 PG）
//
// 2026-12-19 用户口径：「蒸馏关掉后 retention 一条都不驱逐」是一个真问题。
// 单元层（observe-retention.test.ts）已钉住 `planProjectRetention` 的判据；
// **这个文件钉的是它真的落地**：走 `pruneObservations(apply:true)`，看页真的
// 从 PG 里消失、冷归档真的收到文件。
//
// 为什么要端到端再钉一遍：判据对但接线断，是这一仓反复栽过的形态
//（「判据有了、调用方没有」）。`distillEnabled` 这个参数如果没人传，单元测试
// 全绿而线上照旧冻结——所以这里从 StoreRoot 起、到归档目录落盘止。

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { planProjectRetention, pruneObservations, retentionConfig } from "../retention.js";

const DAY = 86_400_000;
const PG_URL = process.env.FD_MEMORY_PG_URL;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function seed(): { root: StoreRoot; rootKey: string; archive: string } {
  const data = mkdtempSync(join(tmpdir(), "fdm-e2e-ret-"));
  dirs.push(data);
  const rootKey = `u-e2e-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
  const root = new StoreRoot(data, rootKey);
  // 5 条 40 天前的观察页（超窗）
  for (let i = 0; i < 5; i++) {
    const rel = root.writePage("default", "observations", `o${i}`, newPage("observation", `观察 ${i}`, `正文 ${i}`));
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?")
      .run(new Date(Date.now() - 40 * DAY).toISOString(), rel);
  }
  // 一条未消费的观察：游标停在 0，这是「蒸馏关掉后永久冻结」的形态
  root.db.addObservation({
    session_id: "s1", agent: "a", event: "stop", tool: null, summary: "x",
    created_at: new Date().toISOString(), project: "default",
  });
  return { root, rootKey, archive: join(data, "archive") };
}

test("蒸馏开启：游标保护挡住驱逐（candidates=0，一条不删）", { skip: PG_URL ? false : "FD_MEMORY_PG_URL 未设置" }, () => {
  const { root, rootKey, archive } = seed();
  const cfg = retentionConfig({ FD_MEMORY_ARCHIVE_DIR: archive });
  const plan = planProjectRetention(root, "default", cfg, Date.now(), { distillEnabled: true });
  assert.equal(plan.candidates.length, 0, "蒸馏开启时不得驱逐未消化的材料");
  assert.equal(plan.blocked_by_cursor, 5, "被游标挡住的条数必须点名");

  const rep = pruneObservations(root, rootKey, cfg, { apply: true, distillEnabled: true });
  assert.equal(rep.evicted_total, 0, "一条都不该真的被删");
  assert.equal(root.db.countObservationPages("default"), 5, "PG 里的页必须还在");
});

test("蒸馏显式关闭：超窗页真的被驱逐并进冷归档（PG 行消失 + 归档有文件）", { skip: PG_URL ? false : "FD_MEMORY_PG_URL 未设置" }, () => {
  const { root, rootKey, archive } = seed();
  const cfg = retentionConfig({ FD_MEMORY_ARCHIVE_DIR: archive });

  const plan = planProjectRetention(root, "default", cfg, Date.now(), { distillEnabled: false });
  assert.equal(plan.candidates.length, 5, "蒸馏关闭后超窗页必须可驱逐");

  const rep = pruneObservations(root, rootKey, cfg, { apply: true, distillEnabled: false });
  assert.equal(rep.evicted_total, 5, "5 条都必须真的被驱逐");
  assert.equal(root.db.countObservationPages("default"), 0, "PG 里不能再有观察页");

  // 归档是恢复路径，必须真的收到文件（否则「驱逐」等于丢数据）
  const dayDirs = existsSync(archive) ? readdirSync(archive) : [];
  assert.ok(dayDirs.length > 0, `冷归档目录必须存在并收到内容：${archive}`);
  let files = 0;
  for (const d of dayDirs) {
    const p = join(archive, d);
    for (const sub of readdirSync(p)) {
      const q = join(p, sub);
      try { files += readdirSync(q).length; } catch { /* 文件，不是目录 */ }
    }
  }
  assert.ok(files > 0, "冷归档里必须有被驱逐页的文件");
});
