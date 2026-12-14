# Design

## UI Design Governance Metadata

```yaml
ui-classification: react-aria

design-system:
  repository: https://github.com/unisdr/delta-design
  version-or-tag: v0.7.5
  commit: 6a4628cd2ad6fd29d4bf738ce29cae38b7322506

feature-prototype:
  repository: https://github.com/unisdr/delta-feature-prototypes
  status: not-required
  exception-reason: Design-system sync from unisdr/delta-design v0.7.5 (tokens, docs, and primitive height/toast-limit alignment); no feature-level layout or prototype changes.
```

## Context

`unisdr/delta-design` has moved from **v0.7.3** (`9107103`) to **v0.7.5** (`6a4628cd2ad6fd29d4bf738ce29cae38b7322506`). Compared to `v0.7.3`, the upstream changes affecting existing code in this repository are:

1. **Semantic chart tokens**: 8 new CSS custom properties (`--chart-category-1..3`, `--chart-magnitude-1..5`) added to `tokens.css` and `tokens.json`.
2. **Dialog height rule**: dialogs must never exceed the window height (`max-height: calc(100dvh - 32px)`), with header and footer remaining fixed and only the content body scrolling.
3. **Single-toast rule**: `maxStack` changed from `3` to `1` — only one toast displays at a time, and a new toast closes the currently visible one.
4. **Writing / required-field rule**: required fields display `(required)` in `--fg-2` after the label, while optional fields have no marker. (`TextField.tsx` and `SelectField.tsx` already satisfy this rule.)

## Goals / Non-Goals

**Goals:**

- Sync `_docs/design/{DESIGN.md,tokens.css,tokens.json}` verbatim to `unisdr/delta-design` `v0.7.5` (`6a4628c`) and update `_docs/design/README.md`.
- Expose all 8 new `--chart-*` semantic tokens in `app/styles/all.css` `@theme` and enforce them in `tests/unit/design-system/tokenSync.test.ts`.
- Align `ModalDialog.tsx` with the `v0.7.5` viewport-height and scrollable-body rule.
- Align `ToastRegion.tsx` and the 4 migrated settings pages (`SystemSettingsPage`, `ApiKeysPage`, `AccessManagementPage`, `OrganizationManagementPage`) with the `v0.7.5` single-toast rule.

**Non-Goals:**

- Implementing the new `v0.7.5` Site Footer component or `TreeSelect` cascading multi-select component (separate feature work requiring dedicated OpenSpec proposals and prototypes).
- Changing form field requiredness on individual pages.
- Modifying `legacy-exempt` Hazardous Events parity components (`Dialog.tsx`, `Toast.tsx`, etc.).
- Modifying database schema, backend models, or the Form-CSV-API `fieldsDef` pipeline.

## Decisions

### 1. Affected Components, Routes, and Selected Tokens

- **Read-only sync & theme wiring**: `_docs/design/{DESIGN.md,tokens.css,tokens.json}` + `app/styles/all.css` `@theme` mapping `--color-chart-category-1..3` (`var(--chart-category-1..3)`) and `--color-chart-magnitude-1..5` (`var(--chart-magnitude-1..5)`).
- **`ModalDialog` (`app/design-system/components/ModalDialog.tsx`)**:
  - Consumes existing semantic tokens (`bg-surface`, `bg-overlay`, `border-border`, `border-border-subtle`, `text-fg`, `text-fg-2`, `shadow-lg`, `rounded-xl`).
  - Uses `max-h-[calc(100dvh-32px)]` on `<Modal>` (`16px` space above and below), `flex min-h-0 flex-1 flex-col` on `<Dialog>`, `shrink-0` on the header and footer containers, and `min-h-0 flex-1 overflow-y-auto` on the body container.
  - Preserves `isDismissable={false}` (outside-click does not dismiss) and `isKeyboardDismissDisabled={false}` (Escape and header Close button dismiss), as well as `32x32` close button target size and `aria-label={closeLabel}`.
- **`ToastRegion` (`app/design-system/components/ToastRegion.tsx`) & 4 settings pages**:
  - Consumes existing semantic tokens (`bg-toast`, `text-fg-inverse`, `text-good-on-dark`, `text-crit-border`, `shadow-lg`, `rounded-lg`).
  - `ToastRegion` slices `toasts.slice(-1)` instead of `toasts.slice(-3)`.
  - `SystemSettingsPage.tsx`, `ApiKeysPage.tsx`, `AccessManagementPage.tsx`, and `OrganizationManagementPage.tsx` clear any pending timers in `toastTimersRef.current` before calling `setToasts([{ id, message, tone }])`.
  - Preserves `role="alert"` for error toasts and `role="status"` for success toasts, bottom-right `320px` width (`w-80 max-w-[calc(100vw-32px)]`), and `dismissLabel` accessible name.
- **No route structure, column/sorting/filtering/pagination defaults, or copy changes**: Existing migrated routes (`$lang+/settings+...`) keep their current columns, filters, pagination (`25/50/100`), empty/loading/error/delete states, responsive breakpoints (`375px` / `768px` / `1280px`), sentence-case copy, and zero em dashes.

### 2. TypeScript Types, Database Schema & Form-CSV-API Impact

- **TypeScript types/interfaces added or changed**: None. `ModalDialogProps`, `ToastRegionProps`, and `ToastItem` retain their exact public signatures.
- **Drizzle schema / Form-CSV-API `fieldsDef` impact**: None.
- **Test infrastructure**: Vitest (`yarn test:design` in node environment for `tokenSync.test.ts`; `yarn vitest run tests/dom/` in jsdom environment for `design-system-ui.dom.test.tsx` and the migrated page DOM suites). No PostgreSQL or PGlite database interaction is required for the component/token tests; `yarn test:run2` runs as the final pre-archive regression gate.

### 3. Content, Accessibility & Keyboard Ground-Truth Checklist

- **WCAG 2.2 AA**: Minimum `24x24` CSS px targets (`32x32` icon buttons), focus trapped inside `ModalDialog`, Escape and Close button dismissal preserved, `overflow-y-auto` body ensures long modal content remains keyboard-scrollable without clipping header/footer actions.
- **Copy & writing rules**: Sentence case, UK English (`organization`), hyphens (no em dashes), `(required)` in `text-fg-2` already handled by `TextField` / `SelectField`.
- **Deviations**: None for synced tokens/dialog/toast rules. Net-new `v0.7.5` Site Footer and `TreeSelect` multi-select features are intentionally deferred to dedicated feature changes.

## Risks / Trade-offs

- **Prettier on read-only design files**: `_docs/design/{DESIGN.md,tokens.css,tokens.json}` are verbatim upstream copies and must NOT be reformatted by Prettier (`npx prettier --write` should target only our edited files).
- **Local Docker `.react-router/types` permissions**: If `.react-router/types` is owned by `nobody:nogroup` from Docker, Vitest / React Router typegen may hit `EACCES` until stale root-owned `.react-router/types` is moved aside (matching existing `.react-router/types.stale*` directories).
- **4 duplicated `addToast` handlers**: Updating `addToast` in all 4 migrated pages is small and explicit; extracting a shared toast hook is left out of scope to keep the diff strictly minimal.
