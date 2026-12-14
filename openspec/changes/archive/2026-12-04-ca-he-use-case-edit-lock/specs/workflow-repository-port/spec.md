## ADDED Requirements

### Requirement: WorkflowInstanceCorruptedError identifies a stored workflow row that breaks its own invariants

`WorkflowInstanceCorruptedError` in
`app/domains/validation-workflow/application/errors/WorkflowInstanceErrors.ts` SHALL extend
`DomainError` directly. It MUST NOT be an instance of `ValidationError`, `ConflictError`,
`NotFoundError` or `AuthorizationError`. It SHALL have:

- `code` `"WORKFLOW_INSTANCE_CORRUPTED"` and `statusHint` 500;
- `context` exactly `{ entityId, entityType }`, which MUST NOT reach a client;
- an optional `cause`, the original error, which MUST NOT reach a client;
- a fixed client-safe message that names no id, status or invariant, and the `i18nKey`
  `common.error.generic_retry`.

#### Scenario: The error is a DomainError and none of its mapped subtypes

- **WHEN** `new WorkflowInstanceCorruptedError("E", "HE")` is constructed
- **THEN** it MUST be an instance of `DomainError` and of none of `ValidationError`,
  `ConflictError`, `NotFoundError` and `AuthorizationError`
- **AND** its `code`, `statusHint` and `context` MUST be `"WORKFLOW_INSTANCE_CORRUPTED"`, 500 and
  `{ entityId: "E", entityType: "HE" }`

#### Scenario: No server-side context reaches the client

- **WHEN** the error is turned into an ADR-003 envelope by `throwHazardousEventLoaderError` or by
  `DomainErrorFilter`
- **THEN** the response MUST have status 500, code `WORKFLOW_INSTANCE_CORRUPTED` and no `details`
- **AND** the body MUST NOT contain the entity id or the violated invariant's text
- **AND** `DomainErrorFilter` MUST use the translated `common.error.generic_retry` text when a
  translator is available

#### Scenario: The original error is kept as the cause and never reaches a client

- **GIVEN** a corrupt row
- **WHEN** `findByEntity` rejects
- **THEN** the error's `cause` MUST be the original `ValidationError`
- **AND** a log line written with the error under `err` MUST contain the cause's message
- **AND** the response body MUST NOT contain it

## MODIFIED Requirements

### Requirement: findByEntity performs a single polymorphic lookup and returns null rather than throwing when absent

`IWorkflowRepository.findByEntity(entityId: string, entityType: 'HE' | 'DE' | 'DR', tx?: Tx):
Promise<WorkflowInstance | null>` MUST be declared on the interface. When `tx` is given, the read
MUST run on that transaction, so an instance inserted earlier in the same uncommitted transaction
is found (needed by `ApplyImportedWorkflowStatusUseCase`, ca-he-csv-migration D12). Without
`tx`, behaviour is unchanged. When no
`WorkflowInstance` exists for the given `entityId` + `entityType` pair, an implementation
MUST resolve to `null` — it MUST NOT throw `NotFoundError` and MUST NOT reject the
returned `Promise`. This deliberately diverges from `INoticeRepository.findById`'s
throw-based contract: a workflow instance may legitimately not exist yet for a given
entity.

`null` MUST mean only "no row". When a row exists but cannot be rebuilt as a valid
`WorkflowInstance`, an implementation MUST reject with `WorkflowInstanceCorruptedError` and MUST NOT
resolve to `null`, because callers treat `null` as "not locked" (DEF-031).

#### Scenario: Method signature is present with correct arity

- **GIVEN** the `IWorkflowRepository` interface
- **WHEN** a TypeScript class declares `implements IWorkflowRepository` and omits
  `entityType` from `findByEntity`
- **THEN** `yarn tsc` MUST report a type error

#### Scenario: No matching instance resolves to null, not a thrown error

- **GIVEN** an implementation of `IWorkflowRepository`
- **WHEN** `findByEntity` is called with an `entityId` + `entityType` pair that has no
  corresponding row
- **THEN** it MUST resolve to `null`
- **AND** it MUST NOT throw or reject the `Promise`

#### Scenario: An instance inserted in the same transaction is found with tx

- **GIVEN** a transaction `tx` in which a WorkflowInstance for entity E was inserted
- **WHEN** `findByEntity(E, "HE", tx)` is called before commit
- **THEN** it MUST resolve to that instance

### Requirement: DrizzleWorkflowRepository resolves findByEntity scoped by both entityId and entityType

`DrizzleWorkflowRepository`, the first adapter fulfilling `IWorkflowRepository`, MUST resolve
`findByEntity(entityId, entityType)` against the real `workflow_instance` table with
`WHERE entity_id = $entityId AND entity_type = $entityType`. It MUST map a matching row to a
`WorkflowInstance` via `WorkflowInstance.create()` and resolve it. A row that fails
`WorkflowInstance.create()`'s own invariant validation (a `ValidationError`) MUST make the call
reject with `WorkflowInstanceCorruptedError`, with the original error as its `cause`. It MUST NOT log: the code that decides the failure's fate
logs it (ADR-004) — unlike `findByEntityIds` (below), a single direct lookup
failing loudly is correct here. Any other error MUST propagate unchanged. The call MUST NOT modify
the row.

#### Scenario: Happy path — instance found

- **GIVEN** a `workflow_instance` row exists with `entity_id = X`, `entity_type = 'HE'`
- **WHEN** `findByEntity(X, 'HE')` is called
- **THEN** it resolves a `WorkflowInstance` whose `entityId` is `X` and `entityType` is `'HE'`,
  with every other field matching the persisted row

#### Scenario: No row for this entityId at all

- **GIVEN** no `workflow_instance` row exists with `entity_id = X`
- **WHEN** `findByEntity(X, 'HE')` is called
- **THEN** it resolves `null`, not throw or reject

#### Scenario: entityType isolation — a row exists for the same entityId but a different entityType

- **GIVEN** a `workflow_instance` row exists with `entity_id = X`, `entity_type = 'DE'`, and no
  row exists with `entity_id = X`, `entity_type = 'HE'`
- **WHEN** `findByEntity(X, 'HE')` is called
- **THEN** it resolves `null` — the `'DE'` row MUST NOT be returned in its place

#### Scenario: A row that fails domain-invariant validation propagates the error

- **GIVEN** a `workflow_instance` row exists whose persisted attribution columns violate
  `WorkflowInstance.create()`'s own required-set/required-null invariant for its `status`
- **WHEN** `findByEntity` is called for that row's `entityId`/`entityType`
- **THEN** the call rejects with `WorkflowInstanceCorruptedError`, which is not a
  `ValidationError` — it does not resolve `null` and does not silently substitute a partial entity
- **AND** its `cause` is the original `ValidationError`
- **AND** the repository logs nothing

#### Scenario: A non-invariant error propagates unchanged

- **GIVEN** a row whose mapping throws an error that is not a `ValidationError`, or a failing query
- **WHEN** `findByEntity` is called
- **THEN** it rejects with that same error object
- **AND** the repository logs nothing

#### Scenario: A corrupt row read on a transaction leaves the transaction usable

- **GIVEN** an open transaction `tx` and a corrupt row for entity E
- **WHEN** `findByEntity(E, 'HE', tx)` rejects and the caller catches the error
- **THEN** a later statement on `tx` succeeds

#### Scenario: Two concurrent reads of a corrupt row both reject

- **GIVEN** a corrupt row for entity E
- **WHEN** two callers run `findByEntity(E, 'HE')` at the same time
- **THEN** both reject with `WorkflowInstanceCorruptedError`, and the row is unchanged

#### Scenario: A corrupt row does not affect another entity

- **GIVEN** a corrupt row for entity E and a valid row for entity F
- **WHEN** `findByEntity(F, 'HE')` is called
- **THEN** it resolves F's instance
