import { act, renderHook } from "@testing-library/react";
import { goneEvidence } from "@/lib/broker-console/inactive-policy-copy";
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";
import { parseTopicWorkspace, type ObservedTopicWorkspace } from "@penguin/broker-contracts";
import { MAX_BROKER_POLLING_SLOTS, resetBrokerPollingBudgetForTests, withBrokerPollingSlot } from "@/lib/broker-polling";
import type { BrokerTopicRef } from "@/lib/broker-workspace";
import { TOPIC_SESSION_REFUSALS } from "@/lib/broker-console/topic-session-refusals";
import workspaceGolden from "../../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { CONNECTION, OBSERVED_WORKSPACE, OPEN_CONFIRM, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, respond: null as null | ((args: Record<string, unknown>) => unknown) }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.respond!(args); } }));
import type { WorkspaceControls } from "../useTopicWorkspace";
const { WorkspaceRuntime, useTopicWorkspace } = await import("../useTopicWorkspace");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const openedTab = (shortName: string, section: ConsoleTabView["tab"] = "overview"): ConsoleTabView => ({
  key: `k-${shortName}`, target: ref(shortName), tab: section, scrollTop: 0,
  status: { state: "opened", result: { ...OPEN_CONFIRM, state: "opened", loadState: "loaded" } as never },
});
const opened = openedTab("orders");
const billing = openedTab("billing");
const restored: ConsoleTabView = { ...opened, status: { state: "restored" } };
const noNeeds = { ledger: false, config: false, partitions: false };
const observed = (patch: Partial<ObservedTopicWorkspace> = {}) => envelope({ ...structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace), ...patch });
const requests = (topic?: string) => ipc.calls.filter((call) => call.command === "broker_get_topic_workspace" && (!topic || call.args.topic === topic)).map((call) => call.args.request as Record<string, unknown>);
const workspaceCalls = () => ipc.calls.filter((call) => call.command === "broker_get_topic_workspace");
const loadingCommands = () => ipc.calls.map((call) => call.command).filter((command) => command !== "broker_get_topic_workspace");
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const refused = (message: string) => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "READ_ONLY_BLOCKED", message, retryable: false } });
function setVisible(visible: boolean) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => (visible ? "visible" : "hidden") });
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
}

let controls: WorkspaceControls & { markGone: Mock<WorkspaceControls["markGone"]>; markRestored: Mock<WorkspaceControls["markRestored"]> };
let runtime: InstanceType<typeof WorkspaceRuntime>;
let visible = true;
const hook = (tab: ConsoleTabView | null, needs = noNeeds) => useTopicWorkspace(controls, tab, needs, runtime, { visible, random: () => 0 });

beforeEach(() => {
  vi.useFakeTimers();
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.respond = () => observed();
  controls = { connection: CONNECTION, sessionId: "session-1", markGone: vi.fn<WorkspaceControls["markGone"]>(), markRestored: vi.fn<WorkspaceControls["markRestored"]>() };
  runtime = new WorkspaceRuntime();
  setVisible(true);
  visible = true;
});
afterEach(() => { vi.useRealTimers(); setVisible(true); });

describe("useTopicWorkspace: which tab refreshes (Invariant 9)", () => {
  it("only_the_active_visible_opened_tab_refreshes", async () => {
    const { rerender } = renderHook(({ tab }) => hook(tab), { initialProps: { tab: restored as ConsoleTabView | null } });
    await flush(30_000);
    expect(ipc.calls).toHaveLength(0);
    rerender({ tab: opened });
    await flush();
    expect(requests()).toHaveLength(1);
    await flush(5_000);
    expect(requests()).toHaveLength(2);
    rerender({ tab: null });
    await flush(60_000);
    expect(requests()).toHaveLength(2);
    expect(ipc.calls[0].args).toMatchObject({ connectionId: "c1", sessionId: "session-1", tenant: "public", namespace: "p1", topic: "orders", persistent: true, partitioned: false });
    expect(loadingCommands()).toEqual([]);
  });

  it("a_tab_switch_moves_the_refresh_to_the_new_tab_and_never_refreshes_the_old_one", async () => {
    const { rerender } = renderHook(({ tab }) => hook(tab), { initialProps: { tab: opened as ConsoleTabView | null } });
    await flush();
    rerender({ tab: billing });
    await flush();
    expect(workspaceCalls().map((call) => call.args.topic)).toEqual(["orders", "billing"]);
    await flush(30_000);
    expect(new Set(workspaceCalls().slice(2).map((call) => call.args.topic))).toEqual(new Set(["billing"]));
    rerender({ tab: { ...billing, status: { state: "restored" } } });
    const before = workspaceCalls().length;
    await flush(60_000);
    expect(workspaceCalls()).toHaveLength(before);
  });

  it("a_hidden_page_issues_nothing_on_first_load_and_loads_when_shown", async () => {
    setVisible(false);
    renderHook(() => hook(opened));
    await flush(30_000);
    expect(ipc.calls).toHaveLength(0);
    setVisible(true);
    await flush();
    expect(requests()).toHaveLength(1);
  });

  it("hiding_the_page_stops_the_cadence_until_it_is_shown_again", async () => {
    renderHook(() => hook(opened));
    await flush();
    setVisible(false);
    await flush(60_000);
    expect(requests()).toHaveLength(1);
    setVisible(true);
    await flush();
    expect(requests()).toHaveLength(2);
  });

  it("pausing_stops_that_tab_only_and_resuming_reads_again", async () => {
    const { result, rerender } = renderHook(({ tab }) => hook(tab), { initialProps: { tab: opened as ConsoleTabView | null } });
    await flush();
    act(() => result.current.setPaused(true));
    expect(result.current.paused).toBe(true);
    await flush(60_000);
    expect(requests("orders")).toHaveLength(1);
    rerender({ tab: billing });
    await flush();
    expect(result.current.paused).toBe(false);
    expect(requests("billing")).toHaveLength(1);
    await flush(5_000);
    expect(requests("billing")).toHaveLength(2);
    rerender({ tab: opened });
    expect(result.current.paused).toBe(true);
    await flush(60_000);
    expect(requests("orders")).toHaveLength(1);
    act(() => result.current.setPaused(false));
    await flush();
    expect(requests("orders")).toHaveLength(2);
  });

  it("a_manual_refresh_reads_even_while_paused", async () => {
    const { result } = renderHook(() => hook(opened));
    await flush();
    act(() => result.current.setPaused(true));
    act(() => result.current.refresh());
    await flush();
    expect(requests()).toHaveLength(2);
  });

  it("reads_never_overlap", async () => {
    let release: () => void = () => undefined;
    ipc.respond = () => new Promise((resolve) => { release = () => resolve(observed()); });
    renderHook(() => hook(opened));
    await flush(30_000);
    expect(requests()).toHaveLength(1);
    act(() => release());
    await flush();
    await flush(5_000);
    expect(requests()).toHaveLength(2);
  });
});

describe("useTopicWorkspace: visible input and queued reads (Ruling E18)", () => {
  /** Occupies every shared polling slot so the next workspace read queues. */
  function saturate() {
    const releases: Array<() => void> = [];
    for (let i = 0; i < MAX_BROKER_POLLING_SLOTS; i += 1) void withBrokerPollingSlot(() => new Promise<void>((resolve) => { releases.push(resolve); }));
    return async () => { await act(async () => { releases.forEach((release) => release()); await vi.advanceTimersByTimeAsync(0); }); };
  }

  it("a_queued_read_is_dropped_when_the_page_is_hidden_before_its_slot_frees", async () => {
    const free = saturate();
    renderHook(() => hook(opened));
    await flush();
    expect(workspaceCalls()).toHaveLength(0);
    setVisible(false);
    await free();
    await flush(30_000);
    expect(workspaceCalls()).toHaveLength(0);
  });

  it("a_queued_read_is_dropped_when_the_tab_is_paused_before_its_slot_frees", async () => {
    const free = saturate();
    const { result } = renderHook(() => hook(opened));
    await flush();
    act(() => result.current.setPaused(true));
    await free();
    await flush(30_000);
    expect(workspaceCalls()).toHaveLength(0);
  });

  it("issues_nothing_and_holds_no_timer_while_the_workspace_is_not_visible", async () => {
    visible = false;
    const { rerender } = renderHook(() => hook(opened));
    await flush(60_000);
    expect(ipc.calls).toHaveLength(0);
    visible = true;
    rerender();
    await flush();
    expect(requests()).toHaveLength(1);
    visible = false;
    rerender();
    await flush(60_000);
    expect(requests()).toHaveLength(1);
    visible = true;
    rerender();
    await flush();
    expect(requests()).toHaveLength(2);
  });
});

describe("useTopicWorkspace: closed, switched and unmounted mid-read (Ruling E18)", () => {
  let pending: Array<(value: unknown) => void>;
  beforeEach(() => { pending = []; ipc.respond = () => new Promise((resolve) => { pending.push(resolve); }); });
  const answer = async (index: number) => { await act(async () => { pending[index](observed()); await vi.advanceTimersByTimeAsync(0); }); };

  it("closing_the_tab_mid_read_drops_the_answer_and_reads_no_more", async () => {
    const { rerender } = renderHook(({ tab }) => hook(tab), { initialProps: { tab: opened as ConsoleTabView | null } });
    await flush();
    rerender({ tab: null });
    await answer(0);
    expect(runtime.get("k-orders")?.data).toBeNull();
    await flush(60_000);
    expect(workspaceCalls()).toHaveLength(1);
  });

  it("switching_connection_mid_read_drops_the_answer_and_reads_under_the_new_session_only", async () => {
    const { rerender } = renderHook(() => hook(opened));
    await flush();
    controls = { ...controls, connection: { ...CONNECTION, id: "c2" }, sessionId: "session-9" };
    rerender();
    await flush();
    expect(workspaceCalls().map((call) => [call.args.connectionId, call.args.sessionId])).toEqual([["c1", "session-1"], ["c2", "session-9"]]);
    await answer(0);
    expect(runtime.get("k-orders")?.data).toBeNull();
    await answer(1);
    expect(runtime.get("k-orders")?.data).not.toBeNull();
  });

  it("unmounting_mid_read_drops_the_answer_and_leaves_no_timer", async () => {
    const { unmount } = renderHook(() => hook(opened));
    await flush();
    unmount();
    await answer(0);
    expect(runtime.get("k-orders")?.data).toBeNull();
    await flush(60_000);
    expect(workspaceCalls()).toHaveLength(1);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("useTopicWorkspace: one in-flight read per tab (Ruling E12)", () => {
  it("a_superseded_read_is_discarded_and_never_clears_the_newer_in_flight_marker", async () => {
    const pending: Array<(value: unknown) => void> = [];
    ipc.respond = (args) => (args.topic === "billing" ? observed() : new Promise((resolve) => { pending.push(resolve); }));
    const { rerender } = renderHook(({ tab, needs }) => hook(tab, needs), { initialProps: { tab: opened as ConsoleTabView | null, needs: noNeeds } });
    await flush();
    expect(pending).toHaveLength(1);
    rerender({ tab: billing, needs: noNeeds });
    await flush();
    rerender({ tab: opened, needs: noNeeds });
    await flush();
    expect(requests("orders")).toHaveLength(2);
    // The first, superseded read answers: its result is dropped.
    await act(async () => { pending[0](observed({ statsElapsedMs: 9_999 })); await vi.advanceTimersByTimeAsync(0); });
    expect(runtime.get("k-orders")?.data).toBeNull();
    // The newer read is still in flight: a changed need must not start a third.
    rerender({ tab: opened, needs: { ...noNeeds, ledger: true } });
    await flush();
    expect(requests("orders")).toHaveLength(2);
    await act(async () => { pending[1](observed()); await vi.advanceTimersByTimeAsync(0); });
    expect(runtime.get("k-orders")?.data).not.toBeNull();
    // It was asked before the ledger was wanted, so the ledger is read right after.
    expect(requests("orders")).toHaveLength(3);
    expect(requests("orders")[2]).toMatchObject({ internalStats: true });
  });

  it("leaving_a_section_drops_its_in_flight_read", async () => {
    const pending: Array<(value: unknown) => void> = [];
    ipc.respond = () => new Promise((resolve) => { pending.push(resolve); });
    const { rerender } = renderHook(({ tab, needs }) => hook(tab, needs), { initialProps: { tab: openedTab("orders") as ConsoleTabView | null, needs: { ...noNeeds, ledger: true } } });
    await flush();
    expect(requests()[0]).toMatchObject({ internalStats: true });
    rerender({ tab: openedTab("orders", "messages"), needs: { ...noNeeds, ledger: true } });
    await flush();
    await act(async () => { pending[0](observed()); await vi.advanceTimersByTimeAsync(0); });
    expect(runtime.get("k-orders")?.data).toBeNull();
    expect(requests()[1]).toMatchObject({ internalStats: false });
  });
});

describe("useTopicWorkspace: on-demand sections (Ruling E12)", () => {
  it("asks for ledger, schema, policies and partitions only when a view needs them", async () => {
    const { rerender } = renderHook(({ tab, needs }) => hook(tab, needs), { initialProps: { tab: opened as ConsoleTabView | null, needs: noNeeds } });
    await flush();
    expect(requests()[0]).toMatchObject({ internalStats: false, inactivePolicy: true, observe: { latestSchema: false, namespacePolicies: false } });
    await flush(5_000);
    expect(requests()[1]).toMatchObject({ inactivePolicy: false });
    rerender({ tab: opened, needs: { ledger: true, config: false, partitions: false } });
    await flush();
    expect(requests()[2]).toMatchObject({ internalStats: true, inactivePolicy: false });
    rerender({ tab: openedTab("orders", "config"), needs: { ledger: true, config: true, partitions: false } });
    await flush();
    expect(requests()[3]).toMatchObject({ internalStats: false, inactivePolicy: true, observe: { latestSchema: true, schemaCapabilityKnown: true, namespacePolicies: true } });
  });

  it("a_need_raised_outside_its_section_is_not_read", async () => {
    renderHook(() => hook(openedTab("orders", "subscriptions"), { ledger: true, config: true, partitions: true }));
    await flush();
    expect(requests()[0]).toMatchObject({ internalStats: false, observe: { latestSchema: false, namespacePolicies: false, partitionedStatsMode: null } });
  });

  it("per_partition_stats_are_asked_only_for_a_partitioned_persistent_topic_in_view", async () => {
    const partitioned: ConsoleTabView = { ...opened, status: { state: "opened", result: { ...OPEN_CONFIRM, state: "opened", loadState: "loaded", partitioned: true, partitionsListed: 3 } as never } };
    ipc.respond = (args) => observed({ partitioned: args.partitioned as boolean, partitionCount: 3, partitionsListed: 3 });
    renderHook(() => hook(partitioned, { ...noNeeds, partitions: true, ledger: true }));
    await flush();
    expect(workspaceCalls()[0].args.partitioned).toBe(true);
    expect(requests()[0]).toMatchObject({ internalStats: false, observe: { partitionedStatsMode: "perPartition", partitionMetadata: true } });
  });

  it("the_applied_policy_is_read_again_whenever_the_config_section_shows", async () => {
    const { rerender } = renderHook(({ tab }) => hook(tab, { ...noNeeds, config: true }), { initialProps: { tab: openedTab("orders", "config") as ConsoleTabView | null } });
    await flush();
    await flush(5_000);
    expect(requests().map((request) => request.inactivePolicy)).toEqual([true, true]);
    rerender({ tab: openedTab("orders", "overview") });
    await flush();
    expect(requests().at(-1)?.inactivePolicy).toBe(false);
  });
});

describe("useTopicWorkspace: age scope, series and errors", () => {
  it("a_read_slower_than_its_interval_drops_that_topic_to_the_no_age_scope", async () => {
    ipc.respond = () => observed({ statsElapsedMs: 7_000 });
    const { result } = renderHook(() => hook(opened));
    await flush();
    expect(requests()[0].ageScope).toBe("measured");
    await flush(5_000);
    expect(requests()[1].ageScope).toBe("notMeasured");
    expect(result.current.entry?.ageScope).toBe("notMeasured");
  });

  it("builds_the_step_rate_series_with_the_brokers_interval_from_the_capability_probe", async () => {
    let rate = 10;
    ipc.respond = () => { const data = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace); data.stats.msgRateIn = rate; return envelope(data); };
    let clock = 0;
    const { result } = renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { visible: true, random: () => 0, now: () => clock }));
    await flush();
    clock = 5_000; rate = 11; await flush(5_000);
    clock = 10_000; rate = 12; await flush(5_000);
    expect(result.current.frequency).toEqual({ ms: 60_000, assumed: false });
    expect(result.current.entry?.ratePoints.map((point) => [point.at, point.rateIn])).toEqual([[0, 10], [5_000, 11]]);
    expect(result.current.entry?.backlogPoints).toHaveLength(3);
  });

  it("an_unreadable_broker_interval_is_assumed_at_60_seconds_and_says_so", async () => {
    controls = { ...controls, connection: { ...CONNECTION, capabilities: { ...CONNECTION.capabilities!, brokerSettings: { status: "unavailable", reason: "x" } as never } } };
    const { result } = renderHook(() => hook(opened));
    await flush();
    expect(result.current.frequency).toEqual({ ms: 60_000, assumed: true });
  });

  it("updated_age_is_unknown_until_a_broker_change_is_observed (E11)", async () => {
    let rate = 10;
    ipc.respond = () => { const data = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace); data.stats.msgRateIn = rate; return envelope(data); };
    let clock = 1_000;
    const { result } = renderHook(() => useTopicWorkspace(controls, opened, noNeeds, runtime, { visible: true, random: () => 0, now: () => clock }));
    await flush();
    clock = 6_000; await flush(5_000);
    expect(result.current.entry?.rateChangedAtMs).toBeNull();
    clock = 11_000; rate = 12; await flush(5_000);
    expect(result.current.entry?.rateChangedAtMs).toBe(11_000);
  });

  it("lower_bound_coverage_records_gaps_and_never_a_series_value (E10)", async () => {
    const lowerBounds = parseTopicWorkspace(structuredClone(workspaceGolden.observedLowerBounds)) as ObservedTopicWorkspace;
    expect(lowerBounds.metricsAreLowerBounds).toBe(true);
    ipc.respond = () => envelope(structuredClone(lowerBounds));
    const { result } = renderHook(() => hook(opened));
    await flush();
    await flush(5_000);
    const entry = result.current.entry!;
    expect(entry.ratePoints.every((point) => point.rateIn === null && point.rateOut === null)).toBe(true);
    expect(entry.backlogPoints.every((point) => point.value === null)).toBe(true);
    for (const samples of entry.subscriptionSamples.values()) expect(samples.every((sample) => sample.value === null)).toBe(true);
    expect(entry.rateChangedAtMs).toBeNull();
    expect(entry.data?.metricsAreLowerBounds).toBe(true);
  });

  it("undefined_nested_stats_fields_are_unknown_never_NaN (E6)", async () => {
    ipc.respond = () => {
      const data = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace) as unknown as Record<string, any>;
      for (const sub of data.stats.subscriptions) { delete sub.msgBacklog; for (const consumer of sub.consumers ?? []) delete consumer.msgRateOut; }
      for (const publisher of data.stats.publishers ?? []) delete publisher.msgRateIn;
      return envelope(data);
    };
    const { result } = renderHook(() => hook(opened));
    await flush();
    const entry = result.current.entry!;
    expect(entry.data).not.toBeNull();
    expect(entry.backlogPoints.map((point) => point.value)).toEqual([null]);
    expect(entry.subscriptionSamples.get("audit")?.[0].value).toBeNull();
    expect(JSON.stringify([...entry.subscriptionSamples])).not.toContain("NaN");
  });

  it("a_failed_read_backs_off_and_a_credentials_failure_stops", async () => {
    ipc.respond = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "TIMEOUT", message: "slow", retryable: true } });
    const { result } = renderHook(() => hook(opened));
    await flush();
    expect(result.current.state).toBe("error");
    expect(result.current.error).toBe("slow");
    await flush(5_000);
    expect(requests()).toHaveLength(1);
    await flush(5_000);
    expect(requests()).toHaveLength(2);
    ipc.respond = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "denied", retryable: false } });
    await flush(60_000);
    const count = requests().length;
    await flush(10 * 60_000);
    expect(requests()).toHaveLength(count);
  });
});

describe("useTopicWorkspace: gone and refused sessions", () => {
  it("a_gone_topic_stops_refreshing_and_says_why", async () => {
    ipc.respond = () => envelope({ state: "gone", fullName: "persistent://public/p1/orders", deletedByInactivePolicy: true });
    renderHook(() => hook(opened));
    await flush();
    expect(controls.markGone).toHaveBeenCalledWith("k-orders", "Deleted by the broker's inactive-topic policy.", goneEvidence("gone", true));
    await flush(60_000);
    expect(requests()).toHaveLength(1);
  });

  it.each([
    [true, "Partitions deleted by the broker's inactive-topic policy; the name stays taken."],
    [false, "This topic's partitions no longer exist; only its partitioned metadata remains."],
    [null, "This topic's partitions no longer exist; only its partitioned metadata remains."],
  ])("partitions_deleted_with_verdict_%s_marks_the_tab_gone", async (verdict, sentence) => {
    ipc.respond = () => envelope({ state: "partitionsDeleted", fullName: "persistent://public/p1/orders", deletedByInactivePolicy: verdict });
    renderHook(() => hook(opened));
    await flush();
    expect(controls.markGone).toHaveBeenCalledWith("k-orders", sentence, goneEvidence("partitionsDeleted", verdict));
    await flush(60_000);
    expect(requests()).toHaveLength(1);
  });

  it.each([
    ["staleSession", TOPIC_SESSION_REFUSALS.staleSession, "staleSession"],
    ["notOpened", TOPIC_SESSION_REFUSALS.notOpened, undefined],
    ["layoutChanged", TOPIC_SESSION_REFUSALS.layoutChanged, undefined],
  ])("a_%s_refusal_returns_the_tab_to_name_only_and_stops", async (_name, prefix, reason) => {
    ipc.respond = () => refused(`${prefix} open persistent://public/p1/orders first.`);
    renderHook(() => hook(opened));
    await flush();
    expect(controls.markRestored).toHaveBeenCalledWith("k-orders", reason);
    await flush(60_000);
    expect(requests()).toHaveLength(1);
    expect(controls.markGone).not.toHaveBeenCalled();
  });

  it("an_unrelated_read_only_refusal_is_an_error_not_a_restore", async () => {
    ipc.respond = () => refused("Redirect refused.");
    const { result } = renderHook(() => hook(opened));
    await flush();
    expect(controls.markRestored).not.toHaveBeenCalled();
    expect(result.current.error).toBe("Redirect refused.");
  });
});

