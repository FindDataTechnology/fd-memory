// ── CJK 召回：3 字符以上的中文查询必须能找到含该词的页（2026-12-19 实测 0 行）
//
// 线上形态：`pages_fts` 用 fts5 `tokenize='trigram'`。trigram 对拉丁文是
// 「每 3 个字符一个 token」，对 CJK 理论上按字符切，但**查询侧**被包成短语
// `"计量单位"`——FTS5 把引号内当**连续短语**精确匹配：必须整串一字不差地连着
// 出现，中间夹空格/标点/换行就 miss。中文文档惯常写成「计量 单位」「计量、单位」，
// 于是「召回质量差」的真实形态是**召回为零**，不是排序不准。
//
// 判据（本文件钉的）：
//   1. 页里写着 `计量单位`，查 `计量单`（3 字前缀）必须能找到它；
//   2. 页里写着 `计量 单位`（中间有空格），查 `计量单位` 必须能找到它
//      （这是中文最常见的书写形态，也是线上 miss 的那一类）；
//   3. 拉丁文短语匹配不受影响（`project boundary` 仍精确可查）；
//   4. 负例：库里没有的词仍必须返回 0 行（不能为了召回而把什么都捞回来）。

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

function root(): StoreRoot {
  const d = mkdtempSync(join(tmpdir(), "fdm-cjk-"));
  dirs.push(d);
  return new StoreRoot(d, "u-cjk");
}

const search = (r: StoreRoot, q: string, limit = 10) => {
  const meta: { total?: number } = {};
  const rows = r.db.searchPages(q, limit, ["default"], undefined, meta, {});
  return { rows, total: Number(meta.total ?? rows.length) };
};

test("3-char CJK prefix finds the page that contains the full word", () => {
  const r = root();
  r.writePage("default", "notes", "units", newPage("note", "计量单位 规范", "本文说明计量单位的定义与换算。"));
  const got = search(r, "计量单");
  assert.equal(got.total, 1, `查「计量单」应命中含「计量单位」的页，实得 total=${got.total}`);
  assert.equal(got.rows.length, 1);
});

test("CJK query matches across spaces/punctuation in the body (the real miss)", () => {
  const r = root();
  r.writePage("default", "notes", "spaced", newPage("note", "口径说明", "计量 单位 与 口径 的关系，见附录。"));
  const got = search(r, "计量单位");
  assert.equal(got.total, 1, `「计量单位」应命中正文里的「计量 单位」，实得 total=${got.total}`);
});

test("latin phrase search keeps working (no regression)", () => {
  const r = root();
  r.writePage("default", "notes", "bound", newPage("note", "boundary", "the project boundary also filters knowledge search hits"));
  assert.equal(search(r, "project boundary").total, 1);
  assert.equal(search(r, "boundary").total, 1);
});

test("negative arm: a term that is not in the store still returns zero", () => {
  const r = root();
  r.writePage("default", "notes", "units", newPage("note", "计量单位 规范", "本文说明计量单位的定义与换算。"));
  assert.equal(search(r, "量子纠缠").total, 0, "库里没有的词必须 0 行——不能为了召回把什么都捞回来");
  assert.equal(search(r, "quantum").total, 0);
});
