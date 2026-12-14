# Hazardous Event Attachments Migration Specification

## Purpose

Defines the idempotent Drizzle SQL backfill migration that transfers legacy `hazardous_event.attachments` JSONB entries into normalized `hazardous_event_attachment` rows while enforcing domain invariants, multi-tenancy path safety, and non-destructive coexistence.

## Requirements

### Requirement: Backfill valid legacy File attachments into `hazardous_event_attachment`

The backfill migration MUST transform each valid File entry in `hazardous_event.attachments` into a `hazardous_event_attachment` row with `type = 'File'` and `url = NULL` that satisfies `hazardous_event_attachment_type_check` and `HazardousEvent.create()` invariants.

#### Scenario: Standard legacy File path extracts bare `file_key`, `file_name`, `file_type`, and `file_size`

- **GIVEN** a tenant-owned `hazardous_event` row with no `hazardous_event_attachment` rows and a legacy JSONB File item whose `file.name` is `/uploads/tenant-<tenantId>/hazardous-event/<eventId>/report.pdf`
- **WHEN** the migration SQL executes
- **THEN** it SHALL insert a `type = 'File'` row with `file_key = 'report.pdf'`, `file_name = 'report.pdf'`, `file_type` populated from `content_type` (or extension MIME fallback / `'application/octet-stream'`), non-negative integer `file_size` (`0` when absent), and `url = NULL`
- **AND** when the basename carries a `{uuid}__` prefix, `file_key` SHALL preserve the full stored basename while `file_name` strips the `{uuid}__` display prefix.

#### Scenario: Missing `file_option` File items in JSON arrays are inferred

- **GIVEN** a tenant-owned `hazardous_event` row whose `attachments` is a JSON array containing an object omitting `file_option` with a non-empty `file` object (or string)
- **WHEN** the migration SQL executes
- **THEN** it SHALL infer `type = 'File'` when a valid `file` reference is present and no Link-only structure applies.

#### Scenario: Duplicate `file_key` values within the same event are deduplicated

- **GIVEN** a single `hazardous_event.attachments` array containing two File items that resolve to the same bare `file_key`
- **WHEN** the migration SQL executes
- **THEN** it SHALL insert only the first occurrence in array order and skip subsequent duplicates for that event.

### Requirement: Backfill valid legacy Link attachments into `hazardous_event_attachment`

The backfill migration SHALL migrate valid Link entries from `hazardous_event.attachments` into `hazardous_event_attachment` rows with `type = 'Link'` and all file columns set to `NULL`, enforcing `isAllowedAttachmentUrl()` (`http://` or `https://`).

#### Scenario: Valid `http://` or `https://` Link item migrates with null file fields

- **GIVEN** a tenant-owned `hazardous_event` row containing a Link item with `url = 'https://example.org/report'`
- **WHEN** the migration SQL executes
- **THEN** it SHALL insert a `type = 'Link'` row with `url = 'https://example.org/report'` and `file_key`, `file_name`, `file_type`, and `file_size` all `NULL`.

#### Scenario: Clean schemeless hostname Link is normalized to `https://`

- **GIVEN** a Link item whose trimmed `url` has no scheme (such as `'www.example.org/doc'`) and matches a valid hostname pattern without whitespace or control characters
- **WHEN** the migration SQL executes
- **THEN** it SHALL normalize `url` to `'https://www.example.org/doc'` before inserting the `type = 'Link'` row.

#### Scenario: Empty URL or non-`http(s)` Link scheme is skipped

- **GIVEN** a Link item whose `url` is empty, whitespace-only, or uses an unallowed scheme (`javascript:`, `data:`, `file:`, `ftp:`)
- **WHEN** the migration SQL executes
- **THEN** it SHALL skip that Link item without failing the migration or inserting a row violating `isAllowedAttachmentUrl()`.

### Requirement: Normalize shared attachment metadata and preserve domain rehydration parity

Every migrated `hazardous_event_attachment` row MUST normalize `id`, `title`, `tag`, and timestamps so downstream readers (`DrizzleHazardousEventRepository.findById()`, `mapAttachmentsToWidgetShape()`, `attachmentLink()`, and `exportRowCells()`) succeed without errors.

#### Scenario: Shared metadata normalization and downstream contract compatibility

- **GIVEN** a legacy item missing `title` or carrying a numeric/stringified `tag` array
- **WHEN** the migration SQL executes
- **THEN** it SHALL assign a fresh `gen_random_uuid()`, normalize missing/non-string `title` to `''`, normalize `tag` to an array of `{ id, name }` string pairs or `NULL`, and set `created_at` and `updated_at` in UTC from `hazardous_event`
- **AND** loading the event via `DrizzleHazardousEventRepository.findById()`, `HazardousEvent.create()`, `mapAttachmentsToWidgetShape()`, `attachmentLink()`, and `exportRowCells()` SHALL succeed without throwing.

### Requirement: Reject unsafe, staged, cross-tenant, string-typed, and malformed legacy attachment entries

The backfill migration MUST discard staged `/temp/` paths, path-traversal sequences, reserved device filenames, cross-tenant `tenant-<otherId>` references, non-object array entries, and string-typed `hazardous_event.attachments` values (setting those string-typed values to `NULL`) without aborting the migration.

#### Scenario: Staged `/temp/`, path-traversal, reserved device, and NUL paths are skipped

- **GIVEN** a legacy File item whose path includes a `temp` segment, `..`, `.`, a NUL byte, an empty basename, or a Windows reserved device name (`CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9`, `LPT1`–`LPT9`)
- **WHEN** the migration SQL executes
- **THEN** it SHALL skip that File item and insert no row for it.

#### Scenario: String-typed `hazardous_event.attachments` values are skipped and set to `NULL`

- **GIVEN** a tenant-owned `hazardous_event` row where `jsonb_typeof(attachments) = 'string'` (whether empty string, malformed text, or stringified JSON)
- **WHEN** the migration SQL executes
- **THEN** it SHALL insert zero rows into `hazardous_event_attachment` for that event
- **AND** SHALL update `hazardous_event.attachments` to `NULL` for that row.

#### Scenario: Cross-tenant file paths and non-object array elements are safely rejected

- **GIVEN** a legacy File item referencing `tenant-<otherTenantId>` differing from `hazardous_event.country_accounts_id`, or a `hazardous_event.attachments` array containing non-object elements
- **WHEN** the migration SQL executes
- **THEN** it SHALL skip the cross-tenant or non-object entry without failing the migration transaction.

### Requirement: Enforce event-level idempotency, tenant scoping, and legacy JSONB retention

The backfill migration MUST run safely multiple times, protect existing normalized `hazardous_event_attachment` rows, skip tenantless events, and leave valid array-typed `hazardous_event.attachments` values untouched.

#### Scenario: Events with existing CA attachment rows and repeated runs are idempotent

- **GIVEN** a `hazardous_event` that already has one or more `hazardous_event_attachment` rows, plus an unmigrated tenant-owned `hazardous_event`
- **WHEN** the migration SQL runs once and then runs a second time
- **THEN** the already-populated event's `hazardous_event_attachment` rows SHALL remain untouched on every run
- **AND** the second execution SHALL insert zero additional rows and produce identical table state.

#### Scenario: Tenantless events are skipped and array-typed `hazardous_event.attachments` JSONB is preserved

- **GIVEN** an event with `country_accounts_id IS NULL` and an event with `country_accounts_id IS NOT NULL` both having array-typed `hazardous_event.attachments`
- **WHEN** the migration SQL executes
- **THEN** the tenantless event SHALL produce zero rows in `hazardous_event_attachment` and retain its `attachments` value untouched
- **AND** array-typed `hazardous_event.attachments` SHALL remain unmodified on all rows.
