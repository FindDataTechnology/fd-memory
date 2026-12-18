# yongyi-memory delta

## MODIFIED Requirements

### Requirement: an external benchmark measures retrieval quality

The memory engine SHALL provide a retrieval-only runner over a named public
LongMemEval subset, producing a report with session-level and question-level
evidence recall@k and MRR, the dataset hash and parameters, and the scored
question count. It SHALL search each question inside that question's own
haystack and score against the sessions that contain the answer. It SHALL NOT
describe the oracle subset as comparable to the published benchmark, because
that subset's haystack is its answer set; only the `_s` / `_m` files support a
comparison.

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
