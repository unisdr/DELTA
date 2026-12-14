## Purpose

Specifies the workflow edit lock on `AddHazardousEventAttachmentUseCase`, the use case behind
`POST /:id/attachments/files` and `POST /:id/attachments/links`. It covers only the lock and the
corrupt-workflow refusal. The rest of the use case's behaviour is specified by `hazardous-events-controller`.

## ADDED Requirements

### Requirement: A locked event's attachments cannot be added, whoever asks

`AddHazardousEventAttachmentUseCase.execute(command)` SHALL refuse the call when the event's workflow
status is edit-locked (`isEditLocked`: `SUBMITTED`, `APPROVED` or `PUBLISHED`). It SHALL reject with
the `AuthorizationError` that `UpdateHazardousEventUseCase` uses: the message "Record cannot be edited
in its current workflow status" and the context
`{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`. The command carries no role, and no
command field or missing dependency SHALL let a caller skip the check.

A refused call SHALL make none of these calls: the sector (tag) lookup, `storeAttachmentFile`, `deleteAttachmentFile`, the
attachment insert and the audit record.

An event with status `DRAFT`, `REVISION_REQUESTED` or `REJECTED`, or with no workflow instance, SHALL
be handled as before.

#### Scenario: A locked event is refused

- **GIVEN** an event in `command.tenantId` whose status is `SUBMITTED`, `APPROVED` or `PUBLISHED`
- **WHEN** `execute(command)` is called, with no role anywhere in the command
- **THEN** it MUST reject with that `AuthorizationError`
- **AND** the event's attachment rows, its stored files and its audit log MUST be unchanged

#### Scenario: Unlocked statuses work as before

- **GIVEN** an event whose status is `DRAFT`, `REVISION_REQUESTED` or `REJECTED`, or that has no
  workflow instance
- **WHEN** `execute(command)` is called with a valid command
- **THEN** the attachment MUST be stored and returned, and audited when `auditAction` and
  `actingUserId` are given

#### Scenario: Two concurrent calls for a locked event are both refused

- **GIVEN** an event whose status is `PUBLISHED`
- **WHEN** two `execute` calls for it run at the same time
- **THEN** both MUST reject with `AuthorizationError`, and nothing is written, stored or deleted

### Requirement: The attachment refusal is reported after tenant scoping and before any other work

On a locked event, `execute(command)` SHALL report errors in this order: command-shape
`ValidationError`; `NotFoundError` for a missing or foreign event; the lock; everything else.

#### Scenario: Another tenant's locked event is not found, not forbidden

- **GIVEN** an event in tenant T2 whose status is `PUBLISHED`
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and no workflow read MUST be made

#### Scenario: The lock is reported before tag, link and file validation

- **GIVEN** an event whose status is `SUBMITTED`
- **WHEN** `execute` is called with an invalid tag id, an unsafe URL or an unsupported file extension
- **THEN** it MUST reject with `AuthorizationError`, not `ValidationError`

#### Scenario: A refused upload leaves no file

- **GIVEN** an event whose status is `APPROVED`
- **WHEN** `execute` is called with a file buffer
- **THEN** `storeAttachmentFile` MUST NOT have been called, so no file needs cleaning up

### Requirement: The attachment lock decision uses the status read at the start of the call

The status SHALL be read once per call, after the tenant-scoped event load. The use case has no
transaction, so a transition that commits after that read does not stop the call (design.md D4, D20,
Q20). A locked status visible to the read SHALL never let the call proceed.

#### Scenario: A call and a workflow transition race on the same event

- **GIVEN** an event whose status is `DRAFT`
- **WHEN** caller A runs `execute(command)` and caller B commits a transition to `SUBMITTED` at the
  same time
- **THEN** exactly one of these outcomes MUST happen:
  - A's read sees `SUBMITTED`: A rejects with `AuthorizationError` and changes nothing;
  - A's read sees `DRAFT`: A's attachment is stored, and the final state is "A's attachment,
    then B's submission"

### Requirement: A corrupt workflow refuses the new attachment

When the workflow read rejects with `WorkflowInstanceCorruptedError`, `execute(command)` SHALL reject
with that same error, in the lock's place in the error order, and make none of the calls listed for a
locked event. It SHALL NOT log. Corruption SHALL NOT be treated as "no workflow instance".

#### Scenario: A corrupt event is refused

- **GIVEN** an event in `command.tenantId` whose workflow row is corrupt
- **WHEN** `execute(command)` is called
- **THEN** it MUST reject with `WorkflowInstanceCorruptedError`, keeping its `cause`
- **AND** nothing is written, stored, deleted or logged

#### Scenario: Two concurrent calls for a corrupt event

- **WHEN** two `execute` calls for the same corrupt event run at the same time
- **THEN** both MUST reject with `WorkflowInstanceCorruptedError`, and nothing changes

#### Scenario: Another tenant's corrupt event is not found

- **GIVEN** a corrupt event in tenant T2
- **WHEN** `execute` is called with its id and `tenantId: T1`
- **THEN** it MUST reject with `NotFoundError`, and no workflow read MUST be made
