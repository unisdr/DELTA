# get-workflow-instance-by-entity Specification

## Purpose

Defines the business behaviour of `GetWorkflowInstanceByEntityUseCase` — the
validation-workflow use case that proxies a single-entity `WorkflowInstance` lookup for a
cross-domain caller (`GetHazardousEventByIdUseCase` and `UpdateHazardousEventUseCase`
today), so neither caller depends on `IWorkflowRepository` directly.

## Requirements

### Requirement: Returns the WorkflowInstance for the given entity, or null when absent

`GetWorkflowInstanceByEntityUseCase.execute()` SHALL call
`IWorkflowRepository.findByEntity(query.entityId, query.entityType)` and return its
result unmodified — `null` when no instance exists, matching
`IWorkflowRepository.findByEntity`'s own documented contract ("resolves null, never
throws, when no instance exists yet").

#### Scenario: An existing WorkflowInstance is returned

- **GIVEN** a `WorkflowInstance` exists for `entityId`/`entityType`
- **WHEN** `GetWorkflowInstanceByEntityUseCase.execute({ entityId, entityType })` is
  called
- **THEN** the returned value is that `WorkflowInstance`

#### Scenario: A missing WorkflowInstance resolves to null, not an error

- **GIVEN** no `WorkflowInstance` exists for `entityId`/`entityType`
- **WHEN** `GetWorkflowInstanceByEntityUseCase.execute({ entityId, entityType })` is
  called
- **THEN** the returned value is `null`
- **AND** `execute()` does not throw

### Requirement: Concurrent callers for the same entity each resolve independently

This use case SHALL hold no in-process cache or request-coalescing of its own — each call
fires its own `IWorkflowRepository.findByEntity` query. This is a deliberate, stated
decision (not an oversight): coalescing concurrent identical reads is a caching concern
that does not belong in a thin proxy use case, and nothing in this change's scope asks for
one.

#### Scenario: Two concurrent reads for the same entity both resolve to the current state

- **GIVEN** a `WorkflowInstance` exists for a given `entityId`/`entityType`
- **WHEN** two `GetWorkflowInstanceByEntityUseCase.execute()` calls for that same
  `entityId`/`entityType` are invoked concurrently, neither awaited before the other starts
- **THEN** both calls resolve successfully
- **AND** `IWorkflowRepository.findByEntity` is called once per `execute()` call (twice in
  total) — no call is coalesced or skipped on the other's behalf

### Requirement: GetWorkflowInstanceByEntityUseCase does not log

`execute()` SHALL NOT take an `ILogger` dependency or emit any log event. This is a
collaborator-only use case, never reached directly by a route; its callers each already
log one composite event per top-level call (`hazardous_event.fetched`,
`hazardous_event.updated`). Giving this use case its own log line would add new
per-sub-fetch log noise with no corresponding behavioural need.

#### Scenario: execute() emits no log event regardless of outcome

- **WHEN** `execute()` is called, whether it resolves to a `WorkflowInstance` or `null`
- **THEN** no `ILogger` method is invoked by this use case

### Requirement: The lookup accepts an optional transaction

`GetWorkflowInstanceByEntityUseCase.execute({ entityId, entityType, tx? })` SHALL pass an
optional `tx` to `IWorkflowRepository.findByEntity`, so a caller inside an open transaction
sees an instance created earlier in it and needs no second connection (ca-he-csv-migration
NOD-12). Without `tx`, behaviour is unchanged. It still does not log.

#### Scenario: An instance inserted in the same transaction is returned

- **GIVEN** a transaction `tx` in which a DRAFT instance for entity E was inserted
- **WHEN** `execute({ entityId: E, entityType: "HE", tx })` is called before commit
- **THEN** it resolves with that instance

#### Scenario: Concurrent callers without tx are unaffected

- **WHEN** two calls without `tx` for the same entity run at the same time
- **THEN** each resolves independently, as the existing concurrency requirement states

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
