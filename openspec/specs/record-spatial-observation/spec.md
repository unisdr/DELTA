# record-spatial-observation Specification

## Purpose

Validates and persists one dated spatial reading (geometry + division footprint) against an
existing, tenant-owned `HazardousEvent`, enforcing that only one reading may exist per exact
`observationTime` unless the caller explicitly opts into replacing it.

## Requirements

### Requirement: `RecordSpatialObservationUseCase.execute()` requires the target event to exist under the caller's tenant

The use case MUST call `IHazardousEventRepository.findById(hazardousEventId, tenantId)` before
any spatial-observation read or write, and MUST propagate `NotFoundError` unmodified when the
event does not exist or exists only under a different tenant.

#### Scenario: Missing `hazardousEventId` is rejected

- **WHEN** `execute()` is called with a `hazardousEventId` that does not exist in any tenant
- **THEN** `NotFoundError` propagates and neither `findSpatialObservationByTime` nor
  `saveSpatialObservation` is ever called

#### Scenario: Cross-tenant `hazardousEventId` is rejected

- **WHEN** `execute()` is called with a `hazardousEventId` that exists only under a different
  `tenantId` than `command.tenantId`
- **THEN** `NotFoundError` propagates, identical to the missing-id case, and no
  spatial-observation read or write occurs

### Requirement: `observationTime` defaults to the current time when omitted, and is shape-validated before any conflict lookup

When `command.observationTime` is omitted, the use case MUST use a single internally-computed
current time. When `command.observationTime` is supplied, the use case MUST reject a value that
is not a valid `Date` instant with `ValidationError`, and MUST do so before calling
`findSpatialObservationByTime`.

#### Scenario: Omitted `observationTime` defaults to now

- **WHEN** `execute()` is called with no `observationTime`
- **THEN** the persisted observation's `observationTime` equals the time `execute()` was called,
  not a caller-supplied value

#### Scenario: A malformed `observationTime` is rejected before the conflict-lookup read

- **WHEN** `execute()` is called with an `observationTime` that is not a valid `Date` instant
  (a non-`Date` value, or a `Date` whose time is `NaN`)
- **THEN** `ValidationError` propagates and `findSpatialObservationByTime` is never called

### Requirement: A duplicate `observationTime` without `confirmReplace` is rejected as a conflict

The use case MUST look up any existing observation at the exact resolved `observationTime` via
`findSpatialObservationByTime`, and MUST call `SpatialObservation.assertNoConflictingObservationTime()`
against the result before constructing or persisting a new observation.

#### Scenario: No existing observation at this exact time succeeds

- **WHEN** `execute()` is called for an `observationTime` with no existing observation at that
  exact time
- **THEN** a new observation is constructed and persisted, and `confirmReplace` (present, absent,
  `true`, or `false`) has no effect on the outcome

#### Scenario: A duplicate `observationTime` without `confirmReplace` is rejected

- **WHEN** `execute()` is called for an `observationTime` that already has an observation
  recorded, and `command.confirmReplace` is omitted or `false`
- **THEN** `ConflictError` propagates and `saveSpatialObservation` is never called

#### Scenario: A duplicate `observationTime` with `confirmReplace: true` replaces the existing observation

- **WHEN** `execute()` is called for an `observationTime` that already has an observation
  recorded, with `command.confirmReplace: true`
- **THEN** the existing observation's `id` and `createdAt` are reused for the persisted
  replacement, `updatedAt` reflects the time `execute()` was called, and the replacement's
  `geometries`/`divisionIds`/`note` reflect exactly what this call supplied (not merged with the
  prior observation's values)

#### Scenario: A non-boolean `confirmReplace` is treated as absent

- **WHEN** `execute()` is called with a duplicate `observationTime` and a `confirmReplace` value
  that is present but not strictly `true`
- **THEN** the call is treated identically to `confirmReplace` being omitted, and `ConflictError`
  propagates

#### Scenario: A caller-omitted `note` on a replace does not carry the prior observation's note forward

- **WHEN** `execute()` replaces an existing observation (`confirmReplace: true`) and the command
  omits `note`
- **THEN** the persisted replacement's `note` is `null`, not the prior observation's `note`

#### Scenario: Concurrent callers racing for the same, previously-empty `observationTime` slot

- **WHEN** two callers, A and B, each independently call `execute()` for the same
  `hazardousEventId`/`observationTime` with no `confirmReplace`, and both observe no existing
  observation at that time before either has persisted one
- **THEN** the losing caller's `saveSpatialObservation` call MUST reject, and
  `RecordSpatialObservationUseCase.execute()` MUST propagate that rejection unmodified rather
  than treating it as success

### Requirement: `divisionIds` are validated against a tenant-scoped valid set before construction

The use case MUST resolve `validDivisionIds` via `IDivisionRepository.findValidDivisionIds()`
scoped to `command.tenantId`, and MUST let `SpatialObservation.create()`'s own membership check
reject any `divisionId` absent from that set.

#### Scenario: A cross-tenant or non-existent division id is rejected

- **WHEN** `execute()` is called with a `divisionIds` entry that does not exist, or exists only
  under a different tenant
- **THEN** `ValidationError` propagates and `saveSpatialObservation` is never called

#### Scenario: A same-tenant division id is accepted

- **WHEN** `execute()` is called with every `divisionIds` entry present under `command.tenantId`
- **THEN** the observation is constructed and persisted successfully

### Requirement: The persisted observation is returned as a `SpatialObservationDto`

`execute()` MUST return a `SpatialObservationDto` reflecting the values `saveSpatialObservation()`
resolved, with all `Date` fields serialised as ISO 8601 strings.

#### Scenario: Successful record returns a DTO with ISO date strings

- **WHEN** `execute()` completes successfully, whether a fresh insert or a replace
- **THEN** the returned value's `observationTime`, `createdAt`, and `updatedAt` are ISO 8601
  strings, and `id`/`hazardousEventId`/`note`/`geometries`/`divisionIds` reflect the persisted
  observation

### Requirement: execute() accepts an optional tx and threads it to saveSpatialObservation, participating in a caller's own transaction

`RecordSpatialObservationCommand` gains an optional `tx?: Tx` field (`Tx` from
`app/db.server.ts`). When present, `RecordSpatialObservationUseCase.execute()` SHALL pass that
same `tx` through to every repository call it makes — on `IHazardousEventRepository` (`findById`,
`findSpatialObservationByTime`, `saveSpatialObservation`) and on `IDivisionRepository`
(`findValidDivisionIds`) — so the whole call participates in the caller's own already-open
transaction rather than opening or using a separate connection for any of its reads or writes. When
`command.tx` is absent, `execute()`'s behavior is unchanged — every repository call defaults to the
module-level connection, exactly as today. This is the first use case in this codebase whose own
`execute()` method accepts a transaction handle on its command, deliberately accepted (roadmap's
already-decided point 4) since `saveSpatialObservation()` remained an unimplemented `5e` stub when
this requirement was first added; `IDivisionRepository.findValidDivisionIds` is included in this
same threading requirement because leaving it out would let this use case silently issue one read
against a separate connection while every other call in the same `execute()` participates in the
caller's own open transaction — the same class of gap `ca-persistence-unit-of-work`'s own design.md
Decision 9 found and closed for `findById`/`findSpatialObservationByTime`.

#### Scenario: command.tx is threaded to every repository call this use case makes

- **GIVEN** an open transaction handle `tx`, and a `RecordSpatialObservationCommand` with
  `tx` set to that handle
- **WHEN** `execute(command)` is called
- **THEN** `IHazardousEventRepository.findById`, `findSpatialObservationByTime`, and
  `saveSpatialObservation`, and `IDivisionRepository.findValidDivisionIds`, SHALL each be called
  with that same `tx` as their trailing argument

#### Scenario: command.tx absent leaves existing behavior unchanged

- **GIVEN** a `RecordSpatialObservationCommand` with `tx` omitted
- **WHEN** `execute(command)` is called
- **THEN** every repository call this use case makes, including `IDivisionRepository.findValidDivisionIds`,
  SHALL be called with no `tx` argument (or `undefined`), matching this use case's behavior before
  `tx` support existed

#### Scenario: A caller nesting this call inside its own open transaction sees a rejection roll back together with its own other writes

- **GIVEN** a caller (e.g. `UpdateHazardousEventUseCase`) has opened its own transaction `tx`,
  made an earlier write against it, and then calls
  `RecordSpatialObservationUseCase.execute({ ...command, tx })`
- **WHEN** the delegated call rejects (e.g. `ConflictError` from a duplicate-time conflict)
- **THEN** that rejection SHALL propagate to the caller unmodified
- **AND** the caller's own earlier write in the same `tx`, not yet committed, remains rollback-able
  by the caller exactly as any other write in that same transaction would be — this use case
  itself neither commits nor rolls back `tx` when `tx` is caller-supplied; only the caller that
  opened `tx` controls its commit/rollback

### Requirement: A workflow-locked event is refused for every caller, before any spatial-observation work

`RecordSpatialObservationUseCase.execute(command)` SHALL refuse to record or replace a spatial
observation for an event whose workflow status is locked by the validation-workflow edit lock
(`isEditLocked`: `SUBMITTED`, `APPROVED` or `PUBLISHED`).

- **The error.** It SHALL reject with an `AuthorizationError` (code `FORBIDDEN`, status hint 403)
  with the message "Record cannot be edited in its current workflow status". Its `context` SHALL be
  `{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`. This is the same message and
  context shape `UpdateHazardousEventUseCase` uses for a locked event.
- **Every caller.** The refusal SHALL apply to:
  - a direct caller, such as the REST API's `POST /:id/spatial-observations`;
  - `CreateHazardousEventUseCase`;
  - `UpdateHazardousEventUseCase`.

  The command SHALL carry no role field.

- **No work on refusal.** A refused call SHALL make none of these calls:
  - `IDivisionRepository.findValidDivisionIds`;
  - `IHazardousEventRepository.findSpatialObservationByTime`;
  - `IHazardousEventRepository.saveSpatialObservation`.
- **Unlocked statuses.** An event with status `DRAFT`, `REVISION_REQUESTED`, `REJECTED`, or no
  workflow instance SHALL be handled exactly as before this change.

#### Scenario: A submitted event's footprint cannot be changed

- **GIVEN** an existing event in `command.tenantId` whose workflow status is `SUBMITTED`
- **WHEN** `execute(command)` is called with new `geometries` and `divisionIds`
- **THEN** it MUST reject with `AuthorizationError` whose message is "Record cannot be edited in its
  current workflow status" and whose `context` is
  `{ reason: "EDIT_LOCKED", hazardousEventId: <the event id>, workflowStatus: "SUBMITTED" }`
- **AND** no spatial observation MUST be saved, and the event's current observation MUST be
  unchanged

#### Scenario: Approved and published events are refused, including a confirmed replace

- **GIVEN** an existing event whose workflow status is `APPROVED`, or one whose status is
  `PUBLISHED`
- **AND** an existing observation at the same `observationTime`, with `confirmReplace: true` in the
  command
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`
- **AND** `saveSpatialObservation` MUST NOT have been called

#### Scenario: Unlocked statuses are recorded as before

- **GIVEN** an existing event whose workflow status is `DRAFT`, `REVISION_REQUESTED` or `REJECTED`,
  or that has no workflow instance
- **WHEN** `execute(command)` is called with a valid reading
- **THEN** the observation MUST be saved and returned as a `SpatialObservationDto`, exactly as
  before

#### Scenario: The lock applies without any role

- **GIVEN** an existing event whose workflow status is `PUBLISHED`
- **AND** a command with tenant id, event id and a reading, and no role anywhere in the call
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`

### Requirement: The spatial lock is reported after tenant scoping and before reading validation

On a locked event, `execute(command)` SHALL report errors in this order:

1. Command-shape errors come first, unchanged: a `ValidationError` for an empty `tenantId` or
   `hazardousEventId`.
2. Next, a missing event, or one belonging to another tenant, gives `NotFoundError`. It is never an
   `AuthorizationError`, so the lock does not reveal that another tenant's event exists.
3. The lock comes next. It SHALL be reported before:
   - an invalid `observationTime` `ValidationError`;
   - any division validity lookup or division `ValidationError`;
   - a duplicate-`observationTime` `ConflictError`.

#### Scenario: Another tenant's locked event is not found, not forbidden

- **GIVEN** an event in tenant T2 whose workflow status is `PUBLISHED`
- **WHEN** `execute(command)` is called with that event's id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, not `AuthorizationError`

#### Scenario: A locked event with an invalid observationTime reports the lock

- **GIVEN** an existing event whose workflow status is `SUBMITTED`
- **AND** a command whose `observationTime` is an invalid `Date`
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `AuthorizationError`, not `ValidationError`

#### Scenario: A locked event with a duplicate observationTime and no confirmReplace reports the lock

- **GIVEN** an existing event whose workflow status is `APPROVED`, with an observation already at
  `observationTime` T
- **WHEN** `execute(command)` is called for time T without `confirmReplace`
- **THEN** it MUST reject with `AuthorizationError`, not `ConflictError`

### Requirement: The spatial lock reads the status on the caller's transaction

The workflow status that decides the lock SHALL be read on `command.tx` when one is given, and on
the default connection when it is not. This is the same rule this use case already applies to every
repository call.

- **Nested calls.** When this use case runs nested inside `CreateHazardousEventUseCase` or
  `UpdateHazardousEventUseCase`, it SHALL check the lock itself, reading on the `tx` it is given. It
  SHALL NOT rely on the caller having checked. No command field or other mechanism SHALL let a
  caller skip the check.
- **Concurrency.** The guarantee is the same as `UpdateHazardousEventUseCase`'s. If a workflow
  transition to a locked status commits after the status read and before the save completes, the
  save completes. The outcome SHALL then equal "reading recorded, then transition". A locked status
  that is visible to the read SHALL never let the save happen.

#### Scenario: A caller transaction that already locked the event is respected

- **GIVEN** a caller with an open transaction `tx` in which the event's workflow status was already
  changed to `SUBMITTED` (not yet committed)
- **WHEN** `execute({ ...command, tx })` is called
- **THEN** it MUST reject with `AuthorizationError`, because it sees the caller's uncommitted status
- **AND** the status lookup MUST have been called with that same `tx`

#### Scenario: Creating an event with a spatial reading still records it

- **GIVEN** `CreateHazardousEventUseCase.execute` is called with a `spatialObservation`
- **WHEN** it creates the event and its DRAFT workflow instance in its transaction, and then
  delegates the reading with that transaction
- **THEN** the nested lock check MUST see `DRAFT` and MUST NOT refuse
- **AND** the event, its workflow instance and its observation MUST all be persisted

#### Scenario: Updating an unlocked event with a spatial reading still records it

- **GIVEN** an existing event whose workflow status is `DRAFT`
- **WHEN** `UpdateHazardousEventUseCase.execute` is called with a `spatialObservation`, and delegates
  it with its own transaction
- **THEN** the nested lock check MUST NOT refuse, and the observation MUST be persisted

#### Scenario: A reading and a workflow transition race on the same event

- **GIVEN** an existing event whose workflow status is `DRAFT`
- **WHEN** caller A runs `execute(command)` with a valid reading, and caller B concurrently commits
  a transition of the same event to `SUBMITTED`
- **THEN** exactly one of these outcomes MUST happen:
  - A's status read sees `SUBMITTED`. A rejects with `AuthorizationError` and saves nothing.
  - A's status read sees `DRAFT`. A's observation is saved, and the final state is "A's reading,
    then B's submission".
- **AND** in no case MUST A save after reading a locked status

#### Scenario: Two concurrent readings for a locked event are both refused

- **GIVEN** an existing event whose workflow status is `PUBLISHED`
- **WHEN** two callers run `execute(command)` on it at the same time
- **THEN** both MUST reject with `AuthorizationError`, and no observation MUST be saved

### Requirement: A corrupt workflow refuses the spatial observation

When the workflow read rejects with `WorkflowInstanceCorruptedError`,
`RecordSpatialObservationUseCase.execute(command)` SHALL reject with that error, in the lock's place
in the error order, and make none of the calls listed for a locked event. Corruption SHALL NOT be
treated as "no workflow instance".

#### Scenario: A corrupt event's footprint cannot be changed

- **GIVEN** an event in `command.tenantId` whose workflow row is corrupt
- **WHEN** `execute(command)` is called, with or without `tx` and with any `confirmReplace`
- **THEN** it MUST reject with `WorkflowInstanceCorruptedError`, and no observation is saved

#### Scenario: A caller's transaction rolls back

- **GIVEN** a caller transaction with earlier writes
- **WHEN** `execute({ ...command, tx })` rejects with `WorkflowInstanceCorruptedError` and the caller
  does not catch it
- **THEN** the caller's earlier writes are rolled back

#### Scenario: Two concurrent readings for a corrupt event

- **WHEN** two calls for the same corrupt event run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`, and nothing is saved

#### Scenario: Another tenant's corrupt event is not found

- **GIVEN** a corrupt event in tenant T2
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and no workflow read MUST be made

#### Scenario: The corruption refusal is not logged by the use case

- **WHEN** `execute` rejects with `WorkflowInstanceCorruptedError`, its own or a nested one
- **THEN** it MUST NOT log anything, and the error MUST keep its `cause`; the handler logs it once

### Requirement: Standalone spatial-observation writes are atomic with their audit log (#889)

`RecordSpatialObservationUseCase` SHALL require `ITransactionRunner`. When `command.tx` is omitted,
`execute()` SHALL wrap `saveSpatialObservation(..., tx)` and (when `auditAction`, `actingUserId`,
and `auditLogPort` are present) `auditLogPort.record(entry, tx)` inside a single
`transactionRunner.run` transaction. When `command.tx` is provided, `execute()` SHALL reuse
`command.tx` directly for both writes without opening a separate transaction.

#### Scenario: Standalone call wraps save and audit log in one transaction

- **GIVEN** a valid command with `auditAction` and `actingUserId` and no `command.tx`
- **WHEN** `execute()` succeeds
- **THEN** `transactionRunner.run` MUST be called once
- **AND** `saveSpatialObservation` and `auditLogPort.record` MUST both receive the transaction
  handle `tx` opened by `transactionRunner.run`

#### Scenario: Standalone audit log failure rolls back the spatial observation write

- **GIVEN** a valid standalone command (no `command.tx`) with `auditAction` and `actingUserId`, and
  an `auditLogPort.record` that rejects with an error
- **WHEN** `execute()` runs
- **THEN** the transaction MUST roll back so no spatial observation row is persisted
- **AND** `execute()` MUST reject with the audit error

#### Scenario: Caller-supplied tx is reused directly without opening a new transaction

- **GIVEN** a valid command carrying `command.tx` (e.g. nested inside Create or Update)
- **WHEN** `execute()` runs
- **THEN** `transactionRunner.run` MUST NOT be called
- **AND** `saveSpatialObservation` (and `auditLogPort.record`, if requested) MUST receive
  `command.tx` directly
