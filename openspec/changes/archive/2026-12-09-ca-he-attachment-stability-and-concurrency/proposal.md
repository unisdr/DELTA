## Why

Fixes [#885](https://github.com/PreventionWeb/delta/issues/885) and [#886](https://github.com/PreventionWeb/delta/issues/886), both sub-issues of [#803](https://github.com/PreventionWeb/delta/issues/803) (`6f — /api/v2/hazardous-events REST Controller`).

Both defects stem from the same attachment persistence and concurrency gap during `HazardousEvent` updates:

1. **Unconditional attachment rewrite on every update:** `UpdateHazardousEventUseCase.execute()` reads `existingEvent` (including `existingEvent.attachments`) before opening its transaction (`app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.ts`) and falls back to `existingEvent.attachments` whenever `command.attachments === undefined` (which is always true for `PUT /api/v2/hazardous-events/:id` in `HazardousEventsController.update()`). Previously, `DrizzleHazardousEventRepository.update()` unconditionally deleted every `hazardous_event_attachment` row for the event and called `insertChildCollections()`, which minted `id: crypto.randomUUID()` for every item.
2. **Attachment endpoints do not participate in the parent event's optimistic lock:** `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` write only to `hazardous_event_attachment` without locking the parent `hazardous_event` row or advancing `hazardous_event.updated_at`.

Together, these produce two release-blocking bugs:

- **#885 (Attachment loss or resurrection under overlap):** If `POST /:id/attachments/*` or `DELETE /:id/attachments/:attachmentId` commits after `UpdateHazardousEventUseCase` reads `existingEvent` and before `DrizzleHazardousEventRepository.update()` runs, the optimistic lock on `hazardous_event.updated_at` still passes. The `update()` then deletes and reinserts the stale pre-overlap attachment list — silently dropping a newly added attachment (orphaning its stored file) or resurrecting a deleted attachment (pointing to a deleted file).
- **#886 (Attachment IDs regenerate on every `PUT`):** Every `PUT /api/v2/hazardous-events/:id` (and every web form or CSV update) regenerates every attachment's UUID. Any `attachmentId` a REST API client previously obtained from `POST /:id/attachments/*` or `GET /:id/attachments` immediately returns `404` on `DELETE /:id/attachments/:attachmentId` or `GET /:id/attachments/:attachmentId/download` even though the attachment still exists.

## What Changes

- **Skip attachment rewrites when `attachments` is absent (`#885`, `#886`):**
  - Add `HazardousEventUpdateOptions` (`{ replaceAttachments?: boolean }`, defaulting to `true`) as an optional fourth parameter to `IHazardousEventRepository.update()` and `DrizzleHazardousEventRepository.update()`.
  - `UpdateHazardousEventUseCase.execute()` passes `{ replaceAttachments: command.attachments !== undefined }` to `hazardousEventRepository.update()`. When `replaceAttachments` is `false` (including every `PUT /api/v2/hazardous-events/:id` call), `DrizzleHazardousEventRepository.update()` leaves `hazardous_event_attachment` untouched and loads the live attachment rows in its post-update rehydration.
- **Sync attachments in place when `attachments` is provided (`#886`):**
  - When `replaceAttachments` is `true` (e.g., web form or CSV updates), `DrizzleHazardousEventRepository.update()` synchronizes `hazardous_event_attachment` inside its transaction instead of deleting and reinserting every row: existing rows belonging to `hazardousEventId` whose UUID matches an incoming item are updated in place (preserving both `id` and `createdAt`), removed rows are deleted, and new, non-UUID, blank, duplicate, or foreign-event items are inserted with freshly generated `crypto.randomUUID()` IDs.
  - `resolveAttachmentsForWrite` preserves `existing.id` for `existingFile` inputs when `input.id` is blank/whitespace (such as CSV updates, which pass `id: ""`), rather than overwriting `existing.id` with `""`.
  - `DrizzleHazardousEventRepository.insert()` continues minting fresh `crypto.randomUUID()` IDs for brand-new events.
- **Attachment add/delete participate in parent event optimistic locking (`#885`):**
  - Add `touchUpdatedAt(id: string, tenantId: string, now: Date, tx: Tx): Promise<void>` to `IHazardousEventRepository` and `DrizzleHazardousEventRepository`. It locks the parent `hazardous_event` row inside `tx`, advances `updated_at` monotonically at millisecond precision (so back-to-back writes within the same millisecond still invalidate an earlier caller's `updatedAt`), and throws `NotFoundError` if the event is missing or belongs to another tenant.
  - Inject required `transactionRunner: ITransactionRunner` (`TRANSACTION_RUNNER`) into `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase`.
  - Run `touchUpdatedAt` followed by the attachment row insert/delete inside one `transactionRunner.run(tx => ...)` transaction, matching `DrizzleHazardousEventRepository.update()`'s parent-before-child lock order (`hazardous_event` → `hazardous_event_attachment`). In `DeleteHazardousEventAttachmentUseCase`, throwing `NotFoundError` when the attachment does not exist runs inside the transaction so `touchUpdatedAt` rolls back cleanly.

## Expected Files to Change

| File | Reason |
| --- | --- |
| `app/domains/hazardous-events/application/ports/IHazardousEventRepository.ts` | Add `HazardousEventUpdateOptions` to `update()` and declare `touchUpdatedAt(id, tenantId, now, tx)`. |
| `app/domains/hazardous-events/application/ports/IHazardousEventRepository.test.ts` | Update `FakeHazardousEventRepository` and compile-time `AssertEqual` arity guards for `update` and `touchUpdatedAt`. |
| `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server.ts` | Support `replaceAttachments: false`, in-place attachment sync preserving owned UUIDs on `update()`, and `touchUpdatedAt()` with monotonic millisecond bump. |
| `app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.ts` | Preserve `existing.id` when an `existingFile` input carries a blank `id`. |
| `app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.test.ts` | Add unit test verifying `existing.id` preservation when `input.id` is blank. |
| `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.ts` | Pass `{ replaceAttachments: command.attachments !== undefined }` to `hazardousEventRepository.update()`. |
| `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts` | Update `FakeHazardousEventRepository` (`touchUpdatedAt` + `update` options) and assert `replaceAttachments` when `attachments` is absent vs present. |
| `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.ts` | Require `transactionRunner: ITransactionRunner` and `touchUpdatedAt`; execute `touchUpdatedAt` + `attachmentRepository.insert` in one transaction. |
| `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts` | Update harness with `touchUpdatedAt` and fake `ITransactionRunner`; add unit tests for transaction ordering, missing-parent `NotFoundError`, and file cleanup on rollback. |
| `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.ts` | Require `transactionRunner: ITransactionRunner` and `touchUpdatedAt`; execute `touchUpdatedAt` + `attachmentRepository.delete` in one transaction so 404 rolls back `updated_at`. |
| `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts` | Update harness with `touchUpdatedAt` and fake `ITransactionRunner`; add unit tests for transaction ordering and rollback on nonexistent attachment. |
| `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts` | Inject `TRANSACTION_RUNNER` into `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase`. |
| `app/domains/hazardous-events/application/use-cases/CreateHazardousEvent.test.ts` | Add `touchUpdatedAt` stub to local `FakeHazardousEventRepository` implementing `IHazardousEventRepository`. |
| `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts` | Add `touchUpdatedAt` stub to local `FakeHazardousEventRepository` implementing `IHazardousEventRepository`. |
| `app/domains/hazardous-events/application/use-cases/GetHazardousEventById.test.ts` | Add `touchUpdatedAt` stub to local `FakeHazardousEventRepository` implementing `IHazardousEventRepository`. |
| `app/domains/hazardous-events/application/use-cases/ListHazardousEvents.test.ts` | Add `touchUpdatedAt` stub to local `FakeHazardousEventRepository` implementing `IHazardousEventRepository`. |
| `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts` | Add `touchUpdatedAt` stub to local `FakeHazardousEventRepository` implementing `IHazardousEventRepository`. |
| `app/domains/hazardous-events/presentation/web/composeWorkflowAction.server.test.ts` | Add `touchUpdatedAt` stub to local `FakeHazardousEventRepository` implementing `IHazardousEventRepository`. |
| `tests/integration/db/queries/DrizzleHazardousEventRepository.test.ts` | Update Decision 6 attachment-id assertions and add PGlite tests for `replaceAttachments: false`, in-place sync, foreign/duplicate ID reminting, and `touchUpdatedAt`. |
| `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts` | Add PGlite tests for stable attachment IDs across partial/full updates and concurrent `Update` vs `AddAttachment` / `DeleteAttachment` races. |
| `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` | Add HTTP integration test reproducing `#886` (`POST` link → `PUT /:id` → `DELETE /:id/attachments/:oldId` returns `204`). |
| `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` | Update DI wiring assertions for `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` (`transactionRunner`). |
| `tests/integration/domains/hazardous-events/RecordSpatialObservationUseCase.test.ts` | Update `hazardousEventRepository.update` spy to read `tx` from `args[2]` instead of `args.at(-1)` now that a 4th `options` argument is passed. |

## Database Migration

**No DB migration is required.** Both `hazardous_event.updated_at` and `hazardous_event_attachment.id` / `created_at` / `updated_at` already exist in the schema, and `tests/integration/db/testSchema/` requires no changes.

## Test Approach

**Unit + PGlite integration tests (`yarn test:run2`)**:

- Unit tests (`vitest` node project) for `IHazardousEventRepository` contract/arity, `resolveAttachmentsForWrite`, `UpdateHazardousEventUseCase`, `AddHazardousEventAttachmentUseCase`, and `DeleteHazardousEventAttachmentUseCase`.
- PGlite integration tests (`tests/integration/db/queries/DrizzleHazardousEventRepository.test.ts`, `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts`, `HazardousEventsController.test.ts`, `HazardousEventsModule.test.ts`).
- No DOM or Playwright E2E tests are required (`ui-classification: non-visual`).

## Security & Multi-Tenancy Impact

This change is **multi-tenancy-sensitive**:

- **`touchUpdatedAt(id, tenantId, now, tx)`** MUST filter `hazardous_event` by both `id` and `country_accounts_id = tenantId`, throwing `NotFoundError` when no row matches so a caller cannot bump or lock another tenant's event.
- **In-place attachment ID preservation on `update()`** MUST only update an existing `hazardous_event_attachment` row in place when that row's `id` already exists under the target `hazardous_event_id = entity.id` (whose tenant ownership has already been verified by the parent `UPDATE`). Any incoming `id` belonging to another event or tenant, or any non-UUID/duplicate `id`, MUST NOT be reused as a primary key and MUST instead receive a freshly generated `crypto.randomUUID()`.

## Out of Scope / Non-Goals

- Logging a `warn` on rollback file-cleanup failure in `AddHazardousEventAttachmentUseCase` (ADR-004 item #6 — tracked separately).
- Moving `auditLogPort.record()` inside the transaction and deferring file deletion until after commit in `AddHazardousEventAttachmentUseCase`, `DeleteHazardousEventAttachmentUseCase`, and `RecordSpatialObservationUseCase` (item #7 — tracked separately; wrapping `attachmentRepository.delete` inside a transaction here is compatible with and prepares for that follow-up).
- Preserving client-supplied attachment IDs on initial `CreateHazardousEventUseCase` / `DrizzleHazardousEventRepository.insert()` — `insert()` continues minting fresh server UUIDs.
