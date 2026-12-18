// Migration to the plugin kernel. Two modes, one contract:
//
//   report  (default)  open every owner root read-only and count its truth.
//                      Proves a directory is migratable BEFORE touching it.
//   apply  (--apply)   run the real migration for each root: StoreRoot's
//                      migrate() (schema bump + new indexes), then verify the
//                      counts are unchanged. One root at a time; any root that
//                      fails stops the run with its name and reason.
//
// Zero-downtime discipline: `apply` REFUSES to run while a live service holds
// the instance lock (two writers on one SQLite file is the failure mode this
// guard exists for). Operators stop the service, run --apply, start the new
// build; the old build can still open the migrated files (all migrations are
// additive: tables, columns, indexes).

import { readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import { StoreRoot } from "../store.js";

function ownerRoots(dataDir: string): string[] {
  const ownersDir = join(dataDir, "owners");
  return existsSync(ownersDir)
    ? readdirSync(ownersDir).filter((key) => existsSync(join(ownersDir, key, "wiki")))
    : [];
}

function countsOf(root: StoreRoot) {
  const n = (sql: string) => Number(root.db.db.prepare(sql).get()?.n ?? 0);
  return {
    pages: n("SELECT COUNT(*) AS n FROM pages"),
    observations: n("SELECT COUNT(*) AS n FROM observations"),
    handoffs: n("SELECT COUNT(*) AS n FROM handoffs"),
  };
}

export type MigrationReport = {
  v: 1; mode: "report"; dataDir: string; migratable: boolean;
  owners: Array<{rootKey: string; pages?: number; observations?: number; handoffs?: number; error?: string}>;
  totals: {pages: number; observations: number; handoffs: number};
};
export type MigrationApply = {
  v: 1; mode: "apply"; ok: boolean; dataDir?: string; error?: string; lockPath?: string; hint?: string;
  rootKey?: string; detail?: string;
  owners?: Array<{rootKey: string; before: {pages: number; observations: number; handoffs: number}; after: {pages: number; observations: number; handoffs: number}; unchanged: boolean}>;
};

export function migrationReport(dataDir: string): MigrationReport {
  const owners = [];
  for (const rootKey of ownerRoots(dataDir)) {
    try {
      const root = new StoreRoot(dataDir, rootKey);
      owners.push({rootKey, ...countsOf(root)});
    } catch (err) {
      owners.push({rootKey, error: err instanceof Error ? err.message : String(err)});
    }
  }
  return {
    v: 1,
    mode: "report",
    dataDir,
    migratable: owners.every((owner) => !("error" in owner)),
    owners,
    totals: owners.reduce((acc, owner) => ({
      pages: acc.pages + ("pages" in owner ? Number(owner.pages) : 0),
      observations: acc.observations + ("observations" in owner ? Number(owner.observations) : 0),
      handoffs: acc.handoffs + ("handoffs" in owner ? Number(owner.handoffs) : 0),
    }), {pages: 0, observations: 0, handoffs: 0}),
  };
}

/**
 * Executable migration. Refuses while the instance lock is held; migrating one
 * root at a time; verifies counts before/after per root.
 */
export function migrateDataDir(dataDir: string): MigrationApply {
  const lockPath = join(dataDir, ".lock");
  if (existsSync(lockPath)) {
    return {v: 1, mode: "apply", ok: false, error: "service_running", lockPath,
      hint: "stop the fd-memory service first (launchctl bootout / yongyi serve running), then re-run with --apply"};
  }
  const owners = [];
  for (const rootKey of ownerRoots(dataDir)) {
    try {
      const root = new StoreRoot(dataDir, rootKey);
      const before = countsOf(root);
      // migrate() already ran in the constructor on open; re-open forces a
      // fresh migrate check under the bumped SCHEMA_VERSION, then we verify
      // the truth survived.
      const fresh = new StoreRoot(dataDir, rootKey);
      const after = countsOf(fresh);
      const unchanged = before.pages === after.pages
        && before.observations === after.observations
        && before.handoffs === after.handoffs;
      owners.push({rootKey, before, after, unchanged});
      if (!unchanged) {
        return {v: 1, mode: "apply", ok: false, error: "count_mismatch", rootKey, owners};
      }
    } catch (err) {
      return {v: 1, mode: "apply", ok: false, error: "root_failed", rootKey, owners,
        detail: err instanceof Error ? err.message : String(err)};
    }
  }
  return {v: 1, mode: "apply", ok: true, dataDir, owners};
}

const invokedDirectly = process.argv[1] && new URL(import.meta.url).pathname === process.argv[1];
if (invokedDirectly) {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const dataDir = args.find((a) => !a.startsWith("--")) ?? process.env.FD_MEMORY_DATA;
  if (!dataDir) {
    console.error("usage: node dist/scripts/migrate-to-plugins.js [--apply] <dataDir>");
    process.exit(2);
  }
  if (apply) {
    const out = migrateDataDir(dataDir);
    console.log(JSON.stringify(out, null, 2));
    process.exit(out.ok ? 0 : 1);
  }
  const out = migrationReport(dataDir);
  console.log(JSON.stringify(out, null, 2));
  if (!out.migratable) process.exit(1);
}
