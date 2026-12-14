## Purpose

Specifies HE's role-aware edit predicate `isStatusAwareEditBlocked(role, workflowStatus)`. The edit
route guard, the list page's Edit link and the CSV import all share it. Its status part
is the validation-workflow edit lock, and its role part is HE's data-viewer rule.

## ADDED Requirements

### Requirement: The role-aware edit predicate keeps its current result for every input

`isStatusAwareEditBlocked(role, workflowStatus)` in `app/domains/hazardous-events/application/editPolicy.ts`
SHALL keep its current signature and return the same value as before this change, for every role
(`data-viewer`, `data-collector`, `data-validator`, `admin`, `super_admin`, `null`, `undefined`) and
every workflow status (each `Status` value and `null`). That value is:

- `true` when `role` is `data-viewer`, at any status;
- `true` when `workflowStatus` is `SUBMITTED`, `APPROVED` or `PUBLISHED`, for any role;
- `false` otherwise, including for a `null` status.

Its callers SHALL see no change in behaviour:

- the `he-preview` edit route (`requireStatusAwareEditPermission`);
- `HazardousEventListPage`'s Edit link;
- the CSV import (`checkUpdateRow`).

`UpdateHazardousEventUseCase`, `RecordSpatialObservationUseCase` and the two attachment use cases SHALL
NOT call it: they apply `isEditLocked` through the shared refusal.

#### Scenario: data-viewer is blocked even on a draft

- **GIVEN** role `data-viewer` and status `DRAFT`
- **WHEN** `isStatusAwareEditBlocked` is called
- **THEN** it MUST return `true`

#### Scenario: Any role is blocked on a locked status

- **GIVEN** role `admin`, `data-validator` or `data-collector`, and status `SUBMITTED`, `APPROVED`
  or `PUBLISHED`
- **WHEN** `isStatusAwareEditBlocked` is called
- **THEN** it MUST return `true`

#### Scenario: An editing role on an unlocked status is not blocked

- **GIVEN** role `data-collector` and status `DRAFT`, `REVISION_REQUESTED` or `REJECTED`
- **WHEN** `isStatusAwareEditBlocked` is called
- **THEN** it MUST return `false`

#### Scenario: No workflow instance is not blocked for an editing role

- **GIVEN** role `admin` and status `null`
- **WHEN** `isStatusAwareEditBlocked` is called
- **THEN** it MUST return `false`

#### Scenario: A missing role is not blocked by this predicate

- **GIVEN** role `null` or `undefined` and status `DRAFT`
- **WHEN** `isStatusAwareEditBlocked` is called
- **THEN** it MUST return `false`. The `EditData` gate at the edge refuses such a caller, not this
  predicate. This is unchanged from today.

### Requirement: The predicate's status part is the shared edit lock

`isStatusAwareEditBlocked`'s answer for any role other than `data-viewer` SHALL equal
`isEditLocked(workflowStatus)` from validation-workflow's domain. It SHALL NOT keep its own second
list of locked statuses. A change to which statuses lock a record SHALL therefore reach the web
route, the list page, the CSV import, `UpdateHazardousEventUseCase`,
`RecordSpatialObservationUseCase`, `AddHazardousEventAttachmentUseCase` and
`DeleteHazardousEventAttachmentUseCase` together.

#### Scenario: Agrees with the domain lock for every status

- **GIVEN** any role other than `data-viewer`, and any status `S` in `Status` or `null`
- **WHEN** `isStatusAwareEditBlocked(role, S)` and `isEditLocked(S)` are both evaluated
- **THEN** they MUST return the same value

### Requirement: Splitting role and status gives the same answer for every role that can edit

For every role `R` for which `roleHasPermission(R, "EditData")` is `true`, and for every status `S`
in `Status` or `null`:

`roleHasPermission(R, "EditData") && !isEditLocked(S)` SHALL equal
`!isStatusAwareEditBlocked(R, S)`.

The roles holding `EditData` in `app/frontend/user/roles.ts` SHALL be exactly `data-collector`,
`data-validator` and `admin`. If that set changes, this requirement's test SHALL fail, so the split
is re-examined before it can drift.

#### Scenario: Parity over the full role × status table

- **GIVEN** every role in `roles.ts` that holds `EditData`, and every `Status` value plus `null`
- **WHEN** both sides are evaluated for each pair
- **THEN** `roleHasPermission(R, "EditData") && !isEditLocked(S)` MUST equal
  `!isStatusAwareEditBlocked(R, S)` for every pair

#### Scenario: The EditData holders are exactly the three editing roles

- **GIVEN** the `roles` table in `roles.ts`
- **WHEN** the roles holding `EditData` are listed
- **THEN** the list MUST be exactly `data-collector`, `data-validator` and `admin`

#### Scenario: A role without EditData is refused at the edge, not by the lock

- **GIVEN** role `data-viewer`, `super_admin` or no role, and status `DRAFT`
- **WHEN** `roleHasPermission(role, "EditData")` is evaluated
- **THEN** it MUST return `false`, so the caller never reaches the status check. This is why parity
  is required only for `EditData` holders.
