// Display rules for every number the console shows (spec §3.2, §6.1;
// Invariant 6). A broker-reported 0 renders "0"; a non-zero backlog renders
// with ≈ (the broker's msgBacklog is an estimate that counts entries); an
// unknown renders "—" plus a reason behind an ⓘ. Nothing here returns 0 for
// a missing value.
import type { SnapshotStatus, StatsFrequency, SubscriptionBacklogAge, TopicLoadState, TopicSummaryRow } from "@penguin/broker-contracts";
import { frequencyMsFor } from "./series";

export type DisplayValue =
  | { kind: "measured"; text: string; approximate: boolean }
  // A value covering only the loaded partitions of a partial topic: render "≥".
  | { kind: "lowerBound"; text: string; approximate: boolean }
  | { kind: "unavailable"; reason: string };

export const BACKLOG_INFO = "The broker's msgBacklog. It counts entries, not messages, for batched topics.";
export const CLOCK_SKEW_REASON = "Clock skew: the oldest backlog message's publish time is later than this computer's clock";
export const NOT_MEASURED_REASON = "Not measured";

const integer = new Intl.NumberFormat("en-US", { maximumFractionDigits: 0 });
const oneDecimal = new Intl.NumberFormat("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 1 });

const measured = (text: string, approximate = false): DisplayValue => ({ kind: "measured", text, approximate });
const unavailable = (reason: string): DisplayValue => ({ kind: "unavailable", reason });

/** Marks a measured value as a lower bound (a `partial` row's metrics, spec
 *  §3.2); an unknown stays unknown. */
export function lowerBoundValue(value: DisplayValue): DisplayValue {
  // "≥" already says "at least", so a lower bound never also carries "≈".
  return value.kind === "measured" ? { kind: "lowerBound", text: value.text, approximate: false } : value;
}

/** The marker a value renders with. A lower bound whose text is already a
 *  comparison ("<0.1", a rate below one decimal) renders as that text alone,
 *  never "≥ <0.1" (Ruling H1); its state stays lowerBound. */
export function valuePrefix(value: DisplayValue): "" | "≈ " | "≥ " {
  if (value.kind === "lowerBound") return value.text.startsWith("<") ? "" : "≥ ";
  return value.kind === "measured" && value.approximate ? "≈ " : "";
}

const INVALID_REASON = "Invalid value from the broker";
const isCount = (value: number): boolean => Number.isFinite(value) && value >= 0;

export function backlogValue(value: number | null | undefined, reason = "Unknown"): DisplayValue {
  if (value === null || value === undefined) return unavailable(reason);
  if (!isCount(value)) return unavailable(INVALID_REASON);
  return value === 0 ? measured("0") : measured(integer.format(value), true);
}

export function countValue(value: number | null | undefined, reason = "Unknown"): DisplayValue {
  if (value === null || value === undefined) return unavailable(reason);
  return isCount(value) ? measured(integer.format(value)) : unavailable(INVALID_REASON);
}

/** A non-zero rate that rounds to 0.0 renders "<0.1", never a bare "0". */
export function rateValue(value: number | null | undefined, reason = "Unknown"): DisplayValue {
  if (value === null || value === undefined) return unavailable(reason);
  if (!isCount(value)) return unavailable(INVALID_REASON);
  if (value === 0) return measured("0");
  return measured(value < 0.05 ? "<0.1" : oneDecimal.format(value));
}

const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB", "EiB"] as const;

export function bytesValue(decimal: string | null | undefined, reason = "Unknown"): DisplayValue {
  if (decimal === null || decimal === undefined || !/^\d+$/.test(decimal)) return unavailable(reason);
  const bytes = BigInt(decimal);
  let unit = 0;
  let divisor = 1n;
  while (unit < BYTE_UNITS.length - 1 && bytes >= divisor * 1024n) { divisor *= 1024n; unit += 1; }
  if (unit === 0) return measured(`${bytes} B`);
  const tenths = Number((bytes * 10n) / divisor) / 10;
  return measured(`${tenths.toFixed(1)} ${BYTE_UNITS[unit]}`);
}

/** Takes a non-negative finite duration; anything else is "—", never "<1 s". */
export function formatDuration(ms: number): string {
  if (!isCount(ms)) return "—";
  if (ms < 1000) return "<1 s";
  const seconds = Math.floor(ms / 1000);
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 ? `${hours} h ${minutes % 60} min` : `${hours} h`;
  const days = Math.floor(hours / 24);
  return hours % 24 ? `${days} d ${hours % 24} h` : `${days} d`;
}

export function backlogAgeValue(age: SubscriptionBacklogAge | undefined): DisplayValue {
  if (!age) return unavailable(NOT_MEASURED_REASON);
  switch (age.state) {
    // A negative age is clock skew; it is never clamped to 0 (Invariant 6).
    case "measured": return !Number.isFinite(age.ageMs) || age.ageMs < 0 ? unavailable(CLOCK_SKEW_REASON) : measured(formatDuration(age.ageMs));
    case "noBacklog": return unavailable("No backlog");
    case "clockSkew": return unavailable(CLOCK_SKEW_REASON);
    case "notMeasured": return unavailable(NOT_MEASURED_REASON);
    default: return unavailable("Unknown");
  }
}

export function rateWindowLabel(frequency: StatsFrequency): string {
  return `${frequency.seconds} s avg${frequency.assumed ? " (assumed)" : ""}`;
}

/** Null when there is no available snapshot, its time is unparsable, or it is
 *  dated after `nowMs`. */
export function snapshotAgeMs(snapshot: SnapshotStatus, nowMs: number): number | null {
  if (snapshot.state !== "available") return null;
  const at = Date.parse(snapshot.observedAt);
  // A future-dated snapshot (clock skew) has no age: null, never clamped to 0.
  return Number.isFinite(at) && nowMs - at >= 0 ? nowMs - at : null;
}

/** No usable age, or older than one stats interval: the one staleness rule. */
export function snapshotIsStale(snapshot: SnapshotStatus, frequency: StatsFrequency, nowMs: number): boolean {
  const age = snapshotAgeMs(snapshot, nowMs);
  return age === null || age > frequencyMsFor(frequency.seconds).ms;
}

/** The age of an observation made at `observedAtMs`. `skewed` when it is dated
 *  after `nowMs` (no age, never clamped to 0); stale beyond one stats interval (Ruling E16). */
export function observationAge(observedAtMs: number, nowMs: number, statsIntervalMs: number | undefined): { skewed: true } | { skewed: false; ms: number; stale: boolean } {
  const seconds = statsIntervalMs === undefined ? null : statsIntervalMs / 1000;
  const snapshot: SnapshotStatus = { state: "available", observedAt: new Date(observedAtMs).toISOString(), scope: "connectionBroker" };
  const ms = snapshotAgeMs(snapshot, nowMs);
  return ms === null ? { skewed: true } : { skewed: false, ms, stale: snapshotIsStale(snapshot, { seconds: frequencyMsFor(seconds).ms / 1000, assumed: false }, nowMs) };
}

/** Spec §4.1: loaded only within one `statsUpdateFrequencyInSecs` of the
 *  snapshot; an older snapshot (or none) makes the state unknown, which
 *  counts as idle for every Invariant 9 decision. */
export function effectiveLoadState(row: TopicSummaryRow, snapshot: SnapshotStatus, frequency: StatsFrequency, nowMs: number): TopicLoadState {
  if (row.loadState === "partitionsDeleted" || row.loadState === "unknown") return row.loadState;
  return snapshotIsStale(snapshot, frequency, nowMs) ? "unknown" : row.loadState;
}

export function carriesMetrics(state: TopicLoadState): boolean {
  return state === "loaded" || state === "partial";
}
