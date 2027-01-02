// Profile recall pipeline — mechanism primitives composed per domain recipe
// (us-mkf-code-memory / memory-knowledge-fabric-m3).
//
// A profile's `mechanisms` list picks:
//   seed faces:  keyword | semantic | vector
//   modifiers:   graph | temporal
//
// keyword   — db.searchPages full-text face (the historical default).
// semantic  — LLM query expansion + rerank over the keyword index (semanticRecall).
// vector    — dense embedding cosine over the page_vectors companion store.
// graph     — 1–2 hop expansion along page_links from the admitted seed hits,
//             supersede-resolved (readPageNeighbors), same project only.
// temporal  — honours memory_query as_of for the seed face and the graph walk
//             (pages written by then and not yet retired by then).
//
// Seed candidates are merged by path, then evaluateMemoryProfile admits what
// the profile allows and counts the rest by reason ("已按剖面 X 排除 N 条").
// A face whose server dependency is missing (semantic LLM / embed sidecar) is
// a named error returned by the caller — never a silent keyword fallback.

import type { StoreRoot } from "./store.js";
import type { PageFilter } from "./db.js";
import {
  type MemoryProfile,
  type ProfileCandidate,
  type ProfileHit,
  type ProfileRecallReport,
  type RecallMechanism,
  effectiveMechanism,
  evaluateMemoryProfile,
  profileMechanisms,
} from "./memory-profile.js";
import { type LlmFn, semanticRecall } from "./semantic-recall.js";
import { embedDisabled, sidecarEmbed } from "./distill-scheduler.js";

export type EmbedFn = (texts: string[]) => Promise<{ vectors: number[][]; model: string; tokens: number }>;

export interface VectorInfo {
  model: string;
  dim: number;
  scanned: number;
  seeds: number;
}

export interface GraphInfo {
  seeds: number;
  neighbors: number;
  hops: number;
}

export interface SemanticInfo {
  expanded_terms: string[];
  candidates: number;
  reranked: boolean;
  broadened_terms?: string[];
}

export interface TemporalInfo {
  as_of: string;
}

export interface ProfileRecallExtras {
  /** Primary seed face applied (semantic > vector > keyword). */
  mechanism: RecallMechanism;
  /** Mechanisms that actually ran in this recall (declared ∩ executed). */
  applied_mechanisms: RecallMechanism[];
  semantic?: SemanticInfo;
  vector?: VectorInfo;
  graph?: GraphInfo;
  temporal?: TemporalInfo;
}

export interface ProfileRecallOutcome {
  hits: ProfileHit[];
  report: ProfileRecallReport;
  extras: ProfileRecallExtras;
}

export interface ProfileRecallArgs {
  root: StoreRoot;
  profile: MemoryProfile;
  query: string;
  limit: number;
  projects?: string[] | null;
  filter?: PageFilter;
  asOf?: string;
  now?: Date;
  llm?: LlmFn | null;
  embed?: EmbedFn | null;
}

export function cosine(a: ArrayLike<number>, b: ArrayLike<number>): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * The embed sidecar configured for the server, or null when unavailable.
 * Reuses the existing vector lane configuration: FD_MEMORY_DISTILLER_URL (+
 * DISTILLER_SHARED_TOKEN) and the FD_MEMORY_EMBED kill switch. A missing
 * embedder is surfaced by the caller as vector_unavailable.
 */
export function profileEmbedFromEnv(env: NodeJS.ProcessEnv = process.env): EmbedFn | null {
  if (embedDisabled(env)) return null;
  const url = String(env.FD_MEMORY_DISTILLER_URL ?? "").trim();
  if (!url) return null;
  return (texts: string[]) => sidecarEmbed(env, texts);
}

/** Keyword seed face: the same searchPages face + alive/as-of predicate the profile path always used. */
export function keywordSeedCandidates(
  root: StoreRoot,
  query: string,
  opts: { cap: number; projects?: string[] | null; filter?: PageFilter; asOf?: string },
): ProfileCandidate[] {
  const rows = root.db.searchPages(
    query,
    opts.cap,
    opts.projects ?? null,
    opts.filter,
    undefined,
    opts.asOf ? { asOf: opts.asOf } : undefined,
  );
  const ages = root.db.updatedAtByPath(rows.map((r) => r.path));
  return rows.map((r) => ({ ...r, updated_at: ages.get(r.path) ?? null }));
}

export interface VectorSeedResult {
  rows: ProfileCandidate[];
  info: VectorInfo;
}

/**
 * Vector seed face: embed the query, cosine-score page vectors of the same
 * model (wiki pages only — code symbol rows are never page candidates, and
 * an optional `dirs` narrows the scan to e.g. notes), keep the top maxSeeds
 * and load their page rows (alive / as-of predicate applied by pagesByPaths —
 * a retired page never comes back).
 */
export async function vectorSeedCandidates(
  root: StoreRoot,
  query: string,
  opts: { embed: EmbedFn; maxSeeds?: number; projects?: string[] | null; asOf?: string; dirs?: string[] },
): Promise<VectorSeedResult> {
  const q = await opts.embed([query]);
  const qv = q.vectors[0];
  if (!qv || qv.length === 0) {
    return { rows: [], info: { model: q.model, dim: 0, scanned: 0, seeds: 0 } };
  }
  const projects = opts.projects && opts.projects.length ? opts.projects : null;
  const scored: Array<{ rel: string; score: number }> = [];
  let scanned = 0;
  const vectors = opts.dirs && opts.dirs.length
    ? await root.db.pageVectorsForPageDirsAsync(q.model, opts.dirs, projects)
    : await root.db.pageVectorsOnlyAsync(q.model);
  for (const v of vectors) {
    if (v.vector.length !== qv.length) continue;
    scanned++;
    if (projects) {
      const proj = v.page_rel.split("/")[0];
      if (!projects.includes(proj)) continue;
    }
    scored.push({ rel: v.page_rel, score: cosine(qv, v.vector) });
  }
  scored.sort((a, b) => b.score - a.score);
  const top = scored.slice(0, Math.max(1, opts.maxSeeds ?? 80));
  const rows = root.db.pagesByPaths(top.map((t) => t.rel), opts.asOf ? { asOf: opts.asOf } : undefined);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const out: ProfileCandidate[] = [];
  for (const t of top) {
    const r = byPath.get(t.rel);
    if (!r) continue;
    out.push({ ...r, _vector_score: Math.round(t.score * 1e6) / 1e6 });
  }
  return { rows: out, info: { model: q.model, dim: qv.length, scanned, seeds: out.length } };
}

export interface GraphExpansionResult {
  added: number;
  info: GraphInfo;
}

/**
 * Expand admitted seed paths along page_links (1–2 hops, capped), resolving
 * superseded neighbours forward (readPageNeighbors) and loading each new
 * neighbour as a profile candidate. Existing candidates are not overwritten.
 */
export function graphExpandInto(
  root: StoreRoot,
  seedPaths: string[],
  candidates: Map<string, ProfileCandidate>,
  opts: { asOf?: string; hops?: number; cap?: number } = {},
): GraphExpansionResult {
  const maxHops = Math.max(1, Math.min(2, opts.hops ?? 2));
  const cap = Math.max(1, opts.cap ?? 60);
  const seen = new Set(candidates.keys());
  const expanded = new Set<string>();
  let frontier = [...new Set(seedPaths)].filter((p) => typeof p === "string" && p.length > 0);
  const links: Array<{ path: string; from: string; relation: string; evidence: string; hop: number }> = [];
  for (let hop = 1; hop <= maxHops && frontier.length > 0 && links.length < cap; hop++) {
    const next: string[] = [];
    for (const from of frontier) {
      if (expanded.has(from)) continue;
      expanded.add(from);
      let neighbors: Array<{ path: string; relation: string; evidence: string }>;
      try {
        neighbors = root.db.readPageNeighbors(from, opts.asOf ? { asOf: opts.asOf } : undefined);
      } catch {
        neighbors = [];
      }
      for (const n of neighbors) {
        if (seen.has(n.path)) continue;
        seen.add(n.path);
        links.push({ path: n.path, from, relation: n.relation, evidence: n.evidence, hop });
        next.push(n.path);
        if (links.length >= cap) break;
      }
      if (links.length >= cap) break;
    }
    frontier = next;
  }
  if (links.length === 0) return { added: 0, info: { seeds: seedPaths.length, neighbors: 0, hops: maxHops } };
  const rows = root.db.pagesByPaths(links.map((l) => l.path), opts.asOf ? { asOf: opts.asOf } : undefined);
  const byPath = new Map(rows.map((r) => [r.path, r]));
  let added = 0;
  for (const l of links) {
    if (candidates.has(l.path)) continue;
    const r = byPath.get(l.path);
    if (!r) continue;
    candidates.set(l.path, {
      ...r,
      link: { from: l.from, relation: l.relation, evidence: l.evidence, hop: l.hop },
    });
    added++;
  }
  return { added, info: { seeds: seedPaths.length, neighbors: added, hops: maxHops } };
}

/**
 * Synchronous profile recall: keyword seed face (+ graph / temporal modifiers).
 * This is the historical keyword path, extended with the two sync modifiers.
 */
export function recallProfileSync(args: ProfileRecallArgs): ProfileRecallOutcome {
  const { root, profile, query } = args;
  const mech = profileMechanisms(profile);
  const useTemporal = mech.includes("temporal") && Boolean(args.asOf);
  const asOf = useTemporal ? args.asOf : undefined;
  const limit = Math.max(1, Math.min(200, Math.floor(args.limit)));
  const cap = Math.max(200, limit * 10);
  const candidates = new Map<string, ProfileCandidate>();
  for (const c of keywordSeedCandidates(root, query, { cap, projects: args.projects ?? null, filter: args.filter, asOf })) {
    candidates.set(String(c.path), c);
  }
  const first = evaluateMemoryProfile(profile, [...candidates.values()], args.now ?? new Date());
  // The keyword seed face always runs on this path (it is the default face).
  const applied: RecallMechanism[] = ["keyword"];
  let graphInfo: GraphInfo | undefined;
  let finalEval = first;
  if (mech.includes("graph")) {
    const g = graphExpandInto(root, first.hits.map((h) => String(h.path)), candidates, { asOf });
    graphInfo = g.info;
    applied.push("graph");
    if (g.added > 0) finalEval = evaluateMemoryProfile(profile, [...candidates.values()], args.now ?? new Date());
  }
  if (useTemporal) applied.push("temporal");
  return {
    hits: finalEval.hits,
    report: finalEval.report,
    extras: {
      mechanism: effectiveMechanism(profile),
      applied_mechanisms: applied,
      ...(graphInfo ? { graph: graphInfo } : {}),
      ...(asOf ? { temporal: { as_of: asOf } } : {}),
    },
  };
}

/**
 * Semantic profile recall: semanticRecall (LLM expansion + rerank over the
 * keyword index) as the seed face, then the optional graph modifier.
 */
export async function recallProfileSemantic(args: ProfileRecallArgs & { llm: LlmFn }): Promise<ProfileRecallOutcome> {
  const { root, profile, query, llm } = args;
  const mech = profileMechanisms(profile);
  const useTemporal = mech.includes("temporal") && Boolean(args.asOf);
  const asOf = useTemporal ? args.asOf : undefined;
  const sem = await semanticRecall(root, query, { llm, limit: 50, projects: args.projects ?? null });
  const ages = root.db.updatedAtByPath(sem.results.map((h) => h.path));
  const candidates = new Map<string, ProfileCandidate>();
  for (const h of sem.results) {
    candidates.set(h.path, { ...h, updated_at: ages.get(h.path) ?? null });
  }
  const first = evaluateMemoryProfile(profile, [...candidates.values()], args.now ?? new Date());
  const applied: RecallMechanism[] = ["semantic"];
  let graphInfo: GraphInfo | undefined;
  let finalEval = first;
  if (mech.includes("graph")) {
    const g = graphExpandInto(root, first.hits.map((h) => String(h.path)), candidates, { asOf });
    graphInfo = g.info;
    applied.push("graph");
    if (g.added > 0) finalEval = evaluateMemoryProfile(profile, [...candidates.values()], args.now ?? new Date());
  }
  if (useTemporal) applied.push("temporal");
  const semantic: SemanticInfo = {
    expanded_terms: sem.expanded_terms,
    candidates: sem.candidates,
    reranked: sem.reranked,
    ...(sem.broadened_terms ? { broadened_terms: sem.broadened_terms } : {}),
  };
  return {
    hits: finalEval.hits,
    report: finalEval.report,
    extras: {
      mechanism: effectiveMechanism(profile),
      applied_mechanisms: applied,
      semantic,
      ...(graphInfo ? { graph: graphInfo } : {}),
      ...(asOf ? { temporal: { as_of: asOf } } : {}),
    },
  };
}

/**
 * Vector profile recall: keyword (when declared) ∪ vector seeds, then the
 * optional graph modifier. The embedder must be configured; the caller turns
 * profileEmbedFromEnv() === null into vector_unavailable.
 */
export async function recallProfileVector(args: ProfileRecallArgs & { embed: EmbedFn }): Promise<ProfileRecallOutcome> {
  const { root, profile, query, embed } = args;
  const mech = profileMechanisms(profile);
  const useTemporal = mech.includes("temporal") && Boolean(args.asOf);
  const asOf = useTemporal ? args.asOf : undefined;
  const limit = Math.max(1, Math.min(200, Math.floor(args.limit)));
  const candidates = new Map<string, ProfileCandidate>();
  const applied: RecallMechanism[] = [];
  if (mech.includes("keyword")) {
    for (const c of keywordSeedCandidates(root, query, { cap: Math.max(200, limit * 10), projects: args.projects ?? null, filter: args.filter, asOf })) {
      candidates.set(String(c.path), c);
    }
    applied.push("keyword");
  }
  const v = await vectorSeedCandidates(root, query, { embed, maxSeeds: 80, projects: args.projects ?? null, asOf });
  for (const r of v.rows) {
    const p = String(r.path);
    if (!candidates.has(p)) candidates.set(p, r);
    else candidates.set(p, { ...candidates.get(p)!, _vector_score: r._vector_score });
  }
  applied.push("vector");
  const first = evaluateMemoryProfile(profile, [...candidates.values()], args.now ?? new Date());
  let graphInfo: GraphInfo | undefined;
  let finalEval = first;
  if (mech.includes("graph")) {
    const g = graphExpandInto(root, first.hits.map((h) => String(h.path)), candidates, { asOf });
    graphInfo = g.info;
    applied.push("graph");
    if (g.added > 0) finalEval = evaluateMemoryProfile(profile, [...candidates.values()], args.now ?? new Date());
  }
  if (useTemporal) applied.push("temporal");
  return {
    hits: finalEval.hits,
    report: finalEval.report,
    extras: {
      mechanism: effectiveMechanism(profile),
      applied_mechanisms: applied,
      vector: v.info,
      ...(graphInfo ? { graph: graphInfo } : {}),
      ...(asOf ? { temporal: { as_of: asOf } } : {}),
    },
  };
}
