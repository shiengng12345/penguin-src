import { describe, expect, it } from "vitest";
import type { TopicLoadState } from "@penguin/broker-contracts";
import { SUMMARIES } from "@/test/console-fixtures";
import {
  BACKLOG_INFO, CLOCK_SKEW_REASON, backlogAgeValue, backlogValue, bytesValue, carriesMetrics, countValue,
  effectiveLoadState, formatDuration, lowerBoundValue, rateValue, rateWindowLabel, snapshotAgeMs, snapshotIsStale, valuePrefix,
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

  const at = (ms: number) => observedAt + ms;
  const stale = (state: TopicLoadState) => ({ ...loaded, loadState: state });

  it("keeps the row's state within one interval", () => {
    expect(snapshotAgeMs(SUMMARIES.snapshot, at(30_000))).toBe(30_000);
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, at(59_000))).toBe("loaded");
  });

  it("is still fresh at exactly one interval and unknown just after", () => {
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, at(60_000))).toBe("loaded");
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, at(60_001))).toBe("unknown");
  });

  it("degrades loaded, partial and idle rows alike once stale", () => {
    for (const state of ["loaded", "partial", "idle"] as const) {
      expect(effectiveLoadState(stale(state), SUMMARIES.snapshot, frequency, at(61_000))).toBe("unknown");
      expect(effectiveLoadState(stale(state), SUMMARIES.snapshot, frequency, at(1_000))).toBe(state);
    }
  });

  it.each([0, -5, Number.NaN, Number.POSITIVE_INFINITY])("treats an unusable interval (%s) as the assumed 60 s window (E17)", (seconds) => {
    const unusable = { seconds, assumed: false };
    expect(snapshotIsStale(SUMMARIES.snapshot, unusable, at(60_000))).toBe(false);
    expect(snapshotIsStale(SUMMARIES.snapshot, unusable, at(60_001))).toBe(true);
  });

  it("uses an assumed frequency's seconds as the window", () => {
    const assumed = { seconds: 30, assumed: true };
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, assumed, at(30_000))).toBe("loaded");
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, assumed, at(31_000))).toBe("unknown");
  });

  it("leaves partitionsDeleted and unknown rows as they are however old", () => {
    expect(effectiveLoadState(deleted, SUMMARIES.snapshot, frequency, at(600_000))).toBe("partitionsDeleted");
    expect(effectiveLoadState({ ...loaded, loadState: "unknown" }, SUMMARIES.snapshot, frequency, at(0))).toBe("unknown");
  });

  it("is unknown without an available snapshot", () => {
    expect(effectiveLoadState(loaded, { state: "unavailable", status: "forbidden", code: "FORBIDDEN", reason: "x" }, frequency, observedAt)).toBe("unknown");
    expect(effectiveLoadState(loaded, { state: "notRequested", reason: "x" }, frequency, observedAt)).toBe("unknown");
  });

  it("is unknown for an unparsable observedAt", () => {
    const bad = { state: "available", observedAt: "not a date", scope: "connectionBroker" } as const;
    expect(snapshotAgeMs(bad, observedAt)).toBeNull();
    expect(effectiveLoadState(loaded, bad, frequency, observedAt)).toBe("unknown");
  });

  it("is unknown, not loaded, for a future-dated snapshot (clock skew)", () => {
    expect(snapshotAgeMs(SUMMARIES.snapshot, observedAt - 5_000)).toBeNull();
    expect(effectiveLoadState(loaded, SUMMARIES.snapshot, frequency, observedAt - 5_000)).toBe("unknown");
  });

  it("carries metrics only for loaded and partial rows", () => {
    expect(carriesMetrics("loaded")).toBe(true);
    expect(carriesMetrics("partial")).toBe(true);
    expect(carriesMetrics("idle")).toBe(false);
    expect(carriesMetrics("unknown")).toBe(false);
    expect(carriesMetrics("partitionsDeleted")).toBe(false);
  });
});

describe("lower bounds and defensive negatives (Invariant 6, parked G2)", () => {
  it("marks a partial-load value as a distinct lowerBound state and leaves unknowns unknown", () => {
    expect(lowerBoundValue(countValue(3))).toEqual({ kind: "lowerBound", text: "3", approximate: false });
    expect(lowerBoundValue(backlogValue(1400))).toEqual({ kind: "lowerBound", text: "1,400", approximate: false });
    expect(lowerBoundValue(backlogValue(null, "omitted"))).toEqual({ kind: "unavailable", reason: "omitted" });
  });

  it("keeps a lower bound of a rate below 0.1 as <0.1, never \"≥ <0.1\" (Ruling H1)", () => {
    expect(lowerBoundValue(rateValue(0.04))).toEqual({ kind: "lowerBound", text: "<0.1", approximate: false });
    expect(valuePrefix(lowerBoundValue(rateValue(0.04)))).toBe("");
    expect(valuePrefix(lowerBoundValue(rateValue(2.5)))).toBe("≥ ");
    expect(valuePrefix(backlogValue(1400))).toBe("≈ ");
    expect(valuePrefix(countValue(3))).toBe("");
  });

  it("never clamps a negative measured age to 0", () => {
    expect(backlogAgeValue({ state: "measured", ageMs: -5, earliestPublishMs: 1 })).toEqual({ kind: "unavailable", reason: CLOCK_SKEW_REASON });
  });
});

describe("edge values never render as a plausible number", () => {
  it("shows a small non-zero rate as <0.1, not 0", () => {
    expect(rateValue(0.04)).toEqual({ kind: "measured", text: "<0.1", approximate: false });
    expect(rateValue(0.05)).toMatchObject({ text: "0.1" });
    expect(rateValue(0)).toMatchObject({ text: "0" });
  });

  it("treats NaN, infinities and negatives as unavailable", () => {
    for (const bad of [Number.NaN, Infinity, -Infinity, -5]) {
      expect(backlogValue(bad).kind).toBe("unavailable");
      expect(countValue(bad).kind).toBe("unavailable");
      expect(rateValue(bad).kind).toBe("unavailable");
      expect(formatDuration(bad)).toBe("—");
    }
    expect(backlogAgeValue({ state: "measured", ageMs: Number.NaN, earliestPublishMs: 1 }).kind).toBe("unavailable");
  });
});
