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

- **DOM interaction & keyboard tests**:
  - `app/domains/hazardous-events/presentation/web/divisionTree.test.ts`: `PASS` (26/26 tests)
  - `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.dom.test.tsx`: `PASS` (21/21 tests — partial child selection with `indeterminate` parent/grandparent, promotion on full selection, demotion on partial uncheck, indeterminate/checked parent cascade, search-filtered `fullTree` tri-state evaluation, row-click selection, keyboard `Space` row toggle, `Escape` search-clear-first, chip removal, and stale unknown ID handling)
  - `app/domains/hazardous-events/presentation/web/HazardousEventSpatialFootprintEntryDialog.dom.test.tsx`: `PASS` (19/19 tests)
  - `app/domains/hazardous-events/presentation/web/HazardousEventSpatialFootprintPicker.dom.test.tsx`: `PASS` (22/22 tests)
  - *(Executed with a scoped jsdom Vitest config mirroring the `dom` project in `vitest.config.ts` because `.react-router/types/+routes.ts` in the local workspace is owned by `nobody:nogroup` from the Docker dev server.)*
- **Playwright E2E (`axe-core` WCAG 2.2 AA + live browser screenshots)**:
  - **Pending**: Live E2E run (`yarn test:e2e tests/e2e/hazardous-events/he-preview-form-spatial-footprint.spec.ts`) and `test-results/gate-9/ca-he-division-tree-tristate-selection/` screenshot capture have not yet been executed against a running E2E server (`PORT=4000`).

## Gate 9c — Independent Review & Spec Parity Audit

- **Auditor**: Fresh independent `research` subagent (`e042ada1-6fe5-4f1a-8bf3-abbe90f0313f`)
- **Gates 4–8 & 9c Summary**:
  - **Gate 4 (Anti-pattern check)**: `PASS` — zero P0 anti-patterns, zero `any` or `!`, no swallowed errors, no em dashes or raw hex literals introduced.
  - **Gate 5 (SOLID)**: Resolved minor SRP finding by extracting `DivisionTreeNodeRow` and `SelectedDivisionChips` from `HazardousEventDivisionListDialog`.
  - **Gate 6 (Documentation)**: Resolved minor comment findings by removing chat-image references in `divisionTree.test.ts` and documenting WHY rather than WHAT in `divisionTree.ts` JSDoc.
  - **Gate 7 (Project conventions)**: Clean across the 4 change files (`yarn tsc` exit 0, `npx prettier --check` clean). Note: `Makefile` has unrelated pre-existing unstaged changes in the local working tree outside this change.
  - **Gate 8 (Code review)**: Resolved all findings:
    1. Restored `<Tree selectionMode="multiple" selectionBehavior="toggle">` with symmetric-diff `onSelectionChange` and `<Checkbox slot="selection" isIndeterminate={...}>` so row clicks, `Space` on focused rows, `aria-selected`, and `tests/e2e/hazardous-events/he-preview-form-spatial-footprint.spec.ts` `pickDivision()` continue to work.
    2. Added deduplication when `nodes` is empty in `canonicalizeDivisionSelection` / `deriveDivisionSelection` and `removeDivisionSelection`.
    3. Replaced `O(M * N)` repeated `findNode` calls in `splitSelectionByTree` with an `O(N)` `buildNodeIndex` map and single-pass `deriveDivisionSelection`.
    4. Added tests for missing `nodeId`, empty tree, duplicate unknown IDs, pre-filled cascade expansion, direct row click, and keyboard `Space` toggle.
- **Approved Deviations**:
  - Retains legacy-parity `Dialog` / `LegacyButton` chrome (`ui-classification: legacy-exempt`) until the coordinated Hazardous Events UI migration in `DEF-068`.

## Test Quality Audit (Mutation Testing)

- **Scope**: `app/domains/hazardous-events/presentation/web/divisionTree.ts` and `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx`.
- **Tooling note**: Running Stryker (`@stryker-mutator/core` 10.0.0) crashed during AST instrumentation in `@stryker-mutator/instrumenter`'s bundled `@babel/generator` (`TypeError: Cannot read properties of undefined (reading 'length')` at `Printer.tsPrintFunctionOrConstructorType` / `TSFunctionType`), matching the documented Babel version-skew limitation in `.github/agents/test-quality-auditor.agent.md`. Additionally, per `test-quality-auditor.agent.md`, presentation-layer `.tsx` files are covered by DOM/Playwright verification rather than mutation testing.
- **Manual branch audit on `divisionTree.ts`**: Every new branch in `buildNodeIndex`, `collectLeafIds`, `computeStatesFromLeaves` (`checked` / `unchecked` / `indeterminate`), `collectTopCheckedIds`, `splitSelectionByTree` (known vs unknown vs duplicate unknown), `orderCanonicalIds` (surviving order vs new top-level vs unknown), `deriveDivisionSelection` (`nodes.length === 0` vs non-empty), `toggleDivisionNode` (missing target, `"checked"` vs non-`"checked"`), and `removeDivisionSelection` (missing target vs tree node) has explicit assertions in `divisionTree.test.ts` (26/26 passing).
