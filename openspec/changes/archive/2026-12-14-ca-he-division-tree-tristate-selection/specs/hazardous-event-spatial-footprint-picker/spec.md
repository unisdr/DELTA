## Purpose

Updates the division-tree selection behaviour of `HazardousEventDivisionListDialog` inside `hazardous-event-spatial-footprint-picker` so hierarchical geographic-level picking follows cascading tri-state checkbox semantics and canonical highest-fully-checked persistence.

## MODIFIED Requirements

### Requirement: The division tree dialog matches legacy's "Select geographic level" picker, with checkbox multi-select and Apply/Discard

The division tree MUST open in a fixed-width dialog (legacy's `min(92vw, 64rem)`, narrowing on
small screens) titled "Select geographic level", with "Expand All", "Collapse All", and a search
box above a "Geographic levels" tree. Levels MUST start collapsed and expand/collapse per node.
Each division MUST be selectable by a cascading tri-state checkbox computed against the full
division tree; canonical selected divisions MUST be listed below the tree as removable path chips
that wrap within the fixed width (the dialog never widens). The tree area MUST have a fixed height
and be the only part that scrolls when levels are expanded — the toolbar, selections, and footer
stay visible, and the dialog never exceeds the screen height. "Apply" MUST commit the canonical
checked divisions back to the Add/Edit dialog; "Discard", Escape, outside-click, and the close icon
MUST discard this session's changes — except Escape inside a non-empty search box, which MUST only
clear the search.

#### Scenario: Search narrows the tree to matches and their ancestors

- **WHEN** the user types into the tree dialog's search box
- **THEN** only divisions whose names match (case-insensitively), plus their ancestors, remain,
  expanded so the matches are visible
- **AND** a "No results found" message shows when nothing matches
- **AND** divisions checked before searching stay selected

#### Scenario: Escape in a non-empty search box clears it instead of discarding

- **WHEN** the search box has text and the user presses Escape in it
- **THEN** the search is cleared and the tree dialog stays open with its checked divisions
- **WHEN** the user presses Escape again with the search box empty
- **THEN** the tree dialog is discarded as usual

#### Scenario: Unknown divisions are labelled the same everywhere in the picker

- **WHEN** a division id is not in the tenant's division tree (or the tree failed to load)
- **THEN** its picker row, the Add/Edit dialog's read-only field and its tree-dialog chip all show
  "Unknown division (id)" — never a bare id
- **AND** once the tree has loaded in this page, later dialogs show breadcrumb paths from their
  first frame, without a loading or unknown-label flash

#### Scenario: Expand All and Collapse All are disabled when they have nothing to do

- **WHEN** every level is expanded (or none is)
- **THEN** "Expand All" (respectively "Collapse All") is disabled

#### Scenario: Discard keeps the Add/Edit dialog's previous selection

- **WHEN** the user changes the checked divisions and then discards the tree dialog
- **THEN** the Add/Edit dialog's geographic-level field still shows the divisions it had before

## ADDED Requirements

### Requirement: Cascading tri-state selection and canonical highest-fully-checked output in the division tree

`HazardousEventDivisionListDialog` SHALL derive every division node's check state (`checked`,
`indeterminate`, or `unchecked`) in post-order against the full division tree (`fullTree`), never
against the search-filtered subset. A parent node MUST be `checked` if and only if all of its
children are `checked`, `unchecked` if all of its children are `unchecked`, and `indeterminate`
otherwise. Only the highest fully checked nodes (plus any stale division IDs absent from `fullTree`)
MUST be displayed as selected chips and emitted to `onApply`.

#### Scenario: Checking a subset of children marks ancestors indeterminate and emits only the checked child

- **WHEN** a branch has multiple children and the user checks only a subset of them
- **THEN** the checked child's checkbox is `checked`
- **AND** its parent and ancestor checkboxes are `indeterminate` (not `checked`)
- **AND** the selected chips and `onApply` output contain only the checked child ID

#### Scenario: Checking all remaining children promotes the parent and collapses chips to the parent ID

- **WHEN** the user checks the remaining unchecked child of a partially checked branch
- **THEN** the parent checkbox transitions from `indeterminate` to `checked`
- **AND** the selected chips and `onApply` output replace the individual child IDs with the parent ID

#### Scenario: Unchecking one child of a fully checked branch demotes the parent to indeterminate

- **WHEN** a parent branch is `checked` and the user unchecks one of its children
- **THEN** the parent checkbox transitions to `indeterminate`
- **AND** the selected chips and `onApply` output expand to the remaining checked sibling IDs

#### Scenario: Clicking an indeterminate or checked parent cascades to all descendants

- **WHEN** the user clicks an `indeterminate` parent checkbox
- **THEN** that parent and all of its descendants become `checked`
- **WHEN** the user clicks a `checked` parent checkbox
- **THEN** that parent and all of its descendants become `unchecked`

#### Scenario: Search-filtered selection evaluates tri-state against the full tree and keeps hidden picks

- **WHEN** one branch is already selected and the user searches so that only one child of another multi-child branch is visible and checks that child
- **THEN** the filtered branch's parent checkbox displays `indeterminate` (reflecting its hidden unchecked siblings in `fullTree`)
- **AND** hidden selections in other branches remain present in the chips and `onApply` output

#### Scenario: Pre-filled parent IDs cascade on open and stale IDs remain visible and removable

- **WHEN** the dialog opens with `initialSelectedIds` containing a parent division ID and an unknown stale ID not in `fullTree`
- **THEN** the parent and all its descendants appear `checked`, ancestors appear `indeterminate`, and both the parent and `"Unknown division (id)"` chips are shown
- **AND** toggling valid tree nodes preserves the stale ID until its chip is removed

#### Scenario: Removing a branch chip unchecks the branch and all its descendants

- **WHEN** the user clicks the remove button on a selected division chip
- **THEN** that division and all of its descendants become `unchecked` and are removed from the `onApply` output
