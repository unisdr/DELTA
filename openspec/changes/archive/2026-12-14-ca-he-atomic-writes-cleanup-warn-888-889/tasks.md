## 1. `AddHazardousEventAttachmentUseCase` — atomic audit + rollback cleanup warn (TDD, #888 + #889)

- [x] 1.1 Red (unit): Update `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts`:
  - Pass a fake `logger` (`{ warn: vi.fn() }`) as arg #1 to `AddHazardousEventAttachmentUseCase`.
  - Add failing tests asserting:
    - `auditLogPort.record` receives the same `tx` as `touchUpdatedAt` and `attachmentRepository.insert` inside `transactionRunner.run`;
    - when `auditLogPort.record` rejects, the transaction rolls back, `deleteAttachmentFile` is called for `storedFileKey`, and the audit error is rethrown;
    - when `deleteAttachmentFile` rejects during rollback cleanup, `logger.warn` is called once with `{ msg: "hazardous_event_attachment.cleanup_failed", tenantId, hazardousEventId, fileKey: storedFileKey, err: cleanupErr }` and the original error is rethrown unchanged;
    - when `deleteAttachmentFile` succeeds during rollback cleanup, `logger.warn` is not called.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts` fails on the new cases.

- [x] 1.2 Green: Implement D1, D2, and D3 in
      `app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.ts` and wire
      `getPinoLogger()` in `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/AddHazardousEventAttachment.test.ts` passes.

## 2. `DeleteHazardousEventAttachmentUseCase` — atomic audit + post-commit cleanup warn (TDD, #889)

- [x] 2.1 Red (unit): Update `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts`:
  - Pass a fake `logger` (`{ warn: vi.fn() }`) as arg #1 to `DeleteHazardousEventAttachmentUseCase`.
  - Add failing tests asserting:
    - `touchUpdatedAt`, `attachmentRepository.delete`, and `auditLogPort.record` all run inside the same transaction `tx`, and `deleteAttachmentFile` runs only after the transaction resolves;
    - when `auditLogPort.record` rejects, the transaction rolls back, `deleteAttachmentFile` is not called, and the audit error propagates;
    - when `deleteAttachmentFile` rejects after commit, `logger.warn` is called once with `{ msg: "hazardous_event_attachment.cleanup_failed", tenantId, hazardousEventId, fileKey, err: cleanupErr }` and `execute()` resolves without throwing.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts` fails on the new cases.

- [x] 2.2 Green: Implement D1, D2, and D3 in
      `app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.ts` and wire
      `getPinoLogger()` in `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/DeleteHazardousEventAttachment.test.ts` passes.

## 3. `RecordSpatialObservationUseCase` — atomic standalone write + audit (TDD, #889)

- [x] 3.1 Red (unit): Update `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts`:
  - Pass a `FakeTransactionRunner` to `RecordSpatialObservationUseCase`.
  - Add failing tests asserting:
    - standalone call (no `command.tx`) runs `saveSpatialObservation` and `auditLogPort.record` inside one `transactionRunner.run` transaction with the same `tx`;
    - standalone `auditLogPort.record` failure rejects inside the transaction so the observation write rolls back;
    - nested call with `command.tx` reuses `command.tx` directly without calling `transactionRunner.run`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts` fails on the new cases.

- [x] 3.2 Green: Implement D4 in
      `app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.ts` and wire
      `TRANSACTION_RUNNER` in `app/domains/hazardous-events/infrastructure/HazardousEventsModule.server.ts`.
  **Verify:** `yarn vitest run app/domains/hazardous-events/application/use-cases/RecordSpatialObservation.test.ts` passes.

## 4. Integration tests (`yarn test:run2`)

- [x] 4.1 Update constructor calls in:
  - `tests/integration/domains/hazardous-events/RecordSpatialObservationUseCase.test.ts` (also add a PGlite rollback proof when `auditLogPort.record` fails on a standalone call);
  - `tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts` (pass fake `logger` to `AddHazardousEventAttachmentUseCase` and `DeleteHazardousEventAttachmentUseCase`);
  - `tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` (assert `logger` and `transactionRunner` wiring on the three use cases).
  **Verify:** `yarn vitest run tests/integration/domains/hazardous-events/RecordSpatialObservationUseCase.test.ts tests/integration/domains/hazardous-events/UpdateHazardousEventUseCase.test.ts tests/integration/domains/hazardous-events/HazardousEventsModule.test.ts` passes.

## 5. Quality Gates (Gates 1–8; Gate 9 N/A — non-visual)

- [x] 5.1 Run `yarn tsc` and confirm 0 errors across the repo.
- [x] 5.2 Run unit + integration tests (`yarn vitest run ...` / `yarn test:run2`).
- [x] 5.3 Run `npx prettier --check` on all modified files.
- [x] 5.4 Review diff against `.github/skills/anti-pattern-check/SKILL.md` and
      `.github/skills/code-review/SKILL.md`, then present diff for human review before running
      `openspec archive ca-he-atomic-writes-cleanup-warn-888-889`.
