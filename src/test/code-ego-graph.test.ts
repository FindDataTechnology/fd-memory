// Code ego-graph ranking (us-mkf-code-memory / memory-code-graph-ranking).
//
// Blueprint: memory-knowledge-fabric — us-mkf-code-memory
//   pure rankEgoGraph: hop decay, edge weights, cycles scored once, maxNodes
//   cap, deterministic ordering, via direction;
//   codeRecall integration: a description-only query (no exact symbol name)
//   reaches a 2-hop neighbour in ego mode while graphRanking="legacy" cannot.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { indexCodeRepo } from "../code-index.js";
import { codeRecall } from "../code-recall.js";
import { rankEgoGraph, type EgoEdge } from "../code-ego-graph.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");

const near = (actual: number, expected: number, msg?: string): void => {
  assert.ok(Math.abs(actual - expected) < 1e-9, msg ?? `${actual} != ${expected}`);
};

async function withRoot<T>(fn: (root: StoreRoot) => Promise<T> | T): Promise<T> {
  const data = mkdtempSync(join(tmpdir(), "fd-memory-code-ego-root-"));
  try {
    PG();
    const tokens = new TokenStore(join(data, "tokens.db"), "pepper");
    const minted = tokens.mint("person", "u/alice");
    const scope = tokens.verify(minted.token)!;
    const { rootKey } = namespaceParts(scope.namespace);
    const root = new StoreRoot(data, rootKey);
    try {
      return await fn(root);
    } finally {
      try { root.db.purgeRootData(); } catch { /* best-effort */ }
      try { root.db.close(); } catch { /* already closed */ }
    }
  } finally {
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

test("rankEgoGraph decays weighted propagation per hop and records via direction", () => {
  const edges: EgoEdge[] = [
    { from: "A", to: "B", relation: "calls" },
    { from: "B", to: "C", relation: "calls" },
  ];
  const ranked = rankEgoGraph(edges, { seeds: ["A"] });
  assert.deepEqual(ranked.map((n) => n.symId), ["B", "C"]);
  near(ranked[0].score, 0.5);
  assert.equal(ranked[0].hop, 1);
  assert.deepEqual(ranked[0].via[0], { from: "A", relation: "calls", hop: 1, direction: "out" });
  near(ranked[1].score, 0.25);
  assert.equal(ranked[1].hop, 2);
  assert.deepEqual(ranked[1].via, [{ from: "B", relation: "calls", hop: 2, direction: "out" }]);

  // Edges are traversable in reverse with the same weight; direction is "in".
  const reverse = rankEgoGraph(edges, { seeds: ["C"] });
  assert.deepEqual(reverse.map((n) => n.symId), ["B", "A"]);
  near(reverse[0].score, 0.5);
  assert.deepEqual(reverse[0].via[0], { from: "C", relation: "calls", hop: 1, direction: "in" });
  near(reverse[1].score, 0.25);
  assert.deepEqual(reverse[1].via[0], { from: "B", relation: "calls", hop: 2, direction: "in" });

  // Seeds themselves are never returned as result nodes.
  assert.equal(rankEgoGraph(edges, { seeds: ["A", "B", "C"] }).length, 0);
  assert.deepEqual(rankEgoGraph(edges, { seeds: [] }), []);
});

test("rankEgoGraph prefers stronger edge relations and honours weight overrides", () => {
  const edges: EgoEdge[] = [
    { from: "A", to: "B", relation: "references" },
    { from: "A", to: "C", relation: "imports" },
    { from: "A", to: "D", relation: "mystery" },
  ];
  const ranked = rankEgoGraph(edges, { seeds: ["A"] });
  assert.deepEqual(ranked.map((n) => n.symId), ["B", "C", "D"]);
  near(ranked[0].score, 0.6 * 0.5);
  near(ranked[1].score, 0.5 * 0.5);
  near(ranked[2].score, 0.2 * 0.5, "unknown relations fall back to weight 0.2");

  // calls outranks references for the same seed and hop.
  const weighted = rankEgoGraph(
    [
      { from: "s", to: "ref", relation: "references" },
      { from: "s", to: "callee", relation: "calls" },
    ],
    { seeds: ["s"] },
  );
  assert.deepEqual(weighted.map((n) => n.symId), ["callee", "ref"]);

  // Custom edgeWeights / decay override the defaults (0.9 vs default 0.2).
  const custom = rankEgoGraph([{ from: "A", to: "B", relation: "custom" }], {
    seeds: ["A"],
    decay: 0.5,
    edgeWeights: { custom: 0.9 },
  });
  assert.deepEqual(custom.map((n) => n.symId), ["B"]);
  near(custom[0].score, 0.9 * 0.5);
});

test("rankEgoGraph scores cycles once, never double-counting a loop back", () => {
  const twoCycle: EgoEdge[] = [
    { from: "A", to: "B", relation: "calls" },
    { from: "B", to: "A", relation: "calls" },
  ];
  const ranked = rankEgoGraph(twoCycle, { seeds: ["A"], maxHops: 3 });
  assert.deepEqual(ranked.map((n) => n.symId), ["B"], "seed excluded, B appears exactly once");
  near(ranked[0].score, 0.5, "the A→B→A→B loop must not add to B's score");
  assert.equal(ranked[0].hop, 1);
  // Between A and B there are edges in both directions, so both traversals
  // are recorded at hop 1 — the score is still counted once.
  assert.equal(ranked[0].via.length, 2);
  assert.ok(ranked[0].via.every((v) => v.from === "A" && v.relation === "calls" && v.hop === 1));
  assert.deepEqual(new Set(ranked[0].via.map((v) => v.direction)), new Set(["out", "in"]));

  // A→B→C→B: C is reached at hop 2; B keeps its hop-1 score even though the
  // cycle walks back into it on hop 3.
  const triangle: EgoEdge[] = [
    { from: "A", to: "B", relation: "calls" },
    { from: "B", to: "C", relation: "calls" },
    { from: "C", to: "B", relation: "calls" },
  ];
  const r2 = rankEgoGraph(triangle, { seeds: ["A"], maxHops: 3 });
  assert.deepEqual(r2.map((n) => n.symId), ["B", "C"]);
  near(r2[0].score, 0.5);
  assert.equal(r2[0].hop, 1);
  near(r2[1].score, 0.25);
  assert.equal(r2[1].hop, 2);
});

test("rankEgoGraph truncates to maxNodes, caps hops at 3 and breaks ties deterministically", () => {
  const edges: EgoEdge[] = [
    { from: "seed", to: "zeta", relation: "calls" },
    { from: "seed", to: "alpha", relation: "calls" },
    { from: "seed", to: "mid", relation: "calls" },
  ];
  const all = rankEgoGraph(edges, { seeds: ["seed"], maxNodes: 10 });
  assert.deepEqual(all.map((n) => n.symId), ["alpha", "mid", "zeta"], "equal score/hop ties break by symId asc");
  const one = rankEgoGraph(edges, { seeds: ["seed"], maxNodes: 1 });
  assert.deepEqual(one.map((n) => n.symId), ["alpha"], "maxNodes keeps only the top-ranked node");
  assert.deepEqual(one[0], all[0]);
  assert.deepEqual(rankEgoGraph(edges, { seeds: ["seed"] }), rankEgoGraph(edges, { seeds: ["seed"] }), "repeat call is deepEqual");

  // maxHops is clamped to 3: a 4-hop chain stops at hop 3.
  const chain: EgoEdge[] = [
    { from: "n0", to: "n1", relation: "calls" },
    { from: "n1", to: "n2", relation: "calls" },
    { from: "n2", to: "n3", relation: "calls" },
    { from: "n3", to: "n4", relation: "calls" },
  ];
  const capped = rankEgoGraph(chain, { seeds: ["n0"], maxHops: 9 });
  assert.deepEqual(capped.map((n) => n.symId), ["n1", "n2", "n3"]);
  near(capped[2].score, 0.125);

  // Multiple seeds split the initial mass: each seed starts at 1/len.
  const two = rankEgoGraph([{ from: "s1", to: "t", relation: "calls" }], { seeds: ["s1", "s2"] });
  assert.deepEqual(two.map((n) => n.symId), ["t"]);
  near(two[0].score, 0.25);
});

const USERS_TS = `export function fetchUser(id: string) {
  // load profile for the requested user
  return normalizeUser(id);
}

export function normalizeUser(raw: string) {
  return parseUser(raw);
}

export function parseUser(raw: string) {
  return JSON.parse(raw);
}
`;

test("codeRecall ego ranking finds a 2-hop neighbour from a description-only query, legacy does not", async () => {
  const repoDir = mkdtempSync(join(tmpdir(), "fd-memory-code-ego-repo-"));
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "users.ts"), USERS_TS);
  try {
    await withRoot(async (root) => {
      await indexCodeRepo(root, repoDir, { repo: "demo", now: new Date("2027-01-01T00:00:00Z") });
      // Description query: no token equals any symbol name (fetchUser /
      // normalizeUser / parseUser); only fetchUser's snippet matches "load profile".
      const query = "load profile";
      const ego = await codeRecall({ root, query, limit: 10, mechanisms: ["keyword", "graph"], repo: "demo", graphRanking: "ego" });
      const egoNames = ego.hits.map((h) => h.name);
      assert.ok(egoNames.includes("fetchUser"), `keyword seed: ${egoNames.join(",")}`);
      assert.ok(egoNames.includes("normalizeUser"), `1-hop neighbour: ${egoNames.join(",")}`);
      assert.ok(egoNames.includes("parseUser"), `2-hop neighbour: ${egoNames.join(",")}`);
      const parse = ego.hits.find((h) => h.name === "parseUser")!;
      assert.ok(parse.sources.includes("graph"), `parseUser sources: ${parse.sources.join(",")}`);
      assert.ok(!parse.sources.includes("keyword"), "parseUser is graph-only");
      assert.ok(parse.via?.some((v) => v.relation === "calls" && v.hop === 2), JSON.stringify(parse.via));
      assert.ok(ego.applied_mechanisms.includes("graph"));
      assert.ok(ego.graph, "graph stats present");
      assert.equal(ego.graph!.seeds, 1);
      assert.equal(ego.graph!.neighbors, 2);
      assert.equal(ego.graph!.hops, 2);
      assert.ok(ego.graph!.outgoing >= 2, JSON.stringify(ego.graph));

      // Same query on the legacy exact-name path: no symbol is named exactly
      // "load"/"profile", so graph expansion never starts and parseUser is absent.
      const legacy = await codeRecall({ root, query, limit: 10, mechanisms: ["keyword", "graph"], repo: "demo", graphRanking: "legacy" });
      assert.deepEqual(legacy.hits.map((h) => h.name), ["fetchUser"]);
      assert.equal(legacy.graph, undefined);
      assert.ok(!legacy.applied_mechanisms.includes("graph"));
    });
  } finally {
    rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
