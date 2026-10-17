import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

const virtualizerSpy = vi.hoisted(() => ({ options: null as null | Record<string, unknown>, scrollToIndex: vi.fn(), totalSize: 0 }));
vi.mock("@tanstack/react-virtual", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tanstack/react-virtual")>();
  return {
    ...actual,
    useVirtualizer: (options: Parameters<typeof actual.useVirtualizer>[0]) => {
      const virtualizer = actual.useVirtualizer(options);
      virtualizerSpy.options = options as unknown as Record<string, unknown>;
      virtualizerSpy.totalSize = virtualizer.getTotalSize();
      const original = virtualizer.scrollToIndex.bind(virtualizer);
      virtualizer.scrollToIndex = (...args) => { virtualizerSpy.scrollToIndex(...args); original(...args); };
      return virtualizer;
    },
  };
});
import { SUMMARIES, summariesWithPartialRow } from "@/test/console-fixtures";
import { buildRowViews, type TopicRowView } from "@/lib/broker-console/topics-view";
import { openByFullName } from "@/lib/broker-console/open-topic";
import { CONNECTION } from "@/test/console-fixtures";
import { TopicsTable } from "../topics/TopicsTable";

const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;
const sort = { column: "name" as const, direction: "asc" as const };
const template = buildRowViews(SUMMARIES, new Map(), new Set(), fresh).find((view) => view.row.shortName === "idle")!;
const many = (count: number): TopicRowView[] => Array.from({ length: count }, (_, i) => ({ ...template, row: { ...template.row, fullName: `persistent://public/p1/t${i}`, shortName: `t${i}` } }));
const show = (list: TopicRowView[], onOpen = vi.fn()) => {
  render(<TopicsTable views={list} sort={sort} onSort={vi.fn()} onOpen={onOpen} onToggleFavorite={vi.fn()} rowHeight={36} />);
  return onOpen;
};
const bodyRows = () => screen.getAllByRole("row").filter((row) => row.hasAttribute("data-topic"));
const rowFor = (name: string) => bodyRows().find((row) => row.getAttribute("data-topic") === `persistent://public/p1/${name}`)!;

describe("ConsoleGrid keyboard model (Ruling D18)", () => {
  it("is one tab stop: only the active row is tabbable, and row controls are out of the tab order", () => {
    show(many(50));
    expect(bodyRows().filter((row) => row.tabIndex === 0)).toHaveLength(1);
    expect(bodyRows()[0].tabIndex).toBe(0);
    for (const button of within(bodyRows()[3]).getAllByRole("button")) expect(button.tabIndex).toBe(-1);
  });

  it("ArrowDown/ArrowUp move focus and the tab stop", () => {
    show(many(50));
    bodyRows()[0].focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
    expect(document.activeElement).toBe(rowFor("t1"));
    expect(rowFor("t1").tabIndex).toBe(0);
    expect(rowFor("t0").tabIndex).toBe(-1);
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(document.activeElement).toBe(rowFor("t0"));
  });

  it("End focuses a row far beyond the window, and focus survives scrolling the list", () => {
    show(many(2000));
    bodyRows()[0].focus();
    fireEvent.keyDown(document.activeElement!, { key: "End" });
    expect(document.activeElement).toBe(rowFor("t1999"));
    const scroller = document.querySelector(".bc-grid-body") as HTMLElement;
    scroller.scrollTop = 0;
    fireEvent.scroll(scroller);
    expect(rowFor("t1999")).toBeTruthy();
    expect(document.activeElement).toBe(rowFor("t1999"));
    fireEvent.keyDown(document.activeElement!, { key: "Home" });
    expect(document.activeElement).toBe(rowFor("t0"));
    fireEvent.keyDown(document.activeElement!, { key: "PageDown" });
    expect(Number(document.activeElement!.getAttribute("data-index"))).toBeGreaterThan(5);
  });

  it("Enter and Space activate the active row", () => {
    const onOpen = show(many(5));
    bodyRows()[2].focus();
    fireEvent.keyDown(rowFor("t2"), { key: " " });
    fireEvent.keyDown(rowFor("t2"), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledTimes(2);
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ row: expect.objectContaining({ shortName: "t2" }) }));
  });

  it("ArrowRight reaches a row's controls, which never activate the row; ArrowLeft returns", () => {
    const onOpen = show(many(5));
    bodyRows()[0].focus();
    fireEvent.keyDown(rowFor("t0"), { key: "ArrowRight" });
    const star = screen.getByRole("button", { name: "Favorite persistent://public/p1/t0" });
    expect(document.activeElement).toBe(star);
    fireEvent.keyDown(star, { key: " " });
    fireEvent.keyDown(star, { key: "Enter" });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(star, { key: "ArrowRight" });
    expect(document.activeElement).toBe(within(rowFor("t0")).getByRole("button", { name: "idle: details" }));
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    fireEvent.keyDown(document.activeElement!, { key: "ArrowLeft" });
    expect(document.activeElement).toBe(rowFor("t0"));
  });

  it("the header and the rows share one scroll container, so they scroll sideways together", () => {
    show(many(5));
    const scroller = document.querySelector(".bc-grid-body")!;
    expect(scroller.contains(screen.getAllByRole("row")[0])).toBe(true);
    expect(scroller.contains(bodyRows()[0])).toBe(true);
    expect((scroller.firstElementChild as HTMLElement).style.minWidth).not.toBe("");
  });
});

describe("partial rows and openByFullName errors", () => {
  it("a partial row with zero subscriptions is not 'No subscriptions' (F3, Invariant 6)", () => {
    const summaries = summariesWithPartialRow();
    const split = summaries.rows.find((row) => row.shortName === "split")!;
    const emptied = { ...split, metrics: { ...split.metrics!, maxBacklog: null, subscriptions: [] } };
    show(buildRowViews({ ...summaries, rows: [emptied] }, new Map(), new Set(), fresh));
    const row = rowFor("split");
    expect(row).not.toHaveTextContent("No subscriptions");
    expect(row.querySelector('[data-value-state="noSubscriptions"]')).toBeNull();
    expect(within(row).getByRole("button", { name: "Backlog: details" })).toBeInTheDocument();
  });

  it("reports a rejected open through onError instead of dropping it", async () => {
    const onError = vi.fn();
    expect(openByFullName(CONNECTION, () => Promise.reject(new Error("boom")), "persistent://public/p1/orders", onError)).toBe(true);
    await vi.waitFor(() => expect(onError).toHaveBeenCalledWith("boom"));
    const thrown = vi.fn();
    openByFullName(CONNECTION, () => { throw new Error("sync"); }, "persistent://public/p1/orders", thrown);
    expect(thrown).toHaveBeenCalledWith("sync");
  });
});

describe("ConsoleGrid fix round 2", () => {
  it("keeps a scrolled-to row below the sticky header (configuration; jsdom has no geometry)", () => {
    show(many(50));
    expect(virtualizerSpy.options).toMatchObject({ scrollMargin: 32, scrollPaddingStart: 32 });
    expect((document.querySelector(".bc-grid-body") as HTMLElement)).toBeTruthy();
    bodyRows()[3].focus();
    fireEvent.keyDown(document.activeElement!, { key: "ArrowUp" });
    expect(virtualizerSpy.scrollToIndex).toHaveBeenCalledWith(2);
  });

  it("sizes the row box to the rows alone (the header is not subtracted twice)", () => {
    show(many(50));
    const box = bodyRows()[0].parentElement as HTMLElement;
    expect(box.style.height).toBe(`${50 * 36}px`);
  });

  it("ignores key repeat for Enter and Space", () => {
    const onOpen = show(many(3));
    bodyRows()[1].focus();
    fireEvent.keyDown(rowFor("t1"), { key: "Enter", repeat: true });
    fireEvent.keyDown(rowFor("t1"), { key: " ", repeat: true });
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.keyDown(rowFor("t1"), { key: "Enter" });
    expect(onOpen).toHaveBeenCalledOnce();
  });

  it("keeps the active row by key after a re-sort", () => {
    const list = many(5);
    const { rerender } = render(<TopicsTable views={list} sort={sort} onSort={vi.fn()} onOpen={vi.fn()} onToggleFavorite={vi.fn()} rowHeight={36} />);
    act(() => { bodyRows()[2].focus(); });
    expect(rowFor("t2").tabIndex).toBe(0);
    rerender(<TopicsTable views={[...list.slice(3), ...list.slice(0, 3)]} sort={{ column: "name", direction: "desc" }} onSort={vi.fn()} onOpen={vi.fn()} onToggleFavorite={vi.fn()} rowHeight={36} />);
    expect(document.activeElement).toBe(rowFor("t2"));
    expect(bodyRows().filter((row) => row.tabIndex === 0).map((row) => row.getAttribute("data-topic"))).toEqual(["persistent://public/p1/t2"]);
  });

  it("describes the ArrowRight shortcut on the table", () => {
    show(many(2));
    expect(screen.getByRole("table")).toHaveAttribute("title", expect.stringContaining("Right arrow reaches a row's controls"));
  });
});
