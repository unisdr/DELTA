# Tasks — `ca-he-attachment-stability-and-concurrency` (#885 + #886)

> **DB migration:** None required (`yarn dbsync` not needed).  
> **UI classification:** `non-visual` (no presentation, route, or design-system files changed).

---

## 1. Repository Port & Compile-Time Contract (TDD)

- [x] 1.1 **Red:** Update `app/domains/hazardous-events/application/ports/IHazardousEventRepository.test.ts`:
  - Update `_updateArity` `AssertEqual` tuple to `[HazardousEvent, Date | null, Tx?, HazardousEventUpdateOptions?]`.
  - Add `_touchUpdatedAtArity` `AssertEqual` tuple `[string, string, Date, Tx]` (`tx` required).
  - Update `FakeHazardousEventRepository` with `touchUpdatedAt()` (monotonic millisecond bump + `NotFoundError` when absent) and `options?: HazardousEventUpdateOptions` handling on `update()`, plus conformance unit tests for `replaceAttachments: false`, in-place attachment ID preservation, and `touchUpdatedAt`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/ports/IHazardousEventRepository.test.ts` and `yarn tsc` fail on the missing port interface members.
- [x] 1.2 **Green:** Update `app/domains/hazardous-events/application/ports/IHazardousEventRepository.ts`:
  - Export `HazardousEventUpdateOptions` (`readonly replaceAttachments?: boolean`).
  - Add `options?: HazardousEventUpdateOptions` to `update()`.
  - Declare `touchUpdatedAt(id: string, tenantId: string, now: Date, tx: Tx): Promise<void>`.
  - Update the `touchUpdatedAt` stub on all local `FakeHazardousEventRepository` classes implementing `IHazardousEventRepository` (`CreateHazardousEvent.test.ts`, `DeleteHazardousEvent.test.ts`, `GetHazardousEventById.test.ts`, `ListHazardousEvents.test.ts`, `RecordSpatialObservation.test.ts`, `UpdateHazardousEvent.test.ts`) so `yarn tsc` stays clean.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/ports/IHazardousEventRepository.test.ts` passes and `yarn tsc` reports zero errors referencing the port.

## 2. Repository Adapter (`DrizzleHazardousEventRepository`) (TDD)

- [x] 2.1 **Red:** Update `tests/integration/db/queries/DrizzleHazardousEventRepository.test.ts`:
  - Update the `update()` attachment-id assertions (around lines 1513–1628, formerly Decision 6) to expect `sharedAttachmentId` to be **preserved** across `update()` while `addedAttachmentId` (or a new non-UUID ID) receives a newly minted UUID.
  - Add PGlite integration test cases for:
    - `update(..., { replaceAttachments: false })` leaves existing `hazardous_event_attachment` rows, IDs, and `createdAt` completely untouched even when `entity.attachments` is empty or stale, and returns the live attachments;
    - `update(..., { replaceAttachments: true })` (and omitted `options`) preserves owned attachment `id` and `createdAt`, updates changed columns and `updatedAt`, deletes removed attachments, and mints fresh UUIDs for new, blank, non-UUID, duplicate, or foreign-event attachment IDs without touching the foreign event's row;
    - `touchUpdatedAt()` advances `updated_at` monotonically (including back-to-back calls within the same millisecond and when `updated_at` starts `null`), enforces `tenantId`, and rejects with `NotFoundError` for missing, foreign-tenant, or malformed non-UUID IDs without poisoning `tx`.
  **Verify:** `yarn vitest run tests/integration/db/queries/DrizzleHazardousEventRepository.test.ts` fails on the new/updated cases.
- [x] 2.2 **Green & Refactor:** Update `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server.ts`:
  - Extract a clean `syncAttachments(tx, hazardousEventId, attachments, now)` helper (preserving owned UUIDs + `createdAt`, deleting unclaimed rows, updating claimed rows in place, batch-inserting remaining items with `crypto.randomUUID()`).
  - Have `update()` skip attachment deletion/sync when `options?.replaceAttachments === false`, and call `syncAttachments` when `options?.replaceAttachments !== false` (using `insertChildCollections` without duplicating attachment logic).
  - Implement `touchUpdatedAt(id, tenantId, now, tx)` using `throwIfMalformedId(id)` and the monotonic millisecond SQL `UPDATE ... WHERE id = ... AND country_accounts_id = ... RETURNING id` (using `::timestamp`), throwing `NotFoundError` when zero rows match.
  **Verify:** `yarn vitest run tests/integration/db/queries/DrizzleHazardousEventRepository.test.ts` passes.

## 3. Attachment Resolution Helper (`resolveAttachmentsForWrite`) (TDD)

- [x] 3.1 **Red:** Add unit test in `app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.test.ts` verifying that an `existingFile` input with an empty/whitespace `id` (as produced by `attachmentsCsv.ts`) preserves `existing.id` instead of overwriting it with `""`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.test.ts` fails on the new assertion.
- [x] 3.2 **Green:** Update `app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.ts` in the `existingFile` branch: `id: input.id.trim().length > 0 ? input.id : existing.id`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.test.ts` passes.

## 4. `UpdateHazardousEventUseCase` (TDD, Unit)

- [x] 4.1 **Red:** Update `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts`:
  - Record the `options` argument passed to `FakeHazardousEventRepository.update()`.
  - Add unit tests asserting `{ replaceAttachments: false }` is passed when `command.attachments === undefined`, and `{ replaceAttachments: true }` is passed when `command.attachments` is provided (including `[]`).
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts` fails on the new cases.
- [x] 4.2 **Green:** Update `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.ts` to pass `{ replaceAttachments: command.attachments !== undefined }` as the fourth argument to `this.hazardousEventRepository.update(...)`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts` passes.

## 5. `AddHazardousEventAttachmentUseCase` (TDD, Unit)

- [x] 5.1 **Red:** Update `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts`:
  - Update `createHarness` to supply `touchUpdatedAt` and a fake `ITransactionRunner` (supporting rollback simulation) in the updated constructor position.
  - Add unit tests verifying:
    - `touchUpdatedAt` is called before `attachmentRepository.insert` inside the same `tx`;
    - when `touchUpdatedAt` rejects with `NotFoundError` (concurrent parent delete), `attachmentRepository.insert` is not called and any newly stored file is cleaned up via `deleteAttachmentFile()`;
    - when `attachmentRepository.insert` rejects (e.g. `ConflictError`), the transaction rolls back `touchUpdatedAt` and any newly stored file is cleaned up via `deleteAttachmentFile()`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts` fails on the new behavior.
- [x] 5.2 **Green & Refactor:** Update `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.ts`:
  - Widen `hazardousEventRepository` to `Pick<IHazardousEventRepository, "findById" | "touchUpdatedAt">`.
  - Add required `private readonly transactionRunner: ITransactionRunner` as parameter 4.
  - Execute `await this.hazardousEventRepository.touchUpdatedAt(command.hazardousEventId, command.tenantId, new Date(), tx)` followed by `return this.attachmentRepository.insert(attachmentToInsert, tx)` inside `this.transactionRunner.run(...)` (preserving the existing `catch` cleanup around `deleteAttachmentFile`).
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts` passes.

## 6. `DeleteHazardousEventAttachmentUseCase` (TDD, Unit)

- [x] 6.1 **Red:** Update `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts`:
  - Update `createHarness` to supply `touchUpdatedAt` and a fake `ITransactionRunner` (supporting rollback simulation) in the updated constructor position.
  - Add unit tests verifying:
    - `touchUpdatedAt` is called before `attachmentRepository.delete` inside the same `tx`;
    - deleting a missing `attachmentId` throws `NotFoundError` inside the transaction, rolls back `touchUpdatedAt`, and does not call `deleteAttachmentFile()`;
    - when `touchUpdatedAt` rejects with `NotFoundError` (concurrent parent delete), `attachmentRepository.delete` and `deleteAttachmentFile()` are not called.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts` fails on the new behavior.
- [x] 6.2 **Green & Refactor:** Update `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.ts`:
  - Widen `hazardousEventRepository` to `Pick<IHazardousEventRepository, "findById" | "touchUpdatedAt">`.
  - Add required `private readonly transactionRunner: ITransactionRunner` as parameter 4.
  - Execute `touchUpdatedAt` followed by `attachmentRepository.delete` and the `if (!deleted) throw new NotFoundError(...)` check inside `this.transactionRunner.run(...)`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts` passes.

## 7. NestJS Module Wiring (TDD)

- [x] 7.1 **Red:** Update `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` to assert that `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` receive `TRANSACTION_RUNNER` in constructor slot 4 (`transactionRunner`).
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` fails on the updated wiring assertions.
- [x] 7.2 **Green:** Update `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts` so both `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` factories inject `TRANSACTION_RUNNER` in slot 4. Also verify `tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts` still compiles and passes unchanged.
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts` passes.

## 8. End-to-End Integration & Concurrency Regression Tests (PGlite)

- [x] 8.1 **Red → Green:** Add PGlite integration tests in `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts` covering:
  - Partial update omitting `attachments` preserves existing attachment UUIDs and rows (both `Link` and `File`).
  - Update providing `attachments` preserves kept attachment UUIDs (including `existingFile` with blank `id: ""` as in CSV import) while inserting new items and removing omitted ones.
  - Overlapping `UpdateHazardousEventUseCase` + `AddHazardousEventAttachmentUseCase` (where `Update` reads `existingEvent` before `Add` commits) rejects `Update` with `ConcurrentModificationError` and keeps the newly added attachment and file.
  - Overlapping `UpdateHazardousEventUseCase` + `DeleteHazardousEventAttachmentUseCase` (where `Update` reads `existingEvent` before `Delete` commits) rejects `Update` with `ConcurrentModificationError` and never resurrects the deleted attachment.
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts` passes.
- [x] 8.2 **Red → Green:** Add HTTP integration test in `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` reproducing `#886`:
  - `POST /api/v2/hazardous-events/:id/attachments/links` (capture returned `id`),
  - `PUT /api/v2/hazardous-events/:id` (update scalar field),
  - `DELETE /api/v2/hazardous-events/:id/attachments/:id` returns `204` (not `404`), and `GET /:id/attachments` confirms it is gone.
  - Repeat for a file attachment (`POST /:id/attachments/files` → `PUT /:id` → `GET /:id/attachments/:id/download` `200` → `DELETE /:id/attachments/:id` `204`).
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` passes.

## 9. Quality Gates (1–10)

- [x] 9.1 **Gate 1 of 10 (Targeted tests green after refactor):** Run `yarn vitest run` on all modified unit and integration test files (`IHazardousEventRepository.test.ts`, `resolveAttachmentsForWrite.test.ts`, `UpdateHazardousEvent.test.ts`, `AddHazardousEventAttachment.test.ts`, `DeleteHazardousEventAttachment.test.ts`, `DrizzleHazardousEventRepository.test.ts`, `UpdateHazardousEventUseCase.test.ts`, `HazardousEventsController.test.ts`, `HazardousEventsControllerEditLock.test.ts`, `HazardousEventsModule.test.ts`, plus `HazardousEventCsvRoundTrip.test.ts` and `ImportHazardousEventsCsvUseCase.test.ts`).
- [x] 9.2 **Gate 2 of 10 (TypeScript):** Run `yarn tsc` — must exit 0 with zero errors.
- [x] 9.3 **Gate 3 of 10 (Formatting):** Run `npx prettier --check <all-changed-files>` — fix any formatting mismatch with `npx prettier --write <files>`.
- [x] 9.4 **Gate 4 of 10 (Anti-pattern review):** Check `.github/skills/anti-pattern-check/SKILL.md` against all changed files.
- [x] 9.5 **Gate 5 of 10 (SOLID review):** Invoke `solid-reviewer` agent on the changed files and resolve any real findings.
- [x] 9.6 **Gate 6 of 10 (Documentation review):** Run one full-diff documentation sweep via a fresh subagent (comments explain WHY not WHAT, compacted cleanly without losing meaning).
- [x] 9.7 **Gate 7 of 10 (Project conventions review):** Check `.github/copilot-instructions.md` (multi-tenancy, `.server.ts` boundaries, `ourRandomUUID` / UUID handling, error classes).
- [x] 9.8 **Gate 8 of 10 (Code review):** Run `.github/skills/code-review/SKILL.md` in full via a fresh subagent.
- [x] 9.9 **Gate 9 of 10 (Design system, a11y & prototype parity):** **Skipped explicitly** — `ui-classification: non-visual`; no files under `app/domains/*/presentation/`, `app/routes/`, `app/components/`, `app/design-system/`, or styles are touched.
- [x] 9.10 **Gate 10 of 10 (Independent second-opinion review):** Run the platform's independent high-effort code review via a second fresh subagent (or record skip if unavailable on the executing platform).

## 10. Test Quality Audit

- [x] 10.1 Invoke `test-quality-auditor` scoped to all changed files under `app/domains/hazardous-events/**` and their tests under `app/domains/**` / `tests/**`, and resolve any real test gaps found.

## 11. Full Regression Suite

- [x] 11.1 Run `yarn test:run2` (full Vitest + PGlite + DOM suite) and confirm zero new failures (any pre-existing failure must be explicitly verified as pre-existing, not assumed).

## 12. Archive & PR Preparation

- [x] 12.1 Run `opsx:archive` for `ca-he-attachment-stability-and-concurrency` on the same branch before raising the PR targeting `dev`, referencing `Fixes #885` and `Fixes #886` under `#803`.
