## 1. Decision confirmed with the human (2026-12-14)

- [x] 1.1 Confirmed #887 rule: **role-aware** for `DELETE /api/v2/hazardous-events/:id` (matching web UI and validation workflow table: `admin` and `data-validator` allowed in all statuses; `data-collector` only in `DRAFT`, `REVISION_REQUESTED`, `REJECTED`; `data-viewer` / `null` / unknown always refused).
- [x] 1.2 Confirmed unconditional enforcement in `DeleteHazardousEventUseCase` (no silent skip when `actingUserRole` is omitted).

## 2. Role × status delete policy characterization (`editPolicy.test.ts`)

- [x] 2.1 Add full matrix unit tests for `isStatusAwareDeleteBlocked` in
      `app/domains/hazardous-events/application/editPolicy.test.ts` covering every role in `roles`
      (`data-viewer`, `data-collector`, `data-validator`, `admin`, `super_admin`) plus `null` and
      `undefined` × every `STATUS_VALUES` entry plus `null`.
      **Verify:** `yarn vitest run app/domains/hazardous-events/application/editPolicy.test.ts` passes.

## 3. Unconditional enforcement in `DeleteHazardousEventUseCase` (TDD)

- [x] 3.1 Red (unit): In `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts`:
  - Update existing test helper/calls to pass `getWorkflowInstanceByEntityUseCase` and an explicit
    authorized `actingUserRole` (e.g. `"admin"` or `"data-collector"` on `DRAFT`) where testing
    non-policy behavior (dependents, concurrency, audit, file cleanup).
  - Add failing tests asserting:
    - calling `execute()` with runtime `actingUserRole: undefined as unknown as null` rejects with
      `AuthorizationError` and performs no dependent checks, delete, file cleanup, or audit write;
    - `actingUserRole: null`, `"data-viewer"`, `"super_admin"`, or unknown string rejects with
      `AuthorizationError` even on a `DRAFT` event;
    - `"admin"` and `"data-validator"` succeed across all `STATUS_VALUES` and `null`;
    - `"data-collector"` succeeds on `DRAFT`, `REVISION_REQUESTED`, `REJECTED` and rejects with
      `AuthorizationError` on `SUBMITTED`, `APPROVED`, `PUBLISHED`, and `null`;
    - missing/foreign-tenant event still rejects with `NotFoundError` before reading workflow.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts` fails on the new unconditional-enforcement cases.

- [x] 3.2 Green: In `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts`:
  - Make `DeleteHazardousEventCommand.actingUserRole: string | null` required.
  - Make constructor dependency `getWorkflowInstanceByEntityUseCase` required.
  - Remove the `if (command.actingUserRole !== undefined && this.getWorkflowInstanceByEntityUseCase)`
    bypass so the workflow lookup and `isStatusAwareDeleteBlocked` check always run after `findById`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts` passes.

- [x] 3.3 Update web route caller `app/routes/$lang+/_authenticated+/he-preview+/delete.$id.tsx` to
      pass `actingUserRole: role ?? null` into `DeleteHazardousEventUseCase.execute(...)`.
  **Verify:** Update any spy assertions in
  `tests/integration/domains/hazardous-events/routes/HazardousEventDeleteRoute.test.ts` if they assert
  exact `execute()` arguments, and run:
  `yarn vitest run tests/integration/domains/hazardous-events/routes/HazardousEventDeleteRoute.test.ts`.

## 4. Integration tests (`yarn test:run2`)

- [x] 4.1 Update `tests/integration/domains/hazardous-events/DeleteHazardousEventUseCase.test.ts` to
      pass `getWorkflowInstanceByEntityUseCase` and `actingUserRole` in all test calls, and add an
      integration test confirming a runtime-`undefined` / `null` role is refused with
      `AuthorizationError` without mutating DB or disk.
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/DeleteHazardousEventUseCase.test.ts` passes.

- [x] 4.2 Extend `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` and/or
      `tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts` to verify
      `DELETE /api/v2/hazardous-events/:id` across roles and statuses:
  - `admin` and `data-validator`: `204` on `DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, `APPROVED`,
    `PUBLISHED`;
  - `data-collector`: `204` on `DRAFT`, `REVISION_REQUESTED`; `403` on `SUBMITTED`, `APPROVED`,
    `PUBLISHED`, missing, and corrupt;
  - `data-viewer`: `403` on `DRAFT` (edge guard, use case not called).
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/HazardousEventsController.test.ts tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts` passes.

## 5. Quality Gates (Gates 1–8; Gate 9 N/A — non-visual)

- [x] 5.1 Run `yarn tsc` and confirm zero type errors across the repo.
- [x] 5.2 Run `yarn test:run2` and confirm all unit + PGlite integration tests pass (325/325 passed locally across the 5 affected suites; controller upload suites require writable `uploads/`).
- [x] 5.3 Run `npx prettier --check` on all modified files.
- [x] 5.4 Review diff against `.github/skills/anti-pattern-check/SKILL.md` and
      `.github/skills/code-review/SKILL.md`, then present diff for human review before running
      `openspec archive ca-he-delete-policy-887`.
