import { describe, expect, it } from "vitest";
import { RATE_DETECTION_TOLERANCE_MS, appendRatePoint, appendSeriesPoint, frequencyMsFor, storedStatsFrequencySecs, type RatePoint } from "../series";

const feed = (samples: Array<[number, number | null]>, frequencyMs = 60_000) =>
  samples.reduce<RatePoint[]>((points, [at, rate]) => appendRatePoint(points, { at, rateIn: rate, rateOut: rate === null ? null : 0 }, frequencyMs), []);

describe("rate step series (spec §4.2, §6.1; Phase 0 V1b)", () => {
  it("the_rate_series_never_samples_faster_than_the_stats_interval", () => {
    // V1b: steady 10 msg/s; the broker average changed at 18.2 s and 76.6 s only.
    const points = feed([[0, 0], [5_000, 0], [18_200, 10], [24_000, 10], [30_000, 12], [76_600, 13], [81_000, 13]]);
    expect(points.map((point) => [point.at, point.rateIn, point.kind])).toEqual([
      [0, 0, "initial"], [18_200, 10, "change"], [76_600, 13, "change"],
    ]);
    // Change points are one broker interval apart, observed through a 5–10 s refresh.
    for (let i = 2; i < points.length; i += 1) expect(points[i].at - points[i - 1].at).toBeGreaterThanOrEqual(60_000 - RATE_DETECTION_TOLERANCE_MS);
  });

  it("records an unknown read once as a gap and resumes after it", () => {
    const points = feed([[0, 5], [10_000, null], [20_000, null], [30_000, 5]]);
    expect(points.map((point) => point.kind)).toEqual(["initial", "gap", "initial"]);
    expect(points[1].rateIn).toBeNull();
  });

  it("assumes 60 s when the broker setting is unreadable", () => {
    expect(frequencyMsFor(30)).toEqual({ ms: 30_000, assumed: false });
    expect(frequencyMsFor(null)).toEqual({ ms: 60_000, assumed: true });
  });

  it("reads the stored stats frequency only through the strict settings parser (Ruling F4)", () => {
    const value = {
      statsUpdateFrequencySecs: 30, deleteInactiveTopicsEnabled: true, deleteInactiveTopicsMode: "delete_when_no_subscriptions" as const,
      deleteInactiveTopicsFrequencySecs: 60, deleteInactiveTopicsMaxInactiveDurationSecs: 60, deleteInactivePartitionedTopicMetadataEnabled: false,
      topicLevelPoliciesEnabled: true,
    };
    const known = { status: "known" as const, freshness: "live" as const, observedAt: "2026-10-16T08:00:00Z" };
    expect(storedStatsFrequencySecs({ ...known, value })).toBe(30);
    expect(storedStatsFrequencySecs(undefined)).toBeNull();
    expect(storedStatsFrequencySecs({ status: "forbidden", reason: "superuser required" })).toBeNull();
    const { topicLevelPoliciesEnabled: _missing, ...sixKeys } = value;
    expect(storedStatsFrequencySecs({ ...known, value: sixKeys as typeof value })).toBeNull();
    expect(storedStatsFrequencySecs({ ...known, value: { ...value, statsUpdateFrequencySecs: "30" as unknown as number } })).toBeNull();
  });
});

describe("backlog series", () => {
  it("samples every refresh, keeps gaps and caps the session window", () => {
    let points = appendSeriesPoint([], { at: 1, value: 5 });
    points = appendSeriesPoint(points, { at: 1, value: 6 });
    points = appendSeriesPoint(points, { at: 2, value: null });
    expect(points).toEqual([{ at: 1, value: 5 }, { at: 2, value: null }]);
    let many: Array<{ at: number; value: number | null }> = [];
    for (let i = 0; i < 200; i += 1) many = appendSeriesPoint(many, { at: i, value: i }, 120);
    expect(many).toHaveLength(120);
    expect(many[0].at).toBe(80);
  });
});
