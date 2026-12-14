# Hazardous Event Attachments Audit Report Specification

## Purpose

Defines the read-only system administrator CLI report (`scripts/check-he-attachments-migration.ts` and `scripts/check-he-attachments-migration.sh`) for auditing pre-migration `hazardous_event.attachments` payloads and post-migration `hazardous_event_attachment` domain invariants.

## Requirements

### Requirement: Read-only execution and sysadmin CLI contract

`scripts/check-he-attachments-migration.ts` (invoked via `yarn check:he-attachments-migration` or `./scripts/check-he-attachments-migration.sh`) MUST execute strictly inside a read-only database transaction and return deterministic exit codes.

#### Scenario: Read-only transaction and quiet env loading

- **WHEN** `main()` connects to PostgreSQL
- **THEN** it SHALL load `.env` silently without importing `~/utils/env` or printing secrets to stdout
- **AND** SHALL wrap all queries in `BEGIN TRANSACTION READ ONLY` followed by `ROLLBACK` in a `finally` block
- **AND** SHALL never expose database credentials in stdout, stderr, or report files.

#### Scenario: CLI options and deterministic exit codes

- **WHEN** invoked with `--database-url <url>`, `--database <name>`, `--format <text|markdown|json>`, `--json`, `--out <path>`, `--limit <n>`, or `-h`/`--help`
- **THEN** `resolveDatabaseUrl()` SHALL override only the database name segment for `--database <name>` while preserving host, port, credentials, and query parameters
- **AND** `main()` SHALL exit `0` when zero pending migrations and zero persisted row issues exist (`hasAuditIssues(report) === false`), exit `2` when unmigrated events or invariant issues are found, and exit `1` on CLI usage or database errors.

### Requirement: Pre-flight legacy JSONB classification and persisted row invariant audit

The audit report MUST classify every legacy `hazardous_event.attachments` item using the migration's normalization rules and validate all persisted `hazardous_event_attachment` rows against domain invariants.

#### Scenario: Pre-flight legacy attachment summary and skipped-item visibility

- **WHEN** auditing `hazardous_event` rows that have non-empty `attachments` and zero `hazardous_event_attachment` rows (or tenantless `country_accounts_id IS NULL` rows)
- **THEN** `classifyLegacyAttachmentItem()` SHALL categorize each item as valid `File`, valid `Link`, staged `/temp/`, cross-tenant path, unsafe/traversal path, invalid URL scheme, or malformed item, and the report SHALL separately count string-typed `hazardous_event.attachments` (`jsonb_typeof = 'string'`) that will be skipped and set to `NULL`
- **AND** the report SHALL summarize counts and up to `--limit` sample `hazardous_event.id` values per category.

#### Scenario: Cloned-account `<pathEventId> !== hazardous_event.id` path mismatch warning

- **WHEN** a legacy `File` attachment path contains a `hazardous-event/<pathEventId>/` segment where `<pathEventId>` differs from the owning `hazardous_event.id` (for example, records created by `CountryAccountService.clone()` prior to CA attachment cloning)
- **THEN** the audit report SHALL emit a non-blocking warning listing the mismatch count and up to `--limit` sample entries (`eventId`, `pathEventId`, `fileKey`) so administrators can identify disk files stored under `<pathEventId>/` that would 404 under `<eventId>/`
- **AND** this warning SHALL NOT cause `hasAuditIssues()` to fail exit code `0` once migration and persisted-row checks are clean.

#### Scenario: Post-migration persisted row invariant evaluation

- **WHEN** evaluating persisted `hazardous_event_attachment` rows via `evaluatePersistedAttachmentRow()`
- **THEN** the audit SHALL verify `HazardousEvent.create()` attachment invariants (`type`, non-empty `fileKey`/`fileName`/`fileType`, finite non-negative `fileSize`, `url` exclusivity), `isAllowedAttachmentUrl()` for `Link` rows, `isAllowedAttachmentTag()` for `tag`, and bare-basename `fileKey` parity (no `/` or `\`)
- **AND** SHALL report any invalid rows grouped by rule with sample attachment and event IDs.
