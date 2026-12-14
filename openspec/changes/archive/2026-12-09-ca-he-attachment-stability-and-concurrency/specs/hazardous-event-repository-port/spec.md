## MODIFIED Requirements

### Requirement: IHazardousEventRepository interface compiles as a valid, framework-free TypeScript port

The file `app/domains/hazardous-events/application/ports/IHazardousEventRepository.ts` MUST export
an interface named `IHazardousEventRepository` and an options interface named
`HazardousEventUpdateOptions`. `IHazardousEventRepository` MUST declare exactly the fourteen methods
described below with the exact signatures shown (the existing thirteen plus `touchUpdatedAt`). The
file MUST NOT import from any Drizzle, NestJS, or Remix module, **except** `app/db.server.ts`'s
exported `Tx` type, imported as `import type { Tx } from "~/db.server"` — a type-only import, erased
at compile time, so this file never loads `db.server.ts`'s runtime `dr` connection or pool.

#### Scenario: TypeScript compilation succeeds

- **GIVEN** `IHazardousEventRepository.ts` is written with the correct method signatures and no
  disallowed imports
- **WHEN** `yarn tsc` is run
- **THEN** it MUST exit with code 0 and zero type errors referencing this file

### Requirement: update persists a change against a previously-read HazardousEvent, guarded by optimistic locking

`update(entity: HazardousEvent, expectedUpdatedAt: Date | null, tx?: Tx, options?: HazardousEventUpdateOptions): Promise<HazardousEvent>`
MUST be declared on the interface, where `HazardousEventUpdateOptions` declares
`readonly replaceAttachments?: boolean` (defaulting to `true`).

An implementation MUST perform a conditional update that succeeds only when `updatedAt` still
matches `expectedUpdatedAt` (including `null` for never-updated rows), MUST NOT upsert, MUST
atomically replace `hazardDriverIds`, `fieldValues`, and `customFieldValues`, and MUST leave all
child collections untouched on rejection. When `options?.replaceAttachments === false`,
`hazardous_event_attachment` rows MUST be left untouched; otherwise owned existing attachment UUIDs
and `createdAt` MUST be preserved in place, removed rows deleted, and unowned/new/duplicate IDs
inserted with fresh UUIDs. Every SQL statement MUST execute against `tx` when supplied.

#### Scenario: Method signature has exactly three parameters, the third optional

- **GIVEN** the `IHazardousEventRepository` interface's `update` method (scenario title preserved for historical continuity; now has four parameters with two optional)
- **WHEN** its parameter list is inspected
- **THEN** it MUST declare `[entity: HazardousEvent, expectedUpdatedAt: Date | null, tx?: Tx, options?: HazardousEventUpdateOptions]`

#### Scenario: A matching expectedUpdatedAt persists the change and replaces all four child collections

- **GIVEN** a persisted `HazardousEvent` whose stored `updatedAt` equals a caller's
  previously-read value, and a changed entity with updated `hazardDriverIds`, `fieldValues`,
  `customFieldValues`, and `attachments`
- **WHEN** `update(changedEntity, thatPreviouslyReadValue)` is called
- **THEN** the call MUST resolve with the persisted, updated entity
- **AND** a subsequent `findById` MUST resolve all four child collections matching the changed
  entity's sets, preserving owned attachment UUIDs and replacing removed/added attachments

#### Scenario: Omitting replaceAttachments or setting it to true preserves existing owned attachment UUIDs and createdAt

- **GIVEN** a persisted `HazardousEvent` with existing attachments `A` (id `uuid-a`, createdAt `T0`)
  and `B` (id `uuid-b`)
- **WHEN** `update()` is called with matching `expectedUpdatedAt` and `entity.attachments` containing
  `A` (with `id: uuid-a` and updated `title`) plus a new attachment `C` (with temporary id `"temp-1"`),
  omitting `B`
- **THEN** `A` MUST retain `id === uuid-a` and its original `createdAt === T0`, with its updated
  `title` persisted
- **AND** `B` MUST be deleted from `hazardous_event_attachment`
- **AND** `C` MUST be inserted with a newly generated valid UUID (not `"temp-1"`)

#### Scenario: Setting replaceAttachments to false leaves all attachment rows and IDs untouched

- **GIVEN** a persisted `HazardousEvent` with attachment `A` (id `uuid-a`), and an updated entity
  instance whose `description` changed while carrying stale or empty `attachments`
- **WHEN** `update(changedEntity, expectedUpdatedAt, undefined, { replaceAttachments: false })` is
  called
- **THEN** attachment `A` MUST remain in `hazardous_event_attachment` with `id === uuid-a` and
  unchanged columns/timestamps
- **AND** the resolved `HazardousEvent` MUST still include attachment `A` with `id === uuid-a`

#### Scenario: A foreign-event or duplicate attachment ID is never reused as a primary key

- **GIVEN** event `E1` and a distinct event `E2` that owns attachment `X` (id `uuid-foreign`), plus a
  command updating `E1` whose `attachments` array includes an item with `id: uuid-foreign` and two
  items sharing an id owned by `E1` (`uuid-dup`)
- **WHEN** `update()` runs for `E1` with `replaceAttachments: true`
- **THEN** `E2`'s attachment `X` MUST remain untouched
- **AND** `E1`'s item claiming `uuid-foreign` MUST receive a newly generated UUID distinct from
  `uuid-foreign`
- **AND** at most one row under `E1` keeps `uuid-dup`, while the second item receives a newly
  generated UUID

#### Scenario: An expectedUpdatedAt of null matches a row that has never been updated

- **GIVEN** a `HazardousEvent` persisted via `insert()` and never since updated (stored `updatedAt`
  is `null`)
- **WHEN** `update(changedEntity, null)` is called
- **THEN** the call MUST resolve with the persisted, updated entity

#### Scenario: A stale expectedUpdatedAt is rejected with ConcurrentModificationError, no child collection touched

- **GIVEN** a persisted `HazardousEvent` whose stored `updatedAt` no longer matches a caller's
  previously-read value
- **WHEN** `update(changedEntity, thatStaleValue)` is called
- **THEN** the call MUST reject with `ConcurrentModificationError`
- **AND** a subsequent `findById` MUST resolve all four child collections unchanged

#### Scenario: update() never resurrects a concurrently-deleted row

- **GIVEN** a `HazardousEvent` that `delete()` has already fully removed
- **WHEN** `update(changedEntity, thatRow'sLastKnownUpdatedAt)` is called
- **THEN** the call MUST reject with `ConcurrentModificationError` and insert no row

#### Scenario: Concurrent callers updating the same row — the losing write is rejected, the winning write and its child collections persist cleanly

- **GIVEN** a persisted `HazardousEvent` with a known `updatedAt`, and two callers that
  both read it and compute their own distinct changed entity before either writes
- **WHEN** both callers call `update()` with their own changed entity and the same
  previously-read `expectedUpdatedAt`, concurrently, before either resolves
- **THEN** exactly one call MUST resolve successfully
- **AND** the other call MUST reject with `ConcurrentModificationError`
- **AND** the final persisted state (scalar fields and all four child collections) MUST
  match exactly the winning call's entity, with no interleaving of the two calls' values

#### Scenario: A caller-supplied tx's zero-row diagnostic reads within the same transaction

- **GIVEN** an open transaction handle `tx` under which this method's conditional UPDATE matches
  zero rows
- **WHEN** `update(entity, expectedUpdatedAt, tx)` rejects
- **THEN** the diagnostic re-read MUST execute against that same `tx`

## ADDED Requirements

### Requirement: touchUpdatedAt advances updatedAt monotonically and locks the parent row within a caller transaction

`touchUpdatedAt(id: string, tenantId: string, now: Date, tx: Tx): Promise<void>` MUST be declared
with `tx` required. Within `tx`, it MUST lock and update the `hazardous_event` row scoped by `id`
and `tenantId`, strictly advancing `updated_at` at millisecond precision so consecutive same-millisecond
writes still advance it. If no row matches (missing, malformed, or foreign-tenant), it MUST reject
with `NotFoundError` without aborting `tx`.

#### Scenario: Method signature requires tx

- **GIVEN** the `IHazardousEventRepository` interface's `touchUpdatedAt` method
- **WHEN** its parameter list is inspected
- **THEN** it MUST declare `[id: string, tenantId: string, now: Date, tx: Tx]`

#### Scenario: Same-millisecond calls strictly advance updatedAt

- **GIVEN** a persisted `HazardousEvent` with `updatedAt` equal to `T` (or `null`)
- **WHEN** `touchUpdatedAt(id, tenantId, T, tx)` is called inside a transaction and committed
- **THEN** a subsequent `findById(id, tenantId)` MUST resolve an `updatedAt` whose millisecond
  timestamp is strictly greater than `T` (or equals `T` at millisecond precision when `updatedAt` was
  `null`)

#### Scenario: Missing or foreign-tenant event throws NotFoundError without poisoning tx

- **GIVEN** an open transaction `tx` and an `id` that is malformed, missing, or belongs to a
  different tenant than `tenantId`
- **WHEN** `touchUpdatedAt(id, tenantId, new Date(), tx)` is called
- **THEN** it MUST reject with `NotFoundError`
- **AND** `tx` MUST remain usable for subsequent statements if the caller catches the error
