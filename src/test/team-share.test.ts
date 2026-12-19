// team-to-team-memory-sharing: a fleet root (d-<fleet>) may grant its SHARED
// partition to another root's reader, but only when the caller proves fleet
// ownership with a paas-signed assertion. These hit a real service over a real
// port: the seam is the route's scope branch, so mocking it would test nothing.
//
// The four negative arms all assert BOTH the status/error AND that no grant row
// was written — "rejected" without the second half is how a leaked permission
// slips through green tests.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { Service } from "../http.js";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";

const SECRET = "test-gateway-secret";
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function tmpData(): string {
  const d = mkdtempSync(join(tmpdir(), "fdm-teamshare-"));
  dirs.push(d);
  return d;
}

async function boot(env: Record<string, string> = { FD_MEMORY_GATEWAY_SECRET: SECRET }) {
  const data = tmpData();
  const svc = new Service({ dataDir: data, port: 0, pepper: "p", env: env as NodeJS.ProcessEnv });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(req: unknown, res: unknown): Promise<void> }).route(req as never, res as never);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const close = () => new Promise<void>((r) => server.close(() => r()));
  return { svc, base, close, data };
}

const json = (t: string) => ({ "content-type": "application/json", authorization: `Bearer ${t}` });

/** Mint the assertion a paas gateway would hand a fleet owner. exp is UNIX seconds. */
function assertion(fleetId: string, secret = SECRET, exp = Math.floor(Date.now() / 1000) + 60): string {
  const payload = Buffer.from(JSON.stringify({ fleetId, owner: "owner@example.com", exp })).toString("base64url");
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function grant(base: string, token: string, body: Record<string, unknown>) {
  return fetch(`${base}/memory/shared/grant`, { method: "POST", headers: json(token), body: JSON.stringify(body) });
}

/** One settled+published page in the shared partition, one in a member's private partition. */
function seedFleet(svc: Service, fleet: string) {
  const root = svc.rootForKey(`d-${fleet}`);
  for (const [project, slug] of [["shared", "pub"], [fleet + "Member", "priv"]]) {
    root.writePage(project, "notes", slug, newPage("note", slug, "正文", {}));
    const rel = `${project}/notes/${slug}.md`;
    root.db.db.prepare("INSERT INTO tier_proposals (project, page_rel, proposed_tier, reason, proposed_by, proposed_at) VALUES (?,?,?,?,?,?)")
      .run(project, rel, "stable", "理由", "ai", "2026-12-04T00:00:00Z");
    root.db.promotePage(rel, "stable", "测试", "2026-12-04T01:00:00Z");
    // Publish BOTH: even a published member-private page must never leave the
    // shared face, so the filter cannot rely on "members never publish".
    root.db.setPageShareable(rel, true, "2026-12-04T02:00:00Z");
  }
  return root;
}

test("team owner grants shared read to another team; member private pages never appear", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const reader = svc.tokens.mint("deployment", "d/fleetB/agentB").token;

    const g = await grant(base, owner, { reader: "d-fleetB", partition: "shared", assertion: assertion("fleetA") });
    assert.equal(g.status, 200);
    assert.equal(root.db.hasShareGrant("d-fleetB"), true, "授权写入该根的 share_grants");

    const r = await fetch(`${base}/memory/shared?from=d-fleetA`, { headers: json(reader) });
    assert.equal(r.status, 200);
    const body = (await r.json()) as { pages: Array<{ path: string }> };
    assert.deepEqual(body.pages.map((p) => p.path), ["shared/notes/pub.md"], "只返回 shared 分区，成员私有页即使已发布也不出现");
  } finally { await close(); }
});

test("revoking closes the shared read immediately (no_grant)", async () => {
  const { svc, base, close } = await boot();
  try {
    seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const reader = svc.tokens.mint("deployment", "d/fleetB/agentB").token;
    await grant(base, owner, { reader: "d-fleetB", assertion: assertion("fleetA") });
    assert.equal((await fetch(`${base}/memory/shared?from=d-fleetA`, { headers: json(reader) })).status, 200);

    const rev = await grant(base, owner, { reader: "d-fleetB", revoke: true, assertion: assertion("fleetA") });
    assert.equal(rev.status, 200);
    assert.equal((await rev.json() as { action: string }).action, "revoke");

    const r = await fetch(`${base}/memory/shared?from=d-fleetA`, { headers: json(reader) });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "no_grant");
  } finally { await close(); }
});

test("the shared read is audited in the owner's database", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const reader = svc.tokens.mint("deployment", "d/fleetB/agentB").token;
    await grant(base, owner, { reader: "d-fleetB", assertion: assertion("fleetA") });
    assert.deepEqual(root.db.shareReads(), []);
    await fetch(`${base}/memory/shared?from=d-fleetA`, { headers: json(reader) });
    const reads = root.db.shareReads();
    assert.equal(reads.length, 1);
    assert.equal(reads[0].reader_root, "d-fleetB");
    assert.equal(reads[0].page_rel, "shared/notes/pub.md");
  } finally { await close(); }
});

test("negative arm: no assertion is rejected and writes no grant", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await grant(base, owner, { reader: "d-fleetB", partition: "shared" });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "assertion_required");
    assert.equal(root.db.hasShareGrant("d-fleetB"), false, "被拒时不得写 grant");
  } finally { await close(); }
});

test("negative arm: a non-owner (bad signature / expired) is rejected and writes no grant", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    for (const bad of [assertion("fleetA", "wrong-secret"), assertion("fleetA", SECRET, Math.floor(Date.now() / 1000) - 1)]) {
      const r = await grant(base, owner, { reader: "d-fleetB", assertion: bad });
      assert.equal(r.status, 403);
      assert.equal((await r.json() as { error: string }).error, "assertion_invalid");
    }
    assert.equal(root.db.hasShareGrant("d-fleetB"), false);
  } finally { await close(); }
});

test("negative arm: an assertion for another fleet (cross-root) is rejected and writes no grant", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await grant(base, owner, { reader: "d-fleetB", assertion: assertion("fleetB") });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "assertion_root_mismatch");
    assert.equal(root.db.hasShareGrant("d-fleetB"), false);
  } finally { await close(); }
});

test("negative arm: a non-shared partition is rejected and writes no grant", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await grant(base, owner, { reader: "d-fleetB", partition: "agentA", assertion: assertion("fleetA") });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "partition_not_shared");
    assert.equal(root.db.hasShareGrant("d-fleetB"), false);
  } finally { await close(); }
});

test("unconfigured gateway secret fails closed (no team grant)", async () => {
  const { svc, base, close } = await boot({});
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await grant(base, owner, { reader: "d-fleetB", assertion: assertion("fleetA") });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "team_grant_unconfigured");
    assert.equal(root.db.hasShareGrant("d-fleetB"), false);
  } finally { await close(); }
});

test("the person-root grant path keeps working without an assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    const person = svc.tokens.mint("person", "u/alice").token;
    const r = await grant(base, person, { reader: "d-fleetB" });
    assert.equal(r.status, 200);
    assert.equal((await r.json() as { action: string }).action, "grant");
    assert.equal(new StoreRoot(svc.opts.dataDir, "u-alice").db.hasShareGrant("d-fleetB"), true);
  } finally { await close(); }
});

test("team owner can audit shared reads via /memory/shared/reads with assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    const root = seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const reader = svc.tokens.mint("deployment", "d/fleetB/agentB").token;
    await grant(base, owner, { reader: "d-fleetB", assertion: assertion("fleetA") });
    await fetch(`${base}/memory/shared?from=d-fleetA`, { headers: json(reader) });

    const readsRes = await fetch(`${base}/memory/shared/reads?assertion=${assertion("fleetA")}`, { headers: json(owner) });
    assert.equal(readsRes.status, 200);
    const readsBody = (await readsRes.json()) as { reads: Array<{ reader_root: string; page_rel: string }> };
    assert.equal(readsBody.reads.length, 1);
    assert.equal(readsBody.reads[0].reader_root, "d-fleetB");
    assert.equal(readsBody.reads[0].page_rel, "shared/notes/pub.md");
  } finally { await close(); }
});

test("team owner audit rejected without assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await fetch(`${base}/memory/shared/reads`, { headers: json(owner) });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "assertion_required");
  } finally { await close(); }
});

test("team owner audit rejected with invalid assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    for (const bad of [assertion("fleetA", "wrong-secret"), assertion("fleetA", SECRET, Math.floor(Date.now() / 1000) - 1)]) {
      const r = await fetch(`${base}/memory/shared/reads?assertion=${bad}`, { headers: json(owner) });
      assert.equal(r.status, 403);
      assert.equal((await r.json() as { error: string }).error, "assertion_invalid");
    }
  } finally { await close(); }
});

test("team owner audit rejected with cross-fleet assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await fetch(`${base}/memory/shared/reads?assertion=${assertion("fleetB")}`, { headers: json(owner) });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "assertion_root_mismatch");
  } finally { await close(); }
});

test("team owner can list current grants via /memory/shared/grants with assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    await grant(base, owner, { reader: "d-fleetB", assertion: assertion("fleetA") });

    const res = await fetch(`${base}/memory/shared/grants?assertion=${assertion("fleetA")}`, { headers: json(owner) });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { grants: Array<{ reader_root: string }> };
    assert.deepEqual(body.grants.map((g) => g.reader_root), ["d-fleetB"]);

    // A reader lists nothing: its own root holds no grants outbound.
    const reader = svc.tokens.mint("deployment", "d/fleetB/agentB").token;
    const own = await fetch(`${base}/memory/shared/grants`, { headers: json(reader) });
    assert.equal(own.status, 403);
    assert.equal((await own.json() as { error: string }).error, "assertion_required");
  } finally { await close(); }
});

test("team owner grant list rejected without a valid assertion", async () => {
  const { svc, base, close } = await boot();
  try {
    seedFleet(svc, "fleetA");
    const owner = svc.tokens.mint("deployment", "d/fleetA/agentA").token;
    const r = await fetch(`${base}/memory/shared/grants`, { headers: json(owner) });
    assert.equal(r.status, 403);
    assert.equal((await r.json() as { error: string }).error, "assertion_required");
  } finally { await close(); }
});
