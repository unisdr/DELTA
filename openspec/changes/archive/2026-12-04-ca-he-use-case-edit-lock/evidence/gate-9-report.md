# Gate 9 report: ca-he-use-case-edit-lock (roadmap 6n)

## Pins and classification

| Item              | Value                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ |
| ui-classification | `legacy-exempt` (Q8; DEF-068)                                                                                            |
| design-system     | `unisdr/delta-design` `v0.7.3` @ `9107103efc7b192c3aa898ba99a508da57988a09`                                              |
| feature-prototype | `unisdr/delta-feature-prototypes` @ `e24b8ad4dee319d5efa2a7c57fca30948f130bd0`, `not-required`, exception in `design.md` |
| Parity reference  | (a) `HazardousEventCsvImportPage.tsx` as shipped by 6d-2, and design.md D18                                              |
| Test data         | One valid and one corrupt seeded event in a disposable tenant of `e2e_playwright`; 1280 and 375 px; EN and FR            |

## 9a: design system

- `yarn check:design-system --verify-spec --change ca-he-use-case-edit-lock --base origin/dev`: PASS.
- `yarn check:design-system --change ca-he-use-case-edit-lock`: PASS.
- By reading: no new component, token, colour, icon or interactive control; one existing class string,
  `list-disc pl-6`; sentence-case copy without em dashes (`csvLocales.test.ts`).

## 9b: accessibility

`yarn test:e2e tests/e2e/hazardous-events/he-preview-csv.spec.ts`, 2026-12-03:

- First run: 12 passed, 1 failed. The failure was the first test, on the login navigation's 60 s timeout.
- Second run, alone: 13 passed.
- The two new tests run `runWcag22A11yCheck` on the skipped result at 1280 and 375 px, in EN and FR (no
  violations), and the keyboard order file input, Type, Import, back link.

## 9c: parity (fresh `visual-parity-reviewer`)

All 11 D18 items PASS. Items 2, 5, 6, 7 and 9 rest on source and DOM tests; they have no screenshot.

Screenshots (`test-results/gate-9/ca-he-use-case-edit-lock/`, not committed):
`csv-skipped-{en,fr}-{desktop,375px}.png`.

| Finding | Severity | Summary                                                                       | Status                       |
| ------- | -------- | ----------------------------------------------------------------------------- | ---------------------------- |
| F1      | Low      | No gap between the result block and the form; same at HEAD                    | Accepted (human, 2026-12-03) |
| F2      | Low      | FR "le support", while the page footer says "Soutien"                         | Copy final (2026-12-04)      |
| F3      | Low      | On a rollback the alert says "Fix 1 problem", which the uploader cannot do    | Accepted (human, 2026-12-03) |
| F4      | Info     | The result block moves the form down; inherited                               | Accepted (human, 2026-12-03) |
| F5      | Info     | The skipped summary is plain text, the failure summary is bold; D18 as stated | Accepted (human, 2026-12-03) |
| F6      | Info     | The status region mounts with its text, so its announcement is unproven       | Accepted (human, 2026-12-03) |

Not verified: screen-reader announcement, and a pixel comparison with HEAD.

## Delta after the 6f rebase (2026-12-03, task 23.9)

Presentation files in this delta: `HazardousEventsController.server.ts` only. It renders nothing (Q23).

- 9a: both commands above, run again on this delta: PASS.
- 9b and 9c: not applicable, because no rendered output changes.
