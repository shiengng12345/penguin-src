import { parseTopicSummaries, type TopicSummaries, type TopicSummaryRow } from "@penguin/broker-contracts";
import { describe, expect, it } from "vitest";
import { DEFAULT_TOPICS_FILTERS, type TopicsFilters } from "../workspace-state";
import { SUMMARIES } from "@/test/console-fixtures";
import { applyTopicsFilters, buildRowViews, computeKpis, isGrowing, parseTopicUri } from "../topics-view";

const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;
const views = (samples = new Map(), favorites = new Set<string>()) => buildRowViews(SUMMARIES, samples, favorites, fresh);
const filters = (patch: Partial<TopicsFilters> = {}): TopicsFilters => ({ ...DEFAULT_TOPICS_FILTERS, ...patch });
const row = (name: string) => SUMMARIES.rows.find((r) => r.shortName === name)!;

/** Appends a `partial` row (2 partitions listed, 1 loaded, zero-consumer
 *  backlog) and re-tallies coverage so the result still parses (Ruling D2). */
function withPartialRow(): TopicSummaries {
  const orders = row("orders");
  const split: TopicSummaryRow = {
    ...structuredClone(orders), fullName: "persistent://public/p1/split", shortName: "split",
    partitioned: true, partitionsListed: 2, loadState: "partial", metricsAreLowerBounds: true,
    metrics: { ...structuredClone(orders.metrics!), partitionsLoaded: 1 },
  };
  const rows = [...structuredClone(SUMMARIES.rows), split];
  const coverage = { ...SUMMARIES.coverage, total: rows.length, partial: 1 };
  return parseTopicSummaries(structuredClone({ ...SUMMARIES, rows, coverage }));
}
const partialViews = () => buildRowViews(withPartialRow(), new Map(), new Set(), fresh);
const growing = [{ at: 1, value: 3 }, { at: 2, value: 5 }, { at: 3, value: 7 }];

describe("row views (spec §4.1)", () => {
  it("keeps metrics and problems only on loaded rows", () => {
    const byName = Object.fromEntries(views().map((view) => [view.row.shortName, view]));
    expect(byName.orders.problems).toEqual(["noConsumer"]);
    expect(byName.orders.backlog).toBe(14);
    expect(byName.events.backlog).toBe(7);
    expect(byName.idle.backlog).toBeNull();
    expect(byName.idle.problems).toEqual([]);
    expect(byName.ghost.loadState).toBe("partitionsDeleted");
    // consumerCount null is unknown, not zero: no problem.
    expect(byName["no-publishers"].problems).toEqual([]);
    const stale = buildRowViews(SUMMARIES, new Map(), new Set(), fresh + 120_000);
    expect(stale.every((view) => view.problems.length === 0 && view.backlog === null && view.loadState !== "loaded")).toBe(true);
  });

  it("calls a backlog growing only after three strictly increasing measured samples", () => {
    expect(isGrowing([{ at: 1, value: 1 }, { at: 2, value: 2 }])).toBe(false);
    expect(isGrowing([{ at: 1, value: 1 }, { at: 2, value: null }, { at: 3, value: 2 }, { at: 4, value: 3 }])).toBe(true);
    expect(isGrowing([{ at: 1, value: 1 }, { at: 2, value: 2 }, { at: 3, value: 2 }])).toBe(false);
    const samples = new Map([["persistent://public/p1/events", growing]]);
    expect(views(samples).find((view) => view.row.shortName === "events")!.problems).toEqual(["backlogGrowing"]);
  });

  it("asserts no problem on a partial row and says why (Ruling D4)", () => {
    const samples = new Map([["persistent://public/p1/split", growing]]);
    const split = buildRowViews(withPartialRow(), samples, new Set(), fresh).find((view) => view.row.shortName === "split")!;
    expect(split.loadState).toBe("partial");
    expect(split.problems).toEqual([]);
    expect(split.problemsUnknownReason).toContain("1 of 2 partitions");
    expect(split.backlog).toBe(14);
    expect(views().every((view) => view.problemsUnknownReason === null)).toBe(true);
  });
});

describe("KPI cards", () => {
  it("counts loaded rows, sums rates over them and ranks the largest backlog by the broker figure", () => {
    const kpis = computeKpis(views());
    expect(kpis.total).toBe(7);
    expect(kpis.loaded).toBe(4);
    expect(kpis.partial).toBe(0);
    expect(kpis.rateIn).toBeCloseTo(2.5 + 3 + 0 + 3);
    expect(kpis.rateOut).toBeCloseTo(1 + 2 + 0 + 3);
    expect(kpis.rateInLowerBound).toBe(false);
    expect(kpis.largest).toEqual({ topic: "persistent://public/p1/orders", subscription: "billing", backlog: 14 });
    expect(kpis.problems).toEqual({ noConsumer: 1, backlogGrowing: 0, topics: 1, unknown: 3 });
    expect(kpis.largestLowerBound).toBe(false);
    const none = computeKpis(buildRowViews({ ...SUMMARIES, rows: SUMMARIES.rows.filter((r) => !r.metrics) }, new Map(), new Set(), fresh));
    expect(none.rateIn).toBeNull();
    expect(none.largest).toBeNull();
    expect(none.loaded).toBe(0);
  });

  it("marks sums over a partial row as lower bounds (Ruling D5)", () => {
    const kpis = computeKpis(partialViews());
    expect(kpis.loaded).toBe(5);
    expect(kpis.partial).toBe(1);
    expect(kpis.rateIn).toBeCloseTo(8.5 + 2.5);
    expect(kpis.rateInLowerBound).toBe(true);
    expect(kpis.rateOutLowerBound).toBe(true);
    expect(kpis.largestLowerBound).toBe(true);
    expect(kpis.problems).toMatchObject({ topics: 1, unknown: 4 });
  });

  it("marks a sum as a lower bound when a loaded row has a null rate", () => {
    const rows = structuredClone(SUMMARIES.rows);
    rows.find((r) => r.shortName === "events")!.metrics!.msgRateIn = null;
    const kpis = computeKpis(buildRowViews({ ...SUMMARIES, rows }, new Map(), new Set(), fresh));
    expect(kpis.rateIn).toBeCloseTo(2.5 + 0 + 3);
    expect(kpis.rateInLowerBound).toBe(true);
    expect(kpis.rateOutLowerBound).toBe(false);
  });
});

describe("KPI largest-backlog bound", () => {
  const kpisWith = (shortName: string, patch: (metrics: NonNullable<TopicSummaryRow["metrics"]>) => void) => {
    const rows = structuredClone(SUMMARIES.rows).filter((r) => r.metrics);
    patch(rows.find((r) => r.shortName === shortName)!.metrics!);
    return computeKpis(buildRowViews({ ...SUMMARIES, rows }, new Map(), new Set(), fresh));
  };
  it("treats a loaded row with zero subscriptions as a known none", () => {
    expect(kpisWith("live", () => {}).largestLowerBound).toBe(false);
  });
  it("is a lower bound when subscriptions are null or a backlog is unmeasured", () => {
    expect(kpisWith("orders", (m) => { m.subscriptions = null; }).largestLowerBound).toBe(true);
    expect(kpisWith("no-publishers", (m) => { m.subscriptions![0].msgBacklog = null; m.maxBacklog = null; }).largestLowerBound).toBe(true);
  });
  it("is a lower bound when some subscriptions are measured and some are null", () => {
    expect(kpisWith("orders", (m) => { m.subscriptions![0].msgBacklog = null; }).largestLowerBound).toBe(true);
  });
});

describe("filters and sorting", () => {
  it("metric_sorts_and_problem_filters_stay_within_loaded_rows", () => {
    const sorted = applyTopicsFilters(views(), filters({ sort: { column: "backlog", direction: "desc" } }));
    expect(sorted.views.map((view) => view.row.shortName)).toEqual(["orders", "events", "no-publishers", "live", "ghost", "half", "idle"]);
    expect(sorted.caption).toBe("Sorted by backlog within loaded 4/7");
    const ascending = applyTopicsFilters(views(), filters({ sort: { column: "backlog", direction: "asc" } }));
    expect(ascending.views.map((view) => view.row.shortName)).toEqual(["no-publishers", "events", "orders", "live", "ghost", "half", "idle"]);
    const problems = applyTopicsFilters(views(), filters({ problemsOnly: true }));
    expect(problems.views.map((view) => view.row.shortName)).toEqual(["orders"]);
    expect(problems.caption).toBe("Problems within loaded 4/7");
    expect(applyTopicsFilters(views(), filters()).caption).toBe("Loaded 4/7");
  });

  it("sorts malformed storage as unknown instead of throwing", () => {
    const rows = structuredClone(SUMMARIES.rows);
    rows.find((r) => r.shortName === "events")!.metrics!.storageSize = "12x";
    const all = buildRowViews({ ...SUMMARIES, rows }, new Map(), new Set(), fresh);
    const names = applyTopicsFilters(all, filters({ sort: { column: "storage", direction: "desc" } })).views.map((v) => v.row.shortName);
    expect(names.slice(0, 4)).toEqual(["orders", "no-publishers", "live", "events"]);
  });

  it("sorts non-partitioned topics last by partitions, in both directions", () => {
    const order = (direction: "asc" | "desc") => applyTopicsFilters(views(), filters({ sort: { column: "partitions", direction } })).views.map((v) => v.row.shortName);
    expect(order("asc")).toEqual(["ghost", "events", "half", "live", "idle", "no-publishers", "orders"]);
    expect(order("desc")).toEqual(["events", "half", "ghost", "live", "idle", "no-publishers", "orders"]);
  });

  it("names the partial rows in the caption and never lists one under Problems", () => {
    const samples = new Map([["persistent://public/p1/split", growing]]);
    const all = buildRowViews(withPartialRow(), samples, new Set(), fresh);
    const query = applyTopicsFilters(all, filters({ problemsOnly: true }));
    expect(query.views.map((view) => view.row.shortName)).toEqual(["orders"]);
    expect(query.caption).toBe("Problems within loaded 5/8 · 1 partial (lower bounds, no problems asserted)");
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
