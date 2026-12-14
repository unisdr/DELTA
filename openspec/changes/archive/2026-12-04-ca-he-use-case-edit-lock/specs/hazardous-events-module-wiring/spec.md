## ADDED Requirements

### Requirement: The attachment write use cases resolve with the workflow lookup

`AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` SHALL each resolve
with a required `getWorkflowInstanceByEntityUseCase`, and with every other dependency in its own
position.

#### Scenario: AddHazardousEventAttachmentUseCase is wired

- **WHEN** it is resolved from a compiled `HazardousEventsModule`
- **THEN** its `hazardousEventRepository`, `attachmentRepository`,
  `getWorkflowInstanceByEntityUseCase`, `storageService`, `taxonomyRepository` and `auditLogPort` are the
  exact singletons `HAZARDOUS_EVENT_REPOSITORY`, `HAZARDOUS_EVENT_ATTACHMENT_REPOSITORY`,
  `GetWorkflowInstanceByEntityUseCase`, `HAZARDOUS_EVENT_ATTACHMENT_STORAGE_SERVICE`,
  `SPECIFIC_HAZARD_TAXONOMY_REPOSITORY` and `AUDIT_LOG_PORT` resolve to

#### Scenario: DeleteHazardousEventAttachmentUseCase is wired

- **WHEN** it is resolved from a compiled `HazardousEventsModule`
- **THEN** its `hazardousEventRepository`, `attachmentRepository`,
  `getWorkflowInstanceByEntityUseCase`, `storageService` and `auditLogPort` are the exact singletons the
  same tokens resolve to

## MODIFIED Requirements

### Requirement: Each of the six Phase 4 use cases resolves with correctly-wired dependencies

`HazardousEventsModule` SHALL export `CreateHazardousEventUseCase`,
`UpdateHazardousEventUseCase`, `GetHazardousEventByIdUseCase`,
`ListHazardousEventsUseCase`, `DeleteHazardousEventUseCase`, and
`RecordSpatialObservationUseCase`. Each MUST resolve to a defined instance whose
injected constructor dependencies are the exact singletons the module's own
tokens/imports resolve to (not a mismatched or `undefined` positional slot). The numbers in the
scenario titles are historical and are not dependency counts; each scenario lists the dependencies it
checks.

#### Scenario: CreateHazardousEventUseCase resolves with its six dependencies correctly positioned

- **WHEN** `CreateHazardousEventUseCase` is resolved from a compiled
  `HazardousEventsModule`
- **THEN** its injected `taxonomyRepository`, `hazardousEventRepository`,
  `initializeWorkflowInstanceUseCase`, `causalChainRepository`, and `transactionRunner`
  fields are the exact singletons `HAZARD_TAXONOMY_REPOSITORY`,
  `HAZARDOUS_EVENT_REPOSITORY`, `InitializeWorkflowInstanceUseCase`,
  `CAUSAL_CHAIN_REPOSITORY`, and `TRANSACTION_RUNNER` resolve to, respectively, and its
  `logger` is the `getPinoLogger()` singleton

#### Scenario: UpdateHazardousEventUseCase resolves with its seven dependencies correctly positioned

- **WHEN** `UpdateHazardousEventUseCase` is resolved from a compiled
  `HazardousEventsModule`
- **THEN** its injected `taxonomyRepository`, `hazardousEventRepository`,
  `getWorkflowInstanceByEntityUseCase`, `causalChainRepository`, `transactionRunner`, and
  `recordSpatialObservationUseCase` fields are the exact singletons the module's own
  tokens and the `GetWorkflowInstanceByEntityUseCase`/`RecordSpatialObservationUseCase`
  providers resolve to, respectively, and its `logger` is the `getPinoLogger()` singleton

#### Scenario: GetHazardousEventByIdUseCase resolves with its two dependencies correctly positioned

- **WHEN** `GetHazardousEventByIdUseCase` is resolved from a compiled
  `HazardousEventsModule`
- **THEN** its injected `hazardousEventRepository` and `getWorkflowInstanceByEntityUseCase`
  fields are the exact singletons `HAZARDOUS_EVENT_REPOSITORY` and
  `GetWorkflowInstanceByEntityUseCase` resolve to, respectively

#### Scenario: ListHazardousEventsUseCase resolves with its two dependencies correctly positioned

- **WHEN** `ListHazardousEventsUseCase` is resolved from a compiled
  `HazardousEventsModule`
- **THEN** its injected `hazardousEventRepository` and
  `listWorkflowInstancesByEntityIdsUseCase` fields are the exact singletons
  `HAZARDOUS_EVENT_REPOSITORY` and `ListWorkflowInstancesByEntityIdsUseCase` resolve to,
  respectively

#### Scenario: DeleteHazardousEventUseCase resolves with its five dependencies correctly positioned

- **WHEN** `DeleteHazardousEventUseCase` is resolved from a compiled
  `HazardousEventsModule`
- **THEN** its injected `hazardousEventRepository`, `eventCausalityRepository`,
  `causalChainRepository`, `deleteWorkflowInstanceUseCase`, and `transactionRunner`
  fields are the exact singletons `HAZARDOUS_EVENT_REPOSITORY`,
  `EVENT_CAUSALITY_REPOSITORY`, `CAUSAL_CHAIN_REPOSITORY`, `DeleteWorkflowInstanceUseCase`,
  and `TRANSACTION_RUNNER` resolve to, respectively

#### Scenario: RecordSpatialObservationUseCase resolves with its two dependencies correctly positioned

- **WHEN** `RecordSpatialObservationUseCase` is resolved from a compiled
  `HazardousEventsModule`
- **THEN** its injected `hazardousEventRepository`, `divisionRepository` and
  `getWorkflowInstanceByEntityUseCase` fields are the exact singletons
  `HAZARDOUS_EVENT_REPOSITORY`, `DIVISION_REPOSITORY` and the
  `GetWorkflowInstanceByEntityUseCase` provider resolve to, respectively
