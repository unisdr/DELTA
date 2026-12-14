# Hazardous Events Refactoring Roadmap — Clean Architecture Migration (Pass 3)

## Purpose

This is the second domain migration after the Notices pilot proved the Clean Architecture +
DDD + NestJS Strangler Fig pattern end-to-end. Unlike Notices — a synthetic, zero-data domain —
Hazardous Events (HE) has live production data, live end users, and real behavioral quirks that
must be preserved exactly through the migration. The DB schema is also being deliberately
redesigned for resilience (event-relationship graph integrity, and reconsidering the
table-per-type `eventTable`/`hazardousEventTable`/`disasterEventTable` inheritance shape) — that
redesign is planned separately against an ER diagram not yet available, and folds into this
roadmap's schema phase once it lands.

**Pass 2 update (2026-08-21):** the target ER diagram has been reviewed (source: `draw.io`,
"Hazardous Event ER Diagram — Manage actual hazardous event not forecasted"). Phase 2 (schema)
was detailed at the section level (A–H). **Phase 0 (behavior audit) is complete** (2026-08-31).

**Pass 3 update (2026-09-01):** every phase — 2 through 7, plus the newly-added Phase M (data
migration) — now has a complete, Notices-style intent breakdown: branch name, `/opsx:propose`
text, files touched, test tier, per intent. No 🧱 stubs remain anywhere in this document. Every
decision carried forward from Phase 0 is resolved and folded directly into the intent that owns
it, not left as a separate list. Execution has not started on any of it; this pass is planning
only, same as Pass 2 was for Phase 2's own section-level detail.

Shared Clean-Architecture infrastructure from the Notices pilot — NestJS application-context
bootstrap, `DomainError` hierarchy, `ILogger` + `AsyncLocalStorage` request context, the i18n
locale resolver — is already merged to `dev` (`app/infrastructure/`, `app/shared/`) and reusable
as-is. HE work starts directly at the domain layer; no foundational infra work is needed.

**One structural decision from the ER review changes the module map:** the diagram's validation
workflow (`workflow_instance`/`workflow_history`/`workflow_notification`) is explicitly
polymorphic — keyed by `entity_id` + `entity_type` (`'HE'`/`'DE'`/`'DR'`) — and confirmed to be
built generically now, not HE-scoped. That makes it its own bounded context, not a sub-concern of
Hazardous Events. It's scaffolded as a sibling domain module: `app/domains/validation-workflow/`,
alongside `app/domains/hazardous-events/`. HE's domain module depends on it through a port, the
same way any two bounded contexts talk to each other in this architecture — it does not own it.

---

## Reading this document

| Symbol                   | Meaning                                                                                 |
| ------------------------ | --------------------------------------------------------------------------------------- |
| 🔷 **OpenSpec Intent**   | Invoke `/opsx:propose "<text>"` to generate spec artifacts; implement via `/opsx:apply` |
| ⬜ **Non-OpenSpec task** | Mechanical / unambiguous; create files, write tests, or run commands directly           |
| 🏁 **Phase gate**        | Explicit "done" criteria before the next phase begins                                   |
| 🧱 **Stubbed**           | Not yet detailed — waiting on Phase 0's findings and/or remaining open decisions        |

Each OpenSpec Intent lives on its own branch and its own PR to `dev`, kept small enough for one
person to review — this is an explicit requirement for this migration, not a preference.
Branch naming: `feature/ca-he-<intent-slug>`. Non-OpenSpec tasks for a given phase are grouped
into a single branch per phase **by default** (Phase 0's 0a–0g is the reference example — a
tightly sequential audit where each sub-track depends on the same accumulating context) — **unless
the tasks have meaningfully different risk or review profiles**, in which case each gets its own
branch instead, same as an OpenSpec intent would (Phase M's `Ma`/`Mb`/`Mc` and Phase 7's `7a`–`7e`
are the examples: a SQL script, an agent definition, and a rollback script — or, in Phase 7, a nav
change, a customer-gated API retirement, a dead-code deletion, and an irreversible schema drop —
are different enough in kind that bundling them into one PR would hide a risky change inside a
routine one).

---

## Three invariants governing every phase

### 1. Characterization-first

Before any schema change lands, HE's current behavior — including its quirks — must be pinned by
tests. This is the parity contract for "no end-user-visible behavior change." **Phase 0 is now
complete** (`hazardous-events-phase0-audit-findings.md`); the list below is the confirmed,
corrected version of what this section originally described from the Herbrand model refresh and
code reading alone — differences from the original are called out explicitly, not silently fixed:

- **Cycle detection on parent-linking is an app-layer recursive query capped at depth 10 — not an
  exhaustive graph traversal, and not a database-level guarantee.** Confirmed, and stronger than
  originally stated: 0b built a 20-node causal chain and closed a cycle across its full length —
  **the update succeeds and the cycle is persisted**, not merely "an untested edge case." Directly
  informs open decision #7 below.
- **Delete's dependent-check is enforced three different ways, not two.** (a) Disaster events
  linked via `disasterEventTable.hazardousEventId` are pre-checked explicitly with a clear error —
  works correctly. (b) Other hazardous events listing this one as `parent` were intended to be
  caught reactively via a foreign-key violation (`23503`) on the relationship table, but 0a found
  the catch itself is dead code (`error?.code` is checked, but Drizzle nests the real code under
  `error.cause.code`) — in practice this path is **unchecked**, a raw uncaught error propagates
  instead of the intended message. (c) Disaster events linked via `event_causality` (the newer
  "linked triggering/triggered hazardous events" mechanism) are **never checked at all** — deleting
  a hazardous event referenced only this way succeeds silently and cascade-deletes the links with
  no warning (0a finding #8, reconfirmed from the DE-read side in 0f). Do not silently reconcile
  these during the refactor — decide explicitly, per item, whether to preserve or fix; note that
  (b) has no working intended behavior to "preserve" today, only a broken attempt at one.
- **The temporal-order check on parent-linking only fires when both events have a start date
  set** — an undated event never blocks the link. Confirmed exactly. One added nuance: dates at
  mixed granularity (e.g. a month-only date) normalize optimistically to the 1st of the period —
  worth naming if this rule's precision gets revisited.
- **HIP hierarchy consistency (hazard/cluster/type) is validated by a helper
  (`getRequiredAndSetToNullHipFields`) — corrected: this is not actually shared with
  disaster-record.** The original assumption was wrong; confirmed via callers that HE's helper is
  HE-only, and disaster-record has its own separate, internally-duplicated-twice implementation
  (see open decision #6's resolution below). HE's own helper is permissive on a fully-empty
  hierarchy in isolation (currently masked only by a DB-level `NOT NULL` constraint, not by the
  helper's own logic), and it **mutates its input object in place** as a side effect of computing
  its return value — moot going forward since the new schema eliminates the need for it in HE.
- **`validation_workflow.ts`'s HE-only question — resolved definitively, not just architecturally
  moot.** See the dedicated call-out immediately below.

**`validation_workflow.ts` is not HE-only in the live system, and hasn't been for a while.** The
dead file (`processValidationAssignmentWorkflow`, part of the orphaned, unreachable
`app/backend.server/models/event/` split — confirmed via import-resolution trace, 0a) genuinely
was hardcoded to `hazardousEventTable`. But its live replacement,
`handleApprovalWorkflowService` (`approvalWorkflowService.ts`), is **already generic and already
shared** — its own type is `EntityType = "hazardous_event" | "disaster_event" |
"disaster_records"`, and real call sites confirm it: `disaster-event+/edit.$id.tsx` and
`disaster-record+/edit.$id.tsx` already call it today, not just HE's edit routes. The same holds
for the second live path (0c found three parallel mechanisms exist today, not one — see the
findings doc) — `disaster-event+/$id.tsx` and `disaster-record+/$id.tsx` both call
`processApprovalStatusActionService`, the structural twin of what HE's own detail page calls. So
`app/domains/validation-workflow/` isn't introducing sharing where none existed — it's formalizing
sharing that already exists today, just spread across two independently-duplicated generic
services instead of one unified module.

### 2. Expand-only until cutover

The new implementation is exposed only via a new authenticated route reachable by direct URL
(no nav link) until sign-off — but CSV import/export and the existing `/api+/hazardous-event+/`
routes migrate onto the new implementation **in step with** that route, not deferred to final
cutover. That means old presentation code and the new implementation may both be writing the
same tables during the transition, and external CSV/API consumers will be touching the new
implementation before the UI fully cuts over.

Consequence: every schema change before sign-off must be additive/backward-compatible. Drops and
renames land only after the old implementation is retired. DELTA already has this pattern in its
own history — the disaster-event assessment normalization did "migrate to new tables" as one
commit series and "drop the old column" as a separate, later one. Follow that shape; don't invent
a new one.

### 3. DB constraints are defense-in-depth, not a substitute for domain-layer rules

A rule that's cheap to express in static SQL (`NOT NULL`, `FK`, `UNIQUE`, a simple `CHECK`) is
worth adding at the DB level as a safety net — but it never satisfies the rule on its own.
Per DDD/Clean Architecture practice, the authoritative home for a business invariant is always
the domain layer (an entity/aggregate validating itself); a rule enforced only in the database is,
in the DDD community's own words, "cheating" — the domain model doesn't actually know or enforce
its own rule. The DB constraint's job is narrower: catching bugs, bypassing callers, and race
conditions a domain-layer check alone can't close atomically — "belt and suspenders," not either/or.

Already applied repeatedly in Phase 2's schema intents: `2a`'s `UNIQUE(entity_id, entity_type)`,
`2c`'s `UNIQUE(country_accounts_id, name)`, `2d`'s `UNIQUE(hazardous_event_id, hazard_driver_id)`
plus FK indexes, `2e`'s `CHECK(cause_hazardous_event_id <> effect_hazardous_event_id)` — all
added as the DB-level half of a rule that still needs (or will need) its own domain-layer
expression in Phase 3+. When a later phase implements the domain entity that owns one of these
rules, do not treat the existing DB constraint as already having satisfied it — write the
domain-layer check too, with its own meaningful domain error, same as any other invariant.

---

## Non-goals

- No end-user-visible change to Hazardous Event behavior as a result of this refactor, until the
  deliberate, signed-off cutover replaces the old implementation.
- Unifying HE's new causality table with `eventCausalityTable` (used for Disaster-Event-side
  linking) — **decided: not in scope.** The ER diagram's new causality table (cause/effect pair
  with an explanation field) replaces `eventRelationshipTable` for HE's own causal chain only.
  `eventCausalityTable` for DE↔DE and DE↔HE linking is untouched by this refactor.
- Hazard-type-specific fields and hazard-type version management — explicitly deferred roughly
  3–4 months pending further business sessions. Not part of this roadmap at all; do not design
  toward it.
- Productionizing `feature/poc-react-aria-hazardous-event` — decided: the new presentation layer
  is built fresh. That branch is reference material only, not a base to build on.
- Re-modeling the Herbrand business-process decisions themselves — already refreshed and verified
  against current `dev` (see `processes/hazardous-events/` and the `disaster-events` additions
  committed 2026-08-21); this roadmap implements against that model, it doesn't revisit it.

---

## Legacy file disposition

This refactor reuses a number of existing `app/drizzle/schema/*` tables rather than
recreating them, and until now this document never stated what ultimately happens to each
one — the same missed-planning root cause that produced `2j` as a late addition (four
columns the original text never covered). Decided once, here, so it isn't silently missed
again table-by-table:

- **Stays in `app/drizzle/schema/` permanently — genuinely shared, not HE-exclusive:**
  `eventTable` (polymorphic parent both HE and Disaster Event reference), `countryAccountsTable`/
  `userTable` (platform-wide, every domain uses these), `disasterEventTable`/
  `disasterRecordsTable` (Disaster Event/Disaster Records' own domain, out of scope for this
  roadmap), `eventCausalityTable` (explicit Non-Goal above — DE↔DE/DE↔HE linking untouched),
  `hipHazardTable`/`hipClusterTable`/`hipTypeTable` (only the `hazardous_event` columns
  referencing these are dropped, in `7e` — not the tables themselves; nothing establishes HE as
  their only consumer).
- **Dropped entirely, not moved:** `hazardousEventDivisionTable`/`hazardousEventGeomTable`
  (replaced by `2f`'s `hazardous_event_spatial_observation`); `eventRelationshipTable` (replaced
  by `2e`'s new causality table, pending `7e`'s own "no other consumer" check before the drop).
- **Relocated to `app/domains/hazardous-events/infrastructure/` — HE-exclusive, survives the
  refactor:** `hazardousEventTable` itself. Every other column/table on it either gets dropped or
  was never HE-exclusive; this one table is both HE's own aggregate root and something that
  outlives cutover, so per ADR-009 it belongs in the domain's own infrastructure folder, not the
  shared legacy location. The physical move is scoped into `7e` (bundled with that step's own
  column-drop edit to this same file, after `7d` has removed the only consumers that would
  otherwise need a second, throwaway import-path update) rather than done earlier in Phase 2 —
  moving it while the table still carries columns due to be dropped a few phases later would mean
  editing this file's location twice.

---

## Phase 0 — Current-Behavior Audit + Characterization Tests ✅ (complete 2026-08-31)

**Complete.** All seven sub-tracks (0a–0g) landed on `feature/ca-he-behavior-audit`, now merged
into this branch (`feature/ca-hazardous-events-scaffold`). Full findings, confirmed bugs, quirks,
and open-decision inputs live in the companion doc:
`hazardous-events-phase0-audit-findings.md` — this section is kept as the historical scope
record, with a **Found:** line added under each sub-track below pulling forward only what changes
Phase 2 onward's plan. 74 characterization tests across 7 files, all green.

Structured as seven sub-tracks — six were read-only investigation over disjoint files, one (0g)
synthesized their findings and depended on the other six. All were **non-OpenSpec**: investigation
and test-writing against existing, unchanged behavior, not a new capability proposal.

**Decided (2026-08-21): solo execution, single branch.** Phase 0 is the quality gate the entire
refactor leans on — getting current behavior wrong here propagates into every later phase. Rather
than parallelizing 0a–0f across people (technically possible — they touch disjoint files), all six
were done by one person for tighter validation, on a single branch
(`feature/ca-he-behavior-audit`), with **one commit per completed track** rather than one PR per
track — each track's commit was reviewed with the same care as if it were its own PR. That branch
is now merged into this one. Parallelizing across the team starts at Phase 2 execution onward, now
that this foundation is solid.

**Gate this phase fed:** Phase 2 _execution_ (writing the actual schema/migrations) does not start
until every sub-track's characterization tests are green on `dev` (Invariant 1) — satisfied: 74
tests, all green, `tsc --noEmit` clean on this merged branch. Phase 2 _planning_ (this document)
didn't wait on it, and hadn't.

### 0a — Core CRUD

**Commit scope (on `feature/ca-he-behavior-audit`):** core CRUD
**Files:** `hazardous_event_create_update.ts`, `hazardous_event_get.ts`, `hazardous_event_delete.ts`
**Scope:** catalogue compose (create/update) and delete behavior — field validation, the two
dependent-guard styles on delete (explicit pre-check vs. reactive FK-violation catch), tenant
scoping. Write PGlite characterization tests pinning each path, including both delete-guard styles
as distinct, separately-asserted scenarios (Invariant 1 says don't silently reconcile them).
**Found:** the live code is `app/backend.server/models/event.ts`, not the orphaned split-file
directory every route actually imports past (confirmed via import-resolution trace, not assumed —
this correction propagated to 0a–0c retroactively). Three real bugs (dead reactive FK-catch;
`""`-instead-of-`null` crashes with a raw Postgres UUID error; delete leaves `event_causality`
links completely unchecked) plus 5 confirmed quirks, incl. wholesale (not merge) parent-link
replacement on update. 31 tests, all green.

### 0b — Causal chain

**Commit scope:** causal chain
**Files:** `cycles.ts`, `temporal.ts`, the parent-link path in `hazardous_event_create_update.ts`
**Scope:** catalogue `checkForCycle`'s exact depth-10-cap behavior, the temporal-order check's
both-dates-required condition, and tenant-isolation on linking. Write PGlite characterization
tests for: a cycle at exactly the cap boundary, one link with only one date set (must not block),
cross-tenant link attempt.
**Found:** the depth-10 cap is a real, empirically-reproduced data-integrity gap, not just a
theoretical incompleteness — a 20-node chain closing a cycle across its own full length succeeds
and gets persisted into `event_relationship`. Multi-hop detection under the cap, equal-date
boundary handling, and mixed-granularity date normalization all confirmed working as designed.
9 tests, all green.

### 0c — Approval / validation workflow

**Commit scope:** approval/validation workflow
**Files:** `hazardous_event_approval.ts`, `validation_workflow.ts`
**Scope:** catalogue every status transition and who can trigger it. Resolve the "is this
HE-only, with no DE/DR equivalent" question definitively (architecturally moot per the confirmed
target design, but Phase 0 still needs the exact current behavior for the parity tests). Write
PGlite characterization tests for each transition.
**Found:** three parallel mechanisms exist today for validation workflow, not one — see the
`validation_workflow.ts` resolution above. Also found: publishing silently overwrites the original
validator's attribution (`validatedByUserId`/`validatedAt` get replaced with the publisher's own)
— flagged for a PM decision (open decision #9 below), not fixed as part of this refactor. 6 tests,
all green.

### 0d — Attachments, HIP picker, spatial/division data

**Commit scope:** attachments/HIP/spatial
**Files:** `attachments.ts`, `hip_hazard_picker.ts`, `hazardousEventDivisionRepository.ts`,
`hazardousEventGeomTable` read/write paths
**Scope:** catalogue today's single-snapshot geom/division behavior precisely enough to answer
open decision #8 later (how it maps onto the new time-series `hazardous_event_spatial_observation`
model). Write PGlite characterization tests for attachment CRUD, HIP picker filtering, and
division/geom read/write.
**Found:** linking a "Geographic level" division via `spatialFootprint` has no tenant check at all
— same bug family as 0f's `event_causality` finding below, this time inside HE's own module (see
action item 5). A "Geographic level" item is never snapshotted, only referenced live against
`division_table` — directly answers open decision #8 (today's behavior is reference, not
snapshot). `hazardousEventCreate` always performs real, unconditional filesystem writes on save
with no injectable base path, even with zero attachments. 13 tests, all green.

### 0e — Presentation + CSV/API

**Commit scope:** presentation/CSV/API
**Files:** `hazardeventform.tsx`, `hazardeventlist.tsx`, the four API routes
(`add.ts`/`update.ts`/`upsert.ts`/`_index.tsx` under `api+/hazardous-event+/`), CSV import/export
wiring
**Scope:** catalogue the full request lifecycle for each route. Write Playwright E2E
characterization tests (per the P1-8 lesson from the Notices roadmap — request-lifecycle behavior
is only reliably verified end-to-end): compose, delete (both guard styles), link-parent
(cycle/temporal/tenant), approval transitions, CSV import/export round-trip, each existing API
route.
**Found:** the most severe finding of Phase 0 — CSV import's tenant scoping is entirely broken by
a function-signature mismatch that silently drops the session-derived tenant, letting a CSV row's
own `countryAccountsId` column create or overwrite records in any tenant (action item 1). By
contrast, the three JSON API write routes (`add`/`update`/`upsert`) are correctly tenant-safe.
Also found, cross-cutting: `apiAuth`'s not-found guard is dead code (a JS truthiness gotcha on a
Drizzle `.select()` result), affecting every API-key-gated route across every domain, not just HE
(action item 2). The real-Postgres E2E tier proved too unstable in this environment to finish this
track's full scope — remaining presentation-layer characterization (delete-guard variants,
parent-linking via the UI, approval-transition variants) is **deferred, tracked, no fixed
deadline** (action item 3); what's covered here was validated at the PGlite layer instead.

### 0f — Cross-boundary with Disaster Events

**Commit scope:** cross-boundary with Disaster Events
**Files:** `hazardousEventRepository.ts` (incl. `getLinkableOptionsData` and
`getDivisionNamesByHazardousEventIds`), the exact read path Disaster-Event's delete-dependent-check
uses (`disaster.event.linked.to.hazardous.event`), the `eventRelationshipTable` /
`eventCausalityTable` boundary
**Scope:** this is the track that most directly protects Disaster Events from breaking during the
HE refactor — catalogue every place DE-side code reads from HE's tables so Phase 2/5 know exactly
what must keep serving correct data through the transition. Write PGlite characterization tests
asserting DE's delete-check and linking picker still see correct data.
**Found:** `event_causality` HE↔DE linking (the "linked triggering/triggered hazardous events"
picker) has no tenant check at all — unlike the singular `disasterEventTable.hazardousEventId`
field, which the same file (`event.ts`) explicitly guards with a dedicated
`hazardous_event.cannot_reference_other_tenant` error (action item 4). By contrast, the picker's
own search/list query (`getLinkableOptionsData`) and its `blockedHazardousIds` exclusion are both
correctly tenant-scoped. Also found a silent 200-record truncation with no search term and no
pagination — events beyond the cap are simply invisible with no indication. 6 tests, all green.

### 0g — Synthesis (depends on 0a–0f)

**Commit scope:** synthesis / audit note
**Scope:** produce the audit note — confirm or correct every quirk listed under Invariant 1,
resolve the `validation_workflow.ts` HE-only question with a definitive answer, and flag anything
0a–0f found that isn't already captured in this roadmap's open decisions list.
**Found:** this reconciliation pass — Invariant 1 above and the `validation_workflow.ts`
resolution are 0g's direct output, folded in above rather than kept as a separate note. Open
decisions #6–8 below are strengthened with concrete findings; #9 is new.

**Test tier (all sub-tracks):** PGlite integration for model/repository-level behavior; Playwright
E2E for anything request-lifecycle-shaped (0e is E2E-heavy, 0a–0d and 0f are primarily PGlite).

**Phase 0 sub-dependency graph:**

```
0a (core CRUD)         ─┐
0b (causal chain)       │
0c (workflow)           ├──► 0g (synthesis) ──► Phase 2 execution can begin
0d (attachments/spatial)│
0e (presentation/API)   │
0f (cross-boundary)    ─┘
```

0a–0f were file-disjoint and technically parallelizable, but done solo and sequentially by design
(see the decision above) — each landed as its own commit on `feature/ca-he-behavior-audit`, now
merged into this branch.

---

## Phase 1 — CA Directory Scaffolding ✅ (this branch)

**Branch:** `feature/ca-hazardous-events-scaffold` (this branch)

```
app/domains/hazardous-events/
  domain/
  application/
    use-cases/
    ports/
    dto/
  infrastructure/
  presentation/

app/domains/validation-workflow/
  domain/
  application/
    use-cases/
    ports/
    dto/
  infrastructure/
  presentation/
```

Both created with `.gitkeep` files — two sibling domain modules, not one nested inside the other
(see the Pass 2 note above on why validation workflow is its own bounded context). No NestJS
install needed — `@nestjs/core`, `reflect-metadata`, and the shared `CoreModule.server.ts` /
`DomainError` / `ILogger` / i18n-resolver infrastructure are already merged to `dev` from the
Notices pilot and reusable as-is.

Independent of Phase 0 — can proceed in parallel.

---

## Phase 2 — Schema ✅ (target model reviewed 2026-08-21; Pass 3 breakdown complete 2026-09-01)

Source: `draw.io` ER diagram, "Hazardous Event ER Diagram (Manage actual hazardous event not
forecasted)" — versioned source and exported snapshot at
[`_docs/database/hazardous-events/hazardous-events-er-diagram.drawio`](../../database/hazardous-events/hazardous-events-er-diagram.drawio)
/ [`.png`](../../database/hazardous-events/hazardous-events-er-diagram.png) (relocated 2026-10-08
from a gitignored `tmp/` working copy — the editable source is now committed, not just a
rendered snapshot). Two
sections of that diagram — "Monitoring and measurement" and "Forecast, monitoring and warning" —
are explicitly marked not-yet-modeled by its author and are out of scope here; the
spatial-observation redesign below (Section D) looks like it's laying the groundwork for them,
without committing to them.

**A. HIP hierarchy, restructured and versioned** — `specific_hazard → hazard_cluster →
hazard_type → hips_version` (new). `hazardous_event` now needs only `specific_hazard_id`;
cluster/type are derived through the chain instead of three independent FK columns
(`hipHazardId`/`hipClusterId`/`hipTypeId`) like today. **Likely consequence, to confirm during
Phase 3 domain-entity design:** today's app-layer "HIP hierarchy consistency" precondition may
become structurally impossible to violate (nothing independently settable to go inconsistent) —
if so, that's a precondition that disappears rather than one that needs porting; verify against
Phase 0's characterization tests before assuming.

**B. Source catalog** — new `source_catalog` (tenant-scoped) replaces today's free-text
`data_source` column with a proper reference table.

**C. Hazard drivers** — new `hazard_driver` (tenant-scoped) and a join table linking it to
`hazardous_event`. No equivalent exists in today's schema; this is new business capability, not
a restructuring of something existing.

**D. Causality** — a new cause/effect table (with an explanation field) replaces
`eventRelationshipTable` for HE's own causal chain. **Decided:** does not absorb
`eventCausalityTable` (DE-side linking) — that mechanism is untouched. The diagram doesn't show a
DB-level cycle-prevention constraint (unlike `eventCausalityTable`'s CHECK constraints) — confirm
during Phase 3 whether cycle detection stays app-layer (matching today's depth-10-capped
behavior, per the characterization tests) or gets a DB-level guarantee added.

**E. Spatial data, restructured to time-series** — today, `hazardousEventGeomTable` and
`hazardousEventDivisionTable` attach directly to the event (one snapshot). The new model inserts
a `hazardous_event_spatial_observation` entity in between, each with its own `observation_time`,
divisions, and geometry — meaning one event can carry multiple dated observations. This is a real
capability upgrade; confirm during Phase 3 how CSV import/export and the existing API (which
today assume a single geom/division set) map onto "the current/latest observation" vs. requiring
API consumers to specify one.

**F. Attachments** — new dedicated `hazardous_event_attachment` table (id, hazardous_event_id,
title, file_key, file_name, file_type, file_size, timestamps), replacing today's `jsonb` column —
matches Disaster Event's newer attachment-table pattern.

**G. Validation workflow — shared, not HE-owned** — `workflow_instance` (entity_id + entity_type
`'HE'|'DE'|'DR'`, status `DRAFT|SUBMITTED|REVISION_REQUESTED|APPROVED|REJECTED|PUBLISHED`),
`workflow_history`, `workflow_notification`. Lives in `app/domains/validation-workflow/`, not
under Hazardous Events (see Pass 2 note above). Built generically now per your decision, even
though only HE consumes it initially.

**H. Hazard-type field definitions (two subsystems)** — a global one
(`hazard_type_field_definition`, keyed by `hazard_type`) and a tenant-custom one
(`hazard_type_custom_field_definition`, same shape + `country_accounts_id`), each feeding its
own, distinctly-named value table — `hazardous_event_field_value` (global) and
`hazardous_event_custom_field_value` (tenant-custom); the diagram draws both under the same
"hazardous_event_field_value" label but with different FK targets, confirmed with the user to
be two genuinely different tables, not one shared table. Both field-definition tables also
reference two shared reference tables, `field_data_type` and `field_unit` — drawn twice in the
diagram (once per section) but confirmed as one shared table each, same redrawn-for-grouping
pattern as `hazard_type`/`country_accounts` elsewhere in the same diagram. Keyed by
`hazard_type`, not `specific_hazard` — confirmed settled despite the diagram's own note
flagging a HIPs-2025-document tension; do not re-open in Phase 3. This is the
hazard-type-specific-fields capability originally flagged as 3–4 months out — it's being
brought forward because it's already in the target schema, not because the deferred
business-session work is being skipped.

**Naming cleanup — done (2026-08-21):** the four inconsistencies flagged in the initial review
were fixed at the source. Confirmed in the updated `.drawio`: `hazardous_event_causality` /
`causality_explanation` (was `casuality`), `hazardous_event_hazard_driver` (was
`hazard_event_hazard_driver`), the driver join table's `hazard_driver_id` FK (was `hazard_driver`),
and `country_accounts_id` consistent everywhere including `division` (was `country_account_id`).

**Invariant reminder:** every change here must be additive/backward-compatible until sign-off
(Invariant 2) — old and new HE, plus migrated CSV/API, write the same tables during the
transition. Every table below is genuinely new — none of the intents drop or rename an existing
column; that step is Phase 7's, not this phase's.

**Post-implementation correction (2026-09-02):** `2a`'s field lists (and, by the same root
cause, `2c`/`2e`/`2f`/`2h` below, plus a wholly new `2j`) were originally transcribed from a
paraphrased summary of the ER diagram rather than the diagram's own field-by-field text —
caught in review after `2a` was already implemented, corrected there with the user's explicit
sign-off (see `openspec/changes/ca-workflow-schema/design.md` Decisions 10/11), and corrected
here in the roadmap text for the intents that had no implementation yet to fix. Verified this
time against the exact source (`_docs/database/hazardous-events/hazardous-events-er-diagram.drawio`'s
raw XML, not the compressed `.png` render, which itself produced one misreading during this
same review). Lesson for every future intent in this document: verify field-level schema details
directly against the diagram source at proposal time, not from this document's own prose.

Two tracks, same split as Phase 3–5 — Section G belongs to `validation-workflow`, everything else
to `hazardous-events`. `2i`/`2j` are last in Track B specifically because they modify the
existing `hazardous_event` table — `2i` needs `2b`'s new `specific_hazard` table to exist first
(the only real cross-intent ordering dependency among these), `2j` needs nothing new but must
still be sequenced relative to `2i` since both touch the same file/table. The rest are
independent new tables, sequenceable in any order.

### Track A — `validation-workflow`

### 🔷 2a — Workflow Tables

**Branch:** `feature/ca-workflow-schema`

**Intent for `/opsx:propose`:**

```
Add workflow_instance (entity_id UUID, entity_type enum 'HE'|'DE'|'DR', status enum
DRAFT|SUBMITTED|REVISION_REQUESTED|APPROVED|REJECTED|PUBLISHED, validated_by_user_id,
validated_at, published_by_user_id, published_at, timestamps), workflow_history
(instance_id FK, from_status, to_status, acting_user_id, timestamp), and
workflow_notification (instance_id FK, recipient_user_id, sent_at, channel) Drizzle
schemas in app/domains/validation-workflow/infrastructure/ — no countryAccountsId
column on workflow_instance by design (3a/5a already assume this; tenant validation
happens in the caller's own aggregate repository before reaching this table) — then
generate migration with yarn dbsync.
```

**Files touched:**

- `app/domains/validation-workflow/infrastructure/workflowInstanceTable.ts` (new)
- `app/domains/validation-workflow/infrastructure/workflowHistoryTable.ts` (new)
- `app/domains/validation-workflow/infrastructure/workflowNotificationTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_workflow_tables.sql` (generated)
- `app/drizzle/migrations/meta/_journal.json` (updated by drizzle-kit)

**Test tier:** PGlite — migration applies cleanly; tables have correct columns and
constraints; the `entity_type` enum accepts exactly `'HE'|'DE'|'DR'`, nothing else.

---

### Track B — `hazardous-events`

### 🔷 2b — HIP Hierarchy Tables (Section A)

**Branch:** `feature/ca-he-hip-hierarchy-schema`

**Intent for `/opsx:propose`:**

```
Add specific_hazard, hazard_cluster, hazard_type, and hips_version Drizzle schemas
— specific_hazard → hazard_cluster → hazard_type → hips_version, replacing today's
flatter hip_hazard/hip_cluster/hip_type shape. New tables only in this intent — no
change yet to hazardous_event itself (that's 2i, additive, after this one). Generate
migration with yarn dbsync.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/specificHazardTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/hazardClusterTable.ts` (new —
  restructured, not the same table as today's `hipClusterTable`)
- `app/domains/hazardous-events/infrastructure/hazardTypeTable.ts` (new —
  restructured, not today's `hipTypeTable`)
- `app/domains/hazardous-events/infrastructure/hipsVersionTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_hip_hierarchy_tables.sql` (generated)

**Test tier:** PGlite — migration applies cleanly; the `specific_hazard →
hazard_cluster → hazard_type` chain's FK constraints are enforced (an orphaned
`specific_hazard` with no valid `hazard_cluster` is rejected at the DB level).

**Schema location (post-implementation correction, 2026-09-04):** lives in HE's own
`infrastructure/`, not the shared `app/drizzle/schema/` — per ADR-009 (infra nests inside
the owning bounded context) and confirmed HE-exclusive-vs-shared consumer check below.
**Shared with DE/DR** (both consume today's `hip_hazard`/`hip_cluster`/`hip_type`) — flagged
for extraction to shared infra once Disaster Events gets its own CA migration; kept in HE's
`infrastructure/` for now since no second CA domain exists yet. See
`ca-he-hip-hierarchy-schema`'s `design.md` Decision 7.

---

### 🔷 2c — Source Catalog Table (Section B)

**Branch:** `feature/ca-he-source-catalog-schema`

**Intent for `/opsx:propose`:**

```
Add source_catalog Drizzle schema (id, countryAccountsId, name, timestamps) — a
tenant-scoped reference table replacing today's free-text data_source column
(column itself stays on hazardous_event until Phase 7; this intent only adds the
new table). Generate migration with yarn dbsync. Note: the ER diagram's
source_catalog box shows no timestamp columns — createdAt/updatedAt here are a
deliberate addition (standard audit columns), not a diagram-fidelity gap;
confirm at proposal time rather than silently keep or drop them.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/sourceCatalogTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_source_catalog_table.sql` (generated)

**Test tier:** PGlite — migration applies cleanly; tenant-scoping columns present.

**Schema location:** HE's own `infrastructure/`, not `app/drizzle/schema/` — same
reasoning as `2b` (see its note above). **Shared with DE/DR** (`data_source` exists on
`hazardousEventTable`, `disasterEventTable`, AND `disasterRecordsTable`) — flagged for
extraction to shared infra once Disaster Events gets its own CA migration.

---

### 🔷 2d — Hazard Driver Tables (Section C)

**Branch:** `feature/ca-he-hazard-driver-schema`

**Intent for `/opsx:propose`:**

```
Add hazard_driver (tenant-scoped reference table) and
hazardous_event_hazard_driver (join table, hazard_driver_id FK — corrected naming
per the 2026-08-21 review, not the earlier "hazard_driver" column typo) Drizzle
schemas. New business capability, no existing table to reconcile against. Generate
migration with yarn dbsync.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/hazardDriverTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/hazardousEventHazardDriverTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_hazard_driver_tables.sql` (generated)

**Test tier:** PGlite — migration applies cleanly; join table's FK to both
`hazardous_event` and `hazard_driver` enforced.

**Schema location:** HE's own `infrastructure/` (see `2b`'s note). **HE-exclusive** — no
"driver" concept exists anywhere else in the schema; not flagged for later extraction.

---

### 🔷 2e — Causality Table (Section D)

**Branch:** `feature/ca-he-causality-schema`

**Intent for `/opsx:propose`:**

```
Add hazardous_event_causality Drizzle schema (cause_hazardous_event_id,
effect_hazardous_event_id — corrected field names, verified against the ER
diagram's own field list, not the shorter cause_event_id/effect_event_id this
document originally had — causality_explanation, timestamps) — replaces
eventRelationshipTable for HE's own causal chain only (old table stays untouched,
no absorption of eventCausalityTable per this document's own Non-Goals). Both FKs
notNull with onDelete cascade, each indexed, matching eventCausalityTable's
pattern (the closer causality-specific precedent) rather than eventRelationshipTable's
older no-cascade/no-index shape. No general DB-level cycle-prevention constraint
(resolved open decision #7 — full n-length cycle detection stays app-layer, in 3c)
— but a CHECK(cause_hazardous_event_id <> effect_hazardous_event_id) is added for
the trivial 1-length case (an event causing itself), as the DB-level half of
Invariant 3; 3c still must implement the same rule as a domain-layer invariant,
not rely on this constraint alone. Generate migration with yarn dbsync.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/hazardousEventCausalityTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_hazardous_event_causality_table.sql`
  (generated)

**Test tier:** PGlite — migration applies cleanly; no CHECK constraint blocks a
cycle at the DB level (confirms the app-layer-only decision is actually reflected
in the schema, not accidentally more restrictive).

**Schema location:** HE's own `infrastructure/` (see `2b`'s note). **HE-exclusive** —
DE's own `eventCausalityTable` stays separate, no absorption (per this document's own
Non-Goals); not flagged for later extraction.

---

### 🔷 2f — Spatial Observation Table (Section E)

**Branch:** `feature/ca-he-spatial-observation-schema`

**Intent for `/opsx:propose`:**

```
Add hazardous_event_spatial_observation Drizzle schema (id, hazardous_event_id FK,
observation_time TIMESTAMPTZ, note text, timestamps — corrected against the ER
diagram: note the geometry itself is NOT a column here) plus TWO child tables:
hazardous_event_spatial_observation_division (the division join table — its own
UQ is on (hazardous_event_spatial_observation_id, division_id); the diagram's UQ
note literally says "admin_area_id" but the table's actual column is
division_id — a stale label in the diagram, confirmed to ignore) and
hazardous_event_geom (id, hazardous_event_spatial_observation_id FK, geom
geometry(Geometry,4326), title — the diagram models geometry as its OWN child
table, not a column on the observation row; this table was missing from this
document's original 2f text entirely). Inserted between hazardous_event and
today's geom/division tables, enabling multiple dated observations per event
(today's hazardousEventGeomTable/hazardousEventDivisionTable stay untouched,
superseded not replaced in this intent). Generate migration with yarn dbsync.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/hazardousEventSpatialObservationDivisionTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/hazardousEventGeomNewTable.ts` (new — name TBD at proposal
  time; must not collide with the existing, untouched `hazardousEventGeomTable.ts`
  from today's schema)
- `app/drizzle/migrations/<timestamp>_add_spatial_observation_tables.sql`
  (generated)

**Schema location:** HE's own `infrastructure/` (see `2b`'s note). **HE-exclusive** —
matches the existing per-domain pattern (DE, DR, losses, damages, disruption each already
have their own separate geom/division table pair); not flagged for later extraction.

**Test tier:** PGlite — migration applies cleanly; `observation_time` is
`TIMESTAMPTZ` per ADR-002; multiple observation rows for the same
`hazardous_event_id` are permitted (no unique constraint blocking the time-series
model), a unique constraint on `(hazardous_event_id, observation_time)` prevents
the exact-duplicate-timestamp case at the DB level too (defense in depth alongside
3d/5e's application-layer conflict check); the new geom table's FK to its parent
observation is enforced.

---

### 🔷 2g — Attachment Table (Section F)

**Branch:** `feature/ca-he-attachment-schema`

**Intent for `/opsx:propose`:**

```
Add hazardous_event_attachment Drizzle schema (id, hazardous_event_id FK, title,
file_key, file_name, file_type, file_size, timestamps) — matches Disaster Event's
newer attachment-table pattern, replacing today's jsonb attachments column (column
itself stays until Phase 7). Generate migration with yarn dbsync.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/hazardousEventAttachmentTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_hazardous_event_attachment_table.sql`
  (generated)

**Test tier:** PGlite — migration applies cleanly; matches Disaster Event's
existing attachment table shape (columns compared directly, not just "looks
similar").

**Schema location:** HE's own `infrastructure/` (see `2b`'s note). **HE-exclusive** —
DE already has its own separate attachment tables (4 of them); not flagged for later
extraction.

---

### 🔷 2h — Hazard-Type Field Definition Tables (Section H)

**Branch:** `feature/ca-he-hazard-type-fields-schema`

**Intent for `/opsx:propose`:**

```
Add hazard_type_field_definition (global, keyed by hazard_type),
hazard_type_custom_field_definition (tenant-custom, same shape +
country_accounts_id) — both keyed by hazard_type, not specific_hazard (settled,
per this document's own Non-Goals — do not re-open) — plus TWO shared reference
tables the original version of this document's text omitted entirely:
field_data_type and field_unit, each referenced by BOTH field-definition tables'
data_type/unit columns. The diagram draws field_data_type/field_unit twice (once
per section) with identical shape — confirmed with the user this means one
shared table each, redrawn for visual grouping, not two physical tables (same
pattern as hazard_type/country_accounts, which are obviously the same table
redrawn elsewhere in the same diagram). Finally, TWO distinctly-named value
tables, not one shared "hazardous_event_field_value" as originally written here:
hazardous_event_field_value (FK to hazard_type_field_definition_id) and
hazardous_event_custom_field_value (FK to hazard_type_custom_field_definition_id)
— confirmed with the user these are genuinely different tables, since the
diagram's two drawings of "hazardous_event_field_value" have different FK
targets and different UQ constraints, unlike field_data_type/field_unit's
identical redraws. Generate migration with yarn dbsync.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/hazardTypeFieldDefinitionTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/hazardTypeCustomFieldDefinitionTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/fieldDataTypeTable.ts` (new — shared by
  both field-definition tables)
- `app/domains/hazardous-events/infrastructure/fieldUnitTable.ts` (new — shared by both
  field-definition tables)
- `app/domains/hazardous-events/infrastructure/hazardousEventFieldValueTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/hazardousEventCustomFieldValueTable.ts` (new)
- `app/drizzle/migrations/<timestamp>_add_hazard_type_field_tables.sql` (generated)

**Schema location:** HE's own `infrastructure/` (see `2b`'s note) for all six tables.
**Split ownership** — `hazard_type_field_definition`/`hazard_type_custom_field_definition`/
`field_data_type`/`field_unit` are keyed by `hazard_type`, the same shared taxonomy tier as
`2b`: flagged for extraction to shared infra once Disaster Events gets its own CA
migration. `hazardous_event_field_value`/`hazardous_event_custom_field_value` are
HE-exclusive (no existing custom-field concept anywhere else in the schema) — not flagged
for extraction.

**Test tier:** PGlite — migration applies cleanly; a field value keyed to a
`hazard_type` with no matching `hazard_type_field_definition` is rejected at the DB
level; the tenant-custom equivalent is rejected the same way against
`hazard_type_custom_field_definition`; both field-definition tables' `data_type`/
`unit` FKs correctly resolve to the same shared `field_data_type`/`field_unit`
rows, not duplicated per-table data.

---

### 🔷 2i — Additive `specific_hazard_id` Column on `hazardous_event`

**Branch:** `feature/ca-he-specific-hazard-id-column`

**Depends on:** 2b (`specific_hazard` table must exist first)

**Intent for `/opsx:propose`:**

```
Add a nullable specific_hazard_id FK column to the existing hazardous_event table
— additive only, per Invariant 2; today's hipHazardId/hipClusterId/hipTypeId
columns are untouched and stay populated until Phase 7's cleanup. Nullable (not
NOT NULL) specifically because existing rows have no value yet until Phase M backfills
one — a NOT NULL constraint here would break on migration day, before Phase M has
run. Generate migration with yarn dbsync.
```

**Files touched:**

- `app/drizzle/schema/hazardousEventTable.ts` (modified — add column)
- `app/drizzle/migrations/<timestamp>_add_specific_hazard_id_to_hazardous_event.sql`
  (generated)

**Test tier:** PGlite — migration applies cleanly against a table with existing
rows (simulates real production data — the column arrives `NULL` on old rows, not
a migration failure); a new row can set it once `2b`'s tables are populated.

---

### 🔷 2j — Additive `specific_hazard_local_name`/`specific_hazard_national_name`/`national_specification`/`status` Columns on `hazardous_event`

**Branch:** `feature/ca-he-additional-hazardous-event-columns`

**New intent, added during a post-implementation gap-analysis pass** — the ER diagram's
`hazardous_event` box has four columns no original Phase 2 intent (including `2i`) ever
covered: three new nullable text columns and a new `status` field distinct from the workflow
approval status `workflow_instance` now owns. Missed because the original roadmap text was
written from a paraphrased summary rather than the diagram's own field list — see `2a`'s
`design.md` Decision 10 for the same root cause affecting the `validation-workflow` tables.

**Depends on:** nothing new — modifies the existing `hazardous_event` table directly, same as
`2i`, and can run independently of it (no ordering requirement between `2i` and `2j`).

**Intent for `/opsx:propose`:**

```
Add four nullable columns to the existing hazardous_event table — additive only,
per Invariant 2: specificHazardLocalName (text), specificHazardNationalName
(text), nationalSpecification (text), and status (text, enum — diagram shows two
values, 'Ongoing'/'Passed'; confirm at proposal time whether more are needed, and
whether this needs a CHECK constraint matching Decision 6's pattern from 2a).
This status is a hazard-lifecycle flag (is the event still ongoing or has it
concluded) — NOT the workflow approval status, which workflow_instance (2a) now
owns exclusively; naming the column carefully to avoid confusion with
hazardousEventTable's existing approvalStatus column (untouched, stays until
Phase 7) is worth explicit attention in the actual proposal. Generate migration
with yarn dbsync.
```

**Files touched:**

- `app/drizzle/schema/hazardousEventTable.ts` (modified — add four columns; same
  file `2i` also touches, so these two intents' migrations must be sequenced
  relative to each other even though neither depends on the other's column)
- `app/drizzle/migrations/<timestamp>_add_hazardous_event_lifecycle_columns.sql`
  (generated)

**Test tier:** PGlite — migration applies cleanly against a table with existing rows (all
four columns arrive `NULL`, not a migration failure, matching `2i`'s same discipline); if
`status` gets a CHECK constraint, an invalid value is rejected at the DB level.

---

### 🏁 Phase 2 Gate

`yarn tsc` clean, all migrations apply cleanly against a PGlite snapshot seeded with
representative existing HE data (not an empty DB — confirms the additive-only promise holds
against real-shaped data, not just a fresh schema). Both `Phase 3` (domain layer) and `Phase M`
(`Ma`, data migration scripts) can start once this gate passes — neither needs the other to be
done first, only this phase.

---

---

## Phase M — Data Migration: Backfill, Validation, Rollback ✅ (Pass 3 breakdown complete, 2026-09-01 — execution not started)

**Named "M"** — deliberately not squeezed into the numeric sequence. Starts once Phase
2's schema exists; runs in **parallel** with Phase 3–6 (it only needs the target schema and the
existing production data, not the new domain/use-case/presentation layers being built alongside
it); must be **fully validated and signed off before Phase 7 begins** — cutover assumes the data
is already correct, not that migration happens as part of cutover itself. Genuinely new scope this
document hadn't addressed until now, not something quietly folded into Phase 2 or Phase 7 after
the fact.

**Earlier checkpoint, not just the Phase 7 gate:** `6f`'s `GET /:id` endpoint
(`GetHazardousEventByIdUseCase`) needs `Ma`'s `workflow_instance` backfill done specifically —
sooner than the general Phase 7 sign-off (`DEF-031`). Confirm this backfill's status before `6f`
ships, not only before cutover.

### ⬜ Ma — Transformation Scripts

**Branch:** `feature/ca-he-migration-scripts` (non-OpenSpec — operational tooling, not a new
application capability)

**Scope:**

```
Idempotent, re-runnable (upsert semantics — safe to dry-run repeatedly while being
refined) backfill scripts, one per mapping: old hipHazardId/hipClusterId/hipTypeId →
new specific_hazard_id; the current geom/division snapshot (hazardousEventGeomTable/
hazardousEventDivisionTable) → one initial hazardous_event_spatial_observation row
per event, observationTime = the event's last-updated timestamp (no real history
exists to backfill, only a current snapshot); jsonb attachments → one
hazardous_event_attachment row per array element; HE's own eventRelationshipTable
rows → the new causality table; current approvalStatus (+ validated/published
attribution) → one initial WorkflowInstance row per event.
```

**Files touched:**

- `scripts/dts_database/migrate_hazardous_events_to_ca_schema.sql` (new — or split
  per mapping if any single script grows unwieldy; exact split is an implementation
  call for whoever writes it)

**Test tier:** PGlite integration — each transformation tested against fixture data
covering edge cases already known from Phase 0 (a HIP-less event blocked by
`NOT NULL` — 0a; the vestigial legacy `spatial_footprint` jsonb column found during
the `dev` sync, confirmed unrelated and untouched by this migration).

---

### ⬜ Mb — Migration Validator Agent

**Branch:** `feature/ca-migration-validator-agent` (non-OpenSpec — a Claude Code agent
definition, not application code)

**Scope:**

```
Add migration-validator.agent.md in BOTH .claude/agents/ and .github/agents/ —
byte-identical mirrors, matching this project's existing convention (confirmed:
bug-triage.agent.md is identical in both directories today). Frontmatter
name/description + trigger phrases, then a structured-analysis-only role — no
fixes, no code changes. Runs after Ma's scripts execute, before any human sign-off:
row-count parity between old and new tables (accounting for expected fan-out, e.g.
one event → N attachment rows); referential integrity on every new FK; a
field-by-field diff between each migrated record and its old-schema source, run
against the FULL dataset, not a sample. Produces a structured discrepancy report
(counts, affected record ids, a severity per discrepancy type) as its output — the
same audit-then-report shape as the existing bug-triage agent, not a pass/fail gate
it enforces unilaterally. A human still makes the actual sign-off call (the Phase M
gate below), informed by this report rather than reviewing the full dataset by
hand.
```

**Files touched:**

- `.claude/agents/migration-validator.agent.md` (new)
- `.github/agents/migration-validator.agent.md` (new — exact mirror of the above,
  not a divergent copy; keep both in sync on any future edit, same as this
  project's existing agents)

**Test tier:** Manual verification — run the agent against a deliberately-corrupted
migration (e.g. one manually-broken FK, one manually-mismatched field) and confirm
it surfaces both; run against a clean migration and confirm a zero-discrepancy
report; diff the two agent files to confirm they're byte-identical.

---

### ⬜ Mc — Rollback Strategy

**Branch:** `feature/ca-he-migration-rollback` (non-OpenSpec)

**Scope:**

```
Document and script the rollback procedure — genuinely cheap here specifically
because of Invariant 2 (expand-only): Ma's scripts only ever INSERT into new
tables, never touch the old ones, so "rollback" is truncating the new tables and
re-running Ma once it's fixed, not a point-in-time restore. Provide a
truncate-and-reset script alongside Ma's own scripts, and state this property
explicitly in the migration's own documentation so a future reader doesn't
over-engineer a heavier rollback mechanism than the situation actually needs.
```

**Files touched:**

- `scripts/dts_database/rollback_hazardous_events_ca_migration.sql` (new)

**Test tier:** PGlite integration — run Ma, then Mc, then Ma again; confirm the
second run produces identical results to the first (idempotency + clean rollback
verified together).

---

### 🏁 Phase M Gate — Sign-off (prerequisite for Phase 7)

`migration-validator` reports zero unresolved discrepancies against the **full** production
dataset (not a sample) — any discrepancy the agent flags is either fixed and re-validated or
explicitly accepted by a human with a recorded reason, never silently ignored. A human (data
owner/PM) then signs off. Phase 7 does not begin until this gate is recorded as passed.

---

## Phase 3 — Domain Entity + Ports ✅ (Pass 3 breakdown complete, 2026-09-01 — execution not started)

Two separate intent tracks, per this document's own note that `validation-workflow` and
`hazardous-events` are independent from here on — Track A builds first since Track B depends on
its port. Every open decision this phase touches (#6, #7, #9) is folded directly into the intent
that owns it below, not left as a separate carried-forward list.

### Track A — `validation-workflow` (shared module, build first)

### 🔷 3a — WorkflowInstance Domain Entity + Ports

**Branch:** `feature/ca-workflow-instance-entity` (no `he-` prefix — this module isn't
HE-specific, matching how Notices dropped its own domain prefix for genuinely shared work like
`feature/ca-domain-error-hierarchy`)

**Intent for `/opsx:propose`:**

```
Create WorkflowInstance domain entity in
app/domains/validation-workflow/domain/WorkflowInstance.ts — polymorphic via entityId +
entityType ('HE'|'DE'|'DR'), status enum DRAFT|SUBMITTED|REVISION_REQUESTED|APPROVED|
REJECTED|PUBLISHED, with transition methods that reject invalid state changes. The
publish transition only backfills validatedByUserId/validatedAt from the publisher
when those fields are still empty (direct publish, auto-marked validated) — an
existing, separately-set validator's attribution is preserved, never overwritten
(resolved open decision #9, PM decision). Define IWorkflowRepository port
(findByEntity, findByEntityIds — batched lookup for list views, avoiding both an N+1
query and any other module reaching into this module's own table directly — save) in
application/ports/. Zero framework dependencies on the entity.
```

**Files touched:**

- `app/domains/validation-workflow/domain/WorkflowInstance.ts` (new)
- `app/domains/validation-workflow/domain/WorkflowInstance.test.ts` (new)
- `app/domains/validation-workflow/application/ports/IWorkflowRepository.ts` (new)

**Test tier:** Unit — invalid transitions rejected; publish backfill rule tested for both
branches (empty vs. already-set validator fields). Zero DB dependency.

---

### Track B — `hazardous-events` (depends on Track A's port)

### 🔷 3b — HazardousEvent Core Domain Entity + Port

**Branch:** `feature/ca-he-hazardous-event-entity`

**Intent for `/opsx:propose`:**

```
Create HazardousEvent domain entity in
app/domains/hazardous-events/domain/HazardousEvent.ts with private constructor and
static create() factory — validates tenant, specificHazardId, and dates are present.
Carries no approval-status field at all (status lives entirely in validation-workflow's
WorkflowInstance, queried via IWorkflowRepository by use cases that need it — resolved
design decision, avoids the two-sources-of-truth drift 0c found in today's system).
Carries no independent hipHazardId/hipClusterId/hipTypeId fields either — only
specificHazardId, since the new schema makes today's HIP-hierarchy consistency check
structurally unrepresentable (resolved open decision #6; getRequiredAndSetToNullHipFields
is not ported). User-attribution fields (createdByUserId, updatedByUserId,
submittedByUserId) are typed string | null, not non-nullable string — today's ""
vs. null crash (0a finding #7, 0c finding #2) is closed by construction, not a
per-field patch. Define IHazardousEventRepository port (findById, findAll, save,
delete, findCurrentSpatialObservation, findSpatialObservationByTime,
saveSpatialObservation) in application/ports/ — spatial observations are a child of
this aggregate, not their own aggregate root, so they're owned by this same port per
standard DDD practice (one repository per aggregate root), not a separate
ISpatialObservationRepository. Zero framework dependencies on the entity.
```

**Files touched:**

- `app/domains/hazardous-events/domain/HazardousEvent.ts` (new)
- `app/domains/hazardous-events/domain/HazardousEvent.test.ts` (new)
- `app/domains/hazardous-events/application/ports/IHazardousEventRepository.ts` (new)

**Test tier:** Unit — factory validates required fields, throws `ValidationError` on a
missing tenant/`specificHazardId`/dates; an empty-string attribution field is accepted as
a valid `null`-equivalent, not a crash. Zero DB dependency.

---

### 🔷 3c — Causal-Chain Domain Logic

**Branch:** `feature/ca-he-causal-chain-domain-logic`

**Intent for `/opsx:propose`:**

```
Add cycle-detection domain logic for HE's new causality table (cause/effect pairs,
Phase 2 Section D) — a real path-membership check (track visited node IDs in the
recursive query, stop on a repeat) rather than today's naive depth-10 cap, which 0b
proved silently persists a full-length cycle. Keep a high value (e.g. 500) only as a
runaway-query safety cap, never the detection mechanism (resolved open decision #7 —
app-layer, not a DB-level trigger). Throws a DomainError when linking would close a
cycle.
```

**Files touched:**

- `app/domains/hazardous-events/domain/CausalChain.ts` (new — domain service, not a
  method on `HazardousEvent` itself, since it reasons about the whole chain, not one
  entity's own state)
- `app/domains/hazardous-events/domain/CausalChain.test.ts` (new)

**Test tier:** Unit — a cycle of any length (including well beyond the old depth-10
cap) is correctly rejected; a valid acyclic chain of any length is accepted. In-memory
graph fixture, zero DB dependency.

**Open question, not this intent's to solve:** `hazardous_event_causality` (`2e`) has no
same-tenant constraint on its cause/effect pair, deliberately — real transboundary hazards
(e.g. a flood originating in one country causing a disaster in a neighbouring one) require
cross-tenant causality links. How a user in one tenant reliably, securely, and on-demand
references a specific `hazardous_event` owned by another tenant is unsolved — no sharing/grant
mechanism exists in this codebase, and no external DRR standard prescribes one (checked:
Sendai Framework/UNDRR guidance treat transboundary cooperation as an emerging practice, not a
settled technical pattern). The strongest general precedent is an explicit per-record sharing
grant (Salesforce's `<Object>Share` model). Needs its own architecture decision — likely before
`3c`/`5` builds real access control around this table — see `ca-he-causality-schema`'s
`design.md` Decision 12.

---

### 🔷 3d — SpatialObservation Child Entity

**Branch:** `feature/ca-he-spatial-observation-entity`

**Intent for `/opsx:propose`:**

```
Create SpatialObservation domain entity in
app/domains/hazardous-events/domain/SpatialObservation.ts representing one dated
geom/division reading (observationTime, geometry, divisionIds) as a child of
HazardousEvent's aggregate. Division-validity checking is tenant-scoped from the
start (0d finding #1 — today's syncHazardousEventSpatialFootprint has no
countryAccountsId filter at all; this must not repeat that gap). Implements the
"current observation" rule (latest by observationTime, not insertion order — a
backfilled earlier observationTime must never become "current" just because it was
inserted last) and the duplicate-observationTime conflict rule (a second observation
at the same observationTime returns a domain-level conflict rather than silently
overwriting; replacing it requires an explicit confirmReplace intent) — resolved open
decision #8.
```

**Files touched:**

- `app/domains/hazardous-events/domain/SpatialObservation.ts` (new)
- `app/domains/hazardous-events/domain/SpatialObservation.test.ts` (new)

**Test tier:** Unit — "current" selection picks latest by `observationTime` regardless
of insertion order; duplicate `observationTime` without `confirmReplace` is rejected
with a conflict; with `confirmReplace`, replaces correctly; cross-tenant division id is
rejected.

---

### 🔷 3e — Remaining Aggregate Child Concerns

**Branch:** `feature/ca-he-aggregate-child-value-objects`

**Intent for `/opsx:propose`:**

```
Add value objects/child collections to the HazardousEvent aggregate for hazard
drivers (Phase 2 Section C), attachments (Section F), and hazard-type field values
(Section H) — grouped into one intent since none carries a business rule beyond
basic shape validation, unlike causality or spatial observations above. Each stays
entity-internal; no separate port at this stage.
```

**Files touched:**

- `app/domains/hazardous-events/domain/HazardousEvent.ts` (modified — add collections)
- `app/domains/hazardous-events/domain/HazardousEvent.test.ts` (modified)

**Test tier:** Unit — each collection's shape validation (required fields per hazard
driver / attachment / field value).

---

### 🏁 Phase 3 Gate

`yarn tsc` passes with all new files. Every entity/service above has zero DB and zero
NestJS/framework dependency — confirmed by the test tier itself (unit only, no PGlite
import) before Phase 5 wires real repositories against them.

---

## Phase 4 — Use Cases ✅ (Pass 3 breakdown complete, 2026-09-01 — execution not started)

Same two-track split as Phase 3. Track A's workflow-transition use case is built **once**,
generically, in `validation-workflow` — HE's own use cases call it, not reimplement it, learning
directly from 0c's finding that today's system already made this mistake twice independently.

### Track A — `validation-workflow`

### 🔷 4a — ProcessWorkflowAction Use Case

**Branch:** `feature/ca-process-workflow-action-use-case`

**Intent for `/opsx:propose`:**

```
Add ProcessWorkflowActionUseCase in
app/domains/validation-workflow/application/use-cases/ProcessWorkflowAction.ts —
accepts a ProcessWorkflowActionCommand { entityId, entityType, action:
'submit-validation'|'validate'|'publish'|'return', actingUserId } (Command/
Query naming per Notices' precedent — CreateNoticeCommand, ListNoticesQuery, etc. —
applied consistently across every use case in this phase, not just this one), loads
the WorkflowInstance via IWorkflowRepository,
calls its transition method (enforcing the publish backfill rule from 3a), persists,
and triggers a notification via INotificationPort. One implementation for every
entity type — replaces today's two independently-duplicated generic services
(handleApprovalWorkflowService, processApprovalStatusActionService) found in 0c.
```

**✅ Shipped 2026-09-24, PR merged to `feature/he-ca-phase4`.** `action` never included
`'reject'` in the actual implementation — `WorkflowInstance` has no `reject()` transition
and no clarity from business on what one should mean (`DEF-022`, no phase assigned).

**Files touched (as shipped — 7 files, not the original 3):**

- `app/domains/validation-workflow/application/use-cases/ProcessWorkflowAction.ts` (new)
- `app/domains/validation-workflow/application/use-cases/ProcessWorkflowAction.test.ts` (new)
- `app/domains/validation-workflow/application/ports/INotificationPort.ts` (new, + test)
- `app/domains/validation-workflow/application/dto/WorkflowInstanceDto.ts` (new, + test)
- `app/domains/validation-workflow/application/errors/WorkflowInstanceErrors.ts` (new)

**Test tier:** Unit — mock repository + notification port. Each action transitions
correctly; an invalid transition (e.g. `submit-publish` on a still-`DRAFT` record, if
disallowed) propagates the entity's own rejection; notification is triggered exactly
once per successful transition.

---

### Track B — `hazardous-events`

### 🔷 4b — CreateHazardousEvent Use Case

**Branch:** `feature/ca-he-create-use-case`

**Intent for `/opsx:propose`:**

```
Add CreateHazardousEventUseCase — accepts a CreateHazardousEventCommand, constructs
a HazardousEvent via HazardousEvent.create(), validates a supplied parent's
existence and tenant match
(no cycle/temporal check at create time — a brand-new event cannot already be an
ancestor of anything, confirmed correct and not ported as a bug per 0b finding #5),
persists via IHazardousEventRepository, and initializes a WorkflowInstance at DRAFT
via IWorkflowRepository. Returns HazardousEventDto.
```

**Scope correction (Phase 0 finding, 2026-09-24):** there is no `parentId` field —
`HazardousEvent.create()` never had one. The real cause/effect relationship, built
afterward in `3c`, is `CausalChain`'s directed-edge model (`causeId`/`effectId` in
`hazardous_event_causality`), not a single parent. This intent's actual scope is an
optional `causeId`/`causalityExplanation` on the create command, validated for
existence (same-tenant-only, settled — `DEF-012`'s cross-tenant question stays open in
the register, deferred again, not resolved here) and checked via
`assertCausalLinkDoesNotCreateCycle()` (`3c`) before persisting a new edge. `4b` defines
`ICausalChainRepository` and `IHazardTaxonomyRepository` as **interfaces only** — no
Drizzle adapter, matching `IHazardousEventRepository`/`IWorkflowRepository`'s own
"interface now, adapter later" split. (Folding real adapters into `4b` was considered
and explicitly reverted, 2026-09-24 — see `5i` below: keeps the one-intent-at-a-time
principle and the Phase 4 Gate's "zero PGlite/DB dependency" invariant intact, no
exceptions.)

**Files touched (revised):**

- `app/domains/hazardous-events/application/use-cases/CreateHazardousEvent.ts` (new, + test)
- `app/domains/hazardous-events/application/dto/HazardousEventDto.ts` (new, + test)
- `app/domains/hazardous-events/application/ports/ICausalChainRepository.ts` (new, + test
  — interface + fake-conformance test only, no adapter)
- `app/domains/hazardous-events/application/ports/IHazardTaxonomyRepository.ts` (new, + test
  — interface + fake-conformance test only, no adapter)

**Test tier:** Unit — mock repositories, zero PGlite/DB dependency (Phase 4 Gate
compliant). Happy path returns DTO with a `DRAFT` status; `ValidationError` from the
entity propagates; a cross-tenant `causeId` is rejected (same-tenant-only, settled).

---

### 🔷 4c — UpdateHazardousEvent Use Case

**Implementation order note (2026-09-30):** this intent's own scope requires
`RecordSpatialObservationUseCase` (`4g` below) to already exist — a genuine gap in the
original Track B listing order, not something introduced later. **Build `4g` first**,
then `4c`. Roadmap letters stay as reference names; only the build order changes.

**Branch:** `feature/ca-he-update-use-case`

**Intent for `/opsx:propose`:**

```
Add UpdateHazardousEventUseCase — accepts an UpdateHazardousEventCommand, applies
field changes to an existing HazardousEvent; if the parent is being set/changed,
runs CausalChain's cycle check
and the temporal-order check (both-dates-required, per 0b) before persisting; if a
new spatial reading is included in the same submission, calls
RecordSpatialObservationUseCase (4g) internally rather than duplicating its logic —
this is what keeps the web form's single "save" submission working exactly like
today even though spatial observations are their own use case underneath.
```

**Terminology correction (matches 4b's own correction, 2026-09-24):** "the parent" above
means `causeId`, not a `parentId` field — `4b` already built `ICausalChainRepository`'s
**interface** and its `findReachableEdgesFrom`/`saveEdge` methods; this intent reuses that
same port (against a fake/mock, same as `4b` — no real adapter exists yet, that's `5i`,
not yet proposed) rather than defining its own cycle-check plumbing.
`assertCausalLinkDoesNotCreateCycle()` (`3c`) is the same function `4b` already calls.

**Files touched:**

- `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.ts` (new)
- `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.test.ts` (new)

**Test tier:** Unit — mock repositories. A cycle-closing parent change is rejected; a
same-tenant, acyclic parent change succeeds; an included spatial reading delegates to
`RecordSpatialObservationUseCase` (verified via a mock, not a real call).

---

### 🔷 4d — GetHazardousEventById Use Case

**Branch:** `feature/ca-he-get-by-id-use-case`

**Intent for `/opsx:propose`:**

```
Add GetHazardousEventByIdUseCase — accepts a GetHazardousEventByIdQuery, fetches
the entity via IHazardousEventRepository.findById(), enriches the returned DTO with current
workflow status (IWorkflowRepository) and the current spatial observation (latest by
observationTime, per 3d's rule), throws NotFoundError for a missing id or a
foreign-tenant match.
```

**Files touched:**

- `app/domains/hazardous-events/application/use-cases/GetHazardousEventById.ts` (new)
- `app/domains/hazardous-events/application/use-cases/GetHazardousEventById.test.ts` (new)

**Test tier:** Unit — mock repositories. Returns an enriched DTO (status +
current observation) for a valid id+tenant; throws `NotFoundError` for a
foreign-tenant id (tenant isolation enforced at the application layer, matching
Notices' precedent).

---

### 🔷 4e — ListHazardousEvents Use Case

**Branch:** `feature/ca-he-list-use-case`

**Intent for `/opsx:propose`:**

```
Add ListHazardousEventsUseCase — accepts a ListHazardousEventsQuery, paginated,
tenant-scoped list via IHazardousEventRepository.findAll(), then one batched
IWorkflowRepository.findByEntityIds() call across every id on the page to attach
current status — never a per-row lookup (N+1) and never a repository reaching
across the module boundary into workflow_instance directly; the two repositories
are composed here, at the application layer. Returns an empty array, not an error,
for a tenant with no events.
```

**Files touched:**

- `app/domains/hazardous-events/application/use-cases/ListHazardousEvents.ts` (new)
- `app/domains/hazardous-events/application/use-cases/ListHazardousEvents.test.ts` (new)

**Test tier:** Unit — mock repositories. Returns mapped, status-enriched list;
`findByEntityIds` is called exactly once per page regardless of page size, not once
per row; empty array for zero results.

---

### 🔷 4f — DeleteHazardousEvent Use Case

**Branch:** `feature/ca-he-delete-use-case`

**Intent for `/opsx:propose`:**

```
Add DeleteHazardousEventUseCase — accepts a DeleteHazardousEventCommand, one
unified dependent-check, no special cases:
blocks the delete if the event is referenced by (a) a Disaster Event's
hazardousEventId, (b) event_causality in either direction, or (c) another
HazardousEvent's causal link (cause or effect side — see `4b`'s
`ICausalChainRepository`, not a `parentId` field). Throws a single `ConflictError` (the existing, generic `DomainError` subclass —
**correction, 2026-10-06**: this text originally named a new, dedicated
`HazardousEventHasDependentsError` class, predating the convention every use case
since `4b` has actually followed — reuse the shared `ConflictError`/`NotFoundError`/
`ValidationError` vocabulary with a rich `context` payload, never a new subclass per
use case) whose context carries which dependents and how many, for the presentation
layer to render a useful message — not three different error shapes for three
different checks. This is a deliberate behavior change from today for case (b)
specifically (0a finding #8 / 0f: today cascades silently) — the new implementation
closes that gap by construction rather than porting it forward.
```

**Files touched:**

- `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts` (new)
- `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.test.ts` (new)

**Test tier:** Unit — mock repository, three separate dependent scenarios (DE link,
`event_causality` link, HE-parent link) each independently block the delete with a
populated `context`; an event with zero dependents deletes successfully.

---

### 🔷 4g — RecordSpatialObservation Use Case

**Built before `4c` (2026-09-30):** `4c` depends on this use case existing to delegate to;
no circular dependency the other way — this intent only needs `SpatialObservation` (`3d`,
shipped) and `IHazardousEventRepository`'s existing spatial-observation port methods
(interface only, unit-tested against a fake, same as every other Phase 4 intent).

**Branch:** `feature/ca-he-record-spatial-observation-use-case`

**Intent for `/opsx:propose`:**

```
Add RecordSpatialObservationUseCase — accepts a RecordSpatialObservationCommand
{ hazardousEventId, observationTime?, geometry, divisionIds, confirmReplace? };
observationTime defaults to now() when
omitted. Composes SpatialObservation's (3d) current/conflict rules: a duplicate
observationTime without confirmReplace throws a domain-level conflict (surfaced as
HTTP 409 by the API adapter, per resolved open decision #8); with confirmReplace,
replaces it. Callable directly (API's optional observationTime field, historical
backfill) or internally from UpdateHazardousEvent (4c, UI's bundled submission).
```

**Files touched:**

- `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.ts` (new)
- `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts` (new)

**Test tier:** Unit — mock repository. No `observationTime` supplied defaults to now;
a duplicate `observationTime` without `confirmReplace` throws a conflict; with
`confirmReplace`, replaces the existing observation; a cross-tenant division id is
rejected (delegates to 3d's own tenant-scoping).

---

### 🏁 Phase 4 Gate

`yarn tsc` passes with all new files. Every use case above is tested against a **mock**
repository/port, zero PGlite/DB dependency — Phase 5 is where real, DB-backed
implementations get verified against these same use cases. No exceptions, including
`4b`'s two new ports (`ICausalChainRepository`, `IHazardTaxonomyRepository`) — interface
and mock-tested only here; their real adapters are `5i` below.

---

## Phase 5 — Repository + Module Wiring ✅ (Pass 3 breakdown complete, 2026-09-01 — execution not started)

Same two-track split. All repository implementations are PGlite-integration-tested — this is the
first phase where the domain/use-case layers built in Phase 3/4 actually touch a real (test) DB.

**Execution order note (2026-10-07):** `5l` and `5m` (below, out of alphabetical position same as
`2i`/`2j`'s own precedent) run before the rest of this phase regardless of letter order. `5l` is
Phase 5's actual first task — a hard prerequisite for `5i`. `5m` is a hard prerequisite for `5g`
(`HazardousEventsModule` imports `EventCausalityModule`).

### Track A — `validation-workflow`

### 🔷 5a — DrizzleWorkflowRepository

**Branch:** `feature/ca-drizzle-workflow-repository`

**Intent for `/opsx:propose`:**

```
Implement DrizzleWorkflowRepository fulfilling IWorkflowRepository against
workflow_instance — findByEntity(entityId, entityType), findByEntityIds(entityIds[],
entityType) as one batched query (IN clause, not a loop), save(), deleteByEntity
(entityId, entityType) — idempotent, resolves normally when no matching instance
exists (`4f`, 2026-10-07; added after this intent's original 2026-09-01 text, which
only covered the first three methods). Deliberately no tenant filter of its own —
this repository trusts the entityId it's given was already tenant-validated by the
caller's own aggregate repository (HazardousEventRepository/DisasterEventRepository)
before reaching here; workflow_instance has no countryAccountsId column of its own by
design (Phase 2, Section G).
```

**Files touched:**

- `app/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.ts` (new)
- `tests/integration/domains/validation-workflow/DrizzleWorkflowRepository.test.ts` (new)

**Test tier:** PGlite integration — `findByEntityIds` returns correct results for a
mixed batch of entity types in one query (confirmed via query count, not just
correctness); `save()` round-trips every status transition correctly.

---

### 🔷 5b — Notification Adapter

**Branch:** `feature/ca-workflow-notification-adapter`

**Corrected 2026-10-16 — the original citation was wrong and the scope understated by
roughly 3x, both found during this intent's own readiness check.** It cited "0c's audit"
for the legacy email behavior, but `0c`'s own findings never mention email. The real
source is `app/backend.server/services/emailValidationWorkflowService.ts` and its two
live callers (`approvalWorkflowService.ts`, `approvalStatusWorkflowService.ts`) — three
functions dispatched via two mutually exclusive paths (validators on submission;
submitter on validate/publish/most rejections; a distinct assignee list only for the
legacy `submit-return` action), not one generic "status-change notification." Faithful
parity needs a rejection-comments field and an assignees-vs-submitter distinction neither
`INotificationPort` nor `ProcessWorkflowActionCommand` carry today — human-confirmed to
widen both now, not defer. Full trace in this intent's own `design.md`.

**Intent for `/opsx:propose`:**

```
Implement an email-based INotificationPort adapter faithfully matching the real legacy
email behavior (see correction above, not the original understated sketch) — widening
WorkflowActionNotification/ProcessWorkflowActionCommand to carry rejection comments and
distinguish an assignees-targeted notification from a submitter-targeted one. Injectable
via NestJS DI so ProcessWorkflowActionUseCase's tests can use a no-op double instead.
Entity-type-generic (HE/DE/DR) from the start, matching the domain's existing EntityType.
```

**Files touched:** `EmailNotificationAdapter.server.ts`/`.test.ts`,
`EmailNotificationTemplates.ts` (new); `INotificationPort.ts`,
`ProcessWorkflowAction.ts`/`.test.ts` (widened).

**Test tier:** Unit — mocked mail sender; correct recipients/template selected per
action type, including the assignees-vs-submitter branch.

---

### 🔷 5c — ValidationWorkflowModule

**Branch:** `feature/ca-validation-workflow-module`

**Intent for `/opsx:propose`:**

```
Create ValidationWorkflowModule as a NestJS module registering
DrizzleWorkflowRepository as the IWorkflowRepository provider and
EmailNotificationAdapter as the INotificationPort provider, exporting
ProcessWorkflowActionUseCase — import into CoreModule so it's resolvable from the
application context and from HazardousEventsModule (5g) via its own import.
```

**Files touched:**

- `app/domains/validation-workflow/infrastructure/ValidationWorkflowModule.ts` (new)
- `app/infrastructure/CoreModule.server.ts` (update — add import)
- `tests/integration/domains/validation-workflow/ValidationWorkflowModule.test.ts` (new)

**Test tier:** Integration — `Test.createTestingModule([ValidationWorkflowModule])`
resolves `ProcessWorkflowActionUseCase` using PGlite.

---

### Track B — `hazardous-events`

### 🔷 5d — DrizzleHazardousEventRepository (core)

**Branch:** `feature/ca-he-drizzle-repository-core`

**Owner-corrected 2026-10-07: closes `DEF-035`, not `5f`.** The register originally
pointed `DEF-035` at `5f`, but `5f` only ever covered the dependent-check _count_
queries — the real `delete()` method (with its legacy multi-table replication
requirement) is this intent's own scope. `hazardousEventTable.id` is a FK into the
shared `eventTable.id` supertype; `delete()` must replicate the live legacy
transaction's cleanup (`app/backend.server/models/event.ts:1728` — not the dead-code
twin, `DEF-001`): the `hazardous_event` row, incoming `event_relationship` rows, then
the `event` row itself. Its own validation-row cleanup is superseded by `5a`'s
`IWorkflowRepository.deleteByEntity`. One gap remains either way: `event_relationship`'s
outgoing role is cleaned up by neither the legacy function nor this change (`0a`
finding #6) — decide here whether to finally fix it or continue inheriting the gap.

**Intent for `/opsx:propose`:**

```
Implement DrizzleHazardousEventRepository fulfilling IHazardousEventRepository's
core methods — findById, findAll (tenant-scoped, paginated), save, delete — plus the
grouped child value objects from 3e (hazard drivers, attachments, hazard-type field
values) persisted as part of the same save(). Every query scoped with
eq(hazardousEventTable.countryAccountsId, tenantId), matching Notices' precedent.
findById throws NotFoundError for a missing row or a foreign-tenant match.

delete() replicates the legacy transaction's full cleanup (DEF-035): the
hazardous_event row, incoming event_relationship rows, then the event supertype row
— in that order, within one transaction. Decide and document whether
event_relationship's outgoing-role gap (0a finding #6) is finally fixed here or
deliberately still inherited.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.ts` (new)
- `tests/integration/domains/hazardous-events/DrizzleHazardousEventRepository.test.ts` (new)
- `_docs/refactoring-plan/deferred-items-register.md` (close `DEF-035`; update if the
  outgoing-role gap is fixed rather than inherited)

**Test tier:** PGlite integration — CRUD with tenant isolation (an event created for
tenant A is not visible from tenant B); child value objects persist and round-trip
correctly; `delete()` also removes the `event` supertype row and incoming
`event_relationship` rows, matching the legacy transaction's own cleanup scope.

---

### 🔷 5e — Spatial Observation Persistence

**Branch:** `feature/ca-he-spatial-observation-persistence`

**Closes `DEF-027` (added 2026-10-07).** `IHazardousEventRepository`'s spatial methods
keep the provisional `SpatialObservationRecord` shape while `3d`'s real
`SpatialObservation` entity supersedes it; `4g` added a mapping boundary
(`toSpatialObservationRecord`) rather than retyping the port. This intent's real
adapter is the first place that boundary is exercised against actual persisted rows —
settle here whether the port should retype to `SpatialObservation` directly now that
a real adapter exists, or keep the mapping boundary permanently; a silent divergence
today would only be caught by `tsc`, not any test.

**Corrected 2026-10-22 (readiness check, before this intent's own spec-writer run) —
two findings narrow and widen this intent's real scope:**

1. **DEF-027's resolution direction, settled, not left open.** Diffed
   `SpatialObservationRecord` against `SpatialObservation`'s own `SpatialObservationProps`
   field-by-field — they are already identical (`id`, `hazardousEventId`,
   `observationTime`, `note`, `geometries`, `divisionIds`, `createdAt`, `updatedAt`).
   `RecordSpatialObservationUseCase.execute()` already has a working
   hydrate-from-trusted-persistence pattern (`SpatialObservation.create(existingRecord,
new Set(existingRecord.divisionIds))`) for its "existing observation" branch —
   retyping the port to return `SpatialObservation` directly would only relocate that
   same hydration hack into the adapter, not remove it. Settled direction: make
   `SpatialObservationRecord` a genuine type alias of `SpatialObservationProps`
   (`export type SpatialObservationRecord = SpatialObservationProps`) instead of two
   hand-maintained interfaces that merely happen to match today — closes DEF-027's
   actual stated risk (divergence undetected by any test) without touching the use
   case's already-working reconstruction code or pushing entity validation into
   infrastructure.
2. **`IDivisionRepository` has no real adapter yet — folds in `DEF-005`.**
   `RecordSpatialObservationUseCase` already depends on `IDivisionRepository` (`4g`),
   but nothing implements it; the use case cannot run end-to-end against real data
   without one, even once the three spatial methods below exist. `DEF-005` is
   explicitly triggered "Phase 5e — not yet proposed" — folded into this intent's
   scope rather than left for a separate pass. Legacy precedent for the query shape:
   `app/db/queries/hazardousEventDivisionRepository.ts` joins the shared
   `divisionTable` on its own `countryAccountsId` column for tenant scoping.

**Intent for `/opsx:propose`:**

```
Implement IHazardousEventRepository's spatial-observation methods —
findCurrentSpatialObservation (latest by observationTime, not insertion order, per
3d), findSpatialObservationByTime (exact match, for the conflict check),
saveSpatialObservation — against hazardous_event_spatial_observation. Division
validity checks are tenant-scoped (0d finding #1 — this must not repeat that gap).

Add DrizzleDivisionRepository fulfilling IDivisionRepository.findValidDivisionIds
against the shared division table, tenant-scoped via countryAccountsId (narrows
DEF-005's adapter clause; the legacy syncHazardousEventSpatialFootprint function
stays unguarded until Phase 7 cutover replaces it — never patched directly).

Resolve DEF-027 by making SpatialObservationRecord a type alias of
SpatialObservation's own SpatialObservationProps (not a port retype to
SpatialObservation directly — retyping would only relocate the use case's existing
hydrate-from-trusted-persistence hack into the adapter layer instead of removing it).
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server.ts`
  (modified — same file as 5d, this is the spatial-observation half of it)
- `tests/integration/db/queries/DrizzleHazardousEventRepository.test.ts`
  (modified)
- `app/domains/hazardous-events/infrastructure/DrizzleDivisionRepository.server.ts` (new —
  narrows `DEF-005`'s adapter clause)
- `tests/integration/db/queries/DrizzleDivisionRepository.test.ts` (new)
- `app/domains/hazardous-events/application/ports/IHazardousEventRepository.ts`
  (modified — `SpatialObservationRecord` becomes a type alias of
  `SpatialObservationProps`, closes `DEF-027`)
- `_docs/refactoring-plan/deferred-items-register.md` (narrow `DEF-005`; close `DEF-027`)

**Test tier:** PGlite integration — a backfilled earlier `observationTime` inserted
after a later one does not become "current"; a duplicate `observationTime` is
detectable via `findSpatialObservationByTime` before the use case decides to
conflict or replace; cross-tenant division id is rejected at the DB layer too, not
just the domain layer (defense in depth).

---

### 🔷 5f — Delete Dependent-Check Queries: Disaster Event References

**Branch:** `feature/ca-he-delete-dependent-check-queries`

**Narrowed 2026-10-07** — `DeleteHazardousEventUseCase`'s (`4f`) unified check actually
spans three separate ports, not one: this intent covers only
`IHazardousEventRepository.countReferencingDisasterEvents`. The other two —
`ICausalChainRepository.countEdgesTouching` and `IEventCausalityRepository`'s
`countReferences` — are `5i` and `5m` respectively; this intent's original text
(2026-09-01) predated `4f`'s actual port-placement decisions and conflated all three
under one file.

**Intent for `/opsx:propose`:**

```
Implement IHazardousEventRepository.countReferencingDisasterEvents — a Disaster
Event referencing this event's hazardousEventId, counted regardless of the
referencing event's own tenant (DEF-032's interim placement; see that row for why
this lives here rather than on a Disaster Events repository that doesn't exist yet).
Return a plain count for the use case's DomainError context, not just a boolean.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.ts`
  (modified — same file, delete-dependent-check half)
- `tests/integration/domains/hazardous-events/DrizzleHazardousEventRepository.test.ts`
  (modified)

**Test tier:** PGlite integration — zero referencing Disaster Events resolves zero;
one or more resolves the correct count; a cross-tenant referencing Disaster Event is
still counted, not excluded (0a's existing `event_causality`-only test from Phase 0
is the direct precedent for this kind of cross-tenant-inclusion assertion).

---

### 🔷 5g — HazardousEventsModule

**Branch:** `feature/ca-hazardous-events-module`

**Corrected 2026-10-22 (readiness check, before this intent's own spec-writer run):**

1. **`ValidationWorkflowModule` (5c) doesn't export what this intent needs.** Five of
   the six use cases (all but `RecordSpatialObservation`) take `IWorkflowRepository`
   directly (`4b` design, deliberate). `ValidationWorkflowModule` only exports
   `ProcessWorkflowActionUseCase` — `WORKFLOW_REPOSITORY` is hidden by design
   (`ca-validation-workflow-module` Decision 4). Resolution: widen its `exports` to
   include `WORKFLOW_REPOSITORY`, mirroring `EventCausalityModule`'s precedent for a
   port a cross-domain consumer needs directly.

**Intent for `/opsx:propose`:**

```
Create HazardousEventsModule as a NestJS module registering
DrizzleHazardousEventRepository as the IHazardousEventRepository provider, importing
ValidationWorkflowModule (5c) for the workflow port dependency, and exporting all six
use cases from Phase 4 (Create, Update, GetById, List, Delete,
RecordSpatialObservation) — import into CoreModule.

ValidationWorkflowModule gains and exports four small use cases
(InitializeWorkflowInstanceUseCase, DeleteWorkflowInstanceUseCase,
GetWorkflowInstanceByEntityUseCase, ListWorkflowInstancesByEntityIdsUseCase) for the five
HE use cases that need workflow-instance access — WORKFLOW_REPOSITORY itself stays
unexported (Decision 4, `ca-validation-workflow-module`); a repository port is never
exported directly for cross-domain injection. See the 2026-10-22 correction note above
and `ca-hazardous-events-module`'s own design.md Decision 4 for the full rationale.
```

**Note (2026-09-24):** also register `DrizzleCausalChainRepository` and
`DrizzleHazardTaxonomyRepository` (`5i` below, not yet built as of this note) as the
`ICausalChainRepository`/`IHazardTaxonomyRepository` providers here, once `5i` lands —
same as every other provider above.

**Note (2026-10-07):** also import `EventCausalityModule` (`5m` below) for the
`EVENT_CAUSALITY_REPOSITORY` token `DeleteHazardousEventUseCase` depends on —
unlike the providers above, this one is not registered directly in this module;
`event-causality` is its own bounded context (not HE-exclusive), so its module is
imported, matching how this module will itself be imported by `CoreModule`.

**Corrected 2026-10-22 (mid-implementation, this intent's own SOLID review) — the
widen-`WORKFLOW_REPOSITORY`-exports resolution above is reverted.** That export would
have exposed `IWorkflowRepository`'s write methods (`insert`, `update`,
`deleteByEntity`) across the validation-workflow/hazardous-events bounded-context
boundary — a materially bigger exposure than the `EventCausalityModule` precedent it
cited, which exports one read-only method. `WORKFLOW_REPOSITORY` stays hidden
(`ca-validation-workflow-module` Decision 4, unmodified). `ValidationWorkflowModule`
instead gains and exports four small use cases — `InitializeWorkflowInstanceUseCase`,
`DeleteWorkflowInstanceUseCase`, `GetWorkflowInstanceByEntityUseCase`,
`ListWorkflowInstancesByEntityIdsUseCase` — and the five affected HE use cases take
`Pick<CorrespondingUseCase, "execute">` instead of `IWorkflowRepository` directly. See
`ca-hazardous-events-module`'s own design.md Decision 4 for the full rationale.

**Files touched:**

- `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts` (new)
- `app/infrastructure/CoreModule.server.ts` (update — add import)
- `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` (new)
- `app/domains/validation-workflow/infrastructure/ValidationWorkflowModule.server.ts`
  (modified — exports four new use cases, per the 2026-10-22 correction above;
  `WORKFLOW_REPOSITORY` stays hidden)
- `app/domains/validation-workflow/application/use-cases/InitializeWorkflowInstance.ts`,
  `DeleteWorkflowInstance.ts`, `GetWorkflowInstanceByEntity.ts`,
  `ListWorkflowInstancesByEntityIds.ts` (new, per the 2026-10-22 correction above)

**Test tier:** Integration — `Test.createTestingModule([HazardousEventsModule])`
resolves all six use cases using PGlite, including their cross-module dependency on
`ValidationWorkflowModule`.

---

### ⬜ 5h — DE Legacy Fix: `event_causality` Tenant Check

**Branch:** `fix/de-event-causality-tenant-check` (non-OpenSpec — a small, direct patch
to existing legacy code, not a new capability; per this document's own "Non-OpenSpec
task" category)

**Closes `DEF-004` (cross-referenced 2026-10-07 — the register row named "Phase 4 or
5, whichever owns the causality-linking use case" without pointing back at this
intent specifically).** Carried from Phase 0 (`0f`), executed here so it doesn't get
lost, not because it structurally belongs to HE's repository layer. Today's
`event_causality` HE↔DE linking has no tenant check at all, unlike the singular
`disasterEventTable.hazardousEventId` field which the same code explicitly guards.
The fix is a small, standalone patch to `edit.$id.tsx`'s `action` — it does **not** require DE's own
Clean Architecture domain module to exist first. If Disaster Events gets its own
Clean Architecture refactor before this phase executes, this fix moves with it as a
prerequisite for that effort's own causality-linking work instead — whichever lands
first.

**Corrected 2026-10-23 (readiness check):** `syncLinkedHazardousEvents` is a
non-exported closure inside `edit.$id.tsx`'s `action` — the existing
`hazardousEventDisasterEventBoundary.test.ts` tests `EventCausalityRepository.createMany`
directly, one layer below where this fix lives, so it can't prove the route-level guard
actually runs. Test instead via the route's exported `action`, alongside the existing
`loader` test already in `tests/integration-realdb/routes/disaster-event/edit.$id.test.ts`
(real-Postgres tier, `test:run3` — not PGlite, since that's the tier this route's own
tests already use).

**Files touched:**

- `app/routes/$lang+/disaster-event+/edit.$id.tsx` (modified — same-tenant guard as
  the first statement in `formSave`'s `save` callback, before any write; must run
  there rather than inside `syncLinkedHazardousEvents` since `formSave` commits on
  any normal `save` return regardless of `ok`)
- `tests/integration-realdb/routes/disaster-event/edit.$id.test.ts` (modified — new
  action-level tests for cross-tenant and legacy-field-fallback linking submissions)
- `tests/integration-realdb/routes/disaster-event/test-helpers.ts` (modified — new
  `createTestHazardousEvent` helper for this tier)
- `_docs/refactoring-plan/deferred-items-register.md` (close `DEF-004`)

**Test tier:** Integration, real Postgres (`test:run3`) — a cross-tenant
`linkedTriggeringHazardousEventIds`/`linkedTriggeredHazardousEventIds` submission via the
route's `action` is rejected, tested alongside the existing `loader` coverage in
`edit.$id.test.ts`. The existing `hazardousEventDisasterEventBoundary.test.ts` "BUG:"
characterization test (Phase 0's 0f) documents the pre-fix repository-layer behavior and
is left as-is — it characterizes `EventCausalityRepository.createMany` itself, which this
fix does not change.

---

### 🔷 5l — Shared Kernel: Multi-Language Taxonomy Schema

**Branch:** `feature/ca-shared-multilang-taxonomy-schema`

**Added 2026-10-07, picked as Phase 5's first task — hard prerequisite for `5i`
below** (`DrizzleHazardTaxonomyRepository` queries these exact tables). The HIP
taxonomy ER diagram (`_docs/database/hazardous-events/hazardous-events-er-diagram.drawio`,
relocated from a gitignored `tmp/` working copy 2026-10-08) adds multi-language support on
top of `2b`'s already-shipped
`specific_hazard`/`hazard_cluster`/`hazard_type` tables — a real migration on live CA
tables, not a greenfield design. **Confirmed CA-scoped only, no legacy impact**
(user-confirmed 2026-10-07): `hazardousEventTable.ts`'s own `specificHazardId` is an
opaque FK, unaffected by how `specific_hazard.name` is stored; the legacy
`hip_hazard`/`hip_cluster`/`hip_type` tables already carry their own separate JSONB i18n
(`20260109060059_multi_lang_hips_sectors_assets.sql`, exported to
`locales/content/en.json` via `yarn export_tables_for_translation` and translated
through the real, live Weblate pipeline) and are untouched by this intent.

**Corrected 2026-10-07** — ADR-001's existing Weblate+JSONB mechanism is real and
untouched by this intent (sectors/assets/legacy `hip_*` display-locale resolution via
`dts_jsonb_localized`, single-locale-per-call only). This adds a third, parallel
mechanism for free-text search across unknown-locale input, which the JSONB pipeline
was never built for — an addition to ADR-001, not a correction. Translator-maintenance
tooling for new rows is out of scope (`DEF-036`).

**Intent for `/opsx:propose`:**

```
Add three new Shared Kernel tables under app/domains/shared/infrastructure/ (generic
translation primitives, not HE-exclusive, matching flexibleDateFormat.ts's own
Shared Kernel placement — a small, non-business-logic shared rule, not a bounded
context of its own): language (id, language_name, language_cd), text_content (id,
original_text, original_language_id FK), translation (id, text_content_id FK,
language_id FK, translation).

Migrate specific_hazard, hazard_cluster, hazard_type: drop plain name, add
name_text_content_id FK. specific_hazard additionally gains
description_text_content_id FK — a genuinely new capability, 2b never had a
description column on this table. All three gain a UNIQUE source_ref_id (text)
tracking the external HIPs source system's own id (Drupal today, may differ per
country instance).

Migration backfills every existing specific_hazard/hazard_cluster/hazard_type row's
current name (and specific_hazard's description, if populated) into
text_content/translation automatically — no manual data-fix step.

hazard_driver.name is explicitly out of scope for this intent — it doesn't need
direct query execution from filter text (user-confirmed 2026-10-07).

Translator-maintenance workflow for rows created after the backfill is out of scope
here (`DEF-036`) — schema + migration + automatic backfill only.

Update the three PGlite tests that insert plain name values directly
(hazardousEventSpecificHazard.test.ts, hipHierarchyChain.test.ts,
specificHazard.test.ts) plus the testSchema mirror
(tests/integration/db/testSchema/specificHazardTable.ts, index.ts) in lockstep,
per the existing P1-42 convention.
```

**Files touched:**

- `app/domains/shared/infrastructure/languageTable.ts` (new)
- `app/domains/shared/infrastructure/textContentTable.ts` (new)
- `app/domains/shared/infrastructure/translationTable.ts` (new)
- `app/domains/hazardous-events/infrastructure/specificHazardTable.ts` (modified —
  drop `name`, add `nameTextContentId`, `descriptionTextContentId`, `sourceRefId`)
- `app/domains/hazardous-events/infrastructure/hazardClusterTable.ts` (modified —
  drop `name`, add `nameTextContentId`, `sourceRefId`)
- `app/domains/hazardous-events/infrastructure/hazardTypeTable.ts` (modified — drop
  `name`, add `nameTextContentId`, `sourceRefId`)
- `app/drizzle/migrations/<new>.sql` (new — schema change + automatic backfill)
- `tests/integration/db/queries/hazardousEventSpecificHazard.test.ts` (modified)
- `tests/integration/db/queries/hipHierarchyChain.test.ts` (modified)
- `tests/integration/db/queries/specificHazard.test.ts` (modified)
- `tests/integration/db/testSchema/specificHazardTable.ts` (modified)
- `tests/integration/db/testSchema/index.ts` (modified, if new tables need a mirror)
- `_docs/decisions/ADR-001-multilingual-strategy.md` (modified — Decision section)

**Test tier:** PGlite integration — migration applies cleanly against a seeded
pre-migration row and the row's existing `name` backfills correctly into
`text_content`/`translation`; `name_text_content_id`/`description_text_content_id`
resolve to the right `original_text`; `source_ref_id` uniqueness is enforced.

---

### 🔷 5m — Event Causality Bounded Context

**Branch:** `feature/ca-event-causality-bounded-context`

**Added 2026-10-07, picked as one of Phase 5's first tasks alongside `5l` — a hard
prerequisite for `5g`** (`HazardousEventsModule` imports this context's module).
`4f` placed `IEventCausalityRepository` under `app/domains/shared/` as a Shared
Kernel port — reasonable at the time, since it was just a port signature with no
adapter yet. Revisited after researching DDD's actual Shared Kernel definition
(Evans): the pattern is meant for small, non-business-logic shared rules —
`flexibleDateFormat.ts` is the real fit — and explicitly warns to "extract a new
context instead" once business logic accumulates. `event_causality` has its own
table, its own repository, and a genuine business rule (`4f`'s same-tenant/
cross-tenant disclosure split) — the same shape as `validation-workflow`: a
relationship concern shared between Hazardous Events and Disaster Events, owned by
neither, with its own port/adapter/module. Blast radius of the relocation is small —
confirmed via repo-wide grep (2026-10-07): `IEventCausalityRepository` has exactly
one consumer today (`DeleteHazardousEventUseCase`, `4f`), so this is the cheapest
point to fix the placement; it only gets more expensive once Disaster Events' own
CA work adds a second consumer.

**Intent for `/opsx:propose`:**

```
Relocate IEventCausalityRepository.ts and its test from
app/domains/shared/application/ports/ to
app/domains/event-causality/application/ports/ (new bounded context — structural
move only, no behavior change; fix the one consumer import in
DeleteHazardousEvent.ts). Update ADR-009's Shared Kernel section to drop the
now-incorrect implication that this port belongs there (it never named
IEventCausalityRepository explicitly, but should note the context explicitly chose
its own bounded context over Shared Kernel here, for future reference).

Implement DrizzleEventCausalityRepository fulfilling IEventCausalityRepository
against event_causality (pre-existing, no schema change) — countReferences splits
same-tenant vs. cross-tenant counts for a given hazardousEventId + tenantId,
matching the port's existing disclosure-shaping contract (4f): tenantId classifies
each matching row's own other side, it does not filter.

Create EventCausalityModule (NestJS) registering the adapter under an
EVENT_CAUSALITY_REPOSITORY token and exporting that token directly — unlike
NoticesModule's convention of hiding its repository behind use cases, this context
has no use case of its own; other domains (HazardousEventsModule now, Disaster
Events' own CA module later) inject the port directly.
```

**Files touched:**

- `app/domains/event-causality/application/ports/IEventCausalityRepository.ts`
  (moved from `app/domains/shared/application/ports/`)
- `app/domains/event-causality/application/ports/IEventCausalityRepository.test.ts`
  (moved, same)
- `app/domains/event-causality/infrastructure/DrizzleEventCausalityRepository.server.ts`
  (new)
- `app/domains/event-causality/infrastructure/EventCausalityModule.ts` (new)
- `tests/integration/domains/event-causality/DrizzleEventCausalityRepository.test.ts`
  (new)
- `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts`
  (modified — import path only)
- `_docs/decisions/ADR-009-clean-architecture-module-structure.md` (modified)

**Test tier:** unit (relocated port test, unchanged) + PGlite integration — zero
`event_causality` rows resolves `{ sameTenantCount: 0, crossTenantCount: 0 }`; a
same-tenant row counts toward `sameTenantCount`; a cross-tenant row counts toward
`crossTenantCount`, not excluded; both directions (hazardous event as triggering or
triggered side) are counted.

---

### 🔷 5i — DrizzleCausalChainRepository & DrizzleHazardTaxonomyRepository

**Branch:** `feature/ca-he-causal-chain-and-taxonomy-repositories`

**Added 2026-09-24** — split out from `4b`, which originally considered folding these
adapters in directly; reverted to keep the one-intent-at-a-time principle and the
Phase 4 Gate's "zero PGlite/DB dependency" invariant intact with no exceptions. `4b`
already defines both ports' interfaces (`ICausalChainRepository`,
`IHazardTaxonomyRepository`) and consumes them via mocks; this intent is real Drizzle
adapters + PGlite tests only.

**Intent for `/opsx:propose`:**

```
Implement DrizzleCausalChainRepository (fulfilling ICausalChainRepository, 4b) and
DrizzleHazardTaxonomyRepository (fulfilling IHazardTaxonomyRepository, 4b) against
hazardous_event_causality, hazard_driver, and hazard_type_custom_field_definition
(all pre-existing, no schema change).

DrizzleCausalChainRepository.findReachableEdgesFrom(nodeId): a WITH RECURSIVE query
(this codebase's own established shape, per app/db/queries/eventCausalityRepository.ts)
with two things that precedent doesn't provide on its own: (1) a visited-path cycle
guard — hazardous_event_causality's CHECK constraint only blocks the trivial 1-length
self-reference, confirmed not assumed by
tests/integration/db/queries/hazardousEventCausality.test.ts's own "does not block a
multi-hop cycle" test, so a naive recursive query over this table can loop forever
against real (if invariant-violating) data; and (2) a fail-closed row bound
(ADAPTER_ROW_BOUND, deliberately larger than and distinct from the domain layer's
CAUSAL_CHAIN_TRAVERSAL_CAP = 500 — a separate concern, per 3c/4b's own design.md) that
MUST reject (ValidationError) rather than silently return a truncated result if hit —
this is the fix for app/backend.server/models/event/cycles.ts's own
`array_length(cc.path, 1) < 10` bug, which stops silently and reports a normal (if
wrong) result. Detecting "the bound was hit" needs care: only a result row whose path
length equals ADAPTER_ROW_BOUND itself (not ADAPTER_ROW_BOUND - 1) is the ambiguous
one — work through 4b's own design.md Decision 12 for the exact arithmetic before
reimplementing this, an off-by-one here was found and fixed during 4b's proposal
review and is easy to reintroduce.

DrizzleHazardTaxonomyRepository: a plain tenant+id-membership query per method
(WHERE country_accounts_id = tenantId AND id = ANY(ids)), no recursion, no cycle risk.
Both tables already have a country_accounts_id index.

DrizzleCausalChainRepository also implements countEdgesTouching(nodeId) and
deleteCauseEdges(effectId) — both added to ICausalChainRepository in `4f`
(2026-10-07), after this intent's original 2026-09-01 text, which only worked
through findReachableEdgesFrom's recursive-query design in detail.
countEdgesTouching counts every edge touching nodeId as cause or effect in either
direction, not tenant-scoped (matching this port's other methods) — backs
DeleteHazardousEventUseCase's (4f) causal-chain dependent check.

Closes DEF-030 (added 2026-10-07): saveEdge's TOCTOU race — two concurrent callers
can each read the pre-write edge state, both pass their own cycle check, and jointly
write a two-node cycle (or, on a shared effect, both delete-then-insert and leave two
cause edges for one effect). This is a graph-level check-then-act race, not the
single-row lost-update shape 5j fixes — needs a locking or isolation strategy
spanning findReachableEdgesFrom's read and saveEdge's write as one unit (e.g.
SERIALIZABLE isolation, or a row lock on the effect side before the cycle check),
designed here rather than assumed.

Register both as NestJS providers in HazardousEventsModule (5g).
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/DrizzleCausalChainRepository.server.ts` (new)
- `app/domains/hazardous-events/infrastructure/DrizzleHazardTaxonomyRepository.server.ts` (new)
- `tests/integration/db/queries/DrizzleCausalChainRepository.test.ts` (new)
- `tests/integration/db/queries/DrizzleHazardTaxonomyRepository.test.ts` (new)
- `_docs/refactoring-plan/deferred-items-register.md` (update — close `DEF-021`: real
  adapter now exists and is PGlite-tested against real schema, not just asserted
  against a fake; close `DEF-030`: TOCTOU race closed by the locking/isolation
  strategy above)

**Test tier:** PGlite integration. Multi-hop cycle (A causes B, B causes A) seeded via
direct insert still terminates and resolves correctly (visited-path guard); the
`ADAPTER_ROW_BOUND` boundary case is exercised via an injectable bound (constructor
parameter, default `5000`, matching `CAUSAL_CHAIN_TRAVERSAL_CAP`'s own
exported-for-testability precedent) so a test can pass a small bound and seed a
handful of rows rather than 5000 real ones; same-tenant-only inclusion for both
taxonomy methods; a non-existent id is excluded without throwing; an empty `ids` array
resolves an empty set without issuing a query. `countEdgesTouching`: zero edges
resolves zero; an edge where the node is the cause and one where it's the effect
are both counted; `deleteCauseEdges`: removes every row where the given id is the
cause, idempotent on a second call. `DEF-030`: two concurrent `saveEdge` calls
setting `A.causeId=B` and `B.causeId=A` do not both succeed (at most one commits,
the other rejects or waits); two concurrent calls setting different causes on the
same effect do not both land — one wins, the other is rejected, not two surviving
cause edges for one effect.

---

### 🔷 5j — Optimistic Locking for `IWorkflowRepository` (`DrizzleWorkflowRepository` only — see scope note below)

**Resolved 2026-10-12 (see `feature/ca-workflow-optimistic-locking`'s design.md Decision
2):** the paragraph below's "`save()` is an upsert, so the fix extends its existing
`setWhere` guard" plan was superseded during design — `save()` was split into
`insert()` (plain INSERT, unchanged) and `update()` (a plain conditional `UPDATE`,
never an upsert, no insert fallback at all). The no-upsert-fallback property is what
closes the delete/resurrection race described below, not an extended `setWhere` guard.

**Branch:** `feature/ca-workflow-optimistic-locking`

**Added 2026-09-24, closes `DEF-024`.** `3a` accepted this risk knowingly
(`UNIQUE(entityId, entityType)` only guards first-insert races, not lost updates to an
existing row); `4a` gave the port its first real caller, making the race reachable in
practice — two callers racing off the same stale read produce last-write-wins with no
error to either side, e.g. a stale `'return'` silently overwriting an already-`PUBLISHED`
row. `5a`'s own review (2026-10-09) found a second interleaving on this same repository:
`deleteByEntity()` followed by a stale, already-in-flight `save()` silently resurrects
the just-deleted row — a version check alone doesn't catch this, since the row it would
guard no longer exists after delete. **No existing pattern to follow here** — confirmed
via repo-wide grep (2026-09-24): no table anywhere in this codebase has a `version`
column, and no legacy model issues an `updatedAt`-conditioned `UPDATE ... WHERE` for
concurrency control. This is genuinely new ground for the codebase, not an application of
an established convention.

**Scope narrowed 2026-10-12:** fixes `DrizzleWorkflowRepository` only — the identical
race on `IHazardousEventRepository.save()` moves to `DEF-037` (owned by `5d`, no adapter
exists yet to fix). Confirmed against `5a`'s real code, not assumed: `save()` is an
upsert, so the fix extends its existing `setWhere` guard rather than adding a separate
`UPDATE`; `updatedAt` is app-managed with no DB trigger, and `save()`'s signature has no
slot yet for "the previous value to check against"; a zero-row result already means one
thing (Decision 3's entity-mismatch guard) and must not be conflated with the new check.

**Intent for `/opsx:propose`:**

```
Add lost-update protection to DrizzleWorkflowRepository.save() (5a) — a conditional
UPDATE (WHERE id = ? AND updatedAt = ? [the value read before this call's own
transition]) that affects zero rows when another writer has already changed the row
since, distinguishable from "row doesn't exist at all." IWorkflowRepository.save()'s
contract gains a new thrown error (e.g. ConcurrentModificationError extends
ConflictError) for this case. ProcessWorkflowActionUseCase (4a) needs a design
decision on how it reacts: propagate unmodified (simplest, matches its own existing
"errors propagate unmodified" precedent) vs. a bounded retry (re-read, re-apply the
same action, re-save) — the retry option changes 4a's own behavior contract and
needs its own scrutiny, not a default assumption.
```

**Files touched:**

- `app/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.server.ts`
  (modified — `save()`'s conditional UPDATE)
- `app/domains/validation-workflow/application/ports/IWorkflowRepository.ts` (modified —
  document the new thrown error)
- `app/domains/validation-workflow/application/use-cases/ProcessWorkflowAction.ts`
  (modified, if the design decision above chooses retry over propagate-unmodified)
- Tests for all of the above, PGlite integration tier for the repository's own conflict
  detection

**Test tier:** PGlite integration — two sequential `save()` calls against the same row,
the second using a stale `updatedAt`, throws the new error and affects zero rows; a
normal single-writer `save()` still succeeds; `4a`'s own use-case tests updated for
whichever reaction (propagate/retry) the design settles on.

---

### 🔷 5k — Unit-of-Work for Multi-Write Use Cases

**Branch:** `feature/ca-persistence-unit-of-work`

**Added 2026-09-24, closes `DEF-026`.** `4b`'s `CreateHazardousEventUseCase` makes three
sequential, non-transactional writes (`HazardousEvent` → `WorkflowInstance` → causal
edge) with no atomicity — `4b`'s own design.md Decision 5 accepted this explicitly,
choosing a write order that minimizes (not eliminates) the worse failure mode. `4c`'s
`UpdateHazardousEventUseCase` has the same shape (`HazardousEvent` field changes +
possible causal-edge change + possible delegated `RecordSpatialObservationUseCase` call,
all in one submission) and should be covered by the same mechanism, not a second
one-off fix. **A real precedent exists to follow, not invent** — confirmed via
repo-wide grep (2026-09-24): legacy code already wraps multi-table writes in
`tx.transaction(async (tx) => {...})` for exactly this kind of logical operation (e.g.
`app/backend.server/models/event/hazardous_event_create_update.ts:365`,
`app/backend.server/models/event.ts:930/1240`), and `app/db.server.ts`'s `Tx` type is
already threaded as a parameter type through ~95 files across
`app/db/queries/`/`app/backend.server/models/`. This intent applies that same
established convention to the new CA ports, rather than designing a novel abstraction.

**Widened 2026-10-07 to also close `DEF-033` (and the `DeleteHazardousEventUseCase`
clause of `DEF-031`)** — the register originally pointed `DEF-033` at `5f`, but `5f`
only ever implemented a count query, never a transaction; wrapping multi-write
use cases in one transaction is this intent's job, and `4f`'s
`DeleteHazardousEventUseCase` has the same shape as Create/Update: two sequential
writes (`IWorkflowRepository.deleteByEntity` then `IHazardousEventRepository.delete`)
with no atomicity between them. `DEF-033`'s own check-then-delete race (a dependent
row inserted after the counts pass but before `delete()` commits) needs more than
plain `tx.transaction` wrapping — the counts and the delete must run under a locking
or isolation strategy strong enough to prevent that race, not just wrap the writes;
work out the exact mechanism (e.g. `SELECT ... FOR UPDATE` on the target row before
the counts, or `SERIALIZABLE` isolation) as part of this intent's own design, not
assumed here.

**Corrected 2026-10-19 — method names updated to match `5a`/`5d`/`5i`'s actual
implementations, found during this intent's own readiness check.** This text originally
said `save()` for both repositories, written before `5a`/`5d` split that into separate
`insert()`/`update()` methods, and never named `ICausalChainRepository.replaceCauseEdge()`
(added by `5i`, which `UpdateHazardousEventUseCase` actually calls — `saveEdge()` is only
`CreateHazardousEventUseCase`'s call). Scope is unchanged, only the real method names.

**Decided 2026-10-19 (user discussion after this intent's own readiness check) — three
further points, widening scope beyond the paragraph above:**

1. **Nested-transaction mechanics.** Every write method already opens its own internal
   `this.db.transaction(...)`. Threading an external `tx` needs no conditional-skip logic
   — change each to `(tx ?? this.db).transaction(...)`. Drizzle ORM's own docs confirm
   `.transaction()` called on a handle already inside an open transaction becomes a
   `SAVEPOINT`, not a new `BEGIN`, on Postgres — this is documented Drizzle behavior, not
   an assumption.
2. **`saveEdge`/`replaceCauseEdge`'s advisory-lock lifetime changes, deliberately.**
   `pg_advisory_xact_lock` is tied to the real underlying transaction, not a savepoint —
   confirmed against Postgres 17 (this project's own version): a lock acquired after a
   savepoint is released only if that specific savepoint is rolled back; a successful
   `RELEASE SAVEPOINT` does not undo it. So once nested inside Create/Update's outer
   transaction, the lock is held for the whole operation, not just the single edge-write
   — a benign, more-conservative change, not a bug. Note this in design.md; no decision
   needed.
3. **`DEF-033`'s race needs a concrete locking mechanism, and it touches more files than
   listed below.** Confirmed via schema: `disaster_event.hazardous_event_id`,
   `event_causality.triggering/triggered_hazardous_event_id`, and
   `hazardous_event_causality.cause/effect_hazardous_event_id` all FK-reference
   `hazardousEventTable.id` directly. Mechanism: acquire `SELECT ... FOR UPDATE` on the
   target `hazardous_event` row (new port method — `findByIdForUpdate` or equivalent),
   then re-run the three dependent-count queries inside that same transaction before
   deleting. Any concurrent FK-referencing insert takes an implicit `FOR KEY SHARE` lock
   on that row and blocks until our transaction ends — confirmed against Postgres's own
   row-lock-mode documentation. This requires threading `tx` through
   `IHazardousEventRepository.countReferencingDisasterEvents()`,
   `IEventCausalityRepository.countReferences()`, and
   `ICausalChainRepository.countEdgesTouching()` too — not just the five write methods
   named above.
4. **`UpdateHazardousEventUseCase`'s delegated spatial-observation write is included,
   via Option A.** Its third write doesn't call a repository directly — it delegates to
   `RecordSpatialObservationUseCase.execute()`, which calls
   `IHazardousEventRepository.saveSpatialObservation()` (still an unimplemented `5e`
   stub today). Chosen: widen `RecordSpatialObservationCommand` to accept an optional
   `tx`, threaded down to `saveSpatialObservation()` — a first-of-its-kind pattern (no
   existing use case in this codebase accepts a `tx` on its own `execute()`), accepted
   deliberately since the same team picks up `5e` next and can honor the shape it
   establishes now.

**Intent for `/opsx:propose`:**

```
Thread Tx through IHazardousEventRepository.insert()/update()/delete()/
countReferencingDisasterEvents()/findByIdForUpdate() (new), IWorkflowRepository.
insert()/update()/deleteByEntity(), ICausalChainRepository.saveEdge()/
replaceCauseEdge()/countEdgesTouching(), IEventCausalityRepository.countReferences(),
and RecordSpatialObservationUseCase.execute() (via an optional tx on
RecordSpatialObservationCommand) — each gains an optional trailing tx?: Tx parameter
(or, for RecordSpatialObservationCommand, an optional tx field), defaulting to the
module-level dr connection when omitted, matching this codebase's own existing
convention across ~95 files. Repository methods that already open their own
this.db.transaction(...) change to (tx ?? this.db).transaction(...) — Drizzle's
documented savepoint nesting makes this safe with no conditional-skip logic. Wrap:

- CreateHazardousEventUseCase's (4b) and UpdateHazardousEventUseCase's (4c)
  multi-write sequences — including Update's delegated RecordSpatialObservationUseCase
  call — in one this.transactionRunner.run(async (tx) => {...}) call (a new
  ITransactionRunner port injected into each use case, not a direct dr.transaction()
  call — the use case never holds a Drizzle handle; see 5k's own design.md Decision 1),
  passing tx through every call inside it. Does not change either use case's own write
  order or error-propagation contract (4b design.md Decision 5, Decision 8) — only
  makes the existing sequence atomic.
- DeleteHazardousEventUseCase's (4f) sequence in the same way, additionally acquiring
  findByIdForUpdate()'s row lock before re-running the three dependent-count queries
  inside the same transaction, then deleteByEntity()+delete() — closing DEF-033's own
  check-then-delete race via Postgres's FOR UPDATE/FOR KEY SHARE conflict, not just
  transaction-wrapping, and closing DEF-033's compounding note in DEF-031 (a delete()
  failure after deleteByEntity() succeeds can no longer leave a HazardousEvent with no
  WorkflowInstance).

A rolled-back transaction on any failure means the "HazardousEvent with no
WorkflowInstance" and "cause event deleted mid-flight" partial-write scenarios
named in 4b's design.md Decision 5 can no longer occur, for Create/Update/Delete alike.
```

**Files touched:**

- `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.server.ts`
  (modified — `insert()`/`update()`/`delete()`/`countReferencingDisasterEvents()` accept
  optional `tx`; new `findByIdForUpdate()`)
- `app/domains/hazardous-events/infrastructure/DrizzleCausalChainRepository.server.ts`
  (modified — `saveEdge()`/`replaceCauseEdge()`/`countEdgesTouching()` accept optional
  `tx`, built in `5i`)
- `app/domains/event-causality/infrastructure/DrizzleEventCausalityRepository.server.ts`
  (modified — `countReferences()` accepts optional `tx`)
- `app/domains/validation-workflow/infrastructure/DrizzleWorkflowRepository.server.ts`
  (modified — `insert()`/`update()`/`deleteByEntity()` accept optional `tx`, built in
  `5a`)
- `app/domains/hazardous-events/application/use-cases/CreateHazardousEvent.ts` (modified
  — wraps its three writes in one transaction)
- `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.ts` (modified
  — wraps its writes, including the delegated spatial-observation call, in one
  transaction)
- `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.ts`
  (modified — `RecordSpatialObservationCommand` gains an optional `tx` field, threaded
  to `saveSpatialObservation()`)
- `app/domains/hazardous-events/application/use-cases/DeleteHazardousEvent.ts` (modified
  — acquires `findByIdForUpdate()`'s lock, re-runs dependent counts, then wraps
  `deleteByEntity`+`delete` — all in one transaction)
- `_docs/refactoring-plan/deferred-items-register.md` (close `DEF-026`, `DEF-033`;
  update `DEF-031`'s `DeleteHazardousEventUseCase` clause)

**Test tier:** PGlite integration — a forced failure on the second or third write (e.g.
a stubbed rejection) leaves **zero** rows persisted for the whole operation, not a
partial write; a caller retry after a rolled-back failure does not leave an orphaned
row behind (the retry-creates-a-duplicate risk named in `4b` design.md Decision 5
still applies — a new attempt is still a new logical operation — but a _failed_
attempt no longer leaves debris); for Delete, a forced failure on the second write
(`delete()`) after `deleteByEntity()` succeeds leaves the `WorkflowInstance` intact,
not orphaned-deleted; a dependent row inserted concurrently between the counts and
the delete is detected, not silently cascaded away.

---

### 🔷 5n — Cross-Tenant Causal-Chain Access Control

**Branch:** `feature/ca-he-causal-chain-access-control`

**Status update 2026-10-23: design proposed, implementation deliberately paused.** A full
OpenSpec proposal was drafted (readiness-check confirmed no live code path can create a
cross-tenant `hazardous_event_causality` row today, so nothing is at risk in the meantime) and
answers all three questions below, but the actual sharing/access-control requirement is still
undecided at the product level — pending stakeholder/business discussion. Rather than applying
or archiving it, the full proposal is preserved at
`_docs/refactoring-plan/hazardous-events/proposed-solutions/2026-10-23-ca-he-causal-chain-access-control/` for
that future discussion to start from. **Does not block the Phase 5 Gate below** (not in its
blocking-item list) — treat Phase 5 as functionally complete without this. Don't implement the
preserved proposal as-is without first re-confirming its design decisions against whatever the
business actually decides.

**Scheduled into Phase 5, 2026-10-07, closes `DEF-012`.** `2e` deliberately allows
cross-tenant cause/effect links on `hazardous_event_causality` (a real transboundary
hazard need, e.g. Nepal→India floods) but no sharing/access-control mechanism exists
— a tenant can see that a cross-tenant link exists (via `4f`'s dependent-check
disclosure) but today nothing governs who may _view_ the other tenant's linked event
itself. Was previously an unscheduled, watch-for item ("before Phase 3c or Phase 5
builds real access control around this table") — Phase 3c has since passed with no
access-control work; this intent is where it's finally picked up. Runs after `5i`
(needs `DrizzleCausalChainRepository`'s real adapter and queries to wrap).

**Intent for `/opsx:propose`:** genuinely open design work, not an application of an
established convention — confirm via repo-wide grep (no existing cross-tenant
sharing/grant mechanism anywhere in this codebase) before assuming the leading
candidate below is right.

```
Design and implement an access-control mechanism for cross-tenant
hazardous_event_causality links. Leading candidate from 2e's own design.md
Decision 12: explicit per-record sharing grants (Salesforce <Object>Share-style) —
not yet decided, confirm or replace during this intent's own design phase. Must
answer: who can grant a cross-tenant share (the owning tenant only, or either
side), what a grantee tenant can see (the linked event's full detail, or only its
existence), and how this interacts with 4f's existing dependent-check disclosure
(same-tenant count vs. cross-tenant-exists boolean) — does a grant change what that
boolean reveals.
```

**Files touched:** not yet determined — depends on this intent's own design
decisions. At minimum: a new table or column for sharing grants, a port/adapter to
check grant existence, and `ICausalChainRepository`'s (`5i`) queries updated to
respect grants where they gate visibility.

**Test tier:** PGlite integration — a cross-tenant link with no grant is excluded
from whatever access check this intent adds; a granted cross-tenant link is
included; revoking a grant removes access without deleting the underlying link.

---

### 🏁 Phase 5 Gate

`yarn test:run2` fully green. `yarn tsc` clean. All PGlite integration tests for both
modules pass on `dev`, including cross-module resolution (`HazardousEventsModule`
successfully resolving a use case that depends on `ValidationWorkflowModule`'s port).
**Blocking, no exceptions (added 2026-09-24, widened 2026-10-07, widened again
2026-10-12):** `DEF-024`, `DEF-026`, `DEF-033`, and `DEF-037` are all closed — `5j`,
`5k`, and `5d` (for `DEF-037`'s `IHazardousEventRepository` piece, split from `DEF-024`)
land and pass their own PGlite tests before this gate is considered passed. None may be
waved through as "planned but deferred further" once Phase 5 starts; the gate does not
pass with any still open in the register.

---

## Phase 6 — Presentation: New Hidden Route + CSV/API ✅ (Pass 3 breakdown complete, 2026-09-01 — execution not started)

Built fresh, not based on `feature/poc-react-aria-hazardous-event` (decided). Single-track — unlike
Phase 3–5, `validation-workflow` has no presentation surface of its own; it's only ever reached
through HE's own routes/controller via its port. Bigger in scope than Notices' equivalent phase
deliberately: Notices' pilot could defer create/edit/delete UI entirely (read-only pilot, no
existing production UI to eventually retire); HE has a real, currently-paused production UI that
Phase 7's cutover needs a full replacement for, not a partial one.

**UI library decision, confirmed 2026-10-23: React Aria, not PrimeReact — a DELTA-wide mandate, not
an HE-specific choice.** PrimeReact's open-source edition no longer receives updates/maintenance;
every CA-refactored module's presentation layer (HE first, other domains as their own Phase
6-equivalent work begins) uses React Aria instead, going forward. Supersedes this section's
earlier framing (the `feature/poc-react-aria-hazardous-event` rejection above was about not using
that specific HE-only POC branch as a starting point, not about rejecting React Aria itself).
Applies to `6a` onward — Notices' own presentation layer stayed PrimeReact-based (it predates this
decision) and is **not** a precedent for Phase 6's UI component layer, only for its backend
loader/action pattern (`getAppContext().get(...)`, `withRequestContext`, ADR-007). Do not use
`feature/poc-react-aria-hazardous-event` or `spike/react-aria-consumption` as a reference — both
are unrelated exploratory branches; build each intent's components fresh from React Aria's own
docs. **Golden rule, non-negotiable:** every new route must look and behave identically to today's
current legacy HE UI — layout, spacing, fonts, alignment, buttons, styles, and behavior — since
React Aria ships unstyled, this means building custom-styled components that faithfully replicate
the current UI's actual design, using the current legacy pages as the styling source of truth.
These components are meant to become a real, reusable DELTA design system, not one-off per-page
styling — built incrementally (each intent adds only the components it needs, starting with `6a`'s
own), not as a single upfront pass, but with reuse by later Phase 6 intents and future domains in
mind from the start; exact shared location is each intent's own design decision, informed by
existing conventions (e.g. `app/frontend/components`). Legacy, not-yet-migrated UI keeps using
PrimeReact until its own domain's cutover retires it — same Strangler Fig pattern as the rest of
this refactor, not an urgent rip-out. See `design-system-unification-roadmap.md` — its "Pass 1"
PrimeReact-token-extraction plan is superseded for any module moving to React Aria.

**Styling scope, agreed 2026-11-23 (6b), updated 2026-11-26:** design-system unification landed in
PR #848 (`app/design-system/ui/` merged into `app/design-system/components/`; the old HE button is
now `LegacyButton`). HE keeps its legacy styling (the HE legacy-parity components,
`ui-classification: legacy-exempt`) until a dedicated "HE UI upgrade to the unified design
system" iteration (`DEF-068`), which moves all of HE at once. New screens use the design-system
components exported from `app/design-system/components/index.ts`.

### 🔷 6a — Web Route Adapters: List + Detail ✅ (Complete)

**Branch:** `feature/ca-he-route-adapter-read`

**Readiness-check note, 2026-10-23 (`DEF-031`):** `GetHazardousEventByIdUseCase` throws
`NotFoundError` for any event with no `WorkflowInstance` row — true for every event created
before this refactor, until Phase M's backfill runs. Per the dependency graph above, Phase 6
doesn't depend on Phase M, so this intent resolves it directly: make
`GetHazardousEventByIdUseCase`/`UpdateHazardousEventUseCase` degrade gracefully instead
(matching `ListHazardousEventsUseCase`'s existing `workflowStatus: null` pattern), and seed
test data both with and without a `WorkflowInstance` row to cover both states. Exact mechanism
is this intent's own design decision, not pre-decided here.

**Intent for `/opsx:propose`:**

```
Add React Router route files under a new, authenticated, direct-URL-only path (no
nav link, per Invariant 2) — list and detail — as thin adapters, matching Notices'
precedent exactly: loaders resolve ListHazardousEventsUseCase/
GetHazardousEventByIdUseCase from the NestJS application context via
getAppContext().get(...), wrap execution in withRequestContext, throw a structured
ErrorResponse (Response.json) for DomainError, return the use case's result directly
(ADR-007 — no envelope). Each route file stays thin; no business logic inline.
```

**Files touched:**

- `app/routes/$lang+/he-preview+/_index.tsx` (new — list; exact hidden path segment
  TBD at spec time, placeholder here)
- `app/routes/$lang+/he-preview+/$id.tsx` (new — detail)

**Test tier:** PGlite integration — call the exported `loader` directly with a mock
`Request`; verify response shape. E2E Playwright for the rendered pages.

---

### 🔷 6b — HazardousEventErrorBoundary ✅ (Complete)

**Branch:** `feature/ca-he-error-boundary`

**Intent for `/opsx:propose`:**

```
Add HazardousEventErrorBoundary in
app/domains/hazardous-events/presentation/web/HazardousEventErrorBoundary.tsx — mirrors
NoticeErrorBoundary exactly: useRouteError(), narrows on isRouteErrorResponse first,
renders the DomainError message plus a copyable traceId, falls back to a generic
message for a non-Response error. Export as ErrorBoundary from every route in 6a/6c.
```

**Files touched:**

- `app/domains/hazardous-events/presentation/web/HazardousEventErrorBoundary.tsx` (new) —
  `presentation/` was split into `presentation/web/`/`presentation/rest/` ahead of this
  phase (6c cleanup); this is a web-layer adapter, so it belongs under `web/`.
- route files from 6a/6c (update — add `export { ErrorBoundary }`)

**Test tier:** E2E Playwright — force a `DomainError`; verify the boundary renders
with a visible, copyable trace reference.

**Check at propose time:** map a malformed (non-UUID) id — Postgres `22P02` — to not-found across
all he-preview routes; today it errors on create/edit/detail/delete (6l design.md known limitation).

---

### 🔷 6c — Web Route Adapters: Create + Edit ✅ (Complete)

**Branch:** `feature/ca-he-route-adapter-write`

**Intent for `/opsx:propose`:**

```
Add create and edit route files (same hidden path family as 6a) — actions resolve
CreateHazardousEventUseCase/UpdateHazardousEventUseCase, submitting the whole form
(including a spatial-footprint change, which UpdateHazardousEvent internally routes
to RecordSpatialObservationUseCase per 4c) as one request, matching today's actual
single-submission UX. Parent-linking UI reuses the picker's existing tenant-scoped
search (0f confirmed this part already works correctly) but now enforces the delete/
link guards via the use case, not ad hoc route logic.
```

**Files touched:**

- `app/routes/$lang+/he-preview+/new.tsx` (new)
- `app/routes/$lang+/he-preview+/edit.$id.tsx` (new)

**Test tier:** PGlite integration — call exported `action` directly for both create
and edit, including a cycle-closing parent (rejected) and a spatial-footprint change
(delegates to `RecordSpatialObservationUseCase`). E2E Playwright for the full form
submission flow.

---

### 🔷 6d-1 — CSV Import/Export Migration: columns, status, parent, export ✅ (Complete)

**Branch:** `feature/ca-he-csv-migration` · **OpenSpec change:** `ca-he-csv-migration`

**Split, user decision 2026-11-24 (NOD-11):** the original 6d intent was split in two. 6d-1 is
the OpenSpec change above. 6d-2, below, follows it, and gets its own OpenSpec change only after
6d-1 is archived (one active change at a time). The decisions and evidence are in
`openspec/changes/ca-he-csv-migration/design.md`, which moves under `archive/` at archive time.

**Intent for `/opsx:propose` (as proposed and narrowed):**

```
Migrate CSV import/export onto CreateHazardousEventUseCase/UpdateHazardousEventUseCase,
backward compatible with existing users' legacy CSV files and templates. The tenant is
always forced from the uploader's session, never from the file, which reverses 0e
findings 1-3. Legacy HIP ids resolve to the CA taxonomy through its UNIQUE source_ref_id.
Legacy approvalStatus maps to the CA WorkflowInstance status through the domain's own
transitions: admin only for non-draft, no notifications. `parent` maps to the CA cause
link. Export keeps the legacy header and appends `parent`. One transaction per file, all
or nothing. spatialFootprint/attachments columns are accepted and ignored with a notice
until 6d-2.
```

**Files touched:** see the change's proposal.md "Impact". The routes are under
`app/routes/$lang+/_authenticated+/he-preview+/` (`csv-import.tsx`, `csv-export.ts`,
`csv-template.ts`). The path originally listed here (`app/routes/$lang+/he-preview+/`) was wrong:
every he-preview route lives under `_authenticated+`.

**Test tier:** unit, PGlite (including the direct port of the 0e attack scenarios with the
opposite outcome), `test:run3` for interleaving concurrency, DOM, and Playwright E2E.

---

### 🔷 6d-2 — CSV Import/Export Migration: spatial footprint and attachments ✅ (Complete)

**Branch:** `feature/ca-he-csv-migration` · **OpenSpec change:** `ca-he-csv-spatial-attachments`
(built as one intent in two stages, OD-1).

**What shipped (2026-11-26):**

- `spatialFootprint` imports as one CA spatial observation at the import time. Divisions are
  checked against the session tenant (`invalid_division`). `[]` clears the footprint and an
  unchanged footprint records nothing. The comparison mirrors PostGIS output precision, pinned
  against PGlite and the real server.
- `attachments` import as http(s) Links and as references to files the event already holds.
  Removed files are deleted only after the import commits. Under a caller `tx`, Update returns
  `fileKeysToDelete` instead of deleting.
- Export appends `spatialFootprint` and `attachments` in the legacy formats, with the OD-6
  fallbacks. Exported files re-import with every row `unchanged`.
- SA-1: the he-preview create and edit form refuses a non-http(s) Link with a translated field
  error, using the same shared rule as the CSV import.
- Register re-check:
  - DEF-005 is closed for the CA CSV path; the row stays open for the legacy function.
  - DEF-061 is not affected.
  - DEF-064 is handled on the CA side (no client path, no `tenantPath`, deletion after commit);
    the legacy part stays open.

**Intent for `/opsx:propose`:**

```
Extend the 6d-1 CSV import/export to map the legacy `spatialFootprint` and `attachments`
columns, in legacy's own JSON formats. spatialFootprint becomes a tenant-checked CA
spatial observation via RecordSpatialObservationUseCase, inside the import transaction,
targeting the current observation at import time (resolved open decision #8).
attachments become CA attachment rows: http(s) Link items, and File items only as
references to files already on that event (a CSV cannot carry file bytes). Export appends
`spatialFootprint` and `attachments` after `parent`, in the legacy formats, falling back
to legacy geometry/division rows and the legacy attachments jsonb for unmigrated rows.
```

**Decisions already approved (user, 2026-11-24, recorded in 6d-1 design.md "Resolved
decisions, round 2"):**

- **NOD-7, attachments:**
  - Link URLs http/https only, otherwise row error `invalid_attachment_url`;
  - File items only as `existingFile` references to that event's own `fileKey`, otherwise
    `file_reference_not_supported`;
  - a present column replaces the set on update.
- **NOD-8, spatial footprint:**
  - `[]` on update clears the footprint (as legacy), recording an empty observation only when
    the current one is non-empty (the domain allows an empty observation);
  - a new observation only when the content differs;
  - observation time = import time; no new column.
- **NOD-9, export:** fall back to legacy geometry/division rows and the legacy `attachments`
  jsonb when the event has no CA data of that kind (DEF-061).
- **NOD-10:** `spatialFootprint` and `attachments` are appended after `parent`. The trailing
  column check of 6d-1 task 1.5 applies here too.

**Carried-over design** (the pre-split draft's D15/D16, moved here in full; the evidence stays in
6d-1 design.md, "Legacy behaviour observed live, round 2", rows S1-S6 and A1-A5):

- **Formats.**
  - Spatial items use `map_option` `"Map coordinates"`; the geometry comes from `geojson` (a
    Feature, a FeatureCollection or a bare geometry, the same rules as legacy
    `extractGeojsonGeometry`, `event.ts:120-150`).
  - Division items use `"Geographic level"`, with the division id in `geojson.properties.division_id`
    or `division_id`.
  - Attachment items are `{ id, title, tag, file_option: "Link" | "File", url?, file?: { name, content_type } }`,
    parsed by the he-preview form's rules (`parseHazardousEventFormData.server.ts:55-130`).
- **Tenant checks.** Divisions go through `IDivisionRepository.findValidDivisionIds` (5e);
  unknown or other-tenant gives row error `invalid_division`. Legacy checks existence only
  (DEF-005).
- **Deferred file deletion.** `UpdateHazardousEventUseCase` deletes removed attachment files as
  the last step inside its own transaction (`UpdateHazardousEvent.ts:364`). Under the 6d-1
  import's outer transaction, a later row failing would roll the rows back after the files were
  deleted. So when a caller `tx` is given, Update must return `fileKeysToDelete`, and the import
  deletes them after commit. This is a new `update-hazardous-event` requirement for 6d-2. 6d-1
  does not need it, because it never passes `attachments` (`UpdateHazardousEvent.ts:286-294`
  resolves `fileKeysToDelete: []`). Confirmed by the 6d-1 gate 10 review (2026-11-25):
  under a caller `tx`, Update deletes files at savepoint release, before the import commits.
- **Security review.** Legacy stores attachment JSON unvalidated:
  - a `javascript:` link is kept;
  - a File item naming a non-existent temp file is kept as a dangling path;
  - an untenanted empty upload directory is created per row, even for rolled-back rows;
  - the legacy upload helper takes its tenant directory from the client-supplied
    `file.tenantPath` (code-derived, not exploited; DEF-064).

  The CA path must never use a client-supplied path. Promote and delete go through
  `IAttachmentStoragePort` with a server-derived tenant.

- **Geometry.** Check the projection cost of the export's geometry and division aggregation on
  realistic data (EXPLAIN), and that GeoJSON round-trips unchanged.

**Legacy behaviour observed live (2026-11-24):**

- `spatialFootprint` writes the legacy geometry/division tables.
- An empty or invalid `spatialFootprint` cell is a row error ("must be of type valid JSON").
- `[]` clears the footprint.
- Neither `spatialFootprint` nor `attachments` is exported.
- A JSON object instead of an array in `attachments` is silently dropped.

**Test tier:**

- unit, for both legacy-JSON mappers in both directions;
- PGlite: import/export with an other-tenant division; an unchanged footprint records nothing;
  a rolled-back import deletes no files (a fake storage port); deletion after commit;
- E2E: a legacy file with a footprint and a Link attachment.

---

### 🔷 6e — ApiKeyAuthGuard ✅ (Complete)

**Branch:** `feature/ca-he-api-key-auth-guard`

**Intent for `/opsx:propose`:**

```
Add ApiKeyAuthGuard implementing NestJS CanActivate alongside modular guard architecture
in app/infrastructure/guards/ (authn/, authz/, types/) with facade re-export in
app/domains/hazardous-events/presentation/guards/index.ts. Implements composite
ApiKeyOrSessionAuthGuard and PermissionsGuard (RBAC @RequirePermission), hydrates
req.role, and resolves legacy DEF-002 in app/backend.server/models/api_key.ts
(`if (!key || key.length === 0)`). Throws UnauthorizedException (401) for missing or
invalid X-Auth header and ForbiddenException (403) for insufficient role permissions.
```

**Files touched:**

- `app/infrastructure/guards/authn/ApiKeyAuthGuard.server.ts` (modular authn guard)
- `app/infrastructure/guards/authn/SessionAuthGuard.server.ts` (modular authn guard)
- `app/infrastructure/guards/authn/ApiKeyOrSessionAuthGuard.server.ts` (composite authn guard)
- `app/infrastructure/guards/authn/index.ts` (authn barrel export)
- `app/infrastructure/guards/authz/RequirePermission.ts` (@RequirePermission decorator)
- `app/infrastructure/guards/authz/PermissionsGuard.server.ts` (RBAC authorization guard)
- `app/infrastructure/guards/authz/index.ts` (authz barrel export)
- `app/infrastructure/guards/types/AuthenticatedRequest.ts` (request contract with role)
- `app/infrastructure/guards/types/index.ts` (types barrel export)
- `app/infrastructure/guards/index.ts` (root guard facade)
- `app/domains/hazardous-events/presentation/guards/index.ts` (domain presentation re-export)
- `app/backend.server/models/api_key.ts` (fixed DEF-002: return 401 on empty array lookup)

**Test tier:** Unit & PGlite integration — `tests/unit/backend.server/models/apiKeyAuth.test.ts`
(DEF-002 fix), `tests/integration/guards/ApiKeyAuthGuard.test.ts`,
`tests/integration/guards/ApiKeyOrSessionAuthGuard.test.ts`, and
`tests/integration/guards/PermissionsGuard.test.ts` (all 21 tests green).

---

### 🔷 6f — `/api/v2/hazardous-events` REST Controller

**Branch:** `feature/ca-hazardous-events-rest-controller`

**Depends on:** 5g (`HazardousEventsModule` wired into DI), 6e (`ApiKeyAuthGuard`), 6n (before
`PUT /:id` and `POST /:id/spatial-observations` ship: both use cases enforce the edit lock
themselves after 6n, and a locked event returns 403; `DELETE /:id` with an API key uses the
status-only delete rule decided 2026-12-01, see 6n; refused writes (403) are not logged, per
ADR-004 and as on the web routes, decided 2026-12-03)

**Merged to `dev` 2026-12-03 (PR #866), before 6n.** 6n's release prerequisites below therefore
apply to this API now. Its delete rule still uses the key owner's role, not the status-only rule
decided 2026-12-01; to be agreed with 6f's author.

**Checkpoint before `GET /:id` ships (`DEF-031`):** Confirmed satisfied in 4b/5b —
`GetHazardousEventByIdUseCase` handles missing `WorkflowInstance` rows gracefully (`workflowStatus: null`),
degrading cleanly rather than throwing `NotFoundError` for legacy unmigrated events.

**Intent for `/opsx:propose`:**

```
Add HazardousEventsController as a NestJS @Controller('hazardous-events') guarded
by ApiKeyAuthGuard (6e) — six endpoints: GET / (ListHazardousEventsUseCase), GET
/:id (GetHazardousEventByIdUseCase), POST / (CreateHazardousEventUseCase), PUT /:id
(UpdateHazardousEventUseCase), DELETE /:id (DeleteHazardousEventUseCase — a
dependent-reference conflict maps to 409, per the unified check from 4f), and POST
/:id/spatial-observations (RecordSpatialObservationUseCase, the endpoint that
actually exposes the optional observationTime field for historical/backfill writes
— resolved open decision #8; a duplicate observationTime without confirmReplace
also maps to 409). countryAccountsId comes from the API key (6e), never the payload
— matching add.ts/upsert.ts's existing, correct pattern, not CSV's broken one.
zod + nestjs-zod for validation (DELTA's established library, matching Notices'
precedent, not class-validator), @nestjs/swagger + patchNestJsSwagger() for OpenAPI
at /api/v2/docs. Response shape per ADR-007 (plain resource on success, no
envelope) — the legacy { ok, res: [...] } shape does not carry over.
```

**Files touched:**

- `app/domains/hazardous-events/presentation/HazardousEventsController.server.ts` (new)
- `app/domains/hazardous-events/presentation/dto/HazardousEventIdParam.ts` (new)
- `app/domains/hazardous-events/presentation/dto/CreateHazardousEventRequest.ts` (new)
- `app/domains/hazardous-events/presentation/dto/UpdateHazardousEventRequest.ts` (new)
- `app/domains/hazardous-events/presentation/dto/RecordSpatialObservationRequest.ts` (new)
- `app/domains/hazardous-events/presentation/dto/HazardousEventResponseDto.ts` (new)
- `app/domains/hazardous-events/presentation/dto/index.ts` (new)
- `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts` (update — registered controller, guards, middleware)
- `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts` (new — 20 integration tests)

**Test tier:** Integration — NestJS supertest in `tests/integration/domains/hazardous-events/HazardousEventsController.test.ts`:
all 20 tests green covering each endpoint's happy path and status code (200/201/204); spoofed `countryAccountsId` in payloads discarded;
`DELETE` on dependent events returning 409 with dependent details; duplicate `observationTime` returning 409 or 201 with `confirmReplace: true`;
unauthenticated requests returning 401; missing `EditData` returning 403; `/api/v2/docs-json` serving valid OpenAPI schemas.

> **Migration note, not a spec concern:** the known low-volume external customers on
> today's `/api+/hazardous-event+/` routes need advance notice of both the URL and
> response-shape change (resolved open decision #5) before this replaces those
> routes — a rollout/comms task, not part of this intent's own scope.

---

### 🔷 6g — Analytics Rewrite: `effectDetails.ts` / `geographicImpact.ts` (`DEF-008`)

**Branch:** `feature/ca-he-analytics-rewrite`

**Pulled into Phase 6, 2026-10-23** (previously "Phase 6 or 7, not yet decided").
`getEffectDetails` is uncallable today by anyone, regardless of input (dead `spatialFootprint`
references left over from `59f4558e`'s column removal), and separately maps its
`specificHazardId` filter to `hipTypeId` instead of `hipHazardId` (copy-paste bug). Decided in
Phase 0's audit: rebuild cleanly against the new `hazard_type`/`hazard_cluster`/
`specific_hazard` schema, don't patch dead code against the legacy HIP hierarchy.

**Intent for `/opsx:propose`:**

```
Rewrite effectDetails.ts and geographicImpact.ts's getDisasterRecordsForDivision
against the new hazard_type/hazard_cluster/specific_hazard schema — drop the dead
(table as any).spatialFootprint references entirely (the columns they selected no
longer exist) and correct the specificHazardId-to-hipTypeId mapping bug by
rebuilding the filter against the new schema's own fields, not by patching the old
mapping. mostDamagingEvents.ts already has neither bug — confirmed clean, not in
scope. Re-verify the Phase 0 audit's own characterization-test assumption from
scratch before reusing it: the "sibling hazard excluded" case was assumed to be the
pre-fix Red case, but hipTypeId/specificHazardId are different id namespaces that
likely never collide, so "matching hazard included" is more probably the one that's
actually broken.
```

**Files touched:**

- `app/backend.server/models/analytics/effectDetails.ts` (rewritten)
- `app/backend.server/models/analytics/geographicImpact.ts` (rewritten —
  `getDisasterRecordsForDivision` only)

**Test tier:** PGlite integration — both filters against the new schema, re-derived
characterization scenarios (not copied from the Phase 0 audit's own assumption, per above).

---

### 🔷 6h — List Page Filters ✅ (Complete)

**Scheduled immediately after `6a`, 2026-10-26** — run before `6b`/`6c`/etc. despite the letter.
**Narrowed 2026-10-27**: total-count and the record-status legend, originally scoped here, moved
into `6a` itself once `6a`'s own manual review pulled in numbered pagination (which needs the same
total-count query) — see `6a`'s own design.md. Only the filter bar itself remains here. Surfaced
during `6a`'s own manual review: the legacy list page's filter bar was never scoped into `6a` at
all (confirmed via grep — zero mentions anywhere in `6a`'s proposal/design/tasks), not a disclosed
cut. Assessed by `6a`'s own implementer as too large to bolt on: the legacy `hazardevent-filters.tsx`
component is 594 lines with 11 distinct filter inputs, including a cascading
hazard-type→cluster→specific-hazard combobox with live search; `ListHazardousEventsUseCase.execute()`
has no filter support anywhere in the application or repository layer; and none of the needed
design-system form primitives (select, combobox, date-range picker, checkbox) exist yet in
`app/design-system/components/` (only `Table`/`TableColumn`/`TableRow`/`TableCell`/`Link` do).

**Open question, flagged 2026-10-27:** `6a`'s `@theme` block (`app/styles/all.css`, design.md
Decision 8) stayed inline rather than a dedicated theme file, deliberately deferred until the
token set "grows large enough" — this intent's new form primitives will likely add enough tokens
to cross that threshold. Evaluate extracting a dedicated theme file as part of this intent's own
design, rather than defaulting to more inline growth.

**Layering guidance, researched 2026-10-26, binding unless this intent's own design finds a
reason to deviate:** same split as `6a`'s pagination — presentation parses/validates the URL
query into a typed filter object and renders the inputs; the use case takes that typed object
as part of its query input; the repository adapter is the only layer that turns it into real
`WHERE`/`JOIN` clauses. Reusable, logic-free input primitives (`Select`, a searchable `Combobox`,
`DateRangePicker`, `Checkbox`) belong in `app/design-system/components/`, same bar as `6a`'s own
primitives; the actual filter _composition_ (which fields, wired to `ListHazardousEventsQuery`)
stays HE-owned in its own `presentation/` folder, since the fields themselves are domain-specific
and other domains' future filters won't share them. Legacy's own precedent only half-commits to
this: a shared `Filters` shell exists (`app/frontend/components/list-page-filters.tsx`) but
`hazardevent-filters.tsx`/`list-page-disasterevents-filters.tsx`/`DisasterRecordsFilter.tsx` each
roll their own form instead of composing on it — don't copy that part.

**Intent for `/opsx:propose`:**

```
Add filtering (hazard type, cluster, specific hazard search, date range, recording
organization, hazardous-event status, record status, "view my records"/"pending my
action") to ListHazardousEventsUseCase and its repository query, matching the legacy
filter set in app/frontend/events/hazardevent-filters.tsx exactly. Build whatever new
design-system form primitives this needs (select, combobox with live search,
date-range picker, checkbox) as additions to app/design-system/components/, same
reusable-across-domains bar as 6a's own primitives — not HE-owned, not one-off.
```

**Files touched:** not yet determined — depends on this intent's own design decisions
(repository filter-clause shape, how the cascading combobox's live search is implemented).
At minimum: `ListHazardousEventsUseCase`, `IHazardousEventRepository`/its Drizzle adapter,
`HazardousEventListPage.tsx`, several new `app/design-system/components/` primitives.

**Test tier:** PGlite integration — each filter dimension narrows results correctly, filters
compose (AND, not OR), an empty result set renders cleanly; unit tests for the new design-system
primitives, matching `6a`'s own precedent.

---

### 🔷 6i — Attachments: Clean Architecture Rebuild (`DEF-054`) ✅ (Complete)

**Branch:** `feature/ca-shared-attachments-module`

**Surfaced during `6c`'s own Gate 10 follow-up investigation, 2026-10-30; scoped with the human
2026-11-05.** Confirmed by reading source directly, not assumed: `6c`'s `hazardousEventAttachmentTable`
(a normalized child table, columns `id`/`title`/`fileKey`/`fileName`/`fileType`(`NOT NULL`)/
`fileSize`(`NOT NULL`)) cannot represent what the reused legacy widget
(`app/frontend/attachmentsFormView.tsx`/`ContentRepeater`) actually submits:
`{title, tag, file_option: "File"|"Link", file: {name, tenantPath, content_type}, url}`. Every real
attachment is silently filtered out by `parseHazardousEventFormData.server.ts`'s `isAttachmentProps()`
before reaching the use case — total, silent data loss on every save, not a missing-feature gap.
Separately (not previously flagged): `hazardousEventAttachmentTable` is never populated from or
read against legacy's own `hazardousEventTable.attachments` JSONB column either, so a legacy-created
event's real attachments are invisible through the CA read path too.

**Decisions resolved with the human, 2026-11-05 (do not re-litigate in this intent's own design —
build to these):**

- **No anti-corruption-layer bridge needed.** Investigated directly: HE's attachments are not read
  anywhere outside HE's own detail/edit pages — not CSV export (explicitly excluded,
  `csv_export.ts:36`), not the REST API, not analytics, not content-picker configs, not Disaster
  Events' own linker. Unlike `DEF-055`'s HIP crosswalk (seven real external consumers), this gap has
  none — confirmed, not assumed.
- **Legacy-data backfill is explicitly out of scope** — a separate team's Phase M deliverable, not
  this intent's.
- **Schema**: reshape `hazardousEventAttachmentTable` to mirror legacy's real capability — add `url`,
  add `tag`, make the file-specific columns nullable, and add an explicit `type` discriminator
  (`pgEnum`, values `"File"`/`"Link"`, matching legacy's own `file_option` exactly) enforced by a
  `check()` constraint mirroring the existing precedent at
  `app/drizzle/schema/eventCausalityTable.ts`'s `event_causality_triggering_entity_fk_check` (a
  discriminator-paired mutual-exclusivity check already proven in this codebase, not a new pattern).
- **Keep the table domain-specific, not one shared physical table.** Legacy itself already splits
  this exactly the right way: `ContentRepeaterUploadFile`/`PreUploadFile`/`FileViewer` are already
  domain-agnostic shared infrastructure, while the attachment _data_ lives in each domain's own
  column. Carry that split forward — one shared module owns the port + file-storage mechanics
  (local disk, confirmed via `BASE_UPLOAD_PATH` in `app/utils/paths.ts` — no S3/cloud client
  anywhere), each domain keeps its own metadata table with its own real foreign key (no polymorphic
  owner column — preserves Postgres FK integrity, consistent with this codebase's own conventions).
- **Flagged for Disaster Events' own future migration, not this intent's problem**: DE's existing
  attachments system (`DisasterEventAttachmentRepository`-backed, a separate table from the
  JSONB-column pattern) is narrower than what's being built here — no Link-type, no tags, its own
  10MB total-size cap. Folded into `DEF-013`'s existing entry (not a new deferred item) rather than
  tracked here.

**Intent for `/opsx:propose`:**

```
Build a new, dedicated shared module (app/domains/shared/attachments/ or similar —
this intent's own design decides the exact path) owning the attachment file-storage
port and its local-disk adapter, reusing the same physical storage mechanics legacy's
own ContentRepeaterUploadFile/PreUploadFile/FileViewer already implement (domain-
agnostic already; do not reinvent file I/O that already works and is already shared).
Reshape hazardousEventAttachmentTable to add url/tag columns, an explicit
type ("File"/"Link") discriminator enum, nullable file-specific columns, and a
check() constraint enforcing type-correct field population (same pattern as
eventCausalityTable's existing discriminator-paired check). Fix
parseHazardousEventFormData.server.ts's attachment parsing to accept the widget's
real output shape instead of silently dropping it. Wire CreateHazardousEventUseCase/
UpdateHazardousEventUseCase to the new shape. Legacy's own UI widget, upload routes,
and on-disk storage layout do not change at all — this is a faithful Clean
Architecture rebuild of the write path CA's own schema currently can't represent,
not a redesign of user-visible behavior.
```

**Files touched:** not yet determined for the shared module's own exact path/file
breakdown — this intent's own design decides it. At minimum: a new shared
`app/domains/shared/attachments/` (or equivalent) module (port + local-disk adapter),
`app/domains/hazardous-events/infrastructure/hazardousEventAttachmentTable.ts`
(reshaped, migration), `app/domains/hazardous-events/domain/HazardousEvent.ts`'s
`HazardousEventAttachmentProps` type, `parseHazardousEventFormData.server.ts`,
`CreateHazardousEvent.ts`/`UpdateHazardousEvent.ts`'s attachment composition,
`DrizzleHazardousEventRepository.server.ts`.

**Test tier:** PGlite integration — a real `ContentRepeater`-shaped payload (File-type
and Link-type, with and without a tag) persists correctly and round-trips on read,
matching the pre-existing integration test's gap (DEF-054's own text: today's test
hand-constructs an already-correctly-shaped fixture, never exercising the real
widget's actual output — this intent's own tests must not repeat that mistake).
Unit tests for the new shared module's port/adapter. E2E Playwright exercising the
real `AttachmentsFormView` widget end-to-end (upload a file, add a link, save, reload,
confirm both are still present) — the UI-level proof this bug is actually fixed, not
just the parsing layer.

---

### 🔷 6j — Audit Log Write-Replication (Shared) ✅ (Complete)

**Branch:** `feature/ca-shared-audit-log`

**Surfaced by explicit user direction, 2026-11-07**, while comparing the CA detail page against
legacy's — the detail page's missing "Audit log history" section (`DEF-058`) led to tracing when
and what legacy actually writes to its `audit_logs` table, so CA code can keep recording into
that same existing schema rather than building a new one.

**Confirmed by reading the real (non-dead-code) legacy write path directly** —
`app/backend.server/models/event.ts` (not the orphaned `app/backend.server/models/event/`
directory, `DEF-001`) and the shared `app/backend.server/handlers/form/form.ts`:

- **Create** (`hazardousEventCreate`): only if `fields.createdByUserId` is set —
  `action: "Create hazardous event"`, `oldValues: null`, `newValues` the inserted row. Not
  awaited, not part of the insert's own transaction.
- **Update** (`hazardousEventUpdate`): only if `fields.updatedByUserId` is set —
  `action: "Update hazardous event"`, `oldValues` the full pre-update row (fetched via `SELECT`
  before the update), `newValues` the updated row. Same not-awaited, outside-the-transaction
  pattern.
- **Delete** (`formDeleteWithCountryAccounts`, generic across every domain's delete route, not
  HE-specific code): `action: "delete"` (lowercase, inconsistent with Create/Update's
  human-readable phrasing — legacy's own quirk, not something to silently "fix" without a
  decision), `oldValues` the pre-delete row, no `newValues`. Awaited, but still after the
  delete's own transaction commits, not inside it.
- **Workflow status transitions** (submit/validate/publish/return —
  `hazardousEventUpdateApprovalStatus*` in `event.ts`, called from
  `approvalStatusWorkflowService.ts`): **zero audit logging today** — confirmed via a full grep
  of `app/services/`. Legacy has no audit trail at all for status changes.
- Every legacy call site also leaves `audit_logs.country_accounts_id` null — the column exists
  but nothing populates it, today, anywhere.

**Decisions resolved with the human, 2026-11-07/11 (do not re-litigate in this intent's own
design — build to these):**

- **Create's audit row double-JSON-encodes `newValues`** (`JSON.stringify(insertedHazardousEvent)`
  passed into `logAudit()`, which itself also `JSON.stringify()`s it) — confirmed as an
  unintentional legacy quirk, not a deliberate shape (Update's own call passes the raw object,
  single-encoded). **CA writes it correctly, single-encoded** — a deliberate, confirmed deviation
  from legacy's literal byte shape on this one field, not a parity requirement.
- **CA's audit write happens inside the same transaction as the record change it documents** —
  deliberate improvement over legacy's weaker not-awaited/outside-transaction pattern: the audit
  row and the record change succeed or fail together, no risk of an orphaned audit row or a
  committed change with no log.
- **Workflow transitions (submit/validate/publish/return) get audit-logged too** — a deliberate
  improvement over legacy's own gap, not scoped out to match it.
- **The new write hook for transitions goes directly into the shared
  `ProcessWorkflowActionUseCase`** (`app/domains/validation-workflow/application/use-cases/
  ProcessWorkflowAction.ts`), not an HE-specific layer — it already has everything a hook needs
  (`command.entityId`/`command.entityType`/`command.actingUserId`, `existing`/`saved` instances,
  `fromStatus`/`toStatus`), the exact same shape `notificationPort.notify()` already consumes.
  Benefits DE/disaster_records for free once they migrate, avoiding the same promote-later debt
  `DEF-052` already flags for this use case's lack of an extension point. Key by `command.entityType`→
  the legacy table name / `command.entityId` (NOT the `workflow_instance` row's own id) — matching
  Create/Update/Delete's own convention of keying by the underlying record, so querying
  `audit_logs` by one HE record's id returns its _entire_ history (create, update, delete, submit,
  validate, publish, return) in one place. A `notify()`-style failure (logged, not propagated,
  Decision 8 precedent already established there) is the right default here too — do not let an
  audit-write failure block a transition that already succeeded.
- **`country_accounts_id` is populated going forward** — pure additive correctness; CA's own use
  cases already have `tenantId` in scope everywhere this write happens, and nothing today queries
  or filters on this column, so populating it changes no existing behavior.
- **The write port is a new shared module**, `app/domains/shared/audit-log/` (exact path/file
  breakdown is this intent's own design decision) — not embedded in HE first. `audit_logs` is
  already a domain-agnostic, cross-cutting mechanism in legacy (used for `hazardous_event`,
  `disaster_event`, `user`, etc. today) — a textbook generic subdomain, same reasoning already
  applied to `6i`'s attachments module, not the embed-then-promote-later pattern used for
  `INotificationPort`/`IValidatorCandidateRepository`.
- **No new table, no migration.** `app/drizzle/schema/auditLogsTable.ts` already exists exactly as
  needed (`table_name`/`record_id`/`user_id`/`action`/`old_values`/`new_values`/`timestamp`/
  `country_accounts_id`) — this intent only adds a CA-side port + adapter writing into it.

**Intent for `/opsx:propose`:**

```
Build a new shared app/domains/shared/audit-log/ module (exact path/file
breakdown this intent's own design decides) owning an IAuditLogPort (e.g.
record(tableName, recordId, userId, action, oldValues, newValues,
countryAccountsId)) and a Drizzle-backed adapter writing into the existing,
unchanged app/drizzle/schema/auditLogsTable.ts -- no new table, no migration.
Wire CreateHazardousEvent/UpdateHazardousEvent/DeleteHazardousEvent to call it
inside the same transaction as their own write, matching legacy's action
strings ("Create hazardous event"/"Update hazardous event"/"delete") except
writing newValues correctly single-encoded (legacy's Create-path double-encode
is a confirmed bug, not reproduced). Add a new audit-write hook directly inside
the shared ProcessWorkflowActionUseCase.execute(), firing for every transition
(submit-validation/validate/publish/return/submit-draft/direct-validate/
direct-publish), keyed by command.entityType/command.entityId (not the
workflow_instance row's own id), with action strings this intent's own design
chooses (no legacy precedent exists for these -- legacy logs none of them
today). A write failure must not block the transition it documents (same
tolerated-degradation precedent as notify()'s own DEF-023/Decision 8). Populate
country_accounts_id on every write going forward (currently always null in
legacy). No UI work in this intent -- DEF-058 (the detail page's own missing
"Audit log history" section) is a separate, larger read-side gap, tracked on
its own, not solved here.
```

**Files touched:** not yet determined for the shared module's own exact path/file breakdown —
this intent's own design decides it. At minimum: a new shared `app/domains/shared/audit-log/`
module (port + adapter), `app/domains/hazardous-events/application/use-cases/
{Create,Update,Delete}HazardousEvent.ts` (new audit-write call inside each's existing
transaction), `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`
(DI wiring), `app/domains/validation-workflow/application/use-cases/ProcessWorkflowAction.ts`
(new audit-write hook alongside the existing `notify()` call).

**Test tier:** PGlite integration — each of Create/Update/Delete writes exactly one correctly-shaped
`audit_logs` row inside the same transaction as its own record change (including a rollback
scenario: a failing record write leaves no audit row either). Unit tests for the new shared
module's port/adapter. A `ProcessWorkflowActionUseCase` test per transition action confirming an
audit row is written with the right `table_name`/`record_id`/`action`, and that an audit-write
failure doesn't block the transition's own success (mirroring the existing `notify()`-failure
test precedent).

---

### 🔷 6k — Detail Page Rebuild: Audit Log + Legacy Layout Parity (`DEF-058`, `DEF-059`) ✅ (Complete)

**Branch:** `feature/ca-shared-audit-log` (continues on `6j`'s branch, not a new one — user
direction, 2026-11-12: raise the phase6 PR only once the audit log is fully visible on CA's page).

**`DEF-058`**: legacy's detail page renders an "Audit log history" section from `audit_logs`; CA's
`HazardousEventDetailPage.tsx` has none. **`DEF-059`**: legacy's `HazardousEventView` now delegates
to a new `HazardousEventReviewStep.tsx` (dev commit `3688c596`) — `Card`-sectioned, with a live
Leaflet spatial-footprint map and a shared `AuditLogHistory` component — superseding the flat
layout `ca-he-route-adapter-read`'s Decision 9 captured. CA's page still mirrors that stale
snapshot.

**Combined deliberately** (user direction): legacy's new layout already has the audit-log section
built in as one of its cards, so fixing `DEF-058` against the current flat layout first would mean
rebuilding that section again the moment `DEF-059`'s rebuild replaces the whole page. One pass
builds every section, audit log included, directly into its final shape.

**Not pre-resolved**: this intent's own first step is a live, section-by-section ground-truth
capture of `HazardousEventReviewStep.tsx` against CA's current page, same rigor as the original
Decision 9 — not assumed from a partial read.

**Intent for `/opsx:propose`:**

```
Rebuild HazardousEventDetailPage.tsx to match legacy's current HazardousEventReviewStep.tsx
layout, not the stale flat-list layout ca-he-route-adapter-read originally captured. First
step: a live ground-truth capture of the real legacy page (Card sections and their order, the
Leaflet spatial-footprint map, the shared AuditLogHistory component, the shared
parseAttachments usage) -- read the component and compare against the live rendered page, not
assumed. Add the audit log history section as part of this same rebuild (a new read-only
query against audit_logs by table_name/record_id -- 6j already wrote the table, no new write
path needed). Keep using the design-system Table/TableColumn/TableCell components (Decision 7a)
wherever they fit the new Card structure, rather than copying legacy's PrimeReact Card markup
verbatim. DEF-057's spatial-footprint picker gap is separate and already tracked -- a live map
view for an existing observation is in scope here; a new picker/editor widget is not.
```

**Files touched:** not yet fully determined — the ground-truth capture decides the exact
breakdown. At minimum: `HazardousEventDetailPage.tsx` (rebuilt), `HazardousEventDetailDto.ts`/
`GetHazardousEventById.ts` (new audit-log read), a new read-only query against `6j`'s
`auditLogsTable` (no migration), `locales/en/hazardous-events.json`.

**Test tier:** PGlite integration for the new audit-log query. Presentation tests for the rebuilt
page. Visual/UX parity (Gate 9) is mandatory — live side-by-side against legacy's actual rendered
page, given this is purely a presentation rebuild.

---

### 🔷 6l — List Page: Delete Event Row Action ✅ (Complete)

**Branch:** `feature/ca-he-delete-action` (cut from `feature/he-ca-phase6`, 2026-11-23)

**Confirmed gap, not scoped by any prior Phase 6 intent (2026-11-18).** Legacy's row-level
delete, confirmed via `app/frontend/components/data-collection/ActionLinks.tsx:41-87`: a
`canDeleteDataCollectionRecord(userRole, approvalStatus)`-gated `HazardousEventDeleteButton`
(`app/frontend/components/delete-dialog.tsx`, a PrimeReact `ConfirmDialog` Yes/No confirmation)
posting to `${route}/delete/${id}`, handled by
`app/routes/$lang+/hazardous-event+/delete.$id.tsx` via the shared
`createDeleteActionWithCountryAccounts` handler, which also cleans up attachment files on
delete. CA's `HazardousEventListPage.tsx`/`HazardousEventListActions.tsx` have no delete
action at all (confirmed via grep — zero matches for "delete" in either file). This is not a
documentation gap: no sub-item from `6a` through `6k` ever scoped wiring a delete action into
the CA list page's UI. The backend itself is NOT a gap — `DeleteHazardousEventUseCase`
(Phase `4f`) already exists and is complete: dependent-checks (Disaster Event references,
Event Causality, Causal Chain), attachment-file cleanup, and audit logging are all already
implemented and tested. This intent is presentation-layer only.

**Re-validated against code, 2026-11-23 (before propose):**

- Legacy exposes delete **only** as the list-row action — its detail page
  (`ViewComponentMainDataCollection`) renders no delete control, so the list row is the whole UI
  scope.
- The row actions live in `HazardousEventListPage.tsx`'s actions cell (Edit/View icons), not in
  `HazardousEventListActions.tsx`, which is only the page-level "Add new event" button.
- Legacy gates delete with `canDeleteDataCollectionRecord`, which differs from Edit's gate
  (`isStatusAwareEditBlocked`): admin/data-validator may delete in any status; data-collector only
  outside published/validated/waiting-for-validation. Legacy's server action checks only `EditData`
  — the status rule is UI-only. Decide at propose time whether CA enforces it server-side too, and
  how it maps onto CA `Status` (and a null workflow status).
- `DeleteHazardousEventUseCase`'s `ConflictError`s (dependents, including `DEF-044`'s outgoing
  `event_relationship` case) need a user-visible message on the list page, not a raw error.

**Intent for `/opsx:propose`:**

```
Add a Delete row action to HazardousEventListPage.tsx's actions cell, gated as legacy's
canDeleteDataCollectionRecord (not the Edit gate), with a confirmation step before
submitting (matching legacy's own Yes/No ConfirmDialog UX, built with this page's own
design-system components, not a PrimeReact import). Wire a new route action (or extend an existing one) that
resolves DeleteHazardousEventUseCase from the NestJS application context via
getAppContext().get(...), following the same action pattern as he-preview's other
mutating routes. No new backend logic — DeleteHazardousEventUseCase already handles
dependent-checks, attachment cleanup, and audit logging.
```

**Files touched (expected, confirm at propose time):**

- `app/domains/hazardous-events/presentation/web/HazardousEventListPage.tsx` (modified — row
  actions cell)
- A new or extended route action under `app/routes/$lang+/_authenticated+/he-preview+/`
- Tests for the new action and the confirmation UX

**Test tier:** PGlite integration for the route action (including a dependent-blocked delete
attempt, matching `DeleteHazardousEventUseCase`'s own existing `ConflictError` cases).
Presentation test for the confirmation step. Visual/UX parity (Gate 9) required — this is the
same class of presentation gap that `6k` needed several correction rounds to close; use the
visual-parity-reviewer tooling once built, not just computed-style inspection.

---

### 🔷 6m — Detail Page: Workflow Approval Actions (`DEF-053`)

**Branch:** `feature/ca-he-detail-workflow-actions` (proposed; not yet created)

**Added to Phase 6 by user decision, 2026-11-23** — `DEF-053`'s trigger says edit is not complete
across every status until this exists. Legacy's detail view
(`app/frontend/components/data-collection/View.tsx`) offers the reviewer actions
`submit-validate` ("Validate record"), `submit-publish` ("Validate and publish record") and
`submit-reject`/`submit-return` ("Return record", with a comment and return-assignee picker via
`returnAssigneeOptions`), shown by `approvalStatus`. The CA detail page (`6k`) has none of these.
`ProcessWorkflowActionUseCase` is already wired into `new.tsx`/`edit.$id.tsx` through
`composeWorkflowAction.server.ts` (`6c`), but only for the form's own draft/submit/direct
shortcuts — no detail-page route action calls it.

**Intent for `/opsx:propose`:**

```
Add legacy's detail-page workflow actions (validate, validate-and-publish, return with
comment and assignees) to the CA hazardous-event detail page, gated by role and current
workflow status as legacy does, built with design-system components (no PrimeReact).
Wire a route action on he-preview's detail route that resolves ProcessWorkflowActionUseCase
via getAppContext().get(...), reusing 6c's composeWorkflowAction pattern. Legacy visual and
behaviour parity (Gate 9).
```

**Check at propose time:** how "Return record" maps onto CA `Status` given `DEF-022` (no
`reject()` transition, `REJECTED` unreachable), and how the return-assignee picker relates to
`DEF-049` (no CA validator-assignment concept). Both may constrain or split this intent.
Also check moving the status-aware authorization check inside the use-case transaction for
edit and delete together; today it runs just before (6l design.md known limitation).

**Files touched (expected, confirm at propose time):**

- `app/domains/hazardous-events/presentation/web/HazardousEventDetailPage.tsx` (modified)
- `app/routes/$lang+/_authenticated+/he-preview+/$id.tsx` (modified — action)
- Tests for the route action and the action UI

**Test tier:** PGlite integration for the route action (each transition, permission-denied,
invalid-status); presentation tests for the action UI; Playwright E2E for a validate/publish
and a return; Gate 9 visual parity against legacy's detail view.

---

### 🔷 6n — Status-only edit lock enforced inside `UpdateHazardousEventUseCase` ✅ (Complete)

**Branch:** `feature/ca-he-use-case-edit-lock` (created 2026-12-02 from `feature/he-ca-phase6`)

**OpenSpec change:** `ca-he-use-case-edit-lock` (proposed 2026-12-02, archived 2026-12-04).

**Decisions at proposal review (2026-12-02):**

- **Two status reads in `UpdateHazardousEventUseCase`:** a fail-fast check before the transaction
  (the 403 comes before validation errors, like `DeleteHazardousEventUseCase`), and the
  authoritative check inside it.
- **Folded in: CSV row error in a race.** If the use case refuses a locked event during CSV import,
  the row error is `not_editable`, not `status_not_permitted` / `approvalStatus`.
- **Folded in: `RecordSpatialObservationUseCase` checks the lock too.** 6f's
  `POST /:id/spatial-observations` calls it directly, so without this an API key could change a
  published event's footprint.
- **Known limitation, deferred:** a workflow transition that commits after the in-transaction read
  still lets the edit commit. The result is "edit, then transition", a valid serial order with no
  data lost. Fully closing it needs a `FOR SHARE` locking read, to be decided together with delete
  and 6m's transitions. The roadmap's earlier "closes the edit half of 6l's limitation" overstated
  this: 6n closes the route-to-write gap and narrows the rest.

**Added 2026-12-01 by user decision, from the DE/DR roadmap's 3c research.** Scheduled after the
DE/DR planning is done and **before DE/DR refactoring starts**. Must also land before 6f ships
`PUT /:id`.

**Why:** the approval lock is enforced only by its callers, not by the use case. The callers of
`isStatusAwareEditBlocked` are the `he-preview` edit route (via `requireStatusAwareEditPermission`)
and the CSV import (`importRowPolicy.ts`). `UpdateHazardousEventUseCase` does not check it, so a new
entry point bypasses the lock unless it remembers to add the check. 6f's REST controller is that
entry point: it calls the use case with an API key, and the current rule
(`isStatusAwareEditBlocked(role, status)`) needs a role that API keys don't have.

**Research basis:** the DE/DR roadmap's 3c section (2026-11-30). Tenant ownership is checked where
the resource is loaded. Role permission (`EditData`) stays at the edge. The approval lock is a
state rule, so it lives in the domain and is answered the same way for every caller. The split
gives the same result as today because only data-collector, data-validator and admin hold
`EditData`, and for them the current rule is "status not locked".

**Intent for `/opsx:propose`:**

```
Split HE's edit lock into its two concerns and enforce the state part inside the use case.
(1) In validation-workflow's domain, next to WorkflowInstance (the owner of Status), add a pure
status-only rule: SUBMITTED, APPROVED and PUBLISHED are edit-locked; anything else, or no workflow
instance, is not. No role input. (2) UpdateHazardousEventUseCase loads the workflow status for the
event (inside its existing transaction, so this also closes the edit half of 6l design.md's known
limitation: the check runs just before the transaction today) and throws AuthorizationError when
locked, for every caller. (3) application/editPolicy.ts isStatusAwareEditBlocked keeps its
signature for the list page and the CSV import but delegates its status part to the new domain
rule; its role part (data-viewer) stays, and the EditData gate stays at the route edge. Web route,
list page and CSV import behaviour unchanged. Parity test: for every role x Status,
roleHasPermission(role, "EditData") && !locked(status) equals the current
isStatusAwareEditBlocked result negated, for every role that holds EditData.
```

**Out of scope — delete:** `isStatusAwareDeleteBlocked` is role-dependent by design (admin and
data-validator may delete in any status; data-collector only DRAFT / REVISION_REQUESTED /
REJECTED), so it cannot become status-only for web users. **API-key deletes (decided 2026-12-01,
shared with the DE/DR roadmap's decision 11):** an API key has no role, so 6f's `DELETE /:id`
refuses anything not in DRAFT / REVISION_REQUESTED / REJECTED. Tell 6f's owner before 6f ships
delete.

**Files touched (expected, confirm at propose time):**

- `app/domains/validation-workflow/domain/` — status-only lock rule + test (new)
- `app/domains/hazardous-events/application/use-cases/UpdateHazardousEvent.ts` (+ test)
- `app/domains/hazardous-events/application/editPolicy.ts` (delegate the status part)
- Added at proposal review: `RecordSpatialObservation.ts` (+ test), `HazardousEventsModule.server.ts`
  (inject the workflow lookup into it), `application/csv/importRowPolicy.ts` (race error code)

**Test tier:** unit (domain rule, parity table, use case refusing a locked event with a fake
repository); PGlite integration (use case inside a real transaction); existing `he-preview` edit
route and CSV import tests stay green unchanged.

**Coordinate with:** 6f's owner (another team member).

**Scope added during implementation (2026-12-03):** a corrupt workflow row is refused instead of
read as "no status"; after 6f merged, the lock also covers adding and deleting attachments, and API
errors carry the request's trace id. Details are in the OpenSpec change.

**🚧 Hard prerequisites before HE cutover or any release of the v2 API (from 6n):**

1. Count the `workflow_instance` rows that break any `WorkflowInstance.create()` rule, per status, on
   real data, and run a repair agreed with the Phase M owner. Migrations `20261015100122` and
   `20261026185058` can leave such rows. 6n refuses to edit them (500).
2. Close the gap where legacy approval writers update `hazardous_event` but not `workflow_instance`.
   Until then a record published in the legacy UI can look editable to the lock, and one returned
   there can stay locked.
3. Fix the attachment lost update (6f's author): an update reinserts every attachment from a list read
   before its transaction, so a concurrent attachment add can vanish and a delete can come back.

**Must-fix tests for the next intent:** `UnifiedSinglePortServer`,
`settingsService.languagePersistence` (zh), `checkDesignSystem` (prototype-evidence),
`HazardousEventDivisionListDialog.dom`, `access-management.dom`, `api-keys.dom`,
`system-settings.dom`, `countryAccountService.clone`. The first three also fail alone; the others
time out only in the full run.

---

### 🏁 Phase 6 Gate

`yarn test:run2` fully green. `yarn tsc` clean. E2E Playwright passes for the full
web-route lifecycle (list → detail → create → edit → delete). REST API integration tests
pass against PGlite. The new route is reachable only by direct URL, confirmed absent from
any nav component (Invariant 2).

---

## Phase 7 — Sign-off, Cutover, and Cleanup ✅ (Pass 3 breakdown complete, 2026-09-01 — execution not started)

**Depends on both Phase 6's gate and Phase M's sign-off gate** — cutover assumes the new
implementation works end-to-end _and_ the real data behind it is already validated, not that
either happens as part of this phase. Every deletion below follows this project's standing
file-deletion caution: confirm nothing else live still references a file before removing it, don't
assume from a grep alone.

### ⬜ 7a — Sign-off Gate Check

**Scope:** Verify Phase 6's gate (E2E green, REST API integration tests green, new route
confirmed absent from nav) and Phase M's gate (migration validator: zero unresolved
discrepancies on the full dataset, human sign-off recorded) have both actually passed — not
re-run them, just confirm the recorded state — before any irreversible step below proceeds.

---

### ⬜ 7b — Web/Nav Cutover

**Branch:** `feature/ca-he-web-cutover`

**Scope:**

```
Add the new route to primary navigation (it was direct-URL-only per Invariant 2
until now); retire the old web routes (hazardous-event+/edit.$id.tsx, $id.tsx,
new.tsx, csv-import.tsx, the old list page) after confirming no other live feature
imports them.
```

**Files touched:**

- `app/frontend/*` nav component (update — add new route's nav entry, remove old)
- Old `hazardous-event+/*` route files (deleted)

**Test tier:** E2E Playwright — the nav link reaches the new route; the old URLs
either redirect or 404 cleanly, not silently 500.

---

### ⬜ 7c — API Cutover

**Branch:** `feature/ca-he-api-cutover`

**Scope:**

```
Retire the old /api+/hazardous-event+/ routes — gated on confirmation that the
known low-volume external customers (flagged in Phase 6, resolved open decision
#5) have migrated to /api/v2/hazardous-events, not purely mechanical. Coordination
step, not a code change to schedule blindly.
```

**Files touched:**

- Old `api+/hazardous-event+/{add,update,upsert,list,fields,_index,csv-import-example}.ts`
  (deleted)

**Test tier:** Manual/coordination verification (customer confirmation), then a
final check that the old routes are actually gone, not just deprecated in docs.

---

### ⬜ 7d — Dead Code Removal

**Branch:** `feature/ca-he-dead-code-cleanup`

**Scope:**

```
Delete app/backend.server/models/event.ts (the old model layer, now fully
superseded) and app/backend.server/models/event/ (the orphaned split directory —
already confirmed unreachable since Phase 0's cross-cutting finding, this is the
"once the new domain module replaces event.ts itself" moment that finding
explicitly deferred to). Also delete: getRequiredAndSetToNullHipFields/
hip_hazard_picker.ts (resolved open decision #6 — dead once event.ts is gone);
hazardousEventUpdateApprovalStatus (confirmed dead, zero callers, in 0c);
validation_workflow.ts (confirmed dead, part of the same orphaned directory). Also
delete Phase 0's own characterization test files
(tests/integration/db/models/hazardousEvent*.test.ts, 7 files) — their job (pinning
old behavior precisely enough to inform this refactor) is complete; they'd fail to
even import once event.ts is gone, and every finding they produced is already
captured in this roadmap and the audit findings doc, not lost by removing the tests
themselves.
```

**Files touched:**

- `app/backend.server/models/event.ts` (deleted)
- `app/backend.server/models/event/` (deleted, entire directory)
- `app/backend.server/models/hip_hazard_picker.ts` (deleted)
- `app/backend.server/models/validation_workflow.ts` (deleted)
- `tests/integration/db/models/hazardousEvent*.test.ts` (deleted, 7 files)

**Test tier:** `yarn tsc` clean after deletion (confirms nothing else imports the
removed files); `yarn test:run2` green (confirms no other test depended on them).

---

### ⬜ 7e — Schema Cleanup (drops deferred under Invariant 2) + `hazardousEventTable` Relocation

**Branch:** `feature/ca-he-schema-cleanup`

**Scope:**

```
Drop what's now superseded, following the same two-step shape as the disaster-event
assessment normalization precedent (migrate first, drop later, never combined):
hazardousEventTable's old hipHazardId/hipClusterId/hipTypeId columns (replaced by
specificHazardId); the vestigial spatial_footprint jsonb column (found during the
dev sync — already unused before this refactor, unrelated to Phase M's migration,
confirmed safe to drop here); hazardousEventGeomTable/hazardousEventDivisionTable
(replaced by hazardous_event_spatial_observation); the jsonb attachments column
(replaced by the new attachment table). HE's own rows in eventRelationshipTable —
verify no other consumer depends on this table before dropping it entirely, not
just HE's rows, since this check wasn't part of Phase 0's scope.

Also physically relocate app/drizzle/schema/hazardousEventTable.ts itself to
app/domains/hazardous-events/infrastructure/hazardousEventTable.ts (pure file move +
import-path update, no DB change — see "Legacy file disposition" near the top of this
document for why this table, specifically, is the one legacy file that needs this and
none of its siblings do). Bundled into this same step rather than done earlier because
7d has just deleted the only remaining consumers that would otherwise need a second,
throwaway import-path update (the old event.ts / hazardous_event_create_update.ts), and
because this step already touches this file's contents to drop the legacy columns —
one pass, not two. Update every surviving import path across the new domain code
(DrizzleHazardousEventRepository.ts and anything else under
app/domains/hazardous-events/ that imports it) to the new location. This also finally
turns tests/integration/db/testSchema/hazardousEventTable.ts from a hand-duplicated
mirror (flagged as a recurring manual-sync cost in 2i's design.md Decision 7) into a
genuine one-line re-export, matching every other table's testSchema file.

Also resolve two column-level questions surfaced during 2j's readiness check, both deliberately
left open until this step rather than guessed at during Phase 2: (1) hazardousEventTable carries
three distinct status-shaped columns — the plain status column (NOT NULL, default 'pending',
unclear original purpose), approvalStatus (workflow_instance now owns this concept exclusively
per 2a), and hazardousEventStatus (nullable, forecasted/ongoing/passed, genuinely live today via
the hazard event list filter and form) — decide which of these the new implementation actually
needs going forward and drop the rest, rather than carrying all three indefinitely. (2)
nationalSpecification and most of this table's other text columns (startDate, endDate,
description, chainsExplanation, magniture, recordOriginator, dataSource) use the zeroText()
pattern (NOT NULL, default '') purely to avoid null-handling in old application code, not because
"" is a meaningful value — reconsider whether these should become genuinely nullable once the old
model layer (7d) no longer depends on them never being null, per Invariant 3 (DB constraints are
defense-in-depth, not a substitute for domain-layer rules).
```

**Files touched:**

- `app/drizzle/migrations/<timestamp>_drop_legacy_hazardous_event_columns.sql` (new)
- `app/drizzle/schema/hazardousEventTable.ts` → `app/domains/hazardous-events/infrastructure/hazardousEventTable.ts` (moved)
- `app/domains/hazardous-events/infrastructure/DrizzleHazardousEventRepository.ts` and any
  other new-domain-code importer (updated — new import path)
- `tests/integration/db/testSchema/hazardousEventTable.ts` (rewritten — hand duplicate
  becomes a one-line re-export)

**Test tier:** `yarn tsc` clean (Drizzle schema types updated to match, and confirms no
stale import path was missed); PGlite integration — new implementation's full test suite
still green against the post-drop, post-move schema.

---

### ⬜ 7f — ADR-002 Date Precision Migration (`DEF-028`)

**Added 2026-10-01, surfaced during `4c`'s readiness check.** ADR-002 already decided this
exact question for `startDate`/`endDate`-shaped fields — `TIMESTAMPTZ` (UTC anchor) + a
`TEXT` precision enum (`YEAR`/`YEAR_MONTH`/`DATE`/`DATETIME`), EDTF/ISO-8601-2-aligned — and
names `hazardous_event` as the migration's own trigger (ADR-002 Consequences). Still
unimplemented: the table is still plain `TEXT`. Distinct from `4c`'s own narrow `DEF-020`
fix (format-validating the existing string comparison, not changing the column type).
Also distinct from, but related to, `7e`'s own open question about whether
`startDate`/`endDate`'s `zeroText()` `NOT NULL DEFAULT ''` pattern should become nullable —
the precision enum supersedes that question for these two columns specifically, since the
`TIMESTAMPTZ` anchor is always set to a known value once precision is tracked separately.

**Branch:** `feature/ca-he-date-precision-migration`

**Scope:**

```
Add event_start_precision/event_end_precision TEXT enum columns
(YEAR|YEAR_MONTH|DATE|DATETIME) alongside hazardousEventTable's startDate/endDate,
migrate TIMESTAMPTZ (backfilling precision from the existing TEXT values' own
granularity — a year-only "2015" backfills precision=YEAR, anchor
2015-01-01T00:00:00Z), update HazardousEvent.create()'s own validation and
comparison logic to use the new typed Date + precision pair instead of raw
strings, and update any form/display logic that renders these fields to respect
the precision flag (show only the fields the user knows, per ADR-002's own
table). Luxon dependency evaluation (ADR-002 Consequences) belongs here too, not
assumed available already.
```

**Files touched:**

- `app/drizzle/migrations/<timestamp>_add_hazardous_event_date_precision.sql` (new)
- `app/domains/hazardous-events/infrastructure/hazardousEventTable.ts` (modified — new
  columns, assuming `7e`'s relocation already landed; otherwise the pre-relocation path)
- `app/domains/hazardous-events/domain/HazardousEvent.ts` (modified — `startDate`/`endDate`
  become typed `Date` + precision pair, not raw strings)
- Any presentation-layer form/display code rendering these fields (updated for precision-aware
  rendering)

**Test tier:** PGlite integration — backfill correctness per precision level; domain-layer
unit tests — comparison/validation logic for each precision level, matching ADR-002's own
sorting rule ("year-only records sort to January 1st of that year").

---

### 🏁 Phase 7 Gate — Refactor Complete

Old implementation fully retired (web, API, model layer, dead code). Schema cleanup landed.
`yarn test:run2` fully green, `yarn tsc` clean, on `dev`. The new `/api/v2/hazardous-events` and
new web route are the only implementation — no dual-write, no hidden-route flag, Invariant 2's
"expand-only until cutover" constraint no longer applies because cutover has happened.

---

## Dependency graph (phase-level)

```
Phase 0 (behavior audit + characterization tests) ──────┐
Phase 1 (CA scaffold: hazardous-events                  │
         + validation-workflow modules, this branch) ───┼──► Phase 2 (schema — reviewed ✅)
                                                        │          │
                                                        │          ├─────────────────────┐
                                                        │          ▼                     ▼
                                                        └────► Phase 3 (domain      Phase M (data
                                                               entities + ports,     migration: backfill,
                                                               both modules)         validator agent,
                                                                   │                 rollback — runs in
                                                                   ▼                 parallel with 3–6)
                                                              Phase 4 (use cases,        │
                                                                   both modules)         │
                                                                   │                     │
                                                                   ▼                     │
                                                              Phase 5 (repository +      │
                                                                   module wiring)        │
                                                                   │                     │
                                                                   ▼                     │
                                                              Phase 6 (presentation:     │
                                                                   route + CSV/API)      │
                                                                   │                     │
                                                                   ▼                     ▼
                                                              Phase 7 (sign-off, cutover, cleanup)
                                                              — requires BOTH Phase 6 AND Phase M's
                                                                sign-off gate
```

Phase 0 is complete, Phase 2 is no longer blocked (ER diagram reviewed 2026-08-21), and every
decision carried forward from Phase 0 is now resolved (2026-09-01, see below). Every phase, 2
through 7 plus M, has a completed Pass 3 breakdown as of 2026-09-01 — no 🧱 stubs remain anywhere
in this document. Execution itself is pending only the current PR
(`feature/ca-hazardous-events-scaffold` → `dev`) landing; Phase 2 and Phase M can then proceed in
parallel with each other, since Phase M needs only the schema and existing production data, not
Phase 3–6's own output. Pass 3 replaced each stub with a Notices-style intent breakdown (branch,
`/opsx:propose` text, files touched, test tier) — note `validation-workflow` and
`hazardous-events` are two separate intent tracks from Phase 2 onward, not one, and Phase M is its
own, non-OpenSpec track alongside both.

---

## Open decisions carried forward

**Resolved (2026-08-21, ER diagram review):**

1. ~~`eventRelationshipTable` → `eventCausalityTable` unification~~ — **decided: not in scope.**
   HE's new causality table replaces `eventRelationshipTable` only.
2. ~~Is `validation_workflow.ts` genuinely HE-only?~~ — **superseded, and independently confirmed
   by Phase 0 (0c/0g).** The dead file was HE-only; its live replacement,
   `handleApprovalWorkflowService`, is already generic and already called for `disaster_event` and
   `disaster_records` today — see the Invariant 1 call-out above. The target design formalizes
   existing sharing, not new sharing.
3. ~~Hazard-type vs. specific-hazard field-definition level~~ — **decided: hazard_type, settled,
   not to be re-opened.**
4. ~~Naming inconsistencies (casuality/hazard_event_hazard_driver/country_account_id/hazard_driver
   FK)~~ — **fixed at the source**, confirmed in the updated `.drawio`.

**Resolved (2026-09-01, engineering + PM decisions — closes every remaining open decision):**

5. ~~New `/api/v2/hazardous-events` REST surface vs. migrating the existing
   `/api+/hazardous-event+/` routes in place~~ — **decided: new `/api/v2/hazardous-events` NestJS
   controller**, matching Notices' pattern, not an in-place migration. The "few, rarely-used
   customers" reality changes the calculus the Notices precedent alone didn't settle — low
   migration cost, and it's the right moment to gain proper versioning, i18n, and traceability
   (ADR-004) that the legacy routes never had. Two things ride along with this, deliberately, not
   as afterthoughts: (a) the response shape moves to the standard ADR-003/ADR-007 convention
   (plain resource on success, enveloped only on error) — the legacy `{ ok, res: [...] }` shape
   confirmed in `add.ts` does **not** carry over; (b) today's surface is incomplete
   (`add`/`update`/`upsert`/`list`/`fields` only — **no `getById`, no `delete`**, confirmed via
   directory listing) — Phase 6 builds full CRUD, not a 1:1 port. Both changes get communicated to
   the known customers ahead of cutover.
6. ~~Where shared HIP-hierarchy validation logic lives post-refactor~~ — **decided: nowhere in the
   new HE domain module; the question's premise doesn't survive Phase 0's audit.**
   `getRequiredAndSetToNullHipFields` is **not actually shared with disaster-record** — confirmed
   its only callers are HE's own files. Disaster-record has its own, separate, and **internally
   duplicated twice** (`validate()` and `disasterRecordsUpdate` each have their own inline copy)
   implementation, which is also more thorough than HE's (it does live DB lookups to verify the
   hazard/cluster/type chain actually matches; HE's version only checks for gaps). None of this
   matters going forward: the new `specific_hazard_id`-only schema (Phase 2, Section A)
   structurally eliminates the precondition for HE. `getRequiredAndSetToNullHipFields` retires as
   dead code at cutover with zero disaster-record impact. Disaster-record's own duplication is
   filed as a discovered, out-of-scope finding for whenever DR's own refactor starts.
7. ~~DB-level cycle-prevention constraint vs. app-layer depth-10-capped check~~ — **decided:
   app-layer, but the algorithm itself gets fixed, in Phase 3.** A true DB-level cycle guarantee
   needs a write-time trigger running a recursive query — a genuinely new, more complex mechanism
   with no existing precedent anywhere in this codebase (the superficially-similar
   `eventCausalityTable` CHECK constraints are entity-type/FK-shape checks, not cycle prevention —
   corrected from this doc's earlier framing). 0b's proof that a full-length cycle silently
   persists today is a bug in the _algorithm_ (a naive depth cap instead of real path-membership
   detection), not proof the app layer is the wrong place. Fix: track visited node IDs in the
   recursive CTE and stop on a repeat, with the depth value repurposed as a high runaway-query
   safety cap (e.g. 500), not the detection mechanism itself. The one gap this doesn't close — two
   concurrent requests racing to create a cycle simultaneously — is accepted as low-probability
   given this isn't a high-concurrency write path. **Confirmed still the accepted answer for `4b`
   (2026-09-25):** `CreateHazardousEventUseCase`'s own cycle check (`findReachableEdgesFrom` +
   `assertCausalLinkDoesNotCreateCycle`) has the identical TOCTOU gap — two opposite-direction
   link requests could each pass their own check before either write commits. Not a new risk
   needing its own decision; the same acceptance applies, now with a second concrete instance.
8. ~~How CSV import/export and the existing API map onto the new time-series
   `hazardous_event_spatial_observation` model~~ — **decided: current/latest observation by
   `observation_time` (not insertion order) is the default read everywhere — UI, CSV export, and
   the API's default read with no `observationTime` supplied all share one query.** The API alone
   gets an **optional** `observationTime` field on write, for historical/backfill cases; CSV stays
   current-only (no new column) since nothing points to a real need there yet. A duplicate
   `observationTime` submitted via the API returns **409 Conflict** with the existing observation
   in the response body — not a silent overwrite — and requires an explicit `confirmReplace: true`
   resubmission to actually replace it, the same two-round-trip pattern HTTP's own `If-Match`
   optimistic-concurrency mechanism uses. Since CSV never supplies `observationTime`, it can never
   hit this conflict at all.
9. ~~Publishing silently overwrites the original validator's attribution~~ — **decided (PM):
   option (a), conditional backfill — direct publish stays allowed.**
   `hazardousEventUpdateApprovalStatusPublish`'s new equivalent only backfills
   `validatedByUserId`/`validatedAt` from the publisher **when those fields are still empty** (a
   record published directly, with no prior separate validation, is auto-marked validated using
   the publisher's own identity). When a record was already validated by a different user earlier,
   that original attribution is preserved, never overwritten by the publisher's. No state-transition
   guard is added blocking direct publish — that path is confirmed legitimate, not a bug to close
   off.

No open decisions remain blocking Pass 3. The next decision point is whatever Pass 3's own intent
breakdown surfaces once work on it starts.

---

## Architectural decisions informing this plan

Reused from the Notices pilot, not re-decided:

| ADR                                   | Decision most relevant here                                                      |
| ------------------------------------- | -------------------------------------------------------------------------------- |
| ADR-001 (multilingual strategy)       | JSONB i18n fields; locale resolution chain for the new API surface               |
| ADR-002 (timezone handling)           | All new timestamp columns declared `{ withTimezone: true }` inline               |
| ADR-003 (error handling architecture) | `DomainError` hierarchy; `ErrorResponse` envelope; per-domain `ErrorBoundary`    |
| ADR-004 (logging and traceability)    | `ILogger` port; `AsyncLocalStorage` request context; `traceId` in every log line |
