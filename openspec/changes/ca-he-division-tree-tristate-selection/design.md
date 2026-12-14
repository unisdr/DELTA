# Design: Cascading Tri-State Division Tree Selection

## UI Classification & Authority Metadata

```yaml
ui-classification: legacy-exempt
design-system:
  repository: https://github.com/unisdr/delta-design
  version-or-tag: v0.7.5
  commit: 6a4628c
feature-prototype:
  status: not-required
  exception-reason: "Interaction fix on an unmigrated legacy-exempt Hazardous Events dialog (tracked for full DELTA Design System migration in DEF-068); aligns division-tree checkbox selection with DESIGN.md v0.7.5 without altering the surrounding dialog layout."
```

## Context

`HazardousEventDivisionListDialog` previously used React Aria `<Tree selectionMode="multiple" selectionBehavior="toggle">` with `<Checkbox slot="selection">`. Because React Aria Tree tracks a flat set of `selectedKeys`, parent and child nodes toggled independently: a parent could be shown as checked while some children were unchecked, and checking a parent did not select its descendants.

Under `_docs/design/DESIGN.md` (v0.7.5, Tree and tree select):
- Ticking an item ticks everything inside it.
- An item shows a tick when everything inside it is ticked and a dash (`indeterminate`) when only some of it is ticked.
- Only the highest fully ticked items are saved and listed.

## Goals / Non-Goals

**Goals:**
- Enforce cascading tri-state selection semantics on `HazardousEventDivisionListDialog` computed against `fullTree`.
- Canonicalise selected chips and `onApply` output to the highest fully checked division IDs while preserving pick order and stale/unknown IDs.
- Keep all pure tree-state logic in `divisionTree.ts` so it is directly unit-testable.

**Non-Goals:**
- Migrating `HazardousEventDivisionListDialog` or the surrounding `he-preview` form off `Dialog` / `LegacyButton` (deferred to `DEF-068`).
- Changing `SpatialObservation` persistence, `/api/division/tree` API responses, or database schema.
- Adding a standalone tri-state `Checkbox` primitive to `app/design-system/components/` prematurely before `DEF-068` / Disaster Events form migration.

## Technical Design

### TypeScript Types & Functions Added (`app/domains/hazardous-events/presentation/web/divisionTree.ts`)

- `export type DivisionCheckState = "unchecked" | "indeterminate" | "checked";`
- `export function deriveDivisionSelection(nodes: readonly DivisionTreeNode[], selectedIds: readonly string[]): { checkStates: ReadonlyMap<string, DivisionCheckState>; canonicalSelected: string[] }`
  - Indexes `nodes` in `O(N)` and expands valid `selectedIds` to leaf descendant IDs (`checkedLeaves`), runs a post-order traversal over `nodes` to compute `"checked"`, `"unchecked"`, or `"indeterminate"` for every node, and collects top-most `"checked"` IDs plus deduplicated unknown IDs while preserving prior pick order.
- `export function computeDivisionCheckStates(nodes: readonly DivisionTreeNode[], selectedIds: readonly string[]): ReadonlyMap<string, DivisionCheckState>`
- `export function canonicalizeDivisionSelection(nodes: readonly DivisionTreeNode[], selectedIds: readonly string[]): string[]`
- `export function toggleDivisionNode(nodes: readonly DivisionTreeNode[], selectedIds: readonly string[], nodeId: string): string[]`
  - Unchecks `nodeId` and all its descendants if its current state is `"checked"`; otherwise checks `nodeId` and all its descendants, then returns canonicalised IDs.
- `export function applyDivisionSelectionDelta(nodes: readonly DivisionTreeNode[], selectedIds: readonly string[], addedIds: readonly string[], removedIds: readonly string[]): string[]`
  - Handles single-node toggles as well as multi-key batch changes (`Shift+Click`, `Shift+Arrow`, `Mod+A`) in one pass without parent/child self-cancellation.
- `export function removeDivisionSelection(nodes: readonly DivisionTreeNode[], selectedIds: readonly string[], idToRemove: string): string[]`
  - Removes all leaf descendants of `idToRemove` if found in `nodes`, or filters out `idToRemove` if stale/unknown, returning canonicalised IDs.

### Database, Schema & Form-CSV-API Impact

- **Drizzle schema / migrations**: None.
- **Form-CSV-API `fieldsDef` pipeline**: None. `HazardousEventDivisionListDialog` still returns `readonly string[]` via `onApply`.

### Testing Tier Rationale

- Pure unit tests (`divisionTree.test.ts`) exercise the post-order tri-state derivation, promotion/demotion, canonicalisation, and unknown-ID handling without DOM or DB overhead.
- DOM component tests (`HazardousEventDivisionListDialog.dom.test.tsx`) run in jsdom to verify React Aria `Tree` + controlled `Checkbox` click/keyboard/search/chip interactions. No database or PGlite setup is required.

## UI & Accessibility Specification

### Affected Routes & Presentation Components

- Routes: `app/routes/$lang+/_authenticated+/he-preview+/new.tsx` (`/:lang/he-preview/new`), `app/routes/$lang+/_authenticated+/he-preview+/edit.$id.tsx` (`/:lang/he-preview/edit/:id`)
- Presentation files: `app/domains/hazardous-events/presentation/web/divisionTree.ts`, `app/domains/hazardous-events/presentation/web/HazardousEventDivisionListDialog.tsx`

### Selected Design Tokens & UI Components

- **Tokens**: `border-accent`, `bg-accent`, `text-fg-inverse` from `_docs/design/tokens.css` / `app/styles/all.css` for the checked and indeterminate checkbox indicator; existing legacy-parity dialog surface/border classes (`Dialog.tsx`, `LegacyButton.tsx`) retained under `legacy-exempt`.
- **Components**: `react-aria-components` (`Tree`, `TreeItem`, `TreeItemContent`, `Checkbox`), `lucide-react` (`Check`, `Minus`), `Dialog`, `LegacyButton`.

### Content & Interaction Ground-Truth Checklist

- `Tree` keeps `selectionMode="multiple"`, `selectionBehavior="toggle"`, and `escapeKeyBehavior="none"` with `selectedKeys={checkedKeys}` (all node IDs whose `checkState === "checked"`) and `onSelectionChange` routing single- and multi-key deltas through `applyDivisionSelectionDelta`, paired with `<Checkbox slot="selection" isIndeterminate={checkState === "indeterminate"}>`. This preserves full-row clicking, `Space` toggling on a focused row, `Mod+A` / `Shift+Click` batch selection, `Escape` dialog discard even when rows are selected, `aria-selected`, and E2E row-click selectors while rendering tri-state visuals and cascading selection.
- `checkStates` and `canonicalSelected` are always derived from `fullTree`, never `visibleTree`, so filtered searches never misclassify partially selected parents as fully checked.
- Existing dialog sections (`Expand All`, `Collapse All`, search input, fixed-height scrollable tree, `Selected` chip list, `Apply` / `Discard` footer, loading/error/empty/no-results states) remain unchanged.
- Field/action order: toolbar (`Expand All`, `Collapse All`, search), tree caption + tree rows, `Selected` heading + chips, footer (`Apply`, `Discard`).

### Responsive, Keyboard, Target Size & Accessibility Expectations

- **Responsive**: fixed-width dialog (`max-w-5xl`, `w-11/12` / `max-xl:w-9/10` / `max-md:w-19/20`), tree region scrolls independently (`h-96 min-h-24 overflow-auto`), chips wrap inside `max-h-24 overflow-y-auto`.
- **Keyboard & focus order**: `Tab` moves across toolbar buttons, search input, tree items, chips, and footer actions; arrow keys navigate tree items and expand/collapse branches; `Space` toggles the focused row or checkbox; `Escape` clears a non-empty search box first or discards the dialog when empty (including when tree rows are selected). Focus rings (`data-focus-visible:ring-2 data-focus-visible:ring-blue-200` on `TreeItem`, `group-data-focus-visible:ring-2 group-data-focus-visible:ring-blue-200` on `<Checkbox>`) remain visible both on row focus and inner checkbox focus.
- **Target size**: `<Checkbox slot="selection">` renders a `16x16` indicator while the enclosing `TreeItem` row (`min-h > 24px`, `py-1`) is clickable across its full width via `selectionBehavior="toggle"`; toolbar/footer buttons and chip remove targets remain unchanged.
- **Accessible names & label-in-name**: `<Checkbox slot="selection">` pairs with sibling `{node.name}` via React Aria's `useTreeItem` selection-checkbox labelling (`aria-labelledby` / `"Select <node.name>"`); native `input.indeterminate` exposes mixed state to assistive tech; chip remove buttons use `Remove {{name}}` with unescaped `/`.
- **Copy & localisation**: reuses existing `hazardous-events` translation keys (`form.spatial_footprint.division_dialog.*`) with no new strings and no em-dashes in UI copy.
- **Documented deviation**: `HazardousEventDivisionListDialog` keeps its legacy-parity `Dialog` / `LegacyButton` chrome (`ui-classification: legacy-exempt`) until the coordinated HE UI upgrade in `DEF-068`.
