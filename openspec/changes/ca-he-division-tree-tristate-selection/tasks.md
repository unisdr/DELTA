# Tasks: Cascading Tri-State Division Tree Selection

## Implementation & Tests

- [x] Add pure tri-state derivation, cascading toggle, batch delta, canonicalisation, and chip-removal helpers in `app/domains/hazardous-events/presentation/web/divisionTree.ts` (`deriveDivisionSelection`, `computeDivisionCheckStates`, `canonicalizeDivisionSelection`, `toggleDivisionNode`, `applyDivisionSelectionDelta`, `removeDivisionSelection`).
- [x] Add unit tests in `app/domains/hazardous-events/presentation/web/divisionTree.test.ts` covering partial selection, promotion, demotion, indeterminate/checked parent toggles, batch selection deltas, empty-tree deduplication, missing node IDs, chip removal, and stale unknown IDs.
- [x] Update `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx` with `DivisionTreeNodeRow` and `SelectedDivisionChips`, preserving `<Tree selectionMode="multiple" selectionBehavior="toggle" escapeKeyBehavior="none">` + `<Checkbox slot="selection" isIndeterminate={...}>` with `Check`/`Minus` Lucide icons, focus-visible rings, and batch-delta handling computed against `fullTree`.
- [x] Update and expand DOM tests in `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.dom.test.tsx` to cover a 3-level multi-child fixture, row-click and keyboard (`ArrowRight`/`ArrowDown`/`Space`/`Ctrl+A`/`Escape`) navigation, `axe-core` WCAG 2.2 AA structural checks, and all cascading tri-state interaction scenarios.

## Quality Gates

- [x] Quality gate 1 of 10: Targeted unit & DOM Vitest suites green (`docker compose exec -T app yarn vitest run ...` across `divisionTree.test.ts`, `HazardousEventDivisionListDialog.dom.test.tsx`, `HazardousEventSpatialFootprintEntryDialog.dom.test.tsx`, `HazardousEventSpatialFootprintPicker.dom.test.tsx` — 90/90 passed, 0 errors).
- [x] Quality gate 2 of 10: `yarn tsc` — zero TypeScript errors.
- [x] Quality gate 3 of 10: `npx prettier --check` on modified files — Prettier clean.
- [x] Quality gate 4 of 10: Anti-pattern review — passed via independent audit (`e042ada1-6fe5-4f1a-8bf3-abbe90f0313f`).
- [x] Quality gate 5 of 10: SOLID review — resolved minor SRP finding by extracting `DivisionTreeNodeRow` and `SelectedDivisionChips`.
- [x] Quality gate 6 of 10: Documentation review — resolved minor comment findings in `divisionTree.ts` and `divisionTree.test.ts`.
- [x] Quality gate 7 of 10: Project conventions review — clean on change files (`Makefile` has unrelated local unstaged changes outside this change).
- [x] Quality gate 8 of 10: Code review — passed after fixing row-click/`Space` selection, empty-tree deduplication, `O(N)` node indexing, and test gaps.
- [x] Quality gate 9a of 10: Static design-system & token compliance (`yarn check:design-system --verify-spec --change ca-he-division-tree-tristate-selection` and `yarn check:design-system --change ca-he-division-tree-tristate-selection --files app/domains/hazardous-events/presentation/web/divisionTree.ts,app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx`).
- [x] Quality gate 9b of 10: Automated WCAG 2.2 AA (`axe-core` 0 violations under jsdom) and keyboard (`Arrow`/`Space`/`Ctrl+A`/`Escape`) checks verified in `HazardousEventDivisionListDialog.dom.test.tsx` (live Playwright E2E requires `.env.playwright` + `PORT=4000`).
- [x] Quality gate 9c of 10: Gate 9 evidence report recorded in `openspec/changes/ca-he-division-tree-tristate-selection/evidence/gate-9-report.md`.
- [x] Quality gate 10 of 10: Independent second-opinion review (`638fa973-2644-49f8-89ee-70047bcf3a0a`) — all 4 findings resolved (`escapeKeyBehavior="none"`, `applyDivisionSelectionDelta`, `<Checkbox>` focus-visible ring, `design.md` alignment).
- [x] Test quality audit: Stryker crashed on `@stryker-mutator/instrumenter` Babel `TSFunctionType` skew (documented tool limitation); completed manual branch audit across `divisionTree.ts` and verified 27/27 unit tests + 22/22 DOM tests pass.
- [x] Regression gate: `docker compose exec -T app yarn test:run2` completed (`310/313` files, `5247/5253` tests passed; isolated re-run confirmed 2 concurrency timeouts pass and the remaining 1 failure in `settingsService.languagePersistence.test.ts` is pre-existing and unrelated).

## Workflow follow-up

- Run `/opsx:archive` on branch `bug/909-he-division-tree-tristate-selection` after final human review and before marking the PR ready to merge into `dev`.
