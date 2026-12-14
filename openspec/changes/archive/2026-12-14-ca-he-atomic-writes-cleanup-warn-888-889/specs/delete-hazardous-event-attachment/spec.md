## ADDED Requirements

### Requirement: Deleting an attachment records its audit log inside the same transaction and deletes files only after commit (#889)

`DeleteHazardousEventAttachmentUseCase` SHALL require an `ILogger` (`Pick<ILogger, "warn">`). When
`command.auditAction`, `command.actingUserId`, and `auditLogPort` are present, `execute()` SHALL
call `auditLogPort.record(entry, tx)` inside the same `transactionRunner.run` transaction as
`touchUpdatedAt` and `attachmentRepository.delete`. `storageService.deleteAttachmentFile()` SHALL
run only after the transaction commits; a storage failure SHALL be logged at `warn` and swallowed.

#### Scenario: Audit log runs inside the same transaction, before file deletion

- **GIVEN** an existing `File`-type attachment and a command with `auditAction` and `actingUserId`
- **WHEN** `execute()` succeeds
- **THEN** `touchUpdatedAt`, `attachmentRepository.delete`, and `auditLogPort.record` MUST all run
  inside the same transaction `tx`
- **AND** `deleteAttachmentFile()` MUST be called only after `transactionRunner.run` resolves

#### Scenario: Audit log failure rolls back the row delete and does not delete the stored file

- **GIVEN** an existing `File`-type attachment and an `auditLogPort.record` that rejects with an
  error
- **WHEN** `execute()` runs
- **THEN** the transaction MUST roll back (leaving the attachment row and `updatedAt` unchanged)
- **AND** `deleteAttachmentFile()` MUST NOT be called
- **AND** `execute()` MUST reject with the audit error

#### Scenario: Post-commit file deletion failure logs one warn and does not fail the committed delete

- **GIVEN** the DB + audit transaction commits successfully for a `File`-type attachment, and
  `storageService.deleteAttachmentFile()` rejects with `cleanupError`
- **WHEN** `execute()` runs
- **THEN** `logger.warn` MUST be called exactly once with
  `{ msg: "hazardous_event_attachment.cleanup_failed", tenantId, hazardousEventId, fileKey, err: cleanupError }`
- **AND** `execute()` MUST resolve without throwing
