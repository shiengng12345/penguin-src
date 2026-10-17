import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { useMemo } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicSummaries } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import { CONNECTION, SUMMARIES, defaultHandlers, envelope, summariesWithPartialRow } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");
const { useTopicSummaries } = await import("@/hooks/useTopicSummaries");
const { SubscriptionsPage } = await import("../subscriptions/SubscriptionsPage");

const stub = vi.hoisted(() => ({ openTopic: null as null | ((...args: unknown[]) => unknown) }));

function Harness() {
  const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const scope = workspace.scope && workspace.scope.namespace ? { tenant: workspace.scope.tenant, namespace: workspace.scope.namespace } : null;
  const summaries = useTopicSummaries(workspace.connection, scope, { random: () => 0 });
  const patched = stub.openTopic ? { ...workspace, openTopic: stub.openTopic as typeof workspace.openTopic } : workspace;
  return <SubscriptionsPage workspace={patched} summaries={summaries} nowMs={Date.now()} />;
}
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const dataRows = () => screen.queryAllByRole("row").filter((row) => row.hasAttribute("data-topic"));
const brokerCalls = () => ipc.calls.filter((call) => call.command.startsWith("broker_"));

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:12Z"));
  resetBrokerPollingBudgetForTests();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
  stub.openTopic = null;
});
afterEach(() => { vi.useRealTimers(); });

describe("SubscriptionsPage (spec §4.5)", () => {
  it("shows problems only by default, states coverage and opens the topic's Subscriptions tab", async () => {
    render(<Harness />);
    await flush();
    expect(screen.getByRole("button", { name: "Problems only" })).toHaveAttribute("aria-pressed", "true");
    expect(dataRows()).toHaveLength(1);
    expect(dataRows()[0]).toHaveTextContent("billing");
    expect(dataRows()[0]).toHaveTextContent("No consumers with a backlog");
    expect(screen.getByRole("status")).toHaveTextContent("Loaded 4/7 topics · snapshot 12 s old");
    expect(screen.getByRole("status")).not.toHaveTextContent("age measured");
    // Backlog age and delivered-not-acked are not in the snapshot: "—", never a number.
    expect(within(dataRows()[0]).getAllByText("—").length).toBeGreaterThanOrEqual(2);
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    expect(dataRows()).toHaveLength(4);
    fireEvent.click(dataRows()[0]);
    await flush();
    expect(ipc.calls.filter((call) => call.command === "broker_open_topic").at(-1)).toMatchObject({ args: { topic: "orders" } });
    // The open itself is the broker's non-loading probe; nothing loading is issued by the page.
    expect(ipc.calls.filter((call) => ipcLoadClass(call.command) === "loading")).toEqual([]);
  });

  it("never labels the backlog column in messages and never implies a measured age", async () => {
    render(<Harness />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    const head = screen.getAllByRole("columnheader");
    expect(head.map((cell) => cell.getAttribute("aria-label"))).toContain("Backlog");
    expect(screen.getByRole("button", { name: "Backlog: details" })).toBeTruthy();
    for (const row of dataRows()) expect(row).not.toHaveTextContent(/\d+\s*(s|min|h) old/);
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
    expect(screen.getByText(/^Showing names only: this credential cannot read/)).toBeTruthy();
    expect(dataRows()).toHaveLength(0);
  });

  it("shows a partly loaded topic's subscription metrics as lower bounds and asserts no problem (Ledger G2, D4)", async () => {
    ipc.handlers.broker_get_topic_summaries = () => envelope(summariesWithPartialRow());
    render(<Harness />);
    await flush();
    // Problems only: the partial topic's subscriptions stay visible as not assessed (D20), never as "no problems".
    expect(dataRows()).toHaveLength(2);
    expect(dataRows().every((row) => row.textContent?.includes("not assessed"))).toBe(true);
    expect(screen.queryByText(/No problems found/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    const billing = dataRows().find((row) => row.textContent?.includes("split") && row.textContent.includes("billing"))!;
    expect(billing).toHaveTextContent("≥ 14");
    expect(billing).not.toHaveTextContent("≈");
    expect(billing).not.toHaveTextContent("No consumers");
    expect(billing).toHaveTextContent("not assessed");
    expect(billing.querySelector('[data-testid="sparkline-segment"]')).toBeNull();
    expect(billing.querySelectorAll('[data-value-state="lowerBound"]').length).toBeGreaterThanOrEqual(3);
    expect(screen.getByRole("status")).toHaveTextContent("1 partial (lower bounds, not assessed)");
  });

  it("browsing and refresh ticks issue only local or non-loading commands until a row is activated (Invariant 9)", async () => {
    render(<Harness />);
    await flush();
    for (let tick = 0; tick < 3; tick += 1) await flush(15_000);
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    await flush();
    expect(ipc.calls.filter((call) => call.command === "broker_get_topic_summaries").length).toBeGreaterThanOrEqual(4);
    expect(brokerCalls().every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
    fireEvent.click(dataRows()[0]);
    await flush();
    expect(brokerCalls().some((call) => call.command === "broker_open_topic")).toBe(true);
  });

  it("View backlog messages goes through the open rule too, on the Messages tab", async () => {
    render(<Harness />);
    await flush();
    const before = ipc.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /View backlog messages for orders\/billing/ }));
    await flush();
    const after = ipc.calls.slice(before).filter((call) => call.command.startsWith("broker_"));
    expect(after.filter((call) => call.command === "broker_open_topic")).toHaveLength(1);
    expect(after.find((call) => call.command === "broker_open_topic")?.args).toMatchObject({ topic: "orders" });
    expect(after.some((call) => ipcLoadClass(call.command) === "loading")).toBe(false);
  });

  it("keeps not-assessed rows after the problem rows under Problems only, and says 'No problems found' only with neither (D20)", async () => {
    const mixed = summariesWithPartialRow();
    // events/s gets no consumers: a complete topic with a real problem.
    mixed.rows = mixed.rows.map((row) => (row.shortName === "events" ? { ...row, metrics: { ...row.metrics!, subscriptions: row.metrics!.subscriptions!.map((s) => ({ ...s, consumerCount: 0 })) } } : row));
    ipc.handlers.broker_get_topic_summaries = () => envelope(mixed);
    render(<Harness />);
    await flush();
    expect(dataRows().map((row) => row.textContent?.includes("not assessed"))).toEqual([false, true, true]);
    expect(dataRows()[0]).toHaveTextContent("No consumers with a backlog");
    expect(screen.getAllByRole("button", { name: "not assessed: details" })).toHaveLength(2);
  });

  it("says 'No problems found in loaded topics.' when nothing is a problem and nothing is unassessed", async () => {
    const calm = structuredClone(SUMMARIES);
    calm.rows = calm.rows.map((row) => (row.metrics?.subscriptions ? { ...row, metrics: { ...row.metrics, subscriptions: row.metrics.subscriptions.map((s) => ({ ...s, consumerCount: 1 })) } } : row));
    ipc.handlers.broker_get_topic_summaries = () => envelope(calm);
    render(<Harness />);
    await flush();
    expect(dataRows()).toHaveLength(0);
    expect(screen.getByText("No problems found in loaded topics.")).toBeTruthy();
  });

  it("opens the Messages tab for View backlog messages and the Subscriptions tab for a row", async () => {
    const spy = vi.fn(async () => undefined);
    stub.openTopic = spy;
    render(<Harness />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: /View backlog messages for orders\/billing/ }));
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ shortName: "orders" }), { tab: "messages" });
    fireEvent.click(dataRows()[0]);
    expect(spy).toHaveBeenLastCalledWith(expect.objectContaining({ shortName: "orders" }), { tab: "subscriptions" });
  });

  it("reports an open that throws in one sentence, and clears it on the next open", async () => {
    const spy = vi.fn(async (): Promise<void> => { throw new Error("boom"); });
    stub.openTopic = spy;
    render(<Harness />);
    await flush();
    fireEvent.click(dataRows()[0]);
    await flush();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    // The broker's text sits behind the info tip, not in the primary sentence (copy rule §3.2).
    expect(screen.getByRole("alert").firstChild).toHaveTextContent(/^Could not open persistent:\/\/public\/p1\/orders\.$/);
    expect(within(screen.getByRole("alert")).getByRole("button", { name: /Details/ })).toHaveAccessibleDescription("boom");
    spy.mockImplementation(async () => undefined);
    fireEvent.click(dataRows()[0]);
    await flush();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("after an auth failure it says why refresh stopped and offers a refresh control", async () => {
    render(<Harness />);
    await flush();
    ipc.handlers.broker_get_topic_summaries = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "superuser required", retryable: false } });
    await flush(15_000);
    expect(screen.getByText("Auto-refresh stopped: access was denied.")).toBeTruthy();
    expect(screen.getAllByText(/^Refresh failed; showing data from .+ ago\.$/)).toHaveLength(1);
    ipc.handlers.broker_get_topic_summaries = defaultHandlers().broker_get_topic_summaries;
    fireEvent.click(screen.getByRole("button", { name: "Refresh subscriptions" }));
    await flush();
    expect(screen.queryByText("Auto-refresh stopped: access was denied.")).toBeNull();
    expect(screen.queryByText(/^Refresh failed/)).toBeNull();
  });

  it("shows list warnings behind an info tip, like Topics", async () => {
    const base = defaultHandlers().broker_get_topic_summaries;
    ipc.handlers.broker_get_topic_summaries = (args) => { const result = base(args) as { warnings: string[] }; return { ...result, warnings: ["partition lookup skipped"] }; };
    render(<Harness />);
    await flush();
    expect(screen.getByText("Some details are unavailable.")).toBeTruthy();
    expect(within(screen.getByText("Some details are unavailable.")).getByRole("button", { name: /Details/ })).toHaveAccessibleDescription("partition lookup skipped");
  });

  it("writes no NUL into the row key", async () => {
    render(<Harness />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Problems only" }));
    for (const row of dataRows()) expect(row.getAttribute("data-topic")).not.toContain("\u0000");
  });
});
