## ADDED Requirements

### Requirement: The edit route refuses an event whose workflow is corrupt, before the form opens

`edit.$id.tsx`'s `loader` and `action` SHALL refuse the request when the event's workflow is corrupt. The refusal comes after the session, tenant, `EditData` and
tenant-scoped event load, and before the status-aware check, form parsing, form options, attachment
checks, validator lookups and any write. It SHALL be the ADR-003 envelope of
`WorkflowInstanceCorruptedError`: status 500, code `WORKFLOW_INSTANCE_CORRUPTED`, a `traceId` and no
`details`. The existing error boundary then shows its "Something went wrong" state. The failure SHALL be
logged exactly once per request, at `error`, by `throwHazardousEventLoaderError`, with the original
`cause` and the envelope's `traceId`. Only `requireEditableEvent` SHALL call
`GetHazardousEventByIdUseCase` with `onCorruptWorkflow: "reject"`; every other he-preview caller SHALL
use the default.

#### Scenario: The loader refuses a corrupt event

- **GIVEN** an event in the session tenant whose workflow row is corrupt, and an EditData user
- **WHEN** `edit.$id.tsx`'s `loader` runs
- **THEN** it MUST throw a 500 envelope with code `WORKFLOW_INSTANCE_CORRUPTED` and no `details`
- **AND** no form option lookup MUST run

#### Scenario: The action refuses a corrupt event and writes nothing

- **WHEN** `edit.$id.tsx`'s `action` receives a direct post for such an event
- **THEN** it MUST throw the same envelope
- **AND** neither `UpdateHazardousEventUseCase.execute` nor `ProcessWorkflowActionUseCase.execute`
  MUST be called

#### Scenario: A workflow that becomes corrupt after the guard is refused by the use case

- **GIVEN** an event that passes the edit guard and whose workflow row becomes corrupt before the
  update reads it
- **WHEN** the action calls `UpdateHazardousEventUseCase.execute`
- **THEN** the action MUST throw the same envelope, and nothing is written

#### Scenario: Two concurrent posts for a corrupt event are both refused

- **WHEN** two edit posts for the same corrupt event run at the same time
- **THEN** both MUST throw the 500 envelope, and the event is unchanged

#### Scenario: Another tenant's corrupt event is not found

- **WHEN** a user in T1 opens or posts the edit route for a corrupt event in T2
- **THEN** the route MUST throw the same 404 `NOT_FOUND` envelope as for an unknown id

#### Scenario: One edit request logs the corruption once

- **WHEN** the loader or the action refuses a corrupt event
- **THEN** exactly one log line carries the error, at `error`, and no `warn` line is logged for it
- **AND** its `traceId` equals the envelope's

#### Scenario: A user without EditData is refused before corruption is revealed

- **WHEN** a session without `EditData` requests the edit route of a corrupt event
- **THEN** it MUST throw 403 `FORBIDDEN`

### Requirement: A workflow that becomes corrupt after a save is a partial success

`composeWorkflowAction`, called by the create and edit actions after their primary write committed,
SHALL treat `WorkflowInstanceCorruptedError` like any other failed transition (design.md Q15).

#### Scenario: composeWorkflowAction keeps reporting a partial success

- **GIVEN** a create or edit whose primary write committed, and an instance that became corrupt
  before the follow-up action
- **WHEN** `composeWorkflowAction` runs the action
- **THEN** it MUST return `{ attempted: true, outcome: "failed" }` and log its one WARN line, as for
  any other failed transition

#### Scenario: A submit for validation whose name lookup also meets the corruption

- **GIVEN** a `submit-validation` whose workflow row became corrupt after the save
- **WHEN** `composeWorkflowAction` reads the display name and then runs the action
- **THEN** the name lookup logs its one `warn`, the failed action logs its one `warn`, and no
  error-level line is logged (two reads, each handled once; design.md Q19)

### Requirement: The create route's parent prefill tolerates a corrupt parent

`new.tsx`'s `loader` SHALL prefill from a parent whose workflow row is corrupt as from one with no
workflow row. Prefilling reads the parent and never edits it.

#### Scenario: A corrupt parent is prefilled

- **WHEN** `new.tsx`'s loader prefills from a parent in the session tenant whose workflow row is corrupt
- **THEN** the form opens with the parent, and exactly one `warn` line is logged

#### Scenario: Another tenant's corrupt parent is not found

- **WHEN** a user in T1 opens `new.tsx` with a corrupt parent in T2
- **THEN** the result is the same as for an unknown parent id, and no corruption is logged

### Requirement: A status that becomes locked after the edit guard is refused with 403

When the event passes the edit guard and becomes locked before `UpdateHazardousEventUseCase` reads its
status, `edit.$id.tsx`'s `action` SHALL throw the same `403` `FORBIDDEN` `ErrorResponse` as the guard.

#### Scenario: Locked after the guard

- **GIVEN** an event that is `DRAFT` when the guard reads it, and whose transition to `SUBMITTED` commits
  before the use case reads the status
- **WHEN** the action calls `UpdateHazardousEventUseCase.execute`
- **THEN** it MUST throw a `403` `FORBIDDEN` `ErrorResponse` with no `details`
- **AND** nothing is written, and no `warn` or `error` line is logged

## MODIFIED Requirements

### Requirement: The edit route additionally enforces a status-aware edit permission

`edit.$id.tsx`'s `loader` and `action` SHALL, after the flat `EditData` check, reject the request
when the session's role is `data-viewer` (regardless of the event's `workflowStatus`), or when the
event's `workflowStatus` is `SUBMITTED`, `APPROVED`, or `PUBLISHED` (for any other role). A
`workflowStatus` of `DRAFT`, `REVISION_REQUESTED`, `REJECTED` or `null` SHALL be treated as editable. A
corrupt workflow is not read as `null` here: it is refused (see "The edit route refuses an event
whose workflow is corrupt, before the form opens"). A blocked
request SHALL be rejected with the same `403`/`FORBIDDEN` `ErrorResponse` shape as the flat
`EditData` check.

#### Scenario: data-viewer is blocked regardless of status

- **WHEN** `edit.$id.tsx`'s `loader` runs with a session whose role is `data-viewer`, for an event
  with `workflowStatus: "DRAFT"`
- **THEN** the loader MUST throw a `403` `FORBIDDEN` `ErrorResponse`

#### Scenario: A non-data-viewer role is blocked for SUBMITTED/APPROVED/PUBLISHED

- **WHEN** `edit.$id.tsx`'s `loader` or `action` runs with a session whose role is
  `data-collector`/`data-validator`/`admin`, for an event with `workflowStatus` equal to
  `"SUBMITTED"`, `"APPROVED"`, or `"PUBLISHED"`
- **THEN** the route MUST throw a `403` `FORBIDDEN` `ErrorResponse` in every case
- **AND** `UpdateHazardousEventUseCase.execute` MUST NOT be called

#### Scenario: DRAFT, REVISION_REQUESTED, and null workflowStatus are all editable

- **WHEN** `edit.$id.tsx`'s `loader` or `action` runs with any non-`data-viewer` role, for an event
  with `workflowStatus` equal to `"DRAFT"`, `"REVISION_REQUESTED"`, `"REJECTED"` or `null`, and
  a workflow that is not corrupt
- **THEN** the route MUST proceed to call `UpdateHazardousEventUseCase.execute` normally
