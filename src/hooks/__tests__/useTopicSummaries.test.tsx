import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SnapshotStatus, TopicSummaries } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, SUMMARIES, envelope, summariesWithPartialRow } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, respond: null as null | ((args: Record<string, unknown>) => unknown) }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.respond!(args); },
}));
const { useTopicSummaries, subscriptionSampleKey } = await import("../useTopicSummaries");

const scope = { tenant: "public", namespace: "p1" };
let clock = 0;
let seq = 0;
const now = () => clock;
/** A response whose snapshot is a new broker observation (the app stamps `observedAt` per read). */
const observed = (summaries: TopicSummaries): TopicSummaries => {
  const copy = structuredClone(summaries);
  if (copy.snapshot.state === "available") copy.snapshot.observedAt = new Date(Date.UTC(2026, 9, 16, 8, 0, seq++)).toISOString();
  return copy;
};
const withRates = (rateIn: number, frequencySecs = 60): TopicSummaries => {
  const copy = structuredClone(SUMMARIES);
  copy.rows.find((row) => row.shortName === "orders")!.metrics!.msgRateIn = rateIn;
  copy.statsUpdateFrequency = { seconds: frequencySecs, assumed: false };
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
const NOT_REQUESTED: SnapshotStatus = { state: "notRequested", reason: "Broker stats snapshot not requested for this refresh." };
const start = (opts: { ns?: string } = {}) =>
  renderHook(() => useTopicSummaries(CONNECTION, { tenant: "public", namespace: opts.ns ?? "p1" }, { random: () => 0, now }));
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }

beforeEach(() => {
  vi.useFakeTimers();
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  clock = 1_000;
  seq = 0;
  ipc.respond = () => envelope(observed(SUMMARIES));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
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
    const { result } = start();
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

  it("pauses while offline and resumes when back online (D11)", async () => {
    const online = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
    const { result } = start();
    await flush();
    online.mockReturnValue(false);
    act(() => { window.dispatchEvent(new Event("offline")); });
    await flush(120_000);
    expect(summaryCalls()).toBe(1);
    expect(result.current.autoRefresh).toBe("pausedInactive");
    online.mockReturnValue(true);
    act(() => { window.dispatchEvent(new Event("online")); });
    await flush(15_000);
    expect(summaryCalls()).toBe(2);
    expect(result.current.autoRefresh).toBe("running");
  });

  it("refuses an empty namespace without calling the broker (D13)", async () => {
    const { result } = start({ ns: "" });
    await flush(60_000);
    expect(ipc.calls).toHaveLength(0);
    expect(result.current.state).toBe("idle");
    expect(result.current.data).toBeNull();
  });

  it("an_auth_failure_stops_background_refresh_until_manual_refresh", async () => {
    const { result } = start();
    await flush();
    ipc.respond = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "superuser required", retryable: false } });
    await flush(15_000);
    expect(result.current.autoRefresh).toBe("stoppedAuth");
    expect(result.current.data).not.toBeNull();
    expect(result.current.error).toBe("superuser required");
    await flush(300_000);
    expect(summaryCalls()).toBe(2);
    ipc.respond = () => envelope(observed(SUMMARIES));
    await act(async () => { result.current.refresh(); await vi.advanceTimersByTimeAsync(0); });
    expect(summaryCalls()).toBe(3);
    expect(result.current.error).toBeNull();
  });

  it("an envelope-level RATE_LIMITED failure backs off", async () => {
    const { result } = start();
    await flush();
    ipc.respond = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "RATE_LIMITED", message: "slow down", retryable: true } });
    await flush(15_000);
    expect(summaryCalls()).toBe(2);
    await flush(29_999);
    expect(summaryCalls()).toBe(2);
    await flush(1);
    expect(summaryCalls()).toBe(3);
    expect(result.current.autoRefresh).toBe("running");
  });

  it("a_forbidden_snapshot_stops_snapshot_reads_but_keeps_refreshing_names", async () => {
    // Ruling F1: the denied read is not repeated every tick; the lists are.
    ipc.respond = (args) => envelope(namesOnly(args.includeSnapshot === false ? NOT_REQUESTED : SNAPSHOT_FORBIDDEN));
    const { result } = start();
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
    ipc.respond = () => envelope(observed(SUMMARIES));
    await act(async () => { result.current.refresh(); await vi.advanceTimersByTimeAsync(0); });
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: true });
    expect(result.current.snapshotStopped).toBe(false);
    expect(result.current.data?.snapshot.state).toBe("available");
  });

  it("a_rate_limited_snapshot_backs_off_while_still_showing_the_lists", async () => {
    ipc.respond = () => envelope(namesOnly({ state: "unavailable", status: "unknown", code: "RATE_LIMITED", reason: "Broker stats snapshot unavailable (RateLimited: Too Many Requests)." }));
    const { result } = start();
    await flush();
    expect(result.current.data?.rows).toHaveLength(7);
    expect(result.current.snapshotStopped).toBe(false);
    await flush(15_000);
    expect(summaryCalls()).toBe(1);
    await flush(15_000);
    expect(summaryCalls()).toBe(2);
    expect(lastSummaryArgs()).toMatchObject({ includeSnapshot: true });
  });

  it("rate_change_age_is_unknown_until_a_change_between_two_snapshots_is_observed", async () => {
    ipc.respond = () => envelope(observed(withRates(2.5, 15)));
    const { result } = start();
    await flush();
    expect(result.current.rateChangedAtMs).toBeNull();
    clock = 16_000;
    await flush(15_000);
    clock = 31_000;
    await flush(15_000);
    expect(result.current.observedAtMs).toBe(31_000);
    expect(result.current.rateChangedAtMs).toBeNull();
    ipc.respond = () => envelope(observed(withRates(9, 15)));
    clock = 46_000;
    await flush(15_000);
    expect(result.current.rateChangedAtMs).toBe(46_000);
    ipc.respond = () => envelope(observed(withRates(9, 15)));
    clock = 61_000;
    await flush(15_000);
    expect(result.current.observedAtMs).toBe(61_000);
    expect(result.current.rateChangedAtMs).toBe(46_000);
  });

  it("never compares rates faster than the broker's stats interval", async () => {
    ipc.respond = () => envelope(observed(withRates(2.5, 60)));
    const { result } = start();
    await flush();
    ipc.respond = () => envelope(observed(withRates(9, 60)));
    clock = 16_000;
    await flush(15_000);
    expect(result.current.rateChangedAtMs).toBeNull();
    clock = 61_000;
    await flush(45_000);
    expect(result.current.rateChangedAtMs).toBe(61_000);
  });

  it("a topic appearing, disappearing or flipping loaded/unknown is not a rate change (D14)", async () => {
    ipc.respond = () => envelope(observed(withRates(2.5, 15)));
    const { result } = start();
    await flush();
    const unmeasured = observed(withRates(2.5, 15));
    unmeasured.rows = unmeasured.rows.filter((row) => row.shortName !== "events").map((row) => (
      row.shortName === "orders" ? { ...row, loadState: "unknown" as const, metrics: null } : row));
    // Keep the coverage counts consistent so the response still parses.
    unmeasured.coverage = { total: 6, loaded: 2, partial: 0, idle: 2, unknown: 1, partitionsDeleted: 1 };
    ipc.respond = () => envelope(unmeasured);
    clock = 16_000;
    await flush(15_000);
    ipc.respond = () => envelope(observed(withRates(2.5, 15)));
    clock = 31_000;
    await flush(15_000);
    expect(result.current.rateChangedAtMs).toBeNull();
    ipc.respond = () => envelope(observed(withRates(9, 15)));
    clock = 46_000;
    await flush(15_000);
    expect(result.current.rateChangedAtMs).toBe(46_000);
  });

  it("keeps per-session backlog samples per topic and per subscription, with gaps for idle rows", async () => {
    ipc.respond = () => envelope(observed(withRates(2.5, 15)));
    const { result } = start();
    await flush();
    clock = 16_000;
    await flush(15_000);
    expect(result.current.topicSamples.get("persistent://public/p1/orders")).toEqual([{ at: 1_000, value: 14 }, { at: 16_000, value: 14 }]);
    expect(result.current.topicSamples.get("persistent://public/p1/idle")).toEqual([{ at: 1_000, value: null }, { at: 16_000, value: null }]);
    expect(result.current.subscriptionSamples.get(subscriptionSampleKey("persistent://public/p1/events", "s"))?.map((s) => s.value)).toEqual([7, 7]);
  });

  it("appends at most one sample per stats interval, on the hook's clock (D14)", async () => {
    const orders = () => result.current.topicSamples.get("persistent://public/p1/orders");
    const { result } = start();
    await flush();
    for (const at of [16_000, 31_000, 46_000]) { clock = at; await flush(15_000); }
    expect(summaryCalls()).toBe(4);
    expect(orders()).toEqual([{ at: 1_000, value: 14 }]);
    clock = 61_000;
    await flush(15_000);
    expect(orders()).toEqual([{ at: 1_000, value: 14 }, { at: 61_000, value: 14 }]);
  });

  it("records a null sample for a partial row, so history never mixes lower bounds with exact values (D16)", async () => {
    ipc.respond = () => envelope(observed(summariesWithPartialRow()));
    const { result } = start();
    await flush();
    expect(result.current.topicSamples.get("persistent://public/p1/split")).toEqual([{ at: 1_000, value: null }]);
    const splitSubs = [...result.current.subscriptionSamples].filter(([key]) => key === subscriptionSampleKey("persistent://public/p1/split", (JSON.parse(key) as string[])[1]));
    expect(splitSubs.length).toBeGreaterThan(0);
    expect(splitSubs.every(([key]) => !key.includes("\u0000"))).toBe(true);
    expect(splitSubs.every(([, samples]) => samples.every((sample) => sample.value === null))).toBe(true);
  });

  it("adds no sample for a names-only refresh", async () => {
    const { result } = start();
    await flush();
    ipc.respond = () => envelope(namesOnly(SNAPSHOT_FORBIDDEN));
    await flush(15_000);
    expect(result.current.topicSamples.get("persistent://public/p1/orders")).toHaveLength(1);
  });

  it("drops a late response for a scope that is no longer shown", async () => {
    let release: () => void = () => undefined;
    ipc.respond = (args) => (args.namespace === "p1" ? new Promise((resolve) => { release = () => resolve(envelope(observed(SUMMARIES))); }) : envelope({ ...observed(SUMMARIES), namespace: "default" }));
    const { result, rerender } = renderHook(({ ns }) => useTopicSummaries(CONNECTION, { tenant: "public", namespace: ns }, { random: () => 0, now }), { initialProps: { ns: "p1" } });
    await flush();
    rerender({ ns: "default" });
    await flush();
    release();
    await flush();
    expect(result.current.data?.namespace).toBe("default");
  });

  it("issues only local or non-loading broker commands (D12)", async () => {
    start();
    await flush();
    await flush(15_000);
    await flush(15_000);
    await flush(15_000);
    const commands = ipc.calls.map((call) => call.command);
    expect(commands.filter((command) => command === "broker_get_topic_summaries").length).toBeGreaterThanOrEqual(3);
    // Allowlist from the 1c IPC table: anything else (or unclassified) fails.
    expect(commands.every((command) => command.startsWith("broker_") && ["local", "nonLoading"].includes(ipcLoadClass(command)))).toBe(true);
    expect(ipcLoadClass("broker_get_topic_workspace")).toBe("loading");
  });
});
