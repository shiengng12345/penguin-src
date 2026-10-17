import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TopicsKpis } from "@/lib/broker-console/topics-view";
import { CONNECTION, READ_ONLY_CONNECTION, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => ipc.handlers[command](args) }));
const { TopicsHeader } = await import("../topics/TopicsHeader");
const { KpiRow } = await import("../topics/KpiRow");

// Fake timers (Ruling D13): ages come from the nowMs prop, and IPC settles by flushing microtasks, never by wall-clock waits.
const settle = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
beforeEach(() => { vi.useFakeTimers(); ipc.handlers = defaultHandlers(); });
afterEach(() => { vi.useRealTimers(); });

const props = (extra: Partial<Parameters<typeof TopicsHeader>[0]> = {}) => ({
  connection: CONNECTION, tenant: "public", namespace: "p1", onScope: vi.fn(), observedAtMs: 1_000, nowMs: 13_000,
  refreshing: false, onRefresh: vi.fn(), onCreateTopic: vi.fn(), ...extra,
});

describe("TopicsHeader (spec §4.1)", () => {
  it("selects tenant and namespace, shows freshness, refreshes and creates", async () => {
    const p = props();
    render(<TopicsHeader {...p} />);
    await settle();
    expect(screen.getByText("Updated 12 s ago")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Namespace" }), { key: "ArrowDown" });
    fireEvent.click(within(screen.getByRole("listbox", { name: "Namespace" })).getByText("default"));
    expect(p.onScope).toHaveBeenCalledWith("public", "default");
    fireEvent.click(screen.getByRole("button", { name: "Refresh topics" }));
    expect(p.onRefresh).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "New topic" }));
    expect(p.onCreateTopic).toHaveBeenCalledOnce();
  });

  it("changing the tenant clears the namespace", async () => {
    ipc.handlers = defaultHandlers({ broker_list_tenants: () => envelope([{ name: "public" }, { name: "sales" }]) });
    const p = props();
    render(<TopicsHeader {...p} />);
    await settle();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Tenant" }), { key: "ArrowDown" });
    fireEvent.click(within(screen.getByRole("listbox", { name: "Tenant" })).getByText("sales"));
    expect(p.onScope).toHaveBeenCalledWith("sales", "");
  });

  it("picks the tenant's first namespace once listed when none is selected, never one from the previous tenant", async () => {
    const asked: string[] = [];
    ipc.handlers = defaultHandlers({
      broker_list_namespaces: (args) => { asked.push(String(args.tenant)); return envelope([{ tenant: String(args.tenant), name: `${args.tenant}-ns`, full: `${args.tenant}/${args.tenant}-ns` }]); },
    });
    const p = props({ tenant: "public", namespace: "p1" });
    const { rerender } = render(<TopicsHeader {...p} />);
    await settle();
    expect(p.onScope).not.toHaveBeenCalled();
    rerender(<TopicsHeader {...p} tenant="sales" namespace="" />);
    expect(p.onScope).not.toHaveBeenCalled();
    await settle();
    expect(asked).toEqual(["public", "sales"]);
    expect(p.onScope).toHaveBeenCalledOnce();
    expect(p.onScope).toHaveBeenCalledWith("sales", "sales-ns");
  });

  it("keeps the current scope selectable and says in one sentence that the lists failed, raw error behind ⓘ", async () => {
    ipc.handlers = defaultHandlers({ broker_list_namespaces: () => { throw new Error("socket closed"); } });
    render(<TopicsHeader {...props()} />);
    await settle();
    expect(screen.getByRole("combobox", { name: "Namespace" })).toHaveTextContent("p1");
    expect(screen.getByText("Scope lists are unavailable.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Scope lists: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("socket closed");
  });

  it("disables New topic on a read-only connection and says why", async () => {
    render(<TopicsHeader {...props({ connection: READ_ONLY_CONNECTION, observedAtMs: null, nowMs: 0 })} />);
    await settle();
    expect(screen.getByRole("button", { name: "New topic" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "New topic locked: details" }));
    expect(screen.getByRole("note")).toHaveTextContent("This connection is read-only.");
    expect(screen.getByText("Not loaded yet")).toBeInTheDocument();
  });

  it("does not show the previous connection's tenants while the new connection's list loads", async () => {
    ipc.handlers = defaultHandlers({
      broker_list_tenants: (args) => (args.connectionId === "c1" ? envelope([{ name: "public" }, { name: "from-c1" }]) : new Promise(() => {})),
    });
    const p = props();
    const { rerender } = render(<TopicsHeader {...p} />);
    await settle();
    rerender(<TopicsHeader {...p} connection={READ_ONLY_CONNECTION} />);
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Tenant" }), { key: "ArrowDown" });
    expect(within(screen.getByRole("listbox", { name: "Tenant" })).queryByText("from-c1")).toBeNull();
  });

  it("retries failed scope lists when Refresh is pressed", async () => {
    let fail = true;
    ipc.handlers = defaultHandlers({
      broker_list_namespaces: () => { if (fail) throw new Error("socket closed"); return envelope([{ tenant: "public", name: "p1", full: "public/p1" }]); },
    });
    const p = props();
    render(<TopicsHeader {...p} />);
    await settle();
    expect(screen.getByText("Scope lists are unavailable.")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole("button", { name: "Refresh topics" }));
    await settle();
    expect(p.onRefresh).toHaveBeenCalledOnce();
    expect(screen.queryByText("Scope lists are unavailable.")).toBeNull();
  });

  it("disables Refresh while refreshing", async () => {
    render(<TopicsHeader {...props({ refreshing: true })} />);
    await settle();
    expect(screen.getByRole("button", { name: "Refresh topics" })).toBeDisabled();
  });
});

const KPIS: TopicsKpis = {
  total: 7, loaded: 4, partial: 0, rateIn: 8.5, rateOut: 6, rateInLowerBound: false, rateOutLowerBound: false,
  largest: { topic: "persistent://public/p1/orders", subscription: "billing", backlog: 14 }, largestLowerBound: false,
  problems: { noConsumer: 1, backlogGrowing: 2, topics: 2, unknown: 0 },
};
const FREQ = { seconds: 60, assumed: false };
const card = (name: string) => screen.getByRole("article", { name });
const label = (name: string) => within(card(name)).getByText(name, { selector: ".bc-section-label" });

describe("KpiRow", () => {
  it("shows five cards with the rate window, the rate-change age and loaded coverage", () => {
    render(<KpiRow nowMs={61_000} rateChangedAtMs={1_000} frequency={FREQ} kpis={KPIS} />);
    for (const name of ["Topics", "In msg/s", "Out msg/s", "Backlog", "Problems"]) expect(label(name)).toBeInTheDocument();
    expect(within(card("Topics")).getByText("7")).toBeInTheDocument();
    for (const name of ["Topics", "In msg/s", "Out msg/s", "Backlog", "Problems"]) expect(within(card(name)).getByText("loaded 4/7")).toBeInTheDocument();
    expect(card("In msg/s").querySelector('[data-value-state="measured"]')).toHaveTextContent(/^8\.5$/);
    expect(within(card("In msg/s")).getByText("60 s avg · changed 1 min ago")).toBeInTheDocument();
    expect(within(card("Out msg/s")).getByText("60 s avg · changed 1 min ago")).toBeInTheDocument();
    expect(card("Backlog").querySelector('[data-value-state="approximate"]')).toHaveTextContent(/^≈ 14$/);
    expect(within(card("Backlog")).getByText("orders / billing")).toBeInTheDocument();
    expect(within(card("Backlog")).queryByText(/messages/i, { selector: ".bc-kpi-detail, .bc-section-label" })).toBeNull();
    expect(within(card("Problems")).getByText("1 no consumer · 2 backlog growing")).toBeInTheDocument();
  });

  it("explains Backlog behind an ⓘ that says entries, not messages", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={KPIS} />);
    fireEvent.click(within(card("Backlog")).getByRole("button", { name: "Backlog: details" }));
    expect(within(card("Backlog")).getByRole("note")).toHaveTextContent("entries");
  });

  it("renders unknown rates and an absent largest backlog as unavailable, never 0, and an unknown change age as —", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={{ seconds: 60, assumed: true }} kpis={{
      ...KPIS, total: 3, loaded: 0, rateIn: null, rateOut: null, rateInLowerBound: true, rateOutLowerBound: true, largest: null, largestLowerBound: false,
      problems: { noConsumer: 0, backlogGrowing: 0, topics: 0, unknown: 3 },
    }} />);
    for (const name of ["In msg/s", "Out msg/s", "Backlog"]) {
      expect(card(name).querySelector('[data-value-state="unavailable"]')).not.toBeNull();
      expect(card(name).querySelector('[data-value-state="measured"]')).toBeNull();
    }
    expect(within(card("In msg/s")).getByText("60 s avg (assumed) · changed —")).toBeInTheDocument();
    expect(within(card("Problems")).getByText("None found in loaded 0/3")).toBeInTheDocument();
    expect(within(card("Problems")).getByText("3 not assessed")).toBeInTheDocument();
  });

  it("marks each card a lower bound only by its own flag, not by the partial count", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={{
      ...KPIS, partial: 1, rateIn: 3, rateOut: 1, rateInLowerBound: true, rateOutLowerBound: false,
      largest: { topic: "persistent://public/p1/split", subscription: "s", backlog: 9 }, largestLowerBound: true,
    }} />);
    expect(card("In msg/s").querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 3$/);
    expect(card("Out msg/s").querySelector('[data-value-state="lowerBound"]')).toBeNull();
    expect(card("Out msg/s").querySelector('[data-value-state="measured"]')).toHaveTextContent(/^1$/);
    expect(card("Backlog").querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 9$/);
    expect(within(card("In msg/s")).getByText("lower bound")).toBeInTheDocument();
    expect(within(card("Out msg/s")).queryByText("lower bound")).toBeNull();
    expect(within(card("Backlog")).getByText("lower bound")).toBeInTheDocument();
    expect(within(card("Backlog")).getByText("split / s")).toBeInTheDocument();
  });

  it("keeps a lower-bound rate under one decimal as '<0.1', not '≥ <0.1'", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={{ ...KPIS, rateIn: 0.01, rateInLowerBound: true }} />);
    expect(card("In msg/s").querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^<0\.1$/);
  });

  it("renders the Problems count as a lower bound while topics are unassessed, and as exact once none are", () => {
    const { rerender } = render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={{ ...KPIS, problems: { noConsumer: 0, backlogGrowing: 0, topics: 0, unknown: 3 } }} />);
    expect(card("Problems").querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 0$/);
    expect(within(card("Problems")).getByText("None found in loaded 4/7")).toBeInTheDocument();
    rerender(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={{ ...KPIS, problems: { noConsumer: 0, backlogGrowing: 0, topics: 0, unknown: 0 } }} />);
    expect(card("Problems").querySelector('[data-value-state="lowerBound"]')).toBeNull();
    expect(card("Problems").querySelector('[data-value-state="measured"]')).toHaveTextContent(/^0$/);
  });

  it("gives every caption its full text as a title so truncation never hides it", () => {
    render(<KpiRow nowMs={61_000} rateChangedAtMs={1_000} frequency={FREQ} kpis={KPIS} />);
    expect(within(card("Backlog")).getByTitle("orders / billing")).toBeInTheDocument();
    expect(within(card("In msg/s")).getByTitle("60 s avg · changed 1 min ago")).toBeInTheDocument();
  });

  it("shows an unknown rate as — without a lower-bound caption", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={{ ...KPIS, rateIn: null, rateInLowerBound: true }} />);
    expect(card("In msg/s").querySelector('[data-value-state="unavailable"]')).not.toBeNull();
    expect(within(card("In msg/s")).queryByText("lower bound")).toBeNull();
  });

  it("says how many topics were not assessed next to the problem count", () => {
    render(<KpiRow nowMs={0} rateChangedAtMs={null} frequency={FREQ} kpis={{ ...KPIS, problems: { noConsumer: 1, backlogGrowing: 0, topics: 1, unknown: 3 } }} />);
    expect(within(card("Problems")).getByText("1 no consumer")).toBeInTheDocument();
    expect(within(card("Problems")).getByText("loaded 4/7")).toBeInTheDocument();
    expect(within(card("Problems")).getByText("3 not assessed")).toBeInTheDocument();
  });
});
