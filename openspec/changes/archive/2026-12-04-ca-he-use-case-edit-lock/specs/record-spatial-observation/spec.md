## ADDED Requirements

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
