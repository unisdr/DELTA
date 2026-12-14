## ADDED Requirements

### Requirement: Delete treats a corrupt workflow like no workflow status

The delete route SHALL treat an event whose workflow row is corrupt exactly as an event with no
workflow status: `admin` and `data-validator` may delete it, `data-collector` may not.

#### Scenario: A data-collector cannot delete a corrupt event

- **WHEN** a `data-collector` sends a delete request for an event whose workflow row is corrupt
- **THEN** it is rejected with HTTP 403 and nothing is deleted

#### Scenario: An admin or data-validator can delete a corrupt event

- **WHEN** an `admin` or `data-validator` deletes a corrupt event with no dependents
- **THEN** the event and its workflow row are deleted

#### Scenario: Two concurrent deletes of a corrupt event

- **WHEN** two admins delete the same corrupt event at the same time
- **THEN** the event is deleted once and neither sees an error page

#### Scenario: Another tenant's corrupt event is not found

- **WHEN** an admin in T1 sends a delete request for a corrupt event in T2
- **THEN** the response is the same as for an unknown id, and nothing is deleted

#### Scenario: A delete logs the corruption once

- **WHEN** a delete request, allowed or refused by role, reads a corrupt event
- **THEN** exactly one log line carries the error, at `warn`, and no error-level line is logged
- **AND** the response contains neither the cause nor a workflow row id
