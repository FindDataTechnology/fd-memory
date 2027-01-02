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

// ---------------------------------------------------------------------------
// Personalized PageRank (PPR) graph face — heavier retrieval expansion.
//
// Where rankEgoGraph assigns every seed equal mass and keeps only the best
// single path per node, rankPprGraph:
//   - starts from a *weighted* seed prior (keyword/vector fusion scores);
//   - walks weighted edges repeatedly (bounded iterations, damped teleport
//     back to the seeds), so multi-path and cyclic support accumulates;
//   - normalizes outgoing mass by weighted degree so hubs don't drown leaves;
//   - returns non-seed nodes ranked by stationary graph mass, with via
//     provenance from the strongest incoming contribution and BFS hop depth.
//
// Pure over edges/options (no DB/IO), deterministic, unit-testable.
// ---------------------------------------------------------------------------

export interface PprGraphOptions {
  /** seed ids (uniform) or seed id → positive prior weight (normalized) */
  seeds: string[] | Record<string, number>;
  /** walking probability per step (default 0.65, clamped to 0..0.95) */
  damping?: number;
  /** max power iterations (default 60, clamped 1..200) */
  maxIterations?: number;
  /** max nodes returned (default 80) */
  maxNodes?: number;
  /** relation → weight overrides on top of EGO_DEFAULT_EDGE_WEIGHTS */
  edgeWeights?: Record<string, number>;
  /** max via entries kept per node (default 3) */
  maxViaPerNode?: number;
  /** include seed nodes in output (default false) */
  includeSeeds?: boolean;
  /** L1 convergence tolerance (default 1e-9) */
  tolerance?: number;
}

export interface PprNode {
  symId: string;
  score: number;
  hop: number;
  via: EgoVia[];
}

interface PprAdj extends Adj {
  weight: number;
}

export function rankPprGraph(edges: EgoEdge[], opts: PprGraphOptions): PprNode[] {
  const prior = new Map<string, number>();
  if (Array.isArray(opts.seeds)) {
    const uniq = [...new Set(opts.seeds.filter((s) => typeof s === "string" && s.length > 0))];
    for (const id of uniq) prior.set(id, 1 / uniq.length);
  } else if (opts.seeds && typeof opts.seeds === "object") {
    let total = 0;
    for (const [id, w] of Object.entries(opts.seeds)) {
      if (typeof id !== "string" || !id || typeof w !== "number" || !Number.isFinite(w) || w <= 0) continue;
      prior.set(id, w);
      total += w;
    }
    if (total > 0) for (const [id, w] of [...prior]) prior.set(id, w / total);
  }
  if (prior.size === 0) return [];
  const seedSet = new Set(prior.keys());

  const damping = Math.max(0, Math.min(0.95, opts.damping ?? 0.65));
  const maxIterations = Math.max(1, Math.min(200, Math.floor(opts.maxIterations ?? 60)));
  const maxNodes = Math.max(0, Math.floor(opts.maxNodes ?? 80));
  const maxVia = Math.max(1, Math.floor(opts.maxViaPerNode ?? 3));
  const tolerance = Math.max(1e-15, opts.tolerance ?? 1e-9);
  const includeSeeds = opts.includeSeeds === true;
  const weights: Record<string, number> = { ...EGO_DEFAULT_EDGE_WEIGHTS, ...(opts.edgeWeights ?? {}) };
  const weightOf = (relation: string): number => {
    const w = Object.prototype.hasOwnProperty.call(weights, relation) ? weights[relation] : EGO_UNKNOWN_EDGE_WEIGHT;
    return typeof w === "number" && Number.isFinite(w) && w > 0 ? w : 0;
  };

  const adj = new Map<string, PprAdj[]>();
  const add = (node: string, edge: PprAdj): void => {
    if (!node || !edge.neighbor || node === edge.neighbor || edge.weight <= 0) return;
    const list = adj.get(node);
    if (list) list.push(edge);
    else adj.set(node, [edge]);
  };
  for (const e of edges ?? []) {
    if (!e || typeof e.from !== "string" || typeof e.to !== "string" || !e.from || !e.to || e.from === e.to) continue;
    const relation = String(e.relation ?? "");
    const w = weightOf(relation);
    if (w <= 0) continue;
    add(e.from, { neighbor: e.to, relation, direction: "out", weight: w });
    add(e.to, { neighbor: e.from, relation, direction: "in", weight: w });
  }
  for (const list of adj.values()) {
    list.sort(
      (a, b) =>
        cmp(a.neighbor, b.neighbor) ||
        cmp(a.relation, b.relation) ||
        cmp(a.direction, b.direction),
    );
  }
  const degree = new Map<string, number>();
  for (const [node, list] of adj) {
    let sum = 0;
    for (const e of list) sum += e.weight;
    degree.set(node, sum);
  }

  let mass = new Map<string, number>(prior);
  for (let iter = 0; iter < maxIterations; iter++) {
    const next = new Map<string, number>();
    // Teleport mass back to the weighted seed prior.
    for (const [id, p] of prior) next.set(id, (1 - damping) * p);
    for (const [node, m] of mass) {
      if (m <= EPS) continue;
      const list = adj.get(node);
      const deg = degree.get(node) ?? 0;
      if (!list || deg <= 0) {
        // A dangling seed keeps its mass in place (its teleport share already applied).
        if (seedSet.has(node)) next.set(node, (next.get(node) ?? 0) + damping * m);
        continue;
      }
      for (const e of list) {
        const addMass = damping * m * (e.weight / deg);
        if (addMass <= EPS) continue;
        next.set(e.neighbor, (next.get(e.neighbor) ?? 0) + addMass);
      }
    }
    let diff = 0;
    for (const id of new Set([...mass.keys(), ...next.keys()])) {
      diff += Math.abs((next.get(id) ?? 0) - (mass.get(id) ?? 0));
    }
    mass = next;
    if (diff < tolerance) break;
  }

  // BFS hop distance from any seed over the same weighted adjacency.
  const hop = new Map<string, number>();
  let frontier: string[] = [...seedSet].sort(cmp);
  for (const id of frontier) hop.set(id, 0);
  for (let d = 1; frontier.length > 0 && d <= 12; d++) {
    const next: string[] = [];
    for (const node of frontier) {
      for (const e of adj.get(node) ?? []) {
        if (hop.has(e.neighbor)) continue;
        hop.set(e.neighbor, d);
        next.push(e.neighbor);
      }
    }
    frontier = next.sort(cmp);
  }

  const out: PprNode[] = [];
  for (const [symId, score] of mass) {
    if (score <= EPS) continue;
    if (!includeSeeds && seedSet.has(symId)) continue;
    const vias: Array<{ entry: EgoVia; mass: number }> = [];
    for (const e of adj.get(symId) ?? []) {
      const from = e.neighbor;
      const fromMass = mass.get(from) ?? 0;
      const deg = degree.get(from) ?? 0;
      if (from === symId || fromMass <= EPS || deg <= 0) continue;
      const contrib = damping * fromMass * (e.weight / deg);
      if (contrib <= EPS) continue;
      // e.direction is relative to symId → from; the traversal that brought
      // mass here is from → symId, i.e. the opposite direction.
      vias.push({
        entry: {
          from,
          relation: e.relation,
          hop: hop.get(symId) ?? 1,
          direction: e.direction === "out" ? "in" : "out",
        },
        mass: contrib,
      });
    }
    vias.sort(
      (a, b) =>
        b.mass - a.mass ||
        cmp(a.entry.from, b.entry.from) ||
        cmp(a.entry.relation, b.entry.relation) ||
        cmp(a.entry.direction, b.entry.direction),
    );
    out.push({
      symId,
      score,
      hop: hop.get(symId) ?? 1,
      via: vias.slice(0, maxVia).map((x) => ({ ...x.entry })),
    });
  }
  out.sort((a, b) => b.score - a.score || a.hop - b.hop || cmp(a.symId, b.symId));
  return out.slice(0, maxNodes);
}
