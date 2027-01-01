// Domain write gate: the bridge from the deterministic verifiers in
// domain-verify.ts to the online page write paths (HTTP /pages/write and MCP
// memory_write_page). It is opt-in per write: callers pass
// `verification: { domain, input, mode? }`.
//
//   enforce (default) — pass/allow writes the page with a verification record;
//                       fail/conflict/deny is rejected with 422 (HTTP) / an
//                       error ToolResult (MCP) and nothing is written.
//   record            — a failing verdict is still stored, together with the
//                       verification record, so draft/audit workflows can keep
//                       the page while making the failure visible.
//
// Malformed requests or unknown domains are rejected in both modes: a caller
// that asked for verification must never get a silent pass. The verifiers
// remain pure; this module only dispatches and shapes the record.

import {
  verifyFinanceRestatement,
  verifyLegalCitations,
  verifyErpReadOnlyAction,
  verifyContentPreferences,
  type Finding,
} from "./domain-verify.js";

export const DOMAIN_WRITE_GATE_SCHEMA = "domain-verification-gate/1" as const;
export const DOMAIN_WRITE_GATE_DOMAINS = ["finance", "legal", "erp", "preferences"] as const;
export const DOMAIN_WRITE_GATE_MODES = ["enforce", "record"] as const;

export type DomainWriteGateDomain = (typeof DOMAIN_WRITE_GATE_DOMAINS)[number];
export type DomainWriteGateMode = (typeof DOMAIN_WRITE_GATE_MODES)[number];

export interface DomainWriteGateRecord {
  schema: typeof DOMAIN_WRITE_GATE_SCHEMA;
  domain: DomainWriteGateDomain;
  mode: DomainWriteGateMode;
  passed: boolean;
  verdict?: "pass" | "fail" | "insufficient_evidence" | "conflict";
  decision?: "allow" | "deny";
  findings: Finding[];
  checked_at: string;
}

export type DomainWriteGateErrorCode =
  | "invalid_verification"
  | "unknown_verification_domain"
  | "invalid_verification_mode"
  | "domain_verification_error"
  | "domain_verification_failed";

export type DomainWriteGateResult =
  | { ok: true; record: DomainWriteGateRecord }
  | {
      ok: false;
      error: {
        code: DomainWriteGateErrorCode;
        message: string;
        record?: DomainWriteGateRecord;
      };
    };

function gateError(
  code: DomainWriteGateErrorCode,
  message: string,
  record?: DomainWriteGateRecord,
): DomainWriteGateResult {
  return { ok: false, error: { code, message, ...(record ? { record } : {}) } };
}

/**
 * Evaluate one `verification` request from an online write. Pure and
 * deterministic for a fixed input/clock; never throws on malformed input.
 */
export function evaluateDomainWriteGate(
  raw: unknown,
  opts: { now?: string } = {},
): DomainWriteGateResult {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return gateError("invalid_verification", "verification must be an object with domain and input");
  }
  const req = raw as Record<string, unknown>;
  const domain = req.domain;
  if (typeof domain !== "string" || !(DOMAIN_WRITE_GATE_DOMAINS as readonly string[]).includes(domain)) {
    return gateError(
      "unknown_verification_domain",
      `verification.domain must be one of ${DOMAIN_WRITE_GATE_DOMAINS.join(", ")}`,
    );
  }
  const modeRaw = req.mode === undefined ? "enforce" : req.mode;
  if (modeRaw !== "enforce" && modeRaw !== "record") {
    return gateError("invalid_verification_mode", 'verification.mode must be "enforce" or "record"');
  }
  const input = req.input;
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return gateError("invalid_verification", "verification.input must be an object");
  }
  const gateDomain = domain as DomainWriteGateDomain;
  const mode = modeRaw as DomainWriteGateMode;
  const checkedAt = opts.now ?? new Date().toISOString();

  let passed = false;
  let verdict: DomainWriteGateRecord["verdict"];
  let decision: DomainWriteGateRecord["decision"];
  let findings: Finding[];
  try {
    if (gateDomain === "finance") {
      const r = verifyFinanceRestatement(input as Parameters<typeof verifyFinanceRestatement>[0]);
      passed = r.verdict === "pass";
      verdict = r.verdict;
      findings = r.findings;
    } else if (gateDomain === "legal") {
      const r = verifyLegalCitations(input as Parameters<typeof verifyLegalCitations>[0]);
      passed = r.verdict === "pass";
      verdict = r.verdict;
      findings = r.findings;
    } else if (gateDomain === "erp") {
      const r = verifyErpReadOnlyAction(input as Parameters<typeof verifyErpReadOnlyAction>[0]);
      passed = r.decision === "allow";
      decision = r.decision;
      findings = r.findings;
    } else {
      const r = verifyContentPreferences(input as Parameters<typeof verifyContentPreferences>[0]);
      passed = r.verdict === "pass";
      verdict = r.verdict;
      findings = r.conflicts;
    }
  } catch (e) {
    return gateError(
      "domain_verification_error",
      `domain verifier threw: ${String((e as Error)?.message ?? e).slice(0, 200)}`,
    );
  }

  const record: DomainWriteGateRecord = {
    schema: DOMAIN_WRITE_GATE_SCHEMA,
    domain: gateDomain,
    mode,
    passed,
    ...(verdict !== undefined ? { verdict } : {}),
    ...(decision !== undefined ? { decision } : {}),
    findings,
    checked_at: checkedAt,
  };
  if (!passed && mode === "enforce") {
    const codes = findings.map((f) => f.code).slice(0, 8).join(", ");
    return gateError(
      "domain_verification_failed",
      `${gateDomain} verification did not pass (${verdict ?? decision})${codes ? `: ${codes}` : ""}`,
      record,
    );
  }
  return { ok: true, record };
}

/** HTTP status for a gate error: failed verification is 422, malformed input is 400. */
export function domainWriteGateHttpStatus(code: DomainWriteGateErrorCode): 400 | 422 | 500 {
  if (code === "domain_verification_failed") return 422;
  if (code === "domain_verification_error") return 500;
  return 400;
}
