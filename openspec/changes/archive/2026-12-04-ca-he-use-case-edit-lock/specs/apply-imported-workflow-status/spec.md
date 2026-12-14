## ADDED Requirements

### Requirement: A corrupt instance refuses the imported status

`ApplyImportedWorkflowStatusUseCase.execute()` SHALL let `WorkflowInstanceCorruptedError` propagate
unmodified, after its existing command and role checks. It SHALL NOT report it as
`WorkflowInstanceNotFoundError`. Tenant ownership stays the caller's check.

#### Scenario: A corrupt instance is not changed

- **GIVEN** a corrupt instance for entity E, and an admin
- **WHEN** `execute` is called to import any status for E on a transaction
- **THEN** it MUST reject with `WorkflowInstanceCorruptedError`
- **AND** neither the instance nor the audit log is changed

#### Scenario: A non-admin is refused before the read

- **GIVEN** a corrupt instance for entity E, and a non-admin role
- **WHEN** `execute` is called with a non-draft target
- **THEN** it MUST reject with `AuthorizationError`

#### Scenario: The caller's transaction rolls back

- **GIVEN** a caller transaction that has already written other rows
- **WHEN** `execute` rejects with `WorkflowInstanceCorruptedError` and the caller does not catch it
- **THEN** all the caller's writes are rolled back

#### Scenario: Two concurrent calls on a corrupt instance

- **WHEN** two calls for the same corrupt instance run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`, and nothing is written

#### Scenario: The refusal is not logged here

- **WHEN** `execute` rejects with `WorkflowInstanceCorruptedError`
- **THEN** nothing is logged by this use case
