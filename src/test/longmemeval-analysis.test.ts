// LongMemEval-S error attribution (`longmemeval-error-analysis/1`).
// Two layers: a synthetic 8-question fixture that exercises every error mode
// plus abstention, and the real committed LongMemEval-S QA + retrieval
// reports that pin 500 / 342 / 158 / 30 and the counting identities.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  analyzeLongMemEval,
  LONGMEMEVAL_ERROR_MODES,
  type LongMemEvalAnalysis,
  type LongMemEvalQaReport,
  type LongMemEvalRetrievalQuestion,
  type LongMemEvalRetrievalReport,
} from "../longmemeval-analysis.js";

const QA_PATH = fileURLToPath(new URL("../../bench/longmemeval-s-qa-report.json", import.meta.url));
const RETRIEVAL_PATH = fileURLToPath(new URL("../../bench/longmemeval-s-report.json", import.meta.url));

function sumModes(a: LongMemEvalAnalysis): number {
  return LONGMEMEVAL_ERROR_MODES.reduce((n, m) => n + a.overall_modes[m], 0);
}

function sumsByType(a: LongMemEvalAnalysis, field: "total" | "correct" | "wrong"): number {
  return Object.values(a.by_type).reduce((n, b) => n + b[field], 0);
}

function syntheticReports(): { qa: LongMemEvalQaReport; retrieval: LongMemEvalRetrievalReport } {
  const qa: LongMemEvalQaReport = {
    dataset_sha256: "synthetic-qa-sha",
    k: 5,
    runs: { clean: { questions: 8, correct: 4, wrong: 4 } },
    per_question: {
      clean: [
        { question_id: "q1", question_type: "single-session-user", correct: true },
        { question_id: "q2", question_type: "single-session-user", correct: true },
        { question_id: "q3", question_type: "multi-session", correct: true },
        { question_id: "q4_abs", question_type: "multi-session", correct: true },
        { question_id: "q5_abs", question_type: "knowledge-update", correct: false },
        { question_id: "q6", question_type: "temporal-reasoning", correct: false },
        { question_id: "q7", question_type: "temporal-reasoning", correct: false },
        { question_id: "q8", question_type: "knowledge-update", correct: false },
      ],
    },
  };
  const retrievalPerQuestion: Record<string, LongMemEvalRetrievalQuestion> = {
    q1: { question_id: "q1", question_type: "single-session-user", question: "q1 question", hits_at_5: 1, hits_at_10: 1 },
    q2: { question_id: "q2", question_type: "single-session-user", question: "q2 question", hits_at_5: 1, hits_at_10: 1 },
    q3: { question_id: "q3", question_type: "multi-session", question: "q3 question", hits_at_5: 0, hits_at_10: 1 },
    q6: { question_id: "q6", question_type: "temporal-reasoning", question: "q6 question", hits_at_5: 0, hits_at_10: 1 },
    q7: { question_id: "q7", question_type: "temporal-reasoning", question: "q7 question", hits_at_5: 0, hits_at_10: 0 },
    q8: { question_id: "q8", question_type: "knowledge-update", question: "q8 question", hits_at_5: 1, hits_at_10: 1 },
  };
  const retrieval: LongMemEvalRetrievalReport = {
    dataset_sha256: "synthetic-retrieval-sha",
    per_question: retrievalPerQuestion,
  };
  return { qa, retrieval };
}

test("analyzeLongMemEval classifies a synthetic 8-question report into the 4 modes and keeps every identity", () => {
  const { qa, retrieval } = syntheticReports();
  const a = analyzeLongMemEval(qa, retrieval, { generatedAt: "2027-01-01T00:00:00.000Z" });

  assert.equal(a.schema, "longmemeval-error-analysis/1");
  assert.equal(a.generated_at, "2027-01-01T00:00:00.000Z");
  assert.equal(a.k10_qa_executed, false);
  assert.equal(a.qa_k, 5);
  assert.equal(a.dataset_sha256_qa, "synthetic-qa-sha");
  assert.equal(a.dataset_sha256_retrieval, "synthetic-retrieval-sha");

  // totals: 4 correct (1 abstention correct) + 4 wrong (1 abstention wrong + 3 non-abstention wrong)
  assert.deepEqual(a.totals, {
    questions: 8,
    correct: 4,
    wrong: 4,
    abstention_questions: 2,
    abstention_correct: 1,
    abstention_wrong: 1,
    non_abstention_questions: 6,
    non_abstention_correct: 3,
    non_abstention_wrong: 3,
  });
  assert.equal(a.totals.correct + a.totals.wrong, a.totals.questions);
  assert.equal(sumsByType(a, "total"), 8);
  assert.equal(sumsByType(a, "correct"), 4);
  assert.equal(sumsByType(a, "wrong"), 4);

  // modes: one of each non-abstention error class; abstention never enters a mode
  assert.deepEqual(a.overall_modes, {
    retrieval_only_at_10: 1,
    retrieval_miss_k10: 1,
    context_present_answer_wrong: 1,
    retrieval_record_missing: 0,
  });
  assert.equal(sumModes(a), a.totals.non_abstention_wrong);
  assert.deepEqual(a.k10_retrieval_upside, { count: 1, question_ids: ["q6"] });
  assert.equal(a.k10_retrieval_upside.count, a.overall_modes.retrieval_only_at_10);

  // by_type keeps total/correct/wrong over all questions of that type (abstention included)
  assert.deepEqual(a.by_type["single-session-user"], {
    total: 2,
    correct: 2,
    wrong: 0,
    retrieval_only_at_10: 0,
    retrieval_miss_k10: 0,
    context_present_answer_wrong: 0,
    retrieval_record_missing: 0,
  });
  assert.deepEqual(a.by_type["multi-session"], {
    total: 2,
    correct: 2,
    wrong: 0,
    retrieval_only_at_10: 0,
    retrieval_miss_k10: 0,
    context_present_answer_wrong: 0,
    retrieval_record_missing: 0,
  });
  assert.equal(a.by_type["knowledge-update"].total, 2);
  assert.equal(a.by_type["knowledge-update"].wrong, 2);
  assert.equal(a.by_type["knowledge-update"].context_present_answer_wrong, 1);
  assert.equal(a.by_type["knowledge-update"].retrieval_record_missing, 0);
  assert.equal(a.by_type["temporal-reasoning"].wrong, 2);
  assert.equal(a.by_type["temporal-reasoning"].retrieval_only_at_10, 1);
  assert.equal(a.by_type["temporal-reasoning"].retrieval_miss_k10, 1);

  // samples carry the question text from the retrieval report
  assert.deepEqual(a.sample_cases.retrieval_only_at_10, [
    { question_id: "q6", question_type: "temporal-reasoning", question: "q6 question" },
  ]);
  assert.deepEqual(a.sample_cases.retrieval_miss_k10, [
    { question_id: "q7", question_type: "temporal-reasoning", question: "q7 question" },
  ]);
  assert.deepEqual(a.sample_cases.context_present_answer_wrong, [
    { question_id: "q8", question_type: "knowledge-update", question: "q8 question" },
  ]);
  assert.deepEqual(a.sample_cases.retrieval_record_missing, []);

  // honest scope is stated in the notes
  assert.ok(a.notes.some((n) => n.includes("k10_qa_executed=false") && n.includes("不代表 k=10 QA 会答对")));
});

test("analyzeLongMemEval counts a non-abstention wrong answer with no retrieval record as retrieval_record_missing", () => {
  const qa: LongMemEvalQaReport = {
    per_question: {
      clean: [
        { question_id: "ok1", question_type: "multi-session", correct: true },
        { question_id: "lost1", question_type: "multi-session", correct: false },
        { question_id: "abs1_abs", question_type: "multi-session", correct: false },
      ],
    },
  };
  const retrieval: LongMemEvalRetrievalReport = {
    per_question: {
      ok1: { question_type: "multi-session", question: "ok1 question", hits_at_5: 1, hits_at_10: 1 },
    },
  };
  const a = analyzeLongMemEval(qa, retrieval);
  assert.equal(a.totals.questions, 3);
  assert.equal(a.totals.wrong, 2);
  assert.equal(a.totals.abstention_wrong, 1);
  assert.equal(a.totals.non_abstention_wrong, 1);
  assert.equal(a.overall_modes.retrieval_record_missing, 1);
  assert.equal(sumModes(a), 1);
  assert.deepEqual(a.by_type["multi-session"], {
    total: 3,
    correct: 1,
    wrong: 2,
    retrieval_only_at_10: 0,
    retrieval_miss_k10: 0,
    context_present_answer_wrong: 0,
    retrieval_record_missing: 1,
  });
  assert.deepEqual(a.k10_retrieval_upside, { count: 0, question_ids: [] });
  assert.ok(a.notes.some((n) => n.includes("retrieval_record_missing")));
});

test("analyzeLongMemEval accepts the retrieval per_question list shape and rejects reports that disagree", () => {
  const { qa, retrieval } = syntheticReports();
  const asList: LongMemEvalRetrievalReport = {
    ...retrieval,
    per_question: Object.values(retrieval.per_question as Record<string, LongMemEvalRetrievalQuestion>),
  };
  const fromMap = analyzeLongMemEval(qa, retrieval, { generatedAt: "t" });
  const fromList = analyzeLongMemEval(qa, asList, { generatedAt: "t" });
  assert.deepEqual(fromList, fromMap);

  // runs.clean totals that disagree with per_question rows must throw
  const broken: LongMemEvalQaReport = { ...qa, runs: { clean: { questions: 8, correct: 5, wrong: 3 } } };
  assert.throws(() => analyzeLongMemEval(broken, retrieval), /runs\.clean\.correct/);

  // a QA row counted twice must throw
  const dup: LongMemEvalQaReport = {
    ...qa,
    runs: undefined,
    per_question: { clean: [...(qa.per_question?.clean ?? []), { question_id: "q1", question_type: "single-session-user", correct: true }] },
  };
  assert.throws(() => analyzeLongMemEval(dup, retrieval), /duplicate QA question_id/);
});

test("analyzeLongMemEval joins the real LongMemEval-S k=5 QA report with the k=5/10 retrieval report", () => {
  const qa = JSON.parse(readFileSync(QA_PATH, "utf8")) as LongMemEvalQaReport & {
    runs?: { clean?: { questions?: number; correct?: number; abstention?: { total?: number; correct?: number } } };
  };
  const retrieval = JSON.parse(readFileSync(RETRIEVAL_PATH, "utf8")) as LongMemEvalRetrievalReport;
  const a = analyzeLongMemEval(qa, retrieval, { generatedAt: "2027-01-01T00:00:00.000Z" });

  assert.equal(a.schema, "longmemeval-error-analysis/1");
  assert.equal(a.k10_qa_executed, false);
  assert.equal(a.qa_k, 5);

  // the pinned facts come from the committed reports themselves
  assert.equal(a.totals.questions, 500);
  assert.equal(a.totals.correct, 342);
  assert.equal(a.totals.wrong, 158);
  assert.equal(a.totals.abstention_questions, 30);
  assert.equal(a.totals.abstention_correct, 25);
  assert.equal(a.totals.abstention_wrong, 5);
  assert.equal(a.totals.non_abstention_questions, 470);
  assert.equal(a.totals.non_abstention_correct, 317);
  assert.equal(a.totals.non_abstention_wrong, 153);
  assert.equal(qa.runs?.clean?.questions, 500);
  assert.equal(qa.runs?.clean?.correct, 342);
  assert.equal(qa.runs?.clean?.abstention?.total, 30);
  assert.equal(qa.runs?.clean?.abstention?.correct, 25);

  // identities: every question is in exactly one type, every non-abstention wrong answer in exactly one mode
  assert.equal(sumsByType(a, "total"), 500);
  assert.equal(sumsByType(a, "correct"), 342);
  assert.equal(sumsByType(a, "wrong"), 158);
  assert.equal(sumModes(a), a.totals.non_abstention_wrong);
  assert.equal(a.k10_retrieval_upside.count, a.overall_modes.retrieval_only_at_10);
  assert.equal(new Set(a.k10_retrieval_upside.question_ids).size, a.k10_retrieval_upside.count);
  for (const m of LONGMEMEVAL_ERROR_MODES) {
    const sample = a.sample_cases[m];
    assert.ok(sample.length <= 10, `${m} sample cases stay capped at 10`);
    assert.equal(sample.length, Math.min(10, a.overall_modes[m]));
    for (const s of sample) assert.ok(s.question.length > 0, `${m} sample ${s.question_id} carries the question text`);
  }

  // both committed reports pin the same dataset
  assert.equal(a.dataset_sha256_qa, "d6f21ea9d60a0d56f34a05b609c79c88a451d2ae03597821ea3d5a9678c3a442");
  assert.equal(a.dataset_sha256_qa, a.dataset_sha256_retrieval);
  assert.ok(a.notes.some((n) => n.includes("k10_qa_executed=false")));
  assert.ok(a.notes.some((n) => n.includes("abstention")));
});
