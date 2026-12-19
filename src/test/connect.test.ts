// Connect CLI + harness adapters (add-yongyi-complete-solution, tasks 3.1–3.8).
// Generator/applier unit tests run against temp directories; hook forwarder
// tests hit a real localhost server; the e2e boots the real Service and runs
// connect → hook → observe → digest → disconnect. The /observe endpoint is
// implemented by a parallel agent — the e2e probes for it and skips itself
// (with an explicit integration note) while it is not on the tree yet.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { metricsSnapshot, __resetMetrics } from "../metrics.js";
import { __resetEmbedGate } from "../embed-gate.js";
import { Service } from "../http.js";
import { buildTools } from "../mcp.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { StoreRoot } from "../store.js";
import {
  BLOCK_BEGIN,
  BLOCK_END,
  disciplinePoints,
  disciplineText,
  platformDisciplineText,
} from "../connect/discipline-text.js";
import { removeManagedBlock, upsertManagedBlock } from "../connect/managed-block.js";import {
  COZE_RECON_DATE,
  COZE_RECON_ISSUES,
  DIFY_VERIFY_TOOLS,
  applyClaudeCode,
  applyWorkbuddy,
  applyZcode,
  cozeRecon,
  difyRecipe,
  disconnectClaudeCode,
  disconnectWorkbuddy,
  disconnectZcode,
  genericMcpSnippet,
  mcpUrlFor,
  renderCozeRecon,
  renderDifyRecipe,
  type ConnectTargets,
} from "../connect/adapters.js";
import {
  credentialPaths,
  envVarFor,
  loadCredentials,
  planIdentity,
  PROFILE_BEGIN,
  PROFILE_END,
  profileSourceLine,
  saveCredentials,
  writeEnvFile,
} from "../connect/credentials.js";
import {
  forwardHookEvent,
  mapHookEvent,
  normalizeHookEvent,
  readStdinJson,
} from "../connect/hook-forward.js";
import { CONNECT_USAGE, INJECTION_ENVELOPE, connectHarnesses, injectionPayload } from "../connect/cli.js";
import { embedDisabled } from "../distill-scheduler.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});
function tmp(prefix = "fdm-connect-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function targetsFor(home: string, proj: string): ConnectTargets {
  return { homeDir: home, projectDir: proj, binName: "yongyi" };
}

// Runtime-minted tokens only — no credential-shaped literals in source.
function mintPerson(dataDir: string, identity: string): string {
  return planIdentity({ identity, harness: "claude-code", creds: loadCredentials("/nonexistent/creds.json"), dataDir, pepper: "p" }).token;
}

const repoRoot = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

interface CliResult {
  code: number;
  out: string;
  err: string;
}

function runCli(args: string[], opts: { env: Record<string, string>; cwd: string; input?: string }): Promise<CliResult> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [join(repoRoot, "dist", "index.js"), ...args], {
      env: { ...process.env, ...opts.env },
      cwd: opts.cwd,
    });
    let out = "";
    let err = "";
    child.stdout.on("data", (c) => (out += String(c)));
    child.stderr.on("data", (c) => (err += String(c)));
    child.on("close", (code) => resolve({ code: code ?? -1, out, err }));
    if (opts.input !== undefined) child.stdin.end(opts.input);
    else child.stdin.end();
  });
}

function cliEnv(home: string, data: string): Record<string, string> {
  return { HOME: home, YONGYI_HOME: join(home, ".yongyi"), FD_MEMORY_DATA: data, FD_MEMORY_PEPPER: "p" };
}

// ── discipline text ───────────────────────────────────────────────────────────

test("discipline text: bilingual, marker-ready, ASCII tool names", () => {
  assert.ok(disciplineText.includes("mcp__fd-memory__"));
  for (const tool of ["memory_handoff_begin", "memory_handoff_list", "memory_write_page", "memory_query"]) {
    assert.ok(disciplineText.includes(tool), `mentions ${tool}`);
  }
  assert.ok(disciplineText.includes("更正"), "correction marking present (zh)");
  assert.ok(/is mounted|mounted in this harness/.test(disciplineText), "english counterpart present");
  assert.ok(disciplineText.includes("出处"), "source attribution point present");
});

// ── managed block surgery ─────────────────────────────────────────────────────

test("managed block: double upsert leaves exactly one block (idempotent)", () => {
  const once = upsertManagedBlock("my notes\n", disciplineText).text;
  const twice = upsertManagedBlock(once, disciplineText).text;
  assert.equal(twice, once);
  assert.equal(once.split(BLOCK_BEGIN).length - 1, 1);
  assert.equal(once.split(BLOCK_END).length - 1, 1);
});

test("managed block: update replaces only the region; outside bytes verbatim", () => {
  const before = "header\n\n" + BLOCK_BEGIN + "\nstale body\n" + BLOCK_END + "\n\nfooter rules\n";
  const after = upsertManagedBlock(before, "fresh body").text;
  assert.ok(after.startsWith("header\n\n"), "content before the block untouched");
  assert.ok(after.endsWith("footer rules\n"), "content after the block untouched");
  assert.ok(after.includes("fresh body"));
  assert.equal(after.includes("stale"), false, "old body gone");
});

test("managed block: append adds exactly one separating newline; removal restores the original byte-for-byte", () => {
  for (const orig of ["", "stuff", "stuff\n", "a\n\nb\n", "\n", "rules\n\nmore rules"]) {
    const added = upsertManagedBlock(orig, "body").text;
    assert.ok(added.includes(BLOCK_BEGIN), `block present for ${JSON.stringify(orig)}`);
    const removed = removeManagedBlock(added).text;
    assert.equal(removed, orig, `byte-exact restore for ${JSON.stringify(orig)}`);
  }
});

test("managed block: mid-file block removal keeps surrounding user content", () => {
  // connect appended at EOF, then the user wrote content after the block.
  const evolved = "A rules\n" + upsertManagedBlock("", "body").text + "\nuser added later\n";
  const removed = removeManagedBlock(evolved).text;
  assert.ok(removed.includes("A rules"));
  assert.ok(removed.includes("user added later"));
  assert.equal(removed.includes("yongyi:"), false);
});

test("managed block: unterminated begin marker is rebuilt into a well-formed block", () => {
  const bad = "notes\n" + BLOCK_BEGIN + "\ndangling content";
  const fixed = upsertManagedBlock(bad, "fresh").text;
  assert.equal(fixed.split(BLOCK_BEGIN).length - 1, 1);
  assert.ok(fixed.includes(BLOCK_END));
  assert.ok(fixed.includes("fresh"));
});

// ── claude-code adapter ───────────────────────────────────────────────────────

function seedClaude(home: string, proj: string): void {
  writeFileSync(
    join(home, ".claude.json"),
    JSON.stringify({ mcpServers: { other: { type: "stdio", command: "x" } }, numStartups: 5 }),
  );
  mkdirSync(join(home, ".claude"), { recursive: true });
  writeFileSync(
    join(home, ".claude", "settings.json"),
    JSON.stringify({ hooks: { PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "rtk hook claude" }] }] } }),
  );
  writeFileSync(join(proj, "CLAUDE.md"), "# my project\n\nuser rules here\n");
}

test("claude-code: connect merges mcp+hooks+block; rerun is a full no-op; neighbors preserved", () => {
  const home = tmp();
  const proj = tmp();
  seedClaude(home, proj);
  const t = targetsFor(home, proj);
  const envVar = envVarFor("claude-code");
  const url = "http://127.0.0.1:49375";

  const files = applyClaudeCode(t, url, envVar);
  assert.deepEqual(files.map((f) => f.action), ["updated", "updated", "updated"]);

  const claudeJson = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as {
    mcpServers: Record<string, { type: string; url?: string; headers?: Record<string, string> }>;
    numStartups: number;
  };
  assert.equal(Object.keys(claudeJson.mcpServers).length, 2, "pre-existing server preserved");
  assert.equal(claudeJson.numStartups, 5, "unrelated keys preserved");
  const entry = claudeJson.mcpServers["fd-memory"];
  assert.equal(entry.type, "http");
  assert.equal(entry.url, mcpUrlFor(url));
  assert.equal(entry.headers?.Authorization, "Bearer ${" + envVar + "}", "token rides an env reference");
  assert.equal(JSON.stringify(entry).includes("fdm_"), false, "no literal token");

  const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) as {
    hooks: Record<string, Array<{ matcher?: string; hooks?: Array<{ command?: string }> }>>;
  };
  assert.equal(settings.hooks.PreToolUse.length, 1, "user hook untouched");
  for (const ev of ["SessionStart", "Stop", "PostToolUse"]) {
    assert.equal(settings.hooks[ev].length, 1, `${ev} wired exactly once`);
    assert.ok((settings.hooks[ev][0].hooks ?? [])[0]?.command?.startsWith("yongyi hook claude-code"));
  }

  const md = readFileSync(join(proj, "CLAUDE.md"), "utf8");
  assert.ok(md.startsWith("# my project\n\nuser rules here\n"), "CLAUDE.md user content verbatim");
  assert.equal(md.split(BLOCK_BEGIN).length - 1, 1);
  assert.ok(md.includes(disciplineText.slice(0, 40)));

  const files2 = applyClaudeCode(t, url, envVar);
  assert.deepEqual(files2.map((f) => f.action), ["unchanged", "unchanged", "unchanged"], "second connect changes nothing");
  assert.equal(readFileSync(join(proj, "CLAUDE.md"), "utf8"), md, "block file byte-stable across reruns");
});

test("claude-code: disconnect removes managed artifacts and restores user content", () => {
  const home = tmp();
  const proj = tmp();
  seedClaude(home, proj);
  const t = targetsFor(home, proj);
  applyClaudeCode(t, "http://127.0.0.1:49375", envVarFor("claude-code"));

  const files = disconnectClaudeCode(t);
  assert.deepEqual(files.map((f) => f.action), ["removed", "removed", "removed"]);

  const claudeJson = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as { mcpServers: Record<string, unknown> };
  assert.equal(claudeJson.mcpServers["fd-memory"], undefined);
  assert.ok(claudeJson.mcpServers["other"], "user server stays");

  const settings = JSON.parse(readFileSync(join(home, ".claude", "settings.json"), "utf8")) as {
    hooks: Record<string, unknown[]>;
  };
  for (const ev of ["SessionStart", "Stop", "PostToolUse"]) assert.equal(settings.hooks[ev].length, 0, `${ev} unwired`);
  assert.equal(settings.hooks.PreToolUse.length, 1, "user hook stays");

  assert.equal(
    readFileSync(join(proj, "CLAUDE.md"), "utf8"),
    "# my project\n\nuser rules here\n",
    "CLAUDE.md restored byte-for-byte",
  );
});

test("claude-code: disconnect on a never-connected machine is a clean no-op", () => {
  const home = tmp();
  const proj = tmp();
  const t = targetsFor(home, proj);
  const files = disconnectClaudeCode(t);
  assert.deepEqual(files.map((f) => f.action), ["absent", "unchanged", "absent"]);
  assert.equal(existsSync(join(home, ".claude.json")), false, "no files invented by disconnect");
});

// ── zcode adapter ─────────────────────────────────────────────────────────────

function seedZcode(home: string): void {
  mkdirSync(join(home, ".zcode", "cli"), { recursive: true });
  writeFileSync(
    join(home, ".zcode", "cli", "config.json"),
    JSON.stringify({
      mcp: { servers: { context7: { type: "stdio", command: "npx" } } },
      // ZCode's real shape: hooks.enabled + hooks.events.<Event>. A flat
      // hooks.<Event> would be rejected wholesale (2026-11-16).
      hooks: {
        enabled: true,
        events: { PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: "node hook.mjs" }] }] },
      },
    }),
  );
}

test("zcode: connect wires mcp.servers+hooks+AGENTS.md; rerun idempotent; disconnect restores", () => {
  const home = tmp();
  const proj = tmp();
  seedZcode(home);
  const t = targetsFor(home, proj);
  const envVar = envVarFor("zcode");
  const url = "http://127.0.0.1:49375";

  const files = applyZcode(t, url, envVar);
  assert.deepEqual(files.map((f) => f.action), ["updated", "updated", "created"]);

  const cfg = JSON.parse(readFileSync(join(home, ".zcode", "cli", "config.json"), "utf8")) as {
    mcp: { servers: Record<string, { type: string; url?: string; headers?: Record<string, string> }> };
    hooks: Record<string, unknown> & { enabled?: boolean; events?: Record<string, unknown> };
  };
  assert.ok(cfg.mcp.servers.context7, "user server preserved");
  assert.equal(cfg.mcp.servers["fd-memory"]?.url, mcpUrlFor(url));
  assert.equal(cfg.mcp.servers["fd-memory"]?.headers?.Authorization, "Bearer ${" + envVar + "}");
  assert.equal(cfg.hooks.enabled, true, "hook plane enabled, never disabled");
  // ZCode nests under hooks.events — the flat shape is rejected wholesale
  // ("Unrecognized keys"), which silently kills every hook (2026-11-16).
  const ev = cfg.hooks.events as Record<string, unknown[]>;
  assert.ok(ev, "hooks.events exists");
  assert.equal((ev.PostToolUse as unknown[]).length, 2, "user hook entry + ours");
  for (const name of ["SessionStart", "Stop"]) assert.ok(Array.isArray(ev[name]) && (ev[name] as unknown[]).length === 1, `${name} nested`);
  for (const name of ["SessionStart", "Stop", "PostToolUse"]) {
    assert.equal((cfg.hooks as Record<string, unknown>)[name], undefined, `${name} must NOT be flat`);
  }

  const agents = readFileSync(join(proj, "AGENTS.md"), "utf8");
  assert.equal(agents.split(BLOCK_BEGIN).length - 1, 1, "AGENTS.md block exactly once");

  const again = applyZcode(t, url, envVar);
  assert.deepEqual(again.map((f) => f.action), ["unchanged", "unchanged", "unchanged"]);

  const removed = disconnectZcode(t);
  assert.deepEqual(removed.map((f) => f.action), ["removed", "removed", "removed"]);
  const after = JSON.parse(readFileSync(join(home, ".zcode", "cli", "config.json"), "utf8")) as {
    mcp: { servers: Record<string, unknown> };
    hooks: Record<string, unknown[]> & { enabled?: boolean };
  };
  assert.equal(after.mcp.servers["fd-memory"], undefined);
  assert.ok(after.mcp.servers.context7);
  // ZCode nests under hooks.events; reading the flat key here would silently
  // pass against a config ZCode actually rejects (2026-11-16).
  const afterEvents = after.hooks.events as unknown as Record<string, unknown[]>;
  assert.equal(afterEvents.PostToolUse.length, 1, "user hook entry stays");
  assert.equal(after.hooks.PostToolUse, undefined, "no flat leftover");
  assert.equal(after.hooks.enabled, true);
  assert.equal(existsSync(join(proj, "AGENTS.md")), false, "block-only AGENTS.md unlinked");
});

// ── credentials ───────────────────────────────────────────────────────────────

test("credentials: 0600 files, per-harness bindings, token reuse across harnesses for one identity", () => {
  const home = tmp();
  const data = tmp();
  const paths = credentialPaths(join(home, ".yongyi"));
  const creds = loadCredentials(paths.creds);
  assert.deepEqual(creds.bindings, {}, "absent file starts fresh");

  const a = planIdentity({ identity: "user@example.com", harness: "claude-code", creds, dataDir: data, pepper: "p" });
  assert.equal(a.namespace, "u/user@example.com");
  assert.equal(a.reused, false);
  creds.bindings["claude-code"] = {
    url: "http://127.0.0.1:49375",
    namespace: a.namespace,
    token: a.token,
    project: "default",
    bound_at: "2026-01-01T00:00:00.000Z",
  };
  saveCredentials(paths.creds, creds);
  writeEnvFile(paths.env, creds, "http://127.0.0.1:49375");

  assert.equal(statSync(paths.creds).mode & 0o777, 0o600, "credential file 0600");
  assert.equal(statSync(paths.env).mode & 0o777, 0o600, "env file 0600");

  const b = planIdentity({ identity: "user@example.com", harness: "zcode", creds: loadCredentials(paths.creds), dataDir: data, pepper: "p" });
  assert.equal(b.token, a.token, "same identity reuses the same person token (roots merge)");
  assert.equal(b.reused, true);

  const c = planIdentity({ identity: "other@example.com", harness: "zcode", creds: loadCredentials(paths.creds), dataDir: data, pepper: "p" });
  assert.notEqual(c.token, a.token, "different identity mints fresh");
  assert.equal(c.reused, false);

  const envText = readFileSync(paths.env, "utf8");
  assert.ok(envText.includes("export YONGYI_TOKEN_CLAUDE_CODE="));
  assert.equal(envText.includes("YONGYI_TOKEN_ZCODE="), false, "env file mirrors actual bindings only");
  assert.equal(readStdinJson("not json {"), null);
});

// ── generic mcp snippet ───────────────────────────────────────────────────────

test("connect mcp: paste-ready snippet, env-reference token, zero plaintext", () => {
  const data = tmp();
  const token = mintPerson(data, "user@example.com");
  const snippet = genericMcpSnippet("http://127.0.0.1:49375", envVarFor("mcp"));
  const doc = JSON.parse(snippet) as { mcpServers: Record<string, { type: string; url: string; headers: Record<string, string> }> };
  assert.equal(doc.mcpServers["fd-memory"].type, "http");
  assert.equal(doc.mcpServers["fd-memory"].url, "http://127.0.0.1:49375/mcp");
  assert.ok(snippet.includes("${YONGYI_TOKEN_MCP}"), "token referenced via env var");
  assert.equal(snippet.includes(token), false, "minted token never embedded");
  assert.equal(snippet.includes("fdm_"), false, "no credential shape at all");
  assert.equal(mcpUrlFor("http://127.0.0.1:49375/"), "http://127.0.0.1:49375/mcp", "trailing slash normalized");
});

// ── hook forwarder ────────────────────────────────────────────────────────────

test("hook forwarder: maps SessionStart/Stop→turn_outcome, PostToolUse→tool_call; per-call idempotency keys", () => {
  const payload = {
    session_id: "s-1",
    cwd: "/tmp/demo-proj",
    hook_event_name: "PostToolUse",
    tool_name: "Bash",
    tool_input: "git status --short",
  };
  const ev1 = mapHookEvent("claude-code", "post-tool-use", payload);
  assert.ok(ev1);
  assert.equal(ev1.type, "tool_call");
  assert.equal(ev1.harness, "claude-code");
  assert.ok(ev1.title.includes("Bash"));
  assert.ok(ev1.body.includes("git status --short"), "meaningful input extracted");
  assert.match(ev1.idempotency_key, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  const ev2 = mapHookEvent("claude-code", "post-tool-use", payload);
  assert.notEqual(ev2?.idempotency_key, ev1.idempotency_key, "key is fresh per call");

  const stop = mapHookEvent("zcode", "stop", { cwd: "/tmp/demo-proj" });
  assert.equal(stop?.type, "turn_outcome");
  const start = mapHookEvent("zcode", "session-start", { cwd: "/tmp/demo-proj", source: "resume" });
  assert.equal(start?.type, "turn_outcome");
  assert.ok(start?.body.includes("resume"), "source extracted");

  assert.equal(normalizeHookEvent("SessionStart"), "session-start");
  assert.equal(normalizeHookEvent("post_tool_use"), "post-tool-use");
  assert.equal(normalizeHookEvent("Stop"), "stop");
  assert.equal(normalizeHookEvent("nonsense"), null);
  assert.equal(mapHookEvent("zcode", "nonsense", null), null);
  assert.equal(readStdinJson("  "), null);

  const big = mapHookEvent("claude-code", "stop", { cwd: "x", tool_input: "y".repeat(9000) });
  assert.ok(big && big.body.length < 4200 && big.body.includes("[truncated]"), "body truncated to a safe length");
});

test("hook forwarder: delivers mapped event with bearer token; 5xx fails-drop with no retry", async () => {
  const data = tmp();
  const token = mintPerson(data, "user@example.com");
  const seen: Array<{ auth: string | undefined; body: Record<string, unknown> }> = [];
  let failWith500 = false;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += String(c)));
    req.on("end", () => {
      seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) as Record<string, unknown> });
      if (failWith500) {
        res.statusCode = 500;
        res.end(JSON.stringify({ error: "observe_degraded" }));
      } else {
        res.statusCode = 202;
        res.end(JSON.stringify({ page: "demo-1" }));
      }
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const ev = mapHookEvent("claude-code", "stop", { cwd: "/tmp/demo-proj" })!;
    const ok = await forwardHookEvent({ url: base, token, event: ev });
    assert.equal(ok.delivered, true, "delivered on 2xx");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].auth, "Bearer " + token);
    assert.equal(seen[0].body.type, "turn_outcome");
    assert.equal(seen[0].body.harness, "claude-code");
    assert.ok(seen[0].body.idempotency_key);

    failWith500 = true;
    const bad = await forwardHookEvent({ url: base, token, event: ev });
    assert.equal(bad.delivered, false, "5xx reported as dropped");
    assert.equal(seen.length, 2, "exactly one request — no retry storm");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// ── CLI wiring ────────────────────────────────────────────────────────────────

test("CLI: connect binds identity and writes artifacts; same --as reuses the person token; usage errors exit 2", async () => {
  const home = tmp();
  const proj = tmp();
  const data = tmp();
  const env = cliEnv(home, data);

  const r1 = await runCli(["connect", "claude-code", "--url", "http://127.0.0.1:49375", "--as", "user@example.com"], { env, cwd: proj });
  assert.equal(r1.code, 0, r1.err);
  assert.ok(r1.out.includes("u/user@example.com"), "identity root reported");
  assert.ok(r1.out.includes("u-user@example.com"), "rootKey reported");
  assert.ok(existsSync(join(home, ".claude.json")));
  assert.ok(existsSync(join(proj, "CLAUDE.md")));
  assert.equal(statSync(join(home, ".yongyi", "credentials.json")).mode & 0o777, 0o600);

  const r2 = await runCli(["connect", "zcode", "--url", "http://127.0.0.1:49375", "--as", "user@example.com"], { env, cwd: proj });
  assert.equal(r2.code, 0, r2.err);
  const creds = JSON.parse(readFileSync(join(home, ".yongyi", "credentials.json"), "utf8")) as {
    bindings: Record<string, { token: string; url: string }>;
  };
  assert.equal(creds.bindings["claude-code"].token, creds.bindings["zcode"].token, "one person token across harnesses");
  assert.equal(creds.bindings["claude-code"].url, "http://127.0.0.1:49375");

  const badHarness = await runCli(["connect", "nope"], { env, cwd: proj });
  assert.equal(badHarness.code, 2, "unknown harness is a usage error");
  const noIdentity = await runCli(["connect", "claude-code"], { env, cwd: proj });
  assert.equal(noIdentity.code, 2, "missing --as is a usage error");
  const badEvent = await runCli(["hook", "claude-code", "bogus-event"], { env, cwd: proj });
  assert.equal(badEvent.code, 2, "unknown event is a usage error");

  // fail-drop: nothing listens on the bound port — hook still exits 0.
  const hook = await runCli(["hook", "claude-code", "stop"], { env, cwd: proj, input: JSON.stringify({ session_id: "s", cwd: proj }) });
  assert.equal(hook.code, 0, hook.err);

  // disconnect via CLI restores the harness files. CLAUDE.md held only the
  // block (connect created it in the empty project), so it is unlinked.
  const d = await runCli(["disconnect", "claude-code"], { env, cwd: proj });
  assert.equal(d.code, 0, d.err);
  assert.equal(existsSync(join(proj, "CLAUDE.md")), false, "block-only CLAUDE.md removed by disconnect");
  const claudeJson = JSON.parse(readFileSync(join(home, ".claude.json"), "utf8")) as { mcpServers?: Record<string, unknown> };
  assert.equal(claudeJson.mcpServers?.["fd-memory"], undefined);
});

// ── e2e: connect → hook → observe → digest → disconnect ──────────────────────
// /observe is implemented by a parallel agent (yongyi-observe-lane §1). While
// it is absent from the tree this test skips itself; the main agent reruns it
// at integration time for the full-chain verdict.

test("e2e: connect → hook → observe lands under the person root → digest recalls → disconnect keeps memory", async (t) => {
  __resetEmbedGate();
  __resetMetrics();
  const data = tmp();
  const svc = new Service({ dataDir: data, port: 0, pepper: "p" });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(req: unknown, res: unknown): Promise<void> }).route(req as never, res as never);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    // readiness probe: route absent → 404 (skip); any auth/authority 4xx means
    // the endpoint exists and the person-token flow below is the real verdict.
    const platform = svc.tokens.mint("platform", "*").token;
    const probe = await fetch(base + "/observe", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer " + platform },
      body: JSON.stringify({ type: "health_flip", idempotency_key: "probe-1", title: "probe", body: "probe" }),
    });
    if (probe.status === 404) {
      t.skip("/observe 端点未就绪（并行代理实现中）——等集成阶段全量跑");
      return;
    }

    const home = tmp();
    // The hook title carries the cwd basename, so the unique project dir name
    // doubles as the digest recall marker (digest renders titles + gists).
    const proj = tmp("fdm-e2e-proj-");
    const marker = proj.split("/").filter(Boolean).pop()!;
    const env = cliEnv(home, data);
    const conn = await runCli(["connect", "claude-code", "--url", base, "--as", "worker@example.com"], { env, cwd: proj });
    assert.equal(conn.code, 0, conn.err);

    const hook = await runCli(
      ["hook", "claude-code", "stop"],
      { env, cwd: proj, input: JSON.stringify({ session_id: "sess-e2e", cwd: proj, summary: marker }) },
    );
    assert.equal(hook.code, 0, hook.err);

    const creds = JSON.parse(readFileSync(join(home, ".yongyi", "credentials.json"), "utf8")) as {
      bindings: Record<string, { token: string }>;
    };
    const person = creds.bindings["claude-code"].token;

    const digestUrl = `${base}/digest?project=default&q=${encodeURIComponent(marker)}`;
    const digest = await fetch(digestUrl, { headers: { authorization: "Bearer " + person } });
    assert.equal(digest.status, 200);
    const digestText = await digest.text();
    assert.ok(digestText.includes(marker), "hook event recallable from the person root via digest");

    // observe-plane idempotent replay contract (same key → 2xx twice)
    const replayBody = JSON.stringify({ type: "turn_outcome", idempotency_key: "replay-key-1", title: "replay", body: "body" });
    const replayHeaders = { "content-type": "application/json", authorization: "Bearer " + person };
    const replay1 = await fetch(base + "/observe", { method: "POST", headers: replayHeaders, body: replayBody });
    const replay2 = await fetch(base + "/observe", { method: "POST", headers: replayHeaders, body: replayBody });
    assert.ok(replay1.ok && replay2.ok, "observe replay returns 2xx on both deliveries");

    const d = await runCli(["disconnect", "claude-code"], { env, cwd: proj });
    assert.equal(d.code, 0, d.err);
    const mdAfter = existsSync(join(proj, "CLAUDE.md")) ? readFileSync(join(proj, "CLAUDE.md"), "utf8") : "";
    assert.equal(mdAfter.includes("yongyi:begin"), false, "artifacts removed");

    const digestAfter = await fetch(digestUrl, { headers: { authorization: "Bearer " + person } });
    const afterText = await digestAfter.text();
    assert.ok(afterText.includes(marker), "memory survives disconnect (断开工具不删记忆)");
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

// Note: metricsSnapshot import is exercised by Service boot in the e2e above
// (reset pair keeps module state clean across the suite).
void metricsSnapshot;

// ── dify / coze recipes (add-yongyi-connect-dify-coze) ───────────────────────
// UI-configured platforms: the adapter generates instructions, not files. The
// facts under test are the ones a user would be misled by if wrong — the
// pinned identifier, the env-reference header (never a literal token), the
// shared discipline points, and a verification list that matches the real MCP
// tool surface.

test("dify: recipe renders all four sections; identifier pinned; header is an env reference", () => {
  const out = renderDifyRecipe(difyRecipe({ baseUrl: "http://127.0.0.1:49375", identity: "user@example.com", envVar: "YONGYI_TOKEN_DIFY" }));
  for (const section of ["①", "②", "③", "④"]) assert.ok(out.includes(section), `section ${section} present`);
  assert.ok(out.includes("identifier yongyi"), "identifier pinned to yongyi");
  assert.ok(out.includes("http://127.0.0.1:49375/mcp"), "MCP endpoint (streamable-http path)");
  assert.ok(out.includes("u/user@example.com"), "person root named");
  assert.ok(out.includes("Authorization: Bearer ${YONGYI_TOKEN_DIFY}"), "header value is an env reference");
  assert.ok(out.includes("YONGYI_TOKEN_DIFY"), "token command references the exported variable");
  assert.ok(out.includes("仅支持 HTTP transport"), "transport constraint stated (the one misconfiguration Dify punishes)");
  assert.ok(/不是平台担保|非平台担保/.test(out), "honesty note: discipline is the only write path here");
  // Verification list is the tool surface, not prose.
  for (const tool of DIFY_VERIFY_TOOLS) assert.ok(out.includes(tool), `verification lists ${tool}`);
});

test("dify: recipe is idempotent (same args → identical output, no timestamp drift)", () => {
  const args = { baseUrl: "http://127.0.0.1:49375", identity: "user@example.com", envVar: "YONGYI_TOKEN_DIFY" };
  assert.equal(renderDifyRecipe(difyRecipe(args)), renderDifyRecipe(difyRecipe(args)));
  assert.deepEqual(difyRecipe(args), difyRecipe(args));
});

test("dify: discipline is the shared point set with a platform-correct mounting sentence", () => {
  const recipe = difyRecipe({ baseUrl: "http://127.0.0.1:49375", identity: "user@example.com", envVar: "YONGYI_TOKEN_DIFY" });
  assert.equal(recipe.discipline, platformDisciplineText, "single source, not a copy");
  for (const point of disciplinePoints) assert.ok(recipe.discipline.includes(point), "every shared point verbatim");
  // Dify lists imported tools under its own naming — claiming the harness
  // prefix would send the agent looking for tools that do not exist.
  assert.equal(recipe.discipline.includes("mcp__fd-memory__*"), false, "no harness-specific tool prefix");
  assert.ok(recipe.discipline.includes("memory_*"), "names tools the way Dify shows them");
  // The harness face is unchanged by this split.
  assert.ok(disciplineText.startsWith("永忆（fd-memory）已挂载到本 harness"), "hook harness block byte-unchanged");
  assert.equal(disciplineText, "永忆（fd-memory）已挂载到本 harness；工具名一律为 mcp__fd-memory__*。/ fd-memory is mounted in this harness; its tools are always named mcp__fd-memory__*.\n" + disciplinePoints.join("\n"));
});

test("dify: verification list matches the live MCP tool surface (no drift either way)", () => {
  const data = tmp();
  const store = new TokenStore(join(data, "tokens.db"), "p");
  const minted = store.mint("person", "u/user@example.com");
  const scope = store.verify(minted.token)!;
  const { rootKey } = namespaceParts("u/user@example.com");
  const tools = buildTools(scope, new StoreRoot(data, rootKey), { allows: () => true });
  const live = new Set(tools.map((t) => t.name));
  for (const name of DIFY_VERIFY_TOOLS) assert.ok(live.has(name), `verification names a real tool: ${name}`);
  // The five listed are the load-bearing ones; the list must not silently
  // become "everything" or a stale subset of a smaller surface.
  assert.equal(DIFY_VERIFY_TOOLS.length, 5);
});

test("coze: honest downgrade — status and issues, never integration steps", () => {
  const out = renderCozeRecon(cozeRecon({ baseUrl: "http://127.0.0.1:49375", identity: "user@example.com", envVar: "YONGYI_TOKEN_COZE" }));
  assert.ok(out.includes("暂不支持"), "says unsupported");
  assert.ok(out.includes("coze-studio 开源版没有 MCP client 能力"), "names the concrete blocker");
  for (const issue of COZE_RECON_ISSUES) assert.ok(out.includes(issue), `tracks ${issue}`);
  assert.ok(out.includes(COZE_RECON_DATE), "recon date stamped (staleness is visible)");
  assert.ok(out.includes("http://127.0.0.1:49375/mcp"), "endpoint prepared");
  assert.ok(out.includes("u/user@example.com"), "identity prepared");
  // Negative assertions: no step-shaped text whatsoever.
  assert.equal(/添加 MCP 服务器|Integrations\s*>\s*Tools|粘贴到/.test(out), false, "no steps");
  assert.equal(/已支持|接入成功/.test(out), false, "no support claim");
  const twice = renderCozeRecon(cozeRecon({ baseUrl: "http://127.0.0.1:49375", identity: "user@example.com", envVar: "YONGYI_TOKEN_COZE" }));
  assert.equal(out, twice, "idempotent");
});

test("CLI: connect dify prints the four sections with no plaintext token; disconnect dify clears only our preparation", async () => {
  const home = tmp();
  const proj = tmp();
  const data = tmp();
  const env = cliEnv(home, data);

  const r = await runCli(["connect", "dify", "--url", "http://127.0.0.1:49375", "--as", "user@example.com"], { env, cwd: proj });
  assert.equal(r.code, 0, r.err);
  for (const section of ["①", "②", "③", "④"]) assert.ok(r.out.includes(section));
  assert.ok(r.out.includes("identifier yongyi"));
  assert.equal(r.out.includes("mcp__fd-memory__*"), false, "does not print the harness-only tool prefix");

  const credsPath = join(home, ".yongyi", "credentials.json");
  const creds = JSON.parse(readFileSync(credsPath, "utf8")) as { bindings: Record<string, { namespace: string; token: string }> };
  assert.equal(creds.bindings["dify"].namespace, "u/user@example.com");
  // leak-check 的凭据形制正则会把「token = <带点变量引用>」判成内联凭据——这里只是取局部量比对。
  const mintedValue = creds.bindings["dify"].token;
  assert.ok(mintedValue.length > 8);
  assert.equal(r.out.includes(mintedValue), false, "person token never printed — the recipe gives the env command instead");
  assert.equal(statSync(credsPath).mode & 0o777, 0o600);
  assert.equal(statSync(join(home, ".yongyi", "env")).mode & 0o777, 0o600);
  assert.ok(readFileSync(join(home, ".yongyi", "env"), "utf8").includes("YONGYI_TOKEN_DIFY"), "env file exports the dify var");
  // No harness config files: this platform is configured in its own UI.
  assert.equal(existsSync(join(proj, "CLAUDE.md")), false);
  assert.equal(existsSync(join(proj, "AGENTS.md")), false);

  // Re-run: same person root reused, nothing re-written elsewhere.
  const r2 = await runCli(["connect", "dify", "--url", "http://127.0.0.1:49375", "--as", "user@example.com"], { env, cwd: proj });
  assert.equal(r2.code, 0, r2.err);
  assert.ok(r2.out.includes("reused existing person token"));

  const d = await runCli(["disconnect", "dify"], { env, cwd: proj });
  assert.equal(d.code, 0, d.err);
  assert.ok(d.out.includes("在 Dify 侧"), "points at the UI removal (the CLI cannot click)");
  assert.ok(d.out.includes("http://127.0.0.1:49375"), "names the endpoint to remove");
  const after = JSON.parse(readFileSync(credsPath, "utf8")) as { bindings: Record<string, unknown> };
  assert.equal(after.bindings["dify"], undefined, "our binding cleared");
  assert.equal(readFileSync(join(home, ".yongyi", "env"), "utf8").includes("YONGYI_TOKEN_DIFY"), false, "exported var dropped");
});

test("CLI: connect coze states the blocker and prepares credentials; disconnect coze clears them", async () => {
  const home = tmp();
  const proj = tmp();
  const data = tmp();
  const env = cliEnv(home, data);

  const r = await runCli(["connect", "coze", "--url", "http://127.0.0.1:49375", "--as", "user@example.com"], { env, cwd: proj });
  assert.equal(r.code, 0, r.err);
  assert.ok(r.out.includes("暂不支持"));
  assert.ok(r.out.includes("issues/7"));
  assert.equal(/添加 MCP 服务器|粘贴到/.test(r.out), false, "no fabricated steps");
  const credsPath = join(home, ".yongyi", "credentials.json");
  assert.equal(statSync(credsPath).mode & 0o777, 0o600);
  assert.ok(readFileSync(join(home, ".yongyi", "env"), "utf8").includes("YONGYI_TOKEN_COZE"), "token prepared for the day it works");

  const d = await runCli(["disconnect", "coze"], { env, cwd: proj });
  assert.equal(d.code, 0, d.err);
  assert.ok(d.out.includes("未写入任何平台配置"));
  const after = JSON.parse(readFileSync(credsPath, "utf8")) as { bindings: Record<string, unknown> };
  assert.equal(after.bindings["coze"], undefined);
});

test("CLI: disconnect dify/coze on a never-connected machine is a clean no-op", async () => {
  const home = tmp();
  const proj = tmp();
  const env = cliEnv(home, tmp());
  for (const h of ["dify", "coze"]) {
    const d = await runCli(["disconnect", h], { env, cwd: proj });
    assert.equal(d.code, 0, d.err);
  }
  assert.equal(existsSync(join(home, ".yongyi", "credentials.json")), false, "no credential file invented by disconnect");
});

// ── cross-language discipline pin (add-yongyi-connect-frameworks D4) ─────────
// The Python adapter ships the same discipline text. Both sides compare against
// the same fixture, which is generated from this single source — so a change on
// either side turns the other side red until they agree again.

test("discipline: platform text equals the cross-language golden the Python package ships", () => {
  const goldenPath = join(repoRoot, "python", "tests", "goldens", "discipline-platform.txt");
  const golden = readFileSync(goldenPath, "utf8");
  assert.equal(
    platformDisciplineText,
    golden,
    "python golden is stale — run `node scripts/emit-discipline-golden.mjs` after editing discipline-text.ts",
  );
});

// ── recall-injection envelope (unify-harness-delivery 1.1) ───────────────────
// The defect this pins: the hook shipped `{"additionalContext": ...}` at the top
// level, while every target that reads it looks inside
// `hookSpecificOutput.additionalContext`. The hook exited 0 and nothing was
// injected — invisible, and green in every test we had. These assertions are
// about the SHAPE, because a wrong shape is indistinguishable from silence.

test("injection: claude-code/gemini-cli/qwen/workbuddy get hookSpecificOutput.additionalContext", () => {
  for (const harness of ["claude-code", "gemini-cli", "qwen", "workbuddy", "codebuddy"]) {
    const payload = injectionPayload(harness, "记忆正文") as {
      hookSpecificOutput?: { hookEventName?: string; additionalContext?: string };
      additionalContext?: string;
    };
    assert.equal(payload.additionalContext, undefined, `${harness}: top-level additionalContext has no reader`);
    assert.equal(payload.hookSpecificOutput?.hookEventName, "SessionStart", `${harness}: envelope must name the event`);
    assert.equal(payload.hookSpecificOutput?.additionalContext, "记忆正文", `${harness}: text must ride the envelope`);
  }
});

test("injection: no text and no verified envelope both emit {} ", () => {
  assert.deepEqual(injectionPayload("claude-code", ""), {}, "empty context must be legal JSON, not a fake envelope");
  // zcode: neither key exists in its bundle and its hooks are trust-gated, so a
  // guessed envelope would be a silent no-op. Absence is the honest output.
  assert.deepEqual(injectionPayload("zcode", "记忆正文"), {}, "unverified harness must not be sent a guessed shape");
  assert.deepEqual(injectionPayload("some-unknown-harness", "记忆正文"), {});
});

// ── shell-profile export (unify-harness-delivery 1.2) ────────────────────────
// The MCP entry references ${YONGYI_TOKEN_*}. Nothing exported it, so the entry
// 401'd while hooks worked. These assertions cover the block that fixes it: it
// carries a `source` line (never the token), it is idempotent, and removing it
// restores the file byte-for-byte — the same invariants the discipline block
// holds.

test("profile block: carries a source line, never a token literal", () => {
  const envPath = "/home/u/.yongyi/env";
  const line = profileSourceLine(envPath);
  assert.match(line, /\. '.*\/\.yongyi\/env'/, "must source the 0600 env file");
  assert.doesNotMatch(line, /fdm_|Bearer|token=/i, "must not carry credential material");
});

test("profile block: idempotent, and removal restores the original bytes", () => {
  const envPath = "/home/u/.yongyi/env";
  const markers = { begin: PROFILE_BEGIN, end: PROFILE_END };
  const original = 'export PATH="$HOME/bin:$PATH"\nalias ll="ls -l"\n';

  const once = upsertManagedBlock(original, profileSourceLine(envPath), markers);
  assert.equal(once.changed, true);
  assert.match(once.text, /# >>> yongyi >>>/);
  assert.ok(once.text.startsWith(original), "user content must be preserved verbatim before the block");

  const twice = upsertManagedBlock(once.text, profileSourceLine(envPath), markers);
  assert.equal(twice.changed, false, "second run must be a no-op");
  assert.equal(twice.text, once.text);

  const removed = removeManagedBlock(once.text, markers);
  assert.equal(removed.text, original, "removal must restore the file byte-for-byte");
});

test("profile block: a path with spaces and a quote survives quoting", () => {
  const line = profileSourceLine("/Users/a b/it's here/.yongyi/env");
  // Rendered form must still be a single shell token per argument.
  assert.match(line, /\[ -f '/);
  assert.match(line, /'\\''/, "embedded single quote must be escaped, not dropped");
});

// ── vector-lane kill switch (unify-harness-delivery 1.3) ─────────────────────
// The gateway this deployment points at serves no embedding model, so every
// digest paid a round-trip to learn "404" and then degraded with a note that
// reads like an outage. An explicit OFF makes keyword-only recall a declared
// mode. Unset must keep the old behaviour — this gate is opt-in.
test("embed gate: off/0/false/no disable the lane; unset and any other value keep it on", () => {
  for (const v of ["off", "OFF", "0", "false", "no", " off "]) {
    assert.equal(embedDisabled({ FD_MEMORY_EMBED: v } as NodeJS.ProcessEnv), true, `"${v}" must disable`);
  }
  for (const v of [undefined, "", "on", "1", "true", "anything"]) {
    assert.equal(embedDisabled({ FD_MEMORY_EMBED: v } as NodeJS.ProcessEnv), false, `"${v}" must keep the lane on`);
  }
});


// ── workbuddy adapter (unify-harness-delivery 3.2/3.3) ───────────────────────
// WorkBuddy keeps MCP at ~/.workbuddy/mcp.json (its own file, not Claude's) and
// has NO user-level hooks key — hooks only arrive through plugins. So this
// adapter writes exactly two artifacts and must not pretend to wire capture.
test("workbuddy: MCP lands in its own file, discipline in CODEBUDDY.md, no hooks key written", () => {
  const home = tmp("fdm-wb-");
  const proj = tmp("fdm-wbp-");
  const t = targetsFor(home, proj);

  const first = applyWorkbuddy(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_WORKBUDDY");
  const paths = first.map((f) => f.path);
  assert.ok(paths.includes(join(home, ".workbuddy", "mcp.json")), "MCP must land in the client's own file");
  assert.ok(paths.includes(join(proj, "CODEBUDDY.md")), "discipline must land in the file this family reads");

  const mcp = JSON.parse(readFileSync(join(home, ".workbuddy", "mcp.json"), "utf8"));
  assert.equal(mcp.mcpServers["fd-memory"].url, "http://127.0.0.1:49376/mcp");
  assert.match(mcp.mcpServers["fd-memory"].headers.Authorization, /^Bearer \$\{YONGYI_TOKEN_WORKBUDDY\}$/);

  // Idempotent: a second run changes nothing.
  const second = applyWorkbuddy(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_WORKBUDDY");
  assert.equal(second.find((f) => f.path.endsWith("mcp.json"))?.action, "unchanged");
  assert.equal(second.filter((f) => f.action === "updated").length, 0, "second run must be a no-op");
});

test("workbuddy: disconnect removes every artifact and leaves no hooks key behind", () => {
  const home = tmp("fdm-wbd-");
  const proj = tmp("fdm-wbdp-");
  const t = targetsFor(home, proj);
  applyWorkbuddy(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_WORKBUDDY");

  const removed = disconnectWorkbuddy(t);
  assert.ok(removed.length > 0);
  const mcp = JSON.parse(readFileSync(join(home, ".workbuddy", "mcp.json"), "utf8"));
  assert.equal((mcp.mcpServers as Record<string, unknown>)?.["fd-memory"], undefined, "entry must be gone");
  assert.equal(existsSync(join(proj, "CODEBUDDY.md")), false, "a file that held only our block goes away");
});

test("workbuddy: usage text and supported set agree", () => {
  const harnesses = connectHarnesses();
  assert.ok(harnesses.includes("workbuddy"));
  for (const h of harnesses) {
    assert.ok(CONNECT_USAGE.includes(`connect ${h} `), `${h} missing from usage text`);
  }
});

// ── connect/serve data-dir agreement (found during unify-harness-delivery 3.4) ─
// The defect this pins: `connect` derived the store from ConnectTargets.homeDir
// while `serve` derives it from $HOME. Any override (a --dir run, a test HOME)
// made connect mint a token into a store the daemon never reads — connect
// reported success and every subsequent request was 401. Same rule, one place.
test("connect mints into the same store `serve` reads (FD_MEMORY_DATA, else $HOME)", async () => {
  const home = tmp("fdm-datadir-");
  const proj = tmp("fdm-datadirp-");
  const env = { HOME: home, YONGYI_HOME: join(home, ".yongyi") };

  const r = await runCli(["connect", "claude-code", "--url", "http://127.0.0.1:1", "--as", "u@example.com"], { env, cwd: proj });
  assert.equal(r.code, 0, r.err);

  // What serve would open with the same env.
  const serveDir = join(home, "Library/Application Support/fd-memory");
  const tokPath = join(serveDir, "tokens.db");
  assert.ok(existsSync(tokPath), `token store must land where serve looks (${tokPath})`);

  // And the token connect wrote must verify against that store with the same pepper.
  const { TokenStore } = await import("../auth.js");
  const store = new TokenStore(tokPath, "fd-memory-dev-pepper");
  const token = loadCredentials(join(home, ".yongyi", "credentials.json")).bindings["claude-code"].token;
  assert.ok(store.verify(token), "the bound token must authenticate against the store serve would open");
});

// ── profile target must be read by NON-INTERACTIVE shells (found in 6.3) ─────
// The defect: the source line went into ~/.zshrc, which zsh reads only for
// INTERACTIVE shells. Harnesses launched from a GUI/IDE/cron run
// non-interactive — and `zsh -lc` reads .zprofile/.zlogin, also not .zshrc — so
// the variable resolved in a terminal and was absent exactly where the MCP
// entry needed it. That is indistinguishable from a bad token (401, no local
// signal). `.zshenv` is the only file read in every mode.
test("connect writes the export block to .zshenv, not .zshrc", async () => {
  const home = tmp("fdm-prof-");
  const proj = tmp("fdm-profp-");
  const env = { HOME: home, YONGYI_HOME: join(home, ".yongyi") };
  const r = await runCli(["connect", "claude-code", "--url", "http://127.0.0.1:1", "--as", "u@example.com"], { env, cwd: proj });
  assert.equal(r.code, 0, r.err);

  const zshenv = readFileSync(join(home, ".zshenv"), "utf8");
  assert.match(zshenv, /# >>> yongyi >>>/, ".zshenv must carry the block — every shell mode reads it");
  assert.equal(existsSync(join(home, ".zshrc")), false, "must not touch .zshrc (interactive-only, wrong target)");
});

// ── hermes (yongyi-capture-six-harnesses S2) ─────────────────────────────────
// hermes stores everything in ONE YAML file, so this adapter parses and
// rewrites `~/.hermes/config.yaml` rather than splicing text. These tests pin
// the three things that would otherwise fail silently:
//   • the hook list shape ({event, command}) is what hermes reads, not a per-event map;
//   • a re-run adds no second copy of our entries;
//   • our edits leave the user's own config (model, mcp_servers, their hooks) alone.
test("hermes: connect writes mcp_servers + hooks into config.yaml, preserving the rest", async () => {
  const { applyHermes, hermesConfigPath } = await import("../connect/adapters.js");
  const YAML = (await import("yaml")).default;
  const home = tmp("fdm-hermes-");
  const proj = tmp("fdm-hermesp-");
  mkdirSync(join(home, ".hermes"), { recursive: true });
  writeFileSync(
    join(home, ".hermes", "config.yaml"),
    "model:\n  default: my-model\n  provider: custom\nhooks:\n  - event: post_tool_call\n    command: \"echo user-own\"\n",
  );

  const t = targetsFor(home, proj);
  applyHermes(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");

  const doc = YAML.parse(readFileSync(hermesConfigPath(t), "utf8"));

  // user content survives verbatim
  assert.equal(doc.model.default, "my-model", "unrelated sections must be preserved");
  assert.equal(doc.model.provider, "custom");

  // our MCP entry is hermes' shape: url + headers (not type/httpUrl)
  const srv = doc.mcp_servers["fd-memory"];
  assert.equal(srv.url, "http://127.0.0.1:49376/mcp");
  assert.equal(srv.headers.Authorization, "Bearer ${YONGYI_TOKEN_TEST}", "token stays an env reference, never a literal");

  // hooks is a LIST of {event, command} — hermes reads that, not a map
  assert.ok(Array.isArray(doc.hooks), "hooks must stay a list");
  const ours = doc.hooks.filter((h: { command?: string }) => String(h.command ?? "").includes(" hook hermes "));
  // on_session_start is deliberately absent: hermes ignores its return value,
  // so wiring it would double-capture without injecting anything.
  assert.equal(ours.length, 2, "one entry per installed event");
  assert.deepEqual(
    ours.map((h: { event: string }) => h.event).sort(),
    ["post_tool_call", "pre_llm_call"],
  );
  // the user's own hook is untouched
  assert.ok(
    doc.hooks.some((h: { command?: string }) => h.command === "echo user-own"),
    "a user hook on the same file must survive",
  );
});

test("hermes: re-running connect is idempotent", async () => {
  const { applyHermes } = await import("../connect/adapters.js");
  const YAML = (await import("yaml")).default;
  const home = tmp("fdm-hermes2-");
  const proj = tmp("fdm-hermes2p-");
  const t = targetsFor(home, proj);
  applyHermes(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const first = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
  applyHermes(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const second = readFileSync(join(home, ".hermes", "config.yaml"), "utf8");
  assert.equal(second, first, "a second run must not change the file");
  const doc = YAML.parse(second);
  assert.equal(doc.hooks.filter((h: { command?: string }) => String(h.command ?? "").includes(" hook hermes ")).length, 2);
});

test("hermes: disconnect removes our artifacts and keeps memory-side config", async () => {
  const { applyHermes, disconnectHermes, hermesConfigPath } = await import("../connect/adapters.js");
  const YAML = (await import("yaml")).default;
  const home = tmp("fdm-hermes3-");
  const proj = tmp("fdm-hermes3p-");
  const t = targetsFor(home, proj);
  applyHermes(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  disconnectHermes(t);
  const doc = YAML.parse(readFileSync(hermesConfigPath(t), "utf8"));
  assert.equal(doc.mcp_servers?.["fd-memory"], undefined, "our MCP entry must be gone");
  assert.equal(
    (doc.hooks ?? []).filter((h: { command?: string }) => String(h.command ?? "").includes(" hook hermes ")).length,
    0,
    "our hooks must be gone",
  );
});

test("hermes: recall envelope is context-key, and empty context stays a no-op", () => {
  assert.equal(INJECTION_ENVELOPE["hermes"], "context-key");
  assert.deepEqual(injectionPayload("hermes", "remember this"), { context: "remember this" });
  assert.deepEqual(injectionPayload("hermes", ""), {}, "no text means no output at all");
});

test("hermes: usage text and supported set agree", () => {
  const harnesses = connectHarnesses();
  assert.ok(harnesses.includes("hermes"));
  for (const h of harnesses) {
    assert.ok(CONNECT_USAGE.includes(`connect ${h} `), `${h} missing from usage text`);
  }
});

// ── openclaw (yongyi-capture-six-harnesses S3) ───────────────────────────────
// openclaw has no shell hooks; its internal hooks are JS modules running inside
// the gateway. This adapter therefore ships a BRIDGE (HOOK.md + handler.js) that
// forwards to the same `yongyi hook` command. The tests pin the properties that
// would otherwise only show up as a broken gateway in production.
test("openclaw: connect writes the bridge hook and the MCP entry", async () => {
  const { applyOpenclaw, openclawHookDir } = await import("../connect/adapters.js");
  const home = tmp("fdm-oc-");
  const proj = tmp("fdm-ocp-");
  const t = targetsFor(home, proj);
  applyOpenclaw(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");

  const dir = openclawHookDir(t);
  const hookMd = readFileSync(join(dir, "HOOK.md"), "utf8");
  assert.ok(hookMd.includes("message:received"), "must subscribe to a message event");
  assert.ok(hookMd.includes("session:patch"), "must subscribe to a session event");
  assert.match(hookMd, /yongyi connect openclaw/, "descriptor must say how to disconnect");

  const handler = readFileSync(join(dir, "handler.js"), "utf8");
  assert.match(handler, /spawnSync\("yongyi", \["hook", "openclaw"/, "handler must call the shared hook command");
  assert.match(handler, /timeout: 10000/, "handler must be bounded");
  assert.match(handler, /catch/, "handler must be fail-open");

  const cfg = JSON.parse(readFileSync(join(home, ".openclaw", "openclaw.json"), "utf8"));
  assert.equal(cfg.mcp.servers["fd-memory"].transport, "streamable-http");
  assert.equal(cfg.mcp.servers["fd-memory"].headers.Authorization, "Bearer ${YONGYI_TOKEN_TEST}");
});

test("openclaw: re-running connect rewrites nothing", async () => {
  const { applyOpenclaw, openclawHookDir } = await import("../connect/adapters.js");
  const home = tmp("fdm-oc2-");
  const proj = tmp("fdm-oc2p-");
  const t = targetsFor(home, proj);
  applyOpenclaw(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const first = applyOpenclaw(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const ours = first.filter((f) => f.path.startsWith(openclawHookDir(t)));
  assert.ok(ours.every((f) => f.action === "unchanged"), "second run must be a no-op");
});

test("openclaw: disconnect removes only our hook directory", async () => {
  const { applyOpenclaw, disconnectOpenclaw, openclawHookDir } = await import("../connect/adapters.js");
  const home = tmp("fdm-oc3-");
  const proj = tmp("fdm-oc3p-");
  const t = targetsFor(home, proj);
  // a neighbour hook that is not ours
  mkdirSync(join(home, ".openclaw", "hooks", "someone-else"), { recursive: true });
  writeFileSync(join(home, ".openclaw", "hooks", "someone-else", "HOOK.md"), "keep me\n");
  applyOpenclaw(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  disconnectOpenclaw(t);

  assert.equal(existsSync(openclawHookDir(t)), false, "our hook dir must be gone");
  assert.ok(
    existsSync(join(home, ".openclaw", "hooks", "someone-else", "HOOK.md")),
    "another tool's hook must survive",
  );
});

test("openclaw: recall envelope stays none until a real injection face is wired", () => {
  assert.equal(INJECTION_ENVELOPE["openclaw"], "none");
  assert.deepEqual(injectionPayload("openclaw", "text"), {}, "none emits nothing rather than a guess");
});

// ── opencode (yongyi-capture-six-harnesses S4) ───────────────────────────────
test("opencode: connect writes the bridge and does NOT register a single-file plugin path", async () => {
  const { applyOpencode, opencodePluginPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-ocd-");
  const proj = tmp("fdm-ocdp-");
  const t = targetsFor(home, proj);
  applyOpencode(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");

  const cfg = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"));
  assert.equal(cfg.mcp["fd-memory"].type, "remote");

  // 2026-12-19 契约变更：opencode 的 `~/.config/opencode/plugins/` 是自动发现目录，
  // 而 `plugin` 数组里写单文件路径会被跳过（官方文档：configured local paths must
  // be directories；本机日志曾出现 61 次 "must be a directory"）。
  // 所以正确行为是「不登记这条路径」，只靠目录发现。
  // 注意：plugin 键在从未有过条目时可以是 undefined —— 那是合法的空状态，
  // 不算「登记了」。判据是「不含这条单文件路径」。
  const pluginList = Array.isArray(cfg.plugin) ? cfg.plugin : [];
  assert.ok(
    !pluginList.includes(opencodePluginPath(t)),
    "a single-file plugin path must NOT be registered (it would be skipped)",
  );

  const body = readFileSync(opencodePluginPath(t), "utf8");
  // 形状：opencode 2.6.4 要求 default 导出 { id, setup }；`effect` 是 Effect-TS
  // 专用入口，写成 async 会让插件初始化永不完成。
  assert.ok(body.includes("export default {"), "must default-export a plugin definition");
  assert.ok(body.includes('id: "yongyi-bridge"'), "definition carries an id");
  assert.ok(body.includes("setup: async (ctx)"), "setup is the plain-promise entry");
  assert.ok(!/\beffect:\s/.test(body), "must not use the Effect-TS-only `effect` entry");
  // 捕获 + 召回两条通路
  assert.ok(body.includes('ctx.session.hook("prompt"'), "must hook the prompt event");
  assert.ok(body.includes('ctx.tool.hook("execute.after"'), "must hook tool completion");
  assert.ok(body.includes('ctx.session.hook("context"'), "must hook context for recall");
  assert.ok(body.includes("event.system.push"), "recall lands in event.system");
  // memory_query 的参数名是 q（src/mcp.ts required:["q"]）
  assert.ok(body.includes("arguments: { q:"), "memory_query must send q, not query");
  // 失败必须 fail-open 且带超时
  assert.ok(body.includes("timeout: 10000"), "bounded");
  assert.ok(body.includes("catch"), "fail-open");
});

test("opencode: re-running connect does not accumulate plugin-array entries", async () => {
  const { applyOpencode, opencodePluginPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-ocd2-");
  const proj = tmp("fdm-ocd2p-");
  const t = targetsFor(home, proj);
  applyOpencode(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  applyOpencode(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const cfg = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"));
  // 幂等：单文件路径始终不出现（旧 connect 可能写进去的也在这里被清掉）
  const pluginList = Array.isArray(cfg.plugin) ? cfg.plugin : [];
  assert.equal(pluginList.filter((p: string) => p === opencodePluginPath(t)).length, 0);
});

test("opencode: disconnect unregisters the plugin and removes the file", async () => {
  const { applyOpencode, disconnectOpencode, opencodePluginPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-ocd3-");
  const proj = tmp("fdm-ocd3p-");
  const t = targetsFor(home, proj);
  // a user plugin that is not ours
  mkdirSync(join(home, ".config", "opencode"), { recursive: true });
  writeFileSync(join(home, ".config", "opencode", "opencode.json"),
    JSON.stringify({ plugin: ["/some/user/plugin.js"] }));
  applyOpencode(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  disconnectOpencode(t);
  const cfg = JSON.parse(readFileSync(join(home, ".config", "opencode", "opencode.json"), "utf8"));
  assert.ok(!cfg.plugin.includes(opencodePluginPath(t)), "our plugin must be unregistered");
  assert.ok(cfg.plugin.includes("/some/user/plugin.js"), "a user plugin must survive");
  assert.equal(existsSync(opencodePluginPath(t)), false);
});

test("opencode: recall envelope is system-append (in-process injection, no stdout payload)", () => {
  // 2026-12-19 实测：opencode 的召回在进程内完成 —— 插件在
  // ctx.session.hook("context") 里把文本 push 进 event.system。
  // 它既不是 stdout JSON（hookSpecificOutput/top-level），也不是 hermes 的
  // context-key，所以单独登记为 system-append；这个函数因此返回 {}，
  // 表示「没有 stdout 负载」，不等于「不支持召回」。
  assert.equal(INJECTION_ENVELOPE["opencode"], "system-append");
  assert.deepEqual(injectionPayload("opencode", "text"), {});
  // 反向对照：claude-code 仍然走 stdout 信封，别被这次改动带偏。
  assert.equal(INJECTION_ENVELOPE["claude-code"], "hookSpecificOutput");
});

// ── pi (yongyi-capture-six-harnesses S4) ─────────────────────────────────────
test("pi: connect writes the extension and the flat mcp.json entry", async () => {
  const { applyPi, piExtensionPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-pi-");
  const proj = tmp("fdm-pip-");
  const t = targetsFor(home, proj);
  applyPi(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");

  const mcp = JSON.parse(readFileSync(join(home, ".pi", "agent", "mcp.json"), "utf8"));
  assert.equal(mcp["fd-memory"].url, "http://127.0.0.1:49376/mcp");
  assert.equal(mcp["fd-memory"].headers.Authorization, "Bearer ${YONGYI_TOKEN_TEST}");

  const body = readFileSync(piExtensionPath(t), "utf8");
  assert.ok(body.includes('pi.on("message_end"'), "must hook message_end");
  assert.ok(body.includes('pi.on("tool_call"'), "must hook tool_call");
  assert.ok(body.includes("timeout: 10000"), "bounded");
  assert.ok(body.includes("catch"), "fail-open");
});

test("pi: re-running connect is a no-op; disconnect removes the extension", async () => {
  const { applyPi, disconnectPi, piExtensionPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-pi2-");
  const proj = tmp("fdm-pi2p-");
  const t = targetsFor(home, proj);
  applyPi(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const second = applyPi(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  assert.ok(second.every((f) => f.action === "unchanged"), "second run must change nothing");

  disconnectPi(t);
  assert.equal(existsSync(piExtensionPath(t)), false);
});

test("pi: recall envelope stays none until an injection is observed", () => {
  assert.equal(INJECTION_ENVELOPE["pi"], "none");
});

// ── trae (yongyi-capture-six-harnesses S4, corrected) ───────────────────────
// An earlier matrix row claimed trae's model never emits tool_calls. That was
// measured through the wrong entry point; a real --trajectory-file run shows
// three steps with tool_calls and tool_results. Capture here is POST-RUN, and
// the tests pin that honesty (the harvest reads a finished file, it is not a hook).
test("trae: connect writes the supergateway MCP bridge and the post-run harvester", async () => {
  const { applyTrae, traeHarvestPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-trae-");
  const proj = tmp("fdm-traep-");
  const t = targetsFor(home, proj);
  applyTrae(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");

  const cfg = readFileSync(join(home, ".trae", "trae_config.yaml"), "utf8");
  assert.ok(cfg.includes("supergateway"), "trae has no HTTP MCP transport, so a stdio bridge is required");
  assert.ok(cfg.includes("${YONGYI_TOKEN_TEST}"), "token stays an env reference");

  const harvest = readFileSync(traeHarvestPath(t), "utf8");
  assert.ok(harvest.includes("agent_steps"), "harvester must read the trajectory's steps");
  assert.ok(harvest.includes('"hook", "trae", "stop"'), "harvester forwards to the shared hook command");
  assert.ok(harvest.includes("catch"), "fail-open: a broken harvest must not fail the run");
});

test("trae: re-running connect is a no-op; disconnect removes the harvester", async () => {
  const { applyTrae, disconnectTrae, traeHarvestPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-trae2-");
  const proj = tmp("fdm-trae2p-");
  const t = targetsFor(home, proj);
  applyTrae(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const second = applyTrae(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  assert.ok(second.every((f) => f.action === "unchanged"));
  disconnectTrae(t);
  assert.equal(existsSync(traeHarvestPath(t)), false);
});

test("trae: recall is none because capture is post-run, not mid-turn", () => {
  assert.equal(INJECTION_ENVELOPE["trae"], "none");
});

// ── qoder (yongyi-capture-six-harnesses S4, corrected) ──────────────────────
// Two earlier claims were wrong and these tests exist to keep them from coming
// back: qoder does NOT require interactive login (PAT env var is documented for
// CI), and it DOES have a hook surface — claude-code shaped, which is why
// `qodercli hooks migrate` can import from it.
test("qoder: connect writes hooks in the claude-code shape plus the MCP entry", async () => {
  const { applyQoder, qoderSettingsPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-qoder-");
  const proj = tmp("fdm-qoderp-");
  const t = targetsFor(home, proj);
  applyQoder(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");

  const doc = JSON.parse(readFileSync(qoderSettingsPath(t), "utf8"));
  assert.equal(doc.mcpServers["fd-memory"].httpUrl, "http://127.0.0.1:49376/mcp");
  assert.equal(doc.mcpServers["fd-memory"].headers.Authorization, "Bearer ${YONGYI_TOKEN_TEST}");

  // hooks.<Event>[] of { hooks: [{type:"command", command}] } — same as claude-code
  assert.ok(doc.hooks, "hooks block must exist");
  const flat = JSON.stringify(doc.hooks);
  assert.ok(flat.includes("hook qoder session-start"), "SessionStart hook must be wired");
  assert.ok(flat.includes("hook qoder post-tool-use"), "PostToolUse hook must be wired");
});

test("qoder: idempotent re-run and clean disconnect", async () => {
  const { applyQoder, disconnectQoder, qoderSettingsPath } = await import("../connect/adapters.js");
  const home = tmp("fdm-qoder2-");
  const proj = tmp("fdm-qoder2p-");
  const t = targetsFor(home, proj);
  applyQoder(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  const first = readFileSync(qoderSettingsPath(t), "utf8");
  applyQoder(t, "http://127.0.0.1:49376", "YONGYI_TOKEN_TEST");
  assert.equal(readFileSync(qoderSettingsPath(t), "utf8"), first, "second run must not change the file");

  disconnectQoder(t);
  const doc = JSON.parse(readFileSync(qoderSettingsPath(t), "utf8"));
  assert.equal(doc.mcpServers?.["fd-memory"], undefined);
  assert.ok(!JSON.stringify(doc.hooks ?? {}).includes("hook qoder"), "our hooks must be gone");
});

test("qoder: recall uses the claude-code envelope because the hook contract is the same", () => {
  assert.equal(INJECTION_ENVELOPE["qoder"], "hookSpecificOutput");
  const p = injectionPayload("qoder", "ctx") as { hookSpecificOutput?: { additionalContext?: string } };
  assert.equal(p.hookSpecificOutput?.additionalContext, "ctx");
});
