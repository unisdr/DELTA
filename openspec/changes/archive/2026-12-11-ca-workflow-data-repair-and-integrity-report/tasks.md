# Tasks

## 1. TDD Red Phase — Failing PGlite Migration Tests

- [x] 1.1 Create `tests/integration/db/migrations/repairWorkflowInstanceData.test.ts` (importing `../setup`) seeding multi-tenant fixtures (`user`, `country_accounts`, `user_country_accounts`, `hazardous_event`, `entity_validation_rejection`, `workflow_instance`, `workflow_history`) covering:
  - `PUBLISHED` missing `validated_*` and `published_*` (both with `he.updated_by_user_id`/`created_by_user_id` and userless rows falling back to tenant primary admin, plus defensive `role = 'admin'` and earliest-user tenant fallbacks),
  - `PUBLISHED` and `DRAFT` and `REVISION_REQUESTED` with `validated_*` polluted by `entity_validation_rejection` rows,
  - `PUBLISHED` and `APPROVED` copying `he.validated_*` to `wi.validated_*` while preserving existing valid `wi.approved_*` and fixing split `approved_*` pairs,
  - `DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, and `APPROVED` violating `REQUIRED_NULL` or having split `(by_user_id, at)` pairs,
  - `hazardous_event` rows missing `workflow_instance` (backfilled from `approvalStatus` with initial `workflow_history`), while preserving existing `workflow_instance.status`,
  - `REJECTED` and non-`HE` (`DE`, `DR`) rows remaining untouched,
  - `workflow_history` rows with cross-tenant `acting_user_id` reassigned to the HE's tenant fallback user while same-tenant history rows remain unchanged,
  - fail-loud exception when a tenant needing fallback has zero users,
  - idempotency (executing the migration SQL twice produces identical rows and all `HE` `workflow_instance` rows pass `DrizzleWorkflowRepository.findByEntity()` / `WorkflowInstance.create()`).
- [x] 1.2 Run `yarn vitest run tests/integration/db/migrations/repairWorkflowInstanceData.test.ts` and confirm the tests fail because the migration file does not exist yet.

## 2. Green Phase — Repair Migration Implementation

- [x] 2.1 Author the new idempotent Drizzle SQL migration `app/drizzle/migrations/<timestamp>_repair_workflow_instance_and_history.sql` (with `--> statement-breakpoint` between SQL statements; never editing `20261015100122` or `20261026185058` in place) implementing Decisions D1–D5 (3.1, 3.2, 3.3, 3.4, and 4.5).
- [x] 2.2 Register the migration in `app/drizzle/migrations/meta/_journal.json` as `idx: 69` with `"breakpoints": true`.
- [x] 2.3 Run `yarn vitest run tests/integration/db/migrations/repairWorkflowInstanceData.test.ts` and confirm all migration tests pass.

## 3. Sysadmin Workflow Integrity Report CLI (Decision 4.6)

- [x] 3.1 Verify `scripts/check-workflow-integrity.ts`, executable `scripts/check-workflow-integrity.sh`, and `"check:workflow-integrity"` in `package.json` match the `workflow-integrity-report` spec (read-only transaction, `dotenv.config({ quiet: true })`, `WorkflowInstance.create()`, 6 report sections, exit codes `0`/`1`/`2`).
- [x] 3.2 Run `yarn vitest run tests/unit/scripts/checkWorkflowIntegrity.test.ts` and confirm all unit tests pass.

## 4. Database Sync & End-to-End Verification

- [x] 4.1 Run `./scripts/check-workflow-integrity.sh --database db_training_x` (read-only pre-flight check) and confirm exit code `2` with expected counts.
- [x] 4.2 Apply the migration to a test/local database using `yarn dbsync` (never `drizzle-kit push`), then re-run `./scripts/check-workflow-integrity.sh` (and `--json` / `--format markdown`) and confirm zero broken tenant-owned `workflow_instance` rows, zero misplaced rejection rows, zero missing `HE` instances, zero cross-tenant `workflow_history` rows, and explicit reporting of any unassigned tenantless (`country_accounts_id IS NULL`) rows.

## 5. Quality Gates & Regression

- [x] 5.1 Quality gate 1 of 10: Run `yarn vitest run tests/integration/db/migrations/repairWorkflowInstanceData.test.ts tests/unit/scripts/checkWorkflowIntegrity.test.ts` — confirm all tests pass after any refactor.
- [x] 5.2 Quality gate 2 of 10: Run `yarn tsc` — confirm zero TypeScript errors.
- [x] 5.3 Quality gate 3 of 10: Run `npx prettier --check scripts/check-workflow-integrity.ts tests/unit/scripts/checkWorkflowIntegrity.test.ts tests/integration/db/migrations/repairWorkflowInstanceData.test.ts package.json app/drizzle/migrations/meta/_journal.json` — confirm Prettier clean (fix with `npx prettier --write <files>` if needed; never run bulk `yarn format`).
- [x] 5.4 Quality gate 4 of 10: Anti-pattern review — verify against `.github/skills/anti-pattern-check/SKILL.md`.
- [x] 5.5 Quality gate 5 of 10: SOLID review — invoke `solid-reviewer` agent on changed TypeScript files.
- [x] 5.6 Quality gate 6 of 10: Documentation review — fresh subagent full-diff sweep confirming comments explain WHY not WHAT.
- [x] 5.7 Quality gate 7 of 10: Project conventions review — verify against `.github/copilot-instructions.md` (`--> statement-breakpoint`, `yarn dbsync`, `tests/integration/db/testSchema/` impact check, P0-12 `env.ts` avoided).
- [x] 5.8 Quality gate 8 of 10: Code review — run `.github/skills/code-review/SKILL.md` in full via a fresh subagent.
- [x] 5.9 Quality gate 9 of 10: Design system, accessibility & prototype parity review — `ui-classification: legacy-exempt`; run `yarn check:design-system --verify-spec --change ca-workflow-data-repair-and-integrity-report` and `yarn check:design-system --change ca-workflow-data-repair-and-integrity-report`.
- [x] 5.10 Quality gate 10 of 10: Independent second-opinion review (Claude Code only — skip if running in another tool).
- [x] 5.11 Regression check: Run `yarn test:run2` (full PGlite suite) and confirm no new failures (pre-existing failures, if any, verified as pre-existing).

## 6. Spatial Observation `observation_time` Backfill, `NOT NULL` Restoration & Detail View Cleanup (D7, D8)

- [x] 6.1 Create failing PGlite migration test `tests/integration/db/migrations/backfillSpatialObservationTime.test.ts` covering `NULL` `observation_time` backfill from `he.created_at` (UTC), keeping `NULL` `note` as `NULL` while preserving non-null `note`, unique timestamp collision avoidance, existing non-null preservation, `NOT NULL` enforcement, `toSpatialObservationDto()` hydration, and idempotency.
- [x] 6.2 Create `app/drizzle/migrations/20261210164500_backfill_spatial_observation_time.sql` and register `idx: 70` in `app/drizzle/migrations/meta/_journal.json`, then verify `backfillSpatialObservationTime.test.ts` passes.
- [x] 6.3 Remove `Observation time` and `Observation Note` fields from `HazardousEventDetailPage.tsx` Location Card and update `HazardousEventDetailPage.test.tsx` and `tests/e2e/hazardous-events/he-preview-csv.spec.ts`.
- [x] 6.4 Apply via `yarn dbsync` on `db_training_x`, verify `observation_time IS NULL` count is `0` and column `is_nullable = 'NO'`, and verify `http://localhost:3000/en/he-preview/83e20c43-05d0-4c2c-b761-5c4c7225cc0d` loads cleanly without 500 error or Observation time/Note rows.
- [x] 6.5 Re-run targeted migration/CLI/detail-page tests, `yarn tsc`, `yarn check:design-system`, and scoped Prettier check on all touched files.

## 7. Archive

- [x] 7.1 Archive the OpenSpec change (`openspec archive ca-workflow-data-repair-and-integrity-report` / `/opsx:archive`) on the implementation branch before raising the PR targeting `dev`.
