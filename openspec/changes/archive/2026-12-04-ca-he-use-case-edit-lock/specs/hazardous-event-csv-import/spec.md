## ADDED Requirements

### Requirement: A lock refusal raised by the write itself is reported as `not_editable`

When a row's write is refused because the event is edit-locked, the import SHALL report the row as
`not_editable`, with no column, and roll back the file. This is the same code the status-aware edit
rule reports.

This covers the case where `UpdateHazardousEventUseCase`, or the `RecordSpatialObservationUseCase`
it delegates to, rejects with an `AuthorizationError` whose `context.reason` is `"EDIT_LOCKED"`.
That can happen even though the row passed the import's own status check, for example when a
workflow transition committed between the import's status read and the write.

Any other `AuthorizationError` raised by a row's write SHALL keep its current code,
`status_not_permitted` on column `approvalStatus`. One example is
`ApplyImportedWorkflowStatusUseCase` refusing a non-draft status for the uploader's role.

#### Scenario: The event is locked between the import's check and the write

- **GIVEN** an event E whose workflow status is `DRAFT` when the update row for E passes the
  import's status-aware edit check
- **AND** E's status becomes `SUBMITTED`, visible to the write, before E's field update runs
- **WHEN** the row changes E's `description`
- **THEN** nothing is written, the file is rolled back, and the result reports `not_editable` on E's
  line, with no column

#### Scenario: A write-raised lock refusal maps to `not_editable`

- **GIVEN** a row whose write raised an `AuthorizationError` with the message "Record cannot be
  edited in its current workflow status" and the context
  `{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`
- **WHEN** the import turns that error into a row error
- **THEN** the row error code MUST be `not_editable`, with no column

#### Scenario: Any other authorization refusal keeps `status_not_permitted`

- **GIVEN** a row whose write raised an `AuthorizationError` with no `reason` in its context, or a
  different `reason`
- **WHEN** the import turns that error into a row error
- **THEN** the row error code MUST be `status_not_permitted`, on column `approvalStatus`, as before

### Requirement: A row that would change an event whose workflow is corrupt is skipped

When an update or upsert-match row differs from its event and the import's own workflow read for
that event rejects with `WorkflowInstanceCorruptedError`, the import SHALL skip that row and
continue. This is the only exception to "An import is all or nothing".

- Only the import's own read, made before any use case is called for the row, SHALL cause a skip. At
  that point nothing has been written for the row.
- A skipped row SHALL write nothing: no event, workflow, causal, audit, observation or attachment
  change, and no file deletion.
- The skip SHALL come before the row rules applied after the workflow read (`not_migrated`, deferred
  errors, `api_import_id_immutable`, `not_editable`, `parent_multiple_causes`,
  `status_not_permitted`, footprint and attachment rules). The validation phase, `not_found`, the
  upsert `conflict` check and the unchanged check still come first.
- If `WorkflowInstanceCorruptedError` is raised by a use case called for the row, the file SHALL roll
  back with row error `workflow_corrupted`, with no column. It MUST NOT be `validation` or
  `not_editable`.
- The successful result SHALL carry `skippedCount` and `skippedRows`, in file order: each
  `{ line, code: "workflow_corrupted" }`, at most 200. A rejected file reports no skipped rows,
  because nothing was imported.
- Each skipped row SHALL log exactly one `warn` line `hazardous_events.csv_row_skipped` with
  `tenantId`, `mode`, `line`, the event id and the error under `err`, when it is skipped. The lines
  are not capped, and they remain if the file later rolls back; only `csv_imported` marks a committed
  file.
- A file rolled back because of `WorkflowInstanceCorruptedError` SHALL log exactly one line for it:
  `hazardous_events.csv_import_rejected`, at `error` instead of `info`, with its usual fields plus
  `line` and the error under `err`.
- The result MUST NOT contain the error, its cause or an event id.
- When every row is skipped the result SHALL be `ok: true` with `created`, `updated` and `unchanged`
  all 0.

#### Scenario: A corrupt record's row is skipped and the rest is imported

- **GIVEN** events A and C with valid workflows, and event B whose workflow row is corrupt
- **WHEN** an update file changes A on line 2, B on line 3 and C on line 4
- **THEN** A and C are updated and B is unchanged, with no audit row for B
- **AND** the result is `ok: true`, `updated: 2`, `skippedCount: 1` and
  `skippedRows: [{ line: 3, code: "workflow_corrupted" }]`

#### Scenario: A status-only change and an upsert match are skipped too

- **WHEN** an update row changes only B's `approvalStatus`, or an upsert row matching B changes a
  field
- **THEN** that row is skipped and B is unchanged

#### Scenario: An unchanged row for a corrupt record stays unchanged

- **GIVEN** B's workflow row is corrupt through its attribution pairs or an invalid timestamp
- **WHEN** B's exported row is re-imported without a change
- **THEN** it counts as `unchanged` and is not listed as skipped, and the import does not fail

#### Scenario: A corrupt record the file does not name has no effect

- **GIVEN** a tenant with a corrupt event B
- **WHEN** a file changes only event A
- **THEN** A is updated and `skippedCount` is 0

#### Scenario: Every row is skipped

- **WHEN** every row of a file would change a corrupt record
- **THEN** the result is `ok: true` with zero created, updated and unchanged, and every line in
  `skippedRows`
- **AND** nothing is written and no file is deleted
- **AND** `csv_imported` is logged with zero counts and the number skipped

#### Scenario: Corruption first detected by a write rolls the file back

- **GIVEN** event B passes the import's own read, and its workflow row becomes corrupt, visible to
  the write, before the update or the status change reads it
- **WHEN** line 2 changes A and line 3 changes B
- **THEN** neither A nor B is changed, and the result is `ok: false` with
  `{ line: 3, code: "workflow_corrupted" }` and no column
- **AND** exactly one log line carries the error, at `error`, and no `warn` or `info` rejection line is
  logged for it

#### Scenario: Corruption detected after the row's field write rolls the file back

- **GIVEN** a row that changes B's `description` and `approvalStatus`, where the workflow row becomes
  corrupt after the field update
- **WHEN** the status change reads it
- **THEN** B's `description` is rolled back and the file reports `workflow_corrupted` on that line

#### Scenario: A later failing row rolls back a file that also has skipped rows

- **WHEN** line 2 is skipped, line 3 is written and line 4 fails with another row error
- **THEN** nothing is written and the result is `ok: false` with line 4's error only
- **AND** line 2's one `warn` line remains, and the rejection is logged at `info` as before

#### Scenario: Many skipped rows are each logged

- **WHEN** 250 rows are skipped
- **THEN** 250 `warn` lines are logged, one per row, while the result lists 200

#### Scenario: Other rows may name a skipped row's event as parent

- **GIVEN** line 2 would change B's `startDate` and is skipped, and line 3 sets `parent = B` on A
- **WHEN** the file is imported
- **THEN** line 3 is checked against B's stored values and links, not the file's
- **AND** it links A to B when they allow it; otherwise the file rolls back with `cause_after_effect`
  or `conflict` on line 3

#### Scenario: Another tenant's corrupt event is not found, not skipped

- **GIVEN** a corrupt event in tenant T2
- **WHEN** a T1 uploader imports an update row with its id
- **THEN** the file fails with `not_found` on that line, the same as for an unknown id

#### Scenario: Two imports that skip the same corrupt record

- **WHEN** two update files that each change the corrupt event B and a different valid event run at
  the same time
- **THEN** both succeed, both list B's line as skipped, and B is unchanged

## MODIFIED Requirements

### Requirement: An import is all or nothing

All writes of one import SHALL run inside one transaction opened by
`ImportHazardousEventsCsvUseCase`, and rows SHALL be processed one after another (OD-4). If any
row fails, the transaction MUST roll back every earlier row's writes. That includes events,
`event` supertype rows, workflow instances and their status changes, causal edges, audit rows
and HIP stamps. The result SHALL report the failing
line. The one exception is a row skipped before anything is written for it (see "A row that would
change an event whose workflow is corrupt is skipped"); a skipped row is not a failure.

A `DomainError` maps to a row error. Any other error propagates as an ADR-003 500 envelope.

#### Scenario: One failing row rolls back the rows before it

- **GIVEN** a create-mode file where lines 2 and 4 are valid, and line 3 has a `parent` that does
  not exist
- **WHEN** it is imported
- **THEN** no `hazardous_event`, `event`, `workflow_instance`, `hazardous_event_causality` or
  `audit_logs` row is created
- **AND** the result reports the error on line 3

#### Scenario: An existing apiImportId in the tenant fails a create

- **GIVEN** an event with `apiImportId = "A1"` in the session tenant
- **WHEN** a create-mode row has `apiImportId = "A1"`
- **THEN** nothing is written and that line's error is `conflict` on `apiImportId`

#### Scenario: An unexpected error rolls back and surfaces as a 500 envelope

- **GIVEN** a repository failure that is not a `DomainError`, on the second row
- **WHEN** the import runs
- **THEN** nothing is written and the action throws an `INTERNAL_ERROR` 500 envelope with the
  request `traceId`

### Requirement: The import page shows a localized result

`HazardousEventCsvImportPage` SHALL render inside `MainContainer`. On success it SHALL show the
created, updated and unchanged counts and, only when `skippedCount` is above 0, a summary of how many
rows were skipped and each listed line with its translated message, inside the same `role="status"`
region. When `skippedCount` exceeds the listed lines it SHALL say how many are not listed. On failure it SHALL show a summary and each error with
its line, column and translated message. It SHALL also list any ignored columns. Static copy
SHALL come from the `csv.*` keys (ADR-001). Echoed values SHALL be rendered as text.

#### Scenario: French result copy

- **WHEN** a French user's import fails on line 3
- **THEN** the summary and message are in French, and the echoed value is shown exactly as in
  the file

#### Scenario: Skipped rows are listed on success

- **WHEN** an import succeeds with line 3 skipped
- **THEN** the page shows the counts, the skipped summary for 1 row, and "Line 3: " with the
  `csv.error.workflow_corrupted` message, in the user's language
- **AND** the file input is cleared, as after any success

#### Scenario: No skipped rows

- **WHEN** an import succeeds with `skippedCount: 0`
- **THEN** the page shows no skipped summary or list

#### Scenario: Every row was skipped

- **WHEN** every row was skipped
- **THEN** the page shows zero counts and the skipped list, and no failure summary

#### Scenario: More skipped rows than are listed

- **WHEN** 250 rows are skipped
- **THEN** 200 are listed and the page says 50 more are not listed

#### Scenario: A failed import never claims records were imported

- **WHEN** an import fails
- **THEN** the page shows no "imported N records" line

### Requirement: The import logs one outcome line after commit

On success, the import SHALL log exactly one `info` line `hazardous_events.csv_imported` after
commit. It carries `tenantId`, `mode`, and the `created`, `updated`, `unchanged` and `skipped` counts,
and no cell values. The per-event `hazardous_event.created`/`.updated` lines of Create and Update are
still written (user decision, 2026-11-25), before commit, so only `hazardous_events.csv_imported`
marks a committed file. A rejected import SHALL log at most one line
`hazardous_events.csv_import_rejected`, at `info`, or at `error` when the file rolled back on
`WorkflowInstanceCorruptedError`.

#### Scenario: Skipped rows are counted in the success log

- **WHEN** an import commits with two skipped rows
- **THEN** `hazardous_events.csv_imported` carries `skipped: 2`, two `warn` lines were logged, and no
  error-level line

#### Scenario: A rolled-back import leaves no success log

- **WHEN** an import fails on its third row
- **THEN** no `hazardous_events.csv_imported` line is logged; the `hazardous_event.created`
  lines of the two earlier rows were logged before the rollback
