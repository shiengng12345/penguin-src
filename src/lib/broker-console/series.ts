// Workspace session series (spec §4.2 charts, §6.1; Phase 0 V1b). Rates are
// broker averages recomputed every statsUpdateFrequencyInSecs, so the rate
// series is a step series: a point only when the average changes, never two
// change points closer than one interval. Backlog is live and is sampled at
// every workspace refresh. Unknown reads are gaps, never zeros.
import { parseBrokerRuntimeSettings, type BrokerRuntimeSettings, type ObserveValue } from "@penguin/broker-contracts";
import type { BacklogSample } from "./topics-view";

//
// `RatePoint.at` is when this series saw the average change, under its own
// tolerance. The "updated" age is owned by the consumer's change detector
// (the Topics hook's rateBaseline); never derive it from `RatePoint.at`.
export type RatePointKind = "initial" | "change" | "gap";
export interface RatePoint { at: number; rateIn: number | null; rateOut: number | null; kind: RatePointKind }
export const MAX_WORKSPACE_POINTS = 120;
export const ASSUMED_FREQUENCY_MS = 60_000;
/** A change is observed up to one workspace refresh (≤ 10 s) after the
 *  broker recomputed it, so two consecutive broker ticks can be observed
 *  slightly less than one interval apart (V1b: 58.4 s at 60 s). */
export const RATE_DETECTION_TOLERANCE_MS = 10_000;

const cap = <T,>(points: T[], max = MAX_WORKSPACE_POINTS) => points.slice(Math.max(0, points.length - max));

export function appendRatePoint(points: RatePoint[], sample: { at: number; rateIn: number | null; rateOut: number | null }, frequencyMs: number): RatePoint[] {
  const last = points[points.length - 1];
  const unknown = sample.rateIn === null && sample.rateOut === null;
  if (unknown) return !last || last.kind === "gap" ? points : cap([...points, { ...sample, kind: "gap" }]);
  if (!last || last.kind === "gap") return cap([...points, { ...sample, kind: "initial" }]);
  if (last.rateIn === sample.rateIn && last.rateOut === sample.rateOut) return points;
  if (last.kind === "change" && sample.at - last.at < frequencyMs - RATE_DETECTION_TOLERANCE_MS) return points;
  return cap([...points, { ...sample, kind: "change" }]);
}

export function appendSeriesPoint(points: BacklogSample[], sample: BacklogSample, maxPoints = MAX_WORKSPACE_POINTS): BacklogSample[] {
  if (points.some((point) => point.at === sample.at)) return points;
  return cap([...points, sample], maxPoints);
}

/** The one stats-interval rule (E13/E17): non-finite or non-positive seconds
 *  are unreadable and fall back to the assumed 60 s. */
export function frequencyMsFor(seconds: number | null | undefined): { ms: number; assumed: boolean } {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds > 0 ? { ms: seconds * 1000, assumed: false } : { ms: ASSUMED_FREQUENCY_MS, assumed: true };
}

/** `capabilities.brokerSettings` is not parsed where connections load, so it
 *  is validated here before use (Ruling F4). Anything unreadable is `null`. */
export function storedStatsFrequencySecs(settings: ObserveValue<BrokerRuntimeSettings> | undefined): number | null {
  if (settings?.status !== "known") return null;
  try {
    return parseBrokerRuntimeSettings(settings.value).statsUpdateFrequencySecs;
  } catch {
    return null;
  }
}
