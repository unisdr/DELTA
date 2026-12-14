## ADDED Requirements

### Requirement: Deleting an attachment participates in the parent event's optimistic lock inside one transaction

`DeleteHazardousEventAttachmentUseCase` SHALL require `ITransactionRunner` and
`IHazardousEventRepository.touchUpdatedAt`. Inside `transactionRunner.run(tx => ...)`, `execute()`
MUST call `touchUpdatedAt(command.hazardousEventId, command.tenantId, now, tx)` before
`attachmentRepository.delete(command.hazardousEventId, command.attachmentId, tx)`, throwing
`NotFoundError` inside the transaction when no attachment row matches so `touchUpdatedAt` rolls back.

#### Scenario: Deleting an attachment atomically bumps the parent event's updatedAt

- **GIVEN** an existing unlocked `HazardousEvent` with `updatedAt = T1` and attachment `A`
- **WHEN** `DeleteHazardousEventAttachmentUseCase.execute()` succeeds for `A`
- **THEN** `touchUpdatedAt` MUST have executed before `attachmentRepository.delete` inside the same
  transaction `tx`
- **AND** the parent `HazardousEvent`'s persisted `updatedAt` MUST be strictly greater than `T1` (or
  non-null if previously `null`)
- **AND** any caller holding `expectedUpdatedAt = T1` for `UpdateHazardousEventUseCase` MUST be
  rejected with `ConcurrentModificationError`

#### Scenario: Deleting a missing attachment throws NotFoundError and rolls back touchUpdatedAt

- **GIVEN** an existing unlocked `HazardousEvent` with `updatedAt = T1` and no attachment with
  `command.attachmentId`
- **WHEN** `DeleteHazardousEventAttachmentUseCase.execute()` is called
- **THEN** it MUST reject with `NotFoundError`
- **AND** the parent event's persisted `updatedAt` MUST remain `T1` (rolled back with the
  transaction)
- **AND** `deleteAttachmentFile()` MUST NOT be called

#### Scenario: Concurrent parent deletion rolls back without deleting files

- **GIVEN** an existing unlocked `HazardousEvent` whose initial `findById` and workflow checks pass
- **WHEN** `touchUpdatedAt` rejects with `NotFoundError` inside the transaction (e.g., the parent
  event was concurrently deleted)
- **THEN** `attachmentRepository.delete` and `deleteAttachmentFile()` MUST NOT be called
- **AND** `execute()` MUST reject with `NotFoundError`
