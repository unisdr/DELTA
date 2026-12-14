# Proposal: Hazardous Events REST Controller (6f · #803)

## Why

Phase 6 Intent **6f (Issue #803)** introduces the NestJS REST Controller for the Hazardous Events domain at `/api/v2/hazardous-events`, fulfilling the external REST API requirements established in the Clean Architecture refactoring roadmap (`_docs/refactoring-plan/hazardous-events-refactoring-roadmap.md`).

Currently, the legacy `/api+/hazardous-event+/` routes (`add.ts`, `upsert.ts`, `get.ts`, `delete.ts`) are tightly coupled to Express handlers, have disparate validation schemes, lack standard status codes, and return the legacy `{ ok, res: [...] }` envelope.

With the completion of **5g** (`HazardousEventsModule` wired with all application use cases) and **6e** (`ApiKeyAuthGuard`, `SessionAuthGuard`, `ApiKeyOrSessionAuthGuard`, and `PermissionsGuard` with `@RequirePermission`), the domain is fully prepared to expose its public REST API. This controller connects incoming HTTP requests to Clean Architecture application use cases while enforcing strict multi-tenancy (`req.tenantId`), caller attribution (`req.userId`), role permissions (`ViewData` / `EditData`), request validation via `nestjs-zod`, standard HTTP status codes (200, 201, 204, 400, 401, 403, 404, 409, 422), plain resource responses per ADR-007, and automatic OpenAPI documentation at `/api/v2/docs`.

---

## What Changes

- **NestJS Controller (`HazardousEventsController.server.ts`)**:
  - Mounted at `@Controller("hazardous-events")` (routable at `/api/v2/hazardous-events` under the global prefix).
  - Guarded at class level with `@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)` and `@ApiSecurity("x-auth")`.
  - Exposes fourteen REST endpoints:
    1. `GET /` — Lists events via `ListHazardousEventsUseCase` with pagination (`parsePagination`) and query filters (`parseHazardousEventListFilters`), guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with `ListHazardousEventsResult` (`{ items, totalCount, unfilteredTotalCount }`).
    2. `GET /specific-hazards` — Lists all specific hazards available for selection via `GetHazardTaxonomyOptionsUseCase`, guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with `SpecificHazardOption[]`.
    3. `GET /taxonomy` — Retrieves complete hazard taxonomy hierarchy (`types`, `clusters`, `specificHazards`) plus level-2 attachment tag `sectors` (`[{ id, name }]`, formatted as `"<sector> (<parent>)"` matching `getSectorsByLevel(ctx, 2)`) via `GetHazardTaxonomyOptionsUseCase`, guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with `HazardTaxonomyOptions`.
    4. `GET /:id` — Retrieves a single event detail via `GetHazardousEventByIdUseCase`, guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with `HazardousEventDetailDto`.
    5. `POST /` — Creates an event via `CreateHazardousEventUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 201 with `HazardousEventDto`.
    6. `PUT /:id` — Updates an existing event via `UpdateHazardousEventUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 200 with `UpdateHazardousEventResult`.
    7. `DELETE /:id` — Deletes an event via `DeleteHazardousEventUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 204 No Content. Returns HTTP 409 Conflict if dependent records exist.
    8. `GET /:id/spatial-observations` — Lists all spatial observations for a hazardous event newest-first via `ListSpatialObservationsUseCase`, guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with `SpatialObservationWithDivisionsDto[]` (`id`, `hazardousEventId`, `geometries`, `divisionIds`, `divisions: [{ id, name }]`, `createdAt`, `updatedAt`; omits `observationTime` and `note`).
    9. `POST /:id/spatial-observations` — Records a spatial observation (`geometries`, `divisionIds`) via `RecordSpatialObservationUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 201 with `SpatialObservationDto`.
    10. `GET /:id/attachments` — Lists all attachments (`File` and `Link`) for a hazardous event via `ListHazardousEventAttachmentsUseCase`, guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with `HazardousEventAttachmentDto[]` including `type` (`"File" | "Link"`), `title`, `url`, `tag` (`[{ id, name }] | null`), and nullable `fileKey`/`fileName`/`fileType`/`fileSize` matching `/en/he-preview/:id`.
    11. `POST /:id/attachments/files` — Uploads a physical `File` attachment via `multipart/form-data` (`file`, optional `title`, optional level-2 sector `tagIds`) via `AddHazardousEventAttachmentUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 201 with `HazardousEventAttachmentDto`.
    12. `POST /:id/attachments/links` — Adds a `Link` attachment via `application/json` (`{ title, url, tagIds? }`, validating `http(s)` `url` and level-2 sector `tagIds`) via `AddHazardousEventAttachmentUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 201 with `HazardousEventAttachmentDto`.
    13. `DELETE /:id/attachments/:attachmentId` — Deletes a `File` or `Link` attachment from `hazardous_event_attachment` and removes the physical file from disk (supporting both full tenant-relative paths and bare-filename `fileKey`s from `/en/he-preview`) via `DeleteHazardousEventAttachmentUseCase`, guarded by `@RequirePermission("EditData")`. Returns HTTP 204 No Content.
    14. `GET /:id/attachments/:attachmentId/download` — Streams the physical file binary content via `DownloadHazardousEventAttachmentUseCase`, guarded by `@RequirePermission("ViewData")`. Returns HTTP 200 with file stream (404 for `Link` attachments).
- **Geographic Reference Controller (`DivisionsController.server.ts` / `DivisionsModule.server.ts`)**:
  - Mounted at `@Controller("divisions")` (routable at `/api/v2/divisions` under the global prefix) as a dedicated top-level spatial reference resource (not under `/taxonomy` or `/hazardous-events`).
  - Guarded with `@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)`, `@ApiSecurity("x-auth")`, and `@RequirePermission("ViewData")`.
  - Exposes `GET /api/v2/divisions` via `ListDivisionsUseCase` with optional `parentId` (UUID), `level` (positive integer), and `search` (case-insensitive substring against localized names) query parameters. Returns HTTP 200 with lightweight tenant-scoped division records (`id`, `parentId`, `level`, `nationalId`, `importId`, `name`), excluding heavy geometry columns (`geom`, `bbox`, `geojson`).
- **Strict Multi-Tenancy & Attribution Enforcement**:
  - `tenantId` is strictly derived from the authenticated request (`req.tenantId`). Any `tenantId` or `countryAccountsId` in client request bodies is discarded, preventing cross-tenant spoofing.
  - `actingUserId` is strictly derived from `req.userId`.
  - `req.role` is forwarded to `ListHazardousEventsUseCase`, ensuring role-based visibility restrictions (such as `DATA_VIEWER_ALLOWED_STATUSES`) are respected.
- **Request Validation & Error Mapping**:
  - `ZodValidationPipe` on `:id` path parameters returns HTTP 400 Bad Request on invalid UUIDs.
  - `createZodValidationPipe` on request bodies returns HTTP 422 Unprocessable Entity on schema validation failure.
  - `DomainErrorFilter` maps `NotFoundError` to HTTP 404, `ConflictError` to HTTP 409, and `ValidationError` to HTTP 400.
  - Auth guards map missing/invalid credentials to HTTP 401 Unauthorized and unauthorized roles to HTTP 403 Forbidden.
- **OpenAPI / Swagger Documentation**:
  - Full OpenAPI metadata using `@nestjs/swagger` decorators on all endpoints, DTOs, query parameters, and path parameters, visible in Swagger UI at `/api/v2/docs` and schema at `/api/v2/docs-json`.
- **Security-Sensitive Change**: Touches public HTTP transport endpoints, authentication, authorization, and multi-tenant isolation boundaries.
- **Database Migration Required**: None. All underlying tables and repository methods already exist and are fully wired in `HazardousEventsModule`.
- **Test Approach**: Integration testing with Vitest and Supertest (`yarn test:run2`) using PGlite in `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts`.

---

## Files Expected to Change

- `app/domains/hazardous-events/presentation/HazardousEventsController.server.ts`: New NestJS REST controller exposing the twelve endpoints.
- `app/domains/hazardous-events/presentation/dto/HazardousEventIdParam.ts`: New DTO for UUID validation on `:id` path parameters and Swagger decorator.
- `app/domains/hazardous-events/presentation/dto/HazardousEventAttachmentIdParam.ts`: New DTO for UUID validation on `:id` and `:attachmentId` path parameters and Swagger decorator.
- `app/domains/hazardous-events/presentation/dto/CreateHazardousEventRequest.ts`: New DTO validating request payload for creating an event.
- `app/domains/hazardous-events/presentation/dto/UpdateHazardousEventRequest.ts`: New DTO validating partial update payload for an event.
- `app/domains/hazardous-events/presentation/dto/RecordSpatialObservationRequest.ts`: New DTO validating payload for recording spatial observations.
- `app/domains/hazardous-events/presentation/dto/CreateHazardousEventAttachmentRequest.ts`: New DTO validating JSON attachment creation payloads.
- `app/domains/hazardous-events/presentation/dto/HazardousEventResponseDto.ts`: New DTO schemas providing typed Swagger response documentation.
- `app/domains/hazardous-events/application/ports/IHazardousEventAttachmentRepository.ts` & `IHazardousEventAttachmentStorageService.ts`: Attachment persistence and file storage ports.
- `app/domains/hazardous-events/application/use-cases/{Add,List,Delete,Download}HazardousEventAttachment.ts`: Attachment application use cases.
- `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventAttachmentRepository.server.ts` & `DiskHazardousEventAttachmentStorageService.server.ts`: Drizzle attachment repository and disk storage service.
- `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`: Update module definition to register `HazardousEventsController` and attachment providers/use cases.
- `app/domains/hazardous-events/application/use-cases/ListSpatialObservations.ts`: Lists spatial observations newest-first with resolved division names (omitting `observationTime` and `note`).
- `app/domains/divisions/`: Dedicated geographic reference module (`IDivisionQueryRepository`, `ListDivisionsUseCase`, `DrizzleDivisionQueryRepository.server.ts`, `DivisionResponseDto.ts`, `DivisionsController.server.ts`, `DivisionsModule.server.ts`) registered in `app/infrastructure/CoreModule.server.ts`.
- `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` & `tests/integration/domains/divisions/DivisionsController.test.ts`: Comprehensive integration tests covering all happy paths, security, validation, multi-tenancy spoofing rejection, conflict status codes, and OpenAPI schema generation.
- `_docs/refactoring-plan/hazardous-events-refactoring-roadmap.md`: Update intent 6f status.

---

## Capabilities

### New Capabilities

- `hazardous-events-controller`: REST API controller exposing `/api/v2/hazardous-events` with full authentication, RBAC authorization, multi-tenant scoping, input validation, clean ADR-007 responses, and OpenAPI documentation.
