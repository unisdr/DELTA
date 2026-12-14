## ADDED Requirements

### Requirement: A DomainError can carry the original error as its cause

`DomainError`'s constructor SHALL accept optional standard `ErrorOptions` after its existing
arguments and pass them to `Error`, so `cause` is set only when given. Existing subclasses and
callers are unchanged. A client response MUST NOT include the cause.

#### Scenario: The cause is kept

- **WHEN** a concrete subclass is constructed with `{ cause: original }`
- **THEN** `err.cause` MUST be `original`

#### Scenario: No cause by default

- **WHEN** a subclass is constructed without options
- **THEN** `err` MUST NOT have an own `cause` property
