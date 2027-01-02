#!/usr/bin/env node
// YongYi entry: `serve` (default), `token mint|list|revoke`, `reindex`,
// `connect|disconnect|hook` (add-yongyi-complete-solution).

import { Service } from "./http.js";
import { TokenStore } from "./auth.js";
import { StoreRoot } from "./store.js";
import { acquireInstanceLock } from "./instance-lock.js";
import { createBuiltinPluginRegistry, PresetRegistry, PresetRuntime } from "./plugins/presets.js";
import { runStorageDoctor, runStoragePrune } from "./storage-doctor.js";
import { runConnect, runDisconnect, runHook, runObserveReplay } from "./connect/cli.js";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { validateMemoryProfile } from "./memory-profile.js";
import { indexCodeRepo, CodeVectorModelConflictError } from "./code-index.js";
import { reembedRootPages } from "./page-reembed.js";
import { evaluateCodeRecall, loadCodeEvalDataset } from "./code-eval.js";
import { profileEmbedFromEnv } from "./profile-recall.js";
import { aggregateDomainReport, aggregateDomainSemanticReport, evaluateDomain, loadDomainEvalDataset } from "./domain-eval.js";
import { loadEvalMatrix } from "./eval-matrix.js";
import { createHash } from "node:crypto";
import { join } from "node:path";

function dataDir(): string {
  return process.env.FD_MEMORY_DATA || process.env.HOME + "/Library/Application Support/fd-memory";
}

function pepper(): string {
  return process.env.FD_MEMORY_PEPPER ?? "fd-memory-dev-pepper";
}

const cmd = process.argv[2] ?? "serve";

if (cmd === "--help" || cmd === "help") {
  console.log(`yongyi (永忆) — long-term working-memory service
usage:
  yongyi serve [--port N]        start the HTTP service (default)
  yongyi token mint --kind deployment|person|runner|platform --namespace <ns|*> [--label L]
  yongyi token list
  yongyi token revoke --id <id>
  yongyi feed create --source <root> --label <label> --slice <json> [--mode ro] [--expires-at <iso>] --user <user>
  yongyi feed list --user <user>
  yongyi feed revoke --id <id> --user <user>
  yongyi feed rotate --id <id> --user <user>
  yongyi connect <harness> --url U --as user [--project P] [--dir D]
      harness: claude-code|zcode|workbuddy|gemini-cli|qwen|hermes|openclaw|opencode|pi|trae|qoder|mcp|dify|coze
  yongyi disconnect <harness>
  yongyi hook <harness> <event>      stdin: hook event JSON (capture; spools locally when the service is down)
yongyi observe-replay              deliver the local observe spool after an outage
  yongyi replay --root <rootKey>     rebuild observations index from the append-only log
  yongyi storage-doctor [--root <rootKey>]              check storage invariants (non-zero exit on violation)
  yongyi storage-doctor prune [--apply] [--root <rootKey>]  evict over-bound observations (dry-run unless --apply)
  yongyi plugin list [--json]                            list built-in plugins and health
  yongyi preset list|get|set <preset-id>                  inspect or switch memory presets
  yongyi memory-profile list --root <rootKey>             list declared domain memory profiles
  yongyi memory-profile validate <file>                   validate a domain memory recipe file (memory-profile/1)
  yongyi memory-profile declare <file> --root <rootKey>   declare (or replace) a profile from a recipe file
  yongyi reembed --root <rootKey> [--max-pages N] [--batch N] [--resume]   re-embed page_vectors (fact/experience/note/reference); --resume skips pages with a vector and commits per batch
  yongyi code-index <repoDir> --root <rootKey> [--repo <name>] [--embed] [--reembed]   index a repository's symbol graph (code-repo profiles)
  yongyi code-eval <dataset.json> --root <rootKey> [--k 10] [--budget 2000] [--embed] [--graph-ranking ego|ppr|legacy] [--graph-weight W] [--as-of ISO] [--out report.json]   code retrieval ablation
  yongyi domain-eval <dataset.json> [--k 5] [--recipe-dir docs/memory-recipes] [--out report.json] [--semantic --semantic-out report.json]   five-domain recipe recall (+ semantic vector face) eval
  yongyi eval-matrix [--longmemeval FILE] [--domain FILE] [--domain-qa FILE] [--code FILE] [--out report.json]   normalize report families into one coverage matrix
  yongyi import claude-code|zcode|summary --root <rootKey> [--project P] [--dry-run] [--batch N] [--profile light|full] [--yes]
  yongyi import-retract --root <rootKey> --harness <claude-code|zcode|summary> [--dry-run]
  yongyi index --root <rootKey> [--project P]   sync cross-harness memory index
  yongyi deliver --root <rootKey> --project P --file <instructionFile> [--off] [--limit N]
env:
  FD_MEMORY_DATA     data directory (default ~/Library/Application Support/fd-memory)
  FD_MEMORY_PEPPER   token hash pepper (set this in production)
  FD_MEMORY_PORT     listen port (default 49375)
  FD_MEMORY_HOST     bind host (default 127.0.0.1; containers set 0.0.0.0)`);
  process.exit(0);
}

mkdirSync(dataDir(), { recursive: true });

if (cmd === "serve") {
  const port = Number(process.env.FD_MEMORY_PORT ?? argValue("--port") ?? 49375);
  // One data dir = one writer (bounded-memory-storage-growth). A second live
  // instance on the same data dir is refused with the holder's PID/port.
  let lock: ReturnType<typeof acquireInstanceLock>;
  try {
    lock = acquireInstanceLock(dataDir(), port);
  } catch (e) {
    console.error((e as Error).message);
    process.exit(1);
  }
  const release = () => lock.release();
  process.on("exit", release);
  process.on("SIGINT", () => { release(); process.exit(0); });
  process.on("SIGTERM", () => { release(); process.exit(0); });
  new Service({ dataDir: dataDir(), port, host: process.env.FD_MEMORY_HOST ?? "127.0.0.1", pepper: pepper() }).listen();
} else if (cmd === "storage-doctor") {
  const sub = process.argv[3];
  const rootArg = argValue("--root");
  const rootKeys = rootArg ? [rootArg] : undefined;
  if (sub === "prune") {
    const apply = process.argv.includes("--apply");
    // Fix C: prune is a writer. It MUST hold the same single-writer lock as
    // `serve` so it can never run concurrently with a live server on the same
    // data dir. (The server performs retention in-process; this CLI path is for
    // a stopped service / maintenance window.)
    let lock: ReturnType<typeof acquireInstanceLock>;
    try {
      lock = acquireInstanceLock(dataDir());
    } catch (e) {
      console.log(JSON.stringify({
        skipped: String((e as Error).message),
        hint: "the running service performs retention in-process; stop it to prune from the CLI",
      }));
      process.exit(0);
    }
    try {
      const rep = runStoragePrune(dataDir(), { apply, rootKeys });
      console.log(JSON.stringify(rep, null, 1));
      if (!apply) console.error("(dry run — pass --apply to archive)");
    } finally {
      lock.release();
    }
  } else {
    const rep = runStorageDoctor(dataDir(), { rootKeys });
    console.log(JSON.stringify(rep, null, 1));
    if (!rep.ok) process.exit(1);
  }
} else if (cmd === "token") {
  const store = new TokenStore(dataDir() + "/tokens.db", pepper());
  const sub = process.argv[3];
  if (sub === "mint") {
    const kind = argValue("--kind") as "deployment" | "person" | "runner" | "platform";
    const namespace = argValue("--namespace");
    const label = argValue("--label");
    if (!kind || !namespace || !["deployment", "person", "runner", "platform"].includes(kind)) {
      console.error("usage: token mint --kind deployment|person|runner|platform --namespace <ns|*> [--label L]");
      process.exit(2);
    }
    if (kind === "deployment" && !namespace.startsWith("d/")) {
      console.error("deployment tokens must bind a d/<packId>/<agentId> namespace");
      process.exit(2);
    }
    if (kind === "person" && !namespace.startsWith("u/")) {
      console.error("person tokens must bind a u/<user> namespace");
      process.exit(2);
    }
    if (kind === "runner" && namespace !== "*") {
      console.error("runner tokens use --namespace * (capture-only, any d/ target)");
      process.exit(2);
    }
    if (kind === "platform" && namespace !== "*") {
      console.error("platform tokens use --namespace * (minting-only, mints u/ person tokens)");
      process.exit(2);
    }
    const out = store.mint(kind, namespace, label);
    console.log(JSON.stringify(out, null, 1));
  } else if (sub === "list") {
    console.log(JSON.stringify(store.list(), null, 1));
  } else if (sub === "revoke") {
    const id = argValue("--id");
    if (!id) { console.error("usage: token revoke --id <id>"); process.exit(2); }
    console.log(JSON.stringify({ revoked: store.revoke(id) }));
  } else {
    console.error("token subcommand: mint|list|revoke");
    process.exit(2);
  }
} else if (cmd === "feed") {
  const store = new TokenStore(dataDir() + "/tokens.db", pepper());
  const sub = process.argv[3];
  if (sub === "create") {
    const sourceRoot = argValue("--source");
    const label = argValue("--label");
    const sliceStr = argValue("--slice");
    const mode = argValue("--mode") ?? "ro";
    const expiresAt = argValue("--expires-at");
    const user = argValue("--user") ?? "unknown";
    if (!sourceRoot || !label || !sliceStr) {
      console.error("usage: feed create --source <root> --label <label> --slice <json> [--mode ro] [--expires-at <iso>] --user <user>");
      process.exit(2);
    }
    const slice = JSON.parse(sliceStr);
    const feed = store.createFeed("u/" + user, sourceRoot, label, slice, mode, expiresAt);
    console.log(JSON.stringify({ feed: { id: feed.id, label, source_root: sourceRoot, slice }, key: feed.token }, null, 1));
  } else if (sub === "list") {
    const user = argValue("--user");
    if (!user) { console.error("usage: feed list --user <user>"); process.exit(2); }
    const feeds = store.listFeeds("u/" + user);
    console.log(JSON.stringify({ feeds: feeds.map(f => ({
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
    })) }, null, 1));
  } else if (sub === "revoke") {
    const id = argValue("--id");
    const user = argValue("--user");
    if (!id || !user) { console.error("usage: feed revoke --id <id> --user <user>"); process.exit(2); }
    console.log(JSON.stringify({ revoked: store.deleteFeed(id, "u/" + user) }));
  } else if (sub === "rotate") {
    const id = argValue("--id");
    const user = argValue("--user");
    if (!id || !user) { console.error("usage: feed rotate --id <id> --user <user>"); process.exit(2); }
    const rotated = store.rotateFeed(id, "u/" + user);
    if (!rotated) { console.error("feed not found"); process.exit(2); }
    console.log(JSON.stringify({ feed: { id }, key: rotated.token }, null, 1));
  } else {
    console.error("feed subcommand: create|list|revoke|rotate");
    process.exit(2);
  }
} else if (cmd === "plugin" || cmd === "preset") {
  const sub = process.argv[3] ?? "list";
  const config = {
    presetId: process.env.FD_MEMORY_MODE ?? "agent-work",
    pluginId: "cli",
    options: {},
    dataDir: dataDir(),
    rootKey: "u-cli",
    identity: { kind: "system", namespace: "*" },
  };
  if (cmd === "plugin" && sub === "list") {
    const registry = createBuiltinPluginRegistry(config);
    const health = await registry.healthCheckAll();
    console.log(JSON.stringify({
      plugins: registry.list().map((p) => ({
        id: p.name,
        type: p.type,
        version: p.version,
        health: health.get(p.name)?.healthy ? "healthy" : "unhealthy",
      })),
      currentPreset: config.presetId,
    }, null, 1));
  } else if (cmd === "preset" && sub === "list") {
    console.log(JSON.stringify(new PresetRegistry().list().map((p) => ({id: p.id, name: p.name, version: p.version})), null, 1));
  } else if (cmd === "preset" && sub === "get") {
    const preset = new PresetRegistry().resolve(argValue("--id") ?? config.presetId);
    console.log(JSON.stringify(preset, null, 1));
  } else if (cmd === "preset" && sub === "set") {
    const target = process.argv[4];
    if (!target) { console.error("usage: yongyi preset set <preset-id>"); process.exit(2); }
    const started = Date.now();
    const runtime = new PresetRuntime(new PresetRegistry(), createBuiltinPluginRegistry(config), config);
    await runtime.switch(target);
    console.log(`Switched to ${target} in ${((Date.now() - started) / 1000).toFixed(1)}s`);
  } else {
    console.error(`unknown ${cmd} subcommand: ${sub}`);
    process.exit(2);
  }
} else if (cmd === "memory-profile") {
  // Domain memory profiles as data (us-mkf-domain-memory-profiles /
  // us-mkf-memory-recipes): list, validate, or declare a recipe file.
  //   yongyi memory-profile list --root <rootKey>
  //   yongyi memory-profile validate <file.profile.json>
  //   yongyi memory-profile declare <file.profile.json> --root <rootKey>
  const sub = process.argv[3] ?? "list";
  if (sub === "validate") {
    const file = process.argv[4];
    if (!file) { console.error("usage: yongyi memory-profile validate <file.profile.json>"); process.exit(2); }
    const v = validateMemoryProfile(JSON.parse(readFileSync(file, "utf8")));
    if (!v.ok) { console.log(JSON.stringify({ valid: false, errors: v.errors }, null, 1)); process.exit(1); }
    console.log(JSON.stringify({ valid: true, profile: v.profile }, null, 1));
  } else if (sub === "list") {
    const rootKey = argValue("--root");
    if (!rootKey) { console.error("usage: yongyi memory-profile list --root <rootKey>"); process.exit(2); }
    const root = new StoreRoot(dataDir(), rootKey);
    console.log(JSON.stringify({ profiles: root.listMemoryProfiles() }, null, 1));
  } else if (sub === "declare") {
    const file = process.argv[4];
    const rootKey = argValue("--root");
    if (!file || !rootKey) { console.error("usage: yongyi memory-profile declare <file.profile.json> --root <rootKey>"); process.exit(2); }
    const root = new StoreRoot(dataDir(), rootKey);
    try {
      const declared = root.declareMemoryProfile(JSON.parse(readFileSync(file, "utf8")));
      console.log(JSON.stringify({ declared: true, profile: declared }, null, 1));
    } catch (e) {
      const eo = e as { code?: string; errors?: unknown };
      if (eo.code === "memory_profile_invalid") {
        console.log(JSON.stringify({ declared: false, error: "memory_profile_invalid", errors: eo.errors ?? [] }, null, 1));
        process.exit(1);
      }
      throw e;
    }
  } else {
    console.error("memory-profile subcommand: list|validate|declare");
    process.exit(2);
  }
} else if (cmd === "reembed") {
  // Page-level page_vectors backfill / rebuild (same implementation as
  // POST /admin/reembed). Keeps old vectors on failure; refuses over the cap.
  //   yongyi reembed --root <rootKey> [--max-pages N]
  const rootKey = argValue("--root");
  if (!rootKey) { console.error("usage: yongyi reembed --root <rootKey> [--max-pages N] [--batch N] [--resume]"); process.exit(2); }
  if (process.env.FD_MEMORY_EMBED === "off" || !process.env.FD_MEMORY_DISTILLER_URL) {
    console.error("reembed needs FD_MEMORY_DISTILLER_URL (+ DISTILLER_SHARED_TOKEN) and FD_MEMORY_EMBED not off");
    process.exit(2);
  }
  const maxArg = argValue("--max-pages");
  const batchArg = argValue("--batch");
  const resume = process.argv.includes("--resume");
  const onlyMissing = resume || process.argv.includes("--only-missing");
  const root = new StoreRoot(dataDir(), rootKey);
  const out = await reembedRootPages(root, {
    rootKey,
    ...(maxArg !== undefined ? { maxPages: Number(maxArg) } : {}),
    ...(batchArg !== undefined ? { batchSize: Number(batchArg) } : {}),
    ...(onlyMissing ? { onlyMissing: true } : {}),
    ...(resume ? { perBatchCommit: true } : {}),
    // Resume mode skips a failing batch and moves on (a later --resume retries
    // the missing pages); non-resume CLI runs split a failed batch in half.
    splitOnFailure: !resume,
    log: { warn: (m: string) => console.error(m), info: (m: string) => console.error(m) },
  });
  console.log(JSON.stringify(out.body, null, 1));
  process.exit(out.status === 200 && (!resume || out.body.failed === 0) ? 0 : 1);
} else if (cmd === "code-index") {
  // Code symbol graph index (us-mkf-code-memory): us-mkf-code-memory.
  //   yongyi code-index <repoDir> --root <rootKey> [--repo <name>] [--embed] [--reembed]
  const dir = process.argv[3];
  const rootKey = argValue("--root");
  if (!dir || !rootKey) { console.error("usage: yongyi code-index <repoDir> --root <rootKey> [--repo <name>] [--embed] [--reembed]"); process.exit(2); }
  const reembed = process.argv.includes("--reembed");
  // --reembed re-embeds every symbol, so it implies the embedding provider even without --embed.
  const wantEmbed = process.argv.includes("--embed") || reembed;
  const embed = wantEmbed ? profileEmbedFromEnv() : null;
  if (wantEmbed && !embed) {
    console.error("--embed/--reembed needs FD_MEMORY_DISTILLER_URL (+ DISTILLER_SHARED_TOKEN) and FD_MEMORY_EMBED not off");
    process.exit(2);
  }
  const root = new StoreRoot(dataDir(), rootKey);
  try {
    const stats = await indexCodeRepo(root, dir, { repo: argValue("--repo"), embed, reembed });
    console.log(JSON.stringify({ indexed: true, ...stats }, null, 1));
    if (stats.vectorError) {
      // A reembed that could not finish leaves the old vectors untouched; say so loudly and fail.
      console.error(`code-index --reembed aborted, old vectors kept: ${stats.vectorError}`);
      process.exitCode = 1;
    }
  } catch (e) {
    if (e instanceof CodeVectorModelConflictError) {
      console.error(`code-index --reembed refused (${e.code}): ${e.message}`);
      console.error(`  dominantModel=${e.dominantModel} requestedModel=${e.requestedModel}; no vectors were deleted`);
      process.exit(1);
    }
    throw e;
  }
} else if (cmd === "code-eval") {
  // Code retrieval ablation (us-mkf-code-memory A3):
  //   yongyi code-eval <dataset.json> --root <rootKey> [--k 10] [--budget 2000] [--embed] [--as-of ISO] [--out report.json]
  const file = process.argv[3];
  const rootKey = argValue("--root");
  if (!file || !rootKey) { console.error("usage: yongyi code-eval <dataset.json> --root <rootKey> [--k 10] [--budget 2000] [--embed] [--graph-ranking ego|ppr|legacy] [--graph-weight W] [--as-of ISO] [--out report.json]"); process.exit(2); }
  const dataset = loadCodeEvalDataset(file);
  const k = Number(argValue("--k") ?? 10) || 10;
  const budget = Number(argValue("--budget") ?? 2000) || 2000;
  const embed = process.argv.includes("--embed") ? profileEmbedFromEnv() : null;
  if (process.argv.includes("--embed") && !embed) {
    console.error("--embed needs FD_MEMORY_DISTILLER_URL (+ DISTILLER_SHARED_TOKEN) and FD_MEMORY_EMBED not off");
    process.exit(2);
  }
  const graphRankingRaw = argValue("--graph-ranking");
  if (graphRankingRaw && !["ego", "ppr", "legacy"].includes(graphRankingRaw)) {
    console.error("--graph-ranking must be ego, ppr or legacy");
    process.exit(2);
  }
  const graphWeightRaw = argValue("--graph-weight");
  const graphWeight = graphWeightRaw !== undefined ? Number(graphWeightRaw) : undefined;
  if (graphWeightRaw !== undefined && (!Number.isFinite(graphWeight) || graphWeight! < 0)) {
    console.error("--graph-weight must be a non-negative number");
    process.exit(2);
  }
  const root = new StoreRoot(dataDir(), rootKey);
  const report = await evaluateCodeRecall(root, {
    repo: dataset.repo,
    cases: dataset.cases,
    k,
    budget,
    embed,
    asOf: argValue("--as-of"),
    graphRanking: graphRankingRaw as "ego" | "ppr" | "legacy" | undefined,
    graphWeight,
  });
  const outPath = argValue("--out");
  if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 1));
} else if (cmd === "domain-eval") {
  // Domain memory recipe evaluation (`memory-domain-eval/1`): ingest a
  // provenance-pinned corpus snapshot, declare the shipped recipe in an
  // isolated root and measure profile-filtered keyword recall metrics.
  const file = process.argv[3];
  if (!file) { console.error("usage: yongyi domain-eval <dataset.json> [--k 5] [--recipe-dir docs/memory-recipes] [--out report.json]"); process.exit(2); }
  const k = Number(argValue("--k") ?? 5) || 5;
  const recipeDir = argValue("--recipe-dir") ?? join(process.cwd(), "docs", "memory-recipes");
  const dataset = loadDomainEvalDataset(file);
  const datasetSha = createHash("sha256").update(readFileSync(file)).digest("hex");
  const semanticFlag = process.argv.includes("--semantic") || process.argv.includes("--semantic-out");
  const embed = semanticFlag ? profileEmbedFromEnv() : null;
  if (semanticFlag && !embed) {
    console.error("--semantic needs an embed lane: set FD_MEMORY_DISTILLER_URL (and DISTILLER_SHARED_TOKEN) with FD_MEMORY_EMBED not off");
    process.exit(2);
  }
  const domains = [];
  for (const d of dataset.domains) {
    const recipe = JSON.parse(readFileSync(join(recipeDir, `${d.profile}.profile.json`), "utf8"));
    domains.push(await evaluateDomain(datasetSha, d, recipe, { k, ...(embed ? { embed } : {}) }));
  }
  const report = aggregateDomainReport(datasetSha, k, domains);
  const outPath = argValue("--out");
  if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2));
  if (semanticFlag) {
    const sem = aggregateDomainSemanticReport(datasetSha, k, domains);
    if (!sem) { console.error("domain-eval: no semantic_cases in dataset — semantic report not written"); process.exit(2); }
    const semOut = argValue("--semantic-out");
    if (semOut) writeFileSync(semOut, JSON.stringify(sem, null, 2));
    console.error(`domain-eval semantic: ${sem.aggregate.questions} questions, hit@1=${sem.aggregate.hit_at_1.toFixed(3)}, hit@${k}=${sem.aggregate.hit_at_k.toFixed(3)}, mrr=${sem.aggregate.mrr.toFixed(3)} (model=${sem.embedding_model})`);
  }
  console.log(JSON.stringify(report, null, 1));
} else if (cmd === "eval-matrix") {
  // Cross-domain evaluation matrix (`memory-eval-matrix/1`): a pure report
  // normalizer over LongMemEval QA, domain retrieval and code retrieval.
  const existing = (p: string) => {
    try { readFileSync(p); return true; } catch { return false; }
  };
  const longmemeval =
    argValue("--longmemeval") ??
    (existing("bench/longmemeval-s-qa-k10-report.json")
      ? "bench/longmemeval-s-qa-k10-report.json"
      : "bench/longmemeval-s-qa-report.json");
  const domain = argValue("--domain") ?? "bench/domain-eval-report.json";
  const domainQa = argValue("--domain-qa") ?? "bench/domain-qa-report.json";
  const code = argValue("--code") ?? "bench/code-memory-live-vector-report.json";
  const domainSemantic = argValue("--domain-semantic") ?? "bench/domain-eval-semantic-report.json";
  const financeRecompute = argValue("--finance-recompute") ?? "bench/finance-recompute-report.json";
  const financeNotes = argValue("--finance-notes") ?? "bench/finance-notes-report.json";
  const report = loadEvalMatrix({
    longMemoryQa: existing(longmemeval) ? longmemeval : undefined,
    domainRetrieval: existing(domain) ? domain : undefined,
    domainQa: existing(domainQa) ? domainQa : undefined,
    codeRetrieval: existing(code) ? code : undefined,
    domainSemanticRetrieval: existing(domainSemantic) ? domainSemantic : undefined,
    financeRecompute: existing(financeRecompute) ? financeRecompute : undefined,
    financeNotes: existing(financeNotes) ? financeNotes : undefined,
  });
  const outPath = argValue("--out");
  if (outPath) writeFileSync(outPath, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 1));
} else if (cmd === "replay") {
  // Rebuild the observations index from the append-only JSONL truth. This is
  // the recovery path for "the SQLite index was lost / went out of sync" —
  // the log under <project>/observations/_log/ is the source of record.
  const rootKey = argValue("--root");
  if (!rootKey) {
    console.error("usage: yongyi replay --root <rootKey>");
    console.error("  rebuilds the observations index from <wiki>/<project>/observations/_log/*.jsonl");
    process.exit(2);
  }
  const root = new StoreRoot(dataDir(), rootKey);
  const out = root.db.replayObservationsFromLog(root.wikiDir);
  console.log(JSON.stringify({ rootKey, logFiles: out.projects, rows: out.rows }));
} else if (cmd === "import") {
  // Import historical memory from an AI harness's local storage.
  //   yongyi import claude-code --root <rootKey> [--project P] [--dry-run]
  //                             [--dir <projectsDir>] [--batch N] [--pause MS]
  const harness = process.argv[3];
  if (harness !== "claude-code" && harness !== "zcode" && harness !== "summary") {
    console.error("usage: yongyi import claude-code|zcode|summary --root <rootKey> [--project P] [--dry-run]");
    console.error("  summary = harness's distilled memory layer (memories/**.md)");
    console.error("  (Cursor / Codex extractors are not implemented yet)");
    process.exit(2);
  }
  const rootKey = argValue("--root");
  if (!rootKey) {
    console.error(`usage: yongyi import ${harness} --root <rootKey> [--project P] [--dry-run]`);
    process.exit(2);
  }
  const project = argValue("--project") ?? "default";
  const dryRun = process.argv.includes("--dry-run");
  // Profile gate (add-harness-memory-import 2.3): `full` is the "不过滤" mode
  // the spec refuses to run silently — it turns every extracted turn into a
  // candidate, so on an 84 万-row source it would recreate the lock outage the
  // whole import design exists to avoid. Unconfirmed, it is refused WITH an
  // estimate of what it would write; --yes is the explicit confirmation.
  const profileArg = argValue("--profile") ?? "light";
  if (profileArg !== "light" && profileArg !== "full") {
    console.error("--profile must be light (rule-filtered, default) or full (unfiltered, requires --yes)");
    process.exit(2);
  }
  const profile = profileArg as "light" | "full";
  const yes = process.argv.includes("--yes");
  const batchSize = Number(argValue("--batch") ?? 200);
  const batchPauseMs = Number(argValue("--pause") ?? 200);
  const limitArg = argValue("--limit");
  const limit = limitArg ? Number(limitArg) : undefined;

  const projectsDir = argValue("--dir") ?? process.env.HOME + "/.claude/projects";
  const memoryRoot = argValue("--memory-root") ?? process.env.HOME + "/.zcode/cli/memories/projects/finddata-e7fc7cd97a773655/memory";
  const dbPath = argValue("--db") ?? process.env.HOME + "/.zcode/cli/db/db.sqlite";

  const root = new StoreRoot(dataDir(), rootKey);
  import("./connect/import/orchestrator.js")
    .then(async (m) => {
      const rules = m.rulesForProfile(profile);

      // Full profile without confirmation: refuse with an estimate, computing
      // it WITHOUT stamping the source ledger (a refusal must leave no state
      // that changes what the confirmed rerun would do).
      if (m.fullProfileNeedsConfirmation(profile, yes) && !dryRun) {
        const est =
          harness === "summary"
            ? m.planSummaryImport(root, { memoryRoot, project, stamp: false })
            : harness === "zcode"
              ? m.planZcodeImport(root, { dbPath, limit, project, rules, stamp: false })
              : m.planClaudeImport(root, { projectsDir, project, rules, stamp: false });
        console.log(
          JSON.stringify(
            {
              refused: "profile full writes every extracted turn — pass --yes to confirm",
              profile,
              harness,
              scanned: est.scanned,
              filtered: est.filtered,
              alreadyImported: est.alreadyImported,
              duplicateContent: est.duplicateContent,
              estimatedWrites: est.estimatedWrites,
              hint: "preview with --dry-run, or re-run with --yes to execute",
            },
            null,
            1,
          ),
        );
        console.error(
          `拒绝：--profile full 不过滤，将全量写入约 ${est.estimatedWrites} 条（扫描 ${est.scanned.turns} 条）。确认执行请显式加 --yes。`,
        );
        process.exit(1);
      }

      const plan =
        harness === "summary"
          ? m.planSummaryImport(root, { memoryRoot, project })
          : harness === "zcode"
            ? m.planZcodeImport(root, { dbPath, limit, project, rules })
            : m.planClaudeImport(root, { projectsDir, project, rules });

      if (dryRun) {
        console.log(JSON.stringify(plan, null, 1));
        console.log("\n(dry run — nothing written)");
        return;
      }

      const res =
        harness === "summary"
          ? await m.runSummaryImport(root, project, { memoryRoot, batchSize, batchPauseMs, project })
          : harness === "zcode"
            ? await m.runZcodeImport(root, project, { dbPath, limit, batchSize, batchPauseMs, project, rules })
            : await m.runClaudeImport(root, project, { projectsDir, batchSize, batchPauseMs, project, rules });
      console.log(
        JSON.stringify(
          {
            harness: res.plan.harness,
            scanned: res.plan.scanned,
            filtered: res.plan.filtered,
            alreadyImported: res.plan.alreadyImported,
            duplicateContent: res.plan.duplicateContent,
            written: res.written,
            degraded: res.degraded,
            batches: res.batches,
          },
          null,
          1,
        ),
      );
    })
    .catch((e: unknown) => fail(e));
} else if (cmd === "import-retract") {
  // Take back everything one harness imported, and nothing else.
  //   yongyi import-retract --root <rootKey> --harness <claude-code|zcode|summary> [--dry-run]
  //
  // Why a sibling command instead of `import <harness> --retract`: the import
  // branch resolves a source, a profile and a plan before it writes anything, and
  // retract has none of those inputs — bolting it on would make every one of them
  // optional-in-one-direction and ambiguous. The two acts share a write path
  // (StoreRoot.retractObservations), which is where the sharing belongs.
  const rk = argValue("--root");
  const target = argValue("--harness");
  if (!rk || !target) {
    console.error("usage: yongyi import-retract --root <rootKey> --harness <claude-code|zcode|summary> [--dry-run]");
    console.error("  withdraws every page and observation that harness imported; source files are never touched");
    process.exit(2);
  }
  const retractRoot = new StoreRoot(dataDir(), rk);
  import("./connect/import/retract.js")
    .then((m) => {
      const report = m.retractHarness(retractRoot, {
        harness: target,
        dryRun: process.argv.includes("--dry-run"),
      });
      console.log(JSON.stringify(report, null, 1));
      if (report.dryRun) console.error("(dry run — nothing written)");
    })
    .catch((e: unknown) => fail(e));
} else if (cmd === "index") {
  // Sync the cross-harness memory index (see MEMORY-ARCHITECTURE.md).
  //   yongyi index --root <rootKey> [--project P]
  // Reads every harness's own memory files (ZCode / Claude Code), stores only
  // their descriptions here, and leaves the bodies at their source. Incremental
  // by content hash, so a scheduled run costs ~0.1 s when nothing changed.
  const rootKey = argValue("--root");
  if (!rootKey) {
    console.error("usage: yongyi index --root <rootKey> [--project P]");
    process.exit(2);
  }
  const project = argValue("--project") ?? "default";
  const root = new StoreRoot(dataDir(), rootKey);
  import("./connect/index/sync.js")
    .then((m) => {
      const r = m.syncIndex(root, project);
      console.log(
        JSON.stringify(
          {
            scanned: r.scanned.indexed,
            byHarness: r.scanned.byHarness,
            written: r.written,
            unchanged: r.unchanged,
            removed: r.removed,
            descriptionTokens: Math.round(r.scanned.descriptionBytes / 3),
          },
          null,
          1,
        ),
      );
    })
    .catch((e: unknown) => fail(e));
} else if (cmd === "deliver") {
  // Put project memories where a harness already looks (managed block in its
  // instruction file). Never touches the harness's conversation store.
  //   yongyi deliver --root <rootKey> --project P --file <path> [--off] [--limit N]
  const rootKey = argValue("--root");
  const project = argValue("--project");
  const file = argValue("--file");
  if (!rootKey || !project || !file) {
    console.error("usage: yongyi deliver --root <rootKey> --project P --file <instructionFile> [--off] [--limit N] [--max-chars N]");
    console.error("  writes a managed block into a file the harness already reads");
    console.error("  (CLAUDE.md / AGENTS.md); never modifies conversation history.");
    process.exit(2);
  }
  const root = new StoreRoot(dataDir(), rootKey);
  import("./connect/import/deliver.js")
    .then(async (m) => {
      const res = await m.deliverAndRecord(
        root,
        { id: "cli", file, format: "markdown" },
        {
          project,
          off: process.argv.includes("--off"),
          limit: Number(argValue("--limit") ?? 50),
          maxChars: Number(argValue("--max-chars") ?? 8000),
        },
      );
      console.log(JSON.stringify(res, null, 1));
    })
    .catch((e: unknown) => fail(e));
} else if (cmd === "connect") {
  runConnect(process.argv.slice(3)).catch((e: unknown) => fail(e));
} else if (cmd === "disconnect") {
  try {
    runDisconnect(process.argv.slice(3));
  } catch (e) {
    fail(e);
  }
} else if (cmd === "hook") {
  runHook(process.argv.slice(3), readStdin).catch((e: unknown) => fail(e));
} else if (cmd === "observe-replay") {
  runObserveReplay().catch((e: unknown) => fail(e));
} else {
  console.error(`unknown command: ${cmd} (see --help)`);
  process.exit(2);
}

function fail(e: unknown): never {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(1);
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function argValue(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
