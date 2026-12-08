// ── Memory policy: the process axis, resolved and reported honestly ──────────
//
// What this module owns and what it deliberately does not:
//
//   owns   — the `process` axis (distill / promote_after / cold_after_days) and
//            the three-column resolution an operator needs (declared,
//            inherited-from, effective) plus an `executed` flag per sub-key.
//   not    — `store` / `read` / `write`. Storage is resolved from identity, read
//            scope and budget are the platform's injection ladder, and write
//            authority is prompt discipline. Implementing them here would create
//            a second source for the same vocabulary.
//
// Why `executed` exists: a sub-key can be declared, resolve to a value, and have
// no consumer in the running version. `cold_after_days` is exactly that today.
// Reporting it as "in force" would make the declaration decoration, which is the
// failure mode this whole change is about (a declared memory scope that no host
// ever honoured).
//
// Parity discipline: the resolver is duplicated between fd-agent-graph (Python,
// offline validation) and here (TypeScript, runtime). They MUST agree, so a
// fixture is fed to both and the outputs compared (task 3.5). Change one, change
// the other.

export const DISTILL_ON = "on";
export const DISTILL_OFF = "off";
export const DISTILL_INHERIT = "inherit";
export const DISTILL_VALUES = [DISTILL_ON, DISTILL_OFF, DISTILL_INHERIT] as const;

export const PROCESS_KEYS = ["distill", "promote_after", "cold_after_days"] as const;
export type ProcessKey = (typeof PROCESS_KEYS)[number];

// ── schema axis (add-memory-schema-axis) ─────────────────────────────────────
//
// The fifth axis: "which key groups same-subject memories". Separate from
// `process` (lifecycle: distill / promote / cold-store) and from `read`
// (visibility + budget) because it answers a different question — the root spec
// forbids one axis standing in for another, and folding "what do we record under"
// into a lifecycle axis is exactly that.
//
// `key_by` accepts ONLY keys from the closed DOMAIN_KEYS vocabulary. A free-form
// string would let a distributed pack define database structure — every domain
// key carries an expression index — which is the same boundary `store.home`
// enforces by refusing every address form.
export const SCHEMA_KEYS = ["key_by", "domain"] as const;
export type SchemaKey = (typeof SCHEMA_KEYS)[number];

// ── access axes (pack-memory-scope-runtime) ─────────────────────────────────
//
// `store.home` and `write.authority` were "author-side" axes with no runtime
// consumer: a pack could declare them and fd-memory would neither land pages in
// the declared partition nor refuse a shared write. These two sub-keys give the
// declaration a channel through the SAME policy row the process/schema axes use
// (the pack compiler writes it at root scope; project scope overrides), and the
// MCP write path reads them.
//
// Still strictly an enum: `home` names WHICH store, never an address. The root
// is resolved from the token's identity, so a distributable pack that could name
// a path could write into someone else's store — the boundary is enforced at
// validation, not at use.
export const STORE_HOMES = ["fleet", "member", "person"] as const;
export type StoreHome = (typeof STORE_HOMES)[number];
export const WRITE_AUTHORITIES = ["private", "shared"] as const;
export type WriteAuthority = (typeof WRITE_AUTHORITIES)[number];
export const ACCESS_KEYS = ["home", "authority"] as const;
export type AccessKey = (typeof ACCESS_KEYS)[number];

/** Shapes that mean "an address" (same hint as fd-agent-graph's memory_decl). */
const ADDRESS_HINT = /(\/|\\|:\/\/|^[du]-|\.sqlite\b|\.db\b)/;

/**
 * The closed domain-key vocabulary (add-memory-schema-axis).
 *
 * MUST equal fd-agent-graph's `memory_decl.DOMAIN_KEY_VOCABULARY` and
 * `RootDb.DOMAIN_KEYS`'s key list — the parity gate compares all three. It is
 * closed because each key carries an expression index: a pack that could name a
 * new one would be changing the shape of a database it does not own.
 *
 * Lives here (dependency-free) rather than in db.ts so the policy module can
 * validate a declaration without importing SQLite; db.ts asserts the two agree
 * at load.
 */
export const DOMAIN_KEY_VOCABULARY = ["instrument", "party", "case_no", "supplier", "sku", "wave", "change"] as const;
export type DomainKey = (typeof DOMAIN_KEY_VOCABULARY)[number];

/**
 * `promote_after` and `cold_after_days` resolve and are reported as NOT executed,
 * because this version has no data to act on them with: the promotion lane
 * selects pages by tier and cursor (there is no per-page evidence counter to
 * threshold), and there is no cold-store/eviction pass. Wiring them to a
 * nearby-looking field would produce a policy that "exists" and does nothing —
 * the exact failure this module exists to prevent.
 *
 * `key_by` IS here (add-memory-schema-axis), and unlike the earlier version of
 * this set the claim is real rather than aspirational: `resolvePolicy` now
 * iterates SCHEMA_KEYS too, and `RootDb.declaredDomainKey` reads the resolved
 * value to drive the write-side hint. Before that reader existed this comment
 * said the opposite — declaring a sub-key executed because another repo's
 * vocabulary said so is precisely the drift this file is written against.
 */
export const EXECUTED_SUBKEYS: ReadonlySet<string> = new Set(["distill", "key_by", "home", "authority"]);

/** Platform defaults. Authority has none; process defaults live here. */
export const PLATFORM_DEFAULTS: Partial<Record<PolicySubkey, string | number>> = {
  distill: DISTILL_ON,
  promote_after: 3,
  cold_after_days: 0,
};

export interface PolicyError {
  key: string;
  code: string;
  message: string;
}

export type PolicyDoc = Partial<Record<ProcessKey, string | number>> &
  Partial<Record<SchemaKey, string>> &
  Partial<Record<AccessKey, string>>;

export type NormalizeResult =
  | { ok: true; doc: PolicyDoc }
  | { ok: false; errors: PolicyError[] };

function isInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value);
}

/**
 * Validate + canonicalise one level's policy document.
 *
 * Only mentioned keys survive: omission is what lets the next level inherit.
 * Unknown keys are refused rather than ignored — a typo'd `distil` that silently
 * did nothing is worse than a loud rejection (same discipline as the knowledge
 * profile's closed key set).
 */
/**
 * Normalize while KEEPING the valid keys.
 *
 * `normalizePolicy` answers "may I accept this document?" and therefore throws
 * away everything it cannot accept. The READ face needs the other answer: a row
 * that was written by an older version — or by hand — must be named as invalid
 * WITHOUT its valid keys being forgotten, and without the invalid ones being
 * presented as in force. Same rules, different discard policy.
 */
export function normalizePolicyPartial(raw: unknown, where = "process"): PartialNormalize {
  if (raw === undefined || raw === null) return { doc: {}, errors: [] };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return {
      doc: {},
      errors: [
        {
          key: where,
          code: "policy_invalid",
          message: `${where} must be an object of ${JSON.stringify([...PROCESS_KEYS])}`,
        },
      ],
    };
  }
  const errors: PolicyError[] = [];
  const doc: PolicyDoc = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const path = `${where}.${key}`;
    if (!(POLICY_SUBKEYS as readonly string[]).includes(key)) {
      errors.push({
        key: path,
        code: "policy_key_unknown",
        message: `${path} is not a known key (known: ${JSON.stringify([...POLICY_SUBKEYS])})`,
      });
      continue;
    }
    if (key === "key_by") {
      if (typeof value !== "string" || !(DOMAIN_KEY_VOCABULARY as readonly string[]).includes(value)) {
        errors.push({
          key: path,
          code: "policy_key_by_invalid",
          message: `${path} must be one of ${JSON.stringify([...DOMAIN_KEY_VOCABULARY])} — domain keys are a closed set, because each one carries an expression index in this store`,
        });
        continue;
      }
      doc.key_by = value;
      continue;
    }
    if (key === "domain") {
      if (typeof value !== "string" || value.trim() === "") {
        errors.push({ key: path, code: "policy_domain_invalid", message: `${path} must be a non-empty string` });
        continue;
      }
      doc.domain = value.trim();
      continue;
    }
    if (key === "distill") {
      if (typeof value !== "string" || !(DISTILL_VALUES as readonly string[]).includes(value)) {
        errors.push({
          key: path,
          code: "policy_distill_invalid",
          message: `${path} must be one of ${JSON.stringify([...DISTILL_VALUES])}`,
        });
        continue;
      }
      doc.distill = value;
      continue;
    }
    if (key === "promote_after") {
      if (!isInt(value) || value < 1) {
        errors.push({
          key: path,
          code: "policy_promote_after_invalid",
          message: `${path} must be an integer >= 1`,
        });
        continue;
      }
      doc.promote_after = value;
      continue;
    }
    if (key === "home") {
      if (typeof value !== "string") {
        errors.push({ key: path, code: "policy_home_invalid", message: `${path} must be one of ${JSON.stringify([...STORE_HOMES])}` });
        continue;
      }
      if (!(STORE_HOMES as readonly string[]).includes(value) && ADDRESS_HINT.test(value)) {
        // An address is not a typo — say so, so the refusal reads as a boundary.
        errors.push({
          key: path,
          code: "policy_home_addressed",
          message: `${path} = ${JSON.stringify(value)} looks like an address; a declaration may only name which store (${JSON.stringify([...STORE_HOMES])}). The root is resolved from identity, because a distributable pack that can name an address can write into someone else's store`,
        });
        continue;
      }
      if (!(STORE_HOMES as readonly string[]).includes(value)) {
        errors.push({ key: path, code: "policy_home_invalid", message: `${path} must be one of ${JSON.stringify([...STORE_HOMES])} (got ${JSON.stringify(value)})` });
        continue;
      }
      doc.home = value;
      continue;
    }
    if (key === "authority") {
      if (typeof value !== "string" || !(WRITE_AUTHORITIES as readonly string[]).includes(value)) {
        errors.push({
          key: path,
          code: "policy_authority_invalid",
          message: `${path} must be one of ${JSON.stringify([...WRITE_AUTHORITIES])} — this is write authority, not a storage location (locations live on home)`,
        });
        continue;
      }
      doc.authority = value;
      continue;
    }
    // cold_after_days
    if (!isInt(value) || value < 0) {
      errors.push({
        key: path,
        code: "policy_cold_after_days_invalid",
        message: `${path} must be an integer >= 0 (0 = never cold-store)`,
      });
      continue;
    }
    doc.cold_after_days = value;
  }
  return { doc, errors };
}

/**
 * Accept-or-refuse view of the same rules. Kept as the thin wrapper so the two
 * callers cannot drift: validation on write, and reporting on read.
 */
export function normalizePolicy(raw: unknown, where = "process"): NormalizeResult {
  const { doc, errors } = normalizePolicyPartial(raw, where);
  if (errors.length > 0) return { ok: false, errors };
  return { ok: true, doc };
}

export interface PartialNormalize {
  doc: PolicyDoc;
  errors: PolicyError[];
}

export interface PolicyRow {
  declared: string | number | null;
  inherited_from: string | null;
  effective: string | number | null;
  executed: boolean;
}

export type PolicyRowMap = Record<ProcessKey | SchemaKey | AccessKey, PolicyRow>;

/** Every sub-key this face reports, in the canonical order the row table renders. */
export const POLICY_SUBKEYS = [...PROCESS_KEYS, ...SCHEMA_KEYS, ...ACCESS_KEYS] as const;
export type PolicySubkey = (typeof POLICY_SUBKEYS)[number];

/**
 * Which axis a policy sub-key belongs to. The document is FLAT (`{distill: "on",
 * key_by: "instrument"}`), because that is the shape the `/policy` route and the
 * pack compiler already send — splitting it into per-axis objects here would
 * change the wire format for a cosmetic reason.
 */
export function axisOfSubkey(sub: PolicySubkey): "process" | "schema" | "access" {
  if ((PROCESS_KEYS as readonly string[]).includes(sub)) return "process";
  if ((SCHEMA_KEYS as readonly string[]).includes(sub)) return "schema";
  return "access";
}

/**
 * Resolve the inheritance chain into one row per sub-key.
 *
 * `levels` is most-specific first, each `[label, doc]` — typically
 * `[["project", p], ["root", r]]`; the deployment default closes the chain, so
 * `deploymentDefault` plays the part of the author-side "platform default".
 */
export function resolvePolicy(
  levels: Array<[string, PolicyDoc]>,
  deploymentDefault: Partial<Record<PolicySubkey, string | number>> = {},
): PolicyRowMap {
  const out = {} as PolicyRowMap;
  for (const key of POLICY_SUBKEYS) {
    let declared: string | number | null = null;
    for (const [, doc] of levels) {
      if (doc[key] !== undefined) {
        declared = doc[key] as string | number;
        break;
      }
    }
    let effective: string | number | null = null;
    let source: string | null = null;
    for (const [label, doc] of levels) {
      const value = doc[key];
      // `inherit` is not a value — it is an instruction to keep looking upward.
      if (value === undefined || (key === "distill" && value === DISTILL_INHERIT)) continue;
      effective = value as string | number;
      source = label;
      break;
    }
    if (effective === null) {
      // Two labels, on purpose: "deployment" means the deployment actually
      // expressed an opinion (an env switch, a fleet default), "platform" means
      // nobody did and the built-in default applies. Collapsing them would hide
      // which layer an operator can change.
      if (deploymentDefault[key] !== undefined) {
        effective = deploymentDefault[key] as string | number;
        source = "deployment";
      } else if (PLATFORM_DEFAULTS[key] !== undefined) {
        effective = PLATFORM_DEFAULTS[key];
        source = "platform";
      }
    }
    out[key] = {
      declared,
      inherited_from: source,
      effective,
      executed: EXECUTED_SUBKEYS.has(key),
    };
  }
  return out;
}

/** Effective distill switch for one project, with the deployment default closing the chain. */
export function distillEnabled(
  levels: Array<[string, PolicyDoc]>,
  deploymentDefault: Partial<Record<ProcessKey, string | number>> = {},
): boolean {
  return resolvePolicy(levels, deploymentDefault).distill.effective !== DISTILL_OFF;
}

/**
 * Sub-keys someone DECLARED that no consumer will act on.
 *
 * Filtered to declared values on purpose: the per-row `executed` flag already
 * tells the truth about every key, including ones that resolve from a default.
 * This list is the actionable subset — "you asked for this and nothing does it" —
 * so it stays empty until someone declares something the version cannot honour.
 */
export function unexecuted(rows: PolicyRowMap): PolicySubkey[] {
  return POLICY_SUBKEYS.filter(
    (k) => rows[k].declared !== null && !rows[k].executed,
  );
}

/**
 * The deployment's own opinion, demoted to "a default value source".
 *
 * Before this change `FD_MEMORY_DISTILL_U=0` was the ONLY way to switch
 * distillation for a root family, which meant a team that wanted it on could not
 * say so and a team that wanted it off had to ask an operator. Now it closes the
 * inheritance chain instead: an explicit declaration at any level wins, and the
 * env var only fills the levels nobody declared.
 *
 * Kept here (not in the scheduler and again in the HTTP face) so the two cannot
 * disagree about what "no declaration" means — that disagreement is exactly how a
 * policy face starts reporting a value the worker does not use.
 */
export function deploymentDefaults(
  rootKey: string,
  env: NodeJS.ProcessEnv | undefined,
): Partial<Record<ProcessKey, string | number>> {
  const uOptOut = String(env?.FD_MEMORY_DISTILL_U ?? "") === "0";
  // u/ (person) roots are the ones the operator switch exists for; fleet roots
  // have always distilled, and the switch never applied to them.
  const distill = rootKey.startsWith("u-") && uOptOut ? DISTILL_OFF : DISTILL_ON;
  return { distill };
}

