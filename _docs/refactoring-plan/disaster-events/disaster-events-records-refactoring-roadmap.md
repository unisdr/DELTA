# Disaster Events + Disaster Records Refactoring Roadmap — Clean Architecture Migration (Pass 1)

## Purpose

This is the third domain migration, after the Notices pilot and Hazardous Events (HE). Disaster Events (DE)
and Disaster Records (DR) are planned together: the Herbrand refresh showed they share one consistency
boundary (cost rollup, cross-aggregate approval rules, record linking), so they become one bounded context,
`app/domains/disaster-events/`, with two aggregate roots.

**Pass 1 (2026-11-30):** phase-level plan, provisional intent list, and a coverage table that maps every
user operation, security gap, register row and aggregate to a phase. Pass 2 adds the per-intent breakdown
(branch, `/opsx:propose` text, files touched, test tier). Planning only — no execution until approved.

**Pass 2, round 1 (2026-11-30):** full intent detail for Phase 0-early, Phase 1 (incl. 1b) and the early security
track (3b, 3c, 3e, 5b, 5b-2, 6a-1, 6b-1, 6a-2, 6b-2). Every other intent is still a one-liner (🧱) and
gets the same detail in later rounds.

**Pass 2, round 2 (2026-12-01):** Phase 0 tracks 0a–0g, 3a, 3d, 4a-1..4a-3 (4a split three ways),
4b–4f, 5a, 5c, 5d. Grounded in two code fact-finding passes over the DE and DR / approval surface,
spot-checked against the code. Four new security findings (G21–G24) added to the must-fix table and
confirmed in scope (2026-12-01). Round 3 (2026-12-01) detailed 6c–6i, Phase 7 and Phase 9; Phase 8 has a provisional split, gated on prototypes.

Inputs, all on this branch:

| Step                          | Document                                                                                                                 |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 1. Inventory                  | [disaster-events-records-current-state-inventory.md](disaster-events-records-current-state-inventory.md)                 |
| 2. Herbrand refresh           | `system.hb.yaml` + `processes/disaster-events/**`, `processes/disaster-record/**` on `docs/behaviour-analysis-3`         |
| 3. Bounded context + security | [disaster-events-records-bounded-context.md](disaster-events-records-bounded-context.md)                                 |
| 4. Schema and aggregate map   | [disaster-events-er-diagram.md](../../database/disaster-events/disaster-events-er-diagram.md)                            |
| Behaviour gaps                | [deferred-items-register.md](../deferred-items-register.md) DEF-046, DEF-047, DEF-069..079                               |
| Cost-rollup ideas             | [proposed-solutions/2026-08-21-extract-disaster-event-cost-rollup-service/](proposed-solutions/) (re-homed into Phase 3) |

Shared infrastructure already on `dev` and reused as-is: NestJS bootstrap, `DomainError`, `ILogger` and
request context, i18n, `domains/shared/attachments/`, `domains/shared/audit-log/`, the unit-of-work
(`ITransactionRunner`, HE 5k). `domains/event-causality/` needs a DE-side port extension (5c).
`domains/validation-workflow/` is not used for DE/DR approval yet (decision 6).

---

## Reading this document

| Symbol                   | Meaning                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------- |
| 🔷 **OpenSpec Intent**   | Invoke `/opsx:propose "<text>"` to generate spec artifacts; implement via `/opsx:apply` |
| ⬜ **Non-OpenSpec task** | Mechanical / unambiguous; create files, write tests, or run commands directly           |
| 🏁 **Phase gate**        | Explicit "done" criteria before the next phase begins                                   |
| 🧱 **Stubbed**           | Not yet detailed — Pass 2 fills it in                                                   |

Each OpenSpec intent has its own branch and PR to `dev`, small enough for one reviewer (HE lesson: 6d-1
was too big). Branch naming: `feature/ca-de-<intent-slug>`.

---

## Decisions shaping this plan (2026-11-30)

1. **Hybrid phase shape (deviation from HE).** The two roots and the shared domain services go
   layer by layer (domain → use cases → repositories) like HE. Each of the ten child aggregates is then
   one vertical slice (entity → use case → repository → route/API/CSV adapter). HE's pure layer phasing
   would put ten aggregates in each layer intent, which is too big.
2. **Security fixes land in the CA slice that replaces each route, not as legacy hotfixes.** This
   includes G13 (sector-relation delete wipes breakdown rows across all tenants) and §10.2 (cross-tenant
   CSV export), which are live in production. **Consequence:** those slices come first in Phase 6, and
   Phase 6 cannot wait for a UI rebuild — see decision 4. G13 and §10.2 stay live until 0-early, 1, 3b,
   3c and 5b are merged and 6a-1 / 6b-1 ship (decision 7), not through all of Phases 3–5.
3. **Same behaviour, no schema change.** Phase 2 (schema) and Phase M (data migration) are empty. The
   behaviour gaps DEF-069..079 are characterized and preserved, and listed as post-cutover candidates.
   Exception: non-atomic writes (DEF-069, DEF-074, DEF-078) become atomic for free when a use case runs
   under the unit-of-work; each intent states whether it does.
4. **Slices replace the server side in place and keep the legacy UI (deviation from HE; confirmed
   2026-11-30).** DE/DR slices repoint the existing route's `loader`/`action`, the JSON API and CSV onto
   the new use cases; the legacy PrimeReact/`formScreen` UI stays until Phase 8. The fix reaches
   production when the slice merges.
   - **Why HE used a hidden path:** HE had large schema changes. Building behind a hidden route and
     enabling it once at the end kept the impact area small and limited the testing each change needed.
   - **Why DE/DR differ:** no schema change, and security fixes must reach production per slice.
   - **What we give up:** every merge changes live behaviour, so the HE safety net is gone. Phase 0
     characterization tests are the replacement, and every slice must keep them green and stay small.
   - **Fallback:** if a slice is too big to swap safely in one step, it uses a hidden path the way HE did.
     The likely case is 7a (DE compose, a 2,074-line edit route). Pass 2 decides this per intent.
5. **Prototypes don't exist yet.** The UI rebuild on the unified design system (Phase 8) is gated on
   prototypes from delta-feature-prototypes. The design team produces them; the roadmap owner gets them
   cleared before any Phase 8 UI work starts.
6. **Approval state stays in the legacy columns, behind a port (decided 2026-11-30).** HE's CA code
   stores approval in `workflow_instance` (validation-workflow), and that needed a Phase M backfill. DE
   and DR keep their own `approval_status` / submitted / validated / published columns and
   `entity_validation_*`, reached through an approval-state port with a legacy adapter. No backfill, so
   Phase M stays empty. Moving to `workflow_instance` (which pulls in DEF-049 / DEF-052 / DEF-053) is a
   later, separate change: the port makes it an adapter swap.
7. **Early security track (decided 2026-11-30; Pass 2 split confirmed 2026-11-30).** The
   security halves 6a-1 (G13) and 6b-1 (§10.2) start as soon as 3b, 3c and 5b are done; the write
   halves 6a-2 / 6b-2 also need 3e + 5b-2. None waits for the rest of Phases 3–5. See "Early security
   track" under Phase 6.
8. **API writes use a status-only lock (decided 2026-11-30).** API keys carry no role, so for API
   writes the record is locked when its status is waiting-for-validation, validated or published — the
   same result every non-viewer role gets today. After the 3c research this is simply the domain
   lock rule every caller uses; web routes add the `EditData` role gate at the edge, as today.
   Behaviour change for external API clients: writes to locked records are refused (G15), where
   today they succeed.
9. **`resolveTenantId` moves to `app/shared/` (decided 2026-11-30)** instead of being copied into DE
   (task 1b).
10. **Approval lock is a status-only domain rule (3c approved 2026-12-01),** separate from the
    `EditData` role gate at the route edge. HE gets the same split first: HE roadmap intent **6n**
    (enforce the status-only edit lock inside `UpdateHazardousEventUseCase`) runs after this planning
    is done and **before DE/DR refactoring starts** (prerequisite below).
11. **API deletes use a status-only rule (decided 2026-12-01).** An API key has no role, so an API
    delete of a waiting-for-validation, validated or published record is refused; draft and
    needs-revision records can be deleted. Web deletes keep the role-based delete rule (admin and
    data-validator in any status). Applies to DR record delete (4e, G24) and to HE 6f's `DELETE`.
12. **7a ships behind a server-side switch (decided 2026-12-01).** The new DE form action starts
    switched off (legacy action serves requests), is turned on once the 0b suite passes on both,
    and the switch is removed in 9b.
13. **The approval workflow step runs after the save commits (decided 2026-12-01),** following HE
    6c, for both DE (7a) and DR (7c). A failed workflow step leaves the saved record and shows HE's
    flash message; today it rolls the save back.
14. **CSV files that set `approvalStatus` are rejected (decided 2026-12-01)** (7e, G23): status
    changes only through the approval workflow.

### Acceptance criteria every intent must meet

- Tenant always comes from the session (web) or API key (API), never from the request body.
- Routes and the API exchange DTOs only; no Drizzle rows or domain entities leave the use-case layer.
- No client-supplied file paths or record paths.
- Every child write and read goes through the shared **parent-record checks** (3c: parent exists in
  the session tenant and, for writes, is not approval-locked), run inside the use case so web, API and
  CSV all hit them. Role permission (`EditData`) stays at the route edge, as in HE.
- Mutations use POST actions only; no deletes in loaders.
- Errors surface; no swallowed `catch`.
- **Patterns come from HE, never from Notices.** HE's implementation is the reference for structure,
  naming, ports, errors and tests. Notices was the pilot and will be discarded: don't copy its
  patterns where they differ from HE, and don't change it. If something has no HE precedent,
  research industry best practice first and cite the sources in the intent's `design.md` before
  implementing. If an HE pattern itself looks wrong, raise it for discussion rather than copying or
  deviating silently.

---

## Three invariants (carried over from HE)

1. **Characterization-first.** Current behaviour, quirks included, is pinned by tests before the code
   behind it moves. The Herbrand refresh replaces HE's Phase 0 _audit_; it does not replace the _tests_.
   Security gaps get a test that documents today's insecure behaviour; the fixing slice flips it.
2. **Expand-only.** No schema change is planned. If a slice finds it truly needs one, it is additive
   only, and drops wait for Phase 9. Old and new code write the same tables during the transition, so
   a repointed route must keep every side effect its legacy handler had (cost recalc, audit log, files).
3. **DB constraints are defence-in-depth.** Every rule has its domain-layer check even where an FK or
   CHECK already exists (for example the `event_causality` exclusivity CHECKs).

---

## Non-goals

- Schema redesign: attachment-table consolidation (DEF-013), unifying DE's normalized attachments with
  DR's JSONB `attachments`, dropping the `event` supertype row or legacy `disaster_event.disaster_event_id`
  column (G10, G11). All deferred, decided 2026-11-30.
- Fixing the behaviour gaps DEF-070..073, DEF-075..077, DEF-079 (see decision 3). DEF-073 and DEF-077
  carry open PM questions; they do not block this refactor, which keeps today's behaviour either way.
  A PM decision becomes its own change after cutover (or before, as a separate intent, if PM asks).
- Analytics rewrites. Analytics models read DE/DR tables directly; the tables don't change, so analytics
  keeps working. Characterize the reads in Phase 0; no migration here.
- HIP crosswalk retirement (DEF-055) and shared taxonomy extraction (DEF-011): DE/DR keep the legacy HIP
  columns because there is no schema change.
- Reusing the React Aria POC on `docs/behaviour-analysis-2` or the stale `origin/disaster-event-form-split`
  branch.
- Re-modelling the Herbrand decisions: the model was refreshed and confirmed 2026-11-28.

---

## Prerequisite — HE 6n before any DE/DR execution

[HE roadmap 6n](../hazardous-events/hazardous-events-refactoring-roadmap.md) (status-only edit lock
in validation-workflow's domain, enforced inside `UpdateHazardousEventUseCase`) merges after DE/DR
planning is complete and before 0-early starts, so DE/DR's 3c follows a pattern HE already uses.

**Must-fix tests before DE/DR execution starts (carried from HE 6n, 2026-12-04).** Fix or explain
each in the next intent, so DE/DR's characterization work starts from a green baseline.

- `yarn test:run2`. These three also fail alone: `UnifiedSinglePortServer` (the hook starts Vite
  and Nest inside a 10 s limit), `settingsService.languagePersistence` (`zh`), and
  `checkDesignSystem` (prototype-evidence paths). These time out only in the full run:
  `HazardousEventDivisionListDialog.dom`, `access-management.dom`, `api-keys.dom`,
  `system-settings.dom` and `countryAccountService.clone`. Also watch `HttpServerBootstrap`.
- `yarn test:e2e tests/e2e/hazardous-events`:
  - `playwright.config.ts`: `webServer` has no `url` or `port`, so tests start before the server
    listens. 7 of 58 failed with `ERR_CONNECTION_REFUSED` on a cold start and passed on re-run.
  - `he-preview.spec.ts` "list page renders the seeded events …": also fails on `dev` without 6n.
    It logs in as a data viewer and expects an event with no workflow row, which viewers have not
    seen since 6h's status filter.
  - `he-preview-error-boundary.spec.ts`, the English and French not-found tests: the test navigates
    while the post-login page is still fetching React Router's `/__manifest`. The aborted fetch logs
    "Failed to fetch manifest patches", which the test treats as a runtime error. It is a timing
    race: they fail in the main checkout and pass in a separate worktree on both `dev` and 6n.
  - `he-preview-error-boundary.spec.ts` "the error reference is shown and the copy button copies
    exactly it": failed once (empty status), passed on re-run; not investigated.

## Phase 0 — Characterization tests + verification

Two branches instead of HE's one, so the early track (decision 7) isn't held up by the whole audit:

- **0-early** (detailed below): only what 6a-1, 6b-1, 6a-2 and 6b-2 replace. Merges first.
- **0a–0g** (`test/de-dr-characterization`): everything else, in the table after 0-early. One branch,
  tightly sequential (HE precedent). 🧱 Detailed in the next Pass 2 round.

Test tiers as named in `.github/copilot-instructions.md`: unit + PGlite integration (`yarn test:run2`),
real-DB integration (`yarn test:run3`), E2E (`yarn test:e2e`). No new `node:test` files.

### ⬜ 0-early — Characterization for the early track

**Branch:** `test/de-dr-characterization-early` (from `dev`). Must merge before 6a-1 and 6b-1 start.

**Pins (current behaviour, insecure parts included and labelled; the fixing intent flips them):**

1. **Sector-relation delete** (`disaster-record+/edit-sec.$disRecId+/delete.ts`):
   - Runs in a GET loader (G14).
   - Deletes damages, losses and disruption rows with that `sector_id` in **other records and other
     tenants** (G13). Tested with a second record in the same tenant and a record in a second tenant.
   - Then deletes the relation row; each step's error is swallowed (`.catch(console.error)`), so a
     failed step doesn't stop the next.
   - 404 when the record is in another tenant; 403 when `canEditDataCollectionRecord(role, status)` is
     false; 401 when the relation belongs to a different record.
   - No cost recalculation afterwards (DEF-071).
   - Division and geometry rows of deleted breakdown rows go by FK cascade (`damages_division`,
     `damages_geom`, and the losses/disruption equivalents); attachment files are not removed.
2. **Sector-relation save:**
   - Web save (`edit-sec.$disRecId+/_index.tsx` action → `upsertRecord`) runs on `dr` with no
     transaction, then recalculates event costs.
   - API `add` (`disRecSectorsCreate`) has **no record-ownership check (G19, new)**.
   - API `update` (`disRecSectorsUpdateByIdAndCountryAccountsId`) calls the tenant lookup without
     `await`, so the check never fails (**G20, new**).
   - API `upsert` and `list`: pin current tenant handling.
3. **Breakdown read side** (damages, losses, disruption):
   - `csv-export.ts` returns every tenant's rows (§10.2). Extend the existing
     `{damages,losses,disruptions}/csv-export.test.ts` with a second tenant. The export button is
     hidden (`csvExportLinks: false`), so the route is only reachable by URL.
   - `_index` filters only `recordId` + `sectorId` (§10.3).
   - API `list.ts` is tenant-scoped today; pin it so it stays that way.
4. **Cost triggers (0e subset):** `*_calc` totals on the linked event after sector-relation create /
   update / upsert and damages create / update.
5. **Lock-rule parity table** (unit): `canEditDataCollectionRecord` over every role × approval status.
   3c ports this rule and tests against the same table.

**Files touched:**

- `tests/integration-realdb/routes/disaster-record/sector-relations/{delete,_index}.test.ts` + `test-helpers.ts` (new — no sector-relation tests exist today)
- Sector-relation API tests under `tests/integration-realdb/routes/` (new)
- `tests/integration-realdb/routes/disaster-record/{damages,losses,disruptions}/{csv-export,_index}.test.ts` (extended)
- Lock-rule parity table under `tests/unit/` (new)

**Test tier:** real-DB integration + unit.

### ⬜ 0a–0g — Remaining characterization

**Branch:** `test/de-dr-characterization` (from `dev`, after 0-early merges). One branch, one commit
per track (HE Phase 0 precedent). Items already pinned by 0-early are skipped. Existing coverage is
thin: `tests/integration-realdb/routes/disaster-event/delete.$id.test.ts` is entirely commented out,
and nothing tests the DE/DR edit actions (POST), DR↔DE re-link, the DR API or CSV tenant behaviour.

**0a — DE core** (`models/event.ts` L1816–2414; `disaster-event+/{edit.$id,delete.$id,$id,_layout}.tsx`)

- Create inserts an empty `event` row, then `disaster_event`, then rewrites geom/division; `logAudit`
  is not awaited and only runs when `createdByUserId` is set. Update checks the old row and the HE by
  tenant; `oldValues` in the audit row is only `{id}`. The API update path writes no audit row.
- HE link: a foreign-tenant HE is refused (pinned already by DEF-004 tests; keep).
- Legacy parent `disaster_event.disaster_event_id` accepts another tenant's event via form, API and
  CSV (**G7, verify**).
- Delete (`DeleteDisasterEvent` permission): one transaction removes validation assignment and
  rejection rows, unlinks this tenant's DRs, deletes the DE; files removed after commit; the `event`
  row stays (DEF-075); no approval guard (DEF-077); an event named as another's legacy parent fails
  on the no-action FK with a generic 500 (DEF-076, verify). Child tables cascade, incl.
  `event_causality`.
- Detail: public users need a published record and still get 401 without a session tenant cookie;
  child reads are by DE id after the tenant check. List: login + `ViewDisasterEvents`; users without
  `EditDisasterEvent` see only validated/published; tenant-scoped pagination; filters
  (name, organization, status, HIP, my records, pending my action).
- Edit loader blocks locked records (L1914); **the action does not** (G15, pinned as current).

**0b — DE compose and sub-entities** (`edit.$id.tsx` action L429–1810)

- Save order: HE tenant guard → footprint → DE create/update → declarations → responses →
  assessments (+ sectors) → attachments → links → HE causality → DE↔DE causality → DR links →
  approval workflow. Declarations, responses, assessments and links are delete-all-and-recreate.
- DE↔DE causality: selected DE ids are not tenant-checked (G6 / DEF-046); a cycle returns `{ok:false}`
  after steps 4–9 ran, and `formSave` **commits** them (DEF-047).
- Attachment files are saved/deleted inside the transaction callback; rollback doesn't restore them
  (DEF-074).
- DR linking calls `disasterRecordsUpdate` per selected record (tenant-checked) and recalculates only
  the new event's costs.
- JSON sub-resource APIs (assessments, declarations, responses, attachments): parent tenant check via
  `existsByIdAndCountryAccountsId`; attachment API deletes the file before the row, no transaction.

**0c — DR core + approval** (`models/disaster_record.ts`; `disaster-record+/{edit.$id,delete.$id,$id}.tsx`;
`services/*`)

- Create: date-pair and HIP-triplet validation, HIP lookups, DE same-tenant check. Update: record and
  DE tenant-checked; `""` event id unlinks; only the new event's costs recalculate (DEF-072).
- Edit loader lock (L176); **action has none** (G15). `postProcess` writes the JSONB `attachments`
  after commit by id only.
- Delete: `EditData` only, **no delete rule** (G24, below); last-approved guard runs on `dr` before
  the transaction; children deleted in order; human effects outside the transaction (DEF-069).
- Approval: `handleApprovalWorkflowService` transitions (submit-validation / draft / validate /
  publish / return), assignment rows written on `dr` outside the transaction, emails before commit;
  detail-page `processApprovalStatusActionService`: **no role check** (G22, below); DE validate/publish
  needs an approved same-tenant DR (two copies of the rule); DR last-approved guard on status change;
  return with an empty comment changes the status and then fails.
- `approvalStatus` is a plain field in `fieldsDefCommon` / `fieldsDefApi` (G23, verify).

**0d — Remaining DR children:** non-economic losses (incl. G14 GET delete), human effects
(load / save / clear / delete-all; DEF-078 per-table transactions and ignored `{ok:false}`;
category presence outside any transaction), human-effects config.

**0e — Cost projection (rest):** DR create, DR update with re-link / unlink, DR delete, losses,
disruption, breakdown deletes (DEF-070..072); draft records counted (DEF-073).

**0f — CSV, API and cross-cutting:** DE / DR CSV import upsert matches import ids across tenants
(§10.6, confirmed: `csv_import.ts:129` passes the non-tenant lookup into the tenant slot); create via
CSV takes the tenant from the file's `countryAccountsId` column (**G21, verify**); DR API add / update
/ upsert / delete; `api+/spatial-footprint-geojson.ts` (no tenant filter, reads a dropped column —
verify it is dead); `countryAccountService` clone / delete; analytics reads; HE's
`countReferencingDisasterEvents`; file viewer / picker (§10.8).

**0g — Verify and synthesise:** G7, G21, G23, DEF-076, §10.3 losses/disruption create, §10.7 (only
published records visible publicly, never drafts), dead `models/event/` (DEF-001) and legacy
`DisasterEventForm` function, dead `spatial-footprint-geojson.ts`. Findings doc like HE's
`hazardous-events-phase0-audit-findings.md`.

**Files touched:** new test files beside the existing ones under
`tests/integration-realdb/routes/{disaster-event,disaster-record}/`, `tests/integration/db/models/`,
`tests/unit/services/`; re-enable or replace the commented-out DE delete test. No production code.

**Test tier:** real-DB integration (routes), PGlite integration (models / services), unit.

🏁 **Gate:** every row in the coverage table below has a pinning test or an explicit "not testable, why".
0-early's own gate: items 1–5 above pinned and green on `dev`.

---

## Phase 1 — CA scaffold

### ⬜ 1 — Directory scaffold

**Branch:** `feature/ca-de-scaffold`

```
app/domains/disaster-events/
  domain/
  application/
    dto/
    ports/
    use-cases/
    csv/
  infrastructure/
  presentation/
    web/
    guards/
```

`.gitkeep` files only, same as HE's scaffold. ADR-009 per-context nesting. No NestJS module yet: an
empty module has nothing to wire, so `DisasterEventsModule` arrives with 5b. DE and DR are not
registered in `validation-workflow` (decision 6). Independent of Phase 0, so it can run in parallel.

### ⬜ 1b — Lift `resolveTenantId` to `app/shared/`

**Branch:** `refactor/shared-resolve-tenant-id`

**Must merge before:** 6a-1 / 6b-1 (the first DE routes that need it).

Move `app/domains/hazardous-events/presentation/web/resolveTenantId.server.ts` and its test to
`app/shared/presentation/resolveTenantId.server.ts` (new folder, matching `app/shared/`'s per-concern
folders). Repoint every HE importer: `requestAuthorizationGuards.server.ts`,
`requireViewDataPermission.server.ts`, and the nine `_authenticated+/he-preview+/` routes. No behaviour
change. Notices' identical copy is left alone: Notices is the pilot and will be discarded (decided
2026-11-30).

**Test tier:** the moved unit test; `tsc`; existing HE route tests stay green.

---

## Phase 2 — Schema: none

No schema change (decision 3). Kept as a heading so the absence is deliberate, not missed.

## Phase M — Data migration: none

No backfill: approval stays in the legacy columns (decision 6). ⬜ Confirm with the Phase M owner that
nothing in their workstream depends on DE/DR.

---

## Phase 3 — Shared domain core

Layer-phased (decision 1). Provisional intents:

- 🔷 3a — `DisasterEvent` root entity + repository port (root fields, `*_override` costs, divisions,
  geometry, attachments, links; causal links via the `event-causality` port)
- 🔷 3b — `DisasterRecord` root entity + repository port, light version (detailed below). Full fields
  and validation come with 4d
- 🔷 3c — Parent-record checks: domain approval lock + tenant-scoped parent load + approval-state read
  port (detailed below). Home of the G15 / G18 / §10.3 fixes
- 🔷 3d — Approval rules domain services (DE needs an approved DR; last approved DR can't be deleted)
  behind an approval-state port with a legacy-column adapter (decision 6)
- 🔷 3e — Event cost projection port (detailed below)

### 🔷 3b — DisasterRecord root entity + repository port (light)

**Branch:** `feature/ca-de-disaster-record-entity`

**Intent for `/opsx:propose`:**

```
Create the DisasterRecord aggregate root in
app/domains/disaster-events/domain/DisasterRecord.ts with a private constructor and a static
rehydrate() factory carrying only what the parent-record checks and the early child slices need: id,
tenantId (country_accounts_id) and disasterEventId (nullable). Approval status is NOT a field on
the entity: it is read through the approval-state port (decision 6), so the entity never holds a
second copy of it. Define IDisasterRecordRepository in application/ports/ with a single method,
findByIdInTenant(id, tenantId): returns the record or null, and returns null (never throws) for a
record that exists in another tenant, so callers cannot tell the two apart. The remaining
disaster_records columns, create()/validation, save, list and delete are added by 4d/4e, not here.
Zero framework dependencies on the entity.
```

**Files touched:**

- `app/domains/disaster-events/domain/DisasterRecord.ts` + `.test.ts` (new)
- `app/domains/disaster-events/application/ports/IDisasterRecordRepository.ts` (new)

**Test tier:** unit (rehydrate keeps the three fields; empty id / tenant rejected).

### 🔷 3c — Parent-record checks (tenant ownership + approval lock)

**Branch:** `feature/ca-de-parent-guard`

**Depends on:** 3b, 0-early item 5 (the parity table).

**Research (2026-11-30) — where each check belongs.** Today's single check
(`requireDisasterRecordAccess` → `canEditDataCollectionRecord(role, status)`) mixes three different
concerns, and the guidance places them differently:

| Concern                                                                         | Industry guidance                                                                                                                                                                                                                                                         | HE today                                                                                                                                                  | DE/DR decision                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tenant ownership** of the parent record (object-level authorization)          | Scope every lookup by object id **and** tenant, on every request, where the resource is loaded, so no entry point (web, API, CSV, jobs) can skip it; a foreign object should look the same as a missing one (OWASP API1 BOLA guidance as summarised by secondary sources) | Use case loads via `repository.findById(id, tenantId)`; miss → `NotFoundError`                                                                            | Same as HE: in the use case, via `IDisasterRecordRepository.findByIdInTenant` → `NotFoundError` (404)                                                                                                                                                      |
| **Role permission** ("may this caller edit data at all")                        | Identity and role are application/edge concerns, kept out of the domain model                                                                                                                                                                                             | Presentation guard `requireEditDataPermission` (`roleHasPermission(role, "EditData")`)                                                                    | Same as HE: stays at the edge. Web routes keep `authLoaderWithPerm("EditData")`; the API key's tenant check stays in `apiAuth`                                                                                                                             |
| **Approval lock** (waiting-for-validation / validated / published can't change) | A state rule about the entity, not about who is asking: belongs with the domain, answered the same for every caller                                                                                                                                                       | `application/editPolicy.ts` `isStatusAwareEditBlocked(role, status)` mixes role and status; moved to the application layer so CSV import shares it (OD-7) | **Approved 2026-12-01 (HE follows via its 6n):** status-only rule in the domain, reusing 6n's `validation-workflow/domain/EditLock.ts` `isEditLocked(status)` via the legacy-to-`Status` mapping; no role input. Enforced in the use case for every caller |

**Why the split keeps today's behaviour exactly:** every child route already requires `EditData`
before `requireDisasterRecordAccess` runs, and `EditData` is held only by data-collector,
data-validator and admin (`roles.ts`). For those roles `canEditDataCollectionRecord` reduces to
"status not locked"; data-viewer, super_admin and no-role callers never pass the `EditData` gate.
So `EditData && !isEditLocked(status)` equals today's result for every role. The parity test proves
it over the full role × status table.

**Consequence:** the API's status-only lock (decision 8) is no longer a special case. Web and API use
the same domain rule, and the "actor" union from the earlier draft is dropped.

**Intent for `/opsx:propose`:**

```
Add the parent-record checks every DisasterRecord child use case runs before reading or writing.
(1) Reuse HE 6n's status-only rule instead of a second list: isEditLocked(status: Status | null)
in app/domains/validation-workflow/domain/EditLock.ts. Lift legacyApprovalStatusToStatus from
hazardous-events/application/csv/approvalStatusMapping.ts into validation-workflow (it maps legacy
approval strings to Status and is not HE-specific; repoint HE's three importers). DE/DR's lock check
is then isEditLocked(legacyApprovalStatusToStatus(status.toLowerCase())): waiting-for-validation,
validated and published lock; anything else, including unknown values (mapped to null), does not,
which matches roles.ts. No role input: role
permission (EditData) stays at the route edge, as in HE. Child writes and deletes both use this
rule today, so canDeleteDataCollectionRecord is not ported. Unit test: for every role x status in
the 0-early parity table, roleHasPermission(role, "EditData") && !isEditLocked(status) equals
canEditDataCollectionRecord(role, status). (2) application/ports/IApprovalStateReader.ts:
getRecordApprovalStatus(recordId, tenantId) returning the legacy status string (decision 6: legacy
columns, read only; writes come with 3d/4f). (3) application/parentRecordAccess.ts, two functions the
child use cases call, following HE's tenant-scoped-load-in-the-use-case pattern:
loadReadableParentRecord(recordId, tenantId) and loadWritableParentRecord(recordId, tenantId).
Missing or other-tenant record -> NotFoundError (today's 404, no tenant leak); locked ->
AuthorizationError (today's 403, same error type HE uses for its status block). Both return the
rehydrated DisasterRecord so the caller can check that a child row belongs to it. No presentation
code in this intent.
```

**Files touched:**

- `app/domains/validation-workflow/` — `legacyApprovalStatusToStatus` lifted from HE (+ test moved);
  HE's `importRowPolicy.ts`, `mapCsvRowToCommand.ts`, `exportRowCells.ts` repointed (decided
  2026-12-02; reuses 6n's `isEditLocked`, no DE-owned lock table)
- `app/domains/disaster-events/application/ports/IApprovalStateReader.ts` (new)
- `app/domains/disaster-events/application/parentRecordAccess.ts` + `.test.ts` (new)

**Test tier:** unit with in-memory port fakes; parity test against `roles.ts` (`canEditDataCollectionRecord`
and `roleHasPermission`).

**Sources:** [Milan Jovanović — Authentication and Authorization in Clean Architecture](https://milanjovanovic.tech/blog/authentication-authorization-clean-architecture);
[CodeOpinion — authorization in the domain vs application layer](https://codeopinion.com/?p=11399);
[Authorization in use cases, not controllers](https://dev.to/gabrielanhaia/authorization-in-use-cases-not-controllers-2gjj);
[Domain permissions — resource-ownership guards and not-found vs forbidden](https://kanaria007.github.io/saas-architecture-review-navigator/en/categories/domain/domain-permissions);
[Vaadin — DDD and hexagonal: security in the application service](https://origin.vaadin.com/learn/tutorials/ddd/ddd_and_hexagonal);
[Milan Jovanović — invariants belong in the domain model](https://www.milanjovanovic.tech/blog/what-invariants-are-and-why-a-domain-model-is-the-best-place-to-enforce-them);
[BOLA — scope every lookup by id and tenant](https://ldamoredev.github.io/cibersecurity-notes/en/cybersecurity/api-security/broken-object-level-authorization.html);
[Invicti — preventing BOLA in REST APIs](https://www.invicti.com/blog/web-security/how-to-prevent-bola-rest-api);
OWASP API1:2023 Broken Object Level Authorization (owasp.org/API-Security/editions/2023/en/0xa1-bola/ — to be read directly and quoted in `design.md` before the spec is approved).

### 🔷 3e — Event cost projection port

**Branch:** `feature/ca-de-cost-projection-port`

**Not on the 6a-1 / 6b-1 path:** the sector-relation delete never recalculates (DEF-071, preserved) and
CSV export / lists are reads. Needed by 6a-2 and 6b-2.

**Intent for `/opsx:propose`:**

```
Add application/ports/IEventCostProjection.ts with one method,
recalculateForRecord(tx, disasterRecordId), which recomputes the linked disaster event's *_calc
cost columns. Tx is a type-only import, same carve-out as ITransactionRunner. The infrastructure
adapter (5b) wraps the existing updateTotalsUsingDisasterRecordId in
app/backend.server/models/analytics/disaster-events-cost-calculator.ts unchanged, so the new and
legacy callers compute identical totals during the transition. This re-homes the 2026-08-21
cost-rollup proposal as a port only: the calculator itself is not rewritten, its triggers are not
changed (losses and every delete still don't recalculate: DEF-070..072 preserved), and the dead
Number() line is left for 9b. Use cases call the port inside the same transaction as their write.
```

**Files touched:**

- `app/domains/disaster-events/application/ports/IEventCostProjection.ts` (new)

**Test tier:** none beyond `tsc`; the adapter is tested in 5b.

### 🔷 3a — DisasterEvent root entity + repository port

**Branch:** `feature/ca-de-disaster-event-entity`

**Depends on:** 1, 0a/0b merged.

**Intent for `/opsx:propose`:**

```
Create the DisasterEvent aggregate root in app/domains/disaster-events/domain/DisasterEvent.ts,
following HE's HazardousEvent shape (private constructor, static create() and rehydrate(), zero
framework dependencies). Fields: id, tenantId, hazardousEventId (nullable), legacy parent
disasterEventId (nullable), recordingOrganizationId, HIP hazard/cluster/type ids (legacy columns
kept, decision 3), nationalDisasterId, nameNational, glide, nameGlobalOrRegional, the start/end
date, date-time and local-date fields, durationDays, official-warning fields, dataSource, the
economic and response/humanitarian amounts, the four *_Override cost columns, apiImportId,
legacyData, created/updated attribution; plus the spatial footprint (divisions + geometries) and
attachments and links (disaster_event_attachment, disaster_event_link) as parts of the root, since
the form always saves them together. NOT on the entity: the four *_Calc cost columns (owned by the
cost projection, 3e) and the approval columns (decision 6: approval-state port). Validation is
ported from current behaviour only (no new rules). Define IDisasterEventRepository in
application/ports/ mirroring IHazardousEventRepository: findById(id, tenantId, tx?) throwing
NotFoundError for missing or other-tenant ids, findAll/countAll (list filters from 0a), insert
(also writes the empty `event` supertype row, as today), update, delete, findByIdForUpdate,
findIdByApiImportId(importId, tenantId), findExportRows(tenantId), existsInTenant(id, tenantId).
Same-tenant rules for hazardousEventId and the legacy parent are checked by the use cases (4a-1)
through this port, not by the entity.
```

**Files touched:**

- `app/domains/disaster-events/domain/DisasterEvent.ts` + `.test.ts` (new)
- `app/domains/disaster-events/application/ports/IDisasterEventRepository.ts` (new)
- `app/domains/disaster-events/application/dto/DisasterEventDto.ts`, `DisasterEventExportRow.ts` (new)

**Test tier:** unit (factory, rehydrate, field ports from 0a).

### 🔷 3d — Approval rules + approval-state writer port

**Branch:** `feature/ca-de-approval-rules`

**Depends on:** 3a, 3b, 3c.

**Intent for `/opsx:propose`:**

```
Bring the cross-aggregate approval rules into one place each. Today each rule exists in two or
three copies (0c). (1) domain/EventApprovalRule.ts: a disaster event may move to validated or
published only if at least one same-tenant linked disaster record is validated or published
(today: ensureDisasterEventHasApprovedDisasterRecords in approvalWorkflowService.ts and
updateDisasterEventStatusService in disasterEventService.ts). (2) domain/LastApprovedRecordRule.ts:
when a record is validated/published, linked to a validated/published event, and is that event's
only such record, it may not be deleted or moved back to a non-approved status (today:
deleteAllDataByDisasterRecordId L967-1015, its copy at L844-892, and
updateDisasterRecordStatusService L91-116). Unlinking such a record is NOT guarded today (DEF-079,
preserved: the rule is not applied on unlink). Both rules are pure functions over plain inputs;
use cases load the inputs. (3) Extend the approval-state port (decision 6) with
application/ports/IApprovalStateWriter.ts: setStatus(entity, id, tenantId, transition, actingUserId,
tx) with today's column effects per transition (submit-validation sets waiting-for-validation +
submitted by/at; submit-draft clears attribution; validate sets validated by/at; publish sets
published by/at AND overwrites validated by/at with the publisher, preserved; return sets
needs-revision), plus validation-assignment create/delete and rejection insert, all on the caller's
transaction and tenant-scoped (today: id-only on the global connection, §10.5).
```

**Files touched:**

- `app/domains/disaster-events/domain/{EventApprovalRule,LastApprovedRecordRule}.ts` + tests (new)
- `app/domains/disaster-events/application/ports/IApprovalStateWriter.ts` (new)

**Test tier:** unit (each rule's truth table, including the unlink case that stays unguarded).

## Phase 4 — Root use cases

4a is split three ways (HE lesson: keep intents small). The full DE compose (one form submission
saving the root, sub-entities, causality and DR links in one transaction) is orchestrated by 7a.

- 🔷 4a-1 — Create / Update DisasterEvent root
- 🔷 4a-2 — Sync DE causal links (HE and DE) through `event-causality`
- 🔷 4a-3 — Link / unlink DisasterRecords from the event side
- 🔷 4b — Get / List DisasterEvent
- 🔷 4c — Delete DisasterEvent
- 🔷 4d — Create / Update / Link DisasterRecord
- 🔷 4e — Get / List / Delete DisasterRecord
- 🔷 4f — Approval actions for DE and DR

All detailed below. Every use case follows HE's shape: a class with constructor injection, a
Command input with `tenantId` and `actingUserId`, `findById(id, tenantId)` → `NotFoundError`,
`ITransactionRunner` for multi-write work (with `outerTx` so 7a can compose), `IAuditLogPort` for
audit rows, `IAttachmentStoragePort` for files.

### 🔷 4a-1 — Create / Update DisasterEvent root

**Branch:** `feature/ca-de-create-update-event` · **Depends on:** 3a (repository via fakes; 5a implements it)

```
Add CreateDisasterEventUseCase and UpdateDisasterEventUseCase. Current behaviour (0a): validate,
check that hazardousEventId (if set) is a same-tenant HE, write the event (+ empty `event` row on
create), rewrite the spatial footprint, write the audit row. Changes, all security or atomicity
only: (1) one helper replaces the four duplicated HE-tenant checks (DEF-048); (2) the legacy parent
disasterEventId must be a same-tenant DE (G7, if 0g confirms it); (3) the tenant always comes from
the command, never from the payload (closes the CSV/API path where fieldsDefApi passes
countryAccountsId through, G21); (4) audit rows are awaited inside the transaction and carry
real oldValues, and the API update path writes one too (today it writes none) — visible change,
approved 2026-12-01; (5) approvalStatus is not accepted as a field (G23): status changes only
through 4f. Attachments and links are written as
parts of the root; files are saved through IAttachmentStoragePort after commit, like HE
(DEF-074 fixed for the root's own attachments).
```

**Files:** `application/use-cases/{CreateDisasterEvent,UpdateDisasterEvent}.ts` + tests ·
**Tier:** unit + PGlite integration · **Closes:** DEF-048 dedupe, G7, G21 (DE), G23 (DE), DEF-074
(root) · **Preserved:** `event` row on create, validation, HIP columns.

### 🔷 4a-2 — Sync DE causal links

**Branch:** `feature/ca-de-causal-links` · **Depends on:** 4a-1, 5c

```
Add SyncDisasterEventCausalLinksUseCase: given the selected triggering/triggered HE ids and
triggering/triggered DE ids, diff against the current event_causality rows and apply the changes
through the event-causality port (5c). Every selected HE and DE must be in the command's tenant
(G6 / DEF-046 for DE; HE already checked today). Keep today's cycle rules exactly: a DE cannot
trigger itself, a descendant cannot be selected as triggering, an ancestor cannot be selected as
triggered (tenant-scoped recursive queries). A violation throws ValidationError, which rolls back
the whole compose transaction (DEF-047 fixed for DE: today the earlier writes commit).
```

**Files:** `application/use-cases/SyncDisasterEventCausalLinks.ts` + tests · **Tier:** unit +
PGlite integration · **Closes:** G6 / DEF-046, DEF-047 (DE).

### 🔷 4a-3 — Link / unlink DisasterRecords from the event

**Branch:** `feature/ca-de-event-record-links` · **Depends on:** 4d

```
Add SyncEventRecordLinksUseCase: for each selected record call LinkDisasterRecordUseCase (4d) with
this event, and unlink records no longer selected, as today's syncLinkedDisasterRecords does. Each
link recalculates the new event's costs through 4d (unchanged); the previous event's totals are
not recalculated (DEF-072, preserved); unlinking an approved record is not guarded (DEF-079,
preserved).
```

**Files:** `application/use-cases/SyncEventRecordLinks.ts` + tests · **Tier:** unit + PGlite.

### 🔷 4b — Get / List DisasterEvent

**Branch:** `feature/ca-de-get-list-event` · **Depends on:** 3a

```
Add GetDisasterEventByIdUseCase (tenant-scoped; today's disasterEventById has no tenant filter,
§10.5) returning the root plus its declarations, responses, assessments (+ sectors), attachments,
links and linked HE/DE/DR summaries as DTOs, and ListDisasterEventsUseCase with today's filters
(name, organization, status, HIP type/cluster/hazard, my records, pending my action) and the rule
that users without EditDisasterEvent see only validated/published. Public detail access is kept
as today (published only, and still 401 without a session tenant). Linked-event summaries read
event_causality through the event-causality port with the tenant applied (today four selects
without tenant, then tenant-scoped reads).
```

**Files:** `application/use-cases/{GetDisasterEventById,ListDisasterEvents}.ts` + tests ·
**Tier:** unit + PGlite · **Closes:** §10.5 (read).

### 🔷 4c — Delete DisasterEvent

**Branch:** `feature/ca-de-delete-event` · **Depends on:** 3a, 4e

```
Add DeleteDisasterEventUseCase with today's behaviour (0a): in one transaction delete validation
assignment and rejection rows, unlink this tenant's records, delete the event (child tables
cascade); remove the upload folder through IAttachmentStoragePort after commit. Preserved: the
`event` row is left behind (DEF-075), no approval guard (DEF-077), the legacy-parent FK failure
(DEF-076) — mapped to ConflictError instead of a raw 500 only if 0g shows the generic error is the
current visible behaviour worth keeping; otherwise preserved as is. Permission stays
DeleteDisasterEvent at the edge.
```

**Files:** `application/use-cases/DeleteDisasterEvent.ts` + tests · **Tier:** unit + PGlite.

### 🔷 4d — Create / Update / Link DisasterRecord

**Branch:** `feature/ca-de-create-update-record` · **Depends on:** 3b, 3d, 5b, 5b-2

```
Extend DisasterRecord (3b) with the remaining disaster_records fields (location, dates, warning,
data sources, assessment fields, attribution, legacyData, JSONB attachments, HIP triplet,
apiImportId) and today's validation (start/end pair and order, HIP triplet complete). Add
CreateDisasterRecordUseCase, UpdateDisasterRecordUseCase and LinkDisasterRecordUseCase: HIP ids
looked up as today, the linked event must be in the tenant, footprint rewritten, attachments JSONB
written inside the transaction with the tenant applied (today after commit, by id only), new
event's costs recalculated via IEventCostProjection; previous event not recalculated (DEF-072,
preserved); unlink not guarded (DEF-079, preserved). Tenant only from the command (G21);
approvalStatus not accepted as a field (G23).
```

**Files:** `domain/DisasterRecord.ts` (extended), `application/use-cases/{CreateDisasterRecord,
UpdateDisasterRecord,LinkDisasterRecord}.ts` + tests · **Tier:** unit + PGlite.

### 🔷 4e — Get / List / Delete DisasterRecord

**Branch:** `feature/ca-de-get-list-delete-record` · **Depends on:** 3d, 4d, 5b (child rows are
removed through one record-scoped `IRecordChildrenDeletionPort`, not through the Phase 6 slices)

```
Add GetDisasterRecordByIdUseCase (child reads scoped through the parent, today id-only),
ListDisasterRecordsUseCase (today's filters; public visitors see published records of all tenants,
intended per §10.7; data-viewer sees validated/published only) and DeleteDisasterRecordUseCase:
LastApprovedRecordRule (3d) checked inside the transaction (today before it, on a separate
connection), then non-economic losses, damages, losses, disruption, sector relations, human
effects, validation rows and the record, all in ONE transaction (DEF-069 fixed: human effects are
outside it today). Event costs are not recalculated (DEF-070, preserved). The delete rule
canDeleteDataCollectionRecord is enforced server-side for web and API (G24): admin and
data-validator in any status; data-collector only when not waiting-for-validation, validated or
published. API keys have no role: API delete uses the status-only form of that rule (refused for
waiting-for-validation, validated, published), consistent with decision 8 (decision 11).
```

**Files:** `application/use-cases/{GetDisasterRecordById,ListDisasterRecords,DeleteDisasterRecord}.ts`
and tests · **Tier:** unit + PGlite · **Closes:** DEF-069, G24.

### 🔷 4f — Approval actions for DE and DR

**Branch:** `feature/ca-de-approval-actions` · **Depends on:** 3d, 5d

```
Add ProcessDisasterApprovalActionUseCase covering both entry points today: the form's workflow
actions (submit-validation with validator ids, submit-draft, submit-validate, submit-publish,
submit-return — handleApprovalWorkflowService) and the detail page's actions (validate, publish,
return with comment — processApprovalStatusActionService). Same transitions and column effects as
today via IApprovalStateWriter (3d), the EventApprovalRule and LastApprovedRecordRule applied
inside the transaction, assignment / rejection rows on the same transaction and tenant-scoped
(§10.5), e-mails sent after commit through a notification port (today before commit, errors
swallowed — keep swallowing, only move the timing). Return with an empty comment is refused
before the status changes (today it changes the status, then fails) — visible change, approved
2026-12-01. Validate / publish / return from the detail page require a data-validator or admin
role (holders of ValidateData), checked in the use case (G22, approved 2026-12-01).
```

**Files:** `application/use-cases/ProcessDisasterApprovalAction.ts`,
`application/ports/IApprovalNotificationPort.ts` + tests · **Tier:** unit + PGlite ·
**Closes:** §10.5 (write), G22.

## Phase 5 — Root repositories + module wiring

- 🔷 5a — `DrizzleDisasterEventRepository` (+ move `countReferencingDisasterEvents` here from HE, DEF-032)
- 🔷 5b — `DrizzleDisasterRecordRepository` + approval-state reader + minimal `DisasterEventsModule`
  (detailed below; early track, decision 7)
- 🔷 5b-2 — `LegacyEventCostProjectionAdapter` (detailed below; needed by 6a-2 / 6b-2)
- 🔷 5c — `event-causality` port extension for DE link listing / sync (CTEs already tenant-scoped;
  `listCurrentDisasterEventLinks` / `createMany` / `deleteById` are not)
- 🔷 5d — `DisasterEventsModule` wiring completed (unit-of-work, approval-state writes, attachments,
  audit log)

### 🔷 5b — DisasterRecord repository, approval-state reader, minimal module

**Branch:** `feature/ca-de-disaster-record-repository`

**Depends on:** 1, 3b, 3c.

**Intent for `/opsx:propose`:**

```
Implement the early-track infrastructure for app/domains/disaster-events/.
(1) infrastructure/DrizzleDisasterRecordRepository.server.ts implementing IDisasterRecordRepository
.findByIdInTenant with one query on disaster_records filtered by id AND country_accounts_id.
(2) infrastructure/LegacyApprovalStateReader.server.ts implementing IApprovalStateReader from
disaster_records.approval_status, filtered by tenant (decision 6). (3) Injection tokens next to each
adapter, following HE's *RepositoryToken.ts pattern. (4) infrastructure/DisasterEventsModule.server.ts
providing the two adapters and ITransactionRunner to the child use cases, registered in
app/infrastructure/CoreModule.server.ts beside HazardousEventsModule. Existing tables only, no schema
change; Drizzle table imports stay in app/drizzle/schema/ (no table relocation in this refactor).
5d later completes the module; 4d/4e extend the repository.
```

**Files touched:**

- `app/domains/disaster-events/infrastructure/DrizzleDisasterRecordRepository.server.ts` (new)
- `app/domains/disaster-events/infrastructure/LegacyApprovalStateReader.server.ts` (new)
- `app/domains/disaster-events/infrastructure/{DisasterRecordRepositoryToken,ApprovalStateReaderToken}.ts` (new)
- `app/domains/disaster-events/infrastructure/DisasterEventsModule.server.ts` (new)
- `app/infrastructure/CoreModule.server.ts` (register the module)

**Test tier:** PGlite integration under `tests/integration/domains/disaster-events/`: same-tenant hit,
other-tenant miss (null), missing id (null), approval status read per tenant.

### 🔷 5b-2 — Legacy event cost projection adapter

**Branch:** `feature/ca-de-cost-projection-adapter`

**Depends on:** 3e, 5b.

**Intent for `/opsx:propose`:**

```
Add infrastructure/LegacyEventCostProjectionAdapter.server.ts implementing IEventCostProjection by
calling updateTotalsUsingDisasterRecordId(tx, disasterRecordId) from
disaster-events-cost-calculator.ts with the caller's transaction. Register it with a token in
DisasterEventsModule. No change to the calculator.
```

**Files touched:**

- `app/domains/disaster-events/infrastructure/LegacyEventCostProjectionAdapter.server.ts` + token (new)
- `app/domains/disaster-events/infrastructure/DisasterEventsModule.server.ts`

**Test tier:** PGlite integration: totals after the adapter call equal totals after a direct legacy
call on the same data; a rollback of the caller's transaction also rolls back the recalculation.

### 🔷 5a — DisasterEvent repository (+ DEF-032)

**Branch:** `feature/ca-de-disaster-event-repository` · **Depends on:** 3a, 5b

```
Implement DrizzleDisasterEventRepository.server.ts for IDisasterEventRepository (3a) on the
existing tables, every query tenant-scoped (today several DE reads and child repositories are keyed
by id only, 0a). insert writes the empty `event` row then disaster_event, as today. The footprint
reuses today's geometry handling (ST_MakeValid(ST_GeomFromGeoJSON)); division ids are checked
against the tenant (today: id only). DEF-032: expose countByHazardousEventId(heId) through a small
DE-owned port, IDisasterEventReferenceQuery, and repoint HE's DeleteHazardousEventUseCase to it;
remove countReferencingDisasterEvents from IHazardousEventRepository and its Drizzle class. Same
query as today (count of disaster_event rows with that hazardous_event_id, tenant deliberately not
applied so HE delete still sees every reference). Register in DisasterEventsModule; HE's module
imports the DE port token.
```

**Files:** `infrastructure/DrizzleDisasterEventRepository.server.ts`, `DisasterEventRepositoryToken.ts`,
`application/ports/IDisasterEventReferenceQuery.ts` + adapter (new); HE:
`IHazardousEventRepository.ts`, `DrizzleHazardousEventRepository.server.ts`, `DeleteHazardousEvent.ts`,
`HazardousEventsModule.server.ts` (DEF-032 move) · **Tier:** PGlite integration (tenant scoping,
the DEF-032 count incl. cross-tenant, existing HE delete tests unchanged) · **Closes:** DEF-032.

### 🔷 5c — `event-causality` port extension for DE links

**Branch:** `feature/ca-event-causality-de-links` · **Depends on:** 5a

```
Extend IEventCausalityRepository (today only countReferences) with what 4a-2 and 4b need:
listDisasterEventLinks(deId, tenantId) (today listCurrentDisasterEventLinks, no tenant),
replaceDisasterEventLinks(deId, tenantId, triggering/triggered HE and DE ids, tx) (today createMany
/ deleteById, no tenant), getDescendantDisasterEventIds / getAncestorDisasterEventIds (today
tenant-scoped recursive CTEs, moved as is) and getLinkedIds for the detail view with the tenant
applied. The legacy functions in app/db/queries/eventCausalityRepository.ts stay until 9b for
remaining legacy callers.
```

**Files:** `domains/event-causality/application/ports/IEventCausalityRepository.ts`,
`infrastructure/DrizzleEventCausalityRepository.server.ts` + tests · **Tier:** PGlite integration
(tenant filters, CTE parity with the legacy functions on the same data).

### 🔷 5d — `DisasterEventsModule` completed

**Branch:** `feature/ca-de-module-wiring` · **Depends on:** 3d, 4a-1..4f, 5a, 5c

```
Complete DisasterEventsModule: register every Phase 4 use case with useFactory wiring in
constructor order (HE pattern), the legacy approval-state writer adapter (decision 6:
disaster_event / disaster_records approval columns + entity_validation_assignment /
_rejection, all tenant-scoped and on the caller's transaction), the notification adapter wrapping
today's e-mail services, IAttachmentStoragePort and IAuditLogPort from domains/shared, and the
record-children deletion adapter used by 4e. Import EventCausalityModule.
```

**Files:** `infrastructure/DisasterEventsModule.server.ts`, `LegacyApprovalStateWriter.server.ts`,
`ApprovalNotificationAdapter.server.ts`, `DrizzleRecordChildrenDeletionAdapter.server.ts` + tokens ·
**Tier:** PGlite integration (each adapter), a NestJS context test that every use case resolves.

---

## Phase 6 — Child-aggregate slices (server side, legacy UI kept)

One vertical slice per child aggregate: entity + port → use cases → Drizzle repository → repoint the
existing route `loader`/`action`, JSON API (incl. the child readers `api+/damage+/list.ts`,
`losses+/list.ts`, `disruption+/list.ts`, `nonecolosses+/list.ts`, `human-effects+/*`) and CSV to the
use cases (decision 4). Every slice uses the parent-record checks (3c) and keeps the legacy side effects (cost
recalculation via 3e where it runs today). **Ordered by live security risk first:**

| Order      | Slice                                                                         | Security fixed                             | Notes                                                                                                                      |
| ---------- | ----------------------------------------------------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| 6a-1       | SectorRelation delete                                                         | **G13**, G14 (sector delete), G15 (delete) | Smallest possible first fix; supersedes the parked `fix/dr-sector-relation-delete-scope` branch                            |
| 6b-1       | Breakdown read side (damages, losses, disruption): list, CSV export, API list | **§10.2**, §10.3                           | Read models only, no entities; all three tables at once because the routes are near-identical and the leak is in all three |
| 6a-2       | SectorRelation create / update / upsert (web + API)                           | G15, G19, G20                              | Needs 3e + 5b-2 (writes recalculate costs)                                                                                 |
| 6b-2       | Damages write side + view + CSV import + API writes                           | G18, G15                                   | Largest breakdown model (852 lines); assets                                                                                |
| 6c         | Losses write side + view + CSV import + API writes                            | G18 (if verified), G15                     | Never recalculates costs today — preserve                                                                                  |
| 6d         | Disruption write side + view + CSV import + API writes                        | G18 (if verified), G15                     |                                                                                                                            |
| 6e         | NonEconomicLoss                                                               | G14 (noneco delete), G15                   |                                                                                                                            |
| 6f-1, 6f-2 | HumanEffects + HumanEffectsConfig                                             | G15                                        | Fixes the model→handler inverted import; DEF-078 fixed (one transaction)                                                   |
| 6g         | DisasterEventAssessment (+ sectors, attachments)                              | G15                                        | Replaces the near-copy `assessment_api.server.ts` + `attachments_api.server.ts`                                            |
| 6h         | DisasterEventDeclaration (+ attachments)                                      | G15                                        | Same                                                                                                                       |
| 6i         | DisasterEventResponse (+ attachments)                                         | G15                                        | Same                                                                                                                       |

### Early security track (decision 7)

**Revised in Pass 2 (confirmed 2026-11-30).** 6a and 6b are each split into a security
half and a write half, and 3e moves off the critical path:

```
0-early ─┐
1 ───────┼─► 3b ─► 3c ─► 5b ─┬─► 6a-1  (G13, G14)        ← closes the two live leaks
         │                   └─► 6b-1  (§10.2, §10.3)
         └─► 3e ─► 5b-2 ─────────► 6a-2, 6b-2 (write halves, need cost recalculation)
```

The rest of Phases 3–5 can run in parallel. Consequences:

- **3b is a prerequisite** (5b implements its port), but kept light: identity, tenant and event link.
- **The approval-lock check needs approval state early,** so the read side of the approval-state port
  moves from 3d into 3c. The approval rules stay in 3d.
- **5b is built before the use cases that will drive most of it (4d, 4e).** It holds one query; 4d/4e
  extend it. Risk: the port shape may need rework later.
- **Module wiring is needed early,** so a minimal `DisasterEventsModule` lands with 5b; 5d completes it.
- **6a-1 reaches into three breakdown tables before their slices exist.** It adds narrow
  delete-by-record-and-sector methods for damages, losses and disruption; 6b-2–6d extend that port.
- **Two cost-recalculation callers during the transition** (legacy models directly, new use cases via
  3e). Same calculator, so identical totals; 0-early item 4 pins them.
- **0-early merges first;** it pins exactly what these four intents replace.

### 🔷 6a-1 — SectorRelation delete (G13, G14)

**Branch:** `feature/ca-de-sector-relation-delete`

**Depends on:** 0-early, 1b, 3c, 5b.

**Intent for `/opsx:propose`:**

```
Replace the server side of app/routes/$lang+/disaster-record+/edit-sec.$disRecId+/delete.ts with a
DeleteSectorRelation use case in app/domains/disaster-events/. Today the route deletes in a GET
loader, and deletes damages, losses and disruption rows by sector_id alone, i.e. in every record of
every tenant (G13), swallowing each step's error (G14). New behaviour: (1) POST action only; GET
returns 405. (2) The route keeps authLoaderWithPerm("EditData") and takes the tenant from the
session; the use case calls loadWritableParentRecord(recordId, tenantId) -> 404 / 403 as today. (3) Load the relation by id AND
disaster_record_id = recordId; not found -> 404 (today's 401 for a relation of another record
becomes 404, so no cross-record existence leak). (4) In one ITransactionRunner transaction: delete
damages, losses and disruption rows WHERE record_id = recordId AND sector_id = relation.sectorId,
then the relation row. Division and geometry rows go by the existing FK cascades; attachment files
are not removed (unchanged). (5) Any error rolls the whole delete back and surfaces; nothing is
swallowed. (6) No cost recalculation, unchanged (DEF-071 preserved). (7) On success redirect to
/disaster-record/edit/:disRecId as today. Ports: ISectorRelationRepository (findInRecord, delete)
and IBreakdownDeletionPort (deleteByRecordAndSector for the three tables), Drizzle adapters
registered in DisasterEventsModule. Legacy UI: the delete link at
disaster-record+/edit.$id.tsx:678 becomes a small POST form with the same label and styling; no
other UI change. damagesDeleteBySectorId, lossesDeleteBySectorId and disruptionDeleteBySectorId have
no other callers and are the G13 hazard itself, so delete them in this change; deleteRecordsDeleteById
also loses its only caller and is deleted.
```

**Files touched:**

- `app/routes/$lang+/disaster-record+/edit-sec.$disRecId+/delete.ts` (loader → action)
- `app/routes/$lang+/disaster-record+/edit.$id.tsx` (link → POST form, line 678)
- `app/domains/disaster-events/application/use-cases/DeleteSectorRelation.ts` + test (new)
- `app/domains/disaster-events/application/ports/{ISectorRelationRepository,IBreakdownDeletionPort}.ts` (new)
- `app/domains/disaster-events/infrastructure/{DrizzleSectorRelationRepository,DrizzleBreakdownDeletionAdapter}.server.ts` + tokens (new)
- `app/domains/disaster-events/infrastructure/DisasterEventsModule.server.ts`
- `app/backend.server/models/{damages,losses,disruption,disaster_record__sectors}.ts` (remove the four functions above)

**Test tier:** unit (use case with fakes); PGlite integration (adapters, rollback on failure);
real-DB: flip 0-early item 1 — other records' and other tenants' rows survive, GET no longer deletes.

**Security closed:** G13, G14 (sector-relation delete), G15 (delete path). **Preserved:** DEF-071, no
file cleanup.

### 🔷 6b-1 — Breakdown read side: list, CSV export, API list (§10.2, §10.3)

**Branch:** `feature/ca-de-breakdown-read-side`

**Depends on:** 0-early, 1b, 3c, 5b.

**Intent for `/opsx:propose`:**

```
Replace the read side of the three per-sector breakdown tables (damages, losses, disruption) with
read-model queries in app/domains/disaster-events/, no entities. Routes: disaster-record+/edit-sub.
$disRecId+/{damages,losses,disruptions}+/_index.tsx loaders, the three csv-export.ts loaders, and
api+/{damage,losses,disruption}+/list.ts. Today csv-export.ts calls findMany with no filter, so it
exports every tenant's rows (§10.2), and _index filters only recordId + sectorId (§10.3). New
behaviour: every web read goes through loadReadableParentRecord(recordId, tenantId) inside the
use case (404 for another tenant's record), and CSV export returns only the rows of that record in
the session tenant: the route lives under one record's path, and the export button is hidden today
(csvExportLinks: false), so only direct-URL users see the change. Column set, order and CSV format
stay exactly as csvExportLoader produces them today (same header logic, spatialFootprint and
attachments skipped). API list keeps its current tenant scoping and pagination, now via the use
case. Query port IBreakdownReadModel (listForRecordAndSector, exportForRecord, listForTenant) with
one Drizzle adapter per table; DTOs out, no Drizzle rows.
```

**Files touched:**

- `app/routes/$lang+/disaster-record+/edit-sub.$disRecId+/{damages,losses,disruptions}+/{_index.tsx,csv-export.ts}`
- `app/routes/$lang+/api+/{damage,losses,disruption}+/list.ts`
- `app/domains/disaster-events/application/use-cases/{ListBreakdownEntries,ExportBreakdownCsv,ListBreakdownEntriesForApi}.ts` + tests (new)
- `app/domains/disaster-events/application/ports/IBreakdownReadModel.ts`, `application/dto/BreakdownRowDto.ts` (new)
- `app/domains/disaster-events/infrastructure/Drizzle{Damages,Losses,Disruption}ReadModel.server.ts` + tokens (new)
- `app/domains/disaster-events/infrastructure/DisasterEventsModule.server.ts`

**Test tier:** unit; PGlite integration (tenant filters); real-DB: flip 0-early item 3 — second-tenant
rows absent from export and list; CSV header and row format byte-identical for same-tenant data.

**Security closed:** §10.2, §10.3 (lists). **Preserved:** API list behaviour, CSV format.

**Pattern check before `/opsx:propose`:** the separate `IBreakdownReadModel` port above has no HE
precedent. HE puts list and export queries on the aggregate's own repository and returns DTO rows
(`IHazardousEventRepository` → `HazardousEventExportRow`). Default to HE's shape: `IDamagesRepository`
/ `ILossesRepository` / `IDisruptionRepository` with read methods only here, extended with writes by
6b-2 / 6c / 6d. Use a separate read-model port only if industry research shows a clear reason, and
record it in `design.md`.

### 🔷 6a-2 — SectorRelation create / update / upsert (G19, G20, G15)

**Branch:** `feature/ca-de-sector-relation-writes`

**Depends on:** 6a-1, 5b-2.

**Intent for `/opsx:propose`:**

```
Add the SectorRelation entity (sectorId, disasterRecordId, withDamage, damageCost +
currency, damageRecoveryCost + currency, withDisruption, withLosses, lossesCost + currency,
apiImportId; validation ported from disaster_record__sectors.ts validate()) and Create / Update /
Upsert use cases, then repoint the web save (edit-sec.$disRecId+/_index.tsx action, today
upsertRecord on dr with no transaction) and api+/sector-disaster-record-relation+/{add,update,
upsert,list,fields}. Every write: loadWritableParentRecord on the target record (closes G19: create
never checked record ownership; closes G20: update's tenant lookup was never awaited), then the
write and IEventCostProjection.recalculateForRecord in one transaction (web save becomes atomic;
totals unchanged). apiImportId lookups are tenant-scoped. API writes use the same domain status
lock (decision 8), so the API now refuses writes to locked records where today it succeeds.
Field definitions (fieldsDef / fieldsDefApi) stay on the legacy model because they still drive CSV
and the API docs.
```

**Files touched:**

- `app/routes/$lang+/disaster-record+/edit-sec.$disRecId+/_index.tsx` (action/loader server side)
- `app/routes/$lang+/api+/sector-disaster-record-relation+/{add,update,upsert,list}.ts`
- `app/domains/disaster-events/domain/SectorRelation.ts` + test (new)
- `app/domains/disaster-events/application/use-cases/{Create,Update,Upsert,List}SectorRelation*.ts` + tests (new)
- `ISectorRelationRepository` / `DrizzleSectorRelationRepository.server.ts` (extended)

**Test tier:** unit; PGlite integration; real-DB: flip 0-early item 2 (G19, G20), totals unchanged
(item 4).

**Security closed:** G19, G20, G15 (sector-relation writes). **Preserved:** cost totals and validation.

### 🔷 6b-2 — Damages write side

**Branch:** `feature/ca-de-damages-writes`

**Depends on:** 6b-1, 5b-2.

**Intent for `/opsx:propose`:**

```
Add the Damages entity (pd*/td* fields, asset, sector, recordId, attachments JSONB, divisions and
geometry; validation ported from damages.ts validate()) and Create / Update / Delete / Get use
cases, then repoint edit-sub.$disRecId+/damages+/{edit.$id.tsx, delete.$id.tsx, $id.tsx,
csv-import.tsx} and api+/damage+/{add,update,upsert}. Every write: loadWritableParentRecord on the
record (closes G18: damagesCreate never checked that recordId belongs to the session tenant; closes
G15 for damages). Create and update recalculate costs through IEventCostProjection in the same
transaction, as today; delete still doesn't (DEF-071 preserved). Attachments: keep the current
ContentRepeaterUploadFile flow and JSONB shape; verify server-side that stored attachment paths
cannot point outside the record's upload area (no client-supplied paths). CSV import keeps the
current column contract.
```

**Files touched:** the routes above; `domain/Damages.ts`, `application/use-cases/*Damages*.ts`,
`IDamagesRepository` + `DrizzleDamagesRepository.server.ts` (new); `DisasterEventsModule`. Pass 2
round 2 checks whether CSV import should split off (6d-1 lesson).

**Test tier:** unit; PGlite integration; real-DB: G18 flipped, existing damages route tests stay green.

**Security closed:** G18 (damages), G15 (damages). **Preserved:** DEF-071, cost totals, CSV contract.

### 🔷 6c — Losses write side · 🔷 6d — Disruption write side

**Branches:** `feature/ca-de-losses-writes`, `feature/ca-de-disruption-writes` · **Depend on:** 6b-1,
5b-2 · Two intents, same shape as 6b-2, one per table so each PR stays small.

```
Same as 6b-2 for the <losses | disruption> table: entity with validation ported from
models/<losses | disruption>.ts, Create / Update / Delete / Get use cases, repoint
edit-sub.$disRecId+/<losses | disruptions>+/{edit.$id.tsx, delete.$id.tsx, $id.tsx, csv-import.tsx}
and api+/<losses | disruption>+/{add,update,upsert}. Every write: loadWritableParentRecord (G15,
and G18 if 0g confirms create ignores the tenant). Cost recalculation exactly as today: disruption
create/update recalculate, losses never does, deletes never do (DEF-071, preserved).
Attachments JSONB and CSV contract unchanged.
```

**Tier:** unit + PGlite + real-DB (existing losses / disruptions route tests stay green) ·
**Closes:** G15, G18 per table.

### 🔷 6e — NonEconomicLoss

**Branch:** `feature/ca-de-noneco-losses` · **Depends on:** 3c, 5b

```
Add the NonEconomicLoss entity (from models/noneco_losses.ts) and Create / Update / Delete / List
use cases, repoint disaster-record+/non-economic-losses.$id+/{_index.tsx, delete.ts} and
api+/nonecolosses+/{add,update,upsert,list,fields}. delete.ts deletes in a GET loader today (G14):
it becomes a POST action and the link on the record page becomes a small POST form (same label
and styling, legacy UI otherwise untouched). Every write: loadWritableParentRecord (G15); API uses
the status-only lock (decision 8). Errors surface.
```

**Tier:** unit + PGlite + real-DB · **Closes:** G14 (noneco), G15.

### 🔷 6f-1 — HumanEffects · 🔷 6f-2 — HumanEffectsConfig

**Branches:** `feature/ca-de-human-effects`, `feature/ca-de-human-effects-config` · **Depend on:**
3c, 5b (6f-2 first: 6f-1 reads the config)

```
6f-2: HumanEffectsConfig aggregate (one per tenant, human_dsg_config) with get / save use cases;
repoint settings+/human-effects-dsg+/{_index.tsx, custom.tsx} (permission
EditHumanEffectsCustomDsg at the edge, unchanged).

6f-1: HumanEffects aggregate (one per record: human_dsg, deaths, injured, missing, affected,
displaced, human_category_presence) with Load / Save / Clear / DeleteAll use cases and CSV import /
export; repoint edit-sub.$disRecId+/human-effects+/{_index,load,save,clear,delete-all-data,
csv-import,csv-export} and api+/human-effects+/{list,save,clear,category-presence-save}. Every write:
loadWritableParentRecord (G15; save has no record-tenant check today beyond row ids). DeleteAll
runs in ONE transaction and stops on the first failure (DEF-078 fixed: today one transaction per
table, failures ignored, category presence outside any transaction). Removes the inverted
model -> handler import (models/disaster_record.ts:29) because 4e's record delete calls the
use case port instead. Totals logic (models/human_effects/totals.ts) ported unchanged.
```

**Tier:** unit + PGlite + real-DB (existing `human-effects/*` tests stay green) · **Closes:** G15,
DEF-078.

### 🔷 6g — Assessment · 🔷 6h — Declaration · 🔷 6i — Response (DE sub-entities)

**Branches:** `feature/ca-de-assessments`, `feature/ca-de-declarations`, `feature/ca-de-responses` ·
**Depend on:** 3a, 3c, 5a. 6g also adds `loadReadableParentEvent` / `loadWritableParentEvent` next to
3c's record functions (same rules: event in the tenant via `IDisasterEventRepository`, approval lock
via the approval-state reader); 6h and 6i reuse them.

```
One intent per sub-entity <assessment (+ sectors) | declaration | response>, each with its own
attachments table. Entity + port + use cases: List / Get / Create / Update / Delete for the JSON
API, plus ReplaceAllForEvent used by the DE form (7a), which keeps today's delete-all-and-recreate
behaviour. Repoint api+/disaster-event+/$disasterEventId+/<assessments | declarations |
responses>+/** and replace the near-copy <assessment | declaration | response>_api.server.ts
(note: api+/disaster-event+/assessments+/assessment_api.server.ts lives outside the
$disasterEventId folder). Parent event checked in the tenant and not approval-locked (G15; API uses
the status-only lock). Attachment files through IAttachmentStoragePort, written or removed only
after commit (today the attachment API removes the file before the row, with no transaction).
Assessment sectors read the shared sector reference data as today.
```

**Tier:** unit + PGlite + real-DB per intent · **Closes:** G15 per sub-entity; DEF-074 for
sub-entity attachments.

---

## Phase 7 — Root presentation, API and CSV (server side)

Repoint the DE and DR routes, JSON APIs and CSV import/export onto Phase 4's use cases, legacy UI kept.
Depends on Phase 6: the legacy DE form still saves assessments, declarations and responses in the same
submission (needs 6g–6i), and DR delete removes every child (needs 6a–6f).

Every intent below keeps the existing route file, URL, permission gate and response shape; only
the server side moves onto use cases. Each lists the legacy functions it stops calling (they stay
until 9b, so a revert is a rollback).

### 🔷 7a — DE create / edit action (the compose)

**Branch:** `feature/ca-de-compose-action` · **Depends on:** 4a-1..4a-3, 4f, 6g–6i, 5d

```
Repoint the action of disaster-event+/edit.$id.tsx (today formSave around one large save callback,
0b) onto the use cases, following HE 6c's pattern: guards first (EditData at the edge; the record
lock now checked in the action too, G15 — today only the loader checks it; workflow action role
via 4f, G22), then ONE transaction through ITransactionRunner composing Create/UpdateDisasterEvent
(4a-1), ReplaceAllForEvent for declarations, responses and assessments (6g–6i), the root's
attachments and links, SyncDisasterEventCausalLinks (4a-2) and SyncEventRecordLinks (4a-3). Any
failure, including a causality cycle, rolls back everything (DEF-047 fixed for DE). Files are
saved or removed only after commit (DEF-074 fixed). Then the workflow action, composed after
commit like HE's composeWorkflowAction.server.ts (decision 13; today it runs in the same
transaction): a failed workflow step leaves the saved event and shows the same flash-redirect HE
uses. Payload parsing, field names and redirects unchanged; legacy UI unchanged.
Stops calling: formSave for DE, the sync* helpers in the route file, disasterEventCreate/Update.
```

**Rollout (decision 12):** this is the 2,074-line route. The new action ships behind a server-side
switch that defaults to the legacy action; both run against the 0b characterization suite; the
default flips in a follow-up commit; the switch is removed in 9b. A smaller safety net than HE's
hidden route, since the UI and URL don't change.

**Tier:** unit (orchestration with fakes), PGlite, real-DB (0b flipped where fixed), Playwright E2E
for create / edit / cycle error · **Closes:** G6, G7, G15 (DE edit), G21/G23 (form), DEF-047,
DEF-074.

### 🔷 7b — DE detail, list and delete routes

**Branch:** `feature/ca-de-detail-list-delete-routes` · **Depends on:** 4b, 4c

```
Repoint disaster-event+/$id.tsx loader (GetDisasterEventById; public published-only behaviour and
the 401 without a session tenant kept), _layout.tsx list (ListDisasterEvents, same filters and
pagination) and delete.$id.tsx (DeleteDisasterEvent; DeleteDisasterEvent permission at the edge;
no approval guard, DEF-077 preserved). Stops calling: disasterEventById, getLinkedViewData and the
id-only child repository reads, disasterEventLayoutListing.
```

**Tier:** real-DB (existing detail / list tests green; the commented-out delete test replaced by
0a's) · **Closes:** §10.5 (read).

### 🔷 7c — DR create / edit, detail, list and delete routes

**Branch:** `feature/ca-de-record-routes` · **Depends on:** 4d, 4e, 4f, 6a–6f

```
Repoint disaster-record+/edit.$id.tsx (Create/UpdateDisasterRecord; lock checked in the action too,
G15; workflow action after commit as in 7a), $id.tsx (GetDisasterRecordById; child reads through
the parent, today id-only), _index.tsx (ListDisasterRecords; public published-only across tenants
kept, §10.7) and delete.$id.tsx (DeleteDisasterRecord: one transaction, DEF-069; server-side delete
rule, G24). The attachments JSONB is written inside the transaction with the tenant (today after
commit, by id). Stops calling: createOrUpdateAction, deleteAllDataByDisasterRecordId,
handlers/disaster_record.ts.
```

**Tier:** real-DB (existing `main/*` tests green, 0c flipped where fixed), Playwright E2E ·
**Closes:** G15 (DR edit), G23 (form), G24 (web), DEF-069.

### 🔷 7d — DE and DR JSON APIs

**Branch:** `feature/ca-de-json-apis` · **Depends on:** 4a-1, 4d, 4e, 6a-2

```
Repoint api+/disaster-event+/{list,add,update,upsert,fields,tags-sectors,csv-import-example} and
the event-level attachments API ($disasterEventId+/attachments+), and
api+/disaster-record+/{list,add,update,upsert,delete.$id,fields,csv-import-example} onto the use
cases. Response shapes stay as today (these are the existing v1 endpoints, not a new API). Tenant
only from the API key; approvalStatus no longer accepted (G23); writes use the status-only lock
(decision 8, G15); record delete uses the status-only delete rule (decision 11, G24). The DE update
path now writes an audit row (approved). The all-or-nothing batch behaviour of form_api.ts is kept.
api+/spatial-footprint-geojson.ts: removed if 0g confirms it reads the dropped column; otherwise
tenant-scoped.
```

**Tier:** real-DB API tests (new: there are none for the DR API today) · **Closes:** G15, G21,
G23, G24 (API).

### 🔷 7e — DE and DR CSV import / export

**Branch:** `feature/ca-de-csv` · **Depends on:** 4a-1, 4d

```
Repoint disaster-event+/{csv-import.tsx, csv-export.ts} and disaster-record+/{csv-import.tsx,
csv-export.ts} onto import / export use cases, following HE's 6d-1 CSV design (row results as
action data, row policy in the application layer). Import: the session tenant is the only tenant
(G21), the upsert matches import ids within the tenant only (§10.6 — today csv_import.ts:129 passes
the non-tenant lookup into the tenant slot), a file with an approvalStatus column is rejected
(G23, decision 14), the record lock applies to updated rows (G15).
Export: column set and order unchanged.
```

**Tier:** real-DB (0f flipped) · **Closes:** §10.6, G21, G23, G15 (CSV).

### 🔷 7f — File viewer, temp viewer, pre-upload and legacy picker

**Branch:** `feature/ca-de-files-picker` · **Depends on:** 5d

```
For disaster-event+ and disaster-record+ {file-viewer, file-temp-viewer, file-pre-upload}.tsx and
disaster-event+/picker.tsx: remove the `const debug = true` logging of session / tenant data
(§10.8); serve files through IAttachmentStoragePort with the tenant and owning record checked
(follow HE 6i's attachment serving); picker.tsx posts to the app's own origin instead of "*"
(§10.8). No visible change for legitimate users.
```

**Tier:** unit + real-DB (cross-tenant file request refused) · **Closes:** §10.8.

### 🔷 7g — Approval actions on DE / DR detail pages

**Branch:** `feature/ca-de-detail-approval-actions` · **Depends on:** 4f

```
Repoint the actions of disaster-event+/$id.tsx and disaster-record+/$id.tsx
(processApprovalStatusActionService today) onto ProcessDisasterApprovalAction (4f): validate,
publish and return need data-validator or admin (G22); return needs a comment before anything
changes (approved); the approved-record rules run inside the transaction; e-mails after commit.
Stops calling: processApprovalStatusActionService, dataCollectionService and the
disaster{Event,Record}Service status updaters (kept until 9b; HE's legacy routes may still use the
shared parts).
```

**Tier:** real-DB (role matrix: data-collector refused, validator / admin allowed), unit ·
**Closes:** G22, §10.5 (write).

---

## Phase 8 — UI rebuild on the unified design system 🧱

**Gated on prototypes (decision 5)** from delta-feature-prototypes, cleared by the roadmap owner
before any Phase 8 intent is proposed. The final intent split depends on the prototypes;
provisional split, one screen per intent, each with Gate 9 visual parity:

| Intent | Screen             | Replaces                                                                                                  |
| ------ | ------------------ | --------------------------------------------------------------------------------------------------------- |
| 8a     | DE list            | `DisasterEventsPage.tsx` (1,003 lines), `list-page-disasterevents-filters.tsx`                            |
| 8b     | DE detail / review | `DisasterEventReviewStep.tsx` (1,235), `DisasterEventView`                                                |
| 8c     | DE form            | `DisasterEventForm.tsx` (5,441) — expect a further split by form section                                  |
| 8d     | DR list            | `listview.tsx`, `DisasterRecordsFilter.tsx`                                                               |
| 8e     | DR form + review   | `disaster-record/form.tsx` (748), `DisasterRecordReviewStep.tsx` (1,171)                                  |
| 8f     | DR child editors   | sector relations, damages / losses / disruption `formScreen` editors, noneco losses, human-effects editor |

Rules for every Phase 8 intent: `react-aria` design-system components from
`app/design-system/components/`, semantic tokens only, native `<select>` (DEF-056); **`fieldsDef`
stays on the models** because it still drives CSV and the API (copilot-instructions critical
constraint); no server-side change (Phases 6–7 already moved it).

---

## Phase 9 — Sign-off and cleanup

### ⬜ 9a — Sign-off gate

Coverage table fully mapped and green; every 0-early / 0a–0g test either still green (preserved
behaviour) or flipped by the intent that fixed it; Playwright E2E for DE and DR lifecycles;
`yarn tsc` clean.

### ⬜ 9b — Dead code removal

**Branch:** `chore/de-dr-legacy-removal`. Grep the whole repo before each removal. Remove: the DE part
of `models/event.ts` and the legacy `models/event/` folder (DEF-001); the superseded functions in
`models/{disaster_record,disaster_record__sectors,damages,losses,disruption,noneco_losses}.ts` and
`models/human_effects/*` **except `fieldsDef*`**, which stay; `handlers/disaster_record.ts`,
`handlers/human_effects.ts`, `handlers/events/disasterEventLayoutListing.ts`; DE/DR repositories in
`app/db/queries/` and the DE functions of `eventCausalityRepository.ts`; the near-copy
`routes/**.server.ts` API files; `services/disaster-event/*`; the 7a switch; the dead `Number()` line
in the cost calculator; `spatial-footprint-geojson.ts` if not already removed. Shared legacy pieces
still used by HE's legacy routes (`approvalWorkflowService.ts`, `formSave`, CSV plumbing) are only
trimmed of their DE/DR branches.

### ⬜ 9c — Hand-over

Post-cutover candidates to the register owner: DEF-070..073, DEF-075..077, DEF-079 (with the PM
answers on DEF-073 / DEF-077 if they exist by then).

---

## Dependency graph (phase-level)

```
Phase 0 (characterization + verify) ──┐
Phase 1 (scaffold) ───────────────────┴──► Phase 3 (shared domain core)
                                                   │
                         ┌─────────────────────────┤  (early track: 3b + 3c + 5b unblock
                         │                         ▼   6a-1/6b-1 — decision 7)
                         │                 Phase 4 (root use cases)
                         │                         │
                         │                         ▼
                         │                 Phase 5 (root repos + module)
                         │                         │
                         └───────────► Phase 6 (child slices, 6a-1/6b-1 first)
                                                   │
                                                   ▼
                                       Phase 7 (root routes, API, CSV —
                                         needs 6g–6i for DE edit, 6a–6f for DR delete)
                                                   │
                                                   ▼
                                       Phase 8 (UI rebuild — needs prototypes)
                                                   │
                                                   ▼
                                       Phase 9 (sign-off + cleanup)

Phase 2 and Phase M: empty (no schema change, no backfill).
```

---

## Coverage table

Every item maps to at least one phase; none may be left unmapped. Phase 0 characterizes all of them
first.

### User operations (from the inventory)

| Operation                                                                         | Phase             |
| --------------------------------------------------------------------------------- | ----------------- |
| DE list / detail                                                                  | 4b, 7b, 8         |
| DE create / edit (compose: sub-entities, attachments, links, causality, DR links) | 4a-1..4a-3, 7a, 8 |
| DE linked-event / linked-record / area / footprint picker modals                  | 4a-2, 5c, 7a      |
| DE delete                                                                         | 4c, 7b            |
| DE approval action                                                                | 4f, 7g            |
| DE CSV import / export                                                            | 7e                |
| DE JSON API (list/add/update/upsert/fields) + sub-resource APIs                   | 7d, 6g–6i         |
| DE file viewer / temp viewer / pre-upload, legacy picker                          | 7f                |
| DR list / detail                                                                  | 4e, 7c, 8         |
| DR create / edit (+ event link, JSONB attachments)                                | 4d, 7c, 8         |
| DR delete                                                                         | 4e, 7c            |
| DR approval action                                                                | 4f, 7g            |
| DR CSV import / export, JSON API                                                  | 7d, 7e            |
| Child JSON readers: damage, losses, disruption lists                              | 6b-1              |
| Child JSON readers: noneco, human-effects                                         | 6e, 6f            |
| Spatial footprint GeoJSON API                                                     | 7d                |
| DR content picker (DE / sector / category)                                        | 7c                |
| Sector relations: delete                                                          | 6a-1              |
| Sector relations: create / edit / upsert (web + API)                              | 6a-2              |
| Damages / losses / disruption: list, CSV export                                   | 6b-1              |
| Damages / losses / disruption: view, edit, delete, CSV import, API writes         | 6b-2, 6c, 6d      |
| Non-economic losses (create / edit / delete)                                      | 6e                |
| Human effects (load / save / clear / delete-all / CSV), config                    | 6f-1, 6f-2        |
| Analytics pages (`analytics+/disaster-events*`)                                   | Non-goal          |

### Security items (must-fix scope)

"Built in" is where the fix is coded; "closes at" is where it reaches production (decision 4: only a
repointed route ships a fix).

| Item         | Built in         | Closes at                                             |
| ------------ | ---------------- | ----------------------------------------------------- |
| G6           | 4a-2, 5c         | 7a (DE edit), 7d, 7e                                  |
| G7           | 0g verify → 4a-1 | 7a, 7d, 7e                                            |
| G13          | 6a-1             | 6a-1                                                  |
| G14          | 6a-1, 6e         | 6a-1, 6e                                              |
| G15          | 3c               | 6a-1, 6a-2, 6b-2, 6c–6i, 7a (DE edit), 7c, 7d         |
| G18          | 3c               | 6b-2, 6c, 6d                                          |
| G19          | 3c               | 6a-2                                                  |
| G20          | 3c               | 6a-2                                                  |
| §10.2        | 6b-1             | 6b-1                                                  |
| §10.3        | 3c               | 6b-1                                                  |
| §10.5        | 4b, 4f           | 7b, 7c, 7g                                            |
| §10.6        | 0g verify → 7e   | 7e                                                    |
| §10.7        | n/a              | Not a gap: intended (published records may be public) |
| §10.8        | 7f               | 7f                                                    |
| G21 (verify) | 4a-1, 4d         | 7e (CSV), 7d (API)                                    |
| G22          | 4f               | 7g                                                    |
| G23 (verify) | 4a-1, 4d         | 7a, 7c, 7d, 7e                                        |
| G24          | 4e               | 7c, 7d                                                |

### Register rows

| Row          | Phase / disposition                                                    |
| ------------ | ---------------------------------------------------------------------- |
| DEF-001      | 9b (dead `models/event/`)                                              |
| DEF-011      | Non-goal (no schema change)                                            |
| DEF-013      | Non-goal (deferred schema option)                                      |
| DEF-032      | 5a                                                                     |
| DEF-046      | 4a-2, 5c (= G6)                                                        |
| DEF-047      | 4a-2 + 7a for DE (shared legacy framework row stays for other domains) |
| DEF-048      | 4a-1                                                                   |
| DEF-049      | Not in scope: DE/DR keep legacy approval columns (decision 6)          |
| DEF-052      | Not in scope: DE/DR keep legacy approval columns (decision 6)          |
| DEF-053      | Not in scope: DE/DR keep legacy approval columns (decision 6)          |
| DEF-055      | Non-goal (legacy HIP columns kept)                                     |
| DEF-056      | 8                                                                      |
| DEF-068      | Not DE/DR (HE UI); Phase 8 follows the same design system              |
| DEF-069      | 4e, 7c (one transaction)                                               |
| DEF-070..073 | Preserved; 9c                                                          |
| DEF-074      | 7a (if file moves move after commit), else preserved                   |
| DEF-075..077 | Preserved; 9c                                                          |
| DEF-078      | 6f (atomic if under unit-of-work)                                      |
| DEF-079      | Preserved; 9c                                                          |

### Aggregates (from the ER map)

| Aggregate / service               | Phase                     |
| --------------------------------- | ------------------------- |
| DisasterEvent                     | 3a, 4, 5a                 |
| DisasterRecord                    | 3b, 4, 5b                 |
| DisasterEventAssessment           | 6g                        |
| DisasterEventDeclaration          | 6h                        |
| DisasterEventResponse             | 6i                        |
| Damages / Losses / Disruption     | 6b-1 (read), 6b-2, 6c, 6d |
| NonEconomicLoss                   | 6e                        |
| SectorRelation                    | 6a-1, 6a-2                |
| HumanEffects / HumanEffectsConfig | 6f-1, 6f-2                |
| Parent-record checks              | 3c                        |
| Approval rules                    | 3d                        |
| Event cost projection             | 3e                        |

---

## Open questions for Pass 2

1. PM answers for DEF-073 (draft records in cost totals) and DEF-077 (deleting approved events). Not
   blocking; they only shape the post-cutover list.
2. Prototypes: design team, cleared by the roadmap owner before Phase 8 starts.
