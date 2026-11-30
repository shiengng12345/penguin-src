import { describe, expect, it } from "vitest";
import type {
  BrokerConnection,
  CapabilitySnapshot,
  NamespacePolicyDto,
  ObserveValue,
  SchemaObservationDto,
  SendTopic,
} from "@penguin/broker-contracts";
import {
  buildCapabilityMatrix,
  buildEnvironmentIdentity,
  appendMetricSample,
  compareSchemaVersions,
  deriveMetricSeries,
  policyEvidenceFromObserve,
  validateTemplateUse,
  type BrokerMetricSample,
  type BrokerPayloadTemplate,
} from "../broker-phase-d";

const connection: BrokerConnection = {
  id: "conn-phase-d",
  kind: "pulsar",
  environmentKind: "fixture",
  environmentFingerprint: "phase-d-fingerprint",
  configVersion: 200,
  name: "QAT fixture",
  color: "blue",
  adminUrl: "http://127.0.0.1:8080",
  brokerUrl: "pulsar://127.0.0.1:6650",
  authType: "none",
  secretHandleId: null,
  produceSecretHandleId: null,
  produceNamespaceAllowlist: ["public/default"],
  produceTopicAllowlist: [],
  defaultTenant: "public",
  defaultNamespace: "default",
  readOnly: false,
  tlsVerify: true,
  tlsCaPath: null,
  timeoutMs: 10_000,
  lastStatus: "ok",
  lastCheckedAt: 100,
  brokerVersion: "4.2.4",
  capabilities: null,
  createdAt: 1,
  updatedAt: 200,
};

const capability: CapabilitySnapshot = {
  probedAt: 100,
  brokerVersion: "4.2.4",
  clusters: ["standalone"],
  endpoints: {},
  canPeek: false,
  peekRequiresSubscription: false,
  peekOnPartitionedAllowed: false,
  batchFrameSeen: false,
  binaryProtocolReachable: true,
  webSocketEnabled: false,
  canProduce: false,
  canProduceProbed: false,
  canWrite: false,
  canWriteProbed: false,
  discoveryStatus: "healthy",
  hasMetrics: true,
  warnings: [],
  source: "pulsar-admin-rest",
  observeOperations: [
    { operationId: "latestSchema", supported: true, brokerVersion: "4.2.4" },
    { operationId: "namespaceRetention", supported: false, reason: "unsupported by broker" },
  ],
};

function known<T>(value: T): ObserveValue<T> {
  return { status: "known", value, observedAt: "2026-09-19T00:00:00.000Z", freshness: "live" };
}

const policy: NamespacePolicyDto = {
  scope: "namespace",
  kind: "retention",
  raw: { retentionTimeInMinutes: 60 },
  set: true,
};

const topic: SendTopic = {
  tenant: "public",
  namespace: "default",
  topic: "orders",
  persistent: true,
};

describe("Phase D contracts", () => {
  it("builds a stable environment identity without treating an opaque handle as a secret", () => {
    const identity = buildEnvironmentIdentity(connection);
    expect(identity).toMatchObject({
      connectionId: "conn-phase-d",
      configVersion: 200,
      environmentKind: "fixture",
      displayName: "QAT fixture",
      fingerprint: "phase-d-fingerprint",
    });
    expect(identity.fingerprint).toBeTruthy();
    expect(identity.fingerprint).not.toContain("jwt");
    expect(buildEnvironmentIdentity({ ...connection, name: "renamed" }).fingerprint)
      .toBe(identity.fingerprint);
  });

  it("does not turn constant or unprobed capabilities into measured facts", () => {
    const rows = buildCapabilityMatrix(capability);
    expect(rows.find((row) => row.id === "canPeek")).toMatchObject({ status: "notMeasured", value: false });
    expect(rows.find((row) => row.id === "canProduce")).toMatchObject({ status: "notMeasured", value: false });
    expect(rows.find((row) => row.id === "latestSchema")).toMatchObject({ status: "measured", value: true });
    expect(rows.find((row) => row.id === "namespaceRetention")).toMatchObject({ status: "unsupported", value: false });
  });

  it("keeps an explicitly unrequested observe operation as not measured", () => {
    const rows = buildCapabilityMatrix({
      ...capability,
      observeOperations: [
        { operationId: "schemaVersions", supported: false, reason: "not requested by this probe" },
      ],
    });
    expect(rows.find((row) => row.id === "schemaVersions")).toMatchObject({
      status: "notMeasured",
      value: false,
    });
  });

  it("keeps permission wording that says not requested as not measured", () => {
    const rows = buildCapabilityMatrix({
      ...capability,
      observeOperations: [
        { operationId: "namespaceBacklogQuotaMap", supported: false, reason: "permission not requested by this probe" },
      ],
    });
    expect(rows.find((row) => row.id === "namespaceBacklogQuotaMap")).toMatchObject({
      status: "notMeasured",
      value: false,
    });
  });

  it("prioritizes not-measured over forbidden when one reason contains both", () => {
    const rows = buildCapabilityMatrix({
      ...capability,
      observeOperations: [
        {
          operationId: "namespaceBacklogQuotaMap",
          supported: false,
          reason: "permission denied because this operation was not requested by the probe",
        },
      ],
    });
    expect(rows.find((row) => row.id === "namespaceBacklogQuotaMap")).toMatchObject({
      status: "notMeasured",
      value: false,
    });
  });

  it("does not classify incidental reason substrings as forbidden evidence", () => {
    const rows = buildCapabilityMatrix({
      ...capability,
      observeOperations: [
        {
          operationId: "namespaceBacklogQuotaMap",
          supported: false,
          reason: "tentacle check could not be performed",
        },
      ],
    });
    expect(rows.find((row) => row.id === "namespaceBacklogQuotaMap")).toMatchObject({
      status: "unknown",
      value: false,
    });
  });

  it("labels capability evidence stale after the freshness TTL instead of presenting it as live", () => {
    const rows = buildCapabilityMatrix(capability, 100 + 15 * 60 * 1000 + 1);
    expect(rows.find((row) => row.id === "latestSchema")).toMatchObject({
      status: "measured",
      evidenceAt: 100,
      freshness: "stale",
    });
  });

  it("marks a preserved capability snapshot stale when the latest probe failed", () => {
    const rows = buildCapabilityMatrix(capability, 100, true);
    expect(rows.find((row) => row.id === "latestSchema")).toMatchObject({
      status: "measured",
      freshness: "stale",
    });
  });

  it("keeps policy scope and availability as separate dimensions", () => {
    expect(policyEvidenceFromObserve(known(policy))).toMatchObject({
      scope: "namespace",
      availability: "known",
      kind: "retention",
    });
    expect(policyEvidenceFromObserve({ status: "forbidden", reason: "ACL denied" })).toMatchObject({
      scope: "unknown",
      availability: "noPermission",
    });
    expect(policyEvidenceFromObserve({ status: "unknown", reason: "not returned" })).toMatchObject({
      scope: "unknown",
      availability: "unknown",
    });
  });

  it("reports deterministic schema additions, removals, and changes", () => {
    const before: SchemaObservationDto = {
      requestedVersion: "1",
      reportedVersion: "1",
      raw: { type: "JSON", fields: [{ name: "id" }] },
    };
    const after: SchemaObservationDto = {
      requestedVersion: "2",
      reportedVersion: "2",
      raw: { type: "JSON", fields: [{ name: "id" }, { name: "createdAt" }] },
    };
    expect(compareSchemaVersions(before, after)).toEqual([
      { path: "fields[1]", kind: "added", before: undefined, after: { name: "createdAt" } },
      { path: "requestedVersion", kind: "changed", before: "1", after: "2" },
      { path: "reportedVersion", kind: "changed", before: "1", after: "2" },
      { path: "raw.fields", kind: "changed", before: [{ name: "id" }], after: [{ name: "id" }, { name: "createdAt" }] },
    ]);
  });

  it("blocks template use across environment, topic, or schema drift", () => {
    const identity = buildEnvironmentIdentity(connection);
    const template: BrokerPayloadTemplate = {
      id: "template-1",
      name: "Order probe",
      environment: identity,
      topic,
      schemaVersion: "2",
      payloadEncoding: "json",
      payload: '{"id":1}',
      key: null,
      keyEncoding: "utf8",
      properties: [],
      eventTimeMs: null,
      createdAt: 1,
      updatedAt: 1,
    };
    expect(validateTemplateUse(template, identity, topic, "2", "json")).toEqual({ ok: true });
    expect(validateTemplateUse(template, { ...identity, configVersion: 201 }, topic, "2", "json")).toMatchObject({
      ok: false,
      reason: "environmentChanged",
    });
    expect(validateTemplateUse(template, identity, { ...topic, topic: "payments" }, "2", "json")).toMatchObject({
      ok: false,
      reason: "topicChanged",
    });
    expect(validateTemplateUse(template, identity, topic, "3", "json")).toMatchObject({
      ok: false,
      reason: "schemaChanged",
    });
    expect(validateTemplateUse(template, identity, topic, "2", "utf8")).toMatchObject({
      ok: false,
      reason: "encodingChanged",
    });
  });

  it("inserts an explicit gap and marks counter resets without inventing zeros", () => {
    const samples: BrokerMetricSample[] = [
      { environmentFingerprint: "env", topic: "orders", observedAt: 1_000, msgRateIn: 2, msgRateOut: 1, msgInCounter: "10", quality: "live" },
      { environmentFingerprint: "env", topic: "orders", observedAt: 8_000, msgRateIn: 3, msgRateOut: 1, msgInCounter: "2", quality: "live" },
    ];
    expect(deriveMetricSeries(samples, 1_000)).toEqual([
      samples[0],
      {
        environmentFingerprint: "env",
        topic: "orders",
        observedAt: 8_000,
        msgRateIn: null,
        msgRateOut: null,
        msgInCounter: null,
        msgOutCounter: null,
        quality: "gap",
      },
      { ...samples[1], quality: "baselineReset" },
    ]);
  });

  it("bounds short-term samples and resets the series when environment identity changes", () => {
    const first: BrokerMetricSample = {
      environmentFingerprint: "env-1",
      topic: "orders",
      observedAt: 1,
      msgRateIn: 1,
      msgRateOut: 1,
      msgInCounter: "1",
      quality: "live",
    };
    const second = { ...first, observedAt: 2, msgInCounter: "2" };
    const third = { ...first, observedAt: 3, msgInCounter: "3" };
    expect(appendMetricSample([first, second], third, 2)).toEqual([second, third]);
    expect(appendMetricSample([first, second], { ...third, environmentFingerprint: "env-2" }, 2)).toEqual([
      { ...third, environmentFingerprint: "env-2" },
    ]);
  });
});
