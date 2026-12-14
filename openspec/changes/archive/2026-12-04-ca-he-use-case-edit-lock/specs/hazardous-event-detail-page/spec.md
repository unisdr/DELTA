## ADDED Requirements

### Requirement: A corrupt workflow status shows the existing missing-status indicator

The detail route SHALL open for an event whose workflow row is corrupt. The Record
status field SHALL show the existing missing-status indicator (`status.missing`), exactly as for an
event with no workflow row, and the loader data SHALL NOT tell the two apart. No new copy, layout or error page is added.

#### Scenario: The detail page opens for a corrupt event

- **GIVEN** an event in the session tenant whose workflow row is corrupt
- **WHEN** a ViewData user opens its detail page
- **THEN** the loader MUST resolve, and the Record status field MUST read "Not yet determined"
- **AND** the loader data MUST have the same set of properties as for an event with no workflow row

#### Scenario: Another tenant's corrupt event is not found

- **WHEN** a user in tenant T1 opens the detail page of a corrupt event in tenant T2
- **THEN** the loader MUST throw the same 404 `NOT_FOUND` envelope as for an unknown id

#### Scenario: Opening a corrupt event logs one warning

- **WHEN** a ViewData user opens a corrupt event's detail page
- **THEN** exactly one log line carries the error, at `warn`
- **AND** the page data contains neither the error, its cause nor the workflow row's id
