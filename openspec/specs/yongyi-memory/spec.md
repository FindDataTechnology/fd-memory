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
