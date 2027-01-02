// Cross-domain memory evaluation matrix (`memory-eval-matrix/1`).
//
// Collects the three report families fd-memory already produces into one
// coverage/matrix view:
//   - LongMemEval-S end-to-end QA (long-term dialogue memory)
//   - memory-domain-eval/1 (finance / legal / erp / content retrieval)
//   - code-memory-eval/1 (code retrieval mechanism ablation)
// It performs no model calls; it is a pure report normalizer so the matrix can
// be rebuilt while a long QA run is in flight.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

export interface EvalMatrixSourceRef {
  file: string;
  sha256: string;
}

export interface EvalMatrixCoverageRow {
  domain: string;
  retrieval: "measured" | "missing";
  answer_qa: "measured" | "missing";
  status: "covered" | "partial" | "missing";
}

export interface EvalMatrixDomainQa {
  file: string;
  sha256: string;
  k: number;
  answer_model: string;
  judge_model: string;
  prompt_versions: Record<string, string>;
  aggregate: {
    questions: number;
    correct: number;
    errors: number;
    judge_unparsed: number;
    qa_accuracy: number | null;
    evidence_hit_rate: number | null;
  };
  domains: Array<{
    domain: string;
    profile: string;
    retrieval_face: string;
    questions: number;
    correct: number;
    errors: number;
    judge_unparsed: number;
    qa_accuracy: number | null;
    evidence_hit_rate: number | null;
  }>;
}

export interface EvalMatrixReport {
  schema: "memory-eval-matrix/1";
  generated_at: string;
  long_memory_qa: {
    file: string;
    sha256: string;
    benchmark: string;
    k: number;
    questions: number;
    correct: number;
    errors: number;
    judge_unparsed: number;
    qa_accuracy: number;
    abstention: { total: number; correct: number; accuracy: number | null };
    evidence_retrieval: { questions: number; hit_at_k: number | null; recall_at_k: number | null };
    by_type: Record<string, { correct: number; total: number; accuracy: number }>;
  } | null;
  domain_qa: EvalMatrixDomainQa | null;
  domain_retrieval: {
    file: string;
    sha256: string;
    k: number;
    retrieval_face: string;
    aggregate: { questions: number; hit_at_1: number; hit_at_k: number; mrr: number; recall_at_k: number };
    domains: Array<{
      domain: string;
      profile: string;
      questions: number;
      hit_at_1: number;
      hit_at_k: number;
      mrr: number;
      recall_at_k: number;
    }>;
  } | null;
  code_retrieval: {
    file: string;
    sha256: string;
    repo: string;
    k: number;
    active_variant: string | null;
    gate: Record<string, unknown>;
    variants: Array<{
      variant: string;
      questions: number;
      hit_at_1: number;
      hit_at_k: number;
      mrr: number;
      ndcg: number;
      recall: number;
      mean_used_tokens: number;
    }>;
  } | null;
  /** Pure-vector paraphrase retrieval face over the five domain recipes. */
  domain_semantic_retrieval: {
    file: string;
    sha256: string;
    k: number;
    retrieval_face: string;
    embedding_model: string;
    aggregate: { questions: number; hit_at_1: number; hit_at_k: number; mrr: number; recall_at_k: number };
    domains: Array<{
      domain: string;
      profile: string;
      pages_embedded: number;
      questions: number;
      hit_at_1: number;
      hit_at_k: number;
      mrr: number;
      recall_at_k: number;
    }>;
  } | null;
  /** Finance time-point restatement / deterministic numeric-recompute benchmark. */
  finance_recompute: {
    file: string;
    sha256: string;
    summary: Record<string, number>;
  } | null;
  /** Synthetic 41-page annual-report + notes corpus: recompute and retrieval faces. */
  finance_notes: {
    file: string;
    sha256: string;
    k: number;
    corpus: { pages: number; cases: number; semantic_cases: number; synthetic: boolean };
    recompute: Record<string, number>;
    retrieval: {
      keyword: EvalMatrixFinanceNotesFace | null;
      semantic: EvalMatrixFinanceNotesFace | null;
    };
  } | null;
  coverage: EvalMatrixCoverageRow[];
  gaps: string[];
}

export const DEFAULT_MATRIX_DOMAINS = [
  "long-memory-dialogue",
  "finance",
  "legal",
  "erp",
  "content",
  "research",
  "code",
];

export interface EvalMatrixFinanceNotesFace {
  profile: string;
  domain: string;
  questions: number;
  hit_at_1: number;
  hit_at_k: number;
  mrr: number;
  recall_at_k: number;
  pages_ingested?: number;
  pages_embedded?: number;
  embedding_model?: string;
}

export interface EvalMatrixInputs {
  longMemoryQa?: { file: string; raw: string };
  domainRetrieval?: { file: string; raw: string };
  domainQa?: { file: string; raw: string };
  codeRetrieval?: { file: string; raw: string };
  domainSemanticRetrieval?: { file: string; raw: string };
  financeRecompute?: { file: string; raw: string };
  financeNotes?: { file: string; raw: string };
  requiredDomains?: string[];
  now?: Date;
}

function sha256(raw: string): string {
  return createHash("sha256").update(raw).digest("hex");
}

function mean(values: number[]): number {
  if (!values.length) return 0;
  return values.reduce((a, b) => a + b, 0) / values.length;
}

function normalizeLongMemoryQa(file: string, raw: string, d: any): EvalMatrixReport["long_memory_qa"] {
  const clean = d?.runs?.clean ?? d?.runs ?? null;
  if (!clean) return null;
  const rows: any[] = Array.isArray(d?.per_question?.clean) ? d.per_question.clean : [];
  const withExpected = rows.filter((r) => Array.isArray(r.expected_paths) && r.expected_paths.length > 0 && Array.isArray(r.retrieved_paths));
  const evidenceRanks = withExpected.map((r) => {
    const got = new Set<string>(r.retrieved_paths.map(String));
    const hits = r.expected_paths.map(String).filter((p: string) => got.has(p)).length;
    return hits / r.expected_paths.length;
  });
  const evidenceHits = withExpected.filter((r) => {
    const got = new Set<string>(r.retrieved_paths.map(String));
    return r.expected_paths.some((p: string) => got.has(p));
  }).length;
  const abstention = clean.abstention ?? {};
  const total = Number(abstention.total ?? 0);
  const correct = Number(abstention.correct ?? 0);
  const questions = Number(clean.questions ?? rows.length ?? 0);
  const correctTotal = Number(clean.correct ?? 0);
  return {
    file,
    sha256: sha256(raw),
    benchmark: String(d.benchmark ?? "LongMemEval-S"),
    k: Number(d.k ?? 0),
    questions,
    correct: correctTotal,
    errors: Number(clean.errors ?? 0),
    judge_unparsed: Number(clean.judge_unparsed ?? 0),
    qa_accuracy: Number(clean.qa_accuracy ?? (questions ? correctTotal / questions : 0)),
    abstention: { total, correct, accuracy: total ? correct / total : null },
    evidence_retrieval: {
      questions: withExpected.length,
      hit_at_k: withExpected.length ? evidenceHits / withExpected.length : null,
      recall_at_k: withExpected.length ? mean(evidenceRanks) : null,
    },
    by_type: clean.by_type ?? {},
  };
}

function normalizeDomainRetrieval(file: string, raw: string, d: any): EvalMatrixReport["domain_retrieval"] {
  if (d?.schema !== "memory-domain-eval-report/1" || !Array.isArray(d.domains)) return null;
  return {
    file,
    sha256: sha256(raw),
    k: Number(d.k ?? 0),
    retrieval_face: String(d.retrieval_face ?? "unknown"),
    aggregate: d.aggregate,
    domains: d.domains.map((x: any) => ({
      domain: String(x.domain),
      profile: String(x.profile),
      questions: Number(x.questions ?? 0),
      hit_at_1: Number(x.hit_at_1 ?? 0),
      hit_at_k: Number(x.hit_at_k ?? 0),
      mrr: Number(x.mrr ?? 0),
      recall_at_k: Number(x.recall_at_k ?? 0),
    })),
  };
}

function normalizeDomainQa(file: string, raw: string, d: any): EvalMatrixReport["domain_qa"] {
  if (d?.schema !== "memory-domain-qa-report/1" || !Array.isArray(d.domains)) return null;
  const summary = (x: any) => ({
    questions: Number(x?.questions ?? 0),
    correct: Number(x?.correct ?? 0),
    errors: Number(x?.errors ?? 0),
    judge_unparsed: Number(x?.judge_unparsed ?? 0),
    qa_accuracy: x?.qa_accuracy == null ? null : Number(x.qa_accuracy),
    evidence_hit_rate: x?.evidence_hit_rate == null ? null : Number(x.evidence_hit_rate),
  });
  return {
    file,
    sha256: sha256(raw),
    k: Number(d.k ?? 0),
    answer_model: String(d.answer_model ?? ""),
    judge_model: String(d.judge_model ?? ""),
    prompt_versions: d.prompt_versions && typeof d.prompt_versions === "object" ? d.prompt_versions : {},
    aggregate: summary(d.aggregate),
    domains: d.domains.map((x: any) => ({
      domain: String(x.domain),
      profile: String(x.profile ?? ""),
      retrieval_face: String(x.retrieval_face ?? "unknown"),
      ...summary(x),
    })),
  };
}

function normalizeCodeRetrieval(file: string, raw: string, d: any): EvalMatrixReport["code_retrieval"] {
  if (d?.schema !== "code-memory-eval/1" || !d.results || typeof d.results !== "object") return null;
  const variants = Object.entries(d.results as Record<string, any[]>).map(([variant, rows]) => {
    const hit1 = rows.map((r) => (typeof r.hit1 === "boolean" ? Number(r.hit1) : Number(r.hit1 ?? 0)));
    const hitK = rows.map((r) => Number(r.hit_k ?? 0));
    const mrr = rows.map((r) => Number(r.mrr ?? 0));
    const ndcg = rows.map((r) => Number(r.ndcg ?? 0));
    const recall = rows.map((r) => Number(r.recall ?? 0));
    const tokens = rows.map((r) => Number(r.used_tokens ?? 0));
    return {
      variant,
      questions: rows.length,
      hit_at_1: mean(hit1),
      hit_at_k: mean(hitK),
      mrr: mean(mrr),
      ndcg: mean(ndcg),
      recall: mean(recall),
      mean_used_tokens: mean(tokens),
    };
  });
  const kept: string[] = Array.isArray(d.gate?.kept_mechanisms) ? d.gate.kept_mechanisms.map(String) : [];
  const active = kept.length
    ? variants.find((v) => kept.every((m) => v.variant.split("+").includes(m)))?.variant ?? null
    : variants[variants.length - 1]?.variant ?? null;
  return {
    file,
    sha256: sha256(raw),
    repo: String(d.repo ?? ""),
    k: Number(d.k ?? 0),
    active_variant: active,
    gate: d.gate ?? {},
    variants,
  };
}

function normalizeDomainSemanticRetrieval(file: string, raw: string, d: any): EvalMatrixReport["domain_semantic_retrieval"] {
  if (d?.schema !== "memory-domain-eval-semantic-report/1" || !Array.isArray(d.domains)) return null;
  return {
    file,
    sha256: sha256(raw),
    k: Number(d.k ?? 0),
    retrieval_face: String(d.retrieval_face ?? "unknown"),
    embedding_model: String(d.embedding_model ?? ""),
    aggregate: d.aggregate,
    domains: d.domains.map((x: any) => ({
      domain: String(x.domain),
      profile: String(x.profile),
      pages_embedded: Number(x.pages_embedded ?? 0),
      questions: Number(x.questions ?? 0),
      hit_at_1: Number(x.hit_at_1 ?? 0),
      hit_at_k: Number(x.hit_at_k ?? 0),
      mrr: Number(x.mrr ?? 0),
      recall_at_k: Number(x.recall_at_k ?? 0),
    })),
  };
}

function normalizeFinanceRecompute(file: string, raw: string, d: any): EvalMatrixReport["finance_recompute"] {
  if (d?.schema !== "finance-recompute-report/1" || !d.summary || typeof d.summary !== "object") return null;
  const summary: Record<string, number> = {};
  for (const [k, v] of Object.entries(d.summary)) {
    if (typeof v === "number" && Number.isFinite(v)) summary[k] = v;
  }
  return { file, sha256: sha256(raw), summary };
}

function normalizeFinanceNotesFace(x: any): EvalMatrixFinanceNotesFace | null {
  if (!x || typeof x !== "object") return null;
  const face: EvalMatrixFinanceNotesFace = {
    profile: String(x.profile ?? ""),
    domain: String(x.domain ?? ""),
    questions: Number(x.questions ?? 0),
    hit_at_1: Number(x.hit_at_1 ?? 0),
    hit_at_k: Number(x.hit_at_k ?? 0),
    mrr: Number(x.mrr ?? 0),
    recall_at_k: Number(x.recall_at_k ?? 0),
  };
  if (typeof x.pages_ingested === "number") face.pages_ingested = x.pages_ingested;
  if (typeof x.pages_embedded === "number") face.pages_embedded = x.pages_embedded;
  if (typeof x.embedding_model === "string" && x.embedding_model) face.embedding_model = x.embedding_model;
  return face;
}

function normalizeFinanceNotes(file: string, raw: string, d: any): EvalMatrixReport["finance_notes"] {
  if (d?.schema !== "finance-notes-report/1" || !d.corpus || !d.recompute || !d.retrieval) return null;
  const recompute: Record<string, number> = {};
  for (const [k, v] of Object.entries(d.recompute.summary ?? {})) {
    if (typeof v === "number" && Number.isFinite(v)) recompute[k] = v;
  }
  const keyword = normalizeFinanceNotesFace(d.retrieval.keyword);
  const semantic = normalizeFinanceNotesFace(d.retrieval.semantic);
  if (!keyword && !semantic) return null;
  return {
    file,
    sha256: sha256(raw),
    k: Number(d.k ?? 0),
    corpus: {
      pages: Number(d.corpus.pages ?? 0),
      cases: Number(d.corpus.cases ?? 0),
      semantic_cases: Number(d.corpus.semantic_cases ?? 0),
      synthetic: d.corpus.synthetic === true,
    },
    recompute,
    retrieval: { keyword, semantic },
  };
}

export function buildEvalMatrix(inputs: EvalMatrixInputs): EvalMatrixReport {
  const parse = (x?: { file: string; raw: string }) => (x ? JSON.parse(x.raw) : null);
  const longMemoryQa = inputs.longMemoryQa
    ? normalizeLongMemoryQa(inputs.longMemoryQa.file, inputs.longMemoryQa.raw, parse(inputs.longMemoryQa))
    : null;
  const domainRetrieval = inputs.domainRetrieval
    ? normalizeDomainRetrieval(inputs.domainRetrieval.file, inputs.domainRetrieval.raw, parse(inputs.domainRetrieval))
    : null;
  const domainQa = inputs.domainQa
    ? normalizeDomainQa(inputs.domainQa.file, inputs.domainQa.raw, parse(inputs.domainQa))
    : null;
  const codeRetrieval = inputs.codeRetrieval
    ? normalizeCodeRetrieval(inputs.codeRetrieval.file, inputs.codeRetrieval.raw, parse(inputs.codeRetrieval))
    : null;
  const domainSemanticRetrieval = inputs.domainSemanticRetrieval
    ? normalizeDomainSemanticRetrieval(inputs.domainSemanticRetrieval.file, inputs.domainSemanticRetrieval.raw, parse(inputs.domainSemanticRetrieval))
    : null;
  const financeRecompute = inputs.financeRecompute
    ? normalizeFinanceRecompute(inputs.financeRecompute.file, inputs.financeRecompute.raw, parse(inputs.financeRecompute))
    : null;
  const financeNotes = inputs.financeNotes
    ? normalizeFinanceNotes(inputs.financeNotes.file, inputs.financeNotes.raw, parse(inputs.financeNotes))
    : null;

  const required = inputs.requiredDomains?.length ? inputs.requiredDomains : DEFAULT_MATRIX_DOMAINS;
  const domainNames = new Set<string>(required);
  for (const d of domainRetrieval?.domains ?? []) domainNames.add(d.domain);
  for (const d of domainQa?.domains ?? []) domainNames.add(d.domain);
  if (longMemoryQa) domainNames.add("long-memory-dialogue");
  if (codeRetrieval) domainNames.add("code");

  const coverage: EvalMatrixCoverageRow[] = [];
  for (const domain of domainNames) {
    let retrieval: EvalMatrixCoverageRow["retrieval"] = "missing";
    let answerQa: EvalMatrixCoverageRow["answer_qa"] = "missing";
    if (domain === "long-memory-dialogue" && longMemoryQa) {
      retrieval = longMemoryQa.evidence_retrieval.questions > 0 ? "measured" : "missing";
      answerQa = longMemoryQa.questions > 0 ? "measured" : "missing";
    } else {
      if (domain === "code" && codeRetrieval) retrieval = "measured";
      else if ((domainRetrieval?.domains ?? []).some((d) => d.domain === domain)) retrieval = "measured";
      if ((domainQa?.domains ?? []).some((d) => d.domain === domain && d.questions > 0)) answerQa = "measured";
    }
    const status: EvalMatrixCoverageRow["status"] =
      retrieval === "measured" && answerQa === "measured" ? "covered" : retrieval === "measured" || answerQa === "measured" ? "partial" : "missing";
    coverage.push({ domain, retrieval, answer_qa: answerQa, status });
  }

  const gaps: string[] = [];
  for (const row of coverage) {
    const missing = [];
    if (row.retrieval === "missing") missing.push("retrieval");
    if (row.answer_qa === "missing") missing.push("answer_qa");
    if (missing.length) gaps.push(`${row.domain}: missing ${missing.join(", ")}`);
  }

  return {
    schema: "memory-eval-matrix/1",
    generated_at: (inputs.now ?? new Date()).toISOString(),
    long_memory_qa: longMemoryQa,
    domain_qa: domainQa,
    domain_retrieval: domainRetrieval,
    code_retrieval: codeRetrieval,
    domain_semantic_retrieval: domainSemanticRetrieval,
    finance_recompute: financeRecompute,
    finance_notes: financeNotes,
    coverage,
    gaps,
  };
}

export interface EvalMatrixPaths {
  longMemoryQa?: string;
  domainRetrieval?: string;
  domainQa?: string;
  codeRetrieval?: string;
  domainSemanticRetrieval?: string;
  financeRecompute?: string;
  financeNotes?: string;
  requiredDomains?: string[];
  now?: Date;
}

export function loadEvalMatrix(paths: EvalMatrixPaths): EvalMatrixReport {
  const read = (file?: string) => (file ? { file, raw: readFileSync(file, "utf8") } : undefined);
  return buildEvalMatrix({
    longMemoryQa: read(paths.longMemoryQa),
    domainRetrieval: read(paths.domainRetrieval),
    domainQa: read(paths.domainQa),
    codeRetrieval: read(paths.codeRetrieval),
    domainSemanticRetrieval: read(paths.domainSemanticRetrieval),
    financeRecompute: read(paths.financeRecompute),
    financeNotes: read(paths.financeNotes),
    requiredDomains: paths.requiredDomains,
    now: paths.now,
  });
}
