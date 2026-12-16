# yongyi-memory delta

## ADDED Requirements

### Requirement: an external benchmark measures retrieval quality

The memory engine SHALL provide a retrieval-only runner over the public LongMemEval oracle subset, producing a report with evidence recall@k and MRR, dataset hash and parameters, so the recall claim is comparable to the published benchmark's retrieval dimension.

#### Scenario: real dataset run
- **WHEN** the runner executes against the downloaded oracle subset
- **THEN** a report exists covering ≥500 questions with per-question hits and aggregate recall@5/@10 and MRR

#### Scenario: empty index is zero recall
- **WHEN** the runner executes against an empty store
- **THEN** recall@5 is 0 (the metric discriminates)
