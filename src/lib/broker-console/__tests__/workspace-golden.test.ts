// Ruling E6: the workspace parser checks only the top level of the stats,
// internal and observe bodies (the topic-detail contract owns them). This pins
// the nested shapes Rust serializes — a consumer, a publisher, a cursor, an
// observe section — and what the parser lets through when a nested field is
// null or missing, so every renderer must treat an undefined nested field as
// unknown ("—"), never zero and never NaN.
import { describe, expect, it } from "vitest";
import { parseTopicWorkspace, type ObservedTopicWorkspace } from "@penguin/broker-contracts";
import workspaceGolden from "../../../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";

const golden = () => structuredClone(workspaceGolden.observed) as unknown as Record<string, any>;
const keys = (value: object) => Object.keys(value).sort();

describe("workspace golden: nested bodies (E6)", () => {
  it("pins the publisher, consumer, cursor and observe-section shapes Rust sends", () => {
    const data = golden();
    expect(keys(data.stats.publishers[0])).toEqual(["accessMode", "address", "averageMsgSize", "clientVersion", "connectedSince", "metadata", "msgRateIn", "msgThroughputIn", "producerId", "producerName"]);
    const consumer = data.stats.subscriptions.find((sub: any) => sub.consumers.length > 0).consumers[0];
    expect(keys(consumer)).toEqual(["address", "availablePermits", "blockedOnUnackedMsgs", "clientVersion", "consumerName", "lastAckedTimestamp", "lastConsumedTimestamp", "msgRateOut", "unackedMessages"]);
    expect(keys(data.stats.subscriptions[0])).toEqual(["consumers", "msgBacklog", "msgRateOut", "name", "subType", "unackedMessages"]);
    expect(keys(data.internal.value)).toEqual(["cursors", "entriesAddedCounter", "lastConfirmedEntry", "numberOfEntries"]);
    expect(keys(data.internal.value.cursors[0])).toEqual(["markDeletePosition", "messagesConsumedCounter", "readPosition", "subscription"]);
    expect(keys(data.observe)).toEqual(["latestSchema", "namespaceBacklogQuotaMap", "namespaceMessageTtl", "namespaceRetention", "nonPersistentTopics", "partitionMetadata", "partitionedStats", "schemaVersion"]);
    for (const section of Object.values<any>(data.observe)) expect(section).toEqual({ status: "notRequested", reason: expect.any(String) });
  });

  it("lets a null nested field through unchanged: it is unknown, not a parse failure", () => {
    const data = golden();
    data.stats.publishers[0].producerName = null;
    data.stats.publishers[0].msgRateIn = null;
    data.stats.subscriptions[0].msgBacklog = null;
    data.stats.subscriptions[0].consumers[0].msgRateOut = null;
    data.internal.value.numberOfEntries = null;
    const parsed = parseTopicWorkspace(data) as ObservedTopicWorkspace;
    expect(parsed.stats.publishers?.[0].producerName).toBeNull();
    expect(parsed.stats.subscriptions[0].msgBacklog).toBeNull();
  });

  it("lets a missing nested field through: consumers of it read it as undefined", () => {
    const data = golden();
    delete data.stats.publishers[0].msgRateIn;
    delete data.stats.subscriptions[0].msgBacklog;
    delete data.stats.subscriptions[0].consumers[0].unackedMessages;
    delete data.internal.value.lastConfirmedEntry;
    const parsed = parseTopicWorkspace(data) as ObservedTopicWorkspace;
    expect(parsed.stats.publishers?.[0].msgRateIn).toBeUndefined();
    expect(parsed.stats.subscriptions[0].msgBacklog).toBeUndefined();
    expect(Number.isNaN(Number(parsed.stats.subscriptions[0].msgBacklog))).toBe(true);
  });
});
