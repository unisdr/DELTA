# get-hazardous-event-by-id Specification

## Purpose

Fetches a single, tenant-owned `HazardousEvent` by id and enriches it with its current
workflow status and current spatial observation, returning a `HazardousEventDetailDto` for
a single-event detail view.

## Requirements

### Requirement: Fetch an existing event by id, enriched with workflow status and current spatial observation

`GetHazardousEventByIdUseCase.execute(query)` SHALL retrieve the `HazardousEvent`
identified by `query.id` within `query.tenantId`, resolve its current `WorkflowInstance`
status and its current spatial observation (the reading with the latest `observationTime`,
or `null` if none has been recorded), and return a `HazardousEventDetailDto` reflecting
all three.

#### Scenario: Happy path — an existing event with a recorded spatial observation

- **GIVEN** an existing `HazardousEvent` within `query.tenantId`, an associated
  `WorkflowInstance`, and at least one recorded spatial observation
- **WHEN** `execute(query)` is called with that event's id and tenant
- **THEN** the resolved `HazardousEventDetailDto` SHALL reflect the event's own fields
- **AND** `HazardousEventDetailDto.workflowStatus` SHALL equal the `WorkflowInstance`'s
  current status
- **AND** `HazardousEventDetailDto.currentSpatialObservation` SHALL equal the observation
  `IHazardousEventRepository.findCurrentSpatialObservation` reports as current for that
  event (the port's own contract: latest by `observationTime`, not insertion order — that
  ordering rule is verified by the real adapter's own PGlite test, roadmap `5e`, not by
  this use case's own unit tests, which only verify correct passthrough of whatever the
  port reports)

#### Scenario: No spatial observation has been recorded yet

- **GIVEN** an existing `HazardousEvent` within `query.tenantId` with no spatial
  observation recorded against it
- **WHEN** `execute(query)` is called with that event's id and tenant
- **THEN** `execute()` SHALL NOT throw for this reason
- **AND** the resolved `HazardousEventDetailDto.currentSpatialObservation` SHALL be `null`

### Requirement: A missing or cross-tenant id is rejected before any further lookup

`execute()` SHALL throw `NotFoundError` when `query.id` does not correspond to any
`HazardousEvent` within `query.tenantId` (either the id does not exist at all, or it
exists under a different tenant). No further lookup of any kind SHALL occur.

#### Scenario: Failure — the event does not exist under the caller's tenant

- **GIVEN** `query.id` does not correspond to any `HazardousEvent` within `query.tenantId`
- **WHEN** `execute(query)` is called
- **THEN** it SHALL throw `NotFoundError`
- **AND** no workflow-instance lookup and no spatial-observation lookup SHALL occur

#### Scenario: A missing or non-string tenantId/id is rejected before any lookup

- **GIVEN** a query whose `tenantId` or `id` is an empty string, or a non-string value
  reachable only by a caller bypassing the compile-time type
- **WHEN** `execute(query)` is called
- **THEN** it SHALL throw `ValidationError`
- **AND** no repository lookup of any kind SHALL occur

### Requirement: A missing WorkflowInstance for an otherwise-valid event degrades gracefully

`execute()` SHALL NOT throw when no `WorkflowInstance` exists for an event that itself was
successfully resolved by `query.id`/`query.tenantId`. The resolved `HazardousEventDetailDto.workflowStatus`
SHALL be `null` in this case, and the spatial-observation lookup SHALL still proceed normally
(unlike the superseded behavior, which skipped it after throwing). A `null`
`workflowStatus` is ambiguous between a lost row, a not-yet-backfilled legacy row and a corrupt row;
only the log tells a corrupt row apart (`workflowInstanceCorrupted` on the outcome line).

#### Scenario: An existing event with no WorkflowInstance is still returned

- **GIVEN** an existing `HazardousEvent` within `query.tenantId` that has no associated
  `WorkflowInstance`
- **WHEN** `execute(query)` is called with that event's id and tenant
- **THEN** `execute()` SHALL NOT throw
- **AND** the resolved `HazardousEventDetailDto.workflowStatus` SHALL be `null`
- **AND** the spatial-observation lookup SHALL still be performed, using the resolved event's
  own id

#### Scenario: An existing event with a WorkflowInstance is unaffected

- **GIVEN** an existing `HazardousEvent` within `query.tenantId` with an associated
  `WorkflowInstance`
- **WHEN** `execute(query)` is called with that event's id and tenant
- **THEN** the resolved `HazardousEventDetailDto.workflowStatus` SHALL equal the
  `WorkflowInstance`'s current status, not `null`

### Requirement: Every lookup after the initial fetch is keyed off the resolved event's own id, not the caller's raw input

`execute()` SHALL use the id resolved by the initial, tenant-scoped `HazardousEvent` lookup
— not the caller-supplied `query.id` directly — for every subsequent lookup, including the
workflow-instance lookup (which has no tenant parameter of its own).

#### Scenario: Subsequent lookups use the resolved event's own id

- **GIVEN** an existing `HazardousEvent` within `query.tenantId`
- **WHEN** `execute(query)` is called with that event's id and tenant
- **THEN** the workflow-instance lookup and the spatial-observation lookup SHALL each be
  performed using the id the initial, tenant-scoped lookup itself resolved

### Requirement: A successful fetch is logged; a failed one is not

`execute()` SHALL emit exactly one structured log event on a successful fetch — including
when the event has no `WorkflowInstance` (now a successful, non-throwing outcome) — and SHALL
NOT emit a log event when it throws for any reason, except the `warn` line for a corrupt workflow that
was already caught. That `warn` line records the swallowed failure; the one `info` line records the
outcome.

#### Scenario: Log event on success

- **WHEN** `execute(query)` succeeds
- **THEN** a structured log event SHALL be emitted exactly once, identifying the fetched
  event's id and tenant

#### Scenario: Log event flags a corrupt WorkflowInstance

- **GIVEN** an event whose workflow row is corrupt
- **WHEN** `execute(query)` succeeds
- **THEN** it SHALL emit exactly one `warn` line, whose `err` is the caught error
- **AND** its one `info` line SHALL carry `workflowInstanceCorrupted: true`, no `err` and no
  `workflowStatusMissing`
- **AND** it SHALL emit no error-level line

#### Scenario: Log event flags a missing WorkflowInstance without throwing

- **GIVEN** an existing `HazardousEvent` within `query.tenantId` with no associated
  `WorkflowInstance`
- **WHEN** `execute(query)` is called with that event's id and tenant
- **THEN** `execute()` SHALL succeed (not throw)
- **AND** the structured log event emitted for this call SHALL indicate the missing
  `WorkflowInstance` (e.g. a `workflowStatusMissing: true` field), distinguishing it from a
  normal successful fetch for observability purposes

#### Scenario: No log event on any failure

- **WHEN** `execute(query)` throws for any reason (missing id, missing tenant, or missing
  event)
- **THEN** no log event SHALL be emitted

### Requirement: Concurrent callers for different ids resolve independently

Two simultaneous `execute()` calls for different event ids MUST each produce their own
correct result without cross-contamination — this use case holds no shared mutable state
of its own (no cache, no counter, no module-level variable) that two concurrent calls
could race over.

#### Scenario: Two concurrent fetches for different ids

- **GIVEN** two existing `HazardousEvent`s, `A` and `B`, both within `query.tenantId`
- **WHEN** `execute({ id: A.id, tenantId })` and `execute({ id: B.id, tenantId })` are
  called concurrently, before either resolves
- **THEN** the first call SHALL resolve with a `HazardousEventDetailDto` reflecting `A`
- **AND** the second call SHALL resolve with a `HazardousEventDetailDto` reflecting `B`
- **AND** each call's own repository lookups SHALL be keyed off its own resolved event's
  id, with no interference between the two calls' results

### Requirement: A corrupt WorkflowInstance degrades to a null status unless the caller asks for the error

When the workflow lookup rejects with `WorkflowInstanceCorruptedError` and
`query.onCorruptWorkflow` is `"degrade"`, `GetHazardousEventByIdUseCase.execute()` SHALL resolve with
`workflowStatus: null` and SHALL complete every other lookup normally. The result SHALL NOT tell a
corrupt workflow apart from a missing one.
Only this error SHALL be caught; any other error from the lookup SHALL propagate unchanged. The caught
error SHALL be logged exactly once, where it is caught, as one `warn` line
`hazardous_event.workflow_corrupted` with the event id, the tenant and the error under `err`.

`query.onCorruptWorkflow` SHALL be `"degrade"` (the default) or `"reject"`. With `"reject"`
the error SHALL propagate unchanged and `execute` SHALL log nothing. Only the
edit route's `requireEditableEvent` SHALL use `"reject"` (design.md Q18). The REST API's `GET /:id`
SHALL pass `"degrade"` explicitly (design.md D23).

#### Scenario: A corrupt event is still returned

- **GIVEN** an event in `query.tenantId` whose workflow row is corrupt, with a recorded observation,
  a cause and audit rows
- **WHEN** `execute(query)` is called
- **THEN** the result has `workflowStatus: null` and the event's own fields, observation, cause and audit rows

#### Scenario: A caller that cannot use a degraded result gets the error

- **GIVEN** a corrupt event in `query.tenantId`
- **WHEN** `execute({ ...query, onCorruptWorkflow: "reject" })` is called
- **THEN** it MUST reject with that same error, and no log event is emitted

#### Scenario: A later lookup failure still leaves the corruption logged

- **GIVEN** a corrupt event whose causal-chain lookup then rejects with another error
- **WHEN** `execute(query)` is called
- **THEN** it MUST reject with that other error, after exactly one `warn` line for the corruption

#### Scenario: A corrupt and a missing workflow give the same shape

- **WHEN** `execute(query)` is called for a corrupt event and for one with no workflow row
- **THEN** both results have the same set of properties and `workflowStatus: null`

#### Scenario: The reject option does not change a missing or valid workflow

- **WHEN** `execute({ ...query, onCorruptWorkflow: "reject" })` is called for an event with no workflow
  row, or with a valid one
- **THEN** it resolves as with `"degrade"`

#### Scenario: Any other lookup failure still fails the read

- **GIVEN** the workflow lookup rejects with an error that is not `WorkflowInstanceCorruptedError`
- **WHEN** `execute(query)` is called
- **THEN** it MUST reject with that same error

#### Scenario: Another tenant's corrupt event is not found

- **GIVEN** an event in tenant T2 whose workflow row is corrupt
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and the workflow lookup MUST NOT have been called

#### Scenario: Concurrent reads of a corrupt and a valid event do not mix

- **WHEN** one call for a corrupt event and one for a valid event run at the same time
- **THEN** the corrupt event's result has `workflowStatus: null`, the valid one's has its own status, and only the
  corrupt event's `warn` is logged
