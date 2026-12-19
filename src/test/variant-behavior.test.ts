import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newPage } from "../okf.js";
import type { PluginConfig } from "../plugins.js";
import {
  AppendOnlyLogStoragePlugin,
  GraphDbStoragePlugin,
  PgLocalStoragePlugin,
  PgSharedStoragePlugin,
  VectorAnnStoragePlugin,
} from "../plugins/storage-variants.js";
import {
  AnnOnlyRetrievalPlugin,
  BitemporalRetrievalPlugin,
  GraphVectorHybridRetrievalPlugin,
  StructureAwareRetrievalPlugin,
} from "../plugins/retrieval-variants.js";
import {
  CuratedSlicesFeedPlugin,
  EntityRelationDomainSchemaPlugin,
  InstrumentPartyCaseDomainSchemaPlugin,
  PrivateOnlyVisibilityPlugin,
  PublicCapableVisibilityPlugin,
  ReplaySlicesFeedPlugin,
  SessionTraceDomainSchemaPlugin,
} from "../plugins/auxiliary.js";

function cfg(dataDir: string, options: Record<string, unknown> = {}): PluginConfig {
  return {presetId: "test", pluginId: "variant", options, dataDir, rootKey: "u-var", identity: {kind: "person", namespace: "u/var"}};
}

function tmp() { return mkdtempSync(join(tmpdir(), "fdm-variants-")); }

test("storage variants are distinguishable backends", async () => {
  const data = tmp();
  try {
    // pg-shared: 与 pg-local 同一后端（PG 的并发由 MVCC 负责，无额外 pragma）。
    // SQLite 时代这里断言 PRAGMA journal_mode=wal；PG 没有 journal_mode，
    // 对应的「后端确实是 Postgres」证明是连上了一个真 PG server。
    const shared = new PgSharedStoragePlugin(cfg(data));
    await shared.initialize(cfg(data));
    const ver = shared.root().db.db.prepare("SHOW server_version_num").get() as Record<string, string>;
    assert.ok(Number(Object.values(ver)[0]) >= 140000, `pg-shared must be a real Postgres, got ${JSON.stringify(ver)}`);

    // append-only-log: writes go to JSONL, not into StoreRoot markdown
    const append = new AppendOnlyLogStoragePlugin(cfg(data));
    await append.initialize(cfg(data));
    const rel = append.write({project: "default", typeDir: "notes", slug: "log1", page: newPage("note", "log", "logged body")});
    assert.equal(append.readByRel(rel)?.body.trim(), "logged body");
    assert.ok(existsSync(join(data, "append-only", "u-var", "pages.jsonl")));
    // overwrite wins by replay order
    append.write({project: "default", typeDir: "notes", slug: "log1", page: newPage("note", "log", "second body")});
    assert.equal(append.readByRel(rel)?.body.trim(), "second body");
    // forget leaves history but tombstones the read
    append.forget(rel);
    assert.notEqual(append.readByRel(rel)?.body.trim(), "second body");

    // vector-ann: refuses writes without an embedder (no silently unreachable pages)
    const vecNoEmbed = new VectorAnnStoragePlugin(cfg(data));
    await vecNoEmbed.initialize(cfg(data));
    assert.throws(
      () => vecNoEmbed.write({project: "default", typeDir: "notes", slug: "v1", page: newPage("note", "v", "b")}),
      /requires an embedder/,
    );
    // vector-ann with an embedder: page AND vector land
    const embed = async (texts: string[]) => ({vectors: [texts[0].length ? [1, 0, 0] : [0, 0, 0]], model: "m1", tokens: 1});
    const cfgE = {...cfg(data), embed} as PluginConfig & {embed: typeof embed};
    const vec = new VectorAnnStoragePlugin(cfgE);
    await vec.initialize(cfgE);
    vec.write({project: "default", typeDir: "notes", slug: "v2", page: newPage("note", "v2", "hi")});
    await new Promise((r) => setTimeout(r, 150));
    assert.ok(vec.root().db.vectorCount() >= 1);

    // graph-db: subgraph walks real page_links
    const graph = new GraphDbStoragePlugin(cfg(data));
    await graph.initialize(cfg(data));
    const root = graph.root();
    root.writePage("default", "notes", "entity-a", newPage("note", "alpha", "see `src/shared/module.ts` for details"));
    root.writePage("default", "notes", "entity-b", newPage("note", "beta", "also mentions `src/shared/module.ts` here"));
    const nbs = graph.neighbors("default/notes/entity-a.md").map((n) => n.path);
    assert.ok(nbs.includes("default/notes/entity-b.md"), `expected shared-entity edge, got ${nbs}`);
    assert.ok(graph.subgraph("default/notes/entity-a.md", 1).length >= 1);

    // sqlite-local baseline still separate from append-only truth
    const plain = new PgLocalStoragePlugin(cfg(data));
    await plain.initialize(cfg(data));
    assert.equal(plain.readByRel(rel), undefined); // JSONL pages don't leak into markdown store
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("retrieval variants produce distinguishable strategies", async () => {
  const data = tmp();
  try {
    const c = cfg(data);
    const {StoreRoot} = await import("../store.js");
    const root = new StoreRoot(data, "u-var");
    root.writePage("default", "notes", "needle-note", newPage("note", "zebra", "zebra note body"));
    root.writePage("default", "decisions", "needle-dec", newPage("decision", "zebra decision", "zebra decision body"));
    root.writePage("default", "MOC", "needle-moc", newPage("MOC", "zebra map", "zebra map body"));

    const struct = new StructureAwareRetrievalPlugin(c);
    await struct.initialize(c);
    const sres = await struct.search({q: "zebra", limit: 5});
    assert.equal(sres.strategy, "structure-aware");
    // Decision (weight 1.5) must outrank Note (1.0) even if FTS ranked otherwise
    const types = sres.results.map((r) => r.type);
    assert.ok(types.indexOf("decision") < types.indexOf("note"), `decision must outrank note: ${types}`);

    const bit = new BitemporalRetrievalPlugin(c);
    await bit.initialize(c);
    assert.equal((await bit.search({q: "zebra"})).strategy, "bitemporal");
    assert.match((await bit.search({q: "zebra", asOf: "2030-01-01T00:00:00Z"})).strategy, /^bitemporal@/);
    await assert.rejects(() => bit.search({q: "zebra", asOf: "not-a-date"}), /invalid asOf/);

    const ann = new AnnOnlyRetrievalPlugin(c);
    await ann.initialize(c);
    const annHealth = await ann.healthCheck();
    assert.equal(annHealth.healthy, false); // honest: no embedder configured
    await assert.rejects(() => ann.search({q: "zebra"}), /ann_only_requires_embedder/);

    const embed = async () => ({vectors: [[1, 0, 0]], model: "m1", tokens: 1});
    const cfgAnn = {...c, embed} as PluginConfig & {embed: typeof embed};
    const ann2 = new AnnOnlyRetrievalPlugin(cfgAnn);
    await ann2.initialize(cfgAnn);
    assert.equal((await ann2.healthCheck()).healthy, true);
    root.db.setPageVector("default/notes/needle-note.md", "m1", new Float32Array([1, 0, 0]));
    root.db.setPageVector("default/decisions/needle-dec.md", "m1", new Float32Array([0, 1, 0]));
    const ares = await ann2.search({q: "anything"});
    assert.equal(ares.strategy, "ann");
    assert.equal(ares.results[0].path, "default/notes/needle-note.md");

    const gv = new GraphVectorHybridRetrievalPlugin(c);
    await gv.initialize(c);
    const gres = await gv.search({q: "zebra", limit: 10});
    assert.equal(gres.strategy, "graph-vector-hybrid");
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});

test("auxiliary variants differ where presets depend on them", async () => {
  const data = tmp();
  try {
    const c = cfg(data);
    // feed policies differ per preset
    assert.equal(new CuratedSlicesFeedPlugin(c).describe().curated, true);
    assert.equal(new CuratedSlicesFeedPlugin(c).describe().mode, "readwrite");
    assert.equal(new ReplaySlicesFeedPlugin(c).describeWithRange().rangeRequired, true);

    // visibility: public-capable allows shared for any token; private-only refuses
    const pub = new PublicCapableVisibilityPlugin(c);
    const priv = new PrivateOnlyVisibilityPlugin(c);
    assert.equal(pub.resolve("shared", "default", false).project, "shared");
    assert.equal(priv.resolve("shared", "default", false).error, "private_only_root");
    assert.equal(pub.canPublishPublic(), true);
    assert.equal(priv.canPublishPublic(), false);

    // domain schemas tag different keys
    const ipc = new InstrumentPartyCaseDomainSchemaPlugin(c);
    const st = new SessionTraceDomainSchemaPlugin(c);
    const er = new EntityRelationDomainSchemaPlugin(c);
    const meta = {instrument: "600519", party: "acme", case_number: "c1", session_id: "s1", entity_id: "e1"};
    assert.deepEqual(ipc.tag(meta), ["instrument", "party", "case_number"]);
    assert.deepEqual(st.tag(meta), ["session_id"]);
    assert.deepEqual(er.tag(meta), ["entity_id"]);
  } finally {
    rmSync(data, {recursive: true, force: true});
  }
});
