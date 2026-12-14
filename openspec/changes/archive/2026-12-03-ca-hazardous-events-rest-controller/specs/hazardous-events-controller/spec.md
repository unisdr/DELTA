# hazardous-events-controller Specification

## Purpose

Exposes public REST endpoints for managing Hazardous Events at `/api/v2/hazardous-events` via NestJS, delegating to Clean Architecture application use cases while enforcing multi-tenant isolation, RBAC authorization, request validation, standard HTTP status codes, and OpenAPI documentation.

---

## Requirements

### Requirement: Authentication and Authorization Enforcement

`HazardousEventsController` (`app/domains/hazardous-events/presentation/HazardousEventsController.server.ts`) SHALL be guarded by `@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)` and `@ApiSecurity("x-auth")`. Endpoints SHALL enforce RBAC permissions via `@RequirePermission`:

- `GET /`, `GET /:id`, `GET /specific-hazards`, `GET /taxonomy`, `GET /:id/spatial-observations`, `GET /:id/attachments`, and `GET /:id/attachments/:attachmentId/download` SHALL require `ViewData` permission.
- `POST /`, `PUT /:id`, `DELETE /:id`, `POST /:id/spatial-observations`, `POST /:id/attachments/files`, `POST /:id/attachments/links`, and `DELETE /:id/attachments/:attachmentId` SHALL require `EditData` permission.

#### Scenario: Request without valid authentication is rejected

- **WHEN** an unauthenticated request (missing or invalid API key / session) hits any `/hazardous-events` endpoint
- **THEN** the response status is `401 Unauthorized`

#### Scenario: Caller with valid authentication but missing permission is rejected

- **WHEN** an authenticated caller lacking `ViewData` hits `GET /hazardous-events`, `GET /hazardous-events/:id`, `GET /hazardous-events/specific-hazards`, `GET /hazardous-events/taxonomy`, `GET /hazardous-events/:id/attachments`, or `GET /hazardous-events/:id/attachments/:attachmentId/download`
- **OR** an authenticated caller lacking `EditData` hits a mutating endpoint (`POST`, `PUT`, `DELETE`, `POST .../spatial-observations`, `POST .../attachments`, `DELETE .../attachments/:attachmentId`)
- **THEN** the response status is `403 Forbidden`

---

### Requirement: Strict Multi-Tenancy Scoping & User Attribution

`HazardousEventsController` SHALL source the tenant identifier strictly from `request.tenantId` and user identifier strictly from `request.userId`. Any `tenantId` or `countryAccountsId` provided in client request bodies SHALL be ignored and discarded.

#### Scenario: Payload tenant spoofing attempt is ignored

- **WHEN** an authenticated caller for tenant `A` submits a `POST` or `PUT` request with a payload containing `"tenantId": "tenant-B"` or `"countryAccountsId": "tenant-B"`
- **THEN** the event is created or updated strictly under tenant `A`
- **AND** the payload-supplied tenant ID is discarded

#### Scenario: Foreign tenant access returns 404

- **WHEN** an authenticated caller for tenant `A` attempts to access or mutate an event belonging to tenant `B` via `:id`
- **THEN** the response status is `404 Not Found`

---

### Requirement: Audit Logging for Mutating REST Endpoints

All mutating (`POST`, `PUT`, `DELETE`) endpoints in `HazardousEventsController` SHALL record an entry in `audit_logs` under `table_name = "hazardous_event"`, `record_id = <eventId>`, `user_id = request.userId`, and `country_accounts_id = request.tenantId` with an `"API: "`-prefixed `action`:
- `POST /` → `"API: Create hazardous event"` (transactional with event insert)
- `PUT /:id` → `"API: Update hazardous event"` (transactional with event update)
- `DELETE /:id` → `"API: Delete hazardous event"` (transactional with event delete)
- `POST /:id/spatial-observations` → `"API: Record spatial observation"`
- `POST /:id/attachments/files` → `"API: Add file attachment"`
- `POST /:id/attachments/links` → `"API: Add link attachment"`
- `DELETE /:id/attachments/:attachmentId` → `"API: Delete attachment"`

---

### Requirement: Workflow Status Mutation Guards

`HazardousEventsController` SHALL enforce the same status-aware edit and delete rules as the web form (`isStatusAwareEditBlocked` and `isStatusAwareDeleteBlocked`):
- When an event's `workflowStatus` is `PUBLISHED`, `APPROVED` (Validated), or `SUBMITTED`, direct mutations via `PUT /:id`, `POST /:id/spatial-observations`, `POST /:id/attachments/files`, `POST /:id/attachments/links`, and `DELETE /:id/attachments/:attachmentId` SHALL be rejected with `403 Forbidden` for all roles (including `admin`).
- For `DELETE /:id`, callers with role `data-collector` SHALL be rejected with `403 Forbidden` when `workflowStatus` is `PUBLISHED`, `APPROVED`, `SUBMITTED`, or `null` (only `admin` and `data-validator` may delete events in those statuses, subject to dependent-record checks).

---

### Requirement: GET /hazardous-events Lists Events with Pagination and Filters

`HazardousEventsController` SHALL expose `GET /hazardous-events`, delegating to `ListHazardousEventsUseCase` with `request.tenantId`, `request.userId`, `request.role`, pagination parsed via `parsePagination`, and filters parsed via `parseHazardousEventListFilters`. The endpoint SHALL return `200 OK` with the bare `ListHazardousEventsResult` (`{ items, totalCount, unfilteredTotalCount }`) directly per ADR-007, omitting `hazardDriverIds`, `fieldValues`, and `customFieldValues` from each list item.

#### Scenario: Listing events returns 200 with pagination result

- **WHEN** an authorized caller requests `GET /hazardous-events?page=1&pageSize=20`
- **THEN** the response status is `200 OK`
- **AND** the response body contains `items`, `totalCount`, and `unfilteredTotalCount` without a wrapping envelope

#### Scenario: Data-viewer caller receives only approved/published events

- **WHEN** an authenticated user whose role is data viewer queries `GET /hazardous-events`
- **THEN** only events in `APPROVED` or `PUBLISHED` status are returned in `items`

---

### Requirement: GET /hazardous-events/specific-hazards Lists Specific Hazards

`HazardousEventsController` SHALL expose `GET /hazardous-events/specific-hazards`, delegating to `GetHazardTaxonomyOptionsUseCase.execute()` to retrieve all specific hazards. It SHALL return `200 OK` with an array of `SpecificHazardOption` objects (`[{ id, clusterId, name, code }]`) per ADR-007.

#### Scenario: Listing specific hazards returns 200 with specific hazard options

- **WHEN** an authorized caller requests `GET /hazardous-events/specific-hazards`
- **THEN** the response status is `200 OK`
- **AND** the response body contains an array of specific hazard options with `id`, `clusterId`, `name`, and `code`

#### Scenario: Unauthenticated request to specific hazards is rejected

- **WHEN** an unauthenticated request hits `GET /hazardous-events/specific-hazards`
- **THEN** the response status is `401 Unauthorized`

---

### Requirement: GET /hazardous-events/taxonomy Retrieves Complete Hazard Taxonomy

`HazardousEventsController` SHALL expose `GET /hazardous-events/taxonomy`, delegating to `GetHazardTaxonomyOptionsUseCase.execute()`. It SHALL return `200 OK` with `HazardTaxonomyOptions` (`{ types, clusters, specificHazards, sectors }`) per ADR-007, where `sectors` contains all `level = 2` sectors from `sector` formatted as `"<sector> (<parent>)"` (matching `/api/disaster-event/tags-sectors`).

#### Scenario: Retrieving taxonomy returns 200 with complete hierarchy and level-2 sectors

- **WHEN** an authorized caller requests `GET /hazardous-events/taxonomy`
- **THEN** the response status is `200 OK`
- **AND** the response body contains `types`, `clusters`, `specificHazards`, and `sectors` (level-2 sectors only)

#### Scenario: Unauthenticated request to taxonomy is rejected

- **WHEN** an unauthenticated request hits `GET /hazardous-events/taxonomy`
- **THEN** the response status is `401 Unauthorized`

---

### Requirement: GET /hazardous-events/:id Retrieves Event Detail

`HazardousEventsController` SHALL expose `GET /hazardous-events/:id`, validating `:id` as a UUID via `HazardousEventIdParam` and delegating to `GetHazardousEventByIdUseCase` scoped by `request.tenantId`. It SHALL return `200 OK` with `HazardousEventDetailDto` directly per ADR-007.

#### Scenario: Existing event in caller tenant returns 200

- **WHEN** an authorized caller requests `GET /hazardous-events/:id` for an existing event in their tenant
- **THEN** the response status is `200 OK`
- **AND** the response body contains the complete `HazardousEventDetailDto`

#### Scenario: Malformed UUID returns 400 Bad Request

- **WHEN** a caller requests `GET /hazardous-events/not-a-uuid`
- **THEN** the response status is `400 Bad Request`

#### Scenario: Nonexistent or foreign event returns 404 Not Found

- **WHEN** a caller requests `GET /hazardous-events/:id` for an ID that does not exist or belongs to another tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: POST /hazardous-events Creates an Event

`HazardousEventsController` SHALL expose `POST /hazardous-events`, validating the body via `CreateHazardousEventRequest` (which SHALL require `specificHazardId`, `startDate`, `endDate`, and non-empty `recordOriginator` matching the web form, and SHALL NOT expose `hazardDriverIds`, `fieldValues`, or `customFieldValues`) and delegating to `CreateHazardousEventUseCase` with `request.tenantId` and `actingUserId: request.userId`. It SHALL return `201 Created` with `HazardousEventDto` directly per ADR-007.

#### Scenario: Valid creation returns 201 Created

- **WHEN** an authorized caller posts a valid `CreateHazardousEventRequest`
- **THEN** the response status is `201 Created`
- **AND** the response body contains the created `HazardousEventDto` with `id`, `tenantId`, and `workflowStatus: "DRAFT"`

#### Scenario: Invalid body returns 422 Unprocessable Entity

- **WHEN** a caller posts a body missing required fields or failing zod schema validation
- **THEN** the response status is `422 Unprocessable Entity`
- **AND** the response body contains `details` with validation error issues

---

### Requirement: PUT /hazardous-events/:id Updates an Event

`HazardousEventsController` SHALL expose `PUT /hazardous-events/:id`, validating `:id` via `HazardousEventIdParam` and the body via `UpdateHazardousEventRequest`, and delegating to `UpdateHazardousEventUseCase`. `UpdateHazardousEventRequest` SHALL only accept core event and causality fields (`specificHazardId`, `startDate`, `endDate`, `nationalSpecification`, `description`, `chainsExplanation`, `magnitude`, `recordOriginator`, `dataSource`, `hazardousEventStatus`, `specificHazardLocalName`, `specificHazardNationalName`, `causeId`, `causalityExplanation`) and SHALL NOT expose `hazardDriverIds`, `attachments`, `fieldValues`, `customFieldValues`, or `spatialObservation` (attachments and spatial observations are managed via their dedicated sub-resource endpoints). Required form fields (`specificHazardId`, `startDate`, `endDate`, `recordOriginator`) SHALL NOT accept `null` or empty/blank values when provided (returning `422 Unprocessable Entity`). It SHALL return `200 OK` with `UpdateHazardousEventResponseSchema` (omitting `workflowStatus`, which is managed via dedicated workflow endpoints) directly per ADR-007.

#### Scenario: Valid update returns 200 OK

- **WHEN** an authorized caller puts a valid `UpdateHazardousEventRequest` for an existing event
- **THEN** the response status is `200 OK`
- **AND** the response body contains the updated event representation

#### Scenario: Invalid UUID returns 400 Bad Request

- **WHEN** a caller puts to `/hazardous-events/not-a-uuid`
- **THEN** the response status is `400 Bad Request`

#### Scenario: Nonexistent event returns 404 Not Found

- **WHEN** a caller puts to an event ID that does not exist in their tenant
- **THEN** the response status is `404 Not Found`

#### Scenario: Invalid body returns 422 Unprocessable Entity

- **WHEN** a caller puts an invalid payload failing zod schema validation
- **THEN** the response status is `422 Unprocessable Entity`

---

### Requirement: DELETE /hazardous-events/:id Deletes an Event or Reports Conflict

`HazardousEventsController` SHALL expose `DELETE /hazardous-events/:id`, validating `:id` via `HazardousEventIdParam` and delegating to `DeleteHazardousEventUseCase`. If deletion succeeds, it SHALL return `204 No Content` with an empty body. If the event has dependent disaster events, causality records, or causal chain edges, it SHALL return `409 Conflict`.

#### Scenario: Successful deletion returns 204 No Content

- **WHEN** an authorized caller deletes an event that has no dependents
- **THEN** the response status is `204 No Content`
- **AND** the response body is empty

#### Scenario: Event with dependents returns 409 Conflict

- **WHEN** an authorized caller deletes an event that is referenced by disaster events, event causality, or causal chains
- **THEN** the response status is `409 Conflict`
- **AND** the response body contains `error.code: "CONFLICT"` per ADR-003 (omitting internal context `details`)

#### Scenario: Nonexistent event returns 404 Not Found

- **WHEN** a caller deletes an event ID that does not exist in their tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: GET /hazardous-events/:id/spatial-observations Lists Spatial Observations

`HazardousEventsController` SHALL expose `GET /hazardous-events/:id/spatial-observations`, validating `:id` via `HazardousEventIdParam` and delegating to `ListSpatialObservationsUseCase`. It SHALL verify that the parent hazardous event belongs to the caller's tenant (returning `404 Not Found` if nonexistent or in a foreign tenant). It SHALL return `200 OK` with an array of `SpatialObservationWithDivisionsDto` ordered newest-first (`observationTime DESC`), containing `id`, `hazardousEventId`, `geometries`, `divisionIds`, `divisions` (`[{ id, name }]`), `createdAt`, and `updatedAt` — explicitly omitting `observationTime` and `note`.

#### Scenario: Listing spatial observations returns 200 newest-first with resolved divisions

- **WHEN** an authorized caller with `ViewData` requests `GET /hazardous-events/:id/spatial-observations`
- **THEN** the response status is `200 OK`
- **AND** index `0` is the latest observation with bare GeoJSON `geometries`, `divisionIds`, and localized `divisions: [{ id, name }]`
- **AND** each item omits `observationTime` and `note`

#### Scenario: Listing spatial observations on nonexistent or foreign tenant event returns 404

- **WHEN** an authorized caller requests `GET /hazardous-events/:id/spatial-observations` for an event that does not exist or belongs to another tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: POST /hazardous-events/:id/spatial-observations Records Spatial Observation

`HazardousEventsController` SHALL expose `POST /hazardous-events/:id/spatial-observations`, validating `:id` via `HazardousEventIdParam` and the body via `RecordSpatialObservationRequest` (`geometries` and `divisionIds` only — `observationTime`, `note`, and `confirmReplace` are not exposed in the REST input schema), and delegating to `RecordSpatialObservationUseCase`. It SHALL return `201 Created` with `SpatialObservationDto`.

#### Scenario: Valid spatial observation returns 201 Created

- **WHEN** an authorized caller posts a valid `{ geometries, divisionIds }` payload
- **THEN** the response status is `201 Created`
- **AND** the response body contains the created `SpatialObservationDto` with server-assigned `observationTime` and `note: null`

---

### Requirement: POST /hazardous-events/:id/attachments/files Uploads a File Attachment

`HazardousEventsController` SHALL expose `POST /hazardous-events/:id/attachments/files` (`multipart/form-data`), validating `:id` via `HazardousEventIdParam` and delegating to `AddHazardousEventAttachmentUseCase`. It SHALL require the `file` field, validate file extension and max size (10MB), accept optional `title` (defaulting to original filename) and optional `tagIds` (level-2 sector UUIDs resolved server-side to `{ id, name }[]`), store the file under `uploads/tenant-{tenantId}/hazardous-event/{id}/`, and return `201 Created` with `HazardousEventAttachmentResponseSchema`.

### Requirement: POST /hazardous-events/:id/attachments/links Adds a URL Link Attachment

`HazardousEventsController` SHALL expose `POST /hazardous-events/:id/attachments/links` (`application/json`), validating `:id` via `HazardousEventIdParam` and body via `CreateLinkAttachmentRequest` (`{ title, url, tagIds?, id? }`), strictly enforcing `http://` or `https://` URLs and level-2 sector `tagIds`, and delegating to `AddHazardousEventAttachmentUseCase`. It SHALL return `201 Created` with `HazardousEventAttachmentResponseSchema` (`type: "Link"`, `fileKey`/`fileName`/`fileType`/`fileSize` set to `null`).

#### Scenario: Valid Link attachment creation with tagIds returns 201 Created

- **WHEN** an authorized caller posts `{ type: "Link", title, url: "https://...", tagIds: [<level-2 sector UUID>] }` to `POST /hazardous-events/:id/attachments`
- **THEN** the response status is `201 Created`
- **AND** `type` is `"Link"`, `url` is stored, `tag` is resolved server-side to `[{ id, name }]`, and `fileKey`/`fileName`/`fileType`/`fileSize` are `null`

#### Scenario: Link attachment with unsafe URL or non-level-2 tagId is rejected with 422

- **WHEN** an authorized caller posts a `Link` with a non-`http(s)` URL (e.g. `javascript:...`) or a `tagIds` entry that is not a valid level-2 sector
- **THEN** the response status is `422 Unprocessable Entity`

#### Scenario: Valid attachment creation via JSON returns 201 Created

- **WHEN** an authorized caller posts a valid attachment JSON payload to `POST /hazardous-events/:id/attachments`
- **THEN** the response status is `201 Created`
- **AND** the attachment is persisted in `hazardous_event_attachment` with `hazardous_event_id = :id`
- **AND** the response body contains `id`, `hazardousEventId`, `title`, `fileKey`, `fileName`, `fileType`, `fileSize`, `createdAt`, and `updatedAt`

#### Scenario: Valid physical file upload via multipart/form-data returns 201 Created

- **WHEN** an authorized caller posts a physical binary file using `multipart/form-data` with form field `file` (and optional `title`)
- **THEN** the response status is `201 Created`
- **AND** the file is stored on disk under `uploads/tenant-{tenantId}/hazardous-event/{id}/`
- **AND** the attachment record is created in `hazardous_event_attachment` with computed `fileName`, `fileType`, `fileSize`, and `fileKey`
- **AND** `title` defaults to the original filename if not explicitly provided

#### Scenario: Multipart upload with invalid file extension returns 422 Unprocessable Entity

- **WHEN** an authorized caller uploads a file with an unsupported extension (e.g. `.exe`)
- **THEN** the response status is `422 Unprocessable Entity`

#### Scenario: Multipart request missing file field returns 422 Unprocessable Entity

- **WHEN** an authorized caller sends a `multipart/form-data` request without a `file` field
- **THEN** the response status is `422 Unprocessable Entity`

#### Scenario: Missing fields in JSON payload return 422 Unprocessable Entity

- **WHEN** an authorized caller posts an attachment JSON body missing required fields
- **THEN** the response status is `422 Unprocessable Entity`

#### Scenario: Attachment on nonexistent or cross-tenant event returns 404

- **WHEN** an authorized caller posts an attachment to an event that does not exist or belongs to another tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: GET /hazardous-events/:id/attachments Lists Event Attachments

`HazardousEventsController` SHALL expose `GET /hazardous-events/:id/attachments`, validating `:id` via `HazardousEventIdParam` and delegating to `ListHazardousEventAttachmentsUseCase`. It SHALL verify that the parent hazardous event belongs to the caller's tenant. It SHALL return `200 OK` with an array of attachment objects from `hazardous_event_attachment` per ADR-007, matching `/en/he-preview/:id`'s attachment shape: `id`, `hazardousEventId`, `type` (`"File" | "Link"`), `title`, `url` (`string | null`), `tag` (`[{ id, name }] | null`), nullable `fileKey`/`fileName`/`fileType`/`fileSize`, `createdAt`, and `updatedAt`.

#### Scenario: Listing attachments returns 200 with File and Link attachments including tags and URLs

- **WHEN** an authorized caller requests `GET /hazardous-events/:id/attachments`
- **THEN** the response status is `200 OK`
- **AND** `File` attachments include `type: "File"`, `url: null`, `tag`, and populated `fileKey`/`fileName`/`fileType`/`fileSize`
- **AND** `Link` attachments include `type: "Link"`, `url`, `tag`, and `null` for `fileKey`/`fileName`/`fileType`/`fileSize`

#### Scenario: Listing attachments on nonexistent or cross-tenant event returns 404

- **WHEN** an authorized caller requests attachments for an event that does not exist or belongs to another tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: DELETE /hazardous-events/:id/attachments/:attachmentId Deletes an Attachment

`HazardousEventsController` SHALL expose `DELETE /hazardous-events/:id/attachments/:attachmentId`, validating `:id` and `:attachmentId` via `HazardousEventAttachmentIdParam` and delegating to `DeleteHazardousEventAttachmentUseCase`. It SHALL verify that the parent hazardous event belongs to the caller's tenant. It SHALL delete the attachment from `hazardous_event_attachment` and return `204 No Content` on success. If the event does not exist, belongs to another tenant, or the attachment is not found on that event, it SHALL return `404 Not Found`.

#### Scenario: Deleting attachment returns 204 No Content

- **WHEN** an authorized caller deletes an attachment via `DELETE /hazardous-events/:id/attachments/:attachmentId`
- **THEN** the response status is `204 No Content`
- **AND** the attachment is removed from `hazardous_event_attachment`

#### Scenario: Deleting nonexistent attachment returns 404

- **WHEN** an authorized caller attempts to delete an attachment ID that does not exist on the event
- **THEN** the response status is `404 Not Found`

#### Scenario: Deleting attachment on foreign tenant event returns 404

- **WHEN** an authorized caller attempts to delete an attachment on an event owned by another tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: GET /hazardous-events/:id/attachments/:attachmentId/download Streams an Attachment File

`HazardousEventsController` SHALL expose `GET /hazardous-events/:id/attachments/:attachmentId/download`, validating `:id` and `:attachmentId` via `HazardousEventAttachmentIdParam` and delegating to `DownloadHazardousEventAttachmentUseCase`. It SHALL verify that the parent hazardous event belongs to the caller's tenant. It SHALL retrieve the attachment record from `hazardous_event_attachment` and stream the physical binary file from storage with HTTP 200, setting `Content-Type` to the attachment's `fileType` and `Content-Disposition` to `attachment; filename="<fileName>"`. If the event does not exist, belongs to another tenant, the attachment does not exist, or the file is missing from storage, it SHALL return `404 Not Found`.

#### Scenario: Downloading attachment returns 200 with binary stream

- **WHEN** an authorized caller requests `GET /hazardous-events/:id/attachments/:attachmentId/download`
- **THEN** the response status is `200 OK`
- **AND** the response body contains the physical file binary stream
- **AND** the headers include matching `Content-Type` and `Content-Disposition`

#### Scenario: Downloading nonexistent or cross-tenant attachment returns 404

- **WHEN** an authorized caller requests download of an attachment that does not exist or belongs to another tenant
- **THEN** the response status is `404 Not Found`

---

### Requirement: GET /divisions Lists Tenant Geographic Divisions

`DivisionsController` (`app/domains/divisions/presentation/DivisionsController.server.ts`) SHALL be mounted at `/api/v2/divisions`, guarded by `@UseGuards(ApiKeyOrSessionAuthGuard, PermissionsGuard)`, `@ApiSecurity("x-auth")`, and `@RequirePermission("ViewData")`. It SHALL delegate to `ListDivisionsUseCase` scoped strictly by `request.tenantId`, supporting optional query parameters `parentId` (UUID), `level` (positive integer), and `search` (case-insensitive substring match against localized names). It SHALL return `200 OK` with an array of lightweight division objects (`id`, `parentId`, `level`, `nationalId`, `importId`, `name`) ordered by `level ASC, id ASC`, excluding heavy geometry columns (`geom`, `bbox`, `geojson`).

#### Scenario: Listing divisions returns 200 scoped to caller tenant

- **WHEN** an authorized caller with `ViewData` requests `GET /api/v2/divisions`
- **THEN** the response status is `200 OK`
- **AND** only divisions belonging to the caller's tenant are returned without `geom`, `bbox`, or `geojson`

#### Scenario: Filtering divisions by parentId, level, or search narrows results

- **WHEN** an authorized caller requests `GET /api/v2/divisions?level=1&search=Mahrah` or `?parentId=<uuid>`
- **THEN** the response status is `200 OK`
- **AND** only matching tenant divisions are returned

#### Scenario: Invalid parentId or level query returns 400 Bad Request

- **WHEN** a caller requests `GET /api/v2/divisions?parentId=not-a-uuid` or `?level=0`
- **THEN** the response status is `400 Bad Request`

---

### Requirement: OpenAPI Documentation Registration

`HazardousEventsController` and `DivisionsController` SHALL be decorated with `@ApiSecurity("x-auth")` and standard `@nestjs/swagger` annotations. All endpoints and their DTO models SHALL appear in the OpenAPI document served at `/api/v2/docs-json`.

#### Scenario: OpenAPI document contains Hazardous Events and Divisions routes

- **WHEN** `GET /api/v2/docs-json` is requested
- **THEN** the OpenAPI paths include `/api/v2/hazardous-events`, `/api/v2/hazardous-events/specific-hazards`, `/api/v2/hazardous-events/taxonomy`, `/api/v2/hazardous-events/{id}`, `/api/v2/hazardous-events/{id}/spatial-observations` (`get` and `post`), `/api/v2/hazardous-events/{id}/attachments` (`get`), `/api/v2/hazardous-events/{id}/attachments/files` (`post`), `/api/v2/hazardous-events/{id}/attachments/links` (`post`), `/api/v2/hazardous-events/{id}/attachments/{attachmentId}` (`delete`), `/api/v2/hazardous-events/{id}/attachments/{attachmentId}/download` (`get`), and `/api/v2/divisions` (`get`)
- **AND** the operations require `x-auth` security
