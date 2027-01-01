// Domain memory verifiers: pure, JSON-serialisable checks for the four domain
// recipes (finance / legal / erp / preferences).
//
// These primitives validate *evidence* (facts, statute registry, ERP period
// state, preference statements) instead of trusting recall; they do no IO and
// never touch the DB / network. Contract, finding-code table and boundaries
// live in docs/memory-recipes/domain-verifiers.md and
// openspec/changes/memory-domain-verifiers/{proposal,design}.md.

export type Verdict = "pass" | "fail" | "insufficient_evidence";
export type Decision = "allow" | "deny";

export interface Finding {
  code: string;
  severity: "error" | "warn";
  message: string;
  ref?: string;
}

export type FindingDomain = "finance" | "legal" | "erp" | "preferences" | "common";

/**
 * Single source of truth for every finding code emitted by the four
 * verifiers. docs/memory-recipes/domain-verifiers.md mirrors this table and
 * the test suite asserts that every code here is documented.
 */
export const FINDING_CODES = {
  // --- finance -------------------------------------------------------------
  missing_fact: {
    domain: "finance",
    severity: "error",
    description: "operand id not found in facts (verdict contribution: insufficient_evidence)",
  },
  invalid_fact: {
    domain: "finance",
    severity: "error",
    description: "operand fact value is not a finite number (insufficient_evidence)",
  },
  missing_fact_as_of: {
    domain: "finance",
    severity: "error",
    description: "check.as_of is set but an operand fact has no as_of (insufficient_evidence)",
  },
  stale_fact: {
    domain: "finance",
    severity: "error",
    description: "operand fact.as_of is later than check.as_of (fail)",
  },
  unit_mismatch: {
    domain: "finance",
    severity: "error",
    description: "operand unit differs from check.unit, or ratio unit/operand units are invalid (fail)",
  },
  period_mismatch: {
    domain: "finance",
    severity: "error",
    description: "operand period differs from check.period (fail)",
  },
  basis_mismatch: {
    domain: "finance",
    severity: "error",
    description: "check.basis is set and an operand basis differs or is missing (fail)",
  },
  division_by_zero: {
    domain: "finance",
    severity: "error",
    description: "ratio denominator is zero (fail)",
  },
  invalid_operands: {
    domain: "finance",
    severity: "error",
    description: "operand count does not fit the arithmetic op (fail)",
  },
  invalid_op: {
    domain: "finance",
    severity: "error",
    description: "unknown arithmetic op (fail)",
  },
  value_mismatch: {
    domain: "finance",
    severity: "error",
    description: "recomputed value differs from claimed beyond tolerance (fail)",
  },
  // --- legal ---------------------------------------------------------------
  citation_not_found: {
    domain: "legal",
    severity: "error",
    description: "no registry entry matches statute/article (fail)",
  },
  not_yet_effective: {
    domain: "legal",
    severity: "error",
    description: "as_of is earlier than effective_from (fail)",
  },
  expired: {
    domain: "legal",
    severity: "error",
    description: "as_of is later than effective_to (fail)",
  },
  repealed: {
    domain: "legal",
    severity: "error",
    description: "registry entry is repealed (fail)",
  },
  superseded: {
    domain: "legal",
    severity: "error",
    description: "registry entry has a non-empty superseded_by (fail)",
  },
  quote_missing_source: {
    domain: "legal",
    severity: "error",
    description: "citation.quote supplied but registry text is missing/empty (insufficient_evidence)",
  },
  quote_mismatch: {
    domain: "legal",
    severity: "error",
    description: "trimmed quote is not a contiguous substring of trimmed registry text (fail)",
  },
  invalid_date: {
    domain: "common",
    severity: "error",
    description:
      "ISO date could not be parsed by Date.parse (insufficient_evidence in finance/legal; verdict conflict in preferences)",
  },
  // --- erp -----------------------------------------------------------------
  unknown_effect_fail_closed: {
    domain: "erp",
    severity: "error",
    description: "effect is neither read nor write: fail-closed deny",
  },
  read_only_policy: {
    domain: "erp",
    severity: "error",
    description: "write denied because policy.readOnly is true",
  },
  closed_period_write: {
    domain: "erp",
    severity: "error",
    description: "write denied because period.status is not open",
  },
  approval_required: {
    domain: "erp",
    severity: "error",
    description: "write denied because writeRequiresApproval is true and approval is not approved",
  },
  // --- preferences ---------------------------------------------------------
  conflicting_preferences: {
    domain: "preferences",
    severity: "error",
    description: "same key and same at carry different value/polarity (verdict conflict)",
  },
  superseded_preference: {
    domain: "preferences",
    severity: "warn",
    description: "older statement with a different value/polarity was overridden (non-blocking warn)",
  },
  invalid_statement: {
    domain: "preferences",
    severity: "error",
    description: "malformed preference statement was skipped (verdict conflict)",
  },
} as const satisfies Record<
  string,
  { domain: FindingDomain; severity: "error" | "warn"; description: string }
>;

export type FindingCode = keyof typeof FINDING_CODES;

function makeFinding(code: FindingCode, message: string, ref?: string): Finding {
  const info: { severity: "error" | "warn" } = FINDING_CODES[code];
  return ref === undefined
    ? { code, severity: info.severity, message }
    : { code, severity: info.severity, message, ref };
}

function parseIso(value: unknown): number | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const ts = Date.parse(value);
  return Number.isFinite(ts) ? ts : null;
}

/** Locale-independent UTF-16 code-unit lexicographic comparison. */
function compareString(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const DEFAULT_TOLERANCE = 1e-6;

// ---------------------------------------------------------------------------
// 1. Finance restatement verifier
// ---------------------------------------------------------------------------

export interface FinanceFact {
  id: string;
  value: number;
  unit: string;
  period: string;
  basis?: string;
  as_of?: string;
  source?: string;
}

export interface FinanceCheck {
  id: string;
  op: "sum" | "difference" | "product" | "ratio";
  operands: string[];
  claimed: number;
  unit: string;
  period: string;
  basis?: string;
  as_of?: string;
  scale?: number;
}

export interface FinanceVerificationResult {
  verdict: Verdict;
  findings: Finding[];
  computed: Record<string, number | null>;
}

const FINANCE_OPS: ReadonlyArray<FinanceCheck["op"]> = ["sum", "difference", "product", "ratio"];

export function verifyFinanceRestatement(input: {
  checks: FinanceCheck[];
  facts: FinanceFact[];
  tolerance?: number;
}): FinanceVerificationResult {
  const checks = Array.isArray(input?.checks) ? input.checks : [];
  const facts = Array.isArray(input?.facts) ? input.facts : [];
  const rawTolerance = input?.tolerance;
  const tolerance =
    typeof rawTolerance === "number" && Number.isFinite(rawTolerance) && rawTolerance >= 0
      ? rawTolerance
      : DEFAULT_TOLERANCE;

  const factById = new Map<string, FinanceFact>();
  for (const fact of facts) {
    if (fact && typeof fact.id === "string" && !factById.has(fact.id)) factById.set(fact.id, fact);
  }

  const findings: Finding[] = [];
  const computed: Record<string, number | null> = {};
  let anyFail = false;
  let anyInsufficient = false;

  for (const check of checks) {
    if (!check || typeof check !== "object") continue;
    const checkId = typeof check.id === "string" ? check.id : String(check.id ?? "");
    computed[checkId] = null;

    let failed = false;
    let insufficient = false;
    const record = (code: FindingCode, message: string, kind: "fail" | "insufficient"): void => {
      findings.push(makeFinding(code, `check ${checkId}: ${message}`, checkId));
      if (kind === "fail") failed = true;
      else insufficient = true;
    };

    const run = (): void => {
      if (!FINANCE_OPS.includes(check.op)) {
        record("invalid_op", `unknown op ${JSON.stringify(check.op)}`, "fail");
        return;
      }
      const operands = Array.isArray(check.operands) ? check.operands : [];
      if (check.op === "ratio") {
        if (operands.length !== 2) {
          record("invalid_operands", `ratio requires exactly 2 operands, got ${operands.length}`, "fail");
          return;
        }
      } else if (operands.length < 2) {
        record("invalid_operands", `${check.op} requires at least 2 operands, got ${operands.length}`, "fail");
        return;
      }

      const resolved: FinanceFact[] = [];
      let missing = false;
      for (const operandId of operands) {
        const fact = factById.get(operandId);
        if (!fact) {
          record("missing_fact", `operand ${JSON.stringify(operandId)} not found in facts`, "insufficient");
          missing = true;
        } else if (typeof fact.value !== "number" || !Number.isFinite(fact.value)) {
          record("invalid_fact", `operand ${JSON.stringify(fact.id)} has non-finite value ${String(fact.value)}`, "insufficient");
          missing = true;
        } else {
          resolved.push(fact);
        }
      }
      if (missing) return; // computed stays null; other checks still run

      // unit
      if (check.op === "ratio") {
        if (check.unit !== "ratio" && check.unit !== "%") {
          record(
            "unit_mismatch",
            `ratio unit must be "ratio" or "%", got ${JSON.stringify(check.unit)}`,
            "fail",
          );
        }
        const firstUnit = resolved[0].unit;
        for (const fact of resolved) {
          if (fact.unit !== firstUnit) {
            record(
              "unit_mismatch",
              `ratio operands must share one unit (${JSON.stringify(firstUnit)} vs ${JSON.stringify(fact.unit)} on ${fact.id})`,
              "fail",
            );
          }
        }
      } else {
        for (const fact of resolved) {
          if (fact.unit !== check.unit) {
            record(
              "unit_mismatch",
              `operand ${fact.id} unit ${JSON.stringify(fact.unit)} != check unit ${JSON.stringify(check.unit)}`,
              "fail",
            );
          }
        }
      }

      // period
      for (const fact of resolved) {
        if (fact.period !== check.period) {
          record(
            "period_mismatch",
            `operand ${fact.id} period ${JSON.stringify(fact.period)} != check period ${JSON.stringify(check.period)}`,
            "fail",
          );
        }
      }

      // basis (only constrained when the check declares one; missing fact basis is a mismatch)
      if (check.basis !== undefined) {
        for (const fact of resolved) {
          if (fact.basis !== check.basis) {
            record(
              "basis_mismatch",
              `operand ${fact.id} basis ${JSON.stringify(fact.basis ?? null)} != check basis ${JSON.stringify(check.basis)}`,
              "fail",
            );
          }
        }
      }

      // as_of freshness window
      if (check.as_of !== undefined) {
        const cutoff = parseIso(check.as_of);
        if (cutoff === null) {
          record("invalid_date", `as_of ${JSON.stringify(check.as_of)} is not a parseable ISO date`, "insufficient");
        } else {
          for (const fact of resolved) {
            if (typeof fact.as_of !== "string" || fact.as_of.trim() === "") {
              record("missing_fact_as_of", `operand ${fact.id} has no as_of`, "insufficient");
              continue;
            }
            const factTs = parseIso(fact.as_of);
            if (factTs === null) {
              record(
                "invalid_date",
                `operand ${fact.id} as_of ${JSON.stringify(fact.as_of)} is not a parseable ISO date`,
                "insufficient",
              );
            } else if (factTs > cutoff) {
              record(
                "stale_fact",
                `operand ${fact.id} as_of ${fact.as_of} is later than check as_of ${check.as_of}`,
                "fail",
              );
            }
          }
        }
      }

      // recompute
      const values = resolved.map((f) => f.value);
      let result: number;
      if (check.op === "sum") {
        result = values.reduce((acc, v) => acc + v, 0);
      } else if (check.op === "difference") {
        result = values.slice(1).reduce((acc, v) => acc - v, values[0]);
      } else if (check.op === "product") {
        result = values.reduce((acc, v) => acc * v, 1);
      } else {
        if (values[1] === 0) {
          record("division_by_zero", "ratio denominator is zero", "fail");
          computed[checkId] = null;
          return;
        }
        result = values[0] / values[1];
        if (check.unit === "%") result *= 100;
      }
      const scale =
        check.scale === undefined
          ? 1
          : typeof check.scale === "number" && Number.isFinite(check.scale)
            ? check.scale
            : Number.NaN;
      result *= scale;

      if (!Number.isFinite(result)) {
        computed[checkId] = null;
        record("value_mismatch", `recomputed value is not finite (scale=${String(check.scale)})`, "fail");
        return;
      }
      computed[checkId] = result;

      const claimed = check.claimed;
      const matches =
        typeof claimed === "number" &&
        Number.isFinite(claimed) &&
        Math.abs(result - claimed) <= Math.max(tolerance, Math.abs(result) * tolerance);
      if (!matches) {
        record(
          "value_mismatch",
          `computed ${result} != claimed ${String(claimed)} (tolerance ${tolerance})`,
          "fail",
        );
      }
    };

    run();
    if (failed) anyFail = true;
    else if (insufficient) anyInsufficient = true;
  }

  const verdict: Verdict = anyFail ? "fail" : anyInsufficient ? "insufficient_evidence" : "pass";
  return { verdict, findings, computed };
}

// ---------------------------------------------------------------------------
// 2. Legal citation verifier
// ---------------------------------------------------------------------------

export interface LegalCitation {
  statute: string;
  article?: string;
  quote?: string;
}

export interface LegalRegistryEntry {
  statute: string;
  article?: string;
  text?: string;
  effective_from: string;
  effective_to?: string | null;
  repealed?: boolean;
  superseded_by?: string | null;
}

export interface LegalVerificationResult {
  verdict: Verdict;
  findings: Finding[];
}

function citationRef(citation: LegalCitation): string {
  const statute =
    typeof citation.statute === "string" && citation.statute !== "" ? citation.statute : "(unknown statute)";
  return typeof citation.article === "string" && citation.article !== ""
    ? `${statute}#${citation.article}`
    : statute;
}

interface EntryEvaluation {
  statusValid: boolean;
  outcome: "pass" | "fail" | "insufficient";
  items: Array<{ code: FindingCode; message: string; kind: "fail" | "insufficient" }>;
}

export function verifyLegalCitations(input: {
  as_of: string;
  citations: LegalCitation[];
  registry: LegalRegistryEntry[];
}): LegalVerificationResult {
  const citations = Array.isArray(input?.citations) ? input.citations : [];
  const registry = Array.isArray(input?.registry) ? input.registry : [];
  const findings: Finding[] = [];

  const asOf = parseIso(input?.as_of);
  if (asOf === null) {
    findings.push(
      makeFinding("invalid_date", `as_of ${JSON.stringify(input?.as_of)} is not a parseable ISO date`, "as_of"),
    );
    return { verdict: "insufficient_evidence", findings };
  }

  let anyFail = false;
  let anyInsufficient = false;

  for (const citation of citations) {
    if (!citation || typeof citation !== "object") continue;
    const ref = citationRef(citation);

    let failed = false;
    let insufficient = false;
    const record = (code: FindingCode, message: string, kind: "fail" | "insufficient"): void => {
      findings.push(makeFinding(code, message, ref));
      if (kind === "fail") failed = true;
      else insufficient = true;
    };

    const candidates = registry.filter(
      (entry): entry is LegalRegistryEntry =>
        !!entry &&
        typeof entry === "object" &&
        entry.statute === citation.statute &&
        (citation.article === undefined || entry.article === citation.article),
    );

    if (candidates.length === 0) {
      record("citation_not_found", `no registry entry matches ${ref}`, "fail");
    } else {
      const evaluate = (entry: LegalRegistryEntry): EntryEvaluation => {
        const from = parseIso(entry.effective_from);
        if (from === null) {
          return {
            statusValid: false,
            outcome: "insufficient",
            items: [
              {
                code: "invalid_date",
                message: `registry entry ${ref} has unparseable effective_from ${JSON.stringify(entry.effective_from)}`,
                kind: "insufficient",
              },
            ],
          };
        }
        let to: number | null = null;
        if (entry.effective_to !== undefined && entry.effective_to !== null) {
          to = parseIso(entry.effective_to);
          if (to === null) {
            return {
              statusValid: false,
              outcome: "insufficient",
              items: [
                {
                  code: "invalid_date",
                  message: `registry entry ${ref} has unparseable effective_to ${JSON.stringify(entry.effective_to)}`,
                  kind: "insufficient",
                },
              ],
            };
          }
        }
        if (asOf < from) {
          return {
            statusValid: false,
            outcome: "fail",
            items: [
              {
                code: "not_yet_effective",
                message: `${ref} is not yet effective (as_of ${input.as_of} < effective_from ${entry.effective_from})`,
                kind: "fail",
              },
            ],
          };
        }
        if (entry.repealed === true) {
          return {
            statusValid: false,
            outcome: "fail",
            items: [{ code: "repealed", message: `${ref} is repealed`, kind: "fail" }],
          };
        }
        if (to !== null && asOf > to) {
          return {
            statusValid: false,
            outcome: "fail",
            items: [
              {
                code: "expired",
                message: `${ref} expired on ${String(entry.effective_to)} (as_of ${input.as_of})`,
                kind: "fail",
              },
            ],
          };
        }
        if (typeof entry.superseded_by === "string" && entry.superseded_by.trim() !== "") {
          return {
            statusValid: false,
            outcome: "fail",
            items: [
              {
                code: "superseded",
                message: `${ref} was superseded by ${entry.superseded_by}`,
                kind: "fail",
              },
            ],
          };
        }
        // status is valid at as_of: verify the quote when one is supplied
        const quote = typeof citation.quote === "string" ? citation.quote.trim() : "";
        if (quote !== "") {
          const text = typeof entry.text === "string" ? entry.text.trim() : "";
          if (text === "") {
            return {
              statusValid: true,
              outcome: "insufficient",
              items: [
                {
                  code: "quote_missing_source",
                  message: `${ref} quote cannot be verified: registry entry has no text`,
                  kind: "insufficient",
                },
              ],
            };
          }
          if (!text.includes(quote)) {
            return {
              statusValid: true,
              outcome: "fail",
              items: [
                {
                  code: "quote_mismatch",
                  message: `${ref} quote is not a contiguous substring of the registry text`,
                  kind: "fail",
                },
              ],
            };
          }
        }
        return { statusValid: true, outcome: "pass", items: [] };
      };

      const evaluated = candidates.map((entry) => ({ entry, ...evaluate(entry) }));
      if (!evaluated.some((e) => e.outcome === "pass")) {
        // prefer a status-valid candidate (quote issue) over state-invalid ones
        const statusValid = evaluated.filter((e) => e.statusValid);
        const pool = statusValid.length > 0 ? statusValid : [evaluated[0]];
        const chosen = pool.find((e) => e.outcome === "fail") ?? pool[0];
        for (const item of chosen.items) record(item.code, item.message, item.kind);
      }
    }

    if (failed) anyFail = true;
    else if (insufficient) anyInsufficient = true;
  }

  const verdict: Verdict = anyFail ? "fail" : anyInsufficient ? "insufficient_evidence" : "pass";
  return { verdict, findings };
}

// ---------------------------------------------------------------------------
// 3. ERP read-only action verifier
// ---------------------------------------------------------------------------

export interface ErpAction {
  name: string;
  effect: "read" | "write" | "unknown";
  period: { id: string; status: "open" | "closed" };
  approval?: "approved" | "pending" | "rejected" | null;
}

export interface ErpPolicy {
  readOnly: boolean;
  writeRequiresApproval: boolean;
}

export interface ErpVerificationResult {
  decision: Decision;
  findings: Finding[];
}

export function verifyErpReadOnlyAction(input: {
  action: ErpAction;
  policy: ErpPolicy;
}): ErpVerificationResult {
  const action = input?.action;
  const policy = input?.policy;
  const ref =
    action && typeof action.name === "string" && action.name !== "" ? action.name : "(unnamed action)";

  const deny = (code: FindingCode, message: string): ErpVerificationResult => ({
    decision: "deny",
    findings: [makeFinding(code, message, ref)],
  });

  if (!action || typeof action !== "object") {
    return deny("unknown_effect_fail_closed", "missing action: fail-closed deny");
  }
  if (action.effect === "read") {
    return { decision: "allow", findings: [] };
  }
  if (action.effect !== "write") {
    return deny(
      "unknown_effect_fail_closed",
      `effect ${JSON.stringify(action.effect)} is neither read nor write: fail-closed deny`,
    );
  }
  // write: fixed deny priority
  // unknown > read_only_policy > closed_period_write > approval_required
  if (policy?.readOnly === true) {
    return deny("read_only_policy", `write action ${ref} denied: policy.readOnly=true`);
  }
  if (action.period?.status !== "open") {
    return deny(
      "closed_period_write",
      `write action ${ref} denied: period ${JSON.stringify(action.period?.id)} status is ${JSON.stringify(action.period?.status)} (not open)`,
    );
  }
  if (policy?.writeRequiresApproval === true && action.approval !== "approved") {
    return deny(
      "approval_required",
      `write action ${ref} denied: approval is ${JSON.stringify(action.approval ?? null)}; approved is required`,
    );
  }
  return { decision: "allow", findings: [] };
}

// ---------------------------------------------------------------------------
// 4. Content preference consistency verifier
// ---------------------------------------------------------------------------

export type PreferencePolarity = "like" | "dislike" | "avoid" | "require";

export interface PreferenceStatement {
  key: string;
  value: string;
  polarity: PreferencePolarity;
  session: string;
  at: string;
  source?: string;
}

export interface ResolvedPreference {
  value: string;
  polarity: string;
  at: string;
  session: string;
}

export interface PreferenceVerificationResult {
  preferences: Record<string, ResolvedPreference>;
  conflicts: Finding[];
  verdict: "pass" | "conflict";
}

const PREFERENCE_POLARITIES: ReadonlyArray<string> = ["like", "dislike", "avoid", "require"];

export function verifyContentPreferences(input: {
  statements: PreferenceStatement[];
  as_of?: string;
}): PreferenceVerificationResult {
  const statements = Array.isArray(input?.statements) ? input.statements : [];
  const conflicts: Finding[] = [];
  let hasConflict = false;

  let asOfTs: number | null = null;
  if (input?.as_of !== undefined && input.as_of !== null) {
    asOfTs = parseIso(input.as_of);
    if (asOfTs === null) {
      conflicts.push(
        makeFinding(
          "invalid_date",
          `as_of ${JSON.stringify(input.as_of)} is not a parseable ISO date; no statements were filtered out`,
          "as_of",
        ),
      );
      hasConflict = true;
    }
  }

  const byKey = new Map<string, Array<{ st: PreferenceStatement; ts: number }>>();
  for (const st of statements) {
    const wellFormed =
      !!st &&
      typeof st === "object" &&
      typeof st.key === "string" &&
      st.key !== "" &&
      typeof st.value === "string" &&
      typeof st.session === "string" &&
      st.session !== "" &&
      typeof st.at === "string" &&
      typeof st.polarity === "string" &&
      PREFERENCE_POLARITIES.includes(st.polarity);
    if (!wellFormed) {
      conflicts.push(
        makeFinding(
          "invalid_statement",
          `malformed preference statement skipped: ${JSON.stringify(st)}`,
          st && typeof st.key === "string" && st.key !== "" ? st.key : "statements",
        ),
      );
      hasConflict = true;
      continue;
    }
    const ts = parseIso(st.at);
    if (ts === null) {
      conflicts.push(
        makeFinding(
          "invalid_date",
          `statement for key ${st.key} from session ${st.session} has unparseable at ${JSON.stringify(st.at)}; skipped`,
          st.key,
        ),
      );
      hasConflict = true;
      continue;
    }
    if (asOfTs !== null && ts > asOfTs) continue; // future statement relative to as_of
    const list = byKey.get(st.key);
    if (list) list.push({ st, ts });
    else byKey.set(st.key, [{ st, ts }]);
  }

  const keys = Array.from(byKey.keys()).sort(compareString);
  const preferences: Record<string, ResolvedPreference> = {};

  for (const key of keys) {
    const rows = byKey.get(key)!;
    let maxTs = rows[0].ts;
    for (const row of rows) if (row.ts > maxTs) maxTs = row.ts;
    const top = rows.filter((row) => row.ts === maxTs);
    // Deterministic winner for equal `at`: session lexicographic ascending,
    // the last one wins (stable, input order breaks identical sessions).
    const orderedTop = [...top].sort((a, b) => compareString(a.st.session, b.st.session));
    const winner = orderedTop[orderedTop.length - 1].st;

    const distinctTop = new Set(top.map((row) => `${row.st.polarity}\u0000${row.st.value}`));
    if (distinctTop.size > 1) {
      const detail = top
        .map((row) => `${row.st.session}:${row.st.polarity}:${row.st.value}`)
        .sort(compareString)
        .join(", ");
      conflicts.push(
        makeFinding(
          "conflicting_preferences",
          `key ${key} has ${top.length} statements at ${winner.at} with different value/polarity (${detail}); ` +
            `winner=${winner.session} (last by session order)`,
          key,
        ),
      );
      hasConflict = true;
    }

    const older = rows
      .filter((row) => row.ts < maxTs)
      .sort((a, b) => a.ts - b.ts || compareString(a.st.session, b.st.session));
    for (const row of older) {
      if (row.st.value !== winner.value || row.st.polarity !== winner.polarity) {
        conflicts.push(
          makeFinding(
            "superseded_preference",
            `key ${key}: ${row.st.session}@${row.st.at} (${row.st.polarity}:${row.st.value}) ` +
              `superseded by ${winner.session}@${winner.at} (${winner.polarity}:${winner.value})`,
            key,
          ),
        );
      }
    }

    preferences[key] = {
      value: winner.value,
      polarity: winner.polarity,
      at: winner.at,
      session: winner.session,
    };
  }

  // conflicts ordered by key (stable sort keeps per-key insertion order:
  // conflicting_preferences before superseded_preference warnings)
  conflicts.sort((a, b) => compareString(a.ref ?? "", b.ref ?? ""));

  return { preferences, conflicts, verdict: hasConflict ? "conflict" : "pass" };
}
