# workflow-edit-lock Specification

## Purpose

Defines the approval lock as a rule about a record's workflow status alone. The same answer applies
to every caller (web route, CSV import, REST API key, background job), whatever its role. Role
permission is checked separately, at the edge.

## Requirements

### Requirement: Workflow statuses under review or approval lock a record against editing

`isEditLocked(status)` SHALL return `true` when `status` is `SUBMITTED`, `APPROVED` or
`PUBLISHED`. It SHALL return `false` when `status` is `DRAFT`, `REVISION_REQUESTED` or `REJECTED`.
The result SHALL be defined for every value of the validation-workflow `Status` type. Adding a new
`Status` value without deciding its lock state SHALL fail the type check or the rule's test.

#### Scenario: A record waiting for validation is locked

- **GIVEN** a workflow status of `SUBMITTED`
- **WHEN** `isEditLocked` is called with it
- **THEN** it MUST return `true`

#### Scenario: An approved record is locked

- **GIVEN** a workflow status of `APPROVED`
- **WHEN** `isEditLocked` is called with it
- **THEN** it MUST return `true`

#### Scenario: A published record is locked

- **GIVEN** a workflow status of `PUBLISHED`
- **WHEN** `isEditLocked` is called with it
- **THEN** it MUST return `true`

#### Scenario: A draft record is not locked

- **GIVEN** a workflow status of `DRAFT`
- **WHEN** `isEditLocked` is called with it
- **THEN** it MUST return `false`

#### Scenario: A record returned for revision is not locked

- **GIVEN** a workflow status of `REVISION_REQUESTED`
- **WHEN** `isEditLocked` is called with it
- **THEN** it MUST return `false`

#### Scenario: A rejected record is not locked

- **GIVEN** a workflow status of `REJECTED`
- **WHEN** `isEditLocked` is called with it
- **THEN** it MUST return `false`

### Requirement: A record with no workflow instance is not locked

`isEditLocked(null)` SHALL return `false`. `null` stands for a record that has no workflow
instance, for example an event created before Phase M's backfill (`DEF-031`). Such a record SHALL
stay editable, which matches today's behaviour.

#### Scenario: No workflow instance

- **GIVEN** no workflow instance exists for a record, so its status is `null`
- **WHEN** `isEditLocked(null)` is called
- **THEN** it MUST return `false`

### Requirement: The lock depends on status only

`isEditLocked` SHALL take the workflow status as its only input. It SHALL NOT take, read or depend
on a role, a user, a session, a tenant or an API key. For the same status it SHALL return the same
result every time, with no side effects. It SHALL be importable from both server and browser code,
because HE's list page uses it during hydration through `isStatusAwareEditBlocked`.

#### Scenario: Same status, same answer, whoever asks

- **GIVEN** a workflow status `S`
- **WHEN** `isEditLocked(S)` is evaluated for a web session, for a CSV import and for an API-key
  request
- **THEN** all three MUST return the same value

#### Scenario: Repeated calls are stable

- **GIVEN** any workflow status `S` or `null`
- **WHEN** `isEditLocked` is called twice with the same argument
- **THEN** both calls MUST return the same value
