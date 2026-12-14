## Metadata

- `ui-classification: non-visual`
- **Issues:** [#885](https://github.com/PreventionWeb/delta/issues/885), [#886](https://github.com/PreventionWeb/delta/issues/886) (parent: [#803](https://github.com/PreventionWeb/delta/issues/803))
- **DB migration:** None (`hazardous_event.updated_at` and `hazardous_event_attachment` columns already exist; `tests/integration/db/testSchema/` requires no changes)
- **Form-CSV-API `fieldsDef` impact:** None (`fieldsDef` is untouched; CA web-form and CSV updates continue passing `command.attachments` and gain stable attachment UUIDs across updates)

## TypeScript Types & Interfaces Added / Changed

1. **`app/domains/hazardous-events/application/ports/IHazardousEventRepository.ts`**
   - New exported interface:
     ```ts
     export interface HazardousEventUpdateOptions {
     	readonly replaceAttachments?: boolean;
     }
     ```
   - Changed method signature on `IHazardousEventRepository`:
     ```ts
     update(
     	entity: HazardousEvent,
     	expectedUpdatedAt: Date | null,
     	tx?: Tx,
     	options?: HazardousEventUpdateOptions,
     ): Promise<HazardousEvent>;
     ```
   - New method signature on `IHazardousEventRepository`:
     ```ts
     touchUpdatedAt(id: string, tenantId: string, now: Date, tx: Tx): Promise<void>;
     ```
     (`tx` is required, matching `findByIdForUpdate`, because a row lock and concurrency bump only compose safely inside the caller's open transaction.)
2. **`app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.ts`**
   - Narrowed repository dependency type widens from `Pick<IHazardousEventRepository, "findById">` to `Pick<IHazardousEventRepository, "findById" | "touchUpdatedAt">`.
   - Constructor adds required `private readonly transactionRunner: ITransactionRunner` as parameter 4 (immediately after `getWorkflowInstanceByEntityUseCase`, before the optional `storageService?`, `taxonomyRepository?`, `auditLogPort?` parameters).
3. **`app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.ts`**
   - Narrowed repository dependency type widens from `Pick<IHazardousEventRepository, "findById">` to `Pick<IHazardousEventRepository, "findById" | "touchUpdatedAt">`.
   - Constructor adds required `private readonly transactionRunner: ITransactionRunner` as parameter 4 (immediately after `getWorkflowInstanceByEntityUseCase`, before the optional `storageService?`, `auditLogPort?` parameters).

## Design Decisions

### D1 — Conditional attachment sync via `HazardousEventUpdateOptions.replaceAttachments`

`IHazardousEventRepository.update()` takes an optional fourth parameter `options?: HazardousEventUpdateOptions` where `replaceAttachments` defaults to `true` so direct callers of `repo.update(entity, expectedUpdatedAt, tx)` preserve existing full-replace behavior.

`UpdateHazardousEventUseCase.execute()` passes `{ replaceAttachments: command.attachments !== undefined }` to `this.hazardousEventRepository.update(...)`.

- When `command.attachments === undefined` (every `PUT /api/v2/hazardous-events/:id` call and any partial patch omitting `attachments`), `DrizzleHazardousEventRepository.update()` neither deletes nor writes any row in `hazardous_event_attachment`.
- The post-update `loadChildCollections(executor, [id])` call still reads the live attachment rows back into the returned `HazardousEvent` entity.
- Note: `UpdateHazardousEventUseCase`'s audit log snapshot (`oldValues: mapHazardousEventFields(existingEvent)`, `newValues: mapHazardousEventFields(saved)`) remains consistent because `UpdateHazardousEventUseCase` already re-reads inside the transaction and rejects via optimistic lock if a concurrent attachment endpoint bumped `updated_at` in between.

### D2 — In-place attachment sync on `update()` when `replaceAttachments !== false`

This supersedes `ca-shared-attachments-module` Decision 6 ("full delete-and-reinsert with `crypto.randomUUID()` every time") for `update()`.

Inside `DrizzleHazardousEventRepository.update()`'s transaction, after the guarded `UPDATE hazardous_event` returns a matched row (`rows.length > 0`), when `options?.replaceAttachments !== false`:

1. Read existing `id` values from `hazardous_event_attachment` where `hazardous_event_id = id` into `existingIds: Set<string>`.
2. Initialize `claimedIds = new Set<string>()`, `toUpdate = []`, `toInsert = []`.
3. Partition `entity.attachments` in order:
   - If `existingIds.has(attachment.id) && !claimedIds.has(attachment.id)`:
     - Add `attachment.id` to `claimedIds`.
     - Push to `toUpdate`.
   - Otherwise (newly added item, web widget's non-UUID temporary ID, blank CSV ID `""`, duplicate ID within the same `entity.attachments` array, or a UUID belonging to a different event/tenant):
     - Push to `toInsert` with `id: crypto.randomUUID()`.
4. Delete removed rows:
   - If `claimedIds.size === 0`, delete all rows in `hazardous_event_attachment` where `hazardous_event_id = id`.
   - Otherwise, delete rows in `hazardous_event_attachment` where `hazardous_event_id = id AND id NOT IN (...claimedIds)`.
5. For each item in `toUpdate`, update in place:
   - `UPDATE hazardous_event_attachment SET title, type, url, tag, file_key, file_name, file_type, file_size, updated_at = now WHERE id = item.id AND hazardous_event_id = id`.
   - Both `id` and `created_at` remain unchanged.
6. If `toInsert.length > 0`, batch `INSERT` into `hazardous_event_attachment` with the freshly minted UUIDs.

Implementation structure: split attachment insertion out of `insertNonAttachmentChildren` into a dedicated `insertAttachments(tx, hazardousEventId, attachments)` helper, extract `planAttachmentSync(existingIds, attachments)` and `syncAttachments(tx, hazardousEventId, attachments, now)` on `DrizzleHazardousEventRepository` (running in-place `toUpdate` updates with `Promise.all` and reusing `insertAttachments` for `toInsert`), and keep `insert()`'s behavior unchanged (`insert()` always mints fresh `crypto.randomUUID()` IDs for brand-new events so clients cannot collide on primary keys across tenants).

### D3 — `resolveAttachmentsForWrite` preserves `existing.id` when `input.id` is blank

In `app/domains/hazardous-events/application/use-cases/resolveAttachmentsForWrite.ts:74-79`, the `existingFile` branch currently overwrites `id: input.id`. CSV imports map existing attachments via `attachmentsCsv.ts:112` with `id: ""`, which would cause `syncAttachments` to treat retained CSV file attachments as unowned and mint new UUIDs on every CSV update.

Change `existingFile` resolution to:

```ts
id: input.id.trim().length > 0 ? input.id : existing.id,
```

That preserves `existing.id` for CSV updates while keeping all existing unit tests (which pass explicit non-empty `input.id` overrides) green.

### D4 — `touchUpdatedAt` with strictly monotonic millisecond advancement

`DrizzleHazardousEventRepository.update()` checks optimistic concurrency with:

```sql
date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', $expected::timestamp)
```

Notice two critical properties in `hazardousEventTable.ts` and `DrizzleHazardousEventRepository.server.ts:776`:
1. `hazardous_event.updated_at` is `timestamp` **without** time zone (`::timestamp`, not `::timestamptz`).
2. Comparisons truncate to **milliseconds**. If `AddHazardousEventAttachmentUseCase` or `DeleteHazardousEventAttachmentUseCase` runs in the same millisecond as the prior `create`/`update` (common in fast automated tests and bursty API clients), a plain `SET updated_at = $now` could preserve the exact same millisecond and fail to reject a concurrent `UpdateHazardousEventUseCase` call.

Therefore `DrizzleHazardousEventRepository.touchUpdatedAt(id, tenantId, now, tx)` runs:

1. `throwIfMalformedId(id)` first so a non-UUID `id` rejects with `NotFoundError` before issuing SQL inside `tx` (keeping `tx` usable, matching `findById`).
2. Execute inside `tx`:
   ```sql
   UPDATE hazardous_event
   SET updated_at = CASE
     WHEN updated_at IS NOT NULL
       AND date_trunc('milliseconds', updated_at) >= date_trunc('milliseconds', ${now.toISOString()}::timestamp)
     THEN date_trunc('milliseconds', updated_at) + interval '1 millisecond'
     ELSE date_trunc('milliseconds', ${now.toISOString()}::timestamp)
   END
   WHERE id = ${id} AND country_accounts_id = ${tenantId}
   RETURNING id
   ```
3. If `rows.length === 0`, throw `new NotFoundError("HazardousEvent", id)`.

Because PostgreSQL holds a row-level `UPDATE` lock on the matching `hazardous_event` row for the remainder of `tx`, concurrent writers serialize on that row and any earlier caller holding a stale `updatedAt` sees `updated_at` strictly advanced by at least `1ms`.

### D5 — Transaction boundaries and consistent lock ordering

Every mutating path acquires locks in **parent-before-child** order (`hazardous_event` → `hazardous_event_attachment`), preventing deadlocks under concurrent traffic:

1. **`DrizzleHazardousEventRepository.update()`:**
   - Conditional `UPDATE hazardous_event ...` (locks parent row) → syncs/leaves `hazardous_event_attachment`.
   - `UpdateHazardousEventUseCase.execute()` also computes `nextMonotonicTimestamp(existingEvent.updatedAt)` so `updatedAt` never regresses below `existingEvent.updatedAt` if `touchUpdatedAt` previously bumped the event within the same wall-clock millisecond.
2. **`AddHazardousEventAttachmentUseCase.execute()`:**
   - Pre-transaction: `findById` → `getWorkflowInstanceByEntityUseCase.execute` → `assertNotEditLocked` → `resolveTags` → `storeAttachmentFile` (when `command.file` is present).
   - Transaction (`this.transactionRunner.run(async (tx) => ...)`):
     1. `await this.hazardousEventRepository.touchUpdatedAt(command.hazardousEventId, command.tenantId, new Date(), tx)` (locks parent row, advances `updated_at`, verifies parent still exists in tenant).
     2. `return this.attachmentRepository.insert(attachmentToInsert, tx)`.
   - If the transaction rejects (`NotFoundError`, `ConflictError`, or DB error), `touchUpdatedAt` rolls back and the existing `catch` deletes `storedFileKey` before rethrowing.
3. **`DeleteHazardousEventAttachmentUseCase.execute()`:**
   - Pre-transaction: `findById` → `getWorkflowInstanceByEntityUseCase.execute` → `assertNotEditLocked`.
   - Transaction (`this.transactionRunner.run(async (tx) => ...)`):
     1. `await this.hazardousEventRepository.touchUpdatedAt(command.hazardousEventId, command.tenantId, new Date(), tx)` (locks parent row, advances `updated_at`).
     2. `const deleted = await this.attachmentRepository.delete(command.hazardousEventId, command.attachmentId, tx)`.
     3. `if (!deleted) throw new NotFoundError("HazardousEventAttachment", command.attachmentId)`.
   - Throwing `NotFoundError` inside the transaction rolls back `touchUpdatedAt`, so deleting a missing or wrong-event attachment leaves `hazardous_event.updated_at` untouched.
   - File deletion (`this.storageService.deleteAttachmentFile(...)`) and `auditLogPort.record(...)` remain outside this change's scope per Item #7 (note: having `attachmentRepository.delete` commit before `deleteAttachmentFile` runs is directly compatible with Item #7).

**Concurrency interleavings verified by this design:**

- `Update` reads `T1` → `AddAttachment` commits (`updated_at` becomes `T2 > T1`, attachment row `A` inserted) → `Update` runs `UPDATE ... WHERE updated_at = T1`: matches 0 rows → throws `ConcurrentModificationError`; attachment `A` and its file remain intact.
- `Update` reads `T1` → `DeleteAttachment` commits (`updated_at` becomes `T2 > T1`, attachment row `B` deleted) → `Update` runs `UPDATE ... WHERE updated_at = T1`: matches 0 rows → throws `ConcurrentModificationError`; attachment `B` is never resurrected.
- `Update` commits first (`updated_at` becomes `T2`) → `AddAttachment` / `DeleteAttachment` enters its transaction after `Update` releases its row lock: `touchUpdatedAt` advances `T2` → `T3` and inserts/deletes against current committed state (unless `Update` was followed by a workflow lock or parent deletion; note `Add`/`Delete` still read workflow status pre-transaction per `add-hazardous-event-attachment` / `delete-hazardous-event-attachment` specs).
- Concurrent `DeleteHazardousEvent` vs `AddAttachment` / `DeleteAttachment`: if delete commits first, `touchUpdatedAt` throws `NotFoundError`, rolling back the attachment write and cleaning up any uploaded file.

### D6 — Testing strategy (`yarn test:run2`)

- **PGlite (`yarn test:run2`)** covers all unit tests (`IHazardousEventRepository.test.ts`, `resolveAttachmentsForWrite.test.ts`, `UpdateHazardousEvent.test.ts`, `AddHazardousEventAttachment.test.ts`, `DeleteHazardousEventAttachment.test.ts`) and PGlite integration tests (`DrizzleHazardousEventRepository.test.ts`, `UpdateHazardousEventUseCase.test.ts`, `HazardousEventsController.test.ts`, `HazardousEventsModule.test.ts`).
- **Known PGlite limitation:** PGlite executes queries sequentially on a single embedded connection, so physical multi-connection row-lock blocking cannot be observed directly under PGlite. Concurrency tests under PGlite therefore exercise deterministic interleavings (e.g., reading `existingEvent` before `AddAttachment` / `DeleteAttachment` commits, then calling `UpdateHazardousEventUseCase.execute()` with `expectedUpdatedAt` or via a mocked `findById` / `transactionRunner` sequence), while real PostgreSQL row-lock serialization relies on the parent-before-child SQL `UPDATE` order in D4–D5.
