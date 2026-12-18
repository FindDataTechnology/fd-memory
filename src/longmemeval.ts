// Shared LongMemEval retrieval helpers (memory-longmemeval-retrieval 1.1)
//
// The runner in scripts/longmemeval-retrieval.mjs imports these from dist so the
// field parsing and query shaping have exactly one implementation — the first
// version copied them into the test, which is why a real regression could not
// turn the suite red.

/**
 * Normalise a LongMemEval question into the runner's `{session_id, turns}`
 * shape. The released files use haystack_sessions / haystack_session_ids /
 * answer_session_ids; fixtures use evidence_sessions. Both end up the same.
 */
export function normalizeQuestion<T extends Record<string, any>>(q: T): T & {
  evidence_sessions: Array<{ session_id: string; turns: Array<{ role: string; content: string; has_answer?: boolean }> }>;
  answer_session_ids: string[];
} {
  const anyQ = q as Record<string, any>;
  if (Array.isArray(anyQ.evidence_sessions) && anyQ.evidence_sessions.length > 0) {
    return {
      ...q,
      evidence_sessions: anyQ.evidence_sessions,
      answer_session_ids: Array.isArray(anyQ.answer_session_ids) && anyQ.answer_session_ids.length > 0
        ? anyQ.answer_session_ids
        : anyQ.evidence_sessions.map((s: any) => s.session_id),
    } as any;
  }
  const ids: string[] = Array.isArray(anyQ.haystack_session_ids) ? anyQ.haystack_session_ids : [];
  const sessions: any[] = Array.isArray(anyQ.haystack_sessions) ? anyQ.haystack_sessions : [];
  const evidence = sessions.map((turns, i) => ({
    session_id: ids[i] ?? `${anyQ.question_id ?? i}-s${i}`,
    turns: Array.isArray(turns) ? turns : [],
  }));
  return {
    ...q,
    evidence_sessions: evidence,
    // answer_session_ids names the sessions that CONTAIN the answer. Scoring
    // against the whole haystack would make recall trivially 1.0 — the oracle
    // file has haystack === answer for every question, so that mistake reads as
    // a perfect score on a benchmark that measures nothing.
    answer_session_ids: Array.isArray(anyQ.answer_session_ids) && anyQ.answer_session_ids.length > 0
      ? anyQ.answer_session_ids
      : evidence.map((s) => s.session_id),
  } as any;
}

const STOPWORDS = new Set((
  "a an the is are was were of to in on for with what which who when where how " +
  "did do does i my me you your it its and or but that this these those about " +
  "there their from at by as be been being has have had will would can could should"
).split(" "));

/**
 * Content words of a question. `searchPages` wraps a whole sentence in quotes,
 * which only matches a verbatim phrase; LongMemEval questions share content
 * words, not sentences, with their evidence.
 */
export function queryTerms(text: string): string[] {
  return [...new Set(
    String(text).toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/)
      .filter((w) => w.length > 2 && !STOPWORDS.has(w)),
  )];
}

/** FTS5 MATCH expression: quoted terms joined with OR. Empty when no terms. */
export function ftsOrExpression(text: string): string {
  const terms = queryTerms(text);
  return terms.length === 0 ? "" : terms.map((t) => `"${t}"`).join(" OR ");
}
