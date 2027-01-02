// HTTP wiring: /mcp (JSON-RPC over streamable-http), /capture (hooks-shaped
// event ingest), /pages (platform-seam project read/write face — the wire
// carries a project NAME resolved inside the caller's own root, never a
// namespace), /healthz, /admin/* (token ops, root-scoped). Auth on every
// route except /healthz; auth failures are structured JSON.

import { readdirSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { TokenStore, Scope, namespaceParts } from "./auth.js";
import { StoreRoot, normalizeMetadata, rootSchemaName, pgUrlFor } from "./store.js";
import { PgLocalStoragePlugin } from "./plugins/storage.js";
import { createBuiltinPluginRegistry, PresetRegistry, PresetRuntime } from "./plugins/presets.js";
import { PageFilter, RootDb } from "./db.js";
import { CaptureIngest, CaptureEvent } from "./capture.js";
import { parseObserveEvent, landObserveEvent, observeRateGuard, observeRateKey, rebuildDerivedObservations } from "./observe.js";
import { handlePortal } from "./portal-server.js";
import { buildTools, writeNotePage } from "./mcp.js";
import { DistillScheduler, hybridCandidatesDetailed, sidecarEmbed, embedDisabled } from "./distill-scheduler.js";
import { reembedRootPages, embedPageVectorsByPath, missingReembedPagePaths, type PageReembedBody } from "./page-reembed.js";
import { vectorSeedCandidates } from "./profile-recall.js";
import { startEmbedKeepwarm } from "./keepwarm.js";
import { startStallWatchdog, type StallWatchdog } from "./stall-watchdog.js";
import { serializeEmbed, embedLaneCoolingDown, noteEmbedOutcome } from "./embed-gate.js";
import { noteDigestRung, noteEmbedSample, noteVectorEvent, notePromotion, noteMetaFilter, noteInjectionLatency, metricsSnapshot, recentEmbedP90, recentEmbedTimeoutFloor, sampleVectorsScale, writeP99 } from "./metrics.js";
import { renderDigest, DigestItem } from "./digest.js";
import { newPage } from "./okf.js";
import { evaluateDomainWriteGate, domainWriteGateHttpStatus, type DomainWriteGateRecord } from "./domain-write-gate.js";
import { POLICY_SUBKEYS, PROCESS_KEYS, deploymentDefaults, normalizePolicy, normalizePolicyPartial, resolvePolicy, unexecuted } from "./policy.js";
import { intersectRequest, sliceHash, sliceToFilter, NormalizedFeedSlice, FeedSlice, FeedSliceError, normalizeSlice } from "./feed.js";
import { readStorageScale } from "./storage-scale.js";
import { pruneObservationsAsync, retentionConfig, distillSwitchEnabled } from "./retention.js";
// normalizeSlice 的校验失败是调用方的 400（点名坏键/越界值），不是 500。
function badSlice(res: ServerResponse, e: unknown): boolean {
  if (!(e instanceof FeedSliceError)) return false;
  res.writeHead(400, { "content-type": "application/json" });
  res.end(JSON.stringify({ error: "invalid_slice", field: e.field, message: e.message }));
  return true;
}

// Feed 令牌白名单/黑名单（add-memory-feed）：只放行 /healthz /digest /memory /pages(GET) /mcp
export const FEED_ALLOWED = new Set(["/healthz", "/digest", "/memory", "/mcp"]);
export const FEED_DENIED_EXPLICIT = new Set([
  "/capture", "/hook", "/pages", "/admin", "/admin/*",
  "/memory/index", "/memory/query", "/memory/write", "/memory/handback",
  "/memory/promote", "/memory/metadata", "/memory/handback",
  "/memory/promotions", "/memory/promotions/*", "/memory/shared", "/memory/shared/*",
  "/forget", "/policy",
  "/admin/mint", "/admin/bind-root-owner", "/admin/metrics", "/admin/reindex", "/admin/reembed", "/admin/report",
  "/observe", "/pages/write", "/pages/mutate",
  "/mcp/tools", "/mcp/tools/call",
  "/feeds", "/feeds/*",
]);

// Team-root sharing (team-to-team-memory-sharing). A deployment token may act
// for a fleet only when paas signs an assertion with the shared gateway secret:
//   base64url(JSON{fleetId, owner, exp}) + "." + base64url(HMAC-SHA256(secret, payloadB64))
// exp is UNIX seconds. The signature binds it to the fleet id; the route is the
// operation. Without the secret team grants are off (fail closed).
type AssertionCheck =
  | { ok: true }
  | { ok: false; error: "team_grant_unconfigured" | "assertion_required" | "assertion_invalid" | "assertion_root_mismatch" };

function checkFleetOwnerAssertion(raw: string, fleetId: string, env: NodeJS.ProcessEnv, nowMs = Date.now()): AssertionCheck {
  const secret = String(env.FD_MEMORY_GATEWAY_SECRET ?? "");
  if (!secret) return { ok: false, error: "team_grant_unconfigured" };
  const [payloadB64, sigB64] = String(raw ?? "").split(".");
  if (!payloadB64 || !sigB64) return { ok: false, error: "assertion_required" };
  const expected = createHmac("sha256", secret).update(payloadB64).digest();
  let given: Buffer;
  try { given = Buffer.from(sigB64, "base64url"); } catch { return { ok: false, error: "assertion_invalid" }; }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, error: "assertion_invalid" };
  let payload: { fleetId?: unknown; exp?: unknown };
  try { payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8")); } catch { return { ok: false, error: "assertion_invalid" }; }
  if (typeof payload.exp !== "number" || payload.exp * 1000 <= nowMs) return { ok: false, error: "assertion_invalid" };
  if (payload.fleetId !== fleetId) return { ok: false, error: "assertion_root_mismatch" };
  return { ok: true };
}

export interface ServiceOptions {
  dataDir: string;
  port: number;
  pepper: string;
  host?: string;
  /** Injected for tests; the process env when omitted. */
  env?: NodeJS.ProcessEnv;
}

export class Service {
  readonly tokens: TokenStore;
  readonly ingest: CaptureIngest;
  readonly distill: DistillScheduler;
  server: ReturnType<typeof createServer> | null = null;
  private keepwarm: { stop: () => void } | null = null;
  private stallWatchdog: StallWatchdog | null = null;
  private roots = new Map<string, StoreRoot>();
  private readonly storagePlugin: PgLocalStoragePlugin;
  private pluginRuntime: {preset: string; plugins: string[]} | null = null;
  private pluginRuntimeStarted = false;
  // Injection-face cache (2026-11-20). `/memory/index` reads ~6,500 rows and
  // sorts them on EVERY session start; measured 148–757ms end to end, all of
  // it synchronous on the event loop. Several sessions starting together
  // serialise those scans, which is part of what makes the face feel slow on
  // a busy box. Keyed by (rootKey, project, limit) with the pages write
  // version assigned by RootDb as the version, so any insert/overwrite/forget
  // invalidates it precisely — a TTL would let a fresh memory stay invisible
  // for up to one interval, which the spec forbids.
  private indexCache = new Map<string, { version: number; body: string }>();
  // Healthz scale sample cache (bounded-memory-storage-growth): a probe polls
  // this, and a GROUP BY over every root's pages on every probe is wasteful.
  // 10s is short enough that an operator watching an incident still sees the
  // curve move.
  private scaleCache: { at: number; value: { db_bytes: number; fts_bytes: number; pages_by_type: Array<{ type: string; count: number }> } } | null = null;
  private scaleTimer: NodeJS.Timeout | null = null;
  private scaleRefreshing = false;
  private retentionTimer: NodeJS.Timeout | null = null;
  private retentionRunning = false;
  // Page-vector write path + reconciliation (2027-01-02). A fresh note/reference
  // must be semantically recallable without an operator running a backfill, and
  // a missed embed (sidecar down, process crash) must heal itself. Writes queue
  // in-memory per (rootKey, rel); the periodic reconciler is bounded per tick.
  private vectorSyncQueue: Array<{ rootKey: string; root: StoreRoot; rel: string }> = [];
  private vectorSyncPending = new Set<string>();
  private vectorSyncRunning = false;
  private vectorWarmTimer: NodeJS.Timeout | null = null;
  private vectorWarmInterval: NodeJS.Timeout | null = null;
  private vectorSyncTimer: NodeJS.Timeout | null = null;
  private vectorSyncInitTimer: NodeJS.Timeout | null = null;
  private vectorSyncFollowup: NodeJS.Timeout | null = null;
  private vectorSyncReconciling = false;
  // `/admin/reembed` async jobs (recoverable background re-embedding).
  private reembedJobs = new Map<string, {
    id: string;
    rootKey: string;
    status: "running" | "done" | "failed";
    mode: "missing" | "all";
    maxPages?: number;
    batchSize?: number;
    startedAt: string;
    finishedAt?: string;
    result?: PageReembedBody;
    error?: string;
  }>();

  constructor(readonly opts: ServiceOptions) {
    this.storagePlugin = new PgLocalStoragePlugin({
      presetId: process.env.FD_MEMORY_MODE ?? "agent-work",
      pluginId: "storage:pg-local",
      options: {},
      dataDir: opts.dataDir,
      rootKey: "service",
      identity: { kind: "system", namespace: "*" },
    });
    this.tokens = new TokenStore(opts.dataDir + "/tokens.db", opts.pepper);
    this.ingest = new CaptureIngest(this.roots, (key) => new StoreRoot(opts.dataDir, key));
    this.distill = new DistillScheduler({
      roots: this.roots,
      openRoot: (key) => this.rootForKey(key),
      tokens: this.tokens,
      discoverRoots: () => {
        try {
          return readdirSync(join(this.opts.dataDir, "owners")).filter((d: string) => existsSync(join(this.opts.dataDir, "owners", d, "wiki")));
        } catch { return []; }
      },
      env: opts.env ?? process.env,
      // Declared process policy per root (add-agent-memory-declaration). Read
      // through the same root cache the scheduler uses, so a declaration takes
      // effect on the next tick without reopening anything.
      policyFor: (rootKey: string) => {
        let root: StoreRoot;
        try {
          root = this.rootForKey(rootKey);
        } catch {
          return { root: {}, projects: {} };
        }
        const projects: Record<string, Record<string, string | number>> = {};
        for (const project of root.db.memoryPolicyScopes()) {
          if (project === "root") continue;
          projects[project] = root.db.getMemoryPolicy(project);
        }
        return { root: root.db.getMemoryPolicy("root"), projects };
      },
    });
  }

  rootFor(scope: Scope): StoreRoot {
    const { rootKey } = namespaceParts(scope.namespace);
    return this.rootForKey(rootKey);
  }

  // Owner roots present on disk (harden-memory-surfaces): the scale sample
  // must see roots nobody touched since boot, not just the live cache.
  discoverOwnerRoots(): string[] {
    try {
      return readdirSync(join(this.opts.dataDir, "owners")).filter((d: string) => existsSync(join(this.opts.dataDir, "owners", d, "wiki")));
    } catch { return []; }
  }

  // Per-root vector counts for the metrics face. Roots are opened (the cache
  // is the map; opening is cheap after boot) but NOT scanned for vectors —
  // vectorCount() is a COUNT(*), never an allPageVectors decode.
  vectorCountsByRoot(): number[] {
    const keys = new Set<string>([...this.roots.keys(), ...this.discoverOwnerRoots()]);
    const out: number[] = [];
    for (const key of keys) {
      try { out.push(this.rootForKey(key).db.vectorCount()); } catch { /* unreadable root — not a metric failure */ }
    }
    return out;
  }

  // Aggregate storage scale across the roots this service can see. The
  // expensive `dbstat` SUM / GROUP BY runs in a worker on a timer
  // (`refreshStorageScale`); this accessor is O(1) so `/healthz` never does
  // database work on the request path (§1(b), fix for the 478MB dbstat block).
  private storageScale(): { db_bytes: number; fts_bytes: number; pages_by_type: Array<{ type: string; count: number }> } {
    return this.scaleCache?.value ?? { db_bytes: 0, fts_bytes: 0, pages_by_type: [] };
  }

  private async refreshStorageScale(): Promise<void> {
    if (this.scaleRefreshing) return;
    this.scaleRefreshing = true;
    try {
      // 共享 schema 下 db_bytes/fts_bytes 是整个 memory schema 的物理大小，
      // pages_by_type 是所有 root 的合计。一次 worker + 一条聚合 SQL 完成；
      // 不能按 root 循环 spawn worker（208 root × 每 15s = 208 个线程/连接，
      // 生产 CPU 500m 配额会被直接打满，探针超时重启）。
      const keys = new Set<string>([...this.roots.keys(), ...this.discoverOwnerRoots()]);
      const rootKeys = [...keys].map((key) => rootSchemaName(this.opts.dataDir, key));
      const value = rootKeys.length > 0
        ? await readStorageScale(pgUrlFor("scale"), rootKeys)
        : { db_bytes: 0, fts_bytes: 0, pages_by_type: [] };
      this.scaleCache = { at: Date.now(), value };
    } catch {
      /* scale sample is best-effort; keep the last cached value */
    } finally {
      this.scaleRefreshing = false;
    }
  }

  // In-service retention (fix F + closed loop). Runs as the single writer, so it
  // needs no separate lock, and bounded batches keep each tick short. This is
  // the recurring actor; `storage-doctor prune` is the stopped-service fallback.
  private startRetentionLoop(): void {
    const ms = Number(process.env.FD_MEMORY_RETENTION_INTERVAL_MS ?? 6 * 60 * 60 * 1000);
    if (!Number.isFinite(ms) || ms <= 0) return;
    this.retentionTimer = setInterval(() => void this.runRetentionOnce(), ms);
    this.retentionTimer.unref?.();
  }

  private async runRetentionOnce(): Promise<void> {
    if (this.retentionRunning) return;
    this.retentionRunning = true;
    try {
      const cfg = retentionConfig(process.env);
      const batch = Number(process.env.FD_MEMORY_RETENTION_BATCH ?? 200) || 200;
      // Distillation explicitly off ⇒ the distill cursor can never advance, so
      // the "never evict undigested material" gate would freeze retention for
      // good (measured 2026-12-19: FD_MEMORY_DISTILL_ENABLED=0 on the live
      // service, cursor stuck at 0, zero evictions ever). Pass the flag so the
      // gate retires only in that case; unset/1 keeps the protection.
      const distillEnabled = distillSwitchEnabled(process.env);
      for (const rootKey of this.discoverOwnerRoots()) {
        const started = Date.now();
        try {
          const report = await pruneObservationsAsync(this.rootForKey(rootKey), rootKey, cfg, { apply: true, maxPerRun: batch, distillEnabled });
          const elapsed = Date.now() - started;
          if (report.evicted_total > 0 || elapsed > 2000) {
            console.log(`[retention] ${rootKey}: evicted=${report.evicted_total} elapsed=${elapsed}ms`);
          }
        } catch (e) {
          console.error(`[retention] ${rootKey}: ${String((e as Error)?.message ?? e)}`);
        }
        // PG-only reads go through the synchronous Atomics bridge; a 208-root
        // sweep in one tick froze the event loop for 67.5s (2026-12-29, killed
        // /healthz liveness → restarts every ~6h). The async pruner also caps
        // candidate reads to the batch and yields inside projects/deletions,
        // so a single large root cannot starve /healthz either (2026-12-30
        // restart after 12h: one root's full page scan still exceeded 90s).
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
    } finally {
      this.retentionRunning = false;
    }
  }

  rootForKey(rootKey: string): StoreRoot {
    let root = this.roots.get(rootKey);
    if (!root) {
      // Storage is now selected through the plugin seam. The plugin keeps the
      // same StoreRoot truth/cache contract, so every existing caller (MCP,
      // HTTP, distill) sees byte-identical behavior.
      root = this.storagePlugin.root(rootKey);
      this.roots.set(rootKey, root);
    }
    return root;
  }

  /**
   * Assemble the preset's plugin stack once and remember what loaded. Startup
   * must not fail when a preset cannot assemble (an operator can still read
   * /healthz and fix it), so failures are recorded for the healthz payload.
   */
  private async startPresetRuntime(): Promise<void> {
    if (this.pluginRuntimeStarted) return;
    this.pluginRuntimeStarted = true;
    const presetId = process.env.FD_MEMORY_MODE ?? "agent-work";
    try {
      const config = {
        presetId,
        pluginId: "service",
        options: {},
        dataDir: this.opts.dataDir,
        rootKey: "service",
        identity: {kind: "system", namespace: "*"},
      };
      const runtime = new PresetRuntime(new PresetRegistry(), createBuiltinPluginRegistry(config), config);
      const active = await runtime.activate(presetId);
      this.pluginRuntime = {preset: active.preset.id, plugins: Object.keys(active.plugins)};
      console.log(`[plugins] preset ${active.preset.id} loaded ${Object.keys(active.plugins).length} plugins`);
    } catch (err) {
      this.pluginRuntime = null;
      console.error(`[plugins] preset activation failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  listen(): void {
    const server = createServer((req, res) => {
      this.route(req, res).catch((err) => {
        console.error("[fd-memory] internal error on", req.method, req.url, String(err?.stack ?? err));
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "internal", message: String(err?.message ?? err) }));
      });
    });
    // Preset activation is lazy + best-effort: /healthz must answer even when a
    // preset's plugin set cannot assemble, and the failure must be visible in
    // the healthz payload rather than taking the whole service down.
    void this.startPresetRuntime();
    this.server = server;
    const host = this.opts.host ?? "127.0.0.1";
    // Explicit server timeouts (2026-11-19). Node's defaults are
    // requestTimeout=300s and headersTimeout=60s, which is far too patient for a
    // service that has periodic multi-second stalls: a client that gave up after
    // 25s left its request queued on the server for up to five minutes, and the
    // pile of those is part of why later requests got slower still.
    //
    // 30s request / 15s headers is generous for the real latency profile
    // (healthz 1ms, /observe ~40ms healthy, worst observed landing 1.7s) while
    // cutting the tail a stuck client can create. keepAliveTimeout stays at the
    // Node default (5s) — it is already conservative.
    server.requestTimeout = Number(process.env.FD_MEMORY_REQUEST_TIMEOUT_MS ?? 30_000) || 30_000;
    server.headersTimeout = Number(process.env.FD_MEMORY_HEADERS_TIMEOUT_MS ?? 15_000) || 15_000;
    server.keepAliveTimeout = 5_000;
    server.listen(this.opts.port, host);
    this.stallWatchdog = startStallWatchdog();
    // Background distill work must name itself too, or a stall inside drain()
    // keeps reporting whichever HTTP route arrived last (2026-11-18: that is
    // exactly how `POST /observe` looked like the culprit).
    this.distill.setPhaseNamer((p) => this.stallWatchdog?.note(p));
    this.distill.start();
    this.keepwarm = startEmbedKeepwarm({ env: process.env });
    // Storage-scale snapshot refresh, off the request path (§1(b)). The first
    // refresh runs immediately; healthz reports zeros until it lands.
    void this.refreshStorageScale();
    const scaleMs = Number(process.env.FD_MEMORY_SCALE_REFRESH_MS ?? 15_000) || 15_000;
    this.scaleTimer = setInterval(() => void this.refreshStorageScale(), scaleMs);
    this.scaleTimer.unref?.();
    this.startRetentionLoop();
    this.startVectorSyncLoop();
    console.log(`[fd-memory] listening on ${host}:${this.opts.port} data=${this.opts.dataDir}`);
  }

  private vectorEnv(): NodeJS.ProcessEnv {
    return this.opts.env ?? process.env;
  }

  private vectorEmbedConfigured(env: NodeJS.ProcessEnv = this.vectorEnv()): boolean {
    return !embedDisabled(env) && Boolean(env.FD_MEMORY_DISTILLER_URL) && Boolean(env.DISTILLER_SHARED_TOKEN);
  }

  /**
   * Called after a note/reference write. Never blocks or fails the HTTP
   * response: the vector is filled in the background, and if the sidecar is
   * down the page stays visible to the reconciler (missing-page scan).
   */
  queuePageVectorSync(rootKey: string, root: StoreRoot, rel: string): void {
    if (!rel || !rootKey) return;
    if (!this.vectorEmbedConfigured()) return;
    const key = `${rootKey}\u0000${rel}`;
    if (this.vectorSyncPending.has(key)) return;
    this.vectorSyncPending.add(key);
    this.vectorSyncQueue.push({ rootKey, root, rel });
    void this.drainPageVectorQueue();
  }

  private async drainPageVectorQueue(): Promise<void> {
    if (this.vectorSyncRunning) return;
    this.vectorSyncRunning = true;
    try {
      while (this.vectorSyncQueue.length) {
        const first = this.vectorSyncQueue.shift()!;
        const batch = [first];
        for (let i = 0; i < this.vectorSyncQueue.length && batch.length < 8; ) {
          if (this.vectorSyncQueue[i].rootKey === first.rootKey) batch.push(this.vectorSyncQueue.splice(i, 1)[0]);
          else i += 1;
        }
        try {
          const out = await embedPageVectorsByPath(first.root, batch.map((b) => b.rel), { env: this.vectorEnv() });
          if (out.reembedded > 0 || out.failed > 0) {
            console.log(`[vector-sync] write ${first.rootKey} reembedded=${out.reembedded} failed=${out.failed} model=${out.model}`);
          }
        } catch (e) {
          const msg = String((e as Error)?.message ?? e);
          noteVectorEvent("write_sync_failed", 1);
          console.warn(`[vector-sync] write embed failed for ${first.rootKey} (${batch.length} page(s)): ${msg}; left for reconciler`);
        } finally {
          for (const b of batch) this.vectorSyncPending.delete(`${b.rootKey}\u0000${b.rel}`);
        }
      }
    } finally {
      this.vectorSyncRunning = false;
      if (this.vectorSyncQueue.length) void this.drainPageVectorQueue();
    }
  }

  /**
   * Decode-and-cache the dominant page-vector projections a live /digest will
   * read. Async: the query lane never blocks the event loop, and force=true
   * refreshes an existing (possibly stale) projection in the background loop.
   */
  private async warmVectorCacheForRoot(root: StoreRoot, opts: { force?: boolean } = {}): Promise<boolean> {
    const counts = root.db.vectorModelCounts();
    if (!counts.length) return false;
    const dominant = counts.slice().sort((a, b) => b.n - a.n)[0].model;
    let warmed = false;
    if (root.db.hasPageVectorsForPageDirs(["notes"], null)) {
      await root.db.pageVectorsForPageDirsAsync(dominant, ["notes"], null, opts);
      warmed = true;
    }
    if (root.db.hasPageVectorsForPageDirs(["facts", "experiences"], null)) {
      await root.db.pageVectorsForPageDirsAsync(dominant, ["facts", "experiences"], null, opts);
      warmed = true;
    }
    return warmed;
  }

  private rootDirLastTouchedMs(ownerDir: string): number {
    const wiki = join(this.opts.dataDir, "owners", ownerDir, "wiki");
    let newest = 0;
    const consider = (p: string): void => {
      try { newest = Math.max(newest, statSync(p).mtimeMs); } catch { /* missing lane */ }
    };
    consider(join(this.opts.dataDir, "owners", ownerDir));
    consider(wiki);
    try {
      for (const project of readdirSync(wiki)) {
        if (project.startsWith(".")) continue;
        const pdir = join(wiki, project);
        consider(pdir);
        for (const lane of ["notes", "references", "facts", "experiences"]) consider(join(pdir, lane));
      }
    } catch { /* no wiki */ }
    return newest;
  }

  /**
   * Roots the vector maintenance may touch: roots this process has opened and
   * an explicit FD_MEMORY_VECTOR_SYNC_ROOTS allowlist. Optionally,
   * FD_MEMORY_VECTOR_SYNC_RECENT_DAYS>0 adds owner roots with a wiki lane
   * touched within that many days (default 0/off).
   * Never every directory under owners/ by default — a shared data dir can
   * hold dozens of legacy/test roots with thousands of unembedded pages, and
   * reconciling all of them would flood the embed lane and stall the event
   * loop. Configure the allowlist for startup warm/reconcile of an active root
   * before its first request.
   */
  private vectorScopeRoots(): string[] {
    const env = this.vectorEnv();
    const keys = new Set<string>(this.roots.keys());
    for (const rk of String(env.FD_MEMORY_VECTOR_SYNC_ROOTS ?? "").split(",").map((x) => x.trim()).filter(Boolean)) keys.add(rk);
    const raw = env.FD_MEMORY_VECTOR_SYNC_RECENT_DAYS;
    const days = raw === undefined || raw === "" ? 0 : Number(raw);
    if (Number.isFinite(days) && days > 0) {
      const cutoff = Date.now() - days * 86_400_000;
      for (const d of this.discoverOwnerRoots()) {
        try {
          if (this.rootDirLastTouchedMs(d) >= cutoff) keys.add(d);
        } catch { /* best effort */ }
      }
    }
    return [...keys];
  }

  private async warmVectorCaches(): Promise<void> {
    for (const rootKey of this.vectorScopeRoots()) {
      try {
        const root = this.rootForKey(rootKey);
        const warmed = await this.warmVectorCacheForRoot(root, { force: true });
        if (warmed) console.log(`[vector-warm] ${rootKey} cached`);
      } catch (e) {
        console.warn(`[vector-warm] ${rootKey} failed: ${String((e as Error)?.message ?? e)}`);
      }
    }
  }

  /**
   * Bounded self-heal: embed up to N currently-unvectored pages per root per
   * tick. When a root still has more missing pages than one tick's batch and
   * the lane made progress, schedule a short follow-up so a backlog larger
   * than the batch size drains in seconds instead of waiting a full interval.
   */
  private async reconcilePageVectorsOnce(): Promise<void> {
    if (this.vectorSyncReconciling) return;
    const env = this.vectorEnv();
    if (!this.vectorEmbedConfigured(env)) return;
    this.vectorSyncReconciling = true;
    let moreWork = false;
    try {
      const limit = Math.max(1, Math.min(64, Number(env.FD_MEMORY_VECTOR_SYNC_BATCH ?? 8) || 8));
      for (const rootKey of this.vectorScopeRoots()) {
        try {
          const root = this.rootForKey(rootKey);
          const missing = missingReembedPagePaths(root, limit + 1);
          if (!missing.length) continue;
          const batch = missing.slice(0, limit);
          const out = await embedPageVectorsByPath(root, batch, { env });
          const more = missing.length > limit ? "+" : "";
          console.log(`[vector-sync] reconcile ${rootKey}: missing>=${missing.length}${more} reembedded=${out.reembedded} failed=${out.failed}`);
          if (missing.length > limit && out.reembedded > 0) moreWork = true;
        } catch (e) {
          console.warn(`[vector-sync] reconcile ${rootKey} failed: ${String((e as Error)?.message ?? e)}`);
        }
      }
    } finally {
      this.vectorSyncReconciling = false;
    }
    if (moreWork) this.scheduleVectorSyncFollowup();
  }

  private scheduleVectorSyncFollowup(): void {
    if (this.vectorSyncFollowup) return;
    const env = this.vectorEnv();
    const raw = env.FD_MEMORY_VECTOR_SYNC_FOLLOWUP_MS;
    const ms = raw === undefined || raw === "" ? 10_000 : Number(raw);
    if (!Number.isFinite(ms) || ms < 0) return;
    this.vectorSyncFollowup = setTimeout(() => {
      this.vectorSyncFollowup = null;
      void this.reconcilePageVectorsOnce();
    }, ms);
    this.vectorSyncFollowup.unref?.();
  }

  private startVectorSyncLoop(): void {
    const env = this.vectorEnv();
    const warmMsRaw = env.FD_MEMORY_VECTOR_WARM_MS;
    const warmMs = warmMsRaw === undefined || warmMsRaw === "" ? 15_000 : Number(warmMsRaw);
    if (Number.isFinite(warmMs) && warmMs >= 0) {
      this.vectorWarmTimer = setTimeout(() => void this.warmVectorCaches(), warmMs);
      this.vectorWarmTimer.unref?.();
    }
    // Keep the decoded projections hot before the cache TTL expires. The warm
    // itself runs on the async PG lane, so a refresh never stalls /digest or
    // the event loop; a request that still sees an expired entry returns the
    // stale rows immediately and refreshes in the background.
    const warmIntervalRaw = env.FD_MEMORY_VECTOR_WARM_INTERVAL_MS;
    const warmIntervalMs = warmIntervalRaw === undefined || warmIntervalRaw === "" ? 240_000 : Number(warmIntervalRaw);
    if (Number.isFinite(warmIntervalMs) && warmIntervalMs >= 1_000) {
      this.vectorWarmInterval = setInterval(() => void this.warmVectorCaches(), warmIntervalMs);
      this.vectorWarmInterval.unref?.();
    }
    if (!this.vectorEmbedConfigured(env)) return;
    const intervalMs = Math.max(1_000, Number(env.FD_MEMORY_VECTOR_SYNC_INTERVAL_MS ?? 300_000) || 300_000);
    this.vectorSyncTimer = setInterval(() => void this.reconcilePageVectorsOnce(), intervalMs);
    this.vectorSyncTimer.unref?.();
    const initRaw = env.FD_MEMORY_VECTOR_SYNC_INITIAL_MS;
    const initMs = initRaw === undefined || initRaw === "" ? 20_000 : Number(initRaw);
    if (Number.isFinite(initMs) && initMs >= 0) {
      this.vectorSyncInitTimer = setTimeout(() => void this.reconcilePageVectorsOnce(), initMs);
      this.vectorSyncInitTimer.unref?.();
    }
  }

  private auth(req: IncomingMessage): Scope | null {
    const h = String(req.headers.authorization ?? "");
    const m = h.match(/^Bearer\s+(.+)$/i);
    if (!m) return null;
    return this.tokens.verify(m[1].trim());
  }

  // Owner oversight resolution (add-agent-memory-foundation): a person token
  // naming a d/ rootKey reads through ONLY when the root_owner table binds
  // that root to them. Binding is a table, never a naming convention; a
  // non-matching rootKey is the same 403 as any other refusal so existence is
  // never leaked. Every resolved oversight read is audited by the caller.
  private oversightResolve(scope: Scope, rootKeyParam: string | null): { root: StoreRoot; rootKey: string } | { error: "rootKey_is_platform_seam_only" | "forbidden" } {
    if (!rootKeyParam) return { error: "rootKey_is_platform_seam_only" };
    if (scope.kind !== "person" || !scope.namespace.startsWith("u/")) return { error: "forbidden" };
    const owner = this.tokens.rootOwnerOf(rootKeyParam);
    if (!owner || owner !== scope.namespace.slice(2).split("/")[0]) return { error: "forbidden" };
    return { root: this.rootForKey(rootKeyParam), rootKey: rootKeyParam };
  }

  // Structured read-filter params (add-agent-memory-foundation): repeated
  // `meta=key:value` pairs (value parsed as JSON when it parses, else string;
  // array values take contains semantics), plus since/until/layer — the same
  // vocabulary /memory already speaks. Empty params → no filter (byte-equal
  // legacy behavior).
  private filterParamsOf(url: URL): { filter?: PageFilter; error?: string } {
    const metas = url.searchParams.getAll("meta");
    const since = url.searchParams.get("since") ?? undefined;
    const until = url.searchParams.get("until") ?? undefined;
    const layer = url.searchParams.get("layer") ?? undefined;
    if (!metas.length && !since && !until && !layer) return {};
    const metadata: Record<string, unknown> = {};
    for (const raw of metas) {
      const i = raw.indexOf(":");
      if (i <= 0) return { error: "invalid_meta_param" };
      const key = raw.slice(0, i).trim();
      const rawVal = raw.slice(i + 1);
      let val: unknown = rawVal;
      try { val = JSON.parse(rawVal); } catch { /* plain string value */ }
      if (typeof val === "string" && val === "") return { error: "invalid_meta_param" };
      metadata[key] = val;
    }
    const meta = normalizeMetadata(Object.keys(metadata).length ? metadata : undefined);
    if (meta === null) return { error: "invalid_meta_param" };
    const filter: PageFilter = {};
    if (meta && Object.keys(meta).length > 0) filter.metadata = meta;
    if (since) filter.since = since;
    if (until) filter.until = until;
    if (layer) {
      if (!["L0", "L1", "L2"].includes(layer)) return { error: "invalid_layer" };
      filter.types = layer === "L2" ? ["fact", "experience", "reference"] : layer === "L1" ? ["note", "handoff"] : [];
    }
    return Object.keys(filter).length ? { filter } : {};
  }

  private async rawBody(req: IncomingMessage): Promise<string> {
    let text = "";
    for await (const chunk of req) text += chunk;
    return text;
  }

  private async body<T>(req: IncomingMessage): Promise<T> {
    let text = "";
    for await (const chunk of req) text += chunk;
    return text ? (JSON.parse(text) as T) : ({} as T);
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://local");
    const path = url.pathname;
    // Tell the stall watchdog what we are about to do (2026-11-18). Updated
    // before any work, so if a synchronous callback blocks the loop the report
    // can name the route instead of only saying "something blocked".
    this.stallWatchdog?.note(`${req.method ?? "?"} ${path}`);

    if (path === "/healthz") {
      res.writeHead(200, { "content-type": "application/json" });
      // `stalls` is the event-loop watchdog's counter (2026-11-18). A probe
      // that times out learns nothing on its own — this tells it whether the
      // process has been blocking its loop, so "my request took 15s" can be
      // distinguished from "the process stalled 15s" without reading logs.
      // The scale fields (bounded-memory-storage-growth) make the outage's
      // numbers visible: db/fts bytes, pages by type, write p99, writer mode,
      // and provider failures. Additive — old consumers ignore them.
      const stalls = this.stallWatchdog?.stalls() ?? 0;
      const scale = this.storageScale();
      const circuit = this.distill?.circuitState?.();
      return void res.end(JSON.stringify({
        status: "ok",
        service: "fd-memory",
        stalls,
        db_bytes: scale.db_bytes,
        fts_bytes: scale.fts_bytes,
        pages_by_type: scale.pages_by_type,
        write_p99_ms: writeP99() ?? 0,
        writer_mode: String(process.env.FD_MEMORY_WRITER_MODE ?? "sync"),
        provider_fail_count: circuit?.fail_count ?? 0,
        event_loop_max_ms: this.stallWatchdog?.maxStallMs?.() ?? 0,
        event_loop_over_budget: this.stallWatchdog?.overBudget?.() ?? 0,
        plugins: {
          preset: this.pluginRuntime?.preset ?? null,
          loaded: this.pluginRuntime?.plugins.length ?? 0,
          names: this.pluginRuntime?.plugins ?? [],
        },
      }));
    }

    // Portal (add-yongyi-complete-solution): static assets carry zero data, and
    // browser navigation cannot attach a Bearer header — auth happens on the
    // data faces via the page's paste-login, so this must sit BEFORE this.auth.
    if (await handlePortal(req, res, path)) return;

    const scope = this.auth(req);
    if (!scope) {
      res.writeHead(401, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "unauthorized" }));
    }

    // Feed 令牌：默认拒绝，只放行 FEED_ALLOWED 与 /pages(GET)
    if (scope.kind === "feed") {
      const allowed = FEED_ALLOWED.has(path) || (path === "/pages" && req.method === "GET");
      if (!allowed) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "feed_read_only" }));
      }
    }

    // ── /feeds 管理面（add-memory-feed 3.x）：仅 person 令牌可访问
    if (path === "/feeds" && req.method === "GET") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const feeds = this.tokens.listFeeds(scope.namespace);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ owner_ns: scope.namespace, feeds: feeds.map(f => ({
        id: f.id,
        label: f.label,
        source_root: f.source_root,
        slice: JSON.parse(f.slice_json),
        mode: f.mode,
        created_at: f.created_at,
        disabled_at: f.disabled_at,
        expires_at: f.expires_at,
        read_count: f.read_count,
        last_used_at: f.last_used_at,
        last_reader_hint: f.last_reader_hint,
      })) }));
    }

    if (path === "/feeds" && req.method === "POST") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const body = await this.body<{ source_root: string; label: string; slice: FeedSlice; mode?: string; expires_at?: string }>(req);
      if (!body.source_root || !body.label || !body.slice) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "source_root, label, slice required" }));
      }
      // 源 root 校验
      if (!this.tokens.canUseRoot(scope.namespace, body.source_root)) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "forbidden_source_root" }));
      }
      let slice: NormalizedFeedSlice;
      try { slice = normalizeSlice(body.slice); } catch (e) { if (badSlice(res, e)) return; throw e; }
      const feed = this.tokens.createFeed(scope.namespace, body.source_root, body.label, slice, body.mode ?? "ro", body.expires_at);
      res.writeHead(201, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ feed: { id: feed.id, label: body.label, source_root: body.source_root, slice }, key: feed.token }));
    }

    if (path.startsWith("/feeds/") && req.method === "PATCH") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const feedId = path.slice("/feeds/".length);
      const body = await this.body<{ label?: string; slice?: FeedSlice }>(req);
      if (!body.label && !body.slice) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "label or slice required" }));
      }
      const patch: { label?: string; slice?: NormalizedFeedSlice } = {};
      if (body.label) patch.label = body.label;
      if (body.slice) {
        try { patch.slice = normalizeSlice(body.slice); } catch (e) { if (badSlice(res, e)) return; throw e; }
      }
      const ok = this.tokens.updateFeed(feedId, scope.namespace, patch);
      if (!ok) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "feed_not_found" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ok: true }));
    }

    if (path.startsWith("/feeds/") && req.method === "DELETE") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const feedId = path.slice("/feeds/".length);
      const ok = this.tokens.deleteFeed(feedId, scope.namespace);
      if (!ok) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "feed_not_found" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ok: true }));
    }

    if (path.startsWith("/feeds/") && path.endsWith("/rotate") && req.method === "POST") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const feedId = path.slice("/feeds/".length, -"/rotate".length);
      const rotated = this.tokens.rotateFeed(feedId, scope.namespace);
      if (!rotated) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "feed_not_found" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ feed: { id: feedId }, key: rotated.token }));
    }

    if (path.startsWith("/feeds/") && (path.endsWith("/disable") || path.endsWith("/enable")) && req.method === "POST") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const isDisable = path.endsWith("/disable");
      const feedId = path.slice("/feeds/".length, isDisable ? -"/disable".length : -"/enable".length);
      const ok = isDisable ? this.tokens.disableFeed(feedId, scope.namespace) : this.tokens.enableFeed(feedId, scope.namespace);
      if (!ok) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "feed_not_found" }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ok: true }));
    }

    if (path === "/capture" && req.method === "POST") {
      if (scope.kind === "platform") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "platform_is_minting_only" }));
      }
      // Pod tokens are mount credentials for the MCP face; the capture lane
      // stays runner (per-batch target) or self-namespace.
      if (scope.kind === "pod") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "pod_tokens_are_mcp_only" }));
      }
      const body = await this.body<{ events?: CaptureEvent[]; namespace?: string } | CaptureEvent[]>(req);
      const events = Array.isArray(body) ? body : (body.events ?? [body as CaptureEvent]);
      // Deployment/person tokens always land in their own namespace (a
      // payload namespace is ignored, never honored). Runner tokens are
      // capture-only and carry the target d/ namespace per batch.
      const ns = scope.kind === "runner" ? String((body as { namespace?: string }).namespace ?? "") : scope.namespace;
      if (scope.kind === "runner" && !ns.startsWith("d/")) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "forbidden_namespace" }));
      }
      const { rootKey, project } = namespaceParts(ns);
      const out = this.ingest.ingest(rootKey, project, events, { principal: `${scope.kind}:${scope.tokenId}`, scope: ns });
      this.distill.notifyCapture(rootKey, project, events as Array<{ event?: string }>);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify(out));
    }

    // ── /hook compat face (add-memory-federation-v1): the upstream ai-memory
    // wire protocol, verbatim from the spike — POST /hook?event&agent&cwd&
    // ingest_key with the raw hook payload as body and a person token bearer.
    // Person tokens only: this is the local-node federation lane (u/ roots).
    if (path === "/hook" && req.method === "POST") {
      if (scope.kind !== "person") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const q = new URL(req.url ?? "/", "http://local").searchParams;
      const event = String(q.get("event") ?? "");
      const agent = String(q.get("agent") ?? "unknown");
      const cwd = String(q.get("cwd") ?? "");
      const ingestKey = String(q.get("ingest_key") ?? "");
      const ALLOWED = ["session-start", "user-prompt-submit", "pre-tool-use", "post-tool-use", "stop", "session-end"];
      if (!ALLOWED.includes(event) || !ingestKey) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "invalid_hook", allowed_events: ALLOWED }));
      }
      let payload: Record<string, unknown> = {};
      try { payload = JSON.parse(await this.rawBody(req)); } catch {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "invalid_body" }));
      }
      const sessionId = String(payload.session_id ?? "");
      if (!sessionId) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "session_id_required" }));
      }
      // namespace: person root + project from cwd basename (empty → "cell")
      const project = (cwd.split("/").filter(Boolean).pop() ?? "cell") || "cell";
      const { rootKey } = namespaceParts(`${scope.namespace}/p/${project}`);
      const root = this.rootFor(scope);
      const at = new Date().toISOString();
      if (!root.db.claimHookEvent(ingestKey, sessionId, event, at)) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ stored: 0, duplicate: true }));
      }
      const ev: CaptureEvent = {
        event: event as CaptureEvent["event"],
        session_id: sessionId,
        agent,
        cwd: cwd || undefined,
        tool_name: payload.tool_name != null ? String(payload.tool_name) : undefined,
        summary: payload.prompt != null ? String(payload.prompt) : payload.summary != null ? String(payload.summary) : undefined,
        tool_input: payload.tool_input != null ? String(payload.tool_input) : undefined,
        at,
      };
      const out = this.ingest.ingest(rootKey, project, [ev], { principal: `person:${scope.tokenId}`, scope: `${scope.namespace}/p/${project}` });
      this.distill.notifyCapture(rootKey, project, [ev]);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify(out));
    }

    if (path === "/mcp" && req.method === "POST") {
      if (scope.kind === "runner" || scope.kind === "platform") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ jsonrpc: "2.0", error: { code: -32000, message: "service tokens carry no data-plane identity" } }));
      }
      return this.mcp(req, res, scope);
    }

    // ── /observe (add-yongyi-complete-solution, spec yongyi-observe-lane): the
    // platform-side L0 capture lane. Closed-set turn events land as observation
    // pages in the CALLER'S namespace — person → its u/ root's default
    // project; deployment → its own member partition; pod → the pack's shared
    // partition (既有 own/shared 规则). A person token MAY steer the landing
    // with an optional `project` field (add-observe-project-field): a root-
    // internal NAME only, resolved inside the caller's own root — deployment/
    // pod tokens ignore the field outright. Persistent (project,
    // idempotency_key) dedupe replays the first page (claimed on the token's
    // canonical partition, so a key stays root-global across projects);
    // per-token rate guard + 32KB body cap (truncation annotated in-page) keep
    // a noisy harness from dragging the service. No queue — validate, land,
    // answer, so capture never blocks a turn and never delays /digest, /pages
    // or /mcp.
    if (path === "/observe" && req.method === "POST") {
      if (scope.kind === "platform" || scope.kind === "runner") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "service_tokens_carry_no_data_plane_identity", code: "service_tokens_carry_no_data_plane_identity" }));
      }
      let raw: unknown;
      try { raw = JSON.parse(await this.rawBody(req)); } catch {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "invalid_body", code: "invalid_body" }));
      }
      const parsed = parseObserveEvent(raw);
      if (!parsed.ok) {
        res.writeHead(parsed.status, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: parsed.error, code: parsed.code, ...(parsed.extra ?? {}) }));
      }
      // The guard moved BELOW the parse (2026-12-31) so it can bucket per
      // harness. One person token is routinely shared by several harnesses on
      // this machine, and a per-token bucket meant one busy harness shed its
      // siblings' captures. Parsing a bounded (≤32KB) body before shedding is
      // far cheaper than the page write the guard is protecting — and a
      // malformed body no longer consumes quota at all.
      const guard = observeRateGuard(observeRateKey(scope.tokenId, parsed.event.harness));
      if (!guard.ok) {
        res.writeHead(429, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "rate_limited", code: "rate_limited", retry_after_ms: guard.retryAfterMs, limit: guard.limit, hint: "discard the event or retry after retry_after_ms — a harness turn must not wait on memory" }));
      }
      // Namespace authority (spec: 不得静默改落他处): the landing partition is
      // derived from the token family alone, never from the payload — with ONE
      // add-observe-project-field exception: a person token MAY steer its own
      // landing to a root-internal project name (parse-side sanitized to a
      // single in-root segment). Deployment/pod tokens ignore the field
      // outright; their own/shared partitioning stays namespace-derived. The
      // grant table is the last word — a token without rw on its landing
      // namespace is a named 403, and the reachable set never leaves the
      // caller's own root.
      const nsProject = namespaceParts(scope.namespace).project; // person→default, member→own, pod→shared
      const landingProject = scope.kind === "person" && parsed.event.project ? parsed.event.project : nsProject;
      const grantNs = scope.kind === "person" ? `${scope.namespace}/p/${landingProject}` : scope.namespace;
      if (!this.tokens.allows(scope.tokenId, grantNs, "rw")) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "forbidden", code: "forbidden" }));
      }
      const root = this.rootFor(scope);
      // Dedupe claims ride the token's canonical partition (nsProject), not the
      // steered landing project — an idempotency key remains root-global, and
      // the first delivery's page is what every replay gets back.
      const out = landObserveEvent(root, landingProject, parsed.event, { principal: `${scope.kind}:${scope.tokenId}`, scope: grantNs }, nsProject);
      // 蒸馏触发（2026-11-17 修断链）：/observe 是 harness hook 的唯一入口，
      // 但它此前只落库、从不通知调度器 —— 蒸馏只能靠 fallbackScan 每 10 分钟
      // 兜底，预算一紧（remaining < FALLBACK_BUDGET_RESERVE）就彻底停摆，
      // 实测停 7 小时才发现。
      //
      // 为什么要从 title 认事件而不是从 type：hook 把 stop/session-start 都归一
      // 成 type='turn_outcome'（EVENT_TYPES 的映射），类型层面分不开。但 title
      // 保留了原始事件名（`stop · finddata` / `session-start · finddata`），
      // 而 notifyCapture 要的正是「会话边界」这个语义。判 title 前缀既准确
      // 又不用改 hook 协议。
      //
      // duplicate 不触发：同一条事件重放不该再排队，否则重试会把队列灌满。
      if (!out.duplicate && /^(?:stop|session-end) ·/.test(parsed.event.title)) {
        this.distill.notifyCapture(namespaceParts(scope.namespace).rootKey, landingProject, [{ event: "stop" }]);
      }
      res.writeHead(202, { "content-type": "application/json" });
      return void res.end(JSON.stringify(out.duplicate
        ? { page: out.page, duplicate: true }
        : { page: out.page, ...(out.truncated ? { truncated: true } : {}) }));
    }

    // ── /pages (add-memory-scopes-and-cluster-sharing): the platform-seam
    // project face. Callers name a project INSIDE their own root (the wire
    // carries no namespace); authorization is the grant table, writes are
    // audited. This is the lane the cell's cluster-turn orchestration (and
    // later the distiller) uses — trusted platform seams, not model-facing.
    if (path === "/pages" && (req.method === "GET" || req.method === "POST")) {
      if (scope.kind === "runner" || scope.kind === "platform") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "service_tokens_carry_no_data_plane_identity" }));
      }
      const isDeploy = scope.kind === "deployment" || scope.kind === "pod";
      const packNs = isDeploy ? "d/" + namespaceParts(scope.namespace).rootKey.slice(2) : null;
      const nsOfProject = (project: string): string =>
        scope.kind === "person" ? `${scope.namespace}/p/${project}` : project === "shared" ? packNs! : `${packNs}/${project}`;
      const projectOf = (raw: unknown): string => String(raw ?? "").trim().replace(/[/\\]+/g, "-").slice(0, 128);
      const auditOf = (project: string) => ({ principal: `${scope.kind}:${scope.tokenId}`, scope: nsOfProject(project) });
      if (req.method === "GET") {
        // Owner oversight (add-agent-memory-foundation): person + rootKey reads
        // a bound deployment root — list/read only, audited, zero write power
        // anywhere on this face.
        const rootKeyParam = url.searchParams.get("rootKey");
        let pRoot: StoreRoot = this.rootFor(scope);
        if (rootKeyParam) {
          if (scope.kind !== "person") {
            res.writeHead(400, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "rootKey_is_platform_seam_only" }));
          }
          const ov = this.oversightResolve(scope, rootKeyParam);
          if ("error" in ov) {
            res.writeHead(ov.error === "rootKey_is_platform_seam_only" ? 400 : 403, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: ov.error === "rootKey_is_platform_seam_only" ? ov.error : "forbidden_root" }));
          }
          pRoot = ov.root;
        }
        const project = projectOf(url.searchParams.get("project"));
        if (!project) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "project_required" }));
        }
        if (!rootKeyParam && !this.tokens.allows(scope.tokenId, nsOfProject(project), "r")) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "forbidden_project", project }));
        }
        const fp = this.filterParamsOf(url);
        if (fp.error) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: fp.error }));
        }
        if (fp.filter) noteMetaFilter();
        const limit = Math.min(50, Math.max(1, Number(url.searchParams.get("limit") ?? 10)));
        const pages = pRoot.db.recentPages(limit, [project], fp.filter);
        if (rootKeyParam) {
          pRoot.db.addOversightRead(`person:${scope.tokenId}`, rootKeyParam, project, pages.length);
        }
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ project, pages }));
      }
      const body = await this.body<{ project?: string; title?: string; body?: string; metadata?: unknown }>(req);
      const project = projectOf(body.project);
      const title = String(body.title ?? "").trim();
      const pageBody = String(body.body ?? "");
      if (!project || !title || !pageBody) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "project_title_body_required" }));
      }
      // Structured metadata (add-agent-memory-foundation): optional on this
      // face; malformed shape is a named 400, never a silent drop.
      const meta = normalizeMetadata(body.metadata);
      if (meta === null) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "invalid_metadata", reason: "metadata must be an object of scalar/array-of-scalar values" }));
      }
      if (!this.tokens.allows(scope.tokenId, nsOfProject(project), "rw")) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "forbidden_project", project }));
      }
      const root = this.rootFor(scope);
      // Pages from this face are plain notes — reindex treats them like any
      // other page; the audit row names the platform-seam principal.
      const rel = writeNotePage(root, project, title, pageBody, meta && Object.keys(meta).length ? meta : undefined);
      this.auditRoot(root, auditOf(project), rel, "page_write");
      this.queuePageVectorSync(namespaceParts(scope.namespace).rootKey, root, rel);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ project, path: rel }));
    }

    // ── /digest (add-cluster-digest-injection): the platform-seam digest read
    // face — ONE server-side render per request through the same retrieval
    // (hybridCandidates) and renderer (src/digest.ts) the continuation eval
    // validated. Auth mirrors /memory: persons read their own root, platform/
    // runner reach a named root via explicit rootKey, agents refused. Embed
    // lane trouble degrades to keyword recall with a model_note — never a
    // failed request. Server-side clamps: k ≤ 8, budget ≤ 2000.
    // Feed scope (add-memory-feed): feed 令牌进入时用 intersectRequest 收窄请求，
    // 切片 projects/k/budget/filter 前置注入；响应加 feed: {id, slice_hash}。
    if (path === "/digest" && req.method === "GET") {
      // Feed 处理
      let feedSlice: NormalizedFeedSlice | null = null;
      let feedId: string | null = null;

      const rootKeyParam = url.searchParams.get("rootKey");
      // Multi-partition read (optimize-yongyi-read-surfaces 6.1): `projects`
      // (repeatable or comma-separated) asks for several partitions in ONE
      // request. A fleet turn currently issues three reads for own / shared /
      // legacy; each one re-reads the L2 candidates and decodes every vector of
      // the root. Merging is one read, one budget, and every entry says which
      // partition it came from. Absent → the single-partition shape, unchanged.
      const requestedProjects = url.searchParams.getAll("projects")
        .flatMap((v) => String(v).split(","))
        .map((p) => p.trim().replace(/[/\\]+/g, "-").slice(0, 128))
        .filter(Boolean);
      const projects = requestedProjects.length ? [...new Set(requestedProjects)] : [];
      const multi = projects.length > 0;
      let dRoot: StoreRoot;
      let oversight = false;
      let feedScope = false;
      let effectiveSlice: NormalizedFeedSlice | null = feedSlice;
      // Feed scope (add-memory-feed): feed 令牌用其 source_root 作为根，切片收窄请求
      if (scope.kind === "feed") {
        feedScope = true;
        const feed = this.tokens.getFeedByTokenId(scope.tokenId);
        if (!feed) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "feed_not_found_or_disabled" }));
        }
        // 解析 feed 记录获取 source_root
        const feedRecord = this.tokens.getFeedById(feed.id);
        if (!feedRecord) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "feed_not_found" }));
        }
        const feedSourceRoot = feedRecord.source_root;
        dRoot = this.rootForKey(feedSourceRoot);
        feedSlice = JSON.parse(feed.slice_json) as NormalizedFeedSlice;
        effectiveSlice = feedSlice;
        feedId = feed.id;
        // 使用证据 best-effort：写失败不能阻塞读
        try { this.tokens.noteRead(feed.id); } catch { /* companion */ }
      } else if (scope.kind === "platform" || scope.kind === "runner") {
        if (!rootKeyParam) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_required" }));
        }
        dRoot = this.rootForKey(rootKeyParam);
      } else if (scope.kind === "person") {
        if (rootKeyParam) {
          // Owner oversight (add-agent-memory-foundation): person + rootKey
          // reads a bound deployment root; the digest stays read-only here by
          // construction (no write face on /digest).
          const ov = this.oversightResolve(scope, rootKeyParam);
          if ("error" in ov) {
            res.writeHead(403, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "forbidden_root" }));
          }
          dRoot = ov.root;
          oversight = true;
        } else {
          dRoot = this.rootFor(scope);
        }
      } else if (scope.kind === "deployment" || scope.kind === "pod") {
        // Deployment/pod digest read (add-agent-memory-foundation follow-on,
        // add-member-knowledge-profile ladder): a member reads the digest of
        // ITS OWN partition or the pack's shared partition — grant-checked
        // like every other data face, no rootKey param (the token's namespace
        // IS the root). The project name resolves exactly like /pages: own =
        // the member's agentId, shared = the pack partition.
        if (rootKeyParam) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_is_platform_seam_only" }));
        }
        const packNs = "d/" + namespaceParts(scope.namespace).rootKey.slice(2);
        const isPod = scope.kind === "pod";
        const project = String(url.searchParams.get("project") ?? "").trim().replace(/[/\\]+/g, "-").slice(0, 128);
        const nsOfProject = (p: string): string => (p === "shared" ? packNs : `${packNs}/${p}`);
        if (!project && !multi) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "project_required" }));
        }
        // A multi read is checked partition by partition below; the single form
        // keeps its original checks (and its original error shapes).
        if (!multi) {
          if (isPod && project !== "shared") {
            res.writeHead(403, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "pod_reads_shared_only" }));
          }
          if (!this.tokens.allows(scope.tokenId, nsOfProject(project), "r")) {
            res.writeHead(403, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "forbidden_project", project }));
          }
        }
        dRoot = this.rootFor(scope);
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const project = String(url.searchParams.get("project") ?? "").trim().replace(/[/\\]+/g, "-").slice(0, 128);
      if (!project && !multi) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "project_required" }));
      }
      if (multi) {
        // Every requested partition must be granted, exactly like the single
        // form — a multi read must not widen what the token may see.
        if (scope.kind === "deployment" || scope.kind === "pod") {
          const packNs = "d/" + namespaceParts(scope.namespace).rootKey.slice(2);
          for (const p of projects) {
            if (scope.kind === "pod" && p !== "shared") {
              res.writeHead(403, { "content-type": "application/json" });
              return void res.end(JSON.stringify({ error: "pod_reads_shared_only", project: p }));
            }
            if (!this.tokens.allows(scope.tokenId, p === "shared" ? packNs : `${packNs}/${p}`, "r")) {
              res.writeHead(403, { "content-type": "application/json" });
              return void res.end(JSON.stringify({ error: "forbidden_project", project: p }));
            }
          }
        }
      }
      // The partition the single form reads, and the set the merge reads.
      const primary = project || projects[0];
      const readProjects = multi ? projects : [project];
      const recallProjects = [...new Set([...readProjects, "shared"])];
      const q = String(url.searchParams.get("q") ?? "");
      const kParam = url.searchParams.get("k");
      const budgetParam = url.searchParams.get("budget");
      let k = Math.min(8, Math.max(1, Number(kParam ?? 5) || 5));
      let budget = Math.min(2000, Math.max(64, Number(budgetParam ?? 1500) || 1500));
      let modelNote: string | undefined;
      const t0 = Date.now();

      // Feed scope: apply intersectRequest to narrow request params against slice.
      // Only params the caller actually sent take part in the widening check —
      // server defaults must not read as a caller trying to widen.
      let effectiveSliceHash: string | null = null;
      if (feedScope && effectiveSlice) {
        const requestedProjects = multi ? readProjects : [project];
        const intersect = intersectRequest(effectiveSlice, {
          projects: requestedProjects.length > 0 ? requestedProjects : undefined,
          k: kParam ? k : undefined,
          budget: budgetParam ? budget : undefined,
        });
        if (!intersect.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "request_widens_slice", widen: intersect.widen }));
        }
        // 切片是天花板：请求更宽已在上面拒绝，这里注入没被请求声明的切片值。
        if (!kParam && intersect.effective.k !== null) k = Math.min(k, intersect.effective.k);
        if (!budgetParam) budget = intersect.effective.budget;
        effectiveSliceHash = sliceHash(intersect.effective);
      }
      // Per-call embed budget (fix-digest-adaptive-embed-deadline): a fixed
      // deadline bets the same number every time, so a lane whose latency
      // drifts between 5s and 13s either wastes the full wait or degrades a
      // request that would have finished. Derive it from the recent p90 with
      // headroom, clamped to [floor, cap]. FD_MEMORY_DIGEST_EMBED_DEADLINE_MS
      // is now the CAP, not a fixed value — an 8000 deployment keeps its
      // ceiling and simply stops paying it when the lane is fast.
      const EMBED_DEADLINE_CAP_MS = Number(process.env.FD_MEMORY_DIGEST_EMBED_DEADLINE_MS ?? 3500);
      const EMBED_DEADLINE_FLOOR_MS = Math.min(
        EMBED_DEADLINE_CAP_MS,
        Number(process.env.FD_MEMORY_DIGEST_EMBED_DEADLINE_FLOOR_MS ?? 3000),
      );
      // Headroom over p90: a request at the observed 90th percentile should
      // still succeed, so the budget must sit above it, not on it.
      const EMBED_DEADLINE_HEADROOM = Number(process.env.FD_MEMORY_DIGEST_EMBED_DEADLINE_HEADROOM ?? 1.5) || 1.5;
      const embedDeadlineMs = (): number => {
        const p90 = recentEmbedP90(5);
        if (p90 == null) return EMBED_DEADLINE_CAP_MS; // too little evidence: stay generous
        // Timeouts prove "at least this long", so they push the budget UP even
        // though they never enter the p90. Without this the budget collapses
        // whenever the lane is bimodal: slow calls time out, the success-only
        // p90 looks fast, and the shrink starves exactly those calls.
        const provenTooSmall = recentEmbedTimeoutFloor();
        const target = Math.max(p90 * EMBED_DEADLINE_HEADROOM, provenTooSmall * 1.2);
        return Math.min(EMBED_DEADLINE_CAP_MS, Math.max(EMBED_DEADLINE_FLOOR_MS, Math.round(target)));
      };
      // Which failures were OUR deadline rather than the upstream's answer.
      // Sampling needs this to record the real elapsed time and a stable
      // reason label, and the note should not claim the lane is down when we
      // were merely impatient.
      class EmbedDeadlineExceeded extends Error {}
      const embed = async (texts: string[]): Promise<{ vectors: number[][]; model: string; tokens: number }> => {
        if (embedLaneCoolingDown()) {
          noteEmbedSample({ ms: 0, ok: false, reason: "cooling_down" });
          throw new Error("embed lane cooling down (recent slow streak) — keyword recall");
        }
        const allowance = embedDeadlineMs();
        let timer: NodeJS.Timeout | undefined;
        const e0 = Date.now();
        try {
          const out = await Promise.race([
            serializeEmbed((t) => sidecarEmbed(process.env, t), texts),
            new Promise<never>((_, rej) => {
              timer = setTimeout(() => rej(new EmbedDeadlineExceeded(`embed deadline ${allowance}ms exceeded`)), allowance);
            }),
          ]);
          noteEmbedOutcome(true);
          noteEmbedSample({ ms: Date.now() - e0, ok: true });
          return out;
        } catch (e) {
          // Record the REAL elapsed wait, not the budget: `Date.now() - e0` at
          // this point is what we actually waited, which is what the adaptive
          // budget needs to learn from. Timeouts get a stable label so the
          // failure_reasons breakdown separates "we gave up" from "upstream
          // answered with an error".
          const elapsed = Date.now() - e0;
          const isTimeout = e instanceof EmbedDeadlineExceeded;
          noteEmbedOutcome(false);
          noteEmbedSample({ ms: elapsed, ok: false, reason: isTimeout ? "timeout" : String((e as Error)?.message ?? e) });
          modelNote = `vector lane unavailable — keyword-only recall (${(e as Error)?.message ?? e})`;
          throw e; // hybridCandidates catches and falls back to keyword
        } finally {
          clearTimeout(timer);
        }
      };
      // One query embedding per request: the L2 vector lane and the L1 note
      // vector lane embed the same query; share the promise so a root that
      // runs both still makes a single sidecar call.
      let queryEmbed: Promise<{ vectors: number[][]; model: string; tokens: number }> | null = null;
      let embedCalled = false;
      const embedOnce = (texts: string[]): Promise<{ vectors: number[][]; model: string; tokens: number }> => {
        if (texts.length === 1 && texts[0] === q) {
          if (!queryEmbed) {
            embedCalled = true;
            queryEmbed = embed(texts);
          }
          return queryEmbed;
        }
        embedCalled = true;
        return embed(texts);
      };
      // R6 (distill-output-contract): report what the top-k hid. The injection
      // face already does this (`beyond_budget`, below); the digest face used to
      // answer "8 items" with no way to tell 8-of-8 from 8-of-200. Counted before
      // the structured filter, because the filter narrows what is RENDERED, not
      // what the recall lane matched.
      const candRes = await hybridCandidatesDetailed({ root: dRoot, project: primary, projects: recallProjects, queryFor: q, k, embed: embedOnce });
      const candidates = candRes.candidates;
      const candidatesOmitted = candRes.omitted;
      // Structured filter (add-agent-memory-foundation): ONE indexed SQL pass
      // answers "which pages match"; candidates/notes/refs keep only members
      // of that set. The retrieval lanes stay untouched — the filter narrows
      // their output before budget rendering, never a full wiki walk.
      const fp = this.filterParamsOf(url);
      if (fp.error) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: fp.error }));
      }
      if (fp.filter) noteMetaFilter();
      // Feed scope: merge slice filter (metadata, types, min_tier) with request filter
      let mergedFilter = fp.filter;
      if (feedScope && effectiveSlice) {
        const sliceFilter = sliceToFilter(effectiveSlice);
        if (sliceFilter) {
          mergedFilter = {
            ...fp.filter,
            metadata: { ...(sliceFilter.filter ?? {}), ...(fp.filter?.metadata ?? {}) },
            types: sliceFilter.types,
            min_tier: sliceFilter.min_tier,
          };
        }
      }
      const filterProjects = recallProjects;
      const allowedPaths = mergedFilter ? dRoot.db.filteredPagePaths(filterProjects, mergedFilter) : null;
      // Candidate id → wiki path. The kind→directory map must cover EVERY kind
      // hybridCandidates can return (digest.ts declares `kind: fact |
      // experience | note | observation`), not just the two L2 ones: notes live
      // under `notes/`, and mapping them to `experiences/` made every note miss
      // the allowed-paths set, so a `meta=` filter silently emptied the digest
      // of notes that DID match. Found 2026-11-18 via the meta-filter test,
      // which had been red since the filter landed.
      const kindDir = (kind: string) => (kind === "fact" ? "facts" : kind === "note" ? "notes" : kind === "observation" ? "observations" : kind === "handoff" ? "handoffs" : kind === "reference" ? "references" : "experiences");
      // Each candidate resolves its OWN partition. A multi read has no single
      // request-level `project`, so keying paths off it matched only shared
      // paths: own-partition entries lost their annotations and, with `meta=`,
      // were dropped from the digest entirely.
      const relOf = (c: { id: string; kind: string; project?: string }) => `${c.project ?? primary}/${kindDir(c.kind)}/${c.id}.md`;
      const filteredCandidates = allowedPaths
        ? candidates.filter((c) => allowedPaths.has(relOf(c)))
        : candidates;
      // Enrich candidates with confidence/updated_at from the page index +
      // frontmatter (render annotations must not depend on the caller).
      // The map covers every partition this digest reads. `recallProjects`
      // already is that set (single: [project, "shared"]; multi: the requested
      // set plus shared), deduped and never containing an empty root.
      const metaRoots = recallProjects;
      const pageMeta = new Map(dRoot.db.recentPages(1000, metaRoots).map((p) => [p.path, p.updated_at]));
      const items: DigestItem[] = filteredCandidates.map((c) => {
        let updated_at: string | null = null;
        let confidence: number | null = null;
        const rel = relOf(c);
        if (pageMeta.has(rel)) {
          updated_at = pageMeta.get(rel)!;
          const page = dRoot.readPageByRel(rel);
          const conf = page?.frontmatter?.confidence;
          confidence = conf != null ? Number(conf) : null;
        }
        return {
          id: c.id, layer: "L2", kind: c.kind, title: c.task,
          ...(multi ? { source: c.project ?? primary } : {}),
          // page bodies carry "## Task/## Solution" section headers — strip
          // for the excerpt (producer-side hygiene, same as the eval)
          // L2 gist (2026-10-26 benchmark): 400-char excerpts made ~350-token
          // lines — three retrieval hits consumed most of the budget and
          // crowded notes out. Titles+short gist carry the signal (the titles
          // arm won on titles alone); 150 keeps ~8-10 lines per block.
          excerpt: String(c.solution ?? "").replace(/^#{1,3} [^\n]*$/gm, "").replace(/[ \t]+/g, " ").trim().slice(0, 150),
          confidence, updated_at,
        };
      });
      // Recent notes ride as L1 items AFTER the L2 candidates (add-digest-
      // note-recall): the cluster-turn write-back is a note, and without this
      // rung every turn's digest had no reader of the previous turn's
      // write-back — the loop was open (production counter-evidence §15.31
      // 补记三: turn 2 got a byte-identical empty digest with turn 1's note on
      // disk). Renderer budget discipline carries the ordering: handoffs
      // section first, then array order (L2 before notes), tail truncated.
      // L1 recall depth (benchmark+eval finding, 2026-10-26): the only
      // benchmark miss and the wx titles-beats-digest eval gap both traced to
      // rank-4/5 notes — their TITLES alone carry the signal. Segment widens
      // to 5 with gist-sized lines (title + ~100-char excerpt).
      const NOTES_LIMIT = 5;
      // Query-relevant notes ride FIRST (the "remember it, find it" lane that
      // doesn't wait for distillation latency), then recency fills the rest.
      // Empty/no-match query → pure recency, byte-identical to before.
      const ftsMatched = q.trim() ? readProjects.flatMap((p) => dRoot.db.queryNotes(p, q, 3)) : [];
      const matchedPaths = new Set(ftsMatched.map((p) => p.path));
      // L1 semantic note recall: page_vectors backfilled for notes by
      // /admin/reembed (or `yongyi reembed`) feed the same embedding lane.
      // FTS matches stay first; vector-only matches append. Additive only —
      // failure keeps keyword + recency recall intact.
      let semanticMatched: Array<{ path: string; title: string; body: string; updated_at: string }> = [];
      if (q.trim() && dRoot.db.hasPageVectorsForPageDirs(["notes"], readProjects)) {
        try {
          const vec = await vectorSeedCandidates(dRoot, q, { embed: embedOnce, maxSeeds: 8, projects: readProjects, dirs: ["notes"] });
          semanticMatched = vec.rows.map((r) => ({
            path: String(r.path), title: String(r.title), body: String(r.body), updated_at: String(r.updated_at),
          }));
        } catch (e) {
          console.warn(`[digest] note vector recall failed: ${(e as Error)?.message ?? e}`);
        }
      }
      const matched = [...ftsMatched];
      for (const sm of semanticMatched) {
        if (matchedPaths.has(sm.path)) continue;
        matchedPaths.add(sm.path);
        matched.push({ ...sm, score: 0 });
      }
      // Reference lane (add-unified-memory-and-outputs): thin index entries
      // for library/output artifacts render as citation-by-name lines (「见
      // 资料库《title》— summary」) — never the body. Caps mirror the notes
      // segment; canonical rides first under budget pressure (renderer keeps
      // array order).
      const k_refs = Math.min(3, Math.max(1, Math.floor(k / 2)));
      const refs = readProjects.flatMap((p) => (q.trim() ? dRoot.db.queryReferences(p, q, k_refs) : dRoot.db.queryReferences(p, "", k_refs)))
        .filter((p) => !allowedPaths || allowedPaths.has(p.path));
      const refItems: DigestItem[] = refs.map((p) => ({
        id: p.path, layer: "L2" as const, kind: "reference",
        ...(multi ? { source: String(p.path).split("/")[0] } : {}),
        title: `见资料库《${p.title}》`,
        excerpt: String(p.body ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
        confidence: null, updated_at: p.updated_at,
      }));
      // Observe pages (add-yongyi-complete-solution): L0 observation pages ride
      // the same capped L1 lane by recency — for roots with none, the merge is
      // the recentNotes order unchanged (byte-identical digests, budget
      // discipline intact: still ≤ NOTES_LIMIT items through the same renderer).
      //
      // Working-memory filter (2026-11-15): the fleet turn seam writes one
      // `metadata.kind: turn` note PER TURN plus a `health` note per state flip
      // (paas `server.js:1553/1555`, "add-zhiyu-team-memory 刀A"). Those are
      // bookkeeping, and they are NEWEST by construction, so they owned this
      // lane outright — measured on cell 1da519d4c1c0bf89 (投研晨会集群 wiki):
      // 首席 13/13 notes are turn pages and its entire 5-slot lane rendered
      // 「回合成功」; 行业 19/21 (90%), 宏观 13/15 (87%), 常务 61/102 (60%).
      // The lane exists to feed back what an AGENT wrote (add-digest-note-recall)
      // — platform bookkeeping spending it is the bug. Filtered at render time
      // because `pages` carries no metadata column; the recency read widens so
      // the five slots still fill, and only examined candidates are read.
      // Rollback lever: FD_MEMORY_DIGEST_KEEP_TURN_PAGES=1 restores the old
      // ordering byte-for-byte (no widening, no filtering).
      const KEEP_TURN_PAGES = String(process.env.FD_MEMORY_DIGEST_KEEP_TURN_PAGES ?? "") === "1";
      const isWorkingMemoryPage = (rel: string): boolean => {
        const fm = dRoot.readPageByRel(rel)?.frontmatter as Record<string, unknown> | undefined;
        const meta = fm?.metadata;
        if (!meta || typeof meta !== "object" || Array.isArray(meta)) return false;
        const kind = String((meta as Record<string, unknown>).kind ?? "");
        return kind === "turn" || kind === "health";
      };
      const recencyLimit = KEEP_TURN_PAGES ? NOTES_LIMIT : NOTES_LIMIT * 3;
      const obsPages = readProjects.flatMap((p) => dRoot.db.recentObservationPages(p, NOTES_LIMIT));
      const recency = [...readProjects.flatMap((p) => dRoot.db.recentNotes(p, recencyLimit)), ...obsPages]
        .sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1));
      const noteCandidates = [
        ...matched,
        ...recency.filter((p) => (!matchedPaths.has(p.path)) && (!allowedPaths || allowedPaths.has(p.path))),
      ];
      const merged: typeof noteCandidates = [];
      for (const c of noteCandidates) {
        if (merged.length >= NOTES_LIMIT) break;
        if (!KEEP_TURN_PAGES && isWorkingMemoryPage(c.path)) continue;
        merged.push(c);
      }
      const noteItems: DigestItem[] = merged.map((p) => {
        const page = dRoot.readPageByRel(p.path);
        // Source badge (D5): pages whose metadata carries `harness` render a
        // （来自 x） marker — observe writes it as a first-class field. Pages
        // without harness keep the pre-existing line bytes exactly.
        const fm = page?.frontmatter as Record<string, unknown> | undefined;
        const isObs = fm?.type === "observation";
        const meta = fm?.metadata;
        const harness = meta && typeof meta === "object" && !Array.isArray(meta)
          ? String((meta as Record<string, unknown>).harness ?? "")
          : "";
        return {
          id: p.path, layer: (isObs ? "L0" : "L1") as "L0" | "L1", kind: isObs ? "observation" : "note", title: p.title,
          ...(multi ? { source: String(p.path).split("/")[0] } : {}),
          excerpt: String(page?.body ?? "").replace(/^#{1,3} [^\n]*$/gm, "").replace(/[ \t]+/g, " ").trim().slice(0, 100),
          confidence: null, updated_at: p.updated_at,
          ...(harness ? { harness } : {}),
        };
      });
      // Handoffs cap (add-chat-memory-injection drill, 2026-10-25): the
      // renderer spends budget handoffs-first, so an owner root with a pile
      // of open handoffs (e.g. a day of fleet drills) starved the L1 notes
      // segment to zero — the chat lane's core recall — while cluster roots
      // never noticed (they carry 0-2 handoffs). Cap the sample at 3; the
      // renderer's ordering is untouched.
      // Recency gate (run12 micro-A/B, 2026-10-26): "待认领" means actionable
      // NOW. Week-old open handoffs (drifted state — the round that created
      // them already moved on) led every digest turn and pulled the agent into
      // claiming stale work over the current task. Created within the max-age
      // window only; older ones stay queryable via /pages and the MCP face.
      const HANDOFF_MAX_AGE_MS = Number(process.env.FD_MEMORY_DIGEST_HANDOFF_MAX_AGE_H ?? 48) * 3600_000;
      const freshEnough = (iso: string) => Date.now() - Date.parse(iso) < HANDOFF_MAX_AGE_MS;
      const handoffs = dRoot.db.openHandoffs(readProjects).filter((h) => freshEnough(h.created_at)).slice(0, 3).map((h) => ({ id: h.id, summary: h.summary, to_agent: h.to_agent, created_at: h.created_at }));
      const allItems = [...refItems, ...items, ...noteItems];
      const digest = renderDigest({ items: allItems, handoffs, budgetTokens: budget, now: new Date().toISOString(), ...(multi ? { labelSources: true } : {}) });
      // Oversight audit (add-agent-memory-foundation): one row per supervised
      // digest read — who, when, root, partitions, how many entries rendered.
      if (oversight) {
        try { dRoot.db.addOversightRead(`person:${scope.tokenId}`, rootKeyParam!, readProjects.join(","), allItems.length); } catch { /* companion record only */ }
      }
      const rendered = (digest.match(/〔L/g) ?? []).length;
      const renderedNotes = (digest.match(/〔L1·/g) ?? []).length;
      // served-rung line (add-u-root-distillation D4): hit-rate is observable
      // from the logs — vector vs keyword, load, ms. rootKey stays server-side.
      // A blank query is its own rung (2026-10-29): there is no vector to
      // compute, so keyword recall is the correct answer rather than a
      // degradation — counting it as "keyword" would make an idle/empty call
      // look like a vector-lane incident in the very metric operators gate on.
      const logRoot = scope.kind === "platform" || scope.kind === "runner" ? rootKeyParam : namespaceParts(scope.namespace).rootKey;
      const rung = !q.trim() ? "empty" : modelNote ? "keyword" : embedCalled ? "vector" : "keyword";
      noteDigestRung(rung);
      console.log(`[digest] ${logRoot}:${readProjects.join("+")} rung=${rung} items=${rendered - renderedNotes} notes=${renderedNotes} note_vec=${semanticMatched.length} ms=${Date.now() - t0}${modelNote ? ` note="${modelNote.slice(0, 120)}"` : ""}`);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({
        project: primary,
        digest,
        items: items.length,
        notes: renderedNotes,
        truncated: rendered < allItems.length,
        // R6 (distill-output-contract): the recall lane's own remainder, distinct
        // from `truncated` (items the TOKEN BUDGET dropped). Both can be > 0 at
        // once; conflating them would blame the budget for a recall-lane slice.
        ...(candidatesOmitted > 0
          ? {
              candidates_omitted: candidatesOmitted,
              candidates_note: `另有 ${candidatesOmitted} 条候选未进入本次召回（本次取最相关 ${candidates.length} 条）。用 memory_query 按词检索，或提高 k。`,
            }
          : {}),
        ...(modelNote ? { model_note: modelNote } : {}),
        ...(multi ? { projects: readProjects, sources: readProjects } : {}),
        ...(feedScope && feedId ? { feed: { id: feedId, slice_hash: effectiveSliceHash } } : {}),
      }));
    }

    if (path === "/pages/write" && req.method === "POST") {
      const rootKeyParam = url.searchParams.get("rootKey");
      let wRoot: StoreRoot;
      let wRootKey: string;
      let principal: string;
      if (scope.kind === "platform" || scope.kind === "runner") {
        if (!rootKeyParam) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "rootKey_required" })); }
        wRoot = this.rootForKey(rootKeyParam);
        wRootKey = rootKeyParam;
        principal = `${scope.kind}:${scope.tokenId}`;
      } else if (scope.kind === "person") {
        if (rootKeyParam) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "rootKey_is_platform_seam_only" })); }
        wRoot = this.rootFor(scope);
        wRootKey = namespaceParts(scope.namespace).rootKey;
        principal = `person:${scope.tokenId}`;
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const body = await this.body<{ project?: unknown; type?: unknown; title?: unknown; body?: unknown; tags?: unknown; tier?: unknown; source_ref?: unknown; origin?: unknown; slug?: unknown; verification?: unknown }>(req);
      const project = String(body.project ?? "default");
      const type = String(body.type ?? "note");
      const dir = type === "reference" ? "references" : type === "note" ? "notes" : null;
      // 与 MCP 面同一口径（2026-11-15）：拒收要自带可行值，否则调用方只能猜下一个值。
      // 码本身不变（`unknown_page_type`）——按码分诊的调用方与既有测试都不受影响。
      if (!dir) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          error: "unknown_page_type",
          type,
          allowed: ["note", "reference"],
          hint: "type is a filing lane, not a category: use 'note' (default) or 'reference' (with source_ref); put your own taxonomy in metadata.",
        }));
      }
      const title = String(body.title ?? "").trim();
      if (!title) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "title_required" })); }
      const extra: Record<string, unknown> = {};
      if (type === "reference") {
        const sourceRef = String(body.source_ref ?? "").trim();
        if (!sourceRef) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "reference_requires_source_ref" })); }
        extra.source_ref = sourceRef;
      }
      if (Array.isArray(body.tags)) extra.tags = body.tags.map(String).slice(0, 5);
      const tier = String(body.tier ?? "draft");
      if (["draft", "stable", "canonical"].includes(tier)) extra.tier = tier;
      if (body.origin) extra.origin = String(body.origin);
      // Opt-in domain verification gate (memory-domain-verifiers-write-path):
      // a caller that supplies `verification` gets a deterministic verdict
      // before the page is written. Enforce (default) rejects fail/conflict/deny
      // with 422; record keeps the page with the verdict attached. Absent
      // `verification` leaves the write byte-identical to the old behaviour.
      let gateRecord: DomainWriteGateRecord | undefined;
      if (body.verification !== undefined) {
        const gate = evaluateDomainWriteGate(body.verification);
        if (!gate.ok) {
          res.writeHead(domainWriteGateHttpStatus(gate.error.code), { "content-type": "application/json" });
          return void res.end(JSON.stringify({
            error: gate.error.code,
            message: gate.error.message,
            ...(gate.error.record ? { domain_verification: gate.error.record } : {}),
          }));
        }
        gateRecord = gate.record;
        extra.domain_verification = gate.record;
      }
      const slug = String(body.slug ?? randomUUID().slice(0, 8));
      const rel = `${project}/${dir}/${slug}.md`;
      const relOut = wRoot.writePage(project, dir, slug, newPage(type, title, String(body.body ?? ""), extra), { principal, scope: `${project}/${rel}` });
      this.queuePageVectorSync(wRootKey, wRoot, relOut);
      res.writeHead(201, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ path: relOut, created: true, ...(gateRecord ? { domain_verification: gateRecord } : {}) }));
    }

    // ── /pages/mutate (add-unified-memory-and-outputs): the single-writer
    // gesture face for tier/tags. Write master lives here (gesture UIs and
    // capture handlers never touch the index directly); every mutation lands
    // frontmatter + index + audit + a correction note the tagging lane reads.
    if (path === "/pages/mutate" && req.method === "POST") {
      const rootKeyParam = url.searchParams.get("rootKey");
      let mRoot: StoreRoot;
      let principal: string;
      if (scope.kind === "platform" || scope.kind === "runner") {
        if (!rootKeyParam) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "rootKey_required" })); }
        mRoot = this.rootForKey(rootKeyParam);
        principal = `${scope.kind}:${scope.tokenId}`;
      } else if (scope.kind === "person") {
        if (rootKeyParam) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "rootKey_is_platform_seam_only" })); }
        mRoot = this.rootFor(scope);
        principal = `person:${scope.tokenId}`;
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const body = await this.body<{ path?: unknown; op?: unknown; origin?: unknown; tier?: unknown; tags?: unknown }>(req);
      const rel = String(body.path ?? "");
      const op = String(body.op ?? "");
      const origin = String(body.origin ?? "human");
      if (!["set_tier", "set_tags"].includes(op)) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "unknown_op", allowed: ["set_tier", "set_tags"] })); }
      const page = mRoot.readPageByRel(rel);
      if (!page) { res.writeHead(404, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "not_found" })); }
      const seg = rel.split("/")[0];
      const project = seg === "shared" ? "shared" : seg;
      const changes: string[] = [];
      const fm: Record<string, unknown> = { ...page.frontmatter };
      if (op === "set_tier") {
        const tier = String(body.tier ?? "");
        if (!["draft", "stable", "canonical"].includes(tier)) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "invalid_tier" })); }
        if (String(page.frontmatter.tier ?? "draft") !== tier) { changes.push(`tier: ${String(page.frontmatter.tier ?? "draft")} → ${tier}`); fm.tier = tier; fm.tier_origin = origin; }
      }
      if (op === "set_tags") {
        if (!Array.isArray(body.tags)) { res.writeHead(400, { "content-type": "application/json" }); return void res.end(JSON.stringify({ error: "tags_must_be_array" })); }
        const next = body.tags.map(String).slice(0, 5);
        const prev = Array.isArray(page.frontmatter.tags) ? (page.frontmatter.tags as unknown[]).map(String) : [];
        if (JSON.stringify(prev) !== JSON.stringify(next)) { changes.push(`tags: [${prev.join(", ")}] → [${next.join(", ")}]`); fm.tags = next; fm.tags_origin = origin; }
      }
      if (changes.length === 0) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ path: rel, changed: false }));
      }
      const newPg = { frontmatter: fm, body: page.body };
      mRoot.writePage(project, rel.split("/")[1], rel.split("/").pop()!.replace(/\.md$/, ""), newPg as never, { principal, scope: `${project}/${rel}` });
      // Correction note — the tagging lane's vocabulary feed (title prefix is
      // the machine marker; never a user's own note).
      const correctionRel = mRoot.writePage(project, "notes", randomUUID().slice(0, 8), newPage("note", `修正：${rel}`, changes.join("\n"), { origin, correction_of: rel }), { principal, scope: `${project}/${rel}` });
      if (scope.kind === "platform" || scope.kind === "runner") this.queuePageVectorSync(rootKeyParam!, mRoot, correctionRel);
      else this.queuePageVectorSync(namespaceParts(scope.namespace).rootKey, mRoot, correctionRel);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ path: rel, changed: true, changes }));
    }

    // ── /memory + /forget (add-memory-distiller, memory-visibility): the
    // owner's read face. Person tokens only — agents keep their MCP face and
    // gain no owner-level enumeration. forget is a logical delete: the page
    // leaves every derived read face, its markdown truth and audit row stay.
    // Feed scope (add-memory-feed): feed 令牌进入时用 intersectRequest 收窄请求，
    // 切片 projects/k/budget/filter 前置注入；响应加 feed: {id, slice_hash}。
    if (path === "/memory" && req.method === "GET") {
      // Platform-seam variant (add-facade-memory-read-lane): platform/runner
      // tokens reach a named root via explicit rootKey (same trust tier as
      // /admin/report — the deployer mapping is the CALLER's job); agents are
      // refused outright; persons always resolve their own root.
      // Feed tokens use their source_root and slice.
      const rootKeyParam = url.searchParams.get("rootKey");
      let memRoot: StoreRoot;
      let auditScopeBase: string;
      let feedSlice: NormalizedFeedSlice | null = null;
      let feedId: string | null = null;
      let feedScope = false;
      let effectiveSliceHash: string | null = null;

      if (scope.kind === "feed") {
        feedScope = true;
        const feed = this.tokens.getFeedByTokenId(scope.tokenId);
        if (!feed) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "feed_not_found_or_disabled" }));
        }
        feedSlice = JSON.parse(feed.slice_json) as NormalizedFeedSlice;
        feedId = feed.id;
        const feedRecord = this.tokens.getFeedById(feed.id);
        if (!feedRecord) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "feed_not_found" }));
        }
        const feedSourceRoot = feedRecord.source_root;
        memRoot = this.rootForKey(feedSourceRoot);
        auditScopeBase = feedSourceRoot;
        // 使用证据 best-effort：写失败不能阻塞读
        try { this.tokens.noteRead(feed.id); } catch { /* companion */ }
        // Apply intersectRequest for request params. Only what the caller sent
        // participates; server defaults are not a widening attempt.
        const projectFilter = url.searchParams.get("scope");
        const layerParam = url.searchParams.get("layer");
        const limitParam = url.searchParams.get("limit");
        const intersect = intersectRequest(feedSlice, {
          projects: projectFilter ? [projectFilter] : undefined,
          layers: layerParam === "L1" || layerParam === "L2" ? [layerParam] : undefined,
          k: limitParam ? Math.max(1, Number(limitParam) || 1) : undefined,
        });
        if (!intersect.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "request_widens_slice", widen: intersect.widen }));
        }
        effectiveSliceHash = sliceHash(intersect.effective);
      } else if (scope.kind === "platform" || scope.kind === "runner") {
        if (!rootKeyParam) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_required" }));
        }
        memRoot = this.rootForKey(rootKeyParam);
        auditScopeBase = rootKeyParam;
      } else if (scope.kind === "person") {
        if (rootKeyParam) {
          // Owner oversight (add-agent-memory-foundation): person + rootKey
          // lists a bound deployment root. Read-only face (it always was);
          // every supervised listing is audited below.
          const ov = this.oversightResolve(scope, rootKeyParam);
          if ("error" in ov) {
            res.writeHead(403, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "forbidden_root" }));
          }
          memRoot = ov.root;
          auditScopeBase = rootKeyParam;
        } else {
          memRoot = this.rootFor(scope);
          auditScopeBase = memRoot.rootDir.split("/").pop()!;
        }
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const root = memRoot;
      const projectFilter = url.searchParams.get("scope");
      const layer = url.searchParams.get("layer"); // L0 | L1 | L2
      const since = url.searchParams.get("since");
      const until = url.searchParams.get("until");
      const limit = (() => {
        const base = Math.min(200, Math.max(1, Number(url.searchParams.get("limit") ?? 50)));
        // 切片 k 是 /memory 列表条数的天花板
        const sliceK = feedScope && feedSlice ? sliceToFilter(feedSlice).k : undefined;
        return sliceK ? Math.min(base, sliceK) : base;
      })();
      const offset = Math.max(0, Number(url.searchParams.get("offset") ?? 0));
      const projects = projectFilter
        ? [projectFilter]
        : (feedScope && feedSlice && feedSlice.projects.length > 0 ? feedSlice.projects : null);
      // Feed slice filter (layers→types / min_tier / metadata) pushed into SQL,
      // so a feed never sees pages outside its declared slice.
      const feedFilter = feedScope && feedSlice ? sliceToFilter(feedSlice) : null;
      const feedAllowedPaths = feedFilter ? root.db.filteredPagePaths(projects, feedFilter) : null;
      // Unified-memory variant: tier/tag filters (composable with scope/layer/
      // time); a reference page reports L2 like facts/experiences; every item
      // carries tier/tags/source_ref (absent values degrade to empty, never
      // breaking older rows whose columns read as empty/NULL).
      const tierFilter = url.searchParams.get("tier");
      const tagsWanted = (url.searchParams.getAll("tag") ?? []).flatMap((v) => String(v).split(",")).map((t) => t.trim()).filter(Boolean);
      const layerOf = (type: string) => (type === "observation" ? "L0" : type === "fact" || type === "experience" || type === "reference" ? "L2" : "L1");
      const inWindow = (ts: string) => (!since || ts >= since) && (!until || ts <= until);
      const matchTag = (raw: string | null) => {
        if (!tagsWanted.length) return true;
        let arr: string[] = [];
        try { arr = JSON.parse(raw || "[]") as string[]; } catch { /* malformed */ }
        return tagsWanted.some((t) => arr.includes(t));
      };
      const pages = root.db
        .recentPages(500, projects)
        .filter((p) => (!layer || layerOf(p.type) === layer) && inWindow(p.updated_at) && (!tierFilter || p.tier === tierFilter) && matchTag(p.tags) && (!feedAllowedPaths || feedAllowedPaths.has(p.path)))
        .map((p) => ({
          path: p.path, title: p.title, project: p.project, layer: layerOf(p.type),
          sources: JSON.parse(p.sources || "[]"), tags: JSON.parse(p.tags || "[]"), tier: p.tier || "draft",
          source_ref: p.source_ref ?? null, type: p.type, ts: p.updated_at,
        }));
      // 切片的层词表只有 L1/L2，观测是 L0：feed 面永远看不到观测流。
      const obs = feedScope ? [] : root.db
        .recentObservations(500, projects)
        .filter((o) => (!layer || layer === "L0") && inWindow(o.created_at))
        .map((o) => ({ path: `${o.project}/${o.session_id}/${o.event}`, title: `${o.event}${o.tool ? " " + o.tool : ""}`, project: o.project, layer: "L0", sources: [], ts: o.created_at }));
      const items = [...pages, ...obs].sort((a, b) => (a.ts < b.ts ? 1 : -1)).slice(offset, offset + limit);
      // Oversight audit: person + rootKey listings are supervised reads —
      // one row each, companion-record discipline (never fails the read).
      if (scope.kind === "person" && rootKeyParam) {
        try { memRoot.db.addOversightRead(`person:${scope.tokenId}`, rootKeyParam, projectFilter ?? "(all)", items.length); } catch { /* companion */ }
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({
        items, offset, limit,
        ...(feedScope && feedId ? { feed: { id: feedId, slice_hash: effectiveSliceHash } } : {}),
      }));
    }

    // ── /memory/index (cross-harness memory index, 2026-11-16): a bounded
    // list of DISTILLED conclusions gathered from every AI harness's own
    // memory files (ZCode `memories/**/memory/*.md`, Claude Code
    // `projects/*/memory/*.md`). Each entry is one description — the topic
    // file's body stays at its source path, never copied here.
    //
    // Why this exists: session-start injection must be small and must say
    // something worth reading. The digest face was pulling in L0 tool chatter
    // (`tool_call Bash: kubectl …`); these pages come from files an agent
    // already distilled, so a line IS the lesson.
    //
    // Ordering: feedback/user first (discipline and preference — the two
    // classes worth paying for on every turn), then the rest, newest source
    // first within each group. `limit` is clamped hard because this rides the
    // system prompt of every session.
    if (path === "/memory/index" && req.method === "GET") {
      // Wall-clock for the whole read face (slim-injection-query-and-expose-latency).
      // Recorded on EVERY exit path via the helper below, so a cached hit, a
      // timeout-slow call and a full recompute all land in the same series.
      const injStartedAt = process.hrtime.bigint();
      const injDone = () => noteInjectionLatency(Number(process.hrtime.bigint() - injStartedAt) / 1e6);
      let iRoot: StoreRoot;
      if (scope.kind === "person") {
        iRoot = this.rootFor(scope);
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const projRaw = url.searchParams.get("project");
      const iProject = String(projRaw ?? "default").replace(/[/\\]+/g, "-").slice(0, 128) || "default";
      const want = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 100) || 100));

      // 两类条目进注入，而过去只有第一类（2026-11-16 修）：
      //   · memory-index —— 各 harness 自己 memory 文件的 description，是「别人
      //     已经提炼过的结论」；
      //   · note / fact —— 本服务 eval 分支**自己蒸馏出来的**结论。它们此前
      //     永远进不了注入：distill 在跑、页也在写，但 memory-index 只由
      //     sync.ts 扫描 harness 文件产生，两条链路不互通。结果是「记忆越
      //     蒸馏越深，会话越看不见」，恰恰反了 —— 蒸馏产物是最该被复用的那层。
      // note 的 title 本身就是一句话结论（例：「规则按行业过滤只认出银行：
      // insurance/securities 共 12 条规则永不命中」），body 才是展开，所以
      // description 取 title。
      //
      // Cache probe (2026-11-20): see indexCache. Bounded to 200 entries
      // because the key includes `limit` and a pathological caller could
      // otherwise grow this without end; the realistic key count is a handful.
      //
      // The declared key joins the key (2026-11-22) because the answer now
      // carries it. Skipping this would pin the FIRST answer: declare a key on
      // a root that had none and every session keeps reading the cached
      // no-declaration body until some page happens to be written — a stale
      // answer that looks like the declaration was ignored.
      const declaredKeyNow = iRoot.db.declaredDomainKey(iProject);
      const cacheKey = `${iRoot.rootDir}\u0000${iProject}\u0000${want}\u0000${declaredKeyNow ?? ""}`;
      const cached = this.indexCache.get(cacheKey);
      if (cached) {
        const ver = iRoot.db.writeVersion();
        if (ver === cached.version) {
          res.writeHead(200, { "content-type": "application/json" });
          injDone();
          return void res.end(cached.body);
        }
      }
      // Two queries, not one (2026-11-21). The single query read `body` for
      // every candidate, but injection renders `body` ONLY for memory-index —
      // note/fact render their title. Measured: 9,237 notes carry 5 MB of body
      // that was read and immediately discarded. Dropping it took the same
      // query from 76 ms to 20 ms, because the cost here is page IO, not CPU.
      //
      // The two result sets are CONCATENATED before any post-processing so the
      // dedup / ordering / quota / domain-folding steps below cannot tell which
      // query a row came from — computing them per-group would break dedup at
      // the group boundary and double-count quota.
      const INJ_TAIL = `
           FROM pages
           WHERE project = ?
             AND ((metadata)::jsonb ->> 'forgotten_at') IS NULL
             -- Superseded pages leave the injection face (2026-11-20). The
             -- superseded_edges table has been written since
             -- optimize-yongyi-read-surfaces, but NO read face consumed it —
             -- only a self-check audit did. So a page could be explicitly
             -- retired and still be injected every session. Filtering here
             -- makes the write side's intent actually take effect.
             AND NOT EXISTS (
               SELECT 1 FROM superseded_edges e
                WHERE e.superseded_id = COALESCE(page_id, path)
                  AND e.project = pages.project
             )`;
      const domainCoalesce = RootDb.DOMAIN_KEYS.map(({ key }) => `((metadata)::jsonb ->> '${key}')`).join(", ");

      // memory-index: the only type whose rendered text IS its body.
      const indexRows = iRoot.db.db
        .prepare(
          `SELECT CASE WHEN type = 'memory-index'
                       THEN COALESCE(((metadata)::jsonb ->> 'harness'),'?')
                       ELSE 'yongyi' END AS harness,
                  CASE WHEN type = 'memory-index'
                       THEN ((metadata)::jsonb ->> 'memory_type')
                       ELSE type END AS memory_type,
                  COALESCE(((metadata)::jsonb ->> 'source_path'), path) AS source_path,
                  CASE WHEN type = 'memory-index'
                       THEN COALESCE(CAST((metadata)::jsonb ->> 'source_mtime' AS BIGINT), 0)
                       ELSE COALESCE(CAST(EXTRACT(EPOCH FROM updated_at::timestamptz) AS BIGINT), 0) END AS mtime,
                  body AS description,
                  ((metadata)::jsonb ->> 'memory_name') AS memory_name,
                  COALESCE(page_id, path) AS pid,
                  COALESCE(${domainCoalesce}) AS domain_value
           ${INJ_TAIL}
             AND type = 'memory-index'`,
        )
        .all(iProject) as Array<{ harness: string; memory_type: string; source_path: string; mtime: number; description: string; memory_name: string | null; pid: string; domain_value: string | null }>;

      // note / fact: rendered text is their TITLE, so body is never selected.
      const noteRows = iRoot.db.db
        .prepare(
          `SELECT 'yongyi' AS harness,
                  type AS memory_type,
                  path AS source_path,
                  COALESCE(CAST(EXTRACT(EPOCH FROM updated_at::timestamptz) AS BIGINT), 0) AS mtime,
                  title AS description,
                  ((metadata)::jsonb ->> 'memory_name') AS memory_name,
                  COALESCE(page_id, path) AS pid,
                  COALESCE(${domainCoalesce}) AS domain_value
           ${INJ_TAIL}
             AND type IN ('note','fact')`,
        )
        .all(iProject) as Array<{ harness: string; memory_type: string; source_path: string; mtime: number; description: string; memory_name: string | null; pid: string; domain_value: string | null }>;

      const rows = [...indexRows, ...noteRows];

      // Cross-harness dedup by semantic identity (2026-11-20).
      //
      // Why: two harnesses writing the same conclusion produce two pages at
      // different paths but with the same `memory_name` (claude-code's
      // `paas/memory/x.md` and zcode's `bff3/memory/x.md`). Measured on the
      // live index: 523 same-name groups inside 2,846 memory-index pages —
      // 18.4% of the budget was spent showing the same conclusions twice.
      //
      // "Same name ⇒ same conclusion, keep the newest" was validated against
      // the real data before adopting it: of those 523 groups, 515 had
      // byte-identical bodies and the 8 that differed were the SAME conclusion
      // at two points in time (a 10-22 "fixed" note and its 10-23 "archived"
      // successor). Keeping the newest is right in both cases; requiring equal
      // bodies would have surfaced both versions and left the reader to guess
      // which was current.
      //
      // Pages WITHOUT a memory_name are never merged — notes, facts, and
      // hand-written pages have no semantic id, and merging them by body text
      // would risk collapsing genuinely distinct conclusions. Duplicates are
      // recoverable by a human; a wrongly-merged memory is gone.
      const byName = new Map<string, { row: (typeof rows)[number]; harnesses: Set<string> }>();
      const unknownName: typeof rows = [];
      for (const r of rows) {
        const name = r.memory_name ?? "";
        if (!name) { unknownName.push(r); continue; }
        const cur = byName.get(name);
        if (!cur) {
          byName.set(name, { row: r, harnesses: new Set([r.harness]) });
        } else {
          cur.harnesses.add(r.harness);
          if (r.mtime > cur.row.mtime) cur.row = r;
        }
      }
      // Only add the field when a group actually has >1 source: an extra key on
      // every entry would be noise for the 2,323 singles.
      const deduped = [
        ...[...byName.values()].map((v) => (
          v.harnesses.size > 1
            ? { ...v.row, harnesses: [...v.harnesses].sort() as string[] }
            : { ...v.row }
        )),
        ...unknownName.map((r) => ({ ...r })),
      ];

      // 三级优先（2026-11-16 晚）：
      //   0 = note / fact —— 本服务自己蒸馏出来的结论。它们是「从本机所有
      //       harness 的流水里提炼过的」那一层，复用价值最高：一条顶得上
      //       一堆原始记录。原先它们排在 feedback 之后，实测 100 个槽位里
      //       只挤进 2 条，等于 hello 世界。
      //   1 = feedback / user —— 各 harness 亲手写的纪律与偏好。
      //   2 = 其余（project / reference）。
      // 顺序不是「谁更新」，而是「谁更浓缩」：注入是拿去立刻用的，不是归档。
      const ranked = deduped
        .map((r) => {
          const priority =
            r.memory_type === "note" || r.memory_type === "fact" ? 0
            : r.memory_type === "feedback" || r.memory_type === "user" ? 1
            : 2;
          return { ...r, priority };
        })
        .sort((a, b) => a.priority - b.priority || b.mtime - a.mtime);

      // Harness quota (2026-11-16, measured defect): the flat "feedback first,
      // then newest" sort returned 100/100 zcode entries and ZERO from
      // claude-code — 2 727 entries available, one harness invisible. zcode
      // writes far more feedback files and rewrites them more often, so it
      // wins both sort keys and starves every other harness. That makes the
      // face the opposite of its own name: a cross-harness index that shows
      // one harness is just that harness's own notes read back to it.
      //
      // Each harness gets a share of the budget proportional to how much it
      // actually holds, floor 1 so a small harness is still represented. Not
      // equal-per-harness: at 40:10 that would re-show the same 10 claude-code
      // entries on every single injection while hiding 30 of zcode's — a stale
      // loop, not variety. Recency still decides WITHIN a harness (each bucket
      // keeps its own newest-first order); it just no longer decides ACROSS
      // them, which is what let one harness take the whole budget.
      const total = ranked.length;
      const picked: typeof ranked = [];
      const leftovers: typeof ranked[] = [];
      // 蒸馏产物先取（2026-11-17 实测缺口）：note/fact 来自本服务自己的蒸馏，
      // 只有 70 条左右，按持有量比例分到 100 条预算里不到 3 条 —— 实测 20 条
      // fact 一条都没进注入，而它们恰恰是「从这台机器全部流水里提炼过的」
      // 那层，复用价值最高。所以先按 priority=0 给足，剩下的再按 harness 分。
      // 蒸馏产物先取，但只给到预算的一半（2026-11-17 调）：
      // note/fact 是本服务自己蒸馏的，复用价值最高；但实测全给时占 71%，
      // 把各 harness 亲手写的纪律挤到 29% —— 那些是「这个项目/工具特有的
      // 怎么做」，同样不该被淹。一半对一半是保守起点。
      const distilled = ranked.filter((r) => r.priority === 0);
      const rest = ranked.filter((r) => r.priority !== 0);
      const distilledCap = Math.max(1, Math.floor(want / 2));
      picked.push(...distilled.slice(0, Math.min(distilledCap, want)));
      const buckets = [...new Map<string, typeof ranked>(
        rest.reduce((m, r) => {
          const k = String(r.harness ?? "unknown");
          const list = m.get(k);
          if (list) list.push(r); else m.set(k, [r]);
          return m;
        }, new Map<string, typeof ranked>()),
      ).entries()]
        .sort((a, b) => b[1].length - a[1].length)
        .map(([, list]) => list);
      const remaining = Math.max(0, want - picked.length);
      const restTotal = rest.length || 1;
      // Per-harness floor for DISCIPLINE entries (2026-11-20).
      //
      // Measured defect: of 671 feedback pages, 599 (89%) are zcode and 72
      // claude-code. Proportional allocation therefore gave zcode ~45 of the
      // 50 feedback slots, so claude-code's discipline — lessons that say how
      // THIS tool should be driven — got ~5 slots and often none at all once
      // the leftovers pass ran. The face is supposed to be cross-harness; a
      // harness whose rules never appear is just reading its own notes back.
      //
      // Fix: before the proportional pass, give every harness that HAS
      // feedback at least `floor(remaining / n_harness)` of those slots. The
      // proportional pass then settles the remainder, so a large holder still
      // gets more in absolute terms — it just cannot monopolise.
      const feedbackHarnesses = new Set(
        rest.filter((r) => r.memory_type === "feedback" || r.memory_type === "user")
          .map((r) => String(r.harness ?? "unknown")),
      );
      const FLOOR_FRACTION = Number(process.env.FD_MEMORY_FEEDBACK_FLOOR_FRACTION ?? "0.5");
      const floorShare = feedbackHarnesses.size > 1
        ? Math.max(1, Math.floor((remaining * FLOOR_FRACTION) / feedbackHarnesses.size))
        : 0;
      if (floorShare > 0) {
        const takenPer = new Map<string, number>();
        for (const list of buckets) {
          if (picked.length >= want) break;
          const h = String(list[0]?.harness ?? "unknown");
          if (!feedbackHarnesses.has(h)) continue;
          let took = 0;
          for (const r of list) {
            if (took >= floorShare || picked.length >= want) break;
            if (r.memory_type !== "feedback" && r.memory_type !== "user") continue;
            picked.push(r);
            took++;
          }
          takenPer.set(h, took);
        }
        // Consumed entries must not be offered again by the proportional pass.
        for (let i = buckets.length - 1; i >= 0; i--) {
          const h = String(buckets[i][0]?.harness ?? "unknown");
          const took = takenPer.get(h) ?? 0;
          if (took > 0) buckets[i] = buckets[i].filter((r) => !picked.includes(r));
        }
      }
      const remaining2 = Math.max(0, want - picked.length);
      for (const list of buckets) {
        if (picked.length >= want) break;
        const quota = Math.max(1, Math.round((remaining2 * list.length) / restTotal));
        const take = Math.min(quota, list.length);
        picked.push(...list.slice(0, take));
        if (list.length > take) leftovers.push(list.slice(take));
      }
      void remaining;
      // Proportional rounding can leave the budget under-spent (ceil vs floor).
      // Settle from the leftovers, largest bucket first, stopping at the
      // budget. No second trim after this: the final sort is stable by
      // (priority, mtime), and clipping at the end would let the largest
      // harness's older entries evict a small harness's guaranteed floor —
      // which is exactly the starvation this whole block exists to prevent.
      for (const list of leftovers) {
        for (const r of list) {
          if (picked.length >= want) break;
          picked.push(r);
        }
        if (picked.length >= want) break;
      }
      picked.sort((a, b) => a.priority - b.priority || b.mtime - a.mtime);

      // `harnesses` is present only when a dedup group had >1 source, so a
      // client can tell "two harnesses independently landed on this" from "one
      // wrote it". Additive: clients that ignore it see the old shape.
      const items = picked.map((r) => {
        const base = {
          harness: r.harness,
          memory_type: r.memory_type,
          description: r.description,
          source_path: r.source_path,
        };
        const hs = (r as { harnesses?: string[] }).harnesses;
        return hs && hs.length > 1 ? { ...base, harnesses: hs } : base;
      });

      // Domain grouping (add-domain-memory-schema task 5.x).
      //
      // Ten reviews of the same instrument and ten reviews of ten different
      // instruments cost the same number of injection lines, but only the first
      // case cannot be read as "what do we have on this thing" — the copies are
      // scattered and each one alone says little.
      //
      // Deliberately ADDITIVE: this runs only over picks that actually carry a
      // domain value, and when none do the array is returned untouched (same
      // order, same objects). Today that is every page, so the output stays
      // byte-identical until the vocabulary starts being used — which is what
      // task 5.3 pins.
      //
      // A group is reported as ONE item that names the count and shows the
      // newest member's text, so no information is lost, only deduplicated from
      // the budget's point of view.
      const domainOf = new Map<string, Array<{ idx: number; r: (typeof picked)[number] }>>();
      picked.forEach((r, idx) => {
        const v = (r as { domain_value?: string | null }).domain_value;
        if (!v) return;
        const list = domainOf.get(v);
        if (list) list.push({ idx, r }); else domainOf.set(v, [{ idx, r }]);
      });
      const grouped = new Set<string>();
      for (const [v, list] of domainOf) if (list.length > 1) grouped.add(v);
      // NOTE the condition: this runs when ANY pick carries a domain value, not
      // only when something was folded. Gating it on `grouped.size > 0` meant a
      // library whose pages all have DISTINCT domain values — i.e. the normal
      // case once the vocabulary is adopted — took the untouched path and lost
      // the field entirely, making "filed under X" indistinguishable from "no
      // domain at all". Measured on the live database: three pages carried
      // instruments and the response reported zero.
      const anyDomain = domainOf.size > 0;
      let outItems: Array<Record<string, unknown>> = items;
      if (anyDomain) {
        const emitted = new Set<string>();
        outItems = [];
        picked.forEach((r, idx) => {
          const v = (r as { domain_value?: string | null }).domain_value;
          if (!v) { outItems.push(items[idx] as Record<string, unknown>); return; }
          if (!grouped.has(v)) {
            // Single page for this value: not folded, but it still carries the
            // value — that is what lets a reader (and the lookup path) tell
            // "filed under 000001" from "no domain at all".
            outItems.push({ ...(items[idx] as Record<string, unknown>), domain_value: v });
            return;
          }
          if (emitted.has(v)) return; // already folded into the group entry
          emitted.add(v);
          const members = domainOf.get(v)!;
          outItems.push({
            ...(items[members[0].idx] as Record<string, unknown>),
            domain_value: v,
            domain_count: members.length,
            // Named so a reader knows the rest exist rather than believing this
            // is the only memory on the subject.
            domain_note: `该领域下另有 ${members.length - 1} 条记忆，未逐条展开`,
          });
        });
      }
      res.writeHead(200, { "content-type": "application/json" });
      // Cache the SERIALISED body, keyed on the write version (2026-11-20;
      // counter since 2026-12-04). The version moves on every index mutation —
      // insert, overwrite, forget — not just inserts, so a forgotten or
      // rewritten page cannot keep being injected from cache. Using a version
      // rather than a TTL is deliberate: the spec requires a freshly written
      // memory to be visible to the very next session, and a TTL cannot promise
      // that.
      //
      // The declared domain key is part of the response, not of the entry list
      // (2026-11-22). Without it the write-side hint is the ONLY channel: an
      // agent learns "you forgot instrument" only AFTER it has already written
      // a memory without one, every single time. The declaration is a standing
      // convention for the team — it belongs on the read face where the agent
      // can see it BEFORE writing, not as a correction afterwards.
      //
      // Additive and absent-by-default: no declaration → no `schema` key at all,
      // so the response is byte-identical to before for every root that has not
      // adopted the vocabulary (the same discipline task 5.3 pins for domain
      // grouping).
      const declaredKey = declaredKeyNow;
      const schemaBlock = declaredKey
        ? { key_by: declaredKey, domain: RootDb.domainOfKey(declaredKey) }
        : undefined;
      // Count what the BUDGET admitted (`picked`), not what the renderer emitted
      // (`outItems`): domain folding collapses several picks into one entry, so
      // the two differ exactly when a reader most needs the honest number. An
      // item folded away is still visible — it is named in its group's
      // `domain_note` — so counting it as omitted would overstate the loss.
      const omitted = Math.max(0, ranked.length - picked.length);
      const more = omitted > 0
        ? {
            beyond_budget: omitted,
            note: `另有 ${omitted} 条记忆未进入本次注入（预算内只展示最相关/最新的 ${picked.length} 条）。用 memory_query 按词检索，或 memory_overview 看分布。`,
          }
        : undefined;
      // Usage signal, injection half (batch 1 of memory-integration-with-product-lines).
      //
      // Records, per picked page: times injected, and the size of the candidate
      // pool it competed in. The denominator is what makes the signal comparable
      // across time — injection admits 50 of 10,049 candidates (0.5%), so
      // "was injected" alone is mostly "was lucky". A page written today and one
      // written last month are only comparable by their selection rate.
      //
      // Best-effort: the counters are advisory and must never fail an injection.
      try {
        iRoot.db.notePagesInjected(picked.map((r) => String((r as { pid?: string }).pid ?? "")), ranked.length);
      } catch { /* advisory */ }
      const bodyOut = JSON.stringify({
        project: iProject,
        total: ranked.length,
        entries: outItems,
        ...(schemaBlock ? { schema: schemaBlock } : {}),
        ...(more ? { more } : {}),
      });
      const ver = iRoot.db.writeVersion();
      this.indexCache.set(cacheKey, { version: ver, body: bodyOut });
      // Bounded eviction (2026-11-21). The comment above the probe has claimed
      // "bounded to 200 entries" since the cache was added, but there was no
      // eviction code at all — the claim was in a comment and nowhere else.
      // The key includes the caller-chosen `limit`, so one project can produce
      // 200 keys on its own; several roots × projects and this grows without
      // bound, each entry holding a serialised 100-entry response.
      //
      // Oldest-first (Map preserves insertion order) is enough: a key nobody
      // re-requests is exactly the one worth dropping, and a hot key is
      // re-inserted each time it is recomputed.
      while (this.indexCache.size > 200) {
        const oldest = this.indexCache.keys().next().value;
        if (oldest === undefined) break;
        this.indexCache.delete(oldest);
      }
      injDone();
      return void res.end(bodyOut);
    }

    // ── /memory/promotions (add-tier-promotion-candidates D2): the 待确认
    // face. AI promotion judgements NEVER change a page directly — they land
    // here as proposals; a human accepts (tier flips, origin becomes human)
    // or ignores (cooldown keeps the lane from re-nagging). Root resolution
    // mirrors /memory: persons see their own root, the platform seam names a
    // rootKey explicitly, agents are refused.

    const promoRoot = (rootKeyGiven?: string): { root?: StoreRoot; principal?: string; err?: string; status?: number } => {
      const rootKeyParam = rootKeyGiven ?? url.searchParams.get("rootKey");
      if (scope.kind === "platform" || scope.kind === "runner") {
        if (!rootKeyParam) return { err: "rootKey_required", status: 400 };
        return { root: this.rootForKey(rootKeyParam), principal: `${scope.kind}:${scope.tokenId}` };
      }
      if (scope.kind === "person") {
        if (rootKeyParam) return { err: "rootKey_is_platform_seam_only", status: 400 };
        const r = this.rootFor(scope);
        return { root: r, principal: `person:${scope.tokenId}` };
      }
      return { err: "person_token_required", status: 403 };
    };

    if (path === "/memory/promotions" && req.method === "GET") {
      const rr = promoRoot();
      const proot = rr.root;
      if (!proot) {
        res.writeHead(rr.status ?? 403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: rr.err ?? "forbidden" }));
      }
      const projectFilter = url.searchParams.get("scope");
      const projects = projectFilter ? [projectFilter] : proot.db.distinctProjects();
      // Total cap (optimize-yongyi-read-surfaces 2.5): this face walks every
      // partition and used to answer with up to 50 proposals EACH, so the
      // response grew with the partition count and had no ceiling at all. It is
      // a review queue, not an export: cap the total and say what is left.
      const PROMOTIONS_MAX = Math.max(1, Number(process.env.FD_MEMORY_PROMOTIONS_MAX ?? 100) || 100);
      const all = projects
        .flatMap((p) => proot.db.pendingTierProposals(p, 50).map((x) => ({ ...x, project: p })))
        .sort((a, b) => (a.proposed_at < b.proposed_at ? 1 : -1));
      const proposals = all
        .slice(0, PROMOTIONS_MAX)
        .map((x) => ({
          path: x.page_rel, project: x.project, type: x.type, title: x.title,
          current_tier: x.current_tier, proposed_tier: x.proposed_tier,
          reason: x.reason, proposed_by: x.proposed_by, proposed_at: x.proposed_at,
        }));
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({
        proposals,
        total: all.length,
        truncated: all.length > proposals.length,
        total_partitions: projects.length,
      }));
    }

    // Dry-run classification of the pending queue (batch 2 task 2.4 of
    // memory-integration-with-product-lines).
    //
    // READ-ONLY on purpose: this answers "if auto-promotion ran with these
    // thresholds, what would it do?" without doing it. The first real run has to
    // be inspected by a person, because the only thing this can get wrong is
    // promoting a wrong page into the layer that will later be shared across
    // roots — and that is not recoverable by looking at a count.
    //
    // Thresholds come from the query string and are passed through verbatim:
    // the correct values depend on a distribution that only exists after batch 1
    // has been collecting, so hard-coding a default here would be a guess
    // pretending to be a policy.
    // ── /memory/shared (batch 3 tasks 3.3/3.5 of
    // memory-integration-with-product-lines).
    //
    // The ONLY cross-root read path in this service. Everything else resolves a
    // single root from the caller's namespace and never looks further.
    //
    // Three conditions, all required, and each is checked in a different place
    // on purpose:
    //   1. the caller holds a grant FROM the root it is reading (per-target-root
    //      table — the owner's statement about their own data)
    //   2. the page is published (`shared_at` set)
    //   3. the page is settled (`stable`/`canonical`)
    // A name that happens to resemble another root grants nothing: grants are
    // rows, never inferences.
    //
    // No write counterpart exists, and none is planned: the spec says page
    // writes never cross roots, so the cheapest way to keep that true is to not
    // build the path. `rootForKey` on a foreign key is deliberately avoided —
    // that cache assumes ownership of whatever it opens.
    if (path === "/memory/shared" && req.method === "GET") {
      const readerRoot = namespaceParts(scope.namespace).rootKey;
      const target = String(url.searchParams.get("from") ?? "").trim();
      if (!target) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "from_required", hint: "name the root whose shared pages you want, e.g. from=u-alice" }));
      }
      if (target === readerRoot) {
        // Reading your own root is not this face's job — the ordinary read paths
        // already cover it, and answering here would blur "shared out" with
        // "mine".
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "same_root", hint: "use the normal read faces for your own root" }));
      }
      // Open the TARGET root. NOTE: `RootDb` is not read-only — its constructor
      // runs migrate(), so opening it can write (schema only). An earlier version
      // of this comment claimed "read-only"; that was wrong and worth recording,
      // because the claim was the reassuring part.
      //
      // What actually holds the line is that this route never calls a PAGE write
      // path: the only writes it can cause are migrate() and the audit row below.
      // Page content is never touched from another root's reader.
      let targetDb: import("./db.js").RootDb;
      try {
        // PG-only：按 StoreRoot 的同一套 root_key 派生规则直接开目标 root，不走
        // rootForKey 缓存（那条缓存假设调用方拥有它打开的 root）；这里只读
        // shared 面，写路径只有 migrate/audit 行。
        const { RootDb } = await import("./db.js");
        targetDb = new RootDb(pgUrlFor(target), { rootKey: rootSchemaName(this.opts.dataDir, target) });
      } catch {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "root_not_found", root: target }));
      }
      if (!targetDb.hasShareGrant(readerRoot)) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          error: "no_grant",
          reader: readerRoot,
          root: target,
          hint: "the owner of that root must run the publish action; a similar-looking name is not a grant",
        }));
      }
      const limit = Math.max(1, Math.min(200, Number(url.searchParams.get("limit") ?? 50) || 50));
      // 3.5: every row names where it came from, so a reader can never mistake a
      // shared page for one of its own. A fleet root shares ONLY its `shared`
      // partition — a published member private page must still not leak out.
      const pages = targetDb.sharedPages(limit, target.startsWith("d-") ? "shared" : undefined).map((p) => ({ ...p, source_root: target }));
      // Audit the read in the OWNER's database (batch 4 task 4.3): "who read my
      // shared pages, and when" is the owner's question, so the row lives where
      // the owner looks. Best-effort — a failed audit must not fail the read.
      targetDb.noteSharedRead(readerRoot, pages.map((p) => p.path), new Date().toISOString());
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ from: target, reader: readerRoot, pages, total: pages.length }));
    }

    // ── /memory/shared/grant (batch 3: the owner's side of the grant).
    //
    // Only the root's own owner can grant: the caller's namespace must BE the
    // root being granted from, otherwise anyone could hand out someone else's
    // pages. A person root (`u-`) already proves that by holding its own token.
    // A fleet root (`d-`) is served by deployment tokens, so ownership must be
    // proven separately: a paas-signed fleet assertion (team-to-team-memory-
    // sharing). Loosening the `u-` check would let any deployment token grant.
    if (path === "/memory/shared/grant" && req.method === "POST") {
      const body = await this.body<{ reader?: string; revoke?: boolean; note?: string; rootKey?: string; partition?: string; assertion?: string }>(req);
      const ownRoot = namespaceParts(scope.namespace).rootKey;
      if (!ownRoot.startsWith("u-") && !ownRoot.startsWith("d-")) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "owner_root_only", hint: "grants live in a person root or a proven fleet root; this token owns neither" }));
      }
      if (ownRoot.startsWith("d-")) {
        const check = checkFleetOwnerAssertion(String(body.assertion ?? ""), ownRoot.slice(2), this.opts.env ?? process.env);
        if (!check.ok) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: check.error, hint: "team grants require a paas-signed fleet-owner assertion (FD_MEMORY_GATEWAY_SECRET)" }));
        }
        // Team sharing is shared-partition only; member private partitions are
        // not grantable (D2). Omitted means the default, `shared`.
        if (body.partition !== undefined && String(body.partition) !== "shared") {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "partition_not_shared", hint: "a team grants its shared partition, never a member's private one" }));
        }
      }
      const reader = String(body.reader ?? "").trim();
      if (!reader) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "reader_required" }));
      }
      const root = this.rootForKey(ownRoot);
      const changed = root.db.setShareGrant(reader, body.revoke !== true, new Date().toISOString(), String(body.note ?? ""));
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ root: ownRoot, reader, action: body.revoke === true ? "revoke" : "grant", changed }));
    }

    // ── /memory/shared/reads (batch 4 task 4.3, owner side).
    //
    // "Which other roots read my shared pages, and when." Only the owner can ask
    // — the caller's own root is the one being read from, so no `from` param.
    // Person roots (u-) prove ownership by holding their token; fleet roots (d-)
    // require a paas-signed fleet-owner assertion (team-to-team-memory-sharing).
    if (path === "/memory/shared/reads" && req.method === "GET") {
      const ownRoot = namespaceParts(scope.namespace).rootKey;
      if (ownRoot.startsWith("d-")) {
        const assertion = String(url.searchParams.get("assertion") ?? "");
        const check = checkFleetOwnerAssertion(assertion, ownRoot.slice(2), this.opts.env ?? process.env);
        if (!check.ok) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: check.error, hint: "team reads audit requires a paas-signed fleet-owner assertion (FD_MEMORY_GATEWAY_SECRET)" }));
        }
      } else if (!ownRoot.startsWith("u-")) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "owner_root_only" }));
      }
      const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") ?? 100) || 100));
      const reads = this.rootForKey(ownRoot).db.shareReads(limit);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ root: ownRoot, reads, total: reads.length }));
    }

    // ── /memory/shared/grants (team-to-team-memory-sharing task 3.1, owner side).
    //
    // "Which roots currently hold a grant on mine." Same ownership proof as the
    // reads audit: the caller's own root is the one being asked about, so there
    // is no `from` param. Fleet roots (d-) require the paas-signed assertion.
    if (path === "/memory/shared/grants" && req.method === "GET") {
      const ownRoot = namespaceParts(scope.namespace).rootKey;
      if (ownRoot.startsWith("d-")) {
        const assertion = String(url.searchParams.get("assertion") ?? "");
        const check = checkFleetOwnerAssertion(assertion, ownRoot.slice(2), this.opts.env ?? process.env);
        if (!check.ok) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: check.error, hint: "team grants require a paas-signed fleet-owner assertion (FD_MEMORY_GATEWAY_SECRET)" }));
        }
      } else if (!ownRoot.startsWith("u-")) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "owner_root_only" }));
      }
      const grants = this.rootForKey(ownRoot).db.shareGrants();
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ root: ownRoot, grants, total: grants.length }));
    }

    if (path === "/memory/promotions/classify" && req.method === "GET") {
      const rr = promoRoot();
      const root = rr.root;
      if (!root) {
        res.writeHead(rr.status ?? 403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: rr.err ?? "forbidden" }));
      }
      const projectFilter = url.searchParams.get("scope");
      const projects = projectFilter ? [projectFilter] : root.db.distinctProjects();
      const minRetrieved = url.searchParams.has("min_retrieved") ? Number(url.searchParams.get("min_retrieved")) : undefined;
      const minRate = url.searchParams.has("min_rate") ? Number(url.searchParams.get("min_rate")) : undefined;
      const minCited = url.searchParams.has("min_cited") ? Number(url.searchParams.get("min_cited")) : undefined;
      const out: Record<string, ReturnType<StoreRoot["db"]["classifyPendingProposals"]>> = {};
      for (const p of projects) {
        const c = root.db.classifyPendingProposals(p, { minRetrieved, minInjectedRate: minRate, minCited });
        if (c.auto.length || c.conflict.length || c.no_signal.length) out[p] = c;
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({
        thresholds: { min_retrieved: minRetrieved ?? null, min_rate: minRate ?? null, min_cited: minCited ?? null },
        // Named so a caller cannot mistake this for an action.
        dry_run: true,
        by_project: out,
      }));
    }

    // ── /memory/promotions/apply (batch 2 task 2.2's missing caller).
    //
    // The classifier existed but nothing executed it: `promotePage` had no
    // caller on any production path, so auto-promotion was a method nobody ran.
    //
    // Deliberately awkward to call:
    //   · at least ONE threshold must be present — an empty call promotes
    //     nothing by design, and saying so is better than silently doing nothing
    //   · `confirm: true` is required, so a curl typo cannot promote pages
    //   · `dry_run: true` returns the plan without touching anything
    //
    // Conflicts are never applied. They are reported and left in the queue —
    // that rule lives in the classifier and this route must not second-guess it.
    if (path === "/memory/promotions/apply" && req.method === "POST") {
      const body = await this.body<{
        scope?: string; min_retrieved?: number; min_rate?: number; min_cited?: number;
        dry_run?: boolean; confirm?: boolean; rootKey?: string;
      }>(req);
      const rr = promoRoot(String(body.rootKey ?? ""));
      const root = rr.root;
      if (!root) {
        res.writeHead(rr.status ?? 403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: rr.err ?? "forbidden" }));
      }
      const minCited = typeof body.min_cited === "number" ? body.min_cited : undefined;
      const minRetrieved = typeof body.min_retrieved === "number" ? body.min_retrieved : undefined;
      const minRate = typeof body.min_rate === "number" ? body.min_rate : undefined;
      if (minCited === undefined && minRetrieved === undefined && minRate === undefined) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          error: "threshold_required",
          hint: "pass at least one of min_cited / min_retrieved / min_rate; an empty call promotes nothing by design",
        }));
      }
      const projects = body.scope ? [String(body.scope)] : root.db.distinctProjects();
      const plan: Array<{ project: string; page_rel: string; why: string }> = [];
      for (const p of projects) {
        const c = root.db.classifyPendingProposals(p, { minRetrieved, minInjectedRate: minRate, minCited });
        for (const a of c.auto) plan.push({ project: p, page_rel: a.page_rel, why: a.why });
      }
      if (body.dry_run === true) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ dry_run: true, would_promote: plan.length, plan }));
      }
      if (body.confirm !== true) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          error: "confirm_required",
          hint: "pass confirm:true to actually promote; use dry_run:true to preview",
          would_promote: plan.length,
        }));
      }
      const at = new Date().toISOString();
      let promoted = 0;
      for (const item of plan) {
        try {
          root.db.promotePage(item.page_rel, "stable", item.why, at);
          promoted += 1;
        } catch { /* one bad row must not abort the batch */ }
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ promoted, planned: plan.length, at }));
    }

    if (path === "/memory/promotions/accept" && req.method === "POST") {
      const body = await this.body<{ path?: string; rootKey?: string }>(req);
      const rr = promoRoot(String(body.rootKey ?? ""));
      const root = rr.root;
      if (!root) {
        res.writeHead(rr.status ?? 403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: rr.err ?? "forbidden" }));
      }
      const principal = rr.principal ?? "unknown";
      const rel = String(body.path ?? "");
      const seg = rel.split("/")[0];
      const project = seg === "shared" ? "shared" : seg;
      const prop = root.db.tierProposal(project, rel);
      if (!prop || prop.accepted_at || prop.ignored_at) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "proposal_not_found" }));
      }
      const page = root.readPageByRel(rel);
      if (!page) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "not_found" }));
      }
      if (String(page.frontmatter?.tier ?? "draft") !== "draft") {
        // settled elsewhere while pending — the proposal is moot, drop it from
        // the face without touching the page.
        root.db.acceptTierProposal(project, rel, new Date().toISOString());
        res.writeHead(409, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "stale", tier: String(page.frontmatter?.tier ?? "draft") }));
      }
      // The ceiling again at the human seam: this face applies at most
      // `stable` — even a corrupted proposal row naming canonical lands as
      // stable. canonical stays a pure human gesture via /pages/mutate,
      // never reachable from the promotion face.
      const want = prop.proposed_tier === "canonical" ? "stable" : prop.proposed_tier;
      const fm: Record<string, unknown> = { ...page.frontmatter, tier: want, tier_origin: "human" };
      root.writePage(project, rel.split("/")[1], rel.split("/").pop()!.replace(/\.md$/, ""), { frontmatter: fm, body: page.body } as never, { principal, scope: `${project}/${rel}` });
      root.db.acceptTierProposal(project, rel, new Date().toISOString());
      notePromotion("accepted");
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ path: rel, tier: want, tier_origin: "human" }));
    }

    if (path === "/memory/promotions/ignore" && req.method === "POST") {
      const body = await this.body<{ path?: string; rootKey?: string }>(req);
      const rr = promoRoot(String(body.rootKey ?? ""));
      const root = rr.root;
      if (!root) {
        res.writeHead(rr.status ?? 403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: rr.err ?? "forbidden" }));
      }
      const rel = String(body.path ?? "");
      const seg = rel.split("/")[0];
      const project = seg === "shared" ? "shared" : seg;
      const prop = root.db.tierProposal(project, rel);
      if (!prop || prop.accepted_at || prop.ignored_at) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "proposal_not_found" }));
      }
      root.db.ignoreTierProposal(project, rel, new Date().toISOString());
      notePromotion("ignored");
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ path: rel, ignored: true }));
    }

    if (path === "/forget" && req.method === "POST") {
      const body = await this.body<{ path?: string; confirm?: boolean; rootKey?: string }>(req);
      let fRoot: StoreRoot;
      let principal: string;
      let fScope: string;
      if (scope.kind === "platform" || scope.kind === "runner") {
        const rk = String(body.rootKey ?? url.searchParams.get("rootKey") ?? "");
        if (!rk) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_required" }));
        }
        fRoot = this.rootForKey(rk);
        principal = `${scope.kind}:${scope.tokenId}`;
        fScope = rk;
      } else if (scope.kind === "person") {
        if (body.rootKey || url.searchParams.get("rootKey")) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_is_platform_seam_only" }));
        }
        fRoot = this.rootFor(scope);
        principal = `person:${scope.tokenId}`;
        fScope = scope.namespace;
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "person_token_required" }));
      }
      const rel = String(body.path ?? "");
      if (body.confirm !== true) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "confirm_required" }));
      }
      const root = fRoot;
      // paths resolve inside the caller's own root only (join is guarded by
      // the wiki root)
      const page = root.readPageByRel(rel);
      if (!page) {
        res.writeHead(404, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "not_found" }));
      }
      const ok = root.forgetPage(rel, { principal, scope: fScope });
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ forgotten: ok ? rel : null, already: !ok }));
    }

    // ── /policy (add-agent-memory-declaration): the process axis, resolved ───
    //
    // Three columns, because the point of this face is to make "declared but not
    // in force" visible: `declared` (what someone wrote), `inherited_from` (which
    // level supplied the effective value), `effective`, and `executed` (whether
    // this version has a consumer for that sub-key at all).
    //
    // Scope: person tokens resolve their own root, deployment/pod tokens their own
    // namespace, platform/runner must name rootKey explicitly — the same seam as
    // /pages and /memory, where the deployer mapping is the caller's job.
    if (path === "/policy") {
      const allowed = ["person", "deployment", "pod", "platform", "runner"];
      if (!allowed.includes(scope.kind)) {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "token_kind_not_allowed" }));
      }
      const explicitRoot = String(url.searchParams.get("rootKey") || "");
      const platformSeam = scope.kind === "platform" || scope.kind === "runner";
      if (platformSeam && !explicitRoot) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "rootKey_required" }));
      }
      if (!platformSeam && explicitRoot) {
        // A tenant token must not reach a sibling root by naming it.
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "rootKey_is_platform_seam_only" }));
      }
      const parts = namespaceParts(scope.namespace);
      const rootKey = explicitRoot || parts.rootKey;
      const project = String(url.searchParams.get("project") || parts.project || "default");
      const root = this.rootForKey(rootKey);
      const deployment = deploymentDefaults(rootKey, this.opts.env);

      if (req.method === "GET") {
        const stored: Array<[string, Record<string, string | number>]> = [
          ["project", root.db.getMemoryPolicy(project)],
          ["root", root.db.getMemoryPolicy("root")],
        ];
        const rows = resolvePolicy(stored, deployment);

        // ── a stored row nobody validated must not read as "normal" ─────────
        //
        // The write face refuses a bad document, so a bad row can only arrive out
        // of band: an older version, a hand edit, a restore. Measured
        // 2026-11-12 — `{distil:"off"}` was silently dropped and the table showed
        // the deployment default `on` as if everything were fine, and
        // `{promote_after:"lots"}` was surfaced as the effective value. The spec
        // forbids exactly that ("某轴无法解析为有效值时 MUST 报错并指名该轴，MUST NOT
        // 以默认值呈现为正常"), so the read face names each one.
        //
        // Two markers, because there are two cases: a key this version does not
        // know produces no row at all (only `stored_invalid` can name it), while a
        // key with a bad value DOES reach its row (so the row itself is marked and
        // its effective value cannot be mistaken for a declaration in force).
        const storedInvalid: Array<{ level: string; key: string; code: string; message: string }> = [];
        for (const [level, doc] of stored) {
          const { errors } = normalizePolicyPartial(doc, "process");
          for (const e of errors) {
            const short = e.key.includes(".") ? e.key.slice(e.key.lastIndexOf(".") + 1) : e.key;
            if ((POLICY_SUBKEYS as readonly string[]).includes(short)) {
              const row = rows[short as keyof typeof rows];
              // First (most specific) level wins the marker: that is where a fix
              // belongs.
              if (row && !(row as { invalid?: unknown }).invalid) {
                (row as { invalid?: unknown }).invalid = { code: e.code, message: e.message, level };
              }
            } else {
              storedInvalid.push({ level, key: e.key, code: e.code, message: e.message });
            }
          }
        }

        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          rootKey,
          project,
          rows,
          not_executed: unexecuted(rows),
          deployment_default: deployment,
          ...(storedInvalid.length > 0 ? { stored_invalid: storedInvalid } : {}),
        }));
      }

      if (req.method === "PUT" || req.method === "POST") {
        const body = await this.body<{ process?: unknown; schema?: unknown; scope?: unknown }>(req);
        // `scope` names WHICH level the write applies to; default = this project.
        const target = String(body.scope ?? url.searchParams.get("scope") ?? "project");
        if (target !== "project" && target !== "root") {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "scope_must_be_project_or_root" }));
        }
        // The document is flat (`{distill, key_by}`) — that is the shape the pack
        // compiler already emits and the shape `getMemoryPolicy` stores. A caller
        // that groups by axis (`{process:{...}, schema:{...}}`) is merged into the
        // same flat shape so both spellings land one row, not two.
        const flat = {
          ...(body.process && typeof body.process === "object" && !Array.isArray(body.process) ? body.process : {}),
          ...(body.schema && typeof body.schema === "object" && !Array.isArray(body.schema) ? body.schema : {}),
        };
        const normalized = normalizePolicy(flat, "process");
        if (!normalized.ok) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({
            error: "policy_invalid",
            errors: normalized.errors,
            known_keys: POLICY_SUBKEYS,
          }));
        }
        const key = target === "root" ? "root" : project;
        // An empty document is a DELETE, not an empty declaration: that is the
        // rollback path — clear the row and the inherited/env behaviour returns.
        const cleared = Object.keys(normalized.doc).length === 0;
        if (cleared) root.db.deleteMemoryPolicy(key);
        else root.db.setMemoryPolicy(key, normalized.doc);
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          rootKey,
          target,
          scope_key: key,
          declared: normalized.doc,
          cleared,
        }));
      }

      res.writeHead(405, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "method_not_allowed" }));
    }

    // namespace overrides never apply: the wire protocol has no namespace
    // parameter; a query-string attempt is ignored, not honored.
    if (path.startsWith("/admin/")) {
      return this.admin(req, res, scope, path);
    }

    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found", path }));
  }

  private auditRoot(root: StoreRoot, a: { principal: string; scope: string }, pageRel: string, op: string): void {
    try {
      root.db.addWrite(a.principal, a.scope, pageRel, op);
    } catch {
      /* companion record only */
    }
  }

  // -- MCP (streamable-http) -------------------------------------------------

  private sessions = new Map<string, { scope: Scope; root: StoreRoot }>();

  private async mcp(req: IncomingMessage, res: ServerResponse, scope: Scope): Promise<void> {
    const msg = await this.body<{ jsonrpc: string; id?: number | string; method: string; params?: Record<string, unknown> }>(req);
    const sid = String(req.headers["mcp-session-id"] ?? "");

    if (msg.method === "initialize") {
      const sessionId = randomUUID();
      const root = this.rootFor(scope);
      this.sessions.set(sessionId, { scope, root });
      // revocation check per call: token re-verified on every request by
      // route(); sessions just cache the resolved root
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": sessionId,
      });
      return void res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-03-26",
          capabilities: { tools: {} },
          serverInfo: { name: "fd-memory", version: "0.1.0" },
        },
      }));
    }

    // Session resumption after a restart (2026-11-20).
    //
    // The map above is process memory, so a restart empties it while every
    // connected client still holds its `mcp-session-id`. The old code answered
    // those with a hard 400 "session not initialized" — which meant a routine
    // `launchctl kickstart` permanently broke every live MCP client until each
    // one happened to re-`initialize`. Hit in production: a restart to pick up
    // an unrelated change left a user's session unable to write memory at all,
    // and nothing in the error hinted that restarting was the cause.
    //
    // Rebuilding is the correct behaviour, because the session is a CACHE and
    // never an authorization gate: `route()` has already verified the token on
    // THIS request, and the comment above says so ("token re-verified on every
    // request; sessions just cache the resolved root"). Refusing here added no
    // security — it only let a stale id deny a fully-authenticated caller.
    //
    // Grants are still read fresh per call, and the resolved root comes from
    // this request's own scope, so a resumed session can never reach a root its
    // current token does not cover.
    let session = this.sessions.get(sid);
    if (!session) {
      session = { scope, root: this.rootFor(scope) };
      // Re-key under the id the client is already using, so its subsequent
      // requests hit the cache instead of repeating this path.
      if (sid) this.sessions.set(sid, session);
    }

    if (msg.method === "notifications/initialized" || msg.method?.startsWith("notifications/")) {
      res.writeHead(202);
      return void res.end();
    }

    // Grants consulted per call (fresh table read): revoking a grant narrows
    // the tool face immediately, mirroring the token's own no-cache rule.
    let feedSlice: NormalizedFeedSlice | undefined = undefined;
    if (session.scope.kind === "feed") {
      const feed = this.tokens.getFeedByTokenId(session.scope.tokenId);
      if (feed) {
        feedSlice = JSON.parse(feed.slice_json) as NormalizedFeedSlice;
      }
    }
    const tools = () => buildTools(session.scope, session.root, { allows: (ns, mode) => this.tokens.allows(session.scope.tokenId, ns, mode) }, (rootKey, project) => {
      // Write-triggered distillation (add-write-triggered-distill): a
      // successful note/handoff write marks the project pending — the
      // isDistillableRoot gate and FD_MEMORY_DISTILL_U switch apply inside.
      this.distill.notifyCapture(rootKey, project, [{ event: "session-end" }]);
    }, feedSlice, (rel) => {
      // MCP is the main session write face: memory_write_page lands here, so
      // it must feed the same background vector hook as HTTP /pages/write.
      this.queuePageVectorSync(namespaceParts(session.scope.namespace).rootKey, session.root, rel);
    });

    if (msg.method === "tools/list") {
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({
        jsonrpc: "2.0",
        id: msg.id,
        result: { tools: tools().map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
      }));
    }

    if (msg.method === "tools/call") {
      const name = String(msg.params?.name ?? "");
      const args = (msg.params?.arguments ?? {}) as Record<string, unknown>;
      const tool = tools().find((t) => t.name === name);
      if (!tool) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: `unknown tool ${name}` } }));
      }
      try {
        // Handlers may be async (memory_query semantic=true does the LLM
        // expand/rerank round-trips); awaiting a plain value is a no-op.
        const result = await Promise.resolve(tool.handler(args));
        // 使用证据：feed 面的读工具调用成功后 best-effort 计数。
        if (feedSlice) {
          const feed = this.tokens.getFeedByTokenId(session.scope.tokenId);
          if (feed) { try { this.tokens.noteRead(feed.id); } catch { /* companion */ } }
        }
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }));
      } catch (err) {
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: String(err) }], isError: true } }));
      }
    }

    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id ?? null, error: { code: -32601, message: `method not found: ${msg.method}` } }));
  }

  // -- admin -----------------------------------------------------------------

  /**
   * Background re-embedding job body. Per-batch commit + split-on-failure +
   * onlyMissing make it resumable: a killed service leaves already-committed
   * batches in place, and a later `{async:true, onlyMissing:true}` job (or the
   * periodic reconciler) fills exactly the pages still missing vectors.
   */
  private async runReembedJob(
    job: { id: string; rootKey: string; status: "running" | "done" | "failed"; mode: "missing" | "all"; maxPages?: number; batchSize?: number; startedAt: string; finishedAt?: string; result?: PageReembedBody; error?: string },
    root: StoreRoot,
  ): Promise<void> {
    try {
      const out = await reembedRootPages(root, {
        rootKey: job.rootKey,
        env: this.vectorEnv(),
        onlyMissing: job.mode === "missing",
        perBatchCommit: true,
        splitOnFailure: true,
        maxPages: job.maxPages,
        batchSize: job.batchSize,
        log: {
          info: (m: string) => console.log(`[reembed-job ${job.id}] ${m}`),
          warn: (m: string) => console.warn(`[reembed-job ${job.id}] ${m}`),
        } as Console,
      });
      job.result = out.body;
      if (out.status === 200) {
        job.status = "done";
        void this.warmVectorCacheForRoot(root, { force: true }).catch(() => { /* cache warm is best-effort */ });
      } else if (out.status === 413 && out.body.error === "page_cap_exceeded") {
        job.status = "failed";
        job.error = "page_cap_exceeded";
      } else {
        job.status = "failed";
        job.error = out.body.note ?? "reembed_incomplete";
      }
    } catch (e) {
      job.status = "failed";
      job.error = String((e as Error)?.message ?? e);
    } finally {
      job.finishedAt = new Date().toISOString();
    }
  }

  private async admin(req: IncomingMessage, res: ServerResponse, scope: Scope, path: string): Promise<void> {
    if (req.method !== "POST") {
      res.writeHead(405, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "method_not_allowed" }));
    }
    const body = await this.body<Record<string, any>>(req);
    if (path === "/admin/mint") {
      // Split authority (add-memory-federation-v1): runner mints deployment
      // tokens (d/), platform mints person tokens (u/) for its users. Every
      // other kind — and every cross-target ask — is refused. A d/ namespace
      // of TWO segments mints a pod token (the pack's shared mount); THREE
      // segments mint a member token (add-memory-scopes-and-cluster-sharing).
      const ns = String(body.namespace ?? "");
      if (scope.kind === "runner") {
        if (!ns.startsWith("d/")) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "cross_family_mint", runner_mints: "d/<packId>[/<agentId>]" }));
        }
        const segs = ns.slice(2).split("/").filter(Boolean);
        if (segs.length === 2) {
          const out = this.tokens.mint("deployment", ns, String(body.label ?? "runner-minted"));
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify(out));
        }
        if (segs.length === 1) {
          const out = this.tokens.mint("pod", ns, String(body.label ?? "runner-minted"));
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify(out));
        }
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "invalid_namespace", hint: "d/<packId> (pod) | d/<packId>/<agentId> (member)" }));
      }
      if (scope.kind === "platform") {
        // Extended (add-agent-memory-foundation): platform ALSO mints
        // deployment member tokens (d/<packId>/<agentId>) — the lane an
        // agent platform's member materialization uses — and MUST bind
        // root_owner at that moment (the oversight anchor). Person minting
        // stays as-is.
        //
        // Extended again (add-pack-memory-declaration, measured 2026-11-13):
        // platform also mints a ONE-segment `d/<packId>` **pod** token. That is
        // the credential a pack's declaration write needs: the root's policy row
        // belongs to `d-<pack>`, and a pod token can only reach the root it was
        // minted for (a non-platform token that NAMES a root is refused with
        // `rootKey_is_platform_seam_only`, so the namespace IS the scope).
        // This is strictly NARROWER than the two-segment mint platform already
        // holds for any pack, so it adds no reach; without it, `paas`'s
        // pack-memory landing could only write with the platform token, i.e.
        // with a credential that can reach every root — which that path
        // deliberately refuses to do.
        const segs = ns.slice(2).split("/").filter(Boolean);
        if (ns.startsWith("d/")) {
          if (segs.length === 1 && segs[0]) {
            const out = this.tokens.mint("pod", ns, String(body.label ?? "platform-minted"));
            res.writeHead(200, { "content-type": "application/json" });
            return void res.end(JSON.stringify(out));
          }
          if (segs.length !== 2 || !segs[0] || !segs[1]) {
            res.writeHead(400, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "invalid_namespace", hint: "platform mint: d/<packId> (pack root, pod) | d/<packId>/<agentId> with body.owner = u/<user>" }));
          }
          const owner = String(body.owner ?? "");
          if (!owner.startsWith("u/") || owner.split("/").length !== 2 || !owner.slice(2)) {
            res.writeHead(400, { "content-type": "application/json" });
            return void res.end(JSON.stringify({ error: "owner_required", hint: "deployment mint requires owner = u/<user> (the oversight anchor)" }));
          }
          const out = this.tokens.mint("deployment", ns, String(body.label ?? "platform-minted"));
          this.tokens.bindRootOwner(namespaceParts(ns).rootKey, owner.slice(2), `mint:${out.id}`);
          res.writeHead(200, { "content-type": "application/json" });
          return void res.end(JSON.stringify(out));
        }
        if (!ns.startsWith("u/")) {
          res.writeHead(403, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "cross_family_mint", platform_mints: "u/<user> | d/<packId> | d/<packId>/<agentId>" }));
        }
        if (ns.split("/").length !== 2 || !ns.slice(2)) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "invalid_namespace", hint: "u/<user>" }));
        }
        const out = this.tokens.mint("person", ns, String(body.label ?? "platform-minted"));
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify(out));
      }
      res.writeHead(403, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ error: "minting_face_forbidden", allowed: ["runner:deployment|pod", "platform:person|deployment"] }));
    }

    // Explicit owner binding for pre-existing roots (add-agent-memory-
    // foundation): the idempotent backfill gesture for roots minted before
    // root_owner existed. Platform-only, first binding wins — a rebind is a
    // no-op reporting the existing owner, never a silent rewrite.
    if (path === "/admin/bind-root-owner") {
      if (scope.kind !== "platform") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "platform_token_required" }));
      }
      const rootKey = String(body.rootKey ?? "");
      const owner = String(body.owner ?? "");
      if (!rootKey.startsWith("d-") || !owner.startsWith("u/") || owner.split("/").length !== 2 || !owner.slice(2)) {
        res.writeHead(400, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "invalid_binding", hint: "rootKey = d-<packId>, owner = u/<user>" }));
      }
      const out = this.tokens.bindRootOwner(rootKey, owner.slice(2), "admin:bind-root-owner");
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ rootKey, owner, ...out }));
    }

    // Operational snapshot (add-memory-metrics): one curl answers "is the
    // vector rung holding up, how slow is embed, is distillation yielding".
    // Runner/platform only — the counters carry root activity cadence.
    if (path === "/admin/metrics") {
      // POST per the admin face convention (mint/reindex/report); body unused.
      if (scope.kind !== "runner" && scope.kind !== "platform") {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "service_token_required" }));
      }
      // Vector scale is sampled AT READ TIME: a cached number would report
      // the state of the last reader, not the store (harden-memory-surfaces).
      sampleVectorsScale(this.vectorCountsByRoot());
      // Domain fill rates, per root (add-domain-memory-schema). Computed at read
      // time like the vector scale: a stale rate would tell an operator that a
      // domain is being used when nobody has written one since the last restart.
      // Per-root because each owner has its own database — an aggregate across
      // owners would average away the team that never adopted the vocabulary.
      const domainFill: Array<{ root: string; rates: Array<{ key: string; domain: string; filled: number; total: number; rate: number }> }> = [];
      for (const key of new Set<string>([...this.roots.keys(), ...this.discoverOwnerRoots()])) {
        try { domainFill.push({ root: key, rates: this.rootForKey(key).db.domainFillRates() }); } catch { /* unreadable root */ }
      }
      // Usage-signal distribution, per root (batch 1 of
      // memory-integration-with-product-lines). Read-time like domain_fill: a
      // cached number would describe the last reader, not the store.
      const usageSignal: Array<{ root: string; stats: ReturnType<StoreRoot["db"]["usageSignalStats"]> }> = [];
      for (const key of new Set<string>([...this.roots.keys(), ...this.discoverOwnerRoots()])) {
        try { usageSignal.push({ root: key, stats: this.rootForKey(key).db.usageSignalStats() }); } catch { /* unreadable root */ }
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ ...metricsSnapshot(), domain_fill: domainFill, usage_signal: usageSignal }));
    }

    if (path === "/admin/reindex") {
      const root = this.rootFor(scope);
      const count = root.db.reindexFromWiki(root.wikiDir);
      // us-mkf-single-truth.A2: rebuild the derived observations projection
      // from the wiki truth on every full reindex.
      rebuildDerivedObservations(root);
      // Self-check (optimize-yongyi-read-surfaces 3.2): the edge table is what
      // every read face consults to decide "retired". A short table hides the
      // wrong pages, so the rebuild fails loudly instead of serving a face
      // built from a half-populated derivation.
      const audit = root.db.supersedeEdgeAudit();
      if (!audit.ok) {
        res.writeHead(500, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "supersede_edge_audit_failed", reindexed: count, audit }));
      }
      // Domain-index audit (add-domain-memory-schema): the spec forbids "key in
      // the vocabulary, index missing", and until now nothing checked it — the
      // migration creates them unconditionally, so the two can only drift via a
      // stale dist or a half-run migration, and drift is exactly the case with
      // no symptom other than recall quietly scanning.
      const dIdx = root.db.domainIndexAudit();
      if (!dIdx.ok) {
        res.writeHead(500, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "domain_index_audit_failed", reindexed: count, audit: dIdx }));
      }
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ reindexed: count, supersede_edges: audit.edges, domain_indexes: dIdx.expected.length }));
    }

    // Rebuild every vector of one root under the sidecar's CURRENT model
    // (2026-10-28): switching the embedding model strands all existing
    // vectors — allPageVectors() filters by model, so history silently drops
    // out of recall. This is the deliberate-switch tool. Derived data only —
    // markdown truth untouched.
    //
    // Loss rule (2026-12-01): a vector is only ever replaced by a freshly
    // built one. The old store is never wiped — a failed batch or a page past
    // the cap keeps whatever vector it had (degraded recall beats no recall,
    // and a partial run must never shrink the corpus). A root with more pages
    // than the cap is refused (413) and nothing is written.
    if (path === "/admin/reembed") {
      let rootKey: string;
      if (scope.kind === "runner" || scope.kind === "platform") {
        rootKey = String(body.rootKey ?? "");
        if (!rootKey) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_required" }));
        }
      } else if (scope.kind === "person") {
        rootKey = namespaceParts(scope.namespace).rootKey;
      } else {
        res.writeHead(403, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ error: "service_token_required" }));
      }
      // Job status probe (POST {job_id}) — works for both sync-request callers
      // that opted into `async:true` and operators polling a long backfill.
      if (body.job_id) {
        const job = this.reembedJobs.get(String(body.job_id));
        if (!job || job.rootKey !== rootKey) {
          res.writeHead(404, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "job_not_found", job_id: String(body.job_id) }));
        }
        res.writeHead(200, { "content-type": "application/json" });
        return void res.end(JSON.stringify({
          job_id: job.id,
          status: job.status,
          rootKey: job.rootKey,
          mode: job.mode,
          started_at: job.startedAt,
          ...(job.finishedAt ? { finished_at: job.finishedAt } : {}),
          ...(job.result ? { result: job.result } : {}),
          ...(job.error ? { error: job.error } : {}),
        }));
      }
      const root = this.rootForKey(rootKey);
      // The shared implementation covers every recallable page type
      // (fact / experience / note / reference) and is also exposed as
      // `yongyi reembed --root <rootKey>`. See src/page-reembed.ts.
      const asyncMode = body.async === true || body.async === "true" || body.background === true || body.mode === "background";
      if (!asyncMode) {
        const out = await reembedRootPages(root, { rootKey, env: this.vectorEnv() });
        res.writeHead(out.status, { "content-type": "application/json" });
        return void res.end(JSON.stringify(out.body));
      }
      const onlyMissing = body.onlyMissing === true || body.onlyMissing === "true" || body.mode === "missing" || body.resume === true;
      let maxPages: number | undefined;
      if (body.maxPages !== undefined && body.maxPages !== "") {
        const n = Number(body.maxPages);
        if (!Number.isFinite(n) || n < 1) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "invalid_maxPages" }));
        }
        maxPages = Math.floor(n);
      }
      let batchSize: number | undefined;
      if (body.batchSize !== undefined && body.batchSize !== "") {
        const n = Number(body.batchSize);
        if (!Number.isFinite(n) || n < 1 || n > 64) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "invalid_batchSize" }));
        }
        batchSize = Math.floor(n);
      }
      // One running job per root: a second start returns the live job rather
      // than stacking concurrent re-embeds over the same rows.
      const existing = [...this.reembedJobs.values()].find((j) => j.rootKey === rootKey && j.status === "running");
      if (existing) {
        res.writeHead(202, { "content-type": "application/json" });
        return void res.end(JSON.stringify({ job_id: existing.id, status: existing.status, rootKey, mode: existing.mode, deduplicated: true }));
      }
      const id = `reembed-${randomUUID().slice(0, 8)}`;
      const job = {
        id,
        rootKey,
        status: "running" as const,
        mode: onlyMissing ? "missing" as const : "all" as const,
        maxPages,
        batchSize,
        startedAt: new Date().toISOString(),
      };
      this.reembedJobs.set(id, job);
      // Keep the map bounded (finished jobs only).
      if (this.reembedJobs.size > 50) {
        for (const [k, j] of this.reembedJobs) {
          if (j.status !== "running") this.reembedJobs.delete(k);
          if (this.reembedJobs.size <= 50) break;
        }
      }
      void this.runReembedJob(job, root);
      res.writeHead(202, { "content-type": "application/json" });
      return void res.end(JSON.stringify({ job_id: id, status: "running", rootKey, mode: job.mode }));
    }

    // Memory report for one root: the grants that reach into it (with their
    // token identities) and the root's recent write audit. Persons and data
    // tokens see their own root; runner/platform may name any root (ops).
    if (path === "/admin/report") {
      let rootKey: string;
      if (scope.kind === "runner" || scope.kind === "platform") {
        rootKey = String(body.rootKey ?? "");
        if (!rootKey) {
          res.writeHead(400, { "content-type": "application/json" });
          return void res.end(JSON.stringify({ error: "rootKey_required" }));
        }
      } else {
        rootKey = namespaceParts(scope.namespace).rootKey;
      }
      const root = this.rootForKey(rootKey);
      res.writeHead(200, { "content-type": "application/json" });
      return void res.end(JSON.stringify({
        rootKey,
        grants: this.tokens.grantsForRoot(rootKey),
        recent_writes: root.db.recentWrites(50),
        oversight_reads: root.db.recentOversightReads(20),
        distill: this.tokens.distillBudgetRows(rootKey),
      }));
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found", path }));
  }
}
