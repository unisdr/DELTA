# Proposal: Cascading Tri-State Division Tree Selection

## Why

In `HazardousEventDivisionListDialog` (used on `/:lang/he-preview/new` and `/:lang/he-preview/edit/:id`), division checkboxes were previously independent: selecting a parent did not select its descendants, checking a single child could leave a parent independently checked without all children checked, and both parent and child IDs could be emitted redundantly.

This change applies the DELTA Design System tree-checkbox selection rules (`_docs/design/DESIGN.md` v0.7.5, line 145) to `HazardousEventDivisionListDialog` so ticking an item cascades to all descendants, partially checked ancestors display an indeterminate (`-`) state, and only the highest fully checked items are displayed as chips and submitted via `Apply`.

## What Changes

- **Pure tree-selection helpers** (`app/domains/hazardous-events/presentation/web/divisionTree.ts`): add `computeDivisionCheckStates`, `canonicalizeDivisionSelection`, `toggleDivisionNode`, and `removeDivisionSelection` computed against the full division tree.
- **Dialog component** (`app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx`): replace React Aria Tree's flat `slot="selection"` checkboxes with controlled tri-state `<Checkbox>` (`isSelected` / `isIndeterminate`, Lucide `Check` / `Minus` icons) computed against `fullTree`, and emit canonical highest-fully-checked IDs to chips and `onApply`.
- **Unit tests** (`app/domains/hazardous-events/presentation/web/divisionTree.test.ts`): test partial selection, promotion, demotion, indeterminate/checked parent toggles, chip removal, and stale/unknown ID preservation.
- **DOM interaction tests** (`app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.dom.test.tsx`): expand the fixture to a 3-level multi-child hierarchy and verify tri-state DOM interactions, search-filtered selection, and chip removal.

## Scope & Impact

- **Database migration required**: No. (`SpatialObservation` already validates and stores any deduplicated array of tenant-valid `divisionIds`.)
- **Security / multi-tenancy impact**: None. Reuses existing tenant-scoped `/api/division/tree` responses and existing `SpatialObservation` tenant membership validation.
- **Test approach**:
  - Pure unit tests: Vitest (`app/domains/hazardous-events/presentation/web/divisionTree.test.ts`)
  - DOM interaction tests: Vitest jsdom (`app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.dom.test.tsx` and sibling spatial-footprint picker tests)
- **UI classification**: `legacy-exempt` (retains the legacy-parity `Dialog` / `LegacyButton` shell pending `DEF-068`, while adopting `DESIGN.md` v0.7.5 tree-checkbox selection semantics).
