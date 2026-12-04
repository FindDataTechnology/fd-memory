#!/usr/bin/env bash
# Reproduce the "giant FTS write blocks the loop" measurement on a synthetic
# database (bounded-memory-storage-growth, 2026-12-04).
#
# It builds a database with N observation pages, then times a single page
# rewrite (the path that used to full-scan `pages_fts`). Exits non-zero when the
# rewrite exceeds the budget, so a regression that reintroduces a full scan or a
# slow FTS merge fails loudly.
#
# NOTE: this measures the CURRENT build. To get the historical red half, point
# `--dist` at a pre-external-content build (`dist` from an older tag); the same
# script then reports the old, slower number. The in-repo regression pin lives
# in src/test/fts-external-content.test.ts.
#
# usage: scripts/repro-giant-fts.sh [N] [budget_ms] [dist_dir]
set -euo pipefail

N="${1:-20000}"
BUDGET_MS="${2:-50}"
DIST="${3:-$(cd "$(dirname "$0")/.." && pwd)/dist}"

if [[ ! -f "$DIST/db.js" ]]; then
  echo "no built db.js at $DIST — run 'npm run build' first" >&2
  exit 2
fi

node --input-type=module - "$N" "$BUDGET_MS" "$DIST" <<'JS'
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const [N, BUDGET, DIST] = [Number(process.argv[2]), Number(process.argv[3]), process.argv[4]];
const { RootDb } = await import(`file://${DIST}/db.js`);
const dir = mkdtempSync(join(tmpdir(), "fdm-repro-fts-"));
try {
  const db = new RootDb(join(dir, "m.sqlite"));
  const t0 = Date.now();
  for (let i = 0; i < N; i++) db.indexPage("default", `default/observations/o${i}.md`, "observation", `观测 ${i}`, `正文 ${i}`);
  const buildMs = Date.now() - t0;
  // Rewrite an existing page (the pre-change hot path: full-scan DELETE).
  const t1 = Date.now();
  db.indexPage("default", "default/observations/o0.md", "observation", "观测 0 改", "正文 0 改");
  const rewriteMs = Date.now() - t1;
  const aligned = db.ftsRowidAligned();
  db.db.close();
  console.log(JSON.stringify({ pages: N, build_ms: buildMs, rewrite_ms: rewriteMs, budget_ms: BUDGET, aligned: aligned.ok }));
  if (!aligned.ok) { console.error("FAIL: pages_fts no longer rowid-aligned with pages"); process.exit(1); }
  if (rewriteMs > BUDGET) { console.error(`FAIL: rewrite ${rewriteMs}ms > ${BUDGET}ms budget`); process.exit(1); }
  console.log(`PASS: rewrite ${rewriteMs}ms <= ${BUDGET}ms on ${N} pages`);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
JS
