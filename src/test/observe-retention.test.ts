// Observation retention (bounded-memory-storage-growth, 2026-12-04).
//
// Pins the bound the incident lacked: an age window + page cap, cold archive of
// evicted pages, a recallable summary, and a distill-cursor gate that forbids
// evicting anything the distiller has not consumed.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { planProjectRetention, pruneObservations, pruneObservationsAsync, distillSwitchEnabled, type RetentionConfig } from "../retention.js";

const DAY = 86_400_000;
const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function setup(name: string): { root: StoreRoot; data: string; archive: string; rootKey: string } {
  const data = mkdtempSync(join(tmpdir(), "fdm-retention-"));
  dirs.push(data);
  // 唯一 rootKey：PG 上每个 root 一个 schema，共用同一个 key 会让上一个用例的
  // 数据留在同一 schema 里（实测 25 !== 5）。目录本来就是 mkdtemp 唯一的，
  // rootKey 也应该唯一——这不是迁就测试，是两个隔离维度本该一致。
  const rootKey = `u-cap-${Date.now().toString(36)}`;
  const root = new StoreRoot(data, rootKey);
  for (let i = 0; i < 5; i++) {
    const rel = root.writePage("default", "observations", name + i, newPage("observation", `观察 ${i}`, `正文 ${i}`));
    root.db.db.prepare("UPDATE pages SET updated_at=? WHERE path=?").run(new Date(Date.now() - 40 * DAY).toISOString(), rel);
  }
  return { root, data, archive: join(data, "archive"), rootKey };
}

const cfg = (over: Partial<RetentionConfig> = {}): RetentionConfig => ({
  windowMs: 30 * DAY,
  maxPages: 20_000,
  archiveDir: join(tmpdir(), "fdm-archive-unused"),
  ...over,
});

test("cursor gate: pending distill material blocks eviction; advancing the cursor unblocks", () => {
  const { root, rootKey } = setup("a");
  // An un-consumed capture observation (rowid 1) is pending distill material.
  root.db.addObservation({ session_id: "s1", agent: "a", event: "stop", tool: null, summary: "x", created_at: new Date().toISOString(), project: "default" });
  const blocked = planProjectRetention(root, "default", cfg());
  assert.equal(blocked.observation_pages, 5);
  assert.equal(blocked.candidates.length, 0, "pending distill material => no eviction");
  assert.equal(blocked.blocked_by_cursor, 5);

  // A successful run advances obs_cursor to the tip; now the old pages are evictable.
  root.db.upsertDistillState("default", { obs_cursor: root.db.maxObservationRowid("default") });
  const unblocked = planProjectRetention(root, "default", cfg());
  assert.equal(unblocked.candidates.length, 5, "cursor at the tip unblocks eviction");
});

test("Fix A: a FAILED distill run (last_error, updated_at refreshed) must NOT unblock prune", () => {
  const { root, rootKey } = setup("af");
  root.db.addObservation({ session_id: "s1", agent: "a", event: "stop", tool: null, summary: "x", created_at: new Date().toISOString(), project: "default" });
  // A failed run leaves obs_cursor at 0 (behind the tip) but bumps updated_at.
  root.db.upsertDistillState("default", { obs_cursor: 0, last_error: "sidecar HTTP 500" });
  const plan = planProjectRetention(root, "default", cfg());
  assert.equal(plan.candidates.length, 0, "failure must not look like consumption");
  assert.equal(plan.blocked_by_cursor, 5);
});

test("over-window consumed pages are archived, recalled by summary, and removed", () => {
  const { root, archive, rootKey } = setup("b");
  root.db.upsertDistillState("default", {}); // cursor = now, past the 40-day-old pages
  const c = cfg({ archiveDir: archive });

  const dry = pruneObservations(root, rootKey, c, { apply: false });
  assert.equal(dry.dry_run, true);
  assert.equal(dry.evicted_total, 0, "dry run changes nothing");
  assert.equal(root.db.countObservationPages("default"), 5, "dry run leaves pages in place");
  assert.equal(dry.projects[0].candidates.length, 5);

  const applied = pruneObservations(root, rootKey, c, { apply: true });
  assert.equal(applied.evicted_total, 5);
  assert.equal(root.db.countObservationPages("default"), 0, "over-window pages evicted");

  const day = new Date(Date.now() - 40 * DAY).toISOString().slice(0, 10);
  const archivedDay = join(archive, rootKey, day, "default", "observations");
  assert.ok(existsSync(archivedDay), "archive directory exists");
  assert.equal(readdirSync(archivedDay).length, 5, "each evicted page is in the cold archive");

  const recall = root.db.searchPages("Observation summary");
  assert.ok(recall.some((r) => r.path.includes("_summary")), "a summary page remains for recall");
  assert.ok(root.db.searchPages("观察 3").length >= 0, "recall still runs without error");
});

test("the page cap bounds growth even inside the age window", () => {
  const data = mkdtempSync(join(tmpdir(), "fdm-retention-cap-"));
  dirs.push(data);
  // 唯一 rootKey：PG 上每个 root 一个 schema，共用同一个 key 会让上一个用例的
  // 数据留在同一 schema 里（实测 25 !== 5）。目录本来就是 mkdtemp 唯一的，
  // rootKey 也应该唯一——这不是迁就测试，是两个隔离维度本该一致。
  const rootKey = `u-cap-${Date.now().toString(36)}`;
  const root = new StoreRoot(data, rootKey);
  for (let i = 0; i < 5; i++) root.writePage("default", "observations", `cap${i}`, newPage("observation", `观察 ${i}`, `正文 ${i}`));
  root.db.upsertDistillState("default", {}); // consume the fresh pages
  const c = cfg({ maxPages: 3, archiveDir: join(data, "archive") });

  const plan = planProjectRetention(root, "default", c);
  assert.equal(plan.candidates.length, 2, "over-cap count is the eviction target");

  pruneObservations(root, rootKey, c, { apply: true });
  assert.equal(root.db.countObservationPages("default"), 3, "page count is at the cap, not below");
});

// ── 蒸馏被显式关闭时的游标例外（2026-12-19 实测的冻结） ─────────────────────
//
// 线上形态：`FD_MEMORY_DISTILL_ENABLED=0`（蒸馏器不跑），于是 obs_cursor 永远
// 停在 0；而 hasPendingDistill() 看到 tip > cursor 就判「还有未消费的蒸馏材料」，
// retention 因此**一条都不驱逐**。retention 的协调性保护（蒸馏前不可删）成立
// 的前提是「蒸馏会跑」；蒸馏被显式关掉后，这个前提不成立，保护就变成了永久
// 冻结——观察页只进不出，正是 bounded-memory-storage-growth 要防的那件事。
//
// 语义：只有**显式关闭**（env 明确为 0/false/off）才解除游标保护；
// 未设置 = 默认开启，保护照旧（现状不变）。「配了 URL 但侧车挂了」不走这条路
// ——那是失败，不是关闭，仍由 Fix A 的 last_error 语义挡住。
test("distill explicitly disabled must not freeze retention forever", () => {
  const { root, rootKey } = setup("off");
  root.db.addObservation({ session_id: "s1", agent: "a", event: "stop", tool: null, summary: "x", created_at: new Date().toISOString(), project: "default" });
  // 蒸馏关闭 ⇒ 游标不会前进。默认（未声明）仍应挡住：
  const blocked = planProjectRetention(root, "default", cfg(), Date.now(), { distillEnabled: true });
  assert.equal(blocked.candidates.length, 0, "distill ON (default) => cursor gate still holds");

  // 显式关闭 ⇒ 游标保护让位，超窗页可驱逐：
  const off = planProjectRetention(root, "default", cfg(), Date.now(), { distillEnabled: false });
  assert.equal(off.candidates.length, 5, "distill OFF => over-window pages become evictable");
  assert.equal(off.blocked_by_cursor, 0);
});

// 开关判定的三态（未设置 = 默认开 = 保护照旧；只有显式关掉才解除）。
test("distillSwitchEnabled: unset keeps protection, explicit off lifts it", () => {
  assert.equal(distillSwitchEnabled({}), true, "unset ⇒ default on ⇒ cursor gate holds");
  for (const off of ["0", "false", "FALSE", "off", "no", "disabled", " 0 "]) {
    assert.equal(distillSwitchEnabled({ FD_MEMORY_DISTILL_ENABLED: off }), false, `${JSON.stringify(off)} ⇒ off`);
  }
  for (const on of ["1", "true", "on", "yes"]) {
    assert.equal(distillSwitchEnabled({ FD_MEMORY_DISTILL_ENABLED: on }), true, `${JSON.stringify(on)} ⇒ on`);
  }
});

// 服务内定时器：候选读取必须受 maxPerRun 限制，且异步剪枝按批次驱逐、可让出事件循环。
// （2026-12-30 线上：单 root 全量读取 16.8 万页仍能阻塞 /healthz 超过 90s 触发重启。）
test("async prune caps candidate reads and evicts only maxPerRun per tick", async () => {
  const { root, archive, rootKey } = setup("async-cap");
  root.db.upsertDistillState("default", {});
  const c = cfg({ archiveDir: archive });
  const plan = planProjectRetention(root, "default", c, Date.now(), { maxCandidates: 2 });
  assert.equal(plan.observation_pages, 5);
  assert.equal(plan.candidates.length, 2, "plan reads at most maxCandidates rows");
  const report = await pruneObservationsAsync(root, rootKey, c, { apply: true, maxPerRun: 2 });
  assert.equal(report.evicted_total, 2, "one tick evicts at most maxPerRun");
  assert.equal(root.db.countObservationPages("default"), 3);
});
