## ADDED Requirements

### Requirement: Standalone spatial-observation writes are atomic with their audit log (#889)

`RecordSpatialObservationUseCase` SHALL require `ITransactionRunner`. When `command.tx` is omitted,
`execute()` SHALL wrap `saveSpatialObservation(..., tx)` and (when `auditAction`, `actingUserId`,
and `auditLogPort` are present) `auditLogPort.record(entry, tx)` inside a single
`transactionRunner.run` transaction. When `command.tx` is provided, `execute()` SHALL reuse
`command.tx` directly for both writes without opening a separate transaction.

#### Scenario: Standalone call wraps save and audit log in one transaction

- **GIVEN** a valid command with `auditAction` and `actingUserId` and no `command.tx`
- **WHEN** `execute()` succeeds
- **THEN** `transactionRunner.run` MUST be called once
- **AND** `saveSpatialObservation` and `auditLogPort.record` MUST both receive the transaction
  handle `tx` opened by `transactionRunner.run`

#### Scenario: Standalone audit log failure rolls back the spatial observation write

- **GIVEN** a valid standalone command (no `command.tx`) with `auditAction` and `actingUserId`, and
  an `auditLogPort.record` that rejects with an error
- **WHEN** `execute()` runs
- **THEN** the transaction MUST roll back so no spatial observation row is persisted
- **AND** `execute()` MUST reject with the audit error

#### Scenario: Caller-supplied tx is reused directly without opening a new transaction

- **GIVEN** a valid command carrying `command.tx` (e.g. nested inside Create or Update)
- **WHEN** `execute()` runs
- **THEN** `transactionRunner.run` MUST NOT be called
- **AND** `saveSpatialObservation` (and `auditLogPort.record`, if requested) MUST receive
  `command.tx` directly
