## ADDED Requirements

### Requirement: The route error helper logs a DomainError only when its status hint is 500 or above

`throwHazardousEventLoaderError` SHALL log exactly one `error` line for a `DomainError` whose
`statusHint` is 500 or above, with its `logMsg`, the `url`, the error under `err` and the envelope's
`traceId`. It SHALL NOT log a `DomainError` with a lower status hint, or a thrown `Response`. An
error that is not a `DomainError` is logged and masked as before.

#### Scenario: A 500 DomainError is logged once

- **WHEN** the helper receives `WorkflowInstanceCorruptedError` with a `cause`
- **THEN** exactly one line is logged, at `error`, with the cause's message and the envelope's
  `traceId`, inside a request context and without one
- **AND** the body contains no `details`, no entity id and no cause text

#### Scenario: A 4xx DomainError is not logged

- **WHEN** the helper receives a `DomainError` with status hint 403, 404, 409 or 422
- **THEN** nothing is logged

#### Scenario: Concurrent failures keep their own trace ids

- **WHEN** two requests fail with `WorkflowInstanceCorruptedError` at the same time
- **THEN** two lines are logged, and each line's `traceId` equals its own envelope's
