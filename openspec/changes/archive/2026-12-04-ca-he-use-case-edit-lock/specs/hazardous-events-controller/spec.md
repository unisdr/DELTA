## ADDED Requirements

### Requirement: API edits refuse an event whose workflow is corrupt

`PUT /:id`, `POST /:id/spatial-observations`, `POST /:id/attachments/files`,
`POST /:id/attachments/links` and `DELETE /:id/attachments/:attachmentId` SHALL answer a corrupt
workflow row with the ADR-003 envelope of `WorkflowInstanceCorruptedError`: status 500, code
`WORKFLOW_INSTANCE_CORRUPTED`, a `traceId` and no `details`. Nothing SHALL be written, stored or
deleted. The failure SHALL be logged exactly once, at `error`, by `DomainErrorFilter`.

#### Scenario: Each edit endpoint refuses a corrupt event

- **GIVEN** an event in the caller's tenant whose workflow row is corrupt
- **WHEN** a caller with `EditData`, admin included, sends a valid request to each of the five endpoints
- **THEN** each response is 500 with that code and no `details`, and contains no cause or workflow row id
- **AND** the event, its attachments, files, observations and audit log are unchanged
- **AND** each request logs exactly one line for the failure, at `error`, with its own `traceId`

#### Scenario: Two concurrent edits of a corrupt event

- **WHEN** two edit requests for the same corrupt event run at the same time
- **THEN** both responses are 500 with their own `traceId`, and nothing changes

#### Scenario: Another tenant's corrupt event is not found

- **WHEN** a caller in T1 sends any of the five requests for a corrupt event in T2
- **THEN** the response is 404, as for an unknown id, and no error-level line is logged

### Requirement: GET /hazardous-events/:id returns a corrupt event with a null status

`getById` SHALL call `GetHazardousEventByIdUseCase` with `onCorruptWorkflow: "degrade"`, stated
explicitly. A corrupt event SHALL answer 200 with the same properties as an event without a workflow
row, and `workflowStatus: null`. A client SHALL NOT be able to tell the two apart, and a null status is
no promise that an edit will be accepted.

#### Scenario: A corrupt event can be read

- **GIVEN** an event in the caller's tenant whose workflow row is corrupt
- **WHEN** a caller with `ViewData` requests it
- **THEN** the response is 200 with `workflowStatus: null` and the event's own data
- **AND** exactly one `warn` line carries the error, no error-level line is logged, and the body contains
  no cause

#### Scenario: Another tenant's corrupt event is not found

- **WHEN** a caller in T1 requests a corrupt event in T2
- **THEN** the response is 404 and nothing is logged at `warn` or `error`

#### Scenario: Concurrent reads of a corrupt and a valid event do not mix

- **WHEN** both events are requested at the same time
- **THEN** each response carries its own status, and only the corrupt event's `warn` is logged

### Requirement: DELETE /hazardous-events/:id treats a corrupt workflow like no workflow status

`DELETE /:id` SHALL answer an event whose workflow row is corrupt as it answers one with a `null`
status, like the web delete.

#### Scenario: Admin and data-validator can delete a corrupt event

- **WHEN** an admin or data-validator deletes a corrupt event with no dependents
- **THEN** the response is 204 and the event and its workflow row are gone
- **AND** exactly one `warn` line carries the error and no error-level line is logged

#### Scenario: A data-collector cannot delete a corrupt event

- **WHEN** a data-collector deletes a corrupt event
- **THEN** the response is 403, nothing is deleted, and exactly one `warn` line is logged

#### Scenario: Two concurrent deletes of a corrupt event

- **WHEN** two admins delete the same corrupt event at the same time
- **THEN** each response is 204 or 404, never 500, and the event is deleted once

#### Scenario: Another tenant's corrupt event is not found

- **WHEN** an admin in T1 deletes a corrupt event in T2
- **THEN** the response is 404 and nothing is deleted

### Requirement: An error envelope carries its request's traceId

For every error answered by `HazardousEventsController` or `DivisionsController`, the envelope's `traceId`
SHALL be the `traceId` of that request's context, the same value on every application log line of the
request.

#### Scenario: Hazardous events

- **WHEN** a request fails in a guard, a pipe, the multipart parsing or the use case
- **THEN** the envelope's `traceId` equals the request context's and that of every line the request logged

#### Scenario: Divisions

- **WHEN** `GET /divisions` fails in a guard, on an invalid query or in the use case
- **THEN** the envelope's `traceId` equals the request context's

#### Scenario: Two concurrent failures in different tenants

- **WHEN** two callers from T1 and T2 fail at the same time
- **THEN** the two `traceId`s differ, and each request's lines carry only its own id and tenant

## MODIFIED Requirements

### Requirement: Workflow Status Mutation Guards

`HazardousEventsController`'s endpoints SHALL apply these workflow rules:

- **Edits.** When an event's workflow status is `SUBMITTED`, `APPROVED` or `PUBLISHED`, `PUT /:id`,
  `POST /:id/spatial-observations`, `POST /:id/attachments/files`, `POST /:id/attachments/links` and
  `DELETE /:id/attachments/:attachmentId` SHALL answer `403 Forbidden` for every role, `admin` included.
  The use cases enforce this on the status alone (`isEditLocked`); the controller SHALL pass no role to
  them. The role is checked only by `@RequirePermission("EditData")`, before the use case runs. A refused
  edit SHALL NOT be logged at `warn` or `error`.
- **Delete.** For `DELETE /:id`, the controller SHALL pass the caller's role, and
  `isStatusAwareDeleteBlocked` SHALL decide: a `data-collector` gets `403 Forbidden` when the status is
  `PUBLISHED`, `APPROVED`, `SUBMITTED` or `null`; only `admin` and `data-validator` may delete events in
  those statuses, subject to dependent-record checks.

#### Scenario: A locked event refuses every edit endpoint

- **GIVEN** an event in the caller's tenant whose status is `SUBMITTED`, `APPROVED` or `PUBLISHED`
- **WHEN** an admin sends a valid request to each of the five edit endpoints
- **THEN** each response is 403 with code `FORBIDDEN` and no `details`
- **AND** the event, its attachments, files, observations and audit log are unchanged

#### Scenario: A refused edit is not logged

- **WHEN** an edit is refused with 403, by the guard or by the lock
- **THEN** nothing is logged at `warn` or `error` for it

#### Scenario: A data-viewer is refused at the edge, whatever the status

- **WHEN** a data-viewer, or a caller with no role, sends any edit or delete request for a `DRAFT` event
- **THEN** the response is 403, and no use case is called

#### Scenario: A data-collector cannot delete a locked event

- **WHEN** a data-collector deletes an event whose status is `SUBMITTED`, `APPROVED`, `PUBLISHED` or
  `null`
- **THEN** the response is 403 and nothing is deleted

#### Scenario: Another tenant's locked event is not found

- **WHEN** a caller in T1 sends any of these requests for a locked event in T2
- **THEN** the response is 404, as for an unknown id

#### Scenario: Two concurrent edits of a locked event are both refused

- **WHEN** two edit requests for the same locked event run at the same time
- **THEN** both responses are 403, and nothing changes

#### Scenario: Request validation comes before the lock

- **WHEN** a request for a locked event has a malformed id, an invalid body, no file or an oversized file
- **THEN** the response is the endpoint's existing 400, 422 or 413, and nothing changes

### Requirement: Audit Logging for Mutating REST Endpoints

All mutating (`POST`, `PUT`, `DELETE`) endpoints in `HazardousEventsController` SHALL record an entry in `audit_logs` under `table_name = "hazardous_event"`, `record_id = <eventId>`, `user_id = request.userId`, and `country_accounts_id = request.tenantId` with an `"API: "`-prefixed `action`:

- `POST /` → `"API: Create hazardous event"` (transactional with event insert)
- `PUT /:id` → `"API: Update hazardous event"` (transactional with event update)
- `DELETE /:id` → `"API: Delete hazardous event"` (transactional with event delete)
- `POST /:id/spatial-observations` → `"API: Record spatial observation"`
- `POST /:id/attachments/files` → `"API: Add file attachment"`
- `POST /:id/attachments/links` → `"API: Add link attachment"`
- `DELETE /:id/attachments/:attachmentId` → `"API: Delete attachment"`

#### Scenario: A mutating request is audited under the caller's user and tenant

- **WHEN** an authorized caller makes one successful request to each mutating endpoint
- **THEN** each writes its `"API: "`-prefixed `audit_logs` entry with the caller's user id and tenant id

### Requirement: POST /hazardous-events/:id/attachments/files Uploads a File Attachment

`HazardousEventsController` SHALL expose `POST /hazardous-events/:id/attachments/files` (`multipart/form-data`), validating `:id` via `HazardousEventIdParam` and delegating to `AddHazardousEventAttachmentUseCase`. It SHALL require the `file` field, validate file extension and max size (10MB), accept optional `title` (defaulting to original filename) and optional `tagIds` (level-2 sector UUIDs resolved server-side to `{ id, name }[]`), store the file under `uploads/tenant-{tenantId}/hazardous-event/{id}/`, and return `201 Created` with `HazardousEventAttachmentResponseSchema`.

#### Scenario: An uploaded file is stored under the caller's tenant and event

- **WHEN** an authorized caller uploads a supported file to a `DRAFT` event in their tenant
- **THEN** the response status is `201 Created`
- **AND** the file is stored under `uploads/tenant-{tenantId}/hazardous-event/{id}/`
