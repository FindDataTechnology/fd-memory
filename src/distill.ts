// Distiller candidate retrieval (add-memory-distiller, design D6): v1 has no
// embeddings — candidates are the project's (plus the pack's shared)
// experience/fact pages ranked by keyword overlap with the draft-side query,
// top-8, falling back to "all (≤8)" which is exactly the shape S1 fed the
// reconciler. Forgotten pages and pages already superseded are never
// candidates, and supersede targets resolve only among live candidates.

import { StoreRoot } from "./store.js";
import { parsePage, readPageFile, OkfPage } from "./okf.js";
import { join } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";

export interface DistillCandidate {
  id: string;
  kind: "fact" | "experience";
  task: string; // fact: statement
  search_keys: string[];
  solution: string;
  boundary_envs: string;
  supersedes: string[];
  // Partition the page came from (optimize-yongyi-read-surfaces 6.1): a
  // multi-partition digest must be able to say where an entry came from.
  project?: string;
}

function candidateFromPage(rel: string, page: OkfPage): DistillCandidate | null {
  const fm = page.frontmatter as Record<string, unknown>;
  if (fm.forgotten_at) return null;
  const type = String(fm.type ?? "");
  if (type !== "experience" && type !== "fact") return null;
  const id = rel.split("/").pop()!.replace(/\.md$/, "");
  return {
    id,
    kind: type,
    project: rel.split(/[\\/]/)[0],
    task: String(fm.task ?? fm.statement ?? fm.title ?? ""),
    // Frontmatter is the truth; pages written before 4.1 carry the list only as
    // a body line ("search_keys: a, b"), so parse that as the fallback rather
    // than scoring them at x1 forever.
    search_keys: Array.isArray(fm.search_keys)
      ? (fm.search_keys as string[])
      : (() => {
        const m = /^search_keys:\s*(.+)$/m.exec(String(page.body ?? ""));
        return m ? m[1].split(",").map((k) => k.trim()).filter(Boolean) : [];
      })(),
    solution: String(page.body).slice(0, 2000),
    boundary_envs: String(fm.boundary_envs ?? ""),
    supersedes: Array.isArray(fm.supersedes) ? (fm.supersedes as string[]) : [],
  };
}

function readCandidateFile(root: StoreRoot, rel: string): DistillCandidate | null {
  return candidateFromPage(rel, readPageFile(join(root.wikiDir, rel)));
}

async function readCandidateFileAsync(root: StoreRoot, rel: string): Promise<DistillCandidate | null> {
  const raw = await readFile(join(root.wikiDir, rel), "utf8");
  return candidateFromPage(rel, parsePage(raw));
}

function listCandidateRels(root: StoreRoot, project: string): string[] {
  const out: string[] = [];
  for (const kindDir of ["experiences", "facts"]) {
    const dir = join(root.wikiDir, project, kindDir);
    if (!existsSync(dir)) continue;
    for (const entry of readdirSync(dir)) {
      if (entry.endsWith(".md")) out.push(`${project}/${kindDir}/${entry}`);
    }
  }
  return out;
}

async function listCandidateRelsAsync(root: StoreRoot, project: string): Promise<string[]> {
  const out: string[] = [];
  for (const kindDir of ["experiences", "facts"]) {
    const dir = join(root.wikiDir, project, kindDir);
    let entries: string[];
    try {
      entries = await readdir(dir);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw e;
    }
    for (const entry of entries) {
      if (entry.endsWith(".md")) out.push(`${project}/${kindDir}/${entry}`);
    }
  }
  return out;
}

// candidates(root, [project, shared]): live pages, superseded ones filtered
// (a page referenced by another live page's supersedes is history), ranked by
// keyword overlap with `queryFor` (task + search_keys of the new items' most
// recent session — callers pass the observed text digest), top-k.
//
// The remainder is REPORTED, not hidden (distill-output-contract R6): a caller
// that only sees `k` entries cannot tell "8 candidates matched" from "8 of 200
// matched", and a reconciler fed the first slice silently drops the rest. The
// count is what makes the second case observable.
export interface DistillCandidatesResult {
  candidates: DistillCandidate[];
  /** Live pages that scored above the floor, before the top-k slice. */
  matched: number;
  /** `matched - candidates.length`; zero when nothing was left out. */
  omitted: number;
}

function rankLiveCandidates(
  root: StoreRoot,
  projects: string[],
  queryFor: string,
  live: DistillCandidate[],
): DistillCandidate[] {
  // ONE definition of "retired" (optimize-yongyi-read-surfaces 3.4): read the
  // edge table the write path maintains, instead of re-deriving the set from
  // this project's page files. The old shape also missed a page retired by a
  // supersede that lives outside the requested project set.
  //
  // Per-project (2026-11-20): a page_id is a basename, so "retired" only means
  // retired within the partition that said so. A single union let alpha's
  // correction hide beta's live page with the same name.
  const superseded = new Set<string>();
  for (const project of projects) {
    for (const id of root.db.supersededIds(project)) superseded.add(`${project}\u0000${id}`);
  }
  const active = live.filter((c) => !superseded.has(`${c.project ?? ""}\u0000${c.id}`));
  if (active.length === 0) return [];
  // keyword overlap ranking; empty query degrades to recency-ish (order kept)
  const terms = String(queryFor ?? "")
    .toLowerCase()
    .split(/[^\p{L}\p{N}_-]+/u)
    .filter((t) => t.length >= 2);
  if (terms.length === 0) return active;
  // Field-weighted overlap (2026-10-26 precision probe): a flat haystack let
  // pages whose BODY merely mentions the topic tie with pages whose TITLE is
  // the topic — "记忆 作用域" surfaced fleet patrol pages that mention memory in
  // passing. Title hits weigh 3, search_keys 2, body 1.
  const scored = active.map((c) => {
    const title = String(c.task ?? "").toLowerCase();
    const keys = c.search_keys.join(" ").toLowerCase();
    const body = String(c.solution ?? "").toLowerCase();
    let score = 0;
    for (const t of terms) {
      if (title.includes(t)) score += 3;
      else if (keys.includes(t)) score += 2;
      else if (body.includes(t)) score += 1;
    }
    return { c, score };
  });
  scored.sort((a, b) => b.score - a.score);
  return scored.filter((x) => x.score > 0).map((x) => x.c);
}

function rankCandidates(root: StoreRoot, projects: string[], queryFor: string): DistillCandidate[] {
  const live: DistillCandidate[] = [];
  for (const project of projects) {
    for (const rel of listCandidateRels(root, project)) {
      const c = readCandidateFile(root, rel);
      if (c) live.push(c);
    }
  }
  return rankLiveCandidates(root, projects, queryFor, live);
}

// Async read path for HTTP /digest and other event-loop callers: a cold wiki
// with thousands of legacy pages must not block the server while reading them.
// Per-project Promise.all keeps deterministic ordering while libuv bounds the
// file I/O concurrency. Sync variants stay for CLI/test callers.
async function rankCandidatesAsync(root: StoreRoot, projects: string[], queryFor: string): Promise<DistillCandidate[]> {
  const live: DistillCandidate[] = [];
  const batchSize = 16;
  for (const project of projects) {
    const rels = await listCandidateRelsAsync(root, project);
    for (let i = 0; i < rels.length; i += batchSize) {
      const batch = rels.slice(i, i + batchSize);
      const candidates = await Promise.all(batch.map((rel) => readCandidateFileAsync(root, rel)));
      for (const c of candidates) {
        if (c) live.push(c);
      }
      // Parsing thousands of YAML frontmatters is CPU work on the main thread.
      // Yield to timers/watchdog between batches so a cold /digest is slow to
      // answer (it still scans), not a multi-second event-loop stall.
      if (i + batchSize < rels.length) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }
  return rankLiveCandidates(root, projects, queryFor, live);
}

export function distillCandidatesDetailed(
  root: StoreRoot,
  projects: string[],
  queryFor: string,
  k = 8,
): DistillCandidatesResult {
  const ranked = rankCandidates(root, projects, queryFor);
  const candidates = ranked.slice(0, k);
  return { candidates, matched: ranked.length, omitted: Math.max(0, ranked.length - candidates.length) };
}

export async function distillCandidatesDetailedAsync(
  root: StoreRoot,
  projects: string[],
  queryFor: string,
  k = 8,
): Promise<DistillCandidatesResult> {
  const ranked = await rankCandidatesAsync(root, projects, queryFor);
  const candidates = ranked.slice(0, k);
  return { candidates, matched: ranked.length, omitted: Math.max(0, ranked.length - candidates.length) };
}

export function distillCandidates(root: StoreRoot, projects: string[], queryFor: string, k = 8): DistillCandidate[] {
  return distillCandidatesDetailed(root, projects, queryFor, k).candidates;
}
