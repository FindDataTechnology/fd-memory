// Local spool for undeliverable observe events (2026-11-19).
//
// Why: `/observe` was fail-DROP. When the service is unreachable (which on this
// machine is often — 31 concurrent sessions, 60MB free, load 24-37), the hook
// logged one line to stderr and threw the event away. The read side got a disk
// fallback in the previous change; without this, the write side still lost
// everything captured during an outage.
//
// The design constraint that shapes everything here: a hook must NEVER block a
// harness turn. So this is not a queue with retries — it is a durable
// append-only file that costs one small write, and a separate replay command
// drains it later.
//
// Format: JSON Lines, one ObserveEvent per line, appended with O_APPEND. That
// makes concurrent hook processes safe (each write is a single small append)
// and makes partial lines recoverable (a torn last line is simply skipped).
//
// Bounded: the spool keeps at most MAX_LINES; beyond that the file is compacted
// by dropping the OLDEST entries. A spool that grows without limit would turn a
// service outage into a disk-full outage, which is worse than losing events.

import { appendFileSync, existsSync, mkdirSync, chmodSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";

const MAX_LINES = 5000;
/** Disk cap, independent of entry count — a few big events must not grow the file without bound. */
const MAX_BYTES = 5 * 1024 * 1024; // ≈ 4MB at 800 bytes/event — a few hours of normal capture

/** The spool sits next to the credential files; it gets the same mode. */
const SPOOL_FILE_MODE = 0o600;

export interface SpoolEntry {
  url: string;
  /**
   * The person token — LEGACY field (2026-12-31).
   *
   * Measured on this machine: 4,099 of 4,104 spooled entries embedded a working
   * token, in a file the hook created under the default umask (0644), while
   * `~/.yongyi/env` and `credentials.json` — holding the same tokens — are both
   * 0600. The spool was the one world-readable copy of a credential the rest of
   * the directory deliberately protects (home is 0750, so a group member could
   * read it and post as the user).
   *
   * New entries carry `tokenRef` INSTEAD. This field survives only so an
   * existing spool still replays: at replay time the literal is resolved once
   * and the survivor is rewritten without it.
   */
  token?: string;
  /** sha256(token) prefix — identifies which credential an entry was captured under. */
  tokenRef?: string;
  event: unknown;
  at: string;
}

/**
 * A stable, non-reversible handle for a token.
 *
 * Not the harness name: `connect` can re-point a harness at a NEW identity,
 * and a spooled entry must replay under the token it was captured with or it
 * lands in the wrong namespace. The hash identifies the token without being
 * usable as one.
 */
export function tokenRefFor(token: string): string {
  return createHash("sha256").update(token).digest("hex").slice(0, 16);
}

/**
 * Enforce 0600 on the spool, creating it if absent.
 *
 * Called on every append and inside rewrite/compaction: an existing file keeps
 * whatever mode it was born with, so a spool created before this fix would stay
 * 0644 forever without an explicit chmod. Making the call idempotent and cheap
 * means the mode converges on the next write instead of needing a migration.
 */
function secureSpoolFile(file: string): void {
  try {
    chmodSync(file, SPOOL_FILE_MODE);
  } catch { /* missing file or no permission — the append below will report it */ }
}

export function spoolPath(home: string): string {
  return join(home, "observe-spool.jsonl");
}

/**
 * Append one undeliverable event. Never throws: a hook that fails to spool is
 * exactly as bad as one that never had a spool, so the caller must not have to
 * care.
 */
/**
 * Should this event be spooled at all?
 *
 * Measured 2026-11-19: of 3,084 backlogged events, **2,716 were
 * `tool_call Bash`** (88%) — one per shell command. They are execution
 * residue, not knowledge: `turn_outcome` (session boundaries, which drive
 * distillation) numbered only 92. The spool was spending 61% of its capacity
 * storing the least valuable class of event, and its eviction policy (fixed to
 * prefer turn_outcome) had to fight that.
 *
 * Bash commands in particular are reproducible from the transcript and carry no
 * conclusion. Read/Edit/Write are also low-value but far rarer (53/119/85 in the
 * same sample), so they stay — the cost of keeping them is noise-level and they
 * sometimes matter for "what did I actually change".
 *
 * Deliberately NOT filtering at the hook: the live path must still deliver
 * everything, so `tool_call Bash` events that arrive while the service is HEALTHY
 * are still recorded. Only the OUTAGE buffer is selective, because that is the
 * one with a hard capacity limit.
 */
export function shouldSpool(entry: SpoolEntry): boolean {
  const ev = entry.event as { type?: string; title?: string } | undefined;
  if (!ev || typeof ev !== "object") return true;
  if (ev.type !== "tool_call") return true;
  return !/^tool_call Bash\b/.test(String(ev.title ?? ""));
}

export function spoolAppend(home: string, entry: SpoolEntry): boolean {
  try {
    // Drop low-value events rather than letting them evict the valuable ones.
    if (!shouldSpool(entry)) return false;
    const file = spoolPath(home);
    mkdirSync(home, { recursive: true });
    appendFileSync(file, JSON.stringify(entry) + "\n", { flag: "a" });
    secureSpoolFile(file);
    // Compaction is triggered by SIZE but enforced by LINE COUNT (2026-11-19).
    //
    // These two used to disagree: the trigger was `size > MAX_LINES * 1024`
    // (≈5MB) while `compact()` returned immediately unless `lines.length >
    // MAX_LINES` (5000 lines). A burst of large events could therefore trip the
    // trigger on every append while compaction did nothing — the spool would
    // grow without bound under exactly the load that produces big events.
    //
    // Fix: pass the size-based decision INTO compact() so it trims to the budget
    // even when the line count is under the limit. Line count still caps how
    // many entries exist; size caps how much disk they may use. Whichever trips
    // first, compaction runs.
    try {
      // BOTH budgets must be able to trigger compaction. Checking bytes alone
      // let 6000 small events (1.5MB) sit under the 5MB trigger while far over
      // the 5000-line cap — the spool grew unbounded in entry count. Checking
      // lines alone let 40 large events (8MB) bloat the file. Whichever trips
      // first, compaction runs; `force` tells compact() which budget spoke.
      if (statSync(file).size > MAX_BYTES) compact(file, { force: true });
      else if (lineCountExceeds(file, MAX_LINES)) compact(file);
    } catch { /* size check is best-effort */ }
    return true;
  } catch {
    return false;
  }
}

/**
 * Read what is on the spool. Torn or unparseable lines are skipped, not fatal —
 * a crash mid-append must not make the whole file unreadable.
 */
export function spoolRead(home: string): SpoolEntry[] {
  const file = spoolPath(home);
  if (!existsSync(file)) return [];
  let raw: string;
  try { raw = readFileSync(file, "utf8"); } catch { return []; }
  const out: SpoolEntry[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const d = JSON.parse(t) as SpoolEntry;
      if (d && typeof d === "object" && typeof d.url === "string") out.push(d);
    } catch { /* torn line — skip it, never abort the read */ }
  }
  return out;
}

/**
 * Replace the spool with only the entries that could NOT be delivered.
 *
 * Write-then-rename, so a crash during compaction cannot leave a half-written
 * spool. Callers pass the survivors, which means "delivered" and "still
 * pending" are decided by the caller (it is the only one that knows).
 */
export function spoolRewrite(home: string, survivors: SpoolEntry[]): boolean {
  return spoolWriteLines(home, survivors.map((s) => JSON.stringify(s)));
}

function spoolWriteLines(home: string, lines: string[]): boolean {
  const file = spoolPath(home);
  const tmp = `${file}.tmp`;
  try {
    mkdirSync(home, { recursive: true });
    writeFileSync(tmp, lines.length ? lines.join("\n") + "\n" : "", { mode: SPOOL_FILE_MODE });
    renameSync(tmp, file);
    secureSpoolFile(file);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove exactly the entries that replay actually delivered, from the CURRENT
 * spool file rather than from the snapshot replay started with (2026-12-31).
 *
 * Why: draining ≥4000 entries against a 120/min guard takes tens of minutes,
 * during which live hooks keep appending to the spool. `spoolRewrite(home,
 * survivors)` from the start-of-run snapshot silently erased every concurrent
 * append — the very data-loss defect replay exists to prevent. Counting
 * deliveries per serialized entry and matching them against the live file
 * removes one copy per delivery and leaves new arrivals untouched.
 */
export function spoolRemoveDelivered(home: string, delivered: Map<string, number>): { removed: number; remaining: number } {
  if (delivered.size === 0) {
    return { removed: 0, remaining: spoolCapacity(home).lines };
  }
  const file = spoolPath(home);
  let raw: string;
  try { raw = readFileSync(file, "utf8"); } catch { return { removed: 0, remaining: 0 }; }
  const left = new Map(delivered);
  const kept: string[] = [];
  let removed = 0;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let key = "";
    try { key = JSON.stringify(JSON.parse(t)); } catch { /* torn line — keep verbatim */ }
    const n = key ? left.get(key) ?? 0 : 0;
    if (n > 0) {
      left.set(key, n - 1);
      removed += 1;
      continue;
    }
    kept.push(t);
  }
  // Always rewrite (0600 enforced) even when nothing was removed: an old
  // 0644 spool is tightened by replay too.
  spoolWriteLines(home, kept);
  return { removed, remaining: kept.length };
}

/**
 * Trim the spool to MAX_LINES, keeping the events that carry the most meaning.
 *
 * Measured 2026-11-19: of 332 backlogged events, **327 were `tool_call`** (mostly
 * `tool_call Bash: …`) and only 11 were `turn_outcome` (the session boundaries —
 * `stop`, `session-end` — which are what actually drives distillation). The old
 * policy ("keep the last N lines") dropped the OLDEST entries regardless of kind,
 * so under pressure the signal (session boundaries) could be evicted while
 * hundreds of `ls` invocations survived.
 *
 * New policy, in priority order:
 *   1. every `turn_outcome`, oldest first (bounded by MAX_LINES itself — if there
 *      were ever that many, keeping all of them is still correct)
 *   2. then the newest `tool_call`s, to fill the remaining budget
 *
 * Ordering inside the file is preserved so replay still goes oldest-first.
 */

/**
 * Cheap line-count check for the compaction trigger. Counting newlines is O(n)
 * but avoids parsing every entry — the whole reason the trigger was size-based
 * to begin with was to keep the per-append cost tiny.
 */
function lineCountExceeds(file: string, limit: number): boolean {
  try {
    const raw = readFileSync(file, "utf8");
    let n = 0;
    for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) === 10) n++;
    return n > limit;
  } catch { return false; }
}

function compact(file: string, opts: { force?: boolean } = {}): void {
  try {
    const lines = readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
    // Trim when EITHER budget is exceeded. `force` means the caller already saw
    // the file exceed MAX_BYTES, so the line count alone must not veto it.
    if (!opts.force && lines.length <= MAX_LINES) return;
    if (opts.force && lines.length <= 1) return; // nothing meaningful to trim

    const parsed: Array<{ line: string; idx: number; keep: boolean }> = lines.map((line, idx) => {
      let keep = false;
      try {
        const d = JSON.parse(line) as { event?: { type?: string } };
        keep = d?.event?.type === "turn_outcome";
      } catch { /* unparseable: treat as low priority, it cannot be replayed anyway */ }
      return { line, idx, keep };
    });

    const signals = parsed.filter((p) => p.keep);
    const budget = Math.max(0, MAX_LINES - signals.length);
    const fillers = parsed.filter((p) => !p.keep).slice(-budget);
    const keep = [...signals, ...fillers].sort((a, b) => a.idx - b.idx).map((p) => p.line);

    const tmp = `${file}.tmp`;
    writeFileSync(tmp, keep.join("\n") + "\n", { mode: SPOOL_FILE_MODE });
    renameSync(tmp, file);
    secureSpoolFile(file);
  } catch { /* best-effort */ }
}

/**
 * How close the spool is to dropping events (2026-11-19).
 *
 * Why this exists: the spool is bounded (5000 lines / 5MB) precisely so a long
 * outage cannot fill the disk — but "bounded" also means that at some point it
 * starts evicting. Observed 2026-11-19: the backlog climbed 332 → 585 → 628
 * while the service stayed unreachable, and there was no way to answer "how
 * long until we start losing events" except by re-deriving it from the limits.
 *
 * Callers get a plain ratio plus a one-line human summary, so a hook or a
 * diagnostic can say "spool is 12% full, ~5h of headroom at the current rate"
 * instead of "spooled locally" and nothing else.
 */
export function spoolCapacity(home: string): { lines: number; bytes: number; pct: number; summary: string } {
  const file = spoolPath(home);
  let lines = 0;
  let bytes = 0;
  try {
    const raw = readFileSync(file, "utf8");
    bytes = Buffer.byteLength(raw, "utf8");
    for (let i = 0; i < raw.length; i++) if (raw.charCodeAt(i) === 10) lines++;
  } catch { /* missing file ⇒ empty, which is the healthy state */ }
  // Whichever budget is closer to its limit decides the percentage — that is the
  // one that will actually start evicting first.
  const pct = Math.max(
    MAX_LINES > 0 ? (lines / MAX_LINES) * 100 : 0,
    MAX_BYTES > 0 ? (bytes / MAX_BYTES) * 100 : 0,
  );
  const summary = lines === 0
    ? "spool empty"
    : `spool ${lines} entries / ${(bytes / 1024).toFixed(0)}KB (${pct.toFixed(0)}% of capacity)`;
  return { lines, bytes, pct, summary };
}
