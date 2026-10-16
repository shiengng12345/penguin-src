import type {
  Anomaly,
  BacklogAge,
  IndeterminateCheck,
  ObserveValue,
  ObserveCoverage,
  TopicDetail,
  TopicDiagnosticInput,
  TopicDiagnosticObserveStatus,
  TopicDiagnosticSnapshot,
  TopicStats,
} from "@penguin/broker-contracts";
import type {
  BrokerEnvironmentIdentity,
  CapabilityMatrixRow,
  PolicyEvidence,
  SchemaDiff,
} from "./broker-phase-d";

const SENSITIVE_VALUE = /((?:["']?(?:authorization|proxy-authorization|token|password|passwd|secret|jwt|x-api-key|api-key|api_key|apikey|auth-?params|session|dsn|auth)["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\[[^\]]*\]|([^\r\n,;\[]+?)(\s+\[REDACTED_(?:URL|HOST|TOKEN)\])|[^\r\n,;]+)/gi;
const COOKIE_VALUE = /Cookie\s*:\s*[^\r\n]+/gi;
const AUTH_VALUE = /(Bearer|Basic)\s+[^\s,;\[]+/gi;
const BARE_JWT_VALUE = /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g;
const URL_VALUE = /(?:https?|pulsar(?:\+ssl)?|wss?):\/\/[^\x00-\x20\x22\x27\x3c\x3e\x7f-\uffff]+/gi;
const BRACKETED_HOST_PORT_VALUE = /\[[0-9A-Fa-f:.]+\]:\d{2,5}/g;
const HOST_PORT_VALUE = /(?:localhost|(?:\d{1,3}\.){3}\d{1,3}|[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+):\d{2,5}/gi;
const SINGLE_LABEL_HOST_PORT_VALUE = /(?<![\p{L}\p{N}_])[A-Za-z](?:[A-Za-z0-9-]{0,62})?:\d{2,5}/gu;

// These versions are part of the prepared-preview identity. Bump the relevant
// component whenever the Rust sanitizer or diagnostic document limits change
// so a hot-reloaded webview cannot save content previewed under an older
// renderer contract.
export const PHASE_D_DIAGNOSTIC_SANITIZER_VERSION = 1 as const;
export const PHASE_D_DIAGNOSTIC_LIMITS_VERSION = 1 as const;
// The shared TS/Rust preview fixture pins the rendered literal; bump the
// fixture and both contract tests together when either component changes.
export const PHASE_D_DIAGNOSTIC_EXPORT_VERSION =
  `phase-d-developer-v1-sanitizer-${PHASE_D_DIAGNOSTIC_SANITIZER_VERSION}-limits-${PHASE_D_DIAGNOSTIC_LIMITS_VERSION}` as const;

/**
 * Keeps both sides of the prepared-preview renderer contract fail-closed.
 * The identity copy and the document copy are intentionally checked
 * independently so a stale hot-reloaded object cannot reach the save boundary.
 */
export function isCurrentPhaseDDiagnosticPreviewVersion(
  identityVersion: string,
  documentVersion: string,
): boolean {
  return identityVersion === PHASE_D_DIAGNOSTIC_EXPORT_VERSION
    && documentVersion === PHASE_D_DIAGNOSTIC_EXPORT_VERSION;
}

/**
 * Redacts only diagnostic text. The diagnostic snapshot never receives raw
 * schema/policy/publisher values, so this is a second boundary for warning
 * and broker-reason strings that may contain transport detail.
 */
export function redactDiagnosticText(value: string): string {
  return value
    .replace(URL_VALUE, "[REDACTED_URL]")
    .replace(SENSITIVE_VALUE, (_match, prefix: string, _value: string | undefined, marker: string | undefined) => `${prefix}[REDACTED]${marker ?? ""}`)
    .replace(AUTH_VALUE, (_match, scheme: string) => `${scheme} [REDACTED]`)
    .replace(COOKIE_VALUE, "Cookie: [REDACTED]")
    .replace(BARE_JWT_VALUE, "[REDACTED_TOKEN]")
    .replace(BRACKETED_HOST_PORT_VALUE, "[REDACTED_HOST]")
    .replace(HOST_PORT_VALUE, "[REDACTED_HOST]")
    .replace(SINGLE_LABEL_HOST_PORT_VALUE, "[REDACTED_HOST]");
}

function summarizeObserve<T>(value: ObserveValue<T>): TopicDiagnosticObserveStatus {
  if (value.status !== "known") {
    return { status: value.status, reason: redactDiagnosticText(value.reason) };
  }
  return {
    status: value.status,
    freshness: value.freshness,
    observedAt: value.observedAt,
    ...(value.coverage ? { coverage: value.coverage } : {}),
    ...(value.freshness === "stale" || value.freshness === "skewed"
      ? { reason: redactDiagnosticText(value.reason) }
      : {}),
  };
}

export function buildTopicDiagnosticSnapshot(input: TopicDiagnosticInput): TopicDiagnosticSnapshot {
  const observe = input.detail?.observe;
  return {
    schemaVersion: "phase-b-topic-v1",
    connectionId: input.connectionId,
    topic: {
      tenant: input.topic.tenant,
      namespace: input.topic.namespace,
      shortName: input.topic.shortName,
      persistent: input.topic.persistent,
    },
    source: input.envelope.source,
    state: input.state,
    observedAt: input.envelope.observedAt,
    freshnessMs: input.envelope.freshnessMs,
    warnings: input.envelope.warnings.map(redactDiagnosticText),
    observe: observe
      ? {
          nonPersistentTopics: summarizeObserve(observe.nonPersistentTopics),
          partitionMetadata: summarizeObserve(observe.partitionMetadata),
          partitionedStats: summarizeObserve(observe.partitionedStats),
          latestSchema: summarizeObserve(observe.latestSchema),
          schemaVersion: summarizeObserve(observe.schemaVersion),
          namespaceRetention: summarizeObserve(observe.namespaceRetention),
          namespaceMessageTtl: summarizeObserve(observe.namespaceMessageTtl),
          namespaceBacklogQuotaMap: summarizeObserve(observe.namespaceBacklogQuotaMap),
        }
      : {},
  };
}

export interface PhaseDDiagnosticExport {
  exportVersion: typeof PHASE_D_DIAGNOSTIC_EXPORT_VERSION;
  generatedAt: string;
  environment: Pick<BrokerEnvironmentIdentity, "connectionId" | "configVersion" | "environmentKind" | "displayName" | "fingerprint" | "brokerVersion">;
  topicSnapshot: TopicDiagnosticSnapshot;
  summary: PhaseDDiagnosticSummary;
  capabilityMatrix: Array<Pick<CapabilityMatrixRow, "id" | "label" | "value" | "status" | "source"> & { reason?: string }>;
  schemaDiff: Array<Pick<SchemaDiff, "path" | "kind">>;
  policyEvidence: Array<Pick<PolicyEvidence, "scope" | "kind" | "availability"> & { reason?: string }>;
}

export interface PhaseDDiagnosticSubscriptionSummary {
  name: string;
  backlogMessages: PhaseDDiagnosticEvidence<number>;
  unackedMessages: PhaseDDiagnosticEvidence<number>;
  deliveryRate: PhaseDDiagnosticEvidence<number>;
  consumerCount: PhaseDDiagnosticEvidence<number>;
}

export type PhaseDDiagnosticEvidenceStatus =
  | "known"
  | "unknown"
  | "notRequested"
  | "notApplicable"
  | "partial"
  | "unsupported"
  | "forbidden"
  | "unauthorized";

export type PhaseDDiagnosticEvidence<T> =
  | { status: "known"; value: T }
  | { status: "partial"; value: T; reason: string }
  | { status: Exclude<PhaseDDiagnosticEvidenceStatus, "known">; reason: string };

export type PhaseDDiagnosticBacklogAge = BacklogAge;

export interface PhaseDDiagnosticSummary {
  scope: {
    connectionId: string;
    fullTopic: string;
    tenant: string;
    namespace: string;
    domain: "persistent" | "non-persistent";
    source: TopicDiagnosticSnapshot["source"];
    state: TopicDiagnosticSnapshot["state"];
    statsRequestScope: TopicStats["statsRequestScope"];
    partitionCoverage: PhaseDDiagnosticEvidence<ObserveCoverage>;
  };
  timing: {
    observedAt: string;
    freshnessMs: number;
    rateWindow: "broker-reported";
  };
  backlog: {
    topicBytes: PhaseDDiagnosticEvidence<string>;
    oldestMessageAge: PhaseDDiagnosticEvidence<PhaseDDiagnosticBacklogAge>;
    maximumSubscriptionMessages: PhaseDDiagnosticEvidence<number>;
    totalSubscriptionMessages: PhaseDDiagnosticEvidence<number>;
    subscriptions: PhaseDDiagnosticSubscriptionSummary[];
  };
  instances: {
    producerCount: PhaseDDiagnosticEvidence<number>;
    consumerCount: PhaseDDiagnosticEvidence<number>;
    subscriptionCount: PhaseDDiagnosticEvidence<number>;
  };
  errors: {
    warnings: string[];
    anomalies: Array<Pick<Anomaly, "kind" | "subscription" | "observedValue"> & { detail: string }>;
    indeterminate: Array<Pick<IndeterminateCheck, "kind" | "subscription"> & { reason: string }>;
  };
  versions: {
    brokerVersion: PhaseDDiagnosticEvidence<string>;
    latestSchemaVersion: PhaseDDiagnosticEvidence<string>;
    schemaVersion: PhaseDDiagnosticEvidence<string>;
  };
}

/**
 * Builds the Phase D export summary from selected, already parsed evidence.
 * It deliberately keeps counts and request scope while excluding publisher /
 * consumer addresses, names, metadata, raw schema and policy payloads.
 */
export function buildPhaseDDiagnosticSummary(input: {
  snapshot: TopicDiagnosticSnapshot;
  detail: TopicDetail;
  fullTopicName: string;
  environment: Pick<BrokerEnvironmentIdentity, "brokerVersion">;
}): PhaseDDiagnosticSummary {
  const stats = input.detail.stats;
  const partitionCoverage = coverageFromObserve(input.detail.observe.partitionedStats);
  const partitionCoverageIncomplete = partitionCoverage.status === "known"
    && (partitionCoverage.value.covered < partitionCoverage.value.total || partitionCoverage.value.failed.length > 0);
  const subscriptions: PhaseDDiagnosticSubscriptionSummary[] = stats.subscriptions.map((subscription) => ({
    name: redactDiagnosticText(subscription.name),
    backlogMessages: maybePartial(numberEvidence(subscription.msgBacklog, "subscription backlog", true), partitionCoverageIncomplete),
    unackedMessages: maybePartial(numberEvidence(subscription.unackedMessages, "unacked messages", true), partitionCoverageIncomplete),
    deliveryRate: maybePartial(numberEvidence(subscription.msgRateOut, "delivery rate", false), partitionCoverageIncomplete),
    consumerCount: stats.statsRequestScope.excludeConsumers
      ? notRequestedEvidence("consumer instances were excluded from the stats request")
      : maybePartial(
        numberEvidence(
          subscription.consumers === null ? null : subscription.consumers.length,
          "consumer instances",
          true,
        ),
        partitionCoverageIncomplete,
      ),
  }));
  const backlogValues = subscriptions.map(({ backlogMessages }) => backlogMessages);
  const consumerValues = subscriptions.map(({ consumerCount }) => consumerCount);

  return {
    scope: {
      connectionId: redactDiagnosticText(input.snapshot.connectionId),
      fullTopic: redactDiagnosticText(input.fullTopicName),
      tenant: redactDiagnosticText(input.snapshot.topic.tenant),
      namespace: redactDiagnosticText(input.snapshot.topic.namespace),
      domain: input.snapshot.topic.persistent ? "persistent" : "non-persistent",
      source: input.snapshot.source,
      state: input.snapshot.state,
      statsRequestScope: { ...stats.statsRequestScope },
      partitionCoverage,
    },
    timing: {
      observedAt: input.snapshot.observedAt,
      freshnessMs: input.snapshot.freshnessMs,
      rateWindow: "broker-reported",
    },
    backlog: {
      topicBytes: maybePartial(
        stats.backlogSize === null
          ? unknownEvidence("topic backlog bytes were not reported")
          : knownEvidence(stats.backlogSize),
        partitionCoverageIncomplete,
      ),
      oldestMessageAge: maybePartial(
        !stats.statsRequestScope.earliestTimeInBacklog
          ? notRequestedEvidence("oldest backlog age was not requested")
          : stats.oldestBacklogMessageAge.state === "unknown"
            ? unknownEvidence("the topic-level backlog age is not trusted; open the topic for per-subscription backlog ages")
            : knownEvidence(stats.oldestBacklogMessageAge),
        partitionCoverageIncomplete,
      ),
      maximumSubscriptionMessages: aggregateNumeric(backlogValues, "maximum subscription backlog", "maximum", partitionCoverageIncomplete),
      totalSubscriptionMessages: aggregateNumeric(backlogValues, "total subscription backlog", "sum", partitionCoverageIncomplete),
      subscriptions,
    },
    instances: {
      producerCount: stats.statsRequestScope.excludePublishers
        ? notRequestedEvidence("producer instances were excluded from the stats request")
        : maybePartial(
          numberEvidence(stats.publishers === null ? null : stats.publishers.length, "producer instances", true),
          partitionCoverageIncomplete,
        ),
      consumerCount: stats.statsRequestScope.excludeConsumers
        ? notRequestedEvidence("consumer instances were excluded from the stats request")
        : aggregateNumeric(consumerValues, "consumer instances", "sum", partitionCoverageIncomplete),
      subscriptionCount: maybePartial(knownEvidence(subscriptions.length), partitionCoverageIncomplete),
    },
    errors: {
      warnings: input.snapshot.warnings.map(redactDiagnosticText),
      anomalies: input.detail.anomalies.map((anomaly) => ({
        kind: anomaly.kind,
        subscription: anomaly.subscription === null ? null : redactDiagnosticText(anomaly.subscription),
        observedValue: redactDiagnosticText(anomaly.observedValue),
        detail: redactDiagnosticText(anomaly.detail),
      })),
      indeterminate: input.detail.indeterminate.map((check) => ({
        kind: check.kind,
        subscription: check.subscription === null ? null : redactDiagnosticText(check.subscription),
        reason: redactDiagnosticText(check.reason),
      })),
    },
    versions: {
      brokerVersion: input.environment.brokerVersion
        ? knownEvidence(redactDiagnosticText(input.environment.brokerVersion))
        : unknownEvidence("broker version has not been measured"),
      latestSchemaVersion: schemaVersionFromObserve(input.detail.observe.latestSchema),
      schemaVersion: schemaVersionFromObserve(input.detail.observe.schemaVersion),
    },
  };
}

function knownEvidence<T>(value: T): PhaseDDiagnosticEvidence<T> {
  return { status: "known", value };
}

function maybePartial<T>(
  value: PhaseDDiagnosticEvidence<T>,
  partial: boolean,
): PhaseDDiagnosticEvidence<T> {
  return partial && value.status === "known"
    ? { status: "partial", value: value.value, reason: "partition coverage is incomplete" }
    : value;
}

function unknownEvidence<T>(reason: string): PhaseDDiagnosticEvidence<T> {
  return { status: "unknown", reason: redactDiagnosticText(reason) };
}

function notRequestedEvidence<T>(reason: string): PhaseDDiagnosticEvidence<T> {
  return { status: "notRequested", reason: redactDiagnosticText(reason) };
}

function numberEvidence(
  value: number | null,
  label: string,
  requireSafeInteger: boolean,
): PhaseDDiagnosticEvidence<number> {
  if (value === null || !Number.isFinite(value)) return unknownEvidence(`${label} is unavailable`);
  if (requireSafeInteger && !Number.isSafeInteger(value)) {
    return unknownEvidence(`${label} exceeds the JavaScript safe integer range`);
  }
  return knownEvidence(value);
}

function coverageFromObserve<T>(value: ObserveValue<T>): PhaseDDiagnosticEvidence<ObserveCoverage> {
  if (value.status === "known") {
    if (!value.coverage) return unknownEvidence("partition coverage was not reported");
    return knownEvidence({
      covered: value.coverage.covered,
      total: value.coverage.total,
      failed: value.coverage.failed.map(redactDiagnosticText),
    });
  }
  if (value.status === "notRequested") return notRequestedEvidence(value.reason);
  if (value.status === "unsupported") return { status: "unsupported", reason: redactDiagnosticText(value.reason) };
  if (value.status === "forbidden") return { status: "forbidden", reason: redactDiagnosticText(value.reason) };
  if (value.status === "unauthorized") return { status: "unauthorized", reason: redactDiagnosticText(value.reason) };
  return unknownEvidence(value.reason);
}

function schemaVersionFromObserve(
  value: ObserveValue<{ reportedVersion: string | null; requestedVersion: string | null }>,
): PhaseDDiagnosticEvidence<string> {
  if (value.status !== "known") {
    if (value.status === "notRequested") return notRequestedEvidence(value.reason);
    if (value.status === "unsupported") return { status: "unsupported", reason: redactDiagnosticText(value.reason) };
    if (value.status === "forbidden") return { status: "forbidden", reason: redactDiagnosticText(value.reason) };
    if (value.status === "unauthorized") return { status: "unauthorized", reason: redactDiagnosticText(value.reason) };
    return unknownEvidence(value.reason);
  }
  const version = value.value.reportedVersion ?? value.value.requestedVersion;
  return version === null
    ? unknownEvidence("the broker did not report a schema version")
    : knownEvidence(redactDiagnosticText(version));
}

function aggregateNumeric(
  values: Array<PhaseDDiagnosticEvidence<number>>,
  label: string,
  operation: "maximum" | "sum",
  partial: boolean,
): PhaseDDiagnosticEvidence<number> {
  if (values.length === 0) return { status: "notApplicable", reason: `${label} is not applicable without subscriptions` };
  const notRequested = values.find((value) => value.status === "notRequested");
  if (notRequested?.status === "notRequested") return notRequested;
  const numbers: number[] = [];
  let hasPartialValue = partial;
  for (const value of values) {
    if (value.status === "known") {
      numbers.push(value.value);
      continue;
    }
    if (value.status === "partial" && "value" in value) {
      hasPartialValue = true;
      numbers.push(value.value);
      continue;
    }
    return value;
  }
  if (operation === "maximum") {
    return hasPartialValue
      ? { status: "partial", value: Math.max(...numbers), reason: "partition coverage is incomplete" }
      : knownEvidence(Math.max(...numbers));
  }
  const total = numbers.reduce((sum, value) => sum + value, 0);
  if (!Number.isSafeInteger(total)) return unknownEvidence(`${label} exceeds the JavaScript safe integer range`);
  return hasPartialValue
    ? { status: "partial", value: total, reason: "partition coverage is incomplete" }
    : knownEvidence(total);
}

/**
 * Creates the deliberately narrow Phase D export document. It accepts only
 * already-redacted topic evidence and drops raw schema/policy values and all
 * template/send fields before anything reaches a file-writing boundary.
 */
export function buildPhaseDDiagnosticExport(input: {
  snapshot: TopicDiagnosticSnapshot;
  environment: BrokerEnvironmentIdentity;
  summary: PhaseDDiagnosticSummary;
  capabilityMatrix: CapabilityMatrixRow[];
  schemaDiff: SchemaDiff[];
  policyEvidence: PolicyEvidence[];
  generatedAt?: string;
}): PhaseDDiagnosticExport {
  return {
    exportVersion: PHASE_D_DIAGNOSTIC_EXPORT_VERSION,
    generatedAt: input.generatedAt ?? new Date().toISOString(),
    environment: {
      connectionId: input.environment.connectionId,
      configVersion: input.environment.configVersion,
      environmentKind: input.environment.environmentKind,
      displayName: redactDiagnosticText(input.environment.displayName),
      fingerprint: input.environment.fingerprint,
      brokerVersion: input.environment.brokerVersion
        ? redactDiagnosticText(input.environment.brokerVersion)
        : null,
    },
    topicSnapshot: input.snapshot,
    summary: input.summary,
    capabilityMatrix: input.capabilityMatrix.map((row) => ({
      id: row.id,
      label: redactDiagnosticText(row.label),
      value: row.value,
      status: row.status,
      source: redactDiagnosticText(row.source),
      ...(row.reason ? { reason: redactDiagnosticText(row.reason) } : {}),
    })),
    schemaDiff: input.schemaDiff.map(({ path, kind }) => ({
      path: redactDiagnosticText(path),
      kind,
    })),
    policyEvidence: input.policyEvidence.map((evidence) => ({
      scope: evidence.scope,
      kind: evidence.kind,
      availability: evidence.availability,
      ...(evidence.reason ? { reason: redactDiagnosticText(evidence.reason) } : {}),
    })),
  };
}

/**
 * Pure formatter retained for contract/unit coverage and non-native tooling.
 * The production Topics flow uses `previewDiagnostics`, so native Rust is the
 * authoritative Markdown/JSON renderer for both preview and saved artifacts.
 */
export function serializePhaseDDiagnosticExport(
  value: PhaseDDiagnosticExport,
  format: "json" | "markdown",
): string {
  if (format === "json") return JSON.stringify(value, null, 2);

  const lines = [
    "# Penguin Pulsar Developer Diagnostic",
    "",
    `- Export version: \`${value.exportVersion}\``,
    `- Generated at: \`${value.generatedAt}\``,
    `- Environment: \`${escapeMarkdown(value.environment.displayName)}\` (${value.environment.environmentKind})`,
    `- Connection ID: \`${escapeMarkdown(value.environment.connectionId)}\``,
    `- Config version: \`${value.environment.configVersion}\``,
    "",
    "## Topic snapshot",
    "",
    `- Topic: \`${escapeMarkdown(topicLabel(value.topicSnapshot))}\``,
    `- State: \`${value.topicSnapshot.state}\``,
    `- Source: \`${escapeMarkdown(value.topicSnapshot.source)}\``,
    `- Observed at: \`${escapeMarkdown(value.topicSnapshot.observedAt)}\``,
    "",
    "## Diagnostic summary",
    "",
    "### Scope and timing",
    "",
    `- Full topic: \`${escapeMarkdown(value.summary.scope.fullTopic)}\``,
    `- Namespace scope: \`${escapeMarkdown(`${value.summary.scope.tenant}/${value.summary.scope.namespace}`)}\``,
    `- Domain: \`${value.summary.scope.domain}\``,
    `- Data state: \`${value.summary.scope.state}\``,
    `- Stats request scope: \`${escapeMarkdown(JSON.stringify(value.summary.scope.statsRequestScope))}\``,
    `- Partition coverage: ${formatCoverage(value.summary.scope.partitionCoverage)}`,
    `- Observed at: \`${escapeMarkdown(value.summary.timing.observedAt)}\``,
    `- Snapshot freshness: ${formatScalar(value.summary.timing.freshnessMs)} ms`,
    `- Rate window: \`${value.summary.timing.rateWindow}\``,
    "",
    "### Backlog and instances",
    "",
    `- Topic backlog bytes: ${formatEvidence(value.summary.backlog.topicBytes, formatScalar)}`,
    `- Oldest backlog message age: ${formatEvidence(value.summary.backlog.oldestMessageAge, formatBacklogAge)}`,
    `- Maximum subscription backlog: ${formatEvidence(value.summary.backlog.maximumSubscriptionMessages, formatScalar)} messages`,
    `- Total subscription backlog: ${formatEvidence(value.summary.backlog.totalSubscriptionMessages, formatScalar)} messages`,
    `- Producer instances: ${formatEvidence(value.summary.instances.producerCount, formatScalar)}`,
    `- Consumer instances: ${formatEvidence(value.summary.instances.consumerCount, formatScalar)}`,
    `- Subscriptions: ${formatEvidence(value.summary.instances.subscriptionCount, formatScalar)}`,
    "",
    "| Subscription | Backlog messages | Unacked | Delivery rate (not completion) | Consumers |",
    "|---|---:|---:|---:|---:|",
    ...(value.summary.backlog.subscriptions.length === 0
      ? ["| No subscriptions were present in the captured stats. | — | — | — | — |"]
      : value.summary.backlog.subscriptions.map((subscription) =>
        `| ${escapeMarkdown(subscription.name)} | ${formatEvidence(subscription.backlogMessages, formatScalar)} | ${formatEvidence(subscription.unackedMessages, formatScalar)} | ${formatEvidence(subscription.deliveryRate, formatScalar)} | ${formatEvidence(subscription.consumerCount, formatScalar)} |`)),
    "",
    "### Errors and incomplete checks",
    "",
    value.summary.errors.warnings.length === 0
      ? "- Warnings: none recorded."
      : value.summary.errors.warnings.map((warning) => `- Warning: ${escapeMarkdown(warning)}`).join("\n"),
    value.summary.errors.anomalies.length === 0
      ? "- Anomalies: none detected by the captured checks."
      : value.summary.errors.anomalies.map((anomaly) =>
        `- Anomaly \`${anomaly.kind}\`${anomaly.subscription ? ` for \`${escapeMarkdown(anomaly.subscription)}\`` : ""}: ${escapeMarkdown(anomaly.detail)} (observed: ${escapeMarkdown(anomaly.observedValue)})`).join("\n"),
    value.summary.errors.indeterminate.length === 0
      ? "- Indeterminate checks: none."
      : value.summary.errors.indeterminate.map((check) =>
        `- Indeterminate \`${check.kind}\`${check.subscription ? ` for \`${escapeMarkdown(check.subscription)}\`` : ""}: ${escapeMarkdown(check.reason)}`).join("\n"),
    "",
    "### Versions",
    "",
    `- Broker version: ${formatEvidence(value.summary.versions.brokerVersion, formatScalar)}`,
    `- Latest Schema version: ${formatEvidence(value.summary.versions.latestSchemaVersion, formatScalar)}`,
    `- Schema version: ${formatEvidence(value.summary.versions.schemaVersion, formatScalar)}`,
    "",
    "## Capability matrix",
    "",
    "| Capability | Evidence | Value | Reason |",
    "|---|---|---:|---|",
    ...value.capabilityMatrix.map((row) =>
      `| ${escapeMarkdown(row.id)} | ${row.status} | ${row.value ? "yes" : "no"} | ${escapeMarkdown(row.reason ?? row.source)} |`),
    "",
    "## Schema diff",
    "",
    value.schemaDiff.length === 0
      ? "No schema differences were recorded in the captured observations."
      : value.schemaDiff.map((diff) => `- \`${escapeMarkdown(diff.path)}\`: ${diff.kind}`).join("\n"),
    "",
    "## Policy evidence",
    "",
    "| Layer | Kind | Availability | Reason |",
    "|---|---|---|---|",
    ...value.policyEvidence.map((policy) =>
      `| ${escapeMarkdown(policy.scope)} | ${escapeMarkdown(policy.kind)} | ${escapeMarkdown(policy.availability)} | ${escapeMarkdown(policy.reason ?? "")} |`),
    "",
    "Warnings are redacted summaries. Raw broker responses, credentials, URLs, tokens, and message contents are excluded.",
    "",
  ];
  return lines.join("\n");
}

function formatScalar(value: string | number): string {
  return `\`${escapeMarkdown(String(value))}\``;
}

function formatEvidence<T>(value: PhaseDDiagnosticEvidence<T>, render: (value: T) => string): string {
  if (value.status === "known") return render(value.value);
  if (value.status === "partial" && "value" in value) {
    return `partial: ${render(value.value)} (${escapeMarkdown(value.reason)})`;
  }
  return `${value.status}: ${escapeMarkdown(value.reason)}`;
}

function formatBacklogAge(value: PhaseDDiagnosticBacklogAge): string {
  if (value.state === "seconds") return `\`${value.seconds}\` seconds`;
  if (value.state === "noBacklog") return "no backlog reported";
  return "unknown";
}

function formatCoverage(value: PhaseDDiagnosticEvidence<ObserveCoverage>): string {
  return formatEvidence(value, formatCoverageValue);
}

function formatCoverageValue(value: ObserveCoverage): string {
  const failed = value.failed.length === 0
    ? ""
    : `; failed: ${value.failed.map((target) => `\`${escapeMarkdown(target)}\``).join(", ")}`;
  return `\`${value.covered}/${value.total}\`${failed}`;
}

function topicLabel(snapshot: TopicDiagnosticSnapshot): string {
  const { tenant, namespace, shortName, persistent } = snapshot.topic;
  return `${persistent ? "persistent" : "non-persistent"}://${tenant}/${namespace}/${shortName}`;
}

function escapeMarkdown(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/\r\n|\r|\n/g, "\\n")
    .replace(/\|/g, "\\|")
    .replace(/`/g, "\\`")
    .replace(/#/g, "\\#")
    .replace(/\*/g, "\\*")
    .replace(/_/g, "\\_")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
    .replace(/>/g, "\\>")
    .replace(/!/g, "\\!")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)")
    .replace(/~/g, "\\~");
}
