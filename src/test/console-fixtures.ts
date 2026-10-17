// Shared Phase 1 console fixtures. Data comes from the Rust golden files so
// the UI tests render exactly what the backend serializes, and every golden
// passes through its strict contract parser so a drifted golden fails here,
// loudly, instead of feeding the UI a shape Rust never sends (Ruling F4).
import {
  parseBrokerRuntimeSettings, parseEffectiveInactivePolicy, parseObserveValue, parseOpenTopicResult,
  parseTopicSummaries, parseTopicWorkspace,
  type BrokerConnection, type CapabilitySnapshot, type EffectiveInactivePolicy, type ObserveValue,
  type OpenTopicResult, type ResultEnvelope, type TopicSummaries, type TopicWorkspace,
} from "@penguin/broker-contracts";
import summariesGolden from "../../src-tauri/tests/fixtures/broker/console-p1/topic-summaries.wire.json";
import workspaceGolden from "../../src-tauri/tests/fixtures/broker/console-p1/topic-workspace.wire.json";
import openGolden from "../../src-tauri/tests/fixtures/broker/console-p1/open-topic-results.wire.json";
import policyGolden from "../../src-tauri/tests/fixtures/broker/console-p1/effective-inactive-policy.wire.json";
import runtimeSettingsGolden from "../../src-tauri/tests/fixtures/broker/console-p1/broker-runtime-settings.wire.json";

export const NOW = Date.parse("2026-10-16T08:00:30Z");
export const SUMMARIES: TopicSummaries = parseTopicSummaries(structuredClone(summariesGolden));
// Both goldens are keyed by case (Plan 1b Task 8): workspace {observed,
// observedLowerBounds, gone, partitionsDeleted}; open {confirmRequired,
// confirmRequiredPartial, opened, notFound}.
export const OBSERVED_WORKSPACE: TopicWorkspace = parseTopicWorkspace(structuredClone(workspaceGolden.observed));
export const OPEN_CONFIRM: OpenTopicResult = parseOpenTopicResult(structuredClone(openGolden.confirmRequired));

/** The before-create policy observation Phase 0 V6b measured locally: the
 *  broker default (delete after 60 s with no subscriptions) that a topic-level
 *  policy may override. */
export const V6B_POLICY: ObserveValue<EffectiveInactivePolicy> = parseObserveValue<EffectiveInactivePolicy>({
  status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z",
  value: parseEffectiveInactivePolicy(structuredClone(policyGolden)),
});

export const CAPABILITIES: CapabilitySnapshot = {
  probedAt: NOW - 60_000, brokerVersion: "4.2.4", clusters: ["standalone"],
  endpoints: {
    broker_version: { path: "/admin/v2/brokers/version", method: "GET", status: 200, ok: true, latencyMs: 4, reason: null },
    list_clusters: { path: "/admin/v2/clusters", method: "GET", status: 200, ok: true, latencyMs: 3, reason: null },
    binary_protocol: { path: "pulsar-binary", method: "CONNECT", status: null, ok: true, latencyMs: 12, reason: null },
  },
  canPeek: true, peekRequiresSubscription: true, peekOnPartitionedAllowed: false, batchFrameSeen: false,
  binaryProtocolReachable: true, webSocketEnabled: false, canProduce: false, canProduceProbed: false,
  canWrite: false, canWriteProbed: false, discoveryStatus: "healthy", hasMetrics: true, warnings: [], source: "pulsar-admin-rest",
  brokerSettings: {
    status: "known", freshness: "live", observedAt: "2026-10-16T07:59:30Z",
    // The seven-key Rust golden, parsed (Ruling F4).
    value: parseBrokerRuntimeSettings(structuredClone(runtimeSettingsGolden)),
  },
};

export const CONNECTION: BrokerConnection = {
  id: "c1", kind: "pulsar", environmentKind: "local", environmentFingerprint: "fp-1", configVersion: 1,
  name: "Local", color: "#4C8DFF", adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650",
  authType: "none", secretHandleId: null, produceSecretHandleId: null,
  produceNamespaceAllowlist: ["public/p1"], produceTopicAllowlist: [],
  defaultTenant: "public", defaultNamespace: "p1", readOnly: false, tlsVerify: true, tlsCaPath: null, timeoutMs: 5000,
  lastStatus: "ok", lastCheckedAt: NOW - 60_000, brokerVersion: "4.2.4", capabilities: CAPABILITIES, createdAt: 1, updatedAt: 1,
};

export const READ_ONLY_CONNECTION: BrokerConnection = {
  ...CONNECTION, id: "c2", name: "QAT", environmentKind: "qat", environmentFingerprint: "fp-2", readOnly: true,
};

export function envelope<T>(data: T, extra: Partial<ResultEnvelope<T>> = {}): ResultEnvelope<T> {
  return { data, source: "pulsar-admin-rest", observedAt: "2026-10-16T08:00:00+00:00", freshnessMs: 0, warnings: [], ...extra };
}

export type IpcHandlers = Record<string, (args: Record<string, unknown>) => unknown>;

/** A recording-IPC handler set answering every command the console issues
 *  with golden data; `overrides` replaces individual commands. */
export function defaultHandlers(overrides: IpcHandlers = {}): IpcHandlers {
  let session = 0;
  return {
    db_list_app_values: () => ({}),
    db_set_app_value: () => true,
    db_delete_app_value: () => true,
    broker_list_connections: () => [CONNECTION, READ_ONLY_CONNECTION],
    broker_test_connection: () => envelope(CAPABILITIES),
    broker_list_tenants: () => envelope([{ name: "public" }]),
    broker_list_namespaces: () => envelope([
      { tenant: "public", name: "p1", full: "public/p1" },
      { tenant: "public", name: "default", full: "public/default" },
    ]),
    broker_get_topic_summaries: () => envelope(structuredClone(SUMMARIES)),
    broker_list_topic_names: () => envelope(SUMMARIES.rows.map((r) => ({
      fullName: r.fullName, shortName: r.shortName, persistent: r.persistent, partitioned: r.partitioned,
    }))),
    broker_find_topic: (args) => envelope({
      fullName: `${args.persistent ? "persistent" : "non-persistent"}://${args.tenant}/${args.namespace}/${args.topic}`,
      exists: true, partitioned: false, partitionsListed: 0,
    }),
    broker_begin_topic_session: () => `session-${++session}`,
    broker_open_topic: (args) => envelope({
      ...structuredClone(OPEN_CONFIRM), state: "opened",
      fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, loadState: "loaded",
    }),
    broker_close_topic: () => undefined,
    broker_get_topic_workspace: () => envelope(structuredClone(OBSERVED_WORKSPACE)),
    broker_get_create_topic_policy: () => envelope(structuredClone(V6B_POLICY)),
    broker_list_send_history: () => [],
    ...overrides,
  };
}

/** Ruling D2: SUMMARIES with `orders` replaced by a partly loaded sibling
 *  (`split`, 1 of 2 partitions), built so metricsAreLowerBounds and the
 *  coverage counts stay consistent and the result passes the strict parser. */
export function summariesWithPartialRow(): TopicSummaries {
  const wire = structuredClone(summariesGolden) as unknown as { rows: Array<Record<string, any>>; coverage: Record<string, number> };
  const index = wire.rows.findIndex((row) => row.shortName === "orders");
  const orders = wire.rows[index];
  wire.rows[index] = {
    ...orders, fullName: "persistent://public/p1/split", shortName: "split", partitioned: true, partitionsListed: 2,
    loadState: "partial", metricsAreLowerBounds: true, metrics: { ...orders.metrics, partitionsLoaded: 1 },
    unknownReasons: { partitions: "1 of 2 partitions are loaded on the broker." },
  };
  wire.coverage = { ...wire.coverage, loaded: wire.coverage.loaded - 1, partial: 1 };
  return parseTopicSummaries(wire);
}
