# Proposal: Hazardous Event Legacy Attachments Data Migration and Audit Report

## Why

The Clean Architecture refactor introduced the normalized `hazardous_event_attachment` table (`20260907160000_add_hazardous_event_attachment_table.sql`, reshaped in `20261105142400_reshape_hazardous_event_attachment_for_widget_shape.sql`) and wired `/he-preview`, `/api/v2/hazardous-events`, and CA CSV import/export to read and write it exclusively. However, the Phase M backfill migration from the legacy `hazardous_event.attachments` JSONB column into `hazardous_event_attachment` was never written.

This is a **v0.3.2 -> v0.3.3 upgrade blocker**:

1. `app/domains/hazardous-events/application/csv/exportRowCells.ts` gates the `legacyAttachments` export fallback on `hasHazard` (`specificHazardId !== null`), not on whether `hazardous_event_attachment` has rows. Because `20261015095931` backfills `specific_hazard_id` on legacy events, upgraded environments without an attachment backfill show zero attachments in `/he-preview`, `/api/v2/hazardous-events`, and CA CSV export (`"[]"`).
2. The legacy `disaster_event_attachment` migration (`20260623065836`) cannot be reused verbatim: `hazardous_event_attachment_type_check` enforces strict `File` vs `Link` column mutual exclusivity, `HazardousEvent.validateAttachments()` rejects empty strings (`fileKey`, `fileName`, `fileType`) on rehydration, CA storage/viewer/widget helpers expect bare-basename `file_key` values (not `/uploads/...` or `/temp/` paths), and legacy JSONB payloads can hold Links with unsafe/missing URLs, malformed `tag` values, missing `file_size`, or non-array string values (`jsonb_typeof(attachments) = 'string'`).

## Deployment Context

- Training and production databases are currently on **v0.3.2**, where `hazardous_event_attachment` is empty and legacy attachments live in `hazardous_event.attachments` JSONB. During the v0.3.2 -> v0.3.3 upgrade, `yarn dbsync` will apply `20261105142400` and `20261210*` followed sequentially by this new migration.
- Staging/test databases (such as `db_testing_x` or `db_training_x`) may already contain events edited via `/he-preview` or `/api/v2` with rows in `hazardous_event_attachment`, so the migration must skip events that already own `hazardous_event_attachment` rows to avoid resurrecting edited or deleted attachments.

## What Changes

- **Add a new idempotent Drizzle SQL backfill migration** (`app/drizzle/migrations/20261211162000_migrate_hazardous_event_attachments.sql`, registered as `idx: 71`, `breakpoints: true` in `app/drizzle/migrations/meta/_journal.json`) that migrates tenant-owned `hazardous_event.attachments` JSONB entries into `public.hazardous_event_attachment`:
  - Extracts `File` items into bare-basename `file_key`, display `file_name` (stripping optional `{uuid}__` prefix), valid MIME `file_type` (with extension-based and `'application/octet-stream'` fallbacks), non-negative integer `file_size` (`0` when absent), and `url = NULL`.
  - Normalizes `Link` items, enforcing `http://`/`https://` allow-list rules (normalizing clean schemeless hostnames with `https://`, skipping empty or unsafe schemes like `javascript:`/`data:`/`file:`/`ftp:`).
  - Normalizes shared fields (`title` defaulting to `''`, `tag` normalized to `{ id, name }` string-pair arrays or `NULL`, fresh `gen_random_uuid()` IDs, UTC `created_at`/`updated_at` from `hazardous_event`) and deduplicates repeated `file_key` values per event.
  - Migrates only JSON arrays (`jsonb_typeof(attachments) = 'array'`); skips string-typed `hazardous_event.attachments` (`jsonb_typeof(attachments) = 'string'`) and sets them to `NULL` on `hazardous_event` (for tenant-owned rows).
  - Skips events that already have `hazardous_event_attachment` rows, skips tenantless events (`country_accounts_id IS NULL`), and rejects staged `/temp/`, path-traversal (`..`), NUL-byte, reserved device name, cross-tenant `tenant-<otherId>`, and non-object array entries without aborting the upgrade.
- **Provide a read-only sysadmin audit CLI** (`scripts/check-he-attachments-migration.ts`, executable `scripts/check-he-attachments-migration.sh`, and `"check:he-attachments-migration"` in `package.json`) that classifies legacy `hazardous_event.attachments` items pre-flight and validates persisted `hazardous_event_attachment` rows post-migration inside `BEGIN TRANSACTION READ ONLY` ... `ROLLBACK`.
- **Add PGlite integration tests and CLI unit tests** (`tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts` and `tests/unit/scripts/checkHeAttachmentsMigration.test.ts`) verifying all SQL backfill cases, domain rehydration (`DrizzleHazardousEventRepository.findById()` / `HazardousEvent.create()`), `mapAttachmentsToWidgetShape()`, `attachmentLink()`, `exportRowCells()`, idempotency, and CLI output/exit codes.

## Non-Goals

- Dropping or clearing `hazardous_event.attachments` JSONB for migrated array rows (kept intact for legacy route coexistence until legacy retirement; only invalid string-typed values where `jsonb_typeof(attachments) = 'string'` are normalized to `NULL`).
- Updating legacy routes (`app/routes/$lang+/hazardous-event+/edit.$id.tsx`, `app/backend.server/models/event.ts`) or tenant cloning to dual-write to `hazardous_event_attachment` (tracked separately alongside Issue #4).
- Moving, deleting, or running `fs.stat()` against physical disk files during `yarn dbsync` (`file_size` uses `0` when absent in JSONB; `HazardousEventAttachmentsCard` omits size badges when `0` and `DownloadHazardousEventAttachmentUseCase` streams live `fs.stat` size).
- Any UI or route changes (`ui-classification: non-visual`).

## Capabilities

### New Capabilities

- `hazardous-event-attachments-migration`: Idempotent Drizzle SQL backfill migrating legacy `hazardous_event.attachments` JSONB entries into normalized `hazardous_event_attachment` rows with strict File/Link normalization, safety filtering, and domain rehydration parity.
- `hazardous-event-attachments-audit-report`: Read-only shell CLI diagnostic report for system administrators auditing unmigrated `hazardous_event.attachments` JSONB classifications and persisted `hazardous_event_attachment` domain invariants.

### Modified Capabilities

- None (`hazardous-event-attachment-schema` explicitly leaves the legacy JSONB column out of scope; table schema and constraints are unchanged).

## Impact

- **UI classification:** `non-visual` (`feature-prototype.status: not-required`).
- **DB migration required:** Yes — data-only Drizzle SQL migration (`idx: 71`, `breakpoints: true`) and `app/drizzle/migrations/meta/_journal.json` entry. No table or column schema changes (`tests/integration/db/testSchema/` requires no updates).
- **Security & multi-tenancy:** **Security & multi-tenancy sensitive.** Rejects cross-tenant `tenant-<otherId>` file path segments, path traversal (`..`), NUL bytes, Windows reserved device names, unpromoted `/temp/` staged paths, and non-`http(s)` Link URLs (`javascript:`, `data:`, `file:`, `ftp:`). Scopes migration strictly to `country_accounts_id IS NOT NULL`. The audit CLI runs exclusively inside `BEGIN TRANSACTION READ ONLY` and avoids importing `~/utils/env` (known bug P0-12 secret logging).
- **Test approach:**
  - PGlite (`yarn test:run2`) for migration SQL integration tests (`tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts`).
  - Vitest Node unit tests (`yarn test:run2`) for the audit CLI (`tests/unit/scripts/checkHeAttachmentsMigration.test.ts`).
  - Optional live PostgreSQL read-only pre-flight and post-migration verification via `./scripts/check-he-attachments-migration.sh --database <name>`.

## Files Expected to Change

- `app/drizzle/migrations/20261211162000_migrate_hazardous_event_attachments.sql` — New idempotent SQL backfill migration from `hazardous_event.attachments` to `hazardous_event_attachment`.
- `app/drizzle/migrations/meta/_journal.json` — Register the new migration at `idx: 71` with `"breakpoints": true`.
- `tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts` — PGlite integration tests covering File/Link normalization, safety/tenant filters, domain/CSV/widget rehydration, and idempotency.
- `scripts/check-he-attachments-migration.ts` — Read-only sysadmin pre-flight and post-migration attachment audit CLI.
- `scripts/check-he-attachments-migration.sh` — Executable POSIX bash wrapper invoking the TypeScript audit CLI.
- `package.json` — Register `"check:he-attachments-migration": "tsx scripts/check-he-attachments-migration.ts"`.
- `tests/unit/scripts/checkHeAttachmentsMigration.test.ts` — Unit tests for CLI parsing, URL resolution, legacy JSONB classification, persisted row evaluation, and report formatting.
