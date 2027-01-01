// Ego-graph ranking for code memory (us-mkf-code-memory / memory-code-graph-ranking).
//
// Pure function over the indexed symbol graph: weighted, decayed propagation
// from seeds up to 3 hops (RepoGraph-style ego graph). No DB / IO so the
// ranking semantics are unit-testable and reusable by code-recall and evals.
//
// Semantics:
//   - seeds start with mass 1/len(seeds) at hop 0 and are never returned as
//     result nodes, but their mass still propagates outwards;
//   - every edge is traversable both ways with the same weight; the traversal
//     direction ("out" = from→to, "in" = to→from) is recorded on via;
//   - each hop multiplies mass by edgeWeight(relation) * decay;
//   - a node reached by several paths keeps only its best single-path score
//     (so cycles can never double-count); the other arrivals are merged into
//     via (sorted by path mass desc, then hop/from/relation/direction asc,
//     capped at maxViaPerNode);
//   - output is sorted by score desc, hop asc, symId asc and truncated to
//     maxNodes.

export interface EgoEdge {
  from: string;
  to: string;
  relation: string;
}

export interface EgoVia {
  from: string;
  relation: string;
  hop: number;
  direction: "out" | "in";
}

export interface EgoNode {
  symId: string;
  score: number;
  hop: number;
  via: EgoVia[];
}

export interface EgoGraphOptions {
  seeds: string[];
  /** hops walked from the seeds (default 3, clamped to 1..3) */
  maxHops?: number;
  /** max nodes returned (default 64) */
  maxNodes?: number;
  /** per-hop decay (default 0.5, clamped to 0..1) */
  decay?: number;
  /** relation → weight overrides on top of EGO_DEFAULT_EDGE_WEIGHTS */
  edgeWeights?: Record<string, number>;
  /** max via entries kept per node (default 3) */
  maxViaPerNode?: number;
}

export const EGO_DEFAULT_EDGE_WEIGHTS: Readonly<Record<string, number>> = {
  calls: 1.0,
  references: 0.6,
  imports: 0.5,
  contains: 0.4,
  defines: 0.3,
};
export const EGO_UNKNOWN_EDGE_WEIGHT = 0.2;

const EPS = 1e-12;

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

interface Adj {
  neighbor: string;
  relation: string;
  direction: "out" | "in";
}

export function rankEgoGraph(edges: EgoEdge[], opts: EgoGraphOptions): EgoNode[] {
  const seedIds = [...new Set((opts.seeds ?? []).filter((s) => typeof s === "string" && s.length > 0))];
  if (seedIds.length === 0) return [];
  const seedSet = new Set(seedIds);
  const maxHops = Math.max(1, Math.min(3, Math.floor(opts.maxHops ?? 3)));
  const maxNodes = Math.max(0, Math.floor(opts.maxNodes ?? 64));
  const decay = Math.max(0, Math.min(1, opts.decay ?? 0.5));
  const maxVia = Math.max(1, Math.floor(opts.maxViaPerNode ?? 3));
  const weights: Record<string, number> = { ...EGO_DEFAULT_EDGE_WEIGHTS, ...(opts.edgeWeights ?? {}) };
  const weightOf = (relation: string): number => {
    const w = Object.prototype.hasOwnProperty.call(weights, relation) ? weights[relation] : EGO_UNKNOWN_EDGE_WEIGHT;
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 0;
  };

  const adj = new Map<string, Adj[]>();
  const add = (node: string, edge: Adj): void => {
    if (!node || !edge.neighbor || node === edge.neighbor) return;
    const list = adj.get(node);
    if (list) list.push(edge);
    else adj.set(node, [edge]);
  };
  for (const e of edges ?? []) {
    if (!e || typeof e.from !== "string" || typeof e.to !== "string" || !e.from || !e.to || e.from === e.to) continue;
    const relation = String(e.relation ?? "");
    // Bidirectional traversal, same weight; direction is only recorded on via.
    add(e.from, { neighbor: e.to, relation, direction: "out" });
    add(e.to, { neighbor: e.from, relation, direction: "in" });
  }
  for (const list of adj.values()) {
    list.sort((a, b) => cmp(a.neighbor, b.neighbor) || cmp(a.relation, b.relation) || cmp(a.direction, b.direction));
  }

  const seedMass = 1 / seedIds.length;
  const best = new Map<string, { score: number; hop: number }>();
  for (const id of seedIds) best.set(id, { score: seedMass, hop: 0 });

  const vias = new Map<string, Map<string, { entry: EgoVia; mass: number }>>();
  const recordVia = (symId: string, entry: EgoVia, mass: number): void => {
    let bucket = vias.get(symId);
    if (!bucket) {
      bucket = new Map();
      vias.set(symId, bucket);
    }
    const key = `${entry.from}\u0000${entry.relation}\u0000${entry.hop}\u0000${entry.direction}`;
    const prev = bucket.get(key);
    if (!prev || mass > prev.mass) bucket.set(key, { entry, mass });
  };

  let frontier = new Map<string, number>(seedIds.map((id) => [id, seedMass]));
  for (let hop = 1; hop <= maxHops && frontier.size > 0; hop++) {
    const next = new Map<string, number>();
    const nodes = [...frontier.keys()].sort(cmp);
    for (const node of nodes) {
      const mass = frontier.get(node)!;
      const list = adj.get(node);
      if (!list) continue;
      for (const edge of list) {
        const w = weightOf(edge.relation);
        if (w <= 0) continue;
        const cand = mass * w * decay;
        if (cand <= EPS) continue;
        recordVia(edge.neighbor, { from: node, relation: edge.relation, hop, direction: edge.direction }, cand);
        const cur = best.get(edge.neighbor);
        // Best single-path score wins: a cycle or a weaker alternate path can
        // never add score twice.
        if (!cur || cand > cur.score + EPS) best.set(edge.neighbor, { score: cand, hop });
        // Keep walking alternate paths (e.g. through another seed) so their
        // via.hop is still reported; per-hop dedup bounds the work.
        const prev = next.get(edge.neighbor);
        if (prev === undefined || cand > prev) next.set(edge.neighbor, cand);
      }
    }
    frontier = next;
  }

  const out: EgoNode[] = [];
  for (const [symId, b] of best) {
    if (seedSet.has(symId)) continue;
    // Alternate arrivals up to one hop beyond the best path are merged into
    // via; later arrivals are cycle echoes and carry no extra information.
    const entries = [...(vias.get(symId)?.values() ?? [])].filter((x) => x.entry.hop <= b.hop + 1);
    entries.sort(
      (a, b2) =>
        b2.mass - a.mass ||
        a.entry.hop - b2.entry.hop ||
        cmp(a.entry.from, b2.entry.from) ||
        cmp(a.entry.relation, b2.entry.relation) ||
        cmp(a.entry.direction, b2.entry.direction),
    );
    out.push({
      symId,
      score: b.score,
      hop: b.hop,
      via: entries.slice(0, maxVia).map((x) => ({ ...x.entry })),
    });
  }
  out.sort((a, b) => b.score - a.score || a.hop - b.hop || cmp(a.symId, b.symId));
  return out.slice(0, maxNodes);
}
