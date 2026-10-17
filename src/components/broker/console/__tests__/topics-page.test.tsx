import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useEffect, useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicSummaries } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, SUMMARIES, defaultHandlers, envelope, summariesWithPartialRow } from "@/test/console-fixtures";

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
  // The app's shell ticks nowMs; the harness does the same so ages advance between polls.
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNowMs(Date.now()), 1000); return () => clearInterval(timer); }, []);
  return <TopicsPage workspace={workspace} summaries={summaries} nowMs={nowMs} onCreateTopic={() => undefined} />;
}

async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const namesOnly: TopicSummaries = {
  ...structuredClone(SUMMARIES),
  snapshot: { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "Broker stats snapshot unavailable (Forbidden): superuser required" },
  rows: SUMMARIES.rows.map((row) => (row.loadState === "partitionsDeleted" ? row : { ...row, loadState: "unknown" as const, metrics: null })),
  coverage: { total: 7, loaded: 0, partial: 0, idle: 0, unknown: 6, partitionsDeleted: 1 },
};
const brokerCalls = () => ipc.calls.filter((call) => call.command.startsWith("broker_"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});
afterEach(() => { vi.useRealTimers(); });

describe("TopicsPage", () => {
  it("background refresh ticks and browsing issue only local or non-loading commands until a row is opened (Invariant 9)", async () => {
    render(<Harness />);
    await flush();
    for (let tick = 0; tick < 3; tick += 1) await flush(15_000);
    expect(ipc.calls.filter((call) => call.command === "broker_get_topic_summaries").length).toBeGreaterThanOrEqual(4);
    expect(screen.getByRole("article", { name: "Topics" })).toHaveTextContent("loaded 4/7");
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "ord" } });
    fireEvent.click(screen.getByRole("button", { name: "Backlog" }));
    await flush();
    // db_* (app_kv persistence) is local and unclassified; only broker_* commands are classified.
    const before = brokerCalls();
    expect(before.length).toBeGreaterThan(0);
    expect(before.every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
    expect(before.some((call) => call.command === "broker_open_topic")).toBe(false);
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "" } });
    fireEvent.click(document.querySelector('[data-topic="persistent://public/p1/orders"]')!);
    await flush();
    expect(ipc.calls.at(-1)?.command).toBe("broker_open_topic");
    expect(brokerCalls().filter((call) => ipcLoadClass(call.command) === "loading").every((call) => call.command === "broker_get_topic_workspace")).toBe(true);
  });

  it("an_unavailable_snapshot_renders_names_only_with_one_sentence", async () => {
    ipc.handlers.broker_get_topic_summaries = () => envelope(structuredClone(namesOnly));
    render(<Harness />);
    await flush();
    expect(screen.getAllByText("Showing names only: this credential cannot read the broker's stats snapshot.")).toHaveLength(1);
    expect(screen.getByText(/superuser required/)).not.toBeVisible();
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
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Open persistent://public/default/remote" }));
    await flush();
    const beforeOpen = brokerCalls().slice(0, brokerCalls().findIndex((call) => call.command === "broker_open_topic"));
    expect(beforeOpen.every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
    expect(ipcLoadClass("broker_find_topic")).toBe("nonLoading");
    const find = ipc.calls.filter((call) => call.command === "broker_find_topic").at(-1)!;
    expect(find.args).toMatchObject({ tenant: "public", namespace: "default", topic: "remote", persistent: true });
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { tenant: "public", namespace: "default", topic: "remote", confirmed: false } });
  });

  it("a_failed_verification_gives_one_sentence_and_the_broker_text_behind_info", async () => {
    ipc.handlers.broker_find_topic = () => { throw new Error("boom: socket hang up"); };
    render(<Harness />);
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "persistent://public/default/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Open persistent://public/default/x" }));
    await flush();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("Could not verify persistent://public/default/x.");
    expect(screen.getByRole("button", { name: "Verification: details" })).toBeInTheDocument();
    expect(ipc.calls.some((call) => call.command === "broker_open_topic")).toBe(false);
  });

  it("a_malformed_uri_gets_one_short_sentence_and_no_lookup", async () => {
    render(<Harness />);
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "persistent://public/only" } });
    expect(screen.getByText("That is not a valid topic URI.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Open persistent/ })).toBeNull();
    expect(ipc.calls.some((call) => call.command === "broker_find_topic")).toBe(false);
  });

  it("sorts by a metric column and reports coverage", async () => {
    render(<Harness />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Backlog" }));
    expect(screen.getByRole("status")).toHaveTextContent("Sorted by backlog within loaded 4/7");
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    expect(screen.getByRole("status")).toHaveTextContent("Problems within loaded 4/7 · sorted by backlog");
  });

  it("the_partial_suffix_is_never_truncated", async () => {
    ipc.handlers.broker_get_topic_summaries = () => envelope(summariesWithPartialRow());
    render(<Harness />);
    await flush();
    const caption = screen.getByRole("status");
    expect(caption).toHaveTextContent("1 partial (lower bounds, no problems asserted)");
    expect(caption).toHaveAttribute("title", caption.textContent!);
  });

  it("a_failed_refresh_with_data_on_screen_says_so_once_and_rows_go_unknown", async () => {
    render(<Harness />);
    await flush();
    expect(document.querySelector('[data-topic="persistent://public/p1/orders"]')).not.toHaveTextContent("unknown");
    ipc.handlers.broker_get_topic_summaries = () => { throw new Error("Pulsar Admin 503 at http://localhost:8080"); };
    await flush(15_000);
    // Past one stats interval (60 s) with no successful refresh: data stays, state becomes unknown.
    for (let tick = 0; tick < 4; tick += 1) await flush(15_000);
    expect(screen.getAllByText(/^Refresh failed; showing data from .+ ago\.$/)).toHaveLength(1);
    expect(screen.getByText(/503/)).not.toBeVisible();
    expect(document.querySelector('[data-topic="persistent://public/p1/orders"]')).toHaveTextContent("unknown");
  });
});

describe("TopicsPage stale outcomes (Ruling D19)", () => {
  function slowFind() {
    const gate: { release: () => void } = { release: () => undefined };
    const wait = new Promise<void>((resolve) => { gate.release = resolve; });
    ipc.handlers.broker_find_topic = async (args) => {
      await wait;
      return envelope({ fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, exists: true, partitioned: false, partitionsListed: 0 });
    };
    return gate;
  }
  const startVerify = async () => {
    render(<Harness />);
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "persistent://public/default/remote" } });
    fireEvent.click(screen.getByRole("button", { name: "Open persistent://public/default/remote" }));
    await flush();
  };

  it("a_namespace_change_drops_an_in_flight_verify", async () => {
    const gate = slowFind();
    await startVerify();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Namespace" }), { key: "ArrowDown" });
    fireEvent.click(within(screen.getByRole("listbox", { name: "Namespace" })).getByText("default"));
    gate.release();
    await flush();
    expect(ipc.calls.some((call) => call.command === "broker_open_topic")).toBe(false);
  });

  it("a_filter_change_drops_an_in_flight_verify", async () => {
    const gate = slowFind();
    await startVerify();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "ord" } });
    gate.release();
    await flush();
    expect(ipc.calls.some((call) => call.command === "broker_open_topic")).toBe(false);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a_late_open_failure_after_a_filter_change_shows_no_notice", async () => {
    let fail: (error: Error) => void = () => undefined;
    ipc.handlers.broker_open_topic = () => new Promise((_, reject) => { fail = reject; });
    render(<Harness />);
    await flush();
    fireEvent.click(document.querySelector('[data-topic="persistent://public/p1/orders"]')!);
    await flush();
    fireEvent.change(screen.getByRole("textbox", { name: "Filter topics" }), { target: { value: "ord" } });
    fail(new Error("late failure"));
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});

describe("topics sentences", () => {
  it("an_old_available_snapshot_is_a_names_only_sentence_with_its_age_and_a_fresh_one_is_silent", async () => {
    const { namesOnlySentence } = await import("@/lib/broker-console/topics-sentences");
    const { snapshot, statsUpdateFrequency } = SUMMARIES;
    const observed = Date.parse("2026-10-16T08:00:00Z");
    expect(namesOnlySentence(snapshot, statsUpdateFrequency, observed + 30_000)).toBeNull();
    expect(namesOnlySentence(snapshot, statsUpdateFrequency, observed + 125_000)).toMatchObject({ text: expect.stringMatching(/^Showing names only: the snapshot is .+ old\.$/) });
  });
});
