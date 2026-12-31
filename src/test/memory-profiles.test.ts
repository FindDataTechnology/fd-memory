// Domain memory profiles (us-mkf-domain-memory-profiles) — 2026-12-31.
//
// Blueprint: memory-knowledge-fabric
//   us-mkf-domain-memory-profiles.A1  two domains' profiles admit only what
//       each allows; the excluded are counted by reason ("已按剖面 X 排除 N 条")
//   us-mkf-domain-memory-profiles.A2  a permanent profile keeps memories past
//       the generic decay window and the report cites the profile + retention
//   us-mkf-domain-memory-profiles.A3  a declaration missing a required field
//       is rejected (no implicit "default is long-term")
//
// Everything runs through a real StoreRoot + PG: pages are written with
// metadata {domain, relation, audience}; the declarations live beside the root
// in memory-profiles.json; recall goes through the same searchPages face the
// MCP memory_query uses.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StoreRoot } from "../store.js";
import { newPage } from "../okf.js";
import { validateMemoryProfile, evaluateMemoryProfile, GENERAL_DECAY_WINDOW_DAYS } from "../memory-profile.js";
import { TokenStore, namespaceParts } from "../auth.js";
import { buildTools } from "../mcp.js";

const PG = () => (process.env.FD_MEMORY_PG_URL ||= "postgresql://fd@127.0.0.1:5432/fd_memory");

const TOPIC = "存续期"; // shared topic word: every candidate page carries it

const LEGAL_PROFILE = {
  schema: "memory-profile/1",
  name: "legal-dossier",
  domain: "legal",
  description: "法律：判例与条款永久留存，仅所内可见",
  retention: { kind: "permanent" },
  recallRelations: ["precedent", "statute"],
  visibility: ["firm"],
};

const RESEARCH_PROFILE = {
  schema: "memory-profile/1",
  name: "research-snapshot",
  domain: "research",
  description: "投研：时点快照，30 天窗口",
  retention: { kind: "window", days: 30 },
  recallRelations: ["snapshot", "revision"],
  visibility: ["desk"],
};

function freshRoot() {
  PG();
  const home = mkdtempSync(join(tmpdir(), "fd-memory-profile-"));
  const root = new StoreRoot(home, `u-memprofile-${Math.random().toString(36).slice(2)}`);
  root.ensureProject("default");
  return { home, root };
}

function dispose(home: string, root: StoreRoot) {
  try { root.db.purgeRootData(); } catch { /* best-effort teardown */ }
  try { root.db.close(); } catch { /* already closed */ }
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
}

function writeProfileFixtures(root: StoreRoot): void {
  const put = (slug: string, metadata: Record<string, unknown>) =>
    root.writePage("default", "notes", slug, newPage("note", `${TOPIC} ${slug}`, `关于${TOPIC}的记录：${slug}`, { metadata }));
  put("legal-precedent", { domain: "legal", relation: "precedent", audience: "firm" });
  put("legal-statute", { domain: "legal", relation: "statute", audience: "firm" });
  put("legal-memo", { domain: "legal", relation: "memo", audience: "firm" });
  put("legal-public", { domain: "legal", relation: "precedent", audience: "public" });
  put("research-snapshot", { domain: "research", relation: "snapshot", audience: "desk" });
}

// --- A3: machine validation ------------------------------------------------

test("validateMemoryProfile rejects a declaration missing retention and names the field", () => {
  const r = validateMemoryProfile({
    schema: "memory-profile/1",
    name: "legal-dossier",
    domain: "legal",
    recallRelations: ["precedent"],
    visibility: ["firm"],
  });
  assert.equal(r.ok, false, "a declaration without retention must be rejected — no implicit long-term default");
  if (r.ok) return;
  const missing = r.errors.filter((e) => e.code === "profile_required_field_missing").map((e) => e.field);
  assert.deepEqual(missing, ["retention"]);
  assert.ok(r.errors.every((e) => e.message.length > 0 && e.field.length > 0), "every error names its field and explains");
});

test("validateMemoryProfile rejects unknown fields and impossible retention policies", () => {
  // A typo'd field must be loud, not silently ignored.
  const typo = validateMemoryProfile({ ...LEGAL_PROFILE, retension: { kind: "permanent" } });
  assert.equal(typo.ok, false);
  if (!typo.ok) assert.ok(typo.errors.some((e) => e.code === "profile_field_unknown" && e.field === "retension"));

  // A window without days, and a decay without a floor, are not declarations.
  const windowNoDays = validateMemoryProfile({ ...LEGAL_PROFILE, retention: { kind: "window" } });
  assert.equal(windowNoDays.ok, false);
  if (!windowNoDays.ok) assert.ok(windowNoDays.errors.some((e) => e.code === "profile_retention_window_days_invalid" && e.field === "retention.days"));

  const decayNoFloor = validateMemoryProfile({ ...LEGAL_PROFILE, retention: { kind: "decay", halfLifeDays: 30 } });
  assert.equal(decayNoFloor.ok, false);
  if (!decayNoFloor.ok) assert.ok(decayNoFloor.errors.some((e) => e.code === "profile_retention_decay_invalid" && e.field === "retention.floor"));

  // Empty relation/visibility lists are not "all allowed" — they are invalid.
  const emptyLists = validateMemoryProfile({ ...LEGAL_PROFILE, recallRelations: [], visibility: [] });
  assert.equal(emptyLists.ok, false);
  if (!emptyLists.ok) {
    const codes = emptyLists.errors.map((e) => e.code);
    assert.ok(codes.includes("profile_recall_relations_invalid"));
    assert.ok(codes.includes("profile_visibility_invalid"));
  }

  // A well-formed declaration passes.
  const good = validateMemoryProfile(LEGAL_PROFILE);
  assert.equal(good.ok, true);
});

test("declareMemoryProfile refuses an invalid declaration and writes no profile file", () => {
  const { home, root } = freshRoot();
  try {
    assert.throws(
      () => root.declareMemoryProfile({ ...LEGAL_PROFILE, retention: undefined }),
      (e: unknown) => (e as { code?: string }).code === "memory_profile_invalid" && Array.isArray((e as { errors?: unknown }).errors),
    );
    assert.equal(root.listMemoryProfiles().length, 0, "a rejected declaration must leave nothing behind");
    assert.equal(existsSync(join(root.rootDir, "memory-profiles.json")), false, "no file written for a rejected declaration");

    const declared = root.declareMemoryProfile(LEGAL_PROFILE);
    assert.equal(declared.name, "legal-dossier");
    assert.ok(declared.declaredAt, "a declared profile is stamped");
    assert.equal(root.listMemoryProfiles().length, 1);
  } finally {
    dispose(home, root);
  }
});

// --- A1: two domains, only what each profile allows ------------------------

test("two domain profiles admit only their own domain's allowed pages and count exclusions by reason", () => {
  const { home, root } = freshRoot();
  try {
    writeProfileFixtures(root);
    root.declareMemoryProfile(LEGAL_PROFILE);
    root.declareMemoryProfile(RESEARCH_PROFILE);

    const legal = root.recallWithProfile(TOPIC, "legal-dossier");
    // Admitted: precedent + statute only. Excluded: research page (domain),
    // legal memo (relation), legal public (visibility).
    assert.equal(legal.report.evaluated, 5);
    assert.equal(legal.report.admitted, 2);
    assert.equal(legal.report.excludedTotal, 3);
    const reasons = Object.fromEntries(legal.report.excluded.map((e) => [e.reason, e.count]));
    assert.deepEqual(reasons, { domain: 1, relation: 1, visibility: 1 });
    assert.ok(legal.report.message.includes("已按剖面 legal-dossier 排除 3 条"), `message was: ${legal.report.message}`);
    assert.deepEqual(legal.results.map((r) => r.path).sort(), [
      "default/notes/legal-precedent.md",
      "default/notes/legal-statute.md",
    ]);
    assert.ok(legal.results.every((r) => r.retentionBasis === "legal-dossier:永久保留（permanent）"));

    const research = root.recallWithProfile(TOPIC, "research-snapshot");
    assert.equal(research.report.admitted, 1);
    assert.equal(research.report.excludedTotal, 4);
    assert.deepEqual(Object.fromEntries(research.report.excluded.map((e) => [e.reason, e.count])), { domain: 4 });
    assert.deepEqual(research.results.map((r) => r.path), ["default/notes/research-snapshot.md"]);
    assert.ok(research.report.message.includes("已按剖面 research-snapshot 排除 4 条"), `message was: ${research.report.message}`);
  } finally {
    dispose(home, root);
  }
});

// --- A2: permanent beats the generic decay window --------------------------

test("a permanent profile keeps a page past the 90-day decay window and cites the profile and retention", () => {
  const { home, root } = freshRoot();
  try {
    writeProfileFixtures(root);
    root.declareMemoryProfile(LEGAL_PROFILE);
    root.declareMemoryProfile(RESEARCH_PROFILE);

    // 200 days later: well past the generic decay window.
    const now = new Date(Date.now() + (GENERAL_DECAY_WINDOW_DAYS + 110) * 86_400_000);

    const legal = root.recallWithProfile(TOPIC, "legal-dossier", { now });
    assert.equal(legal.report.admitted, 2, "permanent profile: the memory is still in the recall set");
    assert.equal(legal.report.retention, "永久保留（permanent）");
    assert.equal(legal.report.profile, "legal-dossier");
    assert.equal(legal.report.domain, "legal");
    assert.equal(legal.report.basis, "memory-profile/1:legal-dossier");
    assert.ok(legal.report.rule.includes("retention=永久保留（permanent）"), `rule was: ${legal.report.rule}`);
    assert.ok(legal.results.every((r) => String(r.retentionBasis).includes("legal-dossier") && String(r.retentionBasis).includes("永久保留")));

    // Contrast: the same age under a 30-day window profile is excluded, by name.
    const research = root.recallWithProfile(TOPIC, "research-snapshot", { now });
    assert.equal(research.report.admitted, 0);
    assert.ok(research.report.excluded.some((e) => e.reason === "retention_window" && e.count === 1), JSON.stringify(research.report.excluded));
  } finally {
    dispose(home, root);
  }
});

test("evaluateMemoryProfile applies a decay curve and drops a page once its weight falls below the floor", () => {
  const profile = validateMemoryProfile({
    ...LEGAL_PROFILE,
    name: "decay-case",
    retention: { kind: "decay", halfLifeDays: 30, floor: 0.2 },
  });
  assert.equal(profile.ok, true);
  if (!profile.ok) return;
  const page = (ageDays: number) => ({
    path: "default/notes/p.md",
    metadata: { domain: "legal", relation: "precedent", audience: "firm" },
    updated_at: new Date(Date.now() - ageDays * 86_400_000).toISOString(),
  });

  // 60 days = two half-lives → 0.25 ≥ 0.2 → admitted, weight carries the curve.
  const at60 = evaluateMemoryProfile(profile.profile, [page(60)]);
  assert.equal(at60.report.admitted, 1);
  assert.ok(Math.abs(Number(at60.hits[0].weight) - 0.25) < 0.01, `weight was ${at60.hits[0].weight}`);

  // 100 days → 0.5^(100/30) ≈ 0.099 < 0.2 → excluded, by name.
  const at100 = evaluateMemoryProfile(profile.profile, [page(100)]);
  assert.equal(at100.report.admitted, 0);
  assert.deepEqual(at100.report.excluded.map((e) => e.reason), ["retention_decay"]);
});

// --- MCP face: memory_query profile= and memory_profile_declare ------------

test("memory_query profile= returns the profile report and memory_profile_declare rejects a missing field", () => {
  const data = mkdtempSync(join(tmpdir(), "fd-memory-profile-mcp-"));
  const store = new TokenStore(join(data, "tokens.db"), "pepper");
  const minted = store.mint("deployment", "d/packMP/agentA");
  const scope = store.verify(minted.token)!;
  const { rootKey } = namespaceParts(scope.namespace);
  const root = new StoreRoot(data, rootKey);
  try {
    const tools = buildTools(scope, root, { allows: () => true });
    const call = (name: string, args: Record<string, unknown> = {}) => {
      const out = tools.find((t) => t.name === name)!.handler(args) as { content: Array<{ text: string }>; isError?: boolean };
      return { isError: out.isError === true, body: JSON.parse(out.content[0].text) };
    };

    // A3 on the wire: missing retention → memory_profile_invalid with field errors.
    const bad = call("memory_profile_declare", {
      profile: { schema: "memory-profile/1", name: "legal-dossier", domain: "legal", recallRelations: ["precedent"], visibility: ["firm"] },
    });
    assert.equal(bad.isError, true);
    assert.equal(bad.body.error, "memory_profile_invalid");
    assert.ok(bad.body.errors.some((e: { field: string; code: string }) => e.field === "retention" && e.code === "profile_required_field_missing"));
    assert.equal(call("memory_profile_list").body.profiles.length, 0, "rejected declaration leaves no profile behind");

    const ok = call("memory_profile_declare", { profile: LEGAL_PROFILE });
    assert.equal(ok.isError, false);
    assert.equal(ok.body.declared, true);
    assert.equal(call("memory_profile_list").body.profiles.length, 1);

    // Two pages about the same topic, one in each domain.
    call("memory_write_page", { title: `条款 ${TOPIC}`, body: `条款的${TOPIC}为十年`, metadata: { domain: "legal", relation: "statute", audience: "firm" } });
    call("memory_write_page", { title: `快照 ${TOPIC}`, body: `快照里的${TOPIC}数字`, metadata: { domain: "research", relation: "snapshot", audience: "desk" } });

    const r = call("memory_query", { q: TOPIC, profile: "legal-dossier" });
    assert.equal(r.isError, false);
    assert.equal(r.body.results.length, 1);
    assert.equal(r.body.results[0].metadata.domain, "legal");
    assert.equal(r.body.profile_report.admitted, 1);
    assert.equal(r.body.profile_report.excludedTotal, 1);
    assert.ok(String(r.body.profile_report.message).includes("已按剖面 legal-dossier 排除 1 条"), String(r.body.profile_report.message));

    // Unknown profile is a named, actionable error — never an unfiltered recall.
    const missing = call("memory_query", { q: TOPIC, profile: "no-such-profile" });
    assert.equal(missing.isError, true);
    assert.equal(missing.body.error, "memory_profile_not_found");
  } finally {
    try { root.db.purgeRootData(); } catch { /* best-effort */ }
    try { root.db.close(); } catch { /* already closed */ }
    rmSync(data, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
