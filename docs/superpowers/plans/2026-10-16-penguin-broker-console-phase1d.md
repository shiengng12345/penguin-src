# Penguin Broker Console Phase 1d — Topics Home, Subscriptions Page and ⌘K Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the console's home and cross-topic views from the non-loading summary command only: the Topics page (tenant/namespace selectors, five KPI cards, filter bar, virtualised 36px table with idle/unknown/partitions-deleted rows, sparklines and coverage captions), the Subscriptions ranking page with the §4.5 status rules, and the ⌘K palette across namespaces with URI verification from the topic lists.

**Architecture:** One `useTopicSummaries` hook per console polls `broker_get_topic_summaries` every 15–30 s with jitter (paused while hidden/offline, stopped after 401/403, backed off on 429), keeps per-session backlog samples for trends, and records when the broker's rate last changed. Pure modules (`topics-view.ts`, `subscription-ranking.ts`) turn summaries into rows, KPIs, problems, captions and sort order; components only render. Every interaction that leads into a topic goes through `useConsoleWorkspace.openTopic` (the §4.2 rule); nothing on these pages can issue a loading command, which recording-IPC tests assert.

**Tech Stack:** React 19, TypeScript, `@tanstack/react-virtual`, Vitest + Testing Library (fake timers for cadence), lucide-react.

**Spec:** `docs/superpowers/specs/2026-10-16-penguin-broker-console-redesign-design.md` (§3 ⌘K, §4.1, §4.5, §6.1 cadence/coverage, §9 Invariant 9, §11) and `docs/broker/console-redesign-phase0-report.md`. Depends on Plans 1a–1c.

## Phase 1 plan set

Phase 1 is too large for one plan. It is split into six plans; each one ends with working, tested software and is executed in order.

| Plan | File | Delivers |
|---|---|---|
| 1a | `2026-10-16-penguin-broker-console-phase1a.md` | Non-loading backend reads, Admin pool, settings, policy model, snapshot, summaries, existence/name commands, contracts |
| 1b | `2026-10-16-penguin-broker-console-phase1b.md` | Age-scoped stats, single write verb, session gate (Invariant 9 in Rust), open rule, workspace query, create topic, live Pulsar tests |
| 1c | `2026-10-16-penguin-broker-console-phase1c.md` | Console client, pure presentation libs, visual tokens, primitives, top bar status, workspace state v2 + session hook, shell, browser harness |
| 1d | `2026-10-16-penguin-broker-console-phase1d.md` (this file) | Topics home (KPI row, virtualised table, filters), Subscriptions ranking page, ⌘K |
| 1e | `2026-10-16-penguin-broker-console-phase1e.md` | Topic workspace: open confirm, Overview/Messages shell/Subscriptions/Producers/Config, charts, gone states |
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

1. **A namespace with thousands of topics, most idle:** sorting by Backlog or turning on "Problems only" must keep idle and unknown rows out of the metric order (they go last, by name) and say so ("within loaded X/Y"), and the virtualised table must render without mounting every row. Pinned by `metric_sorts_and_problem_filters_stay_within_loaded_rows` (Task 2) and `the_table_virtualises_a_large_namespace` (Task 5).
2. **The broker's rate is a 60 s average that changes in steps:** the In/Out cards must show the averaging window and how long ago the rate last *changed*, not how long ago the page refreshed, and a short-lived producer (one send) must not be shown as a non-zero rate it never had. Pinned by `rate_change_age_tracks_the_last_change_not_the_last_refresh` (Task 1).
3. **Credentials expire mid-session (401/403):** background refresh must stop, keep the last table with its age, and say why in one sentence — never loop against the broker. Pinned by `an_auth_failure_stops_background_refresh_until_manual_refresh` (Task 1).
4. **Pasting a full topic URI from another namespace or tenant** into the Topics filter or ⌘K verifies existence from that namespace's topic lists only and then goes through the open rule; a URI that does not exist says so in one sentence and opens nothing. Pinned by `a_pasted_uri_is_verified_from_lists_then_opened_through_the_rule` (Task 6) and `palette_uri_paste_uses_only_lists_and_the_open_rule` (Task 8).
5. **The snapshot is unavailable (no superuser on a secured cluster):** Topics and Subscriptions must show names only with exactly one sentence explaining why, never zeros, never a fallback per-topic read. Pinned by `an_unavailable_snapshot_renders_names_only_with_one_sentence` (Task 6) and `subscriptions_page_ranks_only_loaded_topics_and_says_so` (Task 7).

## File Structure

| File | Status | Responsibility |
|---|---|---|
| `src/hooks/useTopicSummaries.ts` | Create | Polling, cadence/jitter, pause/stop/backoff, samples, rate-change age |
| `src/lib/broker-console/topics-view.ts` | Create | Row views, problems, KPIs, filters, sort, captions, URI parsing |
| `src/lib/broker-console/subscription-ranking.ts` | Create | §4.5 status rules, ranking, captions |
| `src/hooks/useTopologyOptions.ts` | Create | Tenant/namespace options from the existing cached list commands |
| `src/hooks/useNamespaceNameIndex.ts` | Create | Lazily warmed, name-only cross-namespace index for ⌘K |
| `src/components/broker/console/primitives/Sparkline.tsx` | Create | Axis-free trend with blank gaps |
| `src/components/broker/console/topics/TopicsHeader.tsx`, `KpiRow.tsx`, `TopicsFilterBar.tsx`, `TopicsTable.tsx`, `TopicsPage.tsx` | Create | Topics home |
| `src/components/broker/console/subscriptions/SubscriptionsPage.tsx` | Create | Cross-topic ranking |
| `src/components/broker/console/palette/ConsolePalette.tsx` | Create | ⌘K |
| `src/components/broker/console/console.css` | Modify | Append Topics/Subscriptions/palette sections |
| Tests under `src/hooks/__tests__/`, `src/lib/broker-console/__tests__/`, `src/components/broker/console/__tests__/` | Create | Unit + recording-IPC tests |

---
### Task 1: `useTopicSummaries` — cadence, pause/stop/backoff, samples and rate-change age

**Files:**
- Create: `src/lib/broker-console/topics-view.ts` (only the `BacklogSample` type in this task; Task 2 fills the module)
- Create: `src/hooks/useTopicSummaries.ts`
- Create: `src/hooks/__tests__/useTopicSummaries.test.tsx`

**Interfaces:**
- Consumes: `getTopicSummaries` (1c Task 1); `withBrokerRead`, `brokerReadKey`, `BrokerReadSupersededError` (`@/lib/broker-read-coordinator`); `pollingDirective`, `pollingDelayMs`, `resetBrokerPollingBudgetForTests` (`@/lib/broker-polling`); `usePageActivity`.
- Produces:
  - `topics-view.ts`: `export interface BacklogSample { at: number; value: number | null }`; `export const subscriptionSampleKey(fullName: string, subscription: string): string` (a pure key helper lives in the pure module, so `subscription-ranking.ts` never imports the Tauri-backed hook — review 1d M4).
  - `SUMMARY_CADENCE_MS: readonly [15_000, 30_000]`, `MAX_SESSION_SAMPLES = 60`; the hook re-exports `subscriptionSampleKey`.
  - `type AutoRefresh = "running" | "pausedInactive" | "stoppedAuth"`.
  - `interface TopicSummariesState { data: TopicSummaries | null; state: "idle" | "loading" | "ready" | "error"; error: string | null; errorCode: BrokerErrorCode | null; warnings: string[]; refreshing: boolean; observedAtMs: number | null; rateChangedAtMs: number | null; topicSamples: ReadonlyMap<string, BacklogSample[]>; subscriptionSamples: ReadonlyMap<string, BacklogSample[]>; autoRefresh: AutoRefresh; snapshotStopped: boolean }`.
  - **Snapshot-level failures (spec §6.1, Ruling F1):** a failed `broker-stats/topics` read arrives in a *successful* envelope as `data.snapshot = { state: "unavailable", status, code, reason }`, so the hook applies `pollingDirective` to `data.snapshot.code` as well as to `result.error?.code`. `stop` (AUTHENTICATION_FAILED/FORBIDDEN) sets `snapshotStopped`: later ticks keep refreshing the lists with `getTopicSummaries(…, true, false)` (no snapshot read), and the hook keeps showing the stopping `unavailable` status in place of the `notRequested` one, so the pages' names-only sentence stays; a manual `refresh()` or a new connection/scope asks for the snapshot again. `backoff` (RATE_LIMITED, SOURCE_UNAVAILABLE, TIMEOUT) backs the cadence off like an envelope failure while still applying the refreshed rows. The adapter does not capture `Retry-After`; the back-off is `pollingDelayMs`.
  - `useTopicSummaries(connection: BrokerConnection | null, scope: { tenant: string; namespace: string } | null, options?: { cadenceMs?: readonly [number, number]; random?: () => number; now?: () => number }): TopicSummariesState & { refresh(): void }`; `type UseTopicSummariesResult = ReturnType<typeof useTopicSummaries>`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/topics-view.ts`:

```ts
// Pure views over topic summaries (spec §4.1). Filled by Task 2.
export interface BacklogSample { at: number; value: number | null }
export const subscriptionSampleKey = (fullName: string, subscription: string) => `${fullName}\u0000${subscription}`;
```

Create `src/hooks/__tests__/useTopicSummaries.test.tsx`:

```tsx
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SnapshotStatus, TopicSummaries } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, SUMMARIES, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, respond: null as null | ((args: Record<string, unknown>) => unknown) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.respond!(args); },
}));
const { useTopicSummaries, subscriptionSampleKey } = await import("../useTopicSummaries");

const scope = { tenant: "public", namespace: "p1" };
let clock = 0;
const now = () => clock;
const withRates = (rateIn: number): TopicSummaries => {
  const copy = structuredClone(SUMMARIES);
  copy.rows.find((row) => row.shortName === "orders")!.metrics!.msgRateIn = rateIn;
  return copy;
};
const summaryCalls = () => ipc.calls.filter((call) => call.command === "broker_get_topic_summaries").length;
const lastSummaryArgs = () => ipc.calls.filter((call) => call.command === "broker_get_topic_summaries").at(-1)?.args;
/** Names-only summaries (every non-deleted row unknown) with the given snapshot status. */
const namesOnly = (snapshot: SnapshotStatus): TopicSummaries => ({
  ...structuredClone(SUMMARIES),
  snapshot,
  rows: SUMMARIES.rows.map((row) => (row.loadState === "partitionsDeleted" ? row : { ...row, loadState: "unknown" as const, metrics: null })),
  coverage: { total: 7, loaded: 0, partial: 0, idle: 0, unknown: 6, partitionsDeleted: 1 },
});
const SNAPSHOT_FORBIDDEN: SnapshotStatus = { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "Broker stats snapshot unavailable (Forbidden: superuser required)." };
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  clock = 1_000;
  ipc.respond = () => envelope(structuredClone(SUMMARIES));
});
afterEach(() => {
  vi.useRealTimers();
  Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
});

describe("useTopicSummaries (spec §6.1 cadence)", () => {
  it("refreshes after 15 seconds at the low end of the jitter", async () => {
    renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    expect(summaryCalls()).toBe(1);
    await flush(14_999);
    expect(summaryCalls()).toBe(1);
    await flush(1);
    expect(summaryCalls()).toBe(2);
  });

  it("refreshes just under 30 seconds at the high end of the jitter", async () => {
    renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0.999, now }));
    await flush();
    await flush(29_984);
    expect(summaryCalls()).toBe(1);
    await flush(1);
    expect(summaryCalls()).toBe(2);
  });

  it("pauses while the window is hidden and resumes when visible", async () => {
    let hidden = false;
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (hidden ? "hidden" : "visible") });
    const { result } = renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    hidden = true;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush(120_000);
    expect(summaryCalls()).toBe(1);
    expect(result.current.autoRefresh).toBe("pausedInactive");
    hidden = false;
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    await flush(15_000);
    expect(summaryCalls()).toBe(2);
    expect(result.current.autoRefresh).toBe("running");
  });

  it("an_auth_failure_stops_background_refresh_until_manual_refresh", async () => {
    const { result } = renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    ipc.respond = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "superuser required", retryable: false } });
    await flush(15_000);
    expect(result.current.autoRefresh).toBe("stoppedAuth");
    expect(result.current.data).not.toBeNull();
    expect(result.current.error).toBe("superuser required");
    await flush(300_000);
    expect(summaryCalls()).toBe(2);
    ipc.respond = () => envelope(structuredClone(SUMMARIES));
    await act(async () => { result.current.refresh(); await vi.advanceTimersByTimeAsync(0); });
    expect(summaryCalls()).toBe(3);
    expect(result.current.error).toBeNull();
  });

  it("a_forbidden_snapshot_stops_snapshot_reads_but_keeps_refreshing_names", async () => {
    // Ruling F1: the denied read is not repeated every tick; the lists are.
    ipc.respond = (args) => envelope(namesOnly(args.includeSnapshot === false ? { state: "notRequested", reason: "Broker stats snapshot not requested for this refresh." } : SNAPSHOT_FORBIDDEN));
    const { result } = renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: true });
    expect(result.current.snapshotStopped).toBe(true);
    await flush(15_000);
    expect(summaryCalls()).toBe(2);
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: false });
    expect(result.current.autoRefresh).toBe("running");
    expect(result.current.data?.snapshot).toEqual(SNAPSHOT_FORBIDDEN);
    await flush(15_000);
    expect(summaryCalls()).toBe(3);
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: false });
    ipc.respond = () => envelope(structuredClone(SUMMARIES));
    await act(async () => { result.current.refresh(); await vi.advanceTimersByTimeAsync(0); });
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: true });
    expect(result.current.snapshotStopped).toBe(false);
    expect(result.current.data?.snapshot.state).toBe("available");
  });

  it("a_rate_limited_snapshot_backs_off_while_still_showing_the_lists", async () => {
    ipc.respond = () => envelope(namesOnly({ state: "unavailable", status: "unknown", code: "RATE_LIMITED", reason: "Broker stats snapshot unavailable (RateLimited: Too Many Requests)." }));
    const { result } = renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    expect(result.current.data?.rows).toHaveLength(7);
    expect(result.current.snapshotStopped).toBe(false);
    await flush(15_000);
    expect(summaryCalls()).toBe(1);
    await flush(15_000);
    expect(summaryCalls()).toBe(2);
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: true });
  });

  it("rate_change_age_tracks_the_last_change_not_the_last_refresh", async () => {
    ipc.respond = () => envelope(withRates(2.5));
    const { result } = renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    expect(result.current.rateChangedAtMs).toBe(1_000);
    clock = 16_000;
    await flush(15_000);
    clock = 31_000;
    await flush(15_000);
    expect(result.current.observedAtMs).toBe(31_000);
    expect(result.current.rateChangedAtMs).toBe(1_000);
    ipc.respond = () => envelope(withRates(9));
    clock = 46_000;
    await flush(15_000);
    expect(result.current.rateChangedAtMs).toBe(46_000);
  });

  it("keeps per-session backlog samples per topic and per subscription, with gaps for idle rows", async () => {
    const { result } = renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    clock = 16_000;
    await flush(15_000);
    expect(result.current.topicSamples.get("persistent://public/p1/orders")).toEqual([{ at: 1_000, value: 14 }, { at: 16_000, value: 14 }]);
    expect(result.current.topicSamples.get("persistent://public/p1/idle")).toEqual([{ at: 1_000, value: null }, { at: 16_000, value: null }]);
    expect(result.current.subscriptionSamples.get(subscriptionSampleKey("persistent://public/p1/events", "s"))?.map((s) => s.value)).toEqual([7, 7]);
  });

  it("drops a late response for a scope that is no longer shown", async () => {
    let release: () => void = () => undefined;
    ipc.respond = (args) => (args.namespace === "p1" ? new Promise((resolve) => { release = () => resolve(envelope(structuredClone(SUMMARIES))); }) : envelope({ ...structuredClone(SUMMARIES), namespace: "default" }));
    const { result, rerender } = renderHook(({ ns }) => useTopicSummaries(CONNECTION, { tenant: "public", namespace: ns }, { random: () => 0, now }), { initialProps: { ns: "p1" } });
    await flush();
    rerender({ ns: "default" });
    await flush();
    release();
    await flush();
    expect(result.current.data?.namespace).toBe("default");
  });

  it("issues only non-loading commands", async () => {
    renderHook(() => useTopicSummaries(CONNECTION, scope, { random: () => 0, now }));
    await flush();
    await flush(45_000);
    expect(ipc.calls.length).toBeGreaterThanOrEqual(3);
    expect(ipc.calls.every((call) => ipcLoadClass(call.command) === "nonLoading")).toBe(true);
  });
});
```

Run: `pnpm test:ui -- src/hooks/__tests__/useTopicSummaries.test.tsx`
Expected: FAIL — cannot resolve `../useTopicSummaries`.

- [ ] **Step 2: Implement**

Create `src/hooks/useTopicSummaries.ts`:

```ts
// One summary source per console (spec §4.1, §4.5, §6.1): the non-loading
// `broker_get_topic_summaries` every 15–30 s with jitter, paused while the
// window is hidden or offline, stopped after 401/403 until a manual refresh,
// backed off on 429/unavailable — for the envelope and, separately, for the
// snapshot read inside a successful envelope (Ruling F1: a snapshot 401/403
// keeps the lists refreshing with `includeSnapshot: false`). It keeps per-session backlog samples for
// trends and records when the broker's (60 s averaged) rate last changed.
import { useCallback, useEffect, useRef, useState } from "react";
import type { BrokerConnection, BrokerErrorCode, SnapshotStatus, TopicSummaries } from "@penguin/broker-contracts";
import { getTopicSummaries } from "@/lib/broker-console-client";
import { brokerReadKey, BrokerReadSupersededError, withBrokerRead } from "@/lib/broker-read-coordinator";
import { pollingDelayMs, pollingDirective } from "@/lib/broker-polling";
import { subscriptionSampleKey, type BacklogSample } from "@/lib/broker-console/topics-view";
import { usePageActivity } from "./usePageActivity";

export { subscriptionSampleKey };

export const SUMMARY_CADENCE_MS: readonly [number, number] = [15_000, 30_000];
export const MAX_SESSION_SAMPLES = 60;
export type AutoRefresh = "running" | "pausedInactive" | "stoppedAuth";
export interface TopicSummariesState {
  data: TopicSummaries | null;
  state: "idle" | "loading" | "ready" | "error";
  error: string | null;
  errorCode: BrokerErrorCode | null;
  warnings: string[];
  refreshing: boolean;
  observedAtMs: number | null;
  rateChangedAtMs: number | null;
  topicSamples: ReadonlyMap<string, BacklogSample[]>;
  subscriptionSamples: ReadonlyMap<string, BacklogSample[]>;
  autoRefresh: AutoRefresh;
  /** Ruling F1: the snapshot read got 401/403; ticks list names only until a manual refresh. */
  snapshotStopped: boolean;
}

type UnavailableSnapshot = Extract<SnapshotStatus, { state: "unavailable" }>;

const EMPTY: TopicSummariesState = {
  data: null, state: "idle", error: null, errorCode: null, warnings: [], refreshing: false, observedAtMs: null,
  rateChangedAtMs: null, topicSamples: new Map(), subscriptionSamples: new Map(), autoRefresh: "running", snapshotStopped: false,
};

function append(map: Map<string, BacklogSample[]>, key: string, sample: BacklogSample) {
  map.set(key, [...(map.get(key) ?? []), sample].slice(-MAX_SESSION_SAMPLES));
}

function rateTotals(data: TopicSummaries): string {
  let rateIn = 0, rateOut = 0, loaded = 0;
  for (const row of data.rows) {
    if (!row.metrics) continue;
    loaded += 1;
    rateIn += row.metrics.msgRateIn ?? 0;
    rateOut += row.metrics.msgRateOut ?? 0;
  }
  return loaded ? `${rateIn}|${rateOut}` : "none";
}

export function useTopicSummaries(
  connection: BrokerConnection | null,
  scope: { tenant: string; namespace: string } | null,
  options: { cadenceMs?: readonly [number, number]; random?: () => number; now?: () => number } = {},
) {
  const cadence = options.cadenceMs ?? SUMMARY_CADENCE_MS;
  const random = options.random ?? Math.random;
  const now = options.now ?? Date.now;
  const active = usePageActivity();
  const [state, setState] = useState<TopicSummariesState>(EMPTY);
  const [tick, setTick] = useState(0);
  const generation = useRef(0);
  const attempt = useRef(0);
  const authStopped = useRef(false);
  const snapshotStopped = useRef<UnavailableSnapshot | null>(null);
  const samples = useRef({ topics: new Map<string, BacklogSample[]>(), subs: new Map<string, BacklogSample[]>() });
  const lastTotals = useRef<string | null>(null);
  const identity = connection && scope
    ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint, scope.tenant, scope.namespace]) : null;

  const load = useCallback(async () => {
    if (!connection || !scope) return;
    const gen = generation.current;
    setState((current) => ({ ...current, refreshing: true, state: current.data ? current.state : "loading" }));
    try {
      const result = await withBrokerRead(
        brokerReadKey("broker_get_topic_summaries", { connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint }, scope),
        () => getTopicSummaries(connection.id, scope.tenant, scope.namespace, true, snapshotStopped.current === null),
        { eligible: () => generation.current === gen },
      );
      if (generation.current !== gen) return;
      const data = result.data;
      if (!data) {
        const code = result.error?.code ?? null;
        const directive = pollingDirective(code ?? undefined);
        if (directive === "stop") authStopped.current = true;
        if (directive === "backoff") attempt.current += 1;
        setState((current) => ({
          ...current, refreshing: false, state: current.data ? "ready" : "error",
          error: result.error?.message ?? "Topic summaries are unavailable.", errorCode: code,
          autoRefresh: authStopped.current ? "stoppedAuth" : current.autoRefresh,
        }));
        return;
      }
      // Spec §6.1 / Ruling F1: a snapshot-level failure travels in a successful
      // envelope, so its code gets the same stop/back-off rules.
      const snapshotDirective = pollingDirective(data.snapshot.state === "unavailable" ? data.snapshot.code : undefined);
      if (snapshotDirective === "stop" && data.snapshot.state === "unavailable") snapshotStopped.current = data.snapshot;
      attempt.current = snapshotDirective === "backoff" ? attempt.current + 1 : 0;
      // While stopped, keep showing why the snapshot is missing instead of "not requested".
      const shown: TopicSummaries = data.snapshot.state === "notRequested" && snapshotStopped.current
        ? { ...data, snapshot: snapshotStopped.current } : data;
      const at = now();
      for (const row of data.rows) {
        append(samples.current.topics, row.fullName, { at, value: row.metrics?.maxBacklog?.msgBacklog ?? null });
        for (const sub of row.metrics?.subscriptions ?? []) append(samples.current.subs, subscriptionSampleKey(row.fullName, sub.name), { at, value: sub.msgBacklog });
      }
      const totals = rateTotals(data);
      const changed = lastTotals.current !== totals;
      lastTotals.current = totals;
      setState((current) => ({
        ...current, data: shown, state: "ready", error: null, errorCode: null, warnings: result.warnings, refreshing: false,
        snapshotStopped: snapshotStopped.current !== null,
        observedAtMs: at, rateChangedAtMs: changed ? at : current.rateChangedAtMs,
        topicSamples: new Map(samples.current.topics), subscriptionSamples: new Map(samples.current.subs),
      }));
    } catch (error) {
      if (error instanceof BrokerReadSupersededError || generation.current !== gen) return;
      attempt.current += 1;
      setState((current) => ({ ...current, refreshing: false, state: current.data ? "ready" : "error", error: error instanceof Error ? error.message : String(error), errorCode: null }));
    } finally {
      if (generation.current === gen) setTick((value) => value + 1);
    }
  }, [identity]);

  useEffect(() => {
    generation.current += 1;
    attempt.current = 0;
    authStopped.current = false;
    snapshotStopped.current = null;
    samples.current = { topics: new Map(), subs: new Map() };
    lastTotals.current = null;
    setState(EMPTY);
    setTick(0);
    if (identity) void load();
  }, [identity, load]);

  useEffect(() => {
    if (!identity || tick === 0) return;
    if (!active) {
      setState((current) => (current.autoRefresh === "pausedInactive" ? current : { ...current, autoRefresh: "pausedInactive" }));
      return;
    }
    if (authStopped.current) return;
    setState((current) => (current.autoRefresh === "running" ? current : { ...current, autoRefresh: "running" }));
    const [min, max] = cadence;
    const delay = attempt.current > 0 ? pollingDelayMs(min, attempt.current, random) : min + Math.floor(random() * (max - min));
    const timer = window.setTimeout(() => void load(), delay);
    return () => window.clearTimeout(timer);
  }, [identity, tick, active, load]);

  const refresh = useCallback(() => {
    authStopped.current = false;
    snapshotStopped.current = null;
    attempt.current = 0;
    setState((current) => ({ ...current, autoRefresh: "running", snapshotStopped: false }));
    void load();
  }, [load]);

  return { ...state, refresh };
}

export type UseTopicSummariesResult = ReturnType<typeof useTopicSummaries>;
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/hooks/__tests__/useTopicSummaries.test.tsx`
Expected: PASS (10 tests).

- [ ] **Step 4: Commit**

```bash
git add src/hooks/useTopicSummaries.ts src/hooks/__tests__/useTopicSummaries.test.tsx src/lib/broker-console/topics-view.ts
git commit -m "feat(broker-ui): topic summaries hook with jittered cadence, pause, auth stop and samples

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 2: Row views, problems, KPIs, filters, sort and coverage captions

**Files:**
- Modify: `src/lib/broker-console/topics-view.ts`
- Create: `src/lib/broker-console/__tests__/topics-view.test.ts`

**Interfaces:**
- Consumes: `TopicSummaries`, `TopicSummaryRow`, `TopicLoadState` (contracts); `effectiveLoadState`, `carriesMetrics` (1c Task 3); `TopicsFilters`, `TopicsSortColumn` (1c Task 7).
- Produces:
  - `type ProblemKind = "noConsumer" | "backlogGrowing"`; `PROBLEM_LABEL: Record<ProblemKind, string>` (`"no consumer"`, `"backlog growing"`).
  - `isGrowing(samples: BacklogSample[]): boolean` — the last three measured samples strictly increase.
  - `interface TopicRowView { row: TopicSummaryRow; loadState: TopicLoadState; problems: ProblemKind[]; backlog: number | null; samples: BacklogSample[]; favorite: boolean }`.
  - `buildRowViews(summaries: TopicSummaries, topicSamples: ReadonlyMap<string, BacklogSample[]>, favorites: ReadonlySet<string>, nowMs: number): TopicRowView[]` (`favorites` holds full names).
  - `interface TopicsKpis { total: number; loaded: number; partial: number; rateIn: number | null; rateOut: number | null; largest: { topic: string; subscription: string; backlog: number } | null; problems: { noConsumer: number; backlogGrowing: number; topics: number } }`; `computeKpis(views: TopicRowView[]): TopicsKpis` — `partial` counts the summed rows whose partitions are only partly loaded, so the rate and largest-backlog figures are lower bounds and the KPI row says so (review 1a–1c M9, Invariant 6).
  - `interface ParsedTopicUri { fullName: string; persistent: boolean; tenant: string; namespace: string; topic: string }`; `parseTopicUri(text: string): ParsedTopicUri | null`.
  - `SORT_LABEL: Record<TopicsSortColumn, string>`; `interface TopicsQuery { views: TopicRowView[]; caption: string; uri: ParsedTopicUri | null }`; `applyTopicsFilters(views: TopicRowView[], filters: TopicsFilters): TopicsQuery`.

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/topics-view.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import { DEFAULT_TOPICS_FILTERS, type TopicsFilters } from "../workspace-state";
import { SUMMARIES } from "@/test/console-fixtures";
import { applyTopicsFilters, buildRowViews, computeKpis, isGrowing, parseTopicUri } from "../topics-view";

const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;
const views = (samples = new Map(), favorites = new Set<string>()) => buildRowViews(SUMMARIES, samples, favorites, fresh);
const filters = (patch: Partial<TopicsFilters> = {}): TopicsFilters => ({ ...DEFAULT_TOPICS_FILTERS, ...patch });

describe("row views (spec §4.1)", () => {
  it("keeps metrics and problems only on loaded rows", () => {
    const rows = views();
    const byName = Object.fromEntries(rows.map((view) => [view.row.shortName, view]));
    expect(byName.orders.problems).toEqual(["noConsumer"]);
    expect(byName.orders.backlog).toBe(14);
    expect(byName.events.backlog).toBe(7);
    expect(byName.idle.backlog).toBeNull();
    expect(byName.idle.problems).toEqual([]);
    expect(byName.ghost.loadState).toBe("partitionsDeleted");
    expect(byName["no-publishers"].problems).toEqual([]);
    const stale = buildRowViews(SUMMARIES, new Map(), new Set(), fresh + 120_000);
    expect(stale.every((view) => view.problems.length === 0 && view.backlog === null)).toBe(true);
  });

  it("calls a backlog growing only after three strictly increasing measured samples", () => {
    expect(isGrowing([{ at: 1, value: 1 }, { at: 2, value: 2 }])).toBe(false);
    expect(isGrowing([{ at: 1, value: 1 }, { at: 2, value: null }, { at: 3, value: 2 }, { at: 4, value: 3 }])).toBe(true);
    expect(isGrowing([{ at: 1, value: 1 }, { at: 2, value: 2 }, { at: 3, value: 2 }])).toBe(false);
    const samples = new Map([["persistent://public/p1/events", [{ at: 1, value: 3 }, { at: 2, value: 5 }, { at: 3, value: 7 }]]]);
    expect(views(samples).find((view) => view.row.shortName === "events")!.problems).toEqual(["backlogGrowing"]);
  });
});

describe("KPI cards", () => {
  it("counts loaded rows, sums rates over them and ranks the largest backlog by the broker figure", () => {
    const kpis = computeKpis(views());
    expect(kpis.total).toBe(7);
    expect(kpis.loaded).toBe(4);
    expect(kpis.rateIn).toBeCloseTo(2.5 + 3 + 0 + 3);
    expect(kpis.largest).toEqual({ topic: "persistent://public/p1/orders", subscription: "billing", backlog: 14 });
    expect(kpis.problems).toEqual({ noConsumer: 1, backlogGrowing: 0, topics: 1 });
    const none = computeKpis(buildRowViews({ ...SUMMARIES, rows: SUMMARIES.rows.filter((row) => !row.metrics) }, new Map(), new Set(), fresh));
    expect(none.rateIn).toBeNull();
    expect(none.largest).toBeNull();
  });

  it("counts partly loaded rows so their sums are shown as lower bounds", () => {
    const orders = SUMMARIES.rows.find((row) => row.shortName === "orders")!;
    const partial = { ...orders, fullName: "persistent://public/p1/split", shortName: "split", partitioned: true, partitionsListed: 2, loadState: "partial" as const, metrics: { ...orders.metrics!, partitionsLoaded: 1 } };
    const kpis = computeKpis(buildRowViews({ ...SUMMARIES, rows: [orders, partial] }, new Map(), new Set(), fresh));
    expect(kpis.loaded).toBe(2);
    expect(kpis.partial).toBe(1);
    expect(computeKpis(views()).partial).toBe(views().filter((view) => view.loadState === "partial" && view.row.metrics).length);
  });
});

describe("filters and sorting", () => {
  it("metric_sorts_and_problem_filters_stay_within_loaded_rows", () => {
    const sorted = applyTopicsFilters(views(), filters({ sort: { column: "backlog", direction: "desc" } }));
    expect(sorted.views.map((view) => view.row.shortName)).toEqual(["orders", "events", "no-publishers", "live", "ghost", "half", "idle"]);
    expect(sorted.caption).toBe("Sorted by backlog within loaded 4/7");
    const ascending = applyTopicsFilters(views(), filters({ sort: { column: "backlog", direction: "asc" } }));
    expect(ascending.views.slice(-3).map((view) => view.row.shortName)).toEqual(["ghost", "half", "idle"]);
    const problems = applyTopicsFilters(views(), filters({ problemsOnly: true }));
    expect(problems.views.map((view) => view.row.shortName)).toEqual(["orders"]);
    expect(problems.caption).toBe("Problems within loaded 4/7");
    expect(applyTopicsFilters(views(), filters()).caption).toBe("Loaded 4/7");
  });

  it("filters by text, kind and favourites", () => {
    expect(applyTopicsFilters(views(), filters({ text: "ORD" })).views.map((view) => view.row.shortName)).toEqual(["orders"]);
    expect(applyTopicsFilters(views(), filters({ kind: "non-persistent" })).views.map((view) => view.row.shortName)).toEqual(["live"]);
    const fav = views(new Map(), new Set(["persistent://public/p1/idle"]));
    expect(applyTopicsFilters(fav, filters({ favoritesOnly: true })).views.map((view) => view.row.shortName)).toEqual(["idle"]);
  });

  it("recognises a pasted full URI and matches it exactly", () => {
    expect(parseTopicUri("persistent://public/other/x-1")).toEqual({ fullName: "persistent://public/other/x-1", persistent: true, tenant: "public", namespace: "other", topic: "x-1" });
    expect(parseTopicUri("non-persistent://public/p1/live")?.persistent).toBe(false);
    expect(parseTopicUri("orders")).toBeNull();
    const query = applyTopicsFilters(views(), filters({ text: "persistent://public/p1/orders" }));
    expect(query.uri?.fullName).toBe("persistent://public/p1/orders");
    expect(query.views.map((view) => view.row.shortName)).toEqual(["orders"]);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/topics-view.test.ts`
Expected: FAIL — `buildRowViews` is not exported.

- [ ] **Step 2: Implement**

Replace `src/lib/broker-console/topics-view.ts` with:

```ts
// Pure views over topic summaries (spec §4.1). Metrics, problems and metric
// sorting exist only for loaded rows; idle, unknown and partitions-deleted
// rows carry none and sort after them, and captions state "within loaded
// X/Y" whenever such rows exist (Invariant 6).
import type { TopicLoadState, TopicSummaries, TopicSummaryRow } from "@penguin/broker-contracts";
import { carriesMetrics, effectiveLoadState } from "./values";
import type { TopicsFilters, TopicsSortColumn } from "./workspace-state";

export interface BacklogSample { at: number; value: number | null }
export const subscriptionSampleKey = (fullName: string, subscription: string) => `${fullName}\u0000${subscription}`;
export type ProblemKind = "noConsumer" | "backlogGrowing";
export const PROBLEM_LABEL: Record<ProblemKind, string> = { noConsumer: "no consumer", backlogGrowing: "backlog growing" };

export interface TopicRowView { row: TopicSummaryRow; loadState: TopicLoadState; problems: ProblemKind[]; backlog: number | null; samples: BacklogSample[]; favorite: boolean }

export function isGrowing(samples: BacklogSample[]): boolean {
  const measured = samples.filter((sample) => sample.value !== null).slice(-3).map((sample) => sample.value as number);
  return measured.length === 3 && measured[0] < measured[1] && measured[1] < measured[2];
}

export function buildRowViews(summaries: TopicSummaries, topicSamples: ReadonlyMap<string, BacklogSample[]>, favorites: ReadonlySet<string>, nowMs: number): TopicRowView[] {
  return summaries.rows.map((row) => {
    const loadState = effectiveLoadState(row, summaries.snapshot, summaries.statsUpdateFrequency, nowMs);
    const samples = topicSamples.get(row.fullName) ?? [];
    const metrics = carriesMetrics(loadState) ? row.metrics : null;
    const problems: ProblemKind[] = [];
    if (metrics?.subscriptions?.some((sub) => sub.consumerCount === 0 && (sub.msgBacklog ?? 0) > 0)) problems.push("noConsumer");
    if (metrics && isGrowing(samples)) problems.push("backlogGrowing");
    return { row, loadState, problems, backlog: metrics?.maxBacklog?.msgBacklog ?? null, samples, favorite: favorites.has(row.fullName) };
  });
}

export interface TopicsKpis {
  total: number; loaded: number; partial: number; rateIn: number | null; rateOut: number | null;
  largest: { topic: string; subscription: string; backlog: number } | null;
  problems: { noConsumer: number; backlogGrowing: number; topics: number };
}

export function computeKpis(views: TopicRowView[]): TopicsKpis {
  const loaded = views.filter((view) => carriesMetrics(view.loadState) && view.row.metrics);
  const sum = (pick: (view: TopicRowView) => number | null) => {
    const values = loaded.map(pick).filter((value): value is number => value !== null);
    return values.length ? values.reduce((a, b) => a + b, 0) : null;
  };
  let largest: TopicsKpis["largest"] = null;
  for (const view of loaded) {
    const max = view.row.metrics!.maxBacklog;
    if (max && (!largest || max.msgBacklog > largest.backlog)) largest = { topic: view.row.fullName, subscription: max.subscription, backlog: max.msgBacklog };
  }
  return {
    total: views.length,
    loaded: loaded.length,
    partial: loaded.filter((view) => view.loadState === "partial").length,
    rateIn: sum((view) => view.row.metrics!.msgRateIn),
    rateOut: sum((view) => view.row.metrics!.msgRateOut),
    largest,
    problems: {
      noConsumer: views.filter((view) => view.problems.includes("noConsumer")).length,
      backlogGrowing: views.filter((view) => view.problems.includes("backlogGrowing")).length,
      topics: views.filter((view) => view.problems.length > 0).length,
    },
  };
}

export interface ParsedTopicUri { fullName: string; persistent: boolean; tenant: string; namespace: string; topic: string }

export function parseTopicUri(text: string): ParsedTopicUri | null {
  const match = /^(persistent|non-persistent):\/\/([^/\s]+)\/([^/\s]+)\/(\S+)$/.exec(text.trim());
  return match ? { fullName: text.trim(), persistent: match[1] === "persistent", tenant: match[2], namespace: match[3], topic: match[4] } : null;
}

export const SORT_LABEL: Record<TopicsSortColumn, string> = {
  name: "name", partitions: "partitions", backlog: "backlog", rateIn: "in msg/s", rateOut: "out msg/s",
  subscriptions: "subscriptions", producers: "producers", consumers: "consumers", storage: "storage",
};

function sortValue(view: TopicRowView, column: TopicsSortColumn): number | bigint | null {
  const metrics = carriesMetrics(view.loadState) ? view.row.metrics : null;
  switch (column) {
    case "partitions": return view.row.partitioned ? view.row.partitionsListed : 0;
    case "backlog": return view.backlog;
    case "rateIn": return metrics?.msgRateIn ?? null;
    case "rateOut": return metrics?.msgRateOut ?? null;
    case "subscriptions": return metrics?.subscriptions?.length ?? null;
    case "producers": return metrics?.publisherCount ?? null;
    case "consumers": return metrics?.consumerCount ?? null;
    case "storage": return metrics?.storageSize ? BigInt(metrics.storageSize) : null;
    default: return null;
  }
}

export interface TopicsQuery { views: TopicRowView[]; caption: string; uri: ParsedTopicUri | null }

export function applyTopicsFilters(views: TopicRowView[], filters: TopicsFilters): TopicsQuery {
  const uri = parseTopicUri(filters.text);
  const needle = filters.text.trim().toLowerCase();
  const filtered = views.filter((view) =>
    (uri ? view.row.fullName === uri.fullName : !needle || view.row.fullName.toLowerCase().includes(needle))
    && (filters.kind === "all" || (filters.kind === "persistent") === view.row.persistent)
    && (!filters.favoritesOnly || view.favorite)
    && (!filters.problemsOnly || view.problems.length > 0));
  const { column, direction } = filters.sort;
  const sign = direction === "desc" ? -1 : 1;
  const byName = (a: TopicRowView, b: TopicRowView) => a.row.fullName.localeCompare(b.row.fullName);
  const sorted = [...filtered].sort((a, b) => {
    if (column === "name") return sign * byName(a, b);
    const va = sortValue(a, column), vb = sortValue(b, column);
    if (va === null && vb === null) return byName(a, b);
    if (va === null) return 1;
    if (vb === null) return -1;
    return va === vb ? byName(a, b) : (va < vb ? -sign : sign);
  });
  const loaded = views.filter((view) => carriesMetrics(view.loadState)).length;
  const restricted = loaded < views.length;
  const metricSort = column !== "name" && column !== "partitions";
  let caption = `Loaded ${loaded}/${views.length}`;
  if (restricted && filters.problemsOnly) caption = `Problems within loaded ${loaded}/${views.length}${metricSort ? ` · sorted by ${SORT_LABEL[column]}` : ""}`;
  else if (restricted && metricSort) caption = `Sorted by ${SORT_LABEL[column]} within loaded ${loaded}/${views.length}`;
  return { views: sorted, caption, uri };
}
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/topics-view.test.ts`
Expected: PASS (7 tests: the six above plus the partial-rows KPI test).

- [ ] **Step 4: Commit**

```bash
git add src/lib/broker-console/topics-view.ts src/lib/broker-console/__tests__/topics-view.test.ts
git commit -m "feat(broker-ui): topics row views, KPIs, problems, filters and loaded-only sorting

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 3: Axis-free sparkline with blank gaps

**Files:**
- Create: `src/components/broker/console/primitives/Sparkline.tsx`
- Create: `src/components/broker/console/__tests__/sparkline.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `BacklogSample` (Task 1).
- Produces: `Sparkline({ samples: BacklogSample[]; label: string; width?: number; height?: number })` — `role="img"`; one `<polyline data-testid="sparkline-segment">` per run of measured samples; fewer than two measured samples renders an empty `role="img"` labelled `"<label>: not enough samples"`.

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/sparkline.test.tsx`:

```tsx
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Sparkline } from "../primitives/Sparkline";

describe("Sparkline (spec §5: axis-free; gaps stay blank)", () => {
  it("splits the line at unknown samples and never draws them as zero", () => {
    const { container } = render(<Sparkline label="Backlog trend" samples={[
      { at: 1, value: 3 }, { at: 2, value: 5 }, { at: 3, value: null }, { at: 4, value: 4 }, { at: 5, value: 6 },
    ]} />);
    expect(screen.getByRole("img", { name: "Backlog trend: 4 samples, latest 6" })).toBeInTheDocument();
    const segments = container.querySelectorAll('[data-testid="sparkline-segment"]');
    expect(segments).toHaveLength(2);
    for (const segment of segments) expect(segment.getAttribute("points")!.split(" ")).toHaveLength(2);
    expect(container.querySelector("line, text")).toBeNull();
  });

  it("says when there is not enough to draw", () => {
    render(<Sparkline label="Backlog trend" samples={[{ at: 1, value: null }, { at: 2, value: 4 }]} />);
    expect(screen.getByRole("img", { name: "Backlog trend: not enough samples" })).toBeInTheDocument();
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/sparkline.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement**

Create `src/components/broker/console/primitives/Sparkline.tsx`:

```tsx
import type { BacklogSample } from "@/lib/broker-console/topics-view";

/** Session trend of the broker's msgBacklog (spec §4.1, §5). No axes; an
 *  unknown sample breaks the line instead of being drawn as zero. */
export function Sparkline({ samples, label, width = 72, height = 18 }: { samples: BacklogSample[]; label: string; width?: number; height?: number }) {
  const measured = samples.filter((sample) => sample.value !== null) as Array<{ at: number; value: number }>;
  if (measured.length < 2) return <span className="bc-sparkline-empty" role="img" aria-label={`${label}: not enough samples`} />;
  const values = measured.map((sample) => sample.value);
  const min = Math.min(...values);
  const range = Math.max(...values) - min || 1;
  const step = samples.length > 1 ? width / (samples.length - 1) : width;
  const segments: string[][] = [];
  let current: string[] = [];
  samples.forEach((sample, index) => {
    if (sample.value === null) {
      if (current.length) segments.push(current);
      current = [];
      return;
    }
    const y = height - 1 - ((sample.value - min) / range) * (height - 2);
    current.push(`${(index * step).toFixed(1)},${y.toFixed(1)}`);
  });
  if (current.length) segments.push(current);
  return (
    <svg className="bc-sparkline" role="img" aria-label={`${label}: ${measured.length} samples, latest ${values[values.length - 1]}`} viewBox={`0 0 ${width} ${height}`} width={width} height={height}>
      {segments.map((points, index) => (
        points.length === 1
          ? <circle key={index} data-testid="sparkline-point" cx={points[0].split(",")[0]} cy={points[0].split(",")[1]} r="1.2" fill="currentColor" />
          : <polyline key={index} data-testid="sparkline-segment" points={points.join(" ")} fill="none" stroke="currentColor" strokeWidth="1.4" />
      ))}
    </svg>
  );
}
```

Append to `console.css`:

```css
/* Sparklines (spec §4.1, §5) */
.bc-sparkline { color: var(--bc-brand); display: block; }
.bc-sparkline-empty { display: inline-block; width: 72px; height: 18px; }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/sparkline.test.tsx`
Expected: PASS (2 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/primitives/Sparkline.tsx src/components/broker/console/__tests__/sparkline.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): axis-free backlog sparkline with blank gaps

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 4: Topics header (scope selectors, freshness, refresh, New topic) and the KPI row

**Files:**
- Create: `src/hooks/useTopologyOptions.ts`
- Create: `src/components/broker/console/topics/TopicsHeader.tsx`, `src/components/broker/console/topics/KpiRow.tsx`
- Create: `src/components/broker/console/__tests__/topics-header.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `listTenants`, `listNamespaces` (`@/lib/broker-client`, cache-backed non-loading lists); `ConsoleSelect`, `InfoTip`, `MetricValue`; `TopicsKpis` (Task 2); `rateWindowLabel`, `rateValue`, `backlogValue`, `lowerBoundValue`, `formatDuration`, `BACKLOG_INFO` (1c Task 3); `StatsFrequency`.
- Produces:
  - `useTopologyOptions(connection: BrokerConnection | null, tenant: string): { tenants: string[]; namespaces: string[]; error: string | null }`.
  - `TopicsHeader({ connection: BrokerConnection; tenant: string; namespace: string; onScope(tenant: string, namespace: string): void; observedAtMs: number | null; nowMs: number; refreshing: boolean; onRefresh(): void; onCreateTopic(): void })`.
  - `KpiRow({ kpis: TopicsKpis; frequency: StatsFrequency; rateChangedAtMs: number | null; nowMs: number })` — five `article`s labelled `Topics`, `In msg/s`, `Out msg/s`, `Backlog`, `Problems`. When `kpis.partial > 0` the rate sums and the largest backlog go through `lowerBoundValue` (`≥`, `data-value-state="lowerBound"`; Ledger G2, final review M6).

- [ ] **Step 1: Write the failing tests**

Create `src/components/broker/console/__tests__/topics-header.test.tsx`:

```tsx
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CONNECTION, READ_ONLY_CONNECTION, defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => ipc.handlers[command](args) }));
const { TopicsHeader } = await import("../topics/TopicsHeader");
const { KpiRow } = await import("../topics/KpiRow");

beforeEach(() => { ipc.handlers = defaultHandlers(); });

describe("TopicsHeader (spec §4.1)", () => {
  it("selects tenant and namespace, shows freshness, refreshes and creates", async () => {
    const onScope = vi.fn(), onRefresh = vi.fn(), onCreateTopic = vi.fn();
    render(<TopicsHeader connection={CONNECTION} tenant="public" namespace="p1" onScope={onScope} observedAtMs={1_000} nowMs={13_000} refreshing={false} onRefresh={onRefresh} onCreateTopic={onCreateTopic} />);
    expect(screen.getByText("Updated 12 s ago")).toBeInTheDocument();
    const namespace = screen.getByRole("combobox", { name: "Namespace" });
    await waitFor(() => { fireEvent.keyDown(namespace, { key: "ArrowDown" }); expect(screen.getByRole("listbox", { name: "Namespace" })).toBeInTheDocument(); });
    fireEvent.click(within(screen.getByRole("listbox", { name: "Namespace" })).getByText("default"));
    expect(onScope).toHaveBeenCalledWith("public", "default");
    fireEvent.click(screen.getByRole("button", { name: "Refresh topics" }));
    expect(onRefresh).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "New topic" }));
    expect(onCreateTopic).toHaveBeenCalledOnce();
  });

  it("disables New topic on a read-only connection and says why", () => {
    render(<TopicsHeader connection={READ_ONLY_CONNECTION} tenant="public" namespace="p1" onScope={vi.fn()} observedAtMs={null} nowMs={0} refreshing={false} onRefresh={vi.fn()} onCreateTopic={vi.fn()} />);
    expect(screen.getByRole("button", { name: "New topic" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "New topic locked: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("This connection is read-only.");
    expect(screen.getByText("Not loaded yet")).toBeInTheDocument();
  });
});

describe("KpiRow", () => {
  it("shows five cards with the rate window, the rate-change age and loaded coverage", () => {
    render(<KpiRow nowMs={61_000} rateChangedAtMs={1_000} frequency={{ seconds: 60, assumed: false }} kpis={{
      total: 7, loaded: 4, partial: 0, rateIn: 8.5, rateOut: 6, largest: { topic: "persistent://public/p1/orders", subscription: "billing", backlog: 14 },
      problems: { noConsumer: 1, backlogGrowing: 2, topics: 2 },
    }} />);
    const card = (name: string) => screen.getByRole("article", { name });
    expect(card("Topics")).toHaveTextContent("7");
    expect(card("Topics")).toHaveTextContent("loaded 4/7");
    expect(card("In msg/s")).toHaveTextContent("8.5");
    expect(card("In msg/s")).toHaveTextContent("60 s avg · changed 1 min ago");
    expect(card("Backlog")).toHaveTextContent("≈ 14");
    expect(card("Backlog").querySelector("small")!.textContent).toBe("orders / billingⓘ");
    expect(card("Backlog")).not.toHaveTextContent(/messages/i);
    expect(card("Problems")).toHaveTextContent("1 no consumer · 2 backlog growing");
    expect(card("Problems")).toHaveTextContent("loaded 4/7");
  });

  it("renders unknown rates and an absent largest backlog as unavailable, never 0", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={{ seconds: 60, assumed: true }} kpis={{ total: 3, loaded: 0, partial: 0, rateIn: null, rateOut: null, largest: null, problems: { noConsumer: 0, backlogGrowing: 0, topics: 0 } }} />);
    expect(screen.getByRole("article", { name: "In msg/s" })).toHaveTextContent("—");
    expect(screen.getByRole("article", { name: "In msg/s" })).toHaveTextContent("60 s avg (assumed)");
    expect(screen.getByRole("article", { name: "Backlog" })).toHaveTextContent("—");
    expect(screen.getByRole("article", { name: "Problems" })).toHaveTextContent("None in loaded 0/3");
  });

  it("marks sums that include partly loaded topics as lower bounds", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={{ seconds: 60, assumed: false }} kpis={{ total: 2, loaded: 2, partial: 1, rateIn: 3, rateOut: 1, largest: { topic: "persistent://public/p1/split", subscription: "s", backlog: 9 }, problems: { noConsumer: 0, backlogGrowing: 0, topics: 0 } }} />);
    expect(screen.getByRole("article", { name: "In msg/s" })).toHaveTextContent("1 partial (lower bound)");
    expect(screen.getByRole("article", { name: "Backlog" })).toHaveTextContent("split / s · 1 partial (lower bound)");
    // Ledger G2: the values themselves are lower bounds, not only the caption.
    expect(screen.getByRole("article", { name: "In msg/s" }).querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 3$/);
    expect(screen.getByRole("article", { name: "Out msg/s" }).querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 1$/);
    expect(screen.getByRole("article", { name: "Backlog" }).querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 9$/);
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-header.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement**

Create `src/hooks/useTopologyOptions.ts`:

```ts
// Tenant and namespace options for the scope selectors, from the existing
// cache-backed list commands (non-loading). The current values are always
// present so a failed list never blanks the selector.
import { useEffect, useState } from "react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { listNamespaces, listTenants } from "@/lib/broker-client";

export function useTopologyOptions(connection: BrokerConnection | null, tenant: string) {
  const [tenants, setTenants] = useState<string[]>([]);
  const [namespaces, setNamespaces] = useState<string[]>([]);
  const [error, setError] = useState<string | null>(null);
  const connectionId = connection?.id ?? null;
  useEffect(() => {
    if (!connectionId) return;
    let live = true;
    listTenants(connectionId).then((result) => {
      if (!live) return;
      if (result.data) setTenants(result.data.map((row) => row.name));
      else setError(result.error?.message ?? "Tenants are unavailable.");
    }, (cause) => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [connectionId]);
  useEffect(() => {
    if (!connectionId || !tenant) return;
    let live = true;
    setNamespaces([]);
    listNamespaces(connectionId, tenant).then((result) => {
      if (!live) return;
      if (result.data) setNamespaces(result.data.map((row) => row.name));
      else setError(result.error?.message ?? "Namespaces are unavailable.");
    }, (cause) => { if (live) setError(String(cause)); });
    return () => { live = false; };
  }, [connectionId, tenant]);
  return { tenants, namespaces, error };
}
```

Create `src/components/broker/console/topics/TopicsHeader.tsx`:

```tsx
import { useEffect } from "react";
import { Plus, RefreshCw } from "lucide-react";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { useTopologyOptions } from "@/hooks/useTopologyOptions";
import { formatDuration } from "@/lib/broker-console/values";
import { ConsoleSelect } from "../primitives/ConsoleSelect";
import { InfoTip } from "../primitives/InfoTip";

const withCurrent = (values: string[], current: string) => (values.includes(current) ? values : [current, ...values]).map((value) => ({ value, label: value }));

export function TopicsHeader({ connection, tenant, namespace, onScope, observedAtMs, nowMs, refreshing, onRefresh, onCreateTopic }: {
  connection: BrokerConnection; tenant: string; namespace: string; onScope(tenant: string, namespace: string): void;
  observedAtMs: number | null; nowMs: number; refreshing: boolean; onRefresh(): void; onCreateTopic(): void;
}) {
  const options = useTopologyOptions(connection, tenant);
  // A tenant change clears the namespace; pick the tenant's first namespace once it is listed.
  useEffect(() => {
    if (!namespace && options.namespaces.length) onScope(tenant, options.namespaces[0]);
  }, [namespace, options.namespaces, tenant, onScope]);
  return (
    <div className="bc-page-header">
      <ConsoleSelect label="Tenant" value={tenant} options={withCurrent(options.tenants, tenant)} onChange={(next) => onScope(next, "")} />
      <span className="bc-scope-sep" aria-hidden="true">/</span>
      <ConsoleSelect label="Namespace" value={namespace} options={withCurrent(options.namespaces, namespace)} onChange={(next) => onScope(tenant, next)} />
      <span className="bc-freshness">
        {observedAtMs === null ? "Not loaded yet" : `Updated ${formatDuration(Math.max(0, nowMs - observedAtMs))} ago`}
        <InfoTip label="Data sources">Topic lists and the stats snapshot (broker-stats/topics) of the connection's broker; topics owned by another broker appear idle. Reading them never loads a topic.</InfoTip>
      </span>
      <div className="bc-page-actions">
        <button type="button" className="bc-button" aria-label="Refresh topics" disabled={refreshing} onClick={onRefresh}><RefreshCw size={14} aria-hidden="true" /></button>
        <button type="button" className="bc-button" data-variant="primary" disabled={connection.readOnly} onClick={onCreateTopic}><Plus size={14} aria-hidden="true" />New topic</button>
        {connection.readOnly && <InfoTip label="New topic locked">This connection is read-only.</InfoTip>}
      </div>
    </div>
  );
}
```

Changing the tenant passes an empty namespace; the header's effect then selects the tenant's first listed namespace, and `TopicsPage` (Task 6) shows "Choose a namespace." until one is selected.

Create `src/components/broker/console/topics/KpiRow.tsx`:

```tsx
import type { StatsFrequency } from "@penguin/broker-contracts";
import type { TopicsKpis } from "@/lib/broker-console/topics-view";
import { BACKLOG_INFO, backlogValue, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, type DisplayValue } from "@/lib/broker-console/values";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";

function Card({ name, children }: { name: string; children: React.ReactNode }) {
  return <article className="bc-kpi" aria-label={name}><span className="bc-section-label">{name}</span>{children}</article>;
}

export function KpiRow({ kpis, frequency, rateChangedAtMs, nowMs }: { kpis: TopicsKpis; frequency: StatsFrequency; rateChangedAtMs: number | null; nowMs: number }) {
  const coverage = `loaded ${kpis.loaded}/${kpis.total}`;
  const partialNote = kpis.partial ? ` · ${kpis.partial} partial (lower bound)` : "";
  // Ledger G2: sums that include partly loaded topics are lower bounds ("≥").
  const bound = (value: DisplayValue) => (kpis.partial ? lowerBoundValue(value) : value);
  const rateCaption = `${rateWindowLabel(frequency)}${rateChangedAtMs === null ? "" : ` · changed ${formatDuration(Math.max(0, nowMs - rateChangedAtMs))} ago`}${partialNote}`;
  const breakdown = [
    kpis.problems.noConsumer ? `${kpis.problems.noConsumer} no consumer` : null,
    kpis.problems.backlogGrowing ? `${kpis.problems.backlogGrowing} backlog growing` : null,
  ].filter(Boolean).join(" · ");
  // "persistent://t/ns/name".split("/") → ["persistent:", "", "t", "ns", "name"]; the short name starts at index 4.
  const shortTopic = kpis.largest?.topic.split("/").slice(4).join("/") ?? "";
  return (
    <div className="bc-kpi-row">
      <Card name="Topics"><strong className="bc-kpi-value bc-num">{kpis.total}</strong><small>{coverage}</small></Card>
      <Card name="In msg/s"><strong className="bc-kpi-value"><MetricValue label="In msg/s" value={bound(rateValue(kpis.rateIn, "No loaded topics"))} /></strong><small>{rateCaption}</small></Card>
      <Card name="Out msg/s"><strong className="bc-kpi-value"><MetricValue label="Out msg/s" value={bound(rateValue(kpis.rateOut, "No loaded topics"))} /></strong><small>{rateCaption}</small></Card>
      <Card name="Backlog">
        <strong className="bc-kpi-value"><MetricValue label="Largest backlog" value={bound(backlogValue(kpis.largest?.backlog, "No loaded subscription"))} /></strong>
        <small className="bc-mono">{kpis.largest ? `${shortTopic} / ${kpis.largest.subscription}${partialNote}` : ""}<InfoTip label="Backlog">{BACKLOG_INFO}</InfoTip></small>
      </Card>
      <Card name="Problems">
        <strong className="bc-kpi-value bc-num">{kpis.problems.topics}</strong>
        <small>{breakdown ? `${breakdown} · ${coverage}` : `None in ${coverage}`}</small>
      </Card>
    </div>
  );
}
```

Append to `console.css`:

```css
/* Topics page (spec §4.1) */
.bc-page { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: 12px; padding: 16px var(--bc-gutter); overflow: hidden; }
.bc-page-header { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.bc-scope-sep { color: var(--bc-muted); }
.bc-freshness { display: inline-flex; align-items: center; gap: 4px; color: var(--bc-muted); font-size: 12px; }
.bc-page-actions { margin-left: auto; display: flex; align-items: center; gap: 6px; }
.bc-kpi-row { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 10px; }
.bc-kpi { display: flex; flex-direction: column; gap: 4px; padding: var(--bc-card-pad); border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); min-width: 0; }
.bc-kpi-value { font-size: 22px; font-weight: 600; line-height: 1.2; }
.bc-kpi small { color: var(--bc-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; display: inline-flex; align-items: center; gap: 4px; }
.bc-sentence { margin: 0; font-size: 12px; color: var(--bc-amber); display: flex; align-items: center; gap: 4px; }
.bc-sentence[data-tone="red"] { color: var(--bc-red); }
.bc-sentence[data-tone="grey"] { color: var(--bc-muted); }
@media (max-width: 1100px) { .bc-kpi-row { grid-template-columns: repeat(3, minmax(0, 1fr)); } }
@media (max-width: 900px) { .bc-kpi-row { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-header.test.tsx`
Expected: PASS (5 tests).

- [ ] **Step 4: Commit**

```bash
git add src/hooks/useTopologyOptions.ts src/components/broker/console/topics/TopicsHeader.tsx src/components/broker/console/topics/KpiRow.tsx \
  src/components/broker/console/__tests__/topics-header.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): topics header and KPI row with rate window and loaded coverage

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 5: A virtualised console grid and the Topics table

**Files:**
- Create: `src/components/broker/console/primitives/ConsoleGrid.tsx`
- Create: `src/components/broker/console/topics/TopicsTable.tsx`
- Create: `src/components/broker/console/__tests__/topics-table.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `TopicRowView`, `PROBLEM_LABEL` (Task 2); `TopicsFilters["sort"]`, `TopicsSortColumn`; `MetricValue`, `StateBadge`, `InfoTip`, `Sparkline`; value helpers including `lowerBoundValue` (1c Task 3); `IDLE_REASON` text from spec.
- Produces:
  - `interface GridColumn<T> { id: string; label: string; width: string; align?: "left" | "right"; sortKey?: string; info?: string; render(row: T): ReactNode }`.
  - `ConsoleGrid<T>({ label: string; columns: GridColumn<T>[]; rows: T[]; rowKey(row: T): string; rowHeight: number; sort?: { key: string; direction: "asc" | "desc" }; onSort?(key: string): void; onActivate(row: T): void; empty?: ReactNode })` — `role="table"`, header `role="columnheader"` with `aria-sort`, body rows `role="row"` (focusable, Enter/click activates), virtualised with a jsdom-safe fallback rect.
  - `TopicsTable({ views: TopicRowView[]; sort: TopicsFilters["sort"]; onSort(column: TopicsSortColumn): void; onOpen(view: TopicRowView): void; onToggleFavorite(view: TopicRowView): void; rowHeight: number })` — a `partial` row's metric values go through `lowerBoundValue` (`≥`, `data-value-state="lowerBound"`): they cover only its loaded partitions (Ledger G2, Invariant 6, final review M6).
  - `IDLE_INFO = "Not loaded on the broker; opening it loads it"` (spec §3.2 text).

- [ ] **Step 1: Write the failing tests**

Create `src/components/broker/console/__tests__/topics-table.test.tsx`:

```tsx
import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SUMMARIES } from "@/test/console-fixtures";
import { buildRowViews, type TopicRowView } from "@/lib/broker-console/topics-view";
import { TopicsTable } from "../topics/TopicsTable";

const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;
const views = buildRowViews(SUMMARIES, new Map(), new Set(), fresh);
const sort = { column: "name" as const, direction: "asc" as const };
const rowFor = (name: string) => screen.getAllByRole("row").find((row) => row.getAttribute("data-topic") === name)!;

describe("TopicsTable (spec §4.1)", () => {
  it("renders idle rows with an idle badge and no counts, and loaded rows with ≈ backlog", () => {
    const onOpen = vi.fn();
    render(<TopicsTable views={views} sort={sort} onSort={vi.fn()} onOpen={onOpen} onToggleFavorite={vi.fn()} rowHeight={36} />);
    const idle = rowFor("persistent://public/p1/idle");
    expect(idle.querySelector(".bc-badge")).toHaveTextContent("idle");
    expect(idle).not.toHaveTextContent(/\d/);
    fireEvent.click(within(idle).getByRole("button", { name: "idle: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("Not loaded on the broker; opening it loads it");
    fireEvent.click(screen.getByRole("note"));
    expect(onOpen).not.toHaveBeenCalled();
    const orders = rowFor("persistent://public/p1/orders");
    expect(orders).toHaveTextContent("≈ 14");
    expect(within(orders).getByText("no consumer")).toBeInTheDocument();
    expect(rowFor("persistent://public/p1/ghost")).toHaveTextContent("partitions deleted");
    const noPublishers = rowFor("persistent://public/p1/no-publishers");
    expect(within(noPublishers).getAllByText("—").length).toBeGreaterThan(0);
    // Ruling F3: a loaded topic with zero subscriptions is a measured state
    // (1a sends the maxBacklog reason "No subscriptions"), never "— Unknown".
    const live = rowFor("non-persistent://public/p1/live");
    expect(within(live).getByText("No subscriptions")).toHaveAttribute("data-value-state", "noSubscriptions");
    expect(live).not.toHaveTextContent("Unknown");
    expect(screen.getByRole("columnheader", { name: /Backlog/ })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /messages/i })).toBeNull();
  });

  it("sorts from the header and opens a row by click or Enter", () => {
    const onSort = vi.fn(), onOpen = vi.fn(), onToggleFavorite = vi.fn();
    render(<TopicsTable views={views} sort={{ column: "backlog", direction: "desc" }} onSort={onSort} onOpen={onOpen} onToggleFavorite={onToggleFavorite} rowHeight={36} />);
    expect(screen.getByRole("columnheader", { name: /Backlog/ })).toHaveAttribute("aria-sort", "descending");
    fireEvent.click(within(screen.getByRole("columnheader", { name: /In msg\/s/ })).getByRole("button"));
    expect(onSort).toHaveBeenCalledWith("rateIn");
    fireEvent.keyDown(rowFor("persistent://public/p1/orders"), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ row: expect.objectContaining({ shortName: "orders" }) }));
    fireEvent.click(within(rowFor("persistent://public/p1/idle")).getByRole("button", { name: "Favorite persistent://public/p1/idle" }));
    expect(onToggleFavorite).toHaveBeenCalledOnce();
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("the_table_virtualises_a_large_namespace", () => {
    const template = views.find((view) => view.row.shortName === "idle")!;
    const many: TopicRowView[] = Array.from({ length: 5000 }, (_, i) => ({ ...template, row: { ...template.row, fullName: `persistent://public/p1/t${i}`, shortName: `t${i}` } }));
    render(<TopicsTable views={many} sort={sort} onSort={vi.fn()} onOpen={vi.fn()} onToggleFavorite={vi.fn()} rowHeight={36} />);
    const bodyRows = screen.getAllByRole("row").filter((row) => row.hasAttribute("data-topic"));
    expect(bodyRows.length).toBeGreaterThan(5);
    expect(bodyRows.length).toBeLessThan(200);
    expect(screen.getByRole("table")).toHaveAttribute("aria-rowcount", "5001");
  });

  it("shows a partly loaded row's metrics as lower bounds (Ledger G2, Invariant 6)", () => {
    const orders = SUMMARIES.rows.find((row) => row.shortName === "orders")!;
    const split = { ...orders, fullName: "persistent://public/p1/split", shortName: "split", partitioned: true, partitionsListed: 2, loadState: "partial" as const, metrics: { ...orders.metrics!, partitionsLoaded: 1 } };
    render(<TopicsTable views={buildRowViews({ ...SUMMARIES, rows: [orders, split] }, new Map(), new Set(), fresh)} sort={sort} onSort={vi.fn()} onOpen={vi.fn()} onToggleFavorite={vi.fn()} rowHeight={36} />);
    const row = rowFor("persistent://public/p1/split");
    expect(row).toHaveTextContent("partial 1/2");
    expect(row).toHaveTextContent("≥ 14");
    expect(row).not.toHaveTextContent("≈");
    expect(row.querySelectorAll('[data-value-state="lowerBound"]').length).toBeGreaterThanOrEqual(2);
    expect(rowFor("persistent://public/p1/orders").querySelector('[data-value-state="lowerBound"]')).toBeNull();
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-table.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement the grid**

Create `src/components/broker/console/primitives/ConsoleGrid.tsx`:

```tsx
import { useRef, type ReactNode } from "react";
import { observeElementRect, useVirtualizer, type Rect } from "@tanstack/react-virtual";
import { InfoTip } from "./InfoTip";

export interface GridColumn<T> { id: string; label: string; width: string; align?: "left" | "right"; sortKey?: string; info?: string; render(row: T): ReactNode }

const FALLBACK_RECT: Rect = { width: 1200, height: 720 };
// jsdom (and a collapsed container) measures 0x0; use a fixed estimate only then.
const observeWithFallback: typeof observeElementRect = (instance, cb) =>
  observeElementRect(instance, (rect) => cb(rect.width > 0 && rect.height > 0 ? rect : FALLBACK_RECT));

export function ConsoleGrid<T>({ label, columns, rows, rowKey, rowHeight, sort, onSort, onActivate, empty }: {
  label: string; columns: GridColumn<T>[]; rows: T[]; rowKey(row: T): string; rowHeight: number;
  sort?: { key: string; direction: "asc" | "desc" }; onSort?(key: string): void; onActivate(row: T): void; empty?: ReactNode;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: rows.length, getScrollElement: () => scroller.current, estimateSize: () => rowHeight, overscan: 12,
    getItemKey: (index) => rowKey(rows[index]), observeElementRect: observeWithFallback, initialRect: FALLBACK_RECT,
  });
  const template = columns.map((column) => column.width).join(" ");
  return (
    <div className="bc-grid" role="table" aria-label={label} aria-rowcount={rows.length + 1}>
      <div className="bc-grid-head" role="row" aria-rowindex={1} style={{ gridTemplateColumns: template }}>
        {columns.map((column) => {
          const sorted = sort && column.sortKey === sort.key ? (sort.direction === "asc" ? "ascending" : "descending") : undefined;
          return (
            <div key={column.id} role="columnheader" aria-sort={column.sortKey ? sorted ?? "none" : undefined} aria-label={column.label} data-align={column.align ?? "left"} className="bc-grid-cell">
              {column.sortKey && onSort
                ? <button type="button" className="bc-grid-sort" onClick={() => onSort(column.sortKey!)}>{column.label}{sorted ? (sorted === "ascending" ? " ↑" : " ↓") : ""}</button>
                : <span>{column.label}</span>}
              {column.info && <InfoTip label={column.label}>{column.info}</InfoTip>}
            </div>
          );
        })}
      </div>
      <div className="bc-grid-body" ref={scroller}>
        {rows.length === 0 ? empty : (
          <div style={{ height: virtualizer.getTotalSize(), position: "relative" }}>
            {virtualizer.getVirtualItems().map((item) => {
              const row = rows[item.index];
              return (
                <div key={item.key} role="row" aria-rowindex={item.index + 2} tabIndex={0} className="bc-grid-row" data-topic={rowKey(row)}
                  style={{ gridTemplateColumns: template, height: rowHeight, transform: `translateY(${item.start}px)` }}
                  onClick={(event) => {
                    // An ⓘ, the favourite star or any other control inside the
                    // row acts on its own; only a click on the row itself opens
                    // the topic through the §4.2 rule (review 1d I1).
                    if ((event.target as HTMLElement).closest('button, a, input, select, textarea, [role="note"]')) return;
                    onActivate(row);
                  }}
                  onKeyDown={(event) => { if (event.key === "Enter" && event.target === event.currentTarget) { event.preventDefault(); onActivate(row); } }}>
                  {columns.map((column) => <div key={column.id} role="cell" className="bc-grid-cell" data-align={column.align ?? "left"}>{column.render(row)}</div>)}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
```

Every body row carries `data-topic={rowKey(row)}`: the Topics table keys rows by full name, the Subscriptions table by `fullName␀subscription`.

- [ ] **Step 3: Implement the Topics table**

Create `src/components/broker/console/topics/TopicsTable.tsx`:

```tsx
import { Star } from "lucide-react";
import type { TopicsFilters, TopicsSortColumn } from "@/lib/broker-console/workspace-state";
import { PROBLEM_LABEL, type TopicRowView } from "@/lib/broker-console/topics-view";
import { BACKLOG_INFO, backlogValue, bytesValue, carriesMetrics, countValue, lowerBoundValue, rateValue, type DisplayValue } from "@/lib/broker-console/values";
import { ConsoleGrid, type GridColumn } from "../primitives/ConsoleGrid";
import { MetricValue } from "../primitives/MetricValue";
import { Sparkline } from "../primitives/Sparkline";
import { StateBadge } from "../primitives/StateBadge";

export const IDLE_INFO = "Not loaded on the broker; opening it loads it";
const UNKNOWN_INFO = "No usable stats snapshot; treated as idle when opening.";

function metricsOf(view: TopicRowView) {
  return carriesMetrics(view.loadState) ? view.row.metrics : null;
}

function TopicCell({ view, onToggleFavorite }: { view: TopicRowView; onToggleFavorite(view: TopicRowView): void }) {
  const metrics = metricsOf(view);
  return (
    <span className="bc-topic-cell">
      <button type="button" className="bc-star" aria-label={`Favorite ${view.row.fullName}`} aria-pressed={view.favorite}
        onClick={(event) => { event.stopPropagation(); onToggleFavorite(view); }}>
        <Star size={13} aria-hidden="true" fill={view.favorite ? "currentColor" : "none"} />
      </button>
      <span className="bc-mono bc-topic-name" title={view.row.fullName}>{view.row.shortName}</span>
      {!view.row.persistent && <StateBadge tone="grey">NP</StateBadge>}
      {view.loadState === "idle" && <StateBadge tone="grey" info={IDLE_INFO} infoLabel="idle">idle</StateBadge>}
      {view.loadState === "unknown" && <StateBadge tone="grey" info={UNKNOWN_INFO} infoLabel="unknown">unknown</StateBadge>}
      {view.loadState === "partial" && metrics && <StateBadge tone="grey" info={view.row.unknownReasons.partitions} infoLabel="partial">{`partial ${metrics.partitionsLoaded}/${view.row.partitionsListed}`}</StateBadge>}
      {view.loadState === "partitionsDeleted" && <StateBadge tone="grey" info={view.row.unknownReasons.metrics} infoLabel="partitions deleted">partitions deleted</StateBadge>}
      {view.problems.map((problem) => <StateBadge key={problem} tone="amber">{PROBLEM_LABEL[problem]}</StateBadge>)}
    </span>
  );
}

export function TopicsTable({ views, sort, onSort, onOpen, onToggleFavorite, rowHeight }: {
  views: TopicRowView[]; sort: TopicsFilters["sort"]; onSort(column: TopicsSortColumn): void;
  onOpen(view: TopicRowView): void; onToggleFavorite(view: TopicRowView): void; rowHeight: number;
}) {
  const reason = (view: TopicRowView, key: string) => view.row.unknownReasons[key] ?? "Unknown";
  // Ledger G2: a partial row's sums cover only its loaded partitions — lower bounds, never complete.
  const bound = (view: TopicRowView, value: DisplayValue) => (view.loadState === "partial" ? lowerBoundValue(value) : value);
  const columns: GridColumn<TopicRowView>[] = [
    { id: "name", label: "Topic", width: "minmax(240px, 2.4fr)", sortKey: "name", render: (view) => <TopicCell view={view} onToggleFavorite={onToggleFavorite} /> },
    { id: "partitions", label: "Partitions", width: "84px", align: "right", sortKey: "partitions",
      render: (view) => (view.row.partitioned && view.loadState !== "partitionsDeleted" ? <span className="bc-num">{view.row.partitionsListed}</span> : null) },
    { id: "backlog", label: "Backlog", width: "104px", align: "right", sortKey: "backlog", info: BACKLOG_INFO,
      render: (view) => {
        const m = metricsOf(view);
        if (!m) return null;
        // Ruling F3: zero subscriptions is measured, not an unknown backlog.
        if (m.subscriptions?.length === 0) return <span className="bc-num" data-value-state="noSubscriptions">No subscriptions</span>;
        return <MetricValue label="Backlog" value={bound(view, backlogValue(view.backlog, reason(view, "maxBacklog")))} />;
      } },
    { id: "trend", label: "Trend", width: "84px", render: (view) => (metricsOf(view) ? <Sparkline label="Backlog trend" samples={view.samples} /> : null) },
    { id: "rateIn", label: "In msg/s", width: "88px", align: "right", sortKey: "rateIn",
      render: (view) => { const m = metricsOf(view); return m ? <MetricValue label="In msg/s" value={bound(view, rateValue(m.msgRateIn, reason(view, "msgRateIn")))} /> : null; } },
    { id: "rateOut", label: "Out msg/s", width: "88px", align: "right", sortKey: "rateOut",
      render: (view) => { const m = metricsOf(view); return m ? <MetricValue label="Out msg/s" value={bound(view, rateValue(m.msgRateOut, reason(view, "msgRateOut")))} /> : null; } },
    { id: "subscriptions", label: "Subscriptions", width: "104px", align: "right", sortKey: "subscriptions",
      render: (view) => { const m = metricsOf(view); return m ? <MetricValue label="Subscriptions" value={bound(view, countValue(m.subscriptions?.length, reason(view, "subscriptions")))} /> : null; } },
    { id: "connections", label: "Producers / Consumers", width: "128px", align: "right", sortKey: "consumers",
      render: (view) => {
        const m = metricsOf(view);
        return m ? <span className="bc-pair"><MetricValue label="Producers" value={bound(view, countValue(m.publisherCount, reason(view, "publisherCount")))} /> / <MetricValue label="Consumers" value={bound(view, countValue(m.consumerCount, reason(view, "consumerCount")))} /></span> : null;
      } },
    { id: "storage", label: "Storage", width: "96px", align: "right", sortKey: "storage",
      render: (view) => { const m = metricsOf(view); return m ? <MetricValue label="Storage" value={bound(view, bytesValue(m.storageSize, reason(view, "storageSize")))} /> : null; } },
  ];
  return (
    <ConsoleGrid label="Topics" columns={columns} rows={views} rowKey={(view) => view.row.fullName} rowHeight={rowHeight}
      sort={{ key: sort.column, direction: sort.direction }} onSort={(key) => onSort(key as TopicsSortColumn)} onActivate={onOpen} />
  );
}
```

Append to `console.css`:

```css
/* Console grid (spec §4.1 table behaviour) */
.bc-grid { flex: 1; min-height: 0; display: flex; flex-direction: column; border: 1px solid var(--bc-line); border-radius: 8px; background: var(--bc-panel); overflow: hidden; }
.bc-grid-head { display: grid; align-items: center; height: 32px; border-bottom: 1px solid var(--bc-line); background: var(--bc-raised); }
.bc-grid-body { flex: 1; min-height: 0; overflow: auto; }
.bc-grid-row { position: absolute; left: 0; right: 0; top: 0; display: grid; align-items: center; border-bottom: 1px solid var(--bc-line); cursor: pointer; }
.bc-grid-row:hover, .bc-grid-row:focus-visible { background: var(--bc-selected); }
.bc-grid-cell { display: flex; align-items: center; gap: 4px; padding: 0 10px; min-width: 0; overflow: hidden; white-space: nowrap; }
.bc-grid-cell[data-align="right"] { justify-content: flex-end; text-align: right; font-variant-numeric: tabular-nums; }
.bc-grid-head .bc-grid-cell { font-size: 11px; font-weight: 600; letter-spacing: .05em; text-transform: uppercase; color: var(--bc-muted); }
.bc-grid-sort { border: 0; background: transparent; padding: 0; font: inherit; color: inherit; text-transform: inherit; letter-spacing: inherit; }
.bc-topic-cell { display: flex; align-items: center; gap: 6px; min-width: 0; }
.bc-topic-name { overflow: hidden; text-overflow: ellipsis; }
.bc-star { border: 0; background: transparent; color: var(--bc-muted); padding: 0; display: inline-flex; }
.bc-star[aria-pressed="true"] { color: var(--bc-amber); }
.bc-pair { display: inline-flex; gap: 4px; align-items: center; }
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-table.test.tsx`
Expected: PASS (4 tests; counts are advisory, Ruling C2).

- [ ] **Step 5: Commit**

```bash
git add src/components/broker/console/primitives/ConsoleGrid.tsx src/components/broker/console/topics/TopicsTable.tsx \
  src/components/broker/console/__tests__/topics-table.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): virtualised topics table with idle, partial and partitions-deleted rows

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 6: Filter bar and the Topics page (names-only mode, URI paste, open through the rule)

**Files:**
- Create: `src/components/broker/console/topics/TopicsFilterBar.tsx`, `src/components/broker/console/topics/TopicsPage.tsx`
- Create: `src/components/broker/console/__tests__/topics-page.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `UseConsoleWorkspaceResult` (1c Task 8); `UseTopicSummariesResult` (Task 1); `buildRowViews`, `computeKpis`, `applyTopicsFilters` (Task 2); `TopicsHeader`, `KpiRow` (Task 4); `TopicsTable` (Task 5); `findTopic` (1c Task 1); `parseBrokerFullTopicName` (`@/lib/broker-workspace`); `snapshotAgeMs`, `formatDuration` (1c Task 3).
- Produces:
  - `TopicsFilterBar({ filters: TopicsFilters; onChange(next: TopicsFilters): void; caption: string })` — input `Filter topics`, toggle `Problems only`, select `Persistence`, toggle `Favorites only`, caption `role="status"`.
  - `TopicsPage({ workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; nowMs: number; onCreateTopic(): void })` (`div[aria-label="Topics"]`). Sentences use `.bc-sentence[data-tone]` and are at most one line each.

- [ ] **Step 1: Write the failing tests**

Create `src/components/broker/console/__tests__/topics-page.test.tsx`:

```tsx
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicSummaries } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, SUMMARIES, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); },
}));
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");
const { useTopicSummaries } = await import("@/hooks/useTopicSummaries");
const { TopicsPage } = await import("../topics/TopicsPage");

function Harness() {
  const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const scope = workspace.scope && workspace.scope.namespace ? { tenant: workspace.scope.tenant, namespace: workspace.scope.namespace } : null;
  const summaries = useTopicSummaries(workspace.connection, scope, { random: () => 0 });
  return <TopicsPage workspace={workspace} summaries={summaries} nowMs={Date.now()} onCreateTopic={() => undefined} />;
}

async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const namesOnly: TopicSummaries = {
  ...structuredClone(SUMMARIES),
  snapshot: { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "Broker stats snapshot unavailable (Forbidden): superuser required" },
  rows: SUMMARIES.rows.map((row) => (row.loadState === "partitionsDeleted" ? row : { ...row, loadState: "unknown" as const, metrics: null })),
  coverage: { total: 7, loaded: 0, partial: 0, idle: 0, unknown: 6, partitionsDeleted: 1 },
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});
afterEach(() => { vi.useRealTimers(); });

describe("TopicsPage", () => {
  it("background refresh ticks and opening a row issue no loading command (Invariant 9)", async () => {
    render(<Harness />);
    await flush();
    for (let tick = 0; tick < 3; tick += 1) await flush(15_000);
    expect(ipc.calls.filter((call) => call.command === "broker_get_topic_summaries").length).toBeGreaterThanOrEqual(4);
    expect(screen.getByRole("article", { name: "Topics" })).toHaveTextContent("loaded 4/7");
    fireEvent.click(document.querySelector('[data-topic="persistent://public/p1/orders"]')!);
    await flush();
    expect(ipc.calls.at(-1)?.command).toBe("broker_open_topic");
    expect(ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);
    // Persistence (`db_*` app_kv) is not a Broker command and is `unclassified`; classify the broker_* calls only.
    expect(ipc.calls.filter((call) => call.command.startsWith("broker_")).every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
  });

  it("an_unavailable_snapshot_renders_names_only_with_one_sentence", async () => {
    ipc.handlers.broker_get_topic_summaries = () => envelope(structuredClone(namesOnly));
    render(<Harness />);
    await flush();
    expect(screen.getAllByText("Showing names only: this credential cannot read the broker's stats snapshot.")).toHaveLength(1);
    const orders = document.querySelector('[data-topic="persistent://public/p1/orders"]')!;
    expect(orders).toHaveTextContent("unknown");
    expect(orders).not.toHaveTextContent(/\d/);
    expect(screen.getByRole("article", { name: "In msg/s" })).toHaveTextContent("—");
  });

  it("a_pasted_uri_is_verified_from_lists_then_opened_through_the_rule", async () => {
    ipc.handlers.broker_find_topic = (args) => envelope({ fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, exists: args.topic === "remote", partitioned: false, partitionsListed: 0 });
    render(<Harness />);
    await flush();
    const filter = screen.getByRole("textbox", { name: "Filter topics" });
    fireEvent.change(filter, { target: { value: "persistent://public/default/missing" } });
    fireEvent.click(screen.getByRole("button", { name: "Open persistent://public/default/missing" }));
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("No topic named persistent://public/default/missing exists.");
    expect(ipc.calls.some((call) => call.command === "broker_open_topic")).toBe(false);
    fireEvent.change(filter, { target: { value: "persistent://public/default/remote" } });
    fireEvent.click(screen.getByRole("button", { name: "Open persistent://public/default/remote" }));
    await flush();
    const find = ipc.calls.filter((call) => call.command === "broker_find_topic").at(-1)!;
    expect(find.args).toMatchObject({ tenant: "public", namespace: "default", topic: "remote", persistent: true });
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { tenant: "public", namespace: "default", topic: "remote", confirmed: false } });
  });

  it("sorts by a metric column and reports coverage", async () => {
    render(<Harness />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Backlog" }));
    expect(screen.getByRole("status")).toHaveTextContent("Sorted by backlog within loaded 4/7");
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    expect(screen.getByRole("status")).toHaveTextContent("Problems within loaded 4/7 · sorted by backlog");
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-page.test.tsx`
Expected: FAIL — module `../topics/TopicsPage` not found.

- [ ] **Step 2: Implement**

Create `src/components/broker/console/topics/TopicsFilterBar.tsx`:

```tsx
import { Star } from "lucide-react";
import type { TopicsFilters } from "@/lib/broker-console/workspace-state";
import { ConsoleSelect } from "../primitives/ConsoleSelect";

const KINDS = [
  { value: "all", label: "All kinds" },
  { value: "persistent", label: "Persistent" },
  { value: "non-persistent", label: "Non-persistent" },
];

export function TopicsFilterBar({ filters, onChange, caption }: { filters: TopicsFilters; onChange(next: TopicsFilters): void; caption: string }) {
  return (
    <div className="bc-filter-bar">
      <input className="bc-input" aria-label="Filter topics" placeholder="Filter or paste a topic URI" value={filters.text}
        onChange={(event) => onChange({ ...filters, text: event.target.value })} />
      <button type="button" className="bc-chip" aria-pressed={filters.problemsOnly} onClick={() => onChange({ ...filters, problemsOnly: !filters.problemsOnly })}>Problems only</button>
      <ConsoleSelect label="Persistence" value={filters.kind} options={KINDS} onChange={(kind) => onChange({ ...filters, kind: kind as TopicsFilters["kind"] })} />
      <button type="button" className="bc-chip" aria-label="Favorites only" aria-pressed={filters.favoritesOnly} onClick={() => onChange({ ...filters, favoritesOnly: !filters.favoritesOnly })}>
        <Star size={13} aria-hidden="true" fill={filters.favoritesOnly ? "currentColor" : "none"} />
      </button>
      <span className="bc-caption" role="status">{caption}</span>
    </div>
  );
}
```

Create `src/components/broker/console/topics/TopicsPage.tsx`:

```tsx
import { useMemo, useState } from "react";
import type { UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import type { UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { findTopic } from "@/lib/broker-console-client";
import { parseBrokerFullTopicName } from "@/lib/broker-workspace";
import { applyTopicsFilters, buildRowViews, computeKpis } from "@/lib/broker-console/topics-view";
import { formatDuration, snapshotAgeMs } from "@/lib/broker-console/values";
import type { TopicsFilters, TopicsSortColumn } from "@/lib/broker-console/workspace-state";
import { InfoTip } from "../primitives/InfoTip";
import { KpiRow } from "./KpiRow";
import { TopicsFilterBar } from "./TopicsFilterBar";
import { TopicsHeader } from "./TopicsHeader";
import { TopicsTable } from "./TopicsTable";

type Line = { tone: "red" | "amber" | "grey"; text: string; info?: string };

export function TopicsPage({ workspace, summaries, nowMs, onCreateTopic }: {
  workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; nowMs: number; onCreateTopic(): void;
}) {
  const { connection, scope } = workspace;
  const [uriMessage, setUriMessage] = useState<string | null>(null);
  const [verifying, setVerifying] = useState(false);
  const favorites = useMemo(() => new Set(workspace.favorites.map((ref) => ref.fullName)), [workspace.favorites]);
  const views = useMemo(() => (summaries.data ? buildRowViews(summaries.data, summaries.topicSamples, favorites, nowMs) : []), [summaries.data, summaries.topicSamples, favorites, nowMs]);

  if (!connection || !scope) {
    return (
      <div className="bc-page" aria-label="Topics">
        <p className="bc-sentence" data-tone="grey">Choose a connection to see its topics.</p>
        <button type="button" className="bc-button" onClick={() => workspace.setDestination("connections")}>Open Connections</button>
      </div>
    );
  }

  const query = applyTopicsFilters(views, scope.filters);
  const kpis = computeKpis(views);
  const open = (fullName: string) => { const target = parseBrokerFullTopicName(connection, fullName); if (target) void workspace.openTopic(target); };
  const setFilters = (filters: TopicsFilters) => { setUriMessage(null); workspace.setScope({ filters }); };
  const onSort = (column: TopicsSortColumn) => {
    const current = scope.filters.sort;
    const direction = current.column === column ? (current.direction === "asc" ? "desc" : "asc") : column === "name" ? "asc" : "desc";
    setFilters({ ...scope.filters, sort: { column, direction } });
  };
  async function verifyUri() {
    const uri = query.uri;
    if (!uri || !connection) return;
    setVerifying(true);
    setUriMessage(null);
    try {
      const result = await findTopic(connection.id, { tenant: uri.tenant, namespace: uri.namespace, topic: uri.topic, persistent: uri.persistent });
      if (result.data?.exists) open(uri.fullName);
      else setUriMessage(result.error ? `Could not verify ${uri.fullName}: ${result.error.message}` : `No topic named ${uri.fullName} exists.`);
    } catch (error) {
      setUriMessage(`Could not verify ${uri.fullName}: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      setVerifying(false);
    }
  }

  const lines: Line[] = [];
  const data = summaries.data;
  if (!scope.namespace) lines.push({ tone: "grey", text: "Choose a namespace." });
  if (!data && summaries.error) lines.push({ tone: "red", text: summaries.error });
  if (summaries.autoRefresh === "stoppedAuth") lines.push({ tone: "red", text: `Auto-refresh stopped: ${summaries.error ?? "access was denied"}.` });
  if (data?.snapshot.state === "unavailable") {
    lines.push({
      tone: "amber",
      text: data.snapshot.status === "unknown" ? "Showing names only: the broker's stats snapshot is unavailable." : "Showing names only: this credential cannot read the broker's stats snapshot.",
      info: data.snapshot.reason,
    });
  } else if (data?.snapshot.state === "available") {
    const age = snapshotAgeMs(data.snapshot, nowMs);
    if (age !== null && age > data.statsUpdateFrequency.seconds * 1000) lines.push({ tone: "amber", text: `Showing names only: the snapshot is ${formatDuration(age)} old.` });
  }
  for (const warning of summaries.warnings) lines.push({ tone: "grey", text: warning });
  if (data && data.rows.length === 0) lines.push({ tone: "grey", text: `No topics in ${scope.tenant}/${scope.namespace}.` });

  return (
    <div className="bc-page" aria-label="Topics">
      <TopicsHeader connection={connection} tenant={scope.tenant} namespace={scope.namespace}
        onScope={(tenant, namespace) => workspace.setScope({ tenant, namespace })} observedAtMs={summaries.observedAtMs}
        nowMs={nowMs} refreshing={summaries.refreshing} onRefresh={summaries.refresh} onCreateTopic={onCreateTopic} />
      {data && <KpiRow kpis={kpis} frequency={data.statsUpdateFrequency} rateChangedAtMs={summaries.rateChangedAtMs} nowMs={nowMs} />}
      <TopicsFilterBar filters={scope.filters} onChange={setFilters} caption={query.caption} />
      {lines.map((line) => (
        <p key={line.text} className="bc-sentence" data-tone={line.tone}>{line.text}{line.info && <InfoTip label="Reason">{line.info}</InfoTip>}</p>
      ))}
      {query.uri && query.views.length === 0 && (
        <div className="bc-uri-open">
          <button type="button" className="bc-button" disabled={verifying} onClick={() => void verifyUri()}>Open {query.uri.fullName}</button>
          {uriMessage && <p className="bc-sentence" data-tone="red" role="alert">{uriMessage}</p>}
        </div>
      )}
      <TopicsTable views={query.views} sort={scope.filters.sort} onSort={onSort} onOpen={(view) => open(view.row.fullName)}
        onToggleFavorite={(view) => { const target = parseBrokerFullTopicName(connection, view.row.fullName); if (target) workspace.toggleFavorite(target); }}
        rowHeight={workspace.density === "comfortable" ? 44 : 36} />
    </div>
  );
}
```

Append to `console.css`:

```css
.bc-filter-bar { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.bc-input { height: 28px; min-width: 220px; flex: 1 1 260px; max-width: 420px; padding: 0 10px; border-radius: 6px; border: 1px solid var(--bc-line); background: var(--bc-raised); color: var(--bc-text); font-size: 13px; }
.bc-chip { height: 28px; padding: 0 10px; border-radius: 14px; border: 1px solid var(--bc-line); background: transparent; font-size: 12px; display: inline-flex; align-items: center; gap: 4px; }
.bc-chip[aria-pressed="true"] { background: var(--bc-selected); border-color: var(--bc-brand); }
.bc-caption { margin-left: auto; color: var(--bc-muted); font-size: 12px; }
.bc-uri-open { display: flex; align-items: center; gap: 8px; }
```

- [ ] **Step 3: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/topics-page.test.tsx`
Expected: PASS (4 tests).

- [ ] **Step 4: Commit**

```bash
git add src/components/broker/console/topics/TopicsFilterBar.tsx src/components/broker/console/topics/TopicsPage.tsx \
  src/components/broker/console/__tests__/topics-page.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): topics page with names-only mode, URI verification and coverage captions

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---
### Task 7: The Subscriptions ranking page (§4.5)

**Files:**
- Create: `src/lib/broker-console/subscription-ranking.ts`
- Create: `src/components/broker/console/subscriptions/SubscriptionsPage.tsx`
- Create: `src/lib/broker-console/__tests__/subscription-ranking.test.ts`, `src/components/broker/console/__tests__/subscriptions-page.test.tsx`

**Interfaces:**
- Consumes: `TopicSummaries`, `SummarySubscription`, `TopicSummaryRow`; `effectiveLoadState`, `carriesMetrics`, `snapshotAgeMs`, `formatDuration`, value helpers including `lowerBoundValue`; `isGrowing`, `BacklogSample`, `subscriptionSampleKey` (`topics-view.ts`, Tasks 1–2); `ConsoleGrid`; `UseConsoleWorkspaceResult`; `UseTopicSummariesResult`.
- Produces:
  - `type SubscriptionStatus = "red" | "amber" | "green"`.
  - `subscriptionStatus(input: { subscription: SummarySubscription; growing: boolean; ageMs: number | null; thresholdMs: number; blocked: boolean | null }): { status: SubscriptionStatus; reasons: string[] }` — red only for a measured block; amber for no consumers with backlog > 0, growing backlog, or a measured age above the threshold; a non-zero backlog alone is never red; an unmeasured age never decides.
  - `interface RankedSubscription { key: string; topic: TopicSummaryRow; subscription: SummarySubscription; status: SubscriptionStatus; reasons: string[]; samples: BacklogSample[] }`.
  - `rankSubscriptions(summaries: TopicSummaries, subscriptionSamples: ReadonlyMap<string, BacklogSample[]>, nowMs: number, thresholdMs: number): { rows: RankedSubscription[]; loadedTopics: number; totalTopics: number; ageMeasured: number }`.
  - `subscriptionsCaption(result: { rows: RankedSubscription[]; loadedTopics: number; totalTopics: number; ageMeasured: number }, snapshotAge: number | null): string` — `"Loaded X/Y topics · snapshot Ns old · age measured M/N"` (the age part only while some rows lack it).
  - `SubscriptionsPage({ workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; nowMs: number })` — a subscription of a `partial` topic shows its backlog, out rate and consumer count through `lowerBoundValue` (`≥`, `data-value-state="lowerBound"`; Ledger G2, final review M6).

- [ ] **Step 1: Write the failing tests**

Create `src/lib/broker-console/__tests__/subscription-ranking.test.ts`:

```ts
import { describe, expect, it } from "vitest";
import type { SummarySubscription } from "@penguin/broker-contracts";
import { SUMMARIES } from "@/test/console-fixtures";
import { rankSubscriptions, subscriptionStatus, subscriptionsCaption } from "../subscription-ranking";

const sub = (patch: Partial<SummarySubscription>): SummarySubscription => ({ name: "s", subType: { state: "named", name: "Shared" }, msgBacklog: 0, msgRateOut: 0, consumerCount: 1, ...patch });
const status = (patch: Partial<SummarySubscription>, extra: Partial<{ growing: boolean; ageMs: number | null; blocked: boolean | null }> = {}) =>
  subscriptionStatus({ subscription: sub(patch), growing: false, ageMs: null, thresholdMs: 300_000, blocked: null, ...extra });
const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;

describe("§4.5 status rules", () => {
  it("never calls a non-zero backlog alone red", () => {
    expect(status({ msgBacklog: 10_000, consumerCount: 3 }).status).toBe("green");
  });
  it("is amber for no consumers with a backlog, a growing backlog, or a measured old age", () => {
    expect(status({ msgBacklog: 5, consumerCount: 0 })).toEqual({ status: "amber", reasons: ["No consumers with a backlog"] });
    expect(status({ msgBacklog: 0, consumerCount: 0 }).status).toBe("green");
    expect(status({ msgBacklog: 5 }, { growing: true }).reasons).toEqual(["Backlog growing this session"]);
    expect(status({ msgBacklog: 5 }, { ageMs: 301_000 }).reasons).toEqual(["Oldest backlog older than 5 min"]);
    expect(status({ msgBacklog: 5 }, { ageMs: null }).status).toBe("green");
  });
  it("is red only for a measured block", () => {
    expect(status({}, { blocked: true }).status).toBe("red");
    expect(status({ consumerCount: null }, { blocked: null }).status).toBe("green");
  });
});

describe("ranking", () => {
  it("ranks loaded topics' subscriptions red, amber, green then by backlog", () => {
    const result = rankSubscriptions(SUMMARIES, new Map(), fresh, 300_000);
    expect(result.rows.map((row) => `${row.topic.shortName}/${row.subscription.name}:${row.status}`)).toEqual([
      "orders/billing:amber", "events/s:green", "orders/audit:green", "no-publishers/x:green",
    ]);
    expect(result.loadedTopics).toBe(4);
    expect(result.totalTopics).toBe(7);
    expect(result.ageMeasured).toBe(0);
    expect(subscriptionsCaption(result, 12_000)).toBe("Loaded 4/7 topics · snapshot 12 s old · age measured 0/4");
  });
});
```

Create `src/components/broker/console/__tests__/subscriptions-page.test.tsx`:

```tsx
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicSummaries } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, SUMMARIES, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");
const { useTopicSummaries } = await import("@/hooks/useTopicSummaries");
const { SubscriptionsPage } = await import("../subscriptions/SubscriptionsPage");

function Harness() {
  const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const summaries = useTopicSummaries(workspace.connection, workspace.scope, { random: () => 0 });
  return <SubscriptionsPage workspace={workspace} summaries={summaries} nowMs={Date.now()} />;
}
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:12Z"));
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});
afterEach(() => { vi.useRealTimers(); });

describe("SubscriptionsPage (spec §4.5)", () => {
  it("shows problems only by default, states coverage and opens the topic's Subscriptions tab", async () => {
    render(<Harness />);
    await flush();
    expect(screen.getByRole("button", { name: "Problems only" })).toHaveAttribute("aria-pressed", "true");
    const rows = () => screen.getAllByRole("row").filter((row) => row.hasAttribute("data-topic"));
    expect(rows()).toHaveLength(1);
    expect(rows()[0]).toHaveTextContent("billing");
    expect(rows()[0]).toHaveTextContent("No consumers with a backlog");
    expect(screen.getByRole("status")).toHaveTextContent("Loaded 4/7 topics · snapshot 12 s old · age measured 0/4");
    expect(within(rows()[0]).getAllByText("—").length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    expect(rows()).toHaveLength(4);
    fireEvent.click(rows()[0]);
    await flush();
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { topic: "orders" } });
    expect(ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);
  });

  it("subscriptions_page_ranks_only_loaded_topics_and_says_so", async () => {
    const namesOnly: TopicSummaries = {
      ...structuredClone(SUMMARIES),
      snapshot: { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "superuser required" },
      rows: SUMMARIES.rows.map((row) => (row.loadState === "partitionsDeleted" ? row : { ...row, loadState: "unknown" as const, metrics: null })),
      coverage: { total: 7, loaded: 0, partial: 0, idle: 0, unknown: 6, partitionsDeleted: 1 },
    };
    ipc.handlers.broker_get_topic_summaries = () => envelope(namesOnly);
    render(<Harness />);
    await flush();
    expect(screen.getAllByText("Nothing to rank: this credential cannot read the broker's stats snapshot.")).toHaveLength(1);
    expect(screen.getAllByRole("row").filter((row) => row.hasAttribute("data-topic"))).toHaveLength(0);
  });

  it("shows a partly loaded topic's subscription metrics as lower bounds (Ledger G2)", async () => {
    const partial: TopicSummaries = {
      ...structuredClone(SUMMARIES),
      rows: SUMMARIES.rows.map((row) => (row.shortName === "orders" ? { ...row, partitioned: true, partitionsListed: 2, loadState: "partial" as const, metrics: { ...row.metrics!, partitionsLoaded: 1 } } : row)),
    };
    ipc.handlers.broker_get_topic_summaries = () => envelope(partial);
    render(<Harness />);
    await flush();
    const billing = screen.getAllByRole("row").filter((row) => row.hasAttribute("data-topic")).find((row) => row.textContent?.includes("billing"))!;
    expect(billing).toHaveTextContent("≥ 14");
    expect(billing).not.toHaveTextContent("≈");
    expect(billing.querySelectorAll('[data-value-state="lowerBound"]').length).toBeGreaterThanOrEqual(2);
  });
});
```

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/subscription-ranking.test.ts src/components/broker/console/__tests__/subscriptions-page.test.tsx`
Expected: FAIL — modules not found.

- [ ] **Step 2: Implement the ranking**

Create `src/lib/broker-console/subscription-ranking.ts`:

```ts
// Spec §4.5. Source: the summary snapshot only (Invariant 9), so the ranking
// covers loaded topics' subscriptions; backlog age, delivered-not-acked and
// blocked are not in the snapshot and are "not measured" here. Backlog is the
// broker's msgBacklog, so these rules compare entries for batched topics.
import type { SummarySubscription, TopicSummaries, TopicSummaryRow } from "@penguin/broker-contracts";
import { isGrowing, subscriptionSampleKey, type BacklogSample } from "./topics-view";
import { carriesMetrics, effectiveLoadState, formatDuration } from "./values";

export type SubscriptionStatus = "red" | "amber" | "green";

export function subscriptionStatus(input: { subscription: SummarySubscription; growing: boolean; ageMs: number | null; thresholdMs: number; blocked: boolean | null }): { status: SubscriptionStatus; reasons: string[] } {
  if (input.blocked === true) return { status: "red", reasons: ["Blocked: the broker stopped delivering to a consumer"] };
  const reasons: string[] = [];
  if (input.subscription.consumerCount === 0 && (input.subscription.msgBacklog ?? 0) > 0) reasons.push("No consumers with a backlog");
  if (input.growing) reasons.push("Backlog growing this session");
  if (input.ageMs !== null && input.ageMs > input.thresholdMs) reasons.push(`Oldest backlog older than ${formatDuration(input.thresholdMs)}`);
  return { status: reasons.length ? "amber" : "green", reasons };
}

export interface RankedSubscription { key: string; topic: TopicSummaryRow; subscription: SummarySubscription; status: SubscriptionStatus; reasons: string[]; samples: BacklogSample[] }

const ORDER: Record<SubscriptionStatus, number> = { red: 0, amber: 1, green: 2 };

export function rankSubscriptions(summaries: TopicSummaries, subscriptionSamples: ReadonlyMap<string, BacklogSample[]>, nowMs: number, thresholdMs: number) {
  const rows: RankedSubscription[] = [];
  let loadedTopics = 0;
  for (const topic of summaries.rows) {
    const state = effectiveLoadState(topic, summaries.snapshot, summaries.statsUpdateFrequency, nowMs);
    if (!carriesMetrics(state) || !topic.metrics) continue;
    loadedTopics += 1;
    for (const subscription of topic.metrics.subscriptions ?? []) {
      const key = subscriptionSampleKey(topic.fullName, subscription.name);
      const samples = subscriptionSamples.get(key) ?? [];
      const verdict = subscriptionStatus({ subscription, growing: isGrowing(samples), ageMs: null, thresholdMs, blocked: null });
      rows.push({ key, topic, subscription, samples, ...verdict });
    }
  }
  rows.sort((a, b) => ORDER[a.status] - ORDER[b.status]
    || (b.subscription.msgBacklog ?? -1) - (a.subscription.msgBacklog ?? -1)
    || a.topic.fullName.localeCompare(b.topic.fullName)
    || a.subscription.name.localeCompare(b.subscription.name));
  return { rows, loadedTopics, totalTopics: summaries.rows.length, ageMeasured: 0 };
}

export function subscriptionsCaption(result: { rows: RankedSubscription[]; loadedTopics: number; totalTopics: number; ageMeasured: number }, snapshotAge: number | null): string {
  const parts = [`Loaded ${result.loadedTopics}/${result.totalTopics} topics`];
  if (snapshotAge !== null) parts.push(`snapshot ${formatDuration(snapshotAge)} old`);
  if (result.ageMeasured < result.rows.length) parts.push(`age measured ${result.ageMeasured}/${result.rows.length}`);
  return parts.join(" · ");
}
```

- [ ] **Step 3: Implement the page**

Create `src/components/broker/console/subscriptions/SubscriptionsPage.tsx`:

```tsx
import { useMemo } from "react";
import type { UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import type { UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { parseBrokerFullTopicName } from "@/lib/broker-workspace";
import { rankSubscriptions, subscriptionsCaption, type RankedSubscription } from "@/lib/broker-console/subscription-ranking";
import { BACKLOG_INFO, NOT_MEASURED_REASON, backlogValue, countValue, lowerBoundValue, rateValue, snapshotAgeMs, type DisplayValue } from "@/lib/broker-console/values";
import type { WorkspaceTab } from "@/lib/broker-console/workspace-state";
import { ConsoleGrid, type GridColumn } from "../primitives/ConsoleGrid";
import { InfoTip } from "../primitives/InfoTip";
import { MetricValue } from "../primitives/MetricValue";
import { Sparkline } from "../primitives/Sparkline";
import { StateBadge } from "../primitives/StateBadge";

const TONE = { red: "red", amber: "amber", green: "green" } as const;
const subTypeLabel = (row: RankedSubscription) => (row.subscription.subType.state === "named" ? row.subscription.subType.name : row.subscription.subType.state === "unset" ? "None" : "—");

export function SubscriptionsPage({ workspace, summaries, nowMs }: { workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; nowMs: number }) {
  const { connection, scope } = workspace;
  const ranking = useMemo(() => (summaries.data ? rankSubscriptions(summaries.data, summaries.subscriptionSamples, nowMs, workspace.ageThresholdMs) : null), [summaries.data, summaries.subscriptionSamples, nowMs, workspace.ageThresholdMs]);
  if (!connection || !scope) return <div className="bc-page" aria-label="Subscriptions"><p className="bc-sentence" data-tone="grey">Choose a connection to rank its subscriptions.</p></div>;
  const problemsOnly = scope.subscriptionsProblemsOnly;
  const rows = (ranking?.rows ?? []).filter((row) => !problemsOnly || row.status !== "green");
  const open = (row: RankedSubscription, tab: WorkspaceTab) => {
    const target = parseBrokerFullTopicName(connection, row.topic.fullName);
    if (target) void workspace.openTopic(target, { tab });
  };
  const snapshot = summaries.data?.snapshot;
  // Ledger G2: a partly loaded topic's subscription figures cover only its loaded partitions.
  const bound = (row: RankedSubscription, value: DisplayValue) => (row.topic.loadState === "partial" ? lowerBoundValue(value) : value);
  const columns: GridColumn<RankedSubscription>[] = [
    { id: "topic", label: "Topic", width: "minmax(160px, 1.4fr)", render: (row) => <span className="bc-mono" title={row.topic.fullName}>{row.topic.shortName}</span> },
    { id: "subscription", label: "Subscription", width: "minmax(140px, 1.2fr)", render: (row) => <span className="bc-mono">{row.subscription.name}</span> },
    { id: "type", label: "Type", width: "90px", render: (row) => subTypeLabel(row) },
    { id: "backlog", label: "Backlog", width: "100px", align: "right", info: BACKLOG_INFO, render: (row) => <MetricValue label="Backlog" value={bound(row, backlogValue(row.subscription.msgBacklog))} /> },
    { id: "trend", label: "Trend", width: "84px", render: (row) => <Sparkline label="Backlog trend" samples={row.samples} /> },
    { id: "age", label: "Oldest unconsumed", width: "120px", align: "right", render: () => <MetricValue label="Oldest unconsumed" value={{ kind: "unavailable", reason: NOT_MEASURED_REASON }} /> },
    { id: "out", label: "Out msg/s", width: "88px", align: "right", render: (row) => <MetricValue label="Out msg/s" value={bound(row, rateValue(row.subscription.msgRateOut))} /> },
    { id: "unacked", label: "Delivered-not-acked", width: "130px", align: "right", render: () => <MetricValue label="Delivered-not-acked" value={{ kind: "unavailable", reason: NOT_MEASURED_REASON }} /> },
    { id: "consumers", label: "Consumers", width: "90px", align: "right", render: (row) => <MetricValue label="Consumers" value={bound(row, countValue(row.subscription.consumerCount, "The snapshot omits this subscription's consumers."))} /> },
    { id: "status", label: "Status", width: "minmax(160px, 1.2fr)", render: (row) => (
      <span className="bc-status-cell">
        <StateBadge tone={TONE[row.status]}>{row.status === "green" ? "ok" : row.status === "amber" ? "warning" : "blocked"}</StateBadge>
        {row.reasons[0] && <span className="bc-reason">{row.reasons[0]}</span>}
        <button type="button" className="bc-button" data-variant="ghost" aria-label={`View backlog messages for ${row.subscription.name}`}
          onClick={(event) => { event.stopPropagation(); open(row, "messages"); }}>View backlog messages</button>
      </span>
    ) },
  ];
  return (
    <div className="bc-page" aria-label="Subscriptions">
      <div className="bc-page-header">
        <h1 className="bc-page-title">Subscriptions <span className="bc-mono">{scope.tenant}/{scope.namespace}</span></h1>
        <button type="button" className="bc-chip" aria-pressed={problemsOnly} onClick={() => workspace.setScope({ subscriptionsProblemsOnly: !problemsOnly })}>Problems only</button>
        {ranking && <span className="bc-caption" role="status">{subscriptionsCaption(ranking, snapshot ? snapshotAgeMs(snapshot, nowMs) : null)}</span>}
      </div>
      {snapshot?.state === "unavailable" && (
        <p className="bc-sentence" data-tone="amber">
          {snapshot.status === "unknown" ? "Nothing to rank: the broker's stats snapshot is unavailable." : "Nothing to rank: this credential cannot read the broker's stats snapshot."}
          <InfoTip label="Reason">{snapshot.reason}</InfoTip>
        </p>
      )}
      {summaries.error && !summaries.data && <p className="bc-sentence" data-tone="red">{summaries.error}</p>}
      <ConsoleGrid label="Subscriptions" columns={columns} rows={rows} rowKey={(row) => row.key} rowHeight={workspace.density === "comfortable" ? 44 : 36}
        onActivate={(row) => open(row, "subscriptions")}
        empty={ranking && snapshot?.state === "available" ? <p className="bc-sentence" data-tone="grey" style={{ padding: 12 }}>{problemsOnly ? "No problem subscriptions in loaded topics." : "No subscriptions in loaded topics."}</p> : null} />
    </div>
  );
}
```

Append to `console.css`:

```css
/* Subscriptions page (spec §4.5) */
.bc-page-title { font-size: 15px; font-weight: 600; margin: 0; display: flex; gap: 8px; align-items: baseline; }
.bc-page-title .bc-mono { font-size: 12px; color: var(--bc-muted); font-weight: 400; }
.bc-status-cell { display: flex; align-items: center; gap: 6px; min-width: 0; }
.bc-reason { color: var(--bc-muted); font-size: 12px; overflow: hidden; text-overflow: ellipsis; }
```

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test:ui -- src/lib/broker-console/__tests__/subscription-ranking.test.ts src/components/broker/console/__tests__/subscriptions-page.test.tsx`
Expected: PASS (7 tests; counts are advisory, Ruling C2).

- [ ] **Step 5: Commit**

```bash
git add src/lib/broker-console/subscription-ranking.ts src/components/broker/console/subscriptions/SubscriptionsPage.tsx \
  src/lib/broker-console/__tests__/subscription-ranking.test.ts src/components/broker/console/__tests__/subscriptions-page.test.tsx \
  src/components/broker/console/console.css
git commit -m "feat(broker-ui): subscriptions ranking page with §4.5 status rules and coverage caption

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

### Task 8: ⌘K across namespaces with a lazily warmed name index

**Files:**
- Create: `src/hooks/useNamespaceNameIndex.ts`
- Create: `src/components/broker/console/palette/ConsolePalette.tsx`
- Create: `src/components/broker/console/__tests__/console-palette.test.tsx`
- Modify: `src/components/broker/console/console.css` (append)

**Interfaces:**
- Consumes: `listTenants`, `listNamespaces` (`@/lib/broker-client`); `listTopicNames`, `findTopic` (1c Task 1); `parseTopicUri` (Task 2); `parseBrokerFullTopicName`; `Dialog`, `DialogContent`, `DialogTitle` (`@/components/ui/dialog`); `UseConsoleWorkspaceResult`, `UseTopicSummariesResult`.
- Produces:
  - `MAX_INDEXED_NAMESPACES = 100`, `NAME_INDEX_TTL_MS = 300_000`; `useNamespaceNameIndex(connection: BrokerConnection | null, enabled: boolean, current: { tenant: string; namespace: string } | null): { names: TopicName[]; warming: boolean; namespacesIndexed: number; error: string | null }` — name-only, cached per connection identity; a **complete** index is reused for five minutes (so a topic created elsewhere appears after at most one TTL), while a failed or partial build (a list error, or a list carrying a coverage warning) is shown with one sentence and **never cached**, so the next palette open retries (review 1d M5).
  - `ConsolePalette({ workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; onClose(): void; onRefresh(): void })` — `Dialog` labelled `Broker command palette`, input `role="combobox"` labelled `Search topics and commands`, results `role="listbox"`. The palette is a modal `Dialog` (`aria-modal="true"`): Escape closes it alone, because 1c's drawer and open confirm yield Escape to any modal dialog (final review I2/M8).

- [ ] **Step 1: Write the failing test**

Create `src/components/broker/console/__tests__/console-palette.test.tsx`:

```tsx
import { act, fireEvent, render, screen } from "@testing-library/react";
import { useCallback, useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { CONNECTION, OPEN_CONFIRM, defaultHandlers, envelope } from "@/test/console-fixtures";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";
import { OpenConfirmDialog } from "../shell/OpenConfirmDialog";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");
const { useTopicSummaries } = await import("@/hooks/useTopicSummaries");
const { resetNamespaceNameIndexForTests } = await import("@/hooks/useNamespaceNameIndex");
const { ConsolePalette } = await import("../palette/ConsolePalette");

const onClose = vi.fn();
function Harness() {
  const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const summaries = useTopicSummaries(workspace.connection, workspace.scope, { random: () => 0 });
  return <ConsolePalette workspace={workspace} summaries={summaries} onClose={onClose} onRefresh={summaries.refresh} />;
}
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  resetNamespaceNameIndexForTests();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers({
    broker_list_topic_names: (args) => envelope(args.namespace === "default"
      ? [{ fullName: "persistent://public/default/payments", shortName: "payments", persistent: true, partitioned: false }]
      : []),
  });
});
afterEach(() => { vi.useRealTimers(); onClose.mockReset(); });

describe("ConsolePalette (spec §3)", () => {
  it("finds topics in the current namespace and, after warming, in other namespaces", async () => {
    render(<Harness />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", { name: "Search topics and commands" });
    fireEvent.change(input, { target: { value: "ordr" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/p1\/orders/ })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/default\/payments/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { namespace: "default", topic: "payments", confirmed: false } });
    expect(onClose).toHaveBeenCalled();
  });

  it("palette_uri_paste_uses_only_lists_and_the_open_rule", async () => {
    ipc.handlers.broker_find_topic = (args) => envelope({ fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, exists: args.topic === "known", partitioned: false, partitionsListed: 0 });
    render(<Harness />);
    await flush();
    const input = screen.getByRole("combobox", { name: "Search topics and commands" });
    fireEvent.change(input, { target: { value: "persistent://other/ns/nothing" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("No topic named persistent://other/ns/nothing exists.");
    fireEvent.change(input, { target: { value: "persistent://other/ns/known" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { tenant: "other", namespace: "ns", topic: "known" } });
    // Persistence (`db_*` app_kv) is not a Broker command and is `unclassified`; classify the broker_* calls only.
    expect(ipc.calls.filter((call) => call.command.startsWith("broker_")).every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
  });

  it("a palette reopened while the index is warming sees the build finish (re-review R2)", async () => {
    ipc.handlers.broker_list_topic_names = (args) => new Promise((resolve) => setTimeout(() => resolve(envelope(args.namespace === "default"
      ? [{ fullName: "persistent://public/default/payments", shortName: "payments", persistent: true, partitioned: false }] : [])), 5_000));
    const first = render(<Harness />);
    await flush();
    expect(screen.getByText(/Indexing other namespaces/)).toBeInTheDocument();
    first.unmount();
    render(<Harness />);
    await flush();
    expect(screen.getByText(/Indexing other namespaces/)).toBeInTheDocument();
    await flush(5_000);
    await flush();
    expect(screen.queryByText(/Indexing other namespaces/)).toBeNull();
    fireEvent.change(screen.getByRole("combobox", { name: "Search topics and commands" }), { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/default\/payments/ })).toBeInTheDocument();
  });

  it("Escape closes only the palette: an open drawer and a pending open confirm stay (final review M8)", async () => {
    // 1c's drawer and confirm yield Escape to any [aria-modal="true"] dialog (final review I2);
    // the palette is a modal Dialog opened after them, the order a real session has.
    const onCancel = vi.fn();
    const pending = { key: "idle", tab: "overview", scrollTop: 0, status: { state: "confirm", result: OPEN_CONFIRM },
      target: { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/idle", tenant: "public", namespace: "p1", shortName: "idle", persistent: true } } as ConsoleTabView;
    function Layers() {
      const [drawer, setDrawer] = useState(true);
      const [palette, setPalette] = useState(false);
      const closeDrawer = useCallback(() => setDrawer(false), []);
      return (
        <div className="broker-console">
          <button type="button" onClick={() => setPalette(true)}>Palette</button>
          <OpenConfirmDialog pending={pending} onConfirm={vi.fn()} onCancel={onCancel} />
          <ConsoleDrawer open={drawer} title="Send to orders" expanded={false} onExpandedChange={vi.fn()} onClose={closeDrawer}>Body</ConsoleDrawer>
          {palette && <Harness />}
        </div>
      );
    }
    render(<Layers />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Palette" }));
    await flush();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search topics and commands" }), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "Open idle?" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
  });

  it("a failed index is shown once and retried on the next open, never cached", async () => {
    let failing = true;
    ipc.handlers.broker_list_topic_names = (args) => (failing && args.namespace === "default"
      ? { source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "SOURCE_UNAVAILABLE", message: "list failed", retryable: true } }
      : envelope(args.namespace === "default" ? [{ fullName: "persistent://public/default/payments", shortName: "payments", persistent: true, partitioned: false }] : []));
    const first = render(<Harness />);
    await flush();
    await flush();
    expect(screen.getByText(/Some namespaces were not indexed: list failed/)).toBeInTheDocument();
    first.unmount();
    failing = false;
    render(<Harness />);
    await flush();
    await flush();
    fireEvent.change(screen.getByRole("combobox", { name: "Search topics and commands" }), { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/default\/payments/ })).toBeInTheDocument();
  });
});
```

Run: `pnpm test:ui -- src/components/broker/console/__tests__/console-palette.test.tsx`
Expected: FAIL — module not found.

- [ ] **Step 2: Implement the name index**

Create `src/hooks/useNamespaceNameIndex.ts`:

```ts
// ⌘K's lazily warmed, name-only index of other namespaces (spec §3). It
// issues only the tenant, namespace and topic-list reads (non-loading), one
// namespace at a time, and is cached per connection identity for the app
// session so reopening the palette does not re-read anything.
import { useEffect, useState } from "react";
import type { BrokerConnection, TopicName } from "@penguin/broker-contracts";
import { listNamespaces, listTenants } from "@/lib/broker-client";
import { listTopicNames } from "@/lib/broker-console-client";

export const MAX_INDEXED_NAMESPACES = 100;
export const NAME_INDEX_TTL_MS = 300_000;
interface IndexState { names: TopicName[]; warming: boolean; namespacesIndexed: number; error: string | null }
const cache = new Map<string, IndexState & { builtAt: number }>();
const EMPTY: IndexState = { names: [], warming: false, namespacesIndexed: 0, error: null };
const fresh = (entry: (IndexState & { builtAt: number }) | undefined) => !!entry && (entry.warming || Date.now() - entry.builtAt < NAME_INDEX_TTL_MS);
// Every mounted palette for an identity listens to that identity's build, so a
// palette reopened while the index is still warming sees it finish (re-review R2).
const listeners = new Map<string, Set<(state: IndexState) => void>>();
const emit = (identity: string, next: IndexState) => listeners.get(identity)?.forEach((listener) => listener(next));

export function useNamespaceNameIndex(connection: BrokerConnection | null, enabled: boolean, current: { tenant: string; namespace: string } | null): IndexState {
  const identity = connection ? JSON.stringify([connection.id, connection.configVersion, connection.environmentFingerprint]) : null;
  const [state, setState] = useState<IndexState>(() => (identity && fresh(cache.get(identity)) && cache.get(identity)) || EMPTY);
  useEffect(() => {
    if (!identity || !connection) { setState(EMPTY); return; }
    let subscribers = listeners.get(identity);
    if (!subscribers) { subscribers = new Set(); listeners.set(identity, subscribers); }
    const listener = (next: IndexState) => setState(next);
    subscribers.add(listener);
    const unsubscribe = () => { subscribers!.delete(listener); };
    const cached = cache.get(identity);
    if (fresh(cached)) { setState(cached!); return unsubscribe; }
    if (!enabled) return unsubscribe;
    // The build outlives the palette that started it; it publishes to the
    // cache and to whichever palettes are mounted when each step lands.
    const publish = (next: IndexState, keep: boolean) => {
      if (keep) cache.set(identity, { ...next, builtAt: Date.now() });
      else cache.delete(identity);
      emit(identity, next);
    };
    publish({ ...EMPTY, warming: true }, true);
    void (async () => {
      const names: TopicName[] = [];
      const gaps: string[] = [];
      let indexed = 0;
      try {
        const tenants = await listTenants(connection.id);
        if (!tenants.data) gaps.push(tenants.error?.message ?? "Tenants are unavailable.");
        for (const tenant of tenants.data ?? []) {
          const namespaces = await listNamespaces(connection.id, tenant.name);
          if (!namespaces.data) gaps.push(namespaces.error?.message ?? `Namespaces of ${tenant.name} are unavailable.`);
          for (const namespace of namespaces.data ?? []) {
            if (indexed >= MAX_INDEXED_NAMESPACES) break;
            if (current && namespace.tenant === current.tenant && namespace.name === current.namespace) continue;
            const result = await listTopicNames(connection.id, namespace.tenant, namespace.name, true);
            if (!result.data) gaps.push(result.error?.message ?? `${namespace.full} could not be listed.`);
            gaps.push(...result.warnings);
            names.push(...(result.data ?? []));
            indexed += 1;
            publish({ names: [...names], warming: true, namespacesIndexed: indexed, error: null }, true);
          }
        }
        // A partial index is shown with one sentence but never cached, so the
        // next palette open retries instead of hiding topics for the session.
        publish({ names, warming: false, namespacesIndexed: indexed, error: gaps.length ? `Some namespaces were not indexed: ${gaps[0]}` : null }, gaps.length === 0);
      } catch (error) {
        publish({ names, warming: false, namespacesIndexed: indexed, error: error instanceof Error ? error.message : String(error) }, false);
      }
    })();
    return unsubscribe;
  }, [identity, enabled]);
  return state;
}

/** Test-only: forget cached indexes between isolated suites. */
export function resetNamespaceNameIndexForTests(): void { cache.clear(); listeners.clear(); }
```

- [ ] **Step 3: Implement the palette**

Create `src/components/broker/console/palette/ConsolePalette.tsx`:

```tsx
import { useId, useMemo, useState } from "react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import type { UseConsoleWorkspaceResult } from "@/hooks/useConsoleWorkspace";
import type { UseTopicSummariesResult } from "@/hooks/useTopicSummaries";
import { useNamespaceNameIndex } from "@/hooks/useNamespaceNameIndex";
import { findTopic } from "@/lib/broker-console-client";
import { parseBrokerFullTopicName } from "@/lib/broker-workspace";
import { parseTopicUri } from "@/lib/broker-console/topics-view";

interface Entry { id: string; label: string; detail: string; run(): void | Promise<void> }

function fuzzy(text: string, query: string): boolean {
  let position = 0;
  const haystack = text.toLowerCase();
  for (const char of query.toLowerCase()) {
    position = haystack.indexOf(char, position);
    if (position < 0) return false;
    position += 1;
  }
  return true;
}

export function ConsolePalette({ workspace, summaries, onClose, onRefresh }: { workspace: UseConsoleWorkspaceResult; summaries: UseTopicSummariesResult; onClose(): void; onRefresh(): void }) {
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const id = useId();
  const { connection, scope } = workspace;
  const index = useNamespaceNameIndex(connection, true, scope ? { tenant: scope.tenant, namespace: scope.namespace } : null);
  const openFullName = async (fullName: string) => {
    const target = connection ? parseBrokerFullTopicName(connection, fullName) : null;
    if (!target) return;
    onClose();
    await workspace.openTopic(target);
  };
  const entries = useMemo<Entry[]>(() => {
    const uri = parseTopicUri(query);
    if (uri && connection) {
      return [{ id: `uri:${uri.fullName}`, label: `Open ${uri.fullName}`, detail: "Verify from the topic lists", run: async () => {
        setMessage(null);
        const result = await findTopic(connection.id, { tenant: uri.tenant, namespace: uri.namespace, topic: uri.topic, persistent: uri.persistent });
        if (result.data?.exists) await openFullName(uri.fullName);
        else setMessage(result.error ? `Could not verify ${uri.fullName}: ${result.error.message}` : `No topic named ${uri.fullName} exists.`);
      } }];
    }
    const commands: Entry[] = [
      { id: "go:topics", label: "Go to Topics", detail: "Command", run: () => { onClose(); workspace.setDestination("topics"); workspace.showTopicList(); } },
      { id: "go:subscriptions", label: "Go to Subscriptions", detail: "Command", run: () => { onClose(); workspace.setDestination("subscriptions"); } },
      { id: "go:connections", label: "Go to Connections", detail: "Command", run: () => { onClose(); workspace.setDestination("connections"); } },
      { id: "refresh", label: "Refresh topics", detail: "Command", run: () => { onClose(); onRefresh(); } },
    ];
    const seen = new Set<string>();
    const topic = (fullName: string, detail: string): Entry[] => (seen.has(fullName) ? [] : (seen.add(fullName), [{ id: `topic:${fullName}`, label: fullName, detail, run: () => openFullName(fullName) }]));
    const topics = [
      ...workspace.favorites.flatMap((ref) => topic(ref.fullName, "Favorite")),
      ...workspace.recents.flatMap((recent) => topic(recent.target.fullName, "Recent")),
      ...(summaries.data?.rows ?? []).flatMap((row) => topic(row.fullName, `${row.tenant}/${row.namespace}`)),
      ...index.names.flatMap((name) => topic(name.fullName, name.fullName.split("/").slice(2, 4).join("/"))),
    ];
    return [...commands, ...topics].filter((entry) => !query || fuzzy(entry.label, query)).slice(0, 50);
  }, [query, connection, workspace.favorites, workspace.recents, summaries.data, index.names]);
  const current = Math.min(active, Math.max(0, entries.length - 1));
  const choose = (position: number) => { const entry = entries[position]; if (entry) void entry.run(); };
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="bc-palette" aria-label="Broker command palette" onClose={onClose}>
        <DialogTitle className="sr-only">Search topics and commands</DialogTitle>
        <input role="combobox" aria-label="Search topics and commands" aria-expanded="true" aria-controls={`${id}-list`} aria-autocomplete="list"
          aria-activedescendant={entries.length ? `${id}-${current}` : undefined} value={query} autoComplete="off" className="bc-input"
          onChange={(event) => { setQuery(event.target.value); setActive(0); setMessage(null); }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" && entries.length) { event.preventDefault(); setActive((current + 1) % entries.length); }
            if (event.key === "ArrowUp" && entries.length) { event.preventDefault(); setActive((current + entries.length - 1) % entries.length); }
            if (event.key === "Enter") { event.preventDefault(); choose(current); }
          }} />
        {message && <p role="alert" className="bc-sentence" data-tone="red">{message}</p>}
        <div role="listbox" id={`${id}-list`} aria-label="Results" className="bc-palette-results">
          {entries.map((entry, position) => (
            <div key={entry.id} role="option" id={`${id}-${position}`} aria-selected={position === current} aria-label={`${entry.label} ${entry.detail}`}
              onPointerMove={() => setActive(position)} onClick={() => choose(position)}>
              <span className="bc-mono">{entry.label}</span><small>{entry.detail}</small>
            </div>
          ))}
        </div>
        {index.warming && <p className="bc-sentence" data-tone="grey">Indexing other namespaces ({index.namespacesIndexed})…</p>}
        {!index.warming && index.error && <p className="bc-sentence" data-tone="amber">{index.error}</p>}
      </DialogContent>
    </Dialog>
  );
}
```

Append to `console.css`:

```css
/* ⌘K (spec §3) */
.bc-palette { width: min(640px, calc(100% - 32px)); background: var(--bc-panel); color: var(--bc-text); border-color: var(--bc-line); display: flex; flex-direction: column; gap: 8px; }
.bc-palette .bc-input { max-width: none; }
.bc-palette-results { max-height: 360px; overflow: auto; display: flex; flex-direction: column; }
.bc-palette-results [role="option"] { display: flex; justify-content: space-between; gap: 12px; padding: 6px 8px; border-radius: 4px; cursor: pointer; }
.bc-palette-results [role="option"][aria-selected="true"] { background: var(--bc-selected); }
.bc-palette-results small { color: var(--bc-muted); white-space: nowrap; }
```

The palette dialog is rendered inside `.broker-console` by its owner (Plan 1e) so the console tokens apply.

- [ ] **Step 4: Run to verify pass**

Run: `pnpm test:ui -- src/components/broker/console/__tests__/console-palette.test.tsx`
Expected: PASS (5 tests; counts are advisory, Ruling C2).

- [ ] **Step 5: Commit**

```bash
git add src/hooks/useNamespaceNameIndex.ts src/components/broker/console/palette/ConsolePalette.tsx \
  src/components/broker/console/__tests__/console-palette.test.tsx src/components/broker/console/console.css
git commit -m "feat(broker-ui): ⌘K across namespaces with a lazily warmed name-only index

Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>"
```

---

## Plan 1d exit check

- [ ] Run:

```bash
pnpm -F @penguin/broker-contracts build
pnpm test:ui -- src/hooks/__tests__/useTopicSummaries.test.tsx src/lib/broker-console src/components/broker/console
pnpm test:ui 2>&1 | tail -5
npx tsc -p tsconfig.json --noEmit 2>&1 | tail -5
```

Expected: all pass; no type errors in the new files.

## Self-review record (plan author)

- **Spec coverage:** §4.1 header row, five KPI cards with "loaded X/Y", rate window and change age, largest backlog with ⓘ, problems breakdown without "blocked"; filter bar; columns; 36/44 px rows; right-aligned tabular numbers; virtualised; sortable with "within loaded X/Y"; per-row unknowns as `—`; idle rows with no counts; names-only mode with one sentence; load states (Tasks 1–6). §4.5 scope, source, columns plus Topic, Problems-only default, status rules, click and "View backlog messages", caption with "age measured X/Y" (Task 7). §3 ⌘K across namespaces, favourites/recent, URI paste verified from lists then the open rule (Tasks 6, 8). §6.1 cadence, pause, 429 backoff, 401/403 stop (Task 1). §11 recording-IPC coverage for the table, summary row, Subscriptions page, ⌘K and refresh ticks (Tasks 1, 6, 7, 8).
- **Placeholder scan:** none.
- **Type consistency:** `TopicRowView`, `BacklogSample`, `UseTopicSummariesResult`, `RankedSubscription`, `GridColumn` names match their consumers; `TopicsFilters` comes from Plan 1c.
