// packages/broker-contracts/src/console-workspace.ts
//
// Phase 1 open, workspace and create DTOs (Plan 1b). Mirrors
// src-tauri/src/broker/commands/{workspace_dto,create_topic}.rs and
// backlog_age.rs field-for-field (camelCase). Parsers reject unknown fields,
// never invent defaults, and enforce the coverage invariants Rust upholds
// (Invariant 6: partial coverage is never presented as complete). The Rust
// golden files open-topic-results / topic-workspace / create-topic-results
// .wire.json pin these shapes (tests/broker-console-workspace-contracts.test.mjs).
//
// IPC commands (src-tauri/src/broker/commands/{workspace,create_topic}.rs):
//   broker_open_topic({connectionId, sessionId, tenant, namespace, topic, persistent, confirmed}) → OpenTopicResult
//   broker_get_topic_workspace({connectionId, sessionId, tenant, namespace, topic, persistent, partitioned, request: WorkspaceRequest}) → TopicWorkspace
//   broker_create_topic({connectionId, request: CreateTopicRequest}) → CreateTopicResult
//   broker_get_create_topic_policy({connectionId, tenant, namespace}) → ObserveValue<EffectiveInactivePolicy>
import type { Anomaly, AnomalyKind, IndeterminateCheck } from "./anomaly.js";
import { parseEffectiveInactivePolicy, type EffectiveInactivePolicy, type TopicLoadState } from "./console.js";
import {
  LOAD_STATES, contractBool, contractCount, contractNullableBool, contractNullableCount, contractOneOf, contractRecord,
  contractText, fail,
} from "./console-validate.js";
import { parseObserveValue, type ObserveValue } from "./observe.js";
import type { InternalStats, TopicObserveDto, TopicObserveRequestDto, TopicStats } from "./topic-detail.js";

/** Whether a workspace read asked the broker for backlog ages (Rust `AgeScope`). */
export type AgeScope = "measured" | "notMeasured";
const AGE_SCOPES = ["measured", "notMeasured"] as const;

/** `parseObserveValue` with the field name in the error; a known value is
 *  further checked by `parseValue`. */
function contractObservation(value: unknown, context: string, parseValue?: (known: unknown) => unknown): void {
  let observation: ObserveValue<unknown>;
  try {
    observation = parseObserveValue<unknown>(value);
  } catch (error) {
    return fail(`${context}: ${(error as Error).message}`);
  }
  if (observation.status === "known" && parseValue) parseValue(observation.value);
}

const contractPolicyObservation = (value: unknown, context: string): void =>
  contractObservation(value, context, parseEffectiveInactivePolicy);

/** Before open a non-partitioned topic lists no partitions (`find_topic_with_partitions`). */
function contractPartitionsListed(partitioned: unknown, listed: unknown, context: string): void {
  contractCount(listed, context);
  if (partitioned === false && listed !== 0) fail(`${context} must be 0 for a non-partitioned topic`);
}

/** The §4.2 open rule's answer. `confirmRequired` carries the effective
 *  policy (incl. `topicPolicyMayDiffer`, Ruling F5) the confirm sentence is
 *  generated from; the topic is opened only after the user confirms. A gap
 *  in the listed partition indices makes a topic `partial` (Ruling B16). */
export type OpenTopicResult =
  | {
      state: "opened" | "confirmRequired";
      fullName: string;
      loadState: TopicLoadState;
      policy: ObserveValue<EffectiveInactivePolicy>;
      partitioned: boolean;
      partitionsListed: number;
    }
  | { state: "notFound"; fullName: string };

export function parseOpenTopicResult(input: unknown): OpenTopicResult {
  const state = (input as { state?: unknown } | null)?.state;
  if (state === "notFound") {
    const o = contractRecord(input, "open result", ["state", "fullName"]);
    contractText(o.fullName, "fullName");
    return input as OpenTopicResult;
  }
  contractOneOf(state, ["opened", "confirmRequired", "notFound"] as const, "state");
  const o = contractRecord(input, "open result", ["state", "fullName", "loadState", "policy", "partitioned", "partitionsListed"]);
  contractText(o.fullName, "fullName");
  contractOneOf(o.loadState, LOAD_STATES, "loadState");
  contractPolicyObservation(o.policy, "policy");
  contractBool(o.partitioned, "partitioned");
  contractPartitionsListed(o.partitioned, o.partitionsListed, "partitionsListed");
  return input as OpenTopicResult;
}

/** Rust `SubscriptionBacklogAge`: a clock-skewed publish time is a state,
 *  never a negative age. */
export type SubscriptionBacklogAge =
  | { state: "measured"; ageMs: number; earliestPublishMs: number }
  | { state: "noBacklog" }
  | { state: "notMeasured" }
  | { state: "clockSkew"; earliestPublishMs: number }
  | { state: "unknown" };

function contractPublishTime(value: unknown, context: string): void {
  if (!(Number.isSafeInteger(value) && (value as number) > 0)) fail(`${context} must be a positive integer`);
}

function parseBacklogAge(value: unknown, context: string): SubscriptionBacklogAge["state"] {
  const state = (value as { state?: unknown } | null)?.state;
  if (state === "measured") {
    const o = contractRecord(value, context, ["state", "ageMs", "earliestPublishMs"]);
    contractCount(o.ageMs, `${context}.ageMs`);
    contractPublishTime(o.earliestPublishMs, `${context}.earliestPublishMs`);
  } else if (state === "clockSkew") {
    const o = contractRecord(value, context, ["state", "earliestPublishMs"]);
    contractPublishTime(o.earliestPublishMs, `${context}.earliestPublishMs`);
  } else if (state === "noBacklog" || state === "notMeasured" || state === "unknown") {
    contractRecord(value, context, ["state"]);
  } else {
    fail(`${context}.state is invalid`);
  }
  return state as SubscriptionBacklogAge["state"];
}

export interface ObservedTopicWorkspace {
  state: "observed";
  fullName: string;
  partitioned: boolean;
  ageScope: AgeScope;
  stats: TopicStats;
  /** The partition count the partitioned stats reported; `null` when
   *  unreported or for a non-partitioned topic. */
  partitionCount: number | null;
  /** Partitions in the namespace list when this refresh read it; `null` for
   *  a non-partitioned topic. */
  partitionsListed: number | null;
  /** The aggregate covers only part of the topic's partitions (fewer listed
   *  than reported, an unreported count, or a gap in the listed indices). */
  metricsAreLowerBounds: boolean;
  subscriptionAges: { subscription: string; age: SubscriptionBacklogAge }[];
  internal: ObserveValue<InternalStats>;
  inactivePolicy: ObserveValue<EffectiveInactivePolicy>;
  anomalies: Anomaly[];
  indeterminate: IndeterminateCheck[];
  observe: TopicObserveDto;
  statsElapsedMs: number;
  observedAt: string;
}

/** `gone`/`partitionsDeleted` are reported only when the non-loading topic
 *  lists confirm them. `deletedByInactivePolicy` is `null` when unknown: a
 *  topic policy may differ and no applied policy was observed in this open
 *  (Ruling B18). */
export type TopicWorkspace =
  | ObservedTopicWorkspace
  | { state: "gone" | "partitionsDeleted"; fullName: string; deletedByInactivePolicy: boolean | null };

/** What one workspace refresh reads (Rust `WorkspaceRequestDto`, which
 *  rejects unknown fields). `notMeasured` only for the fallback after a slow read. */
export interface WorkspaceRequest {
  ageScope: AgeScope;
  internalStats: boolean;
  inactivePolicy: boolean;
  observe: TopicObserveRequestDto;
}

const ANOMALY_KINDS = [
  "backlogWithNoConsumer", "consumerBlockedOnUnacked", "backlogOlderThanThreshold", "capabilityProbeFailed",
] as const satisfies readonly AnomalyKind[];
const STATS_FIELDS = [
  "msgRateIn", "msgRateOut", "msgThroughputIn", "msgThroughputOut", "averageMsgSize", "storageSize", "backlogSize",
  "msgInCounter", "msgOutCounter", "ownerBroker", "publishers", "oldestBacklogMessageAge", "subscriptions",
  "statsRequestScope",
] as const;
const STATS_SCOPE_FIELDS = [
  "preciseBacklog", "subscriptionBacklogSize", "earliestTimeInBacklog", "excludePublishers", "excludeConsumers",
] as const;
const OBSERVE_SECTIONS = [
  "nonPersistentTopics", "partitionMetadata", "partitionedStats", "latestSchema", "schemaVersion", "namespaceRetention",
  "namespaceMessageTtl", "namespaceBacklogQuotaMap",
] as const;

/** Top-level shape only; the stats body is the topic-detail contract's. */
function contractStats(value: unknown): void {
  const stats = contractRecord(value, "stats", STATS_FIELDS);
  if (!Array.isArray(stats.subscriptions)) fail("stats.subscriptions must be an array");
  const scope = contractRecord(stats.statsRequestScope, "stats.statsRequestScope", STATS_SCOPE_FIELDS);
  for (const key of STATS_SCOPE_FIELDS) contractBool(scope[key], `stats.statsRequestScope.${key}`);
}

function contractChecks(value: unknown, context: string, textField: "detail" | "reason"): void {
  if (!Array.isArray(value)) fail(`${context} must be an array`);
  (value as unknown[]).forEach((entry, index) => {
    const at = `${context}[${index}]`;
    const fields = textField === "detail" ? ["kind", "topic", "subscription", "detail", "observedValue"] : ["kind", "topic", "subscription", "reason"];
    const o = contractRecord(entry, at, fields);
    contractOneOf(o.kind, ANOMALY_KINDS, `${at}.kind`);
    contractText(o.topic, `${at}.topic`);
    if (o.subscription !== null) contractText(o.subscription, `${at}.subscription`);
    contractText(o[textField], `${at}.${textField}`);
    if (textField === "detail") contractText(o.observedValue, `${at}.observedValue`);
  });
}

function contractPartitionCoverage(o: Record<string, unknown>): void {
  contractBool(o.partitioned, "partitioned");
  contractNullableCount(o.partitionCount, "partitionCount");
  contractBool(o.metricsAreLowerBounds, "metricsAreLowerBounds");
  if (o.partitioned === false) {
    if (o.partitionsListed !== null) fail("partitionsListed must be null for a non-partitioned topic");
    if (o.partitionCount !== null) fail("partitionCount must be null for a non-partitioned topic");
    if (o.metricsAreLowerBounds !== false) fail("metricsAreLowerBounds must be false for a non-partitioned topic");
    return;
  }
  contractCount(o.partitionsListed, "partitionsListed");
  const covered = o.partitionCount !== null && (o.partitionsListed as number) >= (o.partitionCount as number);
  if (!covered && o.metricsAreLowerBounds !== true) {
    fail("metricsAreLowerBounds must be true: the listed partitions do not cover the reported count, so the metrics are lower bounds");
  }
}

export function parseTopicWorkspace(input: unknown): TopicWorkspace {
  const state = (input as { state?: unknown } | null)?.state;
  if (state === "gone" || state === "partitionsDeleted") {
    const o = contractRecord(input, "workspace", ["state", "fullName", "deletedByInactivePolicy"]);
    contractText(o.fullName, "fullName");
    contractNullableBool(o.deletedByInactivePolicy, "deletedByInactivePolicy");
    return input as TopicWorkspace;
  }
  contractOneOf(state, ["observed", "gone", "partitionsDeleted"] as const, "state");
  const o = contractRecord(input, "workspace", [
    "state", "fullName", "partitioned", "ageScope", "stats", "partitionCount", "partitionsListed", "metricsAreLowerBounds",
    "subscriptionAges", "internal", "inactivePolicy", "anomalies", "indeterminate", "observe", "statsElapsedMs", "observedAt",
  ]);
  contractText(o.fullName, "fullName");
  const ageScope = contractOneOf(o.ageScope, AGE_SCOPES, "ageScope");
  contractStats(o.stats);
  contractPartitionCoverage(o);
  if (!Array.isArray(o.subscriptionAges)) fail("subscriptionAges must be an array");
  (o.subscriptionAges as unknown[]).forEach((entry, index) => {
    const at = `subscriptionAges[${index}]`;
    const row = contractRecord(entry, at, ["subscription", "age"]);
    contractText(row.subscription, `${at}.subscription`);
    const age = parseBacklogAge(row.age, `${at}.age`);
    if (ageScope === "notMeasured" && age !== "notMeasured") fail(`${at}.age must be notMeasured for a notMeasured read`);
  });
  contractObservation(o.internal, "internal");
  contractPolicyObservation(o.inactivePolicy, "inactivePolicy");
  contractChecks(o.anomalies, "anomalies", "detail");
  contractChecks(o.indeterminate, "indeterminate", "reason");
  const observe = contractRecord(o.observe, "observe", OBSERVE_SECTIONS);
  for (const key of OBSERVE_SECTIONS) contractObservation(observe[key], `observe.${key}`);
  contractCount(o.statsElapsedMs, "statsElapsedMs");
  contractText(o.observedAt, "observedAt");
  return input as TopicWorkspace;
}

/** `partitions` 0 creates a non-partitioned topic; at most 256 (Ruling B14 M5). */
export interface CreateTopicRequest {
  tenant: string;
  namespace: string;
  name: string;
  persistent: boolean;
  partitions: number;
}

/** `outcomeUnknown` (Ruling B19/B20): the request may have reached the broker
 *  without a definite answer and the lists do not show the topic yet; it may
 *  still be created. Never retried automatically. */
export type CreateTopicErrorCode =
  | "alreadyExists"
  | "readOnly"
  | "forbidden"
  | "invalidName"
  | "invalidPartitions"
  | "transport"
  | "outcomeUnknown";
const CREATE_ERROR_CODES = [
  "alreadyExists", "readOnly", "forbidden", "invalidName", "invalidPartitions", "transport", "outcomeUnknown",
] as const satisfies readonly CreateTopicErrorCode[];

/** `created` after an unconfirmed request reports the layout the topic
 *  lists show, which may differ from the request. */
export type CreateTopicResult =
  | { outcome: "created"; fullName: string; partitioned: boolean; partitions: number }
  | { outcome: "failed"; code: CreateTopicErrorCode; message: string };

export function parseCreateTopicResult(input: unknown): CreateTopicResult {
  const outcome = (input as { outcome?: unknown } | null)?.outcome;
  if (outcome === "created") {
    const o = contractRecord(input, "create result", ["outcome", "fullName", "partitioned", "partitions"]);
    contractText(o.fullName, "fullName");
    contractBool(o.partitioned, "partitioned");
    contractCount(o.partitions, "partitions");
    if (o.partitioned === false && o.partitions !== 0) fail("partitions must be 0 for a non-partitioned topic");
    return input as CreateTopicResult;
  }
  contractOneOf(outcome, ["created", "failed"] as const, "outcome");
  const o = contractRecord(input, "create result", ["outcome", "code", "message"]);
  contractOneOf(o.code, CREATE_ERROR_CODES, "code");
  contractText(o.message, "message");
  return input as CreateTopicResult;
}
