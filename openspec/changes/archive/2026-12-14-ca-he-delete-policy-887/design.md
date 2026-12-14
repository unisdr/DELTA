## UI governance and traceability metadata

```yaml
design-system:
  repository: https://github.com/unisdr/delta-design
  version-or-tag: v0.7.5
  commit: 6a4628c

feature-prototype:
  repository: https://github.com/unisdr/delta-feature-prototypes
  path: not-applicable
  commit: not-applicable
  status: not-required
  exception-reason: "Backend-only authorization and OpenSpec governance change (#887); no UI layout, token, copy, or interaction changes."

ui-classification: non-visual
```

## Context

Issue #887 identified two issues on `DELETE /api/v2/hazardous-events/:id` and
`DeleteHazardousEventUseCase`:

1. `isStatusAwareDeleteBlocked(role, workflowStatus)` in
   `app/domains/hazardous-events/application/editPolicy.ts` (L22–35) allows `admin` and
   `data-validator` to delete in any status, and restricts `data-collector` to `DRAFT`,
   `REVISION_REQUESTED`, and `REJECTED` (failing closed on `null`). This matched the web UI and
   validation workflow table, but conflicted with an earlier 1 December note proposing a
   status-only rule for REST API deletes.
2. `DeleteHazardousEventUseCase` in
   `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts`:
   - `DeleteHazardousEventCommand.actingUserRole?: string | null` (L35) is optional.
   - Constructor parameter `getWorkflowInstanceByEntityUseCase?` (L90–93) is optional.
   - `execute()` (L105–139) wraps the workflow lookup and `isStatusAwareDeleteBlocked` check in
     `if (command.actingUserRole !== undefined && this.getWorkflowInstanceByEntityUseCase)`,
     allowing any caller that omits `actingUserRole` — including the web route
     `app/routes/$lang+/_authenticated+/he-preview+/delete.$id.tsx` (L56) — to skip the use-case
     delete guard completely.

## Decisions

### D1. Confirmed policy for REST API `DELETE /api/v2/hazardous-events/:id`: Role-aware
- Confirmed with the human on 2026-12-14.
- REST API `DELETE /api/v2/hazardous-events/:id` retains the **role-aware** rule implemented by
  `isStatusAwareDeleteBlocked(role, workflowStatus)` — consistent with the web UI and the
  validation workflow matrix (`admin` / `data-validator` allowed in all statuses; `data-collector`
  only in `DRAFT`, `REVISION_REQUESTED`, `REJECTED`; `data-viewer` / unknown / `null` always
  refused).
- `app/domains/hazardous-events/application/editPolicy.ts` requires no behavioral change, only
  explicit OpenSpec specification and full matrix unit-test coverage.

### D2. Unconditional enforcement in `DeleteHazardousEventUseCase`
- Change `DeleteHazardousEventCommand`:
  ```ts
  export interface DeleteHazardousEventCommand {
  	id: string;
  	tenantId: string;
  	actingUserId: string;
  	/** Enforces status-aware delete policy unconditionally before mutating. */
  	actingUserRole: string | null;
  	/** Optional override for the audit_logs.action label (defaults to "delete"). */
  	auditAction?: string;
  }
  ```
- Change `DeleteHazardousEventUseCase` constructor parameter #9 from optional to required:
  ```ts
  private readonly getWorkflowInstanceByEntityUseCase: Pick<
  	GetWorkflowInstanceByEntityUseCase,
  	"execute"
  >,
  ```
- In `execute()`, remove the outer `if (command.actingUserRole !== undefined && this.getWorkflowInstanceByEntityUseCase)` condition so lines 109–138 always execute after `findById(command.id, command.tenantId)`.
- If a JS/untyped caller passes `actingUserRole: undefined` at runtime, `isStatusAwareDeleteBlocked(undefined, status)` returns `true` and throws `AuthorizationError` (fails closed).
- `HazardousEventsModule.server.ts` (L276–314) already injects `GetWorkflowInstanceByEntityUseCase`, and `HazardousEventsController.server.ts` (L305–311) already passes `actingUserRole: req.role ?? null` — neither requires structural changes.

### D3. Web delete route passes `actingUserRole` and drops duplicate pre-check
- In `app/routes/$lang+/_authenticated+/he-preview+/delete.$id.tsx`, keep `requireDeleteRole(role)`
  at the edge (so non-`EditData` roles fail fast without touching the DB) and delegate directly to
  `DeleteHazardousEventUseCase.execute({ id, tenantId, actingUserId: session.user.id, actingUserRole: role ?? null })`.
- Removing the redundant `GetHazardousEventByIdUseCase` + `requireStatusAwareDeletePermission`
  pre-check avoids loading spatial observations, causal edges, taxonomy, and audit logs on every
  delete, and preserves the ADR-004 invariant that a corrupt workflow row logs exactly one `warn`
  line per delete request.

### D4. Out of scope (tracked separately)
- `data-viewer` read visibility on by-ID `GET` endpoints (Gap #2) — separate change.
- Atomic audit logs and rollback file-cleanup warning logs (#888, #889) — separate change.
- Moving the workflow status read inside `DeleteHazardousEventUseCase`'s `findByIdForUpdate`
  transaction — deferred; `delete-hazardous-event` spec keeps the current post-`findById`
  workflow read order and `WorkflowInstanceCorruptedError` handling.

## Risks / Trade-offs

- **Test harness churn:** Existing unit tests in `DeleteHazardousEvent.test.ts` and integration
  tests in `DeleteHazardousEventUseCase.test.ts` that construct `DeleteHazardousEventUseCase`
  without `getWorkflowInstanceByEntityUseCase` or call `execute()` without `actingUserRole` will
  fail `yarn tsc` until updated. That compile-time failure is intentional — it proves no caller can
  silently bypass the delete guard.
- **Web route extra read:** Passing `actingUserRole` in `he-preview+/delete.$id.tsx` adds one
  lightweight indexed lookup on `workflow_instance(entity_id, entity_type)` inside
  `DeleteHazardousEventUseCase` (after the route's own `GetHazardousEventByIdUseCase` check). This
  is acceptable for delete frequency and mirrors `UpdateHazardousEventUseCase`'s defense-in-depth
  pattern.
