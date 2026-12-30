// Observation retention (bounded-memory-storage-growth, 2026-12-04).
//
// The 2026-12-04 incident: `/observe` landed one page per hook event and
// nothing ever removed one, so a single owner root reached 168,790 observation
// pages and its trigram FTS index grew to 478MB. This module is the bound:
//
//  · a per-project age window (default 30 days) and a per-project page cap
//    (default 20,000) — whichever is exceeded triggers eviction;
//  · evicted pages are MOVED to a cold archive directory (recoverable truth),
//    not deleted into the void;
//  · a compressed per-day summary page stays in the project so recall still
//    finds the period;
//  · eviction respects the distill cursor: a page is only evicted AFTER the
//    distiller has run past it (distill_state.updated_at >= page.updated_at).
//    An unmoved cursor means zero evictions — knowledge is never dropped
//    before it has been distilled.

import { mkdirSync, renameSync, copyFileSync, unlinkSync, existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import { StoreRoot } from "./store.js";
import { newPage } from "./okf.js";

export interface RetentionConfig {
  windowMs: number;
  maxPages: number;
  archiveDir: string;
}

/** Is distillation explicitly switched OFF for this deployment?
 *
 * Three-valued on purpose: `undefined` (unset) means "the default" — distillation
 * is on as far as retention is concerned, so the cursor gate keeps protecting
 * undigested material exactly as before. Only an explicit off value retires it.
 * Accepts the same spellings the rest of the service does (0/false/off/no),
 * case-insensitively, because `FD_MEMORY_DISTILL_ENABLED=FALSE` silently doing
 * something different from `=0` is the kind of thing nobody finds.
 */
export function distillSwitchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = String(env.FD_MEMORY_DISTILL_ENABLED ?? "").trim().toLowerCase();
  if (!raw) return true; // unset ⇒ default on ⇒ gate holds
  return !["0", "false", "off", "no", "disabled"].includes(raw);
}

export function retentionConfig(env: NodeJS.ProcessEnv = process.env): RetentionConfig {
  const days = Number(env.FD_MEMORY_OBSERVE_RETENTION_DAYS ?? 30);
  const max = Number(env.FD_MEMORY_OBSERVE_MAX_PAGES ?? 20000);
  return {
    windowMs: (Number.isFinite(days) && days >= 0 ? days : 30) * 86_400_000,
    maxPages: Number.isFinite(max) && max > 0 ? Math.floor(max) : 20_000,
    archiveDir: env.FD_MEMORY_ARCHIVE_DIR || join(homedir(), ".fd-memory-archive"),
  };
}

export interface RetentionCandidate {
  path: string;
  title: string;
  updated_at: string;
}

export interface ProjectPlan {
  project: string;
  observation_pages: number;
  cutoff_iso: string;
  candidates: RetentionCandidate[];
  blocked_by_cursor: number;
}

/**
 * Pick the pages a prune would move. Pure read — the same function backs both
 * the dry run and the apply, so "what the dry run printed" is exactly what the
 * apply acts on (modulo pages written in between).
 */
export function planProjectRetention(
  root: StoreRoot,
  project: string,
  cfg: RetentionConfig,
  now = Date.now(),
  opts: { distillEnabled?: boolean; maxCandidates?: number } = {},
): ProjectPlan {
  const total = root.db.countObservationPages(project);
  const cutoffIso = new Date(now - cfg.windowMs).toISOString();
  // Fix A: gate on CURSOR positions, never distill_state.updated_at. If the
  // distiller still has unconsumed material for this project (any cursor behind
  // its stream tip), nothing is evictable — a failed run does not advance the
  // cursors, so its undigested data is protected.
  //
  // 2026-12-19: the protection's PREMISE is "distillation runs". When the
  // deployment explicitly disables it (`FD_MEMORY_DISTILL_ENABLED=0`), the
  // cursor can never advance — so an unqualified gate is not "protect undigested
  // data", it is "never evict anything again". Measured on the live service:
  // 168k observation pages with an immovable cursor. `distillEnabled: false`
  // therefore retires the cursor gate; unset keeps today's behaviour exactly
  // (protection on). A configured-but-failing distiller is NOT this case — that
  // stays blocked, which is what Fix A below protects.
  const distillEnabled = opts.distillEnabled !== false;
  if (distillEnabled && root.db.hasPendingDistill(project)) {
    return { project, observation_pages: total, cutoff_iso: cutoffIso, candidates: [], blocked_by_cursor: total };
  }

  const candidates: RetentionCandidate[] = [];
  const seen = new Set<string>();
  let blocked = 0;
  // In-service runs only evict up to maxPerRun per project. Stop reading rows
  // once that many candidates are collected: asking the synchronous PG bridge
  // for all 168k observation pages of a root was enough to block /healthz past
  // the liveness budget even with a yield between roots.
  const cap = Number.isFinite(opts.maxCandidates) && (opts.maxCandidates as number) > 0
    ? Math.floor(opts.maxCandidates as number)
    : Infinity;

  // 1. Everything older than the window.
  const ageLimit = Number.isFinite(cap) ? Math.max(1, Math.min(total, cap)) : Math.max(total, 1);
  for (const p of root.db.observationPagesForRetention(project, cutoffIso, ageLimit)) {
    if (seen.has(p.path)) continue;
    seen.add(p.path);
    candidates.push(p);
  }

  // 2. If the page cap is still exceeded, evict oldest pages beyond it even if
  //    they are inside the window (whichever bound bites first).
  const remaining = total - candidates.length;
  if (remaining > cfg.maxPages) {
    let need = remaining - cfg.maxPages;
    if (Number.isFinite(cap)) need = Math.min(need, Math.max(0, cap - candidates.length));
    if (need > 0) {
      const scanLimit = Number.isFinite(cap)
        ? Math.max(1, Math.min(total, candidates.length + need))
        : total;
      for (const p of root.db.oldestObservationPages(project, scanLimit)) {
        if (need <= 0) break;
        if (seen.has(p.path)) continue;
        seen.add(p.path);
        candidates.push(p);
        need--;
      }
    }
  }
  return { project, observation_pages: total, cutoff_iso: cutoffIso, candidates, blocked_by_cursor: blocked };
}

export interface PruneReport {
  dry_run: boolean;
  archive_dir: string;
  now: string;
  evicted_total: number;
  projects: Array<ProjectPlan & { evicted: number; archived_to: string | null; summary_pages: string[] }>;
}

// rename() across filesystems fails with EXDEV; fall back to copy+unlink. The
// archive is a different volume often enough that guessing rename-only would
// turn a prune into a partial move.
function moveFile(src: string, dest: string): boolean {
  if (!existsSync(src)) return false;
  mkdirSync(dirname(dest), { recursive: true });
  try {
    renameSync(src, dest);
  } catch {
    copyFileSync(src, dest);
    unlinkSync(src);
  }
  return true;
}

/**
 * Execute (or dry-run) retention for every project on a root.
 *
 * `apply=false` changes nothing and is the default at every call site: a prune
 * is destructive to the wiki tree (the archive is the recovery path), so it
 * must be asked for explicitly.
 */
export function pruneObservations(
  root: StoreRoot,
  rootKey: string,
  cfg: RetentionConfig,
  opts: { apply?: boolean; now?: number; maxPerRun?: number; distillEnabled?: boolean } = {},
): PruneReport {
  const apply = opts.apply === true;
  const now = opts.now ?? Date.now();
  // The in-service loop bounds each run so a large backlog is drained over
  // several ticks instead of one long synchronous burst on the event loop.
  const maxPerRun = Number.isFinite(opts.maxPerRun) && (opts.maxPerRun as number) > 0 ? Math.floor(opts.maxPerRun as number) : Infinity;
  const report: PruneReport = {
    dry_run: !apply,
    archive_dir: cfg.archiveDir,
    now: new Date(now).toISOString(),
    evicted_total: 0,
    projects: [],
  };
  for (const project of root.db.projectsWithObservationPages()) {
    const plan = planProjectRetention(root, project, cfg, now, { distillEnabled: opts.distillEnabled });
    if (!apply || plan.candidates.length === 0) {
      report.projects.push({ ...plan, evicted: 0, archived_to: null, summary_pages: [] });
      continue;
    }
    const byDay = new Map<string, RetentionCandidate[]>();
    let evicted = 0;
    for (const c of plan.candidates.slice(0, maxPerRun)) {
      const day = String(c.updated_at).slice(0, 10) || "unknown";
      const dest = join(cfg.archiveDir, rootKey, day, c.path);
      if (moveFile(join(root.wikiDir, c.path), dest)) evicted++;
      root.db.deletePageIndex(c.path);
      const list = byDay.get(day) ?? [];
      list.push(c);
      byDay.set(day, list);
    }
    const summaryPages: string[] = [];
    for (const [day, list] of byDay) {
      summaryPages.push(writeDailySummary(root, project, day, list));
    }
    report.evicted_total += evicted;
    report.projects.push({
      ...plan,
      evicted,
      archived_to: cfg.archiveDir,
      summary_pages: summaryPages,
    });
  }
  return report;
}

const yieldToEventLoop = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Cooperative variant for the in-service retention timer: yields between
 * projects and inside candidate batches so the single-threaded health server
 * keeps answering `/healthz` while a large root is pruned. The synchronous
 * `pruneObservations` stays for CLI/dry-run callers.
 */
export async function pruneObservationsAsync(
  root: StoreRoot,
  rootKey: string,
  cfg: RetentionConfig,
  opts: { apply?: boolean; now?: number; maxPerRun?: number; distillEnabled?: boolean } = {},
): Promise<PruneReport> {
  const apply = opts.apply === true;
  const now = opts.now ?? Date.now();
  const maxPerRun = Number.isFinite(opts.maxPerRun) && (opts.maxPerRun as number) > 0 ? Math.floor(opts.maxPerRun as number) : Infinity;
  const report: PruneReport = {
    dry_run: !apply,
    archive_dir: cfg.archiveDir,
    now: new Date(now).toISOString(),
    evicted_total: 0,
    projects: [],
  };
  const projects = root.db.projectsWithObservationPages();
  for (const project of projects) {
    await yieldToEventLoop();
    const plan = planProjectRetention(root, project, cfg, now, {
      distillEnabled: opts.distillEnabled,
      maxCandidates: Number.isFinite(maxPerRun) ? maxPerRun : undefined,
    });
    if (!apply || plan.candidates.length === 0) {
      report.projects.push({ ...plan, evicted: 0, archived_to: null, summary_pages: [] });
      continue;
    }
    const byDay = new Map<string, RetentionCandidate[]>();
    let evicted = 0;
    const slice = plan.candidates.slice(0, maxPerRun);
    for (let i = 0; i < slice.length; i++) {
      const c = slice[i];
      const day = String(c.updated_at).slice(0, 10) || "unknown";
      const dest = join(cfg.archiveDir, rootKey, day, c.path);
      if (moveFile(join(root.wikiDir, c.path), dest)) evicted++;
      root.db.deletePageIndex(c.path);
      const list = byDay.get(day) ?? [];
      list.push(c);
      byDay.set(day, list);
      if ((i + 1) % 10 === 0) await yieldToEventLoop();
    }
    const summaryPages: string[] = [];
    for (const [day, list] of byDay) {
      summaryPages.push(writeDailySummary(root, project, day, list));
      await yieldToEventLoop();
    }
    report.evicted_total += evicted;
    report.projects.push({
      ...plan,
      evicted,
      archived_to: cfg.archiveDir,
      summary_pages: summaryPages,
    });
  }
  return report;
}

// One compressed page per (project, day): the recall handle for what moved to
// cold storage. Body is a title list plus the archive path; the page type is
// "observation_summary" so it is not itself a retention candidate.
function writeDailySummary(root: StoreRoot, project: string, day: string, evicted: RetentionCandidate[]): string {
  const slug = `_summary-${day}`;
  const prev = root.readPageByRel(`${project}/observations/_summary/${slug}.md`);
  const existing = prev ? prev.body : "";
  const bullets = evicted.map((p) => `- ${p.title} — archived ${p.path}`).join("\n");
  const body =
    `## ${day}\n\n` +
    `${evicted.length} observation page(s) moved to cold archive ` +
    `(FD_MEMORY_ARCHIVE_DIR). Restore from the archive to read originals.\n\n` +
    bullets +
    (existing ? `\n\n${existing}` : "");
  return root.writePage(project, "observations/_summary", slug, newPage("observation_summary", `Observation summary ${day}`, body));
}
