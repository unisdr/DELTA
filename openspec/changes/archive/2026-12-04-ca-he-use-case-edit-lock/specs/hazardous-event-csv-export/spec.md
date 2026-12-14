## ADDED Requirements

### Requirement: A corrupt workflow row does not stop the export

The export SHALL write an event whose workflow row is corrupt from the stored columns, like any other
event. It SHALL NOT rebuild the instance. This covers broken attribution rules (a missing required
pair, a split pair, or a pair that must be empty) and a stored timestamp that is not a valid date,
such as `infinity`. An invalid date SHALL be written as an empty cell.

#### Scenario: A tenant with a corrupt workflow row exports in full

- **GIVEN** a tenant with one valid event and one whose workflow row is `SUBMITTED` with no submitted
  pair
- **WHEN** a ViewData user exports
- **THEN** both events are in the file, and the corrupt one's `approvalStatus` is
  `waiting-for-validation` with empty submitted cells

#### Scenario: An invalid timestamp exports as an empty cell

- **GIVEN** a tenant with one valid event and one whose workflow row has an invalid `submittedAt`
- **WHEN** a ViewData user exports
- **THEN** both events are in the file, and the second one's `submittedAt` cell is empty
- **AND** its other cells are written as stored
