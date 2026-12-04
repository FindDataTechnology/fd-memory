// Storage doctor (bounded-memory-storage-growth, 2026-12-04).
//
// `yongyi storage-doctor` answers "is the storage plane still inside its
// invariants?" in one structured read, and exits non-zero when it is not:
//
//   · single writer      — the data dir's lock is held by a live process (or none)
//   · fts rowid alignment — pages_fts and pages agree row-for-row
//   · retention in effect — no distiller-consumed observation page is past the
//                           window without having been evicted
//   · size thresholds     — db / fts bytes below the declared ceilings
//
// `storage-doctor prune [--apply]` runs the retention pass (dry-run by default).

import { readdirSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { StoreRoot } from "./store.js";
import { planProjectRetention, pruneObservations, retentionConfig, type RetentionConfig, type PruneReport } from "./retention.js";

export interface DoctorViolation {
  check: string;
  detail: string;
}

export interface RootDoctor {
  root: string;
  db_bytes: number;
  fts_bytes: number;
  pages: number;
  fts_aligned: boolean;
  over_window_observations: number;
}

export interface DoctorReport {
  data_dir: string;
  generated_at: string;
  single_instance: { lock_present: boolean; pid: number | null; alive: boolean };
  roots: RootDoctor[];
  thresholds: { max_db_bytes: number; max_fts_bytes: number };
  violations: DoctorViolation[];
  ok: boolean;
}

function discoverRootKeys(dataDir: string): string[] {
  try {
    return readdirSync(join(dataDir, "owners")).filter((d) => existsSync(join(dataDir, "owners", d, "wiki")));
  } catch {
    return [];
  }
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === "EPERM"; }
}

function thresholds(env: NodeJS.ProcessEnv): { max_db_bytes: number; max_fts_bytes: number } {
  const db = Number(env.FD_MEMORY_MAX_DB_BYTES ?? 2 * 1024 * 1024 * 1024);
  const fts = Number(env.FD_MEMORY_MAX_FTS_BYTES ?? 512 * 1024 * 1024);
  return {
    max_db_bytes: Number.isFinite(db) && db > 0 ? db : 2 * 1024 * 1024 * 1024,
    max_fts_bytes: Number.isFinite(fts) && fts > 0 ? fts : 512 * 1024 * 1024,
  };
}

export function runStorageDoctor(
  dataDir: string,
  opts: { env?: NodeJS.ProcessEnv; rootKeys?: string[]; now?: number } = {},
): DoctorReport {
  const env = opts.env ?? process.env;
  const now = opts.now ?? Date.now();
  const cfg = retentionConfig(env);
  const violations: DoctorViolation[] = [];
  const report: DoctorReport = {
    data_dir: dataDir,
    generated_at: new Date(now).toISOString(),
    single_instance: { lock_present: false, pid: null, alive: false },
    roots: [],
    thresholds: thresholds(env),
    violations,
    ok: true,
  };

  // Single writer: a lock naming a live PID (including this doctor's own
  // transient none) is the healthy state; a lock naming a DEAD PID is stale.
  const lockPath = join(dataDir, ".lock");
  if (existsSync(lockPath)) {
    report.single_instance.lock_present = true;
    try {
      const held = JSON.parse(readFileSync(lockPath, "utf8")) as { pid?: number };
      const pid = typeof held.pid === "number" ? held.pid : null;
      report.single_instance.pid = pid;
      report.single_instance.alive = pid !== null && processAlive(pid);
      if (pid !== null && !report.single_instance.alive) {
        violations.push({ check: "single_instance", detail: `stale lock at ${lockPath} names dead pid ${pid}` });
      }
    } catch {
      violations.push({ check: "single_instance", detail: `unreadable lock file at ${lockPath}` });
    }
  }

  for (const rootKey of opts.rootKeys ?? discoverRootKeys(dataDir)) {
    let root: StoreRoot;
    try {
      // Read-only open: a check may run alongside a live writer, so it must not
      // self-heal (write) the FTS table behind that writer's back.
      root = new StoreRoot(dataDir, rootKey, { selfHealFts: false });
    } catch (e) {
      violations.push({ check: `root:${rootKey}`, detail: `unreadable: ${String((e as Error)?.message ?? e)}` });
      continue;
    }
    const align = root.db.ftsRowidAligned();
    if (!align.ok) {
      violations.push({ check: `fts_rowid:${rootKey}`, detail: `${align.aligned}/${align.pages} pages have a matching FTS rowid` });
    }
    let overWindow = 0;
    for (const project of root.db.projectsWithObservationPages()) {
      overWindow += planProjectRetention(root, project, cfg, now).candidates.length;
    }
    if (overWindow > 0) {
      violations.push({
        check: `retention:${rootKey}`,
        detail: `${overWindow} observation page(s) are past the retention bound and not archived; run \`yongyi storage-doctor prune --apply\``,
      });
    }
    const dbBytes = root.db.dbFileBytes();
    const ftsBytes = root.db.ftsBytes();
    if (dbBytes > report.thresholds.max_db_bytes) {
      violations.push({ check: `db_bytes:${rootKey}`, detail: `${dbBytes} > ${report.thresholds.max_db_bytes}` });
    }
    if (ftsBytes > report.thresholds.max_fts_bytes) {
      violations.push({ check: `fts_bytes:${rootKey}`, detail: `${ftsBytes} > ${report.thresholds.max_fts_bytes}` });
    }
    report.roots.push({ root: rootKey, db_bytes: dbBytes, fts_bytes: ftsBytes, pages: align.pages, fts_aligned: align.ok, over_window_observations: overWindow });
  }

  report.ok = violations.length === 0;
  return report;
}

export interface PruneRunReport {
  data_dir: string;
  config: RetentionConfig;
  roots: Array<{ root: string; report: PruneReport }>;
  evicted_total: number;
}

/** Run retention across roots (dry-run unless `apply`). */
export function runStoragePrune(
  dataDir: string,
  opts: { env?: NodeJS.ProcessEnv; rootKeys?: string[]; apply?: boolean; now?: number } = {},
): PruneRunReport {
  const env = opts.env ?? process.env;
  const cfg = retentionConfig(env);
  const out: PruneRunReport = { data_dir: dataDir, config: cfg, roots: [], evicted_total: 0 };
  for (const rootKey of opts.rootKeys ?? discoverRootKeys(dataDir)) {
    const root = new StoreRoot(dataDir, rootKey);
    const report = pruneObservations(root, rootKey, cfg, { apply: opts.apply === true, now: opts.now });
    out.roots.push({ root: rootKey, report });
    out.evicted_total += report.evicted_total;
  }
  return out;
}
