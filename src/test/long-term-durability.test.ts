// Long-term durability (us-mkf-long-term-durability) — 2026-12-31.
//
// Blueprint: memory-knowledge-fabric
//   A1  a batch of old memories → restart + full index rebuild → recall is
//       identical entry by entry (same content fingerprint), zero differences
//   A2  the same batch → a truth migration into a fresh store → every page
//       keeps generated time, owner (主体), sources (出处) and fingerprint;
//       the migration report gives a per-page verdict
//   A3  one page lost in the migration → the durability check is red and
//       NAMES that page — every expected page is compared, never sampled
//
// Everything runs on a real StoreRoot + PG with pages stamped well in the past
// (frontmatter generated.at), so the rebuild/migration paths see the same
// "written long ago" shape the story describes.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import {
  wikiIdentities,
  ownerOf,
  migrateTruth,
  takeRecallSnapshot,
  diffRecallSnapshots,
  verifyDurability,
  fingerprintOf,
} from "../durability.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");

const TOPIC = "相机采购";

interface Fixture {
  home: string;
  root: StoreRoot;
  rootKey: string;
}

function freshRoot(tag: string, sameOwnerAs?: string): Fixture {
  PG();
  const home = mkdtempSync(join(tmpdir(), `fd-memory-durability-${tag}-`));
  // A migration moves the owner's memory to another store; the owner (主体)
  // stays the same, only the storage location changes.
  const rootKey = sameOwnerAs ?? `u-durability-${tag}-${Math.random().toString(36).slice(2)}`;
  const root = new StoreRoot(home, rootKey);
  root.ensureProject("default");
  return { home, root, rootKey };
}

function dispose(f: { home: string; root: StoreRoot }): void {
  try { f.root.db.purgeRootData(); } catch { /* best-effort teardown */ }
  try { f.root.db.close(); } catch { /* already closed */ }
  rmSync(f.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

// Three memories "written long ago": distinct generated.at stamps in 2025,
// each with an owner-side subject, a source session and a unique fingerprint.
const OLD = [
  { slug: "camera-2025-03", at: "2025-03-01T08:00:00.000Z", source: "session:sess-cam-mar", subject: "采购组", note: "三月：先看富士" },
  { slug: "camera-2025-07", at: "2025-07-01T08:00:00.000Z", source: "session:sess-cam-jul", subject: "采购组", note: "七月：改看索尼" },
  { slug: "camera-2025-11", at: "2025-11-01T08:00:00.000Z", source: "session:sess-cam-nov", subject: "采购组", note: "十一月：定了索尼 A7C2" },
];

function writeOldPages(root: StoreRoot): void {
  // Deliberately write in an order that is NOT the recency order (November
  // first, then March, then July): if a rebuild stamped "now" instead of the
  // page's own time, the reindex walk (== creation order) would produce a
  // different recall order — that is the defect A1 exists to catch.
  for (const p of [OLD[2], OLD[0], OLD[1]]) {
    const page = newPage("note", `${TOPIC} ${p.slug}`, `关于${TOPIC}的记录：${p.note}。`, {
      generated: { by: "process:fd-memory/0.1", at: p.at },
      sources: [p.source],
      metadata: { subject: p.subject },
    });
    root.writePage("default", "notes", p.slug, page);
  }
}

// --- A1: restart + full rebuild → identical recall -------------------------

test("after a restart and a full index rebuild, recall is identical entry by entry (same content fingerprint), zero differences", () => {
  const f = freshRoot("a1");
  try {
    writeOldPages(f.root);
    const queries = [TOPIC, "采购组"];
    const before = takeRecallSnapshot(f.root, queries, { limit: 10 });
    assert.equal(before.queries[0].results.length, 3, "the shared topic hits all three old pages");
    // recency order: November, July, March (index updated_at == generated.at)
    assert.deepEqual(
      before.queries[0].results.map((r) => r.path),
      ["default/notes/camera-2025-11.md", "default/notes/camera-2025-07.md", "default/notes/camera-2025-03.md"],
    );

    // The index carries the page's own generated.at, not the write-time "now".
    const stored = f.root.db.db.prepare("SELECT path, updated_at FROM pages WHERE path LIKE 'default/notes/camera-2025-%' ORDER BY path").all() as Array<{ path: string; updated_at: string }>;
    assert.deepEqual(
      stored.map((r) => r.updated_at),
      [OLD[0].at, OLD[1].at, OLD[2].at].map((s) => new Date(s).toISOString()),
    );

    // Service restart: drop the connection, reopen the same data dir, rebuild
    // the whole index from the wiki truth.
    f.root.db.close();
    const reopened = new StoreRoot(f.home, f.rootKey);
    const rebuilt = reopened.db.reindexFromWiki(reopened.wikiDir);
    assert.equal(rebuilt, 3, "rebuild indexed every page from the wiki");

    // ...and the rebuilt rows still carry the page's own generated.at.
    const storedAfter = reopened.db.db.prepare("SELECT path, updated_at FROM pages WHERE path LIKE 'default/notes/camera-2025-%' ORDER BY path").all() as Array<{ path: string; updated_at: string }>;
    assert.deepEqual(
      storedAfter.map((r) => r.updated_at),
      [OLD[0].at, OLD[1].at, OLD[2].at].map((s) => new Date(s).toISOString()),
      "a rebuild must not reset updated_at to now",
    );

    const after = takeRecallSnapshot(reopened, queries, { limit: 10 });
    const cmp = diffRecallSnapshots(before, after);
    assert.equal(cmp.compared, before.queries.reduce((n, q) => n + q.results.length, 0));
    assert.deepEqual(cmp.differences, [], "zero differences after restart + full rebuild");
    assert.equal(cmp.identical, true);
    assert.deepEqual(after.queries[0].results.map((r) => r.fingerprint), before.queries[0].results.map((r) => r.fingerprint));

    // tear down through the reopened handle (same root row key)
    f.root = reopened;
  } finally {
    dispose(f);
  }
});

// --- A2: truth migration keeps time / owner / sources / fingerprint --------

test("a truth migration into a fresh store keeps every page's generated time, 主体, 出处 and fingerprint — the report verdicts each page", () => {
  const from = freshRoot("a2src");
  const to = freshRoot("a2dst", from.rootKey);
  try {
    writeOldPages(from.root);
    const before = wikiIdentities(from.root.wikiDir, ownerOf(from.root));
    assert.equal(before.size, 3);

    const report = migrateTruth(from.root, to.root);
    assert.equal(report.schema, "memory-migration-report/1");
    assert.equal(report.ok, true, "migration report must be green when every page arrived intact");
    assert.equal(report.compared, 3);
    assert.equal(report.identical, 3);
    assert.equal(report.missing.length, 0);
    assert.equal(report.changed.length, 0);
    assert.equal(report.not_indexed.length, 0);
    assert.equal(report.pages.length, 3, "every page gets its own verdict row (no sampling)");

    for (const row of report.pages) {
      const src = before.get(row.path)!;
      assert.equal(row.verdict, "identical");
      assert.equal(row.fingerprint_after, src.fingerprint);
      assert.equal(row.fingerprint_before, src.fingerprint);
      assert.equal(row.generated_at, src.generated_at);
      assert.equal(row.owner, from.rootKey);
      assert.equal(row.subject, "采购组");
      assert.deepEqual(row.sources, src.sources);
      assert.deepEqual(row.changed_fields, []);
    }
    // the type/title/body fingerprint is the same content hash the source had
    const p3 = report.pages.find((p) => p.path.endsWith("camera-2025-11.md"))!;
    assert.equal(p3.fingerprint_after, fingerprintOf("note", `${TOPIC} camera-2025-11`, `关于${TOPIC}的记录：十一月：定了索尼 A7C2。\n`));

    // the migrated store can answer by recall in the same order as the source
    const srcSnap = takeRecallSnapshot(from.root, [TOPIC], { limit: 10 });
    const dstSnap = takeRecallSnapshot(to.root, [TOPIC], { limit: 10 });
    assert.equal(diffRecallSnapshots(srcSnap, dstSnap).differences.length, 0);
  } finally {
    dispose(from);
    dispose(to);
  }
});

// --- A3: a lost page turns the check red and is named ----------------------

test("a page lost in the migration turns the durability check red and names that page — every expected page compared, not sampled", () => {
  const from = freshRoot("a3src");
  const to = freshRoot("a3dst", from.rootKey);
  try {
    writeOldPages(from.root);
    const expected = wikiIdentities(from.root.wikiDir, ownerOf(from.root));
    const migrated = migrateTruth(from.root, to.root);
    assert.equal(migrated.ok, true);

    // One memory is lost during the move: its truth file is gone from the target.
    const lost = "default/notes/camera-2025-07.md";
    rmSync(join(to.root.wikiDir, lost), { force: true });

    const red = verifyDurability(expected, to.root);
    assert.equal(red.ok, false, "a lost page must make the durability check red");
    assert.deepEqual(red.missing, [lost]);
    assert.deepEqual(red.failed_pages, [lost], "the failed page is named");
    assert.ok(red.message.includes(lost), "the verdict names the page in its message");
    assert.equal(red.checked, expected.size, "every expected page was compared — no sampling pass");
    assert.equal(red.identical, expected.size - 1);
    assert.equal(red.schema, "memory-durability-report/1");

    // A green check on the intact store proves the red is from the loss, not a broken check.
    const green = verifyDurability(expected, from.root);
    assert.equal(green.ok, true);
    assert.equal(green.checked, expected.size);
    assert.equal(green.failed_pages.length, 0);
  } finally {
    dispose(from);
    dispose(to);
  }
});
