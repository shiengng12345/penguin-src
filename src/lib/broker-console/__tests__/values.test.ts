import { describe, expect, it } from "vitest";
import { SUMMARIES } from "@/test/console-fixtures";
import {
  BACKLOG_INFO, CLOCK_SKEW_REASON, backlogAgeValue, backlogValue, bytesValue, carriesMetrics, countValue,
  effectiveLoadState, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, snapshotAgeMs,
} from "../values";

describe("value states (spec §3.2, Invariant 6)", () => {
  it("renders a broker 0 as 0, a non-zero backlog with ≈, and unknown as unavailable", () => {
    expect(backlogValue(0)).toEqual({ kind: "measured", text: "0", approximate: false });
    expect(backlogValue(1400)).toEqual({ kind: "measured", text: "1,400", approximate: true });
    expect(backlogValue(null, "omitted")).toEqual({ kind: "unavailable", reason: "omitted" });
    expect(countValue(0)).toEqual({ kind: "measured", text: "0", approximate: false });
    expect(rateValue(2.25)).toEqual({ kind: "measured", text: "2.3", approximate: false });
    expect(rateValue(undefined).kind).toBe("unavailable");
    expect(BACKLOG_INFO).toMatch(/entries, not messages/);
  });

  it("formats 64-bit byte sizes without losing their magnitude", () => {
    expect(bytesValue("0")).toEqual({ kind: "measured", text: "0 B", approximate: false });
    expect(bytesValue("4096")).toEqual({ kind: "measured", text: "4.0 KiB", approximate: false });
    expect(bytesValue("18446744073709551615")).toEqual({ kind: "measured", text: "15.9 EiB", approximate: false });
    expect(bytesValue(null).kind).toBe("unavailable");
  });
});

describe("backlog ages (spec §6.1)", () => {
  it("never renders no-backlog, not-measured or clock skew as a zero age", () => {
    expect(formatDuration(500)).toBe("<1 s");
    expect(formatDuration(45_000)).toBe("45 s");
    expect(formatDuration(3 * 60_000)).toBe("3 min");
    expect(formatDuration(2 * 3_600_000 + 5 * 60_000)).toBe("2 h 5 min");
    expect(backlogAgeValue({ state: "measured", ageMs: 86_305, earliestPublishMs: 1 })).toEqual({ kind: "measured", text: "1 min", approximate: false });
    expect(backlogAgeValue({ state: "noBacklog" })).toEqual({ kind: "unavailable", reason: "No backlog" });
    expect(backlogAgeValue({ state: "notMeasured" })).toEqual({ kind: "unavailable", reason: "Not measured" });
    expect(backlogAgeValue({ state: "clockSkew", earliestPublishMs: 9 })).toEqual({ kind: "unavailable", reason: CLOCK_SKEW_REASON });
    expect(backlogAgeValue(undefined)).toEqual({ kind: "unavailable", reason: "Not measured" });
  });
});

describe("rates (spec §6.1, Phase 0 V1b)", () => {
  it("labels the broker's averaging window and flags an assumed one", () => {
    expect(rateWindowLabel({ seconds: 60, assumed: false })).toBe("60 s avg");
    expect(rateWindowLabel({ seconds: 60, assumed: true })).toBe("60 s avg (assumed)");
  });
});

describe("a_snapshot_older_than_one_stats_interval_makes_rows_unknown", () => {
  const observedAt = Date.parse("2026-10-16T08:00:00+00:00");
  const loaded = SUMMARIES.rows.find((row) => row.loadState === "loaded")!;
  const deleted = SUMMARIES.rows.find((row) => row.loadState === "partitionsDeleted")!;
  const frequency = { seconds: 60, assumed: false };

  it("keeps the row's state within one interval and degrades to unknown after it", () => {
    expect(snapshotAgeMs(SUMMARIES.snapshot, observedAt + 30_000)).toBe(30_000);
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, observedAt + 59_000)).toBe("loaded");
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, observedAt + 61_000)).toBe("unknown");
    expect(effectiveLoadState(deleted, SUMMARIES.snapshot, frequency, observedAt + 600_000)).toBe("partitionsDeleted");
    expect(effectiveLoadState(loaded, { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "x" }, frequency, observedAt)).toBe("unknown");
    expect(effectiveLoadState(loaded, { state: "notRequested", reason: "x" }, frequency, observedAt)).toBe("unknown");
    expect(carriesMetrics("loaded") && carriesMetrics("partial") && !carriesMetrics("idle") && !carriesMetrics("unknown")).toBe(true);
  });
});

describe("lower bounds and defensive negatives (Invariant 6, parked G2)", () => {
  it("marks a partial-load value as a distinct lowerBound state and leaves unknowns unknown", () => {
    expect(lowerBoundValue(countValue(3))).toEqual({ kind: "lowerBound", text: "3", approximate: false });
    expect(lowerBoundValue(backlogValue(1400))).toEqual({ kind: "lowerBound", text: "1,400", approximate: true });
    expect(lowerBoundValue(backlogValue(null, "omitted"))).toEqual({ kind: "unavailable", reason: "omitted" });
  });

  it("never clamps a negative measured age to 0", () => {
    expect(backlogAgeValue({ state: "measured", ageMs: -5, earliestPublishMs: 1 })).toEqual({ kind: "unavailable", reason: CLOCK_SKEW_REASON });
  });
});
