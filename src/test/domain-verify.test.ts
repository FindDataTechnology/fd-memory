// Domain memory verifiers: deterministic contracts for the four domain recipes.
//
// Finance checks numbers/units/periods/basis, legal checks citation status and
// quote fidelity, ERP fails closed on side effects, and preferences resolve
// recency/conflicts across sessions. All primitives are pure and take JSON.

import { test } from "node:test";
import assert from "node:assert/strict";
import {
  FINDING_CODES,
  verifyFinanceRestatement,
  verifyLegalCitations,
  verifyErpReadOnlyAction,
  verifyContentPreferences,
} from "../domain-verify.js";

const financeFacts = [
  { id: "rev-q4", value: 100, unit: "CNY", period: "2026Q4", basis: "合并", as_of: "2026-12-31" },
  { id: "other-q4", value: 50, unit: "CNY", period: "2026Q4", basis: "合并", as_of: "2026-12-31" },
  { id: "ratio-num", value: 60, unit: "shares", period: "2026Q4", as_of: "2026-12-31" },
  { id: "ratio-den", value: 120, unit: "shares", period: "2026Q4", as_of: "2026-12-31" },
];

test("finance: sum of matching facts passes", () => {
  const r = verifyFinanceRestatement({
    facts: financeFacts,
    checks: [
      {
        id: "total",
        op: "sum",
        operands: ["rev-q4", "other-q4"],
        claimed: 150,
        unit: "CNY",
        period: "2026Q4",
        basis: "合并",
      },
    ],
  });
  assert.equal(r.verdict, "pass");
  assert.equal(r.computed.total, 150);
});

test("finance: unit mismatch fails with unit_mismatch", () => {
  const r = verifyFinanceRestatement({
    facts: financeFacts,
    checks: [
      {
        id: "total",
        op: "sum",
        operands: ["rev-q4", "other-q4"],
        claimed: 150,
        unit: "USD",
        period: "2026Q4",
      },
    ],
  });
  assert.equal(r.verdict, "fail");
  assert.ok(r.findings.some((f) => f.code === "unit_mismatch"));
});

test("finance: missing operand is insufficient_evidence", () => {
  const r = verifyFinanceRestatement({
    facts: financeFacts,
    checks: [
      {
        id: "total",
        op: "sum",
        operands: ["rev-q4", "missing"],
        claimed: 150,
        unit: "CNY",
        period: "2026Q4",
      },
    ],
  });
  assert.equal(r.verdict, "insufficient_evidence");
  assert.equal(r.computed.total, null);
  assert.ok(r.findings.some((f) => f.code === "missing_fact"));
});

test("finance: ratio as percent multiplies by 100", () => {
  const r = verifyFinanceRestatement({
    facts: financeFacts,
    checks: [
      {
        id: "share",
        op: "ratio",
        operands: ["ratio-num", "ratio-den"],
        claimed: 50,
        unit: "%",
        period: "2026Q4",
      },
    ],
  });
  assert.equal(r.verdict, "pass");
  assert.equal(r.computed.share, 50);
});

test("finance: basis mismatch fails", () => {
  const r = verifyFinanceRestatement({
    facts: financeFacts,
    checks: [
      {
        id: "total",
        op: "sum",
        operands: ["rev-q4", "other-q4"],
        claimed: 150,
        unit: "CNY",
        period: "2026Q4",
        basis: "母公司",
      },
    ],
  });
  assert.equal(r.verdict, "fail");
  assert.ok(r.findings.some((f) => f.code === "basis_mismatch"));
});

test("finance: fact newer than check as_of is stale, division by zero fails", () => {
  const stale = verifyFinanceRestatement({
    facts: [
      { id: "a", value: 1, unit: "CNY", period: "2026Q4", as_of: "2026-12-31" },
      { id: "b", value: 2, unit: "CNY", period: "2026Q4", as_of: "2026-12-31" },
    ],
    checks: [
      {
        id: "sum",
        op: "sum",
        operands: ["a", "b"],
        claimed: 3,
        unit: "CNY",
        period: "2026Q4",
        as_of: "2026-06-30",
      },
    ],
  });
  assert.equal(stale.verdict, "fail");
  assert.ok(stale.findings.some((f) => f.code === "stale_fact"));

  const div = verifyFinanceRestatement({
    facts: [
      ...financeFacts,
      { id: "zero-q4", value: 0, unit: "shares", period: "2026Q4", as_of: "2026-12-31" },
    ],
    checks: [
      {
        id: "bad",
        op: "ratio",
        operands: ["ratio-num", "zero-q4"],
        claimed: 1,
        unit: "ratio",
        period: "2026Q4",
      },
    ],
  });
  assert.equal(div.verdict, "fail");
  assert.ok(div.findings.some((f) => f.code === "division_by_zero"));
});

const registry = [
  {
    statute: "民法典",
    article: "第五百七十七条",
    text: "当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任。",
    effective_from: "2021-01-01",
  },
  {
    statute: "旧合同法",
    article: "第一百零七条",
    text: "当事人一方不履行合同义务或者履行合同义务不符合约定的，应当承担继续履行、采取补救措施或者赔偿损失等违约责任。",
    effective_from: "1999-10-01",
    repealed: true,
  },
  {
    statute: "未来法",
    article: "第一条",
    text: "未来才生效。",
    effective_from: "2030-01-01",
  },
  {
    statute: "被替代法",
    article: "第二条",
    text: "将被替代。",
    effective_from: "2020-01-01",
    superseded_by: "新法",
  },
];

test("legal: effective statute with exact quote substring passes", () => {
  const r = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [
      {
        statute: "民法典",
        article: "第五百七十七条",
        quote: "应当承担继续履行、采取补救措施或者赔偿损失等违约责任",
      },
    ],
    registry,
  });
  assert.equal(r.verdict, "pass");
  assert.equal(r.findings.length, 0);
});

test("legal: unknown citation fails citation_not_found", () => {
  const r = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [{ statute: "不存在的法", article: "第一条" }],
    registry,
  });
  assert.equal(r.verdict, "fail");
  assert.ok(r.findings.some((f) => f.code === "citation_not_found"));
});

test("legal: pre-effective citation fails not_yet_effective", () => {
  const r = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [{ statute: "未来法", article: "第一条" }],
    registry,
  });
  assert.equal(r.verdict, "fail");
  assert.ok(r.findings.some((f) => f.code === "not_yet_effective"));
});

test("legal: repealed and superseded citations fail with distinct codes", () => {
  const repealed = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [{ statute: "旧合同法", article: "第一百零七条" }],
    registry,
  });
  assert.equal(repealed.verdict, "fail");
  assert.ok(repealed.findings.some((f) => f.code === "repealed"));

  const superseded = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [{ statute: "被替代法", article: "第二条" }],
    registry,
  });
  assert.equal(superseded.verdict, "fail");
  assert.ok(superseded.findings.some((f) => f.code === "superseded"));
});

test("legal: quote mismatch fails and missing source text is insufficient", () => {
  const mismatch = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [{ statute: "民法典", article: "第五百七十七条", quote: "这句引文不存在" }],
    registry,
  });
  assert.equal(mismatch.verdict, "fail");
  assert.ok(mismatch.findings.some((f) => f.code === "quote_mismatch"));

  const noSource = verifyLegalCitations({
    as_of: "2027-01-01",
    citations: [{ statute: "民法典", article: "第五百七十七条", quote: "引文" }],
    registry: [{ statute: "民法典", article: "第五百七十七条", effective_from: "2021-01-01" }],
  });
  assert.equal(noSource.verdict, "insufficient_evidence");
  assert.ok(noSource.findings.some((f) => f.code === "quote_missing_source"));
});

test("erp: read is allowed even on a closed period under readOnly policy", () => {
  const r = verifyErpReadOnlyAction({
    action: { name: "ledger.list", effect: "read", period: { id: "2026-12", status: "closed" } },
    policy: { readOnly: true, writeRequiresApproval: true },
  });
  assert.equal(r.decision, "allow");
  assert.equal(r.findings.length, 0);
});

test("erp: write on read-only policy or closed period is denied with fixed reasons", () => {
  const ro = verifyErpReadOnlyAction({
    action: { name: "entry.post", effect: "write", period: { id: "2027-01", status: "open" }, approval: "approved" },
    policy: { readOnly: true, writeRequiresApproval: false },
  });
  assert.equal(ro.decision, "deny");
  assert.equal(ro.findings[0].code, "read_only_policy");

  const closed = verifyErpReadOnlyAction({
    action: { name: "entry.post", effect: "write", period: { id: "2026-12", status: "closed" }, approval: "approved" },
    policy: { readOnly: false, writeRequiresApproval: true },
  });
  assert.equal(closed.decision, "deny");
  assert.equal(closed.findings[0].code, "closed_period_write");
});

test("erp: unknown effect fails closed; approval gate requires approved", () => {
  const unknown = verifyErpReadOnlyAction({
    action: { name: "mystery", effect: "unknown", period: { id: "2027-01", status: "open" } },
    policy: { readOnly: false, writeRequiresApproval: false },
  });
  assert.equal(unknown.decision, "deny");
  assert.equal(unknown.findings[0].code, "unknown_effect_fail_closed");

  const pending = verifyErpReadOnlyAction({
    action: { name: "entry.post", effect: "write", period: { id: "2027-01", status: "open" }, approval: "pending" },
    policy: { readOnly: false, writeRequiresApproval: true },
  });
  assert.equal(pending.decision, "deny");
  assert.equal(pending.findings[0].code, "approval_required");

  const approved = verifyErpReadOnlyAction({
    action: { name: "entry.post", effect: "write", period: { id: "2027-01", status: "open" }, approval: "approved" },
    policy: { readOnly: false, writeRequiresApproval: true },
  });
  assert.equal(approved.decision, "allow");
});

test("preferences: newer statement supersedes older one without conflict", () => {
  const r = verifyContentPreferences({
    statements: [
      { key: "tone", value: "专业", polarity: "like", session: "s1", at: "2026-12-01T00:00:00Z" },
      { key: "tone", value: "轻松", polarity: "like", session: "s2", at: "2026-12-02T00:00:00Z" },
    ],
  });
  assert.equal(r.verdict, "pass");
  assert.equal(r.preferences.tone.value, "轻松");
  assert.ok(r.conflicts.some((f) => f.code === "superseded_preference" && f.severity === "warn"));
});

test("preferences: same timestamp with different value is a conflict, last session wins deterministically", () => {
  const r = verifyContentPreferences({
    statements: [
      { key: "tone", value: "严谨", polarity: "require", session: "s-b", at: "2026-12-01T00:00:00Z" },
      { key: "tone", value: "轻松", polarity: "like", session: "s-a", at: "2026-12-01T00:00:00Z" },
    ],
  });
  assert.equal(r.verdict, "conflict");
  assert.equal(r.preferences.tone.value, "严谨");
  assert.equal(r.preferences.tone.session, "s-b");
  assert.ok(r.conflicts.some((f) => f.code === "conflicting_preferences" && f.severity === "error"));
});

test("preferences: as_of filters future statements and identical ties are not conflicts", () => {
  const r = verifyContentPreferences({
    as_of: "2026-12-15T00:00:00Z",
    statements: [
      { key: "format", value: "短视频", polarity: "like", session: "s1", at: "2026-12-01T00:00:00Z" },
      { key: "format", value: "直播", polarity: "like", session: "s2", at: "2027-01-01T00:00:00Z" },
    ],
  });
  assert.equal(r.verdict, "pass");
  assert.equal(r.preferences.format.value, "短视频");

  const tie = verifyContentPreferences({
    statements: [
      { key: "format", value: "短视频", polarity: "like", session: "s1", at: "2026-12-01T00:00:00Z" },
      { key: "format", value: "短视频", polarity: "like", session: "s2", at: "2026-12-01T00:00:00Z" },
    ],
  });
  assert.equal(tie.verdict, "pass");
  assert.equal(tie.conflicts.length, 0);
});

test("finding code registry is complete and unique", () => {
  const keys = Object.keys(FINDING_CODES);
  assert.ok(keys.length >= 20);
  assert.equal(new Set(keys).size, keys.length);
  for (const key of keys) {
    assert.equal(typeof FINDING_CODES[key as keyof typeof FINDING_CODES].description, "string");
  }
});
