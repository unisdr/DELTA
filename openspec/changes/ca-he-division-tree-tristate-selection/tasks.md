# Tasks: Cascading Tri-State Division Tree Selection

## Implementation & Tests

- [x] Add pure tri-state derivation, cascading toggle, canonicalisation, and chip-removal helpers in `app/domains/hazardous-events/presentation/web/divisionTree.ts` (`deriveDivisionSelection`, `computeDivisionCheckStates`, `canonicalizeDivisionSelection`, `toggleDivisionNode`, `removeDivisionSelection`).
- [x] Add unit tests in `app/domains/hazardous-events/presentation/web/divisionTree.test.ts` covering partial selection, promotion, demotion, indeterminate/checked parent toggles, empty-tree deduplication, missing node IDs, chip removal, and stale unknown IDs.
- [x] Update `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx` with `DivisionTreeNodeRow` and `SelectedDivisionChips`, preserving `<Tree selectionMode="multiple" selectionBehavior="toggle">` + `<Checkbox slot="selection" isIndeterminate={...}>` with `Check`/`Minus` Lucide icons computed against `fullTree`, emitting canonical IDs to chips and `onApply`.
- [x] Update and expand DOM tests in `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.dom.test.tsx` to cover a 3-level multi-child fixture, row-click and keyboard `Space` selection, and all cascading tri-state interaction scenarios.

## Quality Gates

- [x] Quality gate 1 of 10: Targeted unit & DOM Vitest suites green (`divisionTree.test.ts`, `HazardousEventDivisionListDialog.dom.test.tsx`, `HazardousEventSpatialFootprintEntryDialog.dom.test.tsx`, `HazardousEventSpatialFootprintPicker.dom.test.tsx` — 88/88 passed; run with a jsdom Vitest config due to `.react-router/types` ownership in the local Docker workspace).
- [x] Quality gate 2 of 10: `yarn tsc` — zero TypeScript errors.
- [x] Quality gate 3 of 10: `npx prettier --check` on modified files — Prettier clean.
- [x] Quality gate 4 of 10: Anti-pattern review — passed via independent audit (`e042ada1-6fe5-4f1a-8bf3-abbe90f0313f`).
- [x] Quality gate 5 of 10: SOLID review — resolved minor SRP finding by extracting `DivisionTreeNodeRow` and `SelectedDivisionChips`.
- [x] Quality gate 6 of 10: Documentation review — resolved minor comment findings in `divisionTree.ts` and `divisionTree.test.ts`.
- [x] Quality gate 7 of 10: Project conventions review — clean on change files (`Makefile` has unrelated local unstaged changes outside this change).
- [x] Quality gate 8 of 10: Code review — passed after fixing row-click/`Space` selection, empty-tree deduplication, `O(N)` node indexing, and test gaps.
- [x] Quality gate 9a of 10: Static design-system & token compliance (`yarn check:design-system --verify-spec --change ca-he-division-tree-tristate-selection` and `yarn check:design-system --change ca-he-division-tree-tristate-selection --files app/domains/hazardous-events/presentation/web/divisionTree.ts,app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx`).
- [ ] Quality gate 9b of 10: Automated WCAG 2.2 AA axe-core and keyboard checks (`yarn test:e2e tests/e2e/hazardous-events/he-preview-form-spatial-footprint.spec.ts` against a running server + `tests/e2e/helpers/a11y.ts`).
- [x] Quality gate 9c of 10: Draft Gate 9 evidence report (`openspec/changes/ca-he-division-tree-tristate-selection/evidence/gate-9-report.md`); live E2E screenshots pending Gate 9b server run.
- [ ] Quality gate 10 of 10: Independent second-opinion review (Claude Code only — skip if unsupported on platform).
- [x] Test quality audit: Stryker crashed on `@stryker-mutator/instrumenter` Babel `TSFunctionType` skew (documented tool limitation); completed manual branch audit across `divisionTree.ts` and verified 26/26 unit tests + 21/21 DOM tests pass.
- [ ] Regression gate: run `yarn test:run2` (full PGlite suite) before archiving.
- [ ] Final task: run `/opsx:archive` on the branch before raising the PR.
