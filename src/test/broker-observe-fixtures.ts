import type { ObserveValue, TopicObserveDto } from "@penguin/broker-contracts";

/**
 * A deliberate fixture for legacy/core topic-detail tests: the optional
 * Observe request was not made in those tests, so every new section is
 * explicitly `notRequested` rather than represented by null, an empty list,
 * or a fabricated value.
 */
function notRequested<T>(reason: string): ObserveValue<T> {
  return { status: "notRequested", reason };
}

export function defaultTopicObserve(): TopicObserveDto {
  return {
    nonPersistentTopics: notRequested("Observe fixture did not request non-persistent topics"),
    partitionMetadata: notRequested("Observe fixture did not request partition metadata"),
    partitionedStats: notRequested("Observe fixture did not request partitioned stats"),
    latestSchema: notRequested("Observe fixture did not request the latest schema"),
    schemaVersion: notRequested("Observe fixture did not request a schema version"),
    namespaceRetention: notRequested("Observe fixture did not request namespace retention"),
    namespaceMessageTtl: notRequested("Observe fixture did not request namespace message TTL"),
    namespaceBacklogQuotaMap: notRequested("Observe fixture did not request namespace backlog quota"),
  };
}
