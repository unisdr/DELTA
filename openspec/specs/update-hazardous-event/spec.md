# update-hazardous-event Specification

## Purpose

Merges caller-supplied field changes into an existing, tenant-owned `HazardousEvent`, re-validates
a changed causal link (cycle and temporal order) before persisting, and optionally records a
bundled spatial reading against the same event in the same submission.

## Requirements

### Requirement: A missing WorkflowInstance on the existing event degrades gracefully

`execute()` SHALL NOT throw when no `WorkflowInstance` exists for the existing event identified by
`command.id`/`command.tenantId`. The resolved result's `workflowStatus` SHALL be `null` in this
case, and the rest of the update (merge, persist, causal-link revalidation, bundled spatial
observation) SHALL proceed exactly as it would for an event whose `WorkflowInstance` is in an
unlocked status. This resolves `DEF-031` for this use case: an event created before this
refactor has no `WorkflowInstance` row unless a migration created one, and Phase 6 does not depend on
Phase M. A missing `WorkflowInstance` is treated as not edit-locked (see "A workflow-locked event is
refused for every caller, before any side effect").

This requirement was not previously documented in this spec even though the superseded behavior
(throwing `NotFoundError`) was already implemented and tested — a pre-existing spec/test gap, not
introduced by this change.

#### Scenario: An existing event with no WorkflowInstance can still be updated

- **GIVEN** an existing `HazardousEvent` within `command.tenantId` that has no associated
  `WorkflowInstance`
- **WHEN** `execute(command)` is called with valid field changes for that event
- **THEN** `execute()` SHALL NOT throw
- **AND** the update SHALL be persisted
- **AND** the resolved result's `workflowStatus` SHALL be `null`

#### Scenario: An existing event with a WorkflowInstance is unaffected

- **GIVEN** an existing `HazardousEvent` within `command.tenantId` with an associated
  `WorkflowInstance` whose status is `DRAFT`, `REVISION_REQUESTED` or `REJECTED`
- **WHEN** `execute(command)` is called with valid field changes for that event
- **THEN** the resolved result's `workflowStatus` SHALL equal the `WorkflowInstance`'s current
  status, not `null`

### Requirement: Update an existing event's fields via a partial-patch command

`UpdateHazardousEventUseCase.execute(command)` SHALL load the existing `HazardousEvent` identified
by `command.id` within `command.tenantId`, apply only the fields present in `command` (a field
absent from `command`, i.e. `undefined`, MUST leave the existing entity's stored value for that
field unchanged), re-validate the resulting merged entity, persist it, and resolve a result
reflecting the merged, persisted state — including a `workflowStatus` that is `null` when the
existing event has no associated `WorkflowInstance` (see "A missing WorkflowInstance on the
existing event degrades gracefully" above), rather than always a definite `Status` value.

An explicit `null` on a nullable field (`hazardousEventStatus`, `specificHazardLocalName`,
`specificHazardNationalName`) MUST set that field to `null`, distinct from the field being absent
from `command` entirely.

A present collection field (`hazardDriverIds`, `attachments`, `fieldValues`,
`customFieldValues`) MUST fully replace the existing entity's stored collection for that field —
not merge per-element against it. A collection field absent from `command` MUST leave the
existing entity's stored collection for that field entirely unchanged.

#### Scenario: A present scalar field replaces the existing value

- **GIVEN** an existing `HazardousEvent` with `description: "Original"`
- **WHEN** `execute()` is called with `command.description: "Updated"` and every other field
  absent
- **THEN** the resolved result's `description` SHALL equal `"Updated"`
- **AND** every other field SHALL equal the existing entity's stored value, unchanged

#### Scenario: An absent scalar field leaves the existing value unchanged

- **GIVEN** an existing `HazardousEvent` with `magnitude: "5.2"`
- **WHEN** `execute()` is called with `command.magnitude` absent (not present on the command
  object) and at least one other field present
- **THEN** the resolved result's `magnitude` SHALL equal `"5.2"`, unchanged

#### Scenario: An explicit null on a nullable field sets it to null, distinct from absence

- **GIVEN** an existing `HazardousEvent` with `specificHazardLocalName: "Local name"`
- **WHEN** `execute()` is called with `command.specificHazardLocalName: null`
- **THEN** the resolved result's `specificHazardLocalName` SHALL be `null`

#### Scenario: A present collection field fully replaces the existing collection

- **GIVEN** an existing `HazardousEvent` with `hazardDriverIds: ["driver-a", "driver-b"]`
- **WHEN** `execute()` is called with `command.hazardDriverIds: ["driver-c"]`, where `"driver-c"`
  is present in the tenant's valid hazard driver set
- **THEN** the resolved result's `hazardDriverIds` SHALL equal exactly `["driver-c"]`,
  not a union with the prior collection

#### Scenario: A carried-over collection id is re-validated, not assumed still valid

- **GIVEN** an existing `HazardousEvent` with `hazardDriverIds: ["driver-a"]`, and `"driver-a"` has
  since been removed from the tenant's valid hazard driver set
- **WHEN** `execute()` is called with `command.hazardDriverIds` absent (carrying the existing
  collection over unchanged)
- **THEN** `execute()` SHALL throw `ValidationError`, the same as if `"driver-a"` had been newly
  submitted and found invalid

#### Scenario: Failure — the event does not exist under the caller's tenant

- **GIVEN** `command.id` does not correspond to any `HazardousEvent` within `command.tenantId`
  (either the id does not exist at all, or it exists under a different tenant)
- **WHEN** `execute()` is called
- **THEN** it SHALL throw `NotFoundError`
- **AND** no write of any kind SHALL occur

#### Scenario: A missing or non-string actingUserId is rejected before any write

- **GIVEN** a command whose `actingUserId` is an empty string, or a non-string value reachable only
  by a caller bypassing the compile-time type
- **WHEN** `execute()` is called
- **THEN** it SHALL throw `ValidationError`
- **AND** no write of any kind SHALL occur

### Requirement: A changed causal link is re-validated for cycles and temporal order before persisting

When `command.causeId` resolves to a non-empty string (a new or changed cause), `execute()` SHALL,
before persisting any change: verify the referenced cause event exists within `command.tenantId`;
reject the change if linking it would close a cycle in the existing causal graph; and reject the
change if the cause event's `startDate` is later than the (merged) updated event's own `startDate`.

#### Scenario: A cross-tenant or non-existent causeId is rejected

- **GIVEN** `command.causeId` does not correspond to any `HazardousEvent` within `command.tenantId`
- **WHEN** `execute()` is called
- **THEN** it SHALL throw `NotFoundError`
- **AND** no write of any kind SHALL occur

#### Scenario: A causeId that would close a cycle is rejected

- **GIVEN** a stored causal chain where the event being updated is already reachable, through one
  or more existing edges, as a cause of `command.causeId` (so linking `command.causeId` as this
  event's own cause would close a cycle)
- **WHEN** `execute()` is called with that `command.causeId`
- **THEN** it SHALL throw `ConflictError`
- **AND** no write of any kind SHALL occur

#### Scenario: A causeId whose startDate is later than the updated event's startDate is rejected

- **GIVEN** the referenced cause event's `startDate` is later than the (merged) updated event's
  own `startDate`, both in valid zero-padded format
- **WHEN** `execute()` is called with that `command.causeId`
- **THEN** it SHALL throw `ConflictError`
- **AND** no write of any kind SHALL occur

#### Scenario: A causeId whose startDate equals the updated event's startDate is accepted

- **GIVEN** the referenced cause event's `startDate` exactly equals the (merged) updated event's
  own `startDate`
- **WHEN** `execute()` is called with that `command.causeId`
- **THEN** `execute()` SHALL NOT throw for this reason, and the causal link SHALL be persisted

#### Scenario: A malformed startDate on either side skips the temporal check without blocking

- **GIVEN** the referenced cause event's `startDate`, the updated event's own `startDate`, or both,
  do not match the zero-padded `YYYY`/`YYYY-MM`/`YYYY-MM-DD` format
- **WHEN** `execute()` is called with a `command.causeId` that passes the cycle check
- **THEN** `execute()` SHALL NOT throw for the temporal reason, and the causal link SHALL be
  persisted (subject to every other check)

#### Scenario: An unchanged event's own startDate edit does not re-trigger checks against an omitted causeId

- **GIVEN** an existing `HazardousEvent` that already has a stored `causeId`
- **WHEN** `execute()` is called with `command.startDate` present (changed) and `command.causeId`
  absent
- **THEN** `execute()` SHALL NOT perform the cycle or temporal check, and SHALL NOT alter the
  existing causal link

### Requirement: An omitted causeId leaves the existing causal link untouched; null or empty string clears it

`execute()` SHALL treat `command.causeId` as a tri-state field: absent (`undefined`) MUST leave
any existing causal link for this event completely unchanged (no read or write against the causal
chain of any kind); `null` or `""` MUST remove any existing causal link for this event with no
replacement; a non-empty string MUST replace any existing causal link with one from the given
cause to this event.

#### Scenario: Omitted causeId performs no causal-chain read or write

- **GIVEN** an existing `HazardousEvent` with an existing causal link
- **WHEN** `execute()` is called with `command.causeId` absent
- **THEN** the existing causal link SHALL remain exactly as it was
- **AND** no cycle check, temporal check, or causal-chain write SHALL occur

#### Scenario: Explicit null clears an existing causal link with no replacement

- **GIVEN** an existing `HazardousEvent` with an existing causal link to some cause event
- **WHEN** `execute()` is called with `command.causeId: null`
- **THEN** the existing causal link SHALL be removed
- **AND** no new causal link SHALL be created

#### Scenario: Empty string clears an existing causal link, same as null

- **GIVEN** an existing `HazardousEvent` with an existing causal link to some cause event
- **WHEN** `execute()` is called with `command.causeId: ""`
- **THEN** the existing causal link SHALL be removed
- **AND** no new causal link SHALL be created

#### Scenario: A non-empty causeId replaces any existing causal link

- **GIVEN** an existing `HazardousEvent` with an existing causal link to cause event `X`
- **WHEN** `execute()` is called with `command.causeId` set to a different, valid cause event `Y`
- **THEN** the event's causal link SHALL reference `Y`, and SHALL NOT also reference `X`

### Requirement: A bundled spatial reading is delegated, not duplicated

When `command.spatialObservation` is present, `execute()` SHALL record it against the
just-updated event by delegating to `RecordSpatialObservationUseCase`, supplying `tenantId`,
`hazardousEventId`, and this call's own transaction handle (see "The full write sequence runs as
one atomic transaction" below) from the already-validated update itself (never from
caller-supplied values inside `command.spatialObservation` — `UpdateHazardousEventCommand.
spatialObservation`'s type excludes `tenantId`, `hazardousEventId`, and `tx` for this reason).
Any error the delegated call raises SHALL propagate to `execute()`'s own caller unmodified.

#### Scenario: A bundled spatial reading is recorded against the updated event

- **GIVEN** `command.spatialObservation` is present with valid geometries and division ids
- **WHEN** `execute()` is called
- **THEN** a spatial observation SHALL be recorded against `command.id` under `command.tenantId`
- **AND** the recorded observation's `hazardousEventId`/`tenantId` SHALL match `command.id`/
  `command.tenantId` regardless of any value present inside `command.spatialObservation`

#### Scenario: No spatialObservation means no spatial-reading call at all

- **GIVEN** `command.spatialObservation` is absent
- **WHEN** `execute()` is called
- **THEN** no spatial-observation read or write SHALL occur

#### Scenario: A duplicate-time conflict from the delegated call propagates unmodified

- **GIVEN** `command.spatialObservation` targets an `observationTime` that already has a recorded
  reading, and `command.spatialObservation.confirmReplace` is absent or `false`
- **WHEN** `execute()` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the `HazardousEvent`'s own field and causal-link changes from this same call SHALL NOT
  be persisted — the whole transaction, including the already-attempted field/causal-link
  writes earlier in this same `execute()` call, rolls back together (supersedes this scenario's
  prior "already persisted, not rolled back" framing, `DEF-026`, closed by this change)

### Requirement: Concurrent callers racing to set each other's causeId can jointly write a cycle

Two concurrent `execute()` calls, each reading the causal graph before the other's write resolves,
MAY each independently pass the cycle check against a stale snapshot and both persist, resulting
in a real cycle written to storage. This is a known, accepted limitation (design.md Risks), not
prevented by this requirement — the system SHALL NOT silently and incorrectly report "no cycle"
to either caller; each caller's own cycle check SHALL still evaluate correctly against the
snapshot it read.

#### Scenario: Two concurrent updates each setting the other as their cause can both succeed

- **GIVEN** two existing events `A` and `B` with no existing causal link between them
- **WHEN** two concurrent `execute()` calls are made — one setting `A`'s `causeId` to `B`, the
  other setting `B`'s `causeId` to `A` — such that each call's cycle check reads the causal graph
  before the other call's write resolves
- **THEN** each individual call's own cycle check SHALL evaluate correctly against the snapshot it
  read (neither call is itself buggy in isolation)
- **AND** the two calls' writes, taken together, MAY result in a stored cycle (`A` causes `B` and
  `B` causes `A`) — a documented, accepted race (design.md Risks), not silently prevented by this
  change

### Requirement: A stale read is rejected via optimistic locking, not silently overwritten

`UpdateHazardousEventUseCase.execute(command)` SHALL persist the merged entity via
`IHazardousEventRepository.update(mergedEntity, existingEvent.updatedAt)` —
`existingEvent.updatedAt` is the value read earlier in the same `execute()` call via
`findById`, before any merge or re-validation. `execute()` SHALL NOT catch
`ConcurrentModificationError` thrown by `update()` — it SHALL propagate unmodified to
`execute()`'s own caller, matching `5j`'s identical "propagate unmodified, no retry loop"
precedent for `ProcessWorkflowActionUseCase` (design.md Decision 6 there).

#### Scenario: update() is called with the previously-read updatedAt, not a freshly-computed one

- **GIVEN** an existing `HazardousEvent` whose stored `updatedAt` is read via `findById`
  at the start of `execute()`
- **WHEN** `execute()` persists the merged entity
- **THEN** `IHazardousEventRepository.update` SHALL be called with that exact
  previously-read `updatedAt` value as its second argument, not any value computed later
  in the same call

#### Scenario: A ConcurrentModificationError from update() propagates unmodified, no retry

- **GIVEN** a fake `IHazardousEventRepository.update` stubbed to reject with
  `ConcurrentModificationError`
- **WHEN** `execute(command)` is called
- **THEN** the call SHALL reject with that same `ConcurrentModificationError`, unmodified
- **AND** `IHazardousEventRepository.update` SHALL have been called exactly once — no
  retry of any kind SHALL be attempted

#### Scenario: Concurrent callers updating the same event, each reading before either writes — the losing call is rejected

- **GIVEN** an existing `HazardousEvent`, and two concurrent `execute()` calls for the
  same `command.id`/`command.tenantId`, each with a different field change, both calling
  `findById` (and so reading the same `updatedAt`) before either call's own `update()`
  resolves
- **WHEN** both calls' `update()` invocations race against the real adapter
- **THEN** exactly one call SHALL resolve successfully
- **AND** the other call SHALL reject with `ConcurrentModificationError`, unmodified,
  from `execute()` itself
- **AND** the final persisted state SHALL reflect only the winning call's change, with no
  silent last-write-wins merge of the two calls' distinct field changes

### Requirement: The full write sequence runs as one atomic transaction, including the delegated spatial-observation call

`execute()`'s writes — `IHazardousEventRepository.update`, the causal-link change (when present,
via `ICausalChainRepository.replaceCauseEdge`), and the delegated
`RecordSpatialObservationUseCase.execute()` call (when `command.spatialObservation` is present) —
SHALL run inside a single transaction, with the resulting transaction handle passed to every one
of those calls. A rejection from any of them SHALL roll back every write already made earlier in
that same `execute()` call. The structured log event on success SHALL be emitted only after the
transaction has resolved successfully; it SHALL NOT be emitted when the transaction rolls back.
This does not change `execute()`'s own write order (unchanged from today) or its
`ConcurrentModificationError` propagation contract (unchanged — see "A stale read is rejected via
optimistic locking, not silently overwritten," unaffected by this change).

#### Scenario: A successful call with a causal-link change and a bundled spatial reading commits all three writes and logs exactly once

- **GIVEN** a valid `UpdateHazardousEventCommand` with a new `causeId` and a
  `spatialObservation`
- **WHEN** `execute(command)` resolves successfully
- **THEN** the updated `HazardousEvent`, its new causal edge, and the spatial observation SHALL
  all be persisted
- **AND** exactly one structured log event SHALL be emitted, and only after all writes have
  committed

#### Scenario: A rolled-back transaction leaves the HazardousEvent's prior field values and causal link intact, regardless of which write failed

- **GIVEN** a valid `UpdateHazardousEventCommand` with a changed `description` and a new
  `causeId`, and a fake `ICausalChainRepository.replaceCauseEdge` stubbed to reject with a
  generic `Error`
- **WHEN** `execute(command)` is called
- **THEN** the call SHALL reject with that same `Error`
- **AND** a subsequent `findById` for the same event SHALL resolve the event's prior
  `description` and prior causal link, unchanged — not the attempted new values
- **AND** no log event SHALL be emitted

### Requirement: The event's legacy HIP columns are re-stamped on every update, unconditionally, inside the same transaction

`UpdateHazardousEventUseCase.execute()` SHALL call
`IHipCrosswalkPort.resolve(updatedEvent.specificHazardId)` — the merged, final `specificHazardId`
(the command's new value when provided, otherwise the existing event's own) — and, inside the same
`transactionRunner.run()` block, call `IHipCrosswalkPort.stamp(saved.id, command.tenantId, <the
resolved ids>, tx)` immediately after `IHazardousEventRepository.update()` succeeds. This SHALL run
on every successful update, regardless of whether `command.specificHazardId` was present or
different from the existing value — the HIP crosswalk is always re-derived fresh from whatever
`specificHazardId` the event holds after this update, never left stale.

#### Scenario: An update that does not change specificHazardId still re-stamps

- **GIVEN** an existing event with `specificHazardId: "sh-1"`, and an `UpdateHazardousEventCommand`
  that omits `specificHazardId` entirely (changes only `description`)
- **WHEN** `execute(command)` resolves successfully
- **THEN** `IHipCrosswalkPort.resolve` SHALL have been called with `"sh-1"`
- **AND** `IHipCrosswalkPort.stamp` SHALL have been called exactly once with the freshly-resolved ids

#### Scenario: An update that changes specificHazardId to one whose crosswalk is null clears the stale HIP columns

- **GIVEN** an existing event whose `hip_cluster_id` is currently non-null (from a prior stamp), and
  an `UpdateHazardousEventCommand` with `specificHazardId` set to a hazard whose cluster's
  `sourceRefId` is `null`
- **WHEN** `execute(command)` resolves successfully
- **THEN** `IHipCrosswalkPort.stamp` SHALL have been called with `hipClusterId: null`
- **AND** the event's `hip_cluster_id` column SHALL be `NULL` afterward — not the stale prior value

#### Scenario: The optimistic-lock loser in a concurrent update never stamps

- **GIVEN** two concurrent `execute()` calls against the same event, both reading the same
  `existingEvent.updatedAt`
- **WHEN** the first call's `IHazardousEventRepository.update()` commits, and the second call's
  `update()` is then attempted against the now-stale `expectedUpdatedAt`
- **THEN** the second call's `update()` SHALL reject with `ConcurrentModificationError`
- **AND** the second call's `IHipCrosswalkPort.stamp` SHALL NOT have been called — a row can never
  end up with one caller's content and a different caller's HIP ids

#### Scenario: A stamp() failure rolls back the whole transaction, including the update already applied

- **GIVEN** a valid `UpdateHazardousEventCommand` against an existing event, and a fake
  `IHipCrosswalkPort.stamp` stubbed to reject with a generic `Error`
- **WHEN** `execute(command)` is called
- **THEN** the call SHALL reject with that same `Error`
- **AND** the event's row SHALL be unchanged from before this call (the update itself rolls back too)

### Requirement: Newly-added File-type attachments are promoted on update

When `UpdateHazardousEventUseCase.execute(command)` is called with a present `attachments`
collection containing one or more new `File`-type items, each new item SHALL be promoted from
its staged (temp) location to permanent, tenant-scoped storage via the shared
attachments port as part of the same write, matching `create-hazardous-event`'s own
promotion behavior.

#### Scenario: A newly-added File-type attachment is promoted on update

- **GIVEN** an existing `HazardousEvent` with no attachments
- **WHEN** `execute(command)` is called with `command.attachments` containing one new
  `File`-type item referencing a file currently staged in temp storage
- **THEN** the file is moved to permanent storage before the use case resolves
- **AND** the persisted attachment row's `file_key` refers to the permanent location

### Requirement: File-type attachments removed by an update are deleted from disk

Because `attachments` is a full-replace collection field (see "Update an existing event's fields
via a partial-patch command"), any existing `File`-type attachment whose `file_key` is not
present in the new `command.attachments` collection SHALL have its on-disk file deleted via the
shared attachments port. Without a caller `tx` this happens as part of the same write, as its
last step. With a caller `tx` the use case does not delete the file. It returns the key in
`fileKeysToDelete`, and the caller deletes it after its own commit (see "An optional caller
transaction lets a batch caller own the commit"). `Link`-type attachments removed this way
require no file-storage call.

#### Scenario: Removing a File-type attachment deletes its on-disk file

- **GIVEN** an existing `HazardousEvent` with one `File`-type attachment already promoted to
  permanent storage
- **WHEN** `execute(command)` is called without `tx`, with `command.attachments` present and not
  containing that attachment
- **THEN** the attachment row is removed
- **AND** its on-disk file is deleted via the shared attachments port

#### Scenario: Under a caller transaction the removed file is returned, not deleted

- **GIVEN** an existing `HazardousEvent` with one promoted `File`-type attachment K
- **WHEN** `execute(command)` is called with a caller `tx` and `command.attachments` not
  containing K
- **THEN** the attachment row is removed within `tx`
- **AND** no file-storage delete operation is invoked, and the result's `fileKeysToDelete` is `[K]`

#### Scenario: Removing a Link-type attachment requires no file-storage call

- **GIVEN** an existing `HazardousEvent` with one `Link`-type attachment
- **WHEN** `execute(command)` is called with `command.attachments` present and not containing
  that attachment
- **THEN** the attachment row is removed
- **AND** no file-storage delete operation is invoked

#### Scenario: An absent attachments field leaves existing files untouched

- **GIVEN** an existing `HazardousEvent` with one `File`-type attachment already promoted to
  permanent storage
- **WHEN** `execute(command)` is called with `command.attachments` absent (`undefined`)
- **THEN** the existing attachment row and its on-disk file are both left unchanged

### Requirement: An audit row is written inside the same transaction as an update

`UpdateHazardousEventUseCase.execute()` SHALL write one `audit_logs` row — `tableName:
"hazardous_event"`, `recordId` the event's id, `userId: command.actingUserId`, `action: "Update
hazardous event"`, `oldValues` the full pre-update row, `newValues` the full updated row,
`countryAccountsId: command.tenantId` — as part of the same transaction as the row update, not
after it.

#### Scenario: A successful update writes exactly one correctly-shaped audit row

- **WHEN** `execute()` is called with a valid command and completes successfully
- **THEN** exactly one new `audit_logs` row exists for the event's id afterward
- **AND** its `action` is `"Update hazardous event"`, its `oldValues` matches the event's state
  before this update, and its `newValues` matches the event's state after this update
- **AND** its `countryAccountsId` equals `command.tenantId`

#### Scenario: A failure inside the update's own transaction leaves no audit row either

- **WHEN** `execute()`'s transaction fails partway through (e.g. the HIP crosswalk stamp step, the
  causal-edge change, or the spatial-observation delegation throws) after the row update but
  before the transaction commits
- **THEN** the row update is rolled back
- **AND** no new `audit_logs` row from this attempted update exists afterward

### Requirement: An optional caller transaction lets a batch caller own the commit

`UpdateHazardousEventCommand` SHALL accept an optional `tx?: Tx`. When `tx` is given,
`UpdateHazardousEventUseCase.execute` MUST:

- run every pre-write read on `tx` (NOD-12): the existing event `findById`, the workflow lookup
  (`GetWorkflowInstanceByEntityUseCase` with `tx`), the taxonomy valid-id reads,
  `hipCrosswalkPort.resolve`, and the cause `findById` and `findReachableEdgesFrom`. That way an
  event written earlier in the same caller transaction is visible, and no second connection is
  needed;
- run its write sequence through `ITransactionRunner.run(fn, tx)`;
- still log `hazardous_event.updated` (and `spatial_observation.recorded`) once, as without `tx`
  (user decision, 2026-11-25), at savepoint release, before the caller commits;
- **not** delete the on-disk files of File-type attachments that this update removes. It MUST
  return their file keys in the result as `fileKeysToDelete`, so the caller deletes them only
  after its own transaction commits (roadmap 6d-2, NOD-7). Deleting them inside the savepoint
  would remove the files before the caller commits, so a later rollback would leave rows that
  point at deleted files.

Without `tx`, behaviour and logging are unchanged: removed files are deleted as the last step of
the use case's own transaction, and `fileKeysToDelete` is empty.

Optimistic locking, the audit row, the HIP re-stamp and the attachment promotion rules still
apply. A rejection still throws. It never returns an `ok: false` value that a caller could commit
past (the DEF-047 confirmation).

#### Scenario: An update inside a caller transaction is undone by the caller's rollback

- **GIVEN** an existing event E and a caller transaction `outer`
- **WHEN** `execute({ id: E, description: "new", tx: outer, ... })` resolves and the caller then
  rolls back `outer`
- **THEN** E's `description` and `updated_at` are unchanged
- **AND** no new audit row exists for E

#### Scenario: The success log is still written when a caller transaction is given

- **WHEN** `execute({ id: E, description: "new", tx: outer, ... })` resolves
- **THEN** one `hazardous_event.updated` line is logged for E

#### Scenario: A rejected update throws inside the caller transaction

- **GIVEN** a caller transaction `outer`
- **WHEN** `execute({ id: E, startDate: "2026-06-01", endDate: "2026-01-01", tx: outer, ... })`
  is called (the entity rejects a start after the end; a malformed date is caught earlier, by
  the CSV mapper)
- **THEN** it rejects with `ValidationError`
- **AND** `outer` is still usable for further statements

#### Scenario: Two caller transactions updating the same event

- **GIVEN** event E and two caller transactions that both read E before either writes
- **WHEN** both call `execute` for E concurrently
- **THEN** at most one update to E commits
- **AND** the other rejects with `ConcurrentModificationError` (the existing optimistic lock)

#### Scenario: Removed files are returned, not deleted, under a caller transaction

- **GIVEN** an event E with a promoted File-type attachment K, a storage port that records its
  calls, and a caller transaction `outer`
- **WHEN** `execute({ id: E, attachments: [], tx: outer, ... })` resolves
- **THEN** the result's `fileKeysToDelete` is `[K]`
- **AND** the storage port recorded no `delete` call
- **AND** when the caller then rolls back `outer`, E still lists K and file K still exists

#### Scenario: Without a caller transaction removed files are still deleted

- **GIVEN** an event E with a promoted File-type attachment K
- **WHEN** `execute({ id: E, attachments: [], ... })` resolves without `tx`
- **THEN** file K is deleted through the storage port, and `fileKeysToDelete` is `[]`

### Requirement: Attachment rules are enforced for every caller before any write

When `command.attachments` is present, `UpdateHazardousEventUseCase.execute` SHALL reject the
command with `ValidationError` (context `field: "attachments"`) before any read or write when an
item is a Link with a URL that is not absolute `http`/`https`, or has a `tag` that is neither
`null` nor a list of objects whose `id` and `name` are strings. An absent `attachments` field
leaves stored attachments untouched and is not checked, so existing rows still rehydrate.

#### Scenario: A data: link is rejected by the use case

- **WHEN** `execute` is called with a Link attachment `data:text/html,x`
- **THEN** it rejects with `ValidationError` on `attachments` and nothing is written

### Requirement: An optional expected version rejects a change based on a stale read

`UpdateHazardousEventCommand` SHALL accept an optional `expectedUpdatedAt: Date | null`, the
`updatedAt` the caller based its change on. When it is given and differs from the stored
`updatedAt` (to the millisecond, `null` included), `execute` MUST reject with
`ConcurrentModificationError` before any write. Without it, the existing optimistic lock against
the use case's own read is unchanged. The CSV import passes the export projection's `updatedAt`,
so two overlapping imports cannot both commit a change to one event.

#### Scenario: A change based on an older read is rejected

- **GIVEN** an event E whose `updatedAt` is T2
- **WHEN** `execute` is called for E with `expectedUpdatedAt` T1 (earlier than T2)
- **THEN** it rejects with `ConcurrentModificationError` and nothing is written

### Requirement: A workflow-locked event is refused for every caller, before any side effect

`UpdateHazardousEventUseCase.execute(command)` SHALL refuse to update an event whose workflow status
is locked by the validation-workflow edit lock (`isEditLocked`: `SUBMITTED`, `APPROVED` or
`PUBLISHED`).

- It SHALL reject with an `AuthorizationError` (code `FORBIDDEN`, status hint 403). The message is
  "Record cannot be edited in its current workflow status", the same message HE's edit-route guard
  uses. The error's `context` SHALL be
  `{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`: the reason discriminator, the event id, and the workflow status that locked
  it. `RecordSpatialObservationUseCase` refuses a locked event with the same message and context
  shape.
- The refusal SHALL apply to every caller: the `he-preview` edit route, the CSV import and the REST
  API's `PUT /:id`. The command SHALL carry no role field, and no second status check SHALL depend on
  one.
- A refused call SHALL have no side effects:
  - no `HazardousEvent` row update;
  - no audit-log entry;
  - no HIP crosswalk stamp;
  - no causal-link change;
  - no spatial observation;
  - no attachment file promoted or deleted;
  - no `hazardous_event.updated` success log.
- One exception: when only the nested spatial read sees the lock, the refusal comes after attachment
  promotion. Every database write rolls back, but a newly promoted file may stay behind (design.md D4).

An event with status `DRAFT`, `REVISION_REQUESTED`, `REJECTED`, or no workflow instance SHALL be
updated exactly as before this change.

#### Scenario: A submitted event is refused

- **GIVEN** an existing event in `command.tenantId` whose workflow status is `SUBMITTED`
- **WHEN** `execute(command)` is called with a changed `description`
- **THEN** it MUST reject with `AuthorizationError` whose message is "Record cannot be edited in its
  current workflow status" and whose `context` is
  `{ reason: "EDIT_LOCKED", hazardousEventId: <the event id>, workflowStatus: "SUBMITTED" }`
- **AND** a later read of the event MUST return its previous `description`
- **AND** no audit-log entry MUST be recorded for the call

#### Scenario: An approved or published event is refused

- **GIVEN** an existing event whose workflow status is `APPROVED`, or one whose status is
  `PUBLISHED`
- **WHEN** `execute(command)` is called with any field change
- **THEN** it MUST reject with `AuthorizationError`, and nothing MUST be written

#### Scenario: A refused update with new attachments promotes no file

- **GIVEN** an existing event whose workflow status is `PUBLISHED`
- **AND** a command whose `attachments` add a new File-type attachment
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`
- **AND** the attachment storage port's `promote` and `delete` MUST NOT have been called

#### Scenario: A refused update with a spatial reading and a cause records neither

- **GIVEN** an existing event whose workflow status is `SUBMITTED`
- **AND** a command with a `spatialObservation` and a new `causeId`
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`
- **AND** no spatial observation and no causal-link change MUST be recorded

#### Scenario: Unlocked statuses are updated as before

- **GIVEN** an existing event whose workflow status is `DRAFT`, `REVISION_REQUESTED` or
  `REJECTED`, or that has no workflow instance
- **WHEN** `execute(command)` is called with a valid field change
- **THEN** the change MUST be persisted
- **AND** the result's `workflowStatus` MUST equal that status, or `null` when there is no instance

#### Scenario: The lock applies without any role

- **GIVEN** an existing event whose workflow status is `SUBMITTED`
- **AND** a command built the way a non-session caller would build it: tenant id, acting user id
  and field changes only, with no role anywhere in the call
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`

### Requirement: The lock decision reflects the status read inside the update's transaction

The workflow status that decides the lock SHALL be read on the same transaction as the update's
writes: the use case's own transaction, or the caller's `command.tx` when one is given. It SHALL be
read before this call's first write or attachment promotion. An earlier read made by the caller, or by the use case
before its transaction opens, SHALL NOT be enough to let the update proceed. The result's
`workflowStatus` SHALL be the status read inside the transaction.

When the use case checks the lock before its transaction opens, a locked status there SHALL refuse
the call early. An unlocked status there SHALL still be re-checked inside the transaction.

#### Scenario: A status that becomes locked before the transaction reads it refuses the update

- **GIVEN** an existing event whose workflow status is `DRAFT` when `execute(command)` starts
- **AND** the status becomes `SUBMITTED` (committed) before the update's transaction reads it
- **WHEN** the update's transaction reads the status
- **THEN** `execute(command)` MUST reject with `AuthorizationError`
- **AND** nothing MUST be written

#### Scenario: With a caller transaction, the status is read on that transaction

- **GIVEN** a caller with an open transaction `tx` in which the event's workflow status was already
  changed to `SUBMITTED` (not yet committed)
- **WHEN** `execute({ ...command, tx })` is called
- **THEN** it MUST reject with `AuthorizationError`, because it sees the caller's uncommitted status
- **AND** no write from this call MUST remain in `tx`

#### Scenario: An update and a workflow transition race on the same event

- **GIVEN** an existing event whose workflow status is `DRAFT`
- **WHEN** caller A runs `execute(command)` with a field change, and caller B concurrently commits
  a transition of the same event to `SUBMITTED`
- **THEN** exactly one of these outcomes MUST happen:
  - One of A's status reads, the nested spatial one included, sees `SUBMITTED`. A rejects with
    `AuthorizationError` and no database write remains.
  - Every one of A's status reads sees `DRAFT`. A's update commits, and the final state equals
    "A's edit, then B's submission": the edited fields with status `SUBMITTED`.
- **AND** in no case MUST A write fields after reading a locked status, or leave a partial write

#### Scenario: Two concurrent updates of a locked event are both refused

- **GIVEN** an existing event whose workflow status is `PUBLISHED`
- **WHEN** two callers run `execute(command)` on it at the same time
- **THEN** both MUST reject with `AuthorizationError`
- **AND** the event row, its audit log and its attachments MUST be unchanged

### Requirement: Tenant scoping and command validation are reported before the lock; the lock before field validation

On a locked event, `execute(command)` SHALL report errors in this order:

1. Command-shape errors come first, unchanged: a `ValidationError` for an empty `tenantId`, `id` or
   `actingUserId`, or for disallowed attachment inputs.
2. Next, a missing event or one belonging to another tenant gives `NotFoundError` from the
   tenant-scoped load. It is never an `AuthorizationError`, so the lock does not reveal that another
   tenant's event exists.
3. Next, an `expectedUpdatedAt` that no longer matches gives `ConcurrentModificationError`. This is
   the existing order and is unchanged.
4. The lock comes next. It SHALL be reported before:
   - any hazard-driver or custom-field validity lookup;
   - HIP crosswalk resolution;
   - cause validation (a missing cause, a cycle, or a cause starting after the effect);
   - entity field validation.

#### Scenario: Another tenant's locked event is not found, not forbidden

- **GIVEN** an event in tenant T2 whose workflow status is `PUBLISHED`
- **WHEN** `execute(command)` is called with that event's id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, not `AuthorizationError`

#### Scenario: A locked event with an invalid cause reports the lock

- **GIVEN** an existing event whose workflow status is `SUBMITTED`
- **AND** a command whose `causeId` names an event that does not exist in the tenant
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`, not `NotFoundError` or `ConflictError`

### Requirement: A corrupt workflow refuses the update

When either workflow read rejects with `WorkflowInstanceCorruptedError`,
`UpdateHazardousEventUseCase.execute(command)` SHALL reject with that error and have no side effects
(the same list, with the same exception, as for a locked event). It takes the lock's place in the error order: after command
shape, `NotFoundError` and `ConcurrentModificationError`, before field validation. Corruption SHALL
NOT be treated as "no workflow instance".

#### Scenario: A corrupt event is refused

- **GIVEN** an event in `command.tenantId` whose workflow row is corrupt
- **WHEN** `execute(command)` is called with a changed `description` and a new attachment
- **THEN** it MUST reject with `WorkflowInstanceCorruptedError`
- **AND** the event, audit log, causal links and observations MUST be unchanged, and no file promoted

#### Scenario: A workflow that becomes corrupt before the in-transaction read

- **GIVEN** the first read returns `DRAFT` and the in-transaction read rejects with
  `WorkflowInstanceCorruptedError`
- **WHEN** `execute(command)` runs
- **THEN** it MUST reject with that error, and nothing is written or promoted

#### Scenario: A nested spatial refusal rolls back the update

- **GIVEN** both of Update's reads succeed and the nested spatial read rejects with
  `WorkflowInstanceCorruptedError`
- **WHEN** `execute(command)` runs with a `spatialObservation` and a field change
- **THEN** it MUST reject with that error and the field change MUST be rolled back
- **AND** a file promoted by the same call MAY stay in storage (design.md D4)

#### Scenario: Two concurrent updates of a corrupt event

- **WHEN** two `execute` calls for the same corrupt event run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`, and nothing is written

#### Scenario: Another tenant's corrupt event is not found

- **GIVEN** a corrupt event in tenant T2
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and no workflow read MUST be made

#### Scenario: The corruption refusal is not logged by the use case

- **WHEN** `execute` rejects with `WorkflowInstanceCorruptedError`, its own or a nested one
- **THEN** it MUST NOT log anything, and the error MUST keep its `cause`; the handler logs it once

### Requirement: An update that omits attachments does not rewrite attachment rows or regenerate attachment IDs

`UpdateHazardousEventUseCase.execute(command)` SHALL pass
`{ replaceAttachments: command.attachments !== undefined }` to `IHazardousEventRepository.update()`.
Omitting `attachments` MUST leave stored attachment rows and UUIDs unchanged while returning live
attachments; providing `attachments` MUST preserve owned UUIDs and reject with
`ConcurrentModificationError` if an attachment change committed after the initial read.

#### Scenario: Partial update omitting attachments preserves attachment IDs and rows

- **GIVEN** an existing unlocked `HazardousEvent` with a Link attachment `L` (`id: uuid-link`) and a
  File attachment `F` (`id: uuid-file`)
- **WHEN** `UpdateHazardousEventUseCase.execute()` is called with `description: "Updated"` and
  `attachments` omitted (`undefined`)
- **THEN** `IHazardousEventRepository.update` MUST be called with `{ replaceAttachments: false }`
- **AND** the returned DTO and subsequent `GetHazardousEventByIdUseCase` / attachment reads MUST
  still contain `L` with `id === uuid-link` and `F` with `id === uuid-file`

#### Scenario: Update providing attachments preserves kept attachment IDs while applying adds and removals

- **GIVEN** an existing unlocked `HazardousEvent` with Link `L1` (`id: uuid-1`) and File `F1`
  (`id: uuid-file-1`, `fileKey: "k1"`)
- **WHEN** `UpdateHazardousEventUseCase.execute()` is called with `attachments` containing `L1`
  (retaining `id: uuid-1`, new title), `F1` (`kind: "existingFile"`, `fileKey: "k1"`, blank `id: ""`),
  and a new link `L2`
- **THEN** `IHazardousEventRepository.update` MUST be called with `{ replaceAttachments: true }`
- **AND** persisted `L1` MUST retain `id === uuid-1`
- **AND** persisted `F1` MUST retain `id === uuid-file-1`
- **AND** `L2` MUST be persisted with a valid server UUID

#### Scenario: Concurrent attachment add between read and update rejects with ConcurrentModificationError

- **GIVEN** an existing unlocked `HazardousEvent` read by `UpdateHazardousEventUseCase.execute()` at
  `updatedAt = T1`
- **WHEN** `AddHazardousEventAttachmentUseCase.execute()` commits a new attachment `A` before
  `UpdateHazardousEventUseCase`'s `update()` runs
- **THEN** `UpdateHazardousEventUseCase.execute()` MUST reject with `ConcurrentModificationError`
- **AND** attachment `A` and its stored file MUST remain persisted and intact

#### Scenario: Concurrent attachment delete between read and update rejects with ConcurrentModificationError

- **GIVEN** an existing unlocked `HazardousEvent` with attachment `B`, read by
  `UpdateHazardousEventUseCase.execute()` at `updatedAt = T1`
- **WHEN** `DeleteHazardousEventAttachmentUseCase.execute()` deletes `B` before
  `UpdateHazardousEventUseCase`'s `update()` runs
- **THEN** `UpdateHazardousEventUseCase.execute()` MUST reject with `ConcurrentModificationError`
- **AND** attachment `B` MUST remain deleted (never resurrected)
