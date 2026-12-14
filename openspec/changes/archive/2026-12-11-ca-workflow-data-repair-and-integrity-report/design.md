# Design: Workflow Data Repair Migration and Read-Only Sysadmin Integrity Report

## Metadata

```yaml
design-system:
  repository: https://github.com/unisdr/delta-design
  version-or-tag: v0.7.3
  commit: 9107103efc7b192c3aa898ba99a508da57988a09

feature-prototype:
  repository: https://github.com/unisdr/delta-feature-prototypes
  path: not-applicable
  commit: e24b8ad4dee319d5efa2a7c57fca30948f130bd0
  status: not-required
  exception-reason: "Approved legacy-exempt parity fix: removes CA-only Observation time and Observation Note fields from HazardousEventDetailPage Location Card to match legacy HazardousEventView (Hazardous Events retains legacy styling until DEF-068); remaining changes are backend Drizzle SQL data-repair migrations and a read-only sysadmin CLI script."

ui-classification: legacy-exempt
```

- **DB migration:** Yes — new Drizzle SQL migrations (`idx: 69` and `idx: 70`, `breakpoints: true` with `--> statement-breakpoint` between SQL statements) in `app/drizzle/migrations/` and `app/drizzle/migrations/meta/_journal.json`. No column or constraint schema changes (`tests/integration/db/testSchema/` requires no updates; `idx: 70` restores `NOT NULL` parity with `hazardousEventSpatialObservationTable.ts`). Never edit already-applied `20261015100122_migrate_validation_workflow.sql` or `20261026185058_revert_workflow_instance_validated_rename.sql` in place.
- **Form-CSV-API `fieldsDef` impact:** None (`fieldsDef` is untouched).

## Design Decisions

### D1 (Decision 3.1) — Tenant-scoped user fallback chain with primary admin and fail-loud guard

When a broken or missing `HE` `workflow_instance` row (or cross-tenant `workflow_history` row) lacks a valid user ID, resolve the user strictly within the owning `hazardous_event.country_accounts_id`:

1. Stage user on `hazardous_event` (`he.validated_by_user_id`, `he.published_by_user_id`, or `he.submitted_by_user_id` depending on stage).
2. Record author/editor on `hazardous_event`: `COALESCE(he.updated_by_user_id, he.created_by_user_id)` (recovers `50` broken rows in `db_testing_x`).
3. Tenant primary admin: `user_country_accounts` where `country_accounts_id = he.country_accounts_id AND is_primary_admin = true` (ordered deterministically by `added_at ASC, user_id ASC LIMIT 1`).
4. Defensive fallback for tenants without `is_primary_admin = true`: earliest `role = 'admin'` in that tenant (`added_at ASC, user_id ASC LIMIT 1`), then earliest user in that tenant (`added_at ASC, user_id ASC LIMIT 1`).
5. **Fail-loud pre-check:** Run a `DO $$ ... RAISE EXCEPTION $$` block at the start of the migration if any `country_accounts_id` owning `hazardous_event` rows that need fallback resolution has zero rows in `user_country_accounts`.
6. **Unassigned tenantless rows (`country_accounts_id IS NULL`):** `hazardous_event.country_accounts_id` is nullable in the schema. Rows with `country_accounts_id IS NULL` (such as 18 unreferenced 2026-05-08 rows in `db_training_x`) have no tenant primary admin and are skipped untouched across all migration statements (never creating split pairs), while `check-workflow-integrity` flags them explicitly in Section 2 and Section 6 for sysadmin review.

**Accepted trade-off:** Backfilling `235` user-less rows in `db_testing_x` with the tenant primary admin makes those historical records appear under the primary admin's "View my records" / "Pending my action" filters (`DrizzleHazardousEventRepository.server.ts`) and CSV exports (`exportRowCells.ts`), and returning a backfilled `SUBMITTED` record emails the primary admin.

### D2 (Decision 3.2) — Deterministic timestamp fallback chain

For any required stage timestamp that is `NULL` (or paired with a missing user):

- `PUBLISHED` `validated_at`: `COALESCE(he.validated_at::timestamptz, he.published_at::timestamptz, he.updated_at::timestamptz, he.created_at::timestamptz, wi.updated_at, wi.created_at)`
- `PUBLISHED` `published_at`: `COALESCE(he.published_at::timestamptz, he.validated_at::timestamptz, he.updated_at::timestamptz, he.created_at::timestamptz, wi.updated_at, wi.created_at)`
- `SUBMITTED` / `REVISION_REQUESTED` `submitted_at`: `COALESCE(he.submitted_at::timestamptz, he.updated_at::timestamptz, he.created_at::timestamptz, wi.updated_at, wi.created_at)`

### D3 (Decision 3.3) — Copy `he.validated_*` to `wi.validated_*`, keep `wi.approved_*`, and purge misplaced rejection data

1. **Identify misplaced rejection data:** Detect `wi.validated_by_user_id IS NOT NULL` matching an `entity_validation_rejection` row (`entity_type = 'hazardous_event'`, `rejected_by_user_id = wi.validated_by_user_id`, `rejected_at::timestamptz = wi.validated_at`) where `he.validated_by_user_id IS DISTINCT FROM wi.validated_by_user_id`. Clear those polluted `validated_*` values before computing repaired attribution (catching all `7` cases in `db_testing_x`, including the `4` `PUBLISHED` rows that falsely passed `WorkflowInstance.create()`).
2. **Preserve `approved_*` on `APPROVED` and `PUBLISHED`:** Keep `wi.approved_by_user_id` and `wi.approved_at` when both are non-null. If `approved_*` is split (`approved_by_user_id IS NOT NULL` with `approved_at IS NULL` from `20261015100122`'s asymmetric `COALESCE`), backfill `approved_at` from `COALESCE(he.validated_at::timestamptz, he.published_at::timestamptz)` when available, or null both halves.
3. **Copy `he.validated_*` to `wi.validated_*`:** On `PUBLISHED` and `APPROVED`, copy `he.validated_by_user_id` and `he.validated_at::timestamptz` into `wi.validated_*` (and for `PUBLISHED`, fall back to `he.published_*` / D1 / D2 if still null).
4. **Enforce `REQUIRED_NULL` per status:**
   - `DRAFT`: null all 4 pairs (`submitted_*`, `validated_*`, `approved_*`, `published_*`).
   - `SUBMITTED` / `REVISION_REQUESTED`: null `approved_*` and `published_*`; ensure `submitted_*` is complete via D1/D2; repair/clear split `validated_*` (or keep only if both non-null and not from `entity_validation_rejection`).
   - `APPROVED`: null `published_*`; ensure any remaining `submitted_*` / `validated_*` / `approved_*` pairs are complete or nulled symmetrically.
   - `REJECTED`, non-`HE` (`DE`/`DR`), and unassigned tenantless (`he.country_accounts_id IS NULL`) rows: left untouched.

### D4 (Decision 3.4) — Repair cross-tenant `workflow_history` attribution

`20261015100122` used a global `ORDER BY u.id LIMIT 1` `fallback_user`, creating `944` cross-tenant `workflow_history` rows in `db_testing_x`. The repair migration updates `workflow_history` rows joined to `workflow_instance (entity_type = 'HE')` and `hazardous_event` where:

- `NOT EXISTS (SELECT 1 FROM public.user_country_accounts uca WHERE uca.user_id = wh.acting_user_id AND uca.country_accounts_id = he.country_accounts_id)`, AND
- `wh.acting_user_id` does not match `he.created_by_user_id`, `he.updated_by_user_id`, `he.submitted_by_user_id`, `he.validated_by_user_id`, or `he.published_by_user_id`.

Those rows are reassigned to the HE's tenant-scoped fallback user (`COALESCE(he.updated_by_user_id, he.created_by_user_id)` → tenant primary admin → D1 defensive chain). Newly inserted `workflow_instance` rows (D5) also bootstrap `workflow_history` using the tenant-scoped fallback user rather than a global user.

### D5 (Decision 4.5 + v0.3.2 Deployment Context) — Backfill missing `HE` `workflow_instance` rows while preserving existing status

- **Deployment context:** Training and production servers are currently on **v0.3.2** and have not yet applied `20261015100122` or `20261026185058`. On upgrade, Drizzle runs `20261015100122` → `20261026185058` → this repair migration back-to-back while `workflow_instance.status` and `hazardous_event."approvalStatus"` are aligned. (Syncing ongoing legacy approval writers and tenant cloning — Issue #4 — is tracked in a separate OpenSpec change.)
- **Behavior:** For any tenant-owned `hazardous_event` row (`country_accounts_id IS NOT NULL`) lacking a `workflow_instance` (`entity_type = 'HE'`), insert a `workflow_instance` row mapping `hazardous_event."approvalStatus"` (`draft` → `DRAFT`, `waiting-for-validation` → `SUBMITTED`, `needs-revision` → `REVISION_REQUESTED`, `validated` → `APPROVED`, `published` → `PUBLISHED`, else `DRAFT`), populated with valid attribution pairs per D1–D3, and insert missing initial `workflow_history` rows using the tenant-scoped fallback user. Existing `workflow_instance.status` is never overwritten when a row already exists. All joins to `hazardous_event` are strictly scoped to `entity_type = 'HE'` and `he.country_accounts_id IS NOT NULL`.

### D6 (Decision 4.6) — Read-only sysadmin shell report instead of database `CHECK` constraints

Instead of adding database `CHECK` constraints on `workflow_instance`—which would fail ~10 existing PGlite integration tests (`tests/integration/db/testSchema/workflowInstanceTable.ts` re-exports `workflowInstanceTable.ts`, and tests such as `DrizzleWorkflowRepository.test.ts` deliberately insert broken rows to test `WorkflowInstanceCorruptedError`)—provide a read-only CLI script (`scripts/check-workflow-integrity.ts`, executable wrapper `scripts/check-workflow-integrity.sh`, and `yarn check:workflow-integrity`):

- Imports `WorkflowInstance.create()` directly so domain invariants cannot drift from runtime validation.
- Wraps all SQL queries inside `BEGIN TRANSACTION READ ONLY` ... `ROLLBACK`.
- Loads `.env` with `dotenv.config({ quiet: true })` (never `~/utils/env`, avoiding P0-12 secret logging and stdout pollution for `--json`).
- Exits `0` (clean), `2` (issues found), or `1` (CLI usage/DB error).

### D7 — Backfill `hazardous_event_spatial_observation.observation_time` from `hazardous_event.created_at` and restore `NOT NULL`

`20261015100018_migrate_hazardous_event_spatial.sql` altered `hazardous_event_spatial_observation.observation_time` to drop `NOT NULL` and inserted `NULL` for migrated legacy observations. That breaks `toSpatialObservationDto()` (`SpatialObservationDto.ts:37`, calling `record.observationTime.toISOString()`), triggers Postgres `ORDER BY observation_time DESC` (`NULLS FIRST`) ordering bugs where a `NULL` observation ranks newer than timestamped ones, and converts `null` to `1970-01-01` in export parsing (`new Date(decoded.observationTime)`).

Migration `20261210164500_backfill_spatial_observation_time.sql` (`idx: 70`):

1. Backfills `observation_time` for all rows where `observation_time IS NULL` using `COALESCE((he.created_at AT TIME ZONE 'UTC'), obs.created_at)`.
2. Avoids violating `UNIQUE (hazardous_event_id, observation_time)` (`hazardous_event_spatial_observation_event_id_time_unique`) if another observation for the same event already exists at `base_time` (or if multiple `NULL` rows exist per event) by nudging colliding timestamps earlier by `1 millisecond` (`base_time - (dup_offset * INTERVAL '1 millisecond')`, or `LEAST(base_time, MIN(existing.observation_time)) - ((dup_offset + 1) * INTERVAL '1 millisecond')` when `base_time` is already occupied or preceded).
3. Leaves `obs.note` untouched (`NULL` for legacy-migrated rows, preserving any existing non-null `note`) rather than writing hardcoded English text into user-visible data.
4. Restores `ALTER TABLE public.hazardous_event_spatial_observation ALTER COLUMN observation_time SET NOT NULL;` so live PostgreSQL matches `hazardousEventSpatialObservationTable.ts`.

### D8 — Omit Observation time and Note from `HazardousEventDetailPage` Location Card

Legacy `HazardousEventView` renders only spatial divisions and the map inside the Location section, never an observation timestamp or note. `HazardousEventDetailPage.tsx` drops the two inline `<Field>` rows (`detail.spatial_observation.observation_time` and `detail.spatial_observation.note`) along with the now-unused `Field` helper, keeping the `<div className="space-y-5">` container so the map (`HazardousEventLocationMap`) and optional division list (`HazardousEventDivisionNames`) retain even vertical spacing.

## TypeScript Types & Interfaces Added / Changed

In `scripts/check-workflow-integrity.ts`:

- Types/Interfaces: `OutputFormat`, `CliOptions`, `CliUsageError`, `WorkflowRowEvaluation`, `InvariantSummaryRow`, `BrokenRuleSummaryRow`, `BrokenRowSample`, `RejectionInValidatedStatusRow`, `MissingWorkflowByStatusRow`, `StatusMatrixRow`, `DriftedRowSample`, `CrossTenantHistoryActorRow`, `TenantPrimaryAdminIssueRow`, `BrokenUserlessByStatusRow`, `WorkflowIntegrityReport`
- Exported functions/constants: `CLI_USAGE`, `parseArgs`, `resolveDatabaseUrl`, `mapLegacyApprovalStatus`, `evaluateWorkflowInstanceRow`, `hasIntegrityIssues`, `formatReportText`, `formatReportMarkdown`, `main`

## Test Infrastructure

- **Migration SQL tests (PGlite, `yarn test:run2`):** `tests/integration/db/migrations/repairWorkflowInstanceData.test.ts` uses `tests/integration/db/setup.ts` (`dr`) to seed multi-tenant `user`, `country_accounts`, `user_country_accounts`, `hazardous_event`, `entity_validation_rejection`, `workflow_instance`, and `workflow_history` rows covering every broken pattern, executes the migration SQL file directly (splitting on `--> statement-breakpoint`), verifies every `HE` `workflow_instance` row hydrates cleanly via `DrizzleWorkflowRepository.findByEntity()` / `WorkflowInstance.create()`, verifies `REJECTED` and `DE`/`DR` isolation, verifies the zero-user tenant guard throws, and proves idempotency across repeated execution. `tests/integration/db/migrations/backfillSpatialObservationTime.test.ts` drops `NOT NULL` in test setup to simulate post-`20261015100018` state, seeds `NULL` and non-null `observation_time` rows (including collision and note-preservation cases), executes `20261210164500_backfill_spatial_observation_time.sql`, verifies `toSpatialObservationDto()`, `DrizzleHazardousEventRepository.findCurrentSpatialObservation()`, `NOT NULL` restoration, and idempotency.
- **CLI report tests (Vitest node, `yarn test:run2`):** `tests/unit/scripts/checkWorkflowIntegrity.test.ts` tests `parseArgs`, `resolveDatabaseUrl`, `evaluateWorkflowInstanceRow`, `mapLegacyApprovalStatus`, `hasIntegrityIssues`, `formatReportText`, and `formatReportMarkdown`.
- **Live PostgreSQL check:** Run `./scripts/check-workflow-integrity.sh --database db_testing_x` (and against a test DB after `yarn dbsync`) to verify exit code `2` before repair and exit code `0` after repair.
