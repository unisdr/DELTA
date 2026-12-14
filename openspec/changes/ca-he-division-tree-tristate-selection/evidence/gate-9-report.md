# Gate 9 Report — `ca-he-division-tree-tristate-selection`

## Authority Metadata

- **UI classification**: `legacy-exempt`
- **Design system**: `https://github.com/unisdr/delta-design` — `v0.7.5` (`6a4628c`)
- **Feature prototype**: `https://github.com/unisdr/delta-feature-prototypes` — `status: not-required` (interaction fix on an unmigrated `legacy-exempt` Hazardous Events dialog tracked for full DELTA Design System upgrade in `DEF-068`; aligns division-tree checkbox selection with `_docs/design/DESIGN.md` v0.7.5).

## Gate 9a — Static Design-System & Token Compliance

- **Spec metadata check**:
  - Command: `yarn check:design-system --verify-spec --change ca-he-division-tree-tristate-selection`
  - Result: `PASS: Gate 9a design-system and spec verification passed.`
- **File compliance check**:
  - Command: `yarn check:design-system --change ca-he-division-tree-tristate-selection --files app/domains/hazardous-events/presentation/web/divisionTree.ts,app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx`
  - Result: `PASS: Gate 9a design-system and spec verification passed.`
- **Notes**: New tri-state checkbox indicator uses `lucide-react` (`Check`, `Minus`) and semantic tokens (`border-accent`, `bg-accent`, `text-fg-inverse`); surrounding legacy-parity `Dialog` / `LegacyButton` chrome remains `legacy-exempt` pending `DEF-068`.

## Gate 9b — Automated WCAG 2.2 AA & Keyboard Accessibility

- **DOM interaction, `axe-core` WCAG 2.2 AA, and keyboard tests** (run inside Docker via `docker compose exec -T app yarn vitest run ...`):
  - `app/domains/hazardous-events/presentation/web/divisionTree.test.ts`: `PASS` (27/27 tests)
  - `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.dom.test.tsx`: `PASS` (22/22 tests, 0 uncaught errors) — covers:
    - `axe-core` run (`wcag2a`, `wcag2aa`, `wcag21a`, `wcag21aa`, `wcag22aa`, `color-contrast` disabled under jsdom) on the open dialog with checked, indeterminate, and chip states: **0 violations**.
    - Keyboard tree navigation (`ArrowRight`, `ArrowDown`, `Space`, `Ctrl+A` batch select, `Escape` search-clear-first, and `Escape` dialog discard even with active selections).
    - Direct row click, partial child selection with `indeterminate` parent/grandparent, promotion on full selection, demotion on partial uncheck, indeterminate/checked parent cascade, search-filtered `fullTree` tri-state evaluation, chip removal, and stale unknown ID handling.
  - `app/domains/hazardous-events/presentation/web/HazardousEventSpatialFootprintEntryDialog.dom.test.tsx`: `PASS` (19/19 tests)
  - `app/domains/hazardous-events/presentation/web/HazardousEventSpatialFootprintPicker.dom.test.tsx`: `PASS` (22/22 tests)
- **Live Playwright E2E note**: Live browser `color-contrast` & screenshot capture (`yarn test:e2e tests/e2e/hazardous-events/he-preview-form-spatial-footprint.spec.ts`) requires `.env.playwright` and a dedicated Playwright server on `PORT=4000` (not configured in this local environment).

## Gate 9c & Gate 10 — Independent Audits & Spec Parity

- **Gate 4–8 & 9c Auditor**: Fresh `research` subagent (`e042ada1-6fe5-4f1a-8bf3-abbe90f0313f`)
  - **Gate 4 (Anti-pattern check)**: `PASS`.
  - **Gate 5 (SOLID)**: Extracted `DivisionTreeNodeRow` and `SelectedDivisionChips` from `HazardousEventDivisionListDialog`.
  - **Gate 6 (Documentation)**: Removed chat-image references in `divisionTree.test.ts` and documented WHY rather than WHAT in `divisionTree.ts` JSDoc.
  - **Gate 7 (Project conventions)**: Clean on all change files (`Makefile` has unrelated pre-existing unstaged local edits outside this change).
  - **Gate 8 (Code review)**: Restored `<Tree selectionMode="multiple" selectionBehavior="toggle">` + `<Checkbox slot="selection" isIndeterminate={...}>` for row-click/`Space`/E2E compatibility, added empty-tree deduplication, and replaced repeated `findNode` calls with `O(N)` `buildNodeIndex`.
- **Gate 10 Second-Opinion Auditor**: Second fresh `research` subagent (`638fa973-2644-49f8-89ee-70047bcf3a0a`)
  - **All 4 findings resolved**:
    1. Added `escapeKeyBehavior="none"` on `<Tree>` so `Escape` inside the tree discards the dialog even when items are selected.
    2. Added `applyDivisionSelectionDelta` in `divisionTree.ts` and wired `handleSelectionChange` to handle `Mod+A` (`"all"`) and multi-key `Shift+Click` / `Shift+Arrow` ranges without parent/child self-cancellation.
    3. Added `group-data-focus-visible:ring-2 group-data-focus-visible:ring-blue-200` on `<Checkbox>`'s visual box so inner checkbox keyboard focus is visible.
    4. Aligned `design.md` target-size and accessible-name wording with `<Checkbox slot="selection">` + row-click semantics.
- **Approved Deviations**:
  - Retains legacy-parity `Dialog` / `LegacyButton` chrome (`ui-classification: legacy-exempt`) until the coordinated Hazardous Events UI migration in `DEF-068`.

## Test Quality Audit & Regression

- **Mutation testing**: Stryker (`@stryker-mutator/core` 10.0.0) crashed during AST instrumentation in `@stryker-mutator/instrumenter`'s `@babel/generator` (`TSFunctionType`), matching the documented limitation in `.github/agents/test-quality-auditor.agent.md`. Manual branch audit across `divisionTree.ts` confirmed all new branches are covered by the 27 tests in `divisionTree.test.ts`.
- **Full `yarn test:run2` regression suite** (`docker compose exec -T app yarn test:run2`):
  - `310/313` files (`5247/5253` tests) passed; all 4 spatial-footprint/division-tree files passed (`90/90` tests).
  - Isolated re-run of the 3 failing files (`docker compose exec -T app yarn vitest run ...`): `UnifiedSinglePortServer.test.ts` (3/3) and `api-keys.dom.test.tsx` (8/8) passed (earlier run timed out under full-suite concurrency); `settingsService.languagePersistence.test.ts` (`zh` validation error) is pre-existing and unrelated to this change.
