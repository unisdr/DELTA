# add-hazardous-event-attachment Specification

## Purpose

Specifies the workflow edit lock on `AddHazardousEventAttachmentUseCase`, the use case behind
`POST /:id/attachments/files` and `POST /:id/attachments/links`. It covers only the lock and the
corrupt-workflow refusal. The rest of the use case's behaviour is specified by `hazardous-events-controller`.

## Requirements

### Requirement: A locked event's attachments cannot be added, whoever asks

`AddHazardousEventAttachmentUseCase.execute(command)` SHALL refuse the call when the event's workflow
status is edit-locked (`isEditLocked`: `SUBMITTED`, `APPROVED` or `PUBLISHED`). It SHALL reject with
the `AuthorizationError` that `UpdateHazardousEventUseCase` uses: the message "Record cannot be edited
in its current workflow status" and the context
`{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`. The command carries no role, and no
command field or missing dependency SHALL let a caller skip the check.

A refused call SHALL make none of these calls: the sector (tag) lookup, `storeAttachmentFile`, `deleteAttachmentFile`, the
attachment insert and the audit record.

An event with status `DRAFT`, `REVISION_REQUESTED` or `REJECTED`, or with no workflow instance, SHALL
be handled as before.

#### Scenario: A locked event is refused

- **GIVEN** an event in `command.tenantId` whose status is `SUBMITTED`, `APPROVED` or `PUBLISHED`
- **WHEN** `execute(command)` is called, with no role anywhere in the command
- **THEN** it MUST reject with that `AuthorizationError`
- **AND** the event's attachment rows, its stored files and its audit log MUST be unchanged

#### Scenario: Unlocked statuses work as before

- **GIVEN** an event whose status is `DRAFT`, `REVISION_REQUESTED` or `REJECTED`, or that has no
  workflow instance
- **WHEN** `execute(command)` is called with a valid command
- **THEN** the attachment MUST be stored and returned, and audited when `auditAction` and
  `actingUserId` are given

#### Scenario: Two concurrent calls for a locked event are both refused

- **GIVEN** an event whose status is `PUBLISHED`
- **WHEN** two `execute` calls for it run at the same time
- **THEN** both MUST reject with `AuthorizationError`, and nothing is written, stored or deleted

### Requirement: The attachment refusal is reported after tenant scoping and before any other work

On a locked event, `execute(command)` SHALL report errors in this order: command-shape
`ValidationError`; `NotFoundError` for a missing or foreign event; the lock; everything else.

#### Scenario: Another tenant's locked event is not found, not forbidden

- **GIVEN** an event in tenant T2 whose status is `PUBLISHED`
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and no workflow read MUST be made

#### Scenario: The lock is reported before tag, link and file validation

- **GIVEN** an event whose status is `SUBMITTED`
- **WHEN** `execute` is called with an invalid tag id, an unsafe URL or an unsupported file extension
- **THEN** it MUST reject with `AuthorizationError`, not `ValidationError`

#### Scenario: A refused upload leaves no file

- **GIVEN** an event whose status is `APPROVED`
- **WHEN** `execute` is called with a file buffer
- **THEN** `storeAttachmentFile` MUST NOT have been called, so no file needs cleaning up

### Requirement: The attachment lock decision uses the status read at the start of the call

The status SHALL be read once per call, after the tenant-scoped event load. The use case has no
transaction, so a transition that commits after that read does not stop the call (design.md D4, D20,
Q20). A locked status visible to the read SHALL never let the call proceed.

#### Scenario: A call and a workflow transition race on the same event

- **GIVEN** an event whose status is `DRAFT`
- **WHEN** caller A runs `execute(command)` and caller B commits a transition to `SUBMITTED` at the
  same time
- **THEN** exactly one of these outcomes MUST happen:
  - A's read sees `SUBMITTED`: A rejects with `AuthorizationError` and changes nothing;
  - A's read sees `DRAFT`: A's attachment is stored, and the final state is "A's attachment,
    then B's submission"

### Requirement: A corrupt workflow refuses the new attachment

When the workflow read rejects with `WorkflowInstanceCorruptedError`, `execute(command)` SHALL reject
with that same error, in the lock's place in the error order, and make none of the calls listed for a
locked event. It SHALL NOT log. Corruption SHALL NOT be treated as "no workflow instance".

#### Scenario: A corrupt event is refused

- **GIVEN** an event in `command.tenantId` whose workflow row is corrupt
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `WorkflowInstanceCorruptedError`, keeping its `cause`
- **AND** nothing is written, stored, deleted or logged

#### Scenario: Two concurrent calls for a corrupt event

- **WHEN** two `execute` calls for the same corrupt event run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`, and nothing changes

#### Scenario: Another tenant's corrupt event is not found

- **GIVEN** a corrupt event in tenant T2
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and no workflow read MUST be made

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

### Requirement: Adding an attachment records its audit log inside the same transaction (#889)

When `command.auditAction`, `command.actingUserId`, and `auditLogPort` are present,
`AddHazardousEventAttachmentUseCase.execute()` SHALL call `auditLogPort.record(entry, tx)` inside
the same `transactionRunner.run` transaction as `touchUpdatedAt` and `attachmentRepository.insert`.
If `auditLogPort.record()` rejects, the transaction SHALL roll back and any newly stored file SHALL
be cleaned up via `deleteAttachmentFile()`.

#### Scenario: Audit log runs inside the same transaction as insert

- **GIVEN** a valid attachment command with `auditAction` and `actingUserId`
- **WHEN** `execute()` succeeds
- **THEN** `auditLogPort.record` MUST be called with the same `tx` passed to `touchUpdatedAt` and
  `attachmentRepository.insert`

#### Scenario: Audit log failure rolls back the insert and cleans up any stored file

- **GIVEN** a valid `command.file` saved to `storedFileKey` and an `auditLogPort.record` that
  rejects with an error
- **WHEN** `execute()` runs
- **THEN** the transaction MUST roll back (leaving `updatedAt` and attachment rows unchanged)
- **AND** `deleteAttachmentFile()` MUST be called for `storedFileKey`
- **AND** `execute()` MUST reject with the audit error

### Requirement: Failed rollback file cleanup logs one structured warn and rethrows the original error (#888)

`AddHazardousEventAttachmentUseCase` SHALL require an `ILogger` (`Pick<ILogger, "warn">`). When the
write transaction fails after a file was stored and `storageService.deleteAttachmentFile()` rejects,
`execute()` SHALL log one structured `warn` with `msg: "hazardous_event_attachment.cleanup_failed"`,
`tenantId`, `hazardousEventId`, `fileKey`, and `err: cleanupErr`, and SHALL still rethrow the
original transaction error unchanged.

#### Scenario: Rollback cleanup failure logs one warn and preserves the original error

- **GIVEN** `storeAttachmentFile` succeeds with `storedFileKey`, the write transaction rejects with
  `repoError`, and `deleteAttachmentFile` rejects with `cleanupError`
- **WHEN** `execute()` runs
- **THEN** `logger.warn` MUST be called exactly once with
  `{ msg: "hazardous_event_attachment.cleanup_failed", tenantId, hazardousEventId, fileKey: storedFileKey, err: cleanupError }`
- **AND** `execute()` MUST reject with `repoError` unchanged

#### Scenario: Rollback cleanup success does not log a warn

- **GIVEN** `storeAttachmentFile` succeeds, the write transaction rejects with `repoError`, and
  `deleteAttachmentFile` resolves
- **WHEN** `execute()` runs
- **THEN** `logger.warn` MUST NOT be called
- **AND** `execute()` MUST reject with `repoError` unchanged
