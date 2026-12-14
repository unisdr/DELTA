## ADDED Requirements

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

## MODIFIED Requirements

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
