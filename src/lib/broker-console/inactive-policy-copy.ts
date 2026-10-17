// One-sentence consequences generated from the effective inactive-topic
// policy (spec §4.2, §4.3, §4.6; Phase 0 V6b/V6c). A time range is shown only
// when both `maxInactiveSeconds` and the broker check frequency are known;
// an unreadable policy is always worded as "may delete … (policy unknown)".
import type { EffectiveInactivePolicy, InactiveTopicDeleteMode, ObserveValue, TopicLoadState } from "@penguin/broker-contracts";

// The displayed window must contain the real one: floor the low end, ceil the
// high end, and step to a smaller unit when the low end is under one unit.
const UNITS = [{ seconds: 3600, label: "h" }, { seconds: 60, label: "min" }, { seconds: 1, label: "s" }] as const;

export function formatDurationRange(lowSeconds: number, highSeconds: number): string {
  let index = highSeconds >= 7200 ? 0 : highSeconds >= 120 ? 1 : 2;
  while (index < UNITS.length - 1 && lowSeconds < UNITS[index].seconds) index += 1;
  const { seconds, label } = UNITS[index];
  const low = Math.floor(lowSeconds / seconds);
  const high = Math.ceil(highSeconds / seconds);
  return low === high ? `about ${high} ${label}` : `about ${low}–${high} ${label}`;
}

export function gcWindow(policy: EffectiveInactivePolicy): string | null {
  if (policy.maxInactiveSeconds === null || policy.checkFrequencySeconds === null) return null;
  return formatDurationRange(policy.maxInactiveSeconds, policy.maxInactiveSeconds + policy.checkFrequencySeconds);
}

function knownPolicy(policy: ObserveValue<EffectiveInactivePolicy> | null | undefined): EffectiveInactivePolicy | null {
  return policy && policy.status === "known" ? policy.value : null;
}

function openCondition(mode: InactiveTopicDeleteMode | null): string {
  if (mode === "delete_when_subscriptions_caught_up") return "if it has no subscriptions or all its subscriptions are caught up";
  if (mode === "delete_when_no_subscriptions") return "if it has no subscriptions";
  return "once it is inactive";
}

export function openConfirmSentence(input: { loadState: TopicLoadState; policy: ObserveValue<EffectiveInactivePolicy>; partitioned: boolean }): string {
  const lead = input.loadState === "unknown" ? "This topic may be idle on the broker."
    : input.loadState === "partial" ? "Some partitions of this topic are idle or missing on the broker."
    : "This topic is idle on the broker.";
  const what = input.partitioned ? "its partitions, with any messages they hold" : "it, with any messages it holds";
  const policy = knownPolicy(input.policy);
  if (!policy) return `${lead} Opening it loads it; the broker may then delete ${what}, if its inactive-topic policy deletes inactive topics (policy unknown).`;
  // Ruling F5: the confirm also appears for a non-deleting namespace/broker
  // policy when a topic-level policy (unread before open) may override it.
  if (!policy.deletes) {
    const it = input.partitioned ? "its partitions" : "it";
    return policy.topicPolicyMayDiffer
      ? `${lead} Opening it loads it; the namespace and broker policies do not delete ${it}, but the topic's own policy may differ.`
      : `${lead} Opening it loads it; the broker's inactive-topic policy does not delete ${it}.`;
  }
  const window = gcWindow(policy);
  const when = window ? `, at its next check (${window})` : ", at its next check";
  const name = input.partitioned && policy.partitionedMetadataDeleted === false ? "; the name stays taken" : "";
  return `${lead} Opening it loads it; ${openCondition(policy.mode)}, the broker's inactive-topic policy then deletes ${what}${when}${name}.`;
}

export type ConsequenceCopy = { sentence: string; tone: "amber" | "grey"; reason?: string } | null;

function afterCondition(mode: InactiveTopicDeleteMode | null, plural: boolean): string {
  if (mode === null) return plural ? "they are inactive" : "it is inactive";
  const subject = plural ? "they have" : "it has";
  return mode === "delete_when_subscriptions_caught_up"
    ? `${subject} no producers and no subscriptions, or only caught-up subscriptions`
    : `${subject} no subscriptions and no producers`;
}

export function createConsequence(policy: ObserveValue<EffectiveInactivePolicy> | null, partitions: number): ConsequenceCopy {
  if (!policy) return null;
  if (policy.status !== "known") return { sentence: "Inactive-topic policy unknown", tone: "grey", reason: policy.reason };
  const value = policy.value;
  if (!value.deletes) return null;
  const window = gcWindow(value);
  const timing = window ? ` ${window}` : "";
  if (partitions > 0) {
    const name = value.partitionedMetadataDeleted === false ? "; the name stays taken" : value.partitionedMetadataDeleted === true ? "; the name is released" : "";
    return { sentence: `The broker deletes this topic's partitions${timing} after ${afterCondition(value.mode, true)}${name}.`, tone: "amber" };
  }
  return { sentence: `The broker deletes this topic${timing} after ${afterCondition(value.mode, false)}.`, tone: "amber" };
}

export function sendConsequence(input: { loadState: TopicLoadState | null; policy: ObserveValue<EffectiveInactivePolicy> | null; partitioned: boolean }): string | null {
  if (input.loadState === "loaded") return null;
  const subject = input.partitioned ? "this topic's partitions, and the message you send," : "this topic, and the message you send,";
  const policy = knownPolicy(input.policy);
  // Ruling H2: an unread policy names no condition, as the open confirm does.
  if (!policy) return `The broker may delete ${subject} if its inactive-topic policy deletes inactive topics (policy unknown).`;
  if (!policy.deletes) {
    // Ruling C3/F8: a topic-level policy the app has not read may still delete.
    if (!policy.topicPolicyMayDiffer) return null;
    return `The namespace and broker policies do not delete ${input.partitioned ? "this topic's partitions" : "this topic"}, but the topic's own policy may differ.`;
  }
  const window = gcWindow(policy);
  return `The broker deletes ${subject}${window ? ` ${window}` : ""} after ${afterCondition(policy.mode, input.partitioned)}.`;
}

export function inactiveBadge(policy: ObserveValue<EffectiveInactivePolicy>, subscriptionCount: number | null, partitioned: boolean): { label: "Deleted when inactive"; detail: string } | null {
  if (subscriptionCount !== 0) return null;
  const consequence = createConsequence(policy, partitioned ? 1 : 0);
  if (!consequence || consequence.tone !== "amber") return null;
  return { label: "Deleted when inactive", detail: consequence.sentence };
}

export function goneSentence(state: "gone" | "partitionsDeleted", deletedByInactivePolicy: boolean | null): string {
  if (state === "gone") return deletedByInactivePolicy ? "Deleted by the broker's inactive-topic policy." : "This topic no longer exists on the broker.";
  return deletedByInactivePolicy
    ? "Partitions deleted by the broker's inactive-topic policy; the name stays taken."
    : "This topic's partitions no longer exist; only its partitioned metadata remains.";
}

/** The ⓘ evidence for a gone tab: what the broker reported and whether the
 *  inactive-topic policy is the known cause (true), ruled out (false) or unknown (null). */
export function goneEvidence(state: "gone" | "partitionsDeleted", deletedByInactivePolicy: boolean | null): string {
  const what = state === "gone" ? "The broker reported this topic missing while it was open" : "The broker reported this topic's partitions missing while its partitioned metadata remains";
  const cause = deletedByInactivePolicy === true ? "The inactive-topic policy deleted it."
    : deletedByInactivePolicy === false ? "The inactive-topic policy was not the cause."
      : "Whether the inactive-topic policy deleted it is unknown.";
  return `${what}. ${cause} Its session was closed and refreshing stopped.`;
}
