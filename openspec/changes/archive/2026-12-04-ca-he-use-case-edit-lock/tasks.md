## 1. Decisions confirmed with the human (2026-12-02)

- [x] 1.1 Q1 decided: keep two status reads in `UpdateHazardousEventUseCase`, one before the
      transaction (fail-fast) and one inside it (authoritative). Recorded in design.md D3 and Q1.
- [x] 1.2 The other decisions, all recorded in design.md:
  - Q2: fold the CSV race code into 6n (D11).
  - Q3: defer `FOR SHARE`, recorded as a known limitation (D4).
  - Q7: put the lock check inside `RecordSpatialObservationUseCase` in 6n (D10).
  - Q4: record only.

## 2. Domain rule `isEditLocked` (TDD)

- [x] 2.1 Red: write `app/domains/validation-workflow/domain/EditLock.test.ts`.
      **Verify:** `yarn vitest run app/domains/validation-workflow/domain/EditLock.test.ts` fails
      because the module is missing. Cases:
  - SUBMITTED, APPROVED and PUBLISHED return `true`;
  - DRAFT, REVISION_REQUESTED and REJECTED return `false`;
  - `null` returns `false`;
  - an `it.each` over `STATUS_VALUES` asserts that every status has a defined boolean result;
  - calling it twice with the same argument gives the same result.
- [x] 2.2 Green: implement `EditLock.ts` per design.md D1:
  - an exhaustive private `Record<Status, boolean>` table;
  - `isEditLocked(status: Status | null)`;
  - only a type import of `Status`.

  **Verify:** the 2.1 test passes, and `yarn tsc` is clean.

## 3. Shared refusal `assertNotEditLocked` (TDD)

- [x] 3.1 Red: write `app/domains/hazardous-events/application/assertNotEditLocked.test.ts`.
      **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/assertNotEditLocked.test.ts` fails
      because the module is missing. Cases:
  - `it.each` over SUBMITTED, APPROVED and PUBLISHED: the helper throws `AuthorizationError` with:
    - the message "Record cannot be edited in its current workflow status";
    - `code` `FORBIDDEN`;
    - `context` exactly `{ reason: EDIT_LOCKED, hazardousEventId, workflowStatus }`.
  - DRAFT, REVISION_REQUESTED, REJECTED and a `null` workflow: the helper does not throw.
  - `EDIT_LOCKED` equals `"EDIT_LOCKED"`.
- [x] 3.2 Green: implement `assertNotEditLocked.ts` per design.md D5. **Verify:** the 3.1 test
      passes.

## 4. `isStatusAwareEditBlocked` delegates its status part (TDD)

- [x] 4.1 Characterization: extend `app/domains/hazardous-events/application/editPolicy.test.ts`
      with these cases:
  - the full role × status table: every key of `roles`, plus `null` and `undefined`, × every
    `STATUS_VALUES` entry plus `null`, with the expected values from the
    `hazardous-event-edit-policy` spec;
  - the parity test (design.md D7): for every role holding `EditData`,
    `roleHasPermission(R, "EditData") && !isEditLocked(S) === !isStatusAwareEditBlocked(R, S)`;
  - the assertion that the `EditData` holders, sorted, are exactly
    `["admin", "data-collector", "data-validator"]`;
  - for every role except data-viewer, `isStatusAwareEditBlocked(R, S) === isEditLocked(S)`.

  **Verify:** `yarn vitest run app/domains/hazardous-events/application/editPolicy.test.ts` passes
  against the current code. These tests pin the behaviour before the refactor, so they are
  expected to pass already; say so in the handback.

- [x] 4.2 Refactor: in `editPolicy.ts`, replace `BLOCKED_STATUSES` with
      `isEditLocked(workflowStatus)`. Keep the `data-viewer` clause and the signature (design.md
      D2). **Verify:** these all still pass unchanged:
  - `yarn vitest run app/domains/hazardous-events/application/editPolicy.test.ts`;
  - `yarn vitest run app/domains/hazardous-events/presentation/web/isStatusAwareEditBlocked.test.ts`;
  - `yarn vitest run app/domains/hazardous-events/application/csv/importRowPolicy.test.ts`.

## 5. `UpdateHazardousEventUseCase` enforces the lock (TDD, unit)

- [x] 5.1 Correct two existing tests in
      `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts`
      (design.md D8):
  - "returns a HazardousEventDto reflecting the merged, persisted state and the existing,
    unmodified workflowStatus" (~L1938). Seed `REVISION_REQUESTED` instead of `SUBMITTED`, built
    via `WorkflowInstance.create` with the submitted pair set, and expect
    `workflowStatus: "REVISION_REQUESTED"`.
  - "reads the WorkflowInstance by entityType HE" (~L1971). Expect two
    `{ entityId: "event-A", entityType: "HE" }` lookups, not one (D3). Extend
    `FakeWorkflowRepository` to record `tx`.

  **Verify:** the reseeded test passes against the current code. The two-lookup expectation fails
  until 5.4 (Red).

- [x] 5.2 Red: add a `describe("UpdateHazardousEventUseCase: workflow edit lock (6n)")` block in
      the same file. **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts`
      fails on the new cases only. Cases:
  - `it.each(["SUBMITTED", "APPROVED", "PUBLISHED"])`:
    - it rejects with `AuthorizationError`, with the message "Record cannot be edited in its
      current workflow status" and context
      `{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`;
    - it makes no repository `update`, no audit `record` and no crosswalk `stamp`;
    - it makes no `replaceCauseEdge` and no spatial `execute`;
    - it makes no attachment `promote` or `delete`;
    - it emits no `hazardous_event.updated` log.
  - A PUBLISHED event with a command adding a new File attachment: `promote` is not called.
  - A SUBMITTED event with a `spatialObservation` and a new `causeId`: neither is recorded.
  - `it.each(["DRAFT", "REVISION_REQUESTED", "REJECTED"])` plus no instance: the update persists,
    and the result's `workflowStatus` equals the status, or `null`.
  - The command carries no role, and a SUBMITTED event is still refused.
- [x] 5.3 Red: precedence and transaction-read cases in the same block. **Verify:** the new cases
      fail.

  Precedence:
  - a SUBMITTED event with a `causeId` that does not exist rejects with `AuthorizationError`, not
    `NotFoundError`, and neither `findValidHazardDriverIds` nor `hipCrosswalkPort.resolve` is
    called;
  - a foreign-tenant id rejects with `NotFoundError`;
  - an empty `tenantId` still rejects with `ValidationError` first.

  Transaction reads, using the workflow fake extended to return a sequence of instances:
  - first lookup DRAFT, second SUBMITTED: rejects with `AuthorizationError`, nothing is written, and
    the second lookup received the transaction's `tx`;
  - both lookups DRAFT: the update commits, and the result's `workflowStatus` comes from the second
    (in-transaction) lookup;
  - the race, as deterministic interleavings:
    - the second read sees SUBMITTED: refused, nothing written;
    - the second read sees DRAFT: committed;
  - two concurrent `execute` calls on a PUBLISHED event, run with `Promise.allSettled`: both reject
    with `AuthorizationError`, and zero writes are recorded.

- [x] 5.4 Green: implement per design.md D3 and D5 in `UpdateHazardousEvent.ts`.
  - Call `assertNotEditLocked(existingWorkflow, existingEvent.id)` right after the existing
    pre-transaction read.
  - As the first statement inside the `transactionRunner.run` callback, re-read with `tx` and call
    the helper again. This must come before `resolveAttachmentsForWrite`.
  - Return the in-transaction instance from the callback. Use it for the result's
    `workflowStatus` and the `workflowStatusMissing` log flag.

  **Verify:** all of `UpdateHazardousEvent.test.ts` passes.

- [x] 5.5 Refactor: keep comments to one short WHY line each, citing 6n and design.md D3/D4. Make
      no other change to the use case. **Verify:** 5.4's command still passes.

## 6. `RecordSpatialObservationUseCase` enforces the lock (TDD, unit and wiring)

- [x] 6.1 Harness: in `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts`,
      add a workflow-lookup fake that records `{ entityId, entityType, tx }`. It defaults to "no
      instance", can be seeded with a status, and can return a sequence of instances. Pass it as
      the third constructor argument (L283). **Verify:** after 6.4 adds the parameter, every
      existing test in the file passes unchanged.
- [x] 6.2 Red: add `describe("RecordSpatialObservationUseCase: workflow edit lock (6n)")`.
      **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts`
      fails on the new cases only. Cases:
  - `it.each(["SUBMITTED", "APPROVED", "PUBLISHED"])`:
    - it rejects with `AuthorizationError`, with the same message and the context
      `{ reason: "EDIT_LOCKED", hazardousEventId, workflowStatus }`;
    - none of `findValidDivisionIds`, `findSpatialObservationByTime` or `saveSpatialObservation`
      is called.
  - A PUBLISHED event, with an existing observation at the same time and `confirmReplace: true`:
    refused, and no save.
  - DRAFT, REVISION_REQUESTED, REJECTED and no instance: saved and returned as before.
  - A command with no role anywhere in the call is still refused on a PUBLISHED event.

  Precedence:
  - a foreign-tenant id on a PUBLISHED event gives `NotFoundError`;
  - a SUBMITTED event with an invalid `observationTime` gives `AuthorizationError`;
  - an APPROVED event with a duplicate time and no `confirmReplace` gives `AuthorizationError`;
  - an empty `hazardousEventId` still gives `ValidationError` first.

  Transaction reads and races:
  - with `command.tx`, the workflow lookup receives that same `tx`; without it, it receives
    `undefined`;
  - the race, as deterministic interleavings:
    - the lookup returns SUBMITTED: refused, no save;
    - the lookup returns DRAFT: saved;
  - two concurrent calls on a PUBLISHED event, run with `Promise.allSettled`: both rejected, zero
    saves.

- [x] 6.3 Red: update the wiring test in
      `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts`, "RecordSpatialObservationUseCase
      resolves with its two dependencies correctly positioned (no logger)" (~L282). Also assert
      `getWorkflowInstanceByEntityUseCase` is `module.get(GetWorkflowInstanceByEntityUseCase)`. Keep
      the test title, matching the spec scenario title. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts`
      fails on that assertion only.
- [x] 6.4 Green: implement per design.md D10.
  - In `RecordSpatialObservation.ts`, add the third constructor parameter
    `getWorkflowInstanceByEntityUseCase: Pick<GetWorkflowInstanceByEntityUseCase, "execute">`.
  - Right after `findById`, look up the instance on `command.tx` and call
    `assertNotEditLocked(workflow, command.hazardousEventId)`.
  - In `HazardousEventsModule.server.ts`, add `GetWorkflowInstanceByEntityUseCase` to the
    provider's factory and `inject` list.
  - In `tests/integration/domains/hazardous-events/hazardousEventCsvTestHarness.ts` (L198), pass
    `new GetWorkflowInstanceByEntityUseCase(workflowRepository)`.

  **Verify:** 6.2 and 6.3 pass, and `yarn tsc` is clean.

- [x] 6.5 Refactor: comments stay one WHY line each. Update the stale "its only current caller"
      doc line in `RecordSpatialObservation.ts` only if it is touched anyway. It is inaccurate
      today, because `CreateHazardousEventUseCase` also calls the use case; mention it in the
      handback rather than widening the diff. **Verify:** 6.4's commands still pass.

## 7. CSV maps a write-raised lock refusal to `not_editable` (TDD)

- [x] 7.1 Red: in `app/domains/hazardous-events/application/csv/importRowPolicy.test.ts`, under the
      existing `describe("AuthorizationError")` (~L1650), add these cases:
  - an `AuthorizationError` with `context.reason === EDIT_LOCKED` maps to `{ code: "not_editable" }`,
    with no column;
  - an `AuthorizationError` with a different `reason` keeps `status_not_permitted` /
    `approvalStatus`;
  - the existing no-context case also keeps `status_not_permitted` / `approvalStatus`.

  **Verify:** `yarn vitest run app/domains/hazardous-events/application/csv/importRowPolicy.test.ts`
  fails on the `EDIT_LOCKED` case only.

- [x] 7.2 Green: in `rowErrorForDomainError` (`importRowPolicy.ts` ~L348), add the `EDIT_LOCKED`
      branch at the top of the `AuthorizationError` case, importing `EDIT_LOCKED` from
      `../assertNotEditLocked` (design.md D11). **Verify:** the 7.1 command passes.

## 8. PGlite integration (real transactions)

- [x] 8.1 Red/Green: in `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts`,
      add `describe("UpdateHazardousEventUseCase workflow edit lock (6n)")` using the file's
      existing real-adapter wiring. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts`
      passes. Cases:
  - each of SUBMITTED, APPROVED and PUBLISHED rejects with `AuthorizationError`. Afterwards:
    - the event row's `description` and `updated_at` are unchanged;
    - there is no new `audit_logs` row for the event.
  - With a caller transaction, inside `dr.transaction(async (tx) => …)`:
    - move the event's instance to SUBMITTED via `DrizzleWorkflowRepository.update(…, tx)`;
    - call `execute({ …, tx })` and expect `AuthorizationError`;
    - roll the outer transaction back.
  - A DRAFT event and an event with no instance both update successfully (regression).
  - Another tenant's PUBLISHED event gives `NotFoundError`.
- [x] 8.2 Red/Green: create `tests/integration/domains/hazardous-events/RecordSpatialObservationUseCase.test.ts`
      using the same `../../db/setup` import pattern as its sibling files. Wire it with real
      adapters: `DrizzleHazardousEventRepository`, `DrizzleDivisionRepository`,
      `GetWorkflowInstanceByEntityUseCase(DrizzleWorkflowRepository)`, and
      `DrizzleTransactionRunner` where needed. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/RecordSpatialObservationUseCase.test.ts`
      passes. Cases:
  - Each locked status is refused, and no `spatial_observation` row is added.
  - A caller `tx` in which the instance was moved to SUBMITTED is refused, and the outer
    transaction is then rolled back.
  - A DRAFT event and a no-instance event are recorded.
  - A real `CreateHazardousEventUseCase` with a `spatialObservation` records it: the nested check
    sees DRAFT.
  - A real `UpdateHazardousEventUseCase`, wired to the real `RecordSpatialObservationUseCase`, with
    a `spatialObservation` on a DRAFT event records it: the nested check passes.
  - Another tenant's PUBLISHED event gives `NotFoundError`.
- [x] 8.3 Red/Green: stage the CSV race. In `hazardousEventCsvTestHarness.ts`, give
      `buildCsvHarness` an optional override for the import use case's own workflow lookup. The
      default behaviour is unchanged.

  Then, in `tests/integration/domains/hazardous-events/ImportHazardousEventsCsvReviewFixes.test.ts`:
  - add a case whose override delegates to the real lookup, then moves event E's instance to
    SUBMITTED on the same `tx` (design.md D8);
  - an update-mode row changing E's `description` must report `not_editable` on E's line, with no
    column;
  - nothing is written, and the file is rolled back.

  **Verify:**
  `yarn vitest run tests/integration/domains/hazardous-events/ImportHazardousEventsCsvReviewFixes.test.ts`
  passes, and the new case fails if 7.2 is reverted.

- [x] 8.4 Confirm the callers are unchanged by running these as-is:
  - `yarn vitest run tests/integration/domains/hazardous-events/routes/HazardousEventEditRoute.test.ts`;
  - every other CSV import suite built on `hazardousEventCsvTestHarness.ts`
    (`ImportHazardousEventsCsvUseCase.test.ts`, `HazardousEventCsvRoundTrip.test.ts`,
    `ExportHazardousEventsCsvUseCase.test.ts`);
  - `yarn vitest run app/domains/hazardous-events/application/use-cases/CreateHazardousEvent.test.ts`.

  **Verify:** all pass without any test edits beyond those listed in tasks 5–8. If one fails, stop
  and report it: it would be a visible behaviour change, which this change must not make.

## 9. First-round quality gates (2026-12-02, history)

These ran on the diff of tasks 2 to 8. Section 17 runs every gate again on the full final diff.

- [x] 9.1 Gate 1: every test file touched in tasks 2 to 8 was green.
- [x] 9.2 Gate 2: `yarn tsc` was clean.
- [x] 9.3 Gate 3: Prettier, scoped to the changed files, was clean.
- [x] 9.4 Gate 4: anti-pattern review.
- [x] 9.5 Gate 7: project conventions review.

Not carried as open boxes here:

- Gates 5, 6, 8 and 10 move to section 17.
- Gate 9 was skipped as non-visual. That is no longer true, so it moves to section 17.
- **Test quality (mutation testing) is skipped for the rest of 6n, new files included, approved by the
  human on 2026-12-03.** On 2026-12-02 the human said to skip it if the scope is too large. The
  coordinating session reduced it to three files, and that run's initial Stryker dry run timed out
  after about 7 minutes, so there is no score (design.md, "Mutation testing"). The gate is skipped, not
  passed. Do not retry it.

## 10. Corrupt workflow rows: decisions and Gate 9 pre-check

- [x] 10.1 The human approved the recommendations of Q8 to Q11 and Q13 to Q17, and decided Q12
      separately (log once, where handled), all on 2026-12-03. Recorded in design.md; the metadata
      block's `exception-reason` cites the Q8 approval, and the Q11 specs are widened.
- [x] 10.2 Gate 9 classification check. **Verify:**
      `yarn check:design-system --verify-spec --change ca-he-use-case-edit-lock --base origin/dev`
      passes with `legacy-exempt`.
- [x] 10.3 Q18 and Q19 answered by the human on 2026-12-03: Q18 is A, with the DTO flag dropped
      (replacing decision 4's mechanism); Q19 is accepted. Recorded in design.md.

## 11. `findByEntity` fails closed (TDD)

- [x] 11.1 Red: create
      `app/domains/validation-workflow/application/errors/WorkflowInstanceErrors.test.ts`. **Verify:**
      `yarn vitest run app/domains/validation-workflow/application/errors/WorkflowInstanceErrors.test.ts`
      fails. Cases for `WorkflowInstanceCorruptedError`:
  - is a `DomainError`, and not a `ValidationError`, `ConflictError`, `NotFoundError` or
    `AuthorizationError`;
  - `code`, `statusHint` 500, `context` and `i18nKey`;
  - the message contains neither the id nor a status;
  - `cause` is kept, and `LOG_SERIALIZERS.err` output contains the cause's message.

  Also Red in `tests/unit/shared/errors/DomainError.test.ts`: `cause` kept when given, no own `cause`
  otherwise.

- [x] 11.2 Red: correct the 4b29f63c tests in
      `tests/integration/domains/validation-workflow/DrizzleWorkflowRepository.test.ts` (design.md
      D19) and add cases. **Verify:**
      `yarn vitest run tests/integration/domains/validation-workflow/DrizzleWorkflowRepository.test.ts`
      fails on these only. Cases:
  - rejects with the new error, and not a `ValidationError`;
  - its `cause` is the original error, and nothing is logged at any level;
  - a non-`ValidationError` propagates as the same object, with nothing logged;
  - no row still resolves `null`;
  - on a `tx`, a statement after the caught rejection succeeds;
  - two reads at once both reject and the row is unchanged;
  - another entity's row still resolves;
  - `findByEntityIds` still skips and warns (unchanged).
- [x] 11.3 Green: add `DomainError`'s `options`, the class, map the error in `findByEntity` without logging, and update
      `IWorkflowRepository.findByEntity`'s doc comment (design.md D12). **Verify:** 11.1 and 11.2
      pass, and `yarn tsc` is clean.
- [x] 11.4 Red: in `tests/integration/nestjs/DomainErrorFilter.test.ts`, and in
      `app/domains/hazardous-events/presentation/web/throwHazardousEventLoaderError.server.test.ts`
      (create it; none exists). **Verify:** `yarn vitest run` on both fails on the logging cases only.
      Cases for each:
  - `WorkflowInstanceCorruptedError` with a cause: status 500, the code, no `details`, no id and no
    cause text in the body; the filter's translated text with a translator;
  - exactly one line, at `error`, with `err` and the body's `traceId` (helper: with and without a
    request context; filter: the response's id), and the serialized line contains the cause's message;
  - 403, 404, 409 and 422: nothing logged;
  - two failures at once keep their own trace ids;
  - unchanged: a plain `Error`, an `HttpException` and a thrown `Response`.

  Characterization in `mapRouteErrorToView.test.ts`: kind `unexpected` (passes already).

- [x] 11.5 Green: implement design.md D13 in both files. Do not touch the filter's `console.error`
      branch. **Verify:** 11.4 passes, and `yarn vitest run` on `HttpServerBootstrap.test.ts` and the
      HE route suites stays green.

## 12. Use cases refuse a corrupt workflow (TDD)

- [x] 12.1 Add cases to `GetWorkflowInstanceByEntity.test.ts`, `ProcessWorkflowAction.test.ts` and
      `tests/integration/domains/validation-workflow/ApplyImportedWorkflowStatusUseCase.test.ts`.
      **Verify:** `yarn vitest run` on those files; say which pass already, because propagation needs
      no new code. Cases:
  - the same error object propagates with its `cause`, with and without `tx`, and nothing is logged;
  - `it.each` over the seven actions: no `update`, `notify` or audit, and no processed line;
  - a role refusal still comes first, before the read;
  - import: instance and audit unchanged, and the caller's earlier write rolled back;
  - two calls at once both reject.
- [x] 12.2 Add cases to `UpdateHazardousEvent.test.ts` and `RecordSpatialObservation.test.ts`.
      **Verify:** `yarn vitest run` on both. Cases:
  - Update: corrupt on the first read, on the second read only: nothing written, stamped or
    promoted, and no log line at all; in the nested spatial call: the same error, and no log line;
  - Spatial: none of the three downstream calls;
  - a foreign event is `NotFoundError` with no workflow read; a corrupt event with an invalid cause or
    `observationTime` reports corruption;
  - two calls at once both reject.
- [x] 12.3 Add PGlite cases with a real corrupt row to
      `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts` and
      `RecordSpatialObservationUseCase.test.ts`. **Verify:** `yarn vitest run` on both passes, and the
      refusal cases fail when 11.3 is temporarily reverted (Red proof). Cases: refused with rows and
      audit unchanged; a nested spatial refusal rolls the field change back; a caller `tx` rolls back;
      a tenant T2 corrupt event is `NotFoundError`.

## 13. Detail, edit and delete (TDD)

- [x] 13.1 Red: `GetHazardousEventById.test.ts`. **Verify:** `yarn vitest run` on it fails on the new cases. Cases:
  - corrupt: null status, all other lookups made; exactly one `warn` with `err`, one `info`
    with the log field `workflowInstanceCorrupted` and neither `err` nor `workflowStatusMissing`, no `error`;
  - a later lookup failure: rejects with it, after the one `warn`;
  - `onCorruptWorkflow: "reject"`: the same error propagates and nothing is logged; missing and valid workflows resolve as with
    the default;
  - the DTO has the same properties as for a missing workflow, and neither the error nor its cause;
  - any other lookup error propagates;
  - foreign event: `NotFoundError`, no workflow read;
  - a corrupt and a valid read at once do not mix.
- [x] 13.2 Green: implement design.md D14. `HazardousEventDetailDto.ts` does not change. **Verify:** 13.1 and `yarn tsc` pass.
- [x] 13.3 Red: route cases in `HazardousEventEditRoute.test.ts`, with a real corrupt row. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/routes/HazardousEventEditRoute.test.ts`
      fails on them. Cases:
  - loader and action: 500, the code, a `traceId`, no `details`; no form options, no Update, no
    ProcessWorkflowAction; exactly one line, at `error`, with the cause and the envelope's `traceId`, and
    no `warn`; no cause or id in the body;
  - no `EditData`: 403; foreign corrupt event: the same 404 as an unknown id, in loader and action;
  - a row that becomes corrupt after the guard: the same envelope, nothing written;
  - an event that becomes locked after the guard: 403 `FORBIDDEN`, no `details`, unlogged, nothing written;
  - two posts at once: both refused;
  - an event with no workflow row still opens (existing test, unchanged).
- [x] 13.4 Green: implement design.md D15 in `requireEditableEvent`, the only caller with `"reject"`. **Verify:** 13.3 passes.
- [x] 13.5 Characterization: `HazardousEventDetailRoute.test.ts` (one `warn` only, null status, same properties
      as for a missing workflow; foreign is 404; the existing null-status page test covers the indicator), `HazardousEventDeleteRoute.test.ts`
      (data-collector 403, admin and data-validator delete, one `warn` and no `error` in each, foreign is as unknown, two deletes at
      once) and the `composeWorkflowAction` suite (partial failure, one `warn`, no `error`;
      `submit-validation` with a corrupt name lookup, one `warn` from each read), and
      `HazardousEventNewRoute.test.ts` (corrupt parent prefill: opens, one `warn`; another tenant's: as an
      unknown id, unlogged). **Verify:**
      `yarn vitest run` on each passes. The delete cases must fail if D14's catch is removed.

## 14. CSV import skips, or rolls back (TDD)

- [x] 14.1 Red: in `importRowPolicy.test.ts`, the new error maps to `{ code: "workflow_corrupted" }`
      with no column, never `validation` or `not_editable`. **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/csv/importRowPolicy.test.ts` fails on
      that case.
- [x] 14.2 Green: the row code and the mapping branch. **Verify:** 14.1 passes.
- [x] 14.3 Red: import cases with real corrupt rows, in
      `tests/integration/domains/hazardous-events/ImportHazardousEventsCsvReviewFixes.test.ts`. Add
      the harness hook from design.md D19. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/ImportHazardousEventsCsvReviewFixes.test.ts`
      fails on them. Cases, one per scenario of the spec's skip requirement:
  - skip in the middle of a file; status-only; upsert match; precedence over another rule (Q9);
  - an attachment removal on a skipped row deletes no file;
  - unchanged corrupt row; corrupt record not named; all rows skipped;
  - corruption seen only by the nested spatial call: rollback;
  - corruption between the import's read and the write, and after the field write: rollback of every
    row, `workflow_corrupted`, no success log; one `csv_import_rejected` at `error` with `err` and its cause,
    and none at `info`;
  - skip, then a write, then a failing row: rollback, no skipped rows reported, the skip's
    `warn` remains and the rejection is `info`;
  - a skipped event as `parent`: linked when stored values allow, else `cause_after_effect` or
    `conflict`;
  - a T2 corrupt event is `not_found`;
  - two imports at once with the same corrupt record;
  - 250 skipped rows: 200 listed, `skippedCount` 250, 250 `warn` lines;
  - `csv_imported` carries `skipped`; one `warn` per skipped row with `err`, and no `error`;
  - the result contains no error, cause or event id.
- [x] 14.4 Green: implement design.md D17 in `ImportHazardousEventsCsv.ts` and
      `HazardousEventCsvImportResult.ts`; update the typed result literals (D19). **Verify:** 14.3,
      `ImportHazardousEventsCsvUseCase.test.ts`, `HazardousEventCsvRoundTrip.test.ts` and
      `HazardousEventCsvImportRoute.test.ts` pass, and `yarn tsc` is clean.
- [x] 14.5 Red: in `exportRowCells.test.ts`, an invalid `Date` in each workflow timestamp gives an empty
      cell and does not throw. Then Green in `timestampCell` (Q11). Characterization: in
      `ExportHazardousEventsCsvUseCase.test.ts`, a tenant with a corrupt (attribution) row exports in
      full. PGlite accepts an `infinity` timestamptz, so the failure is tested there too, Red first: the
      tenant's export succeeds, and an unchanged row for that record in
      `ImportHazardousEventsCsvReviewFixes.test.ts` is `unchanged`, as is the re-imported exported row of a
      record with an invalid workflow timestamp. **Verify:** `yarn vitest run` on the touched files
      fails on the new cases before Green and passes after.

## 15. CSV import page (TDD)

- [x] 15.1 Red: `csvLocales.test.ts` (`ROW_CODES`, key parity, no em dash) and
      `HazardousEventCsvImportPage.dom.test.tsx`. **Verify:**
      `yarn vitest run app/domains/hazardous-events/presentation/web/csv/csvLocales.test.ts` and
      `yarn vitest run` on the page's file fail on the new cases. Cases: one and several skipped rows in
      EN and FR, inside `role="status"`; none skipped shows no list; all skipped; more than 200;
      ignored columns after the list; focus not moved; the file input cleared; no "more" line when the list
      fits; a `workflow_corrupted` row error shows as any other failure.
- [x] 15.2 Green: the page and both locale files (design.md D18). Do not run bulk formatting on the
      locale files. **Verify:** 15.1 passes, and `yarn i18n:check-missing-keys` reports nothing new.

## 16. E2E evidence

- [x] 16.1 Extend `tests/e2e/hazardous-events/he-preview-csv.spec.ts`: a file with one skipped row
      (EN and FR). The corrupt row is a raw `dr.insert(workflowInstanceTable)`, which the spec file already
      has at hand; clean it up with the file's other seeds. Cover axe on the result, and screenshots at desktop and 375 px. **Verify:**
      `yarn test:e2e tests/e2e/hazardous-events/he-preview-csv.spec.ts` passes.

## 17. Second-round quality gates (before the 6f rebase, history)

Section 23 covers the delta after the rebase. Scope of every gate then: the whole change against `origin/dev`, tasks 2 to 16, tests included. Report
findings with reasoning to the human before deciding fix or defer. Add no deferred-items-register
entry.

- [x] 17.1 Gate 1: `yarn vitest run` on every test file touched in tasks 2 to 15, including the
      page's `*.dom.test.tsx`. **Verify:** all green.
- [x] 17.2 Gate 2: `yarn tsc`. **Verify:** zero errors.
- [x] 17.3 Gate 3: `npx prettier --check <changed files>`, the scoped form of `yarn format:check`.
      **Verify:** clean.
- [x] 17.4 Gate 4: anti-pattern review against `.github/skills/anti-pattern-check/SKILL.md`.
      **Verify:** no listed anti-pattern.
- [x] 17.5 Gate 5: SOLID review by the `solid-reviewer` agent. **Verify:** findings resolved or decided
      by the human.
- [x] 17.6 Gate 6: documentation review by a fresh subagent, one full-diff sweep; comments explain WHY
      and are compact. **Verify:** findings resolved.
- [x] 17.7 Gate 7: project conventions review against `.github/copilot-instructions.md`. **Verify:** no
      convention violated.
- [x] 17.8 Gate 8: run `.github/skills/code-review/SKILL.md` in full via a fresh subagent, with
      attention to design.md D4, D12 and D17. **Verify:** findings resolved or decided by the human.
- [x] 17.9 Gate 9 (`legacy-exempt`), retained in
      `test-results/gate-9/ca-he-use-case-edit-lock/` and
      `openspec/changes/ca-he-use-case-edit-lock/evidence/gate-9-report.md`:
  - 9a: `yarn check:design-system --verify-spec --change ca-he-use-case-edit-lock --base origin/dev`,
    `yarn check:design-system --change ca-he-use-case-edit-lock`, and the applicable
    `.github/skills/design-system-check/SKILL.md` items;
  - 9b: `runWcag22A11yCheck` on the skipped result in EN and FR, and the page's keyboard order;
  - 9c: parity with design.md D18's checklist at desktop and 375 px, audited by a fresh
    `visual-parity-reviewer`.

  **Verify:** the report exists and its findings are resolved or decided by the human.

- [x] 17.10 Gate 10: one fresh, independent reviewer subagent on the final diff, including the tests
      added after the first Gate 8. It is not given earlier findings. It substitutes for the built-in
      `code-review`, which cannot be launched here. **Verify:** findings resolved before archiving.

Test quality: skipped for the whole change (section 9).

## 18. Revision after the 6f rebase

Old task 18.1 (full regression on split evidence) was not accepted by the human. It is replaced by 24.1,
on the rebased code. Old 18.2 and 18.3 are now 24.2 and 24.4.

- [x] 18.1 Read the rebased 6f code and record it (design.md, "State after the 6f rebase, before this
      round", D20 to D25).
- [x] 18.2 The human answered Q20 to Q26 on 2026-12-03: Q21 approved into 6n (22.5 to 22.8), the others as
      recommended. Recorded in design.md.

## 19. Attachment use cases enforce the lock (TDD)

- [x] 19.1 Red: create
      `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts` with
      call-recording fakes. **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts`
      fails on the lock and corrupt cases; say which others pass already. Until 19.4 the harness passes the
      lookup in the current constructor position. Cases, with no role in any command:
  - `it.each` SUBMITTED, APPROVED, PUBLISHED, for a file and for a link: `AuthorizationError` with the shared
    message and exact context; no sector lookup, store, file delete, insert or audit;
  - DRAFT, REVISION_REQUESTED, REJECTED and no instance: stored, returned and audited as before;
  - precedence: empty `tenantId` gives `ValidationError`; a foreign event gives `NotFoundError` with no
    workflow read; the lock wins over an invalid tag, an unsafe URL and a bad extension;
  - the lookup is called once, with the event id and `HE`;
  - the race as interleavings: SUBMITTED seen, nothing done; DRAFT seen, stored;
  - corrupt: the same error object with its `cause`, none of the calls above; foreign corrupt event:
    `NotFoundError`; any other lookup error propagates;
  - two calls at once (`Promise.allSettled`): both rejected when locked, and when corrupt;
  - a failed insert after the store still cleans up the file (existing behaviour).
- [x] 19.2 Red: create
      `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts`.
      **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts`
      fails on the lock and corrupt cases. The same groups as 19.1, with no row delete, file delete or audit on
      refusal, plus: a locked event with an unknown attachment id gives `AuthorizationError`; an unlocked event
      with another event's attachment gives `NotFoundError` and no file delete; two deletions of one
      attachment, one resolves and one is `NotFoundError`.
- [x] 19.3 In `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts`, add the two wiring
      cases of the spec, asserting every dependency by field name. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` passes
      already; the cases guard 19.4's reordering.
- [x] 19.4 Green: implement design.md D20 in both use cases and the two module factories and `inject` lists.
      Remove `actingUserRole` from both commands and the controller's three arguments (file, link, attachment
      delete), in the same step so that `yarn tsc` stays clean. **Verify:** 19.1 to 19.3 pass, `yarn tsc` is
      clean, and `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsController.test.ts`
      passes unchanged.
- [x] 19.5 Refactor: one short WHY line per comment. **Verify:** 19.4's commands still pass.

## 20. Remove the remaining role inputs

- [x] 20.1 Red: in `UpdateHazardousEvent.test.ts`, a DRAFT event updated with an object held in a variable that
      also carries `actingUserRole: "data-viewer"` persists (6f's leftover check refuses it today). **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts` fails
      on it. In the same file and `RecordSpatialObservation.test.ts`, add a type-level assertion that the command has
      no `actingUserRole` property (`expectTypeOf` or an equivalent that
      `yarn tsc` checks). **Verify:** `yarn tsc` fails on both.
- [x] 20.2 Green: design.md D21. Remove 6f's check and its unused imports from `UpdateHazardousEvent.ts`,
      `actingUserRole` from both commands, and the controller's `PUT` and spatial arguments. Keep `auditAction`,
      `actingUserId`, `auditLogPort`, and Delete's role. **Verify:** `yarn tsc` is clean; `yarn vitest run` on
      both unit files, `UpdateHazardousEventUseCase.test.ts`, `RecordSpatialObservationUseCase.test.ts` and
      `HazardousEventsController.test.ts` pass, the last one unchanged; and a grep for `actingUserRole` in
      `app/domains/hazardous-events` finds only Delete (use case and controller), the CSV import's status call,
      `presentation/web` and tests.

## 21. Delete with a corrupt workflow (TDD)

- [x] 21.1 Red: in `DeleteHazardousEvent.test.ts`, give the harness an optional workflow-lookup fake (default
      unchanged). **Verify:**
      `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts` fails
      on the corrupt cases only. Cases:
  - corrupt, admin and data-validator: deleted, one `warn` with `err`, one `hazardous_event.deleted`, no `error`;
  - corrupt, data-collector: `AuthorizationError`, no transaction, one `warn`;
  - corrupt with a dependent: `ConflictError`, nothing deleted, the `warn` remains;
  - corrupt, then a repository failure: that error propagates, after the one `warn`;
  - another lookup error: propagates, nothing logged;
  - no role: no lookup; foreign event: `NotFoundError`, no lookup, nothing logged;
  - the role rule for readable statuses, characterization: data-collector on each status, admin on PUBLISHED;
  - two calls at once, both past the workflow read: deleted and audited once, one `warn` each.
- [x] 21.2 Red: in `tests/integration/domains/hazardous-events/DeleteHazardousEventUseCase.test.ts`, with a real
      corrupt row and the real lookup: admin deletes event and workflow row; data-collector refused and both
      rows kept; another tenant is `NotFoundError`. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/DeleteHazardousEventUseCase.test.ts` fails on
      the admin and data-collector cases.
- [x] 21.3 Green: design.md D22. **Verify:** 21.1, 21.2 and
      `yarn vitest run tests/integration/domains/hazardous-events/routes/HazardousEventDeleteRoute.test.ts`
      (unchanged, one `warn` per request) pass.

## 22. REST API results (PGlite, HTTP)

- [x] 22.1 Red: create
      `tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts` (setup import `../../db/setup`), with a spy on
      `GetHazardousEventByIdUseCase.execute` that expects `onCorruptWorkflow: "degrade"`. **Verify:**
      `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts`
      fails on that case.
- [x] 22.2 Green: design.md D23. **Verify:** 22.1 passes.
- [x] 22.3 Characterization in the same file. The delete cases must fail if 21.3 is reverted (it gives 500);
      the locked and corrupt attachment cases must fail if 19.4's check is removed. **Verify:** 22.1's command
      passes. Cases:
  - each of the five edit endpoints on each locked status, as admin: 403 `FORBIDDEN`, no `details`; rows,
    audit and upload directory unchanged; nothing logged at `warn` or `error`;
  - the five endpoints on a corrupt event, as admin and data-collector: 500, the code, no `details`, no cause or
    workflow row id in the body, nothing changed, exactly one `error` line with the body's `traceId`;
  - a file upload on a corrupt event leaves no file;
  - `GET /:id` corrupt: 200, null status, the same properties as for no workflow row, one `warn`, no `error`;
  - `GET /:id` of a corrupt and a valid event at once;
  - `DELETE /:id` corrupt: admin and data-validator 204, data-collector 403, one `warn` each, no `error`;
    two at once: 204 or 404;
  - every endpoint with another tenant's locked or corrupt event: 404, as for an unknown id;
  - data-viewer and a key with no role: 403 on every edit and delete endpoint of a `DRAFT` event, no use case
    called;
  - a locked event with a malformed id, an invalid body, no file and an oversized file: 400, 422, 422 and 413;
  - two edits at once on a locked event (403, 403) and on a corrupt one (500, 500, distinct `traceId`s).
- [x] 22.4 **Verify:** `git diff --stat` shows `HazardousEventsController.test.ts` unchanged, and
      `yarn vitest run` on it, `ListSpatialObservations.test.ts`, `DomainErrorFilter.test.ts` and
      `tests/integration/guards` is green.

- [x] 22.5 Red: in `tests/integration/nestjs/DomainErrorFilter.test.ts`, add a second test module that applies
      `RequestContextMiddleware` to a stub controller, which records `getRequestContext()` in the handler and
      logs one line before throwing. **Verify:**
      `yarn vitest run tests/integration/nestjs/DomainErrorFilter.test.ts` fails on the context cases only.
      Cases:
  - `it.each` over every branch (4xx and 5xx `DomainError`, `InvalidLocaleTagError`, `HttpException`, plain
    `Error`): the body's `traceId` is the context's;
  - the 5xx line and the `console.error` line carry it, and so does the handler's own line (checked with
    `contextMixin()`);
  - a guard 401 and a pipe 400: the body carries the context's id, recorded by a guard that runs first;
  - a multipart route using `FileInterceptor`: a failing handler and an oversized file;
  - two requests at once: each body and line carries its own context's id, and the ids differ;
  - no context (an unmatched route and the existing stub controller): a generated UUID, equal in body and
    line; two at once differ. These pass already.
- [x] 22.6 Red: the same over the real modules. In `HazardousEventsControllerEditLock.test.ts`, a corrupt edit:
      the body, the `error` line and the context id (recorded by a spy on the use case) match; a corrupt
      `GET /:id` whose later lookup throws: the `warn`, the `console.error` line and the body match; a 422 and a
      413 upload; two concurrent failures from two tenants, with distinct ids and each line's own tenant. In
      `tests/integration/domains/divisions/DivisionsController.test.ts`: a spied `ListDivisionsUseCase` that
      records the context and throws; a 400; a 401; two at once. Record the context of guard and pipe failures
      with a spy on `withRequestContext`'s store or on a guard, whichever is simplest. **Verify:**
      `yarn vitest run` on both files fails on these cases only.
- [x] 22.7 Green: design.md D26, one line in `DomainErrorFilter.server.ts`. Do not edit Notices code.
      **Verify:** 22.5 and 22.6 pass, with the existing cases of `DomainErrorFilter.test.ts` unchanged, and
      `yarn vitest run tests/integration/nestjs tests/integration/domains/notices tests/integration/guards`
      shows no new failure (`UnifiedSinglePortServer.test.ts` fails already).
- [x] 22.8 Refactor: at most one short WHY line. **Verify:** 22.7's commands again.

## 23. Quality gates over the new delta

Scope: the diff of sections 19 to 22 against `0262a453`, the filter change (22.5 to 22.8) and tests
included. Report findings with reasoning to the human before deciding fix or defer. Add no deferred-items-register entry.

- [x] 23.1 Gate 1: `yarn vitest run` on every test file touched or created in sections 19 to 22. **Verify:**
      all green.
- [x] 23.2 Gate 2: `yarn tsc`. **Verify:** zero errors.
- [x] 23.3 Gate 3: `npx prettier --check <changed files>`, the scoped form of `yarn format:check`.
      **Verify:** clean.
- [x] 23.4 Gate 4: anti-pattern review against `.github/skills/anti-pattern-check/SKILL.md`. **Verify:** no
      listed anti-pattern.
- [x] 23.5 Gate 5: SOLID review by the `solid-reviewer` agent. **Verify:** findings resolved or decided by the
      human.
- [x] 23.6 Gate 6: documentation review by a fresh subagent, one sweep of the new delta
      (section 17 swept the rest). **Verify:** findings resolved.
- [x] 23.7 Gate 7: project conventions review against `.github/copilot-instructions.md`. **Verify:** no
      convention violated.
- [x] 23.8 Gate 8: `.github/skills/code-review/SKILL.md` in full, via a fresh subagent, with attention to
      design.md D20 to D22 and D26. **Verify:** findings resolved or decided by the human.
- [x] 23.9 Gate 9: the only presentation file is `HazardousEventsController.server.ts`, which renders nothing
      (Q23). Run 9a: `yarn check:design-system --verify-spec --change ca-he-use-case-edit-lock --base origin/dev`
      and `yarn check:design-system --change ca-he-use-case-edit-lock`. Record 9b and 9c as not applicable, with
      the reason, in `evidence/gate-9-report.md`. **Verify:** 9a passes. If a rendered file changes, run Gate 9
      in full.
- [x] 23.10 Gate 10: one fresh, independent reviewer subagent on the new delta, not given earlier findings. It
      substitutes for the built-in `code-review`, which cannot be launched here. **Verify:** findings resolved
      before archiving.

Dispositions: the human accepted all gate recommendations on 2026-12-04 (relayed by the coordinating
session).

- `AddHazardousEventAttachmentUseCase`'s wide repository port: passed to 6f's author (Q25).
- Delete's optional role check: settled with Q24.
- Older stale comments and titles, and test nits: accepted.

Limits of these gates:

- Gates 5, 6, 8 and 10 have not seen the small test edits made after them. Gates 1 to 3 were re-run.
- Gates 4 and 7 are the implementer's own reviews, not a fresh reviewer's.

Test quality (mutation testing): skipped for the whole change (section 9).

## 24. Regression and archive

- [x] 24.1 Run one full `yarn test:run2` on the rebased code, after section 23: one uninterrupted run, not
      split by project. **Verify:** compare the failing tests with the reference `baseline-run2.txt` by full
      test name:
  - the reference is
    `C:\Users\ANGESH-WORKSTATION\AppData\Local\Temp\claude\a7635707574c974f\34a18841-3b48-4983-8012-e40b2dcc4935\scratchpad\baseline-run2.txt`
    (2026-12-02, before the 6f rebase: 7 files and 7 tests failed, 4507 passed);
  - its failing names: the division-tree fetch case of `HazardousEventDivisionListDialog.dom.test.tsx`; the
    Invite-user case of `access-management.dom.test.tsx`; the empty/duplicate-name case of
    `api-keys.dom.test.tsx`; the `zh` case of `settingsService.languagePersistence.test.ts`; two cases of
    `HttpServerBootstrap.test.ts`; `UnifiedSinglePortServer.test.ts` (suite); one prototype-evidence case of
    `checkDesignSystem.test.ts`;
  - report each of these by name, passing or failing: the DOM timeouts in `system-settings.dom.test.tsx` and
    `organization-management.dom.test.tsx` (their earlier sightings were all with 6n code
    present, and they are not in the reference, so nothing shows them failing without 6n), and `UnifiedSinglePortServer.test.ts` (hook timeout;
    it also fails alone);
  - a failure whose name is not in the reference is a new failure until a run on the code without 6n shows
    otherwise;
  - whatever still fails becomes a must-fix for the next intent (human decision). Give the human the list.

  **Result** (reported by the implementer, recorded 2026-12-04): 5137 passed; 7 tests and the
  `UnifiedSinglePortServer` suite failed.
  - New against the reference: `system-settings.dom.test.tsx` and `countryAccountService.clone`. Both are
    timeouts and pass alone. No run without 6n exists, so their cause is unproven.
  - Must-fix for the next intent: `UnifiedSinglePortServer`; `settingsService.languagePersistence` (`zh`);
    `checkDesignSystem` (prototype-evidence); `HazardousEventDivisionListDialog.dom`;
    `access-management.dom`; `api-keys.dom`; `system-settings.dom`; `countryAccountService.clone`.
  - Watch: `HttpServerBootstrap`. It and `organization-management.dom` are not among the failures above.

- [x] 24.2 Present the final state to the human and get approval for the archive. Include: the two overdue
      release prerequisites, the FR copy, the attachment lost update as a must-fix before release, and the
      answers to Q20 to Q26. **Verify:** the approval is recorded. Approved by the human on 2026-12-04; the
      human also confirmed the FR copy as final.
- [x] 24.3 Right before the archive, edit `openspec/specs/domain-error-filter/spec.md` and
      `openspec/specs/domain-error-hierarchy/spec.md` by hand (**approved by the human, 2026-12-03**, Q26): add
      the title and a `## Purpose`, and change the heading `## ADDED Requirements` to `## Requirements`. Change
      nothing else. **Verify:** the diff shows only those lines, and
      `openspec validate domain-error-filter --type spec` and
      `openspec validate domain-error-hierarchy --type spec` pass.
- [x] 24.4 Run `opsx:archive` for `ca-he-use-case-edit-lock` on this branch before raising the PR. Tick every
      checkbox first. **Verify:** the change has moved under `openspec/changes/archive/`, every capability under
      its `specs/` folder has been updated in `openspec/specs/`, and
      `openspec validate hazardous-events-controller --type spec --strict` passes.
