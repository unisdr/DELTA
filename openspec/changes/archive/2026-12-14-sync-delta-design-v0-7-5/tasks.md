# Tasks

## 1. Read-Only Design System Sync & Theme Token Wiring

- [x] 1.1 Update `tests/unit/design-system/tokenSync.test.ts` (TDD Red) to include the 8 new semantic chart tokens (`--chart-category-1..3`, `--chart-magnitude-1..5`) in `REQUIRED_SEMANTIC_TOKENS`, and verify `yarn vitest run tests/unit/design-system/tokenSync.test.ts` fails before syncing/wiring.
- [x] 1.2 Sync `_docs/design/DESIGN.md`, `_docs/design/tokens.css`, and `_docs/design/tokens.json` verbatim from `unisdr/delta-design` commit `6a4628cd2ad6fd29d4bf738ce29cae38b7322506` (reusing `/tmp/delta-design-upstream` if present, or cloning at `6a4628c`, then cleaning up `/tmp/delta-design-upstream`), and update `_docs/design/README.md` to reference **v0.7.5** (`6a4628c`); verify `git diff _docs/design/` shows only upstream v0.7.5 changes and README version update.
- [x] 1.3 Wire `--color-chart-category-1..3` and `--color-chart-magnitude-1..5` into the first `@theme` block in `app/styles/all.css` and verify `yarn vitest run tests/unit/design-system/tokenSync.test.ts` and `yarn test:design` pass.

## 2. ModalDialog Height & Scrollable Body Rule

- [x] 2.1 Add failing DOM test assertions in `tests/dom/design-system-ui.dom.test.tsx` (TDD Red) verifying `ModalDialog` sets `max-h-[calc(100dvh-32px)]` on the modal panel, keeps header and footer non-shrinking (`shrink-0`), and makes only the body region scrollable (`overflow-y-auto`), and verify `yarn vitest run tests/dom/design-system-ui.dom.test.tsx` fails as expected.
- [x] 2.2 Update `app/design-system/components/ModalDialog.tsx` so `<Modal>` uses `max-h-[calc(100dvh-32px)]`, `<Dialog>` uses `flex min-h-0 flex-1 flex-col outline-none`, header and footer use `shrink-0`, and body uses `min-h-0 flex-1 overflow-y-auto`; verify `yarn vitest run tests/dom/design-system-ui.dom.test.tsx` passes.

## 3. ToastRegion & Migrated Page Single-Toast Rule

- [x] 3.1 Add a failing DOM test in `tests/dom/design-system-ui.dom.test.tsx` (TDD Red) passing multiple `ToastItem` entries to `ToastRegion` and asserting only the most recent toast renders; verify `yarn vitest run tests/dom/design-system-ui.dom.test.tsx` fails before implementation.
- [x] 3.2 Update `app/design-system/components/ToastRegion.tsx` to render `toasts.slice(-1)` and verify `yarn vitest run tests/dom/design-system-ui.dom.test.tsx` passes.
- [x] 3.3 Update `addToast` in `app/pages/SystemSettingsPage.tsx`, `app/pages/ApiKeysPage.tsx`, `app/pages/AccessManagementPage.tsx`, and `app/pages/OrganizationManagementPage.tsx` to clear prior timers in `toastTimersRef.current` and call `setToasts([{ id, message, tone }])`; verify `yarn vitest run tests/dom/` passes across all migrated page DOM suites.

## 4. Quality Gates & Verification

- [x] 4.1 Quality gate 1 of 10: Run `yarn test:design` and `yarn vitest run tests/dom/` after all edits/refactors and verify all tests pass.
- [x] 4.2 Quality gate 2 of 10: Run `yarn tsc` and verify zero TypeScript errors.
- [x] 4.3 Quality gate 3 of 10: Run scoped `npx prettier --check _docs/design/README.md app/styles/all.css app/design-system/components/ModalDialog.tsx app/design-system/components/ToastRegion.tsx app/pages/SystemSettingsPage.tsx app/pages/ApiKeysPage.tsx app/pages/AccessManagementPage.tsx app/pages/OrganizationManagementPage.tsx tests/unit/design-system/tokenSync.test.ts tests/dom/design-system-ui.dom.test.tsx` (never formatting read-only `_docs/design/{DESIGN.md,tokens.css,tokens.json}`) and verify Prettier clean.
- [x] 4.4 Quality gate 4 of 10: Check `.github/skills/anti-pattern-check/SKILL.md` against the diff and confirm no anti-patterns were introduced.
- [x] 4.5 Quality gate 5 of 10: Invoke `solid-reviewer` agent on the changed files and resolve any findings.
- [x] 4.6 Quality gate 6 of 10: Perform a full-diff documentation review via a fresh subagent (comments explain WHY not WHAT, accurate `README.md` / spec notes).
- [x] 4.7 Quality gate 7 of 10: Check `.github/copilot-instructions.md` conventions (including preserving `Makefile` untouched).
- [x] 4.8 Quality gate 8 of 10: Run `.github/skills/code-review/SKILL.md` in full via a fresh subagent and resolve any findings.
- [x] 4.9 Quality gate 9 of 10: Run Gate 9a (`yarn check:design-system --verify-spec --change "sync-delta-design-v0-7-5"` and `yarn check:design-system --files ...` plus `.github/skills/design-system-check/SKILL.md`), verify `yarn build` succeeds, and record verification evidence under `openspec/changes/sync-delta-design-v0-7-5/evidence/gate-9-report.md` (with note that `feature-prototype.status: not-required` applies to Gate 9c; run Gate 9b Playwright check if local app/DB server is available, otherwise record DOM + static + build scope).
- [x] 4.10 Quality gate 10 of 10: Run an independent second-opinion review via a second fresh subagent (or note platform equivalent/skip if unavailable).
- [x] 4.11 Mandatory regression task: Run `yarn test:run2` (full Vitest node + dom suite) and confirm zero new failures before archiving.

## Workflow follow-up

- Run `/opsx:archive` for `sync-delta-design-v0-7-5` on the same branch after human diff and evidence review, before raising the PR.
