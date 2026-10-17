import { describe, expect, it } from "vitest";
import type { Anomaly, AnomalyKind, IndeterminateCheck, ObservedTopicWorkspace, SubscriptionBacklogAge, SubscriptionStats } from "@penguin/broker-contracts";
import { OBSERVED_WORKSPACE } from "@/test/console-fixtures";
import { STATUS_BADGE } from "../subscription-ranking";
import { CLOCK_SKEW_REASON, NOT_MEASURED_REASON, valuePrefix } from "../values";
import { WORKSPACE_STATUS_BADGE, blockedOf, oldestBacklogAge, problemSubscriptions, problemSummary, slowestBacklog, subscriptionViews } from "../workspace-view";

const sub = (name: string, patch: Partial<SubscriptionStats> = {}): SubscriptionStats => ({
  name, msgBacklog: 0, unackedMessages: 0, msgRateOut: 0, subType: { state: "named", name: "Shared" }, consumers: [], ...patch,
});
const anomaly = (kind: AnomalyKind, subscription: string): Anomaly => ({ kind, topic: "t", subscription, detail: "d", observedValue: "v" });
const unsure = (kind: AnomalyKind, subscription: string): IndeterminateCheck => ({ kind, topic: "t", subscription, reason: "r" });
const measured = (ageMs: number): SubscriptionBacklogAge => ({ state: "measured", ageMs, earliestPublishMs: 1 });
const SKEW: SubscriptionBacklogAge = { state: "clockSkew", earliestPublishMs: 9 };

interface Shape { subs: SubscriptionStats[]; ages?: Record<string, SubscriptionBacklogAge>; anomalies?: Anomaly[]; indeterminate?: IndeterminateCheck[]; lowerBounds?: boolean }
function workspace({ subs, ages = {}, anomalies = [], indeterminate = [], lowerBounds = false }: Shape): ObservedTopicWorkspace {
  const base = structuredClone(OBSERVED_WORKSPACE as ObservedTopicWorkspace);
  base.stats.subscriptions = subs;
  base.subscriptionAges = Object.entries(ages).map(([subscription, age]) => ({ subscription, age }));
  base.anomalies = anomalies;
  base.indeterminate = indeterminate;
  base.metricsAreLowerBounds = lowerBounds;
  return base;
}
/** A subscription that is fully known and healthy: consumers reported, backlog small, age measured. */
const healthy = (name: string, backlog = 1): Shape["subs"][number] => sub(name, { msgBacklog: backlog });
const views = (shape: Shape, thresholdMs = 300_000) => subscriptionViews(workspace(shape), new Map(), thresholdMs);
const statusOf = (shape: Shape, name: string, thresholdMs?: number) => views(shape, thresholdMs).find((view) => view.sub.name === name)!.status;

describe("workspace derivations (spec §4.2, §4.5)", () => {
  it("takes blocked and no-consumer from the Rust anomaly and indeterminate lists", () => {
    const data = workspace({
      subs: [sub("a"), sub("b"), sub("c")],
      anomalies: [anomaly("consumerBlockedOnUnacked", "a")],
      indeterminate: [unsure("consumerBlockedOnUnacked", "b"), unsure("backlogWithNoConsumer", "b")],
    });
    expect([blockedOf(data, "a"), blockedOf(data, "b"), blockedOf(data, "c")]).toEqual([true, null, false]);
    const byName = Object.fromEntries(subscriptionViews(data, new Map(), 1).map((view) => [view.sub.name, view]));
    expect(byName.b.noConsumer).toBeNull();
    expect(byName.c.noConsumer).toBe(false);
  });

  it("ranks blocked red, no-consumer or old measured age amber, and a fully measured one green", () => {
    const shape: Shape = {
      subs: [healthy("fine"), healthy("blocked", 3), healthy("old", 9), healthy("orphan", 2)],
      ages: { fine: measured(1_000), blocked: measured(1_000), old: measured(600_000), orphan: measured(1_000) },
      anomalies: [anomaly("consumerBlockedOnUnacked", "blocked"), anomaly("backlogWithNoConsumer", "orphan")],
    };
    const result = views(shape);
    expect(result.map((view) => [view.sub.name, view.status])).toEqual([["blocked", "red"], ["old", "amber"], ["orphan", "amber"], ["fine", "green"]]);
    expect(problemSubscriptions(result).map((view) => view.sub.name)).toEqual(["blocked", "old", "orphan"]);
    expect(problemSummary(result)).toEqual({ problems: 3, unknown: 0 });
    expect(result[1].reasons).toEqual(["Oldest backlog older than 5 min"]);
    expect(slowestBacklog(workspace(shape))).toEqual({ subscription: "old", backlog: 9, lowerBound: false });
  });

  it("uses the operator's threshold, not Rust's fixed hour", () => {
    const shape: Shape = { subs: [healthy("a")], ages: { a: measured(120_000) } };
    expect(statusOf(shape, "a", 60_000)).toBe("amber");
    expect(statusOf(shape, "a", 300_000)).toBe("green");
  });

  it("ok_only_when_consumers_and_age_are_measured", () => {
    const base = { subs: [healthy("a")], ages: { a: measured(1_000) } };
    expect(statusOf(base, "a")).toBe("green");
    expect(statusOf({ ...base, indeterminate: [unsure("consumerBlockedOnUnacked", "a")] }, "a")).toBe("unknown");
    expect(statusOf({ ...base, indeterminate: [unsure("backlogWithNoConsumer", "a")] }, "a")).toBe("unknown");
    expect(statusOf({ subs: [healthy("a")], ages: { a: { state: "notMeasured" } } }, "a")).toBe("unknown");
    expect(statusOf({ subs: [healthy("a")], ages: { a: { state: "unknown" } } }, "a")).toBe("unknown");
    expect(statusOf({ subs: [healthy("a")] }, "a")).toBe("unknown");
    expect(statusOf({ subs: [sub("a", { msgBacklog: null })], ages: { a: measured(1) } }, "a")).toBe("unknown");
    // A reported zero backlog needs no age.
    expect(statusOf({ subs: [sub("a", { msgBacklog: 0 })] }, "a")).toBe("green");
    expect(problemSummary(views({ ...base, indeterminate: [unsure("consumerBlockedOnUnacked", "a")] }))).toEqual({ problems: 0, unknown: 1 });
  });

  it("an unknown never outranks a real problem and carries its reason", () => {
    const result = views({ subs: [healthy("u"), healthy("p", 5)], ages: { p: measured(900_000) } });
    expect(result.map((view) => [view.sub.name, view.status])).toEqual([["p", "amber"], ["u", "unknown"]]);
    expect(result[1].reasons).toEqual([`Backlog age: ${NOT_MEASURED_REASON}`]);
  });

  it("clock_skew_is_never_shown_as_an_age", () => {
    const shape: Shape = { subs: [healthy("skewed", 4)], ages: { skewed: SKEW }, indeterminate: [{ kind: "backlogOlderThanThreshold", topic: "t", subscription: "skewed", reason: "r" }] };
    const [view] = views(shape);
    expect(view.status).toBe("unknown");
    expect(view.ageValue).toEqual({ kind: "unavailable", reason: CLOCK_SKEW_REASON });
    expect(view.reasons).toEqual([`Backlog age: ${CLOCK_SKEW_REASON}`]);
    expect(oldestBacklogAge([view])).toEqual({ kind: "unavailable", value: { kind: "unavailable", reason: CLOCK_SKEW_REASON }, ageMs: null });
  });

  it("the oldest age is exact only when every backlogged age is measured", () => {
    const all = views({ subs: [healthy("a"), healthy("b")], ages: { a: measured(120_000), b: measured(30_000) } });
    const exact = oldestBacklogAge(all);
    expect(exact).toMatchObject({ kind: "exact", ageMs: 120_000, value: { kind: "measured", text: "2 min" } });

    for (const missing of [SKEW, { state: "unknown" }, { state: "notMeasured" }, undefined] as (SubscriptionBacklogAge | undefined)[]) {
      const ages: Record<string, SubscriptionBacklogAge> = { a: measured(120_000) };
      if (missing) ages.b = missing;
      const oldest = oldestBacklogAge(views({ subs: [healthy("a"), healthy("b")], ages }));
      expect(oldest.kind).toBe("lowerBound");
      expect(oldest.value).toMatchObject({ kind: "lowerBound", text: "2 min" });
      expect(valuePrefix(oldest.value)).toBe("≥ ");
    }
    // A zero-backlog subscription needs no age and does not demote an exact one.
    expect(oldestBacklogAge(views({ subs: [healthy("a"), sub("empty")], ages: { a: measured(5_000) } })).kind).toBe("exact");
    // noBacklog on a subscription that reports a backlog is a contradiction, not an age.
    expect(oldestBacklogAge(views({ subs: [healthy("a")], ages: { a: { state: "noBacklog" } } })).kind).toBe("unavailable");
  });

  it("distinguishes no subscriptions, no backlog and an unknown backlog", () => {
    expect(slowestBacklog(workspace({ subs: [] }))).toBe("noSubscriptions");
    expect(slowestBacklog(workspace({ subs: [sub("a", { msgBacklog: null }), sub("b", { msgBacklog: 4 })] }))).toBeNull();
    expect(slowestBacklog(workspace({ subs: [sub("a", { msgBacklog: Number.NaN })] }))).toBeNull();
    expect(oldestBacklogAge([]).kind).toBe("noSubscriptions");
    expect(oldestBacklogAge(views({ subs: [sub("a")], ages: { a: { state: "noBacklog" } } })).kind).toBe("noBacklog");
    // Equal backlogs: the name order decides, deterministically.
    expect(slowestBacklog(workspace({ subs: [healthy("b", 3), healthy("a", 3)] }))).toMatchObject({ subscription: "a" });
  });

  it("a lower-bound workspace asserts no judgement (Ruling E8)", () => {
    const shape: Shape = {
      subs: [healthy("b", 3), healthy("o", 9)], lowerBounds: true,
      ages: { b: measured(1_000), o: measured(900_000) },
      anomalies: [anomaly("consumerBlockedOnUnacked", "b")],
    };
    const result = views(shape);
    expect(result.every((view) => view.status === "notAssessed")).toBe(true);
    expect(problemSubscriptions(result)).toEqual([]);
    expect(problemSummary(result)).toEqual({ problems: 0, unknown: 2 });
    expect(result[0].ageValue.kind).toBe("lowerBound");
    expect(slowestBacklog(workspace(shape))).toEqual({ subscription: "o", backlog: 9, lowerBound: true });
    // Growth is not judged either.
    const growing = subscriptionViews(workspace(shape), new Map([["b", [1, 2, 3].map((value, at) => ({ at, value }))]]), 1);
    expect(growing.find((view) => view.sub.name === "b")!.status).toBe("notAssessed");
    // The oldest age over a partial read is at least that old, even when every age was measured.
    expect(oldestBacklogAge(result, true)).toMatchObject({ kind: "lowerBound", ageMs: 900_000 });
    expect(oldestBacklogAge(views({ subs: [sub("e")], lowerBounds: true }), true).kind).toBe("unavailable");
  });

  it("growth over this session ranks amber", () => {
    const data = workspace({ subs: [healthy("g", 3)], ages: { g: measured(1_000) } });
    const rising = [1, 2, 3].map((value, at) => ({ at, value }));
    expect(subscriptionViews(data, new Map([["g", rising]]), 300_000)[0]).toMatchObject({ status: "amber", reasons: ["Backlog growing this session"] });
  });

  it("shares one status-to-badge mapping with the subscriptions page", () => {
    expect(WORKSPACE_STATUS_BADGE.red).toBe(STATUS_BADGE.red);
    expect(WORKSPACE_STATUS_BADGE.amber).toBe(STATUS_BADGE.amber);
    expect(WORKSPACE_STATUS_BADGE.green).toBe(STATUS_BADGE.green);
    expect(WORKSPACE_STATUS_BADGE.unknown).toEqual({ tone: "grey", text: "unknown" });
    expect(WORKSPACE_STATUS_BADGE.notAssessed).toEqual({ tone: "grey", text: "not assessed" });
  });

  it("derives from the Rust golden workspace without inventing statuses", () => {
    const golden = OBSERVED_WORKSPACE as ObservedTopicWorkspace;
    const result = subscriptionViews(golden, new Map(), 300_000);
    expect(result).toHaveLength(golden.stats.subscriptions.length);
    for (const entry of golden.anomalies.filter((item) => item.subscription && item.kind !== "backlogOlderThanThreshold")) {
      const view = result.find((item) => item.sub.name === entry.subscription)!;
      expect(["red", "amber"]).toContain(view.status);
    }
  });
});
