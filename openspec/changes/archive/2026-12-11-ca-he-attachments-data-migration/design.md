# Design: Hazardous Event Legacy Attachments Data Migration and Audit Report

## Metadata

```yaml
ui-classification: non-visual
feature-prototype:
  status: not-required
  exception-reason: "Backend-only Drizzle SQL data backfill migration and read-only sysadmin audit CLI; no UI presentation or interaction changes."
```

- **DB migration:** Yes — new idempotent Drizzle SQL data migration `app/drizzle/migrations/20261211162000_migrate_hazardous_event_attachments.sql` (`idx: 71`, `"version": "7"`, `"breakpoints": true`, using `--> statement-breakpoint` between the `INSERT` and string-cleanup `UPDATE` statements) registered in `app/drizzle/migrations/meta/_journal.json`. No table, column, or constraint schema changes (`tests/integration/db/testSchema/` requires no updates; valid array values in `hazardous_event.attachments` are preserved untouched, while string-typed values are set to `NULL`). Never edit already-applied migrations.
- **Form-CSV-API `fieldsDef` impact:** None (`fieldsDef` is untouched; CA CSV export automatically emits migrated rows from `hazardous_event_attachment` once populated, resolving the `hasHazard` export gap in `exportRowCells.ts`).

## Context

See [proposal.md](proposal.md) for motivation. The technical constraints shaping the migration and audit CLI are:

- **Target schema (`app/domains/hazardous-events/infrastructure/hazardousEventAttachmentTable.ts`):** `hazardous_event_attachment` enforces `NOT NULL` on `id`, `hazardous_event_id`, `title`, `type` (`'File' | 'Link'`), `created_at`, and `updated_at`, plus `CHECK` constraint `hazardous_event_attachment_type_check`:
  - `type = 'File'` requires `file_key`, `file_name`, `file_type`, `file_size` all `NOT NULL` and `url IS NULL`.
  - `type = 'Link'` requires `url IS NOT NULL` and all four `file_*` columns `NULL`.
- **Domain invariants (`app/domains/hazardous-events/domain/HazardousEvent.ts`, `attachmentInputPolicy.ts`):**
  - `validateAttachments()` requires non-empty trimmed strings for `fileKey`, `fileName`, and `fileType`, and a finite integer `fileSize` (`0` is valid) for `'File'` rows, and string `url` for `'Link'` rows.
  - `isAllowedAttachmentUrl()` allows only `http:` and `https:` URLs.
  - `isAllowedAttachmentTag()` requires `tag` to be `null` or an array of `{ id: string, name: string }` objects.
- **Storage and viewer contracts:** `LocalDiskAttachmentStorageAdapter.server.ts`, `DiskHazardousEventAttachmentStorageService.server.ts`, `FileViewer.ts`, `mapAttachmentsToWidgetShape.ts`, `attachmentLink.ts`, and `attachmentsCsv.ts` all require `file_key` to be a **bare basename** (no `/` or `\`) inside `uploads/tenant-<tenantId>/hazardous-event/<eventId>/`.
- **Detail page & download behavior:** `HazardousEventAttachmentsCard.tsx` hides the file-size badge when `fileSize === 0` (`fileSize > 0`), and `DownloadHazardousEventAttachmentUseCase` streams the live `fs.stat` size from disk.

## Goals / Non-Goals

**Goals:**

- Backfill all valid legacy File and Link attachments from `hazardous_event.attachments` into `hazardous_event_attachment` in a single, repeatable, transactional Drizzle SQL migration.
- Guarantee every inserted row satisfies `hazardous_event_attachment_type_check`, `HazardousEvent.create()`, `mapAttachmentsToWidgetShape()`, `attachmentLink()`, and `exportRowCells()`.
- Provide a read-only CLI (`check-he-attachments-migration`) for pre-flight legacy JSONB inspection and post-migration verification.

**Non-Goals:**

- Dropping `hazardous_event.attachments`, clearing valid migrated JSON arrays, or altering `hazardous_event_attachment` DDL.
- Touching disk files or invoking `fs.stat()` during `yarn dbsync`.
- Updating legacy `hazardous_event` write routes or tenant cloning (tracked separately alongside Issue #4).

## Decisions

### D1 — Event-level idempotency and tenant scoping

Migrate only `hazardous_event` rows where:

- `he.country_accounts_id IS NOT NULL` (tenantless unreferenced rows have no tenant upload root and are skipped untouched, matching `20261210153500_repair_workflow_instance_and_history.sql`),
- `he.attachments IS NOT NULL`, AND
- `NOT EXISTS (SELECT 1 FROM public.hazardous_event_attachment a WHERE a.hazardous_event_id = he.id)`.

**Rationale & alternative considered:** On environments where `/he-preview` or `/api/v2` has already created, edited, or deleted attachments for an event, `hazardous_event_attachment` is authoritative. Merging individual items by `file_key`/`url` would resurrect attachments a user deliberately removed in `/he-preview`. Skipping events that already have any `hazardous_event_attachment` row makes the migration naturally idempotent and safe on both v0.3.2 (empty table) and staging databases.

### D2 — Array-only JSONB extraction and string-typed `attachments` cleanup

Only migrate `hazardous_event.attachments` values whose JSONB type is `'array'`:

- If `jsonb_typeof(he.attachments) = 'array'`, expand elements via `jsonb_array_elements(he.attachments) WITH ORDINALITY` so insertion order and deterministic deduplication are preserved, ignoring non-object elements (`jsonb_typeof(elem) <> 'object'`).
- If `jsonb_typeof(he.attachments) = 'string'`, **skip migrating it** into `hazardous_event_attachment` and normalize the legacy column to `NULL` on tenant-owned rows (`UPDATE public.hazardous_event SET attachments = NULL WHERE country_accounts_id IS NOT NULL AND jsonb_typeof(attachments) = 'string'`, separated by `--> statement-breakpoint`).
- Any other non-array JSONB type (`object`, `number`, `boolean`, `null`) is skipped without error.

**Rationale & alternative considered:** Unlike `20260623065836`'s attempt to parse stringified JSONB arrays via `::jsonb`, string-typed `hazardous_event.attachments` values are malformed legacy artifacts (such as `""` or unparsed strings) that should not be blindly parsed into normalized attachment rows. Skipping them and resetting `hazardous_event.attachments = NULL` leaves the legacy column clean, eliminates double-encoded string ambiguity, and keeps the migration idempotent on re-runs.

### D3 — `File` vs `Link` classification and missing `file_option` inference

Classify each object element as:

- `'Link'` when `elem ->> 'file_option' = 'Link'`, OR when `file_option` is absent/empty, `elem ? 'url'` (non-empty string), and no `file` reference is present (matching `DisasterRecordReviewStep.tsx:412-414`).
- `'File'` when `elem ->> 'file_option' = 'File'`, OR when `file_option` is absent/empty and `elem -> 'file'` holds a non-empty `name` string (or `elem ->> 'file'` is a non-empty string).
- Any item matching neither rule is skipped.

### D4 — `File` path safety, bare-basename `file_key`, MIME fallback, `file_size`, and deduplication

1. **Raw path extraction:** Read `raw_path` from `elem -> 'file' ->> 'name'` (or `elem ->> 'file'` when string, or fallback `elem ->> 'fileName'`). Check for literal escaped NUL (`\\u0000`) and normalize backslashes (`replace(raw_path, '\', '/')`).
2. **Safety & multi-tenancy rejections (skip item):**
   - Path contains any `temp` segment (staged upload that was never promoted, matching `attachmentsCsv.ts:52-54` and `parseHazardousEventFormData.server.ts:64-66`).
   - Path contains any `..` or `.` segment (path traversal).
   - Path contains `tenant-<id>` where `<id> <> he.country_accounts_id::text` (cross-tenant reference).
   - Extracted bare basename (`regexp_replace(normalized_path, '^.*/', '')`) is empty, `.`, `..`, or matches Windows reserved device pattern `^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\.|$)` (case-insensitive, matching `sanitizeBasename.ts`).
3. **`file_key` and `file_name`:**
   - `file_key` = bare basename (matching `LocalDiskAttachmentStorageAdapter`, `DiskHazardousEventAttachmentStorageService`, `mapAttachmentsToWidgetShape`, `attachmentLink`, and `FileViewer.ts`).
   - `file_name` = `NULLIF(regexp_replace(file_key, '^[0-9a-fA-F-]{36}__', ''), '')` falling back to `file_key` (strips the `{uuid}__` prefix when present, matching `LocalDiskAttachmentStorageAdapter.deriveDisplayName()`).
4. **`file_type` fallback:** Use first non-empty trimmed value from `elem -> 'file' ->> 'content_type'`, `elem -> 'file' ->> 'type'`, `elem ->> 'fileType'`; if absent/blank, map lowercase file extension using `FileViewer.ts:170-188`'s MIME map (`png`, `jpg`, `jpeg`, `gif`, `webp`, `pdf`, `doc`, `docx`, `xls`, `xlsx`, `ppt`, `pptx`, `mp3`, `wav`, `m4a`, `mp4`, `mov`); if still unknown, fall back to `'application/octet-stream'` so `HazardousEvent.validateAttachments()` never sees `''`.
5. **`file_size` fallback:** Extract non-negative integer from `elem -> 'file' ->> 'size'` or `elem ->> 'fileSize'` when numeric (`^[0-9]+$`), otherwise `0` (matching `HazardousEventAttachmentsCard.tsx`'s `fileSize > 0` check and live `fs.stat` streaming in `DownloadHazardousEventAttachmentUseCase`).
6. **Deduplication:** Partition by `(hazardous_event_id, file_key)` ordered by `ordinality ASC` and keep only the first occurrence (`ROW_NUMBER() = 1`), avoiding duplicate file rows for the same event.

### D5 — `Link` URL normalization and `http(s)` allow-list

1. Trim `COALESCE(elem ->> 'url', elem ->> 'href', '')`.
2. If empty, skip.
3. If it begins with `http://` or `https://` (case-insensitive), keep as-is (preserving original casing in the URL path/query while verifying host presence).
4. If it has no scheme (`://` absent and does not start with `<scheme>:`) and matches a clean hostname/path (`^([A-Za-z0-9-]+\.)+[A-Za-z]{2,}([:/?#][^\s]*)?$`), prepend `'https://'` (matching `DisasterRecordReviewStep.tsx:446-450`).
5. Reject any other scheme (`javascript:`, `data:`, `file:`, `ftp:`, etc.) or whitespace/control characters so every inserted row passes `isAllowedAttachmentUrl()` and `safeLinkHref()`.

### D6 — Shared metadata (`id`, `title`, `tag`, timestamps)

- **`id`:** Always mint `gen_random_uuid()` rather than trusting legacy widget item IDs (which may be non-UUIDs such as `"1"`/`"temp-1"` or duplicated across cloned records).
- **`title`:** `COALESCE(elem ->> 'title', '')` (`''` is valid per `hazardous-event-attachment-schema` and `HazardousEvent.ts`).
- **`tag`:** Normalize `elem -> 'tag'` (including unwrapping valid stringified JSON arrays via `pg_input_is_valid(..., 'jsonb')`) into a JSONB array of `{ id: text, name: text }` objects:
  - Keep object elements that have non-null `id` (coerced to text if string/number) and non-null `name` (or `label`, coerced to text); skip elements lacking both.
  - Return `NULL` when input is absent, non-array, or yields zero valid tag objects.
- **`created_at` / `updated_at`:** `COALESCE((he.created_at AT TIME ZONE 'UTC'), CURRENT_TIMESTAMP)` and `COALESCE((he.updated_at AT TIME ZONE 'UTC'), (he.created_at AT TIME ZONE 'UTC'), CURRENT_TIMESTAMP)` (converting `timestamp without time zone` on `hazardous_event` to `timestamptz` in UTC, matching `20261210164500_backfill_spatial_observation_time.sql`).

### D7 — Read-only sysadmin audit CLI (`scripts/check-he-attachments-migration.ts`)

Mirror `scripts/check-workflow-integrity.ts`:

- Load `.env` via `dotenv.config({ quiet: true })` (never import `~/utils/env`, avoiding P0-12 secret logging).
- Support `--database-url`, `--database`, `--format <text|markdown|json>`, `--json`, `--out <path>`, `--limit <n>`, `-h`/`--help`.
- Execute all queries inside `BEGIN TRANSACTION READ ONLY` ... `ROLLBACK`.
- Report:
  1. Event migration coverage (`totalEvents`, `eventsWithLegacyAttachments`, `eventsAlreadyMigrated`, `unmigratedTenantOwnedEvents`, `tenantlessEventsWithLegacyAttachments`).
  2. Legacy item classification counts + sample `hazardous_event.id`s across unmigrated tenant-owned events (`validFile`, `validLink`, `validLinkNormalizedHttps`, `duplicateFileSkipped`, `stagedTempSkipped`, `crossTenantSkipped`, `unsafePathSkipped`, `invalidUrlSkipped`, `malformedItemSkipped`, `stringAttachmentsClearedToNull`, `nonArraySkipped`).
  3. **Cloned-account path-mismatch warning (`clonedEventPathMismatches`):** Inspects legacy `File` paths containing `hazardous-event/<pathEventId>/` across tenant-owned events (both pre- and post-migration) and emits a non-blocking warning with count and up to `--limit` samples (`{ eventId, pathEventId, fileKey }`) whenever `<pathEventId> !== hazardous_event.id` (the signature of `CountryAccountService.clone()`, which copies files under `<oldEventId>/` instead of `<newEventId>/`). Reported in text/markdown/JSON output without turning a clean post-migration run (`hasAuditIssues(report) === false`) into exit code `2`.
  4. Persisted `hazardous_event_attachment` invariant audit evaluating every row with `evaluatePersistedAttachmentRow()` (checking `HazardousEvent.ts` File/Link rules, `isAllowedAttachmentUrl()`, `isAllowedAttachmentTag()`, and bare-basename `fileKey`).
- Exit `0` when `unmigratedTenantOwnedEvents === 0` and `invalidPersistedRows === 0` (unless `--strict` or reporting warnings; `hasAuditIssues(report)` returns `true` when unmigrated tenant-owned events > 0 or persisted invalid rows > 0), exit `2` when issues/pending work exist, and exit `1` on CLI usage or DB errors.

### D8 — Non-destructive coexistence & deferred legacy writer sync

Keep valid array values in `hazardous_event.attachments` untouched (only clearing `jsonb_typeof(attachments) = 'string'` rows to `NULL` per D2) and keep `DrizzleHazardousEventRepository.findExportRows()` / `exportRowCells.ts` unchanged. Once `hazardous_event_attachment` is populated, `exportRowCells.ts` exports migrated attachments cleanly for every event with `specificHazardId !== null`, and `/he-preview` + `/api/v2` read them via `DrizzleHazardousEventRepository`. Syncing legacy `/hazardous-event/edit.$id` writes or tenant cloning remains a separate change (Issue #4).

## Risks / Trade-offs

- **`file_size = 0` for legacy items lacking size metadata** -> Accepted: `HazardousEventAttachmentsCard.tsx` suppresses `(0 B)` badges via `fileSize > 0`, `HazardousEvent.create()` accepts `0`, and `DownloadHazardousEventAttachmentUseCase` streams actual `fs.stat` size on download.
- **Unmigrated `/temp/` or invalid-URL legacy items are skipped rather than inserted** -> Mitigated: `check-he-attachments-migration` reports exact counts and sample `hazardous_event.id`s before and after `yarn dbsync` so sysadmins have full audit visibility without failing the database upgrade or introducing XSS/traversal vulnerabilities.
- **Legacy writer edits after upgrade on `/hazardous-event/edit.$id`** -> Out of scope for this backfill migration (deferred with Issue #4); documented in `proposal.md` Non-Goals.

## TypeScript Types & Interfaces Added / Changed

In `scripts/check-he-attachments-migration.ts`:

- **Types/Interfaces:**
  - `OutputFormat` (`"text" | "markdown" | "json"`)
  - `CliOptions`
  - `CliUsageError`
  - `ReadOnlyQueryClient`
  - `LegacyItemCategory`
  - `LegacyItemClassification`
  - `LegacyItemAuditSummary`
  - `ClonedEventPathMismatchSample`
  - `PersistedAttachmentRowInput`
  - `PersistedAttachmentEvaluation`
  - `PersistedIssueSummaryRow`
  - `EventMigrationStatusSummary`
  - `AttachmentMigrationReport`
- **Exported functions/constants:**
  - `CLI_USAGE`, `parseArgs`, `resolveDatabaseUrl`, `classifyLegacyAttachmentItem`, `evaluatePersistedAttachmentRow`, `hasAuditIssues`, `runReadOnlyAudit`, `formatReportText`, `formatReportMarkdown`, `main`

## Test Infrastructure

- **PGlite integration tests (`yarn test:run2`):** `tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts` uses `tests/integration/db/setup.ts` (`dr`) — PGlite runs PostgreSQL 17 WASM, supporting `pg_input_is_valid(..., 'jsonb')`, `jsonb_array_elements ... WITH ORDINALITY`, `hazardous_event_attachment_type_check`, and end-to-end `DrizzleHazardousEventRepository.findById()`, `HazardousEvent.create()`, `mapAttachmentsToWidgetShape()`, `attachmentLink()`, and `exportRowCells()` without requiring an external PostgreSQL server.
- **CLI unit tests (`yarn test:run2`):** `tests/unit/scripts/checkHeAttachmentsMigration.test.ts` tests `parseArgs`, `resolveDatabaseUrl`, `classifyLegacyAttachmentItem`, `evaluatePersistedAttachmentRow`, `hasAuditIssues`, `formatReportText`, and `formatReportMarkdown`.
- **Optional live PostgreSQL check:** Run `./scripts/check-he-attachments-migration.sh --database <name>` before and after `yarn dbsync` against a real PostgreSQL instance.
