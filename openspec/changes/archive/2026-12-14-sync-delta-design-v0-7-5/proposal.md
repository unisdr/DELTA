# Proposal

## Why

[`unisdr/delta-design`](https://github.com/unisdr/delta-design) has advanced from **v0.7.3** (`9107103`) to **v0.7.5** (`6a4628cd2ad6fd29d4bf738ce29cae38b7322506`). Syncing the read-only design-system specification and tokens, wiring the new semantic chart tokens into Tailwind CSS v4, and aligning `ModalDialog` and `ToastRegion` (plus migrated settings pages) with the updated dialog height and single-toast rules keeps DELTA's tokens, documentation, and React Aria primitives aligned with the design authority.

## What Changes

- Sync `_docs/design/DESIGN.md`, `_docs/design/tokens.css`, and `_docs/design/tokens.json` verbatim from `unisdr/delta-design` `v0.7.5` (`6a4628c`), and update `_docs/design/README.md` to record the pinned version and commit.
- Expose the 8 new semantic chart tokens (`--chart-category-1..3`, `--chart-magnitude-1..5`) in `app/styles/all.css` `@theme` and verify them in `tests/unit/design-system/tokenSync.test.ts`.
- Update `ModalDialog` (`app/design-system/components/ModalDialog.tsx`) to enforce the v0.7.5 dialog height rule (`max-h-[calc(100dvh-32px)]`, fixed `shrink-0` header and footer, scrollable `min-h-0 flex-1 overflow-y-auto` body).
- Update `ToastRegion` (`app/design-system/components/ToastRegion.tsx`) to render at most one toast at a time (`toasts.slice(-1)`), and update `addToast` in the 4 migrated settings pages (`SystemSettingsPage`, `ApiKeysPage`, `AccessManagementPage`, `OrganizationManagementPage`) to clear prior auto-dismiss timers and replace the active toast (`setToasts([{ id, message, tone }])`).
- Add DOM tests in `tests/dom/design-system-ui.dom.test.tsx` covering `ModalDialog` viewport-height/scroll structure and `ToastRegion` single-toast behavior.
- **Explicitly out of scope**: implementing the new v0.7.5 Site Footer component, implementing a `TreeSelect` cascading multi-select component, changing page-level form field requiredness, modifying legacy Hazardous Events parity components (`Dialog.tsx`, `Toast.tsx`, etc.), and touching the unrelated local `Makefile` diff.

### Expected File Inventory

| File                                           | Reason                                                                                       |
| ---------------------------------------------- | -------------------------------------------------------------------------------------------- |
| `_docs/design/DESIGN.md`                       | Verbatim read-only copy from `unisdr/delta-design` `v0.7.5` (`6a4628c`)                      |
| `_docs/design/tokens.css`                      | Verbatim read-only copy from `unisdr/delta-design` `v0.7.5` (`6a4628c`)                      |
| `_docs/design/tokens.json`                     | Verbatim read-only copy from `unisdr/delta-design` `v0.7.5` (`6a4628c`)                      |
| `_docs/design/README.md`                       | Update pinned version/commit reference to `v0.7.5` (`6a4628c`)                               |
| `app/styles/all.css`                           | Map `--color-chart-category-1..3` and `--color-chart-magnitude-1..5` in `@theme`             |
| `tests/unit/design-system/tokenSync.test.ts`   | Add the 8 `--chart-*` tokens to `REQUIRED_SEMANTIC_TOKENS`                                   |
| `app/design-system/components/ModalDialog.tsx` | Enforce v0.7.5 viewport height cap with pinned header/footer and scrollable body             |
| `app/design-system/components/ToastRegion.tsx` | Enforce single-toast display (`toasts.slice(-1)`)                                            |
| `tests/dom/design-system-ui.dom.test.tsx`      | Add DOM unit tests for `ModalDialog` scroll/height layout and `ToastRegion` single-toast cap |
| `app/pages/SystemSettingsPage.tsx`             | Clear prior timers and replace active toast in `addToast`                                    |
| `app/pages/ApiKeysPage.tsx`                    | Clear prior timers and replace active toast in `addToast`                                    |
| `app/pages/AccessManagementPage.tsx`           | Clear prior timers and replace active toast in `addToast`                                    |
| `app/pages/OrganizationManagementPage.tsx`     | Clear prior timers and replace active toast in `addToast`                                    |

## Capabilities

### New Capabilities

_(None — all changes update or extend the existing `design-system-components` capability.)_

### Modified Capabilities

- `design-system-components`: Update `ModalDialog` to enforce the v0.7.5 max-height and fixed header/footer with scrollable body rule, add single-toast stacking (`maxStack: 1`) for `ToastRegion` and migrated page toast handlers, and require the 8 new `v0.7.5` semantic chart tokens to be mapped in `@theme` and checked by `validateTokenSync()`.

## Impact

- **Database / Migrations**: **No DB migration required.**
- **Security / Multi-tenancy**: Not security-, auth-, or multi-tenancy-sensitive.
- **Affected code**: Read-only design docs/tokens under `_docs/design/`, Tailwind `@theme` in `app/styles/all.css`, `ModalDialog` and `ToastRegion` primitives in `app/design-system/components/`, and `addToast` state handlers in the 4 migrated settings pages under `app/pages/`.
- **Test approach**: Vitest unit tests (`yarn test:design`), Vitest jsdom component and page tests (`yarn vitest run tests/dom/`), Gate 9a static compliance (`yarn check:design-system`), TypeScript check (`yarn tsc`), production build (`yarn build`), and full PGlite regression (`yarn test:run2`) before archiving.
