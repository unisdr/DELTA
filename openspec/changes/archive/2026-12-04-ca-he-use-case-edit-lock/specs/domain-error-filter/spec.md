## ADDED Requirements

### Requirement: DomainErrorFilter logs a DomainError only when its status hint is 500 or above

For a `DomainError` whose `statusHint` is 500 or above, `DomainErrorFilter` SHALL log exactly one
`error` line through the application logger, with the error under `err` and the same `traceId` as the
response body. It SHALL NOT log a `DomainError` with a lower status hint. Its logging of every other
exception is unchanged.

#### Scenario: A 500 DomainError is logged once

- **WHEN** a controller throws `WorkflowInstanceCorruptedError` with a `cause`
- **THEN** exactly one line is logged, at `error`, with the cause's message and the body's `traceId`
- **AND** the body contains no `details`, no entity id and no cause text

#### Scenario: A 4xx DomainError is not logged

- **WHEN** a controller throws a `DomainError` with status hint 403, 404, 409 or 422
- **THEN** the filter logs nothing

#### Scenario: Concurrent 500 errors keep their own trace ids

- **WHEN** two requests throw `WorkflowInstanceCorruptedError` at the same time
- **THEN** two lines are logged, and each line's `traceId` equals its own response's

### Requirement: The filter uses the request context's traceId

In every branch (`DomainError`, `InvalidLocaleTagError`, `HttpException` and unknown exception),
`DomainErrorFilter` SHALL use the active request context's `traceId` for the response body and for any
line it logs, the unhandled-exception `console.error` line included. Without an active context it SHALL
use one freshly generated UUID per exception for all of them.

#### Scenario: Every branch uses the context's traceId

- **GIVEN** a route inside a request context
- **WHEN** it throws a `DomainError` (4xx or 5xx), an `InvalidLocaleTagError`, an `HttpException` or a plain
  `Error`
- **THEN** the body's `traceId` MUST equal the context's `traceId`
- **AND** the line logged for a 5xx `DomainError`, and the `console.error` line for a plain `Error`, MUST
  carry that same id

#### Scenario: The request's other lines match

- **GIVEN** a request whose handler logs a line and then fails with a 5xx `DomainError`
- **WHEN** the filter answers
- **THEN** the handler's line, the filter's line and the body MUST carry the same `traceId`

#### Scenario: Guard and pipe failures use it too

- **GIVEN** a controller to which `RequestContextMiddleware` is applied
- **WHEN** a guard answers 401 or 403, or a pipe 400 or 422
- **THEN** the body's `traceId` MUST equal the context's

#### Scenario: A multipart request keeps its context

- **GIVEN** a multipart upload route inside a request context
- **WHEN** it fails in the handler, or because the file is too large
- **THEN** the body's `traceId` MUST equal the context's

#### Scenario: No request context

- **WHEN** an exception reaches the filter with no active context, for example for an unmatched route
- **THEN** the body carries a generated UUID, and any line the filter logs carries the same one

#### Scenario: Two concurrent requests keep their own ids

- **WHEN** two requests, each in its own context, fail at the same time
- **THEN** each body and each logged line carries its own context's id, and the two ids differ

#### Scenario: Two concurrent requests without a context

- **WHEN** two requests without a context fail at the same time
- **THEN** their generated ids differ

## MODIFIED Requirements

### Requirement: DomainErrorFilter response includes traceId and timestamp on every error

Every `ErrorResponse` produced by `DomainErrorFilter` MUST include a `traceId` field
containing a UUID-format string (the request context's, or one generated at filter invocation time when
there is no context), and a `timestamp` field
containing the UTC ISO 8601 datetime at which the error was processed.

#### Scenario: traceId is a valid UUID

- **GIVEN** a controller action throws any `DomainError`
- **WHEN** the filter writes the response
- **THEN** `error.traceId` SHALL match the UUID v4 pattern `/^[0-9a-f-]{36}$/i`

#### Scenario: timestamp is UTC ISO 8601

- **GIVEN** a controller action throws any `DomainError`
- **WHEN** the filter writes the response
- **THEN** `error.timestamp` SHALL be parseable by `new Date()` without returning `Invalid Date`
