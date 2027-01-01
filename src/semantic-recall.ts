// Cross-session semantic recall (us-mkf-cross-session-qa).
//
// The keyword face (memory_query) can only find a conclusion when the question
// reuses its words. An agent asking with fresh wording gets nothing — exactly
// the "new session has to restate the context" failure the story names. This
// module bridges the gap with two LLM steps over the EXISTING keyword index:
//
//   1. expand  — ask the LLM for related search terms (synonyms, hypernyms,
//                colloquial names, related nouns), then run db.searchPages for
//                each term and union the candidates by path;
//   2. rerank  — ask the LLM which candidates actually answer the question,
//                ordered.
//
// Superseded pages stay excluded because every candidate comes from
// db.searchPages (which applies the live predicate; includeSuperseded is off).
// Each hit carries the session it came from (metadata.session_id, a
// "session:<id>" source, or a project/sessions/<sid>.md path) so a conclusion
// is returned WITH its attribution.
//
// The LLM is injected (LlmFn) — callers wire semanticLlmFromEnv() on the
// server, tests inject a scripted double.

import type { StoreRoot } from "./store.js";

export type LlmFn = (prompt: string, maxTokens?: number) => Promise<string>;

export interface SemanticHit {
  path: string;
  title: string;
  snippet: string;
  project: string;
  type: string;
  metadata?: Record<string, unknown>;
  sources?: string[];
  session_id: string | null;
  attribution: "metadata.session_id" | "source" | "session_page" | "none";
  superseded_by?: string | null;
}

export interface SemanticRecallResult {
  query: string;
  expanded_terms: string[];
  candidates: number;
  reranked: boolean;
  results: SemanticHit[];
  /** Derived head-word terms searched because the expansion's terms hit nothing. */
  broadened_terms?: string[];
}

export interface SemanticRecallOptions {
  llm: LlmFn;
  limit?: number;
  projects?: string[] | null;
}

/** Parse the LLM's term list: a JSON array if present, else lines/commas. */
export function parseTermList(text: string): string[] {
  const raw = String(text ?? "").trim();
  if (!raw) return [];
  const out: string[] = [];
  const push = (s: unknown) => {
    if (typeof s !== "string") return;
    const t = s.replace(/^[\s\-*•·\d.、)）"'"'[\]【】]+/, "").replace(/["'"'\[\]【】]+$/g, "").trim();
    if (!t || t.length > 40) return;
    if (!out.includes(t)) out.push(t);
  };
  const bracket = raw.match(/\[[\s\S]*\]/);
  if (bracket) {
    try {
      const arr = JSON.parse(bracket[0]) as unknown;
      if (Array.isArray(arr)) {
        for (const x of arr) push(x);
        if (out.length > 0) return out.slice(0, 16);
      }
    } catch { /* fall through to line splitting */ }
  }
  for (const line of raw.split(/[\n,，;；、]+/)) push(line);
  return out.slice(0, 16);
}

export async function expandQuery(llm: LlmFn, query: string): Promise<string[]> {
  const prompt = [
    "You are a recall assistant. Given the question below, output a JSON array of 6-12 short search terms (same language as the question) that would appear in personal notes answering it: synonyms, related nouns, colloquial names, hypernyms.",
    "Do not include the question itself. Output only the JSON array.",
    `Question: ${query}`,
  ].join("\n");
  const text = await llm(prompt, 800);
  return parseTermList(text);
}

function parseRanking(text: string, n: number): number[] {
  const raw = String(text ?? "");
  const bracket = raw.match(/\[[\s\S]*\]/);
  if (!bracket) return [];
  try {
    const arr = JSON.parse(bracket[0]) as unknown;
    if (!Array.isArray(arr)) return [];
    const out: number[] = [];
    for (const x of arr) {
      const k = typeof x === "number" ? x : Number(String(x).trim());
      if (Number.isInteger(k) && k >= 1 && k <= n && !out.includes(k)) out.push(k);
    }
    return out;
  } catch {
    return [];
  }
}

async function rerank(llm: LlmFn, query: string, rows: Array<{ path: string; title: string; snippet: string }>): Promise<number[]> {
  const lines = rows.map((r, i) => `${i + 1}. ${String(r.title).slice(0, 80)} — ${String(r.snippet ?? "").replace(/\s+/g, " ").slice(0, 160)}`);
  const prompt = [
    "You are selecting memory notes that answer a question.",
    "Question: " + query,
    "Candidates:",
    ...lines,
    "Return a JSON array of the candidate numbers that answer the question, most relevant first. Exclude candidates that do not answer it. If none answer, return []. Output only the JSON array.",
  ].join("\n");
  const text = await llm(prompt, 800);
  return parseRanking(text, rows.length);
}

function parseMeta(raw: unknown): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (typeof raw === "object") return raw as Record<string, unknown>;
  try {
    const v = JSON.parse(String(raw));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

function parseSources(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.map(String);
  try {
    const v = JSON.parse(String(raw ?? "[]"));
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

/** Resolve which session a page's conclusion came from. */
export function sessionOf(row: { path: string; metadata?: unknown; sources?: unknown }): { session_id: string | null; attribution: SemanticHit["attribution"] } {
  const meta = parseMeta(row.metadata);
  const fromMeta = meta && (typeof meta.session_id === "string" ? meta.session_id : typeof meta.sessionId === "string" ? meta.sessionId : null);
  if (fromMeta && String(fromMeta).trim()) return { session_id: String(fromMeta).trim(), attribution: "metadata.session_id" };
  for (const s of parseSources(row.sources)) {
    const m = /^sessions?[:/](.+)$/.exec(s.trim());
    if (m && m[1]) return { session_id: m[1], attribution: "source" };
  }
  const mp = /^[^/]+\/sessions\/([^/]+)\.md$/.exec(String(row.path ?? ""));
  if (mp && mp[1]) return { session_id: mp[1], attribution: "session_page" };
  return { session_id: null, attribution: "none" };
}

/**
 * Second-pass search terms for when the expansion's terms hit nothing.
 *
 * Measured 2027-01-01 (live run against the gateway): the expansion model
 * returned only compound phrases — 「相机品牌」「镜头型号」「器材清单」… — and the
 * keyword face matches the phrase in order (ILIKE / CJK gap-tolerant LIKE),
 * so every term missed even though the corpus says 「旧相机」「镜头」. The
 * information was there; the term was a compound of the word we needed plus a
 * generic noun. Broadening slides 2-character windows over each CJK term (and
 * keeps latin words >= 3 chars), so 「相机品牌」 also searches 「相机」「品牌」.
 * Bounded: at most 24 unique derived terms.
 */
export function broadenTerms(terms: string[]): string[] {
  const out: string[] = [];
  const push = (s: string) => {
    if (s.length >= 2 && !out.includes(s)) out.push(s);
  };
  for (const raw of terms) {
    const t = String(raw ?? "").trim();
    if (!t) continue;
    if (/[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/.test(t)) {
      const chars = [...t.replace(/[^\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaffA-Za-z0-9]/g, "")];
      for (let i = 0; i + 1 < chars.length && out.length < 24; i++) push(chars[i] + chars[i + 1]);
    } else {
      for (const w of t.split(/[\s,，;；/、]+/)) if (w.length >= 3) push(w.toLowerCase());
    }
  }
  return out.slice(0, 24);
}

export async function semanticRecall(root: StoreRoot, query: string, opts: SemanticRecallOptions): Promise<SemanticRecallResult> {
  const limit = Math.max(1, Math.min(50, Math.floor(opts.limit ?? 10)));
  const terms = await expandQuery(opts.llm, query);
  const byPath = new Map<string, Record<string, unknown>>();
  const collect = (ts: string[]) => {
    // One synchronous round trip for the whole term list (searchPagesAny)
    // instead of one searchPages per term: 17 terms × searchPages stalled the
    // event loop 18s under load (watchdog, 2027-01-01).
    const rows = root.db.searchPagesAny(ts, 120, opts.projects ?? null) as unknown as Array<Record<string, unknown>>;
    for (const r of rows) {
      const p = String(r.path ?? "");
      if (p && !byPath.has(p)) byPath.set(p, r);
    }
  };
  const firstPass = [query, ...terms].map((t) => String(t ?? "").trim()).filter(Boolean);
  if (firstPass.length) collect(firstPass);
  // Zero candidates after the expansion means the terms did not match the
  // corpus' words — not that the memory is empty. Broaden once (see
  // broadenTerms) before giving up; the superseded exclusion still applies
  // because every row still comes from searchPagesAny.
  let broadenedTerms: string[] | undefined;
  if (byPath.size === 0) {
    const derived = [...new Set(broadenTerms([query, ...terms]))];
    if (derived.length) collect(derived);
    if (byPath.size > 0) broadenedTerms = derived;
  }
  const candidates = [...byPath.values()];
  if (candidates.length === 0) {
    return { query, expanded_terms: terms, candidates: 0, reranked: false, results: [] };
  }

  let ordered = candidates;
  let reranked = false;
  if (candidates.length > 1) {
    const order = await rerank(opts.llm, query, candidates as Array<{ path: string; title: string; snippet: string }>);
    if (order.length > 0) {
      // Keep the LLM's ranking first, then pad with the remaining keyword
      // candidates up to `limit`. A reranker that returns only the few
      // candidates it is sure about must not silently shrink the evidence
      // window (LongMemEval preference k=10: filtered rerank returned 3.07
      // excerpts/question vs keyword's 10, and scored 17/30 vs 20/30).
      const picked = order.map((k) => candidates[k - 1]);
      const pickedNumbers = new Set(order);
      const rest = candidates.filter((_, i) => !pickedNumbers.has(i + 1));
      ordered = [...picked, ...rest];
      reranked = true;
    }
  }

  const results: SemanticHit[] = ordered.slice(0, limit).map((r) => {
    const meta = parseMeta(r.metadata);
    const src = sessionOf({ path: String(r.path ?? ""), metadata: meta, sources: r.sources });
    return {
      path: String(r.path ?? ""),
      title: String(r.title ?? ""),
      snippet: String(r.snippet ?? ""),
      project: String(r.project ?? ""),
      type: String(r.type ?? ""),
      ...(meta ? { metadata: meta } : {}),
      sources: parseSources(r.sources),
      session_id: src.session_id,
      attribution: src.attribution,
      ...(r.superseded_by ? { superseded_by: String(r.superseded_by) } : {}),
    };
  });
  return { query, expanded_terms: terms, candidates: candidates.length, reranked, results, ...(broadenedTerms ? { broadened_terms: broadenedTerms } : {}) };
}

/**
 * Wire an Anthropic-compatible /v1/messages endpoint (env-configured):
 *   FD_MEMORY_SEMANTIC_URL   base URL, e.g. http://host:port (required)
 *   FD_MEMORY_SEMANTIC_KEY   x-api-key (required)
 *   FD_MEMORY_SEMANTIC_MODEL default "deepseek-flash"
 *   FD_MEMORY_SEMANTIC_TIMEOUT_MS per-call timeout (default 90000)
 * Returns null when unconfigured — the caller answers semantic_unavailable
 * rather than silently degrading to keyword recall.
 */
export function semanticLlmFromEnv(env: Record<string, string | undefined> = process.env): LlmFn | null {
  const base = String(env.FD_MEMORY_SEMANTIC_URL ?? "").trim().replace(/\/+$/, "");
  const key = String(env.FD_MEMORY_SEMANTIC_KEY ?? "").trim();
  if (!base || !key) return null;
  const model = String(env.FD_MEMORY_SEMANTIC_MODEL ?? "").trim() || "deepseek-flash";
  const timeoutRaw = Number(env.FD_MEMORY_SEMANTIC_TIMEOUT_MS ?? "");
  const timeoutMs = Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : 90_000;
  return async (prompt: string, maxTokens = 800) => {
    const res = await fetch(`${base}/v1/messages`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
      body: JSON.stringify({
        model,
        max_tokens: maxTokens,
        ...(model.startsWith("smart") || model.startsWith("ssmart") ? {} : { thinking: { type: "disabled" } }),
        temperature: 0,
        messages: [{ role: "user", content: prompt }],
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`semantic llm ${res.status}: ${(await res.text()).slice(0, 200)}`);
    const d = (await res.json()) as { content?: Array<{ type?: string; text?: string }> };
    return (d.content ?? []).filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
  };
}
