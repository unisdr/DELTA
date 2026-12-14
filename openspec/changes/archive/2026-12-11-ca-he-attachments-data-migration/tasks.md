# Tasks

## 1. TDD Red Phase — Failing PGlite Migration Tests

- [x] 1.1 Create `tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts` (importing `../setup`) seeding multi-tenant `countries`, `country_accounts`, `event`, `hazardous_event`, `specific_hazard`, and `hazardous_event_attachment` fixtures covering:
  - Standard `File` items (`/uploads/tenant-<tenantId>/hazardous-event/<eventId>/report.pdf` and `{uuid}__report.pdf`) extracting bare-basename `file_key`, stripped display `file_name`, `file_type` from `content_type`/`type`/`fileType` or extension MIME fallback or `'application/octet-stream'`, non-negative integer `file_size` (`0` fallback), and `url = NULL`.
  - Missing `file_option` inference for `File` and `Link` inside JSON arrays, and duplicate `file_key` deduplication within the same event (preserving first occurrence by array order).
  - String-typed `hazardous_event.attachments` (`jsonb_typeof(attachments) = 'string'`, including empty string or stringified JSON) skipped from `hazardous_event_attachment` and updated to `attachments = NULL` on tenant-owned `hazardous_event` rows.
  - Valid `http://` and `https://` `Link` items, clean schemeless hostnames (`www.example.org/doc` normalized to `https://www.example.org/doc`), and skipping empty URLs or unsafe schemes (`javascript:`, `data:`, `file:`, `ftp:`).
  - Shared metadata normalization (`gen_random_uuid()` fresh IDs, missing/non-string `title` -> `''`, numeric/stringified `tag` normalization to `{ id, name }[]` or `NULL`, UTC timestamps from `hazardous_event.created_at`/`updated_at`).
  - Safety and multi-tenancy rejections: staged `/temp/` segments, path traversal (`..`, `.`), NUL bytes, Windows reserved device names (`CON`, `NUL.txt`, `COM1`), cross-tenant `tenant-<otherId>` segments, and non-object array elements.
  - Event-level idempotency (events with existing `hazardous_event_attachment` rows remain untouched; running migration twice produces identical state), tenantless (`country_accounts_id IS NULL`) skipping, and retention of array-typed `hazardous_event.attachments`.
  - Downstream contract verification on migrated rows: `DrizzleHazardousEventRepository.findById()`, `HazardousEvent.create()`, `mapAttachmentsToWidgetShape()`, `attachmentLink()`, and `exportRowCells()`.
- [x] 1.2 Run `yarn vitest run tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts` and confirm the tests fail because the migration SQL file does not exist yet.

## 2. Green Phase — Drizzle SQL Backfill Migration

- [x] 2.1 Author the idempotent Drizzle SQL migration `app/drizzle/migrations/20261211162000_migrate_hazardous_event_attachments.sql` implementing Decisions D1–D6, with `--> statement-breakpoint` separating the `INSERT INTO hazardous_event_attachment` (for `jsonb_typeof(attachments) = 'array'`) and the `UPDATE hazardous_event SET attachments = NULL` cleanup (for `country_accounts_id IS NOT NULL AND jsonb_typeof(attachments) = 'string'`).
- [x] 2.2 Register the new migration in `app/drizzle/migrations/meta/_journal.json` at `idx: 71` with `"version": "7"` and `"breakpoints": true`.
- [x] 2.3 Run `yarn vitest run tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts`, confirm all tests pass, refactor SQL CTEs for readability if needed, and re-verify green.

## 3. TDD Red/Green — Read-Only Sysadmin Audit CLI (D7)

- [x] 3.1 Create failing unit tests `tests/unit/scripts/checkHeAttachmentsMigration.test.ts` covering `parseArgs`, `resolveDatabaseUrl`, `classifyLegacyAttachmentItem` (including `<pathEventId> !== hazardous_event.id` cloned-account path-mismatch warnings), `evaluatePersistedAttachmentRow`, `hasAuditIssues` (verifying cloned-path warnings remain non-blocking), `formatReportText`, and `formatReportMarkdown`; run `yarn vitest run tests/unit/scripts/checkHeAttachmentsMigration.test.ts` and confirm red.
- [x] 3.2 Implement `scripts/check-he-attachments-migration.ts`, executable `scripts/check-he-attachments-migration.sh`, and `"check:he-attachments-migration": "tsx scripts/check-he-attachments-migration.ts"` in `package.json` (loading `.env` via `dotenv.config({ quiet: true })`, never importing `~/utils/env`, executing inside `BEGIN TRANSACTION READ ONLY` ... `ROLLBACK`, deterministic exit codes `0`/`1`/`2`).
- [x] 3.3 Run `yarn vitest run tests/unit/scripts/checkHeAttachmentsMigration.test.ts` and confirm all CLI unit tests pass.

## 4. Database Sync & Live Read-Only Verification

- [x] 4.1 Run `./scripts/check-he-attachments-migration.sh --database <name>` as a pre-flight read-only check against a target database and inspect counts and sample event IDs for any skipped/malformed legacy items.
- [x] 4.2 Apply the migration to a local/test database with `yarn dbsync` (never `drizzle-kit push`), re-run `./scripts/check-he-attachments-migration.sh` (and `--json` / `--format markdown`) confirming zero unmigrated tenant-owned events and zero invalid persisted rows, and verify migrated attachments appear on `/en/he-preview/:id` and in CA CSV export.

## 5. Quality Gates & Regression

- [x] 5.1 Quality gate 1 of 10: Run `yarn vitest run tests/integration/db/migrations/migrateHazardousEventAttachments.test.ts tests/unit/scripts/checkHeAttachmentsMigration.test.ts` and confirm all tests pass after any refactor.
- [x] 5.2 Quality gate 2 of 10: Run `yarn tsc` and confirm zero TypeScript errors.
- [x] 5.3 Quality gate 3 of 10: Run `npx prettier --check <changed-files>` and confirm Prettier clean (fix with `npx prettier --write <changed-files>` if needed; never run bulk `yarn format`).
- [x] 5.4 Quality gate 4 of 10: Anti-pattern review — check `.github/skills/anti-pattern-check/SKILL.md` against all changed files.
- [x] 5.5 Quality gate 5 of 10: SOLID review — invoke `solid-reviewer` agent on changed TypeScript files.
- [x] 5.6 Quality gate 6 of 10: Documentation review — fresh subagent full-diff sweep confirming comments explain WHY not WHAT.
- [x] 5.7 Quality gate 7 of 10: Project conventions review — verify against `.github/copilot-instructions.md` (`yarn dbsync`, `--> statement-breakpoint`, `tests/integration/db/testSchema/` unchanged, multi-tenancy path scoping, P0-12 `env.ts` avoided).
- [x] 5.8 Quality gate 8 of 10: Code review — run `.github/skills/code-review/SKILL.md` in full via a fresh subagent.
- [x] 5.9 Quality gate 9 of 10: Design system, accessibility & prototype parity review — **Skipped explicitly** (`ui-classification: non-visual`; no files under `app/domains/*/presentation/`, `app/routes/`, `app/components/`, `app/design-system/`, or styles are touched). Run `yarn check:design-system --verify-spec --change ca-he-attachments-data-migration` to confirm spec metadata validity.
- [x] 5.10 Quality gate 10 of 10: Independent second-opinion review (Claude Code only — skip or use equivalent platform feature if running in another tool).
- [x] 5.11 Mandatory regression task: Run `yarn test:run2` (full PGlite suite) and confirm no new failures before archiving (any pre-existing failure must be confirmed as pre-existing, not assumed).

## 6. Archive

- [x] 6.1 Run `opsx:archive` (`/home/joel/.local/bin/openspec archive ca-he-attachments-data-migration` / sync delta specs + archive) on the implementation branch before raising the PR targeting `dev`.
