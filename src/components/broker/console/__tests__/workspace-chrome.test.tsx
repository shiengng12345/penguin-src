import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

// Fake timers: the Copied notice clears by timer; ages come from the nowMs prop.
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const headerProps = { favorite: false, paused: false, problems: { problems: 0, unknown: 0 }, onToggleFavorite: vi.fn(), onRefresh: vi.fn(), onTogglePause: vi.fn(), onOpenEvidence: vi.fn() };

describe("WorkspaceHeader (spec §4.2)", () => {
  it("shows the badges, the inactive-topic consequence and every ⋯ action", async () => {
    const handlers = { onSend: vi.fn(), onToggleFavorite: vi.fn(), onRefresh: vi.fn(), onTogglePause: vi.fn(), onOpenEvidence: vi.fn() };
    const writeText = vi.fn(async () => undefined);
    Object.assign(navigator, { clipboard: { writeText } });
    render(<WorkspaceHeader tab={opened("orders", true)} entry={entryWithNoSubscriptions()} favorite={false} paused={false} problems={{ problems: 2, unknown: 0 }} {...handlers} />);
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
    render(<WorkspaceHeader tab={opened("orders")} entry={entry} favorite paused problems={{ problems: 0, unknown: 0 }} onToggleFavorite={vi.fn()} onRefresh={vi.fn()} onTogglePause={vi.fn()} onOpenEvidence={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Send message" })).toBeNull();
    expect(screen.queryByText("Deleted when inactive")).toBeNull();
    expect(screen.getByText("paused")).toBeInTheDocument();
  });

  it("marks the partition count as a lower bound when the refresh covers only listed partitions (Invariant 6)", () => {
    const entry = entryWithNoSubscriptions();
    entry.data = { ...entry.data!, partitioned: true, partitionCount: null, partitionsListed: 2, metricsAreLowerBounds: true };
    render(<WorkspaceHeader tab={opened("orders", true)} entry={entry} favorite={false} paused={false} problems={{ problems: 0, unknown: 0 }} onToggleFavorite={vi.fn()} onRefresh={vi.fn()} onTogglePause={vi.fn()} onOpenEvidence={vi.fn()} />);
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

describe("WorkspaceHeader menu, age and partition count (Rulings E10, E15, E16)", () => {
  it("focuses the first item, moves with the arrows, closes on Escape and returns focus to the trigger", () => {
    render(<WorkspaceHeader tab={opened("orders")} entry={entryWithNoSubscriptions()} {...headerProps} />);
    const trigger = screen.getByRole("button", { name: "Topic actions" });
    fireEvent.click(trigger);
    const items = within(screen.getByRole("menu")).getAllByRole("menuitem");
    expect(items[0]).toHaveFocus();
    fireEvent.keyDown(items[0], { key: "ArrowDown" });
    expect(items[1]).toHaveFocus();
    fireEvent.keyDown(items[1], { key: "ArrowUp" });
    fireEvent.keyDown(items[0], { key: "ArrowUp" });
    expect(items[items.length - 1]).toHaveFocus();
    fireEvent.keyDown(items[items.length - 1], { key: "Home" });
    expect(items[0]).toHaveFocus();
    const escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    act(() => { document.dispatchEvent(escape); });
    expect(escape.defaultPrevented).toBe(true);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("closes on an outside press and clears Copied after a few seconds", async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => undefined) } });
    render(<WorkspaceHeader tab={opened("orders")} entry={null} {...headerProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Topic actions" }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Topic actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy URI" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows the data age and marks it stale beyond one stats interval", () => {
    const entry = { ...entryWithNoSubscriptions(), observedAtMs: 100_000 };
    const { rerender } = render(<WorkspaceHeader tab={opened("orders")} entry={entry} {...headerProps} nowMs={112_000} statsIntervalMs={30_000} />);
    expect(screen.getByText("as of 12 s ago")).toBeInTheDocument();
    rerender(<WorkspaceHeader tab={opened("orders")} entry={entry} {...headerProps} nowMs={140_000} statsIntervalMs={30_000} />);
    expect(screen.getByText("as of 40 s ago (stale)")).toBeInTheDocument();
  });

  it("shows no age before the first read, and an unknown partition count as a dash", () => {
    render(<WorkspaceHeader tab={opened("orders", true)} entry={null} {...headerProps} nowMs={1} />);
    expect(screen.getByText("— partitions")).toBeInTheDocument();
    expect(screen.queryByText(/as of/)).toBeNull();
  });
});

describe("WorkspaceHeader partial coverage, skew and copy failure (Ruling E23)", () => {
  const badge = (problems: number, unknown: number, metricsAreLowerBounds = false) => {
    const view = render(<WorkspaceHeader tab={opened("orders")} entry={null} {...headerProps} problems={{ problems, unknown }} metricsAreLowerBounds={metricsAreLowerBounds} />);
    return view;
  };

  it.each([
    [2, 0, false, "2 problems"], [1, 0, false, "1 problem"], [2, 1, false, "≥ 2 problems"], [2, 0, true, "≥ 2 problems"],
    [0, 3, false, "3 not assessed"], [0, 0, true, "Partial data"],
  ])("%i problems, %i unassessed, lower bounds %s reads %s", (problems, unknown, bounds, text) => {
    badge(problems, unknown, bounds);
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("shows no problem badge when everything was assessed and none was found", () => {
    badge(0, 0);
    expect(screen.queryByText(/problem|assessed|Partial/)).toBeNull();
  });

  it("renders a future-dated observation as unknown age with the reason behind the info button", () => {
    const entry = { ...entryWithNoSubscriptions(), observedAtMs: 200_000 };
    render(<WorkspaceHeader tab={opened("orders")} entry={entry} {...headerProps} nowMs={100_000} statsIntervalMs={30_000} />);
    expect(screen.getByText(/as of — \(clock skew\)/)).toBeInTheDocument();
    expect(screen.queryByText(/just now/)).toBeNull();
    expect(screen.getByRole("button", { name: "Clock skew: details" })).toBeInTheDocument();
  });

  it("says so when the clipboard refuses", async () => {
    Object.assign(navigator, { clipboard: { writeText: vi.fn(async () => { throw new Error("denied"); }) } });
    render(<WorkspaceHeader tab={opened("orders")} entry={null} {...headerProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Topic actions" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy URI" }));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByRole("status")).toHaveTextContent("Copy failed.");
  });

  it("closes the menu on Tab", () => {
    render(<WorkspaceHeader tab={opened("orders")} entry={null} {...headerProps} />);
    fireEvent.click(screen.getByRole("button", { name: "Topic actions" }));
    fireEvent.keyDown(screen.getAllByRole("menuitem")[0], { key: "Tab" });
    expect(screen.queryByRole("menu")).toBeNull();
  });
});
