import { fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SUMMARIES, CONNECTION, summariesWithPartialRow } from "@/test/console-fixtures";
import { buildRowViews, type TopicRowView } from "@/lib/broker-console/topics-view";
import { openByFullName } from "@/lib/broker-console/open-topic";
import { TopicsTable } from "../topics/TopicsTable";

const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;
const views = buildRowViews(SUMMARIES, new Map(), new Set(), fresh);
const sort = { column: "name" as const, direction: "asc" as const };
const rowFor = (name: string) => screen.getAllByRole("row").find((row) => row.getAttribute("data-topic") === name)!;
const table = (list: TopicRowView[], props: Partial<Parameters<typeof TopicsTable>[0]> = {}) =>
  render(<TopicsTable views={list} sort={sort} onSort={vi.fn()} onOpen={vi.fn()} onToggleFavorite={vi.fn()} rowHeight={36} {...props} />);
const partialViews = () => buildRowViews(summariesWithPartialRow(), new Map([["persistent://public/p1/split", [{ at: 1, value: 3 }, { at: 2, value: 4 }]]]), new Set(), fresh);

describe("TopicsTable (spec §4.1)", () => {
  it("renders idle rows with an idle badge and no counts, and loaded rows with ≈ backlog", () => {
    const onOpen = vi.fn();
    table(views, { onOpen });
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
    // Ruling F3: zero subscriptions is a measured state, never "— Unknown".
    const live = rowFor("non-persistent://public/p1/live");
    expect(within(live).getByText("No subscriptions")).toHaveAttribute("data-value-state", "noSubscriptions");
    expect(live).not.toHaveTextContent("Unknown");
    expect(screen.getByRole("columnheader", { name: /Backlog/ })).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: /messages/i })).toBeNull();
  });

  it("an unknown backlog on a topic that has subscriptions is '—' with a reason, not 'No subscriptions' (F3)", () => {
    const orders = SUMMARIES.rows.find((row) => row.shortName === "orders")!;
    const unknownBacklog = { ...orders, metrics: { ...orders.metrics!, maxBacklog: null }, unknownReasons: { maxBacklog: "The snapshot omits backlog." } };
    table(buildRowViews({ ...SUMMARIES, rows: [unknownBacklog] }, new Map(), new Set(), fresh));
    const row = rowFor("persistent://public/p1/orders");
    expect(row).not.toHaveTextContent("No subscriptions");
    expect(within(row).getByRole("button", { name: "Backlog: details" })).toBeInTheDocument();
    expect(row.querySelector('[data-value-state="unavailable"]')).not.toBeNull();
  });

  it("sorts from the header with aria-sort and opens a row by click or Enter", () => {
    const onSort = vi.fn(), onOpen = vi.fn(), onToggleFavorite = vi.fn();
    table(views, { sort: { column: "backlog", direction: "desc" }, onSort, onOpen, onToggleFavorite });
    expect(screen.getByRole("columnheader", { name: /Backlog/ })).toHaveAttribute("aria-sort", "descending");
    expect(screen.getByRole("columnheader", { name: /Topic/ })).toHaveAttribute("aria-sort", "none");
    fireEvent.click(within(screen.getByRole("columnheader", { name: /In msg\/s/ })).getByRole("button"));
    expect(onSort).toHaveBeenCalledWith("rateIn");
    fireEvent.keyDown(rowFor("persistent://public/p1/orders"), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ row: expect.objectContaining({ shortName: "orders" }) }));
    fireEvent.click(rowFor("persistent://public/p1/orders"));
    expect(onOpen).toHaveBeenCalledTimes(2);
    onOpen.mockClear();
    fireEvent.click(within(rowFor("persistent://public/p1/idle")).getByRole("button", { name: "Favorite persistent://public/p1/idle" }));
    expect(onToggleFavorite).toHaveBeenCalledOnce();
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("Enter or Space on a control inside a row acts on the control, not the row (I1)", () => {
    const onOpen = vi.fn();
    table(views, { onOpen });
    const idle = rowFor("persistent://public/p1/idle");
    fireEvent.keyDown(within(idle).getByRole("button", { name: "Favorite persistent://public/p1/idle" }), { key: "Enter" });
    fireEvent.keyDown(within(idle).getByRole("button", { name: "idle: details" }), { key: " " });
    fireEvent.keyDown(within(idle).getByRole("button", { name: "idle: details" }), { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();
  });

  it("the_table_virtualises_a_large_namespace", () => {
    const template = views.find((view) => view.row.shortName === "idle")!;
    const many: TopicRowView[] = Array.from({ length: 2000 }, (_, i) => ({ ...template, row: { ...template.row, fullName: `persistent://public/p1/t${i}`, shortName: `t${i}` } }));
    table(many);
    const bodyRows = screen.getAllByRole("row").filter((row) => row.hasAttribute("data-topic"));
    expect(bodyRows.length).toBeGreaterThan(5);
    expect(bodyRows.length).toBeLessThan(100);
    expect(screen.queryByText("t1999")).toBeNull();
    expect(screen.getByRole("table")).toHaveAttribute("aria-rowcount", "2001");
  });

  it("honours the comfortable 44px row height", () => {
    table(views, { rowHeight: 44 });
    expect(rowFor("persistent://public/p1/orders")).toHaveStyle({ height: "44px" });
  });

  it("shows a partly loaded row's metrics as lower bounds and asserts no problem (Ledger G2, D15)", () => {
    table(partialViews());
    const row = rowFor("persistent://public/p1/split");
    expect(row).toHaveTextContent("partial 1/2");
    expect(row).toHaveTextContent("≥ 14");
    expect(row).not.toHaveTextContent("≈");
    expect(row.querySelectorAll('[data-value-state="lowerBound"]').length).toBeGreaterThanOrEqual(2);
    expect(rowFor("persistent://public/p1/events").querySelector('[data-value-state="lowerBound"]')).toBeNull();
    expect(row).not.toHaveTextContent("no consumer");
    expect(row.querySelector('.bc-badge[data-tone="amber"]')).toBeNull();
    // The coverage reason sits behind the partial badge's ⓘ.
    fireEvent.click(within(row).getByRole("button", { name: "partial: details" }));
    expect(within(row).getByRole("note")).toHaveTextContent("Only 1 of 2 partitions are loaded");
  });

  it("a partial row shows '—' with the coverage reason instead of a sparkline (D16)", () => {
    table(partialViews());
    const row = rowFor("persistent://public/p1/split");
    expect(row.querySelector("polyline, svg.bc-sparkline")).toBeNull();
    expect(within(row).getByRole("button", { name: "Backlog trend: details" })).toBeInTheDocument();
    expect(rowFor("persistent://public/p1/idle").querySelector("svg.bc-sparkline, .bc-sparkline-empty")).toBeNull();
  });

  it("clicking an ⓘ in a partial row never opens the topic (I1)", () => {
    const onOpen = vi.fn();
    table(partialViews(), { onOpen });
    const row = rowFor("persistent://public/p1/split");
    for (const button of within(row).getAllByRole("button", { name: /details/ })) fireEvent.click(button);
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe("openByFullName (§4.2 open rule helper)", () => {
  it("hands a parsed topic to the workspace open, and refuses names that are not topics", () => {
    const open = vi.fn();
    expect(openByFullName(CONNECTION, open, "persistent://public/p1/orders", vi.fn())).toBe(true);
    expect(open).toHaveBeenCalledWith(expect.objectContaining({ connectionId: "c1", fullName: "persistent://public/p1/orders", tenant: "public", namespace: "p1" }));
    expect(openByFullName(CONNECTION, open, "orders", vi.fn())).toBe(false);
    expect(openByFullName(null, open, "persistent://public/p1/orders", vi.fn())).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  });
});
