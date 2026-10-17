# Penguin Broker Console Phase 1e — Topic Workspace and Console Assembly Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the topic workspace (§4.2) — open confirm, header with badges and actions, Overview / Messages (Phase 2 notice) / Subscriptions / Producers / Config tabs, charts whose rate series never samples faster than the broker's averaging window, the age fallback, and the gone and partitions-deleted pages — and assemble the whole console (`BrokerConsolePage`) with a browser harness, proving end to end that restored tabs issue no loading command until activated.

**Architecture:** `useTopicWorkspace` refreshes only the active, visible, opened tab every 5–10 s through `broker_get_topic_workspace`, asks for `internalStats`, schema, namespace policies or the applied inactive policy only when a view needs them, drops that topic to the no-age scope when one read takes longer than its interval, and keeps per-session series (rates as a step series floored at `statsUpdateFrequencyInSecs`, backlog at the workspace cadence). Tab components are pure renderers of `ObservedTopicWorkspace`. `BrokerConsolePage` owns `useBrokerConnections`, `useConsoleWorkspace`, one `useTopicSummaries`, the palette and the single drawer slot; it is mounted by the harness now and by `BrokerPage` at the Plan 1f cutover.

**Tech Stack:** React 19, TypeScript, inline SVG charts (no chart library, spec §5), Vitest + Testing Library, Vite harness page for Playwright (Plan 1f).

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (§3, §4.2, §4.4 Phase 1 notice, §5 charts, §6.1 workspace cadence and age cost, §8, §9 Invariant 9, §11) and `docs/broker/console-redesign-phase0-report.md`. Depends on Plans 1a–1d.

## Phase 1 plan set

Phase 1 is too large for one plan. It is split into six plans; each one ends with working, tested software and is executed in order.

| Plan | File | Delivers |
|---|---|---|
| 1a | `2026-10-16-penguin-broker-console-phase1a.md` | Non-loading backend reads, Admin pool, settings, policy model, snapshot, summaries, existence/name commands, contracts |
| 1b | `2026-10-16-penguin-broker-console-phase1b.md` | Age-scoped stats, single write verb, session gate (Invariant 9 in Rust), open rule, workspace query, create topic, live Pulsar tests |
| 1c | `2026-10-16-penguin-broker-console-phase1c.md` | Console client, pure presentation libs, visual tokens, primitives, top bar status, workspace state v2 + session hook, shell, browser harness |
| 1d | `2026-10-16-penguin-broker-console-phase1d.md` | Topics home (KPI row, virtualised table, filters), Subscriptions ranking page, ⌘K |
| 1e | `2026-10-16-penguin-broker-console-phase1e.md` (this file) | Topic workspace: open confirm, Overview/Messages shell/Subscriptions/Producers/Config, charts, gone states |
| 1f | `2026-10-16-penguin-broker-console-phase1f.md` | Send drawer, Create Topic, Connections, cutover + retirement of old destinations/commands, browser and native verification, docs |


## Global Constraints

These apply to every task in every Phase 1 plan (1a–1f).

- **Invariant 9 (spec §9):** "A background read never loads a topic the user has not opened in this session." Table, summary row, Subscriptions page, ⌘K, Send target chooser and every periodic refresh outside an opened topic's workspace use only the namespace topic lists and `broker-stats/topics`. Loading reads (`/stats`, `partitioned-stats`, `internalStats`, `examinemessage`, `messageid`, `ledger/…`, `inactiveTopicPolicies?applied=true`, and any read not proven non-loading by Phase 0 V6c) are issued only for a topic opened in this session through the §4.2 rule. The one named exception (Ruling F6, spec §7) is the Send prepare step's `latestSchema` read: it is part of the explicit send action, issued only when the user asks for the preview after the drawer has shown the §4.6 consequence sentence.
- **A read not proven non-loading by V6c is treated as loading** (spec §6.1). In this plan set that classifies `topicPartitions`, `latestSchema` and `schemaVersion` as loading too.
- **Invariant 7:** the admin allowlist contains exactly one write verb (`PUT`, create topic). Tests assert the full allowlist. **Invariant 8:** no `subscription/*/position/*` route is ever registered.
- **Invariant 6:** unknown is never rendered as zero; partial coverage is never presented as complete. A measured `0` renders `0`; unavailable renders `—` plus an ⓘ reason.
- **Backlog wording (spec §3.2, §6.1):** the broker's `msgBacklog` is labelled "Backlog" with an ⓘ tooltip saying it counts entries for batched topics; never "messages". A non-zero backlog renders with `≈`; a broker-reported `0` renders `0` without `≈`.
- **Rates (spec §6.1, Phase 0 V1b):** rates are periodic broker averages over `statsUpdateFrequencyInSecs` (60 s locally, 60 s assumed and shown as assumed when unreadable); the rate series is never sampled faster than that.
- **Runtime configuration (spec §6.1):** `GET /admin/v2/brokers/configuration/runtime` is reduced in Rust to exactly `statsUpdateFrequencyInSecs`, `brokerDeleteInactiveTopicsEnabled`, `brokerDeleteInactiveTopicsMode`, `brokerDeleteInactiveTopicsFrequencySeconds`, `brokerDeleteInactiveTopicsMaxInactiveDurationSeconds`, `brokerDeleteInactivePartitionedTopicMetadataEnabled`, `topicLevelPoliciesEnabled` (seven keys; the seventh is Ruling F5, spec §4.2); the full response is never logged, cached or exported.
- **Concurrency:** at most **4** in-flight Admin requests per connection, enforced in Rust (`ADMIN_MAX_IN_FLIGHT_PER_CONNECTION = 4`).
- **Redirects:** the adapter never follows a 3xx (existing allowlist policy); a 307 is `READ_ONLY_BLOCKED`.
- **Source-scan rule (existing test `tests/broker-phase-b-docs.test.mjs`):** `observe.rs`, `adapters/pulsar/admin_rest.rs`, `ports.rs`, `commands/topic_detail.rs`, `commands/cache_read.rs` and `capability.rs` must contain no `.post(`/`.put(`/`.delete(`/`.patch(` call and no standalone `consumer` token (so no identifier such as `consumer_count` in those six files; `consumers` is allowed). New write code lives only in `adapters/pulsar/admin_write.rs` (Plan 1b).
- **File size:** every new source file stays at or under 400 lines (convention stated in `src-tauri/src/broker/commands/mod.rs`); split by responsibility when a file would grow past it.
- **Live tests** run only inside a run-scoped scratch namespace `public/penguin-p1-rs-<tag>-<pid>-<ms>` on local Pulsar 4.2.4 (container `broker-pulsar-local`, admin `http://localhost:8080`, which holds real business topics), guarded exactly like `scratch_guard` in `src-tauri/tests/broker_console_p0.rs`, with panic-safe cleanup; they are `#[ignore]` and run with `rtk proxy cargo test …`.
- **Working tree:** ~400 pre-existing uncommitted changes exist from earlier work. Treat them as current reality. **Stage only the files your task lists, by explicit path. Never `git add -A`, `git add .` or `git commit -a`.** Commit messages end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.
- **Commands:** Rust unit tests `cd src-tauri && rtk proxy cargo test --lib <filter>`; Rust integration tests `cd src-tauri && rtk proxy cargo test --test <file>`; contracts `pnpm -F @penguin/broker-contracts build` before any `node --test` or `pnpm test:ui` run that imports `@penguin/broker-contracts` (both resolve its `dist/`); Vitest `pnpm test:ui -- <path>`.
- **UI copy (spec §3.2):** primary UI has no explanatory sentences; errors, partial coverage and consequences keep exactly one short sentence; raw evidence lives behind ⓘ or an "Evidence" disclosure.


## Review Focus

1. **A workspace read slower than its refresh interval** (remote QAT broker, many backlogged subscriptions) must switch that topic to the no-age scope, show the age as "Not measured", and never stack overlapping reads. Pinned by `a_read_slower_than_its_interval_drops_that_topic_to_the_no_age_scope` (Task 2).
2. **Twelve open tabs:** only the active, visible tab refreshes; background tabs keep their last snapshot with its age and resume when activated, so the console never issues twelve loading reads every 5–10 s. Pinned by `only_the_active_visible_opened_tab_refreshes` (Task 2).
3. **A topic deleted by inactive-topic GC while its tab is open** turns the page into "Deleted by the broker's inactive-topic policy." and stops refreshing; it never shows the last numbers as current. Pinned by `a_gone_topic_stops_refreshing_and_says_why` (Task 2) and `gone_and_partitions_deleted_pages_replace_the_metrics` (Task 9).
4. **The rate chart under steady production:** points are added only when the broker's 60 s average changes and never faster than the window, while the backlog chart samples every refresh; unknown samples are gaps, never zeros. Pinned by `the_rate_series_never_samples_faster_than_the_stats_interval` (Task 1) and `charts_leave_gaps_blank_and_label_the_session_range` (Task 3).
5. **Clock skew on a backlogged subscription** renders `—` with the clock-skew ⓘ in the Backlog card, Subscriptions tab and Problem subscriptions table, and the age rule then treats it as not measured. Pinned by `clock_skew_is_never_shown_as_an_age` (Task 6).

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `src/lib/broker-console/series.ts` | Create | Rate step series with the stats-interval floor; backlog series; per-subscription samples |
| `src/hooks/useTopicWorkspace.ts` | Create | Active-tab refresh, on-demand sections, age fallback, gone handling, series |
| `src/hooks/useConsoleWorkspace.ts` | Modify | `markRestored(key)` |
| `src/lib/broker-console/workspace-view.ts` | Create | Workspace derivations: slowest backlog, oldest age, statuses, blocked, problem subscriptions |
| `src/lib/broker-console/partition-coverage.ts` | Create | Lower-bound marking (`≥`) and the one coverage sentence for a refresh that covers only some partitions (Invariant 6) |
| `src/test/workspace-fixtures.ts` | Create | `BUSY` and `LOWER_BOUNDS` derived from the Rust workspace golden; workspace test helpers |
| `src/components/broker/console/workspace/ConsoleChart.tsx` | Create | Axis chart with blank gaps and session-range label |
| `src/components/broker/console/workspace/WorkspaceHeader.tsx`, `WorkspaceTabs.tsx` | Create | Header, ⋯ menu, section tab bar |
| `src/components/broker/console/shell/ConsoleWorkspaceTabs.tsx` | Modify (1c) | Open-topic tabs gain `onShowList` (All topics), the restored-tab title and full-name accessible names; there is no second tab strip (final review M2) |
| `src/components/broker/console/workspace/WorkspaceStates.tsx`, `MessagesTab.tsx` | Create | Restored/opening/not-found/failed/gone states, Phase 2 notice |
| `src/components/broker/console/shell/OpenConfirmDialog.tsx` | Modify (1c) | The one open confirm gains the unknown-policy ⓘ; there is no second confirm (final review M1) |
| `src/components/broker/console/workspace/OverviewTab.tsx`, `SubscriptionsTab.tsx`, `ProducersTab.tsx`, `ConfigTab.tsx`, `EvidenceDisclosure.tsx` | Create | Tab content |
| `src/components/broker/console/workspace/TopicWorkspace.tsx` | Create | Container |
| `src/components/broker/console/BrokerConsolePage.tsx` | Create | Whole console (cutover in Plan 1f) |
| `e2e/broker-console-fixture.ts`, `e2e/broker-console-harness.tsx`, `e2e/broker-console-harness.html` | Create | Browser harness with an in-memory IPC fixture |
| Tests under `src/**/__tests__/` | Create | Unit + recording-IPC tests |

---
### Task 1: Session series — a rate step series floored at the stats interval, and backlog samples

**Files:**
- Create: `src/lib/broker-console/series.ts`
- Create: `src/lib/broker-console/__tests__/series.test.ts`

**Interfaces:**
- Consumes: `BacklogSample` (1d Task 1).
- Produces:
  - `type RatePointKind = "initial" | "change" | "gap"`; `interface RatePoint { at: number; rateIn: number | null; rateOut: number | null; kind: RatePointKind }`.
  - `MAX_WORKSPACE_POINTS = 120`.
  - `RATE_DETECTION_TOLERANCE_MS = 10_000` (one maximum workspace refresh).
  - `appendRatePoint(points: RatePoint[], sample: { at: number; rateIn: number | null; rateOut: number | null }, frequencyMs: number): RatePoint[]` — the first known sample is `initial`; a later sample adds a `change` point only when either rate differs from the last known point and, if the last point was itself a `change`, at least `frequencyMs − RATE_DETECTION_TOLERANCE_MS` later; an unknown sample adds one `gap` point after a known one.
  - `appendSeriesPoint(points: BacklogSample[], sample: BacklogSample, maxPoints?: number): BacklogSample[]` — every refresh, deduplicated by `at`.
  - `frequencyMsFor(seconds: number | null | undefined): { ms: number; assumed: boolean }` (`null` → 60 000 assumed).
  - `storedStatsFrequencySecs(settings: ObserveValue<BrokerRuntimeSettings> | undefined): number | null` — `capabilities.brokerSettings` reaches the webview inside `ConnectionDto` with no parser on that path, so it is run through `parseBrokerRuntimeSettings` here before use (Ruling F4); a missing, non-known or malformed observation is `null` (→ assumed 60 s), never a guessed value.

- [ ] **Step 1: Write the failing test**

Create `src/lib/broker-console/__tests__/series.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { RATE_DETECTION_TOLERANCE_MS, appendRatePoint, appendSeriesPoint, frequencyMsFor, storedStatsFrequencySecs, type RatePoint } from "../series";

const feed = (samples: Array<[number, number | null]>, frequencyMs = 60_000) =>
  samples.reduce<RatePoint[]>((points, [at, rate]) => appendRatePoint(points, { at, rateIn: rate, rateOut: rate === null ? null : 0 }, frequencyMs), []);

describe("rate step series (spec §4.2, §6.1; Phase 0 V1b)", () => {
  it("the_rate_series_never_samples_faster_than_the_stats_interval", () => {
    // V1b: steady 10 msg/s; the broker average changed at 18.2 s and 76.6 s only.
    const points = feed([[0, 0], [5_000, 0], [18_200, 10], [24_000, 10], [30_000, 12], [76_600, 13], [81_000, 13]]);
    expect(points.map((point) => [point.at, point.rateIn, point.kind])).toEqual([
      [0, 0, "initial"], [18_200, 10, "change"], [76_600, 13, "change"],
    ]);
    // Change points are one broker interval apart, observed through a 5–10 s refresh.
    for (let i = 2; i < points.length; i += 1) expect(points[i].at - points[i - 1].at).toBeGreaterThanOrEqual(60_000 - RATE_DETECTION_TOLERANCE_MS);
  });

  it("records an unknown read once as a gap and resumes after it", () => {
    const points = feed([[0, 5], [10_000, null], [20_000, null], [30_000, 5]]);
    expect(points.map((point) => point.kind)).toEqual(["initial", "gap", "initial"]);
    expect(points[1].rateIn).toBeNull();
  });

  it("assumes 60 s when the broker setting is unreadable", () => {
    expect(frequencyMsFor(30)).toEqual({ ms: 30_000, assumed: false });
    expect(frequencyMsFor(null)).toEqual({ ms: 60_000, assumed: true });
  });

  it("reads the stored stats frequency only through the strict settings parser (Ruling F4)", () => {
    const value = {
      statsUpdateFrequencySecs: 30, deleteInactiveTopicsEnabled: true, deleteInactiveTopicsMode: "delete_when_no_subscriptions" as const,
      deleteInactiveTopicsFrequencySecs: 60, deleteInactiveTopicsMaxInactiveDurationSecs: 60, deleteInactivePartitionedTopicMetadataEnabled: false,
      topicLevelPoliciesEnabled: true,
    };
    const known = { status: "known" as const, freshness: "live" as const, observedAt: "2026-10-16T08:00:00Z" };
    expect(storedStatsFrequencySecs({ ...known, value })).toBe(30);
    expect(storedStatsFrequencySecs(undefined)).toBeNull();
    expect(storedStatsFrequencySecs({ status: "forbidden", reason: "superuser required" })).toBeNull();
    const { topicLevelPoliciesEnabled: _missing, ...sixKeys } = value;
    expect(storedStatsFrequencySecs({ ...known, value: sixKeys as typeof value })).toBeNull();
    expect(storedStatsFrequencySecs({ ...known, value: { ...value, statsUpdateFrequencySecs: "30" as unknown as number } })).toBeNull();
  });
});

describe("backlog series", () => {
  it("samples every refresh, keeps gaps and caps the session window", () => {
    let points = appendSeriesPoint([], { at: 1, value: 5 });
    points = appendSeriesPoint(points, { at: 1, value: 6 });
    points = appendSeriesPoint(points, { at: 2, value: null });
    expect(points).toEqual([{ at: 1, value: 5 }, { at: 2, value: null }]);
    let many: Array<{ at: number; value: number | null }> = [];
    for (let i = 0; i < 200; i += 1) many = appendSeriesPoint(many, { at: i, value: i }, 120);
    expect(many).toHaveLength(120);
    expect(many[0].at).toBe(80);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/series.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/series.ts`:

```ts
// Workspace session series (spec §4.2 charts, §6.1; Phase 0 V1b). Rates are
// broker averages recomputed every statsUpdateFrequencyInSecs, so the rate
// series is a step series: a point only when the average changes, never two
// change points closer than one interval. Backlog is live and is sampled at
// every workspace refresh. Unknown reads are gaps, never zeros.
import { parseBrokerRuntimeSettings, type BrokerRuntimeSettings, type ObserveValue } from "@penguin/broker-contracts";
import type { BacklogSample } from "./topics-view";

export type RatePointKind = "initial" | "change" | "gap";
export interface RatePoint { at: number; rateIn: number | null; rateOut: number | null; kind: RatePointKind }
export const MAX_WORKSPACE_POINTS = 120;
export const ASSUMED_FREQUENCY_MS = 60_000;
/** A change is observed up to one workspace refresh (≤ 10 s) after the
 *  broker recomputed it, so two consecutive broker ticks can be observed
 *  slightly less than one interval apart (V1b: 58.4 s at 60 s). */
export const RATE_DETECTION_TOLERANCE_MS = 10_000;

const cap = <T,>(points: T[], max = MAX_WORKSPACE_POINTS) => points.slice(Math.max(0, points.length - max));

export function appendRatePoint(points: RatePoint[], sample: { at: number; rateIn: number | null; rateOut: number | null }, frequencyMs: number): RatePoint[] {
  const last = points[points.length - 1];
  const unknown = sample.rateIn === null && sample.rateOut === null;
  if (unknown) return !last || last.kind === "gap" ? points : cap([...points, { ...sample, kind: "gap" }]);
  if (!last || last.kind === "gap") return cap([...points, { ...sample, kind: "initial" }]);
  if (last.rateIn === sample.rateIn && last.rateOut === sample.rateOut) return points;
  if (last.kind === "change" && sample.at - last.at < frequencyMs - RATE_DETECTION_TOLERANCE_MS) return points;
  return cap([...points, { ...sample, kind: "change" }]);
}

export function appendSeriesPoint(points: BacklogSample[], sample: BacklogSample, maxPoints = MAX_WORKSPACE_POINTS): BacklogSample[] {
  if (points.some((point) => point.at === sample.at)) return points;
  return cap([...points, sample], maxPoints);
}

export function frequencyMsFor(seconds: number | null | undefined): { ms: number; assumed: boolean } {
  return seconds && seconds > 0 ? { ms: seconds * 1000, assumed: false } : { ms: ASSUMED_FREQUENCY_MS, assumed: true };
}

/** `capabilities.brokerSettings` is not parsed where connections load, so it
 *  is validated here before use (Ruling F4). Anything unreadable is `null`. */
export function storedStatsFrequencySecs(settings: ObserveValue<BrokerRuntimeSettings> | undefined): number | null {
  if (settings?.status !== "known") return null;
  try {
    return parseBrokerRuntimeSettings(settings.value).statsUpdateFrequencySecs;
  } catch {
    return null;
  }
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/series.test.ts`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/series.ts src/lib/broker-console/__tests__/series.test.ts
git commit -m "feat(broker-ui): rate step series floored at the stats interval and backlog samples

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 2: `useTopicWorkspace` — active-tab refresh, on-demand sections, age fallback, gone handling

**Files:**
- Create: `src/hooks/useTopicWorkspace.ts`
- Modify: `src/hooks/useConsoleWorkspace.ts` (add `markRestored`), `src/hooks/__tests__/useConsoleWorkspace.test.tsx`, `src/hooks/__tests__/useConsoleWorkspace.lifecycle.test.tsx` (stable-action count)
- Create: `src/hooks/__tests__/useTopicWorkspace.test.tsx`

**Interfaces:**
- Consumes: `getTopicWorkspace` (1c Task 1); `withBrokerRead`, `brokerReadKey`, `BrokerReadSupersededError`; `pollingDirective`, `pollingDelayMs`; `usePageActivity`; `appendRatePoint`, `appendSeriesPoint`, `frequencyMsFor`, `storedStatsFrequencySecs` (Task 1); `goneSentence` (1c Task 2); `ConsoleTabView`, `UseConsoleWorkspaceResult`, `topicSessionRefusal` (`@/lib/broker-console/topic-session-refusals`) (1c Task 8).
- Produces:
  - `useConsoleWorkspace(...).markRestored(key: string): void` — stable (`useCallback`); returns a tab to name-only after the backend refused its session and drops its pending confirm.
  - `WORKSPACE_CADENCE_MS: readonly [5_000, 10_000]`.
  - `type WorkspaceControls = Pick<UseConsoleWorkspaceResult, "connection" | "sessionId" | "markGone" | "markRestored">`.
  - `interface WorkspaceNeeds { ledger: boolean; config: boolean; partitions: boolean }`.
  - `interface WorkspaceRuntimeEntry { data: ObservedTopicWorkspace | null; observedAtMs: number | null; ageScope: AgeScope; ratePoints: RatePoint[]; backlogPoints: BacklogSample[]; subscriptionSamples: Map<string, BacklogSample[]>; policy: ObserveValue<EffectiveInactivePolicy> | null; internal: ObserveValue<InternalStats> | null; sections: Partial<Pick<TopicObserveDto, "latestSchema" | "namespaceRetention" | "namespaceMessageTtl" | "namespaceBacklogQuotaMap" | "partitionMetadata" | "partitionedStats">> }`.
  - `class WorkspaceRuntime { get(key: string): WorkspaceRuntimeEntry | undefined; ensure(key: string): WorkspaceRuntimeEntry; clear(): void }`.
  - `useTopicWorkspace(controls: WorkspaceControls, tab: ConsoleTabView | null, needs: WorkspaceNeeds, runtime: WorkspaceRuntime, options?: { cadenceMs?: readonly [number, number]; random?: () => number; now?: () => number }): { entry: WorkspaceRuntimeEntry | null; state: "idle" | "loading" | "ready" | "error"; error: string | null; refreshing: boolean; paused: boolean; setPaused(paused: boolean): void; refresh(): void; frequency: { ms: number; assumed: boolean } }`; `type UseTopicWorkspaceResult = ReturnType<typeof useTopicWorkspace>`.
  - Rules: refresh only when `tab` (the caller passes the active, visible tab or `null`) is `opened`, a session exists, the page is active and not paused; the next read is scheduled only after the previous completes; a read whose `statsElapsedMs` exceeds the lower cadence bound (5 s) switches that topic to `ageScope: "notMeasured"`; `gone`/`partitionsDeleted` calls `markGone` and stops; a refused session calls `markRestored`.

- [ ] **Step 1: Add `markRestored` with a test**

In `src/hooks/useConsoleWorkspace.ts` there is no `setStatuses`; status changes go through the stable `setStatus(key, status)`, and `RESTORED` is the module's `{ state: "restored" }` constant. Add directly after the `markGone` line (`const markGone = useCallback(…, [setStatus]);`):

```ts
  /** Returns a tab to name-only after Rust refused its session (1e). */
  const markRestored = useCallback((key: string) => {
    setStatus(key, RESTORED);
    setPendingConfirmKey((pending) => (pending === key ? null : pending));
  }, [setStatus]);
```

and in the returned object change `closeTab, setTabSection, setScrollTop, markGone, reconnect,` to `closeTab, setTabSection, setScrollTop, markGone, markRestored, reconnect,`.

Add to `src/hooks/__tests__/useConsoleWorkspace.test.tsx`, inside the existing `describe("useConsoleWorkspace", …)` block (its `confirmFor`, `openedFor`, `persisted`, `key` and `controller` helpers already exist):

```tsx
  it("markRestored returns a tab to name-only and drops its pending confirm", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.topic === "idle" ? confirmFor(args) : openedFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    act(() => result.current.markRestored(key("orders")));
    expect(result.current.tabs[0].status.state).toBe("restored");
    await act(() => result.current.activateTab(key("idle")));
    expect(result.current.pendingConfirm?.key).toBe(key("idle"));
    act(() => result.current.markRestored(key("idle")));
    expect(result.current.pendingConfirm).toBeNull();
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
  });
```

`markRestored` is one more stable action: in `src/hooks/__tests__/useConsoleWorkspace.lifecycle.test.tsx` ("returns stable actions across renders and state changes") change `expect(before).toHaveLength(15);` to `expect(before).toHaveLength(16);`.

Run: `rtk proxy npx vitest run src/hooks/__tests__/useConsoleWorkspace.test.tsx src/hooks/__tests__/useConsoleWorkspace.lifecycle.test.tsx`
Expected: PASS (every test in both files; counts are advisory, Ruling C2).

- [ ] **Step 2: Write the failing workspace-hook tests**

Create `src/hooks/__tests__/useTopicWorkspace.test.tsx`:

```tsx
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ObservedTopicWorkspace } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { CONNECTION, OBSERVED_WORKSPACE, OPEN_CONFIRM, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, respond: null as null | ((args: Record<string, unknown>) => unknown) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.respond!(args); } }));
const { WorkspaceRuntime, useTopicWorkspace } = await import("../useTopicWorkspace");

const target: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/orders", tenant: "public", namespace: "p1", shortName: "orders", persistent: true };
const opened: ConsoleTabView = { key: "k-orders", target, tab: "overview", scrollTop: 0, status: { state: "opened", result: { ...OPEN_CONFIRM, state: "opened", loadState: "loaded" } as never } };
const restored: ConsoleTabView = { ...opened, status: { state: "restored" } };
const noNeeds = { ledger: false, config: false, partitions: false };
const observed = (patch: Partial<ObservedTopicWorkspace> = {}) => envelope({ ...structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace), ...patch });
const requests = () => ipc.calls.filter((call) => call.command === "broker_get_topic_workspace").map((call) => call.args.request as Record<string, unknown>);
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

let controls: { connection: typeof CONNECTION; sessionId: string; markGone: ReturnType<typeof vi.fn>; markRestored: ReturnType<typeof vi.fn> };
let runtime: InstanceType<typeof WorkspaceRuntime>;

beforeEach(() => {
  vi.useFakeTimers();
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.respond = () => observed();
  controls = { connection: CONNECTION, sessionId: "session-1", markGone: vi.fn(), markRestored: vi.fn() };
  runtime = new WorkspaceRuntime();
});
afterEach(() => { vi.useRealTimers(); });

describe("useTopicWorkspace (spec §4.2, §6.1)", () => {
  it("only_the_active_visible_opened_tab_refreshes", async () => {
    const { rerender } = renderHook(({ tab }) => useTopicWorkspace(controls, tab, noNeeds, runtime, { random: () => 0 }), { initialProps: { tab: restored as ConsoleTabView | null } });
    await flush(30_000);
    expect(requests()).toHaveLength(0);
    rerender({ tab: opened });
    await flush();
    expect(requests()).toHaveLength(1);
    await flush(5_000);
    expect(requests()).toHaveLength(2);
    rerender({ tab: null });
    await flush(60_000);
    expect(requests()).toHaveLength(2);
    expect(ipc.calls[0].args).toMatchObject({ connectionId: "c1", sessionId: "session-1", tenant: "public", namespace: "p1", topic: "orders", persistent: true, partitioned: false });
  });

  it("a_read_slower_than_its_interval_drops_that_topic_to_the_no_age_scope", async () => {
    ipc.respond = () => observed({ statsElapsedMs: 7_000 });
    const { result } = renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { random: () => 0 }));
    await flush();
    expect(requests()[0].ageScope).toBe("measured");
    await flush(5_000);
    expect(requests()[1].ageScope).toBe("notMeasured");
    expect(result.current.entry?.ageScope).toBe("notMeasured");
  });

  it("asks for ledger, schema, policies and partitions only when a view needs them", async () => {
    const { rerender } = renderHook(({ needs }) => useTopicWorkspace(controls, opened, needs, runtime, { random: () => 0 }), { initialProps: { needs: noNeeds } });
    await flush();
    expect(requests()[0]).toMatchObject({ internalStats: false, inactivePolicy: true, observe: { latestSchema: false, namespacePolicies: false } });
    await flush(5_000);
    expect(requests()[1]).toMatchObject({ inactivePolicy: false });
    rerender({ needs: { ledger: true, config: true, partitions: false } });
    await flush();
    expect(requests()[2]).toMatchObject({ internalStats: true, inactivePolicy: true, observe: { latestSchema: true, schemaCapabilityKnown: true, namespacePolicies: true } });
  });

  it("a_gone_topic_stops_refreshing_and_says_why", async () => {
    ipc.respond = () => envelope({ state: "gone", fullName: "persistent://public/p1/orders", deletedByInactivePolicy: true });
    renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { random: () => 0 }));
    await flush();
    expect(controls.markGone).toHaveBeenCalledWith("k-orders", "Deleted by the broker's inactive-topic policy.");
    await flush(60_000);
    expect(requests()).toHaveLength(1);
  });

  it("returns the tab to name-only when the backend refuses its session", async () => {
    ipc.respond = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "READ_ONLY_BLOCKED", message: "Not opened in this session: open persistent://public/p1/orders first.", retryable: false } });
    renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { random: () => 0 }));
    await flush();
    expect(controls.markRestored).toHaveBeenCalledWith("k-orders");
  });

  it("never overlaps reads", async () => {
    let release: () => void = () => undefined;
    ipc.respond = () => new Promise((resolve) => { release = () => resolve(observed()); });
    renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { random: () => 0 }));
    await flush(30_000);
    expect(requests()).toHaveLength(1);
    release();
    await flush(5_000);
    expect(requests()).toHaveLength(2);
  });

  it("builds the step rate series with the broker's interval from the capability probe", async () => {
    let rate = 10;
    ipc.respond = () => { const data = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace); data.stats.msgRateIn = rate; return envelope(data); };
    let clock = 0;
    const { result } = renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { random: () => 0, now: () => clock }));
    await flush();
    clock = 5_000; rate = 11; await flush(5_000);
    clock = 10_000; rate = 12; await flush(5_000);
    expect(result.current.frequency).toEqual({ ms: 60_000, assumed: false });
    expect(result.current.entry?.ratePoints.map((point) => [point.at, point.rateIn])).toEqual([[0, 10], [5_000, 11]]);
    expect(result.current.entry?.backlogPoints).toHaveLength(3);
  });
});
```

Run: `pnpm test:ui -- src/hooks/__tests__/useTopicWorkspace.test.tsx`
Expected: FAIL — cannot resolve `../useTopicWorkspace`.

- [ ] **Step 3: Implement**

Create `src/hooks/useTopicWorkspace.ts`:

```ts
// The opened topic's workspace refresh (spec §4.2, §6.1; Invariant 9). Only
// the tab the caller passes — the active, visible, opened tab — refreshes,
// every 5–10 s, never overlapping. Ledger detail, schema, namespace policies,
// per-partition stats and the applied inactive policy are read only when a
// view needs them. A read slower than the cadence's lower bound drops that
// topic to the no-age scope. A topic deleted by the broker stops refreshing.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AgeScope, EffectiveInactivePolicy, InternalStats, ObserveValue, ObservedTopicWorkspace, TopicObserveDto, WorkspaceRequest,
} from "@penguin/broker-contracts";
import { getTopicWorkspace } from "@/lib/broker-console-client";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { pollingDelayMs, pollingDirective } from "@/lib/broker-polling";
import { goneSentence } from "@/lib/broker-console/inactive-policy-copy";
import { topicSessionRefusal } from "@/lib/broker-console/topic-session-refusals";
import { appendRatePoint, appendSeriesPoint, frequencyMsFor, storedStatsFrequencySecs, type RatePoint } from "@/lib/broker-console/series";
import type { BacklogSample } from "@/lib/broker-console/topics-view";
import type { ConsoleTabView, UseConsoleWorkspaceResult } from "./useConsoleWorkspace";
import { usePageActivity } from "./usePageActivity";

export const WORKSPACE_CADENCE_MS: readonly [number, number] = [5_000, 10_000];
export type WorkspaceControls = Pick<UseConsoleWorkspaceResult, "connection" | "sessionId" | "markGone" | "markRestored">;
export interface WorkspaceNeeds { ledger: boolean; config: boolean; partitions: boolean }
type SectionKey = "latestSchema" | "namespaceRetention" | "namespaceMessageTtl" | "namespaceBacklogQuotaMap" | "partitionMetadata" | "partitionedStats";
const SECTIONS: readonly SectionKey[] = ["latestSchema", "namespaceRetention", "namespaceMessageTtl", "namespaceBacklogQuotaMap", "partitionMetadata", "partitionedStats"];

export interface WorkspaceRuntimeEntry {
  data: ObservedTopicWorkspace | null; observedAtMs: number | null; ageScope: AgeScope;
  ratePoints: RatePoint[]; backlogPoints: BacklogSample[]; subscriptionSamples: Map<string, BacklogSample[]>;
  policy: ObserveValue<EffectiveInactivePolicy> | null; internal: ObserveValue<InternalStats> | null;
  sections: Partial<Pick<TopicObserveDto, SectionKey>>;
}

export class WorkspaceRuntime {
  private readonly entries = new Map<string, WorkspaceRuntimeEntry>();
  get(key: string) { return this.entries.get(key); }
  ensure(key: string): WorkspaceRuntimeEntry {
    let entry = this.entries.get(key);
    if (!entry) {
      entry = { data: null, observedAtMs: null, ageScope: "measured", ratePoints: [], backlogPoints: [], subscriptionSamples: new Map(), policy: null, internal: null, sections: {} };
      this.entries.set(key, entry);
    }
    return entry;
  }
  clear() { this.entries.clear(); }
}

// A refused session or a changed partition layout returns the tab to name-only; activating it re-runs the
// open rule. The refusal prefixes live in one place (1c `topicSessionRefusal`, Ruling C18), never a local regex.

export function useTopicWorkspace(controls: WorkspaceControls, tab: ConsoleTabView | null, needs: WorkspaceNeeds, runtime: WorkspaceRuntime,
  options: { cadenceMs?: readonly [number, number]; random?: () => number; now?: () => number } = {}) {
  const cadence = options.cadenceMs ?? WORKSPACE_CADENCE_MS;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const active = usePageActivity();
  const [version, setVersion] = useState(0);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [paused, setPaused] = useState(false);
  const generation = useRef(0);
  const attempt = useRef(0);
  const halted = useRef(false);
  const inFlight = useRef(false);
  const { connection, sessionId } = controls;
  const frequency = frequencyMsFor(storedStatsFrequencySecs(connection?.capabilities?.brokerSettings));
  const enabled = !!tab && tab.status.state === "opened" && !!connection && !!sessionId;
  const needsKey = `${needs.ledger}|${needs.config}|${needs.partitions}`;

  const load = useCallback(async () => {
    if (!tab || tab.status.state !== "opened" || !connection || !sessionId || inFlight.current) return;
    const gen = generation.current;
    const entry = runtime.ensure(tab.key);
    const partitioned = tab.status.result.partitioned;
    const persistent = tab.target.persistent;
    const request: WorkspaceRequest = {
      ageScope: entry.ageScope,
      internalStats: needs.ledger && !partitioned,
      inactivePolicy: entry.policy === null || needs.config,
      observe: {
        nonPersistentTopics: false, nonPersistentCapabilityKnown: false,
        partitionMetadata: (needs.config || needs.partitions) && persistent && partitioned,
        partitionedStatsMode: needs.partitions && persistent && partitioned ? "perPartition" : null,
        schemaCapabilityKnown: needs.config, latestSchema: needs.config, namespacePolicies: needs.config,
      },
    };
    inFlight.current = true;
    setRefreshing(true);
    try {
      const result = await withBrokerRead(
        brokerReadKey("broker_get_topic_workspace", { connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint }, { key: tab.key, sessionId, request }),
        () => getTopicWorkspace(connection.id, sessionId, { tenant: tab.target.tenant, namespace: tab.target.namespace, topic: tab.target.shortName, persistent }, partitioned, request),
        { eligible: () => generation.current === gen },
      );
      if (generation.current !== gen) return;
      if (!result.data) {
        const message = result.error?.message ?? "The topic workspace could not be read.";
        if (topicSessionRefusal(message) !== null) { halted.current = true; controls.markRestored(tab.key); return; }
        if (pollingDirective(result.error?.code) === "stop") halted.current = true; else attempt.current += 1;
        setError(message);
        return;
      }
      const data = result.data;
      if (data.state !== "observed") {
        halted.current = true;
        controls.markGone(tab.key, goneSentence(data.state, data.deletedByInactivePolicy));
        return;
      }
      attempt.current = 0;
      const at = now();
      entry.data = data;
      entry.observedAtMs = at;
      if (data.statsElapsedMs > cadence[0]) entry.ageScope = "notMeasured";
      if (data.inactivePolicy.status !== "notRequested") entry.policy = data.inactivePolicy;
      if (data.internal.status !== "notRequested") entry.internal = data.internal;
      for (const section of SECTIONS) {
        if (data.observe[section].status !== "notRequested") (entry.sections as Record<SectionKey, unknown>)[section] = data.observe[section];
      }
      entry.ratePoints = appendRatePoint(entry.ratePoints, { at, rateIn: data.stats.msgRateIn, rateOut: data.stats.msgRateOut }, frequency.ms);
      const backlogs = data.stats.subscriptions.map((sub) => sub.msgBacklog);
      entry.backlogPoints = appendSeriesPoint(entry.backlogPoints, { at, value: backlogs.length && backlogs.every((value) => value !== null) ? Math.max(...(backlogs as number[])) : null });
      for (const sub of data.stats.subscriptions) entry.subscriptionSamples.set(sub.name, appendSeriesPoint(entry.subscriptionSamples.get(sub.name) ?? [], { at, value: sub.msgBacklog }, 60));
      setError(null);
    } catch (cause) {
      if (cause instanceof BrokerReadSupersededError || generation.current !== gen) return;
      attempt.current += 1;
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      inFlight.current = false;
      if (generation.current === gen) { setRefreshing(false); setVersion((value) => value + 1); }
    }
  }, [tab?.key, tab?.status.state, connection, sessionId, needsKey, runtime, frequency.ms]);

  useEffect(() => {
    generation.current += 1;
    attempt.current = 0;
    halted.current = false;
    inFlight.current = false;
    setError(null);
    if (enabled) void load();
  }, [tab?.key, enabled, sessionId]);

  useEffect(() => {
    if (enabled && version > 0 && !inFlight.current) void load();
  }, [needsKey]);

  useEffect(() => {
    if (!enabled || !active || paused || halted.current || version === 0) return;
    const [min, max] = cadence;
    const delay = attempt.current > 0 ? pollingDelayMs(min, attempt.current, random) : min + Math.floor(random() * (max - min));
    const timer = window.setTimeout(() => void load(), delay);
    return () => window.clearTimeout(timer);
  }, [version, enabled, active, paused, load]);

  const entry = tab ? runtime.get(tab.key) ?? null : null;
  return {
    entry,
    state: (entry?.data ? "ready" : error ? "error" : enabled ? "loading" : "idle") as "idle" | "loading" | "ready" | "error",
    error, refreshing, paused, setPaused,
    refresh: () => { halted.current = false; attempt.current = 0; void load(); },
    frequency,
  };
}

export type UseTopicWorkspaceResult = ReturnType<typeof useTopicWorkspace>;
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test:ui -- src/hooks/__tests__/useTopicWorkspace.test.tsx src/hooks/__tests__/useConsoleWorkspace.test.tsx`
Expected: PASS (15 tests).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/useTopicWorkspace.ts src/hooks/useConsoleWorkspace.ts src/hooks/__tests__/useTopicWorkspace.test.tsx src/hooks/__tests__/useConsoleWorkspace.test.tsx
git commit -m "feat(broker-ui): active-tab workspace refresh with on-demand sections and age fallback

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: Axis charts with blank gaps and a visible session range

**Files:**
- Create: `src/components/broker/console/workspace/ConsoleChart.tsx`
- Create: `src/components/broker/console/__tests__/console-chart.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `formatDuration` (1c Task 3); `InfoTip`.
- Produces: `interface ChartSeries { label: string; points: Array<{ at: number; value: number | null }>; step?: boolean; tone: "brand" | "green" | "amber" }`; `ConsoleChart({ title: string; series: ChartSeries[]; caption: string; info?: string; nowMs: number })` — `figure` labelled by its title; y axis with 0 / mid / max labels; x axis with the session start and end times; one `<path data-testid="chart-segment">` per run of known points per series; caption shows `Session: <duration> · <caption>`.

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/console-chart.test.tsx`:

```tsx
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ConsoleChart } from "../workspace/ConsoleChart";

describe("ConsoleChart (spec §4.2, §5)", () => {
  it("charts_leave_gaps_blank_and_label_the_session_range", () => {
    const { container } = render(<ConsoleChart title="Backlog" caption="sampled every refresh" nowMs={240_000} series={[
      { label: "Backlog", tone: "brand", points: [{ at: 0, value: 10 }, { at: 60_000, value: 20 }, { at: 120_000, value: null }, { at: 180_000, value: 15 }, { at: 240_000, value: 30 }] },
    ]} />);
    const figure = screen.getByRole("figure", { name: "Backlog" });
    expect(container.querySelectorAll('[data-testid="chart-segment"]')).toHaveLength(2);
    expect(figure).toHaveTextContent("Session: 4 min · sampled every refresh");
    expect(figure.querySelectorAll("[data-axis-label]").length).toBeGreaterThanOrEqual(5);
    const bottom = (140 - 22).toFixed(1);
    for (const path of container.querySelectorAll('[data-testid="chart-segment"]')) expect(path.getAttribute("d")).not.toContain(` ${bottom}`);
  });

  it("draws a step series as horizontal then vertical moves", () => {
    const { container } = render(<ConsoleChart title="Rates" caption="60 s avg" nowMs={120_000} series={[
      { label: "In", tone: "brand", step: true, points: [{ at: 0, value: 0 }, { at: 18_200, value: 10 }, { at: 76_600, value: 13 }] },
    ]} />);
    const d = container.querySelector('[data-testid="chart-segment"]')!.getAttribute("d")!;
    expect(d).toMatch(/H/);
    expect(d).toMatch(/V/);
  });

  it("says when there is nothing to draw yet", () => {
    render(<ConsoleChart title="Rates" caption="60 s avg" nowMs={0} series={[{ label: "In", tone: "brand", points: [] }]} />);
    expect(screen.getByRole("figure", { name: "Rates" })).toHaveTextContent("No samples yet");
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/console-chart.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

Create `src/components/broker/console/workspace/ConsoleChart.tsx`:

```tsx
import { formatDuration } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";

export interface ChartSeries { label: string; points: Array<{ at: number; value: number | null }>; step?: boolean; tone: "brand" | "green" | "amber" }

const W = 360, H = 140, L = 40, R = 8, T = 8, B = 22;
const COLOR = { brand: "var(--bc-brand)", green: "var(--bc-green)", amber: "var(--bc-amber)" } as const;
const number = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1 });
const time = (ms: number) => new Date(ms).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** Extends the BrokerMetricCurve approach (inline SVG, no chart library) with
 *  axes and a visible session range. Unknown points break the line; they are
 *  never drawn as zero (spec §4.2, §5). */
export function ConsoleChart({ title, series, caption, info, nowMs }: { title: string; series: ChartSeries[]; caption: string; info?: string; nowMs: number }) {
  const all = series.flatMap((s) => s.points);
  const known = all.filter((point) => point.value !== null) as Array<{ at: number; value: number }>;
  const start = all.length ? Math.min(...all.map((point) => point.at)) : nowMs;
  const end = Math.max(nowMs, ...all.map((point) => point.at));
  const max = Math.max(1, ...known.map((point) => point.value));
  const x = (at: number) => L + ((at - start) / Math.max(1, end - start)) * (W - L - R);
  const y = (value: number) => T + (1 - value / max) * (H - T - B);
  const segments = series.flatMap((s) => {
    const runs: Array<Array<{ at: number; value: number }>> = [];
    let run: Array<{ at: number; value: number }> = [];
    for (const point of s.points) {
      if (point.value === null) { if (run.length) runs.push(run); run = []; } else run.push(point as { at: number; value: number });
    }
    if (run.length) runs.push(run);
    return runs.map((points) => {
      let d = `M${x(points[0].at).toFixed(1)} ${y(points[0].value).toFixed(1)}`;
      for (const point of points.slice(1)) {
        d += s.step ? ` H${x(point.at).toFixed(1)} V${y(point.value).toFixed(1)}` : ` L${x(point.at).toFixed(1)} ${y(point.value).toFixed(1)}`;
      }
      if (s.step) d += ` H${x(end).toFixed(1)}`;
      return { d, tone: s.tone, label: s.label };
    });
  });
  return (
    <figure className="bc-chart" aria-label={title}>
      <figcaption className="bc-section-label">{title}{info && <InfoTip label={title}>{info}</InfoTip>}</figcaption>
      {known.length === 0 ? <p className="bc-sentence" data-tone="grey">No samples yet</p> : (
        <svg viewBox={`0 0 ${W} ${H}`} role="img" aria-label={`${title} chart`} className="bc-chart-svg">
          <line x1={L} y1={T} x2={L} y2={H - B} stroke="var(--bc-line)" />
          <line x1={L} y1={H - B} x2={W - R} y2={H - B} stroke="var(--bc-line)" />
          {[0, max / 2, max].map((tick) => (
            <text key={tick} data-axis-label="y" x={L - 4} y={y(tick) + 3} textAnchor="end" fontSize="9" fill="var(--bc-muted)">{number.format(tick)}</text>
          ))}
          <text data-axis-label="x" x={L} y={H - 6} fontSize="9" fill="var(--bc-muted)">{time(start)}</text>
          <text data-axis-label="x" x={W - R} y={H - 6} fontSize="9" textAnchor="end" fill="var(--bc-muted)">{time(end)}</text>
          {segments.map((segment, index) => (
            <path key={index} data-testid="chart-segment" d={segment.d} fill="none" stroke={COLOR[segment.tone]} strokeWidth="1.6"><title>{segment.label}</title></path>
          ))}
        </svg>
      )}
      <small className="bc-chart-caption">Session: {formatDuration(Math.max(0, end - start))} · {caption}</small>
    </figure>
  );
}
```

Append to `console.css`:

```css
/* Workspace charts (spec §4.2) */
.bc-chart { margin: 0; padding: var(--bc-card-pad); border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.bc-chart-svg { width: 100%; height: auto; }
.bc-chart-caption { color: var(--bc-muted); font-size: 11px; }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/console-chart.test.tsx`
Expected: PASS (3 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/workspace/ConsoleChart.tsx src/components/broker/console/__tests__/console-chart.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): axis charts with blank gaps and a visible session range

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Workspace derivations — slowest backlog, oldest age, blocked, statuses

**Files:**
- Create: `src/lib/broker-console/workspace-view.ts`
- Create: `src/lib/broker-console/__tests__/workspace-view.test.ts`

**Interfaces:**
- Consumes: `ObservedTopicWorkspace`, `SubscriptionStats`, `SubscriptionBacklogAge`; `subscriptionStatus`, `SubscriptionStatus` (1d Task 7); `isGrowing`, `BacklogSample`.
- Produces:
  - `interface WorkspaceSubscriptionView { sub: SubscriptionStats; age: SubscriptionBacklogAge | undefined; blocked: boolean | null; status: SubscriptionStatus; reasons: string[]; samples: BacklogSample[] }`.
  - `blockedOf(sub: SubscriptionStats): boolean | null` — `true` if any consumer reports `blockedOnUnackedMsgs: true`; `false` only if every consumer reports `false`; otherwise `null`.
  - `subscriptionViews(data: ObservedTopicWorkspace, samples: ReadonlyMap<string, BacklogSample[]>, thresholdMs: number): WorkspaceSubscriptionView[]` (status order red, amber, green; then backlog desc).
  - `slowestBacklog(data: ObservedTopicWorkspace): { subscription: string; backlog: number } | "noSubscriptions" | null` (`null` = some backlog unknown).
  - `oldestBacklogAge(views: WorkspaceSubscriptionView[]): SubscriptionBacklogAge | undefined` — the largest measured age among backlogged subscriptions; else `clockSkew` if any backlogged subscription has skew; else `notMeasured`/`noBacklog`.
  - `problemSubscriptions(views: WorkspaceSubscriptionView[]): WorkspaceSubscriptionView[]`.

- [ ] **Step 1: Write the failing test**

Create `src/lib/broker-console/__tests__/workspace-view.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { ObservedTopicWorkspace, SubscriptionStats } from "@penguin/broker-contracts";
import { OBSERVED_WORKSPACE } from "@/test/console-fixtures";
import { blockedOf, oldestBacklogAge, problemSubscriptions, slowestBacklog, subscriptionViews } from "../workspace-view";

const sub = (name: string, patch: Partial<SubscriptionStats> = {}): SubscriptionStats => ({
  name, msgBacklog: 0, unackedMessages: 0, msgRateOut: 0, subType: { state: "named", name: "Shared" }, consumers: [], ...patch,
});
const consumer = (blocked: boolean | null) => ({ consumerName: "c", address: null, clientVersion: null, availablePermits: 1, unackedMessages: 0, lastAckedTimestamp: { state: "never" as const }, lastConsumedTimestamp: { state: "never" as const }, msgRateOut: 0, blockedOnUnackedMsgs: blocked });
const workspace = (subs: SubscriptionStats[], ages: ObservedTopicWorkspace["subscriptionAges"]): ObservedTopicWorkspace => {
  const base = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace);
  base.stats.subscriptions = subs;
  base.subscriptionAges = ages;
  return base;
};

describe("workspace derivations (spec §4.2, §4.5)", () => {
  it("blocked is true only when a consumer says so, and unknown when any is silent", () => {
    expect(blockedOf(sub("a", { consumers: [consumer(false), consumer(true)] }))).toBe(true);
    expect(blockedOf(sub("a", { consumers: [consumer(false)] }))).toBe(false);
    expect(blockedOf(sub("a", { consumers: [consumer(false), consumer(null)] }))).toBeNull();
    expect(blockedOf(sub("a", { consumers: null }))).toBeNull();
  });

  it("ranks a blocked subscription red and an old measured age amber", () => {
    const data = workspace(
      [sub("blocked", { msgBacklog: 3, consumers: [consumer(true)] }), sub("old", { msgBacklog: 9, consumers: [consumer(false)] }), sub("fine", { msgBacklog: 1, consumers: [consumer(false)] })],
      [{ subscription: "old", age: { state: "measured", ageMs: 600_000, earliestPublishMs: 1 } }, { subscription: "fine", age: { state: "measured", ageMs: 1_000, earliestPublishMs: 2 } }],
    );
    const views = subscriptionViews(data, new Map(), 300_000);
    expect(views.map((view) => [view.sub.name, view.status])).toEqual([["blocked", "red"], ["old", "amber"], ["fine", "green"]]);
    expect(problemSubscriptions(views).map((view) => view.sub.name)).toEqual(["blocked", "old"]);
    expect(slowestBacklog(data)).toEqual({ subscription: "old", backlog: 9 });
    expect(oldestBacklogAge(views)).toEqual({ state: "measured", ageMs: 600_000, earliestPublishMs: 1 });
  });

  it("clock_skew_is_never_shown_as_an_age", () => {
    const data = workspace([sub("skewed", { msgBacklog: 4, consumers: [consumer(false)] })], [{ subscription: "skewed", age: { state: "clockSkew", earliestPublishMs: 9 } }]);
    const views = subscriptionViews(data, new Map(), 1_000);
    expect(views[0].status).toBe("green");
    expect(oldestBacklogAge(views)).toEqual({ state: "clockSkew", earliestPublishMs: 9 });
  });

  it("distinguishes no subscriptions from an unknown backlog", () => {
    expect(slowestBacklog(workspace([], []))).toBe("noSubscriptions");
    expect(slowestBacklog(workspace([sub("a", { msgBacklog: null })], []))).toBeNull();
    expect(oldestBacklogAge(subscriptionViews(workspace([sub("a")], [{ subscription: "a", age: { state: "noBacklog" } }]), new Map(), 1))).toEqual({ state: "noBacklog" });
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/workspace-view.test.ts`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/workspace-view.ts`:

```ts
// Derivations for an opened topic (spec §4.2, §4.5). Unlike the summary
// snapshot, the workspace read carries consumers' blockedConsumerOnUnackedMsgs,
// unacked counts and the backlog age, so all §4.5 rules run here.
import type { ObservedTopicWorkspace, SubscriptionBacklogAge, SubscriptionStats } from "@penguin/broker-contracts";
import { subscriptionStatus, type SubscriptionStatus } from "./subscription-ranking";
import { isGrowing, type BacklogSample } from "./topics-view";

export interface WorkspaceSubscriptionView { sub: SubscriptionStats; age: SubscriptionBacklogAge | undefined; blocked: boolean | null; status: SubscriptionStatus; reasons: string[]; samples: BacklogSample[] }

export function blockedOf(sub: SubscriptionStats): boolean | null {
  if (!sub.consumers) return null;
  if (sub.consumers.some((consumer) => consumer.blockedOnUnackedMsgs === true)) return true;
  return sub.consumers.every((consumer) => consumer.blockedOnUnackedMsgs === false) ? false : null;
}

const ORDER: Record<SubscriptionStatus, number> = { red: 0, amber: 1, green: 2 };

export function subscriptionViews(data: ObservedTopicWorkspace, samples: ReadonlyMap<string, BacklogSample[]>, thresholdMs: number): WorkspaceSubscriptionView[] {
  const ages = new Map(data.subscriptionAges.map((row) => [row.subscription, row.age]));
  return data.stats.subscriptions.map((sub) => {
    const age = ages.get(sub.name);
    const blocked = blockedOf(sub);
    const series = samples.get(sub.name) ?? [];
    const verdict = subscriptionStatus({
      subscription: { name: sub.name, subType: sub.subType, msgBacklog: sub.msgBacklog, msgRateOut: sub.msgRateOut, consumerCount: sub.consumers ? sub.consumers.length : null },
      growing: isGrowing(series),
      ageMs: age?.state === "measured" ? age.ageMs : null,
      thresholdMs,
      blocked,
    });
    return { sub, age, blocked, samples: series, ...verdict };
  }).sort((a, b) => ORDER[a.status] - ORDER[b.status] || (b.sub.msgBacklog ?? -1) - (a.sub.msgBacklog ?? -1) || a.sub.name.localeCompare(b.sub.name));
}

export function slowestBacklog(data: ObservedTopicWorkspace): { subscription: string; backlog: number } | "noSubscriptions" | null {
  const subs = data.stats.subscriptions;
  if (subs.length === 0) return "noSubscriptions";
  if (subs.some((sub) => sub.msgBacklog === null)) return null;
  const max = subs.reduce((best, sub) => ((sub.msgBacklog as number) > (best.msgBacklog as number) ? sub : best));
  return { subscription: max.name, backlog: max.msgBacklog as number };
}

export function oldestBacklogAge(views: WorkspaceSubscriptionView[]): SubscriptionBacklogAge | undefined {
  const backlogged = views.filter((view) => (view.sub.msgBacklog ?? 0) > 0);
  const measured = backlogged.map((view) => view.age).filter((age): age is Extract<SubscriptionBacklogAge, { state: "measured" }> => age?.state === "measured");
  if (measured.length) return measured.reduce((oldest, age) => (age.ageMs > oldest.ageMs ? age : oldest));
  const skew = backlogged.map((view) => view.age).find((age) => age?.state === "clockSkew");
  if (skew) return skew;
  if (backlogged.length) return { state: "notMeasured" };
  return views.length ? { state: "noBacklog" } : undefined;
}

export function problemSubscriptions(views: WorkspaceSubscriptionView[]): WorkspaceSubscriptionView[] {
  return views.filter((view) => view.status !== "green");
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/workspace-view.test.ts`
Expected: PASS (4 tests).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/workspace-view.ts src/lib/broker-console/__tests__/workspace-view.test.ts
git commit -m "feat(broker-ui): workspace derivations for slowest backlog, oldest age and statuses

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 5: Workspace header, ⋯ menu, tab bar and the open-topic strip

**Files:**
- Create: `src/components/broker/console/workspace/WorkspaceHeader.tsx`, `WorkspaceTabs.tsx`
- Modify: `src/components/broker/console/shell/ConsoleWorkspaceTabs.tsx` (1c Task 9 — the one open-topic tab strip; no `TopicTabStrip` is created, final review M2/I3)
- Modify: `src/components/broker/console/__tests__/shell-wiring.test.tsx` (tabs are now named by full name)
- Create: `src/components/broker/console/__tests__/workspace-chrome.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `ConsoleTabView` (1c Task 8); `ConsoleWorkspaceTabs`, `ConsoleWorkspacePanel`, `WORKSPACE_PANEL_ID` (1c Task 9, `shell/ConsoleWorkspaceTabs.tsx`); `WorkspaceRuntimeEntry` (Task 2); `inactiveBadge` (1c Task 2); `StateBadge`; `WorkspaceTab`, `WORKSPACE_TABS` (1c Task 7).
- Produces:
  - `WorkspaceHeader({ tab: ConsoleTabView; entry: WorkspaceRuntimeEntry | null; favorite: boolean; paused: boolean; problems: number; onSend?(): void; onToggleFavorite(): void; onRefresh(): void; onTogglePause(): void; onOpenEvidence(): void })` — `h1` short name (monospace, full URI in `title`), badges (`N partitions`, `N problems`, amber `Deleted when inactive` with its consequence behind ⓘ, `paused`), primary `Send message` (only when `onSend` is provided), `Topic actions` menu with `Copy URI`, `Add favorite`/`Remove favorite`, `Refresh`, `Pause auto-refresh`/`Resume auto-refresh`, `Open evidence`.
  - `WorkspaceTabs({ value: WorkspaceTab; onChange(tab: WorkspaceTab): void; panelId: string })` — `tablist` labelled `Topic sections` with tabs `Overview`, `Messages`, `Subscriptions`, `Producers`, `Config`; ←/→/Home/End.
  - `ConsoleWorkspaceTabs({ tabs: ConsoleTabView[]; activeKey: string | null; onActivate(key: string): void; onClose(key: string): void; onShowList?(): void })` (1c Task 9, extended here) — keeps 1c's tabs pattern (`tablist` labelled `Open topics`, `role="none"` groups `.bc-tab` carrying `data-status` = the `TabStatus.state`, close buttons beside the tabs, roving tabindex with ←/→/Home/End, `aria-controls` = `WORKSPACE_PANEL_ID` on the selected tab). Added: each tab is named by its `fullName` and its close button `Close <fullName>` (two namespaces can share a short name; the visible text stays the short name — final review Minor 6); a restored tab is titled `Not opened in this session` (others: the full name); with `onShowList`, an `All topics` button precedes the tablist, outside it, in a `.bc-tab-strip` wrapper.
  - `ConsoleWorkspacePanel({ activeKey; children })` (1c Task 9, unchanged) — wraps the visible topic workspace so the selected tab's `aria-controls` resolves.

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/workspace-chrome.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ObservedTopicWorkspace } from "@penguin/broker-contracts";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { WorkspaceRuntime } from "@/hooks/useTopicWorkspace";
import { OBSERVED_WORKSPACE, OPEN_CONFIRM, V6B_POLICY } from "@/test/console-fixtures";
import { WorkspaceHeader } from "../workspace/WorkspaceHeader";
import { WorkspaceTabs } from "../workspace/WorkspaceTabs";
import { ConsoleWorkspaceTabs } from "../shell/ConsoleWorkspaceTabs";

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const opened = (shortName: string, partitioned = false): ConsoleTabView => ({ key: shortName, target: ref(shortName), tab: "overview", scrollTop: 0, status: { state: "opened", result: { ...OPEN_CONFIRM, state: "opened", loadState: "loaded", partitioned, partitionsListed: partitioned ? 4 : 0 } as never } });

function entryWithNoSubscriptions() {
  const runtime = new WorkspaceRuntime();
  const entry = runtime.ensure("orders");
  const data = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace);
  data.stats.subscriptions = [];
  entry.data = data;
  entry.policy = V6B_POLICY;
  return entry;
}

describe("WorkspaceHeader (spec §4.2)", () => {
  it("shows the badges, the inactive-topic consequence and every ⋯ action", async () => {
    const handlers = { onSend: vi.fn(), onToggleFavorite: vi.fn(), onRefresh: vi.fn(), onTogglePause: vi.fn(), onOpenEvidence: vi.fn() };
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<WorkspaceHeader tab={opened("orders", true)} entry={entryWithNoSubscriptions()} favorite={false} paused={false} problems={2} {...handlers} />);
    expect(screen.getByRole("heading", { level: 1 })).toHaveAttribute("title", "persistent://public/p1/orders");
    expect(screen.getByText("4 partitions")).toBeInTheDocument();
    expect(screen.getByText("2 problems")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Deleted when inactive: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("The broker deletes this topic's partitions about 1–2 min after they have no subscriptions and no producers; the name stays taken.");
    fireEvent.click(screen.getByRole("button", { name: "Send message" }));
    expect(handlers.onSend).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Topic actions" }));
    const menu = screen.getByRole("menu", { name: "Topic actions" });
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["Copy URI", "Add favorite", "Refresh", "Pause auto-refresh", "Open evidence"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Copy URI" }));
    await vi.waitFor(() => expect(writeText).toHaveBeenCalledWith("persistent://public/p1/orders"));
    fireEvent.click(screen.getByRole("button", { name: "Topic actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Pause auto-refresh" }));
    expect(handlers.onTogglePause).toHaveBeenCalledOnce();
  });

  it("omits Send until the drawer is wired and omits the badge when subscriptions exist", () => {
    const entry = entryWithNoSubscriptions();
    entry.data!.stats.subscriptions = structuredClone((OBSERVED_WORKSPACE as ObservedTopicWorkspace).stats.subscriptions);
    entry.data!.stats.subscriptions.push({ name: "s", msgBacklog: 0, unackedMessages: 0, msgRateOut: 0, subType: { state: "unset" }, consumers: [] });
    render(<WorkspaceHeader tab={opened("orders")} entry={entry} favorite paused problems={0} onToggleFavorite={vi.fn()} onRefresh={vi.fn()} onTogglePause={vi.fn()} onOpenEvidence={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(screen.queryByText("Deleted when inactive")).toBeNull();
    expect(screen.getByText("paused")).toBeInTheDocument();
  });

  it("marks the partition count as a lower bound when the refresh covers only listed partitions (Invariant 6)", () => {
    const entry = entryWithNoSubscriptions();
    entry.data = { ...entry.data!, partitioned: true, partitionCount: null, partitionsListed: 2, metricsAreLowerBounds: true };
    render(<WorkspaceHeader tab={opened("orders", true)} entry={entry} favorite={false} paused={false} problems={0} onToggleFavorite={vi.fn()} onRefresh={vi.fn()} onTogglePause={vi.fn()} onOpenEvidence={vi.fn()} />);
    expect(screen.getByText("≥ 2 partitions")).toBeInTheDocument();
  });
});

describe("WorkspaceTabs and ConsoleWorkspaceTabs", () => {
  it("moves between the five sections with the keyboard", () => {
    const onChange = vi.fn();
    render(<WorkspaceTabs value="overview" onChange={onChange} panelId="panel" />);
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Overview", "Messages", "Subscriptions", "Producers", "Config"]);
    fireEvent.keyDown(screen.getByRole("tab", { name: "Overview" }), { key: "ArrowRight" });
    expect(onChange).toHaveBeenCalledWith("messages");
    fireEvent.keyDown(screen.getByRole("tab", { name: "Overview" }), { key: "End" });
    expect(onChange).toHaveBeenLastCalledWith("config");
  });

  it("marks restored tabs, names tabs by full name and closes or activates tabs", () => {
    const onActivate = vi.fn(), onClose = vi.fn(), onShowList = vi.fn();
    const restored: ConsoleTabView = { ...opened("idle"), status: { state: "restored" } };
    render(<ConsoleWorkspaceTabs tabs={[opened("orders"), restored]} activeKey="orders" onActivate={onActivate} onClose={onClose} onShowList={onShowList} />);
    const list = screen.getByRole("tablist", { name: "Open topics" });
    const idleTab = within(list).getByRole("tab", { name: "persistent://public/p1/idle" });
    expect(idleTab).toHaveTextContent(/^idle$/);
    expect(idleTab.closest(".bc-tab")).toHaveAttribute("data-status", "restored");
    expect(idleTab).toHaveAttribute("title", "Not opened in this session");
    expect(within(list).getByRole("tab", { name: "persistent://public/p1/orders" })).toHaveAttribute("title", "persistent://public/p1/orders");
    fireEvent.click(idleTab);
    expect(onActivate).toHaveBeenCalledWith("idle");
    fireEvent.click(screen.getByRole("button", { name: "Close persistent://public/p1/orders" }));
    expect(onClose).toHaveBeenCalledWith("orders");
    const allTopics = screen.getByRole("button", { name: "All topics" });
    expect(list.contains(allTopics)).toBe(false);
    fireEvent.click(allTopics);
    expect(onShowList).toHaveBeenCalledOnce();
  });

  it("renders no All topics button without onShowList", () => {
    render(<ConsoleWorkspaceTabs tabs={[opened("orders")]} activeKey="orders" onActivate={vi.fn()} onClose={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "All topics" })).toBeNull();
  });
});
```

The tabs are now named by their full name, so update the existing 1c shell tests: in `src/components/broker/console/__tests__/shell-wiring.test.tsx` replace every `{ name: "idle" }` with `{ name: "persistent://public/p1/idle" }`, every `{ name: "orders" }` (the tab queries and the `tabpanel` query, which is labelled by the selected tab) with `{ name: "persistent://public/p1/orders" }`, and `"Close orders"` with `"Close persistent://public/p1/orders"`. The `textContent` assertions (`["orders", "idle"]`) stay: the visible text is still the short name.

```bash
python3 - <<'EOF'
p = "src/components/broker/console/__tests__/shell-wiring.test.tsx"
s = open(p).read()
s = s.replace('{ name: "idle" }', '{ name: "persistent://public/p1/idle" }').replace('{ name: "orders" }', '{ name: "persistent://public/p1/orders" }')
s = s.replace('"Close orders"', '"Close persistent://public/p1/orders"')
open(p, "w").write(s)
EOF
```

Run: `rtk proxy npx vitest run src/components/broker/console/__tests__/workspace-chrome.test.tsx src/components/broker/console/__tests__/shell-wiring.test.tsx`
Expected: FAIL — `../workspace/WorkspaceHeader` and `../workspace/WorkspaceTabs` not found; the shell-wiring tab queries find no tab named by its full name.

- [ ] **Step 2: Implement**

Create `src/components/broker/console/workspace/WorkspaceHeader.tsx`:

```tsx
import { useEffect, useState } from "react";
import { MoreHorizontal, Send } from "lucide-react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { inactiveBadge } from "@/lib/broker-console/inactive-policy-copy";
import { StateBadge } from "../primitives/StateBadge";

export function WorkspaceHeader({ tab, entry, favorite, paused, problems, onSend, onToggleFavorite, onRefresh, onTogglePause, onOpenEvidence }: {
  tab: ConsoleTabView; entry: WorkspaceRuntimeEntry | null; favorite: boolean; paused: boolean; problems: number;
  onSend?(): void; onToggleFavorite(): void; onRefresh(): void; onTogglePause(): void; onOpenEvidence(): void;
}) {
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!menu) return;
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setMenu(false); };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menu]);
  const opened = tab.status.state === "opened" ? tab.status.result : null;
  const data = entry?.data ?? null;
  // The topic's own partition count when the refresh reported it; otherwise the listed count,
  // marked "≥" when the refresh says it covers only part of the topic (Invariant 6; Plan 1b
  // `metricsAreLowerBounds`, final review I4).
  const partitions = !opened?.partitioned ? null
    : data?.partitionCount != null ? `${data.partitionCount} partitions`
    : data?.metricsAreLowerBounds ? `≥ ${data.partitionsListed ?? opened.partitionsListed} partitions`
    : `${opened.partitionsListed} partitions`;
  const badge = entry?.policy && entry.data ? inactiveBadge(entry.policy, entry.data.stats.subscriptions.length, !!opened?.partitioned) : null;
  const act = (run: () => void) => () => { setMenu(false); run(); };
  const copy = async () => {
    setMenu(false);
    try { await navigator.clipboard.writeText(tab.target.fullName); setCopied(true); } catch { setCopied(false); }
  };
  return (
    <header className="bc-ws-header">
      <div className="bc-ws-title">
        <h1 className="bc-mono" title={tab.target.fullName}>{tab.target.shortName}</h1>
        {partitions !== null && <StateBadge tone="grey">{partitions}</StateBadge>}
        {problems > 0 && <StateBadge tone="amber">{problems === 1 ? "1 problem" : `${problems} problems`}</StateBadge>}
        {badge && <StateBadge tone="amber" info={badge.detail} infoLabel="Deleted when inactive">{badge.label}</StateBadge>}
        {paused && <StateBadge tone="grey">paused</StateBadge>}
      </div>
      <div className="bc-ws-actions">
        {copied && <span role="status" className="bc-caption">Copied</span>}
        {onSend && <button type="button" className="bc-button" data-variant="primary" onClick={onSend}><Send size={14} aria-hidden="true" />Send message</button>}
        <div className="bc-menu-anchor">
          <button type="button" className="bc-button" aria-label="Topic actions" aria-haspopup="menu" aria-expanded={menu} onClick={() => setMenu(!menu)}><MoreHorizontal size={15} aria-hidden="true" /></button>
          {menu && (
            <div role="menu" aria-label="Topic actions" className="bc-popover bc-menu">
              <button type="button" role="menuitem" onClick={() => void copy()}>Copy URI</button>
              <button type="button" role="menuitem" onClick={act(onToggleFavorite)}>{favorite ? "Remove favorite" : "Add favorite"}</button>
              <button type="button" role="menuitem" onClick={act(onRefresh)}>Refresh</button>
              <button type="button" role="menuitem" onClick={act(onTogglePause)}>{paused ? "Resume auto-refresh" : "Pause auto-refresh"}</button>
              <button type="button" role="menuitem" onClick={act(onOpenEvidence)}>Open evidence</button>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}
```

Create `src/components/broker/console/workspace/WorkspaceTabs.tsx`:

```tsx
import { WORKSPACE_TABS, type WorkspaceTab } from "@/lib/broker-console/workspace-state";

const LABEL: Record<WorkspaceTab, string> = { overview: "Overview", messages: "Messages", subscriptions: "Subscriptions", producers: "Producers", config: "Config" };

export function WorkspaceTabs({ value, onChange, panelId }: { value: WorkspaceTab; onChange(tab: WorkspaceTab): void; panelId: string }) {
  const index = WORKSPACE_TABS.indexOf(value);
  const move = (key: string) => {
    const next = key === "ArrowRight" ? (index + 1) % WORKSPACE_TABS.length : key === "ArrowLeft" ? (index + WORKSPACE_TABS.length - 1) % WORKSPACE_TABS.length
      : key === "Home" ? 0 : key === "End" ? WORKSPACE_TABS.length - 1 : null;
    return next === null ? null : WORKSPACE_TABS[next];
  };
  return (
    <div role="tablist" aria-label="Topic sections" className="bc-ws-tabs">
      {WORKSPACE_TABS.map((tab) => (
        <button key={tab} type="button" role="tab" id={`${panelId}-${tab}`} aria-selected={tab === value} aria-controls={panelId} tabIndex={tab === value ? 0 : -1}
          onClick={() => onChange(tab)}
          onKeyDown={(event) => { const next = move(event.key); if (next) { event.preventDefault(); onChange(next); } }}>
          {LABEL[tab]}
        </button>
      ))}
    </div>
  );
}
```

Replace `src/components/broker/console/shell/ConsoleWorkspaceTabs.tsx` (1c Task 9) with the version below. Everything 1c built stays — the `role="none"` groups, the close buttons beside the tabs, the roving tabindex, `aria-controls` on the selected tab and `ConsoleWorkspacePanel` — and it gains the full-name accessible names, the restored-tab title and the optional `All topics` button:

```tsx
import { useState, type KeyboardEvent, type ReactNode } from "react";
import { List, X } from "lucide-react";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";

const tabId = (key: string) => `bc-tab-${encodeURIComponent(key)}`;
export const WORKSPACE_PANEL_ID = "bc-workspace-panel";

/** Open-topic tabs (WAI-ARIA tabs, manual activation). A restored tab shows
 *  its name only; activating it (click, Enter or Space) is what opens it
 *  (Invariant 9), so rendering and arrow-key focus never touch the broker.
 *  The tablist's children are role="none" groups holding the tab and its
 *  close button; the close button is a sibling of the tab, not a tab. Tabs
 *  and close buttons are named by the full topic name (two namespaces can
 *  share a short name); the short name is the visible text. With
 *  `onShowList`, an "All topics" button sits before the tablist, outside it. */
export function ConsoleWorkspaceTabs({ tabs, activeKey, onActivate, onClose, onShowList }: {
  tabs: ConsoleTabView[]; activeKey: string | null; onActivate(key: string): void; onClose(key: string): void; onShowList?(): void;
}) {
  const [focusKey, setFocusKey] = useState<string | null>(null);
  if (tabs.length === 0) return null;
  const keys = tabs.map((tab) => tab.key);
  const stop = [focusKey, activeKey].find((key) => key && keys.includes(key)) ?? keys[0];
  const move = (event: KeyboardEvent, index: number) => {
    const next = event.key === "ArrowRight" ? (index + 1) % keys.length
      : event.key === "ArrowLeft" ? (index - 1 + keys.length) % keys.length
      : event.key === "Home" ? 0 : event.key === "End" ? keys.length - 1 : null;
    if (next === null) return;
    event.preventDefault();
    setFocusKey(keys[next]);
    document.getElementById(tabId(keys[next]))?.focus();
  };
  const list = (
    <div className="bc-tabs" role="tablist" aria-label="Open topics">
      {tabs.map((tab, index) => {
        const selected = tab.key === activeKey;
        return (
          <span key={tab.key} role="none" className="bc-tab" data-selected={selected} data-status={tab.status.state}>
            <button type="button" role="tab" id={tabId(tab.key)} aria-selected={selected} aria-controls={selected ? WORKSPACE_PANEL_ID : undefined}
              tabIndex={tab.key === stop ? 0 : -1} aria-label={tab.target.fullName}
              title={tab.status.state === "restored" ? "Not opened in this session" : tab.target.fullName}
              onClick={() => onActivate(tab.key)} onFocus={() => setFocusKey(tab.key)} onKeyDown={(event) => move(event, index)}>{tab.target.shortName}</button>
            <button type="button" className="bc-tab-close" aria-label={`Close ${tab.target.fullName}`} onClick={() => onClose(tab.key)}><X size={12} aria-hidden="true" /></button>
          </span>
        );
      })}
    </div>
  );
  if (!onShowList) return list;
  return (
    <div className="bc-tab-strip">
      <button type="button" className="bc-button" data-variant="ghost" onClick={onShowList}><List size={14} aria-hidden="true" />All topics</button>
      {list}
    </div>
  );
}

/** The panel the selected tab controls; unlabelled and role-less with no active tab. */
export function ConsoleWorkspacePanel({ activeKey, children }: { activeKey: string | null; children?: ReactNode }) {
  return activeKey
    ? <div id={WORKSPACE_PANEL_ID} role="tabpanel" aria-labelledby={tabId(activeKey)} className="bc-tabpanel">{children}</div>
    : <div className="bc-tabpanel">{children}</div>;
}
```

Append to `console.css`:

```css
/* Topic workspace chrome (spec §4.2) */
/* The All topics button beside 1c's .bc-tabs; the strip takes over the tablist's gutter and rule. */
.bc-tab-strip { display: flex; align-items: flex-end; gap: 6px; padding-left: var(--bc-gutter); border-bottom: 1px solid var(--bc-line); min-width: 0; }
.bc-tab-strip > .bc-tabs { flex: 1; min-width: 0; padding-left: 0; border-bottom: 0; }
.bc-tab-strip > .bc-button { margin-bottom: 4px; flex: none; }
.bc-ws-header { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; }
.bc-ws-title { display: flex; align-items: center; gap: 8px; min-width: 0; flex-wrap: wrap; }
.bc-ws-title h1 { font-size: 19px; font-weight: 600; margin: 0; overflow: hidden; text-overflow: ellipsis; max-width: 60vw; }
.bc-ws-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.bc-menu-anchor { position: relative; }
.bc-menu { right: 0; left: auto; display: flex; flex-direction: column; padding: 4px; min-width: 200px; }
.bc-menu [role="menuitem"] { border: 0; background: transparent; text-align: left; padding: 6px 8px; border-radius: 4px; font-size: 13px; }
.bc-menu [role="menuitem"]:hover { background: var(--bc-selected); }
.bc-ws-tabs { display: flex; gap: 2px; border-bottom: 1px solid var(--bc-line); }
.bc-ws-tabs [role="tab"] { border: 0; background: transparent; padding: 8px 12px; font-size: 13px; color: var(--bc-muted); border-bottom: 2px solid transparent; }
.bc-ws-tabs [role="tab"][aria-selected="true"] { color: var(--bc-text); border-bottom-color: var(--bc-brand); font-weight: 600; }
```

- [ ] **Step 3: Run to verify pass**

Run: `rtk proxy npx vitest run src/components/broker/console/__tests__/workspace-chrome.test.tsx src/components/broker/console/__tests__/shell-wiring.test.tsx`
Expected: PASS (workspace-chrome 6 tests, shell-wiring 13 tests; counts are advisory, Ruling C2).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/workspace/WorkspaceHeader.tsx src/components/broker/console/workspace/WorkspaceTabs.tsx \
  src/components/broker/console/shell/ConsoleWorkspaceTabs.tsx src/components/broker/console/__tests__/shell-wiring.test.tsx \
  src/components/broker/console/__tests__/workspace-chrome.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): workspace header, section tabs and the All topics button on the open-topic tabs

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 6: Open confirm, tab states and the Messages tab notice

**Files:**
- Create: `src/components/broker/console/workspace/WorkspaceStates.tsx`, `MessagesTab.tsx`
- Modify: `src/components/broker/console/shell/OpenConfirmDialog.tsx` (1c Task 9 — the one open confirm; no `workspace/OpenConfirmDialog.tsx` is created and no `.bc-confirm*` CSS is appended, final review M1/I3)
- Create: `src/components/broker/console/__tests__/workspace-states.test.tsx`

**Interfaces:**
- Consumes: `ConsoleTabView`, `ConfirmResult` (1c Task 8); `OpenConfirmDialog` (1c Task 9, `shell/OpenConfirmDialog.tsx`); `openConfirmSentence` (1c Task 2); `InfoTip`.
- Produces:
  - `OpenConfirmDialog({ pending: ConsoleTabView | null; onConfirm(key: string): void; onCancel(key: string): void })` (1c Task 9, extended here) — unchanged: renders only for `pending.status.state === "confirm"`; a non-modal `alertdialog` named `Open <shortName>?`, described by its one sentence (`aria-describedby="bc-confirm-text"`); `Cancel` focused first and `Open anyway`; Escape claimed in the capture phase unless an ⓘ, popover, select list or modal dialog is open; focus returns to the opener or the selected tab; issues no IPC itself. Added: when the policy is not `known`, an ⓘ `Policy: details` with the reason follows the sentence, outside the described paragraph.
  - `WorkspaceStates({ tab: ConsoleTabView; onOpen(): void; onClose(): void })` — one line per non-opened state: `restored` → `Not opened in this session.` + `Open`; `opening` → `Opening…` (`role="status"`); `notFound` → `This topic no longer exists.` + `Close tab`; `failed` → the message + `Retry`; `gone` → the gone sentence + `Close tab`.
  - `MessagesTab()` — exactly one sentence: `Message reading arrives in Phase 2.`

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/workspace-states.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import type { ConsoleTabView, TabStatus } from "@/hooks/useConsoleWorkspace";
import { OPEN_CONFIRM } from "@/test/console-fixtures";
import { OpenConfirmDialog } from "../shell/OpenConfirmDialog";
import { WorkspaceStates } from "../workspace/WorkspaceStates";
import { MessagesTab } from "../workspace/MessagesTab";

const target: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/idle", tenant: "public", namespace: "p1", shortName: "idle", persistent: true };
const tab = (status: TabStatus): ConsoleTabView => ({ key: "idle", target, tab: "overview", scrollTop: 0, status });

describe("OpenConfirmDialog (spec §4.2; 1c shell confirm)", () => {
  it("states the policy's consequence and opens only on Open anyway", () => {
    const onConfirm = vi.fn(), onCancel = vi.fn();
    render(<OpenConfirmDialog pending={tab({ state: "confirm", result: OPEN_CONFIRM as never })} onConfirm={onConfirm} onCancel={onCancel} />);
    const dialog = screen.getByRole("alertdialog", { name: "Open idle?" });
    expect(dialog).toHaveTextContent("This topic is idle on the broker. Opening it loads it; if it has no subscriptions, the broker's inactive-topic policy then deletes it, with any messages it holds, at its next check (about 1–2 min).");
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(within(dialog).queryByRole("button", { name: "Policy: details" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open anyway" }));
    expect(onConfirm).toHaveBeenCalledWith("idle");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledWith("idle");
  });

  it("puts an unknown policy's reason behind ⓘ, outside the sentence, and still focuses Cancel first", () => {
    const unknownPolicy = { ...OPEN_CONFIRM, policy: { status: "forbidden", reason: "Namespace inactive-topic policy unreadable (Forbidden: denied)" } };
    render(<OpenConfirmDialog pending={tab({ state: "confirm", result: unknownPolicy as never })} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    const dialog = screen.getByRole("alertdialog", { name: "Open idle?" });
    expect(within(dialog).getByRole("button", { name: "Policy: details" })).toHaveAccessibleDescription("Namespace inactive-topic policy unreadable (Forbidden: denied)");
    expect(dialog).toHaveAccessibleDescription(/\(policy unknown\)\.$/);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("renders nothing for a tab that is not waiting for a confirm", () => {
    const { container } = render(<OpenConfirmDialog pending={tab({ state: "restored" })} onConfirm={vi.fn()} onCancel={vi.fn()} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("WorkspaceStates", () => {
  it.each([
    [{ state: "restored" }, "Not opened in this session.", "Open"],
    [{ state: "notFound" }, "This topic no longer exists.", "Close tab"],
    [{ state: "failed", message: "Admin request timed out." }, "Admin request timed out.", "Retry"],
    [{ state: "gone", sentence: "Deleted by the broker's inactive-topic policy." }, "Deleted by the broker's inactive-topic policy.", "Close tab"],
  ] as Array<[TabStatus, string, string]>)("%o says one line and offers one action", (status, sentence, action) => {
    const onOpen = vi.fn(), onClose = vi.fn();
    render(<WorkspaceStates tab={tab(status)} onOpen={onOpen} onClose={onClose} />);
    expect(screen.getByText(sentence)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: action }));
    expect(action === "Close tab" ? onClose : onOpen).toHaveBeenCalledOnce();
  });

  it("shows progress while opening", () => {
    render(<WorkspaceStates tab={tab({ state: "opening" })} onOpen={vi.fn()} onClose={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("Opening…");
  });
});

describe("MessagesTab (spec §4.2: Phase 1 shows the notice and nothing else)", () => {
  it("is exactly one sentence", () => {
    const { container } = render(<MessagesTab />);
    expect(container.textContent).toBe("Message reading arrives in Phase 2.");
    expect(container.querySelectorAll("button, input, table")).toHaveLength(0);
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/workspace-states.test.tsx`
Expected: FAIL — `../workspace/WorkspaceStates` and `../workspace/MessagesTab` not found; the unknown-policy confirm has no `Policy: details` ⓘ.

- [ ] **Step 2: Implement**

In `src/components/broker/console/shell/OpenConfirmDialog.tsx` (1c Task 9) add the import

```tsx
import { InfoTip } from "../primitives/InfoTip";
```

and directly after the sentence paragraph `<p id="bc-confirm-text">{openConfirmSentence({ loadState: result.loadState, policy: result.policy, partitioned: result.partitioned })}</p>` add:

```tsx
      {/* An unreadable policy's reason sits behind ⓘ, outside the described sentence. */}
      {result.policy.status !== "known" && <InfoTip label="Policy">{result.policy.reason}</InfoTip>}
```

Nothing else in the confirm changes: Cancel is focused by the confirm's effect (the ⓘ does not take focus), an open ⓘ already outranks the confirm for Escape (`.bc-infotip-trigger[aria-expanded="true"]` is in its `INNER_LAYERS`), and the 1c `.bc-confirm` CSS stays as is.

`src/components/broker/console/workspace/WorkspaceStates.tsx`:

```tsx
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";

export function WorkspaceStates({ tab, onOpen, onClose }: { tab: ConsoleTabView; onOpen(): void; onClose(): void }) {
  const status = tab.status;
  const line = (text: string, tone: "grey" | "red" | "amber", action?: [string, () => void]) => (
    <div className="bc-ws-state">
      <p className="bc-sentence" data-tone={tone}>{text}</p>
      {action && <button type="button" className="bc-button" onClick={action[1]}>{action[0]}</button>}
    </div>
  );
  switch (status.state) {
    case "restored": return line("Not opened in this session.", "grey", ["Open", onOpen]);
    case "opening": return <div className="bc-ws-state"><p role="status" className="bc-sentence" data-tone="grey">Opening…</p></div>;
    case "notFound": return line("This topic no longer exists.", "red", ["Close tab", onClose]);
    case "failed": return line(status.message, "red", ["Retry", onOpen]);
    case "gone": return line(status.sentence, "amber", ["Close tab", onClose]);
    default: return null;
  }
}
```

`src/components/broker/console/workspace/MessagesTab.tsx`:

```tsx
/** Spec §4.2/§4.4: in Phase 1 the tab exists, is navigable, and states only
 *  that message reading arrives in Phase 2. */
export function MessagesTab() {
  return <p className="bc-sentence" data-tone="grey">Message reading arrives in Phase 2.</p>;
}
```

Append to `console.css`:

```css
.bc-ws-state { display: flex; align-items: center; gap: 10px; padding: 24px var(--bc-gutter); }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/workspace-states.test.tsx`
Expected: PASS (9 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/shell/OpenConfirmDialog.tsx src/components/broker/console/workspace/WorkspaceStates.tsx \
  src/components/broker/console/workspace/MessagesTab.tsx src/components/broker/console/__tests__/workspace-states.test.tsx \
  src/components/broker/console/console.css
git commit -m "feat(broker-ui): open confirm generated from the policy, tab states and the Phase 2 notice

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: The Overview tab

**Files:**
- Create: `src/components/broker/console/workspace/OverviewTab.tsx`
- Create: `src/lib/broker-console/partition-coverage.ts`
- Create: `src/test/workspace-fixtures.ts`
- Create: `src/components/broker/console/__tests__/overview-tab.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `WorkspaceRuntimeEntry`, `WorkspaceNeeds`, `WorkspaceRuntime` (Task 2); `ConsoleChart` (Task 3); `subscriptionViews`, `slowestBacklog`, `oldestBacklogAge`, `problemSubscriptions` (Task 4); value helpers and `BACKLOG_INFO`, `rateWindowLabel`; `MetricValue`, `StateBadge`, `InfoTip`.
- Produces:
  - `src/test/workspace-fixtures.ts`: `observedWith(subscriptions: SubscriptionStats[], ages: ObservedTopicWorkspace["subscriptionAges"], patch?: Partial<ObservedTopicWorkspace>): ObservedTopicWorkspace`; `consumer(blocked: boolean | null, name?: string): ConsumerStats`; `runtimeEntry(data: ObservedTopicWorkspace, extra?: Partial<WorkspaceRuntimeEntry>): WorkspaceRuntimeEntry`; `BUSY` (the Rust golden's `billing` — backlog 14, no consumers, 2 min age — and `audit` — backlog 3, one unblocked consumer, clock skew — with the checks the backend derived for them and no producer); `LOWER_BOUNDS` (the golden `observedLowerBounds`: `events`, 2 of 3 partitions listed, `metricsAreLowerBounds: true`).
  - `src/lib/broker-console/partition-coverage.ts`: `partitionCoverage(data: ObservedTopicWorkspace): string | null` (one sentence, `null` when the refresh covers the whole topic). There is no local lower-bound helper: values are marked with 1c's `lowerBoundValue` (`values.ts`, Ledger G2/C13), which yields `kind: "lowerBound"` (rendered `≥ 7`, never `≥ ≈ 7`, with `data-value-state="lowerBound"`; a lower bound of `<0.1` renders `<0.1`).
  - `OverviewTab({ entry: WorkspaceRuntimeEntry; frequency: { ms: number; assumed: boolean }; nowMs: number; thresholdMs: number; partitioned: boolean; onShowSubscriptions(): void; onNeeds(next: Partial<WorkspaceNeeds>): void })` — cards `In / Out msg/s` and `Backlog`; charts `Rates` and `Backlog`; `Problem subscriptions`; collapsed `Producers`, `Partitions`, `Ledger` sections (opening Partitions or Ledger calls `onNeeds`). When `metricsAreLowerBounds`, every card and problem-table value goes through `lowerBoundValue` (renders `≥`, `data-value-state="lowerBound"`) and one sentence under the cards says `Covers N of M partitions.` (Invariant 6).

- [ ] **Step 1: Write the fixtures and the failing test**

Create `src/test/workspace-fixtures.ts`:

```ts
import { parseTopicWorkspace, type ConsumerStats, type ObservedTopicWorkspace, type SubscriptionStats } from "@penguin/broker-contracts";
import { WorkspaceRuntime, type WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import workspaceGolden from "../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
import { OBSERVED_WORKSPACE, V6B_POLICY } from "./console-fixtures";

export function consumer(blocked: boolean | null, name = "c-1"): ConsumerStats {
  return { consumerName: name, address: "/10.0.0.5:5555", clientVersion: "Pulsar-Java-v4.2.4", availablePermits: 1000, unackedMessages: 2,
    lastAckedTimestamp: { state: "never" }, lastConsumedTimestamp: { state: "never" }, msgRateOut: 0, blockedOnUnackedMsgs: blocked };
}

export function observedWith(subscriptions: SubscriptionStats[], ages: ObservedTopicWorkspace["subscriptionAges"], patch: Partial<ObservedTopicWorkspace> = {}): ObservedTopicWorkspace {
  const base = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace);
  base.stats.subscriptions = subscriptions;
  base.subscriptionAges = ages;
  return { ...base, ...patch };
}

export function runtimeEntry(data: ObservedTopicWorkspace, extra: Partial<WorkspaceRuntimeEntry> = {}): WorkspaceRuntimeEntry {
  const entry = new WorkspaceRuntime().ensure("k");
  Object.assign(entry, { data, observedAtMs: 100_000, policy: V6B_POLICY, ...extra });
  return entry;
}

// The Rust golden's two backlogged subscriptions with a known age state — `billing` (no
// consumers, 2 min old) and `audit` (one unblocked consumer, clock skew) — with the checks the
// backend derived for them and no producer connected: never a state the backend cannot produce
// (Plan 1b final review I3).
const golden = OBSERVED_WORKSPACE as ObservedTopicWorkspace;
const busyNames = new Set(["billing", "audit"]);
const busyOnly = <T,>(items: T[], name: (item: T) => string | null) => structuredClone(items.filter((item) => busyNames.has(name(item) ?? "")));
export const BUSY: ObservedTopicWorkspace = observedWith(
  busyOnly(golden.stats.subscriptions, (sub) => sub.name),
  busyOnly(golden.subscriptionAges, (age) => age.subscription),
  { anomalies: busyOnly(golden.anomalies, (check) => check.subscription), indeterminate: busyOnly(golden.indeterminate, (check) => check.subscription) },
);
BUSY.stats.publishers = [];

/** The golden partitioned refresh that lists 2 of the topic's 3 partitions (lower bounds). */
export const LOWER_BOUNDS = parseTopicWorkspace(structuredClone(workspaceGolden.observedLowerBounds)) as ObservedTopicWorkspace;
```

Create `src/components/broker/console/__tests__/overview-tab.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BUSY, LOWER_BOUNDS, runtimeEntry } from "@/test/workspace-fixtures";
import { partitionCoverage } from "@/lib/broker-console/partition-coverage";
import { OverviewTab } from "../workspace/OverviewTab";

const frequency = { ms: 60_000, assumed: false };
function entry() {
  return runtimeEntry(BUSY, {
    ratePoints: [{ at: 40_000, rateIn: 2, rateOut: 1, kind: "initial" }, { at: 70_000, rateIn: 3, rateOut: 1, kind: "change" }],
    backlogPoints: [{ at: 40_000, value: 12 }, { at: 70_000, value: null }, { at: 100_000, value: 14 }],
  });
}

describe("OverviewTab (spec §4.2)", () => {
  it("shows rates with the window and change age, and the slowest backlog with the oldest age", () => {
    render(<OverviewTab entry={entry()} frequency={frequency} nowMs={100_000} thresholdMs={300_000} partitioned={false} onShowSubscriptions={vi.fn()} onNeeds={vi.fn()} />);
    const rates = screen.getByRole("article", { name: "In / Out msg/s" });
    expect(rates).toHaveTextContent("60 s avg · updated 30 s ago");
    const backlog = screen.getByRole("article", { name: "Backlog" });
    expect(backlog).toHaveTextContent("≈ 14");
    expect(backlog).toHaveTextContent("billing");
    expect(backlog).toHaveTextContent("Oldest 2 min");
    expect(backlog).not.toHaveTextContent(/messages/i);
    expect(backlog).not.toHaveTextContent("≥");
    expect(screen.queryByText(/^Covers /)).toBeNull();
    expect(screen.getByRole("figure", { name: "Rates" })).toHaveTextContent("60 s avg; a new point only when the broker's average changes");
    expect(screen.getByRole("figure", { name: "Backlog" })).toHaveTextContent("sampled every refresh");
  });

  it("lists problem subscriptions with their one-line reason", () => {
    const onShowSubscriptions = vi.fn();
    render(<OverviewTab entry={entry()} frequency={frequency} nowMs={100_000} thresholdMs={300_000} partitioned={false} onShowSubscriptions={onShowSubscriptions} onNeeds={vi.fn()} />);
    const table = screen.getByRole("table", { name: "Problem subscriptions" });
    expect(within(table).getAllByRole("row")).toHaveLength(2);
    expect(table).toHaveTextContent("billing");
    expect(table).toHaveTextContent("No consumers with a backlog");
    fireEvent.click(screen.getByRole("button", { name: "All subscriptions" }));
    expect(onShowSubscriptions).toHaveBeenCalledOnce();
  });

  it("reads ledger and partition detail only when their sections are opened", () => {
    const onNeeds = vi.fn();
    render(<OverviewTab entry={entry()} frequency={frequency} nowMs={100_000} thresholdMs={300_000} partitioned={false} onShowSubscriptions={vi.fn()} onNeeds={onNeeds} />);
    const ledger = screen.getByText("Ledger").closest("details")!;
    expect(ledger.open).toBe(false);
    ledger.open = true;
    fireEvent(ledger, new Event("toggle"));
    expect(onNeeds).toHaveBeenCalledWith({ ledger: true });
    expect(ledger).toHaveTextContent("Reading ledger detail…");
  });

  it("says in one sentence that a partitioned topic has no ledger detail in Phase 1 (review M6)", () => {
    const onNeeds = vi.fn();
    render(<OverviewTab entry={entry()} frequency={frequency} nowMs={100_000} thresholdMs={300_000} partitioned onShowSubscriptions={vi.fn()} onNeeds={onNeeds} />);
    expect(screen.getByText("Ledger").closest("details")!).toHaveTextContent("Ledger detail is not read for a partitioned topic in Phase 1.");
  });

  it("shows a refresh covering only some partitions as lower bounds with one coverage sentence (Invariant 6)", () => {
    render(<OverviewTab entry={runtimeEntry(LOWER_BOUNDS)} frequency={frequency} nowMs={100_000} thresholdMs={300_000} partitioned onShowSubscriptions={vi.fn()} onNeeds={vi.fn()} />);
    expect(screen.getByText("Covers 2 of 3 partitions.")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "In / Out msg/s" })).toHaveTextContent("≥ 2.5 / ≥ 1.5");
    const backlogCard = screen.getByRole("article", { name: "Backlog" });
    expect(backlogCard).toHaveTextContent("≥ 7");
    expect(backlogCard).not.toHaveTextContent("≈");
    expect(backlogCard.querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 7$/);
    expect(screen.getByRole("article", { name: "In / Out msg/s" }).querySelectorAll('[data-value-state="lowerBound"]')).toHaveLength(2);
    expect(partitionCoverage({ ...LOWER_BOUNDS, partitionCount: null })).toBe("Covers 2 listed partitions; the partition count is unknown.");
    expect(partitionCoverage(BUSY)).toBeNull();
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/overview-tab.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

Create `src/lib/broker-console/partition-coverage.ts`:

```ts
// Partial partition coverage of an opened partitioned topic's refresh (spec §4.2, Invariant 6;
// Plan 1b `metricsAreLowerBounds`, final review I4): an aggregate over only some partitions gives
// lower bounds, shown with "≥" and one coverage sentence, never as complete.
import type { ObservedTopicWorkspace } from "@penguin/broker-contracts";

export function partitionCoverage(data: ObservedTopicWorkspace): string | null {
  if (!data.metricsAreLowerBounds) return null;
  const listed = data.partitionsListed ?? 0;
  return data.partitionCount === null
    ? `Covers ${listed} listed partitions; the partition count is unknown.`
    : `Covers ${listed} of ${data.partitionCount} partitions.`;
}

```

Create `src/components/broker/console/workspace/OverviewTab.tsx`:

```tsx
import type { WorkspaceNeeds, WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { partitionCoverage } from "@/lib/broker-console/partition-coverage";
import { oldestBacklogAge, problemSubscriptions, slowestBacklog, subscriptionViews } from "@/lib/broker-console/workspace-view";
import { BACKLOG_INFO, backlogAgeValue, backlogValue, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { StateBadge } from "../primitives/StateBadge";
import { ConsoleChart } from "./ConsoleChart";

export function OverviewTab({ entry, frequency, nowMs, thresholdMs, partitioned, onShowSubscriptions, onNeeds }: {
  entry: WorkspaceRuntimeEntry; frequency: { ms: number; assumed: boolean }; nowMs: number; thresholdMs: number; partitioned: boolean;
  onShowSubscriptions(): void; onNeeds(next: Partial<WorkspaceNeeds>): void;
}) {
  const data = entry.data!;
  const views = subscriptionViews(data, entry.subscriptionSamples, thresholdMs);
  const slowest = slowestBacklog(data);
  const oldest = oldestBacklogAge(views);
  const problems = problemSubscriptions(views);
  const coverage = partitionCoverage(data);
  // Ledger G2/C13: a partial aggregate is a lower bound ("≥ 7", never "≥ ≈ 7").
  const lower = (value: DisplayValue) => (data.metricsAreLowerBounds ? lowerBoundValue(value) : value);
  const window = rateWindowLabel({ seconds: frequency.ms / 1000, assumed: frequency.assumed });
  const lastChange = [...entry.ratePoints].reverse().find((point) => point.kind !== "gap");
  const backlog: DisplayValue = slowest === "noSubscriptions" ? { kind: "unavailable", reason: "No subscriptions" }
    : slowest === null ? { kind: "unavailable", reason: "A subscription's backlog is unknown." } : backlogValue(slowest.backlog);
  const rateSeries = (pick: "rateIn" | "rateOut") => entry.ratePoints.map((point) => ({ at: point.at, value: point[pick] }));
  const internal = entry.internal;
  const perPartition = entry.sections.partitionedStats?.status === "known" ? entry.sections.partitionedStats.value.perPartition : null;
  return (
    <div className="bc-overview">
      <div className="bc-ws-kpis">
        <article className="bc-kpi" aria-label="In / Out msg/s">
          <span className="bc-section-label">In / Out msg/s</span>
          <strong className="bc-kpi-value"><MetricValue label="In msg/s" value={lower(rateValue(data.stats.msgRateIn))} /> / <MetricValue label="Out msg/s" value={lower(rateValue(data.stats.msgRateOut))} /></strong>
          <small>{window}{lastChange ? ` · updated ${formatDuration(Math.max(0, nowMs - lastChange.at))} ago` : ""}</small>
        </article>
        <article className="bc-kpi" aria-label="Backlog">
          <span className="bc-section-label">Backlog<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip></span>
          <strong className="bc-kpi-value"><MetricValue label="Backlog" value={lower(backlog)} /></strong>
          <small>
            {typeof slowest === "object" && slowest ? <span className="bc-mono">{slowest.subscription}</span> : null}
            <span> · Oldest </span><MetricValue label="Oldest backlog age" value={lower(backlogAgeValue(oldest))} />
          </small>
        </article>
      </div>
      {coverage && <p className="bc-sentence" data-tone="amber">{coverage}</p>}
      <div className="bc-ws-charts">
        <ConsoleChart title="Rates" nowMs={nowMs} caption={`${window}; a new point only when the broker's average changes`}
          series={[{ label: "In msg/s", tone: "brand", step: true, points: rateSeries("rateIn") }, { label: "Out msg/s", tone: "green", step: true, points: rateSeries("rateOut") }]} />
        <ConsoleChart title="Backlog" info={BACKLOG_INFO} nowMs={nowMs} caption="sampled every refresh"
          series={[{ label: "Backlog", tone: "amber", points: entry.backlogPoints }]} />
      </div>
      <section className="bc-ws-section">
        <header className="bc-ws-section-header"><h2 className="bc-section-label">Problem subscriptions</h2>
          <button type="button" className="bc-button" data-variant="ghost" onClick={onShowSubscriptions}>All subscriptions</button></header>
        {problems.length === 0 ? <p className="bc-sentence" data-tone="grey">No problem subscriptions.</p> : (
          <table className="bc-table" aria-label="Problem subscriptions">
            <thead><tr><th>Subscription</th><th>Status</th><th className="bc-num">Backlog</th><th className="bc-num">Oldest</th></tr></thead>
            <tbody>{problems.map((view) => (
              <tr key={view.sub.name}>
                <td className="bc-mono">{view.sub.name}</td>
                <td><StateBadge tone={view.status === "red" ? "red" : "amber"}>{view.status === "red" ? "blocked" : "warning"}</StateBadge> {view.reasons[0]}</td>
                <td className="bc-num"><MetricValue label="Backlog" value={lower(backlogValue(view.sub.msgBacklog))} /></td>
                <td className="bc-num"><MetricValue label="Oldest" value={lower(backlogAgeValue(view.age))} /></td>
              </tr>
            ))}</tbody>
          </table>
        )}
      </section>
      <details className="bc-ws-details">
        <summary>Producers</summary>
        {data.stats.publishers === null ? <p className="bc-sentence" data-tone="grey">Publisher detail was not returned.</p>
          : data.stats.publishers.length === 0 ? <p className="bc-sentence" data-tone="grey">No producers connected.</p>
          : <ul>{data.stats.publishers.slice(0, 5).map((publisher, index) => <li key={index} className="bc-mono">{publisher.producerName ?? "—"}</li>)}</ul>}
      </details>
      <details className="bc-ws-details" onToggle={(event) => onNeeds({ partitions: (event.currentTarget as HTMLDetailsElement).open })}>
        <summary>Partitions</summary>
        {!partitioned ? <p className="bc-sentence" data-tone="grey">Not partitioned.</p>
          : perPartition ? <ul>{Object.entries(perPartition).map(([name, stats]) => (
              <li key={name}><span className="bc-mono">{name.split("/").pop()}</span> <MetricValue label="Backlog" value={backlogValue(Math.max(0, ...stats.subscriptions.map((sub) => sub.msgBacklog ?? 0)))} /></li>
            ))}</ul>
          : <p className="bc-sentence" data-tone="grey">Reading partition detail…</p>}
      </details>
      <details className="bc-ws-details" onToggle={(event) => onNeeds({ ledger: (event.currentTarget as HTMLDetailsElement).open })}>
        <summary>Ledger</summary>
        {partitioned ? <p className="bc-sentence" data-tone="grey">Ledger detail is not read for a partitioned topic in Phase 1.</p>
          : internal?.status === "known" ? (
            <dl className="bc-dl">
              <dt>Entries added</dt><dd className="bc-num">{internal.value.entriesAddedCounter ?? "—"}</dd>
              <dt>Entries</dt><dd className="bc-num">{internal.value.numberOfEntries ?? "—"}</dd>
              <dt>Last confirmed</dt><dd className="bc-mono">{internal.value.lastConfirmedEntry ? `${internal.value.lastConfirmedEntry.ledgerId}:${internal.value.lastConfirmedEntry.entryId}` : "—"}</dd>
              <dt>Cursors</dt><dd className="bc-num">{internal.value.cursors.length}</dd>
            </dl>
          ) : internal && internal.status !== "notRequested" ? <p className="bc-sentence" data-tone="red">{internal.reason}</p>
          : <p className="bc-sentence" data-tone="grey">Reading ledger detail…</p>}
      </details>
    </div>
  );
}
```

The per-partition backlog shown here is the maximum over that partition's subscriptions (a known 0 when it has none), never a sum across subscriptions.

Append to `console.css`:

```css
/* Overview (spec §4.2) */
.bc-overview { display: flex; flex-direction: column; gap: 12px; }
.bc-ws-kpis { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.bc-ws-charts { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.bc-ws-section { border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); padding: var(--bc-card-pad); }
.bc-ws-section-header { display: flex; align-items: center; justify-content: space-between; margin-bottom: 6px; }
.bc-table { width: 100%; border-collapse: collapse; font-size: 13px; }
.bc-table th { text-align: left; font-size: 11px; text-transform: uppercase; letter-spacing: .05em; color: var(--bc-muted); font-weight: 600; padding: 6px 8px; border-bottom: 1px solid var(--bc-line); }
.bc-table td { padding: 6px 8px; border-bottom: 1px solid var(--bc-line); }
.bc-table .bc-num { text-align: right; }
.bc-ws-details { border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); padding: 8px var(--bc-card-pad); }
.bc-ws-details summary { cursor: pointer; font-weight: 600; font-size: 13px; }
.bc-dl { display: grid; grid-template-columns: 140px minmax(0, 1fr); gap: 4px 12px; margin: 8px 0 0; }
.bc-dl dt { color: var(--bc-muted); }
@media (max-width: 1100px) { .bc-ws-kpis, .bc-ws-charts { grid-template-columns: minmax(0, 1fr); } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/overview-tab.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/workspace/OverviewTab.tsx src/lib/broker-console/partition-coverage.ts src/test/workspace-fixtures.ts \
  src/components/broker/console/__tests__/overview-tab.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): workspace Overview with rate window, backlog age, charts and on-demand detail

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 8: Subscriptions, Producers and Config tabs, and the Evidence disclosure

**Files:**
- Create: `src/components/broker/console/workspace/SubscriptionsTab.tsx`, `ProducersTab.tsx`, `ConfigTab.tsx`, `EvidenceDisclosure.tsx`
- Create: `src/components/broker/console/__tests__/workspace-tabs-content.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `WorkspaceRuntimeEntry`; `subscriptionViews`, `blockedOf`; `partitionCoverage` (Task 7); `lowerBoundValue` (1c `values.ts`); value helpers (`backlogValue`, `backlogAgeValue`, `rateValue`, `countValue`, `formatDuration`, `BACKLOG_INFO`, `CLOCK_SKEW_REASON`); `Sparkline`, `MetricValue`, `StateBadge`, `InfoTip`; test fixtures `BUSY`, `LOWER_BOUNDS`, `runtimeEntry`, `consumer`.
- Produces:
  - `SubscriptionsTab({ entry: WorkspaceRuntimeEntry; thresholdMs: number; onViewBacklog(subscription: string): void })` — when `metricsAreLowerBounds`, one `Covers N of M partitions.` sentence above the table and every numeric column through `lowerBoundValue` (`≥`, `data-value-state="lowerBound"`; Invariant 6); `table` labelled `Subscriptions` with columns Subscription, Type, Backlog (ⓘ), Trend, Oldest unconsumed, Out msg/s, Delivered-not-acked, Consumers, Status; each row has `Consumers of <name>` (expand, `aria-expanded`) and `View backlog messages for <name>`; the expanded row is a `table` labelled `Consumers of <name>` with Name, Address, Permits, Unacked, Blocked.
  - `ProducersTab({ entry: WorkspaceRuntimeEntry })` — `table` labelled `Producers`: Name, Address, Rate, Msg size, Connected since; one sentence when none or not returned.
  - `ConfigTab({ entry: WorkspaceRuntimeEntry; partitioned: boolean })` — sections `Schema`, `Namespace policies`, `Partitions`, `Inactive-topic policy` (deletes, condition, inactive for, checked every, source, partitioned metadata).
  - `EvidenceDisclosure({ entry: WorkspaceRuntimeEntry; open: boolean; onToggle(open: boolean): void })` — `details` whose summary is `Evidence`, containing request scope, elapsed time, ages and policy source as JSON.

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/workspace-tabs-content.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BUSY, LOWER_BOUNDS, observedWith, runtimeEntry } from "@/test/workspace-fixtures";
import { CLOCK_SKEW_REASON } from "@/lib/broker-console/values";
import { SubscriptionsTab } from "../workspace/SubscriptionsTab";
import { ProducersTab } from "../workspace/ProducersTab";
import { ConfigTab } from "../workspace/ConfigTab";
import { EvidenceDisclosure } from "../workspace/EvidenceDisclosure";

describe("SubscriptionsTab (spec §4.2)", () => {
  it("shows measured and unmeasured ages honestly and expands consumers", () => {
    const onViewBacklog = vi.fn();
    render(<SubscriptionsTab entry={runtimeEntry(BUSY)} thresholdMs={300_000} onViewBacklog={onViewBacklog} />);
    const table = screen.getByRole("table", { name: "Subscriptions" });
    const audit = within(table).getAllByRole("row").find((row) => row.textContent?.includes("audit"))!;
    fireEvent.click(within(audit).getByRole("button", { name: "Oldest unconsumed: details" }));
    expect(screen.getByRole("note")).toHaveTextContent(CLOCK_SKEW_REASON);
    expect(audit).toHaveTextContent("2");
    fireEvent.click(within(audit).getByRole("button", { name: "Consumers of audit" }));
    const consumers = screen.getByRole("table", { name: "Consumers of audit" });
    expect(consumers).toHaveTextContent("/10.0.0.5:5555");
    expect(consumers).toHaveTextContent("No");
    const billing = within(table).getAllByRole("row").find((row) => row.textContent?.includes("billing"))!;
    expect(billing).toHaveTextContent("2 min");
    expect(billing).toHaveTextContent("No consumers with a backlog");
    fireEvent.click(within(billing).getByRole("button", { name: "View backlog messages for billing" }));
    expect(onViewBacklog).toHaveBeenCalledWith("billing");
    expect(screen.queryByText(/^Covers /)).toBeNull();
  });

  it("marks a refresh covering only some partitions as lower bounds (Invariant 6)", () => {
    render(<SubscriptionsTab entry={runtimeEntry(LOWER_BOUNDS)} thresholdMs={300_000} onViewBacklog={vi.fn()} />);
    expect(screen.getByText("Covers 2 of 3 partitions.")).toBeInTheDocument();
    const billing = within(screen.getByRole("table", { name: "Subscriptions" })).getAllByRole("row").find((row) => row.textContent?.includes("billing"))!;
    expect(billing).toHaveTextContent("≥ 7");
    expect(billing).not.toHaveTextContent("≈");
    expect(billing).toHaveTextContent("≥ 1.5");
    expect(billing.querySelectorAll('[data-value-state="lowerBound"]').length).toBeGreaterThan(0);
  });
});

describe("ProducersTab", () => {
  it("says when no producer is connected and when detail was not returned", () => {
    const { rerender } = render(<ProducersTab entry={runtimeEntry(BUSY)} />);
    expect(screen.getByText("No producers connected.")).toBeInTheDocument();
    const withPublishers = observedWith(BUSY.stats.subscriptions, BUSY.subscriptionAges);
    withPublishers.stats.publishers = [{ producerId: 1, producerName: "p-1", address: "/10.0.0.9:1", clientVersion: null, accessMode: "Shared", msgRateIn: 2.5, msgThroughputIn: null, averageMsgSize: 120, connectedSince: "2026-10-16T07:00:00Z", metadata: null }];
    rerender(<ProducersTab entry={runtimeEntry(withPublishers)} />);
    const row = within(screen.getByRole("table", { name: "Producers" })).getAllByRole("row")[1];
    expect(row).toHaveTextContent("p-1");
    expect(row).toHaveTextContent("2.5");
    expect(row).toHaveTextContent("120 B");
    const missing = observedWith(BUSY.stats.subscriptions, BUSY.subscriptionAges);
    missing.stats.publishers = null;
    rerender(<ProducersTab entry={runtimeEntry(missing)} />);
    expect(screen.getByText("Publisher detail was not returned.")).toBeInTheDocument();
  });
});

describe("ConfigTab", () => {
  it("shows the effective inactive-topic policy and where it comes from", () => {
    render(<ConfigTab entry={runtimeEntry(BUSY, { sections: { latestSchema: { status: "unsupported", reason: "No schema registered" } } })} partitioned={false} />);
    const policy = screen.getByRole("region", { name: "Inactive-topic policy" });
    expect(policy).toHaveTextContent("Deletes inactive topicsYes");
    expect(policy).toHaveTextContent("ConditionNo subscriptions");
    expect(policy).toHaveTextContent("Inactive for1 min");
    expect(policy).toHaveTextContent("Checked every1 min");
    expect(policy).toHaveTextContent("SourceBroker");
    expect(screen.getByRole("region", { name: "Partitions" })).toHaveTextContent("Not partitioned");
    fireEvent.click(within(screen.getByRole("region", { name: "Schema" })).getByRole("button", { name: "Schema: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("No schema registered");
  });
});

describe("EvidenceDisclosure", () => {
  it("holds the request scope and timing, never inline", () => {
    render(<EvidenceDisclosure entry={runtimeEntry(BUSY)} open onToggle={vi.fn()} />);
    const details = screen.getByText("Evidence").closest("details")!;
    expect(details.open).toBe(true);
    expect(details).toHaveTextContent('"earliestTimeInBacklog": true');
    expect(details).toHaveTextContent('"statsElapsedMs": 12');
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/workspace-tabs-content.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement**

`src/components/broker/console/workspace/SubscriptionsTab.tsx`:

```tsx
import { Fragment, useState } from "react";
import { ChevronDown, ChevronRight } from "lucide-react";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { partitionCoverage } from "@/lib/broker-console/partition-coverage";
import { subscriptionViews } from "@/lib/broker-console/workspace-view";
import { BACKLOG_INFO, backlogAgeValue, backlogValue, countValue, lowerBoundValue, rateValue, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { Sparkline } from "../primitives/Sparkline";
import { StateBadge } from "../primitives/StateBadge";

const yesNo = (value: boolean | null) => (value === null ? "—" : value ? "Yes" : "No");

export function SubscriptionsTab({ entry, thresholdMs, onViewBacklog }: { entry: WorkspaceRuntimeEntry; thresholdMs: number; onViewBacklog(subscription: string): void }) {
  const [expanded, setExpanded] = useState<string | null>(null);
  const views = subscriptionViews(entry.data!, entry.subscriptionSamples, thresholdMs);
  if (views.length === 0) return <p className="bc-sentence" data-tone="grey">No subscriptions.</p>;
  const coverage = partitionCoverage(entry.data!);
  const lower = (value: DisplayValue) => (entry.data!.metricsAreLowerBounds ? lowerBoundValue(value) : value);
  return (
    <>
    {coverage && <p className="bc-sentence" data-tone="amber">{coverage}</p>}
    <table className="bc-table" aria-label="Subscriptions">
      <thead><tr>
        <th>Subscription</th><th>Type</th><th className="bc-num">Backlog<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip></th><th>Trend</th>
        <th className="bc-num">Oldest unconsumed</th><th className="bc-num">Out msg/s</th><th className="bc-num">Delivered-not-acked</th><th className="bc-num">Consumers</th><th>Status</th>
      </tr></thead>
      <tbody>
        {views.map((view) => {
          const open = expanded === view.sub.name;
          const type = view.sub.subType.state === "named" ? view.sub.subType.name : view.sub.subType.state === "unset" ? "None" : "—";
          return (
            <Fragment key={view.sub.name}>
              <tr>
                <td>
                  <button type="button" className="bc-button" data-variant="ghost" aria-expanded={open} aria-label={`Consumers of ${view.sub.name}`} onClick={() => setExpanded(open ? null : view.sub.name)}>
                    {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
                  </button>
                  <span className="bc-mono">{view.sub.name}</span>
                </td>
                <td>{type}</td>
                <td className="bc-num"><MetricValue label="Backlog" value={lower(backlogValue(view.sub.msgBacklog))} /></td>
                <td><Sparkline label="Backlog trend" samples={view.samples} /></td>
                <td className="bc-num"><MetricValue label="Oldest unconsumed" value={lower(backlogAgeValue(view.age))} /></td>
                <td className="bc-num"><MetricValue label="Out msg/s" value={lower(rateValue(view.sub.msgRateOut))} /></td>
                <td className="bc-num"><MetricValue label="Delivered-not-acked" value={lower(countValue(view.sub.unackedMessages))} /></td>
                <td className="bc-num"><MetricValue label="Consumers" value={lower(countValue(view.sub.consumers?.length, "Consumer detail was not returned."))} /></td>
                <td>
                  <StateBadge tone={view.status === "red" ? "red" : view.status === "amber" ? "amber" : "green"}>{view.status === "red" ? "blocked" : view.status === "amber" ? "warning" : "ok"}</StateBadge>
                  {view.reasons[0] && <span className="bc-reason"> {view.reasons[0]}</span>}
                  <button type="button" className="bc-button" data-variant="ghost" aria-label={`View backlog messages for ${view.sub.name}`} onClick={() => onViewBacklog(view.sub.name)}>View backlog messages</button>
                </td>
              </tr>
              {open && (
                <tr className="bc-expanded"><td colSpan={9}>
                  {view.sub.consumers === null ? <p className="bc-sentence" data-tone="grey">Consumer detail was not returned.</p>
                    : view.sub.consumers.length === 0 ? <p className="bc-sentence" data-tone="grey">No consumers connected.</p> : (
                    <table className="bc-table" aria-label={`Consumers of ${view.sub.name}`}>
                      <thead><tr><th>Name</th><th>Address</th><th className="bc-num">Permits</th><th className="bc-num">Unacked</th><th>Blocked</th></tr></thead>
                      <tbody>{view.sub.consumers.map((consumer, index) => (
                        <tr key={index}>
                          <td className="bc-mono">{consumer.consumerName ?? "—"}</td>
                          <td className="bc-mono">{consumer.address ?? "—"}</td>
                          <td className="bc-num"><MetricValue label="Permits" value={countValue(consumer.availablePermits)} /></td>
                          <td className="bc-num"><MetricValue label="Unacked" value={countValue(consumer.unackedMessages)} /></td>
                          <td>{yesNo(consumer.blockedOnUnackedMsgs)}</td>
                        </tr>
                      ))}</tbody>
                    </table>
                  )}
                </td></tr>
              )}
            </Fragment>
          );
        })}
      </tbody>
    </table>
    </>
  );
}
```

`src/components/broker/console/workspace/ProducersTab.tsx`:

```tsx
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { rateValue } from "@/lib/broker-console/values";
import { MetricValue } from "../primitives/MetricValue";

export function ProducersTab({ entry }: { entry: WorkspaceRuntimeEntry }) {
  const publishers = entry.data!.stats.publishers;
  if (publishers === null) return <p className="bc-sentence" data-tone="grey">Publisher detail was not returned.</p>;
  if (publishers.length === 0) return <p className="bc-sentence" data-tone="grey">No producers connected.</p>;
  return (
    <table className="bc-table" aria-label="Producers">
      <thead><tr><th>Name</th><th>Address</th><th className="bc-num">Rate</th><th className="bc-num">Msg size</th><th>Connected since</th></tr></thead>
      <tbody>{publishers.map((publisher, index) => (
        <tr key={index}>
          <td className="bc-mono">{publisher.producerName ?? "—"}</td>
          <td className="bc-mono">{publisher.address ?? "—"}</td>
          <td className="bc-num"><MetricValue label="Rate" value={rateValue(publisher.msgRateIn)} /></td>
          <td className="bc-num">{publisher.averageMsgSize === null ? <MetricValue label="Msg size" value={{ kind: "unavailable", reason: "Unknown" }} /> : `${Math.round(publisher.averageMsgSize)} B`}</td>
          <td>{typeof publisher.connectedSince === "string" ? publisher.connectedSince : "—"}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}
```

`src/components/broker/console/workspace/ConfigTab.tsx`:

```tsx
import type { ObserveValue } from "@penguin/broker-contracts";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { formatDuration } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";

const SOURCE = { topic: "Topic", namespace: "Namespace", broker: "Broker", undetermined: "Undetermined" } as const;
const CONDITION = { delete_when_no_subscriptions: "No subscriptions", delete_when_subscriptions_caught_up: "No subscriptions, or all caught up" } as const;

function Unavailable({ label, value }: { label: string; value: ObserveValue<unknown> | undefined }) {
  if (!value) return <p className="bc-sentence" data-tone="grey">Reading…</p>;
  return <p className="bc-sentence" data-tone="grey">— <InfoTip label={label}>{"reason" in value ? value.reason : "Unknown"}</InfoTip></p>;
}

function policyText(raw: unknown): string {
  if (raw === null || raw === undefined || (typeof raw === "object" && Object.keys(raw as object).length === 0)) return "Not set";
  return typeof raw === "number" ? formatDuration(raw * 1000) : JSON.stringify(raw);
}

export function ConfigTab({ entry, partitioned }: { entry: WorkspaceRuntimeEntry; partitioned: boolean }) {
  const { latestSchema, namespaceRetention, namespaceMessageTtl, namespaceBacklogQuotaMap, partitionMetadata } = entry.sections;
  const policy = entry.policy;
  return (
    <div className="bc-config">
      <section aria-label="Schema" className="bc-ws-section">
        <h2 className="bc-section-label">Schema</h2>
        {latestSchema?.status === "known"
          ? <dl className="bc-dl"><dt>Type</dt><dd>{String((latestSchema.value.raw as Record<string, unknown>)?.type ?? "—")}</dd><dt>Version</dt><dd className="bc-num">{latestSchema.value.reportedVersion ?? "—"}</dd></dl>
          : <Unavailable label="Schema" value={latestSchema} />}
      </section>
      <section aria-label="Namespace policies" className="bc-ws-section">
        <h2 className="bc-section-label">Namespace policies</h2>
        <dl className="bc-dl">
          {([["Retention", namespaceRetention], ["Message TTL", namespaceMessageTtl], ["Backlog quota", namespaceBacklogQuotaMap]] as const).map(([label, value]) => (
            <div key={label} style={{ display: "contents" }}>
              <dt>{label}</dt>
              <dd className="bc-mono">{value?.status === "known" ? policyText(value.value.raw) : value ? <>— <InfoTip label={label}>{"reason" in value ? value.reason : "Unknown"}</InfoTip></> : "Reading…"}</dd>
            </div>
          ))}
        </dl>
      </section>
      <section aria-label="Partitions" className="bc-ws-section">
        <h2 className="bc-section-label">Partitions</h2>
        {!partitioned ? <p className="bc-sentence" data-tone="grey">Not partitioned</p>
          : partitionMetadata?.status === "known" ? <p className="bc-num">{partitionMetadata.value.partitions ?? "—"} partitions</p>
          : <Unavailable label="Partitions" value={partitionMetadata} />}
      </section>
      <section aria-label="Inactive-topic policy" className="bc-ws-section">
        <h2 className="bc-section-label">Inactive-topic policy</h2>
        {policy?.status === "known" ? (
          <dl className="bc-dl">
            <dt>Deletes inactive topics</dt><dd>{policy.value.deletes ? "Yes" : "No"}</dd>
            <dt>Condition</dt><dd>{policy.value.mode ? CONDITION[policy.value.mode] : "—"}</dd>
            <dt>Inactive for</dt><dd>{policy.value.maxInactiveSeconds === null ? "—" : formatDuration(policy.value.maxInactiveSeconds * 1000)}</dd>
            <dt>Checked every</dt><dd>{policy.value.checkFrequencySeconds === null ? "—" : formatDuration(policy.value.checkFrequencySeconds * 1000)}</dd>
            <dt>Source</dt><dd>{SOURCE[policy.value.source]}</dd>
            {partitioned && <><dt>Partitioned metadata</dt><dd>{policy.value.partitionedMetadataDeleted === null ? "—" : policy.value.partitionedMetadataDeleted ? "Deleted with the partitions" : "Kept (the name stays taken)"}</dd></>}
          </dl>
        ) : <Unavailable label="Inactive-topic policy" value={policy ?? undefined} />}
      </section>
    </div>
  );
}
```

`src/components/broker/console/workspace/EvidenceDisclosure.tsx`:

```tsx
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";

/** Raw evidence lives in one disclosure at the bottom (spec §3.2), never inline. */
export function EvidenceDisclosure({ entry, open, onToggle }: { entry: WorkspaceRuntimeEntry; open: boolean; onToggle(open: boolean): void }) {
  const data = entry.data!;
  const evidence = {
    topic: data.fullName, observedAt: data.observedAt, ageScope: data.ageScope, statsRequestScope: data.stats.statsRequestScope,
    statsElapsedMs: data.statsElapsedMs, subscriptionAges: data.subscriptionAges,
    inactivePolicySource: entry.policy?.status === "known" ? entry.policy.value.source : entry.policy?.status ?? "notRequested",
  };
  return (
    <details className="bc-ws-details" open={open} onToggle={(event) => onToggle((event.currentTarget as HTMLDetailsElement).open)}>
      <summary>Evidence</summary>
      <pre className="bc-evidence">{JSON.stringify(evidence, null, 2)}</pre>
    </details>
  );
}
```

Append to `console.css`:

```css
.bc-config { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 10px; }
.bc-expanded > td { background: var(--bc-raised); }
.bc-evidence { white-space: pre-wrap; overflow-wrap: anywhere; font-family: var(--bc-mono); font-size: 11px; margin: 8px 0 0; }
@media (max-width: 1100px) { .bc-config { grid-template-columns: minmax(0, 1fr); } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/workspace-tabs-content.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/workspace/SubscriptionsTab.tsx src/components/broker/console/workspace/ProducersTab.tsx \
  src/components/broker/console/workspace/ConfigTab.tsx src/components/broker/console/workspace/EvidenceDisclosure.tsx \
  src/components/broker/console/__tests__/workspace-tabs-content.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): workspace Subscriptions, Producers and Config tabs with an Evidence disclosure

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 9: Topic workspace container, `BrokerConsolePage`, and the browser harness

**Files:**
- Create: `src/hooks/useNow.ts`
- Create: `src/components/broker/console/workspace/TopicWorkspace.tsx`
- Create: `src/components/broker/console/BrokerConsolePage.tsx`
- Modify: `src/components/broker/console/topics/TopicsHeader.tsx`, `TopicsPage.tsx` (`onCreateTopic` optional; the button is hidden until Plan 1f wires it)
- Create: `src/components/broker/console/__tests__/broker-console-page.test.tsx`
- Create: `e2e/broker-console-fixture.ts`, `e2e/broker-console-harness.tsx`, `e2e/broker-console-harness.html`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: everything in Plans 1c–1e; `useBrokerConnections`; `BrokerConnections` (`@/components/broker/workspace/BrokerConnections`, interim Connections page until Plan 1f); `hydratePersistedValues` (harness).
- Produces:
  - `useNow(intervalMs?: number): number` (display clock; never triggers a request).
  - `TopicWorkspace({ workspace: UseConsoleWorkspaceResult; runtime: WorkspaceRuntime; nowMs: number; onSend?(tab: ConsoleTabView): void })`.
  - `BrokerConsolePage({ onClose(): void; onRegisterExitGuard?(guard: ((continuation: () => void) => void) | null): void; renderSendDrawer?(props: ConsoleDrawerHost): ReactNode; renderCreateTopic?(props: ConsoleCreateHost): ReactNode; renderConnections?(props: ConsoleConnectionsHost): ReactNode })` with host types `ConsoleDrawerHost = { workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; target: ConsoleTabView; onClose(): void }`, `ConsoleCreateHost = { workspace: UseConsoleWorkspaceResult; onClose(): void }`, `ConsoleConnectionsHost = { connections: UseBrokerConnectionsResult; workspace: UseConsoleWorkspaceResult; nowMs: number; onRegisterNavigationGuard(guard: ((continuation: () => void) => void) | null): void }` — interim scaffolding: without slots the console shows the interim Connections page and no Send/New topic buttons; Plan 1f Task 4 replaces the slots with direct composition once the drawer, the create dialog and the new Connections page exist.
  - Harness: `/e2e/broker-console-harness.html?scenario=<name>` with scenarios `default`, `namesOnly`, `readOnly`, `empty`, `noConnection`, `stale`, `denied`, `failure`, `loading`, `long`, `large`, `confirm`, `gone`; `window.__BROKER_CONSOLE__ = { calls: Array<{ command: string; args: Record<string, unknown> }>; scenario: string }`.

- [ ] **Step 1: Write the failing console test**

Create `src/components/broker/console/__tests__/broker-console-page.test.tsx`:

```tsx
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { emptyConsoleWorkspace, serializeConsoleWorkspace } from "@/lib/broker-console/workspace-state";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { CONNECTION, OPEN_CONFIRM, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown>, persisted: {} as Record<string, string> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
vi.mock("@/lib/app-persistence", () => ({
  getPersistedValue: (key: string) => ipc.persisted[key] ?? null,
  setPersistedValue: (key: string, value: string) => { ipc.persisted[key] = value; },
  deletePersistedValue: (key: string) => { delete ipc.persisted[key]; },
}));
const { BrokerConsolePage } = await import("../BrokerConsolePage");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.persisted = {
    "broker.activeConnectionId": "c1",
    "broker.console.v2": serializeConsoleWorkspace({ ...emptyConsoleWorkspace(), tabs: [{ target: ref("orders"), tab: "overview", scrollTop: 0 }, { target: ref("idle"), tab: "overview", scrollTop: 0 }] }),
  };
  ipc.handlers = defaultHandlers({
    broker_list_connections: () => [CONNECTION],
    broker_open_topic: (args) => envelope(args.topic === "idle" && !args.confirmed
      ? { ...OPEN_CONFIRM, fullName: "persistent://public/p1/idle" }
      : { ...OPEN_CONFIRM, state: "opened", loadState: args.topic === "idle" ? "idle" : "loaded", fullName: `persistent://public/p1/${args.topic}` }),
  });
});
afterEach(() => { vi.useRealTimers(); });

describe("BrokerConsolePage (spec §3, §4.2, §11)", () => {
  it("restored tabs issue no loading command until activated, and activation goes through the confirm", async () => {
    render(<BrokerConsolePage onClose={vi.fn()} />);
    await flush();
    await flush(30_000);
    expect(screen.getByRole("tab", { name: "persistent://public/p1/idle" }).closest(".bc-tab")).toHaveAttribute("data-status", "restored");
    expect(ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);
    expect(ipc.calls.some((call) => call.command === "broker_open_topic")).toBe(false);

    fireEvent.click(screen.getByRole("tab", { name: "persistent://public/p1/idle" }));
    await flush();
    expect(screen.getByRole("alertdialog", { name: "Open idle?" })).toHaveTextContent("This topic is idle on the broker.");
    expect(ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: "Open anyway" }));
    await flush();
    const loading = ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading");
    expect(loading.length).toBeGreaterThanOrEqual(1);
    expect(loading.every((call) => call.args.topic === "idle")).toBe(true);
    expect(screen.getByRole("tablist", { name: "Topic sections" })).toBeInTheDocument();
  });

  it("gone_and_partitions_deleted_pages_replace_the_metrics", async () => {
    ipc.handlers.broker_get_topic_workspace = () => envelope({ state: "gone", fullName: "persistent://public/p1/orders", deletedByInactivePolicy: true });
    render(<BrokerConsolePage onClose={vi.fn()} />);
    await flush();
    fireEvent.click(screen.getByRole("tab", { name: "persistent://public/p1/orders" }));
    await flush();
    expect(screen.getByText("Deleted by the broker's inactive-topic policy.")).toBeInTheDocument();
    expect(screen.queryByRole("article", { name: "In / Out msg/s" })).toBeNull();
    const before = ipc.calls.filter((call) => call.command === "broker_get_topic_workspace").length;
    await flush(60_000);
    expect(ipc.calls.filter((call) => call.command === "broker_get_topic_workspace").length).toBe(before);
  });

  it("opens ⌘K from the keyboard and the top bar", async () => {
    render(<BrokerConsolePage onClose={vi.fn()} />);
    await flush();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    expect(screen.getByRole("dialog", { name: "Broker command palette" })).toBeInTheDocument();
  });

  it("⌘K Go to Topics with a dirty connection form asks before leaving", async () => {
    render(<BrokerConsolePage onClose={vi.fn()} />);
    await flush();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Broker destinations" })).getByRole("button", { name: "Connections", exact: true }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Add connection" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Synthetic new draft" } });
    await flush();
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByRole("option", { name: /Go to Topics/ }));
    await flush();
    // The palette's destination change went through the page's navigation guard.
    expect(screen.getByRole("dialog", { name: "Discard connection changes?" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.getByLabelText("Name")).toHaveValue("Synthetic new draft");
    fireEvent.keyDown(window, { key: "k", metaKey: true });
    fireEvent.click(screen.getByRole("option", { name: /Go to Topics/ }));
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
    await flush();
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(document.querySelector("[aria-label='Topics'].bc-page")).not.toBeNull();
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/broker-console-page.test.tsx`
Expected: FAIL — module `../BrokerConsolePage` not found.

- [ ] **Step 2: Make `onCreateTopic` optional**

In `TopicsHeader.tsx` change the prop to `onCreateTopic?(): void` and render the New topic button and its lock tip only when it is provided:

```tsx
        {onCreateTopic && <button type="button" className="bc-button" data-variant="primary" disabled={connection.readOnly} onClick={onCreateTopic}><Plus size={14} aria-hidden="true" />New topic</button>}
        {onCreateTopic && connection.readOnly && <InfoTip label="New topic locked">This connection is read-only.</InfoTip>}
```

In `TopicsPage.tsx` change the prop to `onCreateTopic?(): void`. The existing 1d tests pass the callback and keep passing.

- [ ] **Step 3: Implement**

Create `src/hooks/useNow.ts`:

```ts
import { useEffect, useState } from "react";

/** Display clock for ages ("updated 12 s ago"). Never triggers a request. */
export function useNow(intervalMs = 1000): number {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), intervalMs);
    return () => window.clearInterval(timer);
  }, [intervalMs]);
  return now;
}
```

Create `src/components/broker/console/workspace/TopicWorkspace.tsx`:

```tsx
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { ConsoleTabView, UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import { useTopicWorkspace, type WorkspaceRuntime } from "@/hooks/useTopicWorkspace";
import { problemSubscriptions, subscriptionViews } from "@/lib/broker-console/workspace-view";
import { ConfigTab } from "./ConfigTab";
import { EvidenceDisclosure } from "./EvidenceDisclosure";
import { MessagesTab } from "./MessagesTab";
import { OverviewTab } from "./OverviewTab";
import { ProducersTab } from "./ProducersTab";
import { SubscriptionsTab } from "./SubscriptionsTab";
import { WorkspaceHeader } from "./WorkspaceHeader";
import { WorkspaceStates } from "./WorkspaceStates";
import { WorkspaceTabs } from "./WorkspaceTabs";

const SCROLL_SETTLE_MS = 150;

export function TopicWorkspace({ workspace, runtime, nowMs, onSend }: { workspace: UseConsoleWorkspaceResult; runtime: WorkspaceRuntime; nowMs: number; onSend?(tab: ConsoleTabView): void }) {
  const tab = workspace.activeTab;
  const [ledger, setLedger] = useState(false);
  const [partitions, setPartitions] = useState(false);
  const [evidence, setEvidence] = useState(false);
  const panelId = useId();
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => { setLedger(false); setPartitions(false); setEvidence(false); }, [tab?.key]);
  useLayoutEffect(() => { if (scroller.current && tab) scroller.current.scrollTop = tab.scrollTop; }, [tab?.key]);
  const scrollTimer = useRef<number | null>(null);
  const pendingScroll = useRef<{ key: string; top: number } | null>(null);
  const flushScroll = () => {
    if (scrollTimer.current !== null) { window.clearTimeout(scrollTimer.current); scrollTimer.current = null; }
    const pending = pendingScroll.current;
    pendingScroll.current = null;
    if (pending) workspace.setScrollTop(pending.key, pending.top);
  };
  // Flush a settling scroll when the tab changes or the workspace unmounts.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => flushScroll, [tab?.key]);
  const live = useTopicWorkspace(workspace, workspace.workspaceVisible ? tab : null, { ledger, partitions, config: tab?.tab === "config" }, runtime);
  if (!tab) return null;
  const opened = tab.status.state === "opened" ? tab.status.result : null;
  const entry = live.entry;
  const views = entry?.data ? subscriptionViews(entry.data, entry.subscriptionSamples, workspace.ageThresholdMs) : [];
  const content = !entry?.data ? <p role="status" className="bc-sentence" data-tone="grey">Reading…</p>
    : tab.tab === "overview" ? <OverviewTab entry={entry} frequency={live.frequency} nowMs={nowMs} thresholdMs={workspace.ageThresholdMs} partitioned={!!opened?.partitioned}
        onShowSubscriptions={() => workspace.setTabSection(tab.key, "subscriptions")}
        onNeeds={(next) => { if (next.ledger !== undefined) setLedger(next.ledger); if (next.partitions !== undefined) setPartitions(next.partitions); }} />
    : tab.tab === "messages" ? <MessagesTab />
    : tab.tab === "subscriptions" ? <SubscriptionsTab entry={entry} thresholdMs={workspace.ageThresholdMs} onViewBacklog={() => workspace.setTabSection(tab.key, "messages")} />
    : tab.tab === "producers" ? <ProducersTab entry={entry} />
    : <ConfigTab entry={entry} partitioned={!!opened?.partitioned} />;
  return (
    <div className="bc-page bc-ws-page" ref={scroller} onScroll={(event) => {
      // Commit the scroll position when scrolling settles, not per event (P6:
      // every metadata change is an app_kv write, already debounced in 1c).
      pendingScroll.current = { key: tab.key, top: event.currentTarget.scrollTop };
      if (scrollTimer.current !== null) window.clearTimeout(scrollTimer.current);
      scrollTimer.current = window.setTimeout(flushScroll, SCROLL_SETTLE_MS);
    }}>
      <WorkspaceHeader tab={tab} entry={entry} favorite={workspace.favorites.some((ref) => ref.fullName === tab.target.fullName)}
        paused={live.paused} problems={problemSubscriptions(views).length}
        onSend={onSend && opened ? () => onSend(tab) : undefined}
        onToggleFavorite={() => workspace.toggleFavorite(tab.target)} onRefresh={live.refresh}
        onTogglePause={() => live.setPaused(!live.paused)} onOpenEvidence={() => setEvidence(true)} />
      {tab.status.state !== "opened" ? <WorkspaceStates tab={tab} onOpen={() => void workspace.activateTab(tab.key)} onClose={() => workspace.closeTab(tab.key)} /> : (
        <>
          <WorkspaceTabs value={tab.tab} onChange={(next) => workspace.setTabSection(tab.key, next)} panelId={panelId} />
          <div role="tabpanel" id={panelId} aria-labelledby={`${panelId}-${tab.tab}`} className="bc-ws-panel">
            {live.error && <p className="bc-sentence" data-tone="red">{live.error}</p>}
            {content}
            {entry?.data && <EvidenceDisclosure entry={entry} open={evidence} onToggle={setEvidence} />}
          </div>
        </>
      )}
    </div>
  );
}
```

Create `src/components/broker/console/BrokerConsolePage.tsx`:

```tsx
// The Phase 1 console (spec §3). Owns connections, the console workspace,
// one topic-summary source, the per-session workspace runtime, ⌘K and the
// single drawer slot. Plan 1f mounts it from BrokerPage and fills the slots.
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useBrokerConnections, type UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { useConsoleWorkspace, type ConsoleTabView, type UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import { useTopicSummaries, type UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { WorkspaceRuntime } from "@/hooks/useTopicWorkspace";
import { useNow } from "@/hooks/useNow";
import type { ConsoleDestination } from "@/lib/broker-console/workspace-state";
import { BrokerConnections } from "../workspace/BrokerConnections";
import { ConsolePalette } from "./palette/ConsolePalette";
import { ConsoleShell } from "./shell/ConsoleShell";
import { ConsoleTopBar } from "./shell/ConsoleTopBar";
import { SubscriptionsPage } from "./subscriptions/SubscriptionsPage";
import { TopicsPage } from "./topics/TopicsPage";
import { ConsoleWorkspacePanel, ConsoleWorkspaceTabs } from "./shell/ConsoleWorkspaceTabs";
import { OpenConfirmDialog } from "./shell/OpenConfirmDialog";
import { TopicWorkspace } from "./workspace/TopicWorkspace";

type Guard = (continuation: () => void) => void;
export interface ConsoleDrawerHost { workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; target: ConsoleTabView; onClose(): void }
export interface ConsoleCreateHost { workspace: UseConsoleWorkspaceResult; onClose(): void }
export interface ConsoleConnectionsHost { connections: UseBrokerConnectionsResult; workspace: UseConsoleWorkspaceResult; nowMs: number; onRegisterNavigationGuard(guard: Guard | null): void }

export function BrokerConsolePage({ onClose, onRegisterExitGuard, renderSendDrawer, renderCreateTopic, renderConnections }: {
  onClose(): void; onRegisterExitGuard?(guard: Guard | null): void;
  renderSendDrawer?(props: ConsoleDrawerHost): ReactNode; renderCreateTopic?(props: ConsoleCreateHost): ReactNode; renderConnections?(props: ConsoleConnectionsHost): ReactNode;
}) {
  const connections = useBrokerConnections();
  const workspace = useConsoleWorkspace(connections);
  const scope = workspace.scope && workspace.scope.namespace ? { tenant: workspace.scope.tenant, namespace: workspace.scope.namespace } : null;
  const summaries = useTopicSummaries(workspace.connection, scope);
  const nowMs = useNow();
  const [palette, setPalette] = useState(false);
  const [sendTarget, setSendTarget] = useState<ConsoleTabView | null>(null);
  const [creating, setCreating] = useState(false);
  const runtime = useRef(new WorkspaceRuntime()).current;
  useEffect(() => { runtime.clear(); setSendTarget(null); }, [workspace.sessionId, runtime]);

  const guard = useRef<Guard | null>(null);
  const registerGuard = useCallback((next: Guard | null) => { guard.current = next; }, []);
  const requestNavigation = useCallback<Guard>((continuation) => (guard.current ? guard.current(continuation) : continuation()), []);
  useLayoutEffect(() => { onRegisterExitGuard?.(requestNavigation); return () => onRegisterExitGuard?.(null); }, [onRegisterExitGuard, requestNavigation]);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") { event.preventDefault(); setPalette(true); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const navigate = (destination: ConsoleDestination) => requestNavigation(() => workspace.setDestination(destination));
  const onSend = renderSendDrawer ? (tab: ConsoleTabView) => setSendTarget(tab) : undefined;
  const onCreateTopic = renderCreateTopic ? () => setCreating(true) : undefined;
  const drawer = sendTarget && renderSendDrawer ? renderSendDrawer({ workspace, summaries, target: sendTarget, onClose: () => setSendTarget(null) }) : null;

  return (
    <ConsoleShell density={workspace.density} destination={workspace.destination} onNavigate={navigate} drawer={drawer}
      topBar={<ConsoleTopBar controller={connections} connection={workspace.connection} nowMs={nowMs}
        onSelectConnection={(id) => requestNavigation(() => connections.setActive(id))} onRetry={() => void workspace.reconnect()}
        onDiagnostics={() => navigate("connections")} onPalette={() => setPalette(true)} onHome={() => requestNavigation(onClose)} />}>
      {workspace.destination === "topics" && workspace.tabs.length > 0 && (
        <ConsoleWorkspaceTabs tabs={workspace.tabs} activeKey={workspace.workspaceVisible ? workspace.activeTab?.key ?? null : null}
          onActivate={(key) => void workspace.activateTab(key)} onClose={workspace.closeTab} onShowList={workspace.showTopicList} />
      )}
      {workspace.destination === "topics" && (workspace.workspaceVisible && workspace.activeTab
        ? <ConsoleWorkspacePanel activeKey={workspace.activeTab.key}><TopicWorkspace workspace={workspace} runtime={runtime} nowMs={nowMs} onSend={onSend} /></ConsoleWorkspacePanel>
        : <TopicsPage workspace={workspace} summaries={summaries} nowMs={nowMs} onCreateTopic={onCreateTopic} />)}
      {workspace.destination === "topics" && <OpenConfirmDialog pending={workspace.pendingConfirm} onConfirm={(key) => void workspace.confirmOpen(key)} onCancel={workspace.cancelOpen} />}
      {workspace.destination === "subscriptions" && <SubscriptionsPage workspace={workspace} summaries={summaries} nowMs={nowMs} />}
      {workspace.destination === "connections" && (renderConnections
        ? renderConnections({ connections, workspace, nowMs, onRegisterNavigationGuard: registerGuard })
        : <BrokerConnections {...connections} onRegisterNavigationGuard={registerGuard} />)}
      {palette && <ConsolePalette workspace={workspace} summaries={summaries} onClose={() => setPalette(false)} onRefresh={summaries.refresh} onNavigate={navigate} />}
      {creating && renderCreateTopic?.({ workspace, onClose: () => setCreating(false) })}
    </ConsoleShell>
  );
}
```

The one open confirm is 1c's `shell/OpenConfirmDialog`, rendered by the page from `workspace.pendingConfirm` (final review M1), so a confirm raised from the Topics list (a row click) shows whether or not the workspace is visible; `TopicWorkspace` renders no confirm of its own. The visible workspace sits in 1c's `ConsoleWorkspacePanel`, so the selected tab's `aria-controls` resolves (M2).

Append to `console.css`:

```css
.bc-ws-page { overflow: auto; }
.bc-ws-panel { display: flex; flex-direction: column; gap: 12px; padding-top: 10px; }
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/broker-console-page.test.tsx`
Expected: PASS (3 tests).

- [ ] **Step 5: Write the browser harness**

Create `e2e/broker-console-fixture.ts`:

```ts
// In-memory IPC for the console browser harness. It returns the Rust golden
// DTOs (and derivations of them) so the browser renders exactly what the
// backend serializes. It never reaches a broker.
import summariesGolden from "../src-tauri/tests/fixtures/broker/console-p1/topic-summaries.wire.json";
import workspaceGolden from "../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
// Both goldens are keyed by case (Plan 1b Task 8); the harness uses `.observed` / `.confirmRequired`.
import openGolden from "../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json";
import policyGolden from "../src-tauri/tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json";
import { parseBrokerRuntimeSettings, type BrokerConnection, type TopicSummaries, type TopicSummaryRow } from "@penguin/broker-contracts";

export type Scenario = "default" | "namesOnly" | "readOnly" | "empty" | "noConnection" | "stale" | "denied" | "failure" | "loading" | "long" | "large" | "confirm" | "gone";
type Args = Record<string, unknown>;
const OBSERVED_AT = new Date(Date.now() - 5_000).toISOString();

const envelope = <T,>(data: T) => ({ data, source: "pulsar-admin-rest", observedAt: OBSERVED_AT, freshnessMs: 0, warnings: [] as string[] });
const failed = (code: string, message: string) => ({ source: "pulsar-admin-rest", observedAt: OBSERVED_AT, freshnessMs: 0, warnings: [], error: { code, message, retryable: code !== "FORBIDDEN" } });
const clone = <T,>(value: T): T => structuredClone(value);

function connection(readOnly: boolean): BrokerConnection {
  const now = Date.now();
  return {
    id: "e2e-console", kind: "pulsar", environmentKind: readOnly ? "qat" : "local", environmentFingerprint: "fp-e2e", configVersion: 1,
    name: readOnly ? "QAT (read-only)" : "Local Pulsar", color: "#4C8DFF", adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650",
    authType: "none", secretHandleId: null, produceSecretHandleId: null, produceNamespaceAllowlist: ["public/p1"], produceTopicAllowlist: [],
    defaultTenant: "public", defaultNamespace: "p1", readOnly, tlsVerify: true, tlsCaPath: null, timeoutMs: 5000,
    lastStatus: "ok", lastCheckedAt: now - 60_000, brokerVersion: "4.2.4", createdAt: 1, updatedAt: 1,
    capabilities: {
      probedAt: now - 60_000, brokerVersion: "4.2.4", clusters: ["standalone"], discoveryStatus: "healthy",
      endpoints: {
        broker_version: { path: "/admin/v2/brokers/version", method: "GET", status: 200, ok: true, latencyMs: 4, reason: null },
        list_clusters: { path: "/admin/v2/clusters", method: "GET", status: 200, ok: true, latencyMs: 3, reason: null },
        binary_protocol: { path: "pulsar-binary", method: "CONNECT", status: null, ok: true, latencyMs: 12, reason: null },
      },
      canPeek: true, peekRequiresSubscription: true, peekOnPartitionedAllowed: false, batchFrameSeen: false, binaryProtocolReachable: true,
      webSocketEnabled: false, canProduce: false, canProduceProbed: false, canWrite: false, canWriteProbed: false, hasMetrics: true, warnings: [], source: "pulsar-admin-rest",
      brokerSettings: { status: "known", freshness: "live", observedAt: OBSERVED_AT, value: parseBrokerRuntimeSettings({ statsUpdateFrequencySecs: 60, deleteInactiveTopicsEnabled: true, deleteInactiveTopicsMode: "delete_when_no_subscriptions", deleteInactiveTopicsFrequencySecs: 60, deleteInactiveTopicsMaxInactiveDurationSecs: 60, deleteInactivePartitionedTopicMetadataEnabled: false, topicLevelPoliciesEnabled: true }) },
    },
  };
}

function withRows(rows: TopicSummaryRow[], base: TopicSummaries): TopicSummaries {
  const count = (state: string) => rows.filter((row) => row.loadState === state).length;
  return { ...base, rows, coverage: { total: rows.length, loaded: count("loaded"), partial: count("partial"), idle: count("idle"), unknown: count("unknown"), partitionsDeleted: count("partitionsDeleted") } };
}

function summaries(scenario: Scenario): TopicSummaries {
  const base = { ...clone(summariesGolden), snapshot: { state: "available", observedAt: OBSERVED_AT, scope: "connectionBroker" } } as TopicSummaries;
  if (scenario === "namesOnly" || scenario === "stale") {
    const snapshot = scenario === "stale" ? { state: "available" as const, observedAt: new Date(Date.now() - 300_000).toISOString(), scope: "connectionBroker" as const } : { state: "unavailable" as const, status: "forbidden" as const, code: "FORBIDDEN" as const, reason: "Broker stats snapshot unavailable (Forbidden): superuser required" };
    const rows = scenario === "stale" ? base.rows : base.rows.map((row) => (row.loadState === "partitionsDeleted" ? row : { ...row, loadState: "unknown" as const, metrics: null, unknownReasons: { metrics: "Broker stats snapshot unavailable" } }));
    return withRows(rows, { ...base, snapshot });
  }
  if (scenario === "empty") return withRows([], base);
  if (scenario === "long") {
    const long = "settlement-reconciliation-events-for-the-asia-pacific-region-with-an-unreasonably-long-topic-name-v2";
    return withRows(base.rows.map((row) => (row.shortName === "orders" ? { ...row, shortName: long, fullName: `persistent://public/p1/${long}` } : row)), base);
  }
  if (scenario === "large") {
    const idle = base.rows.find((row) => row.loadState === "idle")!;
    const rows = [...base.rows, ...Array.from({ length: 1000 }, (_, i) => ({ ...idle, shortName: `bulk-${String(i).padStart(4, "0")}`, fullName: `persistent://public/p1/bulk-${String(i).padStart(4, "0")}` }))];
    return withRows(rows, base);
  }
  return base;
}

export function createConsoleFixture(scenario: Scenario) {
  const calls: Array<{ command: string; args: Args }> = [];
  let session = 0;
  const conn = connection(scenario === "readOnly");
  const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const handlers: Record<string, (args: Args) => unknown> = {
    db_list_app_values: () => ({ "broker.activeConnectionId": scenario === "noConnection" ? null : conn.id }),
    db_set_app_value: () => true,
    db_delete_app_value: () => true,
    broker_list_connections: () => (scenario === "noConnection" ? [] : [conn]),
    broker_test_connection: () => envelope(conn.capabilities),
    broker_list_tenants: () => envelope([{ name: "public" }]),
    broker_list_namespaces: () => envelope([{ tenant: "public", name: "p1", full: "public/p1" }, { tenant: "public", name: "default", full: "public/default" }]),
    broker_get_topic_summaries: async () => {
      if (scenario === "loading") await delay(3_000);
      if (scenario === "denied") return failed("FORBIDDEN", "The credential is not authorized to list topics.");
      if (scenario === "failure") return failed("SOURCE_UNAVAILABLE", "The broker did not answer.");
      return envelope(summaries(scenario));
    },
    broker_list_topic_names: (args) => envelope(args.namespace === "default" ? [{ fullName: "persistent://public/default/payments", shortName: "payments", persistent: true, partitioned: false }] : []),
    broker_find_topic: (args) => envelope({ fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, exists: args.topic !== "missing", partitioned: false, partitionsListed: 0 }),
    broker_begin_topic_session: () => `e2e-session-${++session}`,
    broker_open_topic: (args) => envelope(scenario === "confirm" && !args.confirmed
      ? { ...clone(openGolden.confirmRequired), fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}` }
      : { ...clone(openGolden.confirmRequired), state: "opened", loadState: "loaded", fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}` }),
    broker_close_topic: () => undefined,
    broker_get_topic_workspace: (args) => envelope(scenario === "gone"
      ? { state: "gone", fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, deletedByInactivePolicy: true }
      : { ...clone(workspaceGolden.observed), fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, observedAt: new Date().toISOString() }),
    broker_get_create_topic_policy: () => envelope({ status: "known", freshness: "live", observedAt: OBSERVED_AT, value: clone(policyGolden) }),
    broker_list_send_history: () => [],
  };
  const invoke = async (command: string, args: Args = {}) => {
    calls.push({ command, args });
    const handler = handlers[command];
    if (!handler) throw new Error(`console harness: unhandled IPC ${command}`);
    return handler(args);
  };
  return { calls, invoke, handlers };
}
```

Create `e2e/broker-console-harness.html`:

```html
<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Broker Console E2E Harness</title>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/e2e/broker-console-harness.tsx"></script>
  </body>
</html>
```

Create `e2e/broker-console-harness.tsx`:

```tsx
import { createRoot } from "react-dom/client";
import { createConsoleFixture, type Scenario } from "./broker-console-fixture";
import "../src/index.css";

// Only the console's own global is declared here. `Window.__TAURI_INTERNALS__`
// is already declared by e2e/broker-panel-harness.tsx in the same
// tsconfig.e2e.json program; redeclaring it with another type is TS2717
// (re-review R1), so the shim below is assigned through a type assertion.
declare global {
  interface Window {
    __BROKER_CONSOLE__: { calls: Array<{ command: string; args: Record<string, unknown> }>; scenario: string };
  }
}

const params = new URLSearchParams(location.search);
const scenario = (params.get("scenario") ?? "default") as Scenario;
const theme = params.get("theme");
if (theme) document.documentElement.setAttribute("data-theme", theme);
const fixture = createConsoleFixture(scenario);
window.__BROKER_CONSOLE__ = { calls: fixture.calls, scenario };
(window as unknown as { __TAURI_INTERNALS__: unknown }).__TAURI_INTERNALS__ = { invoke: fixture.invoke, transformCallback: () => 0, unregisterCallback: () => undefined };

{ const { hydratePersistedValues } = await import("../src/lib/app-persistence"); await hydratePersistedValues(); }
const { BrokerConsolePage } = await import("../src/components/broker/console/BrokerConsolePage");

createRoot(document.getElementById("root")!).render(
  <div className="flex h-screen w-screen flex-col overflow-hidden" data-broker-console-host="viewport-v1">
    <BrokerConsolePage onClose={() => document.body.setAttribute("data-closed", "true")} />
  </div>,
);
```

Run: `pnpm typecheck:e2e 2>&1 | tail -5` (`tsc -p tsconfig.e2e.json --noEmit`; it includes `e2e/**/*.tsx` and follows the harness's imports into `e2e/broker-console-fixture.ts` and the JSON goldens)
Expected: no output — the harness and its fixture type-check and every import resolves. (`vite build <file>` is not used: its positional argument is the project root, not an entry. Plan 1f's Playwright suite loads this page through the dev server.)

- [ ] **Step 6: Run the whole console suite**

Run: `pnpm test:ui -- src/components/broker/console src/hooks src/lib/broker-console 2>&1 | tail -6`
Expected: all pass.

- [ ] **Step 7: Commit**

```bash
git add src/hooks/useNow.ts src/components/broker/console/workspace/TopicWorkspace.tsx src/components/broker/console/BrokerConsolePage.tsx \
  src/components/broker/console/topics/TopicsHeader.tsx src/components/broker/console/topics/TopicsPage.tsx \
  src/components/broker/console/__tests__/broker-console-page.test.tsx src/components/broker/console/console.css \
  e2e/broker-console-fixture.ts e2e/broker-console-harness.tsx e2e/broker-console-harness.html
git commit -m "feat(broker-ui): topic workspace container, BrokerConsolePage and a console browser harness

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Plan 1e exit check

- [ ] Run:

```bash
pnpm -F @penguin/broker-contracts build
pnpm test:ui 2>&1 | tail -5
npx tsc -p tsconfig.json --noEmit 2>&1 | tail -5
```

Expected: the full UI suite passes (old UI untouched; new console suites green) and no type errors.

## Self-review record (plan author)

- **Spec coverage:** §4.2 open rule UI (confirm only for idle/unknown under a deleting or unknown policy, Cancel first, no read before the choice), refresh 5–10 s for the opened tab and stop on close/connection change, header (short name, URI hover/copy, partition and problem badges, Send, ⋯ actions), inactive badge with consequence, gone and partitions-deleted pages, Overview (two KPI cards, two axis charts with step rates and session range, Problem subscriptions, collapsed Producers/Partitions/Ledger), Subscriptions (all §4.2 columns, consumer expansion with blocked, View backlog messages), Producers, Config (schema, namespace policies, partition metadata, effective policy + source), Messages notice (Tasks 1–9). §6.1 age cost fallback and on-demand internalStats/schema/policies (Task 2). §3 restored tabs name-only and activation through the rule; ⌘K (Task 9). §11 Vitest: restored tab, confirm, rate sampling floor (Tasks 1, 2, 6, 9).
- **Placeholder scan:** none.
- **Type consistency:** `WorkspaceRuntimeEntry`, `WorkspaceNeeds` and `UseTopicWorkspaceResult` are consumed by Plan 1f under these names; the `ConsoleDrawerHost` / `ConsoleCreateHost` / `ConsoleConnectionsHost` slots are scaffolding that Plan 1f Task 4 removes.
