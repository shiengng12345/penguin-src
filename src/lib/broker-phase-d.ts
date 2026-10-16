import type {
  BrokerConnection,
  BrokerEnvironmentKind,
  CapabilitySnapshot,
  JsonValue,
  NamespacePolicyDto,
  ObserveValue,
  SchemaObservationDto,
  SendPayloadEncoding,
  SendProperty,
  SendTopic,
} from "@penguin/broker-contracts";

export type { BrokerEnvironmentKind } from "@penguin/broker-contracts";

export interface BrokerEnvironmentIdentity {
  connectionId: string;
  configVersion: number;
  environmentKind: BrokerEnvironmentKind;
  displayName: string;
  fingerprint: string;
  /** Broker version is evidence metadata, not part of stable environment identity. */
  brokerVersion?: string | null;
}

export function buildEnvironmentIdentity(connection: BrokerConnection): BrokerEnvironmentIdentity {
  return {
    connectionId: connection.id,
    configVersion: connection.configVersion,
    environmentKind: connection.environmentKind,
    displayName: connection.name,
    fingerprint: connection.environmentFingerprint,
    brokerVersion: connection.brokerVersion,
  };
}

export type CapabilityEvidenceStatus =
  | "measured"
  | "notMeasured"
  | "unsupported"
  | "forbidden"
  | "unknown";

export type CapabilityEvidenceFreshness = "fresh" | "stale" | "unknown";

export const CAPABILITY_EVIDENCE_TTL_MS = 15 * 60 * 1000;

export interface CapabilityMatrixRow {
  id: string;
  label: string;
  value: boolean;
  status: CapabilityEvidenceStatus;
  source: string;
  evidenceAt: number | null;
  freshness: CapabilityEvidenceFreshness;
  reason?: string;
  brokerVersion?: string;
  sdkVersion?: string;
}

const CONSTANT_CAPABILITIES = new Set([
  "canPeek",
  "peekRequiresSubscription",
  "peekOnPartitionedAllowed",
  "batchFrameSeen",
  "webSocketEnabled",
]);

function evidenceStatusForReason(reason: string | null | undefined): CapabilityEvidenceStatus {
  const normalized = reason?.toLowerCase() ?? "";
  const tokens: string[] = normalized.match(/[a-z0-9]+/g) ?? [];
  const hasWord = (word: string) => tokens.includes(word);
  const hasWords = (...words: string[]) => tokens.some((_, index) =>
    words.every((word, offset) => tokens[index + offset] === word)
  );
  // A probe that was never requested is not evidence of denial, even when a
  // broker/library message also contains permission or denied wording. Keep
  // this precedence stable: notMeasured > unsupported > forbidden > unknown.
  if (
    hasWords("not", "requested")
    || hasWords("not", "measured")
    || hasWords("not", "probed")
    || hasWord("unmeasured")
  ) return "notMeasured";
  if (hasWord("unsupported") || hasWords("not", "supported")) return "unsupported";
  if (
    hasWord("forbidden")
    || hasWord("unauthorized")
    || hasWord("unauthorised")
    || hasWord("permission")
    || hasWord("acl")
    || hasWord("denied")
  ) return "forbidden";
  return "unknown";
}

function evidenceFreshness(
  evidenceAt: number | null,
  nowMs: number,
): CapabilityEvidenceFreshness {
  if (evidenceAt === null || !Number.isFinite(evidenceAt)) return "unknown";
  return nowMs - evidenceAt > CAPABILITY_EVIDENCE_TTL_MS ? "stale" : "fresh";
}

function row(
  id: string,
  label: string,
  value: boolean,
  status: CapabilityEvidenceStatus,
  source: string,
  extra: Pick<CapabilityMatrixRow, "evidenceAt" | "freshness" | "reason" | "brokerVersion" | "sdkVersion">,
): CapabilityMatrixRow {
  return { id, label, value, status, source, ...extra };
}

/**
 * Converts the existing capability snapshot into UI evidence rows. Values that
 * are known to be local constants or were never explicitly probed remain
 * visible, but are never presented as broker-measured facts.
 */
export function buildCapabilityMatrix(
  capability: CapabilitySnapshot,
  nowMs = Date.now(),
  forceStale = false,
): CapabilityMatrixRow[] {
  const source = capability.source;
  const rows: CapabilityMatrixRow[] = [];
  const measuredAt = capability.probedAt;
  const freshness = forceStale ? "stale" : evidenceFreshness(measuredAt, nowMs);

  const booleanCapabilities: Array<[keyof CapabilitySnapshot, string]> = [
    ["canPeek", "Peek"],
    ["peekRequiresSubscription", "Peek requires subscription"],
    ["peekOnPartitionedAllowed", "Peek on partitioned topic"],
    ["batchFrameSeen", "Batch frame observed"],
    ["binaryProtocolReachable", "Binary protocol reachable"],
    ["webSocketEnabled", "WebSocket enabled"],
    ["hasMetrics", "Metrics available"],
  ];

  for (const [id, label] of booleanCapabilities) {
    const value = Boolean(capability[id]);
    if (CONSTANT_CAPABILITIES.has(id)) {
      rows.push(row(id, label, value, "notMeasured", source, {
        evidenceAt: null,
        freshness: "unknown",
        reason: "local constant or one-time measurement; not probed for this connection",
      }));
      continue;
    }

    const endpointName = id === "binaryProtocolReachable" ? "binary_protocol" : id === "hasMetrics" ? "metrics" : null;
    const endpoint = endpointName ? capability.endpoints[endpointName] : undefined;
    if (endpointName && !endpoint) {
      rows.push(row(id, label, false, "notMeasured", source, {
        evidenceAt: null,
        freshness: "unknown",
        reason: `${endpointName} probe evidence is absent from this snapshot`,
      }));
      continue;
    }
    rows.push(row(
      id,
      label,
      value,
      endpoint && !endpoint.ok ? evidenceStatusForReason(endpoint.reason) : "measured",
      source,
      {
        evidenceAt: measuredAt,
        freshness,
        reason: endpoint?.reason ?? undefined,
      },
    ));
  }

  rows.push(row(
    "canProduce",
    "Producer permission",
    capability.canProduceProbed ? capability.canProduce : false,
    capability.canProduceProbed ? "measured" : "notMeasured",
    source,
    {
      evidenceAt: capability.canProduceProbed ? measuredAt : null,
      freshness: capability.canProduceProbed ? freshness : "unknown",
      ...(capability.canProduceProbed ? {} : { reason: "explicit producer permission probe was not requested" }),
    },
  ));
  rows.push(row(
    "canWrite",
    "Topic write permission",
    capability.canWriteProbed ? capability.canWrite : false,
    capability.canWriteProbed ? "measured" : "notMeasured",
    source,
    {
      evidenceAt: capability.canWriteProbed ? measuredAt : null,
      freshness: capability.canWriteProbed ? freshness : "unknown",
      ...(capability.canWriteProbed ? {} : { reason: "explicit write permission probe was not requested" }),
    },
  ));

  for (const operation of capability.observeOperations ?? []) {
    rows.push(row(
      operation.operationId,
      operation.operationId,
      operation.supported,
      operation.supported ? "measured" : evidenceStatusForReason(operation.reason),
      source,
      {
        evidenceAt: measuredAt,
        freshness,
        reason: operation.reason,
        brokerVersion: operation.brokerVersion,
        sdkVersion: operation.sdkVersion,
      },
    ));
  }

  return rows;
}

export type PolicyAvailability = "known" | "unset" | "noPermission" | "unknown" | "unsupported" | "notRequested";

export interface PolicyEvidence {
  scope: NamespacePolicyDto["scope"] | "unknown";
  kind: NamespacePolicyDto["kind"] | "unknown";
  availability: PolicyAvailability;
  value?: NamespacePolicyDto;
  raw?: JsonValue;
  observedAt?: string;
  freshness?: "live" | "stale" | "skewed";
  reason?: string;
}

export function policyEvidenceFromObserve(
  observation: ObserveValue<NamespacePolicyDto>,
): PolicyEvidence {
  if (observation.status === "known") {
    return {
      scope: observation.value.scope,
      kind: observation.value.kind,
      availability: "known",
      value: observation.value,
      raw: observation.value.raw,
      observedAt: observation.observedAt,
      freshness: observation.freshness,
    };
  }

  if (observation.status === "forbidden" || observation.status === "unauthorized") {
    return {
      scope: "unknown",
      kind: "unknown",
      availability: "noPermission",
      reason: observation.reason,
    };
  }

  const availability: PolicyAvailability = observation.status === "unsupported"
    ? "unsupported"
    : observation.status === "notRequested"
      ? "notRequested"
      : "unknown";
  return {
    scope: "unknown",
    kind: "unknown",
    availability,
    reason: observation.reason,
  };
}

export type SchemaDiffKind = "added" | "removed" | "changed";

export interface SchemaDiff {
  path: string;
  kind: SchemaDiffKind;
  before: JsonValue | undefined;
  after: JsonValue | undefined;
}

function isObject(value: JsonValue | undefined): value is { [key: string]: JsonValue } {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonEqual(before: JsonValue | undefined, after: JsonValue | undefined): boolean {
  if (before === after) return true;
  if (Array.isArray(before) && Array.isArray(after)) {
    return before.length === after.length && before.every((value, index) => jsonEqual(value, after[index]));
  }
  if (isObject(before) && isObject(after)) {
    const beforeKeys = Object.keys(before).sort();
    const afterKeys = Object.keys(after).sort();
    return beforeKeys.length === afterKeys.length
      && beforeKeys.every((key, index) => key === afterKeys[index] && jsonEqual(before[key], after[key]));
  }
  return false;
}

function diffArrayItems(
  before: JsonValue[] | undefined,
  after: JsonValue[] | undefined,
  path: string,
  output: SchemaDiff[],
): void {
  if (!before || !after) return;
  const commonLength = Math.min(before.length, after.length);
  for (let index = 0; index < commonLength; index += 1) {
    if (!jsonEqual(before[index], after[index])) {
      output.push({ path: `${path}[${index}]`, kind: "changed", before: before[index], after: after[index] });
    }
  }
  for (let index = commonLength; index < before.length; index += 1) {
    output.push({ path: `${path}[${index}]`, kind: "removed", before: before[index], after: undefined });
  }
  for (let index = commonLength; index < after.length; index += 1) {
    output.push({ path: `${path}[${index}]`, kind: "added", before: undefined, after: after[index] });
  }
}

/**
 * Produces a stable, intentionally shallow diff for the raw schema response.
 * Array entries are useful to operators, while the raw top-level field is also
 * retained as a changed value so an export can show the exact broker payload.
 */
export function compareSchemaVersions(
  before: SchemaObservationDto,
  after: SchemaObservationDto,
): SchemaDiff[] {
  const output: SchemaDiff[] = [];
  const beforeRaw = isObject(before.raw) ? before.raw : undefined;
  const afterRaw = isObject(after.raw) ? after.raw : undefined;
  const beforeFields = Array.isArray(beforeRaw?.fields) ? beforeRaw.fields : undefined;
  const afterFields = Array.isArray(afterRaw?.fields) ? afterRaw.fields : undefined;

  diffArrayItems(beforeFields, afterFields, "fields", output);

  if (before.requestedVersion !== after.requestedVersion) {
    output.push({
      path: "requestedVersion",
      kind: "changed",
      before: before.requestedVersion,
      after: after.requestedVersion,
    });
  }
  if (before.reportedVersion !== after.reportedVersion) {
    output.push({
      path: "reportedVersion",
      kind: "changed",
      before: before.reportedVersion,
      after: after.reportedVersion,
    });
  }

  const rawKeys = new Set([
    ...(beforeRaw ? Object.keys(beforeRaw) : []),
    ...(afterRaw ? Object.keys(afterRaw) : []),
  ]);
  for (const key of [...rawKeys].sort()) {
    const beforeValue = beforeRaw?.[key];
    const afterValue = afterRaw?.[key];
    if (jsonEqual(beforeValue, afterValue)) continue;
    output.push({
      path: `raw.${key}`,
      kind: beforeValue === undefined ? "added" : afterValue === undefined ? "removed" : "changed",
      before: beforeValue,
      after: afterValue,
    });
  }

  return output;
}

export interface BrokerPayloadTemplate {
  id: string;
  name: string;
  environment: BrokerEnvironmentIdentity;
  topic: SendTopic;
  schemaVersion: string | null;
  payloadEncoding: SendPayloadEncoding;
  payload: string;
  key: string | null;
  keyEncoding: "utf8" | "base64";
  properties: SendProperty[];
  eventTimeMs: number | null;
  createdAt: number;
  updatedAt: number;
}

export type TemplateValidationFailure = "environmentChanged" | "topicChanged" | "schemaChanged" | "encodingChanged";
export type TemplateValidation = { ok: true } | { ok: false; reason: TemplateValidationFailure };

function sameTopic(before: SendTopic, after: SendTopic): boolean {
  return before.tenant === after.tenant
    && before.namespace === after.namespace
    && before.topic === after.topic
    && before.persistent === after.persistent;
}

export function validateTemplateUse(
  template: BrokerPayloadTemplate,
  environment: BrokerEnvironmentIdentity,
  topic: SendTopic,
  schemaVersion: string | null,
  payloadEncoding?: SendPayloadEncoding,
): TemplateValidation {
  if (
    template.environment.connectionId !== environment.connectionId
    || template.environment.configVersion !== environment.configVersion
    || template.environment.environmentKind !== environment.environmentKind
    || template.environment.fingerprint !== environment.fingerprint
  ) return { ok: false, reason: "environmentChanged" };
  if (!sameTopic(template.topic, topic)) return { ok: false, reason: "topicChanged" };
  if (template.schemaVersion !== schemaVersion) return { ok: false, reason: "schemaChanged" };
  if (payloadEncoding !== undefined && template.payloadEncoding !== payloadEncoding) {
    return { ok: false, reason: "encodingChanged" };
  }
  return { ok: true };
}

export type BrokerMetricQuality = "live" | "stale" | "gap" | "baselineReset";

/** A sample is a gap when the observed timestamp exceeds two expected cadences. */
export const METRIC_GAP_CADENCE_MULTIPLIER = 2;

export interface BrokerMetricSample {
  environmentFingerprint: string;
  topic: string;
  observedAt: number;
  msgRateIn: number | null;
  msgRateOut: number | null;
  msgInCounter: string | null;
  msgOutCounter?: string | null;
  quality: BrokerMetricQuality;
}

export function appendMetricSample(
  samples: readonly BrokerMetricSample[],
  sample: BrokerMetricSample,
  maxSamples = 60,
): BrokerMetricSample[] {
  if (maxSamples <= 0) return [];
  const previous = samples[samples.length - 1];
  if (
    previous
    && (previous.environmentFingerprint !== sample.environmentFingerprint || previous.topic !== sample.topic)
  ) return [sample];
  const next = [...samples, sample];
  return next.slice(Math.max(0, next.length - maxSamples));
}

function counterDecreased(before: string | null | undefined, after: string | null | undefined): boolean {
  if (before === null || before === undefined || after === null || after === undefined) return false;
  try {
    return BigInt(after) < BigInt(before);
  } catch {
    return false;
  }
}

/**
 * Adds explicit gap markers and counter-reset quality without manufacturing
 * throughput values. The caller owns sampling scope; this helper only handles
 * ordered samples from one environment/topic series.
 */
export function deriveMetricSeries(
  samples: readonly BrokerMetricSample[],
  expectedIntervalMs: number,
): BrokerMetricSample[] {
  if (expectedIntervalMs <= 0 || samples.length < 2) return [...samples];

  const output: BrokerMetricSample[] = [samples[0]];
  for (let index = 1; index < samples.length; index += 1) {
    const previous = samples[index - 1];
    const current = samples[index];
    const gap = current.observedAt - previous.observedAt > expectedIntervalMs * METRIC_GAP_CADENCE_MULTIPLIER;
    if (gap) {
      output.push({
        environmentFingerprint: current.environmentFingerprint,
        topic: current.topic,
        observedAt: current.observedAt,
        msgRateIn: null,
        msgRateOut: null,
        msgInCounter: null,
        msgOutCounter: null,
        quality: "gap",
      });
    }

    const reset = counterDecreased(previous.msgInCounter, current.msgInCounter)
      || counterDecreased(previous.msgOutCounter, current.msgOutCounter);
    output.push(reset ? { ...current, quality: "baselineReset" } : current);
  }
  return output;
}
