# workflow-integrity-report Specification

## Purpose

Defines the read-only system administrator CLI report (`scripts/check-workflow-integrity.ts` and `scripts/check-workflow-integrity.sh`) that audits `workflow_instance` domain invariants, semantic rejection corruption, legacy status consistency, cross-tenant `workflow_history` attribution, and tenant primary-admin readiness.

## Requirements

### Requirement: Read-only execution and sysadmin CLI contract

`scripts/check-workflow-integrity.ts` (invoked directly via `yarn check:workflow-integrity` or `./scripts/check-workflow-integrity.sh`) MUST execute strictly read-only queries and return deterministic exit codes for automation and manual checks.

#### Scenario: Read-only transaction and quiet env loading

- **WHEN** `main()` connects to PostgreSQL
- **THEN** it SHALL load `.env` silently without logging environment variables or secrets to stdout (avoiding `~/utils/env`)
- **AND** SHALL run all diagnostic queries inside `BEGIN TRANSACTION READ ONLY` followed by `ROLLBACK` in a `finally` block
- **AND** SHALL never print database credentials in stdout, stderr, or report output.

#### Scenario: CLI flags and database override (`parseArgs`, `resolveDatabaseUrl`)

- **WHEN** invoked with `--database-url <url>`, `--database <name>`, `--format <text|markdown|json>`, `--json`, `--out <path>`, `--limit <n>`, or `-h`/`--help`
- **THEN** `--database <name>` SHALL override only the database path segment of `DATABASE_URL` while preserving host, port, credentials, and query parameters
- **AND** `--out <path>` SHALL create parent directories as needed and write the formatted report to `<path>`
- **AND** `--limit <n>` SHALL cap sample entity IDs per category to `n` (`0` means unlimited; default `20`).

#### Scenario: Deterministic exit codes

- **WHEN** the database has zero workflow integrity issues (`hasIntegrityIssues(report) === false`)
- **THEN** the CLI SHALL exit with code `0`
- **WHEN** any integrity issue is detected (`hasIntegrityIssues(report) === true`)
- **THEN** the CLI SHALL write the full report and exit with code `2`
- **WHEN** CLI arguments are invalid, `DATABASE_URL` is missing, or the database query fails
- **THEN** the CLI SHALL print an error message to stderr and exit with code `1`.

### Requirement: Six-section diagnostic integrity report

The report MUST validate `workflow_instance` rows against `WorkflowInstance.create()` and surface semantic corruption, legacy consistency drift, cross-tenant history attribution, and primary-admin readiness.

#### Scenario: `WorkflowInstance.create()` invariant audit (`evaluateWorkflowInstanceRow`)

- **WHEN** auditing `workflow_instance` rows
- **THEN** each row SHALL be evaluated by calling `WorkflowInstance.create(props)`
- **AND** invalid rows SHALL be summarized by `(entity_type, status)` and by broken rule (`empty_entity_id`, `invalid_entity_type`, `invalid_status`, `null_created_at`, `null_updated_at`, `split_*_pair`, `missing_*_pair`, `unexpected_*_pair`) with up to `--limit` sample `entity_id`s
- **AND** SHALL report `tenantlessBroken` when broken `HE` rows belong to `hazardous_event` records with `country_accounts_id IS NULL`.

#### Scenario: Semantic corruption and legacy consistency reporting

- **WHEN** generating the report
- **THEN** Section 3 SHALL count `workflow_instance.validated_*` rows matching `entity_validation_rejection` (`entity_type = 'hazardous_event'`) and report how many passed `WorkflowInstance.create()` despite misplaced rejector data
- **AND** Section 4 SHALL report `hazardous_event` rows missing a `workflow_instance`, orphan `HE` `workflow_instance` rows, the `(legacy approvalStatus, workflow_instance.status)` matrix, and drifted rows with `he.updated_at` vs `wi.updated_at` comparison counts.

#### Scenario: Cross-tenant history and primary-admin pre-flight readiness

- **WHEN** generating the report
- **THEN** Section 5 SHALL count `HE` `workflow_history` rows (scoped to `he.country_accounts_id IS NOT NULL`) whose `acting_user_id` is not a member of the HE's `country_accounts_id` in `user_country_accounts`, grouped by `acting_user_id` and email
- **AND** Section 6 SHALL report tenants with `hazardous_event` rows that lack `is_primary_admin = true` or lack any user, report unassigned tenantless `hazardous_event` rows (`country_accounts_id IS NULL`) with count and sample IDs (and flag them in `hasIntegrityIssues`), and count tenant-owned broken `HE` `workflow_instance` rows with no user ID on any `hazardous_event` attribution column.
