## UI governance and traceability metadata

```yaml
design-system:
  repository: https://github.com/unisdr/delta-design
  version-or-tag: v0.7.3
  commit: 9107103efc7b192c3aa898ba99a508da57988a09

feature-prototype:
  repository: https://github.com/unisdr/delta-feature-prototypes
  path: not-applicable
  commit: e24b8ad4dee319d5efa2a7c57fca30948f130bd0
  status: not-required
  exception-reason: "Explicitly approved human review exception (user, 2026-12-03, Q8 of ca-he-use-case-edit-lock, for the skipped-rows list): Hazardous Events keeps legacy styling until the HE UI upgrade (DEF-068); the only visual change is a skipped-rows list and one new message on the existing CSV import page"

ui-classification: legacy-exempt
```

Both pins were re-checked with `git ls-remote` on 2026-12-03: each is still HEAD. The version comes
from `_docs/design/tokens.css` line 1.

## Context

See proposal.md (Why) for the motivation. This section covers only the current state the design
depends on.

This section describes the code before 6n. For the code after the rebase onto 6f, see "State after the
6f rebase" at its end.

- **`UpdateHazardousEventUseCase.execute`** loads the event's `WorkflowInstance` at L250 via
  `GetWorkflowInstanceByEntityUseCase`.
  - It does this **before** `transactionRunner.run(...)`, on `command.tx` when the caller gave one.
  - The use case uses the result only for the returned `workflowStatus` and the
    `workflowStatusMissing` log flag. It never checks the lock.
  - It delegates a bundled spatial reading to `RecordSpatialObservationUseCase` inside its
    transaction (L381–390).
- **`RecordSpatialObservationUseCase.execute`** has no lock check today.
  - Its order is: `assertNonEmptyString` → tenant-scoped `findById` (`NotFoundError`) →
    `observationTime` shape check → `findValidDivisionIds` → `findSpatialObservationByTime` →
    entity construction → conflict rule → `saveSpatialObservation`.
  - Every call runs on `command.tx` when given.
  - It has no `ITransactionRunner`. Without `tx`, each statement autocommits.
  - Its injected dependencies are only `hazardousEventRepository` and `divisionRepository`
    (`HazardousEventsModule.server.ts` L161–172).
  - Its callers:
    - `CreateHazardousEventUseCase` (L286). It runs inside Create's transaction, **after**
      `InitializeWorkflowInstanceUseCase` has inserted the event's instance via
      `WorkflowInstance.createDraft` on the same `tx` (L264–269).
    - `UpdateHazardousEventUseCase` (L384).
    - The module export, which 6f's `POST /:id/spatial-observations` calls directly (since the rebase).
- **The lock** lives today in `application/editPolicy.ts` as `isStatusAwareEditBlocked(role, status)`,
  backed by a private `BLOCKED_STATUSES` set. It has two kinds of caller:
  - **Guards:** `requireStatusAwareEditPermission`, used by the `edit.$id.tsx` loader and action,
    and `importRowPolicy.checkUpdateRow`, used by the CSV import.
  - **UI gate:** the Edit link on `HazardousEventListPage`, reached through the client-safe
    re-export `presentation/web/isStatusAwareEditBlocked.ts`. The
    `hazardous-event-presentation-module-boundaries` spec requires that re-export to stay
    isomorphic (no `.server` suffix).

    `HazardousEventDetailPage` renders no Edit link and does not call the predicate, as checked in
    code on 2026-12-02. The module-boundaries spec still says it does. That text is stale and is
    not changed here.

- **The edit route** runs its guard in `requireEditableEvent` and only then calls the use case. The
  status it checks comes from a separate `GetHazardousEventByIdUseCase` read. That read happens
  outside the update's transaction, before form parsing and validator checks.
- **The CSV import:**
  - It reads the workflow status again on its own open transaction (`context.tx`) and runs
    `checkUpdateRow`.
  - It then calls `UpdateHazardousEventUseCase` with `tx: context.tx`, writing fields **before** any
    status change (`updateRow`: fields first, then `applyStatus`). So a row that changes fields and
    moves a DRAFT event to SUBMITTED is still checked against DRAFT, and the new use-case check
    agrees.
  - On the create path, `applyStatus` runs after `CreateHazardousEventUseCase` returns, so the nested
    spatial call still sees DRAFT.
  - `rowErrorForDomainError` (`importRowPolicy.ts`, about L344) maps every `AuthorizationError` to
    `status_not_permitted` / `approvalStatus`. That is the code for
    `ApplyImportedWorkflowStatusUseCase`'s own role refusal (its L97).
  - Other error kinds are already told apart by `err.context?.reason`, for example
    `STATUS_CHANGE_NOT_SUPPORTED` and `API_IMPORT_ID_CONFLICT` in `conflictCode`.
- **Transactions** come from `DrizzleTransactionRunner`. It calls `db.transaction(fn)` with
  Postgres's default isolation (READ COMMITTED), or opens a savepoint when an `outerTx` is given.
- **Workflow transitions** write only the `workflow_instance` row:
  - `ProcessWorkflowActionUseCase` and `ApplyImportedWorkflowStatusUseCase` both use
    `IWorkflowRepository.update` with an optimistic `expectedUpdatedAt`;
  - `ProcessWorkflowActionUseCase` does this outside any HE transaction.

  Neither touches the `hazardous_event` or `spatial_observation` rows.

- **Corrupt workflow rows.** `DrizzleWorkflowRepository.findByEntity` returns `null` for a row that
  fails `WorkflowInstance.create()`, against its spec, so the lock fails open on it (D12). The
  table's CHECKs cover only `entity_type` and `status`, so attribution pairs can be inconsistent.

- **Roles.** In `roles.ts`, only data-collector, data-validator and admin hold `EditData`.
  `canEditDataCollectionRecord` is legacy's rule, in legacy status strings.
- **Research basis:** the DE/DR roadmap, section "3c — Parent-record checks (tenant ownership +
  approval lock)" (`_docs/refactoring-plan/disaster-events/disaster-events-records-refactoring-roadmap.md`,
  researched 2026-11-30, approved 2026-12-01). Its concern table places:
  - **tenant ownership** at the tenant-scoped load (OWASP API1 BOLA guidance);
  - **role permission** at the application edge;
  - **the approval lock** in the domain, as a state rule answered the same way for every caller.

  3c cites:
  - Milan Jovanović on clean-architecture authorization, and on invariants belonging in the domain;
  - CodeOpinion on domain vs. application authorization;
  - "Authorization in use cases, not controllers";
  - Vaadin's DDD/hexagonal guide;
  - BOLA and Invicti guidance.

  This design relies on 3c's synthesis of those sources and did not re-read them. 3c itself notes
  that the OWASP API1 page must be read directly before DE's spec is approved. That obligation
  belongs to DE's 3c, not to 6n.

### State after the 6f rebase, before this round (read at `0262a453`, 2026-12-03)

6f (PR #866) shipped in `dev` before 6n. 6n was then rebased onto it (`0262a453`). What follows about 6f's
checks, role inputs and tests describes that commit; tasks 19 to 22 have since changed it (D20 to D26).

- **Controller.** `HazardousEventsController` accepts an API key or a session.
  `ApiKeyAuthGuard` sets `req.role` from the key owner's membership, so an API caller has a role.
  `PermissionsGuard` refuses a missing role, and any role without the required permission.
- **Every endpoint that can change an event after it is created:**

| Endpoint                                | `EditData` at the edge | Lock in the use case after this round |
| --------------------------------------- | ---------------------- | ------------------------------------- |
| `PUT /:id`                              | yes                    | Update (D3)                           |
| `POST /:id/spatial-observations`        | yes                    | RecordSpatialObservation (D10)        |
| `POST /:id/attachments/files`           | yes                    | AddHazardousEventAttachment (D20)     |
| `POST /:id/attachments/links`           | yes                    | AddHazardousEventAttachment (D20)     |
| `DELETE /:id/attachments/:attachmentId` | yes                    | DeleteHazardousEventAttachment (D20)  |
| `DELETE /:id`                           | yes                    | delete rule, unchanged (D22)          |

- `POST /` creates a new event, so there is nothing to lock. Its `causeId` may name a locked event; that
  writes an edge to the new event and changes no row of the cause, as in the web form.
- `GET` endpoints and `DivisionsController` (GET only) write nothing. No other CA endpoint writes HE data.
  Legacy routes and the legacy API (`api+/hazardous-event+`) write the same table without this lock: see
  Risks.
- **6f's checks were opt-in.** They ran only when the caller passed `actingUserRole` and the optional
  workflow dependency was present. Update ran 6n's check and then 6f's; 6f's could refuse nothing that
  6n's check and `EditData` had not refused, because its only extra clause was `data-viewer`.
- **No caller relied on the role check.** Only the controller passed `actingUserRole` to these use cases.
  The `he-preview` edit route and the CSV import never do: their `actingUserRole` goes to
  `composeWorkflowAction` and `ApplyImportedWorkflowStatusUseCase`, which keep it. The web delete route
  calls Delete without a role.
- **Tests.** No unit test existed for the two attachment use cases, and no test passed `actingUserRole` to
  an HE write use case directly. Only `HazardousEventsController.test.ts` covered 6f's checks, over HTTP.

**Unrelated changes in `dev`, checked against 6n's specs (none needs a change):**

- `getUserRoleFromSession` and `ApiKeyAuthGuard` now give no role, or 403, for an inactive country
  account. The "no `EditData`: 403" scenarios still hold.
- `SessionAuthGuard` refuses a session that still owes its TOTP step, and a session with no role.
- `_authenticated.tsx` returns only safe user fields. HE routes call `requireUser` themselves.
- CSRF and session rotation touch no HE route. Tenant scoping in the legacy models does not change which
  columns they write.

## Goals / Non-Goals

**Goals:**

- Make HE's four use cases that change an existing event's data the authority for the approval lock, so
  that every caller gets the same lock, whatever role it carries or omits. Those are
  `UpdateHazardousEventUseCase`, `RecordSpatialObservationUseCase`, `AddHazardousEventAttachmentUseCase`
  and `DeleteHazardousEventAttachmentUseCase`.
- Keep one definition of "which statuses lock", shared by the use cases, the guards and the list
  page's UI gate.
- Keep the existing guards as they are, so users see the same messages and CSV codes. A
  write-raised lock refusal in CSV reports the same `not_editable` code as the guard.
- Fail closed when the workflow row cannot be trusted: no write, while reading, export, delete and the
  import of other records keep working.

**Non-Goals:**

- Changing who may edit. Role permission stays at the edge.
- Delete's role rule, the workflow transition rules, 6f's HTTP contract beyond the cases specified here,
  and DE/DR code.
- Repairing corrupt workflow rows, or finding how they came about.
- Making the lock check fully serializable against concurrent workflow transitions. This is a known
  limitation (D4).

## Decisions

### D1 — `isEditLocked(status: Status | null): boolean` in `validation-workflow/domain/EditLock.ts`

New file `app/domains/validation-workflow/domain/EditLock.ts` exports
`isEditLocked(status: Status | null): boolean`.

- **Exhaustive table.** It is backed by a private `Record<Status, boolean>` table, so a new `Status`
  value fails `tsc` until someone decides its lock state. This follows the same
  exhaustive-`Record<Status, …>` pattern as `REQUIRED_SET` and `REQUIRED_NULL` in
  `WorkflowInstance.ts`.
- **Null handling.** `null` returns `false` (DEF-031: no instance means editable, as today).
- **Imports.** It imports only `type Status` from `./WorkflowInstance`, so it carries no runtime
  dependency and stays client-safe.
- **Exports.** No new type is exported.

Why validation-workflow's domain: `WorkflowInstance` owns `Status` and its transitions, and the lock
is a property of that state (DE/DR 3c). HE's `domain/CausalChain.ts` is the precedent for a pure,
framework-free rule exported as a function instead of an entity method.

Alternatives considered:

- **A method on `WorkflowInstance`** (`instance.isEditLocked()`). Rejected: the no-instance case
  (`null`) is a real input (DEF-031). The list page's UI gate also holds only a `Status` from the
  list DTO, not an entity.
- **Keep the rule in HE's `editPolicy.ts`.** Rejected: it is a workflow-state rule. DE/DR will need
  the same answer (see Q4), and a role-free caller cannot reach it without passing a fake role.
- **Name it `RecordLock.ts`, as DE's 3c does.** Rejected for this domain: in validation-workflow the
  thing being locked is editing, and "record" is legacy's term.

### D2 — `isStatusAwareEditBlocked` delegates its status part, keeps its role part

`application/editPolicy.ts` becomes
`role === "data-viewer" || isEditLocked(workflowStatus)`, and `BLOCKED_STATUSES` is deleted.

- **Signature unchanged.** The signature, the re-export in
  `presentation/web/isStatusAwareEditBlocked.ts`, and every caller stay as they are.
- **Client-safe.** `editPolicy.ts` already imports from validation-workflow (the `Status` type and
  `isWorkflowActionAuthorized`), so the new import adds no new cross-domain edge. `EditLock.ts`
  stays client-safe because of D1's type-only import.
- **Why keep the role part.** The intent says the role part stays. Removing the `data-viewer` clause
  is out of scope (Q6).

### D3 — Two checks in `UpdateHazardousEventUseCase`: early outside the transaction, authoritative inside it

**Decided by the human (Q1): keep two status reads.**

- **Early check.** The existing read at L250, before the transaction, is followed immediately by
  `assertNotEditLocked(existingWorkflow, existingEvent.id)` (D5).
  - This makes the lock win over the taxonomy, crosswalk and cause validations that run before the
    transaction (spec: "Tenant scoping and command validation are reported before the lock; the lock
    before field validation").
  - It also avoids those reads for a refused call.
- **Authoritative check.** The first statement inside the `transactionRunner.run` callback
  re-reads the status with `getWorkflowInstanceByEntityUseCase.execute({ ..., tx })` and calls the
  same helper. It runs before `resolveAttachmentsForWrite`, because `promote()` has storage side
  effects that a later throw would orphan.
- **Return value.** The callback returns the instance it read. The returned `workflowStatus` and
  the `workflowStatusMissing` log flag use that in-transaction read.

HE precedent: `DeleteHazardousEventUseCase` does the same thing. It runs an unlocked `findById`
before the transaction for fast failure, then a `findByIdForUpdate` inside it as the authoritative
read. The "presentation guard plus authoritative use-case check" pairing is also used by
`isWorkflowActionAuthorized`, which is shared by `requireWorkflowActionAuthorized` and
`ProcessWorkflowActionUseCase`.

With a caller `tx` (the CSV import), both reads run on the same transaction. That costs one extra
indexed read per changed row.

Alternative considered and rejected by the human: a single read inside the transaction only. A
locked event with, say, a stale `causeId` would get a `NotFoundError` or `ConflictError` instead of
403, and four reads would run before the refusal.

### D4 — What "inside the transaction" guarantees, and the known limitation

PostgreSQL documents its default isolation level (§13.2.1, Read Committed) this way:

- a plain `SELECT` "sees only data committed before the query began";
- a `SELECT … FOR UPDATE/FOR SHARE` that finds a row a concurrent transaction is updating "will wait
  for the first updating transaction to commit or roll back … it is the updated version of the row
  that is locked and returned" (https://www.postgresql.org/docs/17/transaction-iso.html).

`findByEntity` is a plain read, so after this change:

- **Closed.** The window between the edit route's status read (in `requireEditableEvent`, before
  form parsing and validator lookups) and the write. The use case re-reads inside its transaction
  immediately before its first side effect. This is the "edit half of 6l known limitation C".
- **Known limitation (decided by the human, Q3: deferred).** A workflow transition can commit
  _after_ the in-transaction read and _before_ the write commits. The two transactions touch
  different rows, so neither blocks the other, and the write commits. This applies equally to
  `RecordSpatialObservationUseCase`, and without `tx` it has no transaction at all, so the window is
  between its status read and its save.
  - **Why this is acceptable:** the outcome is one a serial execution could produce ("edit, then
    transition"). The transition use cases read only the `workflow_instance` row, never the event or
    observation rows the edit wrote.
  - **What it guarantees:** the edit is not lost, and no locked status that was visible to the read
    is ever acted on.
  - **Remaining risk:** human-level. A reviewer may approve content they did not see.
  - **For the CSV import** the window runs from a row's status read to the whole file's commit.
- **Exception: the nested spatial read comes after `promote()`.** When an update adds a File attachment
  and a spatial reading, a transition (or corruption) that commits between Update's in-transaction read
  and the nested read refuses the update after the file was promoted. The database rolls back and no
  locked status is acted on, but the promoted file is orphaned and its staged copy is gone. Any failure
  after `promote()` already has this effect (for example a duplicate `observationTime`). Accepted by the
  human on 2026-12-03 (Gate 10 F2); the deferred locking read would close it.
- **Full closure** would need a locking read: `SELECT … FOR SHARE` on `workflow_instance`, through a
  new `IWorkflowRepository` method. A transition already in progress would then make the write wait
  and see the new status. It is **not in 6n**. It is to be decided together with:
  - delete (6l limitation C, delete half);
  - 6m's transitions, which would need to take the matching lock;

  so that edit, delete and transitions get one consistent locking scheme.

Each spec's concurrent-callers scenario states exactly this guarantee: either refused with nothing
written to the database, or committed as edit-then-transition.

### D5 — One shared refusal: `application/assertNotEditLocked.ts`

New file `app/domains/hazardous-events/application/assertNotEditLocked.ts` exports two things:

- `EDIT_LOCKED`: a string constant, the `reason` discriminator.
- `assertNotEditLocked(workflow: WorkflowInstance | null, hazardousEventId: string): void`. It
  throws an `AuthorizationError` when `isEditLocked(workflow?.status ?? null)`. The message is
  "Record cannot be edited in its current workflow status", and the context is
  `{ reason: EDIT_LOCKED, hazardousEventId, workflowStatus }`.

Details:

- **One helper for all checks.** Both of Update's checks and `RecordSpatialObservationUseCase`'s
  check call it. The message, the context shape and the reason therefore cannot drift between the
  use cases (one of the human's requirements for Q7). The attachment use cases call it too (D20).
- **Placement.** It lives in HE's `application/`, next to `assertNonEmptyString.ts` and
  `attachmentInputPolicy.ts`, which are the precedents for small shared application-layer
  assertions. It is not in validation-workflow, because the error's context names the HE event.
  The precedents for a `reason` constant are `API_IMPORT_ID_CONFLICT` (HE ports) and
  `STATUS_CHANGE_NOT_SUPPORTED` (validation-workflow errors), both read through
  `err.context?.reason`.
- **Message.** It is the same message `requireStatusAwareEditPermission` throws, so all callers
  report the lock the same way. `AuthorizationError` carries `statusHint 403`, and
  `DomainErrorFilter.server.ts` sends `exception.statusHint` as the HTTP status (in its `DomainError` branch, L92). That is
  relevant for 6f, and no change is needed.
- **Context fields.** There is no `tenantId`, because the caller already has it. The status is
  included. That reveals nothing to a caller who owns the event, and a foreign event is
  `NotFoundError` first anyway.
- **No refusal log in the use cases.** A 403 is an expected outcome (D12). The web route and
  `DomainErrorFilter` return it unlogged, and the CSV import reports it as a row error (Q5, Q22).

### D6 — Visible behaviour of existing callers

This section covers a readable or missing workflow row. D12 to D18 cover a corrupt one.

- **Edit route: unchanged.**
  - `requireEditableEvent` refuses a locked event before the use case is called, so the existing
    route tests stay green unchanged. One example is "blocks the action, without calling
    `UpdateHazardousEventUseCase.execute`, when workflowStatus is SUBMITTED".
  - The use-case check can only fire on the route when the status changes between the guard and the
    write.
  - The route then responds through `throwHazardousEventLoaderError(AuthorizationError)`, with the
    same 403 `FORBIDDEN` shape the guard produces. Before this change, that race would have written
    the edit.
- **CSV import: unchanged except in the race.** `checkUpdateRow` refuses a locked event
  (`not_editable`) on the same transaction just before the call, so a write-raised lock refusal
  happens only if a concurrent commit lands between those two reads. With D11, that refusal is also
  reported as `not_editable`, and the file rolls back.
- **List page: unchanged.** It calls only `isStatusAwareEditBlocked`, which returns the same values
  (spec: `hazardous-event-edit-policy`).
- **Create: unchanged.** See D10. The nested spatial check always sees the DRAFT instance that
  Create inserted.

### D7 — Where the parity test lives

The parity test goes in `app/domains/hazardous-events/application/editPolicy.test.ts`, colocated
with the existing `isStatusAwareEditBlocked` table (HE colocates unit tests).

- **Iteration.** It iterates `Object.keys(roles)` and `STATUS_VALUES`, plus `null`.
- **Imports.** It imports `roles` and `roleHasPermission` from `~/frontend/user/roles` in the test
  only.
  - Production application code keeps not importing `roles.ts`; today only HE presentation files
    do.
  - HE has no precedent for an application-layer test importing `roles.ts`. It is acceptable here
    because the test exists to pin the edge rule against the domain rule.
- **Second assertion.** It pins the `EditData` holders to exactly
  `["admin", "data-collector", "data-validator"]`, sorted, so a role change forces the split to be
  re-examined.

### D8 — Test infrastructure

- **Update unit tests (`UpdateHazardousEvent.test.ts`).**
  - The harness's existing `seedWorkflows` in-memory fake covers the locked-status, no-side-effect
    and precedence scenarios.
  - The "becomes locked before the transaction reads it" scenario and the race scenario need a
    workflow-lookup fake that can return a different instance on the second call, and that records
    `tx`. That is a small extension of the existing `FakeWorkflowRepository`.
  - "No side effect" is asserted with the existing call-recording fakes.
- **Spatial unit tests (`RecordSpatialObservation.test.ts`).**
  - The harness gains a workflow-lookup fake. It defaults to "no instance", so every existing test
    keeps passing unchanged.
  - New cases cover each locked status, precedence, and `tx` threading to the lookup.
  - They also cover the race as a deterministic interleaving: the lookup sees DRAFT and the save
    proceeds, or it sees SUBMITTED and nothing is saved.
- **CSV mapping unit test (`importRowPolicy.test.ts`).**
  - An `AuthorizationError` with `reason: EDIT_LOCKED` maps to `not_editable`.
  - The existing generic `AuthorizationError` case keeps `status_not_permitted` / `approvalStatus`.
- **PGlite (`test:run2`):**
  - **`UpdateHazardousEventUseCase.test.ts`:** each locked status is refused with the row, audit log
    and attachments unchanged; a caller `tx` that moved the status to SUBMITTED is refused; another
    tenant's PUBLISHED event gives `NotFoundError`.
  - **New `RecordSpatialObservationUseCase.test.ts`:**
    - each locked status is refused and no observation row is added;
    - a caller `tx` that moved the status to SUBMITTED is refused;
    - a DRAFT event and a no-instance event are recorded;
    - `CreateHazardousEventUseCase` with a `spatialObservation`, against the real lookup, still
      records it (the new event is DRAFT);
    - `UpdateHazardousEventUseCase` with a `spatialObservation` on a DRAFT event, wired to the real
      `RecordSpatialObservationUseCase`, still records it (the nested check passes).
  - **The CSV race,** in `ImportHazardousEventsCsvReviewFixes.test.ts`:
    - `buildCsvHarness` gains an optional override for the import use case's own workflow lookup;
      default behaviour is unchanged;
    - the override delegates to the real lookup, then moves the event's instance to SUBMITTED on
      the same `tx`;
    - this stages "a commit landed between `checkUpdateRow`'s read and the write" on one
      connection;
    - the row must report `not_editable`, and the file must roll back.
  - PGlite runs one connection, so a real two-connection race cannot be staged. The fake
    interleavings above cover it. A real-DB (`test:run3`) race test is not added.
- **Existing tests whose expectations encode the bypass or the old shape (to correct):**
  - In `UpdateHazardousEvent.test.ts`, "returns a HazardousEventDto reflecting the merged,
    persisted state and the existing, unmodified workflowStatus" (about L1938) seeds `SUBMITTED` and
    expects success. Reseed it with `REVISION_REQUESTED`.
  - In the same file, "reads the WorkflowInstance by entityType HE" (about L1971) expects exactly
    one lookup. It now expects two (D3).
  - In `HazardousEventsModule.test.ts`, "RecordSpatialObservationUseCase resolves with its two
    dependencies correctly positioned (no logger)" (about L282) now covers three, including
    `getWorkflowInstanceByEntityUseCase`.
  - `RecordSpatialObservation.test.ts`'s harness (L283) and `hazardousEventCsvTestHarness.ts`
    (L198) construct the use case by hand, so they pass the new lookup.

### D9 — Form-CSV-API pipeline and UI

- **fieldsDef:** no impact. No legacy model or `fieldsDef` is touched.
- **ui-classification:** `legacy-exempt`, since 2026-12-03. Tasks 2 to 8 change no presentation file;
  D18 changes the CSV import page, so Gate 9 applies. Metadata is at the top of this file.
- **DB migration:** none.

### D10 — `RecordSpatialObservationUseCase` enforces the lock (decided by the human, Q7)

- **Dependency.** A new third constructor parameter,
  `getWorkflowInstanceByEntityUseCase: Pick<GetWorkflowInstanceByEntityUseCase, "execute">`. This is
  the same type and injection token `UpdateHazardousEventUseCase` uses.
  `HazardousEventsModule.server.ts` adds `GetWorkflowInstanceByEntityUseCase` to the provider's
  `inject` list, which the module already imports for Update and GetById.
- **Position.** Right after the tenant-scoped `findById`, call
  `getWorkflowInstanceByEntityUseCase.execute(...)` for the event (`entityType: "HE"`) with
  `tx: command.tx`, then `assertNotEditLocked(...)`. Error order:
  1. command-shape `ValidationError`;
  2. `NotFoundError`, which never reveals a foreign event;
  3. the lock;
  4. `observationTime` validation, division lookup, the duplicate-time `ConflictError`, and the save.

  This mirrors Update's precedence (D3).

- **One read.** The use case has no transaction of its own (it has no `ITransactionRunner`). It
  runs on the caller's `tx` or autocommits. A second read would add nothing without a transaction,
  and with `tx` the single read already shares the save's transaction. The D4 known limitation
  applies.
- **Create caller, confirmed from code.** `CreateHazardousEventUseCase` calls it at L286. That is
  inside its transaction and after `initializeWorkflowInstanceUseCase.execute({ ..., tx })`
  (L264–269), which inserts `WorkflowInstance.createDraft(...)` (`InitializeWorkflowInstance.ts`
  L28). The lookup on the same `tx` therefore always sees DRAFT, so a new event is never locked.
  The CSV create path applies a non-draft status only after Create returns (`createPathRow`).
- **Nested check from Update: always check (recommended and specified).**
  - Update has already refused a locked status on the same `tx` before it delegates. The nested
    read is therefore redundant in the normal case, at the cost of one indexed read. It is a third
    read, after `promote()`: see D4's exception.
  - Reasons to keep it:
    1. `RecordSpatialObservationUseCase` is exported and independently reachable (6f). Any "skip"
       mechanism would be a command flag (for example `skipLockCheck`) that every caller can set.
       That re-creates exactly the per-caller bypass 6n removes.
    2. The rule is then local and auditable: this use case refuses locked events, with no condition
       on who called it.
    3. No existing test contract breaks. Update's and Create's unit tests, and Update's PGlite
       harness, use a fake `recordSpatialObservationUseCase` (`Pick<..., "execute">` / `vi.fn()`),
       so their call counts are unaffected. The only edits are the two hand-built constructors and
       the module-wiring assertion (D8), which are wiring, not behaviour.
  - Alternative rejected: an internal no-check variant for nested callers. It would add a second
    entry point with weaker guarantees, for the saving of one read.

### D11 — CSV maps a write-raised lock refusal to `not_editable` (decided by the human, Q2)

`rowErrorForDomainError`'s `AuthorizationError` branch first checks
`err.context?.reason === EDIT_LOCKED` and returns `{ code: "not_editable" }`. There is no column,
matching `checkUpdateRow`'s own `not_editable`. Every other `AuthorizationError` keeps
`{ code: "status_not_permitted", column: "approvalStatus" }`, which covers
`ApplyImportedWorkflowStatusUseCase`'s role refusal.

This follows the existing `reason`-discriminator pattern in `conflictCode`. `importRowPolicy.ts`
imports `EDIT_LOCKED` from `../assertNotEditLocked`. No new `RowErrorCode` is needed:
`not_editable` already exists.

### D12 — `findByEntity` fails closed: `WorkflowInstanceCorruptedError` (decided by the human, 2026-12-03)

**The defect.** `workflow-repository-port` requires `findByEntity` to reject for a row that fails
`WorkflowInstance.create()`. Commit 4b29f63c changed the code to warn and return `null`, and changed
the test, but not the spec. `null` means "no instance, editable" (DEF-031, D1), so the lock fails
open on such a row. `findByEntityIds`'s skip rule was written for a list page that only displays a
status. It does not transfer to a read that decides authorization.

**The change.**

- New class in `validation-workflow/application/errors/WorkflowInstanceErrors.ts`:
  `WorkflowInstanceCorruptedError extends DomainError`, constructor
  `(entityId, entityType, options?: ErrorOptions)`, `code = "WORKFLOW_INSTANCE_CORRUPTED"`,
  `statusHint = 500`, `context = { entityId, entityType }`, `i18nKey = "common.error.generic_retry"`,
  and that key's English text as its message.
- `DomainError`'s constructor gains an optional fourth parameter `options?: ErrorOptions`, passed to
  `super(message, options)`. It is additive. `tsconfig.json` targets ES2022 with the ES2022 lib, so
  `cause` is native and typed; today the constructor drops it. No subclass overrides it except
  `NotFoundError` and its subclasses, which pass no options.
- `DrizzleWorkflowRepository.findByEntity` maps only a `ValidationError` from
  `WorkflowInstance.create()` to the new error, with the original as `cause`. **It does not log**
  (Q12). Anything else propagates unchanged.
- **`cause` reaches the log and never the client.** `PinoLogger`'s `err` serializer already serializes
  the `cause` chain (`serializeLogError`), for a line that puts the error under `err`. Both envelopes
  copy only `code`, `message` and `toErrorResponseDetails`, and no error object is returned as data.
- `IWorkflowRepository.findByEntity` keeps its signature. Its doc comment states that `null` means
  only "no row".
- `findByEntityIds` is unchanged: it skips and logs at `warn`. The list may therefore still offer
  Edit; the edit route refuses (D15).

**Basis.**

- OWASP, Fail Securely: security checks "should all return false if there is an exception during
  processing" (https://owasp.org/www-community/Fail_securely, which redirects to
  https://community.owasp.org/Fail_securely, read 2026-12-03).
- OWASP Top 10:2025 A10, Mishandling of Exceptional Conditions, maps CWE-636 and describes rolling
  back the whole transaction as "failing closed"
  (https://top10.owasp.org/2025/A10_2025-Mishandling_of_Exceptional_Conditions, read 2026-12-03).
- CWE-636, Not Failing Securely: on an error the design falls "back to a state that is less secure
  than other options" (https://cwe.mitre.org/data/definitions/636.html, read 2026-12-03).
- ADR-003: errors are thrown, infrastructure maps to domain errors (Rule 2), and internals stay
  server-side (Rule 4).
- ADR-004, "Error Handling Rules": log or throw, never both; repositories wrap and rethrow without
  logging; the code that decides the error's fate logs it exactly once; a swallowed error is a `warn`.

**How the two ADRs fit; ADR-003 Rule 6 needs no change (Q12).** Rule 6 logs operational errors at
`warn`: outcomes the code was designed for. ADR-004 then sets the level by what happened to the
failure, and leaves it to the boundary (its rule 4). When the page or the file carries on, the failure
was tolerated: `warn`. When it ends as a 5xx, or rolls a file back, something is broken and a human
must act: `error`. A 403, 404, 409 or 422 is an expected outcome and stays unlogged at the edge.

**Alternatives rejected.**

- **A `null` sentinel, or keeping `null`.** It is the fail-open defect. Every caller would have to
  know that some nulls are not nulls.
- **Plain `ValidationError`.** It is a 422 and blames the request. The edit action would look for a
  form field, and the CSV import would report `validation`.
- **409 / `ConflictError`.** It tells the user to reload and retry, which cannot help. Existing
  `instanceof ConflictError` branches (delete messages, cause errors, `conflictCode`) would misreport
  it.
- **`NotFoundError`.** The record exists, and `rowErrorForDomainError` would report `not_found`.

### D13 — Error surfaces and logging, as checked in code

| Surface                                        | Behaviour with the new error                                                                                                     | Change                                     |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| `throwHazardousEventLoaderError`               | `DomainError` branch: 500 envelope, its code, no `details` (`toErrorResponseDetails` returns only a `ValidationError`'s `field`) | logs `error` once when `statusHint >= 500` |
| `mapRouteErrorToView` / error boundary         | 500 is the `unexpected` kind: translated "Something went wrong" copy and the trace id; server text is never rendered             | none                                       |
| `DomainErrorFilter` (NestJS)                   | `DomainError` branch: status 500, message translated only through `i18nKey`                                                      | logs `error` once when `statusHint >= 500` |
| `mapDeleteErrorToMessageKeys`                  | returns `null` for it, so it would become the error boundary; not reachable through GetById (D16)                                | none                                       |
| `rowErrorForDomainError`                       | today falls through to `validation`                                                                                              | explicit branch (D17)                      |
| `GetWorkflowInstanceByEntityUseCase`           | pass-through; has no logger                                                                                                      | none                                       |
| `CreateHazardousEventUseCase`                  | never calls `findByEntity` itself; its cause check uses only HE's `findById`                                                     | none                                       |
| Create's nested spatial call                   | reads the DRAFT row inserted on the same `tx`                                                                                    | none (D10)                                 |
| `FindValidatorCandidates`, list, picker, `new` | do not use `findByEntity` (`new`'s parent prefill uses GetById, D14)                                                             | none                                       |
| NestJS controllers                             | 6f's controller, through `DomainErrorFilter`: 500 for the five edit endpoints                                                    | GET and delete: D22, D23                   |
| `composeWorkflowAction`                        | catches every error, logs one `warn` with `err`, returns `failed`                                                                | none; see below and Q15                    |

**Where each failure is logged.** Exactly once, by the code that decides its fate (ADR-004):

| Path                                                             | Decided by                       | Line                                            |
| ---------------------------------------------------------------- | -------------------------------- | ----------------------------------------------- |
| Detail page; `new`'s parent prefill                              | GetById catch                    | one `warn` `hazardous_event.workflow_corrupted` |
| Edit loader and action                                           | `throwHazardousEventLoaderError` | one `error` (D15, Q18)                          |
| Update or its nested spatial call, from the edit action          | `throwHazardousEventLoaderError` | one `error`                                     |
| Delete route, allowed or 403                                     | GetById catch                    | one `warn`; the 403 is returned data, unlogged  |
| CSV row skipped                                                  | `updateRow` catch                | one `warn` per row                              |
| CSV file rolled back, including nested spatial and `applyStatus` | `execute`, after the rollback    | one `error` (D17)                               |
| `ProcessWorkflowAction` through `composeWorkflowAction`          | that helper's catch              | its existing `warn` only                        |
| `getRecordDisplayName` (GetById)                                 | GetById catch                    | one `warn`; see Q19                             |
| API edit: `PUT`, spatial, attachment add or delete               | `DomainErrorFilter`              | one `error`                                     |
| API `GET /:id`                                                   | GetById catch                    | one `warn` (D23)                                |
| API `DELETE /:id`, allowed or 403                                | Delete use case catch            | one `warn` (D22)                                |
| List page                                                        | `findByEntityIds`                | its existing `warn`, unchanged                  |

- Repositories and use cases that let the error through log nothing.
- **Threshold.** No production `DomainError` has a `statusHint` of 500 or above today (grep of `app/`;
  only a unit-test double in `DomainError.test.ts` does), so the new branch changes nothing else.
- **Trace id.** The helper computes the envelope's `traceId` once and logs the same value as an
  explicit field; so does the filter. An explicit field wins over Pino's `contextMixin`
  (`defaultMixinMergeStrategy` assigns the log object over the mixin). On NestJS the line therefore
  matches the response. Since Q21 the filter takes the context's id, so the request's other lines match
  too (D26).
- **Filter logger.** The new line uses `getPinoLogger()`, because the filter's isolated tests register
  it without other providers. The existing `console.error` branch is not rewritten; it logs the same id
  as the body (D26).
- `throwNoticeLoaderError` is not changed: no notices path can raise this error.

**`composeWorkflowAction`.** If the row became corrupt between the save and the transition, the user is
redirected to `edit/<id>?partial=…`, where D15 refuses with the 500 page. That is a new request with
its own single `error` line. The save is kept.

**Initialization and post-write `create()`.** `insert()` and `update()` also call
`WorkflowInstance.create()` on the returned row. They write an entity that already passed `create()`,
the migrations contain no trigger on `workflow_instance`, and `update()` sets every attribution,
status and timestamp column that `create()` checks except the immutable identity and `createdAt`. A
failure there needs a database-side change to the row being written, so both stay unchanged (Q14).

### D14 — The detail page opens; GetById catches only this error

- `HazardousEventDetailDto` and `toHazardousEventDetailDto` are unchanged. A corrupt row resolves
  `workflowStatus: null`, so the detail loader data does not distinguish corrupt from missing.
- `GetHazardousEventByIdUseCase` wraps only its workflow lookup in a `try`. It catches only
  `WorkflowInstanceCorruptedError` and rethrows anything else, like its existing `NotFoundError`
  catches. The lookup comes after the tenant-scoped `findById`, so a foreign event stays
  `NotFoundError`.
- **Logging.** The catch logs one `warn` `hazardous_event.workflow_corrupted` with the event id, tenant
  and `err`. The existing single `info` outcome line stays, with the log field
  `workflowInstanceCorrupted: true`, computed locally in the use case, instead of
  `workflowStatusMissing`, and no `err`. They record two things: a swallowed failure, and
  the use case's outcome ("Log at Boundaries"). The `warn` is not folded into the outcome line, because
  a later lookup may still throw, and the corruption would then go unlogged.
- **`onCorruptWorkflow?: "degrade" | "reject"`** on the query, default `"degrade"`. `"reject"` lets the
  error through unlogged. Only `requireEditableEvent` (D15) uses it (Q18).
- The page shows the existing `status.missing` indicator. No presentation file changes.
- This replaces decision 4's DTO flag, with the human's approval (Q18).

Alternative rejected: an error page for the detail view. Reading a record is safe, and it is how a
user identifies the record to report.

### D15 — The edit route refuses before the form opens

`requireEditableEvent`, shared by the loader and the action, calls GetById with
`onCorruptWorkflow: "reject"`. Its existing `catch` hands the error to
`throwHazardousEventLoaderError`, which logs it once at `error`, with its real `cause`, and gives the
same 500 envelope as the use case's own error. This replaces decision 4's mechanism, a
DTO flag, with the human's approval (Q18, 2026-12-03): the flag would have logged GetById's `warn` and
then a second line for a rebuilt, cause-less error. `EditData` and `NotFoundError` still come first. The use-case checks stay the
authority for a row that becomes corrupt later.

### D16 — The web delete is unchanged (verified in code)

This covers the web path. 6f added a second path, with a role; D22 covers it.

`delete.$id.tsx` reads the status through GetById with the default `"degrade"`, which resolves `null` (D14), the value it gets
today. `isStatusAwareDeleteBlocked` refuses `null` for data-collector and allows admin and
data-validator. `DeleteHazardousEventUseCase` and `DeleteWorkflowInstanceUseCase` never rebuild the
instance. Without D14's catch, admins could no longer delete a corrupt record. Regression tests pin
this.

### D17 — CSV import: skip the row before any write, roll back after

- **Where.** `updateRow` wraps only its own `getWorkflowInstanceByEntityUseCase.execute` call. On
  `WorkflowInstanceCorruptedError` it returns the outcome `skipped`. This point is after the
  unchanged check and before any use case is called, so nothing has been written for the row.
- **Why the transaction survives.** The `SELECT` succeeded; the error is thrown in JavaScript
  afterwards. PostgreSQL does not mark the transaction as aborted.
- **Anything thrown from a use case rolls back.** Update, the spatial use case and
  `ApplyImportedWorkflowStatus` may have written before they throw, and the import cannot tell. The
  error reaches `writeRows`, and `rowErrorForDomainError` maps it to a new row code
  `workflow_corrupted`, with no column (Q10).
- **Precedence.** The skip precedes every rule of `checkUpdateRow` and the attachment rules (Q9).
- **Types.**
  - `HazardousEventCsvRowErrorCode` gains `"workflow_corrupted"`.
  - New `HazardousEventCsvSkippedRow = { line: number; code: "workflow_corrupted" }`.
  - The `ok: true` result gains `skippedCount: number` and
    `skippedRows: HazardousEventCsvSkippedRow[]`, capped at `MAX_REPORTED_CSV_ERRORS`.
  - The row loop's outcome type gains `"skipped"`. `Counts` keeps its three counters.
- **All rows skipped.** `ok: true` with zero counts and every line listed. The file was processed
  without an error, and `ok: false` would claim a rejected file. The page then shows "0 … created"
  and the skipped list.
- **Rejected file.** It carries no skipped rows, because nothing was imported.
- **Logging a skip.** `updateRow`'s catch logs one `warn` `hazardous_events.csv_row_skipped` at once,
  with the line, event id and `err`. 250 skipped rows give 250 lines: each names a record to repair,
  the file is bounded at 10 MB, and the 200 cap protects the page, not the log. The lines remain if the
  file later rolls back, like the per-event `created` lines; only `csv_imported` marks a commit.
  Logging them after the commit was rejected, because a rollback would lose them.
- **Logging a rollback.** `CsvRowRejected` gains an optional `cause` (native `ErrorOptions`), set by
  `writeRows`. After the rollback, `rejected` writes its one `csv_import_rejected` line at `error` with
  `line` and `err` when the cause is `WorkflowInstanceCorruptedError`, instead of at `info`. One line
  serves as both the outcome and the failure.
- **Log.** `hazardous_events.csv_imported` gains `skipped`. `csv_import_rejected` keeps its fields; its
  level changes only for a corruption rollback.
- **Parents.** A row may name a skipped event as `parent`. Cause validation reads the stored event
  (`findById`, `findReachableEdgesFrom`) and never its workflow. It is checked against stored values,
  because the skipped change did not happen. That can make a later row fail with
  `cause_after_effect` or `conflict`, and the file then rolls back.
- **Unchanged and unmentioned records (traced).** `findExportRows` is a plain left join, mapped column
  by column, with no `WorkflowInstance`. An unchanged row returns before the workflow read. An
  unmentioned record is never read again. Export uses only `findExportRows`. One exception was
  found: an infinite timestamp. `timestampCell` in `exportRowCells.ts` therefore writes an empty cell
  for an invalid date, so neither export nor the unchanged check throws (Q11; the failure was
  reproduced on PGlite before the fix).

Alternative rejected: rejecting the whole file. One corrupt record, which the uploader cannot repair,
would block every other row. Skipping is still fail-closed for that record.

### D18 — Import page copy and markup

Reference type: **(a) a real existing page**, `HazardousEventCsvImportPage.tsx` as shipped by 6d-2.
Files: the page, and `locales/en|fr/hazardous-events.json`.

| #   | Item                   | Before             | After                                                                                                     |
| --- | ---------------------- | ------------------ | --------------------------------------------------------------------------------------------------------- |
| 1   | Layout, form, links    | as 6d-2            | unchanged                                                                                                 |
| 2   | Success, none skipped  | counts line        | unchanged                                                                                                 |
| 3   | Success, some skipped  | not possible       | counts line, then `csv.skipped_summary`, then `ul.list-disc.pl-6`, inside the same `role="status"` region |
| 4   | Skipped item           | none               | existing `ErrorItem` format "Line 3: message", in file order                                              |
| 5   | More than 200 skipped  | none               | after the list, `csv.more_skipped` with the number not listed                                             |
| 6   | Success, all skipped   | not possible       | zero counts line and the list; no alert                                                                   |
| 7   | Failure                | alert, focus moved | unchanged; `workflow_corrupted` is one more message                                                       |
| 8   | Focus                  | success: not moved | unchanged; the status region announces the result                                                         |
| 9   | Ignored-columns line   | after counts       | unchanged, after the skipped list                                                                         |
| 10  | File input after `ok`  | cleared            | unchanged                                                                                                 |
| 11  | Colours, targets, keys | as 6d-2            | unchanged; no new interactive control, token or component                                                 |

Keys (EN draft; FR copy confirmed as final by the human, 2026-12-04; sentence case, no em dash):

- `csv.skipped_summary_one`: "{{count}} row was not imported:", and `_other`: "{{count}} rows were not
  imported:";
- `csv.more_skipped_one`: "…and {{count}} more row.", and `_other`: "…and {{count}} more rows.";
- `csv.error.workflow_corrupted`: "The workflow status of this event could not be read. Contact
  support to have the record checked."

Responsive: the list wraps as the error list does (check at 375 px). The edit route is affected only
by its existing error boundary, and the detail page only by its existing missing-status indicator.

### D19 — Test infrastructure for D12 to D18 (done)

- **Unit:** the error class; the four validation-workflow/HE use cases with fakes that reject;
  `rowErrorForDomainError`; `DomainErrorFilter` (existing suite) and
  `throwHazardousEventLoaderError` (new suite; none exists).
- **PGlite (`test:run2`):** the repository, the HE use cases, the edit, detail, delete and create routes, import and export.
  A corrupt row is a raw `SUBMITTED` insert with a null submitted pair, the existing
  `insertInvalidRow` technique, needed because the table's CHECKs do not cover attribution.
- **Race staging on one connection:** `wrapImportWorkflowLookup` (8.3) corrupts the row on the same
  `tx` after the import's read. The harness hook `beforeApplyStatus` runs just before
  `applyStatus`. The harness also exports `corruptWorkflow` and `setInfiniteSubmittedAt`. PGlite
  has one connection, so "concurrent" cases use `Promise.allSettled` or
  deterministic interleavings, as in D8.
- **DOM** for the page (`yarn vitest run` on its `*.dom.test.tsx`; `package.json` has no `test:dom`
  script) and **E2E (`he-preview-csv.spec.ts`)** for Gate 9b/9c.
- **Log assertions on every path of D13's table:** exactly one line carries the error, its level, the
  cause's message in the serialized line, and neither cause nor ids in the response or result. Spies on
  `getPinoLogger()` or the injected `ILogger`; the serializer is tested through `LOG_SERIALIZERS.err`.
- **Tests added late, after the first Gate 8:** the edit action's "locked after the guard" 403; the
  nested-spatial-only rollback; a skipped row that removes an attachment; the re-import, as unchanged, of
  the exported row of a record with an invalid workflow timestamp; the export with an infinite timestamp;
  another tenant's corrupt parent in `new`; the page's "no more line" and `workflow_corrupted` cases.
- **Corrected existing tests:**
  - `composeWorkflowAction.server.test.ts`'s repository fake gains `findSpatialObservations`, a port
    method 6f added (after the rebase);
  - `DrizzleWorkflowRepository.test.ts` "resolves null, without throwing, when the persisted row
    fails …" (4b29f63c, about L131): reject with the new error;
  - the same file's "logs a WARN for a row that fails invariant validation …" (about L138): no log line
    at any level, and `cause` is the original error;
  - "propagates a non-ValidationError thrown during row mapping" is kept, plus "nothing logged";
  - `csvLocales.test.ts` `ROW_CODES` (exhaustive by type): add `workflow_corrupted`;
  - typed literals: the `ok: true` results in `HazardousEventCsvRoundTrip.test.ts` and
    `HazardousEventCsvImportPage.dom.test.tsx`;
  - `ImportHazardousEventsCsvUseCase.test.ts`, the exact `csv_imported` log line: add `skipped: 0`
    (approved by the human, 2026-12-03).

### D20 — The attachment use cases enforce the lock (approved by the human, 2026-12-03)

- **Position.** Right after the tenant-scoped `findById`: one workflow read, then
  `assertNotEditLocked(workflow, command.hazardousEventId)`. This replaces 6f's conditional block. A
  corrupt row's error propagates, unlogged.
- **Required dependency.** In both constructors the workflow lookup sits behind optional parameters, so it
  moves to third position, and the module factories follow. The new parameter orders are:
  - `AddHazardousEventAttachmentUseCase`: `hazardousEventRepository`, `attachmentRepository`,
    `getWorkflowInstanceByEntityUseCase`, `storageService?`, `taxonomyRepository?`, `auditLogPort?`;
  - `DeleteHazardousEventAttachmentUseCase`: `hazardousEventRepository`, `attachmentRepository`,
    `getWorkflowInstanceByEntityUseCase`, `storageService?`, `auditLogPort?`.

  Only the module constructs them. The other dependencies keep their optionality.

- **Error order.** Edge validation (400, 413, 422) comes before the use case. Then: command shape,
  `NotFoundError`, the lock or the corruption, then tags, link or file checks, and the attachment's own
  existence. A locked event therefore answers 403 for any attachment id and reveals no attachment.
- **Files on refusal.** An upload is an in-memory buffer until `storeAttachmentFile`, which runs after the
  check. A refusal stores nothing, so nothing can be orphaned. On delete, the row goes before the file, so
  a refusal keeps both.
- **Foreign ids.** A foreign event is `NotFoundError` before the workflow read. An attachment of another
  event, of any tenant, is `NotFoundError` on an unlocked event: the repository deletes by event id and
  attachment id together.
- **Race: known limitation, as in D4.** There is no transaction. For an add, the window runs from the
  status read through the tag lookup and the file write to the insert; for a delete, to the row delete. A
  transition inside it gives a valid serial order ("attachment change, then transition"), as for a
  spatial reading without `tx`. A transaction is feasible (both repository writes, the audit port and the
  workflow read accept `tx`, and the runner is in the module), but under READ COMMITTED it would not close
  the window without D4's locking read. See Q20.
- **Event deleted meanwhile.** The insert's foreign key fails, the repository gives `NotFoundError`, and
  the existing cleanup removes the stored file. Unchanged.

### D21 — The role inputs are removed from the edit use cases (approved by the human, 2026-12-03)

- Removed: 6f's second status check in Update, with any import it leaves unused; `actingUserRole` from
  `UpdateHazardousEventCommand`, `RecordSpatialObservationCommand`,
  `AddHazardousEventAttachmentCommand` and `DeleteHazardousEventAttachmentCommand`; and the five controller
  arguments (`PUT`, spatial, file, link, attachment delete).
- Kept: `actingUserId`, `auditAction` and `auditLogPort` (6f's audit), and `DeleteHazardousEventCommand`'s
  `actingUserRole`.
- **Safe because** every one of those endpoints has `@RequirePermission("EditData")`, the guards run before
  the pipes and the handler, and `roles.ts` gives `EditData` to admin, data-collector and data-validator
  only. `HazardousEventsController.test.ts` already asserts the data-viewer 403 on all of them. No caller
  relies on the removed checks (Context).
- The `data-viewer` clause of `isStatusAwareEditBlocked` stays (Q6).

### D22 — Delete treats a corrupt workflow as an unknown status (approved by the human, 2026-12-03)

- `DeleteHazardousEventUseCase` wraps only its workflow read. It catches only
  `WorkflowInstanceCorruptedError`, logs one `warn` `hazardous_event.workflow_corrupted` (same message and
  fields as GetById), and passes `null` to `isStatusAwareDeleteBlocked`. Anything else propagates.
- The rule, its position, and the optional dependency do not change.
- **One line per path.** The web route calls GetById (one `warn`) and then Delete without a role, which
  reads nothing. The API calls Delete with a role (one `warn`). A 403, 404 or 409 is not logged.
- **API delete rule mismatch, recorded only.** On 2026-12-01 the human decided that an API delete is
  status-only (DE/DR decision 11). 6f uses the key owner's role, so an admin's key can delete a published
  event. To be agreed with 6f's author (Q24).

### D23 — `GET /:id` degrades, explicitly

- The controller passes `onCorruptWorkflow: "degrade"`. A corrupt event answers 200 with
  `workflowStatus: null`, which the response schema already allows, and logs GetById's one `warn`.
- Why: reading is safe, it is how a client identifies the record to report, it matches the web detail page
  (D14), and only a caller whose decision must not read "corrupt" as "no status" asks for `"reject"`.
- Cost: a client cannot tell corrupt from missing, and its next edit answers 500.
- Rejected: `"reject"`, which would make the record unreadable over the API and log an `error` per read.

### D24 — Main specs of 6f

- `hazardous-events-controller`: "Workflow Status Mutation Guards" is MODIFIED; the corrupt-row results are
  ADDED.
- That main spec fails `openspec validate --type spec --strict` today: three requirements have no scenario.
  `openspec archive` validates the rebuilt spec (`dist/core/archive.js`, about L1280). The other two, "Audit
  Logging for Mutating REST Endpoints" and "POST …/attachments/files", are therefore MODIFIED only to add
  one scenario each for behaviour 6f already tests. Their text is unchanged. Confirmed in Q26.
- `domain-error-filter` and `domain-error-hierarchy` (not 6f's) also block the archive: see Q26.
- `delete-hazardous-event`: its logging requirement is MODIFIED for D22's `warn`.
- `hazardous-events-module-wiring`: ADDED for the attachment use cases. Its "exports only the six use
  cases" text was already stale before 6n and is not changed.

### D25 — Test infrastructure for D20 to D23 and D26 (done)

- **Unit (new):** `AddHazardousEventAttachment.test.ts` and `DeleteHazardousEventAttachment.test.ts`,
  colocated, with call-recording fakes. Red: no role in the command, locked or corrupt.
- **Unit:** `DeleteHazardousEvent.test.ts` gains an optional workflow-lookup fake; default unchanged.
- **PGlite, new file** `tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts`:
  real HTTP, real corrupt rows, upload directory checked and cleaned. It is a new file so that
  `HazardousEventsController.test.ts` stays unchanged.
- **Filter trace id:** `DomainErrorFilter.test.ts` gains cases with `RequestContextMiddleware` in a second
  test module; its existing cases, which have no context, stay unchanged. HE and divisions are covered over
  HTTP: in the new edit-lock file, and in new cases of `DivisionsController.test.ts`.
- **PGlite:** `DeleteHazardousEventUseCase.test.ts` (corrupt row, with a role) and
  `HazardousEventsModule.test.ts` (two wiring cases).
- **6f tests to correct: none.** 6f had no test of the opt-in path below HTTP. These must stay green
  unchanged: `HazardousEventsController.test.ts` (including "Workflow Status Mutation Guards", whose
  seeded rows satisfy `REQUIRED_SET` and `REQUIRED_NULL`, and "API Audit Logging"),
  `ListSpatialObservations.test.ts`, the existing cases of `DeleteHazardousEvent.test.ts`,
  `DeleteHazardousEventUseCase.test.ts` and `HazardousEventDeleteRoute.test.ts`, and the guard suites.
- Over HTTP, most new cases passed before the change, because the controller passed a role. Only delete's
  500, the explicit `onCorruptWorkflow` argument and the trace ids are Red there. The Red proof of D20 is at
  unit level.
- **Presentation files in the new delta:** `HazardousEventsController.server.ts` only. It renders nothing
  (Q23).
- **Types changed:** the four commands in D21 and the two constructors in D20. No DTO, schema, port or
  `fieldsDef` changes, and no migration.

### D26 — The filter uses the request context's traceId (Q21, approved by the human, 2026-12-03)

`DomainErrorFilter` computes `getRequestContext()?.traceId ?? crypto.randomUUID()` once, before its
branches, as `throwHazardousEventLoaderError` does. Nothing else in the filter changes.

Facts, read in code unless stated:

- `RequestContextMiddleware` is applied to `HazardousEventsController`, `DivisionsController` and
  `NoticesController`, by their modules.
- It calls `next()` inside `als.run`, and guards, interceptors, pipes, the handler and the filter run
  downstream of it, so guard and pipe failures have the context.
- **Multer keeps it.** Nest's `FileInterceptor` awaits a promise around multer, and `await` restores the
  caller's context. Checked by running the installed multer and Express in that shape: three concurrent
  uploads, one over the size limit, each kept its own context, also in the `catch`.
- **No context** where no module applies the middleware: an unmatched route, and an error raised before the
  middleware, such as a JSON body that does not parse. The generated id then applies. Where an
  `InvalidLocaleTagError` is raised relative to the middleware was not traced; both cases are specified.
- Tenant and user are `null` on lines logged before authentication. That is unchanged.
- Notices: its code is not edited. Its envelopes change only in where the id comes from, and its specs
  require only that an id is present and distinct per request.

## Risks / Trade-offs

- **[Write skew against concurrent transitions (D4)]** → It is a recorded known limitation. The
  outcome is equivalent to edit-then-transition, and a locking read is deferred to a joint
  decision with delete and 6m.
- **[One extra read per update, and one per spatial reading]** → Each is an indexed lookup by
  `(entity_id, entity_type)`. That is the price of D3's fail-fast order and D10's always-check.
- **[Nested spatial check is redundant under Update]** → It is accepted deliberately (D10). A skip
  mechanism would be a bypass.
- **[Parity test couples a domain-adjacent test to `roles.ts` (D7)]** → The coupling is intentional
  and test-only. It is the tripwire that keeps the edge/domain split honest.
- **[A future caller passes `tx` from a transaction that already moved the status]** → Covered by
  design: the read on that `tx` sees the caller's uncommitted status (spec scenarios).
- **[A future `AuthorizationError` thrown with `reason: EDIT_LOCKED` for some other reason]** →
  Only `assertNotEditLocked` throws with the constant, which is exported from that file alone.
  `importRowPolicy.ts` only compares against it (D11).
- **[Read-then-assert appears twice in `UpdateHazardousEventUseCase` (Gate 5, L1)]** → Accepted by
  the human, 2026-12-02. A later locking read (D4) would change only the in-transaction one.
- **[Test builders duplicated across the new test files (Gate 8, finding 5)]** → Accepted by the
  human, 2026-12-02. Sharing them would need a file outside the proposal list.

- **[A corrupt record cannot be edited or imported until its data is repaired]** → Intended. The
  log line names the entity; admin and data-validator can still delete it.
- **["Try again later" on the edit error page does not help a corrupt record]** → Accepted (Q16): it is the
  existing 500 copy, and the trace id leads to the log line. A special error page was rejected.
- **[The CSV skip is an exception to all-or-nothing]** → It is limited to one error, at one read before
  any write, and every skipped line is listed.
- **[The detail page does not tell a corrupt workflow from a missing one]** → Accepted (Q18). The log
  does, and the edit route refuses.
- **[A future caller of GetById gets the degraded result by default]** → Delete
  decides on that null by design (D16), and every edit use case reads the workflow itself and refuses.
  A caller whose decision must not read a corrupt row as "no status" asks for `"reject"`.
- **[A user may still see an Edit link on a corrupt record]** → Accepted by the human; the edit route
  refuses.
- **[An infinite timestamp breaks export]** → Fixed in `timestampCell` (Q11). The original failure was
  reproduced on PGlite before the fix (task 14.5).

- **[Corrupt rows may be common, not rare, on migrated data]** → See Migration Plan. Fail-closed stays;
  a count and a repair are a hard prerequisite before HE cutover or 6f.
- **[Legacy approval writes never update `workflow_instance`]** → Known limitation, verified in code on
  2026-12-03 (Gate 10 F3), and line numbers re-read after the rebase. Every legacy write of an HE approval
  status leaves `workflow_instance` alone, and no database trigger mirrors it: the detail-page actions
  (`hazardousEventService.ts` L53-60 → `models/event.ts` L1027, L1041, L1062, L1082, L1102), the form
  workflow (`approvalWorkflowService.ts` L237, L276, L318, L351, L377), create (L669), update (L964) and API
  update (L1283) in `models/event.ts`, its split copies under `models/event/` (their callers were not
  traced), and tenant cloning (`countryAccountService.ts` L859). A record published in the legacy UI can
  therefore still read as unlocked, and one returned or saved as draft there can stay locked. This holds for the API's lock with or without 6n.
  Precondition, now overdue because 6f has shipped: before a release that contains the API, legacy approval
  writes stop, or the statuses are synchronised.
- **[The legacy API and forms edit the same rows without this lock]** → Out of scope; legacy code.
- **[MUST-FIX BEFORE RELEASE, for 6f's author: attachment lost update]** → Pre-existing on `dev`, not fixed
  in 6n (human, 2026-12-03). `DrizzleHazardousEventRepository.update` deletes every attachment row of the
  event and reinserts those of the entity. When the command has no attachments, as in the API's `PUT`, those
  are `existingEvent.attachments`, read before the transaction. The attachment use cases do not change the
  event's `updatedAt`, so the optimistic check does not see them. An attachment added in between vanishes and
  its file is orphaned; one deleted in between reappears and points at a missing file. The edit lock does not
  help, because the event is unlocked. The reinsert also never keeps `attachment.id`, so an id a client holds
  stops working after any update.
- **[6f's attachment writes are not transactional]** → Not changed by 6n. A storage or audit failure after
  the row write leaves the write in place and answers 500 (Q25).
- **[Gate 5 L1 to L3: extract methods in `GetHazardousEventById` and `ImportHazardousEventsCsv`]** →
  Declined by the human, 2026-12-03.
- **[Gate 8 F6, F7, F8 and S2: log wording, the plain-`Error` trace id, repeated test helpers, the
  250-row test's duration]** → Accepted as they are by the human, 2026-12-03.

- **[Gate findings of the round after the 6f rebase]** → Decided by the human, 2026-12-04, as recommended:
  Add's wide repository port is passed to 6f's author (Q25); Delete's optional role check is settled with
  Q24; older stale comments and titles, and test nits, are accepted as they are.

## Mutation testing

On 2026-12-02 the human said to skip it if the scope is too large. The coordinating session, not the
human, reduced it to `EditLock.ts`, `assertNotEditLocked.ts` and `editPolicy.ts`. That single run
instrumented 32 mutants, then Stryker's initial test run timed out, so it produced no score and was
not retried. The cause was not diagnosed.

On 2026-12-03, after being told that this had been misreported, the human approved skipping mutation
testing for the rest of 6n, new files included.

## Migration Plan

6n itself adds no data or schema migration. Deploy is a code change, and rollback is reverting the
commit, because no persisted state depends on it.

**HARD PREREQUISITE, OVERDUE.** It was set "before HE cutover or 6f", and 6f has shipped in `dev`. It must
be met before any release that contains the API, and before HE cutover. Existing migrations can leave rows
that break `WorkflowInstance.create()`, and 6n refuses them:

- `20261015100122_migrate_validation_workflow.sql` inserts or overwrites one instance per event. It puts the latest
  rejection in `rejected_*`, the legacy validator in `approved_*`, and copies the submitted and
  published pairs whatever the status. `20261026185058_revert_workflow_instance_validated_rename.sql`
  then renames `rejected_*` back to `validated_*` without moving data.
- Broken as a result: PUBLISHED without a validated pair (never rejected) or without a published pair; DRAFT with a past rejection or a
  leftover submitted or published pair; SUBMITTED or REVISION_REQUESTED with no submitted pair or a
  leftover published one; APPROVED with a leftover published pair; any split pair (the migration itself can split the approved pair);
  any infinite timestamp. The count must apply every rule of `WorkflowInstance.create()`.
- On such a record: edit answers 500, CSV skips the row, every workflow action is refused, and each
  detail view logs a `warn`. A migrated draft that is editable today becomes uneditable.
- Required: (1) a read-only count per status and broken rule on real data; (2) a repair agreed with the
  Phase M owner, and run. Fail-closed stays as it is (human, 2026-12-03).
- Reach: `he-preview` is still hidden from users (confirmed by the human, 2026-12-03), but it is no longer
  the only way in. The REST API reaches the same records with an API key or a session. **Whether the API is
  deployed, or used by any customer, has not been checked.** A count on the local development database
  found 0 broken attribution rows of 39 (reported by the coordinating session); that says nothing about
  production.

**What the API does with and without 6n:**

| Case                                 | 6f without 6n                                     | With 6n                                |
| ------------------------------------ | ------------------------------------------------- | -------------------------------------- |
| Edit of a corrupt row                | `findByEntity` gives `null`: the lock is bypassed | 500, nothing written, one `error` line |
| Read of a corrupt row                | 200, null status                                  | 200, null status, one `warn` (D23)     |
| Delete of a corrupt row              | as a null status                                  | as a null status, one `warn` (D22)     |
| Approved or published only in legacy | not seen by the lock                              | not seen by the lock                   |

**Both prerequisites must be met before release:**

1. The count and repair above, with the Phase M owner.
2. Legacy approval writers must stop, or the statuses must be synchronised (Risks).

Not shipping 6n is not a way round them: without it, broken rows are editable over the API.

**Tell 6f's author:**

- the lock is now in the four edit use cases, and their commands no longer take a role (D20, D21);
- a corrupt row answers 500 on edits, 200 on `GET /:id`, and follows the null-status rule on delete;
- `DomainErrorFilter` logs a `DomainError` of 500 or above; controllers must not log it too;
- the API delete rule differs from the 2026-12-01 decision (Q24);
- the attachment lost update (Risks) is a must-fix before release;
- the defects in Q25;
- `DomainErrorFilter` now uses the request context's `traceId` (D26).

## Open Questions

Q1, Q2, Q3 and Q7 were decided by the human on 2026-12-02 and are recorded in the decisions above.
Q4 and Q5 are settled by the roadmaps. Q6 stays as it is. None of the three changes code here.

- **Q1 — decided: keep two status reads** (D3).
- **Q2 — decided: folded into 6n** (D11). A write-raised lock refusal in CSV reports
  `not_editable`.
- **Q3 — decided: deferred, not in 6n** (D4, known limitation). `FOR SHARE` is to be decided
  together with delete and 6m's transitions.
- **Q4 — settled by the DE/DR roadmap (3c, decided 2026-12-02): DE/DR reuse; no change in 6n.** 3c lifts the
  mapping into validation-workflow and reuses `isEditLocked`. The points as first recorded:
  - DE/DR's 3c plans to reuse `isEditLocked` by mapping legacy approval strings to `Status`. The
    existing mapping is `legacyApprovalStatusToStatus` in
    `app/domains/hazardous-events/application/csv/approvalStatusMapping.ts`.
  - Lifting that mapping out of HE, to a place DE can import, belongs to DE's 3c, not to 6n.
  - DE's 3c may also want to reuse or generalize `assertNotEditLocked`, whose context names an HE
    event. That too is DE's decision.
- **Q5 — settled by the HE roadmap (6f, "Depends on"): refusal logging belongs to 6f's edge, not to 6n's use
  cases.** 403 stays unlogged everywhere (Q22).
- **Q6 — `data-viewer` clause.** The clause is defensive only: every current caller already
  requires `EditData`, which data-viewer cannot hold.
  - The edit route requires it first.
  - The list page's Edit link checks `roleHasPermission(role, "EditData")` before
    `!isStatusAwareEditBlocked(...)` (list-filters spec).
  - The CSV import is limited to `EditData` users (csv-import spec, "Only EditData users can
    import").

  **Recommendation:** leave it (the intent says the role part stays). Revisit in a later clean-up.

- **Q7 — decided: the lock check goes inside `RecordSpatialObservationUseCase` in 6n** (D10).

Q8 to Q19 came from the 2026-12-03 revision. The human approved the recommendations of Q8 to Q11 and
Q13 to Q17 on 2026-12-03, and decided Q12 separately later that day (both relayed by the coordinating
session). The human decided Q18 and Q19 the same day (also relayed).

- **Q8 — decided: `legacy-exempt`.** "Visual" is not an allowed value. The 6d exception did not cover
  6n, so the human explicitly approved `legacy-exempt` for 6n's skipped-rows list (DEF-068).
- **Q9 — decided: skip first** (D17). A corrupt row that also breaks another row rule, for example
  `not_migrated`, is skipped. Re-uploading after a repair reports the other error.
- **Q10 — decided: roll back** when corruption is first seen by a use case, even one that had not
  written yet (D17). The import cannot tell from outside, and it needs a race within one import.
- **Q11 — decided: fix in this change.** Drizzle maps a `timestamptz` of `infinity` to an invalid
  `Date`, `create()` rejects it, and `timestampCell`'s `toISOString()` then throws `RangeError`. That
  would fail the tenant's whole export, and an import naming the record even unchanged. This was
  checked in Drizzle's column mapper and with Node, and then reproduced on PGlite in task 14.5.
  `timestampCell` writes an empty cell for an invalid date (D17). PGlite accepts an `infinity`
  timestamptz, so task 14.5 tests it there.
- **Q12 — decided: log once, where the failure is handled** (D12, D13, D14, D17). An earlier revision
  recorded "keep `error` in the repository" as decided before the human had answered. That was wrong
  and is replaced: it also broke ADR-004 (log or throw, never both). ADR-003 is not changed.
- **Q13 — decided: handed to 6f; 6f did not change it, so Q21 closes it here (D26).** As found:
  `DomainErrorFilter` made its own `traceId`, different from the request context's, so the request's other
  lines differed. Pre-existing. **Changed by 6f:** `RequestContextMiddleware` now
  covers the HE controller, and both guards write the tenant and user, so the filter's line should carry
  them too when the context is active (not run). The mismatch is now real for HE requests that log other
  lines. The context survives multer (D26).
- **Q14 — decided: unchanged.** A post-write `create()` failure in `insert()`/`update()` needs a
  database trigger that does not exist (D13).
- **Q15 — decided: accepted.** `composeWorkflowAction` turns the propagated error into a partial
  success, and the redirect then meets the edit refusal. Only a row corrupted between the save and the
  transition reaches it, and the save is real.
- **Q16 — decided: the same 500 envelope** as the use case, through the existing error boundary (D15).
- **Q17 — decided: `ok: true`** with zero counts and the list when every row is skipped (D17).
- **Q18 — decided: A, and drop the DTO flag.** Decision 4 had the edit page use a flag on the detail
  DTO. GetById would already have swallowed the error with a `warn`, and the edit refusal would log an
  `error` for a rebuilt error: two lines for one failure, the second without its cause. Instead GetById
  takes `onCorruptWorkflow`, and only `requireEditableEvent` asks for `"reject"` (D14, D15). The human
  approved replacing decision 4's mechanism; its behaviour is unchanged.
  - Rejected: keeping the flag and suppressing the second line (a 500 logged only at `warn`, and an
    "already logged" switch).
  - Rejected: keeping the flag and accepting two lines (breaks ADR-004).
- **Q19 — decided: accepted.** On a submit for validation, `getRecordDisplayName` and the action each
  read the corrupt row and each log one `warn`: two reads, two errors, each handled once. It needs a row
  corrupted between the save and the transition. Making the name lookup reject would turn a saved
  record into a 500.

Q20 to Q26 came from the revision after the 6f rebase. The human decided all of them on 2026-12-03 (relayed
by the coordinating session): Q21 is approved into 6n; the others as recommended.

- **Q20 — decided as recommended. Should the attachment use cases re-read the status inside a transaction?** It would narrow the
  window (most for uploads, whose window includes the file write) and make row and audit atomic, but it
  would not close the window, and it changes 6f's write sequence. **Recommendation:** no. Keep one read, as
  a D4 known limitation, and decide it together with `FOR SHARE`. The specs state this.
- **Q21 — decided: APPROVED into 6n (D26); Notices will be discarded, divisions matter. Should `DomainErrorFilter` use the request context's `traceId`?** That is one line
  (`getRequestContext()?.traceId ?? crypto.randomUUID()`) and one test, and it meets ADR-003 rule 5. It also
  changes the notices and divisions controllers' envelopes, which is outside the approved scope.
  **Recommendation:** approve it here as a small addition, because the HE API makes the mismatch visible.
- **Q22 — decided as recommended; the roadmap sentence is corrected separately. Should a refused API write be logged?** The roadmap says "log refused writes at the controller
  edge, as the web routes do". Neither does: the filter and `throwHazardousEventLoaderError` log no 403, and
  6n's specs and tests require that. **Recommendation:** keep 403 unlogged (D12, ADR-004) and correct the
  roadmap sentence separately.
- **Q23 — decided as recommended. Gate 9 for the new delta.** The path rule applies because `HazardousEventsController.server.ts` is
  under `presentation/`, but nothing rendered changes. **Recommendation:** run 9a only and record 9b and 9c
  as not applicable in the existing report. Task 23.9 assumes this.
- **Q24 — decided as recommended. API delete rule (recorded only).** Decision of 2026-12-01: status-only. 6f: the key owner's role.
  **Recommendation:** agree it with 6f's author; 6n changes nothing. Delete's optional role check, which runs
  only when a role and the workflow dependency are given, is settled with it.
- **Q25 — decided as recommended. Found in 6f's attachment code, not changed here.**
  - Add's cleanup swallows a failed file deletion without the `warn` ADR-004 rule 3 requires.
  - Delete removes the row and then the file: a storage error answers 500 with the row gone, the file kept
    and no audit entry. Add and spatial write their audit entry after an autocommitted write.
  - `AddHazardousEventAttachmentUseCase` takes the whole `IHazardousEventAttachmentRepository` and uses only
    `insert` (gate finding, 2026-12-04).

  **Recommendation:** pass them to 6f's author.

- **Q26 — decided as recommended; the hand edit is approved by the human (task 24.3). Three main specs stop the archive.** `hazardous-events-controller` lacks scenarios in three
  requirements; the deltas add them (D24, **recommended**; the alternative is a hand fix by 6f's author).
  The other two need a hand edit: `openspec/specs/domain-error-filter/spec.md` and
  `domain-error-hierarchy/spec.md` have no title and no Purpose, and use `## ADDED Requirements` as their
  heading. They fail `openspec validate --type spec` today, and 6n has a delta for each. Archive validates
  the rebuilt spec before writing, so it is expected to stop (read in OpenSpec's code; not run). A delta
  cannot repair a main spec's headings. **Recommendation:** with the human's approval, add a title, a Purpose
  and `## Requirements` to both files by hand just before the archive, without changing a requirement. Do not
  archive with `--no-validate`.
