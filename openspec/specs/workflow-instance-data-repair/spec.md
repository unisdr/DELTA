# workflow-instance-data-repair Specification

## Purpose

Defines the idempotent Drizzle SQL repair migrations that heal broken `workflow_instance` attribution pairs, backfill missing `HE` `workflow_instance` rows, repair cross-tenant `workflow_history` attribution using tenant-scoped primary-admin fallbacks, and backfill `NULL` `hazardous_event_spatial_observation.observation_time` values while restoring `NOT NULL` parity.

## Requirements

### Requirement: Repair `workflow_instance` attribution pairs to satisfy `WorkflowInstance.create()`

The repair migration MUST ensure every existing `HE` `workflow_instance` row (except `REJECTED`) satisfies all invariants enforced by `WorkflowInstance.create()` in `app/domains/validation-workflow/domain/WorkflowInstance.ts` and `DrizzleWorkflowRepository.findByEntity()`, without leaving misplaced rejection data in `validated_*`.

#### Scenario: Clearing rejector data mistakenly stored in `validated_*`

- **WHEN** an `HE` `workflow_instance` row has `validated_by_user_id` and `validated_at` matching a row in `entity_validation_rejection` (`entity_type = 'hazardous_event'`, `rejected_by_user_id = validated_by_user_id`, `rejected_at::timestamptz = validated_at`)
- **AND** `hazardous_event.validated_by_user_id` does not establish a real validator equal to that value
- **THEN** the migration SHALL clear that misplaced rejection pair from `workflow_instance.validated_by_user_id` and `workflow_instance.validated_at` across all statuses (`DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, `APPROVED`, `PUBLISHED`)
- **AND** for `PUBLISHED` rows, SHALL replace `validated_*` using the valid validator backfill rules rather than retaining rejector attribution.

#### Scenario: Copying `hazardous_event.validated_*` to `workflow_instance.validated_*` while preserving valid `approved_*` (Decision 3.3)

- **WHEN** an `HE` `workflow_instance` row has status `PUBLISHED` or `APPROVED`
- **AND** the corresponding `hazardous_event` row has non-null `validated_by_user_id` and `validated_at`
- **THEN** the migration SHALL copy `hazardous_event.validated_by_user_id` and `hazardous_event.validated_at::timestamptz` into `workflow_instance.validated_by_user_id` and `workflow_instance.validated_at`
- **AND** SHALL preserve existing `workflow_instance.approved_by_user_id` and `workflow_instance.approved_at` when both fields are non-null.

#### Scenario: Backfilling missing `REQUIRED_SET` attribution pairs with tenant-scoped user and timestamp fallbacks (Decisions 3.1 and 3.2)

- **WHEN** an `HE` `workflow_instance` row has status `PUBLISHED` with missing `validated_*` or `published_*`, OR status `SUBMITTED` or `REVISION_REQUESTED` with missing `submitted_*`
- **THEN** the migration SHALL populate the missing `(by_user_id, at)` pair using:
  1. Stage user on `hazardous_event` (`he.validated_by_user_id` / `he.published_by_user_id` / `he.submitted_by_user_id`),
  2. Otherwise `COALESCE(he.updated_by_user_id, he.created_by_user_id)`,
  3. Otherwise the tenant's primary admin (`user_country_accounts` where `country_accounts_id = he.country_accounts_id AND is_primary_admin = true`),
  4. Otherwise the earliest `role = 'admin'` user in that tenant,
  5. Otherwise the earliest user in that tenant
- **AND** SHALL populate the missing stage timestamp using: stage timestamp on `hazardous_event` → `he.published_at` / `he.validated_at` (for `PUBLISHED`) → `he.updated_at` → `he.created_at` → `wi.updated_at` → `wi.created_at`.

#### Scenario: Enforcing `REQUIRED_NULL` and repairing split attribution pairs

- **WHEN** an `HE` `workflow_instance` row has status `DRAFT` with any non-null attribution field, OR `SUBMITTED` / `REVISION_REQUESTED` with non-null `approved_*` or `published_*`, OR `APPROVED` with non-null `published_*`, OR any split pair where `(by_user_id IS NULL) <> (at IS NULL)`
- **THEN** the migration SHALL null out every attribution pair forbidden by `REQUIRED_NULL` for that status (`DRAFT`: all 4 pairs; `SUBMITTED`/`REVISION_REQUESTED`: `approved_*` and `published_*`; `APPROVED`: `published_*`)
- **AND** SHALL repair any remaining split `(by_user_id, at)` pair (for `approved_*` on `APPROVED`/`PUBLISHED`, coalescing missing `approved_at` from `he.published_at` / `he.validated_at` or nulling both halves; for required pairs, filling both halves via the fallback chains).

#### Scenario: Preserving `REJECTED`, non-`HE`, and unassigned tenantless (`country_accounts_id IS NULL`) rows untouched

- **WHEN** `workflow_instance` contains rows with `status = 'REJECTED'` or `entity_type IN ('DE', 'DR')`, OR `hazardous_event` rows have `country_accounts_id IS NULL` (with or without a `workflow_instance` or `workflow_history` row)
- **THEN** the migration SHALL leave those rows unmodified, SHALL NOT insert missing `workflow_instance` or `workflow_history` rows for tenantless `hazardous_event` records, and SHALL NOT create split attribution pairs on them.

### Requirement: Backfill missing `HE` `workflow_instance` rows while preserving existing status (Decision 4.5)

The repair migration MUST ensure every `hazardous_event` row has a corresponding `workflow_instance` (`entity_type = 'HE'`) without overwriting any existing `workflow_instance.status`.

#### Scenario: Inserting a missing `workflow_instance` row from `hazardous_event."approvalStatus"`

- **WHEN** a `hazardous_event` row has no matching `workflow_instance` row (`entity_type = 'HE'`)
- **THEN** the migration SHALL insert one `workflow_instance` row mapping `hazardous_event."approvalStatus"` (`draft` → `DRAFT`, `waiting-for-validation` → `SUBMITTED`, `needs-revision` → `REVISION_REQUESTED`, `validated` → `APPROVED`, `published` → `PUBLISHED`, unknown → `DRAFT`)
- **AND** SHALL populate all required attribution pairs using the tenant-scoped user and timestamp fallback chains so the inserted row passes `WorkflowInstance.create()`
- **AND** SHALL ensure corresponding `workflow_history` entries exist using the same tenant-scoped fallback user when attribution is missing.

#### Scenario: Preserving existing `workflow_instance.status`

- **WHEN** a `hazardous_event` row already has a `workflow_instance` row (`entity_type = 'HE'`)
- **THEN** the migration SHALL preserve the existing `workflow_instance.status` value and repair only its attribution pairs.

#### Scenario: Failing loudly when a tenant needing fallback has zero users

- **WHEN** a `hazardous_event` tenant requires a fallback user during repair or missing-row backfill, and `user_country_accounts` has zero users for that `country_accounts_id`
- **THEN** the migration SHALL raise an explicit PostgreSQL exception naming the `country_accounts_id` rather than inserting a cross-tenant user ID or leaving a broken row.

### Requirement: Repair cross-tenant `workflow_history` attribution (Decision 3.4)

The repair migration MUST eliminate cross-tenant user IDs seeded into `workflow_history` by `20261015100122`'s global `ORDER BY u.id LIMIT 1` fallback.

#### Scenario: Reassigning out-of-tenant `workflow_history.acting_user_id`

- **WHEN** a `workflow_history` row belongs to an `HE` `workflow_instance` for `hazardous_event` `he`
- **AND** `wh.acting_user_id` is not a member of `he.country_accounts_id` in `user_country_accounts`
- **AND** `wh.acting_user_id` does not match any real attribution column on `he` (`created_by_user_id`, `updated_by_user_id`, `submitted_by_user_id`, `validated_by_user_id`, `published_by_user_id`)
- **THEN** the migration SHALL update `wh.acting_user_id` to `COALESCE(he.updated_by_user_id, he.created_by_user_id)` when present, or else the tenant's primary admin (with the same tenant-scoped fallback chain).

#### Scenario: Preserving valid same-tenant `workflow_history` rows

- **WHEN** a `workflow_history` row has an `acting_user_id` belonging to `he.country_accounts_id` (or matching a stage user on `he`)
- **THEN** the migration SHALL leave `wh.acting_user_id` unchanged.

### Requirement: Migration idempotency

Running the repair migration more than once MUST converge cleanly without duplicating rows or violating constraints.

#### Scenario: Re-running the repair SQL on an already-repaired database

- **WHEN** the repair migration SQL executes a second time against the same database state
- **THEN** zero duplicate `workflow_instance` or `workflow_history` rows SHALL be inserted
- **AND** every `HE` `workflow_instance` row SHALL hydrate cleanly through `DrizzleWorkflowRepository.findByEntity()` and `WorkflowInstance.create()`.

### Requirement: Backfill NULL `hazardous_event_spatial_observation.observation_time` and restore `NOT NULL`

The spatial observation repair migration (`20261210164500_backfill_spatial_observation_time.sql`) MUST backfill all `NULL` `observation_time` values in `hazardous_event_spatial_observation` and restore the `NOT NULL` constraint to match `hazardousEventSpatialObservationTable.ts`.

#### Scenario: Backfilling `NULL` `observation_time` from `hazardous_event.created_at` (UTC) while keeping `NULL` `note` as `NULL`

- **WHEN** a `hazardous_event_spatial_observation` row has `observation_time IS NULL` and `note IS NULL`
- **THEN** the migration SHALL set `observation_time` to `COALESCE((he.created_at AT TIME ZONE 'UTC'), obs.created_at)`
- **AND** SHALL leave `note` as `NULL`.

#### Scenario: Preserving existing non-null `observation_time` and existing non-null `note`

- **WHEN** a `hazardous_event_spatial_observation` row already has a non-null `observation_time`, OR has `observation_time IS NULL` with an existing non-null `note`
- **THEN** the migration SHALL leave existing non-null `observation_time` values untouched
- **AND** SHALL preserve any existing non-null `note` without overwriting it.

#### Scenario: Avoiding `UNIQUE (hazardous_event_id, observation_time)` collisions during backfill

- **WHEN** an `hazardous_event` already has an existing timestamped observation at (or earlier than) `COALESCE((he.created_at AT TIME ZONE 'UTC'), obs.created_at)` while also having a row with `observation_time IS NULL` (or multiple `NULL` rows)
- **THEN** the migration SHALL assign the backfilled `observation_time` an earlier unique timestamp (nudged by `1 millisecond` per row) so `UNIQUE (hazardous_event_id, observation_time)` never fails
- **AND** newer timestamped observations remain the current observation when ordered by `observation_time DESC`.

#### Scenario: Restoring `NOT NULL` constraint and maintaining idempotency

- **WHEN** the spatial observation backfill completes and is optionally executed again
- **THEN** `ALTER TABLE public.hazardous_event_spatial_observation ALTER COLUMN observation_time SET NOT NULL` SHALL succeed and reject subsequent `NULL` inserts
- **AND** re-running the migration SHALL leave already-backfilled rows unchanged with zero errors.
