// Page-level page_vectors backfill / rebuild (`POST /admin/reembed`, `yongyi reembed`).
//
// Historically the route only embedded L2 distill output (`fact` /
// `experience`), so a root whose memory lives in notes (the live owner root is
// ~1000 notes, 311 of them synced experiences) reported `nothing embeddable`
// forever. The page vector companion store is derived data over *pages*: any
// page a recall surface can read is embeddable. Note/reference pages join the
// same single-model space; code symbol vectors (`code:<repo>@<sym>`) are
// written separately by code-index and are not touched here.
//
// Loss rule (2026-12-01) is unchanged: a vector is only ever replaced by a
// freshly built one, and no code path DELETEs an existing vector. The HTTP
// route keeps its original all-or-nothing semantics (a failed batch aborts
// before the store is touched). The CLI adds an opt-in `--resume` mode
// (only missing pages + commit per batch) for long backfills over an unstable
// upstream lane: completed batches stay committed and the next run picks up
// where it stopped without ever touching pages that already have a vector.

import type { StoreRoot } from "./store.js";
import { sidecarEmbed } from "./distill-scheduler.js";
import { noteVectorEvent } from "./metrics.js";

/** Page types that belong to the recallable page-level vector space. */
export const REEMBED_PAGE_TYPES = ["fact", "experience", "note", "reference"] as const;

export const REEMBED_DEFAULT_MAX_PAGES = 2000;

export interface PageReembedOptions {
  rootKey?: string;
  maxPages?: number;
  /** Rows per `/embed` request; defaults to FD_MEMORY_REEMBED_BATCH or 16. */
  batchSize?: number;
  /** Backfill mode: only pages that have no page_vectors row yet. */
  onlyMissing?: boolean;
  /**
   * CLI resume mode: commit each successful small batch immediately and keep
   * going when one batch fails, instead of aborting the whole run. Never
   * deletes anything, so it cannot lose an old vector.
   */
  perBatchCommit?: boolean;
  /** Split a failing batch in half and retry the halves (CLI resilience; HTTP keeps the pinned all-or-nothing contract). */
  splitOnFailure?: boolean;
  log?: { warn: (msg: string) => void; info?: (msg: string) => void };
  fetchImpl?: typeof fetch;
  env?: NodeJS.ProcessEnv;
}

export interface PageReembedBody {
  rootKey?: string;
  error?: string;
  model: string;
  reembedded: number;
  failed: number;
  cap: number;
  committed: boolean;
  pages?: number;
  skipped?: number;
  note?: string;
}

export interface PageReembedResult {
  status: 200 | 413 | 502;
  body: PageReembedBody;
}

interface EmbedOutcome {
  vectors: number[][];
  model: string;
  tokens: number;
}

export interface PageVectorBatchResult {
  model: string;
  reembedded: number;
  failed: number;
}

/** Title + first 800 normalized body chars — the text every page vector is built from. */
export function pageVectorText(r: { title: string; body: string }): string {
  return `${r.title}\n${String(r.body ?? "").replace(/\s+/g, " ").slice(0, 800)}`;
}

/**
 * Incremental page-vector writer for the write path and reconciliation loop.
 * Embeds exactly the named page paths (skipping rows that no longer exist),
 * validates the sidecar response, then replaces only those vectors through the
 * guarded writer. Never deletes an old vector: on any failure the caller gets
 * a throw and existing rows stay untouched.
 */
export async function embedPageVectorsByPath(
  root: StoreRoot,
  paths: string[],
  opts: Pick<PageReembedOptions, "env" | "fetchImpl" | "log"> = {},
): Promise<PageVectorBatchResult> {
  const wanted = [...new Set(paths.map(String).filter(Boolean))];
  if (!wanted.length) return { model: "", reembedded: 0, failed: 0 };
  const env = opts.env ?? process.env;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const placeholders = wanted.map(() => "?").join(",");
  const rows = root.db.db.prepare(
    `SELECT path, title, body FROM pages WHERE path IN (${placeholders})`,
  ).all(...wanted) as Array<{ path: string; title: string; body: string }>;
  if (!rows.length) return { model: "", reembedded: 0, failed: 0 };
  const byPath = new Map(rows.map((r) => [r.path, r]));
  const ordered = wanted.map((p) => byPath.get(p)).filter(Boolean) as Array<{ path: string; title: string; body: string }>;
  const out: EmbedOutcome = await sidecarEmbed(env, ordered.map(pageVectorText), fetchImpl);
  if (!out.model) throw new Error("embed returned no model");
  if (!Array.isArray(out.vectors) || out.vectors.length < ordered.length) {
    throw new Error(`embed returned ${out.vectors?.length ?? 0}/${ordered.length} vectors`);
  }
  // Validate every vector before touching the DB (a bad tail item must not
  // leave earlier rows written or the live cache patched without a commit).
  for (let i = 0; i < ordered.length; i++) {
    if (!Array.isArray(out.vectors[i]) || out.vectors[i].length === 0) {
      throw new Error(`embed returned no vector for batch item ${i}`);
    }
  }
  let reembedded = 0;
  let failed = 0;
  root.db.db.exec("BEGIN");
  try {
    for (let i = 0; i < ordered.length; i++) {
      const guarded = root.db.setPageVectorGuarded(ordered[i].path, out.model, new Float32Array(out.vectors[i]), { policy: "allow" });
      if (guarded.written) reembedded += 1; else failed += 1;
    }
    root.db.db.exec("COMMIT");
  } catch (e) {
    root.db.db.exec("ROLLBACK");
    // setPageVector patches live caches in place; drop them after a rollback so
    // no uncommitted row can be served.
    root.db.clearPageVectorCache();
    throw e;
  }
  if (reembedded > 0) noteVectorEvent("reembedded_pages", reembedded);
  return { model: out.model, reembedded, failed };
}

/** Missing page paths among recallable page types (used by the incremental reconciler). */
export function missingReembedPagePaths(root: StoreRoot, limit = 8): string[] {
  const typeList = REEMBED_PAGE_TYPES.map((t) => `'${t}'`).join(",");
  const n = Math.max(1, Math.min(500, Math.floor(Number(limit) || 8)));
  const rows = root.db.db.prepare(
    `SELECT path FROM pages WHERE type IN (${typeList}) AND NOT EXISTS (SELECT 1 FROM page_vectors v WHERE v.page_rel = pages.path) ORDER BY updated_at DESC LIMIT ?`,
  ).all(n) as Array<{ path: string }>;
  return rows.map((r) => r.path);
}

/**
 * Embed up to `limit` currently-unvectored pages of one root. Bounded so the
 * periodic reconciler never competes with query embedding for long stretches;
 * callers schedule another tick until the missing count is zero.
 */
export async function reembedMissingBatch(
  root: StoreRoot,
  opts: PageReembedOptions & { limit?: number } = {},
): Promise<PageVectorBatchResult & { selected: number }> {
  const paths = missingReembedPagePaths(root, opts.limit ?? opts.batchSize ?? 8);
  if (!paths.length) return { selected: 0, model: "", reembedded: 0, failed: 0 };
  const res = await embedPageVectorsByPath(root, paths, opts);
  return { selected: paths.length, ...res };
}

/**
 * Re-embed recallable pages of one root under the sidecar's CURRENT model.
 * Returns the HTTP-shaped status/body so the route and the CLI share one
 * implementation and one set of semantics.
 */
export async function reembedRootPages(root: StoreRoot, opts: PageReembedOptions = {}): Promise<PageReembedResult> {
  const env = opts.env ?? process.env;
  const log = opts.log ?? console;
  const fetchImpl = opts.fetchImpl ?? fetch;
  const rootKey = opts.rootKey ?? "";
  const max = Math.max(1, Math.floor(Number(opts.maxPages ?? env.FD_MEMORY_REEMBED_MAX_PAGES ?? REEMBED_DEFAULT_MAX_PAGES)));
  const batchSize = Math.max(1, Math.min(64, Math.floor(Number(opts.batchSize ?? env.FD_MEMORY_REEMBED_BATCH ?? 16)) || 16));
  const onlyMissing = Boolean(opts.onlyMissing);
  const perBatchCommit = Boolean(opts.perBatchCommit);
  const typeList = REEMBED_PAGE_TYPES.map((t) => `'${t}'`).join(",");
  const missingClause = onlyMissing
    ? " AND NOT EXISTS (SELECT 1 FROM page_vectors v WHERE v.page_rel = pages.path)"
    : "";
  const totalPages = (root.db.db.prepare(
    `SELECT COUNT(*) AS n FROM pages WHERE type IN (${typeList})`,
  ).get() as { n: number }).n;
  const total = (root.db.db.prepare(
    `SELECT COUNT(*) AS n FROM pages WHERE type IN (${typeList})${missingClause}`,
  ).get() as { n: number }).n;
  const rows = root.db.db.prepare(
    `SELECT path, title, body FROM pages WHERE type IN (${typeList})${missingClause} ORDER BY updated_at DESC LIMIT ?`,
  ).all(max) as Array<{ path: string; title: string; body: string }>;
  // Cap is honest: a run that cannot cover every page it selected refuses
  // outright — the old shape rebuilt the first `max` and DELETEd the rest, so
  // pages past the cap lost their vectors permanently.
  if (total > rows.length) {
    noteVectorEvent("reembed_runs");
    return {
      status: 413,
      body: { rootKey, error: "page_cap_exceeded", pages: total, cap: max, model: "", reembedded: 0, failed: 0, committed: false },
    };
  }
  if (!rows.length) {
    noteVectorEvent("reembed_runs");
    return {
      status: 200,
      body: { rootKey, model: "", reembedded: 0, failed: 0, cap: max, committed: false, skipped: totalPages - total, note: "nothing embeddable; existing vectors kept" },
    };
  }

  const textOf = pageVectorText;
  const tryEmbed = async (batch: Array<{ path: string; title: string; body: string }>): Promise<{ model: string; built: Array<{ path: string; vector: Float32Array }>; }> => {
    const out: EmbedOutcome = await sidecarEmbed(env, batch.map(textOf), fetchImpl);
    if (!out.model) throw new Error("embed returned no model");
    if (!Array.isArray(out.vectors) || out.vectors.length < batch.length) {
      throw new Error(`embed returned ${out.vectors?.length ?? 0}/${batch.length} vectors`);
    }
    const built: Array<{ path: string; vector: Float32Array }> = [];
    for (let j = 0; j < batch.length; j++) {
      const vec = out.vectors[j];
      if (!Array.isArray(vec) || vec.length === 0) throw new Error(`embed returned no vector for batch item ${j}`);
      built.push({ path: batch[j].path, vector: new Float32Array(vec) });
    }
    return { model: out.model, built };
  };
  /** Embed one batch, splitting in half on failure so a too-large request does not sink the run. */
  const embedChunk = async (batch: Array<{ path: string; title: string; body: string }>): Promise<{ model: string; built: Array<{ path: string; vector: Float32Array }>; }> => {
    try {
      return await tryEmbed(batch);
    } catch (e) {
      if (!opts.splitOnFailure || batch.length <= 1) throw e;
      const mid = Math.ceil(batch.length / 2);
      log.warn(`[reembed] ${rootKey}: batch of ${batch.length} failed (${(e as Error)?.message ?? e}) — splitting into ${mid}+${batch.length - mid} and retrying`);
      const a = await embedChunk(batch.slice(0, mid));
      const b = await embedChunk(batch.slice(mid));
      if (a.model !== b.model) throw new Error(`embed model changed inside split batch: ${a.model} vs ${b.model}`);
      return { model: a.model, built: [...a.built, ...b.built] };
    }
  };

  const commitBuilt = (model: string, built: Array<{ path: string; vector: Float32Array }>): { reembedded: number; failed: number } => {
    let reembedded = 0;
    let failed = 0;
    root.db.db.exec("BEGIN");
    try {
      for (const b of built) {
        const guarded = root.db.setPageVectorGuarded(b.path, model, b.vector, { policy: "allow" });
        if (guarded.written) reembedded += 1; else failed += 1;
      }
      root.db.db.exec("COMMIT");
    } catch (e) {
      root.db.db.exec("ROLLBACK");
      root.db.clearPageVectorCache();
      throw e;
    }
    return { reembedded, failed };
  };

  let model = "";
  let reembedded = 0;
  let failed = 0;

  if (perBatchCommit) {
    // Long backfill / resume mode: commit each top-level batch as soon as it
    // validates. A failing batch is skipped (its pages keep whatever vector
    // they had — for a missing backfill, none) and the run continues.
    for (let cursor = 0; cursor < rows.length; cursor += batchSize) {
      const batch = rows.slice(cursor, cursor + batchSize);
      try {
        const out = await embedChunk(batch);
        if (!model) model = out.model;
        if (out.model !== model) throw new Error(`embed model changed mid-run: ${model} -> ${out.model}`);
        const c = commitBuilt(model, out.built);
        reembedded += c.reembedded;
        failed += c.failed;
      } catch (e) {
        failed += batch.length;
        log.warn(`[reembed] ${rootKey}: batch ${cursor / batchSize} (${batch.length} pages) failed (${(e as Error)?.message ?? e}) — skipped`);
      }
    }
    noteVectorEvent("reembed_runs");
    noteVectorEvent("reembedded_pages", reembedded);
    (log.info ?? log.warn)(
      `[reembed] ${rootKey}: model=${model || "?"} reembedded=${reembedded} failed=${failed} (cap=${max}, batch=${batchSize}, resume=true, skipped=${totalPages - total})`,
    );
    return {
      status: reembedded > 0 || failed === 0 ? 200 : 502,
      body: {
        rootKey, model, reembedded, failed, cap: max, committed: reembedded > 0,
        skipped: totalPages - total,
        ...(failed > 0 ? { note: `${failed} pages failed; re-run with --resume to retry missing pages` } : {}),
      },
    };
  }

  // Original HTTP semantics: compute-then-commit over the whole selection.
  // Any failure aborts BEFORE the store is touched; pages whose batch never
  // succeeded keep their old (possibly off-model) vector.
  const built: Array<{ path: string; vector: Float32Array }> = [];
  for (let i = 0; i < rows.length; i += batchSize) {
    const batch = rows.slice(i, i + batchSize);
    try {
      const out = await embedChunk(batch);
      if (!model) model = out.model;
      if (out.model !== model) throw new Error(`embed model changed mid-run: ${model} -> ${out.model}`);
      built.push(...out.built);
    } catch (e) {
      failed = rows.length - built.length;
      noteVectorEvent("reembed_runs");
      log.warn(`[reembed] ${rootKey}: embed failed at batch ${i / batchSize} (${(e as Error)?.message ?? e}) — old vectors KEPT, nothing written`);
      return {
        status: 502,
        body: { rootKey, model: "", reembedded: 0, failed, cap: max, committed: false, note: "embed failed mid-run; existing vectors kept" },
      };
    }
  }
  if (!built.length) {
    noteVectorEvent("reembed_runs");
    return {
      status: 200,
      body: { rootKey, model: "", reembedded: 0, failed, cap: max, committed: false, note: "nothing embeddable; existing vectors kept" },
    };
  }
  const c = commitBuilt(model, built);
  reembedded = c.reembedded;
  failed = c.failed;
  noteVectorEvent("reembed_runs");
  noteVectorEvent("reembedded_pages", reembedded);
  (log.info ?? log.warn)(`[reembed] ${rootKey}: model=${model || "?"} reembedded=${reembedded} failed=${failed} (cap=${max}, batch=${batchSize}, committed=${reembedded > 0})`);
  return {
    status: 200,
    body: { rootKey, model, reembedded, failed, cap: max, committed: reembedded > 0 },
  };
}
