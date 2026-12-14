## MODIFIED Requirements

### Requirement: The attachment write use cases resolve with the workflow lookup

`AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase` SHALL each resolve
with a required `getWorkflowInstanceByEntityUseCase` and a required `transactionRunner`, and with
every other dependency in its own position.

#### Scenario: AddHazardousEventAttachmentUseCase is wired

- **WHEN** it is resolved from a compiled `HazardousEventsModule`
- **THEN** its `hazardousEventRepository`, `attachmentRepository`,
  `getWorkflowInstanceByEntityUseCase`, `transactionRunner`, `storageService`, `taxonomyRepository`,
  and `auditLogPort` are the exact singletons `HAZARDOUS_EVENT_REPOSITORY`,
  `HAZARDOUS_EVENT_ATTACHMENT_REPOSITORY`, `GetWorkflowInstanceByEntityUseCase`,
  `TRANSACTION_RUNNER`, `HAZARDOUS_EVENT_ATTACHMENT_STORAGE_SERVICE`,
  `SPECIFIC_HAZARD_TAXONOMY_REPOSITORY`, and `AUDIT_LOG_PORT` resolve to

#### Scenario: DeleteHazardousEventAttachmentUseCase is wired

- **WHEN** it is resolved from a compiled `HazardousEventsModule`
- **THEN** its `hazardousEventRepository`, `attachmentRepository`,
  `getWorkflowInstanceByEntityUseCase`, `transactionRunner`, `storageService`, and `auditLogPort` are
  the exact singletons `HAZARDOUS_EVENT_REPOSITORY`, `HAZARDOUS_EVENT_ATTACHMENT_REPOSITORY`,
  `GetWorkflowInstanceByEntityUseCase`, `TRANSACTION_RUNNER`,
  `HAZARDOUS_EVENT_ATTACHMENT_STORAGE_SERVICE`, and `AUDIT_LOG_PORT` resolve to
