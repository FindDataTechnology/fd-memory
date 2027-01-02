// Code memory recall — `code-repo` domain profile (us-mkf-code-memory).
//
// Pipeline over the indexed symbol graph (src/code-index.ts):
//   keyword   identifier / path / signature / snippet word match
//   vector    embed the query, cosine over code:<repo>@<sym_id> page_vectors
//   graph     caller/callee/defines/imports expansion over code_edges: default
//             ego ranking (rankEgoGraph, weighted + decayed, 3 hops max, cycles
//             scored once); graphRanking="ppr" adds an opt-in weighted
//             personalized-PageRank graph face; "legacy" keeps the 1–2 hop graphExpand
//   fusion    reciprocal-rank fusion (RRF) across the faces that ran
//   view      token-budgeted repo-map (signature-level hits, snippet preview)
//
// A face that is declared but unconfigured is a named error surfaced by the
// caller (vector_unavailable), never a silent fallback.

import type { StoreRoot } from "./store.js";
import { type CodeSymbol, CODE_VECTOR_PREFIX, codeVectorKey, loadCodeSymbols } from "./code-index.js";
import { cosine, type EmbedFn } from "./profile-recall.js";
import { type EgoEdge, rankEgoGraph, rankPprGraph } from "./code-ego-graph.js";

export interface CodeRecallArgs {
  root: StoreRoot;
  query: string;
  limit: number;
  mechanisms: string[];
  repo?: string | null;
  embed?: EmbedFn | null;
  /** token budget for the repo-map view (default 2000) */
  budget?: number;
  now?: Date;
  /** domain / visibility of the calling profile, used to admit knowledge pages */
  profileDomain?: string;
  profileVisibility?: string[];
  /** bitemporal read for symbol-attached knowledge pages */
  asOf?: string;
  /**
   * graph face ranking: "ego" (default) ranks seeds + neighbourhood with
   * weighted/decayed multi-hop propagation (rankEgoGraph, 3 hops max);
   * "ppr" runs a weighted personalized PageRank graph face over fused seeds;
   * "legacy" keeps the original exact-name/vector-seed 1–2 hop graphExpand.
   */
  graphRanking?: "ego" | "ppr" | "legacy";
  /** override the non-relational graph face weight (relational queries always use 1) */
  graphWeight?: number;
}

export interface CodeKeywordInfo {
  tokens: string[];
  candidates: number;
}

export interface CodeVectorInfo {
  model: string;
  dim: number;
  scanned: number;
  seeds: number;
}

export interface CodeGraphInfo {
  seeds: number;
  neighbors: number;
  hops: number;
  incoming: number;
  outgoing: number;
  /** Graph face ranking that produced this report (default ego when omitted). */
  ranking?: "ego" | "ppr" | "legacy";
}

export interface CodeVia {
  from: string;
  relation: string;
  hop: number;
}

export interface CodeHit {
  ref: string;
  repo: string;
  path: string;
  name: string;
  kind: string;
  parent: string;
  start_line: number;
  end_line: number;
  signature: string;
  snippet: string;
  score: number;
  sources: string[];
  via?: CodeVia[];
  /** knowledge pages attached to a symbol (kind=decision/gotcha/convention/…) */
  project?: string;
  page_type?: string;
  metadata?: Record<string, unknown>;
  superseded_by?: string | null;
}

export interface CodeRecallOutcome {
  hits: CodeHit[];
  /** number of fused candidates before limit/budget */
  candidates: number;
  /** hits dropped by limit or token budget */
  truncated: boolean;
  /** primary seed face: semantic > vector > keyword (code profiles use keyword|vector) */
  mechanism: "keyword" | "vector";
  applied_mechanisms: string[];
  keyword: CodeKeywordInfo;
  vector?: CodeVectorInfo;
  graph?: CodeGraphInfo;
  temporal?: { as_of: string };
  knowledge_pages?: number;
  budget_tokens: number;
  used_tokens: number;
  repos: string[];
  /** repositories with no index yet */
  unindexed: boolean;
}

const RRF_K = 60;

const QUERY_STOPWORDS = new Set([
  "the", "a", "an", "of", "to", "in", "on", "for", "from", "into", "by", "with",
  "and", "or", "is", "are", "be", "can", "should", "that", "this", "it", "as",
  "which", "what", "who", "where", "when", "how", "does", "do", "did",
]);

export function codeQueryTokens(query: string): string[] {
  const raw = query.toLowerCase().match(/[\p{L}\p{N}_$]+/gu) ?? [];
  const out: string[] = [];
  for (const t of raw) {
    if (t.length < 2 || QUERY_STOPWORDS.has(t)) continue;
    if (!out.includes(t)) out.push(t);
    if (out.length >= 8) break;
  }
  return out;
}

/** Estimate the repo-map token cost of one hit (whitespace-free char/4 heuristic). */
export function codeHitTokens(hit: Pick<CodeHit, "signature" | "name" | "path" | "snippet">): number {
  return Math.max(4, Math.ceil((hit.signature.length + hit.name.length + hit.path.length + Math.min(hit.snippet.length, 400) + 8) / 4));
}

export function codeRef(repo: string, symId: string): string {
  return `${repo}/${symId}`;
}

function parseJsonList(s: unknown): string[] {
  if (typeof s !== "string") return [];
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

interface SymbolRow {
  repo: string;
  sym_id: string;
  file: string;
  name: string;
  kind: string;
  parent: string;
  start_line: number;
  end_line: number;
  signature: string;
  snippet: string;
}

interface Fused {
  repo: string;
  sym: CodeSymbol;
  score: number;
  sources: Set<string>;
  via: CodeVia[];
}

function keywordSeed(
  root: StoreRoot,
  repo: string,
  query: string,
  tokens: string[],
  symbolsById: Map<string, CodeSymbol>,
  fused: Map<string, Fused>,
): number {
  if (tokens.length === 0) return 0;
  const conds: string[] = [];
  const nameConds: string[] = [];
  const params: string[] = [repo];
  const nameParams: string[] = [repo];
  for (const t of tokens) {
    conds.push("(name ILIKE ? OR signature ILIKE ? OR file ILIKE ? OR snippet ILIKE ?)");
    nameConds.push("name ILIKE ?");
    const like = `%${t}%`;
    params.push(like, like, like, like);
    nameParams.push(like);
  }
  // Exact/name matches are fetched first and preferentially: on a large repo
  // the general OR query's LIMIT 500 can otherwise be filled by common tokens
  // (e.g. "function"/"calls") and drop the exact symbol seed entirely.
  const select = "SELECT repo, sym_id, file, name, kind, parent, start_line, end_line, signature, snippet FROM code_symbols";
  const byId = new Map<string, SymbolRow>();
  try {
    const named = root.db.db.prepare(
      `${select} WHERE repo=? AND (${nameConds.join(" OR ")}) LIMIT 200`,
    ).all(...nameParams) as unknown as SymbolRow[];
    for (const r of named) byId.set(String(r.sym_id), r);
  } catch {
    /* fall through to the general query */
  }
  try {
    const rows = root.db.db.prepare(
      `${select} WHERE repo=? AND (${conds.join(" OR ")}) LIMIT 500`,
    ).all(...params) as unknown as SymbolRow[];
    for (const r of rows) if (!byId.has(String(r.sym_id))) byId.set(String(r.sym_id), r);
  } catch {
    /* keep whatever the name query returned */
  }
  const rows = [...byId.values()];
  const phrase = query.trim().toLowerCase();
  const scored: Array<{ id: string; score: number }> = [];
  for (const r of rows) {
    const name = String(r.name).toLowerCase();
    const file = String(r.file).toLowerCase();
    const sig = String(r.signature).toLowerCase();
    const snip = String(r.snippet).toLowerCase();
    let score = 0;
    for (const t of tokens) {
      if (name === t) score += 12;
      else if (name.includes(t)) score += 8;
      if (file.includes(t)) score += 4;
      if (sig.includes(t)) score += 3;
      if (snip.includes(t)) score += 1;
    }
    if (phrase.length >= 3) {
      if (name === phrase) score += 25;
      else if (sig.includes(phrase)) score += 6;
    }
    if (score > 0) scored.push({ id: String(r.sym_id), score });
  }
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const top = scored.slice(0, 100);
  const maxScore = top.length ? top[0].score : 1;
  top.forEach((s, i) => {
    const sym = symbolsById.get(s.id);
    if (!sym) return;
    const f = fused.get(s.id) ?? { repo, sym, score: 0, sources: new Set<string>(), via: [] };
    f.score += 1 / (RRF_K + i + 1);
    f.sources.add("keyword");
    f.via.push({ from: `keyword:${(s.score / maxScore).toFixed(3)}`, relation: "match", hop: 0 });
    fused.set(s.id, f);
  });
  return top.length;
}

async function vectorSeed(
  root: StoreRoot,
  repo: string,
  query: string,
  embed: EmbedFn,
  symbolsById: Map<string, CodeSymbol>,
  fused: Map<string, Fused>,
): Promise<CodeVectorInfo> {
  const q = await embed([query]);
  const qv = q.vectors[0];
  if (!qv || qv.length === 0) return { model: q.model, dim: 0, scanned: 0, seeds: 0 };
  const prefix = `${CODE_VECTOR_PREFIX}${repo}@`;
  const scored: Array<{ id: string; score: number }> = [];
  let scanned = 0;
  for (const v of await root.db.allPageVectorsAsync(q.model)) {
    if (!v.page_rel.startsWith(prefix)) continue;
    if (v.vector.length !== qv.length) continue;
    scanned++;
    scored.push({ id: v.page_rel.slice(prefix.length), score: cosine(qv, v.vector) });
  }
  // A vector seed must be meaningfully close: low-cosine neighbours are noise
  // and would flood the fusion (and pre-visit every node before graph expansion).
  scored.sort((a, b) => b.score - a.score || a.id.localeCompare(b.id));
  const top = scored.filter((s) => s.score >= 0.2).slice(0, 30);
  let seeds = 0;
  top.forEach((s, i) => {
    const sym = symbolsById.get(s.id);
    if (!sym) return;
    seeds++;
    const f = fused.get(s.id) ?? { repo, sym, score: 0, sources: new Set<string>(), via: [] };
    f.score += 1 / (RRF_K + i + 1);
    f.sources.add("vector");
    f.via.push({ from: `vector:${s.score.toFixed(3)}`, relation: "similar", hop: 0 });
    fused.set(s.id, f);
  });
  return { model: q.model, dim: qv.length, scanned, seeds };
}

function graphExpand(
  root: StoreRoot,
  repo: string,
  seedIds: string[],
  symbolsById: Map<string, CodeSymbol>,
  fused: Map<string, Fused>,
  opts: { hops?: number; cap?: number; weight?: number; boostExisting?: boolean } = {},
): CodeGraphInfo {
  const maxHops = Math.max(1, Math.min(2, opts.hops ?? 2));
  const cap = Math.max(1, opts.cap ?? 60);
  const weight = opts.weight ?? 0.35;
  const boostExisting = opts.boostExisting === true;
  const expanded = new Set<string>();
  const scored = new Set<string>();
  const seedSet = new Set(seedIds);
  let frontier = seedIds.slice(0, 8);
  const seedCount = frontier.length;
  let incoming = 0;
  let outgoing = 0;
  let order = 0;
  const info: CodeGraphInfo = { seeds: seedCount, neighbors: 0, hops: 0, incoming: 0, outgoing: 0, ranking: "legacy" };
  const edgeRank = (rel: string) => (rel === "calls" || rel === "references" ? 0 : rel === "imports" || rel === "contains" ? 1 : 2);
  for (let hop = 1; hop <= maxHops && frontier.length > 0; hop++) {
    const step: string[] = [];
    for (const from of frontier) {
      if (expanded.has(from)) continue;
      expanded.add(from);
      const fromRef = `sym:${from}`;
      let rows: Array<{ from_ref: string; to_ref: string; relation: string }> = [];
      try {
        rows = root.db.db.prepare(
          "SELECT from_ref, to_ref, relation FROM code_edges WHERE repo=? AND (from_ref=? OR to_ref=?) LIMIT 120",
        ).all(repo, fromRef, fromRef) as unknown as Array<{ from_ref: string; to_ref: string; relation: string }>;
      } catch {
        rows = [];
      }
      rows.sort((a, b) => edgeRank(a.relation) - edgeRank(b.relation));
      for (const e of rows) {
        let neighborId: string | null = null;
        if (e.from_ref === fromRef && e.to_ref.startsWith("sym:")) {
          neighborId = e.to_ref.slice(4);
          if (neighborId === from) continue;
        } else if (e.to_ref === fromRef && e.from_ref.startsWith("sym:")) {
          neighborId = e.from_ref.slice(4);
          if (neighborId === from) continue;
        } else {
          continue;
        }
        const sym = symbolsById.get(neighborId);
        if (!sym) continue;
        if (e.from_ref === fromRef) outgoing++; else incoming++;
        // Graph is its own ranked face fused by RRF; 2-hop neighbours are
        // discounted. By default an existing keyword candidate keeps its
        // keyword rank (graph only adds graph-only neighbours, never displaces
        // the exact symbol); explicit caller queries may boost existing ones.
        if (!boostExisting && fused.has(neighborId)) {
          // Keep its keyword/vector rank, but still walk through it for the
          // second hop (e.g. computeBackoff ← retryLoop ← withRetry).
          if (!expanded.has(neighborId) && !seedSet.has(neighborId) && !step.includes(neighborId)) step.push(neighborId);
          continue;
        }
        if (!scored.has(neighborId)) {
          scored.add(neighborId);
          const f = fused.get(neighborId) ?? { repo, sym, score: 0, sources: new Set<string>(), via: [] };
          f.score += weight * (hop === 1 ? 1 : 0.5) / (RRF_K + order + 1);
          order++;
          f.sources.add("graph");
          f.via.push({ from, relation: e.relation, hop });
          fused.set(neighborId, f);
          info.neighbors++;
          if (info.neighbors >= cap) break;
        }
        if (!expanded.has(neighborId) && !seedSet.has(neighborId)) step.push(neighborId);
      }
      if (info.neighbors >= cap) break;
    }
    if (step.length > 0) info.hops = hop;
    frontier = step;
    if (info.neighbors >= cap) break;
  }
  info.incoming = incoming;
  info.outgoing = outgoing;
  return info;
}

const EGO_SEED_LIMIT = 5;
const EGO_NODE_CAP = 60;

/**
 * Ego-graph expansion (memory-code-graph-ranking): seeds are the top fused
 * keyword/vector candidates — not only exact symbol-name tokens — so a
 * natural-language description can still walk the call/reference graph.
 * Neighbours come from rankEgoGraph (bidirectional, weighted, decayed, 3 hops
 * max, cycles scored once); they are fused with the same RRF face weighting
 * as the legacy path while existing candidates keep their keyword/vector rank
 * unless the query is relational.
 */
function graphExpandEgo(
  root: StoreRoot,
  repo: string,
  symbolsById: Map<string, CodeSymbol>,
  fused: Map<string, Fused>,
  opts: { weight?: number; boostExisting?: boolean; cap?: number; seedLimit?: number } = {},
): CodeGraphInfo {
  const cap = Math.max(1, opts.cap ?? EGO_NODE_CAP);
  const weight = opts.weight ?? 0.35;
  const boostExisting = opts.boostExisting === true;
  const seeds = [...fused.entries()]
    .filter(([, f]) => f.sources.has("keyword") || f.sources.has("vector"))
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, opts.seedLimit ?? EGO_SEED_LIMIT))
    .map(([id]) => id);
  const info: CodeGraphInfo = { seeds: seeds.length, neighbors: 0, hops: 0, incoming: 0, outgoing: 0, ranking: "ego" };
  if (seeds.length === 0) return info;

  const edges = loadCodeSymbolEdges(root, repo, symbolsById);
  const ranked = rankEgoGraph(edges, { seeds });
  let order = 0;
  for (const node of ranked) {
    const sym = symbolsById.get(node.symId);
    if (!sym) continue;
    const existing = fused.get(node.symId);
    if (existing && !boostExisting) {
      // Keep the keyword/vector rank, only annotate the graph arrival.
      existing.sources.add("graph");
      for (const v of node.via) existing.via.push({ from: v.from, relation: v.relation, hop: v.hop });
      info.hops = Math.max(info.hops, node.hop);
      for (const v of node.via) {
        if (v.direction === "out") info.outgoing++;
        else info.incoming++;
      }
      continue;
    }
    if (!existing && info.neighbors >= cap) break;
    const f = existing ?? { repo, sym, score: 0, sources: new Set<string>(), via: [] };
    f.score += weight * (1 / (RRF_K + order + 1));
    order++;
    f.sources.add("graph");
    for (const v of node.via) f.via.push({ from: v.from, relation: v.relation, hop: v.hop });
    if (!existing) {
      fused.set(node.symId, f);
      info.neighbors++;
    }
    info.hops = Math.max(info.hops, node.hop);
    for (const v of node.via) {
      if (v.direction === "out") info.outgoing++;
      else info.incoming++;
    }
  }
  return info;
}


function loadCodeSymbolEdges(
  root: StoreRoot,
  repo: string,
  symbolsById: Map<string, CodeSymbol>,
): EgoEdge[] {
  let rows: Array<{ from_ref: string; to_ref: string; relation: string }> = [];
  try {
    rows = root.db.db.prepare("SELECT from_ref, to_ref, relation FROM code_edges WHERE repo=?").all(repo) as unknown as Array<{ from_ref: string; to_ref: string; relation: string }>;
  } catch {
    rows = [];
  }
  const edges: EgoEdge[] = [];
  for (const r of rows) {
    const fromRef = String(r.from_ref);
    const toRef = String(r.to_ref);
    if (!fromRef.startsWith("sym:") || !toRef.startsWith("sym:")) continue;
    const from = fromRef.slice(4);
    const to = toRef.slice(4);
    if (!symbolsById.has(from) || !symbolsById.has(to)) continue;
    edges.push({ from, to, relation: String(r.relation) });
  }
  return edges;
}

const PPR_SEED_LIMIT = 12;
const PPR_NODE_CAP = 80;

function graphExpandPpr(
  root: StoreRoot,
  repo: string,
  symbolsById: Map<string, CodeSymbol>,
  fused: Map<string, Fused>,
  opts: { weight?: number; cap?: number; seedLimit?: number; boostExisting?: boolean } = {},
): CodeGraphInfo {
  const cap = Math.max(1, opts.cap ?? PPR_NODE_CAP);
  const weight = opts.weight ?? 0.35;
  const boostExisting = opts.boostExisting === true;
  const seedEntries = [...fused.entries()]
    .filter(([, f]) => (f.sources.has("keyword") || f.sources.has("vector")) && f.score > 0)
    .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
    .slice(0, Math.max(1, opts.seedLimit ?? PPR_SEED_LIMIT));
  const seedWeights: Record<string, number> = {};
  for (const [id, f] of seedEntries) seedWeights[id] = f.score;
  const info: CodeGraphInfo = { seeds: seedEntries.length, neighbors: 0, hops: 0, incoming: 0, outgoing: 0, ranking: "ppr" };
  if (seedEntries.length === 0) return info;

  const edges = loadCodeSymbolEdges(root, repo, symbolsById);
  const ranked = rankPprGraph(edges, { seeds: seedWeights, maxNodes: cap });
  let order = 0;
  for (const node of ranked) {
    const sym = symbolsById.get(node.symId);
    if (!sym) continue;
    const existing = fused.get(node.symId);
    if (existing && !boostExisting) {
      // Keep the keyword/vector rank; only annotate the graph arrival.
      existing.sources.add("graph");
      for (const v of node.via) existing.via.push({ from: v.from, relation: v.relation, hop: v.hop });
      info.hops = Math.max(info.hops, node.hop);
      for (const v of node.via) {
        if (v.direction === "out") info.outgoing++;
        else info.incoming++;
      }
      continue;
    }
    const f = existing ?? { repo, sym, score: 0, sources: new Set<string>(), via: [] };
    // A graph face carries its own RRF contribution; overlapping candidates
    // receive the boost only on relational queries (same fusion rule as ego).
    f.score += weight * (1 / (RRF_K + order + 1));
    order++;
    f.sources.add("graph");
    for (const v of node.via) f.via.push({ from: v.from, relation: v.relation, hop: v.hop });
    if (!existing) {
      fused.set(node.symId, f);
      info.neighbors++;
    }
    info.hops = Math.max(info.hops, node.hop);
    for (const v of node.via) {
      if (v.direction === "out") info.outgoing++;
      else info.incoming++;
    }
  }
  return info;
}

/** List repositories that have a code index in this root. */
export function listIndexedRepos(root: StoreRoot): Array<{ repo: string; files: number; symbols: number; edges: number }> {
  const rows = root.db.db.prepare(
    `SELECT f.repo AS repo,
            (SELECT COUNT(*) FROM code_files x WHERE x.repo=f.repo) AS files,
            (SELECT COUNT(*) FROM code_symbols s WHERE s.repo=f.repo) AS symbols,
            (SELECT COUNT(*) FROM code_edges e WHERE e.repo=f.repo) AS edges
     FROM (SELECT DISTINCT repo FROM code_files) f ORDER BY f.repo`,
  ).all() as Array<{ repo: string; files: number; symbols: number; edges: number }>;
  return rows.map((r) => ({ repo: String(r.repo), files: Number(r.files), symbols: Number(r.symbols), edges: Number(r.edges) }));
}

interface KnowledgeRow {
  path: string;
  title: string;
  snippet: string;
  project: string;
  type: string;
  metadata?: string | Record<string, unknown> | null;
  superseded_by?: string | null;
  superseded_at?: string | null;
}

function parseMetaObject(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "object") return raw as Record<string, unknown>;
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return {};
}

/**
 * Knowledge pages attached to symbols (decision / gotcha / convention): a wiki
 * page opts in by carrying metadata.code_refs = ["<repo>/<sym_id>", …].
 * Loaded through pagesByPaths so alive / supersede / as_of semantics apply —
 * at an as_of instant the old conclusion is returned (with superseded_by),
 * today only the revision is.
 */
function knowledgePagesFor(
  root: StoreRoot,
  repo: string,
  symbolIds: string[],
  args: { asOf?: string; visibility?: string[]; domain?: string },
): Array<{ row: KnowledgeRow; viaSym: string; ref: string; meta: Record<string, unknown> }> {
  if (symbolIds.length === 0) return [];
  const wanted = new Map(symbolIds.map((id) => [codeRef(repo, id), id]));
  let rows: Array<{ path: string; metadata?: string }> = [];
  try {
    rows = root.db.db.prepare("SELECT path, metadata FROM pages WHERE metadata LIKE '%\"code_refs\"%' LIMIT 1000").all() as unknown as Array<{ path: string; metadata?: string }>;
  } catch {
    rows = [];
  }
  const matchRef = new Map<string, string>();
  for (const r of rows) {
    const meta = parseMetaObject(r.metadata);
    const refs = Array.isArray(meta.code_refs) ? meta.code_refs.map(String) : [];
    const hit = refs.find((x) => wanted.has(x));
    if (!hit) continue;
    if (args.domain && typeof meta.domain === "string" && meta.domain !== args.domain) continue;
    if (args.visibility && args.visibility.length > 0) {
      const audience = typeof meta.audience === "string" ? meta.audience : "";
      if (audience && !args.visibility.includes(audience)) continue;
    }
    matchRef.set(String(r.path), wanted.get(hit)!);
  }
  if (matchRef.size === 0) return [];
  let pages: KnowledgeRow[] = [];
  try {
    pages = root.db.pagesByPaths([...matchRef.keys()], args.asOf ? { asOf: args.asOf } : undefined) as unknown as KnowledgeRow[];
  } catch {
    pages = [];
  }
  const out: Array<{ row: KnowledgeRow; viaSym: string; ref: string; meta: Record<string, unknown> }> = [];
  for (const p of pages) {
    const meta = parseMetaObject(p.metadata);
    const refs = Array.isArray(meta.code_refs) ? meta.code_refs.map(String) : [];
    const linked = refs.find((x) => wanted.has(x));
    if (!linked) continue;
    out.push({ row: p, viaSym: wanted.get(linked)!, ref: linked, meta });
  }
  return out;
}

/**
 * Recall over the code symbol graph under a code profile's mechanisms.
 */
export async function codeRecall(args: CodeRecallArgs): Promise<CodeRecallOutcome> {
  const { root, query } = args;
  const mech = args.mechanisms ?? [];
  const useVector = mech.includes("vector");
  const useGraph = mech.includes("graph");
  const tokens = codeQueryTokens(query);
  const budget = Math.max(10, Math.floor(args.budget ?? 2000));
  const limit = Math.max(1, Math.min(200, Math.floor(args.limit)));

  let repos: string[];
  if (args.repo && args.repo.trim()) repos = [args.repo.trim()];
  else repos = listIndexedRepos(root).map((r) => r.repo);

  const allHits: Array<{ hit: CodeHit; repoOrder: number; index: number }> = [];
  const keywordInfo: CodeKeywordInfo = { tokens, candidates: 0 };
  let vectorInfo: CodeVectorInfo | undefined;
  let graphInfo: CodeGraphInfo | undefined;
  let knowledgeCount = 0;
  let repoOrder = 0;

  for (const repo of repos) {
    const symbols = loadCodeSymbols(root, repo);
    if (symbols.length === 0) continue;
    const byId = new Map(symbols.map((s) => [s.symId, s]));
    const fused = new Map<string, Fused>();

    keywordInfo.candidates += keywordSeed(root, repo, query, tokens, byId, fused);
    if (useVector && args.embed) {
      const v = await vectorSeed(root, repo, query, args.embed, byId, fused);
      vectorInfo = vectorInfo
        ? { model: v.model, dim: v.dim, scanned: vectorInfo.scanned + v.scanned, seeds: vectorInfo.seeds + v.seeds }
        : v;
    }
    if (useGraph && fused.size > 0) {
      const relational =
        /\b(who|which|what)\b[^?]*\bcalls?\b|\bcallers?\b|\bwho calls\b|\breferences? to\b/i.test(query) ||
        /谁调用|调用方|谁引用|引用方/.test(query);
      let g: CodeGraphInfo | null = null;
      if (args.graphRanking === "ppr") {
        const ppr = graphExpandPpr(root, repo, byId, fused, {
          weight: relational ? 1 : (args.graphWeight ?? 0.35),
          boostExisting: relational,
        });
        if (ppr.seeds > 0) g = ppr;
      } else if (args.graphRanking === "legacy") {
        // Legacy entity-anchored expansion: only anchor on symbols named exactly
        // by a query token (e.g. "who calls parseCodeFile") or vector seeds.
        const tokenSet = new Set(tokens);
        const exactSeeds = [...fused.keys()].filter((id) => {
          const sym = byId.get(id);
          if (!sym) return false;
          const n = sym.name.toLowerCase();
          return tokenSet.has(n) || tokenSet.has(n.split(".").pop() ?? n);
        });
        const vectorSeeds = useVector
          ? [...fused.entries()]
              .filter(([, f]) => f.sources.has("vector"))
              .sort((a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]))
              .slice(0, 3)
              .map(([id]) => id)
          : [];
        const seeds = [...new Set([...exactSeeds, ...vectorSeeds])];
        if (seeds.length > 0) {
          g = graphExpand(root, repo, seeds, byId, fused, {
            weight: relational ? 1 : 0.35,
            boostExisting: relational,
          });
        }
      } else {
        const ego = graphExpandEgo(root, repo, byId, fused, {
          weight: relational ? 1 : (args.graphWeight ?? 0.35),
          boostExisting: relational,
        });
        if (ego.seeds > 0) g = ego;
      }
      if (g) {
        graphInfo = graphInfo
          ? {
              seeds: graphInfo.seeds + g.seeds,
              neighbors: graphInfo.neighbors + g.neighbors,
              hops: Math.max(graphInfo.hops, g.hops),
              incoming: graphInfo.incoming + g.incoming,
              outgoing: graphInfo.outgoing + g.outgoing,
              ...(g.ranking ? { ranking: g.ranking } : {}),
            }
          : g;
      }
    }

    const ordered = [...fused.entries()].sort(
      (a, b) => b[1].score - a[1].score || a[0].localeCompare(b[0]),
    );

    // Symbol-attached knowledge pages (A2): only when graph is enabled; the
    // page inherits a fraction of its best seed's score and carries via=knowledge.
    if (useGraph && ordered.length > 0) {
      const bestScore = ordered[0][1].score;
      const linked = knowledgePagesFor(root, repo, ordered.map(([id]) => id), {
        asOf: args.asOf,
        visibility: args.profileVisibility,
        domain: args.profileDomain,
      });
      linked.forEach((k, i) => {
        const p = k.row;
        const meta = k.meta;
        const title = String(p.title ?? p.path);
        knowledgeCount++;
        allHits.push({
          repoOrder,
          index: ordered.length + i,
          hit: {
            ref: `page:${p.path}`,
            repo,
            path: p.path,
            name: title,
            kind: "knowledge",
            parent: k.ref,
            start_line: 0,
            end_line: 0,
            signature: `${String(meta.relation ?? p.type ?? "knowledge")}: ${title}`,
            snippet: String(p.snippet ?? "").length > 400 ? String(p.snippet).slice(0, 400) + "…" : String(p.snippet ?? ""),
            score: Math.round(bestScore * 0.8 * 1e6) / 1e6,
            sources: ["graph"],
            via: [{ from: k.ref, relation: "knowledge", hop: 1 }],
            project: String(p.project ?? ""),
            page_type: String(p.type ?? ""),
            metadata: meta,
            ...(p.superseded_by ? { superseded_by: String(p.superseded_by) } : {}),
          },
        });
      });
    }

    ordered.forEach(([id, f], i) => {
      const order: string[] = ["keyword", "vector", "graph"];
      const sources = order.filter((s) => f.sources.has(s));
      allHits.push({
        repoOrder,
        index: i,
        hit: {
          ref: codeRef(repo, id),
          repo,
          path: f.sym.file,
          name: f.sym.name,
          kind: f.sym.kind,
          parent: f.sym.parent,
          start_line: f.sym.startLine,
          end_line: f.sym.endLine,
          signature: f.sym.signature,
          snippet: f.sym.snippet.length > 400 ? f.sym.snippet.slice(0, 400) + "…" : f.sym.snippet,
          score: Math.round(f.score * 1e6) / 1e6,
          sources,
          ...(f.via.length ? { via: f.via.slice(0, 4) } : {}),
        },
      });
    });
    repoOrder++;
  }

  allHits.sort((a, b) => b.hit.score - a.hit.score || a.repoOrder - b.repoOrder || a.index - b.index);
  const candidates = allHits.length;

  // Token-budgeted repo-map view: signatures first, snippets previewed.
  const picked: CodeHit[] = [];
  let used = 0;
  for (const h of allHits) {
    const cost = codeHitTokens(h.hit);
    if (picked.length >= limit) break;
    if (used + cost > budget) break;
    picked.push(h.hit);
    used += cost;
  }
  const truncated = candidates > picked.length;

  const primary: "keyword" | "vector" = useVector && (mech.includes("keyword") === false || (vectorInfo?.seeds ?? 0) > 0)
    ? "vector"
    : useVector && keywordInfo.candidates === 0
      ? "vector"
      : "keyword";
  const applied: string[] = [];
  if (keywordInfo.candidates > 0 || !useVector) applied.push("keyword");
  if (vectorInfo) applied.push("vector");
  if (graphInfo) applied.push("graph");
  const useTemporal = mech.includes("temporal") && Boolean(args.asOf);
  if (useTemporal) applied.push("temporal");

  return {
    hits: picked,
    candidates,
    truncated,
    mechanism: primary,
    applied_mechanisms: applied,
    keyword: keywordInfo,
    ...(vectorInfo ? { vector: vectorInfo } : {}),
    ...(graphInfo ? { graph: graphInfo } : {}),
    ...(useTemporal ? { temporal: { as_of: String(args.asOf) } } : {}),
    knowledge_pages: knowledgeCount,
    budget_tokens: budget,
    used_tokens: used,
    repos,
    unindexed: repos.length === 0,
  };
}
