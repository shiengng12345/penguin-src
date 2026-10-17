// Derivations for an opened topic (spec §4.2, §4.5). The Rust workspace read
// already judges consumers: its anomalies say which subscription has no
// consumer or a blocked one, and its indeterminate list says where it could
// not tell. Those lists are the source for "blocked" and "no consumer"; only
// what Rust cannot know is derived here: the operator's own age threshold
// (Rust's is a fixed 1 h) and growth over this session's samples.
// Invariant 6: an unknown is never judged ok; a lower-bound workspace
// (metricsAreLowerBounds, spec §3.2) asserts no judgement at all (Ruling E8).
import type { AnomalyKind, ObservedTopicWorkspace, SubscriptionBacklogAge, SubscriptionStats } from "@penguin/broker-contracts";
import { STATUS_BADGE, subscriptionStatus, type SubscriptionStatus } from "./subscription-ranking";
import { isGrowing, type BacklogSample } from "./topics-view";
import { CLOCK_SKEW_REASON, NOT_MEASURED_REASON, backlogAgeValue, lowerBoundValue, type DisplayValue } from "./values";

/** `unknown`: a check could not run, so ok is not claimed. `notAssessed`: the
 *  workspace covers only part of the topic, so nothing is judged. */
export type WorkspaceStatus = SubscriptionStatus | "unknown" | "notAssessed";

/** The shared red/amber/green mapping plus the two neutral statuses. */
export const WORKSPACE_STATUS_BADGE: Record<WorkspaceStatus, { tone: SubscriptionStatus | "grey"; text: string }> = {
  ...STATUS_BADGE,
  unknown: { tone: "grey", text: "unknown" },
  notAssessed: { tone: "grey", text: "not assessed" },
};

export interface WorkspaceSubscriptionView {
  sub: SubscriptionStats;
  age: SubscriptionBacklogAge | undefined;
  /** From Rust: true = an anomaly names this subscription, null = indeterminate. */
  blocked: boolean | null;
  noConsumer: boolean | null;
  status: WorkspaceStatus;
  reasons: string[];
  /** What to render in the age cell: a measured age, or "—" with its reason (clock skew included). */
  ageValue: DisplayValue;
  samples: BacklogSample[];
}

type Finding = { kind: AnomalyKind; subscription: string | null };
const hits = (list: Finding[], kind: AnomalyKind, name: string) => list.some((entry) => entry.kind === kind && entry.subscription === name);

/** true when Rust raised the anomaly for this subscription; null when Rust
 *  listed the check as indeterminate (or raised neither, which Rust never does
 *  for a subscription it could judge, so absence of both reads as false). */
function verdictOf(data: ObservedTopicWorkspace, kind: AnomalyKind, name: string): boolean | null {
  if (hits(data.anomalies, kind, name)) return true;
  return hits(data.indeterminate, kind, name) ? null : false;
}

export const blockedOf = (data: ObservedTopicWorkspace, name: string) => verdictOf(data, "consumerBlockedOnUnacked", name);

const isCount = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
const ORDER: Record<WorkspaceStatus, number> = { red: 0, amber: 1, unknown: 2, notAssessed: 3, green: 4 };

function assess(data: ObservedTopicWorkspace, sub: SubscriptionStats, age: SubscriptionBacklogAge | undefined, samples: BacklogSample[], blocked: boolean | null, noConsumer: boolean | null, thresholdMs: number): { status: WorkspaceStatus; reasons: string[] } {
  if (data.metricsAreLowerBounds) return { status: "notAssessed", reasons: ["Only part of the topic's partitions were read, so no status is asserted."] };
  const ageMs = age?.state === "measured" && Number.isFinite(age.ageMs) ? age.ageMs : null;
  // The one rule set (subscriptionStatus); the consumer facts come from Rust.
  const verdict = subscriptionStatus({
    subscription: { name: sub.name, subType: sub.subType, msgBacklog: sub.msgBacklog, msgRateOut: sub.msgRateOut, consumerCount: noConsumer ? 0 : null },
    growing: isGrowing(samples), ageMs, thresholdMs, blocked,
  });
  if (verdict.status !== "green") return verdict;
  const reasons: string[] = [];
  if (blocked === null) reasons.push("Blocked state unknown: a consumer did not report it");
  if (noConsumer === null) reasons.push("Consumers not reported");
  if (!isCount(sub.msgBacklog)) reasons.push("Backlog unknown");
  else if (sub.msgBacklog > 0 && ageMs === null) reasons.push(`Backlog age: ${backlogAgeReason(age)}`);
  return reasons.length ? { status: "unknown", reasons } : { status: "green", reasons: [] };
}

function backlogAgeReason(age: SubscriptionBacklogAge | undefined): string {
  const value = backlogAgeValue(age);
  return value.kind === "unavailable" ? value.reason : NOT_MEASURED_REASON;
}

export function subscriptionViews(data: ObservedTopicWorkspace, samples: ReadonlyMap<string, BacklogSample[]>, thresholdMs: number): WorkspaceSubscriptionView[] {
  const ages = new Map(data.subscriptionAges.map((row) => [row.subscription, row.age]));
  return data.stats.subscriptions.map((sub) => {
    const age = ages.get(sub.name);
    const series = samples.get(sub.name) ?? [];
    const blocked = blockedOf(data, sub.name);
    const noConsumer = verdictOf(data, "backlogWithNoConsumer", sub.name);
    const ageValue = data.metricsAreLowerBounds ? lowerBoundValue(backlogAgeValue(age)) : backlogAgeValue(age);
    return { sub, age, blocked, noConsumer, ageValue, samples: series, ...assess(data, sub, age, series, blocked, noConsumer, thresholdMs) };
  }).sort((a, b) => ORDER[a.status] - ORDER[b.status] || (b.sub.msgBacklog ?? -1) - (a.sub.msgBacklog ?? -1) || a.sub.name.localeCompare(b.sub.name));
}

/** The subscription with the largest backlog. `lowerBound`: the workspace
 *  covers only part of the topic, so a larger one may exist. `null`: some
 *  subscription's backlog is unknown, so no maximum can be named. */
export function slowestBacklog(data: ObservedTopicWorkspace): { subscription: string; backlog: number; lowerBound: boolean } | "noSubscriptions" | null {
  const subs = data.stats.subscriptions;
  if (subs.length === 0) return "noSubscriptions";
  if (subs.some((sub) => !isCount(sub.msgBacklog))) return null;
  const max = [...subs].sort((a, b) => (b.msgBacklog as number) - (a.msgBacklog as number) || a.name.localeCompare(b.name))[0];
  return { subscription: max.name, backlog: max.msgBacklog as number, lowerBound: data.metricsAreLowerBounds };
}

export interface OldestBacklog {
  /** exact: every backlogged age was measured; lowerBound: at least this old (some age is skewed, unknown or not measured, or the workspace is partial); unavailable: no usable age. */
  kind: "noSubscriptions" | "noBacklog" | "exact" | "lowerBound" | "unavailable";
  value: DisplayValue;
  ageMs: number | null;
}

/** Subscriptions with a reported zero backlog need no age; any other whose age
 *  is not measured makes the oldest age a lower bound at best (Ruling E9). */
export function oldestBacklogAge(views: WorkspaceSubscriptionView[], partial = false): OldestBacklog {
  if (views.length === 0) return { kind: "noSubscriptions", value: { kind: "unavailable", reason: "No subscriptions" }, ageMs: null };
  const open = views.filter((view) => view.sub.msgBacklog !== 0);
  const measuredAges: number[] = [];
  const missing: SubscriptionBacklogAge["state"][] = [];
  for (const view of open) {
    const age = view.age;
    if (age?.state === "measured" && isCount(age.ageMs)) measuredAges.push(age.ageMs);
    // noBacklog on a subscription that reports a backlog contradicts it; only an unknown backlog may honestly be empty.
    else if (age?.state === "noBacklog" && view.sub.msgBacklog === null) continue;
    else missing.push(age?.state ?? "notMeasured");
  }
  if (measuredAges.length === 0) {
    if (missing.length === 0 && !partial) return { kind: "noBacklog", value: { kind: "unavailable", reason: "No backlog" }, ageMs: null };
    const reason = missing.includes("clockSkew") ? CLOCK_SKEW_REASON : missing.includes("unknown") ? "Unknown" : missing.length ? NOT_MEASURED_REASON : "Only part of the topic's partitions were read";
    return { kind: "unavailable", value: { kind: "unavailable", reason }, ageMs: null };
  }
  const ageMs = Math.max(...measuredAges);
  const exact = missing.length === 0 && !partial;
  const value = backlogAgeValue({ state: "measured", ageMs, earliestPublishMs: 1 });
  return { kind: exact ? "exact" : "lowerBound", value: exact ? value : lowerBoundValue(value), ageMs };
}

/** Subscriptions with a judged problem (red or amber). Unknown and not-assessed ones are not counted here; see `problemSummary`. */
export function problemSubscriptions(views: WorkspaceSubscriptionView[]): WorkspaceSubscriptionView[] {
  return views.filter((view) => view.status === "red" || view.status === "amber");
}

/** `unknown` counts subscriptions whose status could not be asserted, so "0 problems" is never read as complete. */
export function problemSummary(views: WorkspaceSubscriptionView[]): { problems: number; unknown: number } {
  return { problems: problemSubscriptions(views).length, unknown: views.filter((view) => view.status === "unknown" || view.status === "notAssessed").length };
}
