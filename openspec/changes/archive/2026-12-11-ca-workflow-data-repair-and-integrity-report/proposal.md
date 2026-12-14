# Proposal: Workflow Data Repair Migration and Read-Only Sysadmin Integrity Report

## Why

Two earlier migrations left `workflow_instance` and `workflow_history` data in a broken state:

1. `20261015100122_migrate_validation_workflow.sql` renamed `workflow_instance.validated_*` to `rejected_*`, filled those columns from `entity_validation_rejection` regardless of status, copied `submitted_*`/`published_*` without clearing `DRAFT` rows, coalesced `approved_by_user_id` with `published_by_user_id` without coalescing `approved_at`, and used a single global `ORDER BY u.id LIMIT 1` fallback user across all tenants when seeding `workflow_history`.
2. `20261026185058_revert_workflow_instance_validated_rename.sql` renamed `rejected_*` back to `validated_*` without repairing any row values.

Under the post-6n repository rules (`DrizzleWorkflowRepository.findByEntity()`), rows failing `WorkflowInstance.create()` throw `WorkflowInstanceCorruptedError` (HTTP 500 on edit and workflow actions, skipped rows during CSV import). A live read-only audit of `db_testing_x` (425 `hazardous_event` / 425 `workflow_instance` rows) confirmed **327/425 (76.9%)** rows fail `WorkflowInstance.create()` (`318` `PUBLISHED`, `1` `DRAFT`, `4` `REVISION_REQUESTED`, `4` `SUBMITTED`), **7** rows hold rejection data inside `validated_*` (including `4` `PUBLISHED` rows that pass `create()` only because of misplaced rejector data), and **944/1,452** `workflow_history` rows attribute records across 7 tenants to a single out-of-tenant user.

Instead of adding database `CHECK` constraints—which would break ~10 existing PGlite integration tests that intentionally seed corrupted `workflow_instance` rows to test `WorkflowInstanceCorruptedError`—system administrators need a shell-runnable, read-only diagnostic report script that runs `WorkflowInstance.create()` and cross-table checks directly against any target database.

In addition, `20261015100018_migrate_hazardous_event_spatial.sql` dropped `NOT NULL` on `hazardous_event_spatial_observation.observation_time` and inserted `NULL` for all migrated legacy observations (`97/97` in `db_training_x`). This violates the `SpatialObservation` domain contract and `hazardousEventSpatialObservationTable.ts`, causing `toSpatialObservationDto()` (`SpatialObservationDto.ts:37`) to crash with `TypeError` on `/en/he-preview/:id`, causing Postgres `ORDER BY observation_time DESC` (`NULLS FIRST`) to treat legacy `NULL` observations as newer than future ones, and turning `null` into `1970-01-01` in exports. Finally, `HazardousEventDetailPage.tsx` rendered `Observation time` and `Observation Note` rows inside the Location Card (unlike legacy `HazardousEventView`, which shows only the spatial map and divisions).

## Deployment Context

- Training and production servers are currently on **v0.3.2** and have not yet applied `20261015100122_migrate_validation_workflow.sql` or `20261026185058_revert_workflow_instance_validated_rename.sql`.
- On upgrade, Drizzle (`yarn dbsync`) will execute `20261015100122` → `20261026185058` → this new repair migration sequentially in one upgrade pass while `workflow_instance.status` and `hazardous_event."approvalStatus"` match.
- Syncing legacy `hazardous_event` approval writers and tenant cloning to also update `workflow_instance` (Issue #4) is a separate concern and is tracked as its own change.

## What Changes

- **Add a new idempotent Drizzle SQL repair migration** (registered after `idx: 68`; never editing already-applied `20261015100122` or `20261026185058` in place):
  - Clears `entity_validation_rejection` data mistakenly stored in `workflow_instance.validated_*` (Decision 3.3 / invariant cleanup).
  - Copies `hazardous_event.validated_*` into `workflow_instance.validated_*` while preserving existing valid `workflow_instance.approved_*` pairs (Decision 3.3), and repairs any split `(by_user_id, at)` attribution pairs.
  - Enforces `REQUIRED_NULL` and `REQUIRED_SET` invariants per status (`DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, `APPROVED`, `PUBLISHED`) while leaving `REJECTED`, non-`HE` (`DE`/`DR`), and unassigned tenantless (`country_accounts_id IS NULL`) rows untouched.
  - Backfills missing stage user IDs using a strict tenant-scoped chain—stage user on `hazardous_event` → `COALESCE(he.updated_by_user_id, he.created_by_user_id)` → tenant `is_primary_admin = true` → earliest tenant `role = 'admin'` → earliest tenant user—failing loudly if a tenant with HEs needing fallback has zero users (Decision 3.1).
  - Backfills missing stage timestamps using deterministic fallback order: stage timestamp → `he.published_at`/`he.validated_at` (for `PUBLISHED`) → `he.updated_at` → `he.created_at` → `wi.updated_at` → `wi.created_at` (Decision 3.2).
  - Reassigns cross-tenant `workflow_history.acting_user_id` rows (where the user is not a member of `he.country_accounts_id` and not on any `he.*_by_user_id` column) to the HE's tenant-scoped fallback user (Decision 3.4).
  - Inserts missing `HE` `workflow_instance` rows (plus initial `workflow_history`) from `hazardous_event."approvalStatus"` while preserving `workflow_instance.status` when a `workflow_instance` row already exists (Decision 4.5).
- **Add a second idempotent Drizzle SQL repair migration** (`app/drizzle/migrations/20261210164500_backfill_spatial_observation_time.sql`, `idx: 70`) to backfill `NULL` `hazardous_event_spatial_observation.observation_time` values using `COALESCE((he.created_at AT TIME ZONE 'UTC'), obs.created_at)`, leave `note` untouched (`NULL` for legacy-migrated rows, preserving any existing non-null `note`), and restore the `NOT NULL` constraint on `observation_time`.
- **Omit Observation time and Observation Note from the detail page Location Card** (`app/domains/hazardous-events/presentation/web/HazardousEventDetailPage.tsx`) so `/en/he-preview/:id` renders only the spatial footprint map and optional division list when `currentSpatialObservation` is present, matching legacy `HazardousEventView`.
- **Provide a read-only sysadmin shell integrity report instead of DB `CHECK` constraints** (Decision 4.6):
  - `scripts/check-workflow-integrity.ts`, `scripts/check-workflow-integrity.sh`, and `yarn check:workflow-integrity` execute strictly inside `BEGIN TRANSACTION READ ONLY` ... `ROLLBACK`, use `WorkflowInstance.create()` as the authoritative invariant check, and output text, markdown, or JSON reports covering invariant failures, misplaced rejection data, `hazardous_event` ↔ `workflow_instance` consistency/drift, cross-tenant `workflow_history` rows, and tenant primary-admin readiness.
- **Add PGlite integration tests** verifying all repair paths, error conditions, and idempotency (`tests/integration/db/migrations/repairWorkflowInstanceData.test.ts` and `tests/integration/db/migrations/backfillSpatialObservationTime.test.ts`), alongside unit tests for the CLI report (`tests/unit/scripts/checkWorkflowIntegrity.test.ts`).

## Capabilities

### New Capabilities

- `workflow-instance-data-repair`: Idempotent Drizzle SQL repair of `workflow_instance` invariants, missing `HE` workflow instances, and cross-tenant `workflow_history` attribution using tenant-scoped primary-admin fallbacks.
- `workflow-integrity-report`: Read-only shell CLI diagnostic report for system administrators validating `workflow_instance` invariants, semantic corruption, legacy status consistency, cross-tenant history attribution, and primary-admin readiness.

### Modified Capabilities

- `hazardous-event-detail-page`: Omit Observation time and Note fields from `HazardousEventDetailPage`'s Location Card so only the map and optional division list render when `currentSpatialObservation` is non-null.

## Impact

- **UI classification:** `legacy-exempt` (`feature-prototype.status: not-required`; removes CA-only Observation time and Note fields from `HazardousEventDetailPage.tsx`'s Location Card to match legacy `HazardousEventView`).
- **DB migration required:** Yes — new Drizzle SQL migrations (`idx: 69` and `idx: 70`) + `_journal.json` update; no table/column schema changes (`tests/integration/db/testSchema/` requires no updates — `20261210164500` restores `NOT NULL` parity with `hazardousEventSpatialObservationTable.ts`).
- **Security & multi-tenancy:** **Multi-tenancy sensitive.** Eliminates cross-tenant user ID leakage in `workflow_history` (previously 944/1,452 rows in `db_testing_x` pointed to a single out-of-tenant user) by scoping every fallback attribution strictly to `he.country_accounts_id`. The CLI report script avoids importing `~/utils/env` (known bug P0-12 secret logging) and enforces `BEGIN TRANSACTION READ ONLY`.
- **Test approach:**
  - PGlite (`yarn test:run2`) for migration repair integration tests (`tests/integration/db/migrations/repairWorkflowInstanceData.test.ts`) and pure unit tests for the CLI script (`tests/unit/scripts/checkWorkflowIntegrity.test.ts`).
  - Live read-only verification against `db_testing_x` via `./scripts/check-workflow-integrity.sh --database db_testing_x`.

## Files Expected to Change

- `app/drizzle/migrations/<timestamp>_repair_workflow_instance_and_history.sql` — New idempotent repair migration implementing Decisions 3.1, 3.2, 3.3, 3.4, and 4.5.
- `app/drizzle/migrations/20261210164500_backfill_spatial_observation_time.sql` — Idempotent repair migration backfilling `NULL` `hazardous_event_spatial_observation.observation_time` from `hazardous_event.created_at` and restoring `NOT NULL`.
- `app/drizzle/migrations/meta/_journal.json` — Register the new migrations (`idx: 69` and `idx: 70`, `breakpoints: true`).
- `tests/integration/db/migrations/repairWorkflowInstanceData.test.ts` — PGlite tests covering broken invariants, semantic rejection-in-`validated_*`, missing `HE` rows, cross-tenant `workflow_history`, zero-user tenant failure, and idempotency.
- `tests/integration/db/migrations/backfillSpatialObservationTime.test.ts` — PGlite tests covering `observation_time` backfill, `NULL` and non-null `note` preservation, collision avoidance, `NOT NULL` restoration, `toSpatialObservationDto()` hydration, and idempotency.
- `app/domains/hazardous-events/presentation/web/HazardousEventDetailPage.tsx` — Remove Observation time and Note fields (and unused `Field` helper) from the Location Card.
- `app/domains/hazardous-events/presentation/web/HazardousEventDetailPage.test.tsx` — Update Location Card tests to assert Observation time and Note are omitted while map and division list spacing remain intact.
- `tests/e2e/hazardous-events/he-preview-csv.spec.ts` — Update CSV import detail-page check to assert Observation time is not rendered.
- `scripts/check-workflow-integrity.ts` — Read-only sysadmin integrity report CLI using `WorkflowInstance.create()` (already drafted in working tree).
- `scripts/check-workflow-integrity.sh` — Executable POSIX bash wrapper invoking the TypeScript CLI (already drafted in working tree).
- `package.json` — Register `"check:workflow-integrity": "tsx scripts/check-workflow-integrity.ts"` script (already drafted in working tree).
- `tests/unit/scripts/checkWorkflowIntegrity.test.ts` — Unit tests for CLI parsing, URL resolution, row evaluation, status mapping, and report formatting (already drafted in working tree).
