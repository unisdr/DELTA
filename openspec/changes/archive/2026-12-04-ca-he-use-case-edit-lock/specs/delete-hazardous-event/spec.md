## ADDED Requirements

### Requirement: A role-aware delete treats a corrupt workflow like an unknown status

When `command.actingUserRole` is given and the workflow read rejects with
`WorkflowInstanceCorruptedError`, `DeleteHazardousEventUseCase.execute(command)` SHALL apply its
existing role rule (`isStatusAwareDeleteBlocked`) with a `null` status. The rule itself is unchanged.
The caught error SHALL be logged exactly once, where it is caught, as one `warn` line
`hazardous_event.workflow_corrupted` with the event id, the tenant and the error under `err`. Any other
error from the read SHALL propagate unchanged. This one `warn` line is the exception to every other
requirement of this capability that says no log event, or exactly one, is emitted: those count outcome
lines. Without `actingUserRole` the use case SHALL make no
workflow read, as before.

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
- **WHEN** `execute` is called with a role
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

## MODIFIED Requirements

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
