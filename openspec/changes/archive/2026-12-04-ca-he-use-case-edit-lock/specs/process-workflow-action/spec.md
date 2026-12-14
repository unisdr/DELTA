## ADDED Requirements

### Requirement: A corrupt WorkflowInstance refuses every action

`ProcessWorkflowActionUseCase.execute()` SHALL let `WorkflowInstanceCorruptedError` from
`IWorkflowRepository.findByEntity` propagate unmodified, for every action. It SHALL NOT report it as
`WorkflowInstanceNotFoundError`. The command-shape and role checks that run before the read keep
their order. This use case makes no tenant lookup, so tenant ownership stays the caller's check.

#### Scenario: Any action on a corrupt instance is refused with no side effect

- **GIVEN** `findByEntity` rejects with `WorkflowInstanceCorruptedError`
- **WHEN** `execute` is called with any of the seven actions and an authorized command
- **THEN** it MUST reject with that error
- **AND** `update`, `notify` and the audit `record` MUST NOT have been called, and no
  `workflow_action.processed` line is logged

#### Scenario: A role refusal is still reported before the read

- **WHEN** `execute` is called with `direct-publish` and a non-admin role for a corrupt instance
- **THEN** it MUST reject with `AuthorizationError`, and `findByEntity` MUST NOT have been called

#### Scenario: Two concurrent actions on a corrupt instance

- **WHEN** two `execute` calls for the same corrupt instance run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`, and nothing is written

#### Scenario: The refusal is not logged here

- **WHEN** `execute` rejects with `WorkflowInstanceCorruptedError`
- **THEN** it MUST NOT have called any logger method; the caller that handles it logs it once
