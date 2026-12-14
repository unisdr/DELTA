## ADDED Requirements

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

## MODIFIED Requirements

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
