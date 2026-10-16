// packages/broker-contracts/src/console.ts
//
// Phase 1 console DTOs. Mirrors src-tauri/src/broker/{runtime_settings,
// inactive_policy,topic_summary}.rs and commands/summaries.rs field-for-field
// (camelCase). Parsers reject unknown fields and never invent defaults.
// The Rust golden files under src-tauri/tests/fixtures/broker/console-p1/
// *.wire.json pin these shapes (tests/broker-console-contracts.test.mjs).
// Only the DTO types, the parsers and ConsoleContractError are exported; the
// contract* validators below are internal.
import type { BrokerErrorCode } from "./envelope.js";
import type { SubscriptionType } from "./topic-detail.js";

export type InactiveTopicDeleteMode = "delete_when_no_subscriptions" | "delete_when_subscriptions_caught_up";

export interface BrokerRuntimeSettings {
  statsUpdateFrequencySecs: number | null;
  deleteInactiveTopicsEnabled: boolean | null;
  deleteInactiveTopicsMode: InactiveTopicDeleteMode | null;
  deleteInactiveTopicsFrequencySecs: number | null;
  deleteInactiveTopicsMaxInactiveDurationSecs: number | null;
  deleteInactivePartitionedTopicMetadataEnabled: boolean | null;
  /** Ruling F5: whether a topic can carry its own inactive-topic policy.
   *  Only a known `false` lets the namespace/broker policy stand for an
   *  unopened topic; `null` is unknown. */
  topicLevelPoliciesEnabled: boolean | null;
}

export class ConsoleContractError extends Error {
  constructor(message: string) { super(message); this.name = "ConsoleContractError"; }
}
const fail = (message: string): never => { throw new ConsoleContractError(message); };
function contractRecord(value: unknown, context: string, allowed: readonly string[]): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(`${context} must be an object`);
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) if (!allowed.includes(key)) fail(`${context} has an unknown field: ${key}`);
  for (const key of allowed) if (!Object.prototype.hasOwnProperty.call(object, key)) fail(`${context} is missing ${key}`);
  return object;
}
function contractNullableCount(value: unknown, context: string): void {
  if (value !== null && !(Number.isSafeInteger(value) && (value as number) >= 0)) fail(`${context} must be a non-negative integer or null`);
}
function contractNullableNumber(value: unknown, context: string): void {
  if (value !== null && !(typeof value === "number" && Number.isFinite(value))) fail(`${context} must be a finite number or null`);
}
function contractNullableBool(value: unknown, context: string): void {
  if (value !== null && typeof value !== "boolean") fail(`${context} must be a boolean or null`);
}
function contractText(value: unknown, context: string): void {
  if (typeof value !== "string" || value.length === 0) fail(`${context} must be a non-empty string`);
}
function contractOneOf<T extends string>(value: unknown, options: readonly T[], context: string): T {
  if (typeof value !== "string" || !(options as readonly string[]).includes(value)) fail(`${context} must be one of ${options.join(", ")}`);
  return value as T;
}
function contractSubscriptionType(value: unknown, context: string): SubscriptionType {
  if (typeof value !== "object" || value === null) return fail(`${context} must be an object`);
  const state = (value as { state?: unknown }).state;
  if (state === "named") { const o = contractRecord(value, context, ["state", "name"]); contractText(o.name, `${context}.name`); }
  else if (state === "unset" || state === "unknown") contractRecord(value, context, ["state"]);
  else fail(`${context}.state is invalid`);
  return value as SubscriptionType;
}

const DELETE_MODES = ["delete_when_no_subscriptions", "delete_when_subscriptions_caught_up"] as const;

export function parseBrokerRuntimeSettings(input: unknown): BrokerRuntimeSettings {
  const o = contractRecord(input, "broker runtime settings", [
    "statsUpdateFrequencySecs", "deleteInactiveTopicsEnabled", "deleteInactiveTopicsMode",
    "deleteInactiveTopicsFrequencySecs", "deleteInactiveTopicsMaxInactiveDurationSecs",
    "deleteInactivePartitionedTopicMetadataEnabled", "topicLevelPoliciesEnabled",
  ]);
  contractNullableCount(o.statsUpdateFrequencySecs, "statsUpdateFrequencySecs");
  contractNullableBool(o.deleteInactiveTopicsEnabled, "deleteInactiveTopicsEnabled");
  if (o.deleteInactiveTopicsMode !== null) contractOneOf(o.deleteInactiveTopicsMode, DELETE_MODES, "deleteInactiveTopicsMode");
  contractNullableCount(o.deleteInactiveTopicsFrequencySecs, "deleteInactiveTopicsFrequencySecs");
  contractNullableCount(o.deleteInactiveTopicsMaxInactiveDurationSecs, "deleteInactiveTopicsMaxInactiveDurationSecs");
  contractNullableBool(o.deleteInactivePartitionedTopicMetadataEnabled, "deleteInactivePartitionedTopicMetadataEnabled");
  contractNullableBool(o.topicLevelPoliciesEnabled, "topicLevelPoliciesEnabled");
  return input as BrokerRuntimeSettings;
}

function contractCount(value: unknown, context: string): void {
  if (!(Number.isSafeInteger(value) && (value as number) >= 0)) fail(`${context} must be a non-negative integer`);
}
function contractBool(value: unknown, context: string): void {
  if (typeof value !== "boolean") fail(`${context} must be a boolean`);
}

/** `mixed`: some fields come from the namespace policy, others from the broker. */
export type InactivePolicySource = "topic" | "namespace" | "broker" | "mixed" | "undetermined";
const POLICY_SOURCES = ["topic", "namespace", "broker", "mixed", "undetermined"] as const;

export interface EffectiveInactivePolicy {
  deletes: boolean;
  mode: InactiveTopicDeleteMode | null;
  maxInactiveSeconds: number | null;
  checkFrequencySeconds: number | null;
  source: InactivePolicySource;
  partitionedMetadataDeleted: boolean | null;
  /** Ruling F5: a topic-level policy the app has not read may override this
   *  one. Before open it is `false` only when the broker reports
   *  `topicLevelPoliciesEnabled=false`; an applied policy is always `false`. */
  topicPolicyMayDiffer: boolean;
}

export function parseEffectiveInactivePolicy(input: unknown): EffectiveInactivePolicy {
  const o = contractRecord(input, "effective inactive-topic policy", [
    "deletes", "mode", "maxInactiveSeconds", "checkFrequencySeconds", "source", "partitionedMetadataDeleted",
    "topicPolicyMayDiffer",
  ]);
  contractBool(o.deletes, "deletes");
  if (o.mode !== null) contractOneOf(o.mode, DELETE_MODES, "mode");
  contractNullableCount(o.maxInactiveSeconds, "maxInactiveSeconds");
  contractNullableCount(o.checkFrequencySeconds, "checkFrequencySeconds");
  contractOneOf(o.source, POLICY_SOURCES, "source");
  contractNullableBool(o.partitionedMetadataDeleted, "partitionedMetadataDeleted");
  contractBool(o.topicPolicyMayDiffer, "topicPolicyMayDiffer");
  return input as EffectiveInactivePolicy;
}

export type TopicLoadState = "loaded" | "partial" | "idle" | "unknown" | "partitionsDeleted";
const LOAD_STATES = ["loaded", "partial", "idle", "unknown", "partitionsDeleted"] as const;

export interface SummarySubscription {
  name: string;
  subType: SubscriptionType;
  msgBacklog: number | null;
  msgRateOut: number | null;
  consumerCount: number | null;
}

export interface SummaryMaxBacklog {
  subscription: string;
  msgBacklog: number;
}

export interface TopicSummaryMetrics {
  msgRateIn: number | null;
  msgRateOut: number | null;
  /** u64 as a decimal string (`wire_u64`); never a JS number. */
  storageSize: string | null;
  publisherCount: number | null;
  consumerCount: number | null;
  subscriptions: SummarySubscription[] | null;
  maxBacklog: SummaryMaxBacklog | null;
  partitionsLoaded: number;
}

export interface TopicSummaryRow {
  fullName: string;
  shortName: string;
  tenant: string;
  namespace: string;
  persistent: boolean;
  partitioned: boolean;
  partitionsListed: number;
  loadState: TopicLoadState;
  /** True exactly when `loadState` is `partial`: every metric covers only the loaded partitions. */
  metricsAreLowerBounds: boolean;
  metrics: TopicSummaryMetrics | null;
  unknownReasons: Record<string, string>;
}

export interface SummaryCoverage {
  total: number;
  loaded: number;
  partial: number;
  idle: number;
  unknown: number;
  partitionsDeleted: number;
}

/** Statuses `observe_error_value` maps a snapshot failure to. */
export type SnapshotUnavailableStatus = "unknown" | "unsupported" | "forbidden" | "unauthorized";
const SNAPSHOT_UNAVAILABLE_STATUSES = ["unknown", "unsupported", "forbidden", "unauthorized"] as const;

/** Every `BrokerErrorCode` (envelope.ts); `satisfies` keeps the two in step. */
const BROKER_ERROR_CODES = [
  "AUTHENTICATION_FAILED", "FORBIDDEN", "NOT_FOUND", "NOT_SUPPORTED_HERE", "CONFLICT", "RATE_LIMITED",
  "SCHEMA_INCOMPATIBLE", "SOURCE_UNAVAILABLE", "TIMEOUT", "TLS_ERROR", "MALFORMED_RESPONSE", "READ_ONLY_BLOCKED",
] as const satisfies readonly BrokerErrorCode[];
type MissingBrokerErrorCode = Exclude<BrokerErrorCode, (typeof BROKER_ERROR_CODES)[number]>;
const everyBrokerErrorCodeListed: MissingBrokerErrorCode extends never ? true : never = true;
void everyBrokerErrorCodeListed;

/** `observedAt` is when the app received the snapshot, not when the broker
 *  generated it (not exposed); the data can be one stats interval older.
 *  An `unavailable` snapshot carries the broker error `code` a poller acts on
 *  (spec §6.1, Ruling F1): AUTHENTICATION_FAILED/FORBIDDEN stop automatic
 *  snapshot reads, RATE_LIMITED backs off — the envelope itself succeeded.
 *  `notRequested`: the caller passed `includeSnapshot: false` (names only). */
export type SnapshotStatus =
  | { state: "available"; observedAt: string; scope: "connectionBroker" }
  | { state: "unavailable"; status: SnapshotUnavailableStatus; code: BrokerErrorCode; reason: string }
  | { state: "notRequested"; reason: string };

export interface StatsFrequency {
  seconds: number;
  assumed: boolean;
}

export interface TopicSummaries {
  tenant: string;
  namespace: string;
  rows: TopicSummaryRow[];
  coverage: SummaryCoverage;
  snapshot: SnapshotStatus;
  nonPersistent: "listed" | "notListed";
  statsUpdateFrequency: StatsFrequency;
}

function parseSummarySubscription(value: unknown, context: string): void {
  const o = contractRecord(value, context, ["name", "subType", "msgBacklog", "msgRateOut", "consumerCount"]);
  contractText(o.name, `${context}.name`);
  contractSubscriptionType(o.subType, `${context}.subType`);
  contractNullableCount(o.msgBacklog, `${context}.msgBacklog`);
  contractNullableNumber(o.msgRateOut, `${context}.msgRateOut`);
  contractNullableCount(o.consumerCount, `${context}.consumerCount`);
}

function parseSummaryMetrics(value: unknown, context: string): void {
  const o = contractRecord(value, context, [
    "msgRateIn", "msgRateOut", "storageSize", "publisherCount", "consumerCount", "subscriptions", "maxBacklog", "partitionsLoaded",
  ]);
  contractNullableNumber(o.msgRateIn, `${context}.msgRateIn`);
  contractNullableNumber(o.msgRateOut, `${context}.msgRateOut`);
  if (o.storageSize !== null && !(typeof o.storageSize === "string" && /^\d+$/.test(o.storageSize))) {
    fail(`${context}.storageSize must be a decimal string or null`);
  }
  contractNullableCount(o.publisherCount, `${context}.publisherCount`);
  contractNullableCount(o.consumerCount, `${context}.consumerCount`);
  if (o.subscriptions !== null) {
    if (!Array.isArray(o.subscriptions)) fail(`${context}.subscriptions must be an array or null`);
    (o.subscriptions as unknown[]).forEach((sub, index) => parseSummarySubscription(sub, `${context}.subscriptions[${index}]`));
  }
  if (o.maxBacklog !== null) {
    const max = contractRecord(o.maxBacklog, `${context}.maxBacklog`, ["subscription", "msgBacklog"]);
    contractText(max.subscription, `${context}.maxBacklog.subscription`);
    contractCount(max.msgBacklog, `${context}.maxBacklog.msgBacklog`);
  }
  contractCount(o.partitionsLoaded, `${context}.partitionsLoaded`);
}

function parseSummaryRow(value: unknown, context: string): TopicLoadState {
  const o = contractRecord(value, context, [
    "fullName", "shortName", "tenant", "namespace", "persistent", "partitioned", "partitionsListed", "loadState",
    "metricsAreLowerBounds", "metrics", "unknownReasons",
  ]);
  for (const key of ["fullName", "shortName", "tenant", "namespace"]) contractText(o[key], `${context}.${key}`);
  contractBool(o.persistent, `${context}.persistent`);
  contractBool(o.partitioned, `${context}.partitioned`);
  contractCount(o.partitionsListed, `${context}.partitionsListed`);
  const state = contractOneOf(o.loadState, LOAD_STATES, `${context}.loadState`);
  contractBool(o.metricsAreLowerBounds, `${context}.metricsAreLowerBounds`);
  if (o.metricsAreLowerBounds !== (state === "partial")) {
    fail(`${context}.metricsAreLowerBounds must be true exactly for a partial row`);
  }
  // Invariant 6 at the IPC boundary: only measured rows carry metrics.
  const carriesMetrics = state === "loaded" || state === "partial";
  if (o.metrics === null) {
    if (carriesMetrics) fail(`${context}: a ${state} row must carry metrics`);
  } else {
    if (!carriesMetrics) fail(`${context}: only loaded rows carry metrics`);
    parseSummaryMetrics(o.metrics, `${context}.metrics`);
  }
  if (typeof o.unknownReasons !== "object" || o.unknownReasons === null || Array.isArray(o.unknownReasons)) {
    fail(`${context}.unknownReasons must be an object`);
  }
  for (const [key, reason] of Object.entries(o.unknownReasons as Record<string, unknown>)) {
    contractText(reason, `${context}.unknownReasons.${key}`);
  }
  return state;
}

function parseSnapshotStatus(value: unknown): void {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "available") {
    const o = contractRecord(value, "snapshot", ["state", "observedAt", "scope"]);
    contractText(o.observedAt, "snapshot.observedAt");
    contractOneOf(o.scope, ["connectionBroker"] as const, "snapshot.scope");
  } else if (state === "unavailable") {
    const o = contractRecord(value, "snapshot", ["state", "status", "code", "reason"]);
    contractOneOf(o.status, SNAPSHOT_UNAVAILABLE_STATUSES, "snapshot.status");
    contractOneOf(o.code, BROKER_ERROR_CODES, "snapshot.code");
    contractText(o.reason, "snapshot.reason");
  } else if (state === "notRequested") {
    const o = contractRecord(value, "snapshot", ["state", "reason"]);
    contractText(o.reason, "snapshot.reason");
  } else {
    fail("snapshot.state must be available, unavailable or notRequested");
  }
}

export function parseTopicSummaries(input: unknown): TopicSummaries {
  const o = contractRecord(input, "topic summaries", [
    "tenant", "namespace", "rows", "coverage", "snapshot", "nonPersistent", "statsUpdateFrequency",
  ]);
  contractText(o.tenant, "tenant");
  contractText(o.namespace, "namespace");
  if (!Array.isArray(o.rows)) fail("rows must be an array");
  const tally: Record<TopicLoadState, number> = { loaded: 0, partial: 0, idle: 0, unknown: 0, partitionsDeleted: 0 };
  (o.rows as unknown[]).forEach((row, index) => { tally[parseSummaryRow(row, `rows[${index}]`)] += 1; });
  const coverage = contractRecord(o.coverage, "coverage", ["total", ...LOAD_STATES]);
  for (const key of Object.keys(coverage)) contractCount(coverage[key], `coverage.${key}`);
  if (coverage.total !== (o.rows as unknown[]).length || LOAD_STATES.some((state) => coverage[state] !== tally[state])) {
    fail("coverage counts must match the listed rows state by state");
  }
  parseSnapshotStatus(o.snapshot);
  contractOneOf(o.nonPersistent, ["listed", "notListed"] as const, "nonPersistent");
  const frequency = contractRecord(o.statsUpdateFrequency, "statsUpdateFrequency", ["seconds", "assumed"]);
  if (!(Number.isSafeInteger(frequency.seconds) && (frequency.seconds as number) > 0)) {
    fail("statsUpdateFrequency.seconds must be a positive integer");
  }
  contractBool(frequency.assumed, "statsUpdateFrequency.assumed");
  return input as TopicSummaries;
}

export interface TopicExistence {
  fullName: string;
  exists: boolean;
  partitioned: boolean;
  partitionsListed: number;
}

export function parseTopicExistence(input: unknown): TopicExistence {
  const o = contractRecord(input, "topic existence", ["fullName", "exists", "partitioned", "partitionsListed"]);
  contractText(o.fullName, "fullName");
  contractBool(o.exists, "exists");
  contractBool(o.partitioned, "partitioned");
  contractCount(o.partitionsListed, "partitionsListed");
  return input as TopicExistence;
}

/** The `data` of `broker_list_topic_names`. A partial listing (the
 *  non-persistent lists failed) arrives as a shorter array plus a sentence
 *  in the envelope's `warnings`, never silently. */
export interface TopicName {
  fullName: string;
  shortName: string;
  persistent: boolean;
  partitioned: boolean;
}

export function parseTopicNames(input: unknown): TopicName[] {
  if (!Array.isArray(input)) fail("topic names must be an array");
  (input as unknown[]).forEach((value, index) => {
    const context = `names[${index}]`;
    const o = contractRecord(value, context, ["fullName", "shortName", "persistent", "partitioned"]);
    contractText(o.fullName, `${context}.fullName`);
    contractText(o.shortName, `${context}.shortName`);
    contractBool(o.persistent, `${context}.persistent`);
    contractBool(o.partitioned, `${context}.partitioned`);
  });
  return input as TopicName[];
}
