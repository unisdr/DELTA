# Disaster Events + Disaster Records — bounded-context decision

**Decided 2026-11-30.** Step 3 of the DE + DR refactor planning. Inputs: the refreshed Herbrand model
(`docs/behaviour-analysis-3`), graph insights, and the behaviour gaps it found.

The Herbrand model mirrors **current code**. Where current behaviour differs from correct behaviour, the
gap is tracked in one of two places (gap IDs `G1`–`G18` are kept as stable labels; the model's YAML
descriptions cite them):

- **Security gaps** are must-fix scope of this refactor, listed below under "Must-fix security scope".
- **Behaviour-change gaps** need PM/business approval and must not block the refactor. They live in the
  [deferred-items register](../deferred-items-register.md): G1 → DEF-069, G2 → DEF-070, G3 → DEF-071,
  G4 → DEF-072, G5 → DEF-073, G8 → DEF-047, G9 → DEF-074, G10 → DEF-075, G11 → DEF-076,
  G12 → DEF-077, G16 → DEF-078, G17 → DEF-079.

## Decision

One bounded context, **`app/domains/disaster-events/`** (per ADR-009 nesting), built around two
aggregate roots:

- **`DisasterEvent`**: fields, hazardous-event and DE causality links (persisted via the existing
  `event-causality` context), spatial footprint, attachments, links.
- **`DisasterRecord`**: fields and the link to its disaster event (DR owns it), spatial footprint.

**Small aggregates (step 4, 2026-11-30):** each sub-entity that users and the API create, edit and delete
on its own is its own aggregate in the same context, referencing its parent by id:

- DisasterEvent's: assessments, declarations, responses.
- DisasterRecord's: damages, losses, disruption, non-economic losses, sector relations, human effects.
- Human-effects custom config is a per-tenant aggregate.

The table-by-table map is in
[disaster-events-er-diagram.md](../../database/disaster-events/disaster-events-er-diagram.md). No business
rule needs a root and its children consistent in one transaction. The DE form's single save keeps its
current behaviour by using one unit of work across several aggregates.

Also inside the context:

- The DE **cost totals** become a projection maintained in the same context from DR children.
- The **cross-aggregate approval rules** become domain services in the context:
  - a disaster event can't be validated or published without an approved linked record;
  - the last approved record of an approved event can't be deleted (and, if DEF-079 is approved,
    unlinked).

  They plug into `validation-workflow`, which already lists `DE`/`DR` entity types.

- A shared **parent guard** checks that a child's parent is in the session tenant and not approval-locked.

`event-causality` and `validation-workflow` stay separate contexts.

## Why not two contexts

DE and DR depend on each other in both directions:

- DE validate/publish reads DR approval statuses.
- DR delete/unlink reads the DE's status.
- Both write the record→event link (DR form and DE form).
- DR children write DE cost totals.

Two contexts would need ports in both directions, which is a dependency cycle. The graph agrees:

- DE core and DR core form **separate aggregate clusters**, so two aggregate roots.
- They are joined by the cost-rollup decision cluster (`compose-disaster-event` +
  `compose-record-breakdown` + `recalculate-disaster-event-costs`) and by the shared approval cluster,
  so one consistency boundary.

## Must-fix security scope

Each item closes when the roadmap intent that fixes it merges. None needs a schema change.

| Gap | Area                                                                                                          | Current behaviour                                                                                                                                                                                                                                                                                                    | Fix                                                                                                   | Source                                                                                                                                                                           |
| --- | ------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| G6  | DE compose (= DEF-046)                                                                                        | DE-to-DE causal links accept disaster events from another tenant; the tenant-scoped cycle search also skips them                                                                                                                                                                                                     | Same tenant only (confirmed rule), like the HE link guard                                             | `disaster-event+/edit.$id.tsx:733-899`                                                                                                                                           |
| G7  | DE compose                                                                                                    | Legacy parent `disaster_event.disaster_event_id` is writable via form/API/CSV `fieldsDef` without a tenant check **(inferred, verify)**                                                                                                                                                                              | Same tenant only                                                                                      | `frontend/events/disastereventform.tsx:404,418,452`; `models/event.ts` DE create/update                                                                                          |
| G13 | DR sector-relation delete                                                                                     | **Deleting one record's sector relation deletes every damages, losses and disruption row with that sector ID across all records and all tenants** (`sector` is shared reference data); no transaction, errors swallowed. **Urgent, live in production; hotfix parked 2026-11-28**                                    | Delete only this record + sector's breakdown rows, atomically                                         | `disaster-record+/edit-sec.$disRecId+/delete.ts:53-62`; `models/damages.ts:846`, `losses.ts:698`, `disruption.ts:695`; link at `disaster-record+/edit.$id.tsx:678`               |
| G14 | DR sector-relation + non-economic-losses delete                                                               | Both deletes run in GET loaders reached by plain links (CSRF-able, triggerable by crawlers/link-followers), with errors swallowed                                                                                                                                                                                    | Delete only via a POST action, errors surfaced                                                        | `edit-sec.$disRecId+/delete.ts`; `non-economic-losses.$id+/delete.ts`                                                                                                            |
| G15 | Record lock (DE + DR)                                                                                         | The approval lock (`canEditDataCollectionRecord`: no edits while waiting-for-validation/validated/published) is enforced on save only for sector relations and non-economic losses. DE and DR edit apply it in the page loader only. Damages/losses/disruption, human effects and the DE/DR JSON APIs never apply it | Enforce the lock server-side on every write path to a locked event/record and its children            | `roles.ts`; `disaster-record+/edit.$id.tsx:176`; `disaster-event+/edit.$id.tsx:1914`; `edit-sub.$disRecId+/**`; `api+/disaster-{event,record}+/*`                                |
| G18 | Breakdown create                                                                                              | Damages, losses and disruption create take `recordId` from the form and never check it belongs to the session tenant                                                                                                                                                                                                 | Verify record ownership in the session tenant, like update/delete                                     | `models/damages.ts:604-626`, `losses.ts:464`, `disruption.ts:447`                                                                                                                |
| G19 | Sector-relation create (found 2026-11-30, roadmap Pass 2)                                                     | `disRecSectorsCreate` (API `add`) inserts with the `disasterRecordId` from the payload and never checks the record belongs to the API key's tenant                                                                                                                                                                   | Verify record ownership in the tenant                                                                 | `models/disaster_record__sectors.ts:223-253`; `api+/sector-disaster-record-relation+/add.ts`                                                                                     |
| G20 | Sector-relation update (found 2026-11-30, roadmap Pass 2)                                                     | `disRecSectorsUpdateByIdAndCountryAccountsId` calls `DisasterRecordsRepository.getByIdAndCountryAccountsId` without `await`; the Promise is always truthy, so the tenant check never fails                                                                                                                           | Await the lookup and check the result                                                                 | `models/disaster_record__sectors.ts:280-326`                                                                                                                                     |
| G21 | CSV create (found 2026-12-01, round 2; **confirmed in scope 2026-12-01; verify in 0g**)                       | CSV import uses `fieldsDefApi`, which passes a `countryAccountsId` column through; `disasterEventCreate` / `disasterRecordsCreate` ignore the session tenant `csvCreate` passes as a 4th argument, so a row's tenant comes from the file                                                                             | Tenant only from the session                                                                          | `handlers/form/form_csv.ts:76-81`; `models/event.ts:1816`; `models/disaster_record.ts:356`; `frontend/disaster-record/form.tsx:219`; `frontend/events/disastereventform.tsx:425` |
| G22 | Detail-page approval actions (found 2026-12-01, round 2; **confirmed in scope 2026-12-01**)                   | DE and DR detail `$id.tsx` actions need only `EditData`; neither the route nor `processApprovalStatusActionService` checks the role, so a data-collector can validate or publish by POST                                                                                                                             | Require data-validator or admin (`ValidateData`) for validate / publish / return (decided 2026-12-01) | `disaster-record+/$id.tsx:264`; `disaster-event+/$id.tsx:602`; `services/approvalStatusWorkflowService.ts:48`                                                                    |
| G23 | Approval status as a plain field (found 2026-12-01, round 2; **confirmed in scope 2026-12-01; verify in 0g**) | `approvalStatus` is in `fieldsDefCommon` (DR) and the DE field defs, so form, API and CSV writes can set it directly, skipping the workflow                                                                                                                                                                          | Status changes only through the approval use case                                                     | `frontend/disaster-record/form.tsx:48`; `frontend/approval.ts:27`                                                                                                                |
| G24 | DR record delete (found 2026-12-01, round 2; **confirmed in scope 2026-12-01**)                               | `canDeleteDataCollectionRecord` is only used to hide the UI link (`ActionLinks.tsx:44`); the DR delete route and DR API delete never apply it, so a data-collector can delete a validated or published record                                                                                                        | Apply the delete rule server-side                                                                     | `disaster-record+/delete.$id.tsx`; `api+/disaster-record+/delete.$id.ts`                                                                                                         |

Security items from the [inventory §10](disaster-events-records-current-state-inventory.md) that are reads
or plumbing (no business decision, so not in the Herbrand model), also must-fix:

- **§10.2 (confirmed):** DR damages/losses/disruptions `csv-export.ts` call `findMany` with no tenant or
  record filter (cross-tenant data leak).
- **§10.3:** damages/losses/disruptions `_index` lists filter only `recordId` + `sectorId`, no tenant.
- **§10.5:** `disasterEventById` has no tenant filter; approval-status updaters are id-only and run on
  `dr`, not `tx`.
- **§10.6 (inferred):** CSV import passes non-tenant import-id lookups into the tenant slot (DE and DR).
- **§10.8:** `file-viewer.tsx` `const debug = true` logs session/tenant data; `picker.tsx` uses
  `postMessage(…, "*")`.

## Scope rule: same behaviour, no schema change

The refactor delivers the current behaviour on restructured code, plus the security fixes from the gap
list. Schema changes happen only if a security fix truly cannot be done in application code; none of the
current security gaps needs one. Step 4 is therefore a mapping of the **current** tables onto the
aggregates, not a redesign.

Deferred schema options (outside this refactor, decided 2026-11-30):

- Consolidate DE's four attachment tables (`disaster_event_attachment` + assessment, declaration and
  response attachment tables) into one table with a stage discriminator.
- Unify DE's normalized attachment tables and DR's JSONB `attachments` column.
- Delete or retire the orphaned `event` supertype row / legacy `disaster_event.disaster_event_id` column
  (G10, G11).

## Consequences

- The context is large (about 29k lines of legacy surface), so roadmap intents must stay small (HE lesson: 6d-1 was
  too big).
- The context name mirrors `hazardous-events`; `DisasterRecord` is the second aggregate, not a separate
  context.
