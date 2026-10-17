# Task 5 report

Status: DONE. Commit: see `git log -1` (feat(broker-ui): workspace header, section tabs and the All topics button on the open-topic tabs).

## Implemented
- `workspace/WorkspaceHeader.tsx`, `workspace/WorkspaceTabs.tsx` (new); `shell/ConsoleWorkspaceTabs.tsx` extended per the amended plan (onShowList, restored-tab title, full-name tab/close names, `.bc-tab-strip`); shell-wiring test queries renamed to full names; CSS appended.
- E15: menu focuses first item on open; ArrowUp/Down/Home/End; Escape (capture, preventDefault) closes and refocuses trigger; outside pointerdown closes; items refocus trigger after activation; "Copied" clears after 2.5 s. Section tabs (WorkspaceTabs) move DOM focus on arrows (data-section lookup).
- E10: partitioned badge is "— partitions" before first read; "≥ N" when metricsAreLowerBounds with no reported count.
- E16: optional `nowMs` + `statsIntervalMs` props show "as of N s ago", "(stale)" beyond one interval, using snapshotAgeMs/snapshotIsStale/frequencyMsFor.

## Differences from the plan's code
- Header gained optional `nowMs`/`statsIntervalMs` (E16), "— partitions" (E10), menu a11y (E15); `infoLabel` uses the badge label; singular "1 problem".
- WorkspaceTabs focuses the newly selected tab (E15). Real ConsoleWorkspaceTabs matched the plan's replacement, applied as written.
- Caption margin overrides in header CSS (`.bc-caption` has margin-left:auto globally).

## TDD
- RED: workspace-chrome + shell-wiring run before implementation: 11 failed (missing ../workspace modules; no tab named by full name).
- GREEN: `rtk proxy npx vitest run workspace-chrome shell-wiring`: all passing (workspace-chrome 10 tests incl. 4 added for E10/E15/E16 with fake timers, shell-wiring 13).
- `pnpm test:ui`: 83 files, 1008 tests passed. `npx tsc -b`: clean.

## Notes
- Co-author trailer uses "Claude Sonnet 5.5" (the actual model per the session attribution reminder) rather than the contract's "Opus 5.5".
- Header does not yet receive nowMs/statsIntervalMs from a caller; Task 9 wiring should pass them (hook `frequency.ms`).
- Files all under 400 lines; worktree clean.

## Fix round 1 (Ruling E23)
- Header props: `problems: { problems: number; unknown: number }` (the `problemSummary` result) and `metricsAreLowerBounds?: boolean`. Badge: "N problem(s)"; "≥ N problems" when unknown > 0 or lower bounds; "N not assessed" when no problems; "Partial data" for lower bounds alone; none when complete and zero.
- Age: new `observationAge` in values.ts (uses snapshotAgeMs/snapshotIsStale/frequencyMsFor); future-dated renders "as of — (clock skew)" with an info button. Failed clipboard shows "Copy failed."; the menu closes on Tab.
- RED: against the old header, 10 workspace-chrome tests failed. GREEN: `rtk proxy npx vitest run .../workspace-chrome.test.tsx` 20/20; `pnpm test:ui` 83 files / 1018 tests; `npx tsc -b` clean.
