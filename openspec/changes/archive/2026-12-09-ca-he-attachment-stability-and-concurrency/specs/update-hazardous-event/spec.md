## ADDED Requirements

### Requirement: An update that omits attachments does not rewrite attachment rows or regenerate attachment IDs

`UpdateHazardousEventUseCase.execute(command)` SHALL pass
`{ replaceAttachments: command.attachments !== undefined }` to `IHazardousEventRepository.update()`.
Omitting `attachments` MUST leave stored attachment rows and UUIDs unchanged while returning live
attachments; providing `attachments` MUST preserve owned UUIDs and reject with
`ConcurrentModificationError` if an attachment change committed after the initial read.

#### Scenario: Partial update omitting attachments preserves attachment IDs and rows

- **GIVEN** an existing unlocked `HazardousEvent` with a Link attachment `L` (`id: uuid-link`) and a
  File attachment `F` (`id: uuid-file`)
- **WHEN** `UpdateHazardousEventUseCase.execute()` is called with `description: "Updated"` and
  `attachments` omitted (`undefined`)
- **THEN** `IHazardousEventRepository.update` MUST be called with `{ replaceAttachments: false }`
- **AND** the returned DTO and subsequent `GetHazardousEventByIdUseCase` / attachment reads MUST
  still contain `L` with `id === uuid-link` and `F` with `id === uuid-file`

#### Scenario: Update providing attachments preserves kept attachment IDs while applying adds and removals

- **GIVEN** an existing unlocked `HazardousEvent` with Link `L1` (`id: uuid-1`) and File `F1`
  (`id: uuid-file-1`, `fileKey: "k1"`)
- **WHEN** `UpdateHazardousEventUseCase.execute()` is called with `attachments` containing `L1`
  (retaining `id: uuid-1`, new title), `F1` (`kind: "existingFile"`, `fileKey: "k1"`, blank `id: ""`),
  and a new link `L2`
- **THEN** `IHazardousEventRepository.update` MUST be called with `{ replaceAttachments: true }`
- **AND** persisted `L1` MUST retain `id === uuid-1`
- **AND** persisted `F1` MUST retain `id === uuid-file-1`
- **AND** `L2` MUST be persisted with a valid server UUID

#### Scenario: Concurrent attachment add between read and update rejects with ConcurrentModificationError

- **GIVEN** an existing unlocked `HazardousEvent` read by `UpdateHazardousEventUseCase.execute()` at
  `updatedAt = T1`
- **WHEN** `AddHazardousEventAttachmentUseCase.execute()` commits a new attachment `A` before
  `UpdateHazardousEventUseCase`'s `update()` runs
- **THEN** `UpdateHazardousEventUseCase.execute()` MUST reject with `ConcurrentModificationError`
- **AND** attachment `A` and its stored file MUST remain persisted and intact

#### Scenario: Concurrent attachment delete between read and update rejects with ConcurrentModificationError

- **GIVEN** an existing unlocked `HazardousEvent` with attachment `B`, read by
  `UpdateHazardousEventUseCase.execute()` at `updatedAt = T1`
- **WHEN** `DeleteHazardousEventAttachmentUseCase.execute()` deletes `B` before
  `UpdateHazardousEventUseCase`'s `update()` runs
- **THEN** `UpdateHazardousEventUseCase.execute()` MUST reject with `ConcurrentModificationError`
- **AND** attachment `B` MUST remain deleted (never resurrected)
