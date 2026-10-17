// The one-sentence notices of the Topics surfaces (spec §3.2): a primary
// sentence, with the broker's own words as `info` for an ⓘ. Shared by the
// Topics page and the Subscriptions page (Ruling D10).
import type { SnapshotStatus, StatsFrequency } from "@penguin/broker-contracts";
import { formatDuration, snapshotAgeMs } from "./values";

export interface Sentence { tone: "red" | "amber" | "grey"; text: string; info?: string }

/** Names only: no usable stats snapshot, so every row is listed without figures. */
export function namesOnlySentence(snapshot: SnapshotStatus, frequency: StatsFrequency, nowMs: number): Sentence | null {
  if (snapshot.state === "unavailable") {
    return {
      tone: "amber",
      text: snapshot.status === "unknown" ? "Showing names only: the broker's stats snapshot is unavailable." : "Showing names only: this credential cannot read the broker's stats snapshot.",
      info: snapshot.reason,
    };
  }
  if (snapshot.state === "available") {
    const age = snapshotAgeMs(snapshot, nowMs);
    if (age !== null && age > frequency.seconds * 1000) return { tone: "amber", text: `Showing names only: the snapshot is ${formatDuration(age)} old.` };
  }
  return null;
}

/** A background refresh failed while data is on screen (Ruling D8). */
export function refreshFailedSentence(observedAtMs: number | null, nowMs: number, detail: string | null): Sentence {
  const age = observedAtMs === null ? null : Math.max(0, nowMs - observedAtMs);
  return { tone: "amber", text: age === null ? "Refresh failed; showing earlier data." : `Refresh failed; showing data from ${formatDuration(age)} ago.`, info: detail ?? undefined };
}
