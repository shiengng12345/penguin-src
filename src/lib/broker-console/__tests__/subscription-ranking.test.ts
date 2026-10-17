import { describe, expect, it } from "vitest";
import type { SummarySubscription } from "@penguin/broker-contracts";
import { SUMMARIES, summariesWithPartialRow } from "@/test/console-fixtures";
import { rankSubscriptions, subscriptionStatus, subscriptionsCaption } from "../subscription-ranking";

const sub = (patch: Partial<SummarySubscription>): SummarySubscription => ({ name: "s", subType: { state: "named", name: "Shared" }, msgBacklog: 0, msgRateOut: 0, consumerCount: 1, ...patch });
const status = (patch: Partial<SummarySubscription>, extra: Partial<{ growing: boolean; ageMs: number | null; blocked: boolean | null }> = {}) =>
  subscriptionStatus({ subscription: sub(patch), growing: false, ageMs: null, thresholdMs: 300_000, blocked: null, ...extra });
const fresh = Date.parse("2026-10-16T08:00:00+00:00") + 1_000;

describe("§4.5 status rules", () => {
  it("never calls a non-zero backlog alone red", () => {
    expect(status({ msgBacklog: 10_000, consumerCount: 3 }).status).toBe("green");
  });
  it("is amber for no consumers with a backlog, a growing backlog, or a measured old age", () => {
    expect(status({ msgBacklog: 5, consumerCount: 0 })).toEqual({ status: "amber", reasons: ["No consumers with a backlog"] });
    expect(status({ msgBacklog: 0, consumerCount: 0 }).status).toBe("green");
    expect(status({ msgBacklog: 5 }, { growing: true }).reasons).toEqual(["Backlog growing this session"]);
    expect(status({ msgBacklog: 5 }, { ageMs: 301_000 }).reasons).toEqual(["Oldest backlog older than 5 min"]);
    expect(status({ msgBacklog: 5 }, { ageMs: null }).status).toBe("green");
  });
  it("is red only for a measured block", () => {
    expect(status({}, { blocked: true }).status).toBe("red");
    expect(status({ consumerCount: null }, { blocked: null }).status).toBe("green");
  });
});

describe("ranking", () => {
  it("ranks loaded topics' subscriptions red, amber, green then by backlog", () => {
    const result = rankSubscriptions(SUMMARIES, new Map(), fresh, 300_000);
    expect(result.rows.map((row) => `${row.topic.shortName}/${row.subscription.name}:${row.status}`)).toEqual([
      "orders/billing:amber", "events/s:green", "orders/audit:green", "no-publishers/x:green",
    ]);
    expect(result.loadedTopics).toBe(4);
    expect(result.totalTopics).toBe(7);
    expect(result.ageMeasured).toBe(0);
    expect(subscriptionsCaption(result, 12_000)).toBe("Loaded 4/7 topics · snapshot 12 s old · age measured 0/4");
  });

  it("ranks nothing when the snapshot is stale (every topic becomes unknown)", () => {
    const result = rankSubscriptions(SUMMARIES, new Map(), fresh + 120_000, 300_000);
    expect(result.rows).toEqual([]);
    expect(result.loadedTopics).toBe(0);
  });

  it("asserts no status for a partly loaded topic's subscriptions (Ledger D4)", () => {
    const result = rankSubscriptions(summariesWithPartialRow(), new Map(), fresh, 300_000);
    const split = result.rows.filter((row) => row.topic.shortName === "split");
    expect(split.map((row) => row.subscription.name).sort()).toEqual(["audit", "billing"]);
    // billing has consumerCount 0 and a backlog: complete data would be amber; partial data asserts nothing.
    expect(split.every((row) => !row.assessed && row.status === "green" && row.reasons.length === 0)).toBe(true);
    expect(result.rows.some((row) => row.status === "amber")).toBe(false);
    expect(result.partialTopics).toBe(1);
    expect(subscriptionsCaption(result, 1_000)).toContain("1 partial (lower bounds, not assessed)");
  });
});
