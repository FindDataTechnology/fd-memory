// pack-memory-scope-runtime (tasks 1.1 + 3.1): `store.home` resolves to a
// project under the identity root, and `write.authority` gates target="shared".
//
// The declaration itself is validated in paas (lib/pack-memory.js) and compiled
// into the pack root's memory_policy row; fd-memory is the runtime consumer.
// Here that row is exercised two ways: normalize/resolve (1.1) and the MCP
// write face end to end (3.1), because a validator with no reader is exactly the
// "declaration is decoration" failure this change removes.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { normalizePolicy, resolvePolicy, unexecuted } from "../policy.js";
import { StoreRoot } from "../store.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools, WritePolicy } from "../mcp.js";
import { Service } from "../http.js";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function tmpData(): string {
  const d = mkdtempSync(join(tmpdir(), "fdm-scope-"));
  dirs.push(d);
  return d;
}

function toolsFor(data: string, ns: string, kind: "deployment" | "pod" | "person", policy?: WritePolicy) {
  const store = new TokenStore(join(data, "tokens.db"), "pepper");
  const minted = store.mint(kind, ns);
  const scope = store.verify(minted.token)!;
  const root = new StoreRoot(data, namespaceParts(ns).rootKey);
  const tools = buildTools(scope, root, { allows: (n, m) => store.allows(scope.tokenId, n, m) }, undefined, undefined, policy);
  const call = (name: string, args: Record<string, unknown> = {}) => {
    const out = tools.find((t) => t.name === name)!.handler(args) as { content: [{ text: string }]; isError?: boolean };
    return { isError: out.isError === true, body: JSON.parse(out.content[0].text) };
  };
  return { call };
}

// ── 1.1 store.home: enum only, resolved against the identity root ──────────

test("home: three enums resolve to shared / agentId / owner", () => {
  // fleet → the pack's shared project
  const fleet = toolsFor(tmpData(), "d/pk/agentA", "deployment", { home: "fleet" });
  const f = fleet.call("memory_write_page", { title: "波次决议", body: "shared 结论" });
  assert.equal(f.isError, false, JSON.stringify(f.body));
  assert.equal(f.body.source, "shared");
  assert.ok(String(f.body.path).startsWith("shared/"));

  // member → this member's own project
  const member = toolsFor(tmpData(), "d/pk/agentB", "deployment", { home: "member" });
  const m = member.call("memory_write_page", { title: "执行史", body: "own 细节" });
  assert.equal(m.isError, false, JSON.stringify(m.body));
  assert.equal(m.body.source, "own");
  assert.ok(String(m.body.path).startsWith("agentB/"), "member lands in the agentId project");

  // person → the owner's person root
  const person = toolsFor(tmpData(), "u/alice", "person", { home: "person" });
  const p = person.call("memory_write_page", { title: "个人笔记", body: "owner 内容" });
  assert.equal(p.isError, false, JSON.stringify(p.body));
  assert.ok(String(p.body.path).startsWith("default/"), "person lands in the person root");
});

test("home: a path or unknown value is rejected, address with its own code", () => {
  const address = normalizePolicy({ home: "d-mypack" }, "memory.store");
  assert.equal(address.ok, false);
  if (!address.ok) {
    assert.equal(address.errors[0].code, "policy_home_addressed");
    assert.match(address.errors[0].message, /address/);
  }
  const slash = normalizePolicy({ home: "/var/lib/fd-memory/u-alice" }, "memory.store");
  assert.equal(slash.ok, false);
  if (!slash.ok) assert.equal(slash.errors[0].code, "policy_home_addressed");

  const unknown = normalizePolicy({ home: "team" }, "memory.store");
  assert.equal(unknown.ok, false);
  if (!unknown.ok) assert.equal(unknown.errors[0].code, "policy_home_invalid");

  const ok = normalizePolicy({ home: "fleet" }, "memory.store");
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.doc, { home: "fleet" });
});

test("home: a token family that cannot honour the declaration is refused, not degraded", () => {
  // A pod token has no member project.
  const pod = toolsFor(tmpData(), "d/pk", "pod", { home: "member" });
  const out = pod.call("memory_write_page", { title: "x", body: "y" });
  assert.equal(out.isError, true);
  assert.equal(out.body.error, "memory_home_token_mismatch");

  // A deployment token cannot reach a person root.
  const dep = toolsFor(tmpData(), "d/pk/agentA", "deployment", { home: "person" });
  const out2 = dep.call("memory_write_page", { title: "x", body: "y" });
  assert.equal(out2.isError, true);
  assert.equal(out2.body.error, "memory_home_token_mismatch");
});

test("home resolves on the same policy row the other axes use", () => {
  const rows = resolvePolicy([["project", {}], ["root", { home: "member", authority: "private" }]]);
  assert.equal(rows.home.effective, "member");
  assert.equal(rows.home.inherited_from, "root");
  assert.equal(rows.home.executed, true, "home has a consumer (writeProject) now");
  assert.equal(rows.authority.effective, "private");
  assert.equal(rows.authority.executed, true);
  assert.deepEqual(unexecuted(rows), [], "nothing declared here is unhonoured");
});

// ── 3.1 write.authority: private refuses shared, shared allows, absent legacy ─

test("authority: private refuses target=shared with a structured 403-ish error", () => {
  const t = toolsFor(tmpData(), "d/pk/agentA", "deployment", { authority: "private" });
  const denied = t.call("memory_write_page", { title: "决议", body: "x", target: "shared" });
  assert.equal(denied.isError, true);
  assert.equal(denied.body.error, "memory_write_authority_denied");
  assert.equal(denied.body.authority, "private");

  // Writing own is still allowed.
  const own = t.call("memory_write_page", { title: "私有", body: "y" });
  assert.equal(own.isError, false, JSON.stringify(own.body));
  assert.equal(own.body.source, "own");

  // Both write tools inherit the gate through writeProject.
  const handoff = t.call("memory_handoff_begin", { summary: "x", target: "shared" });
  assert.equal(handoff.isError, true);
  assert.equal(handoff.body.error, "memory_write_authority_denied");
});

test("authority: shared allows target=shared", () => {
  const t = toolsFor(tmpData(), "d/pk/agentA", "deployment", { authority: "shared" });
  const ok = t.call("memory_write_page", { title: "决议", body: "x", target: "shared" });
  assert.equal(ok.isError, false, JSON.stringify(ok.body));
  assert.equal(ok.body.source, "shared");
});

test("authority: undeclared keeps legacy behaviour (shared target allowed by grant)", () => {
  const t = toolsFor(tmpData(), "d/pk/agentA", "deployment");
  const ok = t.call("memory_write_page", { title: "决议", body: "x", target: "shared" });
  assert.equal(ok.isError, false, JSON.stringify(ok.body));
  assert.equal(ok.body.source, "shared");
});

// ── end to end: the declaration row the HTTP layer reads IS the gate ────────
//
// The unit tests above pass `policy` straight to buildTools. This one proves
// the wiring: a declaration written to the pack root's memory_policy row (the
// shape paas's compilePackMemoryPolicy PUTs) reaches the live /mcp tool face.

async function bootService() {
  const data = tmpData();
  const svc = new Service({ dataDir: data, port: 0, pepper: "p", env: {} });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(req: unknown, res: unknown): Promise<void> }).route(req as never, res as never);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  return { svc, base, close: () => new Promise<void>((r) => server.close(() => r())) };
}

test("e2e: a policy row declaring authority=private / home=fleet reaches /mcp", async () => {
  const { svc, base, close } = await bootService();
  try {
    const platform = svc.tokens.mint("platform", "*").token;
    // compilePackMemoryPolicy writes the pack root's row with the flat doc.
    const put = await fetch(`${base}/policy?rootKey=d-pk&scope=root`, {
      method: "PUT",
      headers: { "content-type": "application/json", authorization: `Bearer ${platform}` },
      body: JSON.stringify({ process: { authority: "private", home: "fleet" } }),
    });
    assert.equal(put.status, 200, await put.text());

    const member = svc.tokens.mint("deployment", "d/pk/agentA").token;
    const rpc = async (name: string, args: Record<string, unknown>) => {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${member}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      });
      const body = (await r.json()) as { result?: { isError?: boolean; content: Array<{ text: string }> } };
      return { isError: body.result?.isError === true, body: JSON.parse(body.result!.content[0].text) };
    };

    // authority=private refuses shared even though home=fleet would default to it.
    const denied = await rpc("memory_write_page", { title: "决议", body: "x", target: "shared" });
    assert.equal(denied.isError, true);
    assert.equal(denied.body.error, "memory_write_authority_denied");
    assert.equal(denied.body.authority, "private");

    // Undeclared home would also land shared; the declaration refuses it rather
    // than silently downgrading.
    const defaulted = await rpc("memory_write_page", { title: "决议2", body: "y" });
    assert.equal(defaulted.isError, true);
    assert.equal(defaulted.body.error, "memory_write_authority_denied");
  } finally {
    await close();
  }
});
