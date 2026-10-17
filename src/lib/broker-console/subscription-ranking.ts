// Spec §4.5. Source: the summary snapshot only (Invariant 9), so the ranking
// covers loaded topics' subscriptions; backlog age, delivered-not-acked and
// blocked are not in the snapshot and are "not measured" here. Backlog is the
// broker's msgBacklog, so these rules compare entries for batched topics.
// A subscription of a partly loaded topic is never judged (Ledger D4): its
// figures cover only the loaded partitions, so "no consumer" or "growing"
// could be an artefact of the missing ones.
import type { SummarySubscription, TopicSummaries, TopicSummaryRow } from "@penguin/broker-contracts";
import { isGrowing, subscriptionSampleKey, type BacklogSample } from "./topics-view";
import { carriesMetrics, effectiveLoadState, formatDuration } from "./values";

export type SubscriptionStatus = "red" | "amber" | "green";

/** The one status -> badge mapping, shared by the Subscriptions page and an
 *  opened topic's workspace (Ruling E13). */
export const STATUS_BADGE: Record<SubscriptionStatus, { tone: SubscriptionStatus; text: string }> = {
  red: { tone: "red", text: "blocked" },
  amber: { tone: "amber", text: "warning" },
  green: { tone: "green", text: "ok" },
};

export function subscriptionStatus(input: { subscription: SummarySubscription; growing: boolean; ageMs: number | null; thresholdMs: number; blocked: boolean | null }): { status: SubscriptionStatus; reasons: string[] } {
  if (input.blocked === true) return { status: "red", reasons: ["Blocked: the broker stopped delivering to a consumer"] };
  const reasons: string[] = [];
  if (input.subscription.consumerCount === 0 && (input.subscription.msgBacklog ?? 0) > 0) reasons.push("No consumers with a backlog");
  if (input.growing) reasons.push("Backlog growing this session");
  if (input.ageMs !== null && input.ageMs > input.thresholdMs) reasons.push(`Oldest backlog older than ${formatDuration(input.thresholdMs)}`);
  return { status: reasons.length ? "amber" : "green", reasons };
}

export interface RankedSubscription {
  key: string; topic: TopicSummaryRow; subscription: SummarySubscription; status: SubscriptionStatus; reasons: string[]; samples: BacklogSample[];
  /** False for a partly loaded topic: no status is asserted for it. */
  assessed: boolean;
}

export interface SubscriptionRanking { rows: RankedSubscription[]; loadedTopics: number; totalTopics: number; ageMeasured: number; partialTopics: number }

const ORDER: Record<SubscriptionStatus, number> = { red: 0, amber: 1, green: 2 };

export function rankSubscriptions(summaries: TopicSummaries, subscriptionSamples: ReadonlyMap<string, BacklogSample[]>, nowMs: number, thresholdMs: number): SubscriptionRanking {
  const rows: RankedSubscription[] = [];
  let loadedTopics = 0;
  let partialTopics = 0;
  for (const topic of summaries.rows) {
    const state = effectiveLoadState(topic, summaries.snapshot, summaries.statsUpdateFrequency, nowMs);
    if (!carriesMetrics(state) || !topic.metrics) continue;
    loadedTopics += 1;
    const partial = state === "partial";
    if (partial) partialTopics += 1;
    for (const subscription of topic.metrics.subscriptions ?? []) {
      const key = subscriptionSampleKey(topic.fullName, subscription.name);
      const samples = subscriptionSamples.get(key) ?? [];
      const verdict = partial
        ? { status: "green" as const, reasons: [] }
        : subscriptionStatus({ subscription, growing: isGrowing(samples), ageMs: null, thresholdMs, blocked: null });
      rows.push({ key, topic, subscription, samples, assessed: !partial, ...verdict });
    }
  }
  rows.sort((a, b) => ORDER[a.status] - ORDER[b.status]
    || (b.subscription.msgBacklog ?? -1) - (a.subscription.msgBacklog ?? -1)
    || a.topic.fullName.localeCompare(b.topic.fullName)
    || a.subscription.name.localeCompare(b.subscription.name));
  return { rows, loadedTopics, totalTopics: summaries.rows.length, ageMeasured: 0, partialTopics };
}

export function subscriptionsCaption(result: SubscriptionRanking, snapshotAge: number | null): string {
  const parts = [`Loaded ${result.loadedTopics}/${result.totalTopics} topics`];
  if (snapshotAge !== null) parts.push(`snapshot ${formatDuration(snapshotAge)} old`);
  // The age column is "not measured" until a later phase measures it; no coverage clause until then.
  if (result.partialTopics) parts.push(`${result.partialTopics} partial (lower bounds, not assessed)`);
  return parts.join(" · ");
}
