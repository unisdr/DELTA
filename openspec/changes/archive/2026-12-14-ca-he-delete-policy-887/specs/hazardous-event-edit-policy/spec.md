## ADDED Requirements

### Requirement: Role-aware delete policy is shared by REST API and web routes (Decision #887)

Per Decision #887 (confirmed 2026-12-14), `DELETE /api/v2/hazardous-events/:id` SHALL enforce the
same **role-aware** delete rule as the web UI via `isStatusAwareDeleteBlocked(role, workflowStatus)`
in `app/domains/hazardous-events/application/editPolicy.ts`, rather than a status-only rule.
`HazardousEventsController.remove` SHALL keep `@RequirePermission("EditData")` at the edge and
delegate unconditionally to `DeleteHazardousEventUseCase`, returning `403` for disallowed pairs.

#### Scenario: Admin and data-validator may delete via REST API in any workflow status

- **GIVEN** a `HazardousEvent` in the caller's tenant with zero dependents in any workflow status
  (`DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, `APPROVED`, `REJECTED`, `PUBLISHED`, or missing)
- **WHEN** `DELETE /api/v2/hazardous-events/:id` is called with an `admin` or `data-validator`
  credential
- **THEN** the endpoint MUST respond `204 No Content` and delete the event

#### Scenario: Data-collector may delete via REST API only in editable statuses

- **GIVEN** a `HazardousEvent` in the caller's tenant with zero dependents
- **WHEN** `DELETE /api/v2/hazardous-events/:id` is called with a `data-collector` credential
- **THEN** the endpoint MUST respond `204 No Content` when workflow status is `DRAFT`,
  `REVISION_REQUESTED`, or `REJECTED`
- **AND** MUST respond `403 Forbidden` when workflow status is `SUBMITTED`, `APPROVED`,
  `PUBLISHED`, or missing/corrupt (`null`)

#### Scenario: Data-viewer and non-EditData roles are refused via REST API in every status

- **GIVEN** a `HazardousEvent` in the caller's tenant in any workflow status (including `DRAFT`)
- **WHEN** `DELETE /api/v2/hazardous-events/:id` is called with a `data-viewer`, `super_admin`, or
  role-less credential
- **THEN** the endpoint MUST respond `403 Forbidden` without invoking `DeleteHazardousEventUseCase`

#### Scenario: Predicate truth table covers every role × every status plus null

- **GIVEN** every role in `roles` (`data-viewer`, `data-collector`, `data-validator`, `admin`,
  `super_admin`) plus `null` and `undefined`, and every value in `STATUS_VALUES` plus `null`
- **WHEN** `isStatusAwareDeleteBlocked(role, status)` is evaluated
- **THEN** it MUST return `false` for `admin` and `data-validator` on every status and `null`
- **AND** it MUST return `false` for `data-collector` only on `DRAFT`, `REVISION_REQUESTED`, and
  `REJECTED`, and `true` otherwise
- **AND** it MUST return `true` for `data-viewer`, `super_admin`, `null`, and `undefined` on every
  status and `null`
