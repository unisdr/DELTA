# delete-hazardous-event Specification

## Purpose

Tenant-scoped deletion of a `HazardousEvent`, blocked by one unified dependent-reference check
across the three mechanisms this check covers — a Disaster Event's `hazardousEventId`, an
`event_causality` row in either direction, and another `HazardousEvent`'s causal link on either
the cause or effect side — surfaced as a single `ConflictError` naming every blocking dependent
and how many (with a same-tenant/cross-tenant disclosure split for the `event_causality` source
specifically). A successful delete also cleans up the event's own `WorkflowInstance` row. The
legacy `event_relationship` table's own outgoing-link role is a known, separately tracked gap
(`DEF-035`) deliberately not covered by this check.

## Requirements

### Requirement: A hazardous event with no dependents is deleted

`DeleteHazardousEventUseCase.execute(command)` SHALL delete the `HazardousEvent` identified by
`command.id` within `command.tenantId` via `IHazardousEventRepository.delete` when all three
dependent-reference checks resolve no blocking dependent, after first cleaning up the event's
own `WorkflowInstance` row via `IWorkflowRepository.deleteByEntity`.

#### Scenario: Zero dependents deletes successfully

- **GIVEN** a `HazardousEvent` within `command.tenantId` with zero referencing Disaster
  Events, zero `event_causality` rows, and zero `hazardous_event_causality` edges
- **WHEN** `execute(command)` is called
- **THEN** `IWorkflowRepository.deleteByEntity` SHALL be called exactly once with `command.id`
  and `"HE"`
- **AND** `IHazardousEventRepository.delete` SHALL be called exactly once with `command.id`
  and `command.tenantId`
- **AND** `execute()` SHALL resolve without throwing

### Requirement: A missing or foreign-tenant event is rejected before any dependent check

`execute()` SHALL propagate `IHazardousEventRepository.findById`'s own `NotFoundError` when no
`HazardousEvent` exists for `command.id` within `command.tenantId`, and SHALL NOT call any of
the three dependent-reference counts, `IWorkflowRepository.deleteByEntity`, or
`IHazardousEventRepository.delete` in that case.

#### Scenario: findById throws NotFoundError

- **GIVEN** `IHazardousEventRepository.findById` rejects with `NotFoundError` for `command.id`
  and `command.tenantId`
- **WHEN** `execute(command)` is called
- **THEN** the same `NotFoundError` SHALL propagate from `execute()`
- **AND** none of `countReferencingDisasterEvents`, `IEventCausalityRepository.countReferences`,
  `ICausalChainRepository.countEdgesTouching`, `IWorkflowRepository.deleteByEntity`, or `delete`
  SHALL be called

### Requirement: A missing or non-string id, tenantId, or actingUserId is rejected before any lookup

`execute()` SHALL throw `ValidationError` when `command.id`, `command.tenantId`, or
`command.actingUserId` is an empty string, or a non-string value reachable only by a caller
bypassing the compile-time type. No repository call of any kind SHALL occur.

#### Scenario: Empty or non-string id, tenantId, or actingUserId

- **GIVEN** a command whose `id`, `tenantId`, or `actingUserId` is an empty string, or a
  non-string value reachable only by a caller bypassing the compile-time type
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ValidationError`
- **AND** `IHazardousEventRepository.findById` SHALL NOT be called

### Requirement: The ConflictError context has a fixed, observable shape, with a disclosure split for the event_causality source

Every `ConflictError` this use case throws SHALL carry a `context` of the shape
`{ hazardousEventId: string; dependents: Array<DisasterEventDependent |
EventCausalityDependent | CausalChainDependent> }`, where:

- `DisasterEventDependent` is `{ type: "DISASTER_EVENT"; count: number }`
- `EventCausalityDependent` is `{ type: "EVENT_CAUSALITY"; count: number;
crossTenantReferenceExists: boolean }`, where `count` SHALL equal the same-tenant count only
  — it SHALL NEVER equal or be derived from the cross-tenant count
- `CausalChainDependent` is `{ type: "CAUSAL_CHAIN"; count: number }`

`hazardousEventId` SHALL equal `command.id`. `dependents` SHALL contain exactly one entry per
dependent source that resolved as blocking, each naming that source's own literal discriminator
— never an entry for a non-blocking source, and never more than one entry for the same source.

#### Scenario: A single blocking dependent produces a one-entry dependents array

- **GIVEN** exactly one of the three dependent-reference sources resolves as blocking
- **WHEN** `execute(command)` throws `ConflictError`
- **THEN** the error's `context.hazardousEventId` SHALL equal `command.id`
- **AND** `context.dependents` SHALL have exactly one entry, naming that one dependent type's
  own literal discriminator

### Requirement: A Disaster Event referencing the hazardous event blocks the delete

`execute()` SHALL throw `ConflictError` when
`IHazardousEventRepository.countReferencingDisasterEvents` resolves a count greater than zero,
and SHALL NOT call `IWorkflowRepository.deleteByEntity` or `delete` in that case. The thrown
error's `context.dependents` SHALL include an entry with `type: "DISASTER_EVENT"` and that
count.

#### Scenario: One referencing Disaster Event blocks the delete

- **GIVEN** `countReferencingDisasterEvents` resolves `1` for `command.id`
- **AND** the other two dependent-reference sources resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the error's `context.dependents` SHALL include `{ type: "DISASTER_EVENT", count: 1 }`
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

### Requirement: An event_causality reference in either direction blocks the delete, disclosing only a same-tenant count and a cross-tenant flag

`execute()` SHALL throw `ConflictError` when `IEventCausalityRepository.countReferences`
resolves a result whose `sameTenantCount` plus `crossTenantCount` is greater than zero, and
SHALL NOT call `IWorkflowRepository.deleteByEntity` or `delete` in that case. The thrown error's
`context.dependents` SHALL include an entry with `type: "EVENT_CAUSALITY"`, `count` equal to
`sameTenantCount`, and `crossTenantReferenceExists` equal to whether `crossTenantCount` is
greater than zero. This is a deliberate behavior change: today, deleting a `HazardousEvent`
referenced only via `event_causality` succeeds and silently cascades away the `event_causality`
row.

#### Scenario: One same-tenant event_causality reference blocks the delete, discloses its count, flags no cross-tenant reference

- **GIVEN** `IEventCausalityRepository.countReferences` resolves
  `{ sameTenantCount: 1, crossTenantCount: 0 }` for `command.id`
- **AND** the other two dependent-reference sources resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the error's `context.dependents` SHALL include `{ type: "EVENT_CAUSALITY", count: 1,
crossTenantReferenceExists: false }`
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

#### Scenario: A cross-tenant-only event_causality reference still blocks the delete, disclosing a zero count and a true flag, never the cross-tenant count itself

- **GIVEN** `IEventCausalityRepository.countReferences` resolves
  `{ sameTenantCount: 0, crossTenantCount: 1 }` for `command.id`
- **AND** the other two dependent-reference sources resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the error's `context.dependents` SHALL include `{ type: "EVENT_CAUSALITY", count: 0,
crossTenantReferenceExists: true }`
- **AND** the error's `context` SHALL NOT contain the number `1` (the cross-tenant count)
  anywhere under the `EVENT_CAUSALITY` entry
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

#### Scenario: Both same-tenant and cross-tenant event_causality references are present

- **GIVEN** `IEventCausalityRepository.countReferences` resolves
  `{ sameTenantCount: 2, crossTenantCount: 3 }` for `command.id`
- **AND** the other two dependent-reference sources resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the error's `context.dependents` SHALL include `{ type: "EVENT_CAUSALITY", count: 2,
crossTenantReferenceExists: true }`
- **AND** the error's `context` SHALL NOT contain the number `3` (the cross-tenant count)
  anywhere under the `EVENT_CAUSALITY` entry

### Requirement: A causal-chain link on either the cause or the effect side blocks the delete

`execute()` SHALL throw `ConflictError` when `ICausalChainRepository.countEdgesTouching`
resolves a count greater than zero, and SHALL NOT call `IWorkflowRepository.deleteByEntity` or
`delete` in that case. The thrown error's `context.dependents` SHALL include an entry with
`type: "CAUSAL_CHAIN"` and that count. This check SHALL block the delete whether the event is
the cause or the effect side of the edge — an event that is itself an effect, with no outgoing
edge of its own, SHALL still be blocked.

#### Scenario: The event is the cause side of an edge

- **GIVEN** `ICausalChainRepository.countEdgesTouching` resolves `1` for `command.id` because
  it is the cause of some other event
- **AND** the other two dependent-reference sources resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the error's `context.dependents` SHALL include `{ type: "CAUSAL_CHAIN", count: 1 }`
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

#### Scenario: The event is the effect side of an edge, with no outgoing edge of its own

- **GIVEN** `ICausalChainRepository.countEdgesTouching` resolves `1` for `command.id` because
  it is the effect of some other event's cause, and this event causes nothing itself
- **AND** the other two dependent-reference sources resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** it SHALL throw `ConflictError`
- **AND** the error's `context.dependents` SHALL include `{ type: "CAUSAL_CHAIN", count: 1 }`
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

### Requirement: All three dependent-reference checks run before any is thrown, and the error names every blocking dependent, not just the first found

`execute()` SHALL resolve all three dependent-reference checks before throwing — it SHALL NOT
stop at the first blocking result. When more than one source is blocking, the single thrown
`ConflictError`'s `context.dependents` SHALL name every blocking source, not only one of them.

#### Scenario: Two dependent sources are both blocking

- **GIVEN** `countReferencingDisasterEvents` resolves `2`
- **AND** `ICausalChainRepository.countEdgesTouching` resolves `1`
- **AND** `IEventCausalityRepository.countReferences` resolves
  `{ sameTenantCount: 0, crossTenantCount: 0 }`
- **WHEN** `execute(command)` is called
- **THEN** all three dependent-reference sources SHALL have been called before `execute()`
  throws
- **AND** it SHALL throw exactly one `ConflictError`
- **AND** that error's `context.dependents` SHALL include `{ type: "DISASTER_EVENT", count: 2 }`
  and `{ type: "CAUSAL_CHAIN", count: 1 }`, and SHALL NOT include an entry for
  `"EVENT_CAUSALITY"`
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

### Requirement: The event's WorkflowInstance is deleted after the dependent-check passes, before the main delete

`execute()` SHALL call `IWorkflowRepository.deleteByEntity(command.id, "HE", tx)` after all three
dependent-reference checks resolve non-blocking, and before calling
`IHazardousEventRepository.delete(command.id, command.tenantId, tx)`, both against the same
transaction handle `tx` opened for this call (see "The dependent-reference checks and both
deletes run under one row lock, inside one transaction," below). A rejection from `deleteByEntity`
SHALL propagate from `execute()` unmodified, `IHazardousEventRepository.delete` SHALL NOT be
called in that case, and the whole transaction — including the row lock and any state this call
itself has not yet written — SHALL roll back.

#### Scenario: deleteByEntity is called before delete, in that order

- **GIVEN** all three dependent-reference checks resolve non-blocking
- **WHEN** `execute(command)` is called
- **THEN** `IWorkflowRepository.deleteByEntity` SHALL be called before
  `IHazardousEventRepository.delete`
- **AND** both calls SHALL receive the same transaction handle opened for this `execute()` call

#### Scenario: deleteByEntity rejects, the main delete is never reached

- **GIVEN** all three dependent-reference checks resolve non-blocking
- **AND** `IWorkflowRepository.deleteByEntity` rejects with a generic `Error`
- **WHEN** `execute(command)` is called
- **THEN** the same error SHALL propagate from `execute()`
- **AND** `IHazardousEventRepository.delete` SHALL NOT be called
- **AND** no log event SHALL be emitted
- **AND** the `HazardousEvent` row SHALL still exist afterward — the whole transaction, including
  the row lock, rolls back

### Requirement: A successful delete is logged once; a blocked or failed delete is not

`execute()` SHALL emit exactly one structured outcome event when the delete succeeds, naming
`command.id`, `command.tenantId`, and `command.actingUserId`, and SHALL NOT emit a log event
when it throws `NotFoundError`, `ValidationError`, `AuthorizationError` or `ConflictError`, or when any
repository call rejects. The one exception is the `warn` line for a corrupt workflow that was already
caught: it records the swallowed failure and is emitted whatever the outcome.

#### Scenario: Successful delete is logged once

- **GIVEN** all three dependent-reference checks resolve non-blocking
- **AND** `IWorkflowRepository.deleteByEntity` resolves successfully
- **WHEN** `execute(command)` succeeds
- **THEN** a structured outcome event SHALL be emitted exactly once, naming `command.id`,
  `command.tenantId`, and `command.actingUserId`

#### Scenario: No log event when blocked by a dependent

- **WHEN** `execute(command)` throws `ConflictError` for any dependent, and no corrupt workflow was
  caught
- **THEN** no log event SHALL be emitted

#### Scenario: No log event on any other failure

- **WHEN** `execute(command)` throws `NotFoundError`, `ValidationError` or `AuthorizationError`, or any
  repository call rejects with an error, and no corrupt workflow was caught
- **THEN** no log event SHALL be emitted

### Requirement: Repository errors propagate unmodified

`execute()` SHALL NOT catch or wrap an error rejected by `IHazardousEventRepository.findById`,
`countReferencingDisasterEvents`, `IEventCausalityRepository.countReferences`,
`ICausalChainRepository.countEdgesTouching`, `IWorkflowRepository.deleteByEntity`, or
`IHazardousEventRepository.delete` — each SHALL propagate unmodified. The one deliberate
exception is `IHazardousEventRepository.findByIdForUpdate`'s own `NotFoundError`, and only when
it occurs after this same call's own earlier `findById` has already resolved successfully — see
"execute() treats a post-findById NotFoundError from findByIdForUpdate as a successful no-op,"
below. Every other error `findByIdForUpdate` rejects with (e.g. `ValidationError` from a failed
rehydration) still propagates unmodified, and `findByIdForUpdate`'s own `NotFoundError` still
propagates unmodified in every case where it is this call's _first_ existence check to reject —
it cannot be, since `execute()`'s own earlier `findById` call already would have rejected first
in that case.

#### Scenario: A dependent-reference check rejects

- **GIVEN** `findById` resolves an existing event
- **AND** `ICausalChainRepository.countEdgesTouching` rejects with a generic `Error`
- **WHEN** `execute(command)` is called
- **THEN** the same error SHALL propagate from `execute()`
- **AND** neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`
  SHALL be called

#### Scenario: delete itself rejects

- **GIVEN** all three dependent-reference checks resolve non-blocking
- **AND** `IWorkflowRepository.deleteByEntity` resolves successfully
- **AND** `IHazardousEventRepository.delete` rejects with a generic `Error`
- **WHEN** `execute(command)` is called
- **THEN** the same error SHALL propagate from `execute()`
- **AND** no log event SHALL be emitted

#### Scenario: findByIdForUpdate rejects with ValidationError, which still propagates unmodified

- **GIVEN** `findById` resolves an existing event
- **AND** `findByIdForUpdate`, called inside the opened transaction, rejects with
  `ValidationError` (a row that fails rehydration)
- **WHEN** `execute(command)` is called
- **THEN** the same `ValidationError` SHALL propagate from `execute()`, unmodified — it SHALL NOT
  be caught or treated as a no-op, unlike `NotFoundError` from the same call

### Requirement: Two concurrent delete calls for the same event each run to completion without either call itself throwing from shared state

Two simultaneous `execute()` calls for the **same** `id`/`tenantId`, both resolving zero
dependents, where both calls' own unlocked `findById` resolves successfully before either call's
own transaction is opened, MUST each complete without throwing. The mechanism changes under this
change (closing `DEF-033`'s own check-then-delete race requires a real lock, not reliance on
`deleteByEntity`'s/`delete`'s own idempotent no-op contracts racing past an unlocked check), but
the externally-observable outcome — both calls resolve without throwing — does not: each call
opens its own transaction and calls `findByIdForUpdate(command.id, command.tenantId, tx)` to
acquire the row lock; the second call's own `findByIdForUpdate` blocks until the first call's
transaction commits or rolls back. Once unblocked, the second call's `findByIdForUpdate` —
re-reading a row the first call has just deleted — rejects with `NotFoundError`; `execute()`
catches that specific `NotFoundError` (see "execute() treats a post-findById NotFoundError from
findByIdForUpdate as a successful no-op," below) and resolves normally, without running any
dependent-reference count and without calling `deleteByEntity` or `delete` for that call. Unlike
this requirement's own prior scenario, only the call whose writes actually ran emits a log event
— the losing call performed no write, so it logging a "deletion" would misdescribe what happened
(design.md Decision 8).

#### Scenario: Two concurrent deletes of the same zero-dependent event, both reads before either write, both succeed

- **GIVEN** a `HazardousEvent` within `command.tenantId` with zero dependents
- **WHEN** `execute(command)` is called twice, concurrently, for the identical `command`, such
  that both calls' own `findById` resolves successfully before either call's own
  `transactionRunner.run(...)` is invoked, and the second call's own `findByIdForUpdate` blocks
  on the first call's held row lock
- **THEN** both calls SHALL resolve without throwing
- **AND** exactly one of the two calls SHALL actually delete the `HazardousEvent` and its
  `WorkflowInstance` — the other call's own `findByIdForUpdate` SHALL reject with `NotFoundError`
  internally, caught by `execute()` as a no-op
- **AND** exactly one structured log event SHALL be emitted, for the call that actually deleted —
  not two, and not for the no-op call
- **AND** this scenario does NOT establish that a dependent cannot be inserted between either
  call's own unlocked `findById` and its own `findByIdForUpdate` lock acquisition — that gap is
  closed separately, by the lock itself, once acquired (see "The acquired lock blocks a
  concurrent referencing insert until this transaction ends," below), not by this scenario

### Requirement: Concurrent callers for different tenants' events resolve independently

Two simultaneous `execute()` calls for different tenants' events MUST each produce their own
correct result without cross-contamination — each call's own dependent-reference checks MUST
only ever reflect its own `command.id`. Each call's own row lock is scoped to its own
`hazardous_event` row, so neither call's lock blocks the other's.

#### Scenario: Two concurrent delete calls for different tenants

- **GIVEN** tenant `T1` has a `HazardousEvent` with zero dependents, and tenant `T2` has a
  `HazardousEvent` with one blocking `event_causality` reference
- **WHEN** `execute({ id: eventT1, tenantId: "T1", ... })` and
  `execute({ id: eventT2, tenantId: "T2", ... })` are called concurrently, before either
  resolves
- **THEN** the `T1` call SHALL resolve successfully, with `delete` called for `eventT1`
- **AND** the `T2` call SHALL throw `ConflictError`, with `delete` never called for `eventT2`
- **AND** neither call's own dependent-reference checks SHALL be affected by the other call's
  own id or result
- **AND** neither call blocks on the other's row lock, since each targets a different row

### Requirement: execute() treats a post-findById NotFoundError from findByIdForUpdate as a successful no-op

`execute()` keeps its existing, unlocked `IHazardousEventRepository.findById(command.id,
command.tenantId)` call, in the same position it runs today, before opening any transaction —
this is what still rejects with `NotFoundError` for a genuinely missing or foreign-tenant id,
unconditionally, exactly as before this change (design.md Decision 8). Only once that call has
already resolved successfully does `execute()` open a transaction and call `findByIdForUpdate`
to acquire the lock. A `NotFoundError` from _that_ specific call — which can only mean a
concurrent transaction deleted and committed the row while this call waited for the lock, since
the preceding `findById` already confirmed the row existed — SHALL be caught by `execute()`.
When caught, `execute()` SHALL run none of the three dependent-reference counts, SHALL call
neither `IWorkflowRepository.deleteByEntity` nor `IHazardousEventRepository.delete`, SHALL emit
no log event, and SHALL resolve normally (not throw). This does not alter
`findByIdForUpdate`'s own general-purpose contract — it still throws `NotFoundError` for every
other caller and every other scenario (e.g. a bad id passed directly to `findByIdForUpdate` by
some other future consumer); only this one call site, immediately following this same call's own
successful `findById`, treats this specific `NotFoundError` as a no-op.

#### Scenario: findById still rejects unconditionally for a genuinely missing or foreign-tenant id

- **GIVEN** no `HazardousEvent` exists for `command.id`/`command.tenantId` (or it exists only
  under a different tenant)
- **WHEN** `execute(command)` is called
- **THEN** `IHazardousEventRepository.findById` SHALL reject with `NotFoundError`
- **AND** that same `NotFoundError` SHALL propagate from `execute()` unmodified
- **AND** `findByIdForUpdate`, every dependent-reference count, `deleteByEntity`, and `delete`
  SHALL NOT be called

#### Scenario: A NotFoundError from findByIdForUpdate, after findById already succeeded, resolves as a no-op

- **GIVEN** `findById` resolves the event successfully
- **AND** `findByIdForUpdate`, called inside the transaction `execute()` then opens, rejects with
  `NotFoundError`
- **WHEN** `execute(command)` is called
- **THEN** `execute()` SHALL resolve without throwing
- **AND** none of `countReferencingDisasterEvents`, `IEventCausalityRepository.countReferences`,
  `ICausalChainRepository.countEdgesTouching`, `IWorkflowRepository.deleteByEntity`, or
  `IHazardousEventRepository.delete` SHALL be called
- **AND** no log event SHALL be emitted

#### Scenario: A fully sequential second delete still throws NotFoundError, unaffected by this change

- **GIVEN** a first `execute()` call for an event has already fully committed its delete — its
  own `transactionRunner.run(...)` call has resolved — before a second `execute()` call for the
  same `id`/`tenantId` is made
- **WHEN** the second `execute(command)` call is made
- **THEN** its own `findById` call SHALL reject with `NotFoundError`, exactly as today
- **AND** that same `NotFoundError` SHALL propagate from `execute()` unmodified — `
findByIdForUpdate` SHALL NOT be reached for this call at all

### Requirement: The dependent-reference checks and both deletes run under one row lock, inside one transaction

`execute()` SHALL open a single transaction, via `ITransactionRunner.run(...)`, for the whole
call (after its own earlier, unlocked `findById` call has already resolved successfully). Within
it, `execute()` SHALL call `IHazardousEventRepository.findByIdForUpdate(command.id,
command.tenantId, tx)` — acquiring a `SELECT ... FOR UPDATE` lock on the target row — before
running any of the three dependent-reference counts, and SHALL run all three counts
(`countReferencingDisasterEvents`, `IEventCausalityRepository.countReferences`,
`ICausalChainRepository.countEdgesTouching`) against that same `tx`, after the lock is held, not
before. There is exactly one count pass per `execute()` call — the counts are not run once
unlocked and then rechecked again under the lock (design.md Decision 5). A concurrent `INSERT`
into any of the three dependent tables, attempted on a separate connection after the lock is
acquired, blocks until this transaction commits or rolls back — closing `DEF-033`'s own
check-then-delete race.

#### Scenario: A concurrent referencing insert, attempted after the lock is acquired, blocks until this transaction ends

- **GIVEN** a `HazardousEvent` with zero dependents, and `execute(command)` has acquired its row
  lock via `findByIdForUpdate` but has not yet committed
- **WHEN** a concurrent `INSERT` into `disaster_event` referencing this same `hazardousEventId`
  is attempted on a separate connection, before `execute(command)`'s own transaction commits
- **THEN** that concurrent `INSERT` MUST block until `execute(command)`'s transaction commits or
  rolls back
- **AND** once `execute(command)` commits the delete, the blocked `INSERT` MUST then fail with a
  foreign-key violation (the referenced row no longer exists) rather than silently succeeding
  against a row that was concurrently deleted out from under it

### Requirement: Deleting a HazardousEvent deletes its File-type attachments' on-disk files

When `DeleteHazardousEventUseCase.execute(command)` proceeds to delete a `HazardousEvent` (i.e.
no blocking dependent exists), every `File`-type attachment belonging to that event SHALL have
its on-disk file deleted via the shared attachments port, in addition to the cascade
deletion of the `hazardous_event_attachment` rows themselves. `Link`-type attachments require no
file-storage call.

#### Scenario: Deleting an event with File-type attachments deletes their files

- **GIVEN** a `HazardousEvent` with one `File`-type attachment already promoted to permanent
  storage, and no blocking dependents
- **WHEN** `execute(command)` is called
- **THEN** the `HazardousEvent` and its attachment row are deleted
- **AND** the attachment's on-disk file is deleted via the shared attachments port

#### Scenario: Deleting an event with only Link-type attachments requires no file-storage call

- **GIVEN** a `HazardousEvent` with one `Link`-type attachment, and no blocking dependents
- **WHEN** `execute(command)` is called
- **THEN** the `HazardousEvent` and its attachment row are deleted
- **AND** no file-storage delete operation is invoked

#### Scenario: A blocked delete (dependents exist) does not delete any attachment file

- **GIVEN** a `HazardousEvent` with one `File`-type attachment and at least one blocking
  dependent (e.g. a referencing Disaster Event)
- **WHEN** `execute(command)` is called
- **THEN** the call rejects with `ConflictError`
- **AND** the attachment row and its on-disk file both remain untouched

#### Scenario: A dependent inserted and committed before the lock is acquired is counted, blocking the delete exactly as today

- **GIVEN** a `disaster_event` row referencing `hazardousEventId` is inserted and committed on a
  separate connection, before `execute(command)` is called
- **WHEN** `execute(command)` is called
- **THEN** `countReferencingDisasterEvents`, executed under the lock, MUST resolve a count
  reflecting that already-committed row
- **AND** `execute()` MUST throw `ConflictError`, exactly as it would without this change's own
  locking mechanism

### Requirement: An audit row is written inside the same transaction as a delete

`DeleteHazardousEventUseCase.execute()` SHALL write one `audit_logs` row — `tableName:
"hazardous_event"`, `recordId` the deleted event's id, `userId: command.actingUserId`, `action:
"delete"` (lowercase, matching legacy's own existing convention for this action), `oldValues` the
full pre-delete row, `newValues: null`, `countryAccountsId: command.tenantId` — as part of the
same transaction as the row delete, not after it.

#### Scenario: A successful delete writes exactly one correctly-shaped audit row

- **WHEN** `execute()` is called for an event with no blocking dependents and completes
  successfully
- **THEN** exactly one `audit_logs` row exists for the deleted event's id afterward
- **AND** its `action` is `"delete"`, its `oldValues` matches the event's state immediately
  before the delete, and its `newValues` is null
- **AND** its `countryAccountsId` equals `command.tenantId`

#### Scenario: A delete blocked by a dependent writes no audit row

- **WHEN** `execute()` finds a blocking dependent (a referencing Disaster Event, event-causality
  link, or causal-chain edge) and throws `ConflictError` before the row delete runs
- **THEN** no `audit_logs` row is written for that event

#### Scenario: A no-op delete (row already removed by a concurrent caller) writes no audit row

- **WHEN** `execute()`'s row-lock step finds the event already deleted by a concurrent transaction
  and resolves as a no-op, as it already does today
- **THEN** no `audit_logs` row is written for that attempt

### Requirement: A role-aware delete treats a corrupt workflow like an unknown status

When the unconditional workflow read in `DeleteHazardousEventUseCase.execute(command)` rejects with
`WorkflowInstanceCorruptedError`, `execute(command)` SHALL apply the role rule
(`isStatusAwareDeleteBlocked`) with a `null` status. The caught error SHALL be logged exactly once,
where it is caught, as one `warn` line `hazardous_event.workflow_corrupted` with the event id, the
tenant, and the error under `err`. Any other error from the workflow read SHALL propagate unchanged.
This one `warn` line is the exception to every other requirement of this capability that says no log
event, or exactly one, is emitted: those count outcome lines.

#### Scenario: An admin or data-validator deletes a corrupt event

- **GIVEN** an event in `command.tenantId` with a corrupt workflow row and no dependents
- **WHEN** `execute` is called with `actingUserRole` `admin` or `data-validator`
- **THEN** the event, its workflow row and its attachment files are deleted, and audited once
- **AND** exactly one `warn` line carries the error, and no error-level line is logged

#### Scenario: A data-collector is refused on a corrupt event

- **WHEN** `execute` is called with `actingUserRole` `data-collector` for a corrupt event
- **THEN** it MUST reject with `AuthorizationError`, and nothing is deleted or audited
- **AND** exactly one `warn` line carries the error

#### Scenario: A corrupt event with dependents stays blocked

- **GIVEN** a corrupt event with a blocking dependent
- **WHEN** an admin deletes it
- **THEN** it MUST reject with `ConflictError`, nothing is deleted, and the one `warn` line remains

#### Scenario: Any other read failure still fails the delete

- **GIVEN** the workflow read rejects with an error that is not `WorkflowInstanceCorruptedError`
- **WHEN** `execute` is called
- **THEN** it MUST reject with that same error, nothing is deleted and nothing is logged

#### Scenario: Two concurrent deletes of a corrupt event

- **WHEN** two admin `execute` calls for the same corrupt event run at the same time, both past their
  own workflow read
- **THEN** neither MUST throw, and the event is deleted and audited once
- **AND** each call has logged one `warn` for its own read, and one `hazardous_event.deleted` line is logged
  in total

#### Scenario: Another tenant's corrupt event is not found

- **GIVEN** a corrupt event in tenant T2
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, no workflow read is made and nothing is logged

### Requirement: Every delete enforces the role-aware delete policy unconditionally

`DeleteHazardousEventUseCase` SHALL require `getWorkflowInstanceByEntityUseCase` and
`command.actingUserRole: string | null`, with no optional bypass. After `findById` and before the
write transaction, `execute()` SHALL read the workflow instance and evaluate
`isStatusAwareDeleteBlocked(command.actingUserRole, existingWorkflow?.status ?? null)`, throwing
`AuthorizationError` when blocked (including for a runtime-`undefined` role).

#### Scenario: Admin or data-validator deletes an event in any workflow status

- **GIVEN** a `HazardousEvent` in `command.tenantId` with zero dependents and workflow status in
  `DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, `APPROVED`, `REJECTED`, `PUBLISHED`, or missing
  (`null`)
- **WHEN** `execute(command)` is called with `actingUserRole` `"admin"` or `"data-validator"`
- **THEN** `isStatusAwareDeleteBlocked` evaluates to `false`
- **AND** the delete proceeds and resolves without throwing

#### Scenario: Data-collector deletes an event in an editable status

- **GIVEN** a `HazardousEvent` in `command.tenantId` with zero dependents and workflow status
  `DRAFT`, `REVISION_REQUESTED`, or `REJECTED`
- **WHEN** `execute(command)` is called with `actingUserRole` `"data-collector"`
- **THEN** `isStatusAwareDeleteBlocked` evaluates to `false`
- **AND** the delete proceeds and resolves without throwing

#### Scenario: Data-collector is refused on a locked or missing-workflow event

- **GIVEN** a `HazardousEvent` in `command.tenantId` with workflow status `SUBMITTED`, `APPROVED`,
  `PUBLISHED`, or no workflow instance (`null`)
- **WHEN** `execute(command)` is called with `actingUserRole` `"data-collector"`
- **THEN** `execute()` SHALL reject with `AuthorizationError`
- **AND** no write transaction, dependent check, delete, file cleanup, or audit log write SHALL run

#### Scenario: Viewer, null, unknown, or runtime-undefined role is always refused

- **GIVEN** a `HazardousEvent` in `command.tenantId` in any workflow status (including `DRAFT`)
- **WHEN** `execute(command)` is called with `actingUserRole` `"data-viewer"`, `"super_admin"`,
  `null`, an unrecognized string, or `undefined` (bypassing TypeScript)
- **THEN** `execute()` SHALL reject with `AuthorizationError`
- **AND** no write transaction, dependent check, delete, file cleanup, or audit log write SHALL run

#### Scenario: Missing or foreign-tenant event still throws NotFoundError before any workflow read

- **GIVEN** no `HazardousEvent` exists for `command.id` in `command.tenantId`
- **WHEN** `execute(command)` is called with any `actingUserRole` (including `"data-viewer"` or
  `null`)
- **THEN** `execute()` SHALL reject with `NotFoundError`
- **AND** `getWorkflowInstanceByEntityUseCase.execute` SHALL NOT be called
