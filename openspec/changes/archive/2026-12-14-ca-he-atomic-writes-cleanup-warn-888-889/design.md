## UI governance and traceability metadata

```yaml
design-system:
  repository: https://github.com/unisdr/delta-design
  version-or-tag: v0.7.5
  commit: 6a4628c

feature-prototype:
  repository: https://github.com/unisdr/delta-feature-prototypes
  path: not-applicable
  commit: not-applicable
  status: not-required
  exception-reason: "Backend-only persistence atomicity and ADR-004 logging bug fixes (#888, #889); no UI changes."

ui-classification: non-visual
```

## Context

Three 6f write use cases in `app/domains/hazardous-events/application/use-cases/` currently have
non-atomic DB/audit writes and/or silent file-cleanup error handling:

1. **`AddHazardousEventAttachmentUseCase`** (`AddHazardousEventAttachment.ts`):
   - `transactionRunner.run` wraps `touchUpdatedAt` + `attachmentRepository.insert` (L233–242),
     but `auditLogPort.record()` runs **after** the transaction (L273–283) with no `tx`.
   - On transaction error, rollback `storageService.deleteAttachmentFile()` swallows failures in an
     empty `catch {}` block (L251–253) with no `ILogger` injected.
2. **`DeleteHazardousEventAttachmentUseCase`** (`DeleteHazardousEventAttachment.ts`):
   - `transactionRunner.run` wraps `touchUpdatedAt` + `attachmentRepository.delete` (L60–81), then
     deletes the physical file (L83–89), then calls `auditLogPort.record()` with no `tx` (L91–101).
   - A storage failure throws `500` after the DB row has already been deleted and before any audit
     log is written.
3. **`RecordSpatialObservationUseCase`** (`RecordSpatialObservation.ts`):
   - Calls `saveSpatialObservation(..., command.tx)` (L170–176) and `auditLogPort.record(..., command.tx)`
     (L180–197). Standalone `POST /api/v2/hazardous-events/:id/spatial-observations` passes no
     `tx`, so both writes autocommit separately.

## Decisions

### D1. Required `ILogger` (`Pick<ILogger, "warn">`) as parameter #1 on attachment write use cases
- Both `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` take
  `private readonly logger: Pick<ILogger, "warn">` as constructor parameter #1 (matching
  `Create/Update/DeleteHazardousEventUseCase`, `GetHazardousEventByIdUseCase`, and
  `ListHazardousEventsUseCase`).
- Making it required (not optional) guarantees no caller can silently drop ADR-004 warnings.
- `HazardousEventsModule.server.ts` passes `getPinoLogger()` as arg #1 for both.

### D2. Shared structured `warn` log payload (ADR-004)
- Both rollback cleanup failure (`AddHazardousEventAttachmentUseCase`) and post-commit cleanup
  failure (`DeleteHazardousEventAttachmentUseCase`) emit:
  ```ts
  this.logger.warn({
  	msg: "hazardous_event_attachment.cleanup_failed",
  	tenantId: command.tenantId,
  	hazardousEventId: command.hazardousEventId,
  	fileKey,
  	err: cleanupErr,
  });
  ```
- In `AddHazardousEventAttachmentUseCase`, the original transaction error `err` is always rethrown
  unchanged after logging `cleanupErr`.
- In `DeleteHazardousEventAttachmentUseCase`, the post-commit `cleanupErr` is logged and swallowed
  so an already-committed delete does not falsely return `500` (matching `deleteAttachmentFiles.ts`
  and ADR-004).

### D3. Atomic DB + audit transactions in attachment add/delete
- In `AddHazardousEventAttachmentUseCase`: build the `HazardousEventAttachmentDto` inside
  `transactionRunner.run(async (tx) => ...)` right after `attachmentRepository.insert(attachmentToInsert, tx)`,
  then call `await this.auditLogPort.record({ ... }, tx)` inside the same callback. Any failure in
  `auditLogPort.record` rolls back both `touchUpdatedAt` and `insert` and enters the existing
  rollback `deleteAttachmentFile` catch block.
- In `DeleteHazardousEventAttachmentUseCase`: call `await this.auditLogPort.record({ ... }, tx)`
  inside `transactionRunner.run(async (tx) => ...)` right after `attachmentRepository.delete`
  succeeds. Only after `transactionRunner.run` resolves, call `storageService.deleteAttachmentFile`
  inside `try / catch (cleanupErr)` with `this.logger.warn(...)`.

### D4. Atomic standalone spatial-observation write + audit log
- Add required `private readonly transactionRunner: ITransactionRunner` to
  `RecordSpatialObservationUseCase` (after `getWorkflowInstanceByEntityUseCase`, before optional
  `auditLogPort`; injected via `TRANSACTION_RUNNER` in `HazardousEventsModule.server.ts`).
- Factor the write + audit step into a local helper `persistAndAudit(tx?: Tx)`:
  - When `command.tx !== undefined`, call `persistAndAudit(command.tx)` directly (zero extra
    savepoint overhead; preserves exact `tx` identity for nested Create/Update callers).
  - When `command.tx === undefined`, call `this.transactionRunner.run((tx) => persistAndAudit(tx))`
    so `saveSpatialObservation` and `auditLogPort.record` are atomic.

## Risks / Trade-offs

- **Constructor signature updates in tests:** Direct instantiations of the three use cases in unit
  and integration tests (`AddHazardousEventAttachment.test.ts`,
  `DeleteHazardousEventAttachment.test.ts`, `RecordSpatialObservation.test.ts`,
  `RecordSpatialObservationUseCase.test.ts`, `UpdateHazardousEventUseCase.test.ts`, and
  `HazardousEventsModule.test.ts`) must be updated to pass `logger` / `transactionRunner`. `yarn tsc`
  will verify every call site exhaustively.
- **No external API contract change:** HTTP routes, request/response shapes, and status codes are
  unchanged (except that a post-commit storage failure on attachment delete now returns `204` with a
  `warn` log instead of an inconsistent `500` after DB deletion).
