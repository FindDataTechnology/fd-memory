# yongyi-memory Specification

## Purpose
The rules the memory engine's own benches must satisfy: scores that move when retrieval degrades, and an external LongMemEval comparison stated at its real strength.

## Requirements

### Requirement: the recall bench can prove degradation

The bench SHALL provide a poison mode that strictly lowers temporal_accuracy versus the clean run and names the poisoned record, and a baseline comparison that exits non-zero when any score degrades by more than 2 percentage points.

#### Scenario: poison lowers temporal accuracy
- **WHEN** the bench runs with poison enabled
- **THEN** temporal_accuracy is strictly below the clean run and the report names the poisoned id

#### Scenario: baseline degradation fails the CLI
- **WHEN** a run is compared against a baseline where a score is 3pp better
- **THEN** the CLI exits 1 and names the degraded metric

### Requirement: an external benchmark measures retrieval quality

The memory engine SHALL provide a retrieval-only runner over a named public
LongMemEval subset, reporting session-level and question-level recall@k and MRR
with the dataset hash, parameters and scored question count. It SHALL search
each question inside that question's own haystack and score against the sessions
that contain the answer. It SHALL NOT present the oracle subset as comparable to
the published benchmark; only the `_s` / `_m` files support a comparison.

#### Scenario: real dataset run
- **WHEN** the runner executes against a downloaded LongMemEval subset
- **THEN** a report exists covering the questions in that file (≥500 for the `_s` / oracle files) with per-question hits and aggregate recall@5/@10 and MRR

#### Scenario: each question is searched in its own haystack
- **WHEN** the runner scores a question
- **THEN** only that question's haystack sessions are candidates, and a question searched against another question's haystack scores zero

#### Scenario: missing haystack fields fail the run
- **WHEN** the dataset file lacks `haystack_sessions` / `haystack_session_ids` (a field rename or wrong file)
- **THEN** the runner exits non-zero and names the first question that produced no evidence sessions, instead of writing a zero-recall report that passes

#### Scenario: empty index is zero recall
- **WHEN** the runner executes against an empty store
- **THEN** recall@5 is 0 (the metric discriminates)
