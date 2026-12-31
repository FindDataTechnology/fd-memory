// Hook forwarder (add-yongyi-complete-solution D4, task 3.4): reads a harness
// hook event JSON on stdin, maps it to the /observe event schema (D3), and
// POSTs it with the bound person token. Delivery semantics are fail-drop —
// any transport failure logs to stderr and reports undelivered; the CLI exits
// 0 so a hook never blocks a harness turn. Only usage errors exit non-zero.

import { randomUUID } from "node:crypto";

export type ObserveType = "turn_outcome" | "tool_call" | "health_flip";

export interface ObserveEvent {
  type: ObserveType;
  idempotency_key: string;
  title: string;
  body: string;
  harness: string;
  ts: string;
  /**
   * The harness's own session id (2026-12-31).
   *
   * Every harness hook payload already carries one (`session_id`); it was only
   * ever interpolated into the free-text body, where nothing could query it and
   * where the service's coalescer — which keys on type, not session — happily
   * merged three sessions' events into one page. Sent as a field so the service
   * can key on it and the read face can attribute each observation.
   */
  session_id?: string;
  metadata?: Record<string, unknown>;
}

const BODY_MAX = 4000;
const TITLE_MAX = 200;

// Kebab, snake or Pascal event spellings all accepted — harnesses differ.
const EVENT_TYPES: Record<string, ObserveType> = {
  sessionstart: "turn_outcome",
  stop: "turn_outcome",
  sessionend: "turn_outcome",
  posttooluse: "tool_call",
};

const CANONICAL: Record<string, string> = {
  sessionstart: "session-start",
  sessionend: "session-end",
  posttooluse: "post-tool-use",
  stop: "stop",
};

export function normalizeHookEvent(raw: string): string | null {
  const folded = raw.trim().toLowerCase().replace(/[-_]/g, "");
  return EVENT_TYPES[folded] ? (CANONICAL[folded] ?? folded) : null;
}

// Meaningful-text extraction: pull the salient fields out of the hook payload
// (claude-code/zcode hook JSON shape) into readable bounded lines.
export function extractBody(event: Record<string, unknown>): string {
  const lines: string[] = [];
  const push = (label: string, v: unknown) => {
    if (v === undefined || v === null || v === "") return;
    const text = typeof v === "string" ? v : JSON.stringify(v);
    if (!text.trim()) return;
    lines.push(`${label}: ${text}`);
  };
  push("cwd", event.cwd);
  push("session", event.session_id);
  push("tool", event.tool_name);
  push("input", event.tool_input);
  push("summary", event.summary);
  push("prompt", event.prompt);
  push("source", event.source);
  const text = lines.join("\n");
  return text.length > BODY_MAX ? text.slice(0, BODY_MAX) + "\n[truncated]" : text;
}

// Pure mapper: hook event JSON → /observe body (idempotency key generated per
// call, per D4). `event` must already be canonical (normalizeHookEvent).
// Returns null when the event name is not in the mapped set.
/**
 * One-line gist of a tool call, for the observation title.
 *
 * Why (2026-11-16): the title used to be just `tool_call Bash`, so 275 of 405
 * captured pages shared an identical title and only 16 distinct titles existed
 * across the whole layer. A title that cannot distinguish two observations is
 * not a title — it makes the read faces unusable and forces every lookup to
 * open the body.
 *
 * The gist takes the most identifying field the harness gives us: a shell
 * command, a file path, a description. Truncated hard — this is a label, not
 * content.
 */
function toolGist(payload: Record<string, unknown> | null): string {
  const input = payload?.tool_input ?? payload?.input;
  if (typeof input === "string") return input.trim().replace(/\s+/g, " ");
  if (input && typeof input === "object" && !Array.isArray(input)) {
    const o = input as Record<string, unknown>;
    for (const k of ["command", "file_path", "path", "description", "pattern", "query", "url"]) {
      const v = o[k];
      if (typeof v === "string" && v.trim()) return v.trim().replace(/\s+/g, " ");
    }
  }
  const desc = payload?.description;
  if (typeof desc === "string" && desc.trim()) return desc.trim().replace(/\s+/g, " ");
  return "";
}

export function mapHookEvent(harness: string, event: string, payload: Record<string, unknown> | null): ObserveEvent | null {
  const type = EVENT_TYPES[event.replace(/-/g, "")];
  if (!type) return null;
  const tool = typeof payload?.tool_name === "string" ? (payload.tool_name as string) : "";
  const cwd = typeof payload?.cwd === "string" ? (payload.cwd as string) : "";
  let titleSrc: string;
  if (type === "tool_call" && tool) {
    const gist = toolGist(payload);
    titleSrc = gist ? `tool_call ${tool}: ${gist}` : `tool_call ${tool}`;
  } else {
    titleSrc = `${event} ${cwd ? "· " + cwd.split("/").filter(Boolean).pop() : ""}`;
  }
  return {
    type,
    idempotency_key: randomUUID(),
    title: titleSrc.trim().slice(0, TITLE_MAX) || `${event}`,
    body: extractBody(payload ?? {}),
    harness,
    ts: new Date().toISOString(),
    ...(sessionIdOf(payload) ? { session_id: sessionIdOf(payload)! } : {}),
  };
}

/**
 * The harness's session id, from whichever spelling its hook payload uses.
 *
 * Claude Code sends `session_id`; the ACP-family harnesses send `sessionId`.
 * Both were already being printed into the body by `extractBody` (it reads
 * `session_id`), so this reads the same source rather than inventing a third
 * convention (2026-12-31).
 */
function sessionIdOf(payload: Record<string, unknown> | null): string | undefined {
  const raw = payload?.session_id ?? payload?.sessionId;
  if (typeof raw !== "string") return undefined;
  const s = raw.trim();
  return s ? s.slice(0, 128) : undefined;
}

export interface ForwardResult {
  delivered: boolean;
  status?: number;
  error?: string;
  /**
   * The server's own `retry_after_ms` on a 429 (2026-12-31).
   *
   * The replay used to wait a flat 60 s after every 429. The guard's window is
   * anchored at the token's FIRST hit, not at the wall clock, so the correct
   * wait is "until that window ends" — which only the server knows. Waiting a
   * full minute regardless made a drain take arbitrarily long.
   */
  retryAfterMs?: number;
}

// POST to /observe with a bounded timeout; every failure is swallowed into a
// false `delivered` (fail-drop — no retry, per the observe-lane degrade
// contract). `post` is injectable for tests.
export async function forwardHookEvent(
  opts: { url: string; token: string; event: ObserveEvent; timeoutMs?: number },
  post: typeof fetch = fetch,
): Promise<ForwardResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 3000);
  try {
    const res = await post(opts.url.replace(/\/+$/, "") + "/observe", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + opts.token },
      body: JSON.stringify(opts.event),
      signal: controller.signal,
    });
    if (res.ok) return { delivered: true, status: res.status };
    // A 429 carries `retry_after_ms`; surface it so the replay waits exactly as
    // long as the guard asked instead of guessing.
    let retryAfterMs: number | undefined;
    if (res.status === 429) {
      try {
        const body = (await res.json()) as { retry_after_ms?: unknown };
        const n = Number(body?.retry_after_ms);
        if (Number.isFinite(n) && n >= 0) retryAfterMs = n;
      } catch { /* body already consumed or unparseable — fall back to a window */ }
    }
    return { delivered: false, status: res.status, error: `observe returned ${res.status}`, ...(retryAfterMs !== undefined ? { retryAfterMs } : {}) };
  } catch (e) {
    return { delivered: false, error: e instanceof Error ? e.message : String(e) };
  } finally {
    clearTimeout(timer);
  }
}

export function readStdinJson(input: string): Record<string, unknown> | null {
  const text = input.trim();
  if (!text) return null;
  try {
    const doc = JSON.parse(text);
    return doc && typeof doc === "object" && !Array.isArray(doc) ? (doc as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
