// Domain memory profiles (us-mkf-domain-memory-profiles).
//
// A memory profile is a domain's memory policy AS DATA: what is kept, for how
// long, which relations recall follows, and who may read it.  Every field is
// required — there is no implicit "default is long-term": a declaration that
// omits retention (or any other required field) is rejected with a field-level
// error rather than silently acquiring a default.
//
// schema: memory-profile/1
//   schema:          "memory-profile/1"
//   name:            profile id, ^[a-z0-9][a-z0-9._-]{0,63}$
//   domain:          the domain this profile governs (e.g. "legal")
//   subject?:        "pages" (default) | "code" — what objects recall reads:
//                    wiki pages under the profile rules, or the indexed code
//                    symbol graph (code-repo; yongyi code-index)
//   description?:    free text
//   retention:       { kind: "permanent" }
//                  | { kind: "window", days: N }
//                  | { kind: "decay", halfLifeDays: N, floor: 0<f<=1 }
//   recallRelations: non-empty string[]  — relation types recall follows
//   visibility:      non-empty string[]  — audiences allowed to read
//   mechanisms?:     non-empty string[]  — recall mechanisms the domain enables
//                    (subset of RECALL_MECHANISMS: keyword | semantic | vector |
//                    graph | temporal). Omitted means ["keyword"] — a profile
//                    never silently becomes semantic/vector; a mechanism must be
//                    declared, and an unconfigured semantic LLM / embed sidecar
//                    is a named error, never a silent fallback.
//
// Mechanisms are the composable primitives (us-mkf-memory-recipes): a profile
// picks the ones its domain needs. Two kinds exist:
//   · seed faces   — keyword | semantic | vector. `semantic` subsumes the
//                    keyword candidate face (same index + query expansion +
//                    rerank); `vector` is dense embedding cosine over the
//                    page_vectors companion store; `keyword` is the full-text
//                    index. effectiveMechanism() names the primary seed face.
//   · modifiers    — graph | temporal. `graph` expands the admitted seeds along
//                    the page_links graph (1–2 hops, supersede-resolved);
//                    `temporal` lets the profile honour memory_query as_of (a
//                    bitemporal read: pages written by then, not yet retired by
//                    then). They layer over whatever seed face is declared.
// The registry below is the single place a new mechanism is declared.
//
// Pages opt into a domain by carrying metadata { domain, relation, audience };
// a page that lacks any of the three is excluded (named reason), never
// assumed to belong.

export const MEMORY_PROFILE_SCHEMA = "memory-profile/1";
/** The generic decay window (days) any non-permanent profile is measured against. */
export const GENERAL_DECAY_WINDOW_DAYS = 90;

/** Recall mechanism primitives a domain profile may enable. */
export const RECALL_MECHANISMS = ["keyword", "semantic", "vector", "graph", "temporal"] as const;
export type RecallMechanism = (typeof RECALL_MECHANISMS)[number];
/** A profile that does not list mechanisms recalls by keyword only. */
export const DEFAULT_RECALL_MECHANISMS: readonly RecallMechanism[] = ["keyword"];

/** Normalized mechanism list of a profile (never empty). */
export function profileMechanisms(profile: Pick<MemoryProfile, "mechanisms">): RecallMechanism[] {
  return profile.mechanisms && profile.mechanisms.length ? [...profile.mechanisms] : [...DEFAULT_RECALL_MECHANISMS];
}

/**
 * The primary seed face a profile recall applies: the strongest enabled one.
 * Precedence: semantic > vector > keyword. `graph` / `temporal` are modifiers
 * layered over a seed face (see the header) — a profile that lists only
 * modifiers still seeds from keyword.
 */
export function effectiveMechanism(profile: Pick<MemoryProfile, "mechanisms">): RecallMechanism {
  const list = profileMechanisms(profile);
  if (list.includes("semantic")) return "semantic";
  if (list.includes("vector")) return "vector";
  return "keyword";
}

export type RetentionKind = "permanent" | "window" | "decay";

export interface MemoryRetention {
  kind: RetentionKind;
  /** window only: days the memory stays admissible */
  days?: number;
  /** decay only: weight halves every halfLifeDays */
  halfLifeDays?: number;
  /** decay only: once the weight drops below floor the memory is excluded */
  floor?: number;
}

export interface MemoryProfile {
  schema: typeof MEMORY_PROFILE_SCHEMA;
  name: string;
  domain: string;
  description?: string;
  /** What recall reads: wiki pages (default) or the indexed code symbol graph. */
  subject?: "pages" | "code";
  retention: MemoryRetention;
  recallRelations: string[];
  visibility: string[];
  /** Recall mechanisms enabled for this domain (normalized: never empty). */
  mechanisms: RecallMechanism[];
  declaredAt?: string;
}

export interface MemoryProfileError {
  code: string;
  field: string;
  message: string;
}

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const TOP_KEYS = new Set(["schema", "name", "domain", "description", "subject", "retention", "recallRelations", "visibility", "mechanisms", "declaredAt"]);
const RETENTION_KEYS = new Set(["kind", "days", "halfLifeDays", "floor"]);

function isNonEmptyStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string" && x.trim().length > 0);
}

/**
 * Machine validation of a profile declaration (A3).
 *
 * Returns every problem it finds (not just the first) so a declaration author
 * can fix them in one pass. Field names are stable strings the caller can key
 * on; codes are the contract.
 */
export function validateMemoryProfile(raw: unknown): { ok: true; profile: MemoryProfile } | { ok: false; errors: MemoryProfileError[] } {
  const errors: MemoryProfileError[] = [];
  const push = (code: string, field: string, message: string) => errors.push({ code, field, message });

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [{ code: "profile_not_object", field: "", message: "a memory profile must be a JSON object" }] };
  }
  const o = raw as Record<string, unknown>;

  for (const k of Object.keys(o)) {
    if (!TOP_KEYS.has(k)) push("profile_field_unknown", k, `unknown field "${k}" (schema ${MEMORY_PROFILE_SCHEMA} has no such field)`);
  }

  if (o.schema === undefined) push("profile_required_field_missing", "schema", 'missing required field "schema" (expected "memory-profile/1")');
  else if (o.schema !== MEMORY_PROFILE_SCHEMA) push("profile_schema_invalid", "schema", `schema must be "${MEMORY_PROFILE_SCHEMA}", got ${JSON.stringify(o.schema)}`);

  if (o.name === undefined) push("profile_required_field_missing", "name", 'missing required field "name"');
  else if (typeof o.name !== "string" || !NAME_RE.test(o.name)) push("profile_name_invalid", "name", "name must match ^[a-z0-9][a-z0-9._-]{0,63}$");

  if (o.domain === undefined) push("profile_required_field_missing", "domain", 'missing required field "domain"');
  else if (typeof o.domain !== "string" || !o.domain.trim()) push("profile_domain_invalid", "domain", "domain must be a non-empty string");

  if (o.description !== undefined && typeof o.description !== "string") push("profile_description_invalid", "description", "description must be a string");

  if (o.subject !== undefined && o.subject !== "pages" && o.subject !== "code") {
    push("profile_subject_invalid", "subject", 'subject must be "pages" or "code"');
  }

  if (o.retention === undefined) {
    push("profile_required_field_missing", "retention", 'missing required field "retention" — there is no implicit "default is long-term"');
  } else if (!o.retention || typeof o.retention !== "object" || Array.isArray(o.retention)) {
    push("profile_retention_invalid", "retention", "retention must be an object with a kind");
  } else {
    const r = o.retention as Record<string, unknown>;
    for (const k of Object.keys(r)) {
      if (!RETENTION_KEYS.has(k)) push("profile_retention_field_unknown", `retention.${k}`, `unknown retention field "${k}"`);
    }
    const kind = r.kind;
    if (kind === undefined) push("profile_required_field_missing", "retention.kind", 'missing required field "retention.kind"');
    else if (kind !== "permanent" && kind !== "window" && kind !== "decay") {
      push("profile_retention_kind_invalid", "retention.kind", `retention.kind must be one of permanent|window|decay, got ${JSON.stringify(kind)}`);
    } else if (kind === "window") {
      if (typeof r.days !== "number" || !Number.isFinite(r.days) || r.days <= 0) {
        push("profile_retention_window_days_invalid", "retention.days", "retention.kind=window requires a positive finite days");
      }
    } else if (kind === "decay") {
      if (typeof r.halfLifeDays !== "number" || !Number.isFinite(r.halfLifeDays) || r.halfLifeDays <= 0) {
        push("profile_retention_decay_invalid", "retention.halfLifeDays", "retention.kind=decay requires a positive finite halfLifeDays");
      }
      if (typeof r.floor !== "number" || !Number.isFinite(r.floor) || r.floor <= 0 || r.floor > 1) {
        push("profile_retention_decay_invalid", "retention.floor", "retention.kind=decay requires floor in (0, 1]");
      }
    }
  }

  if (o.recallRelations === undefined) push("profile_required_field_missing", "recallRelations", 'missing required field "recallRelations"');
  else if (!isNonEmptyStringArray(o.recallRelations)) push("profile_recall_relations_invalid", "recallRelations", "recallRelations must be a non-empty array of non-empty strings");

  if (o.visibility === undefined) push("profile_required_field_missing", "visibility", 'missing required field "visibility"');
  else if (!isNonEmptyStringArray(o.visibility)) push("profile_visibility_invalid", "visibility", "visibility must be a non-empty array of audiences");

  if (o.mechanisms !== undefined) {
    const supported = RECALL_MECHANISMS.join("|");
    if (!Array.isArray(o.mechanisms) || o.mechanisms.length === 0) {
      push("profile_mechanisms_invalid", "mechanisms", `mechanisms must be a non-empty array drawn from ${supported}; omit it for keyword-only recall`);
    } else {
      for (const m of o.mechanisms) {
        if (typeof m !== "string" || !(RECALL_MECHANISMS as readonly string[]).includes(m)) {
          push("profile_mechanisms_invalid", "mechanisms", `unknown recall mechanism ${JSON.stringify(m)} (supported: ${supported})`);
        }
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors };

  const retention: MemoryRetention = { kind: o.retention && typeof o.retention === "object" ? ((o.retention as MemoryRetention).kind) : "permanent" };
  const ro = o.retention as Record<string, unknown>;
  if (ro.kind === "window") retention.days = ro.days as number;
  if (ro.kind === "decay") {
    retention.halfLifeDays = ro.halfLifeDays as number;
    retention.floor = ro.floor as number;
  }
  const profile: MemoryProfile = {
    schema: MEMORY_PROFILE_SCHEMA,
    name: o.name as string,
    domain: (o.domain as string).trim(),
    retention,
    recallRelations: (o.recallRelations as string[]).map((s) => s.trim()),
    visibility: (o.visibility as string[]).map((s) => s.trim()),
    mechanisms: Array.isArray(o.mechanisms)
      ? [...new Set(o.mechanisms as RecallMechanism[])]
      : [...DEFAULT_RECALL_MECHANISMS],
    ...(typeof o.description === "string" ? { description: o.description } : {}),
    ...(o.subject === "pages" || o.subject === "code" ? { subject: o.subject } : {}),
    ...(typeof o.declaredAt === "string" ? { declaredAt: o.declaredAt } : {}),
  };
  return { ok: true, profile };
}

/** Human-readable retention policy — this is what a recall report cites (A2). */
export function describeRetention(r: MemoryRetention): string {
  switch (r.kind) {
    case "permanent":
      return "永久保留（permanent）";
    case "window":
      return `窗口保留 ${r.days} 天（window）`;
    case "decay":
      return `衰减保留：半衰期 ${r.halfLifeDays} 天、权重下限 ${r.floor}（decay）`;
  }
}

export interface ProfileCandidate {
  path: string;
  title?: string;
  project?: string;
  type?: string;
  snippet?: string;
  sources?: string | string[];
  metadata?: Record<string, unknown> | string | null;
  updated_at?: string | null;
  superseded_by?: string | null;
  [key: string]: unknown;
}

export interface ProfileExclusion {
  profile: string;
  reason: string;
  count: number;
}

export interface ProfileRecallReport {
  profile: string;
  domain: string;
  retention: string;
  /** Recall mechanisms the profile enables (normalized, never empty). */
  mechanisms: RecallMechanism[];
  /** The mechanism this recall actually applied (strongest enabled one). */
  mechanism: RecallMechanism;
  rule: string;
  basis: string;
  evaluated: number;
  admitted: number;
  excludedTotal: number;
  excluded: ProfileExclusion[];
  /** "已按剖面 X 排除 N 条（…）" — the explicit count the story asks for. */
  message: string;
}

export interface ProfileHit extends ProfileCandidate {
  weight: number;
  retentionBasis: string;
}

export interface ProfileDecision {
  hits: ProfileHit[];
  report: ProfileRecallReport;
}

function metaObject(raw: ProfileCandidate["metadata"]): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === "string") {
    try {
      const v = JSON.parse(raw);
      return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  }
  return raw;
}

function asList(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x) => typeof x === "string").map(String);
  if (typeof v === "string" && v) return [v];
  return [];
}

/**
 * Apply a profile to a candidate list (A1/A2).
 *
 * Order of rules (first failing rule is the named reason):
 *   1. domain        — metadata.domain must equal the profile's domain
 *   2. relation      — metadata.relation (or relationType) ∈ recallRelations
 *   3. visibility    — metadata.audience ∩ profile.visibility ≠ ∅
 *   4. retention     — window: age ≤ days; decay: weight = 0.5^(age/halfLife) ≥ floor;
 *                      permanent: always admitted, and the report says so (A2)
 *
 * Every excluded candidate is counted by reason; the report carries the exact
 * sentence "已按剖面 <name> 排除 <N> 条（…）".
 */
export function evaluateMemoryProfile(profile: MemoryProfile, candidates: ProfileCandidate[], now: Date = new Date()): ProfileDecision {
  const excludedBy = new Map<string, number>();
  const hits: ProfileHit[] = [];
  const bump = (reason: string) => excludedBy.set(reason, (excludedBy.get(reason) ?? 0) + 1);
  const retentionText = describeRetention(profile.retention);
  const nowMs = now.getTime();

  for (const c of candidates) {
    const meta = metaObject(c.metadata);
    const domain = typeof meta.domain === "string" ? meta.domain.trim() : "";
    if (domain !== profile.domain) {
      bump("domain");
      continue;
    }
    const relations = asList(meta.relation ?? meta.relationType).map((s) => s.trim());
    if (relations.length === 0 || !relations.some((r) => profile.recallRelations.includes(r))) {
      bump("relation");
      continue;
    }
    const audiences = asList(meta.audience).map((s) => s.trim());
    if (audiences.length === 0 || !audiences.some((a) => profile.visibility.includes(a))) {
      bump("visibility");
      continue;
    }

    const updatedMs = c.updated_at ? Date.parse(String(c.updated_at)) : NaN;
    const ageDays = Number.isFinite(updatedMs) ? Math.max(0, (nowMs - updatedMs) / 86_400_000) : NaN;
    let weight = 1;
    if (profile.retention.kind === "window") {
      if (!Number.isFinite(ageDays)) {
        bump("retention");
        continue;
      }
      if (ageDays > Number(profile.retention.days)) {
        bump("retention_window");
        continue;
      }
    } else if (profile.retention.kind === "decay") {
      if (!Number.isFinite(ageDays)) {
        bump("retention");
        continue;
      }
      const halfLife = Number(profile.retention.halfLifeDays);
      const floor = Number(profile.retention.floor);
      weight = Math.pow(0.5, ageDays / halfLife);
      if (weight < floor) {
        bump("retention_decay");
        continue;
      }
    }
    hits.push({ ...c, weight: Math.round(weight * 1e6) / 1e6, retentionBasis: `${profile.name}:${retentionText}` });
  }

  const excluded: ProfileExclusion[] = [...excludedBy.entries()]
    .sort((a, b) => b[1] - a[1])
    .map(([reason, count]) => ({ profile: profile.name, reason, count }));
  const excludedTotal = excluded.reduce((n, e) => n + e.count, 0);
  const detail = excluded.map((e) => `${e.reason} ${e.count}`).join("、");
  const message = excludedTotal > 0
    ? `已按剖面 ${profile.name} 排除 ${excludedTotal} 条（${detail}）`
    : `已按剖面 ${profile.name} 召回 ${hits.length} 条，未排除任何候选`;

  const mechanisms: RecallMechanism[] = profile.mechanisms && profile.mechanisms.length ? profile.mechanisms : [...DEFAULT_RECALL_MECHANISMS];
  const mechanism = effectiveMechanism(profile);
  const report: ProfileRecallReport = {
    profile: profile.name,
    domain: profile.domain,
    retention: retentionText,
    mechanisms,
    mechanism,
    rule: `domain=${profile.domain}; relations=${profile.recallRelations.join("|")}; visibility=${profile.visibility.join("|")}; retention=${retentionText}; mechanisms=${mechanisms.join("|")}`,
    basis: `${MEMORY_PROFILE_SCHEMA}:${profile.name}`,
    evaluated: candidates.length,
    admitted: hits.length,
    excludedTotal,
    excluded,
    message,
  };
  return { hits, report };
}
