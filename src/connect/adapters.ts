// Harness adapters (add-yongyi-complete-solution D4, tasks 3.2–3.7): per
// harness a pure generator (config objects + managed block text) and an
// applier (marker-aware merge into the target files; idempotent; everything
// outside the managed region preserved byte-for-byte).
//
// Write targets are parameterized (homeDir/projectDir) so tests run against
// temp directories. Defaults follow the real shapes probed on a live machine:
//   claude-code → ~/.claude.json (mcpServers), ~/.claude/settings.json
//                 (hooks.<Event>), ./CLAUDE.md (project scope)
//   zcode       → ~/.zcode/cli/config.json (mcp.servers + hooks.<Event>),
//                 ./AGENTS.md (project scope)
// Both harnesses keep the same hook-entry schema: { matcher, hooks:
// [{ type: "command", command, timeout }] } inside hooks.<EventName> arrays.

import { mkdirSync, readFileSync, writeFileSync, existsSync, unlinkSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import { upsertManagedBlock, removeManagedBlock } from "./managed-block.js";
import YAML from "yaml";
import { MCP_SERVER_NAME, managedDisciplineBlock, disciplineText, platformDisciplineText } from "./discipline-text.js";
import type { Harness } from "./credentials.js";

export interface ConnectTargets {
  homeDir: string;
  projectDir: string;
  binName: string; // hook command head, normally "yongyi"
}

export type FileAction = "created" | "updated" | "unchanged" | "removed" | "absent";

export interface FileWrite {
  path: string;
  action: FileAction;
}

export interface ConnectReport {
  harness: Harness;
  namespace: string;
  rootKey: string;
  token_reused: boolean;
  mcp_url: string;
  snippet?: string; // `connect mcp` only
  files: FileWrite[];
}

export const HOOK_EVENTS = ["SessionStart", "Stop", "PostToolUse"] as const;
export type HookEventName = (typeof HOOK_EVENTS)[number];

const KEBAB: Record<HookEventName, string> = {
  SessionStart: "session-start",
  Stop: "stop",
  PostToolUse: "post-tool-use",
};

export function mcpUrlFor(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "") + "/mcp";
}

// Pure generator: the MCP server entry. The person token appears ONLY as an
// environment-variable reference — never a literal (spec: 不内嵌明文令牌).
export function mcpServerEntry(baseUrl: string, envVar: string): Record<string, unknown> {
  return {
    type: "http",
    url: mcpUrlFor(baseUrl),
    headers: { Authorization: "Bearer ${" + envVar + "}" },
  };
}

function hookCommand(targets: ConnectTargets, harness: Harness, event: HookEventName): string {
  return `${targets.binName} hook ${harness} ${KEBAB[event]}`;
}

// Pure generator: the hook wiring entry for one event.
export function hookEntry(targets: ConnectTargets, harness: Harness, event: HookEventName): Record<string, unknown> {
  return {
    matcher: "",
    hooks: [{ type: "command", command: hookCommand(targets, harness, event), timeout: 10 }],
  };
}

function isOurHookEntry(entry: unknown, prefix: string): boolean {
  if (!entry || typeof entry !== "object") return false;
  const hooks = (entry as { hooks?: unknown }).hooks;
  if (!Array.isArray(hooks) || hooks.length === 0) return false;
  return hooks.every(
    (h) => typeof (h as { command?: unknown })?.command === "string" && (h as { command: string }).command.startsWith(prefix),
  );
}

function writeJson(path: string, doc: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(doc, null, 2) + "\n");
}

// Read-modify-write a JSON file. `changed` compares structure, so re-running
// connect on an already-formatted file never rewrites it (idempotency).
// `removedLabel` renames the action when the mutation removes our artifacts
// (disconnect reporting), defaulting to "updated".
function applyJson(path: string, mutate: (doc: Record<string, unknown>) => void, removedLabel: FileAction = "updated"): FileWrite {
  const existed = existsSync(path);
  let doc: Record<string, unknown> = {};
  if (existed) {
    try {
      doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    } catch {
      throw new Error(`connect: target file is not valid JSON: ${path}`);
    }
  }
  const before = JSON.stringify(doc);
  mutate(doc);
  if (JSON.stringify(doc) === before) return { path, action: "unchanged" };
  writeJson(path, doc);
  return { path, action: existed ? removedLabel : "created" };
}

// Apply a JSON-file object-map entry (mcpServers / mcp.servers).
function applyServerEntry(path: string, containers: string[], entry: Record<string, unknown>): FileWrite {
  return applyJson(path, (doc) => {
    let node = doc;
    for (const key of containers) {
      if (!node[key] || typeof node[key] !== "object" || Array.isArray(node[key])) node[key] = {};
      node = node[key] as Record<string, unknown>;
    }
    node[MCP_SERVER_NAME] = entry;
  });
}

function removeServerEntry(path: string, containers: string[]): FileWrite {
  if (!existsSync(path)) return { path, action: "absent" };
  let doc: Record<string, unknown>;
  try {
    doc = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  } catch {
    return { path, action: "absent" };
  }
  const before = JSON.stringify(doc);
  // Walk the container chain keeping references, delete the entry, then drop
  // now-empty ancestors bottom-up (never the document root itself).
  const chain: Array<{ parent: Record<string, unknown>; key: string; node: Record<string, unknown> }> = [];
  let node: Record<string, unknown> | undefined = doc;
  for (const key of containers) {
    const next = node?.[key];
    if (!next || typeof next !== "object" || Array.isArray(next)) { node = undefined; break; }
    chain.push({ parent: node!, key, node: next as Record<string, unknown> });
    node = next as Record<string, unknown>;
  }
  if (node) {
    delete node[MCP_SERVER_NAME];
    for (let i = chain.length - 1; i >= 0; i--) {
      if (Object.keys(chain[i].node).length === 0) delete chain[i].parent[chain[i].key];
      else break;
    }
  }
  if (JSON.stringify(doc) === before) return { path, action: "unchanged" };
  writeJson(path, doc);
  return { path, action: "removed" };
}

function hookPrefix(targets: ConnectTargets, harness: Harness): string {
  return `${targets.binName} hook ${harness} `;
}

// Merge our hook entry into hooks.events.<Event> arrays — one entry per event,
// no duplicates on re-run (spec scenario: 幂等重跑).
//
// 层级必须是 hooks.events.<Event>（2026-11-16 实测）：写进 hooks.<Event> 会让
// ZCode 判定整个 hooks 段非法（"Unrecognized keys: SessionStart, Stop,
// PostToolUse"），于是**所有 hook 静默失效**——包括别的工具装的 build-guard。
// 症状极隐蔽：connect 报成功、config 是合法 JSON，但 `config.file.invalid`
// 在日志里刷了 172 次而无人察觉。
// The two harnesses nest hooks DIFFERENTLY, and getting it wrong is silent:
//   claude-code : settings.hooks.<Event>            (flat)
//   zcode       : config.hooks.events.<Event>       (nested; requires
//                 hooks.enabled and rejects unknown keys at the top level)
// Writing zcode's hooks into the flat shape made ZCode reject the WHOLE hooks
// block ("Unrecognized keys"), which silently killed every hook — including
// build-guard — while `connect` still reported success. So the container is
// chosen by harness, never shared.
function hooksContainer(doc: Record<string, unknown>, harness: Harness): Record<string, unknown> {
  const hooks = doc.hooks as Record<string, unknown>;
  if (harness !== "zcode") return hooks;
  if (!hooks.events || typeof hooks.events !== "object" || Array.isArray(hooks.events)) hooks.events = {};
  return hooks.events as Record<string, unknown>;
}

function wireHooks(doc: Record<string, unknown>, targets: ConnectTargets, harness: Harness): void {
  if (!doc.hooks || typeof doc.hooks !== "object" || Array.isArray(doc.hooks)) doc.hooks = {};
  const hooks = doc.hooks as Record<string, unknown>;
  if (harness === "zcode" && hooks.enabled === undefined) hooks.enabled = true;
  const events = hooksContainer(doc, harness);
  const prefix = hookPrefix(targets, harness);
  for (const event of HOOK_EVENTS) {
    const arr = Array.isArray(events[event]) ? (events[event] as unknown[]) : [];
    if (arr.some((e) => isOurHookEntry(e, prefix))) continue;
    events[event] = [...arr, hookEntry(targets, harness, event)];
  }
}

function unwireHooks(doc: Record<string, unknown>, targets: ConnectTargets, harness: Harness): void {
  const hooks = doc.hooks;
  if (!hooks || typeof hooks !== "object" || Array.isArray(hooks)) return;
  const events = hooksContainer(doc, harness);
  const prefix = hookPrefix(targets, harness);
  for (const event of HOOK_EVENTS) {
    const arr = (events as Record<string, unknown>)[event];
    if (!Array.isArray(arr)) continue;
    (events as Record<string, unknown>)[event] = arr.filter((e) => !isOurHookEntry(e, prefix));
  }
}

function applyMarkdownBlock(path: string): FileWrite {
  const existed = existsSync(path);
  const content = existed ? readFileSync(path, "utf8") : "";
  const edit = upsertManagedBlock(content, disciplineText);
  if (!edit.changed) return { path, action: "unchanged" };
  writeFileSync(path, edit.text);
  return { path, action: existed ? "updated" : "created" };
}

function removeMarkdownBlock(path: string): FileWrite {
  if (!existsSync(path)) return { path, action: "absent" };
  const edit = removeManagedBlock(readFileSync(path, "utf8"));
  if (!edit.changed) return { path, action: "unchanged" };
  // A file that held only the managed block goes away entirely — that is the
  // file connect created, so disconnect restores its absence.
  if (edit.text === "") {
    unlinkSync(path);
    return { path, action: "removed" };
  }
  writeFileSync(path, edit.text);
  return { path, action: "removed" };
}

export function claudeJsonPath(t: ConnectTargets): string {
  return t.homeDir + "/.claude.json";
}
export function claudeSettingsPath(t: ConnectTargets): string {
  return t.homeDir + "/.claude/settings.json";
}
export function zcodeConfigPath(t: ConnectTargets): string {
  return t.homeDir + "/.zcode/cli/config.json";
}
export function disciplineMdPath(t: ConnectTargets, harness: Harness): string {
  return t.projectDir + (harness === "claude-code" ? "/CLAUDE.md" : "/AGENTS.md");
}

// ── claude-code ──────────────────────────────────────────────────────────────
export function applyClaudeCode(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  return [
    applyServerEntry(claudeJsonPath(t), ["mcpServers"], mcpServerEntry(baseUrl, envVar)),
    applyJson(claudeSettingsPath(t), (doc) => wireHooks(doc, t, "claude-code")),
    applyMarkdownBlock(t.projectDir + "/CLAUDE.md"),
  ];
}

export function disconnectClaudeCode(t: ConnectTargets): FileWrite[] {
  return [
    removeServerEntry(claudeJsonPath(t), ["mcpServers"]),
    applyJson(claudeSettingsPath(t), (doc) => unwireHooks(doc, t, "claude-code"), "removed"),
    removeMarkdownBlock(t.projectDir + "/CLAUDE.md"),
  ];
}

// ── zcode ────────────────────────────────────────────────────────────────────
export function applyZcode(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  return [
    applyServerEntry(zcodeConfigPath(t), ["mcp", "servers"], mcpServerEntry(baseUrl, envVar)),
    applyJson(zcodeConfigPath(t), (doc) => wireHooks(doc, t, "zcode")),
    applyMarkdownBlock(t.projectDir + "/AGENTS.md"),
  ];
}

export function disconnectZcode(t: ConnectTargets): FileWrite[] {
  return [
    removeServerEntry(zcodeConfigPath(t), ["mcp", "servers"]),
    applyJson(zcodeConfigPath(t), (doc) => unwireHooks(doc, t, "zcode"), "removed"),
    removeMarkdownBlock(t.projectDir + "/AGENTS.md"),
  ];
}

// ── workbuddy (unify-harness-delivery 3.2) ───────────────────────────────────
//
// Two facts shape this adapter, both probed on a live install (2026-11-18):
//
//  1. MCP config is the client's own file: `~/.workbuddy/mcp.json`, entry shape
//     { type: "http", url, headers } under `mcpServers` — same entry shape as
//     Claude Code, different path. The facet CLI already writes this file, so
//     both products converge on one place rather than two.
//
//  2. There is NO user-level `hooks` key in `~/.workbuddy/settings.json` (top
//     keys: sandbox / claw / enabledPlugins / …). Every hook this client runs
//     lives inside a PLUGIN and is referenced from its `plugin.json`. So writing
//     a hooks block here would be a silent no-op — exactly the failure we spent
//     this change removing. Capture reaches this client through the plugin
//     channel (a pack that declares `memory` ships hooks/hooks.json); this
//     adapter does not pretend to wire it.
//
// Discipline goes to `CODEBUDDY.md` — the project rules filename this client
// family actually reads (110 references in its own shipped plugin bundle vs 23
// for AGENTS.md).
export function workbuddyMcpPath(t: ConnectTargets): string {
  return t.homeDir + "/.workbuddy/mcp.json";
}
export function workbuddyDisciplinePath(t: ConnectTargets): string {
  return t.projectDir + "/CODEBUDDY.md";
}

export function applyWorkbuddy(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  return [
    applyServerEntry(workbuddyMcpPath(t), ["mcpServers"], mcpServerEntry(baseUrl, envVar)),
    applyMarkdownBlock(workbuddyDisciplinePath(t)),
  ];
}

export function disconnectWorkbuddy(t: ConnectTargets): FileWrite[] {
  return [
    removeServerEntry(workbuddyMcpPath(t), ["mcpServers"]),
    removeMarkdownBlock(workbuddyDisciplinePath(t)),
  ];
}

// ── gemini-cli / qwen (unify-harness-delivery 3.4) ───────────────────────────
//
// Both are Gemini-CLI-shaped forks: `~/.<name>/settings.json`, servers under
// `mcpServers` with `{ httpUrl, headers }` (note: `httpUrl`, not `url`), and a
// flat `hooks.<Event>` array of `{ matcher, hooks }` entries — the same nesting
// Claude Code uses. Their hook OUTPUT protocol also matches
// (hookSpecificOutput.additionalContext), which is why both are in
// INJECTION_ENVELOPE.
//
// Before this, both were wired to a DIFFERENT memory product on a dead port
// (:49374) and a separate near-empty store. Same events, right target.
function geminiFamilySettingsPath(t: ConnectTargets, dir: string): string {
  return `${t.homeDir}/${dir}/settings.json`;
}
function geminiFamilyServerEntry(baseUrl: string, envVar: string): Record<string, unknown> {
  return {
    httpUrl: mcpUrlFor(baseUrl),
    timeout: 5000,
    headers: { Authorization: "Bearer ${" + envVar + "}" },
  };
}

export function applyGeminiFamily(t: ConnectTargets, dir: string, harness: Harness, baseUrl: string, envVar: string): FileWrite[] {
  const file = geminiFamilySettingsPath(t, dir);
  return [
    applyServerEntry(file, ["mcpServers"], geminiFamilyServerEntry(baseUrl, envVar)),
    applyJson(file, (doc) => wireHooks(doc, t, harness)),
  ];
}

export function disconnectGeminiFamily(t: ConnectTargets, dir: string, harness: Harness): FileWrite[] {
  const file = geminiFamilySettingsPath(t, dir);
  return [
    removeServerEntry(file, ["mcpServers"]),
    applyJson(file, (doc) => unwireHooks(doc, t, harness), "removed"),
  ];
}

// ── generic mcp ──────────────────────────────────────────────────────────────
// Pure generator for `connect mcp`: a paste-ready snippet for any MCP client.
// Never touches a tool-specific config file; token stays an env reference.
export function genericMcpSnippet(baseUrl: string, envVar: string): string {
  return JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: mcpServerEntry(baseUrl, envVar) } }, null, 2);
}

// ── dify (add-yongyi-connect-dify-coze, D1–D3) ───────────────────────────────
// Dify is a UI-configured platform: there is no config file to merge into, so
// this adapter is a RECIPE generator (structured object + terminal renderer).
// Two facts from the reconnaissance drive the shape:
//   • Dify speaks HTTP-transport MCP only — our streamable-http endpoint is
//     natively in shape, so integration is configuration, not code;
//   • Dify applications reference a server by its `identifier`, and renaming
//     breaks every existing reference — so the identifier is pinned.
// Dify has no turn/hook surface, so the platform-guaranteed L0 capture lane is
// unreachable there: the discipline block is Dify's ONLY memory write path,
// and the recipe says so instead of pretending otherwise.

export const DIFY_SERVER_IDENTIFIER = "yongyi";

// The tool names a correctly configured Dify tool list must show. Kept as data
// so a test can cross-check it against the live MCP surface (mcp.ts buildTools)
// — drift in either direction fails the suite.
export const DIFY_VERIFY_TOOLS = [
  "memory_write_page",
  "memory_query",
  "memory_recent",
  "memory_handoff_begin",
  "memory_handoff_list",
] as const;

export interface DifyRecipe {
  identifier: string;
  serverUrl: string;
  identity: string;
  headerName: string;
  headerValueRef: string; // env reference, never a literal token
  tokenCommand: string; // how to reveal the header value locally
  steps: string[];
  discipline: string;
  verification: readonly string[];
  honesty: string;
}

// The header the user pastes into Dify, as an environment reference. Dify's UI
// needs the literal value, so the recipe tells the operator how to print it
// from the 0600 env file instead of embedding it in the recipe text.
export function difyHeaderValueRef(envVar: string): string {
  return "Bearer ${" + envVar + "}";
}

export function difyTokenCommand(envVar: string): string {
  return `. "\${YONGYI_HOME:-\$HOME/.yongyi}/env" && printf 'Bearer %s\\n' "\${${envVar}}"`;
}

export function difyRecipe(args: { baseUrl: string; identity: string; envVar: string }): DifyRecipe {
  const serverUrl = mcpUrlFor(args.baseUrl);
  return {
    identifier: DIFY_SERVER_IDENTIFIER,
    serverUrl,
    identity: "u/" + args.identity,
    headerName: "Authorization",
    headerValueRef: difyHeaderValueRef(args.envVar),
    tokenCommand: difyTokenCommand(args.envVar),
    steps: [
      `Dify 控制台 → Integrations（工具）→ Tools → 添加 MCP 服务器`,
      `transport 选 HTTP（Dify 仅支持 HTTP transport 的 MCP 服务器），URL 填 ${serverUrl}`,
      `名称可自定为 fd-memory；identifier 必须为 ${DIFY_SERVER_IDENTIFIER}——Dify 按 identifier 引用服务器，改名会使已有应用的引用失效`,
    ],
    discipline: platformDisciplineText,
    verification: DIFY_VERIFY_TOOLS,
    honesty:
      "Dify 没有回合 hook 面：平台担保的自动捕获在此不可达，回合与工具事件不会自动落 L0。上面这段纪律提示词是 Dify 侧唯一的记忆写路径——agent 自觉写，不是平台担保。",
  };
}

// Dify's UI is the target; the CLI's job is to say exactly what to click and
// paste, in an order that works on the first try.
export function renderDifyRecipe(r: DifyRecipe): string {
  const lines: string[] = [];
  lines.push("Dify 接入配方（永忆 / fd-memory）");
  lines.push(`  服务      ${r.serverUrl}`);
  lines.push(`  身份根    ${r.identity}`);
  lines.push(`  identifier ${r.identifier}`);
  lines.push("");
  lines.push("① 添加 MCP 服务器");
  r.steps.forEach((s, i) => lines.push(`   ${i + 1}. ${s}`));
  lines.push("");
  lines.push("② 自定义 header（认证，每请求携带）");
  lines.push(`   ${r.headerName}: ${r.headerValueRef}`);
  lines.push("   令牌不写进配方正文（避免明文外泄）。在本机取出整行值再粘贴到 Dify 的 header 值：");
  lines.push(`     ${r.tokenCommand}`);
  lines.push("");
  lines.push("③ 系统提示词纪律区块（整段粘贴到 Agent 应用的系统提示词/指令）");
  lines.push(r.discipline);
  lines.push("");
  lines.push("④ 验证（Dify 工具列表应出现下列工具，出现即通）");
  for (const tool of r.verification) lines.push(`   - ${tool}`);
  lines.push("   不出现：先查 URL 可达性（Dify 所在网络能否访问服务端点），再查 header 是否带 Bearer 前缀。");
  lines.push("");
  lines.push("边界：" + r.honesty);
  return lines.join("\n");
}

export function difyDisconnectNotes(serverUrl: string): string[] {
  return [
    `Dify 控制台 → Integrations（工具）→ Tools → 找到 identifier 为 ${DIFY_SERVER_IDENTIFIER} 的服务器（${serverUrl}）并移除`,
    `引用过它的 Agent/Chatflow/Workflow 要重新选工具；系统提示词里的纪律段落请一并删除`,
  ];
}

// ── coze (honest recon, D2) ──────────────────────────────────────────────────
// Coze Studio (open source) has no MCP client capability — the tracked issues
// are still open. So this adapter ships reconnaissance, not steps: credentials
// and the endpoint are prepared for the day the commercial build supports it,
// and the output never claims support it does not have.
export const COZE_RECON_DATE = "2026-11-07";
export const COZE_RECON_ISSUES = [
  "https://github.com/coze-dev/coze-studio/issues/7",
  "https://github.com/coze-dev/coze-studio/issues/2079",
  "https://github.com/coze-dev/coze-studio/issues/628",
] as const;

export interface CozeRecon {
  date: string;
  supported: false;
  status: string;
  issues: readonly string[];
  serverUrl: string;
  identity: string;
  headerValueRef: string;
  tokenCommand: string;
  prepared: string;
}

export function cozeRecon(args: { baseUrl: string; identity: string; envVar: string }): CozeRecon {
  return {
    date: COZE_RECON_DATE,
    supported: false,
    status:
      "coze-studio 开源版没有 MCP client 能力：平台侧无法把外部 MCP 服务器挂成工具，因此现在没有可执行的接入路径。商业版（coze.cn）的 MCP 文档页无法无头勘定，待有账号时实机验证。",
    issues: COZE_RECON_ISSUES,
    serverUrl: mcpUrlFor(args.baseUrl),
    identity: "u/" + args.identity,
    headerValueRef: difyHeaderValueRef(args.envVar),
    tokenCommand: difyTokenCommand(args.envVar),
    prepared:
      "端点、身份绑定与 person 令牌已备好（写入 0600 凭据文件）。等平台侧支持 HTTP transport 的 MCP 客户端，直接用同一套 URL + 请求头即可，无需重新铸造身份。",
  };
}

export function renderCozeRecon(r: CozeRecon): string {
  const lines: string[] = [];
  lines.push("Coze 接入现状（诚实结论：暂不支持）");
  lines.push(`  勘定日期  ${r.date}`);
  lines.push(`  结论      ${r.status}`);
  lines.push("  跟踪      ");
  for (const issue of r.issues) lines.push(`     - ${issue}`);
  lines.push("");
  lines.push("已备好的料（等平台支持后即用）");
  lines.push(`  服务      ${r.serverUrl}`);
  lines.push(`  身份根    ${r.identity}`);
  lines.push(`  请求头    Authorization: ${r.headerValueRef}`);
  lines.push(`  取值      ${r.tokenCommand}`);
  lines.push("");
  lines.push(r.prepared);
  lines.push("本次没有写入任何平台配置，也没有生成接入步骤——支持就是支持，不支持不假装。");
  return lines.join("\n");
}

export function cozeDisconnectNotes(): string[] {
  return [
    "coze 未写入任何平台配置，无需在平台侧移除",
    "本侧备料（凭据文件中的 coze 绑定与导出的令牌变量）已清理；身份根与记忆数据不动",
  ];
}

// ── hermes (yongyi-capture-six-harnesses S2) ─────────────────────────────────
//
// hermes keeps EVERYTHING in one YAML file: `~/.hermes/config.yaml`. Two facts
// from the vendor docs (hermes-agent.nousresearch.com, read 2026-11-28):
//
//  1. Shell hooks live in a top-level `hooks:` list of
//     `{event, command, when?}` items — NOT a per-event object map like
//     claude-code/zcode. Events we need: `on_session_start`, `post_tool_call`,
//     `pre_llm_call`.
//  2. A shell hook responds by printing JSON on stdout. For `pre_llm_call` the
//     injection shape is `{"context": "<text>"}` (a plain string also works).
//     Empty output is a legal silent no-op. That is a THIRD envelope, distinct
//     from claude-code's hookSpecificOutput and from a bare top-level key — so
//     INJECTION_ENVELOPE gains a `context-key` value rather than reusing one.
//
// hermes asks the user to confirm each (event, command) pair on first use.
// connect reports that so a prompt is not mistaken for a broken install.
//
// YAML is parsed and rewritten, never string-spliced: a text-marker edit on a
// file that also holds `model:`, `mcp_servers:` and `plugins:` silently
// corrupts the wrong block (that exact failure has bitten this workspace).
export function hermesConfigPath(t: ConnectTargets): string {
  return `${t.homeDir}/.hermes/config.yaml`;
}

/** The hook events we install, mapped to the kebab spelling `hook` accepts. */
// Only two entries on purpose.
//
// `on_session_start` is NOT installed: hermes documents its return value as
// "Ignored", so wiring it to `yongyi hook hermes session-start` would inject
// recall into a return slot nobody reads AND write a second observation for the
// same session. `pre_llm_call` fires on every turn including the first, so it
// covers both the recall injection and the session's first capture.
const HERMES_HOOKS: ReadonlyArray<readonly [string, HookEventName]> = [
  ["pre_llm_call", "SessionStart"], // injects {"context": …} AND captures the turn
  ["post_tool_call", "PostToolUse"],
];

function readYamlDoc(path: string): Record<string, unknown> {
  if (!existsSync(path)) return {};
  const parsed = YAML.parse(readFileSync(path, "utf8")) as unknown;
  if (parsed === null || parsed === undefined) return {};
  if (typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`connect: target file is not a YAML mapping: ${path}`);
  }
  return parsed as Record<string, unknown>;
}

function yamlChanged(path: string, doc: Record<string, unknown>, before: string): FileWrite {
  const next = YAML.stringify(doc);
  if (next === before) return { path, action: "unchanged" };
  const existed = existsSync(path);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, next);
  return { path, action: existed ? "updated" : "created" };
}

export function applyHermes(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  const path = hermesConfigPath(t);
  const doc = readYamlDoc(path);
  const before = JSON.stringify(doc);

  const servers = (doc.mcp_servers ??= {}) as Record<string, unknown>;
  servers[MCP_SERVER_NAME] = { url: mcpUrlFor(baseUrl), headers: { Authorization: "Bearer ${" + envVar + "}" } };

  const hooks = Array.isArray(doc.hooks) ? (doc.hooks as unknown[]) : ((doc.hooks = []), doc.hooks as unknown[]);
  // Match on BOTH event and command: all our entries share one command prefix
  // (`yongyi hook hermes `), so matching on the prefix alone collapses the
  // three events into one slot (found by the test below, 2026-11-28).
  for (const [event, name] of HERMES_HOOKS) {
    const command = hookCommand(t, "hermes", name);
    const at = hooks.findIndex(
      (h) =>
        (h as { event?: unknown })?.event === event &&
        typeof (h as { command?: unknown })?.command === "string" &&
        (h as { command: string }).command === command,
    );
    if (at >= 0) hooks[at] = { event, command, timeout: 10 };
    else hooks.push({ event, command, timeout: 10 });
  }
  return [applyMarkdownBlock(t.projectDir + "/AGENTS.md"), yamlChanged(path, doc, before)];
}

export function disconnectHermes(t: ConnectTargets): FileWrite[] {
  const path = hermesConfigPath(t);
  if (!existsSync(path)) return [{ path, action: "absent" }];
  const doc = readYamlDoc(path);
  const before = JSON.stringify(doc);

  const servers = doc.mcp_servers as Record<string, unknown> | undefined;
  if (servers && MCP_SERVER_NAME in servers) delete servers[MCP_SERVER_NAME];
  if (Array.isArray(doc.hooks)) {
    doc.hooks = (doc.hooks as unknown[]).filter(
      (h) => !(typeof (h as { command?: unknown })?.command === "string" &&
        (h as { command: string }).command.startsWith(hookPrefix(t, "hermes"))),
    );
  }
  const written = yamlChanged(path, doc, before);
  return [
    { ...written, action: written.action === "unchanged" ? "unchanged" : "removed" },
    removeMarkdownBlock(t.projectDir + "/AGENTS.md"),
  ];
}

// ── openclaw (yongyi-capture-six-harnesses S3) ────────────────────────────────
//
// openclaw has no shell-hook surface: its internal hooks are JS modules that run
// INSIDE the gateway process (`HOOK.md` descriptor + a default-exported handler,
// discovered from `~/.openclaw/hooks/<name>/`). Vendor docs, read 2026-11-28.
//
// So capture here is a thin BRIDGE, not a second implementation: the handler
// serialises the event context and hands it to the same `yongyi hook` command
// every other harness uses. Event→/observe mapping stays in hook-forward.ts —
// duplicating it here would create the second source of truth this workspace
// keeps getting bitten by.
//
// Three properties the handler must have, and why:
//   • fail-open — it runs in-process, so a throw or a hang would take the
//     gateway's hook path down with it. Every failure is swallowed to stderr.
//   • bounded — a 10s timeout, matching the budget the other hooks declare.
//   • no injection — openclaw's internal hooks are observation points; recall
//     rides `before_prompt_build` (a plugin hook) which we do not install here,
//     so INJECTION_ENVELOPE stays `none` rather than shipping a guess.
export const OPENCLAW_HOOK_DIR = "yongyi-bridge";

export function openclawHookDir(t: ConnectTargets): string {
  return `${t.homeDir}/.openclaw/hooks/${OPENCLAW_HOOK_DIR}`;
}

const OPENCLAW_HOOKS_MD = `---
name: ${OPENCLAW_HOOK_DIR}
description: "Forward openclaw turn events to the yongyi (永忆) memory service"
metadata:
  { "openclaw": { "events": ["message:received", "session:patch"] } }
---

# yongyi bridge

Managed by \`yongyi connect openclaw\`. Disconnect with \`yongyi disconnect openclaw\`.

Forwards message and session events to \`yongyi hook openclaw <event>\` so they
land as observations in your memory root. The handler is fail-open: if the
command is missing or the service is unreachable the event is dropped and the
gateway turn is unaffected.
`;

function openclawHandlerJs(): string {
  // Kept dependency-free and tiny: it runs in the gateway process, so anything
  // heavy here is paid on every message.
  return `// Managed by \`yongyi connect openclaw\` — rewritten on every connect.
// Fail-open by design: this runs in-process, and a throw would break the
// gateway's hook path for every other hook too.
import { spawnSync } from "node:child_process";

const EVENT_MAP = { "message:received": "stop", "session:patch": "session-start" };

export default function handler(event) {
  try {
    const ourEvent = EVENT_MAP[event?.type + ":" + event?.action] ?? null;
    if (!ourEvent) return;
    // hook-forward.ts reads canonical field names (session_id/prompt/tool_name).
    // openclaw hands us event.context.content, so translate rather than teach
    // the shared mapper a second vocabulary.
    const ctx = event?.context ?? {};
    const payload = {
      session_id: event?.sessionKey,
      prompt: typeof ctx.content === "string" ? ctx.content : JSON.stringify(ctx),
      cwd: ctx.cwd,
      tool_name: ctx.toolName ?? ctx.tool_name,
    };
    spawnSync("yongyi", ["hook", "openclaw", ourEvent], {
      // Windows resolves yongyi through a .cmd shim; spawnSync cannot exec that
      // directly, so the forward silently no-ops there (found on windows-admin).
      shell: process.platform === "win32",
      input: JSON.stringify(payload),
      timeout: 10000,
      stdio: ["pipe", "ignore", "inherit"],
    });
  } catch (err) {
    // never let the bridge break a turn
    console.error("[yongyi-bridge] forward failed:", err?.message ?? err);
  }
}
`;
}

export function applyOpenclaw(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  const dir = openclawHookDir(t);
  const files: FileWrite[] = [
    applyServerEntry(`${t.homeDir}/.openclaw/openclaw.json`, ["mcp", "servers"], {
      url: mcpUrlFor(baseUrl),
      transport: "streamable-http",
      headers: { Authorization: "Bearer ${" + envVar + "}" },
    }),
  ];
  // Managed files: write only when content differs, so a re-run is a no-op.
  for (const [name, body] of [["HOOK.md", OPENCLAW_HOOKS_MD], ["handler.js", openclawHandlerJs()]] as const) {
    const path = `${dir}/${name}`;
    const existed = existsSync(path);
    if (existed && readFileSync(path, "utf8") === body) {
      files.push({ path, action: "unchanged" });
      continue;
    }
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, body);
    files.push({ path, action: existed ? "updated" : "created" });
  }
  return files;
}

export function disconnectOpenclaw(t: ConnectTargets): FileWrite[] {
  const dir = openclawHookDir(t);
  const files: FileWrite[] = [
    removeServerEntry(`${t.homeDir}/.openclaw/openclaw.json`, ["mcp", "servers"]),
  ];
  if (existsSync(dir)) {
    rmSync(dir, { recursive: true, force: true });
    files.push({ path: dir, action: "removed" });
  } else {
    files.push({ path: dir, action: "absent" });
  }
  return files;
}

// ── opencode (yongyi-capture-six-harnesses S4) ───────────────────────────────
//
// opencode's plugin API is a JS module surface, like openclaw — but it is
// registered by PATH in `opencode.json`'s `plugin` array rather than discovered
// from a directory. Vendor docs (opencode plugins/server, read 2026-11-28):
//   ctx.session.hook("prompt", cb)          — every turn's prompt
//   ctx.tool.hook("execute.after", cb)      — after each tool call
// Both run in-process, so the same three properties apply as openclaw:
// fail-open, bounded, and no second event-mapping table.
export function opencodePluginPath(t: ConnectTargets): string {
  return `${t.homeDir}/.config/opencode/plugins/yongyi-bridge.js`;
}

function opencodePluginJs(baseUrl: string, envVar: string): string {
  return `// Managed by \`yongyi connect opencode\` — rewritten on every connect.
// Fail-open: this runs in-process, so a throw would break opencode's hook path.
//
// Shape (opencode 2.6.4, vendor docs build/plugins/server read 2026-12-19):
//   export default { id, setup(ctx) }
// \`setup\` is the plain-promise entry. \`effect\` is the Effect-TS entry — writing
// an async function there never settles and every prompt then dies at the turn
// deadline, so it must stay \`setup\`.
//
// Recall rides \`ctx.session.hook("context")\`: opencode's own IdentityPlugin and
// OptimizePlugin push into \`event.system\` there, and the hook sees the message
// list, so we can query memory by the last user turn and append what we recall.
import { spawnSync } from "node:child_process";
import { appendFileSync } from "node:fs";

const MEMORY_URL = process.env.YONGYI_URL || "${baseUrl}";
const RECALL_TIMEOUT_MS = Number(process.env.YONGYI_RECALL_TIMEOUT_MS || 2500);
const RECALL_LIMIT = Number(process.env.YONGYI_RECALL_LIMIT || 4);
const RECALL_DISABLED = process.env.YONGYI_RECALL === "0";

function bearer() {
  return process.env.${envVar} || "";
}

function forward(event, payload) {
  try {
    spawnSync("yongyi", ["hook", "opencode", event], {
      shell: process.platform === "win32",
      input: JSON.stringify(payload),
      timeout: 10000,
      stdio: ["pipe", "ignore", "inherit"],
    });
  } catch (err) {
    console.error("[yongyi-bridge] forward failed:", err?.message ?? err);
  }
}

// Appends one line to YONGYI_RECALL_LOG (default /tmp/yongyi-recall.log).
// opencode's own logging swallows a plugin's stderr, so a file is the only
// durable channel to prove the hook ran. Never throws.
function recallTrace(line) {
  try {
    const target = process.env.YONGYI_RECALL_LOG || "/tmp/yongyi-recall.log";
    appendFileSync(target, new Date().toISOString() + " [yongyi-bridge] " + line + "\\n");
  } catch {
    /* trace must never break the turn */
  }
}

function lastUserText(messages) {
  const list = Array.isArray(messages) ? messages : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const m = list[i];
    if (m?.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((p) => (typeof p === "string" ? p : p?.type === "text" ? p.text : "")).join(" ").trim();
    }
  }
  return "";
}

// MCP answers a tools/call as { result: { content: [{ type: "text", text: "<json>" }] } }.
// memory_query puts hits under \`results\`, memory_recent under \`pages\`, and the
// summary field is \`snippet\`. Older shapes (structuredContent, bare JSON, SSE
// framing) are accepted too so a server-side change cannot silently blank recall.
function collectHits(obj) {
  if (!obj || typeof obj !== "object") return [];
  const hits = obj.results ?? obj.hits ?? obj.pages ?? [];
  if (!Array.isArray(hits)) return [];
  return hits
    .map((h) => ({
      path: h?.path ?? h?.id ?? "",
      text: String(h?.snippet ?? h?.excerpt ?? h?.summary ?? h?.text ?? h?.title ?? "").trim().slice(0, 400),
    }))
    .filter((h) => h.text && !/^\\[undefined\\]$/.test(h.text));
}

function parseHits(raw) {
  const envelopes = [];
  for (const line of String(raw).split("\\n")) {
    const t = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (t.startsWith("{")) envelopes.push(t);
  }
  for (const c of envelopes.reverse()) {
    let msg;
    try { msg = JSON.parse(c); } catch { continue; }
    const result = msg?.result ?? msg;
    const direct = collectHits(result?.structuredContent);
    if (direct.length) return direct;
    for (const block of Array.isArray(result?.content) ? result.content : []) {
      if (block?.type !== "text" || typeof block.text !== "string") continue;
      try {
        const hits = collectHits(JSON.parse(block.text));
        if (hits.length) return hits;
      } catch { /* not JSON, keep looking */ }
    }
    const bare = collectHits(result);
    if (bare.length) return bare;
  }
  return [];
}

async function recall(query) {
  if (RECALL_DISABLED) return [];
  const token = bearer();
  const q = String(query || "").trim().slice(0, 400);
  if (!token || !q) return [];
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), RECALL_TIMEOUT_MS);
  try {
    const res = await fetch(MEMORY_URL.replace(/\\/$/, "") + "/mcp", {
      method: "POST",
      signal: ac.signal,
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        // memory_query 的参数名是 \`q\`（src/mcp.ts 的 inputSchema required:["q"]，
        // handler 读 String(args.q)）。写成 \`query\` 会得到 args.q === undefined
        // ⇒ 搜索式为 "undefined" ⇒ results 恒为 0，而调用本身仍然 200。
        // 2026-12-19 实测：这曾让 recall 一直命不中目标页。
        params: { name: "memory_query", arguments: { q: q, limit: RECALL_LIMIT } },
      }),
    });
    if (!res.ok) {
      recallTrace("recall HTTP " + res.status + " — returning no hits");
      return [];
    }
    const body = await res.text();
    const hits = parseHits(body);
    // 每个出口都留字：静默返回 [] 会让「服务慢」「解析失败」「本来就没命中」
    // 三种情况看起来一模一样（2026-12-19 实测踩过）。
    recallTrace("recall HTTP " + res.status + " body=" + body.length + "B hits=" + hits.length +
      " paths=" + JSON.stringify(hits.map((h) => h.path)));
    return hits;
  } catch (err) {
    recallTrace("recall FAILED: " + (err?.name || "Error") + " " + (err?.message || String(err)));
    return [];
  } finally {
    clearTimeout(timer);
  }
}

function renderRecall(hits) {
  if (!hits.length) return null;
  return [
    "## Related long-term memory (yongyi / fd-memory)",
    "",
    "Pages from earlier sessions that match this request. They may be stale:",
    "when they disagree with the current code or facts, trust the current state",
    "and consider updating the page.",
    "",
    hits.map((h, i) => (i + 1) + ". " + (h.path ? "[" + h.path + "] " : "") + h.text.replace(/\\s+/g, " ")).join("\\n"),
  ].join("\\n");
}

export default {
  id: "yongyi-bridge",
  setup: async (ctx) => {
    await ctx.session.hook("context", async (event) => {
      try {
        const query = lastUserText(event?.messages);
        if (!query) return;
        const hits = await recall(query);
        const block = renderRecall(hits);
        if (!block) return;
        if (!Array.isArray(event.system)) event.system = [];
        event.system.push({ type: "text", text: block });
        // stderr is swallowed by opencode's TUI/log sink, so also append to a
        // file. Without this the only observable proof of injection is the
        // model's answer, which cannot distinguish "no recall" from "recalled
        // but irrelevant".
        recallTrace("recalled " + hits.length + " page(s) for query=" + JSON.stringify(query.slice(0, 120)) +
          " paths=" + JSON.stringify(hits.map((h) => h.path)));
      } catch (err) {
        console.error("[yongyi-bridge] recall skipped:", err?.message ?? err);
      }
    });

    await ctx.session.hook("prompt", (event) => {
      const text = (event?.messages ?? [])
        .filter((m) => m?.role === "user")
        .map((m) => (typeof m.content === "string" ? m.content : ""))
        .join("\\n");
      forward("stop", { session_id: event?.sessionID, prompt: text });
    });

    await ctx.tool.hook("execute.after", (event) => {
      forward("post-tool-use", {
        session_id: event?.sessionID,
        tool_name: event?.tool,
        summary: event?.status,
      });
    });
  },
};
`;
}

export function applyOpencode(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  const pluginPath = opencodePluginPath(t);
  const files: FileWrite[] = [];

  // MCP entry: `mcp.<name>` with type remote (the shape facet writes too).
  files.push(
    applyServerEntry(`${t.homeDir}/.config/opencode/opencode.json`, ["mcp"], {
      type: "remote",
      url: mcpUrlFor(baseUrl),
      headers: { Authorization: "Bearer ${" + envVar + "}" },
      enabled: true,
    }),
  );

  // Plugin registration: `~/.config/opencode/plugins/` is DISCOVERED automatically,
  // so the plugin needs no `plugin` array entry. Vendor docs (opencode plugins,
  // read 2026-12-19): "Configured local paths must be directories. A path to a
  // single file is skipped." An array entry naming this .js was skipped with a
  // warning on every start (61 such warnings on this host) and — worse — looked
  // like the load channel while the directory was the one actually loading it.
  // Drop any stale self-entry a previous connect may have written.
  files.push(
    applyJson(`${t.homeDir}/.config/opencode/opencode.json`, (doc) => {
      if (!Array.isArray(doc.plugin)) return;
      doc.plugin = (doc.plugin as unknown[]).filter((p) => p !== pluginPath);
    }),
  );

  const body = opencodePluginJs(baseUrl, envVar);
  const existed = existsSync(pluginPath);
  if (existed && readFileSync(pluginPath, "utf8") === body) {
    files.push({ path: pluginPath, action: "unchanged" });
  } else {
    mkdirSync(dirname(pluginPath), { recursive: true });
    writeFileSync(pluginPath, body);
    files.push({ path: pluginPath, action: existed ? "updated" : "created" });
  }
  return files;
}

export function disconnectOpencode(t: ConnectTargets): FileWrite[] {
  const pluginPath = opencodePluginPath(t);
  const files: FileWrite[] = [
    removeServerEntry(`${t.homeDir}/.config/opencode/opencode.json`, ["mcp"]),
    applyJson(`${t.homeDir}/.config/opencode/opencode.json`, (doc) => {
      if (!Array.isArray(doc.plugin)) return;
      doc.plugin = (doc.plugin as unknown[]).filter((p) => p !== pluginPath);
    }, "removed"),
  ];
  if (existsSync(pluginPath)) {
    rmSync(pluginPath, { force: true });
    files.push({ path: pluginPath, action: "removed" });
  } else {
    files.push({ path: pluginPath, action: "absent" });
  }
  return files;
}

// ── pi (yongyi-capture-six-harnesses S4) ─────────────────────────────────────
//
// pi ships an extension API with a real event surface (`pi.on(name, handler)`,
// vendor docs read 2026-11-28): session_start, tool_call, message_end. An
// earlier matrix row called pi "no mountable turn surface" — that judged the
// wrong thing; the surface exists, it is just a JS extension rather than a hook.
//
// Extensions live under the agent dir: <PI_CODING_AGENT_DIR>/extensions/ (default
// ~/.pi/agent/extensions/). Same bridge discipline as openclaw/opencode.
export function piExtensionPath(t: ConnectTargets): string {
  return `${t.homeDir}/.pi/agent/extensions/yongyi-bridge.js`;
}

function piExtensionJs(): string {
  return `// Managed by \`yongyi connect pi\` — rewritten on every connect.
// Fail-open: runs in-process inside the agent, so a throw would break the turn.
import { spawnSync } from "node:child_process";

function forward(event, payload) {
  try {
    spawnSync("yongyi", ["hook", "pi", event], {
      shell: process.platform === "win32",
      input: JSON.stringify(payload),
      timeout: 10000,
      stdio: ["pipe", "ignore", "inherit"],
    });
  } catch (err) {
    console.error("[yongyi-bridge] forward failed:", err?.message ?? err);
  }
}

export default function (pi) {
  pi.on("message_end", async (event) => {
    if (event?.message?.role !== "assistant") return;
    const text = typeof event.message.content === "string" ? event.message.content : "";
    forward("stop", { session_id: event?.sessionId, prompt: text });
  });

  pi.on("tool_call", async (event) => {
    forward("post-tool-use", { session_id: event?.sessionId, tool_name: event?.toolName ?? event?.name });
  });
}
`;
}

export function applyPi(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  const files: FileWrite[] = [
    applyServerEntry(`${t.homeDir}/.pi/agent/mcp.json`, [], {
      url: mcpUrlFor(baseUrl),
      headers: { Authorization: "Bearer ${" + envVar + "}" },
    }),
  ];
  const path = piExtensionPath(t);
  const body = piExtensionJs();
  const existed = existsSync(path);
  if (existed && readFileSync(path, "utf8") === body) {
    files.push({ path, action: "unchanged" });
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    files.push({ path, action: existed ? "updated" : "created" });
  }
  return files;
}

export function disconnectPi(t: ConnectTargets): FileWrite[] {
  const files = [removeServerEntry(`${t.homeDir}/.pi/agent/mcp.json`, [])];
  const path = piExtensionPath(t);
  if (existsSync(path)) {
    rmSync(path, { force: true });
    files.push({ path, action: "removed" });
  } else {
    files.push({ path, action: "absent" });
  }
  return files;
}

// ── trae (yongyi-capture-six-harnesses S4, corrected 2026-11-28) ─────────────
//
// An earlier matrix row said trae's model "never emits tool_calls". That was
// measured with the wrong entry point (a stdio bridge, no trajectory capture) —
// a real run with `--trajectory-file` shows three steps, each with tool_calls
// AND tool_results. trae is captured POST-HOC rather than by hook:
//
//   trae-cli run <task> --config-file <cfg> --trajectory-file <json>
//   → on exit, the whole run is in JSON (llm_interactions + agent_steps).
//
// So connect writes a wrapper that runs trae and then hands the trajectory to
// `yongyi hook trae stop` with the turn text and a tool-call summary. That is
// honest about what it is: not a live hook, a post-run harvest. The rig lane
// for it must say so too.
export function traeHarvestPath(t: ConnectTargets): string {
  return `${t.homeDir}/.trae/yongyi-harvest.mjs`;
}

function traeHarvestJs(): string {
  return `// Managed by \`yongyi connect trae\` — rewritten on every connect.
// trae-agent has no hook surface; it writes a full trajectory JSON when a run
// ends. This harvests that file into one observation, so capture is POST-RUN,
// not live. Fail-open: a broken harvest must never fail the agent run.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const trajPath = process.argv[2];
const sessionId = process.argv[3];
if (!trajPath) {
  console.error("usage: yongyi-harvest.mjs <trajectory.json> [session-id]");
  process.exit(0);
}

try {
  const d = JSON.parse(readFileSync(trajPath, "utf8"));
  const steps = Array.isArray(d.agent_steps) ? d.agent_steps : [];
  const tools = steps.flatMap((s) => (s.tool_calls ?? []).map((c) => c.name)).filter(Boolean);
  const prompt = typeof d.task === "string" ? d.task : "";
  const summary = \`steps=\${steps.length} tools=\${[...new Set(tools)].join(",") || "none"}\`;
  spawnSync("yongyi", ["hook", "trae", "stop"], {
    shell: process.platform === "win32",
    input: JSON.stringify({ session_id: sessionId, prompt, summary }),
    timeout: 10000,
    stdio: ["pipe", "ignore", "inherit"],
  });
} catch (err) {
  console.error("[yongyi-harvest] failed:", err?.message ?? err);
}
`;
}

export function applyTrae(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  const configPath = `${t.homeDir}/.trae/trae_config.yaml`;
  // trae's MCP transport is stdio-only, so the server entry is a supergateway
  // bridge; that is the same shape the facet CLI writes for this target.
  const files: FileWrite[] = [
    applyServerEntry(configPath, ["mcp_servers", MCP_SERVER_NAME], {
      command: "npx",
      args: ["-y", "supergateway", "--streamableHttp", mcpUrlFor(baseUrl),
             "--oauth2Bearer", "${" + envVar + "}"],
    }),
  ];
  const path = traeHarvestPath(t);
  const body = traeHarvestJs();
  const existed = existsSync(path);
  if (existed && readFileSync(path, "utf8") === body) {
    files.push({ path, action: "unchanged" });
  } else {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, body);
    files.push({ path, action: existed ? "updated" : "created" });
  }
  return files;
}

export function disconnectTrae(t: ConnectTargets): FileWrite[] {
  const files = [removeServerEntry(`${t.homeDir}/.trae/trae_config.yaml`, ["mcp_servers", MCP_SERVER_NAME])];
  const path = traeHarvestPath(t);
  if (existsSync(path)) {
    rmSync(path, { force: true });
    files.push({ path, action: "removed" });
  } else {
    files.push({ path, action: "absent" });
  }
  return files;
}

// ── qoder (yongyi-capture-six-harnesses S4, corrected 2026-11-28) ────────────
//
// Two corrections to the earlier matrix row, both from real runs:
//
//  1. "qoder requires interactive login" was wrong. The docs give a PAT path
//     (`QODER_PERSONAL_ACCESS_TOKEN`, generated at qoder.com/account/integrations)
//     explicitly recommended for CI/CD and headless automation. This session
//     authenticated with the device flow, but nothing here needs it.
//  2. "no hook surface" was also wrong — qoder ships a hooks system and even a
//     `qodercli hooks migrate` command that imports them from Claude Code. The
//     shape is the same as claude-code's: settings.hooks.<Event>[] of
//     { matcher?, hooks: [{ type: "command", command, timeout? }] }.
//
// So this adapter is the claude-code one with a different file: no bridge, no
// post-run harvest, just the same hook wiring pointing at `yongyi hook qoder`.
export function qoderSettingsPath(t: ConnectTargets): string {
  return `${t.homeDir}/.qoder/settings.json`;
}

export function applyQoder(t: ConnectTargets, baseUrl: string, envVar: string): FileWrite[] {
  return [
    applyServerEntry(qoderSettingsPath(t), ["mcpServers"], {
      httpUrl: mcpUrlFor(baseUrl),
      headers: { Authorization: "Bearer ${" + envVar + "}" },
    }),
    applyJson(qoderSettingsPath(t), (doc) => wireHooks(doc, t, "qoder")),
  ];
}

export function disconnectQoder(t: ConnectTargets): FileWrite[] {
  return [
    removeServerEntry(qoderSettingsPath(t), ["mcpServers"]),
    applyJson(qoderSettingsPath(t), (doc) => unwireHooks(doc, t, "qoder"), "removed"),
  ];
}
