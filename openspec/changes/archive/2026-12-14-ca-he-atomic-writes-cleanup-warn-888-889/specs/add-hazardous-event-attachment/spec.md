## ADDED Requirements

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
