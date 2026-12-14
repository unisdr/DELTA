## MODIFIED Requirements

### Requirement: Basic information and Hazard details fields render as a stacked label/value block

Every field in the Basic information and Hazard details sections SHALL render as a two-line
block — an uppercase label line above a value line — matching legacy's `renderReviewItem`
pattern, rather than an inline "Label: value" line. This requirement applies to the Basic
information and Hazard details sections.

#### Scenario: A populated field renders label above value

- **WHEN** a field in the Basic information or Hazard details section has a non-empty value
- **THEN** the field MUST render its label on its own line, with the value on the line beneath it,
  not on the same line as the label

#### Scenario: An empty string field still renders its dash fallback inside the stacked block

- **WHEN** a field in the Basic information or Hazard details section has an empty string value
- **THEN** the value line MUST render "-", preserving this page's existing dash-for-empty
  convention rather than legacy's own omit-when-empty behavior, per the "SHALL NOT drop any field"
  requirement above

#### Scenario: National specification, Description, and Chains explanation preserve embedded line breaks

- **WHEN** the National specification, Description, or Chains explanation field's value contains
  embedded newline characters
- **THEN** each line MUST render on its own line within that field's value block, matching
  legacy's own line-break-preserving behavior for these three fields
- **AND** every other field in the Basic information and Hazard details sections MUST continue to
  render its value without preserving embedded line breaks

### Requirement: A populated Location Card evenly spaces its content elements

The Location Card SHALL, when it has a resolved spatial observation to show, omit the
observation's `observationTime` and `note` fields and space its rendered content elements (map and
optional division list) evenly from one another, rather than rendering them flush against each
other with no gap.

#### Scenario: A populated Location Card evenly spaces its two fields and the map

- **WHEN** the Location Card renders for a record with a non-null `currentSpatialObservation`
  (scenario title preserved for OpenSpec archive continuity; Observation time and Note fields are
  now omitted)
- **THEN** the Location Card MUST NOT render an Observation time field or a Note field
- **AND** the map and optional division list MUST render with even vertical spacing between
  consecutive elements
