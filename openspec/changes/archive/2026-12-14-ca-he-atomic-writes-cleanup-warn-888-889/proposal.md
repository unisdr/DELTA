## Why

Issues [#888](https://github.com/PreventionWeb/delta/issues/888) and [#889](https://github.com/PreventionWeb/delta/issues/889) (part of #803 / 6f) identify two related reliability and observability bugs across the three 6f hazardous-event write paths:

1. **Silent rollback cleanup failure (#888, ADR-004):** In `AddHazardousEventAttachmentUseCase`, if the DB write fails after a file was stored, `storageService.deleteAttachmentFile()` is wrapped in an empty `catch {}` with no log output. Per ADR-004, every swallowed error must be logged at `warn` where swallowed.
2. **Non-atomic DB writes and audit logs (#889):**
   - `AddHazardousEventAttachmentUseCase` calls `auditLogPort.record()` outside its transaction.
   - `DeleteHazardousEventAttachmentUseCase` deletes the physical file and writes the audit log outside its transaction; a storage failure returns `500` after the DB row is already gone and with no audit entry.
   - `RecordSpatialObservationUseCase` runs `saveSpatialObservation()` and `auditLogPort.record()` outside any transaction when called standalone without `command.tx`.

## What Changes

- **`AddHazardousEventAttachmentUseCase` (#888 + #889)** (`app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.ts`):
  - Inject required `ILogger` (`Pick<ILogger, "warn">`) as parameter #1 (matching sibling use cases).
  - Move `auditLogPort.record(..., tx)` inside `transactionRunner.run(async (tx) => ...)` so `touchUpdatedAt`, `attachmentRepository.insert`, and `auditLogPort.record` commit or roll back atomically.
  - When the transaction fails (including on `auditLogPort.record()` failure) and `deleteAttachmentFile()` throws during rollback cleanup, log one structured `warn` (`msg: "hazardous_event_attachment.cleanup_failed"`, `tenantId`, `hazardousEventId`, `fileKey`, `err: cleanupErr`) and rethrow the original error unchanged.
- **`DeleteHazardousEventAttachmentUseCase` (#889)** (`app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.ts`):
  - Inject required `ILogger` (`Pick<ILogger, "warn">`) as parameter #1.
  - Move `auditLogPort.record(..., tx)` inside `transactionRunner.run(async (tx) => ...)` so `touchUpdatedAt`, `attachmentRepository.delete`, and `auditLogPort.record` commit or roll back atomically.
  - Run `storageService.deleteAttachmentFile()` **only after** the DB + audit transaction commits; if post-commit file deletion fails, log one structured `warn` (`msg: "hazardous_event_attachment.cleanup_failed"`, `tenantId`, `hazardousEventId`, `fileKey`, `err`) and resolve cleanly rather than throwing `500` after commit.
- **`RecordSpatialObservationUseCase` (#889)** (`app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.ts`):
  - Inject required `ITransactionRunner` (`transactionRunner`).
  - When `command.tx` is omitted (standalone `POST /:id/spatial-observations`), wrap `saveSpatialObservation(..., tx)` and `auditLogPort.record(..., tx)` in one `transactionRunner.run(...)` transaction. When `command.tx` is supplied (nested inside Create/Update), reuse `command.tx` directly.
- **Module wiring** (`app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`):
  - Pass `getPinoLogger()` to `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase`, and `TRANSACTION_RUNNER` to `RecordSpatialObservationUseCase`.
- **OpenSpec & Vitest tests (`yarn test:run2`)**:
  - Update `add-hazardous-event-attachment`, `delete-hazardous-event-attachment`, and `record-spatial-observation` specs.
  - Add unit and PGlite integration tests proving rollback on audit failure, post-commit storage cleanup warning, and rollback cleanup warning.

## Impact

- **UI classification:** `non-visual` (backend persistence atomicity and ADR-004 logging only).
- **Affected production files:**
  - `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.ts`
  - `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.ts`
  - `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.ts`
  - `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`
- **Affected test files:**
  - `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts`
  - `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts`
  - `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts`
  - `tests/integration/domains/hazardous-events/RecordSpatialObservationUseCase.test.ts`
  - `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts`
  - `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts`
- **Test tier:** `yarn test:run2` (unit + PGlite integration) and `yarn tsc`.
