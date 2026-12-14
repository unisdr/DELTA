## ADDED Requirements

### Requirement: Adding an attachment participates in the parent event's optimistic lock inside one transaction

`AddHazardousEventAttachmentUseCase` SHALL require `ITransactionRunner` and
`IHazardousEventRepository.touchUpdatedAt`. Inside `transactionRunner.run(tx => ...)`, `execute()`
MUST call `touchUpdatedAt(command.hazardousEventId, command.tenantId, now, tx)` before
`attachmentRepository.insert(attachmentToInsert, tx)`, rolling back and cleaning up any stored file
if the transaction fails.

#### Scenario: Adding an attachment atomically bumps the parent event's updatedAt

- **GIVEN** an existing unlocked `HazardousEvent` with `updatedAt = T1`
- **WHEN** `AddHazardousEventAttachmentUseCase.execute()` succeeds for a link or file attachment
- **THEN** `touchUpdatedAt` MUST have executed before `attachmentRepository.insert` inside the same
  transaction `tx`
- **AND** the parent `HazardousEvent`'s persisted `updatedAt` MUST be strictly greater than `T1` (or
  non-null if previously `null`)
- **AND** any caller holding `expectedUpdatedAt = T1` for `UpdateHazardousEventUseCase` MUST be
  rejected with `ConcurrentModificationError`

#### Scenario: Concurrent parent deletion inside the transaction cleans up a newly uploaded file

- **GIVEN** an existing unlocked `HazardousEvent` whose `findById` and workflow checks pass, and a
  valid `command.file` that `storeAttachmentFile()` saves as `storedFileKey`
- **WHEN** `touchUpdatedAt` rejects with `NotFoundError` inside the transaction (e.g., the parent
  event was concurrently deleted)
- **THEN** `attachmentRepository.insert` MUST NOT be called
- **AND** `deleteAttachmentFile()` MUST be called for `storedFileKey`
- **AND** `execute()` MUST reject with `NotFoundError`

#### Scenario: Attachment insert failure rolls back touchUpdatedAt and cleans up a newly uploaded file

- **GIVEN** a valid `command.file` written to `storedFileKey` and an `attachmentRepository.insert`
  that rejects with `ConflictError` inside the transaction
- **WHEN** `AddHazardousEventAttachmentUseCase.execute()` runs
- **THEN** the transaction MUST roll back so the parent event's `updatedAt` remains unchanged
- **AND** `deleteAttachmentFile()` MUST be called for `storedFileKey`
- **AND** `execute()` MUST reject with `ConflictError`
