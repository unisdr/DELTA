# Disaster Events + Disaster Records — current schema and aggregate map

Step 4 of the DE + DR refactor planning (2026-11-30). This is the **current** schema on `dev`
(`app/drizzle/schema/`), mapped onto the aggregates of the `disaster-events` bounded context. It is not a
redesign: the refactor keeps every table and column as is (see the scope rule in
[disaster-events-records-bounded-context.md](../../refactoring-plan/disaster-events/disaster-events-records-bounded-context.md)).

- **Picture:** [disaster-events-er-diagram.png](disaster-events-er-diagram.png). **Editable:**
  [disaster-events-er-diagram.drawio](disaster-events-er-diagram.drawio).
- **Full relationship list, including shared reference data:** the Mermaid diagram at the end.

The picture and the `.drawio` file show key columns only (PK, FKs, tenant, approval, attachments, import id).
Links to shared reference data (sector, asset, division, organization, categories, assessment type,
declaration status, response type, country accounts) appear as `ref:` columns instead of lines.

## Aggregate map

Decision: **small aggregates**. Each sub-entity that users and the API create, edit and delete on its own
is its own aggregate and references its parent by id. A root keeps only the parts that are always saved
with it.

| Aggregate                           | Tables                                                                                                                                                    | Parent (by id)       | Notes                                                                                                                                                                               |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **DisasterEvent** (root)            | `disaster_event`, `event` (supertype row), `disaster_event_division`, `disaster_event_geom`, `disaster_event_attachment` (+ files), `disaster_event_link` | –                    | Tenant column. Causal links are written through the `event-causality` context. `*_calc` cost columns belong to the cost projection, not this aggregate; the `*_override` columns do |
| DisasterEventAssessment             | `disaster_event_assessment`, `disaster_event_assessment_sector`, `disaster_event_assessment_attachment` (+ files)                                         | DisasterEvent        | DB cascade from the event                                                                                                                                                           |
| DisasterEventDeclaration            | `disaster_event_declaration`, `disaster_event_declaration_attachment` (+ files)                                                                           | DisasterEvent        | DB cascade from the event                                                                                                                                                           |
| DisasterEventResponse               | `disaster_event_response`, `disaster_event_response_attachment` (+ files)                                                                                 | DisasterEvent        | DB cascade from the event                                                                                                                                                           |
| **DisasterRecord** (root)           | `disaster_records` (JSONB `attachments`), `disaster_records_division`, `disaster_records_geom`                                                            | DisasterEvent (link) | Tenant column. Owns the record→event link (both the DR and DE forms write it today)                                                                                                 |
| Damages                             | `damages` (JSONB `attachments`), `damages_division`, `damages_geom`                                                                                       | DisasterRecord       | No DB cascade from the record; deleted by the application                                                                                                                           |
| Losses                              | `losses` (JSONB `attachments`), `losses_division`, `losses_geom`                                                                                          | DisasterRecord       | Same                                                                                                                                                                                |
| Disruption                          | `disruption` (JSONB `attachments`), `disruption_division`, `disruption_geom`                                                                              | DisasterRecord       | Same                                                                                                                                                                                |
| NonEconomicLoss                     | `noneco_losses`                                                                                                                                           | DisasterRecord       | Same                                                                                                                                                                                |
| SectorRelation                      | `sector_disaster_records_relation`                                                                                                                        | DisasterRecord       | Same                                                                                                                                                                                |
| HumanEffects (one per record)       | `human_dsg`, `deaths`, `injured`, `missing`, `affected`, `displaced`, `human_category_presence`                                                           | DisasterRecord       | Same; the five effect tables reference `human_dsg` without cascade                                                                                                                  |
| HumanEffectsConfig (one per tenant) | `human_dsg_config`                                                                                                                                        | –                    | Tenant column. Read by HumanEffects                                                                                                                                                 |

**Inside the context, not aggregates:**

- **Event cost projection:** writes `disaster_event.*_calc` from Damages, Disruption and SectorRelation
  data (current triggers kept; see the gaps in the deferred register).
- **Approval rules:** two domain services. A DisasterEvent can't be validated/published without an
  approved linked record; the last approved record of an approved event can't be deleted.
- **Parent guard:** one reusable check that a parent exists in the session tenant and is not
  approval-locked. Every child aggregate uses it. This is where security gaps G15 (lock), G18 (create
  ownership) and inventory §10.3 (list filters) are fixed.

**Other contexts (not owned):** `event_causality` (event-causality), `entity_validation_assignment` /
`entity_validation_rejection` (validation-workflow, linked by `entity_id` + `entity_type`, no FK),
`hazardous_event` (hazardous-events).

## Schema facts the repositories must respect

- **Tenant columns exist only on `disaster_event`, `disaster_records` and `human_dsg_config`.** Every other
  table is tenant-scoped only through its parent, so every child read and write must go through the
  parent guard.
- **DE side cascades, DR side doesn't.** Everything under `disaster_event` is `ON DELETE CASCADE`. Under
  `disaster_records`, the breakdown, sector-relation and human-effects tables have no delete rule, so
  deleting a record must delete those aggregates first, as `deleteAllDataByDisasterRecordId` does today.
  Their division/geom tables do cascade from their own parent.
- **`disaster_records.disaster_event_id` has no delete rule.** Deleting an event must unlink its records
  first (current behaviour).
- **`disaster_event.id` references `event.id` without cascade.** Creating an event writes both rows;
  deleting an event leaves the `event` row behind today (gap G10 / DEF-075, kept as is).
- **The legacy columns stay:** `disaster_event.hazardous_event_id`, `disaster_event.disaster_event_id`
  (self, no action) and `legacy_data` JSONB. They are still written and read today.
- **Two attachment models stay:** normalized tables plus files on the DE side, and JSONB `attachments`
  on the DR side. Unifying them is a deferred schema option.

## Mermaid

```mermaid
erDiagram
    event {
        uuid id PK "supertype shared with hazardous_event"
    }
    disaster_event {
        uuid id PK, FK "= event.id (no cascade)"
        uuid country_accounts_id FK "TENANT (cascade)"
        uuid hazardous_event_id FK "legacy HE ref (no action)"
        uuid disaster_event_id FK "legacy parent, self (no action)"
        uuid recording_organization_id FK "+ tenant, composite"
        text approval_status "approval fields"
        numeric costs_calc_and_override "4 x _calc + 4 x _override"
        text api_import_id "unique per tenant"
    }
    disaster_event_division {
        uuid disaster_event_id FK "cascade"
        uuid division_id FK "ref: division"
    }
    disaster_event_geom {
        uuid disaster_event_id FK "cascade"
    }
    disaster_event_attachment {
        uuid id PK
        uuid disaster_event_id FK "cascade"
    }
    disaster_event_link {
        uuid id PK
        uuid disaster_event_id FK "cascade"
    }
    disaster_event_assessment {
        uuid id PK
        uuid disaster_event_id FK "cascade"
        uuid assessment_type_id FK "ref: assessment_type"
    }
    disaster_event_assessment_sector {
        uuid disaster_event_assessment_id FK "cascade"
        uuid sector_id FK "ref: sector"
    }
    disaster_event_assessment_attachment {
        uuid disaster_event_assessment_id FK "cascade"
    }
    disaster_event_declaration {
        uuid id PK
        uuid disaster_event_id FK "cascade"
        uuid declaration_status_id FK "ref: declaration_status"
    }
    disaster_event_declaration_attachment {
        uuid disaster_event_declaration_id FK "cascade"
    }
    disaster_event_response {
        uuid id PK
        uuid disaster_event_id FK "cascade"
        uuid response_type_id FK "ref: response_type"
    }
    disaster_event_response_attachment {
        uuid disaster_event_response_id FK "cascade"
    }
    disaster_records {
        uuid id PK
        uuid country_accounts_id FK "TENANT (cascade)"
        uuid disaster_event_id FK "no action; owned by DR"
        text approval_status "approval fields"
        jsonb attachments "JSONB attachments"
        text api_import_id "unique per tenant"
    }
    disaster_records_division {
        uuid disaster_record_id FK "cascade"
        uuid division_id FK "ref: division"
    }
    disaster_records_geom {
        uuid disaster_record_id FK "cascade"
    }
    damages {
        uuid id PK
        uuid record_id FK "no action"
        uuid sector_id FK "ref: sector"
        uuid asset_id FK "ref: asset"
        jsonb attachments "JSONB attachments"
    }
    damages_division {
        uuid damage_id FK "cascade"
        uuid division_id FK "ref: division"
    }
    damages_geom {
        uuid damage_id FK "cascade"
    }
    losses {
        uuid id PK
        uuid record_id FK "no action"
        uuid sector_id FK "ref: sector"
        jsonb attachments "JSONB attachments"
    }
    losses_division {
        uuid loss_id FK "cascade"
        uuid division_id FK "ref: division"
    }
    losses_geom {
        uuid loss_id FK "cascade"
    }
    disruption {
        uuid id PK
        uuid record_id FK "no action"
        uuid sector_id FK "ref: sector"
        jsonb attachments "JSONB attachments"
    }
    disruption_division {
        uuid disruption_id FK "cascade"
        uuid division_id FK "ref: division"
    }
    disruption_geom {
        uuid disruption_id FK "cascade"
    }
    noneco_losses {
        uuid id PK
        uuid disaster_record_id FK "no action"
        uuid category_id FK "ref: categories"
    }
    sector_disaster_records_relation {
        uuid id PK
        uuid disaster_record_id FK "no action"
        uuid sector_id FK "ref: sector"
    }
    human_dsg {
        uuid id PK
        uuid record_id FK "no action"
        jsonb custom "custom disaggregations"
    }
    deaths {
        uuid dsg_id FK "no action"
    }
    injured {
        uuid dsg_id FK "no action"
    }
    missing {
        uuid dsg_id FK "no action"
    }
    affected {
        uuid dsg_id FK "no action"
    }
    displaced {
        uuid dsg_id FK "no action"
    }
    human_category_presence {
        uuid record_id FK "no action"
        jsonb total_group_columns "5 x *_total_group_column_names"
    }
    human_dsg_config {
        uuid country_accounts_id FK "TENANT (cascade)"
        jsonb hidden_and_custom "hidden, custom"
    }
    event_causality {
        uuid triggering_disaster_event_id FK "cascade"
        uuid triggered_disaster_event_id FK "cascade"
        uuid triggering_hazardous_event_id FK "cascade"
        uuid triggered_hazardous_event_id FK "cascade"
    }
    entity_validation_assignment {
        uuid entity_id "no FK"
        text entity_type "disaster_event | disaster_records"
    }
    entity_validation_rejection {
        uuid entity_id "no FK"
        text entity_type "disaster_event | disaster_records"
    }
    hazardous_event {
        uuid id PK "hazardous-events context"
    }
    event ||--o{ disaster_event : "id = event.id, no cascade"
    disaster_event ||--o{ disaster_event_division : "cascade"
    disaster_event ||--o{ disaster_event_geom : "cascade"
    disaster_event ||--o{ disaster_event_attachment : "cascade"
    disaster_event ||--o{ disaster_event_link : "cascade"
    disaster_event_assessment ||--o{ disaster_event_assessment_sector : "cascade"
    disaster_event_assessment ||--o{ disaster_event_assessment_attachment : "cascade"
    disaster_event_declaration ||--o{ disaster_event_declaration_attachment : "cascade"
    disaster_event_response ||--o{ disaster_event_response_attachment : "cascade"
    disaster_event ||--o{ disaster_event_assessment : "cascade"
    disaster_event ||--o{ disaster_event_declaration : "cascade"
    disaster_event ||--o{ disaster_event_response : "cascade"
    disaster_event ||--o{ event_causality : "cascade"
    hazardous_event ||--o{ event_causality : "cascade"
    hazardous_event ||--o{ disaster_event : "legacy FK, no action"
    disaster_records ||--o{ disaster_records_division : "cascade"
    disaster_records ||--o{ disaster_records_geom : "cascade"
    damages ||--o{ damages_division : "cascade"
    damages ||--o{ damages_geom : "cascade"
    losses ||--o{ losses_division : "cascade"
    losses ||--o{ losses_geom : "cascade"
    disruption ||--o{ disruption_division : "cascade"
    disruption ||--o{ disruption_geom : "cascade"
    disaster_records ||--o{ damages : "no action"
    disaster_records ||--o{ losses : "no action"
    disaster_records ||--o{ disruption : "no action"
    disaster_event ||--o{ disaster_records : "no action"
    disaster_records ||--o{ noneco_losses : "no action"
    disaster_records ||--o{ sector_disaster_records_relation : "no action"
    disaster_records ||--o{ human_dsg : "no action"
    disaster_records ||--o{ human_category_presence : "no action"
    human_dsg ||--o{ deaths : "FK"
    human_dsg ||--o{ injured : "FK"
    human_dsg ||--o{ missing : "FK"
    human_dsg ||--o{ affected : "FK"
    human_dsg ||--o{ displaced : "FK"
    disaster_event ||--o{ disaster_event : "legacy parent, no action"
    disaster_event ||--o{ entity_validation_assignment : "entity_id, no FK"
    disaster_records ||--o{ entity_validation_rejection : "entity_id, no FK"
    division ||--o{ disaster_event_division : "ref"
    assessment_type ||--o{ disaster_event_assessment : "ref"
    sector ||--o{ disaster_event_assessment_sector : "ref"
    declaration_status ||--o{ disaster_event_declaration : "ref"
    response_type ||--o{ disaster_event_response : "ref"
    division ||--o{ disaster_records_division : "ref"
    sector ||--o{ damages : "ref"
    asset ||--o{ damages : "ref"
    division ||--o{ damages_division : "ref"
    sector ||--o{ losses : "ref"
    division ||--o{ losses_division : "ref"
    sector ||--o{ disruption : "ref"
    division ||--o{ disruption_division : "ref"
    categories ||--o{ noneco_losses : "ref"
    sector ||--o{ sector_disaster_records_relation : "ref"
    country_accounts ||--o{ disaster_event : "ref"
    country_accounts ||--o{ disaster_records : "ref"
    country_accounts ||--o{ human_dsg_config : "ref"
    organization ||--o{ disaster_event : "ref"
```
