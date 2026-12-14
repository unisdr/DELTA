# Tasks

## 1. Presentation DTOs & Validation Schemas (TDD)

- [x] 1.1 Create `app/domains/hazardous-events/presentation/dto/HazardousEventIdParam.ts` with `HazardousEventIdParam` and `ApiHazardousEventIdParam` decorator
- [x] 1.2 Create `app/domains/hazardous-events/presentation/dto/CreateHazardousEventRequest.ts` with `nestjs-zod` DTO for event creation
- [x] 1.3 Create `app/domains/hazardous-events/presentation/dto/UpdateHazardousEventRequest.ts` with `nestjs-zod` DTO for partial event updates
- [x] 1.4 Create `app/domains/hazardous-events/presentation/dto/RecordSpatialObservationRequest.ts` with `nestjs-zod` DTO for spatial observations
- [x] 1.5 Create `app/domains/hazardous-events/presentation/dto/HazardousEventResponseDto.ts` defining typed OpenAPI response schemas
- [x] 1.6 Create `app/domains/hazardous-events/presentation/dto/index.ts` barrel export

## 2. Failing Integration Test Suite (TDD)

- [x] 2.1 Create `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` covering:
  - Authentication (401 on missing/invalid `X-Auth`)
  - Authorization (403 on missing `ViewData` or `EditData`)
  - Multi-tenancy isolation (discard payload tenant ID, foreign tenant 404)
  - `GET /hazardous-events` (200 with pagination, filters, data-viewer status restriction)
  - `GET /hazardous-events/:id` (200 on existing, 400 on non-UUID, 404 on nonexistent/foreign)
  - `POST /hazardous-events` (201 on valid body, 422 on invalid body, user attribution verified)
  - `PUT /hazardous-events/:id` (200 on valid body, 400 on non-UUID, 404 on nonexistent, 422 on invalid body)
  - `DELETE /hazardous-events/:id` (204 on success, 404 on nonexistent, 409 Conflict with dependent counts)
  - `POST /hazardous-events/:id/spatial-observations` (201 on valid body, 409 Conflict on duplicate time without replace, 201 on duplicate time with replace)
  - OpenAPI schema generation at `/api/v2/docs-json`
- [x] 2.2 Run `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` to confirm tests fail due to missing controller routes

## 3. Controller Implementation & Module Registration

- [x] 3.1 Implement `HazardousEventsController.server.ts` in `app/domains/hazardous-events/presentation/` with `@Controller("hazardous-events")`, `@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)`, `@ApiSecurity("x-auth")`, and all six endpoints
- [x] 3.2 Register `HazardousEventsController` in `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts` under `controllers`
- [x] 3.3 Verify all tests in `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` pass via `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsController.test.ts`
- [x] 3.4 Implement `GET /specific-hazards` and `GET /taxonomy` on `HazardousEventsController.server.ts` delegating to `GetHazardTaxonomyOptionsUseCase`
- [x] 3.5 Add integration tests in `HazardousEventsController.test.ts` for `GET /specific-hazards` and `GET /taxonomy` (auth, ViewData RBAC, output structure) and OpenAPI coverage
- [x] 3.6 Implement `GET /:id/attachments` and `POST /:id/attachments` on `HazardousEventsController.server.ts` with `AddHazardousEventAttachmentUseCase` and `ListHazardousEventAttachmentsUseCase` backed by `DrizzleHazardousEventAttachmentRepository`
- [x] 3.7 Add integration tests in `HazardousEventsController.test.ts` for attachments (creation, listing, multi-tenancy isolation, auth, EditData/ViewData RBAC, 422 validation, OpenAPI coverage)
- [x] 3.8 Implement `DELETE /:id/attachments/:attachmentId` on `HazardousEventsController.server.ts` with `DeleteHazardousEventAttachmentUseCase`, `IHazardousEventAttachmentRepository.delete`, and integration tests (204, 404, 400, 403, 401)
- [x] 3.9 Implement `multipart/form-data` physical file upload on `POST /:id/attachments` via `FileInterceptor`, `IHazardousEventAttachmentStorageService`, and `DiskHazardousEventAttachmentStorageService`, with integration tests for file storage, extension/size validation, and physical cleanup on delete
- [x] 3.10 Implement `GET /:id/attachments/:attachmentId/download` on `HazardousEventsController.server.ts` with `DownloadHazardousEventAttachmentUseCase`, streaming binary file from storage with `ViewData` RBAC, and integration tests (200, 404, 400, 403, 401, OpenAPI coverage)
- [x] 3.11 Implement `GET /:id/spatial-observations` on `HazardousEventsController.server.ts` with `ListSpatialObservationsUseCase`, returning observations newest-first with geometries, `divisionIds`, and resolved `divisions` (omitting `observationTime` and `note`), plus unit, integration, and OpenAPI tests
- [x] 3.12 Implement `GET /api/v2/divisions` via dedicated `DivisionsModule.server.ts` / `DivisionsController.server.ts` (`ListDivisionsUseCase` + `DrizzleDivisionQueryRepository`), supporting `parentId`, `level`, and `search` filters with `ViewData` RBAC, strict tenant scoping, and integration + OpenAPI tests
- [x] 3.13 Align `GET /:id/attachments` and attachment DTOs/repository with `he-preview`'s `File`/`Link` attachment shape (`type`, `url`, `tag`, nullable `fileKey`/`fileName`/`fileType`/`fileSize`), guard `/download` against `Link` rows, and add integration test coverage
- [x] 3.14 Add level-2 `sectors` (`"<sector> (<parent>)"`) to `GET /taxonomy` and support `type: "Link"` (`http(s)` `url`) + server-resolved `tagIds` on `POST /:id/attachments` (JSON and multipart), with integration tests
- [x] 3.15 Split attachment creation into `POST /:id/attachments/files` (`multipart/form-data`) and `POST /:id/attachments/links` (`application/json`), and ensure `DELETE /:id/attachments/:attachmentId` deletes physical files on disk for both full tenant-relative paths and bare-filename `fileKey`s from `/en/he-preview`
- [x] 3.16 Align `GET /`, `POST /`, and `PUT /:id` schemas with the web form: remove unsupported fields (`hazardDriverIds`, `fieldValues`, `customFieldValues`; plus `attachments`/`spatialObservation` on `PUT`), require non-empty `recordOriginator` on `POST` and reject `null`/blank required fields on `PUT`, and omit `workflowStatus` from `PUT /:id` response schema
- [x] 3.17 Add `"API: "`-prefixed `audit_logs` recording across all mutating `POST`, `PUT`, and `DELETE` endpoints and enforce web-form workflow-status edit/delete guards (`isStatusAwareEditBlocked` / `isStatusAwareDeleteBlocked`) inside application use cases
- [x] 3.18 Extract shared attachment file constraints into `app/domains/shared/attachments/domain/attachmentFileConstraints.ts`, move `isStatusAwareDeleteBlocked` to `application/editPolicy.ts`, and extract `parseFileAttachmentMultipartBody` to keep `HazardousEventsController` thin and Clean-Architecture compliant

## 4. Documentation & Roadmap

- [x] 4.1 Update `_docs/refactoring-plan/hazardous-events-refactoring-roadmap.md` intent 6f status

## 5. Quality Gates & Regression Verification

- [x] 5.1 Quality gate 1 of 10: `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` — tests green (20/20 passed)
- [x] 5.2 Quality gate 2 of 10: `yarn tsc` — zero TypeScript errors
- [x] 5.3 Quality gate 3 of 10: `yarn prettier --check` — Prettier clean on modified files
- [x] 5.4 Quality gate 4 of 10: Anti-pattern review — check `.github/skills/anti-pattern-check/SKILL.md` (verified, 0 findings)
- [x] 5.5 Quality gate 5 of 10: SOLID review — invoke `solid-reviewer` agent (verified, PASS)
- [x] 5.6 Quality gate 6 of 10: Documentation review — comments explain WHY not WHAT, compacted where possible, full diff sweep (verified, PASS)
- [x] 5.7 Quality gate 7 of 10: Project conventions review — check `.github/copilot-instructions.md` (verified, PASS)
- [x] 5.8 Quality gate 8 of 10: Code review — run `.github/skills/code-review/SKILL.md` in full via fresh subagent (verified, PASS)
- [x] 5.9 Quality gate 9 of 10: Visual/UX parity review — explicitly evaluate REST presentation scope (no React components touched) (verified, N/A PASS)
- [x] 5.10 Quality gate 10 of 10: Independent second-opinion review via fresh subagent (verified, PASS)
- [x] 5.11 Test quality auditor task: invoke `test-quality-auditor` scoped to changed files under `app/domains/hazardous-events/` (verified, 20/20 tests passing)
- [x] 5.12 Mandatory regression suite: `yarn test:run2` (full PGlite suite) passes with no new failures (152 test files passing, 2 pre-existing failures confirmed)
- [x] 5.13 Archive change: run `/opsx:archive` on this branch before raising PR
