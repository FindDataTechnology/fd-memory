// /observe capture lane (add-yongyi-complete-solution, spec
// yongyi-observe-lane): the platform-side L0 capture face. Any AI harness's
// platform seam (hooks, gateway, runner) reports structured turn events that
// land as observation pages in the CALLER'S namespace — "记得住" as a platform
// guarantee, not agent diligence.
//
// All logic lives here so http.ts stays thin. Failure semantics are
// caller-degrading by design (spec: 捕获永不阻塞回合): closed-set validation
// with named 4xx codes, a per-token rate guard, a bounded body cap with
// in-page truncation annotation, and NO queue — validate, land, answer.

import { randomUUID } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { StoreRoot, AuditIdentity, normalizeMetadata } from "./store.js";
import { safeSegment } from "./auth.js";
import { newPage, readPageFile } from "./okf.js";
import { sanitize } from "./sanitize.js";

// The closed event set (spec: 封闭集). Anything else is a named 400 — a mood
// report is not a turn event, and silently landing it would erode the L0
// contract for every consumer that filters by these three kinds.
export const OBSERVE_EVENT_TYPES = ["turn_outcome", "tool_call", "health_flip"] as const;
export type ObserveEventType = (typeof OBSERVE_EVENT_TYPES)[number];

// Body budget (design D3): 32KB cap, truncation annotated IN the page and in
// the response — an oversized report degrades to its head, never fails the
// turn that produced it.
export const OBSERVE_BODY_CAP_BYTES = 32 * 1024;
export const OBSERVE_TITLE_MAX_CHARS = 200;
const OBSERVE_IDEM_MAX_CHARS = 256;
const OBSERVE_FIELD_MAX_CHARS = 128;
/** Harness session ids are uuids or short slugs; 128 is generous and bounded. */
const OBSERVE_SESSION_ID_MAX_CHARS = 128;

// Per-kind body budget for shell-command captures (2026-11-20).
//
// Why: `tool_call Bash` was 72% of the whole pages table — 38,842 of 54,063
// rows, 18MB of body, ~14.6MB/day of growth counting the FTS copy (≈5.3GB/year).
// The body is `cwd/session/tool/input{full JSON command}`; the title already
// carries the command clipped to 200 chars, so the 32KB body adds only the
// session plumbing and the raw JSON no one reads.
//
// This is a GRANULARITY change, not a capture-policy change: the event is still
// captured (so "which session ran what" stays answerable — the title survives
// intact), only the duplicate long-form blob is clipped. Deliberately NOT the
// same move as spool's shouldSpool(), which drops Bash entirely: that is only
// defensible for the bounded outage buffer, where capacity forces a choice.
// Here the user chose "keep but truncate" over "filter" precisely to keep the
// capture stream complete.
export const OBSERVE_TOOL_CALL_BODY_CAP_BYTES = 256;

/** The body budget for this event kind. */
export function bodyCapFor(ev: { type: ObserveEventType; title: string }): number {
  if (ev.type === "tool_call" && /^tool_call Bash\b/.test(ev.title)) return OBSERVE_TOOL_CALL_BODY_CAP_BYTES;
  return OBSERVE_BODY_CAP_BYTES;
}

export interface NormalizedObserveEvent {
  type: ObserveEventType;
  idempotencyKey: string;
  title: string;
  body: string;
  subject?: string;
  ts?: string;
  harness?: string;
  /**
   * The originating session (2026-12-31).
   *
   * Why it is a first-class field and not just a line in the body: the coalescer
   * merged on `root+project+type`, so three different sessions' `stop` events
   * landing inside one 5 s window became ONE page with no way to tell them
   * apart — measured on this machine, `e6c8b836.md` held stops from
   * `acp-handshake-ws-qwen`, `paas-acp-rollout` and the local user together. An
   * observation you cannot attribute to a session is not an observation.
   */
  sessionId?: string;
  metadata?: Record<string, unknown>;
  // add-observe-project-field: caller-chosen ROOT-INTERNAL project name the
  // event should land under (person tokens only — http.ts applies the token
  // gate). Absent → the token's default lane. A NAME, never a path.
  project?: string;
}

export type ObserveParseResult =
  | { ok: true; event: NormalizedObserveEvent }
  | { ok: false; status: number; error: string; code: string; extra?: Record<string, unknown> };

// Optional scalar string field: absent/null → undefined, non-string → null
// (invalid), empty → undefined (lenient for harnesses that send "")——
// otherwise trimmed and length-capped.
function optString(v: unknown, max: number): string | null | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!s) return undefined;
  return s.slice(0, max);
}

export function parseObserveEvent(raw: unknown): ObserveParseResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, status: 400, error: "invalid_body", code: "invalid_body" };
  }
  const b = raw as Record<string, unknown>;
  const type = typeof b.type === "string" ? b.type : "";
  if (!(OBSERVE_EVENT_TYPES as readonly string[]).includes(type)) {
    return { ok: false, status: 400, error: "unknown_event_type", code: "unknown_event_type", extra: { allowed: [...OBSERVE_EVENT_TYPES] } };
  }
  const idem = typeof b.idempotency_key === "string" ? b.idempotency_key.trim() : "";
  if (!idem || idem.length > OBSERVE_IDEM_MAX_CHARS) {
    return { ok: false, status: 400, error: "idempotency_key_required", code: "idempotency_key_required" };
  }
  const title = typeof b.title === "string" ? sanitize(b.title.trim().slice(0, OBSERVE_TITLE_MAX_CHARS)) : "";
  if (!title) {
    return { ok: false, status: 400, error: "title_required", code: "title_required" };
  }
  if (typeof b.body !== "string" || !b.body.trim()) {
    return { ok: false, status: 400, error: "body_required", code: "body_required" };
  }
  const subject = optString(b.subject, OBSERVE_FIELD_MAX_CHARS);
  if (subject === null) return { ok: false, status: 400, error: "invalid_subject", code: "invalid_subject" };
  const harness = optString(b.harness, OBSERVE_FIELD_MAX_CHARS);
  if (harness === null) return { ok: false, status: 400, error: "invalid_harness", code: "invalid_harness" };
  // Optional, like every other descriptive field: a capture that predates the
  // field still lands, it just cannot be attributed (2026-12-31).
  const sessionId = optString(b.session_id, OBSERVE_SESSION_ID_MAX_CHARS);
  if (sessionId === null) return { ok: false, status: 400, error: "invalid_session_id", code: "invalid_session_id" };
  let ts: string | undefined;
  if (b.ts !== undefined && b.ts !== null) {
    const s = String(b.ts).trim();
    if (!s || Number.isNaN(Date.parse(s))) {
      return { ok: false, status: 400, error: "invalid_ts", code: "invalid_ts" };
    }
    ts = s;
  }
  // Optional project steering (add-observe-project-field): the caller MAY name
  // the root-internal project the event lands in. The value is sanitized like
  // /pages' project (trim → separators flattened → 128 cap) with auth.ts
  // safeSegment's dot-only guard, so "." / ".." and any separator-carrying
  // value degrade to a plain in-root NAME — the wire can never carry a path,
  // let alone cross a root. Malformed shapes (non-string) and empty values are
  // IGNORED, not refused: the field only steers a landing inside the caller's
  // own root, so a bad value degrades to the default lane instead of failing
  // the capture (spec: 照缺省归属).
  let project: string | undefined;
  if (typeof b.project === "string") {
    const p = safeSegment(b.project);
    if (p) project = p;
  }
  const meta = normalizeMetadata(b.metadata);
  if (meta === null) {
    return { ok: false, status: 400, error: "invalid_metadata", code: "invalid_metadata", extra: { reason: "metadata must be an object of scalar/array-of-scalar values" } };
  }
  return {
    ok: true,
    event: {
      type: type as ObserveEventType,
      idempotencyKey: idem,
      title,
      body: b.body,
      ...(subject ? { subject: sanitize(subject) } : {}),
      ...(ts ? { ts } : {}),
      ...(harness ? { harness: sanitize(harness) } : {}),
      ...(sessionId ? { sessionId: sanitize(sessionId) } : {}),
      ...(meta && Object.keys(meta).length ? { metadata: meta } : {}),
      ...(project ? { project } : {}),
    },
  };
}

// Byte-accurate truncation: cut on a UTF-8 character boundary (walk back over
// continuation bytes) so a clean prefix survives — never a replacement-garbled
// tail — then annotate IN the page body (spec: 截断 MUST 在页内标注).
//
// The note states the ACTUAL budget, not a fixed "32KB": shell-command captures
// ride a much tighter cap (see OBSERVE_TOOL_CALL_BODY_CAP_BYTES), and a note
// claiming 32KB on a 256-byte cut would be a false explanation of what happened
// — the exact class of misleading annotation this codebase keeps paying for.
export function truncateObserveBody(body: string, capBytes = OBSERVE_BODY_CAP_BYTES): { body: string; truncated: boolean } {
  if (Buffer.byteLength(body, "utf8") <= capBytes) return { body, truncated: false };
  const buf = Buffer.from(body, "utf8");
  let end = capBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  const label = capBytes >= 1024 ? `${Math.round(capBytes / 1024)}KB` : `${capBytes} 字节`;
  return { body: buf.subarray(0, end).toString("utf8") + `\n\n…（正文超过 ${label} 上限，已截断）`, truncated: true };
}

export interface ObserveLanding {
  page: string; // wiki-relative page id (the 页标识 the caller gets back)
  duplicate: boolean;
  truncated: boolean;
}

// Coalescing window (bounded-memory-storage-growth, 2026-12-04): one tool call
// per page was the first-order source of unbounded observation growth (168,790
// pages on one root). Events of the same (root, project, event type) that arrive
// inside this window land on ONE page as separate bullets; a new page starts
// after the window. 0 disables coalescing (one page per event).
//
// Fix §1(b): coalescing must reduce WRITE COUNT, not only page COUNT. The first
// event of a window writes the page immediately (preserving read-after-write and
// durability for the delivered event); further events within the window are
// buffered and flushed together on a short debounce (default 250ms) and at
// window end. A burst of N events therefore costs ~2 writes instead of N.
function coalesceWindowMs(): number {
  const raw = Number(process.env.FD_MEMORY_OBSERVE_COALESCE_MS ?? 5000);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 5000;
}

function flushMs(): number {
  const raw = Number(process.env.FD_MEMORY_OBSERVE_FLUSH_MS ?? 250);
  return Number.isFinite(raw) && raw >= 0 ? Math.floor(raw) : 250;
}

interface CoalesceEntry {
  slug: string;
  rel: string;
  expiresAt: number;
  title: string;
  items: Array<{ title: string; body: string }>;
  metadata: Record<string, unknown>;
  observe: Record<string, unknown>;
  truncated: boolean;
  dirty: boolean;
  root: StoreRoot;
  project: string;
  audit?: AuditIdentity;
  windowTimer?: NodeJS.Timeout;
}
const coalesce = new Map<string, CoalesceEntry>();
const dirtyEntries = new Set<CoalesceEntry>();
let flushTimer: NodeJS.Timeout | null = null;

function pageFor(entry: CoalesceEntry): ReturnType<typeof newPage> {
  // A single-delivery page keeps the pre-coalescing shape (just the body);
  // a coalesced page lists each event as its own bullet.
  const bodyText = entry.items.length === 1
    ? entry.items[0].body
    : entry.items.map((it) => `- ${it.title}\n\n${it.body.replace(/\n/g, "\n  ")}`).join("\n\n");
  return newPage("observation", entry.title, bodyText, {
    ...(Object.keys(entry.metadata).length ? { metadata: entry.metadata } : {}),
    // `count` only appears once a page actually holds several events, so a
    // single-delivery page keeps the pre-coalescing shape byte-for-byte.
    observe: { ...entry.observe, ...(entry.items.length > 1 ? { count: entry.items.length } : {}) },
    ...(entry.truncated ? { truncated: true } : {}),
  });
}

function writeEntry(entry: CoalesceEntry): void {
  entry.root.writePage(entry.project, "observations", entry.slug, pageFor(entry), entry.audit);
  // us-mkf-single-truth: the wiki page is the single truth. `memory.observations`
  // and its JSONL log are a DERIVED projection carrying `source_page` back to
  // this page — never a second independent capture chain. This replaces the
  // legacy `/capture` + `/hook` writes that had drifted to 6 rows while /observe
  // wrote hundreds of pages.
  try {
    entry.root.appendObservation({
      session_id: String(entry.metadata.session_id ?? "unknown"),
      agent: String(entry.metadata.harness ?? entry.metadata.subject ?? "platform"),
      event: String(entry.observe.type ?? "turn_outcome"),
      tool: null,
      summary: entry.items.map((it) => it.title).join("\n"),
      created_at: String(entry.observe.ts ?? new Date().toISOString()),
      project: entry.project,
      source_page: entry.rel,
    });
  } catch { /* projection must never block capture */ }
  entry.dirty = false;
  dirtyEntries.delete(entry);
}

/**
 * Rebuild the derived `observations` projection from the wiki observation
 * pages (the single truth). Deleting the derived chain and calling this must
 * restore the exact same rows — us-mkf-single-truth.A2.
 */
export function rebuildDerivedObservations(root: StoreRoot): { pages: number; rows: number; cleared: number } {
  const cleared = root.db.clearDerivedObservations();
  const pageRels: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const full = join(dir, e);
      if (statSync(full).isDirectory()) walk(full);
      else if (e.endsWith(".md")) pageRels.push(full.slice(root.wikiDir.length + 1));
    }
  };
  walk(root.wikiDir);
  let rows = 0;
  for (const rel of pageRels) {
    const page = readPageFile(join(root.wikiDir, rel));
    if (String(page.frontmatter.type ?? "") !== "observation") continue;
    const project = rel.split(/[\\/]/)[0];
    const meta = (page.frontmatter.metadata && typeof page.frontmatter.metadata === "object" ? page.frontmatter.metadata : {}) as Record<string, unknown>;
    const obs = (page.frontmatter.observe && typeof page.frontmatter.observe === "object" ? page.frontmatter.observe : {}) as Record<string, unknown>;
    root.appendObservation({
      session_id: meta.session_id == null ? "unknown" : String(meta.session_id),
      agent: String(meta.harness ?? meta.subject ?? "platform"),
      event: String(obs.type ?? "turn_outcome"),
      tool: null,
      summary: String(page.frontmatter.title ?? rel),
      created_at: obs.ts == null ? new Date().toISOString() : String(obs.ts),
      project,
      source_page: rel,
    });
    rows++;
  }
  return { pages: pageRels.length, rows, cleared };
}

function flushAll(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  for (const entry of [...dirtyEntries]) if (entry.dirty) writeEntry(entry);
}

function scheduleFlush(): void {
  if (flushTimer) return;
  if (flushMs() === 0) { flushAll(); return; }
  flushTimer = setTimeout(() => { flushTimer = null; flushAll(); }, flushMs());
  flushTimer.unref?.();
}

function endWindow(key: string, entry: CoalesceEntry): void {
  if (coalesce.get(key) !== entry) return;
  if (entry.windowTimer) { clearTimeout(entry.windowTimer); entry.windowTimer = undefined; }
  if (entry.dirty) writeEntry(entry);
  coalesce.delete(key);
}

// Flush pending coalesced writes now. Exposed for tests and graceful shutdown.
export function flushObserve(): void {
  flushAll();
}

// Test seam: windows are process state and must not leak across tests.
export function __resetObserveCoalesce(): void {
  if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
  for (const e of coalesce.values()) if (e.windowTimer) clearTimeout(e.windowTimer);
  dirtyEntries.clear();
  coalesce.clear();
}

// Best-effort final flush on exit: writePage is synchronous, so the debounced
// bullets survive a clean process exit.
process.once("exit", () => { try { flushAll(); } catch { /* last breath */ } });

// Land one validated event as an L0 observation page (page type "observation" —
// L0 derives from the page type, no new storage concept). Idempotency is
// PERSISTENT: a per-root (project, idempotency_key) claim table returns the
// first delivery's page on any replay — restart-safe, no in-memory set.
// `dedupeProject` (add-observe-project-field, purely additive) lets the caller
// pin the claim lane INDEPENDENT of the landing project: the person lane claims
// under its token's canonical partition, so an idempotency key stays
// root-global even when deliveries steer different projects — the replay
// returns the FIRST delivery's page, never a second copy under a new name.
// Landing is synchronous for the first event of a window; coalesced appends are
// debounced (see the header).
export function landObserveEvent(root: StoreRoot, project: string, ev: NormalizedObserveEvent, audit?: AuditIdentity, dedupeProject?: string): ObserveLanding {
  const now = Date.now();
  const windowMs = coalesceWindowMs();
  // Keyed per root as well as project+type: two different roots can both hold a
  // "default" project, and merging across roots would drop one owner's events
  // into another's page.
  //
  // …and per SESSION (2026-12-31). It used to be root+project+type only, so
  // every session's `stop` inside one 5-second window landed in a single page:
  // measured `e6c8b836.md` holding stops from acp-handshake-ws-qwen,
  // paas-acp-rollout and the local user at once. Coalescing is a write-batching
  // optimisation, not a claim that two sessions are the same actor — batching
  // within a session still works, batching across sessions destroys provenance.
  // Events with no session id keep the old key, so un-attributed captures still
  // batch (nothing regresses for harnesses that do not report one).
  const sessionPart = ev.sessionId ?? "";
  const key = `${root.rootDir}\u0000${project}\u0000${ev.type}\u0000${sessionPart}`;
  let entry = windowMs > 0 ? coalesce.get(key) : undefined;
  if (entry && entry.expiresAt <= now) {
    endWindow(key, entry);
    entry = undefined;
  }
  const slug = entry ? entry.slug : randomUUID().slice(0, 8);
  const rel = `${project}/observations/${slug}.md`;
  const claim = root.db.claimObserveEvent(dedupeProject ?? project, ev.idempotencyKey, rel, new Date(now).toISOString());
  if (!claim.first && claim.page_rel) {
    return { page: claim.page_rel, duplicate: true, truncated: false };
  }
  const { body, truncated } = truncateObserveBody(ev.body, bodyCapFor(ev));
  // harness/subject ride the structured metadata as first-class fields (D5) —
  // the same metadata face the digest badge, Portal and the read filters use.
  const metadata: Record<string, unknown> = { ...(ev.metadata ?? {}) };
  if (ev.harness) metadata.harness = ev.harness;
  if (ev.subject) metadata.subject = ev.subject;
  // session_id rides the structured metadata, not the body: the body is free
  // text a harness fills, and a caller that also prints "session: …" there
  // would produce two sources of truth (2026-12-31).
  if (ev.sessionId) metadata.session_id = ev.sessionId;
  const observe = { type: ev.type, idempotency_key: ev.idempotencyKey, ...(ev.ts ? { ts: ev.ts } : {}) };
  const item = { title: sanitize(ev.title), body: sanitize(body) };
  if (entry) {
    entry.items.push(item);
    entry.truncated = entry.truncated || truncated;
    entry.dirty = true;
    dirtyEntries.add(entry);
    scheduleFlush();
  } else {
    entry = {
      slug, rel, expiresAt: now + windowMs, title: ev.title,
      items: [item], metadata, observe, truncated, dirty: false, root, project, audit,
    };
    // First delivery writes synchronously (read-after-write + durability).
    writeEntry(entry);
    if (windowMs > 0) {
      coalesce.set(key, entry);
      entry.windowTimer = setTimeout(() => endWindow(key, entry!), windowMs);
      entry.windowTimer.unref?.();
    }
  }
  return { page: rel, duplicate: false, truncated };
}

// -- per-token rate guard -----------------------------------------------------
// Fixed-window counter per token (design D3: 内存桶计数即可, zero deps). A
// noisy harness is shed HERE with a retry hint instead of dragging the write
// path — and because the state is per-token in memory, every other face
// (/digest, /pages, /mcp) is untouched by definition.
//
// Exported (2026-12-31) because `observe-replay` used to hard-code a 200 ms
// pace between deliveries — 300/min against this 120/min limit. The replay
// therefore ate a 429 every 24 seconds, and its give-up rule (5 minutes of
// waiting, unconditionally) aborted the run every time. Measured: 4,104 entries
// sat on a 5,000-line spool for 23 days while single entries re-delivered in
// 1.2 s / 0.36 s / 9 ms when probed by hand. One limit, two readers: the guard
// consumes it, the replay derives its pace from it.
export const OBSERVE_RATE_WINDOW_MS = 60_000;
export const OBSERVE_DEFAULT_RATE_PER_WINDOW = 120;

/** The effective per-window ceiling, honouring the operator override. */
export function observeRateLimit(): number {
  const raw = Number(process.env.FD_MEMORY_OBSERVE_RATE_LIMIT ?? OBSERVE_DEFAULT_RATE_PER_WINDOW);
  return Math.max(1, raw || OBSERVE_DEFAULT_RATE_PER_WINDOW);
}

const rateWindows = new Map<string, { start: number; count: number }>();

export interface ObserveRateVerdict {
  ok: boolean;
  retryAfterMs: number;
  limit: number;
}

/**
 * Rate-limit bucket key.
 *
 * Was `tokenId` alone (2026-12-31 fix). One person token is routinely bound to
 * several harnesses — on this machine `claude-code` and `opencode` share one
 * token, and another covers four more — so every harness drew from ONE bucket.
 * A busy session in one harness then pushed its siblings into 429 through no
 * fault of their own, and the capture hook's 250 ms budget turned that into
 * `capture dropped` lines in the siblings' transcripts. Harness identity is
 * already on every event (`event.harness`), so bucketing on it costs nothing
 * and isolates the noise where it started.
 */
export function observeRateKey(tokenId: string, subject?: string): string {
  const s = typeof subject === "string" ? subject.trim().slice(0, 64) : "";
  return s ? `${tokenId}\u0000${s}` : tokenId;
}

export function observeRateGuard(tokenId: string, now = Date.now()): ObserveRateVerdict {
  const limit = observeRateLimit();
  // 窗口从该 token 的第一次命中起算，而不是对齐整分钟。对齐墙钟的固定窗口
  // 有两个问题：(1) 跨分钟边界的连发会重置计数——实测全量套件里第三条请求
  // 恰好落在边界后，本该 429 却 202，用例随机红；(2) 边界两侧各打满一窗 =
  // 瞬时放行 2×limit。从首条起算后，连发必然落在同一窗内。
  if (rateWindows.size > 10_000) {
    for (const [k, w] of rateWindows) if (now - w.start >= OBSERVE_RATE_WINDOW_MS) rateWindows.delete(k);
  }
  const w = rateWindows.get(tokenId);
  if (!w || now - w.start >= OBSERVE_RATE_WINDOW_MS) {
    rateWindows.set(tokenId, { start: now, count: 1 });
    return { ok: true, retryAfterMs: 0, limit };
  }
  w.count += 1;
  if (w.count > limit) {
    return { ok: false, retryAfterMs: Math.max(0, w.start + OBSERVE_RATE_WINDOW_MS - now), limit };
  }
  return { ok: true, retryAfterMs: 0, limit };
}

// Test seam (mirrors __resetMetrics / __resetEmbedGate): clears per-token
// windows so tests never inherit each other's buckets.
export function __resetObserveRateLimiter(): void {
  rateWindows.clear();
}
