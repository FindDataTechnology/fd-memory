#!/usr/bin/env bash
# Storage-health cron (bounded-memory-storage-growth, 2026-12-04).
#
# Runs the storage-doctor invariant check, then the retention prune. Wire this
# into launchd / cron every ~6h. The service ALSO prunes in-process on its own
# timer; this script's prune is the fallback for a stopped service (when the
# service is up, `prune` sees the single-writer lock and exits 0 with a skip
# note, so the two never write concurrently).
#
# Configure NODE and DIST for your install; defaults try common paths.
set -uo pipefail
NODE="${NODE:-/usr/local/bin/node}"
DIST="${DIST:-/ABSOLUTE/PATH/TO/fd-memory/dist/index.js}"

if [[ ! -f "$DIST" ]]; then
  echo "storage-health-cron: no built index.js at $DIST (set DIST=...)" >&2
  exit 2
fi

"$NODE" "$DIST" storage-doctor
check_rc=$?
"$NODE" "$DIST" storage-doctor prune --apply
prune_rc=$?

# Prefer the invariant verdict: a violation is the alarm even if prune patched it.
exit $(( check_rc != 0 ? check_rc : prune_rc ))
