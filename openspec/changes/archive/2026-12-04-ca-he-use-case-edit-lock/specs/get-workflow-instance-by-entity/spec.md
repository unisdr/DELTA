## ADDED Requirements

### Requirement: A corrupt workflow row is reported to the caller, never as null

`GetWorkflowInstanceByEntityUseCase.execute()` SHALL let `WorkflowInstanceCorruptedError` from
`IWorkflowRepository.findByEntity` propagate unchanged, with or without `tx`. It SHALL NOT catch,
wrap or log it. A `null` result SHALL mean only that no row exists.

#### Scenario: Corruption propagates

- **GIVEN** `findByEntity` rejects with `WorkflowInstanceCorruptedError`
- **WHEN** `execute({ entityId, entityType, tx })` is called
- **THEN** it MUST reject with that same error object, and no logger method is invoked

#### Scenario: Two concurrent callers of a corrupt row

- **GIVEN** a corrupt row for an entity
- **WHEN** two `execute()` calls for it run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`

#### Scenario: The original cause is kept

- **WHEN** `findByEntity` rejects with `WorkflowInstanceCorruptedError` carrying a `cause`
- **THEN** the error `execute` rejects with still carries that `cause`
