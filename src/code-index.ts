// Code symbol graph indexer — `code-repo` domain memory (us-mkf-code-memory).
//
// Structural facts are derived from the repository and refreshed per commit:
//   files   — path, sha256, language, relative imports
//   symbols — file / class / function / method / interface / type / enum, with
//             signature, snippet, callee names and referenced identifier names
//   edges   — defines   file → symbol     (top-level symbol lives in file)
//             contains  class → method
//             imports   file → file       (relative specifiers resolved in-repo)
//             calls     symbol → symbol   (callee name resolved against symbols)
//             references symbol → symbol  (identifier mention, non-call)
//
// Parsing is AST-based through @ast-grep/napi (TypeScript / TSX / JavaScript,
// plus dynamically registered Python and Go grammars from @ast-grep/lang-*).
// Incremental by file sha256: unchanged files are skipped, removed files drop
// their symbols and vectors, and edges are rebuilt only when something changed.
// Edges are a rebuildable projection; markdown/wiki truth is untouched.
//
// Symbol vectors reuse the existing page_vectors companion store under
//   code:<repo>@<sym_id>
// so the embed sidecar, kill switch and one-model-per-store guard keep working.

import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { posix as posixPath } from "node:path";
import { Lang, parse, registerDynamicLanguage, type SgNode } from "@ast-grep/napi";
import pythonLang from "@ast-grep/lang-python";
import goLang from "@ast-grep/lang-go";
import type { StoreRoot } from "./store.js";
import type { EmbedFn } from "./profile-recall.js";

registerDynamicLanguage({ python: pythonLang as never, go: goLang as never });

export type CodeSymbolKind = "function" | "class" | "method" | "interface" | "type" | "enum";

export interface CodeSymbol {
  symId: string;
  file: string;
  name: string;
  kind: CodeSymbolKind;
  parent: string;
  startLine: number;
  endLine: number;
  signature: string;
  snippet: string;
  calls: string[];
  refs: string[];
}

export interface ParsedCodeFile {
  path: string;
  language: "typescript" | "tsx" | "javascript" | "python" | "go";
  imports: string[];
  symbols: CodeSymbol[];
}

export interface CodeEdge {
  fromRef: string;
  toRef: string;
  relation: "defines" | "contains" | "imports" | "calls" | "references";
  evidence: string;
}

export interface CodeIndexStats {
  repo: string;
  filesScanned: number;
  filesChanged: number;
  filesUnchanged: number;
  filesRemoved: number;
  symbols: number;
  edges: number;
  vectors: number;
  vectorsSkipped: number;
  /** Set only when `indexCodeRepo` was called with `reembed: true`. */
  reembed?: boolean;
  /** Old `code:<repo>@%` vectors deleted by a successful reembed (0 when aborted or refused). */
  vectorsCleared?: number;
  /** Embedding model a successful reembed wrote (`null` when nothing was written). */
  vectorModel?: string | null;
  /** Why a reembed embedding pass was aborted; the old vectors were left untouched. */
  vectorError?: string;
}

export const CODE_VECTOR_PREFIX = "code:";

/** Vector key for one symbol row (also the page_vectors.page_rel value). */
export function codeVectorKey(repo: string, symId: string): string {
  return `${CODE_VECTOR_PREFIX}${repo}@${symId}`;
}

/**
 * Raised by `indexCodeRepo(..., { reembed: true })` when the store already
 * holds `page_vectors` outside this repo's `code:<repo>@` namespace under a
 * different embedding model. The store is one-model-per-store (see
 * `setPageVectorGuarded`), so writing a second model would make
 * `allPageVectors(model)` silently hide the other rows. The migration is
 * refused before any old code vector is deleted.
 */
export class CodeVectorModelConflictError extends Error {
  readonly code = "code_vector_model_conflict";
  readonly dominantModel: string;
  readonly requestedModel: string;
  constructor(dominantModel: string, requestedModel: string) {
    super(
      `reembed refused: store holds vectors outside code:<repo>@ for model "${dominantModel}" ` +
        `(requested model "${requestedModel}"); old code vectors were kept`,
    );
    this.name = "CodeVectorModelConflictError";
    this.dominantModel = dominantModel;
    this.requestedModel = requestedModel;
  }
}

/** Escape LIKE metacharacters so a repo name with `_` / `%` cannot widen the match. */
function likePrefixPattern(prefix: string): string {
  return prefix.replace(/[\\%_]/g, (m) => `\\${m}`) + "%";
}

/** Count `page_vectors` rows whose page_rel matches an escaped LIKE pattern. */
function countVectorsLike(root: StoreRoot, pattern: string): number {
  const row = root.db.db.prepare("SELECT COUNT(*) AS n FROM page_vectors WHERE page_rel LIKE ? ESCAPE '\\'").get(pattern) as { n: number | string } | undefined;
  return Number(row?.n ?? 0);
}

/** Delete this repo's code vectors only; other repos' code vectors and page vectors are untouched. */
function deleteCodeVectors(root: StoreRoot, pattern: string): number {
  const before = countVectorsLike(root, pattern);
  if (before > 0) {
    root.db.db.prepare("DELETE FROM page_vectors WHERE page_rel LIKE ? ESCAPE '\\'").run(pattern);
    // Bulk delete bypasses dropPageVector; drop decoded vector caches so a
    // cached model-A projection cannot outlive its deleted rows.
    root.db.clearPageVectorCache();
  }
  return before;
}

/**
 * Dominant model among `page_vectors` rows outside this repo's code namespace
 * whose model differs from the one a reembed is about to write; null when no
 * such row exists. Rows already on the requested model do not block.
 */
function conflictingVectorModel(root: StoreRoot, codePattern: string, requestedModel: string): string | null {
  const rows = root.db.db.prepare(
    "SELECT model, COUNT(*) AS n FROM page_vectors WHERE page_rel NOT LIKE ? ESCAPE '\\' AND model <> ? GROUP BY model ORDER BY n DESC, model ASC",
  ).all(codePattern, requestedModel) as Array<{ model: string; n: number | string }>;
  return rows.length > 0 ? String(rows[0].model) : null;
}

function symbolEmbedText(s: CodeSymbol): string {
  return `${s.name}\n${s.signature}\n${s.snippet}`.slice(0, 1800);
}

type PrecomputedCodeVectors =
  | { ok: true; model: string; vectors: Float32Array[] }
  | { ok: false; error: string };

/**
 * Reembed pre-pass: embed every symbol in memory first. Any failed / empty /
 * model-switching batch aborts the whole run so the old vectors are never
 * deleted for a half-finished migration.
 */
async function precomputeCodeVectors(symbols: CodeSymbol[], embed: EmbedFn): Promise<PrecomputedCodeVectors> {
  const batchSize = 32;
  const vectors: Float32Array[] = [];
  let model = "";
  for (let i = 0; i < symbols.length; i += batchSize) {
    const batchNo = Math.floor(i / batchSize) + 1;
    const batch = symbols.slice(i, i + batchSize);
    let res: { vectors: number[][]; model: string; tokens: number };
    try {
      res = await embed(batch.map(symbolEmbedText));
    } catch (e) {
      return { ok: false, error: `embedding batch ${batchNo} failed: ${(e as Error)?.message ?? String(e)}` };
    }
    if (!res || !res.model || !Array.isArray(res.vectors) || res.vectors.length !== batch.length) {
      return { ok: false, error: `embedding batch ${batchNo} returned no usable vectors` };
    }
    if (!model) model = res.model;
    else if (res.model !== model) {
      return { ok: false, error: `embedding model changed mid-run: "${model}" -> "${res.model}"` };
    }
    for (let j = 0; j < batch.length; j++) {
      const vec = res.vectors[j];
      if (!vec || vec.length === 0) return { ok: false, error: `embedding batch ${batchNo} is missing vector ${j}` };
      vectors.push(Float32Array.from(vec));
    }
  }
  return { ok: true, model, vectors };
}

const CODE_EXTENSIONS: Record<string, ParsedCodeFile["language"]> = {
  ".ts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "javascript",
  ".py": "python",
  ".go": "go",
};

const SKIP_DIRS = new Set([
  "node_modules", ".git", "dist", "build", "coverage", ".next", ".nuxt", ".turbo",
  ".cache", "vendor", "target", "__pycache__", ".venv", "venv", ".idea", ".vscode",
  "out", ".output", ".parcel-cache", ".svelte-kit",
]);

const MAX_FILE_BYTES = 512 * 1024;
const MAX_FILES = 4000;
const MAX_SNIPPET = 1200;
const MAX_SIGNATURE = 220;

export function languageOf(file: string): ParsedCodeFile["language"] | null {
  if (file.endsWith(".d.ts")) return null;
  if (file.endsWith(".min.js")) return null;
  const ext = extname(file).toLowerCase();
  return CODE_EXTENSIONS[ext] ?? null;
}

export function discoverRepoFiles(repoDir: string, opts: { maxFiles?: number; maxBytes?: number } = {}): string[] {
  const maxFiles = opts.maxFiles ?? MAX_FILES;
  const maxBytes = opts.maxBytes ?? MAX_FILE_BYTES;
  const out: string[] = [];
  const walk = (dir: string, rel: string): void => {
    if (out.length >= maxFiles) return;
    let entries: Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as Array<{ name: string; isDirectory(): boolean; isFile(): boolean }>;
    } catch {
      return;
    }
    for (const ent of entries) {
      if (out.length >= maxFiles) return;
      const name = String(ent.name);
      const childRel = rel ? `${rel}/${name}` : name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
        walk(resolve(dir, name), childRel);
      } else if (ent.isFile()) {
        if (!languageOf(name)) continue;
        try {
          if (statSync(resolve(dir, name)).size > maxBytes) continue;
        } catch {
          continue;
        }
        out.push(childRel);
      }
    }
  };
  walk(resolve(repoDir), "");
  return out.sort();
}

const kindOf = (n: SgNode | null | undefined): string => (n ? String(n.kind()) : "");

function calleeName(fn: SgNode | null | undefined): string | null {
  if (!fn) return null;
  const kind = kindOf(fn);
  if (kind === "identifier") return fn.text();
  if (kind === "member_expression") {
    const prop = fn.field("property");
    if (prop && kindOf(prop) === "property_identifier") return prop.text();
    return null;
  }
  if (kind === "attribute" || kind === "selector_expression") {
    const prop = fn.field(kind === "attribute" ? "attribute" : "field");
    return prop ? prop.text() : null;
  }
  if (kind === "parenthesized_expression" || kind === "non_null_expression" || kind === "as_expression") {
    return calleeName(fn.namedChildren()[0] ?? null);
  }
  return null;
}

const CALL_STOP = new Set(["if", "for", "while", "switch", "require", "print", "len", "range", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "super", "open", "make", "new", "append", "cap", "copy", "delete", "panic", "recover", "self", "cls"]);

function collectCalls(node: SgNode, language: ParsedCodeFile["language"] = "typescript"): string[] {
  const names = new Set<string>();
  const callKind = language === "python" ? "call" : "call_expression";
  for (const call of node.findAll({ rule: { kind: callKind } })) {
    const name = calleeName(call.field("function"));
    if (name && name.length >= 2) names.add(name);
    if (names.size >= 60) break;
  }
  if (language === "typescript" || language === "tsx" || language === "javascript") {
    for (const nw of node.findAll({ rule: { kind: "new_expression" } })) {
      const ctor = nw.field("constructor");
      if (!ctor) continue;
      const name = kindOf(ctor) === "identifier" ? ctor.text() : calleeName(ctor);
      if (name && name.length >= 2) names.add(name);
      if (names.size >= 60) break;
    }
  }
  for (const stop of CALL_STOP) names.delete(stop);
  return [...names];
}

const REF_STOP = new Set([
  "function", "return", "const", "let", "var", "class", "interface", "type", "enum",
  "export", "import", "from", "async", "await", "this", "true", "false", "null",
  "undefined", "string", "number", "boolean", "void", "any", "unknown", "never",
  "object", "Array", "Promise", "Error", "Record", "Partial", "Readonly", "Map",
  "Set", "Date", "JSON", "Math", "console", "process", "Buffer", "Object",
  // Python / Go keywords and common builtins
  "self", "cls", "def", "lambda", "None", "True", "False", "and", "or", "not", "in", "is",
  "if", "else", "elif", "for", "while", "try", "except", "finally", "with", "as", "pass",
  "break", "continue", "yield", "global", "nonlocal", "assert", "del", "raise", "print",
  "len", "range", "str", "int", "float", "bool", "list", "dict", "set", "tuple", "super", "open",
  "nil", "func", "package", "var", "defer", "go", "select", "case", "default", "chan", "map",
  "struct", "range", "error", "byte", "rune", "uint", "int64", "float64", "make", "new",
]);

const REF_KINDS_BY_LANG: Record<ParsedCodeFile["language"], string[]> = {
  typescript: ["identifier"],
  tsx: ["identifier"],
  javascript: ["identifier"],
  python: ["identifier"],
  go: ["identifier", "type_identifier"],
};

function collectRefs(node: SgNode, selfName: string, calls: string[], language: ParsedCodeFile["language"] = "typescript"): string[] {
  const callSet = new Set(calls);
  const out = new Set<string>();
  for (const refKind of REF_KINDS_BY_LANG[language] ?? ["identifier"]) {
    for (const id of node.findAll({ rule: { kind: refKind } })) {
      const t = id.text();
      if (t.length < 3 || t === selfName || callSet.has(t) || REF_STOP.has(t)) continue;
      // skip the declaration name occurrence itself
      const parent = id.parent();
      if (parent && parent.field("name")?.id() === id.id()) continue;
      out.add(t);
      if (out.size >= 80) break;
    }
    if (out.size >= 80) break;
  }
  return [...out];
}

function lineSpan(node: SgNode): { startLine: number; endLine: number } {
  const r = node.range();
  return { startLine: r.start.line + 1, endLine: r.end.line + 1 };
}

function snippetOf(text: string): string {
  const t = text.trim();
  return t.length > MAX_SNIPPET ? t.slice(0, MAX_SNIPPET) + "\n…" : t;
}

function normSignature(text: string, language: ParsedCodeFile["language"] = "typescript"): string {
  let t = text.replace(/\s+/g, " ").trim();
  if (language === "python") {
    // Drop leading decorators and keep the `def ...:` / `class ...:` header;
    // colons inside annotations are nested in brackets, so cut only at a
    // top-level colon.
    if (t.startsWith("@")) {
      const kw = t.match(/(?:^| )(class|def) /);
      if (kw && kw.index !== undefined) t = t.slice(kw.index).trim();
    }
    let depth = 0;
    let cut = -1;
    for (let i = 0; i < t.length; i++) {
      const ch = t[i];
      if (ch === "(" || ch === "[" || ch === "{") depth++;
      else if (ch === ")" || ch === "]" || ch === "}") depth = Math.max(0, depth - 1);
      else if (ch === ":" && depth === 0) { cut = i; break; }
    }
    if (cut > 0) t = t.slice(0, cut).trim();
  } else {
    const brace = t.indexOf("{");
    if (brace > 0) t = t.slice(0, brace).trim();
    const arrow = t.indexOf("=>");
    if (arrow > 0) t = t.slice(0, arrow + 2).trim();
  }
  if (t.length > MAX_SIGNATURE) t = t.slice(0, MAX_SIGNATURE - 1) + "…";
  return t;
}

function uniqueSymId(base: string, file: string, taken: Set<string>): string {
  if (!taken.has(base)) {
    taken.add(base);
    return base;
  }
  for (let i = 2; i < 100; i++) {
    const id = `${base}~${i}`;
    if (!taken.has(id)) {
      taken.add(id);
      return id;
    }
  }
  const id = `${base}~${file.length}`;
  taken.add(id);
  return id;
}

function symbolFrom(node: SgNode, kind: CodeSymbolKind, file: string, name: string, parent: string, taken: Set<string>, language: ParsedCodeFile["language"] = "typescript"): CodeSymbol | null {
  if (!name) return null;
  const span = lineSpan(node);
  const text = node.text();
  const calls = collectCalls(node, language);
  const refs = collectRefs(node, name, calls, language);
  const base = parent ? `${file}#${parent}.${name}` : `${file}#${name}`;
  return {
    symId: uniqueSymId(base, file, taken),
    file,
    name,
    kind,
    parent,
    startLine: span.startLine,
    endLine: span.endLine,
    signature: normSignature(text, language) || name,
    snippet: snippetOf(text),
    calls,
    refs,
  };
}

function normalizePythonImport(mod: string): string {
  const m = mod.match(/^(\.+)(.*)$/);
  if (!m) return mod;
  const dots = m[1].length;
  const rest = m[2].replace(/\./g, "/");
  if (dots === 1) return rest ? `./${rest}` : "./";
  return `${"../".repeat(dots - 1)}${rest}`;
}

const isPyFunction = (n: SgNode): boolean => kindOf(n) === "function_definition" || kindOf(n) === "async_function_definition";
const isPyClass = (n: SgNode): boolean => kindOf(n) === "class_definition";

/**
 * Parse one TS/JS/TSX/Python/Go file into symbols, callee names, referenced
 * identifiers and import specifiers. AST-based (ast-grep), synchronous.
 */
export function parseCodeFile(relPath: string, source: string): ParsedCodeFile | null {
  const language = languageOf(relPath);
  if (!language) return null;
  let lang: Parameters<typeof parse>[0];
  if (language === "python" || language === "go") {
    lang = language as unknown as Parameters<typeof parse>[0];
  } else {
    lang = (language === "typescript" ? Lang.TypeScript : language === "tsx" ? Lang.Tsx : Lang.JavaScript) as unknown as Parameters<typeof parse>[0];
  }
  let root: SgNode;
  try {
    root = parse(lang, source).root();
  } catch {
    return null;
  }
  const taken = new Set<string>();
  const symbols: CodeSymbol[] = [];
  const seenRanges = new Set<string>();

  const push = (node: SgNode, kind: CodeSymbolKind, name: string, parent = ""): void => {
    const span = lineSpan(node);
    const key = `${span.startLine}:${span.endLine}:${name}`;
    if (seenRanges.has(key)) return;
    seenRanges.add(key);
    const s = symbolFrom(node, kind, relPath, name, parent, taken, language);
    if (s) symbols.push(s);
  };

  if (language === "python") {
    const imports = new Set<string>();
    const top: SgNode[] = [];
    for (const stmt of root.children()) {
      if (kindOf(stmt) === "decorated_definition") {
        for (const ch of stmt.namedChildren()) {
          if (isPyFunction(ch) || isPyClass(ch)) top.push(stmt);
        }
      } else if (isPyFunction(stmt) || isPyClass(stmt)) {
        top.push(stmt);
      }
    }
    for (const stmt of top) {
      const def = kindOf(stmt) === "decorated_definition"
        ? (stmt.namedChildren().find((c) => isPyFunction(c) || isPyClass(c)) ?? stmt)
        : stmt;
      const name = def.field("name")?.text() ?? "";
      if (!name) continue;
      if (isPyClass(def)) {
        push(stmt, "class", name);
        const body = def.field("body") ?? def.namedChildren().find((c) => kindOf(c) === "block") ?? null;
        if (!body) continue;
        for (const member of body.namedChildren()) {
          const mDef = kindOf(member) === "decorated_definition"
            ? (member.namedChildren().find((c) => isPyFunction(c)) ?? null)
            : member;
          if (!mDef || !isPyFunction(mDef)) continue;
          const mName = mDef.field("name")?.text() ?? "";
          if (mName) push(member, "method", mName, name);
        }
      } else if (isPyFunction(def)) {
        push(stmt, "function", name);
      }
    }
    for (const imp of root.findAll({ rule: { kind: "import_statement" } })) {
      const line = imp.text().replace(/\\\r?\n/g, " ").split("\n")[0].trim();
      if (!line.startsWith("import ")) continue;
      for (const part of line.slice(7).split(",")) {
        const mod = part.trim().split(/\s+as\s+/)[0].trim();
        if (mod) imports.add(mod);
      }
    }
    for (const imp of root.findAll({ rule: { kind: "import_from_statement" } })) {
      const line = imp.text().replace(/\\\r?\n/g, " ");
      const m = line.match(/^from\s+([.\w]+)\s+import\b/);
      if (m) imports.add(normalizePythonImport(m[1]));
    }
    return { path: relPath, language, imports: [...imports], symbols };
  }

  if (language === "go") {
    const imports = new Set<string>();
    for (const stmt of root.children()) {
      const k = kindOf(stmt);
      if (k === "function_declaration") {
        const name = stmt.field("name")?.text() ?? "";
        if (name) push(stmt, "function", name);
      } else if (k === "method_declaration") {
        const name = stmt.field("name")?.text() ?? "";
        const recv = (stmt.field("receiver")?.text() ?? "").replace(/\)\s*$/, "");
        const m = recv.match(/([A-Za-z_]\w*)\s*$/);
        const parent = m?.[1] ?? "";
        if (name) push(stmt, "method", name, parent);
      } else if (k === "type_declaration") {
        for (const spec of stmt.findAll({ rule: { kind: "type_spec" } })) {
          const name = spec.field("name")?.text() ?? "";
          if (!name) continue;
          const typeKind = kindOf(spec.field("type"));
          const sk: CodeSymbolKind = typeKind === "struct_type" ? "class" : typeKind === "interface_type" ? "interface" : "type";
          push(spec, sk, name);
        }
      }
    }
    for (const imp of root.findAll({ rule: { kind: "import_declaration" } })) {
      for (const m of imp.text().matchAll(/"([^"]+)"/g)) imports.add(m[1]);
    }
    return { path: relPath, language, imports: [...imports], symbols };
  }

  const TOP_KINDS: Record<string, CodeSymbolKind> = {
    function_declaration: "function",
    generator_function_declaration: "function",
    class_declaration: "class",
    abstract_class_declaration: "class",
    interface_declaration: "interface",
    type_alias_declaration: "type",
    enum_declaration: "enum",
  };
  const topNodes: SgNode[] = [];
  for (const stmt of root.children()) {
    if (kindOf(stmt) === "export_statement") {
      for (const ch of stmt.children()) topNodes.push(ch);
    } else {
      topNodes.push(stmt);
    }
  }
  for (const node of topNodes) {
    const symKind = TOP_KINDS[kindOf(node)];
    if (!symKind) continue;
    const name = node.field("name")?.text() ?? "";
    if (name) push(node, symKind, name);
  }

  // const foo = (...) => ... / const foo = function (...) {}
  for (const decl of root.findAll({ rule: { kind: "variable_declarator" } })) {
    const value = decl.field("value");
    if (!value) continue;
    if (!["arrow_function", "function_expression", "function"].includes(kindOf(value))) continue;
    const stmt = decl.parent();
    const holder = stmt?.parent();
    const top = holder && (kindOf(holder) === "program" || (kindOf(holder) === "export_statement" && kindOf(holder.parent()) === "program"));
    if (!top || !stmt) continue;
    const name = decl.field("name")?.text() ?? "";
    if (!name || !/^[A-Za-z_$][\w$]*$/.test(name)) continue;
    // For `export const foo = ...` keep the export statement span; for a plain
    // top-level `const foo = ...` use the declaration, not the whole program.
    push(kindOf(holder) === "export_statement" ? holder! : stmt, "function", name);
  }

  // Methods belong to their class (class → contains → method).
  const classKinds = new Set(["class_declaration", "abstract_class_declaration"]);
  for (const cls of topNodes.filter((n) => classKinds.has(kindOf(n)))) {
    const clsName = cls.field("name")?.text() ?? "";
    if (!clsName) continue;
    for (const m of cls.findAll({ rule: { kind: "method_definition" } })) {
      const owner = m.ancestors().find((a) => classKinds.has(kindOf(a)));
      if (owner?.id() !== cls.id()) continue;
      const mName = m.field("name")?.text() ?? "";
      if (!mName || mName === "constructor") continue;
      push(m, "method", mName, clsName);
    }
  }

  const imports = new Set<string>();
  for (const imp of root.findAll({ rule: { kind: "import_statement" } })) {
    const src = imp.field("source")?.text() ?? "";
    const spec = src.replace(/^['"`]|['"`]$/g, "");
    if (spec) imports.add(spec);
  }
  for (const exp of root.findAll({ rule: { kind: "export_statement" } })) {
    const src = exp.field("source")?.text() ?? "";
    const spec = src.replace(/^['"`]|['"`]$/g, "");
    if (spec) imports.add(spec);
  }

  return { path: relPath, language, imports: [...imports], symbols };
}

/** Resolve a relative import specifier to a file that exists in the indexed set. */
export function resolveImport(fromFile: string, spec: string, fileSet: Set<string>): string | null {
  if (!spec) return null;
  const fromExt = extname(fromFile).toLowerCase();
  const clean = spec.split("?")[0].split("#")[0];

  if (fromExt === ".go") {
    // Go imports are module-qualified; match the longest repo directory whose
    // path is a suffix of the import path (works without reading go.mod).
    const dirs = new Map<string, string>();
    for (const f of fileSet) {
      if (!f.endsWith(".go") || f.endsWith("_test.go")) continue;
      const dir = posixPath.dirname(f);
      if (!dir || dir === ".") continue;
      if (spec === dir || spec.endsWith("/" + dir)) {
        const prev = dirs.get(dir);
        if (!prev || f < prev) dirs.set(dir, f);
      }
    }
    const matches = [...dirs.entries()].sort((a, b) => b[0].length - a[0].length || a[1].localeCompare(b[1]));
    return matches[0]?.[1] ?? null;
  }

  if (fromExt === ".py") {
    const candidates: string[] = [];
    if (clean.startsWith(".")) {
      const base = posixPath.normalize(posixPath.join(posixPath.dirname(fromFile), clean));
      if (!base.startsWith("../")) {
        candidates.push(base, `${base}.py`, `${base}/__init__.py`);
      }
    } else {
      const rel = clean.replace(/\./g, "/");
      candidates.push(`${rel}.py`, `${rel}/__init__.py`);
    }
    for (const c of candidates) {
      if (fileSet.has(c)) return c;
    }
    return null;
  }

  if (!clean.startsWith(".")) return null;
  let base = posixPath.normalize(posixPath.join(posixPath.dirname(fromFile), clean));
  if (base.startsWith("../")) return null;
  const exts = [".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"];
  const candidates: string[] = [];
  const m = base.match(/^(.*)\.(js|mjs|cjs|jsx)$/);
  if (m) {
    for (const e of exts) candidates.push(m[1] + e);
  }
  candidates.push(base);
  for (const e of exts) candidates.push(base + e);
  for (const e of exts) candidates.push(`${base}/index${e}`);
  for (const c of candidates) {
    if (fileSet.has(c)) return c;
  }
  return null;
}

export const symRef = (symId: string): string => `sym:${symId}`;
export const fileRef = (path: string): string => `file:${path}`;

/**
 * Build all edges for a repo from its files + symbols. Pure function so the
 * graph projection can be unit-tested and rebuilt deterministically.
 */
export function buildCodeEdges(
  files: Array<{ path: string; imports: string[] }>,
  symbols: CodeSymbol[],
): CodeEdge[] {
  const edges = new Map<string, CodeEdge>();
  const add = (fromRef: string, toRef: string, relation: CodeEdge["relation"], evidence: string): void => {
    if (!fromRef || !toRef) return;
    const key = `${fromRef}\u0000${toRef}\u0000${relation}`;
    if (edges.has(key)) return;
    edges.set(key, { fromRef, toRef, relation, evidence: evidence.slice(0, 160) });
  };
  const fileSet = new Set(files.map((f) => f.path));
  const byName = new Map<string, CodeSymbol[]>();
  for (const s of symbols) {
    const list = byName.get(s.name) ?? [];
    list.push(s);
    byName.set(s.name, list);
  }
  const classSym = new Map<string, string>();
  for (const s of symbols) {
    if (s.kind === "class") classSym.set(`${s.file}#${s.name}`, s.symId);
  }

  for (const s of symbols) {
    if (!s.parent) add(fileRef(s.file), symRef(s.symId), "defines", s.kind);
    if (s.kind === "method") {
      const cls = classSym.get(`${s.file}#${s.parent}`);
      if (cls) add(symRef(cls), symRef(s.symId), "contains", s.parent);
    }
  }

  for (const f of files) {
    for (const spec of f.imports) {
      const target = resolveImport(f.path, spec, fileSet);
      if (target) add(fileRef(f.path), fileRef(target), "imports", spec);
    }
  }

  for (const s of symbols) {
    let added = 0;
    const callSet = new Set(s.calls);
    for (const callee of s.calls) {
      const cands = (byName.get(callee) ?? []).filter(
        (c) => c.symId !== s.symId && (c.kind === "function" || c.kind === "method" || c.kind === "class"),
      );
      // Same-file callees first, then lexical order — deterministic, capped.
      cands.sort((a, b) => Number(b.file === s.file) - Number(a.file === s.file) || a.symId.localeCompare(b.symId));
      for (const c of cands.slice(0, 3)) {
        add(symRef(s.symId), symRef(c.symId), "calls", callee);
        added++;
      }
      if (added >= 50) break;
    }
    for (const ref of s.refs) {
      if (callSet.has(ref)) continue;
      const cands = (byName.get(ref) ?? []).filter(
        (c) => c.symId !== s.symId && ["function", "method", "class", "type", "interface", "enum"].includes(c.kind),
      );
      if (cands.length === 0) continue;
      cands.sort((a, b) => Number(b.file === s.file) - Number(a.file === s.file) || a.symId.localeCompare(b.symId));
      for (const c of cands.slice(0, 2)) {
        add(symRef(s.symId), symRef(c.symId), "references", ref);
        added++;
      }
      if (added >= 60) break;
    }
  }

  return [...edges.values()].sort((a, b) =>
    a.fromRef.localeCompare(b.fromRef) || a.relation.localeCompare(b.relation) || a.toRef.localeCompare(b.toRef),
  );
}

function sha256(buf: Buffer): string {
  return createHash("sha256").update(buf).digest("hex");
}

interface StoredSymbolRow {
  sym_id: string;
  file: string;
  name: string;
  kind: string;
  parent: string;
  start_line: number;
  end_line: number;
  signature: string;
  snippet: string;
  calls: string;
  refs: string;
}

function rowToSymbol(r: StoredSymbolRow): CodeSymbol {
  const parseList = (s: string): string[] => {
    try {
      const v = JSON.parse(s);
      return Array.isArray(v) ? v.map(String) : [];
    } catch {
      return [];
    }
  };
  return {
    symId: r.sym_id,
    file: r.file,
    name: r.name,
    kind: r.kind as CodeSymbolKind,
    parent: r.parent,
    startLine: Number(r.start_line),
    endLine: Number(r.end_line),
    signature: r.signature,
    snippet: r.snippet,
    calls: parseList(r.calls),
    refs: parseList(r.refs),
  };
}

/** Load indexed symbols for one repo (optionally filtered by file). */
export function loadCodeSymbols(root: StoreRoot, repo: string, file?: string): CodeSymbol[] {
  const rows = file
    ? (root.db.db.prepare("SELECT sym_id, file, name, kind, parent, start_line, end_line, signature, snippet, calls, refs FROM code_symbols WHERE repo=? AND file=? ORDER BY sym_id").all(repo, file) as unknown as StoredSymbolRow[])
    : (root.db.db.prepare("SELECT sym_id, file, name, kind, parent, start_line, end_line, signature, snippet, calls, refs FROM code_symbols WHERE repo=? ORDER BY sym_id").all(repo) as unknown as StoredSymbolRow[]);
  return rows.map(rowToSymbol);
}

/**
 * Index (or incrementally refresh) one repository into the root's code graph.
 *
 * `reembed: true` re-embeds every stored symbol of the repo (unchanged files
 * included) and is all-or-nothing: all batches are computed in memory first,
 * then the repo's old `code:<repo>@%` vectors are deleted and replaced. A
 * failed batch keeps the old vectors and reports `vectorError`; a store that
 * already holds vectors for another model outside `code:<repo>@` throws
 * `CodeVectorModelConflictError` before anything is deleted.
 */
export async function indexCodeRepo(
  root: StoreRoot,
  repoDir: string,
  opts: { repo?: string; embed?: EmbedFn | null; now?: Date; maxFiles?: number; maxBytes?: number; reembed?: boolean } = {},
): Promise<CodeIndexStats> {
  const abs = resolve(repoDir);
  const repo = opts.repo?.trim() || basename(abs);
  const reembed = opts.reembed === true;
  const nowIso = (opts.now ?? new Date()).toISOString();
  const stats: CodeIndexStats = {
    repo, filesScanned: 0, filesChanged: 0, filesUnchanged: 0, filesRemoved: 0,
    symbols: 0, edges: 0, vectors: 0, vectorsSkipped: 0,
  };
  if (reembed) stats.reembed = true;

  const existing = new Map<string, string>();
  for (const r of root.db.db.prepare("SELECT path, sha FROM code_files WHERE repo=?").all(repo) as Array<{ path: string; sha: string }>) {
    existing.set(String(r.path), String(r.sha));
  }

  const files = discoverRepoFiles(abs, { maxFiles: opts.maxFiles, maxBytes: opts.maxBytes });
  stats.filesScanned = files.length;
  const present = new Set(files);

  const changed: Array<{ rel: string; sha: string; buf: Buffer }> = [];
  for (const rel of files) {
    let buf: Buffer;
    try {
      buf = readFileSync(resolve(abs, rel));
    } catch {
      continue;
    }
    const sha = sha256(buf);
    if (existing.get(rel) === sha) {
      stats.filesUnchanged++;
      continue;
    }
    changed.push({ rel, sha, buf });
  }
  const removed = [...existing.keys()].filter((p) => !present.has(p));

  const insertSym = root.db.db.prepare(
    "INSERT INTO code_symbols (repo, sym_id, file, name, kind, parent, start_line, end_line, signature, snippet, calls, refs, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
  );
  const upsertFile = root.db.db.prepare(
    "INSERT INTO code_files (repo, path, sha, language, imports, indexed_at) VALUES (?,?,?,?,?,?) ON CONFLICT(root_key, repo, path) DO UPDATE SET sha=excluded.sha, language=excluded.language, imports=excluded.imports, indexed_at=excluded.indexed_at",
  );
  const delSymFile = root.db.db.prepare("DELETE FROM code_symbols WHERE repo=? AND file=?");
  const delFile = root.db.db.prepare("DELETE FROM code_files WHERE repo=? AND path=?");
  const oldSymIds = root.db.db.prepare("SELECT sym_id FROM code_symbols WHERE repo=? AND file=?");

  const embedQueue: CodeSymbol[] = [];

  // A reembed that has an embedder keeps every old code vector until the
  // atomic clear-after-precompute step below: a failed batch must leave the
  // store exactly as it was, changed and removed files included.
  const deferVectorDrop = reembed && !!opts.embed;
  const dropVectorsForFile = (rel: string): void => {
    if (deferVectorDrop) return;
    for (const r of oldSymIds.all(repo, rel) as Array<{ sym_id: string }>) {
      try { root.db.dropPageVector(codeVectorKey(repo, String(r.sym_id))); } catch { /* best effort */ }
    }
  };

  for (const p of removed) {
    dropVectorsForFile(p);
    delSymFile.run(repo, p);
    delFile.run(repo, p);
    stats.filesRemoved++;
  }

  for (const c of changed) {
    const parsed = parseCodeFile(c.rel, c.buf.toString("utf8"));
    if (!parsed) continue;
    dropVectorsForFile(c.rel);
    delSymFile.run(repo, c.rel);
    upsertFile.run(repo, c.rel, c.sha, parsed.language, JSON.stringify(parsed.imports), nowIso);
    for (const s of parsed.symbols) {
      insertSym.run(repo, s.symId, s.file, s.name, s.kind, s.parent, s.startLine, s.endLine, s.signature, s.snippet, JSON.stringify(s.calls), JSON.stringify(s.refs), nowIso);
      embedQueue.push(s);
    }
    stats.filesChanged++;
    stats.symbols += parsed.symbols.length;
  }

  if (stats.filesChanged > 0 || stats.filesRemoved > 0) {
    // Rebuild the graph projection from the full stored snapshot.
    const fileRows = root.db.db.prepare("SELECT path, imports FROM code_files WHERE repo=? ORDER BY path").all(repo) as Array<{ path: string; imports: string }>;
    const parsedFiles = fileRows.map((r) => {
      let imports: string[] = [];
      try { const v = JSON.parse(String(r.imports)); if (Array.isArray(v)) imports = v.map(String); } catch { /* empty */ }
      return { path: String(r.path), imports };
    });
    const allSymbols = loadCodeSymbols(root, repo);
    const edges = buildCodeEdges(parsedFiles, allSymbols);
    root.db.db.prepare("DELETE FROM code_edges WHERE repo=?").run(repo);
    const insEdge = root.db.db.prepare("INSERT INTO code_edges (repo, from_ref, to_ref, relation, evidence) VALUES (?,?,?,?,?) ON CONFLICT(root_key, repo, from_ref, to_ref, relation) DO NOTHING");
    for (const e of edges) insEdge.run(repo, e.fromRef, e.toRef, e.relation, e.evidence);
    stats.edges = edges.length;
  } else {
    const row = root.db.db.prepare("SELECT COUNT(*) AS n FROM code_edges WHERE repo=?").get(repo) as { n: number };
    stats.edges = Number(row?.n ?? 0);
  }

  const codePattern = likePrefixPattern(`${CODE_VECTOR_PREFIX}${repo}@`);
  if (reembed) {
    stats.vectorsCleared = 0;
    stats.vectorModel = null;
    if (opts.embed) {
      // Reembed ignores the sha-incremental skip: every symbol the repo has
      // now — unchanged files included — goes into the embedding queue.
      const targets = loadCodeSymbols(root, repo);
      if (targets.length === 0) {
        // The repo is empty now; its stale code vectors are still dropped.
        stats.vectorsCleared = deleteCodeVectors(root, codePattern);
      } else {
        const pre = await precomputeCodeVectors(targets, opts.embed);
        if (!pre.ok) {
          stats.vectorsSkipped += targets.length;
          stats.vectorError = pre.error;
          return stats;
        }
        const conflict = conflictingVectorModel(root, codePattern, pre.model);
        if (conflict) throw new CodeVectorModelConflictError(conflict, pre.model);
        stats.vectorsCleared = deleteCodeVectors(root, codePattern);
        stats.vectorModel = pre.model;
        for (let i = 0; i < targets.length; i++) {
          const guard = root.db.setPageVectorGuarded(codeVectorKey(repo, targets[i].symId), pre.model, pre.vectors[i], { policy: "reject" });
          if (guard.written) stats.vectors++;
          else stats.vectorsSkipped++;
        }
      }
    }
  } else if (opts.embed && embedQueue.length > 0) {
    const batchSize = 32;
    for (let i = 0; i < embedQueue.length; i += batchSize) {
      const batch = embedQueue.slice(i, i + batchSize);
      const texts = batch.map(symbolEmbedText);
      let res: { vectors: number[][]; model: string; tokens: number };
      try {
        res = await opts.embed(texts);
      } catch {
        stats.vectorsSkipped += batch.length;
        continue;
      }
      if (!res.model || !Array.isArray(res.vectors)) {
        stats.vectorsSkipped += batch.length;
        continue;
      }
      for (let j = 0; j < batch.length; j++) {
        const vec = res.vectors[j];
        if (!vec || vec.length === 0) { stats.vectorsSkipped++; continue; }
        const guard = root.db.setPageVectorGuarded(codeVectorKey(repo, batch[j].symId), res.model, Float32Array.from(vec), { policy: "reject" });
        if (guard.written) stats.vectors++;
        else stats.vectorsSkipped++;
      }
    }
  }

  return stats;
}
