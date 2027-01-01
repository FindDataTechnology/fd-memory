// LongMemEval-S error attribution and k=10 retrieval ceiling
// (`longmemeval-error-analysis/1`).
//
// Joins the k=5 end-to-end QA report with the per-question k=5/k=10
// retrieval detail. Every non-abstention wrong answer falls into exactly one
// of four modes:
//   - context_present_answer_wrong : hits_at_5 === 1 (evidence already in the
//     k=5 context, the answer was still wrong);
//   - retrieval_only_at_10        : hits_at_5 !== 1 && hits_at_10 === 1
//     (reachable at k=10, missed at k=5 — the k=10 retrieval upside);
//   - retrieval_miss_k10          : neither k=5 nor k=10 retrieved the answer
//     session (information missing even at k=10);
//   - retrieval_record_missing    : no retrieval record for a non-abstention
//     question (data inconsistency; still counted as wrong).
// Abstention questions (question_id ends with `_abs`) are counted separately
// and never enter the four modes.
//
// This module is pure and offline: it never calls an LLM, never touches the
// network and never fabricates a k=10 QA accuracy. `k10_qa_executed` is always
// false; `k10_retrieval_upside` is a retrieval reachability ceiling only.

export const LONGMEMEVAL_ANALYSIS_SCHEMA = "longmemeval-error-analysis/1";

export type LongMemEvalErrorMode =
  | "retrieval_only_at_10"
  | "retrieval_miss_k10"
  | "context_present_answer_wrong"
  | "retrieval_record_missing";

export const LONGMEMEVAL_ERROR_MODES: readonly LongMemEvalErrorMode[] = [
  "retrieval_only_at_10",
  "retrieval_miss_k10",
  "context_present_answer_wrong",
  "retrieval_record_missing",
];

export interface LongMemEvalQaQuestion {
  question_id: string;
  question_type: string;
  correct: boolean;
  retrieved_paths?: string[];
  expected_paths?: string[];
}

export interface LongMemEvalQaReport {
  dataset_sha256?: string;
  k?: number;
  per_question?: { clean?: LongMemEvalQaQuestion[] };
  runs?: {
    clean?: {
      questions?: number;
      correct?: number;
      wrong?: number;
      abstention?: { total?: number; correct?: number };
    };
  };
}

export interface LongMemEvalRetrievalQuestion {
  question_id?: string;
  question_type?: string;
  question?: string;
  hits_at_5?: number;
  hits_at_10?: number;
  mrr?: number;
  expected_paths?: string[];
  returned_by_k?: Record<string, string[]>;
}

export type LongMemEvalRetrievalQuestionMap = Record<string, LongMemEvalRetrievalQuestion>;

export interface LongMemEvalRetrievalReport {
  dataset_sha256?: string;
  // The current runner writes an array; older fixtures use a question_id-keyed
  // object. Both shapes are accepted.
  per_question?: LongMemEvalRetrievalQuestionMap | LongMemEvalRetrievalQuestion[];
}

export interface LongMemEvalModeCounts {
  retrieval_only_at_10: number;
  retrieval_miss_k10: number;
  context_present_answer_wrong: number;
  retrieval_record_missing: number;
}

export interface LongMemEvalTypeBreakdown extends LongMemEvalModeCounts {
  total: number;
  correct: number;
  wrong: number;
}

export interface LongMemEvalTotals {
  questions: number;
  correct: number;
  wrong: number;
  abstention_questions: number;
  abstention_correct: number;
  abstention_wrong: number;
  non_abstention_questions: number;
  non_abstention_correct: number;
  non_abstention_wrong: number;
}

export interface LongMemEvalSampleCase {
  question_id: string;
  question_type: string;
  question: string;
}

export interface LongMemEvalAnalysis {
  schema: typeof LONGMEMEVAL_ANALYSIS_SCHEMA;
  generated_at: string;
  dataset_sha256_qa: string;
  dataset_sha256_retrieval: string;
  k10_qa_executed: false;
  qa_k: number;
  totals: LongMemEvalTotals;
  by_type: Record<string, LongMemEvalTypeBreakdown>;
  overall_modes: LongMemEvalModeCounts;
  k10_retrieval_upside: { count: number; question_ids: string[] };
  sample_cases: Record<LongMemEvalErrorMode, LongMemEvalSampleCase[]>;
  notes: string[];
}

const SAMPLE_LIMIT = 10;

function emptyModes(): LongMemEvalModeCounts {
  return {
    retrieval_only_at_10: 0,
    retrieval_miss_k10: 0,
    context_present_answer_wrong: 0,
    retrieval_record_missing: 0,
  };
}

function indexRetrieval(
  report: LongMemEvalRetrievalReport,
): Map<string, LongMemEvalRetrievalQuestion> {
  const out = new Map<string, LongMemEvalRetrievalQuestion>();
  const per = report.per_question;
  if (!per) return out;
  const entries: Array<[string, LongMemEvalRetrievalQuestion]> = Array.isArray(per)
    ? per.map((q) => [typeof q.question_id === "string" ? q.question_id : "", q])
    : Object.entries(per);
  for (const [key, q] of entries) {
    const id = typeof q.question_id === "string" && q.question_id ? q.question_id : key;
    if (!id) continue;
    if (out.has(id)) {
      throw new Error(`longmemeval retrieval report has duplicate question_id: ${id}`);
    }
    out.set(id, { ...q, question_id: id });
  }
  return out;
}

function sameStringSet(a: string[] | undefined, b: string[] | undefined): boolean {
  if (!Array.isArray(a) || !Array.isArray(b)) return true;
  if (a.length !== b.length) return false;
  const sa = [...a].map(String).sort();
  const sb = [...b].map(String).sort();
  return sa.every((v, i) => v === sb[i]);
}

/**
 * Join a LongMemEval-S k=5 QA report with its per-question k=5/k=10 retrieval
 * report and return the `longmemeval-error-analysis/1` attribution.
 *
 * Throws when the reports are internally inconsistent (duplicate or missing
 * question ids, totals that do not add up, or runs.clean disagreeing with the
 * per-question rows) so that a mis-aligned report can never be published.
 */
export function analyzeLongMemEval(
  qa: LongMemEvalQaReport,
  retrieval: LongMemEvalRetrievalReport,
  opts: { generatedAt?: string } = {},
): LongMemEvalAnalysis {
  const rows = qa.per_question?.clean;
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("longmemeval analysis requires per_question.clean[] in the QA report");
  }
  const retrievalById = indexRetrieval(retrieval);
  const seen = new Set<string>();

  const totals: LongMemEvalTotals = {
    questions: 0,
    correct: 0,
    wrong: 0,
    abstention_questions: 0,
    abstention_correct: 0,
    abstention_wrong: 0,
    non_abstention_questions: 0,
    non_abstention_correct: 0,
    non_abstention_wrong: 0,
  };
  const byType: Record<string, LongMemEvalTypeBreakdown> = {};
  const overallModes = emptyModes();
  const upsideIds: string[] = [];
  const samples: Record<LongMemEvalErrorMode, LongMemEvalSampleCase[]> = {
    retrieval_only_at_10: [],
    retrieval_miss_k10: [],
    context_present_answer_wrong: [],
    retrieval_record_missing: [],
  };
  let missingRecordTotal = 0;
  let missingRecordCorrect = 0;
  let expectedMismatch = 0;
  const expectedMismatchIds: string[] = [];

  for (const row of rows) {
    const id = typeof row.question_id === "string" ? row.question_id : "";
    if (!id) {
      throw new Error("longmemeval analysis: QA question without question_id");
    }
    if (seen.has(id)) {
      throw new Error(`longmemeval analysis: duplicate QA question_id ${id}`);
    }
    seen.add(id);
    const type = typeof row.question_type === "string" && row.question_type ? row.question_type : "unknown";
    const correct = row.correct === true;

    totals.questions += 1;
    if (correct) totals.correct += 1;
    else totals.wrong += 1;

    let bucket = (byType[type] ??= {
      total: 0,
      correct: 0,
      wrong: 0,
      ...emptyModes(),
    });
    bucket.total += 1;
    if (correct) bucket.correct += 1;
    else bucket.wrong += 1;

    const isAbstention = id.endsWith("_abs");
    if (isAbstention) {
      totals.abstention_questions += 1;
      if (correct) {
        totals.abstention_correct += 1;
      } else {
        totals.abstention_wrong += 1;
      }
      continue;
    }

    totals.non_abstention_questions += 1;
    if (correct) {
      totals.non_abstention_correct += 1;
      continue;
    }
    totals.non_abstention_wrong += 1;

    const record = retrievalById.get(id);
    let mode: LongMemEvalErrorMode;
    if (!record) {
      mode = "retrieval_record_missing";
      missingRecordTotal += 1;
    } else {
      if (record.hits_at_5 === 1) mode = "context_present_answer_wrong";
      else if (record.hits_at_10 === 1) mode = "retrieval_only_at_10";
      else mode = "retrieval_miss_k10";

      if (!sameStringSet(row.expected_paths, record.expected_paths)) {
        expectedMismatch += 1;
        if (expectedMismatchIds.length < SAMPLE_LIMIT) expectedMismatchIds.push(id);
      }
    }
    overallModes[mode] += 1;
    bucket[mode] += 1;
    if (mode === "retrieval_only_at_10") upsideIds.push(id);
    if (samples[mode].length < SAMPLE_LIMIT) {
      samples[mode].push({
        question_id: id,
        question_type: type,
        question: typeof record?.question === "string" ? record.question : "",
      });
    }
  }

  // A non-abstention question that was answered correctly but has no
  // retrieval record is still a data inconsistency worth surfacing.
  for (const row of rows) {
    if (row.correct === true && !row.question_id.endsWith("_abs") && !retrievalById.has(row.question_id)) {
      missingRecordCorrect += 1;
    }
  }

  // ---- identity / consistency guards (fail closed on a mis-aligned report) ----
  if (totals.correct + totals.wrong !== totals.questions) {
    throw new Error(
      `longmemeval analysis: correct+wrong (${totals.correct + totals.wrong}) !== questions (${totals.questions})`,
    );
  }
  if (totals.abstention_questions + totals.non_abstention_questions !== totals.questions) {
    throw new Error("longmemeval analysis: abstention + non-abstention !== questions");
  }
  if (totals.abstention_correct + totals.abstention_wrong !== totals.abstention_questions) {
    throw new Error("longmemeval analysis: abstention correct + wrong !== abstention questions");
  }
  if (totals.non_abstention_correct + totals.non_abstention_wrong !== totals.non_abstention_questions) {
    throw new Error("longmemeval analysis: non-abstention correct + wrong !== non-abstention questions");
  }
  const buckets = Object.values(byType);
  const typeTotal = buckets.reduce((n, b) => n + b.total, 0);
  if (typeTotal !== totals.questions) {
    throw new Error(`longmemeval analysis: by_type total ${typeTotal} !== questions ${totals.questions}`);
  }
  const typeCorrect = buckets.reduce((n, b) => n + b.correct, 0);
  if (typeCorrect !== totals.correct) {
    throw new Error(`longmemeval analysis: by_type correct ${typeCorrect} !== correct ${totals.correct}`);
  }
  const typeWrong = buckets.reduce((n, b) => n + b.wrong, 0);
  if (typeWrong !== totals.wrong) {
    throw new Error(`longmemeval analysis: by_type wrong ${typeWrong} !== wrong ${totals.wrong}`);
  }
  const modeSum = LONGMEMEVAL_ERROR_MODES.reduce((n, m) => n + overallModes[m], 0);
  if (modeSum !== totals.non_abstention_wrong) {
    throw new Error(
      `longmemeval analysis: error modes sum ${modeSum} !== non-abstention wrong ${totals.non_abstention_wrong}`,
    );
  }
  const typeModeSum = buckets.reduce(
    (n, b) => n + LONGMEMEVAL_ERROR_MODES.reduce((k, m) => k + b[m], 0),
    0,
  );
  if (typeModeSum !== totals.non_abstention_wrong) {
    throw new Error(
      `longmemeval analysis: by_type error modes sum ${typeModeSum} !== non-abstention wrong ${totals.non_abstention_wrong}`,
    );
  }
  if (upsideIds.length !== overallModes.retrieval_only_at_10) {
    throw new Error("longmemeval analysis: k10 upside ids disagree with retrieval_only_at_10 count");
  }

  const run = qa.runs?.clean;
  if (run) {
    if (typeof run.questions === "number" && run.questions !== totals.questions) {
      throw new Error(
        `longmemeval analysis: runs.clean.questions (${run.questions}) !== per_question count (${totals.questions})`,
      );
    }
    if (typeof run.correct === "number" && run.correct !== totals.correct) {
      throw new Error(
        `longmemeval analysis: runs.clean.correct (${run.correct}) !== per_question correct (${totals.correct})`,
      );
    }
    if (typeof run.wrong === "number" && run.wrong !== totals.wrong) {
      throw new Error(
        `longmemeval analysis: runs.clean.wrong (${run.wrong}) !== per_question wrong (${totals.wrong})`,
      );
    }
    if (typeof run.abstention?.total === "number" && run.abstention.total !== totals.abstention_questions) {
      throw new Error(
        `longmemeval analysis: runs.clean abstention.total (${run.abstention.total}) !== _abs count (${totals.abstention_questions})`,
      );
    }
    if (typeof run.abstention?.correct === "number" && run.abstention.correct !== totals.abstention_correct) {
      throw new Error(
        `longmemeval analysis: runs.clean abstention.correct (${run.abstention.correct}) !== _abs correct (${totals.abstention_correct})`,
      );
    }
  }

  // ---- notes ----
  const notes: string[] = [];
  notes.push(
    "k10_qa_executed=false：本分析只连接 k=5 端到端 QA 报告与 k=5/10 逐题检索明细；k=10 端到端 QA 尚未运行。" +
      "k10_retrieval_upside 只是“证据在 k=10 才能被检索到”的检索可达上限，不代表 k=10 QA 会答对，也不是 k=10 QA 分数。",
  );
  notes.push(
    `abstention 题（question_id 以 _abs 结尾，共 ${totals.abstention_questions} 题，correct ${totals.abstention_correct} / wrong ${totals.abstention_wrong}）` +
      `单列，不进入 4 类非 abstention 错因统计；总错题 ${totals.wrong} = abstention ${totals.abstention_wrong} + 非 abstention ${totals.non_abstention_wrong}。`,
  );
  if (missingRecordTotal > 0 || missingRecordCorrect > 0) {
    notes.push(
      `检索记录缺失：非 abstention 题中 ${missingRecordTotal} 道错题无 retrieval 记录，归为 retrieval_record_missing（仍计入 wrong）；` +
        `${missingRecordCorrect} 道答对的非 abstention 题无 retrieval 记录（保持 correct，未进入 mode 统计）。`,
    );
  }
  if (expectedMismatch > 0) {
    notes.push(
      `expected_paths 不一致：${expectedMismatch} 道非 abstention 错题在 QA 报告与 retrieval 报告中的 expected_paths 不同` +
        `（${expectedMismatchIds.join(", ")}${expectedMismatch > expectedMismatchIds.length ? " …" : ""}）；分类以 retrieval 的 hits 字段为准。`,
    );
  }
  if (
    qa.dataset_sha256 &&
    retrieval.dataset_sha256 &&
    qa.dataset_sha256 !== retrieval.dataset_sha256
  ) {
    notes.push(
      `dataset_sha256 不一致：QA 报告 ${qa.dataset_sha256}，retrieval 报告 ${retrieval.dataset_sha256}；请确认两份报告是否同一数据集版本。`,
    );
  }

  return {
    schema: LONGMEMEVAL_ANALYSIS_SCHEMA,
    generated_at: opts.generatedAt ?? new Date().toISOString(),
    dataset_sha256_qa: qa.dataset_sha256 ?? "",
    dataset_sha256_retrieval: retrieval.dataset_sha256 ?? "",
    k10_qa_executed: false,
    qa_k: typeof qa.k === "number" ? qa.k : 5,
    totals,
    by_type: byType,
    overall_modes: overallModes,
    k10_retrieval_upside: { count: upsideIds.length, question_ids: upsideIds },
    sample_cases: samples,
    notes,
  };
}
