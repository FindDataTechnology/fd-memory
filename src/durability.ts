// Long-term durability (us-mkf-long-term-durability) — 2026-12-31.
//
// Blueprint: memory-knowledge-fabric
//   A1  a batch of old memories → service restart + full index rebuild →
//       recall result is identical entry by entry (same content fingerprint),
//       zero differences
//   A2  the same batch → a truth migration (fresh store, truth copied and
//       re-indexed) → every page keeps generated_at, owner (主体), sources
//       (出处) and content fingerprint; the migration report verdicts each page
//   A3  one memory lost during the migration → the durability check is red and
//       NAMES that page — every expected page is compared, no sampling pass
//
// The unit of comparison is a PageIdentity: the page's truth-side facts that a
// rebuild or a migration must not be allowed to rewrite silently. A "content
// fingerprint" is a sha256 over the canonical (type, title, body) tuple, so it
// is independent of where the page is stored and of who indexed it.

import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { readPageFile, type OkfPage } from "./okf.js";
import type { StoreRoot } from "./store.js";

export function fingerprintOf(type: string, title: string, body: string): string {
  return createHash("sha256").update(JSON.stringify({ type, title, body })).digest("hex");
}

function metaOf(fm: Record<string, unknown>): Record<string, unknown> {
  const m = fm.metadata;
  return m && typeof m === "object" && !Array.isArray(m) ? (m as Record<string, unknown>) : {};
}

function generatedAtOf(fm: Record<string, unknown>): string | null {
  const g = fm.generated as { at?: unknown } | undefined;
  return g && typeof g === "object" && typeof g.at === "string" ? g.at : null;
}

export interface PageIdentity {
  /** <project>/<lane>/<slug>.md — the same path the index and recall speak. */
  path: string;
  project: string;
  /** 主体：the owner this memory belongs to (the root key of its store). */
  owner: string;
  type: string;
  title: string;
  /** sha256 over (type, title, body) — content only, storage independent. */
  fingerprint: string;
  /** 生成时间：frontmatter generated.at. */
  generated_at: string | null;
  /** Page-level subject (frontmatter.subject ?? metadata.subject), if any. */
  subject: string | null;
  /** 出处：frontmatter sources. */
  sources: string[];
  forgotten?: boolean;
}

export function identityFromPage(rel: string, page: OkfPage, owner: string): PageIdentity {
  const fm = page.frontmatter;
  const meta = metaOf(fm);
  const type = String(fm.type ?? "note");
  const title = String(fm.title ?? "");
  const subjectRaw = fm.subject ?? meta.subject;
  return {
    path: rel,
    project: rel.split("/")[0],
    owner,
    type,
    title,
    fingerprint: fingerprintOf(type, title, page.body),
    generated_at: generatedAtOf(fm),
    subject: subjectRaw != null ? String(subjectRaw) : null,
    sources: Array.isArray(fm.sources) ? fm.sources.map(String) : [],
    forgotten: Boolean(fm.forgotten_at),
  };
}

export function ownerOf(root: StoreRoot): string {
  return root.rootDir.split(/[\\/]/).filter(Boolean).pop() ?? "";
}

/** Truth-side identities: walk the wiki exactly like reindexFromWiki does. */
export function wikiIdentities(wikiDir: string, owner = ""): Map<string, PageIdentity> {
  const out = new Map<string, PageIdentity>();
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.endsWith(".md")) continue;
      const rel = full.slice(wikiDir.length + 1);
      if (entry === "_meta.md" || rel.includes("/_slots/")) continue;
      try {
        out.set(rel, identityFromPage(rel, readPageFile(full), owner));
      } catch {
        /* unreadable file is simply absent from the identity map */
      }
    }
  };
  walk(wikiDir);
  return out;
}

/** Index-side identities: what the derived pages table currently holds. */
export function indexIdentities(root: StoreRoot): Map<string, PageIdentity> {
  const owner = ownerOf(root);
  const rows = root.db.db
    .prepare("SELECT path, project, type, title, body, sources, metadata FROM pages ORDER BY path")
    .all() as Array<{ path: string; project: string; type: string; title: string; body: string; sources: string | null; metadata: string | null }>;
  const out = new Map<string, PageIdentity>();
  for (const r of rows) {
    let subject: string | null = null;
    let sources: string[] = [];
    try {
      const parsed = r.sources ? (JSON.parse(r.sources) as unknown) : [];
      if (Array.isArray(parsed)) sources = parsed.map(String);
    } catch {
      /* malformed sources degrade to empty */
    }
    try {
      const m = r.metadata ? (JSON.parse(r.metadata) as Record<string, unknown>) : null;
      if (m && m.subject != null) subject = String(m.subject);
    } catch {
      /* malformed metadata degrades to no subject */
    }
    out.set(r.path, {
      path: r.path,
      project: r.project,
      owner,
      type: r.type,
      title: r.title,
      fingerprint: fingerprintOf(r.type, r.title, r.body),
      generated_at: null,
      subject,
      sources,
    });
  }
  return out;
}

const COMPARED_FIELDS: Array<keyof PageIdentity> = ["fingerprint", "generated_at", "subject", "owner", "sources", "type", "title", "project"];

export interface IdentityDifference {
  path: string;
  field: string;
  before: string | null;
  after: string | null;
}

export interface IdentityComparison {
  ok: boolean;
  compared: number;
  identical: string[];
  missing: string[];
  added: string[];
  changed: IdentityDifference[];
}

export function compareIdentities(before: Map<string, PageIdentity>, after: Map<string, PageIdentity>): IdentityComparison {
  const identical: string[] = [];
  const missing: string[] = [];
  const changed: IdentityDifference[] = [];
  for (const [path, b] of before) {
    const a = after.get(path);
    if (!a) {
      missing.push(path);
      continue;
    }
    let same = true;
    for (const field of COMPARED_FIELDS) {
      const bv = JSON.stringify(b[field] ?? null);
      const av = JSON.stringify(a[field] ?? null);
      if (bv !== av) {
        same = false;
        changed.push({ path, field, before: String(b[field] ?? null), after: String(a[field] ?? null) });
      }
    }
    if (same) identical.push(path);
  }
  const added = [...after.keys()].filter((p) => !before.has(p));
  return { ok: missing.length === 0 && changed.length === 0, compared: before.size, identical, missing, added, changed };
}

// --- A1: recall snapshot across a restart + full rebuild --------------------

export interface RecallHit {
  path: string;
  title: string;
  type: string;
  fingerprint: string | null;
}

export interface RecallSnapshot {
  taken_at: string;
  queries: Array<{ query: string; results: RecallHit[] }>;
}

/** One recall pass over the queries, through the same searchPages face memory_query reads. */
export function takeRecallSnapshot(root: StoreRoot, queries: string[], opts: { limit?: number } = {}): RecallSnapshot {
  const limit = opts.limit ?? 10;
  const getBody = root.db.db.prepare("SELECT type, title, body FROM pages WHERE path=?");
  const out: RecallSnapshot = { taken_at: new Date().toISOString(), queries: [] };
  for (const query of queries) {
    const rows = root.db.searchPages(query, limit, null);
    const results: RecallHit[] = rows.map((r) => {
      const row = getBody.get(r.path) as { type: string; title: string; body: string } | undefined;
      return {
        path: r.path,
        title: r.title,
        type: r.type,
        fingerprint: row ? fingerprintOf(row.type, row.title, row.body) : null,
      };
    });
    out.queries.push({ query, results });
  }
  return out;
}

export interface RecallDifference {
  query: string;
  index: number;
  before: string | null;
  after: string | null;
}

export interface RecallComparison {
  identical: boolean;
  compared: number;
  differences: RecallDifference[];
}

export function diffRecallSnapshots(before: RecallSnapshot, after: RecallSnapshot): RecallComparison {
  const differences: RecallDifference[] = [];
  let compared = 0;
  const n = Math.max(before.queries.length, after.queries.length);
  for (let i = 0; i < n; i++) {
    const bq = before.queries[i];
    const aq = after.queries[i];
    const query = bq?.query ?? aq?.query ?? "";
    const br = bq?.results ?? [];
    const ar = aq?.results ?? [];
    const m = Math.max(br.length, ar.length);
    for (let j = 0; j < m; j++) {
      compared++;
      const b = br[j];
      const a = ar[j];
      const bKey = b ? `${b.path}@${b.fingerprint ?? "null"}` : null;
      const aKey = a ? `${a.path}@${a.fingerprint ?? "null"}` : null;
      if (bKey !== aKey) differences.push({ query, index: j, before: bKey, after: aKey });
    }
  }
  return { identical: differences.length === 0, compared, differences };
}

// --- A2 / A3: truth migration and durability verification -------------------

function copyWikiTree(fromDir: string, toDir: string): number {
  let copied = 0;
  const walk = (dir: string, relBase: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry);
      let st: ReturnType<typeof statSync>;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      const rel = relBase ? `${relBase}/${entry}` : entry;
      if (st.isDirectory()) {
        if (rel.includes("_slots")) continue; // not truth: derived slot artifacts
        walk(full, rel);
      } else if (entry.endsWith(".md")) {
        const dest = join(toDir, rel);
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(full, dest);
        copied++;
      }
    }
  };
  walk(fromDir, "");
  return copied;
}

export type MigrationVerdict = "identical" | "changed" | "missing" | "not_indexed";

export interface MigrationPageReport {
  path: string;
  verdict: MigrationVerdict;
  fingerprint_before: string | null;
  fingerprint_after: string | null;
  generated_at: string | null;
  subject: string | null;
  owner: string | null;
  sources: string[];
  changed_fields: string[];
}

export interface MigrationReport {
  schema: "memory-migration-report/1";
  generated_at: string;
  from: { data_dir: string; wiki_dir: string; owner: string; pages: number };
  to: { data_dir: string; wiki_dir: string; owner: string; pages: number; indexed: number };
  copied_files: number;
  compared: number;
  identical: number;
  missing: string[];
  added: string[];
  changed: IdentityDifference[];
  not_indexed: string[];
  pages: MigrationPageReport[];
  ok: boolean;
}

/**
 * Migrate the truth (wiki markdown) from one store into another — the
 * storage-replacement path: copy every truth file, rebuild the target index
 * from scratch, then compare page-by-page. No page is sampled: every page
 * expected in the source gets a verdict row.
 */
export function migrateTruth(from: StoreRoot, to: StoreRoot): MigrationReport {
  const copiedFiles = copyWikiTree(from.wikiDir, to.wikiDir);
  const indexed = to.db.reindexFromWiki(to.wikiDir);

  const before = wikiIdentities(from.wikiDir, ownerOf(from));
  const after = wikiIdentities(to.wikiDir, ownerOf(to));
  const cmp = compareIdentities(before, after);
  const idx = indexIdentities(to);

  const changedFields = new Map<string, string[]>();
  for (const d of cmp.changed) {
    const list = changedFields.get(d.path) ?? [];
    list.push(d.field);
    changedFields.set(d.path, list);
  }
  const idxByPath = idx;
  const notIndexed: string[] = [];
  const pages: MigrationPageReport[] = [];
  for (const [path, b] of before) {
    const a = after.get(path);
    const fields = changedFields.get(path) ?? [];
    let verdict: MigrationVerdict;
    if (!a) verdict = "missing";
    else if (fields.length > 0) verdict = "changed";
    else if (!a.forgotten && !idxByPath.has(path)) verdict = "not_indexed";
    else verdict = "identical";
    if (verdict === "not_indexed") notIndexed.push(path);
    pages.push({
      path,
      verdict,
      fingerprint_before: b.fingerprint,
      fingerprint_after: a?.fingerprint ?? null,
      generated_at: a?.generated_at ?? b.generated_at,
      subject: a?.subject ?? b.subject,
      owner: a?.owner ?? b.owner,
      sources: a?.sources ?? [],
      changed_fields: fields,
    });
  }
  const ok = cmp.ok && notIndexed.length === 0;
  return {
    schema: "memory-migration-report/1",
    generated_at: new Date().toISOString(),
    from: { data_dir: from.rootDir, wiki_dir: from.wikiDir, owner: ownerOf(from), pages: before.size },
    to: { data_dir: to.rootDir, wiki_dir: to.wikiDir, owner: ownerOf(to), pages: after.size, indexed: indexed },
    copied_files: copiedFiles,
    compared: before.size,
    identical: pages.filter((p) => p.verdict === "identical").length,
    missing: cmp.missing,
    added: cmp.added,
    changed: cmp.changed,
    not_indexed: notIndexed,
    pages,
    ok,
  };
}

export interface DurabilityReport {
  schema: "memory-durability-report/1";
  generated_at: string;
  owner: string;
  ok: boolean;
  /** Every expected page was compared — this is a full pass, not a sample. */
  checked: number;
  identical: number;
  missing: string[];
  changed: IdentityDifference[];
  not_indexed: string[];
  failed_pages: string[];
  message: string;
}

/**
 * A3: verify that every expected page still exists with the same identity.
 * Red names each failed page; there is no sampling mode.
 */
export function verifyDurability(expected: Map<string, PageIdentity>, target: StoreRoot): DurabilityReport {
  const after = wikiIdentities(target.wikiDir, ownerOf(target));
  const cmp = compareIdentities(expected, after);
  const idx = indexIdentities(target);
  const notIndexed: string[] = [];
  for (const [path, a] of after) {
    if (a.forgotten) continue;
    if (!idx.has(path)) notIndexed.push(path);
  }
  const failed = new Set<string>([...cmp.missing, ...cmp.changed.map((d) => d.path), ...notIndexed]);
  const failedPages = [...failed].sort();
  const ok = failedPages.length === 0;
  let message: string;
  if (ok) {
    message = `耐久性验证通过：全量逐页比对 ${expected.size} 页，缺失 0、变更 0、未入索引 0（未抽样）`;
  } else {
    const changedPages = new Set(cmp.changed.map((d) => d.path)).size;
    const parts: string[] = [];
    if (cmp.missing.length) parts.push(`缺失 ${cmp.missing.length}（${cmp.missing.join("、")}）`);
    if (changedPages) parts.push(`变更 ${changedPages}`);
    if (notIndexed.length) parts.push(`未入索引 ${notIndexed.length}（${notIndexed.join("、")}）`);
    message = `耐久性验证为红：点名 ${failedPages.length} 页 — ${parts.join("；")}`;
  }
  return {
    schema: "memory-durability-report/1",
    generated_at: new Date().toISOString(),
    owner: ownerOf(target),
    ok,
    checked: cmp.compared,
    identical: cmp.identical.length,
    missing: cmp.missing,
    changed: cmp.changed,
    not_indexed: notIndexed,
    failed_pages: failedPages,
    message,
  };
}
