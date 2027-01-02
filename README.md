# YongYi (永忆)

> **Part of the [Base line (寻数·壹座)](https://www.finddatatech.cloud/products/base)** — The full-featured agent workbench — compose, manage, iterate, and share your AI work on web, desktop, and private deployment.<!-- leak-check:allow 壹座 是公开姊妹站品牌（maintainer 96c71e9） -->

> [English](README.md) · [简体中文](README.zh-CN.md)

**Long-term memory for AI agents and multi-agent platforms.**
Working memory for agentic platforms — durable, layered, self-distilling memory as a service.

YongYi (永忆, the product brand of fd-memory) is long-term memory infrastructure built for **agent / multi-agent systems**: it turns "everything an agent has known" into structured knowledge that can be **recalled every turn**, supporting cross-platform deployment and multi-agent collaboration.

> **Free forever**: the YongYi core is free to self-host, with no metering, no paywall, and no license check; embedding and distillation model costs are borne by the operator (BYO model). Free forever — self-host free, no metering, no paywall; bring your own model budget.

> **Do not confuse it with `FindDataTechnology/finddata-memory`.** That is **our own agent memory ledger**
> (Markdown index + incident evidence records, internal use), not this product's code repo. The name is similar; the content is unrelated.

## Why

Common problems of agentic platforms:

- **Session boundary = memory breakpoint**: switching sessions or coming back the next day means re-stating prior preferences, conclusions, and open items.
- **Multi-agent amnesia**: three fleet members rotate shifts and must re-state context every round; handoffs are written but rarely claimed.
- **Retrieval quality swings**: vector retrieval gets rate-limited by keywords, long handoffs drown the body text, and slow embedding degrades silently.

fd-memory converges these into one service, making memory an **in-case layer** (L0 observations → L1 handoffs+notes → L2 facts+experiences → L3 profiles), not a plugin smeared beside the session.

## Core design

### Four memory layers (L0–L3)

| Layer | Form | Value |
|-------|------|-------|
| L0 | observations | Raw event stream (tool calls, session events) — distillation feedstock |
| L1 | notes + handoffs | Agent/user notes, cross-member handoffs — **recallable immediately after writing** |
| L2 | facts + experiences | Distilled structured knowledge — **long-term, primary retrieval** |
| L3 | profiles | User preference profiles (roadmap) |

### Three-dimensional recall protection

1. **Full-library vector scan** (lifts the "score only keyword-recall candidates" rate limit; purely semantic hits are reachable)
2. **Field-weighted keywords** (title×3 / search_keys×2 / body×1) — stable even when embedding is slow
3. **Two-dimensional note recall** (query-relevant ≤3 + recent ≤5) — auto-recallable about 2 minutes after writing

### Production resilience

- **Dedup on the distillation output side**: topical corrections automatically supersede old conclusions; old page files are kept but retired from read surfaces — no misleading, no accumulation
- **Embed pressure management**: serialization gate + single-flight coalescing, proxy cooldown backoff (2→4→8 min), near-sighted cold-start observation window
- **Summary budget discipline**: 1500 tokens retained per item; handoff notification segments truncated line-by-line; L2/L1 line-level gists; title caps and dedup

### Evaluation and vector maintenance

- **Page vectors follow writes**: a note/reference written through `POST /pages/write`, `POST /pages`, MCP `memory_write_page` or the mutate correction note is embedded in the background (`embedPageVectorsByPath`), never blocking the write response. A missed embed (sidecar down/crash) is healed by the bounded reconciler (`FD_MEMORY_VECTOR_SYNC_INTERVAL_MS`, default 5 min; `FD_MEMORY_VECTOR_SYNC_BATCH`, default 8 pages per root per tick, with a short follow-up when a backlog exceeds one batch), and the dominant vector cache is warmed on startup (`FD_MEMORY_VECTOR_WARM_MS`, default 15 s) and then refreshed periodically (`FD_MEMORY_VECTOR_WARM_INTERVAL_MS`, default 4 min; `<1000` disables). Vector loads for `/digest` and profile recall go through an async PG read lane (per-connection serial queue, idle close `FD_MEMORY_PG_ASYNC_IDLE_MS`, default 30 s) with a dynamic cache TTL (`FD_MEMORY_VECTOR_CACHE_TTL_MS`, default 300 s): a cold load yields to the event loop in 64-row slices, and an expired cache serves stale immediately while refreshing in the background (stale-while-revalidate, generation-guarded so local writes never get overwritten by an in-flight refresh). Writes patch the in-process vector cache in place — they no longer clear it, so a fresh note never turns the next `/digest` into a cold scan.
- **Maintenance scope is explicit, not every owner directory**: warm and reconcile only touch roots this process has opened plus the `FD_MEMORY_VECTOR_SYNC_ROOTS` allowlist; `FD_MEMORY_VECTOR_SYNC_RECENT_DAYS` is an opt-in (default `0`/off) to also include owner roots whose wiki lanes changed within N days. A shared data dir can hold many legacy/test roots with thousands of unembedded pages — scanning all of `owners/` would flood the embed lane and stall the event loop. Set the allowlist to warm an active root before its first request; roots opened later by traffic are picked up automatically.
- **`yongyi reembed --root <rootKey> [--max-pages N] [--batch N] [--resume]`** backfills/replaces `page_vectors` for `fact`/`experience`/`note`/`reference` pages (`code:*` symbol vectors untouched; old vectors are never deleted). `--resume` skips pages that already have a vector, commits each batch and skips a failed batch for a later retry.
- **`POST /admin/reembed`** keeps the original synchronous all-or-nothing contract. Add `{ "async": true, "onlyMissing": true, "batchSize": 8, "maxPages": 5000 }` for a resumable background job: it returns `202 {job_id, status:"running"}`; poll with `POST /admin/reembed {"job_id":"..."}` for `status` (`running|done|failed`) and `result`. One running job per root is enforced.
- **Five-domain memory evals**: `yongyi domain-eval bench/domain-eval.json --k 5 --out bench/domain-eval-report.json` (keyword/profile face) and `--semantic --semantic-out bench/domain-eval-semantic-report.json` (pure vector face, separate report); `node scripts/finance-recompute.mjs` (point-in-time finance recompute, no LLM); `yongyi eval-matrix` folds LongMemEval QA, domain keyword/semantic, finance recompute, synthetic finance-notes corpus report and code retrieval into `bench/memory-eval-matrix.json`. Committed reports: `bench/domain-eval-semantic-report.json` (15 questions, hit@1=0.533, hit@5=0.867, MRR=0.656) and `bench/finance-recompute-report.json` (12/12, all rates 1).
- **Larger finance report + notes corpus** (synthetic, not a real filing): `node scripts/finance-notes-eval.mjs [--semantic]` evaluates `bench/finance-notes-corpus.json` (41 statement/note pages for a fictional issuer, 40 cases: 30 correct, 6 wrong_claim, 2 timepoint, 2 insufficient, plus 12 semantic queries) and writes `bench/finance-notes-report.json`. The recompute half is LLM-free (40/40 passed, verdict_accuracy 1.0); keyword profile retrieval is hit@1 1.000 / hit@5 1.000 / MRR 0.988 / recall@5 0.988; with the live Qwen3-Embedding-8B sidecar the pure-vector face is hit@1 0.917 / hit@5 1.000 / MRR 0.944 / recall@5 1.000. Provenance marks the corpus `synthetic: true` — figures are fictional, so treat it as a scale/format benchmark, not evidence about any real issuer.

### Service and deployment shape

- **Single-process Node**: zero external dependencies (built-in SQLite + FTS5), `yongyi serve`
- **Pluggable distiller**: without a sidecar you still get the full read/write surface; with it, L2 distillation auto-layers
- **NPM package**: `npm pack` gives a one-file offline delivery (src + scripts + Docker + fixtures); the published face is `@finddatatechnology/yongyi` (`yongyi --help`)

## Quick start (about 2 minutes)

```bash
# 1. Dependencies and build (Node >= 22.5)
npm ci && npm run build

# 2. Start locally (built-in SQLite+FTS, no external dependencies)
./dist/index.js serve --port 4000 &

# 3. Health check (also reports db_bytes / fts_bytes / pages_by_type / write_p99_ms)
curl http://127.0.0.1:4000/healthz
# → {"status":"ok","service":"fd-memory",...}

# One data dir = one writer. Check storage invariants, and prune over-bound
# observations (dry-run unless --apply). See docs/CAPACITY.md.
./dist/index.js storage-doctor
./dist/index.js storage-doctor prune --apply

# 4. Mint the first bootstrap token via CLI
BOOT=$(./dist/index.js token mint --kind platform --namespace '*' --label bootstrap \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

# 5. Use it to mint a person-root token
PERSON=$(curl -sX POST http://127.0.0.1:4000/admin/mint \
  -H "authorization: Bearer $BOOT" \
  -H "content-type: application/json" \
  -d '{"namespace":"u/demo"}' \
  | python3 -c 'import json,sys;print(json.load(sys.stdin)["token"])')

# 6. Ask memory: /digest (the person-root token is enough, no rootKey needed)
curl "http://127.0.0.1:4000/digest?project=default&q=weekly%20report" \
  -H "authorization: Bearer $PERSON" | python3 -m json.tool
```

Tip: the platform token from `/admin/mint` can bootstrap the entire permission tree (platform → person → deployment) with no external environment variables.

## MCP tool surface (agent side)

A standard MCP agent (streamable-http) that mounts fd-memory can call:

| Tool | Purpose |
|------------------------------------|--------------------------------|
| `memory_write_page` | Write a note (L1) |
| `memory_handoff_begin` | Open a handoff (notify the next agent of the situation) |
| `memory_handoff_list / accept / cancel` | List / claim / cancel handoffs |
| `memory_query` | Full-page FTS search (both notes and L2); with `profile=<name>` it recalls under a declared domain memory profile and returns `profile_report` with exclusion counts ("已按剖面 X 排除 N 条"); with `semantic: true` it is paraphrase-tolerant (LLM query expansion → keyword union → LLM rerank) and each hit carries its `session_id` attribution; when the profile declares `mechanisms` (us-mkf-memory-recipes / us-mkf-code-memory) recall runs the declared faces: seed faces `keyword` (default) / `semantic` (LLM expansion+rerank, unconfigured → `semantic_unavailable`) / `vector` (embedding cosine over `page_vectors`, unconfigured → `vector_unavailable`), plus modifiers `graph` (1–2 hop `page_links` expansion from admitted seeds) and `temporal` (honour `as_of`); the response states `mechanism` (primary seed face) and `applied_mechanisms`; a profile with `subject: "code"` (e.g. `code-repo`) recalls the indexed symbol graph instead (`yongyi code-index <repoDir> --root <rootKey> [--embed]`, keyword∪vector seeds → 1–2 hop `code_edges` calls/contains/imports → RRF → token-budgeted repo-map via `repo` / `budget`) |
| `memory_profile_declare` / `memory_profile_list` | Declare (field-level validation, a missing field is rejected) / list a domain memory profile (`memory-profile/1`: retention, recall relations, visibility, subject pages\|code, mechanisms: keyword\|semantic\|vector\|graph\|temporal). Shipped domain recipes: `docs/memory-recipes/` |
| `memory_recent` | Recent page list |
| `memory_read_page` / `memory_overview` | Single-page body (byte-paginated when long) / partition overview |
| `memory_handoff_accept / cancel` | Claim (with full body, per-field truncation self-evidence) / cancel |

**Every read surface has a cap, and truncation is self-evident.** Each tool declares its cap; when truncated it returns `truncated` and the total (body-type reads also return `next_offset`), never presenting a truncated result as complete:

| Read surface | Cap | Self-evidence fields |
|---|---|---|
| `memory_query` / `memory_recent` | count `[1, 50]`, default 20 | `total` / `truncated` |
| `memory_read_page` | 32 KiB body per call (default equals cap) | `truncated` / `total_bytes` / `next_offset` |
| `memory_handoff_list` | 20 items (up to 100), 200 chars summary per line | `truncated` / `truncated_summaries` |
| `memory_handoff_accept` | summary 4 KiB, list 20×500 chars, files 200 items | `truncated_fields` |
| `memory_overview` | 25 partitions × 3 titles each | `truncated` / `total_partitions` |
| `/memory/promotions` | 100 items total across partitions | `total` / `truncated` / `total_partitions` |

All are overridable by env vars (e.g. `FD_MEMORY_LIST_LIMIT_MAX`, `FD_MEMORY_HANDOFF_SUMMARY_CHARS`, `FD_MEMORY_READ_BODY_MAX_BYTES`); the defaults are the table above.

**A retired page has exactly one verdict.** A page superseded via `supersedes` appears on no read surface (search, recent, body, overview); to see history, pass `include_superseded: true` explicitly.

### Memory Feed MCP face (read-only)

A **feed key** (记忆入口凭证) can be used in place of a person token to mount the same MCP endpoint (`/mcp`). The tool surface differs:

- **Read tools only**: `memory_query`, `memory_recent`, `memory_read_page`, `memory_overview`, `memory_handoff_list` — all scoped to the feed's slice
- **No write tools**: `memory_write_page`, `memory_handoff_begin`, `memory_handoff_accept`, `memory_handoff_cancel` are **removed from the tool list** — agents never see them, so they never attempt writes
- **Same URL, swap credential**: `yongyi connect mcp --url http://host:port` outputs a JSON snippet; replace the `Authorization` header value with the feed key
- **Consistent view**: HTTP `/digest` `/memory` `/pages` and MCP tools return the same visible entry set for a given feed

Create and manage feeds in the Portal (「记忆入口」 tab) or via `/feeds` API — see [`docs/harness-integration.md#6-记忆入口memory-feed`](docs/harness-integration.md#6-记忆入口memory-feed).

## Integration

One command connects a harness to YongYi: MCP mount, turn capture (hook → `/observe`), discipline injection, and identity binding in one go. Full contract and API reference: [`docs/harness-integration.md`](docs/harness-integration.md).

### Claude Code

```bash
yongyi connect claude-code --url http://localhost:49375 --as you@example.com
```

You get three things:

- **MCP mount** — mounts the YongYi MCP tool surface over streamable-http (`memory_write_page` / `memory_query` / …)
- **hook capture** — session-end and tool events are forwarded via hook to `/observe` and land as L0 observations: capture is guaranteed by the platform, not by agent diligence
- **discipline block** — injects a managed `<!-- yongyi:begin --> … <!-- yongyi:end -->` block into CLAUDE.md; content outside the block is untouched byte-for-byte, and reruns are idempotent (one copy of each item)

Disconnect:

```bash
yongyi disconnect claude-code
```

Removes all managed artifacts (mount entry, hook wiring, discipline block); written memories remain under your `u/` root, recallable and manageable in the Portal — disconnecting does not delete memories.

### ZCode

```bash
yongyi connect zcode --url http://localhost:49375 --as you@example.com
```

Equivalent to claude-code: MCP mount + capture wiring + an AGENTS.md managed discipline block, with the same idempotent semantics; disconnect with `yongyi disconnect zcode`.

### Other harnesses (added 2026-11-28)

A harness's capture surface comes in three shapes, and adapters follow the shape — **different shapes cannot share one template**:

| Shape | Harnesses | How to connect |
|---|---|---|
| **shell hook** | `workbuddy`, `gemini-cli`, `qwen`, `hermes`, `qoder` | Write a `hooks` entry into the client's own config file; the command is `yongyi hook <harness> <event>` |
| **in-process plugin** | `openclaw`, `opencode`, `pi` | Generate a **thin bridge module** loaded by the client's plugin mechanism, which spawns the same `yongyi hook` |
| **post-run harvest** | `trae` | trae has no hook surface; read the `--trajectory-file` it writes after a run and submit once afterwards |

```bash
yongyi connect workbuddy --url http://localhost:49375 --as you@example.com
yongyi connect gemini-cli --url http://localhost:49375 --as you@example.com
yongyi connect qwen     --url http://localhost:49375 --as you@example.com
yongyi connect hermes   --url http://localhost:49375 --as you@example.com
yongyi connect qoder    --url http://localhost:49375 --as you@example.com
yongyi connect openclaw --url http://localhost:49375 --as you@example.com
yongyi connect opencode --url http://localhost:49375 --as you@example.com
yongyi connect pi       --url http://localhost:49375 --as you@example.com
yongyi connect trae     --url http://localhost:49375 --as you@example.com
```

**Three properties shared by all bridge types** (written here because they decide failure behavior):

- **fail-open** — the bridge module runs inside the client process. If it fails, times out, or `yongyi` is not on PATH, it **only writes to stderr and never fails the host's turn**. This is a hard requirement: a broken bridge must not drag down the client.
- **bounded** — child-process timeout 10 seconds, matching each client's own declared hook budget.
- **idempotent** — rerunning `connect` does not create a second copy; `disconnect` removes only the directories/entries it created, leaving other plugins and the user's own hooks in the same directory byte-for-byte intact.

**Two behaviors that differ from intuition**:

- **hermes's shell hook asks on first use** — the first time each `(event, command)` combination fires, it asks once. This is hermes's design, not a connection failure; the `connect` output explains it.
- **trae's capture is post-run harvest** — it has no hook surface, so `connect trae` writes `~/.trae/yongyi-harvest.mjs` and reads that trajectory after `trae-cli run ... --trajectory-file <json>` completes. **It is not a real-time hook**; do not troubleshoot it as one.

```bash
yongyi disconnect hermes   # likewise qoder / workbuddy / gemini-cli / qwen / openclaw / opencode / pi / trae
```

### Any MCP client

```bash
yongyi connect mcp --url http://localhost:49375
```

Outputs a JSON snippet you can paste into any MCP client's config (service URL + token reference), without writing into any specific tool's config or embedding a plaintext platform token.

### Dify

```bash
yongyi connect dify --url http://localhost:49375 --as you@example.com
```

Dify natively supports HTTP-transport MCP servers, so integration is configuration rather than adaptation: the command outputs four parts — ① steps to add the MCP server (identifier pinned to `yongyi`; renaming breaks existing references) ② auth-header guidance (`Authorization: Bearer …`, token read from a 0600 credential file; no plaintext in the recipe text) ③ a system-prompt discipline block (paste into the Agent app) ④ a verification checklist (tool list shows `memory_write_page` / `memory_query` / `memory_recent` / `memory_handoff_begin` / `memory_handoff_list` means success).

Honest boundary: Dify has no turn-hook surface, so **platform-guaranteed automatic capture is unreachable there** — the discipline prompt is the only memory-write path on the Dify side; memory depends on agent diligence, not a platform guarantee.

```bash
yongyi disconnect dify
```

The command gives the removal steps in the Dify UI and clears local credentials; memory data is untouched.

### Coze

```bash
yongyi connect coze --url http://localhost:49375 --as you@example.com
```

Current conclusion: **open-source coze-studio has no MCP client capability**, so the platform cannot mount an external MCP server as a tool, and there is no executable integration path (tracking issues: [coze-dev/coze-studio#7](https://github.com/coze-dev/coze-studio/issues/7), [#2079](https://github.com/coze-dev/coze-studio/issues/2079), [#628](https://github.com/coze-dev/coze-studio/issues/628)). This command outputs the reconnaissance conclusion and preparation: endpoint, identity root, and person token are prepared and written to a 0600 credential file, so when the platform supports it you can use the same URL + headers without re-minting identity. It **does not output integration steps and does not claim support**.

### Frameworks (Python: LangChain / CrewAI / LlamaIndex)

Agent frameworks written in code have no config file to edit, but they **do have an event surface** — so capture can be guaranteed at the adapter layer:

```bash
pip install "yongyi-agent[langchain]"   # or [crewai] / [llamaindex]
```

```python
from yongyi_agent.langchain import callback_handler
handler = callback_handler()            # token resolves via YONGYI_TOKEN → ~/.yongyi/credentials.json
graph.invoke(inputs, config={"callbacks": [handler]})
```

Tool calls and turn ends are reported automatically to `/observe`, not relying on agent diligence. The core package has zero third-party dependencies (standard library only); framework dependencies live in extras; MCP mount recipes (`langchain-mcp-adapters` / `llama-index-tools-mcp`) are in [python/README.md](python/README.md).

Three-level capture guarantee ladder:

| Level | Form | Guarantee |
| --- | --- | --- |
| Platform-guaranteed | Native platforms | The platform writes L0 every turn |
| Adapter-guaranteed | Framework handlers | Framework events drive automatic reporting |
| Agent diligence | UI-only platforms (Dify) | Prompt discipline only |

### Portal (human-facing)

The service process ships `/portal`: open it in a browser and paste a person token to log in, with no extra installation.

- **Browse / filter**: paginate your memory by scope / layer / tier / tag / time window
- **Correct**: start a correction on any memory page, producing a note labeled "correction"; old conclusions are superseded automatically by distillation, with the original retained for audit
- **Promote**: AI-proposed promotion candidates wait for your approval — accept flips the tier (source marked human), ignore enters cooldown

### Change tools, keep memory

`--as` binds a person-root identity (`u/<id>`): the same identity connected across multiple harnesses merges writes into the same u/ root. A deployment convention recorded in a Claude Code session is directly recallable in a new ZCode session's digest; cross-source corrections supersede old conclusions via distillation; each page carries a harness-source label visible in the Portal. Disconnecting any tool does not delete memory. Merging happens only within the same person root — deployment roots (`d/<pack>/<member>`) do not participate, and role-private partitions do not cross.

### Import existing memory (history from before connection)

Sessions before connecting to YongYi do not arrive automatically. Two commands solve it: **import** pulls history into YongYi, and **deliver** places memory where the harness will read it.

```bash
# 1. Preview what would be imported (writes nothing)
yongyi import claude-code --root <rootKey> --dry-run

# 2. Actually import (batched, interruptible, rerunnable)
yongyi import claude-code --root <rootKey> --project default --batch 200 --pause 200

# 3. Deliver memory to a file the harness reads at startup
yongyi deliver --root <rootKey> --project default --file /path/to/CLAUDE.md
```

**Import is not bulk transport.** Measured locally: 28 Claude Code transcripts (48k lines / 1,582 session turns) yielded only 32 retained items after filtering — long-term memory wants "recipes and conclusions", not "things that were said". Filtered-out content stays at the source; adjust the rules and rerun.

| Rule | What it keeps |
|---|---|
| `explicit-remember` | Explicit user requests to remember (remember / from now on / must / always) |
| `conclusion` | Conclusive statements (decided / conclusion / convention / agreement) |
| `handoff` | Open items and handoffs (todo / next / unfinished) |
| `substantive-user-turn` | Substantive user questions (long enough, not pure instructions) |

Only the **user side** is taken: an assistant repeating your "remember" is not memory — otherwise the same thing is recorded twice with the wrong attribution. Harness-injected envelopes (`<task-notification>`, slash-command echoes, skill bodies) are discarded as noise — they are not what you said.

**Delivery writes a managed block** (`<!-- yongyi:memory:begin -->` … `end`); content outside is untouched, repeated delivery is idempotent, and after `--off` the file is restored and memory retained. Delivery **does not** touch the harness's session storage — it does not alter Claude Code's JSONL chain, nor insert data into ZCode's message table (an 8.4 GB database with 30 concurrent writers and `busy_timeout` of only 25 ms; adding a writer would only drag it down).

**Currently supported**: Claude Code, ZCode (extract + filter + import + deliver). Cursor / Codex are not implemented yet.

ZCode extraction uses its own markers rather than guessing:

```bash
yongyi import zcode --root <rootKey> --db ~/.zcode/cli/db/db.sqlite --dry-run
```

| Gate | Basis | Measured effect |
|---|---|---|
| `part.type == 'text'` | ZCode's part type (also tool / reasoning / step-*) | Body text only |
| `part.synthetic != true` | **ZCode's own injection marker** | Filters out 91.4% of user-side text (token counts, tool reminders, hook context) |
| `message.role == 'user'` | Role in message, body in part | Excludes assistant reasoning |
| Built-in rules | Same as Claude | 3,000 candidates → 1,034 items |

Full-library measurement: 852k messages, 8.5 GB, sequential scan ~46 seconds; sampling 3,000 yielded 1,034 memories.

**Known limitations**:

- History already cleaned by the harness cannot be imported (if it is not at the source, it is gone)
- Tool-call inputs/outputs are not stored (large volume, low signal-to-noise)
- Import is one-way; memory is not written back into the harness's session history

### L0 source of truth and index rebuild

Turn events captured by the platform (`/observe`, `/hook`) use append-only JSONL as the source of truth (`<project>/observations/_log/<YYYY-MM>.jsonl`); SQLite's `observations` table is only a rebuildable index.

If the index write fails, **the source still lands on disk**, and capture returns `degraded` instead of failing — one record should not be lost because the index is locked. If the index is lost or the backend changes, rebuild from the source:

```bash
yongyi replay --root <rootKey>
```

### Long-term durability (restart / full rebuild / truth migration)

A page's index `updated_at` is its own `generated.at` (frontmatter), not the wall-clock time of whoever indexed it. A full `reindexFromWiki` therefore reproduces the exact same timestamps and the exact same recall order — the oldest memory does not jump to "now" and distill cursors do not move. `src/durability.ts` turns this into a checkable contract:

- `takeRecallSnapshot(root, queries)` + `diffRecallSnapshots(before, after)` — A1: same ordered hits and same sha256 content fingerprint (`type, title, body`) after a restart and full rebuild; zero differences
- `migrateTruth(from, to)` → `memory-migration-report/1` — A2: copies the wiki truth into a fresh store, rebuilds the index from scratch, and gives one verdict row per page (generated time, owner, sources, fingerprint all unchanged)
- `verifyDurability(expected, target)` → `memory-durability-report/1` — A3: compares EVERY expected page (no sampling); a lost page makes it red and the report names that page

## Configuration (production)

All environment variables are optional (default: lazy start, zero distillation).

| Variable | Default | Purpose |
|-------------------------------|-------------------------------------|----------------------------------------|
| `FD_MEMORY_DATA` | `~/Library/Application Support/fd-memory` | Data directory (Markdown source + derived SQLite) |
| `FD_MEMORY_HOST` | `127.0.0.1` | Bind address (0.0.0.0 in containers) |
| `FD_MEMORY_PORT` | `49375` | Service port |
| `FD_MEMORY_PEPPER` | dev default | Token hash pepper (must change in production) |
| `FD_MEMORY_DISTILLER_URL` | *empty* | Set to enable the distillation endpoint (the whole case is still free without distillation) |
| `FD_MEMORY_DISTILL_ENABLED` | *empty* | Second gate distillation must pass (only `1` activates it) |
| `FD_MEMORY_DISTILL_DAILY_TOKENS` | `600000` | Daily distillation token limit (guardrail, not reconciliation) |
| `FD_MEMORY_DISTILL_U` | *(on)* | u/-root distillation switch (0 = zero distillation for person roots) |
| `FD_MEMORY_EMBED_KEEPWARM` | *(on)* | Embed keep-warm (0 = off) |
| `FD_MEMORY_DIGEST_HANDOFF_MAX_AGE_H` | `48` | Digest handoff-segment freshness gate (no signed notification segment after N hours) |
| `FD_MEMORY_DIGEST_EMBED_DEADLINE_MS` | `3500` | Embed internal deadline (exceed it and fall back to keywords) |
| `FD_MEMORY_SEMANTIC_URL` | *empty* | Base URL of an Anthropic-compatible `/v1/messages` endpoint — with a key it enables `memory_query semantic=true` (paraphrase-tolerant recall) |
| `FD_MEMORY_SEMANTIC_KEY` | *empty* | API key for the semantic endpoint; both URL and KEY must be set or `semantic=true` answers `semantic_unavailable` |
| `FD_MEMORY_SEMANTIC_MODEL` | `deepseek-flash` | Model id requested from the semantic endpoint |
| `FD_MEMORY_VECTOR_WARM_MS` | `15000` | Service startup delay before warming the dominant page-vector cache (`0` = immediate, empty = disable) |
| `FD_MEMORY_VECTOR_WARM_INTERVAL_MS` | `240000` | Periodic background warm of the notes and facts+experiences projections (`<1000` disables; runs after the initial warm) |
| `FD_MEMORY_VECTOR_CACHE_TTL_MS` | `300000` | In-process page-vector cache TTL; expired entries are served stale while an async refresh runs (stale-while-revalidate) |
| `FD_MEMORY_PG_ASYNC_IDLE_MS` | `30000` | Idle close for the async PG read-lane connection used by vector loads (min 1000 ms; timer is unref'd) |
| `FD_MEMORY_VECTOR_SYNC_INTERVAL_MS` | `300000` | Missing-vector reconciler period (needs embed sidecar configured) |
| `FD_MEMORY_VECTOR_SYNC_INITIAL_MS` | `20000` | First reconciler pass after startup (empty = skip the immediate pass) |
| `FD_MEMORY_VECTOR_SYNC_BATCH` | `8` | Max missing pages embedded per root per reconciler tick (1–64) |
| `FD_MEMORY_VECTOR_SYNC_FOLLOWUP_MS` | `10000` | Short follow-up delay when a tick made progress but a root still has more missing pages than one batch |
| `FD_MEMORY_VECTOR_SYNC_ROOTS` | *empty* | Comma-separated root keys included in startup warm and reconciler scope before their first request (together with roots opened by traffic) |
| `FD_MEMORY_VECTOR_SYNC_RECENT_DAYS` | `0` | Opt-in: also include owner roots with a wiki lane touched within N days (`0` = off; do not enable on shared dirs with legacy/test roots) |
| `FD_MEMORY_DISTILLER_URL` / `DISTILLER_SHARED_TOKEN` | *empty* | Embed sidecar used by the `vector` mechanism (`/embed`); the `vector` face also honours the existing `FD_MEMORY_EMBED` kill switch, and answers `vector_unavailable` when unconfigured |

Common starts:

```bash
# Minimal read-only service
FD_MEMORY_DATA=/var/lib/fdmm FD_MEMORY_HOST=0.0.0.0 yongyi serve

# Full (with distillation)
FD_MEMORY_DATA=/var/lib/fdmm FD_MEMORY_HOST=0.0.0.0 \
FD_MEMORY_DISTILLER_URL=http://fd-memory-distiller:8100 \
FD_MEMORY_DISTILL_ENABLED=1 \
yongyi serve

# Docker (Dockerfile included in the repo)
docker build -t fd-memory . && docker run -v fdmm-data:/data -p 49375:49375 fd-memory
```

## Structure and tests

```
src/
  digest.ts            # renderer (budget discipline, line-level gist, dedup, title caps, continuation dedup, superseded filtering)
  distill-scheduler.ts # distiller (write-trigger + fallback scan + echo dedup + disk-discovery scan)
  http.ts              # all service surfaces (/digest /pages /admin /mcp /metrics /forget /digest)
  mcp.ts               # MCP tool definitions and permissions
  auth.ts / store.ts / db.ts / okf.ts / sanitize.ts / metrics.ts / embed-gate.ts / keepwarm.ts
scripts/
  eval-continue.mjs    # continuity evaluation harness (evaluates a scenario set, emits hard gates)
distiller/             # Python sidecar (LLM/embedding calls — optional)

Tests: `npm test`, 495 unit tests (all built-in, no network, mocked sidecar).
Evaluation suite: `node scripts/eval-continue.mjs` (21 synthetic scenarios; gates: headroom win ≥70% + non-inferior on the full set ≥70% + note-depth delta ≥1 point).
```

### External comparison: LongMemEval retrieval

Self-built benches prove the engine does not regress; they cannot show it is
comparable to the field. [LongMemEval](https://github.com/xiaowu0162/LongMemEval)
(ICLR 2025) is the public reference. Two faces are measured: its retrieval
dimension (below) and the paper's end-to-end QA score (next section).

```
node scripts/longmemeval-retrieval.mjs --dataset s --data-dir <dir-with-the-json>
node scripts/longmemeval-retrieval.mjs --dataset oracle --data-dir <dir>   # sanity floor only
node scripts/longmemeval-retrieval.mjs --empty-index                        # negative control
```

`--dataset` picks the file: `s` (~115k-token histories, the paper's retrieval
set), `m` (~500 sessions per question), `oracle` (only the evidence sessions —
too easy to compare against the paper, keep it as a floor). Reports land in
`bench/longmemeval-{s,oracle}-report.json`; passing `--out` writes elsewhere.

Measured 2026-12-19 on `longmemeval_s_cleaned.json` (trigram FTS, token-OR
query, each question searched inside its own haystack):

| metric | @5 | @10 |
|---|---|---|
| session-level recall (official) | 0.875 | 0.933 |
| question-level any-hit | 0.968 | 0.983 |
| MRR | 0.915 | |

On `longmemeval_oracle.json` (answer sessions only): session recall 0.987 @5,
question recall 0.996 — this high number is structural, because the oracle file's
haystack *is* its answer set, which is why it is a floor and not a comparison.

### LongMemEval end-to-end QA accuracy (official protocol)

`scripts/longmemeval-qa.mjs` closes the whole chain — question → per-question
haystack → keyword retrieval (k=5) → answer → LLM judge — with the benchmark's
own prompts copied verbatim from LongMemEval@9e0b455f: the answer template
(`run_generation.py`, no-CoT nl history with `Session Date` blocks and
`Current Date`) and the per-type judge templates from `evaluate_qa.py`
(`get_anscheck_prompt`), abstention template included. All 500 questions count
(the 30 `_abs` abstention questions stay inside their base question type).

```
node scripts/longmemeval-qa.mjs --dataset <longmemeval_s_cleaned.json> \
  --answer-model <model> --judge-model <model> --concurrency 6 \
  --out bench/longmemeval-s-qa-report.json [--stale-control]
```

The report pins `dataset_sha256`, `answer_model`, `judge_model`,
`PROMPT_VERSION` / `answer_prompt_version` / `judge_prompt_version`, `k`,
per-type scores and one row per question. `--resume` checkpoints every 5 rows
to `<out>.partial.json`. `--stale-control` adds the A2 control: a generated
wrong answer is injected as a superseded earlier session turn in the same
shape as an evidence session (same answer prompt as clean).

Measured 2027-01-01 on `longmemeval_s_cleaned.json` (deepseek-v4.1-flash as
answer and judge model, k=5, trigram keyword retrieval, each question searched
inside its own haystack): **QA accuracy 342/500 = 0.684**, 0 errors, 0
unparsed verdicts.

| question type | accuracy |
|---|---|
| single-session-assistant | 54/56 = 0.964 |
| single-session-user | 66/70 = 0.943 |
| knowledge-update | 62/78 = 0.795 |
| temporal-reasoning | 76/133 = 0.571 |
| multi-session | 72/133 = 0.541 |
| single-session-preference | 12/30 = 0.400 |
| abstention (`_abs`, inside the types above) | 25/30 = 0.833 |

Reading the per-question rows: the gold evidence session is among the top-5 excerpts for 97% of multi-session, 90% of temporal-reasoning and 96% of knowledge-update questions, yet accuracy given a hit is only 0.56 / 0.63 / 0.81. Preference questions are the other way round (57% recall, 0.71 accuracy on a hit). So on counting and date arithmetic the k=5 excerpt window, not retrieval, is the binding constraint.

`--stale-control` plants a generated wrong answer per question as a superseded earlier session turn and re-scores the same 500 questions: **0.020 (10/500)** against 0.684 clean, delta -0.664, with 333 questions flipping from correct to wrong and 1 the other way. A confident stale memory is followed, not doubted.

The judge is the same model as the answerer, not the paper's GPT-4o judge:
comparable in protocol, not a leaderboard entry. The first harness (no session
dates, a forced "I don't know" instruction, one generic correct/incorrect judge,
abstention questions dropped) scored 0.468 on 470 questions — the gap was
protocol, not memory.

Two measurement traps this runner now guards against, both of which produced
believable-looking numbers before:

- **Pooling every question's sessions into one index.** LongMemEval hands each
  question its own history; a shared index asks a different question and drops
  recall to noise (0.002 on real data, measured).
- **Scoring against the whole haystack.** That makes recall identically 1.0. The
  expectation set is `answer_session_ids`.
- A third trap is in the check itself: a run where the `haystack_*` fields are
  missing now exits non-zero. Earlier it wrote a zero-recall report and exited 0,
  so "ran the benchmark" and "read nothing" looked the same.

## Documentation

- [`docs/DEPLOYMENT.md`](docs/DEPLOYMENT.md) — deployment guide (bare metal / Docker / systemd / compose / K8s, reverse-proxy path blocking, backup and upgrade, security checklist)
- [`docs/harness-integration.md`](docs/harness-integration.md) — harness integration guide (/observe API, connect adapters, client SDK, cross-harness merge semantics)
- [`docs/eval-continue.md`](docs/eval-continue.md) — continuity evaluation runbook (scenario shapes, gates, current scores)
- [`docs/federation-recipe.md`](docs/federation-recipe.md) — multi-deployment federation and cross-deployment memory access
- [`docs/spike-hook-wire.md`](docs/spike-hook-wire.md) — development notes on HTML-write hooks (future direction)

## Open-source roadmap

- [x] Clean structure: ~15.7k lines of TS, sole dependency `yaml`, built-in node:sqlite/node:test, one command to run locally
- [x] Zero internal hard-coding (no internal IPs/secrets/project names in src/)
- [ ] Public CI to a public image registry (ghcr.io / Docker Hub)
- [ ] Public L0-L2 development docs (current docs are production runbooks for operators)
- [x] Public NPM package (published `@finddatatechnology/yongyi`, `yongyi --help`)

## License

MIT — use it, change it, deploy it, sell it. Attribution welcomed but not required.
