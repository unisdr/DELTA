## MODIFIED Requirements

### Requirement: ModalDialog primitive enforces non-backdrop dismissal and focus trapping

The `ModalDialog` primitive SHALL use non-backdrop dismissal and keyboard Escape handling so modals close only via Escape, the header close button, or explicit footer actions, and never via outside backdrop clicks. In addition, the modal container SHALL never exceed the viewport height minus 32px vertical spacing (16px above and below), keeping the header and optional footer pinned while only the content body between them scrolls when content overflows.

#### Scenario: ModalDialog ignores backdrop click and closes on Escape

- **GIVEN** `ModalDialog` is rendered with `isOpen={true}`
- **WHEN** the user clicks the overlay scrim outside the dialog
- **THEN** `onOpenChange(false)` MUST NOT be called
- **AND** when the user presses `Escape`, `onOpenChange(false)` MUST be called

#### Scenario: ModalDialog constrains height to viewport and scrolls only the body

- **GIVEN** `ModalDialog` is rendered with `isOpen={true}`, a title, overflowing body content, and a footer
- **WHEN** the dialog is displayed
- **THEN** the modal panel MUST constrain its maximum height to `calc(100dvh - 32px)`
- **AND** the header and footer MUST remain non-shrinking while only the body region scrolls vertically

#### Scenario: ModalDialog without footer keeps header pinned and body scrollable

- **GIVEN** `ModalDialog` is rendered with `isOpen={true}` and no `footer` prop
- **WHEN** the dialog is displayed with long content
- **THEN** the header MUST remain pinned at the top and the body region MUST remain scrollable within the viewport cap

## ADDED Requirements

### Requirement: ToastRegion primitive displays at most one toast at a time

The `ToastRegion` primitive and migrated settings page toast handlers (`SystemSettingsPage`, `ApiKeysPage`, `AccessManagementPage`, `OrganizationManagementPage`) SHALL display at most one toast notification at a time (`maxStack: 1`). When a new toast is added while an earlier toast is still visible, the new toast MUST immediately replace the previous toast and cancel any pending auto-dismiss timer belonging to the replaced toast.

#### Scenario: ToastRegion renders only the most recent toast when given multiple items

- **GIVEN** `ToastRegion` receives multiple `ToastItem` entries in `toasts`
- **WHEN** `ToastRegion` renders
- **THEN** only the most recent toast MUST be rendered in the notification region
- **AND** earlier toast messages MUST NOT be visible simultaneously

#### Scenario: Adding a new toast on a migrated page replaces the active toast and cancels its timer

- **GIVEN** a migrated settings page (`SystemSettingsPage`, `ApiKeysPage`, `AccessManagementPage`, or `OrganizationManagementPage`) is displaying an active success toast with a 4-second auto-dismiss timer
- **WHEN** a subsequent action triggers a new toast before 4 seconds elapse
- **THEN** the active toast MUST be replaced immediately by the new toast
- **AND** the superseded timer MUST be cleared so it cannot dismiss the newly displayed toast prematurely

#### Scenario: ToastRegion renders nothing when toast list is empty

- **GIVEN** `ToastRegion` receives an empty `toasts` array
- **WHEN** `ToastRegion` renders
- **THEN** no notification region MUST be rendered in the DOM

### Requirement: Semantic chart tokens from delta-design v0.7.5 are wired into Tailwind theme and verified by tokenSync

The local read-only design-system files (`_docs/design/DESIGN.md`, `_docs/design/tokens.css`, `_docs/design/tokens.json`) SHALL match `unisdr/delta-design` `v0.7.5` (`6a4628c`). `app/styles/all.css` SHALL expose all 8 `v0.7.5` semantic chart tokens in `@theme`, and `validateTokenSync()` SHALL verify version parity and `@theme` coverage for all required semantic tokens.

#### Scenario: Workspace token sync passes with v0.7.5 chart tokens wired

- **GIVEN** `_docs/design/tokens.css` and `_docs/design/tokens.json` are synced to `v0.7.5` and `app/styles/all.css` maps all 8 `--chart-*` tokens in `@theme`
- **WHEN** `validateTokenSync()` runs against the workspace
- **THEN** it MUST report zero missing imports, zero missing `@theme` mappings, zero missing font files, and no version mismatch

#### Scenario: Token sync fails if a chart token or version parity is broken

- **GIVEN** a fixture repository where `tokens.css` defines `--chart-category-1` (or another required semantic token) that is omitted from `@theme` in `app/styles/all.css`, or where `tokens.css` and `tokens.json` versions differ
- **WHEN** `validateTokenSync()` runs against that fixture
- **THEN** it MUST report the omitted token in `missingInTheme` or report a `versionMismatch` error
