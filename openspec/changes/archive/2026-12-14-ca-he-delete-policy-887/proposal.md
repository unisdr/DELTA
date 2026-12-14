## Why

Issue [#887](https://github.com/PreventionWeb/delta/issues/887) (part of #803 / 6f) raised two open items on hazardous-event deletion:

1. **Unrecorded policy decision for REST API `DELETE /api/v2/hazardous-events/:id`:** The current controller passes `actingUserRole: req.role ?? null` into `DeleteHazardousEventUseCase`, applying the role-aware rule (`admin` and `data-validator` may delete in any workflow status; `data-collector` only in `DRAFT`, `REVISION_REQUESTED`, `REJECTED`). This conflicted with an earlier 1 December note calling for a status-only API rule, and no OpenSpec requirement recorded the final decision.
2. **Optional-field bypass in `DeleteHazardousEventUseCase`:** `DeleteHazardousEventCommand.actingUserRole` (`DeleteHazardousEvent.ts` L35) and constructor parameter `getWorkflowInstanceByEntityUseCase` (L90–93) are both optional. Whenever a caller omits `actingUserRole` (for example `app/routes/$lang+/_authenticated+/he-preview+/delete.$id.tsx` L56, or any future internal/API caller), `DeleteHazardousEventUseCase.execute()` skips the workflow read and `isStatusAwareDeleteBlocked` check completely (L105–139).

**Confirmed decision (human review, 2026-12-14):**
- REST API `DELETE /api/v2/hazardous-events/:id` SHALL use the **role-aware** delete rule, matching the web UI and the validation workflow matrix:
  - `admin` and `data-validator`: allowed to delete in every workflow status (`DRAFT`, `SUBMITTED`, `REVISION_REQUESTED`, `APPROVED`, `REJECTED`, `PUBLISHED`, and missing/corrupt `null`).
  - `data-collector`: allowed to delete only in `DRAFT`, `REVISION_REQUESTED`, and `REJECTED`; refused with `403` (`AuthorizationError`) in `SUBMITTED`, `APPROVED`, `PUBLISHED`, or `null` (missing/corrupt).
  - `data-viewer`, `super_admin`, `null`, or any unrecognized/missing role: refused with `403` (`AuthorizationError`) in every status.
- `DeleteHazardousEventUseCase` SHALL enforce this rule **unconditionally** for every caller, with no optional-field or optional-dependency bypass.

## What Changes

- **Make `actingUserRole` and `getWorkflowInstanceByEntityUseCase` required on `DeleteHazardousEventUseCase`** (`app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts`):
  - Change `DeleteHazardousEventCommand.actingUserRole` from `actingUserRole?: string | null` to required `actingUserRole: string | null`.
  - Change constructor parameter `getWorkflowInstanceByEntityUseCase` from optional (`?`) to required.
  - Remove the `if (command.actingUserRole !== undefined && this.getWorkflowInstanceByEntityUseCase)` guard so the workflow read and `isStatusAwareDeleteBlocked(command.actingUserRole, existingWorkflow?.status ?? null)` check run unconditionally on every call (after the tenant-scoped `findById` check). A runtime-`undefined` `actingUserRole` (bypassing TypeScript) fails closed via `isStatusAwareDeleteBlocked`, throwing `AuthorizationError`.
- **Update web delete route caller** (`app/routes/$lang+/_authenticated+/he-preview+/delete.$id.tsx`):
  - Pass `actingUserRole: role ?? null` into `DeleteHazardousEventUseCase.execute(...)` so the web route keeps its edge guard (`requireDeleteRole` + `requireStatusAwareDeletePermission`) while also satisfying the use case's unconditional backstop.
- **Record the decision in OpenSpec**:
  - Update `openspec/specs/delete-hazardous-event/spec.md` to require unconditional role-aware delete enforcement on every call (removing the "without `actingUserRole` make no workflow read" escape hatch).
  - Update `openspec/specs/hazardous-event-edit-policy/spec.md` to record `isStatusAwareDeleteBlocked`'s canonical role × status contract and REST API `DELETE /api/v2/hazardous-events/:id` parity with the web UI.
- **Update & expand Vitest tests (`yarn test:run2`)**:
  - Update existing unit/integration harnesses that omitted `actingUserRole` or `getWorkflowInstanceByEntityUseCase` when calling/constructing `DeleteHazardousEventUseCase`.
  - Add explicit unit tests for `isStatusAwareDeleteBlocked` across the full role × status matrix, unconditional enforcement (including runtime-`undefined` `actingUserRole` failing closed), and REST `DELETE /api/v2/hazardous-events/:id` coverage for `admin`, `data-validator`, `data-collector`, and `data-viewer` across all workflow statuses.

## Impact

- **UI classification:** `non-visual` (backend authorization and OpenSpec governance only; no UI or copy changes).
- **Affected production files:**
  - `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts`
  - `app/routes/$lang+/_authenticated+/he-preview+/delete.$id.tsx`
  - *(Verified unchanged: `app/domains/hazardous-events/application/editPolicy.ts`, `app/domains/hazardous-events/presentation/HazardousEventsController.server.ts`, `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts` already pass/wire `actingUserRole` and `GetWorkflowInstanceByEntityUseCase`.)*
- **Affected test files:**
  - `app/domains/hazardous-events/application/editPolicy.test.ts`
  - `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts`
  - `tests/integration/domains/hazardous-events/DeleteHazardousEventUseCase.test.ts`
  - `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts`
  - `tests/integration/domains/hazardous-events/HazardousEventsControllerEditLock.test.ts`
  - `tests/integration/domains/hazardous-events/routes/HazardousEventDeleteRoute.test.ts`
- **Test tier:** `yarn test:run2` (unit + PGlite integration) and `yarn tsc`.
