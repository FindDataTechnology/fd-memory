// Domain write gate (memory-domain-verifiers-write-path): the deterministic
// verifiers wired into the two real online write paths (HTTP /pages/write and
// MCP memory_write_page). Tests cover pure dispatch, fail-closed malformed
// input, record mode, and both route boundaries against real StoreRoot/Service.

import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readdirSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { evaluateDomainWriteGate, domainWriteGateHttpStatus } from "../domain-write-gate.js";
import { StoreRoot } from "../store.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";
import { Service } from "../http.js";
import { __resetEmbedGate } from "../embed-gate.js";

const financePassInput = {
  facts: [
    { id: "rev-q4", value: 100, unit: "CNY", period: "2026Q4", basis: "合并", as_of: "2026-12-31" },
    { id: "other-q4", value: 50, unit: "CNY", period: "2026Q4", basis: "合并", as_of: "2026-12-31" },
  ],
  checks: [
    { id: "total", op: "sum", operands: ["rev-q4", "other-q4"], claimed: 150, unit: "CNY", period: "2026Q4", basis: "合并" },
  ],
};
const financeFailInput = {
  facts: financePassInput.facts,
  checks: [{ ...financePassInput.checks[0], claimed: 999 }],
};
const legalPassInput = {
  as_of: "2026-06-01",
  citations: [{ statute: "Demo Securities Law", article: "42", quote: "disclosure shall be timely" }],
  registry: [{
    statute: "Demo Securities Law", article: "42", text: "disclosure shall be timely and complete",
    effective_from: "2024-01-01",
  }],
};
const erpWriteDeniedInput = {
  action: { name: "post_journal", effect: "write", period: { id: "2026-12", status: "closed" }, approval: null },
  policy: { readOnly: false, writeRequiresApproval: true },
};
const preferencesConflictInput = {
  statements: [
    { key: "tone", value: "formal", polarity: "like", session: "s1", at: "2026-12-01T10:00:00Z" },
    { key: "tone", value: "casual", polarity: "like", session: "s2", at: "2026-12-01T10:00:00Z" },
  ],
};

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

function tmpData(prefix = "fdm-domain-gate-"): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

function countNotes(data: string, rootKey: string, project = "default"): number {
  const dir = join(data, "owners", rootKey, "wiki", project, "notes");
  if (!existsSync(dir)) return 0;
  return readdirSync(dir, { recursive: true }).filter((f) => String(f).endsWith(".md")).length;
}

test("gate: pass verdicts for finance/legal/erp/preferences return records with passed=true", () => {
  const fin = evaluateDomainWriteGate({ domain: "finance", input: financePassInput }, { now: "2027-01-02T00:00:00.000Z" });
  assert.equal(fin.ok, true);
  if (fin.ok) {
    assert.equal(fin.record.schema, "domain-verification-gate/1");
    assert.equal(fin.record.domain, "finance");
    assert.equal(fin.record.mode, "enforce");
    assert.equal(fin.record.passed, true);
    assert.equal(fin.record.verdict, "pass");
    assert.equal(fin.record.checked_at, "2027-01-02T00:00:00.000Z");
  }
  const legal = evaluateDomainWriteGate({ domain: "legal", input: legalPassInput });
  assert.equal(legal.ok, true);
  if (legal.ok) assert.equal(legal.record.verdict, "pass");
  const erp = evaluateDomainWriteGate({
    domain: "erp",
    input: { action: { name: "list_invoices", effect: "read", period: { id: "2026-12", status: "closed" } }, policy: { readOnly: true, writeRequiresApproval: true } },
  });
  assert.equal(erp.ok, true);
  if (erp.ok) assert.deepEqual([erp.record.decision, erp.record.passed], ["allow", true]);
  const prefs = evaluateDomainWriteGate({
    domain: "preferences",
    input: { statements: [{ key: "tone", value: "formal", polarity: "like", session: "s1", at: "2026-12-01T10:00:00Z" }] },
  });
  assert.equal(prefs.ok, true);
  if (prefs.ok) assert.deepEqual([prefs.record.verdict, prefs.record.passed], ["pass", true]);
});

test("gate: enforce rejects fail/conflict/deny with 422 and carries findings, writes nothing", () => {
  for (const [domain, input, codes] of [
    ["finance", financeFailInput, ["value_mismatch"]],
    ["erp", erpWriteDeniedInput, ["closed_period_write"]],
    ["preferences", preferencesConflictInput, ["conflicting_preferences"]],
  ] as const) {
    const r = evaluateDomainWriteGate({ domain, input });
    assert.equal(r.ok, false, `${domain} must be rejected in enforce mode`);
    if (!r.ok) {
      assert.equal(r.error.code, "domain_verification_failed");
      assert.equal(domainWriteGateHttpStatus(r.error.code), 422);
      assert.equal(r.error.record?.passed, false);
      for (const code of codes) assert.ok(r.error.record?.findings.some((f) => f.code === code), `${domain} finding ${code}`);
    }
  }
});

test("gate: record mode stores failing verdict with passed=false and findings, never blocks", () => {
  const r = evaluateDomainWriteGate({ domain: "finance", input: financeFailInput, mode: "record" });
  assert.equal(r.ok, true);
  if (r.ok) {
    assert.equal(r.record.mode, "record");
    assert.equal(r.record.passed, false);
    assert.equal(r.record.verdict, "fail");
    assert.ok(r.record.findings.some((f) => f.code === "value_mismatch"));
  }
});

test("gate: malformed shape, unknown domain, bad mode and non-object input are fail-closed", () => {
  for (const [raw, code] of [
    [null, "invalid_verification"],
    ["finance", "invalid_verification"],
    [{ domain: "finance" }, "invalid_verification"],
    [{ domain: "finance", input: [] }, "invalid_verification"],
    [{ domain: "tax", input: {} }, "unknown_verification_domain"],
    [{ domain: "finance", input: {}, mode: "warn" }, "invalid_verification_mode"],
  ] as const) {
    const r = evaluateDomainWriteGate(raw);
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.error.code, code);
  }
});

function mcpTools(data: string) {
  const store = new TokenStore(join(data, "tokens.db"), "pepper");
  const minted = store.mint("deployment", "d/packM/agentA");
  const scope = store.verify(minted.token)!;
  const { rootKey } = namespaceParts(scope.namespace);
  const root = new StoreRoot(data, rootKey);
  const tools = buildTools(scope, root, { allows: (n, m) => store.allows(scope.tokenId, n, m) });
  const call = (name: string, args: Record<string, unknown> = {}) => {
    const out = tools.find((t) => t.name === name)!.handler(args) as { content: [{ text: string }]; isError?: boolean };
    return { isError: out.isError === true, body: JSON.parse(out.content[0].text) };
  };
  return { rootKey, root, call };
}

test("MCP memory_write_page: failing verification is rejected and nothing is written", () => {
  const data = tmpData();
  const { rootKey, call } = mcpTools(data);
  const before = countNotes(data, rootKey);
  const bad = call("memory_write_page", {
    title: "财务复述",
    body: "总额 999",
    verification: { domain: "finance", input: financeFailInput },
  });
  assert.equal(bad.isError, true);
  assert.equal(bad.body.error, "domain_verification_failed");
  assert.equal(bad.body.domain_verification.passed, false);
  assert.ok(bad.body.domain_verification.findings.some((f: { code: string }) => f.code === "value_mismatch"));
  assert.equal(countNotes(data, rootKey), before, "a rejected write creates no page");
  // no verification stays byte-identical to the old shape (no domain_verification key)
  const plain = call("memory_write_page", { title: "普通", body: "没带 verification" });
  assert.equal(plain.isError, false);
  assert.equal(plain.body.domain_verification, undefined);
});

test("MCP memory_write_page: passing verification writes the page and persists the verdict in frontmatter", () => {
  const data = tmpData();
  const { root, call } = mcpTools(data);
  const ok = call("memory_write_page", {
    title: "财务复述",
    body: "100 + 50 = 150",
    verification: { domain: "finance", input: financePassInput },
  });
  assert.equal(ok.isError, false);
  assert.equal(ok.body.domain_verification.passed, true);
  const page = root.readPageByRel(ok.body.path);
  assert.ok(page);
  const rec = page!.frontmatter.domain_verification as { schema: string; passed: boolean; verdict: string };
  assert.equal(rec.schema, "domain-verification-gate/1");
  assert.equal(rec.passed, true);
  assert.equal(rec.verdict, "pass");
  // record mode: failing page still lands, with passed=false attached
  const recorded = call("memory_write_page", {
    title: "草稿复述",
    body: "待核对的数字",
    verification: { domain: "finance", input: financeFailInput, mode: "record" },
  });
  assert.equal(recorded.isError, false);
  const draft = root.readPageByRel(recorded.body.path);
  assert.equal((draft!.frontmatter.domain_verification as { passed: boolean }).passed, false);
  // unknown domain is fail-closed at the tool boundary too
  const unknown = call("memory_write_page", { title: "x", body: "y", verification: { domain: "tax", input: {} } });
  assert.equal(unknown.isError, true);
  assert.equal(unknown.body.error, "unknown_verification_domain");
});

async function bootHttp() {
  __resetEmbedGate();
  const data = tmpData("fdm-domain-gate-http-");
  const svc = new Service({ dataDir: data, port: 0, pepper: "p" });
  const server = createServer((req, res) => {
    void (svc as unknown as { route(req: unknown, res: unknown): Promise<void> }).route(req as never, res as never);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const close = () => new Promise<void>((r) => server.close(() => r()));
  return { svc, base, close };
}

test("HTTP /pages/write: enforce fails 422 without writing; pass 201 with record; record mode stores failed verdict", async () => {
  const { svc, base, close } = await bootHttp();
  try {
    const token = svc.tokens.mint("platform", "*").token;
    const headers = { "content-type": "application/json", authorization: `Bearer ${token}` };
    const root = svc.rootForKey("d-probe");
    const post = (body: Record<string, unknown>) =>
      fetch(`${base}/pages/write?rootKey=d-probe`, { method: "POST", headers, body: JSON.stringify(body) });

    const rejected = await post({
      project: "default", type: "note", title: "财务复述", body: "总额 999", slug: "finance-bad",
      verification: { domain: "finance", input: financeFailInput },
    });
    assert.equal(rejected.status, 422);
    const rejBody = (await rejected.json()) as { error: string; domain_verification: { passed: boolean; findings: Array<{ code: string }> } };
    assert.equal(rejBody.error, "domain_verification_failed");
    assert.equal(rejBody.domain_verification.passed, false);
    assert.ok(rejBody.domain_verification.findings.some((f) => f.code === "value_mismatch"));
    assert.equal(Boolean(root.readPageByRel("default/notes/finance-bad.md")), false, "422 writes nothing");

    const accepted = await post({
      project: "default", type: "note", title: "财务复述", body: "100 + 50 = 150", slug: "finance-ok",
      verification: { domain: "finance", input: financePassInput },
    });
    assert.equal(accepted.status, 201);
    const accBody = (await accepted.json()) as { path: string; domain_verification: { passed: boolean; verdict: string } };
    assert.equal(accBody.domain_verification.passed, true);
    assert.equal(accBody.domain_verification.verdict, "pass");
    const page = root.readPageByRel("default/notes/finance-ok.md");
    assert.ok(page);
    assert.equal((page!.frontmatter.domain_verification as { passed: boolean }).passed, true);

    const recorded = await post({
      project: "default", type: "note", title: "草稿", body: "待核对", slug: "finance-draft",
      verification: { domain: "erp", input: erpWriteDeniedInput, mode: "record" },
    });
    assert.equal(recorded.status, 201);
    const draft = root.readPageByRel("default/notes/finance-draft.md");
    assert.ok(draft);
    const rec = draft!.frontmatter.domain_verification as { passed: boolean; decision: string };
    assert.equal(rec.passed, false);
    assert.equal(rec.decision, "deny");

    const malformed = await post({
      project: "default", type: "note", title: "x", body: "y", slug: "bad-gate",
      verification: { domain: "tax", input: {} },
    });
    assert.equal(malformed.status, 400);
    assert.equal(((await malformed.json()) as { error: string }).error, "unknown_verification_domain");
    assert.equal(Boolean(root.readPageByRel("default/notes/bad-gate.md")), false);
  } finally {
    await close();
  }
});
