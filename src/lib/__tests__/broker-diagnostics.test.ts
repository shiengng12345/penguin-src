import { describe, expect, it } from "vitest";
import type { ResultEnvelope, TopicDetail, TopicSummary } from "@penguin/broker-contracts";
import {
  buildPhaseDDiagnosticExport,
  buildPhaseDDiagnosticSummary,
  buildTopicDiagnosticSnapshot,
  isCurrentPhaseDDiagnosticPreviewVersion,
  PHASE_D_DIAGNOSTIC_EXPORT_VERSION,
  redactDiagnosticText,
  serializePhaseDDiagnosticExport,
} from "../broker-diagnostics";
import { defaultTopicObserve } from "@/test/broker-observe-fixtures";
import redactionCorpus from "@/../tests/fixtures/broker/diagnostic-redaction-corpus.json";

const topic: TopicSummary = {
  fullName: "persistent://public/default/orders",
  shortName: "orders",
  tenant: "public",
  namespace: "default",
  persistent: true,
  partitions: 0,
  partitionNames: [],
};

const detail: TopicDetail = {
  topic: topic.fullName,
  stats: {
    msgRateIn: 0,
    msgRateOut: 0,
    msgThroughputIn: 0,
    msgThroughputOut: 0,
    averageMsgSize: 0,
    storageSize: "0",
    backlogSize: "0",
    msgInCounter: "0",
    msgOutCounter: "0",
    ownerBroker: null,
    publishers: null,
    oldestBacklogMessageAge: { state: "unknown" },
    subscriptions: [],
    statsRequestScope: {
      preciseBacklog: false,
      subscriptionBacklogSize: true,
      earliestTimeInBacklog: false,
      excludePublishers: false,
      excludeConsumers: false,
    },
  },
  internal: {
    entriesAddedCounter: "0",
    numberOfEntries: 0,
    lastConfirmedEntry: null,
    cursors: [],
  },
  anomalies: [],
  indeterminate: [],
  observe: defaultTopicObserve(),
};

const envelope: Pick<ResultEnvelope<TopicDetail>, "source" | "observedAt" | "freshnessMs" | "warnings"> = {
  source: "pulsar-admin-rest",
  observedAt: "2026-09-18T00:00:00.000Z",
  freshnessMs: 1200,
  warnings: ["Authorization: Bearer top-secret at https://admin.example.test/?token=top-secret"],
};

function summaryFor(
  snapshot: ReturnType<typeof buildTopicDiagnosticSnapshot>,
  sourceDetail: TopicDetail = detail,
) {
  return buildPhaseDDiagnosticSummary({
    snapshot,
    detail: sourceDetail,
    fullTopicName: topic.fullName,
    environment: { brokerVersion: "4.0.0-fixture" },
  });
}

describe("broker diagnostics", () => {
  it("checks prepared identity and document renderer versions independently", () => {
    const current = PHASE_D_DIAGNOSTIC_EXPORT_VERSION;
    const stale = "phase-d-developer-v1-sanitizer-0-limits-0";

    expect(isCurrentPhaseDDiagnosticPreviewVersion(current, current)).toBe(true);
    expect(isCurrentPhaseDDiagnosticPreviewVersion(stale, current)).toBe(false);
    expect(isCurrentPhaseDDiagnosticPreviewVersion(current, stale)).toBe(false);
    expect(isCurrentPhaseDDiagnosticPreviewVersion(stale, stale)).toBe(false);
  });

  it("redacts credentials and URLs from diagnostic text", () => {
    const redacted = redactDiagnosticText(envelope.warnings[0]);
    expect(redacted).not.toContain("top-secret");
    expect(redacted).not.toContain("https://admin.example.test");
    expect(redacted).toContain("[REDACTED]");
    expect(redacted).toContain("[REDACTED_URL]");
  });

  it.each([
    ['{"token":"abc123"}', "abc123"],
    ["x-api-key: abc123", "abc123"],
    ["Cookie: session=abc123; refresh=def456", "abc123"],
    ["Basic YWJjMTIz", "YWJjMTIz"],
    ["ws://10.1.2.3:6650/connect", "10.1.2.3"],
    ["wss://broker.example.test:6651/connect", "broker.example.test"],
    ['token = "abc def"', "abc def"],
    ["broker endpoint 10.1.2.3:6650", "10.1.2.3:6650"],
    ["pulsar-broker:6650", "pulsar-broker:6650"],
    ["[::1]:8080", "[::1]:8080"],
    ["password: a secret value", "a secret value"],
    ["api_key=abc123", "abc123"],
    ["authParams: jwt-value", "jwt-value"],
    ["eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature", "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjMifQ.signature"],
  ])("redacts sensitive diagnostic shape %s", (input, secret) => {
    const redacted = redactDiagnosticText(input);
    expect(redacted).not.toContain(secret);
  });

  it.each(redactionCorpus)("matches the shared redaction corpus: $input", ({ input, expected }) => {
    expect(redactDiagnosticText(input)).toBe(expected);
  });

  it("exports only topic identity, envelope metadata, and Observe status summaries", () => {
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail,
      state: "stale",
    });
    expect(snapshot).toMatchObject({
      schemaVersion: "phase-b-topic-v1",
      connectionId: "conn-1",
      topic: { tenant: "public", namespace: "default", shortName: "orders", persistent: true },
      state: "stale",
    });
    expect(JSON.stringify(snapshot)).not.toContain("msgRateIn");
    expect(JSON.stringify(snapshot)).not.toContain('"raw"');
    expect(JSON.stringify(snapshot)).not.toContain("publishers");
    expect(JSON.stringify(snapshot)).not.toContain("persistent://");
    expect(JSON.stringify(snapshot)).not.toContain("admin.example.test");
    expect(JSON.stringify(snapshot)).not.toContain("top-secret");
    expect(snapshot.observe.partitionMetadata.status).toBe("notRequested");
  });

  it("builds a Phase D export from redacted evidence instead of serializing topic payload data", () => {
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail,
      state: "stale",
    });
    const exported = buildPhaseDDiagnosticExport({
      snapshot,
      summary: summaryFor(snapshot),
      environment: {
        connectionId: "conn-1",
        configVersion: 12,
        environmentKind: "fixture",
        displayName: "Local fixture",
        fingerprint: "stable-fingerprint",
      },
      capabilityMatrix: [
        {
          id: "latestSchema",
          label: "Latest schema",
          value: true,
          status: "measured",
          source: "fixture",
          evidenceAt: 1,
          freshness: "fresh",
        },
      ],
      schemaDiff: [],
      policyEvidence: [{ scope: "namespace", kind: "retention", availability: "known" }],
      generatedAt: "2026-09-19T00:00:00.000Z",
    });
    const json = JSON.stringify(exported);
    expect(exported).toMatchObject({
      exportVersion: "phase-d-developer-v1-sanitizer-1-limits-1",
      environment: { connectionId: "conn-1", environmentKind: "fixture" },
      summary: {
        scope: {
          fullTopic: "persistent://public/default/orders",
          statsRequestScope: detail.stats.statsRequestScope,
        },
        timing: { observedAt: envelope.observedAt, freshnessMs: envelope.freshnessMs },
        backlog: {
          topicBytes: { status: "known", value: "0" },
          oldestMessageAge: { status: "notRequested" },
          maximumSubscriptionMessages: { status: "notApplicable" },
          totalSubscriptionMessages: { status: "notApplicable" },
        },
        instances: {
          producerCount: { status: "unknown" },
          consumerCount: { status: "notApplicable" },
          subscriptionCount: { status: "known", value: 0 },
        },
        versions: {
          brokerVersion: { status: "known", value: "4.0.0-fixture" },
          latestSchemaVersion: { status: "notRequested" },
          schemaVersion: { status: "notRequested" },
        },
      },
    });
    expect(json).not.toContain("payload");
    expect(json).not.toContain("secret");
    expect(json).not.toContain("top-secret");
    const markdown = serializePhaseDDiagnosticExport(exported, "markdown");
    expect(markdown).toContain("Diagnostic summary");
    expect(markdown).toContain("Maximum subscription backlog");
    expect(markdown).toContain("Broker version");
  });

  it("escapes Markdown control characters in diagnostic table values", () => {
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail,
      state: "ready",
    });
    const exported = buildPhaseDDiagnosticExport({
      snapshot,
      summary: summaryFor(snapshot),
      environment: {
        connectionId: "conn-1",
        configVersion: 12,
        environmentKind: "fixture",
        displayName: "Local fixture",
        fingerprint: "stable-fingerprint",
      },
      capabilityMatrix: [],
      schemaDiff: [],
      policyEvidence: [{
        scope: "namespace",
        kind: "retention",
        availability: "unknown",
        reason: "#heading *emphasis* _underline_ [link] `code` | pipe",
      }],
      generatedAt: "2026-09-19T00:00:00.000Z",
    });

    expect(serializePhaseDDiagnosticExport(exported, "markdown"))
      .toContain("\\#heading \\*emphasis\\* \\_underline\\_ \\[link\\] \\`code\\` \\| pipe");
  });

  it("exports complete scoped backlog, instance, error, and version summary without raw instance data", () => {
    const richDetail: TopicDetail = {
      ...detail,
      stats: {
        ...detail.stats,
        publishers: [{
          producerId: null,
          producerName: "producer-secret-name",
          address: "https://broker.example.test:6650",
          clientVersion: "client-secret-version",
          accessMode: "Shared",
          msgRateIn: 1,
          msgThroughputIn: 100,
          averageMsgSize: 100,
          connectedSince: null,
          metadata: { password: "do-not-export" },
        }],
        subscriptions: [
          {
            name: "=formula-like-subscription",
            msgBacklog: 7,
            unackedMessages: 2,
            msgRateOut: 3,
            subType: { state: "named", name: "Shared" },
            consumers: [],
          },
          {
            name: "unknown-consumers",
            msgBacklog: null,
            unackedMessages: null,
            msgRateOut: null,
            subType: { state: "unknown" },
            consumers: null,
          },
        ],
      },
      anomalies: [{
        kind: "backlogWithNoConsumer",
        topic: topic.fullName,
        subscription: "=formula-like-subscription",
        detail: "Authorization: Bearer anomaly-secret at https://broker.example.test:6650",
        observedValue: "https://broker.example.test:6650",
      }],
      indeterminate: [{
        kind: "consumerBlockedOnUnacked",
        topic: topic.fullName,
        subscription: "unknown-consumers",
        reason: "token=indeterminate-secret",
      }],
      observe: {
        ...defaultTopicObserve(),
        partitionedStats: {
          status: "known",
          value: {
            mode: "perPartition",
            partitionCount: 2,
            returnedPartitionCount: 1,
            aggregate: null,
            perPartition: null,
          },
          freshness: "live",
          observedAt: envelope.observedAt,
          coverage: { covered: 1, total: 2, failed: ["partition-1"] },
        },
        latestSchema: {
          status: "known",
          value: { requestedVersion: "7", reportedVersion: "7", raw: {} },
          freshness: "live",
          observedAt: envelope.observedAt,
        },
        schemaVersion: {
          status: "known",
          value: { requestedVersion: null, reportedVersion: "7", raw: {} },
          freshness: "live",
          observedAt: envelope.observedAt,
        },
      },
    };
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail: richDetail,
      state: "partial",
    });
    const summary = summaryFor(snapshot, richDetail);
    const exported = buildPhaseDDiagnosticExport({
      snapshot,
      summary,
      environment: {
        connectionId: "conn-1",
        configVersion: 12,
        environmentKind: "fixture",
        displayName: "Local fixture",
        fingerprint: "stable-fingerprint",
        brokerVersion: "4.0.0-fixture",
      },
      capabilityMatrix: [],
      schemaDiff: [],
      policyEvidence: [],
    });

    expect(summary.scope.partitionCoverage).toEqual({
      status: "known",
      value: {
        covered: 1,
        total: 2,
        failed: ["partition-1"],
      },
    });
    expect(summary.backlog.maximumSubscriptionMessages).toMatchObject({ status: "unknown" });
    expect(summary.backlog.totalSubscriptionMessages).toMatchObject({ status: "unknown" });
    expect(summary.instances).toMatchObject({
      producerCount: { status: "partial", value: 1 },
      consumerCount: { status: "unknown" },
      subscriptionCount: { status: "partial", value: 2 },
    });
    expect(summary.errors.anomalies[0]).toMatchObject({
      kind: "backlogWithNoConsumer",
      detail: "Authorization: [REDACTED] [REDACTED_URL]",
    });
    expect(summary.errors.indeterminate[0].reason).toBe("token=[REDACTED]");
    expect(summary.versions).toEqual({
      brokerVersion: { status: "known", value: "4.0.0-fixture" },
      latestSchemaVersion: { status: "known", value: "7" },
      schemaVersion: { status: "known", value: "7" },
    });

    const json = JSON.stringify(exported);
    expect(json).not.toContain("producer-secret-name");
    expect(json).not.toContain("broker.example.test");
    expect(json).not.toContain("anomaly-secret");
    expect(json).not.toContain("do-not-export");
    const markdown = serializePhaseDDiagnosticExport(exported, "markdown");
    expect(markdown).toContain("=formula-like-subscription");
    expect(markdown).toContain("partial:");
  });

  it("keeps Markdown block, image, strike, and newline syntax inside values", () => {
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail,
      state: "ready",
    });
    const exported = buildPhaseDDiagnosticExport({
      snapshot,
      summary: summaryFor(snapshot),
      environment: {
        connectionId: "conn-1",
        configVersion: 12,
        environmentKind: "fixture",
        displayName: "Local fixture",
        fingerprint: "stable-fingerprint",
      },
      capabilityMatrix: [],
      schemaDiff: [],
      policyEvidence: [{
        scope: "namespace",
        kind: "retention",
        availability: "unknown",
        reason: "> quote ![image](target) ~~strike~~ (paren)\nnext line",
      }],
      generatedAt: "2026-09-19T00:00:00.000Z",
    });

    expect(serializePhaseDDiagnosticExport(exported, "markdown"))
      .toContain("\\> quote \\!\\[image\\]\\(target\\) \\~\\~strike\\~\\~ \\(paren\\)\\nnext line");
  });

  it("keeps zero, unknown, and not-requested evidence distinct", () => {
    const excludedDetail: TopicDetail = {
      ...detail,
      stats: {
        ...detail.stats,
        publishers: [],
        subscriptions: [{
          name: "zero-backlog",
          msgBacklog: 0,
          unackedMessages: 0,
          msgRateOut: 0,
          subType: { state: "named", name: "Shared" },
          consumers: null,
        }],
        statsRequestScope: {
          ...detail.stats.statsRequestScope,
          excludeConsumers: true,
        },
      },
    };
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail: excludedDetail,
      state: "ready",
    });
    const summary = summaryFor(snapshot, excludedDetail);

    expect(summary.backlog.subscriptions[0].backlogMessages).toEqual({ status: "known", value: 0 });
    expect(summary.backlog.maximumSubscriptionMessages).toEqual({ status: "known", value: 0 });
    expect(summary.backlog.totalSubscriptionMessages).toEqual({ status: "known", value: 0 });
    expect(summary.backlog.oldestMessageAge.status).toBe("notRequested");
    expect(summary.backlog.subscriptions[0].consumerCount.status).toBe("notRequested");
    expect(summary.instances.consumerCount.status).toBe("notRequested");

    const emptyExcludedDetail: TopicDetail = {
      ...excludedDetail,
      stats: { ...excludedDetail.stats, subscriptions: [] },
    };
    const emptySummary = summaryFor(snapshot, emptyExcludedDetail);
    expect(emptySummary.instances.consumerCount.status).toBe("notRequested");
    expect(emptySummary.backlog.maximumSubscriptionMessages.status).toBe("notApplicable");
  });

  it("marks complete-looking aggregates as partial when partition coverage is incomplete", () => {
    const partialDetail: TopicDetail = {
      ...detail,
      stats: {
        ...detail.stats,
        publishers: [],
        subscriptions: [{
          name: "partial-subscription",
          msgBacklog: 5,
          unackedMessages: 1,
          msgRateOut: 2,
          subType: { state: "named", name: "Shared" },
          consumers: [],
        }],
      },
      observe: {
        ...detail.observe,
        partitionedStats: {
          status: "known",
          value: {
            mode: "perPartition",
            partitionCount: 2,
            returnedPartitionCount: 1,
            aggregate: null,
            perPartition: null,
          },
          freshness: "live",
          observedAt: envelope.observedAt,
          coverage: { covered: 1, total: 2, failed: ["partition-1"] },
        },
      },
    };
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail: partialDetail,
      state: "partial",
    });
    const summary = summaryFor(snapshot, partialDetail);

    expect(summary.backlog.maximumSubscriptionMessages).toMatchObject({ status: "partial" });
    expect(summary.backlog.totalSubscriptionMessages).toMatchObject({ status: "partial" });
    expect(summary.instances.consumerCount).toMatchObject({ status: "partial" });
  });

  it("rejects unsafe numeric evidence instead of silently losing integer precision", () => {
    const boundaryDetail: TopicDetail = {
      ...detail,
      stats: {
        ...detail.stats,
        subscriptions: [
          {
            name: "safe-boundary",
            msgBacklog: Number.MAX_SAFE_INTEGER,
            unackedMessages: Number.MAX_SAFE_INTEGER,
            msgRateOut: 0,
            subType: { state: "named", name: "Shared" },
            consumers: [],
          },
          {
            name: "unsafe-total",
            msgBacklog: Number.MAX_SAFE_INTEGER,
            unackedMessages: 0,
            msgRateOut: 0,
            subType: { state: "named", name: "Shared" },
            consumers: [],
          },
        ],
      },
    };
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail: boundaryDetail,
      state: "ready",
    });
    const summary = summaryFor(snapshot, boundaryDetail);

    expect(summary.backlog.subscriptions[0].backlogMessages).toEqual({
      status: "known",
      value: Number.MAX_SAFE_INTEGER,
    });
    expect(summary.backlog.maximumSubscriptionMessages).toEqual({
      status: "known",
      value: Number.MAX_SAFE_INTEGER,
    });
    expect(summary.backlog.totalSubscriptionMessages).toMatchObject({ status: "unknown" });
    expect(summary.backlog.subscriptions[0].unackedMessages).toEqual({
      status: "known",
      value: Number.MAX_SAFE_INTEGER,
    });
  });

  it("does not infer complete partition coverage when the broker omits coverage metadata", () => {
    const noCoverageDetail: TopicDetail = {
      ...detail,
      observe: {
        ...detail.observe,
        partitionedStats: {
          status: "known",
          value: {
            mode: "perPartition",
            partitionCount: 2,
            returnedPartitionCount: 2,
            aggregate: null,
            perPartition: null,
          },
          freshness: "live",
          observedAt: envelope.observedAt,
        },
      },
    };
    const snapshot = buildTopicDiagnosticSnapshot({
      connectionId: "conn-1",
      topic,
      envelope,
      detail: noCoverageDetail,
      state: "ready",
    });
    const summary = summaryFor(snapshot, noCoverageDetail);

    expect(summary.scope.partitionCoverage).toMatchObject({ status: "unknown" });
    // The broker-level topic-bytes aggregate is independently observed; the
    // missing per-partition coverage metadata must not downgrade it merely
    // because partition coverage itself cannot be proven complete.
    expect(summary.backlog.topicBytes).toMatchObject({ status: "known", value: "0" });
  });
});
