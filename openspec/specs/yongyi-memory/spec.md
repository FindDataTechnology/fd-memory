# yongyi-memory Specification

## Purpose
TBD - created by archiving change memory-bench-poison-baseline. Update Purpose after archive.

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

The memory engine SHALL provide a retrieval-only runner over the public LongMemEval oracle subset, producing a report with evidence recall@k and MRR, dataset hash and parameters, so the recall claim is comparable to the published benchmark's retrieval dimension.

#### Scenario: real dataset run
- **WHEN** the runner executes against the downloaded oracle subset
- **THEN** a report exists covering ≥500 questions with per-question hits and aggregate recall@5/@10 and MRR

#### Scenario: empty index is zero recall
- **WHEN** the runner executes against an empty store
- **THEN** recall@5 is 0 (the metric discriminates)
