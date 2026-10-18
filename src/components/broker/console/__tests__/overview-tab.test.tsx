import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { ObservedTopicWorkspace, PublisherStats, SubscriptionStats, TopicStats } from "@penguin/broker-contracts";
import { OBSERVED_WORKSPACE } from "@/test/console-fixtures";
import { BUSY, LOWER_BOUNDS, consumer, observedWith, runtimeEntry } from "@/test/workspace-fixtures";
import { partitionCoverage } from "@/lib/broker-console/partition-coverage";
import type { WorkspaceRuntimeEntry } from "@/hooks/useTopicWorkspace";
import { OverviewTab } from "../workspace/OverviewTab";

const frequency = { ms: 60_000, assumed: false };
const golden = OBSERVED_WORKSPACE as ObservedTopicWorkspace;
const goldenSub = (name: string) => structuredClone(golden.stats.subscriptions.find((sub) => sub.name === name)!);
const goldenAge = (name: string) => structuredClone(golden.subscriptionAges.find((age) => age.subscription === name)!);

function entry(extra: Partial<WorkspaceRuntimeEntry> = {}) {
  return runtimeEntry(BUSY, {
    rateChangedAtMs: 70_000,
    ratePoints: [{ at: 40_000, rateIn: 2, rateOut: 1, kind: "initial" }, { at: 70_000, rateIn: 3, rateOut: 1, kind: "change" }],
    backlogPoints: [{ at: 40_000, value: 12 }, { at: 70_000, value: null }, { at: 100_000, value: 14 }],
    ...extra,
  });
}
function show(e: WorkspaceRuntimeEntry, props: { partitioned?: boolean; onNeeds?: () => void; onShowSubscriptions?: () => void } = {}) {
  return render(<OverviewTab entry={e} frequency={frequency} nowMs={100_000} thresholdMs={300_000} partitioned={props.partitioned ?? false}
    onShowSubscriptions={props.onShowSubscriptions ?? vi.fn()} onNeeds={props.onNeeds ?? vi.fn()} />);
}
const notes = (root: HTMLElement) => within(root).getAllByRole("note", { hidden: true }).map((note) => note.textContent ?? "");

describe("OverviewTab cards and charts (spec §4.2)", () => {
  it("shows rates with the window and the observed change age", () => {
    show(entry());
    expect(screen.getByRole("article", { name: "In / Out msg/s" })).toHaveTextContent("60 s avg · updated 30 s ago");
    expect(screen.getByRole("figure", { name: "Rates" })).toHaveTextContent("60 s avg, a point per broker change");
  });

  it("says no change has been seen rather than inventing an age", () => {
    show(entry({ rateChangedAtMs: null }));
    expect(screen.getByRole("article", { name: "In / Out msg/s" })).toHaveTextContent("no change seen yet");
  });

  it("shows the slowest backlog with a lower-bound oldest age when another age is skewed (E9)", () => {
    show(entry());
    const card = screen.getByRole("article", { name: "Backlog" });
    expect(within(card).getByRole("button", { name: "Backlog: details" })).toBeInTheDocument();
    expect(card).toHaveTextContent("≈ 14");
    expect(card).toHaveTextContent("billing");
    expect(card).toHaveTextContent("Oldest unconsumed ≥ 2 min");
    expect(card.querySelector('[data-value-state="approximate"]')).toHaveTextContent("≈ 14");
  });

  it("draws the backlog chart as backlog values (≈) with a sampling label", () => {
    show(entry());
    expect(screen.getByRole("figure", { name: "Backlog" })).toHaveTextContent("sampled every refresh");
    expect(screen.getByRole("img", { name: /Backlog chart: Backlog, 2 samples, latest ≈ 14/ })).toBeInTheDocument();
  });

  it("renders the oldest age as — with the clock-skew reason when only a skewed age exists (E7)", () => {
    show(runtimeEntry(observedWith([goldenSub("audit")], [goldenAge("audit")]), { rateChangedAtMs: null }));
    const card = screen.getByRole("article", { name: "Backlog" });
    const unavailable = card.querySelector('[data-value-state="unavailable"]')!;
    expect(unavailable).toHaveTextContent("—");
    expect(notes(card.querySelector("small")! as HTMLElement).join(" ")).toContain("Clock skew");
  });

  it("says No subscriptions, not 0, and an unknown backlog is — (not 0)", () => {
    const { unmount } = show(runtimeEntry(observedWith([], [])));
    const card = screen.getByRole("article", { name: "Backlog" });
    expect(card.querySelector('[data-value-state="unavailable"]')).toBeInTheDocument();
    expect(notes(card)).toContain("No subscriptions");
    expect(screen.getByText("No subscriptions.")).toBeInTheDocument();
    unmount();
    const unknown: SubscriptionStats = { ...goldenSub("billing"), msgBacklog: null };
    show(runtimeEntry(observedWith([unknown], [goldenAge("billing")])));
    const card2 = screen.getByRole("article", { name: "Backlog" });
    expect(card2.querySelector('[data-value-state="unavailable"]')).toBeInTheDocument();
    expect(notes(card2)).toContain("A subscription's backlog is unknown.");
  });
});

describe("OverviewTab problem subscriptions", () => {
  it("lists problems first with their reason and counts them honestly", () => {
    const onShowSubscriptions = vi.fn();
    show(entry(), { onShowSubscriptions });
    const table = screen.getByRole("table", { name: "Problem subscriptions" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent("billing");
    expect(rows[1]).toHaveTextContent("No consumers with a backlog");
    expect(rows[2]).toHaveTextContent("audit");
    expect(screen.getByText("1 problem; 1 not assessed.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "All subscriptions" }));
    expect(onShowSubscriptions).toHaveBeenCalledOnce();
  });

  it("renders a skewed oldest age as — with its reason in the table (E7)", () => {
    show(entry());
    const row = within(screen.getByRole("table", { name: "Problem subscriptions" })).getAllByRole("row")[2];
    expect(row.querySelector('[data-value-state="unavailable"]')).toBeInTheDocument();
    expect(notes(row).join(" ")).toContain("Clock skew");
  });

  it("claims no problems only when every subscription was assessed healthy", () => {
    const drained = goldenSub("drained");
    show(runtimeEntry(observedWith([drained], [goldenAge("drained")])));
    expect(screen.getByText("No problems found.")).toBeInTheDocument();
    expect(screen.queryByRole("table", { name: "Problem subscriptions" })).toBeNull();
  });

  it("never reads an unassessed subscription as no problem", () => {
    const unknown: SubscriptionStats = { ...goldenSub("drained"), consumers: [consumer(null)] };
    const data = observedWith([unknown], [goldenAge("drained")], { indeterminate: [{ kind: "consumerBlockedOnUnacked", subscription: "drained", topic: "orders", reason: "unreported" } as never] });
    show(runtimeEntry(data));
    expect(screen.getByText("No problems found; 1 not assessed.")).toBeInTheDocument();
    expect(within(screen.getByRole("table", { name: "Problem subscriptions" })).getAllByRole("row")).toHaveLength(2);
  });
});

describe("OverviewTab partial coverage (Invariant 6)", () => {
  it("shows lower bounds with one coverage sentence and no judgement", () => {
    show(runtimeEntry(LOWER_BOUNDS), { partitioned: true });
    expect(screen.getByText("Covers 2 of 3 partitions.")).toBeInTheDocument();
    expect(screen.getByRole("article", { name: "In / Out msg/s" })).toHaveTextContent("≥ 2.5 / ≥ 1.5");
    const backlogCard = screen.getByRole("article", { name: "Backlog" });
    expect(backlogCard).toHaveTextContent("≥ 7");
    expect(backlogCard).not.toHaveTextContent("≈");
    expect(backlogCard.querySelector('[data-value-state="lowerBound"]')).toHaveTextContent(/^≥ 7$/);
    expect(screen.getByRole("article", { name: "In / Out msg/s" }).querySelectorAll('[data-value-state="lowerBound"]')).toHaveLength(2);
    const table = screen.getByRole("table", { name: "Problem subscriptions" });
    expect(table).toHaveTextContent("not assessed");
    expect(table.querySelector('[data-value-state="lowerBound"]')).toHaveTextContent("≥ 7");
    expect(screen.getByText("1 subscription not assessed.")).toBeInTheDocument();
    expect(screen.queryByText(/problem found|No problems/)).toBeNull();
  });

  it("words the coverage when the partition count is unknown, and omits it for a whole topic", () => {
    expect(partitionCoverage({ ...LOWER_BOUNDS, partitionCount: null })).toBe("Covers 2 listed partitions; the partition count is unknown.");
    expect(partitionCoverage(BUSY)).toBeNull();
    show(entry());
    expect(screen.queryByText(/^Covers /)).toBeNull();
  });
});

describe("OverviewTab on-demand sections (Invariant 9)", () => {
  const sectionButton = (name: string) => screen.getByRole("button", { name });

  it("reads ledger detail only while the Ledger section is open", () => {
    const onNeeds = vi.fn();
    show(entry(), { onNeeds });
    const button = sectionButton("Ledger");
    expect(button).toHaveAttribute("aria-expanded", "false");
    expect(document.getElementById(button.getAttribute("aria-controls")!)).toHaveAttribute("hidden");
    fireEvent.click(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
    expect(onNeeds).toHaveBeenLastCalledWith({ ledger: true });
    expect(document.getElementById(button.getAttribute("aria-controls")!)).toHaveTextContent("Reading ledger detail…");
    fireEvent.click(button);
    expect(onNeeds).toHaveBeenLastCalledWith({ ledger: false });
  });

  it("withdraws an open section's need when the tab is left", () => {
    const open = vi.fn();
    const { unmount } = show(entry(), { onNeeds: open });
    fireEvent.click(sectionButton("Ledger"));
    expect(open).toHaveBeenLastCalledWith({ ledger: true });
    open.mockClear();
    unmount();
    expect(open).toHaveBeenCalledWith({ ledger: false });
    const partitions = vi.fn();
    const second = show(entry(), { partitioned: true, onNeeds: partitions });
    fireEvent.click(sectionButton("Partitions"));
    partitions.mockClear();
    second.unmount();
    expect(partitions).toHaveBeenCalledWith({ partitions: false });
  });

  it("withdraws an open section's need when the topic turns out to be partitioned", () => {
    const onNeeds = vi.fn();
    const props = { entry: entry(), frequency, nowMs: 100_000, thresholdMs: 300_000, onShowSubscriptions: vi.fn(), onNeeds };
    const { rerender } = render(<OverviewTab {...props} partitioned={false} />);
    fireEvent.click(sectionButton("Ledger"));
    expect(onNeeds).toHaveBeenLastCalledWith({ ledger: true });
    onNeeds.mockClear();
    rerender(<OverviewTab {...props} partitioned />);
    expect(onNeeds).toHaveBeenCalledWith({ ledger: false });
    expect(onNeeds).not.toHaveBeenCalledWith(expect.objectContaining({ ledger: true }));
  });

  it("shows ledger counts, and a ledger failure as an alert", () => {
    const known = { status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z", value: { entriesAddedCounter: "42", numberOfEntries: 7, lastConfirmedEntry: { ledgerId: 3, entryId: 9 }, cursors: [] } };
    const { unmount } = show(entry({ internal: known as never }));
    fireEvent.click(sectionButton("Ledger"));
    expect(screen.getByText("3:9")).toBeInTheDocument();
    expect(screen.getByText("42")).toBeInTheDocument();
    unmount();
    show(entry({ internal: { status: "forbidden", reason: "Not allowed to read ledger detail" } as never }));
    fireEvent.click(sectionButton("Ledger"));
    expect(screen.getByRole("alert")).toHaveTextContent("Not allowed to read ledger detail");
  });

  it("says in one sentence that a partitioned topic has no ledger detail in Phase 1 and asks for nothing", () => {
    const onNeeds = vi.fn();
    show(entry(), { partitioned: true, onNeeds });
    fireEvent.click(sectionButton("Ledger"));
    expect(screen.getByText("Ledger detail is not read for a partitioned topic in Phase 1.")).toBeInTheDocument();
    expect(onNeeds).not.toHaveBeenCalled();
  });

  it("lists partitions with an unknown backlog as — (never 0)", () => {
    const onNeeds = vi.fn();
    const partitionStats = (backlog: number | null): TopicStats => ({ ...golden.stats, subscriptions: [{ ...goldenSub("billing"), msgBacklog: backlog }] });
    const sections = { partitionedStats: { status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z", value: { mode: "perPartition", partitionCount: 2, returnedPartitionCount: 2, aggregate: null, perPartition: { "persistent://public/p1/orders-partition-0": partitionStats(5), "persistent://public/p1/orders-partition-1": partitionStats(null) } } } };
    show(entry({ sections: sections as never }), { partitioned: true, onNeeds });
    fireEvent.click(sectionButton("Partitions"));
    expect(onNeeds).toHaveBeenLastCalledWith({ partitions: true });
    const rows = within(screen.getByRole("table", { name: "Partitions" })).getAllByRole("row");
    expect(rows[1]).toHaveTextContent("orders-partition-0");
    expect(rows[1]).toHaveTextContent("≈ 5");
    expect(rows[2].querySelector('[data-value-state="unavailable"]')).toBeInTheDocument();
    expect(rows[2]).not.toHaveTextContent("0");
  });

  it("lists producers truncated with +N more, and says when none are connected", () => {
    const publishers = Array.from({ length: 7 }, (_, index) => ({ ...golden.stats.publishers![0], producerName: `p-${index}` })) as PublisherStats[];
    const data = structuredClone(BUSY);
    data.stats.publishers = publishers;
    const { unmount } = show(runtimeEntry(data));
    fireEvent.click(sectionButton("Producers"));
    expect(screen.getByText("+2 more")).toBeInTheDocument();
    expect(screen.queryByText(/p-6/)).toBeNull();
    unmount();
    show(entry());
    expect(screen.getByText("No producers connected.")).toBeInTheDocument();
  });
});
