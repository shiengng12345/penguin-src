// Phase B0: availability, freshness, coverage, and the read-only operation
// boundary shared by Rust IPC and the React layer.

export const OBSERVE_STATUSES = [
  "known",
  "unknown",
  "notRequested",
  "unsupported",
  "forbidden",
  "unauthorized",
] as const;

export type ObserveStatus = (typeof OBSERVE_STATUSES)[number];

export const OBSERVE_FRESHNESS = ["live", "stale", "skewed"] as const;
export type ObserveFreshness = (typeof OBSERVE_FRESHNESS)[number];

export interface ObserveCoverage {
  covered: number;
  total: number;
  failed: string[];
}

interface KnownObserveBase<T> {
  status: "known";
  value: T;
  observedAt: string;
  coverage?: ObserveCoverage;
}

export type ObserveValue<T> =
  | (KnownObserveBase<T> & { freshness: "live" })
  | (KnownObserveBase<T> & { freshness: "stale"; ageMs: number; reason: string })
  | (KnownObserveBase<T> & { freshness: "skewed"; reason: string })
  | {
      status: "unknown" | "notRequested" | "forbidden" | "unauthorized";
      reason: string;
    }
  | {
      status: "unsupported";
      reason: string;
      brokerVersion?: string;
      sdkVersion?: string;
    };

export const ADMIN_OPERATION_IDS = [
  "brokerVersion",
  "listClusters",
  "listTenants",
  "listNamespaces",
  "listPersistentTopics",
  "listPersistentPartitionedTopics",
  "listNonPersistentTopics",
  "listNonPersistentPartitionedTopics",
  "topicStats",
  "topicInternalStats",
  "topicPartitionedInternalStats",
  "topicPartitions",
  "topicPartitionedStats",
  "latestSchema",
  "schemaVersion",
  "namespaceRetention",
  "namespaceMessageTtl",
  "namespaceBacklogQuotaMap",
  "brokerStatsTopics",
  "activeBrokers",
  "brokerRuntimeConfiguration",
  "namespaceInactiveTopicPolicies",
  "namespacePermissions",
  "topicInactiveTopicPoliciesApplied",
  "topicExamineMessage",
  "topicLedgerEntry",
  "topicLastMessageId",
  "topicMessageIdByTimestamp",
  "createNonPartitionedTopic",
  "createPartitionedTopic",
] as const;

export type AdminOperationId = (typeof ADMIN_OPERATION_IDS)[number];

/** Phase 0 V6c read classes; mirrors `AdminOperationId::load_class` in Rust
 *  and `src-tauri/tests/fixtures/broker/admin-operation-registry.json`. */
export type TopicLoadClass = "nonLoading" | "loading" | "write";

export const ADMIN_OPERATION_LOAD_CLASS: Readonly<Record<AdminOperationId, TopicLoadClass>> = {
  brokerVersion: "nonLoading",
  listClusters: "nonLoading",
  listTenants: "nonLoading",
  listNamespaces: "nonLoading",
  listPersistentTopics: "nonLoading",
  listPersistentPartitionedTopics: "nonLoading",
  listNonPersistentTopics: "nonLoading",
  listNonPersistentPartitionedTopics: "nonLoading",
  topicStats: "loading",
  topicInternalStats: "loading",
  topicPartitionedInternalStats: "loading",
  topicPartitions: "loading",
  topicPartitionedStats: "loading",
  latestSchema: "loading",
  schemaVersion: "loading",
  namespaceRetention: "nonLoading",
  namespaceMessageTtl: "nonLoading",
  namespaceBacklogQuotaMap: "nonLoading",
  brokerStatsTopics: "nonLoading",
  activeBrokers: "nonLoading",
  brokerRuntimeConfiguration: "nonLoading",
  namespaceInactiveTopicPolicies: "nonLoading",
  namespacePermissions: "nonLoading",
  topicInactiveTopicPoliciesApplied: "loading",
  topicExamineMessage: "loading",
  topicLedgerEntry: "loading",
  topicLastMessageId: "loading",
  topicMessageIdByTimestamp: "loading",
  createNonPartitionedTopic: "write",
  createPartitionedTopic: "write",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function rejectUnknownFields(value: Record<string, unknown>, allowed: readonly string[]): void {
  for (const key of Object.keys(value)) {
    if (!allowed.includes(key)) throw new Error(`observe value has an unknown field: ${key}`);
  }
}

function isFreshness(value: unknown): value is ObserveFreshness {
  return typeof value === "string" && (OBSERVE_FRESHNESS as readonly string[]).includes(value);
}

function requireReason(value: Record<string, unknown>, context: string): void {
  if (typeof value.reason !== "string" || value.reason.length === 0) {
    throw new Error(`${context} requires reason`);
  }
}

function validateCoverage(value: unknown): ObserveCoverage {
  if (!isRecord(value)) throw new Error("coverage must be an object");
  rejectUnknownFields(value, ["covered", "total", "failed"]);
  const covered = value.covered;
  const total = value.total;
  const failed = value.failed;
  if (!Number.isInteger(covered) || (covered as number) < 0) {
    throw new Error("coverage covered must be a non-negative integer");
  }
  if (!Number.isInteger(total) || (total as number) < 0) {
    throw new Error("coverage total must be a non-negative integer");
  }
  if ((covered as number) > (total as number)) {
    throw new Error("coverage covered cannot exceed total");
  }
  if (
    !Array.isArray(failed)
    || failed.some((target) => typeof target !== "string" || target.length === 0)
    || new Set(failed).size !== failed.length
  ) {
    throw new Error("coverage failed must be a unique array of non-empty target strings");
  }
  if ((failed as unknown[]).length !== (total as number) - (covered as number)) {
    throw new Error("coverage failed must contain one entry for each uncovered target");
  }
  return {
    covered: covered as number,
    total: total as number,
    failed: failed as string[],
  };
}

/**
 * Runtime validation for values crossing the TypeScript/Rust wire boundary.
 * Presence is checked with `hasOwn`, so a broker-confirmed `0` is not treated
 * as missing. This function returns the same object after validating it; it
 * does not invent defaults for omitted fields.
 */
export function parseObserveValue<T>(input: unknown): ObserveValue<T> {
  if (!isRecord(input)) throw new Error("observe value must be an object");
  if (typeof input.status !== "string" || !(OBSERVE_STATUSES as readonly string[]).includes(input.status)) {
    throw new Error("observe value has an unknown status");
  }

  if (input.status === "known") {
    if (!hasOwn(input, "value") || input.value === null || input.value === undefined) {
      throw new Error("known observation requires a non-null value");
    }
    if (!isFreshness(input.freshness)) throw new Error("known observation requires freshness");
    if (typeof input.observedAt !== "string" || input.observedAt.length === 0) {
      throw new Error("known observation requires observedAt");
    }
    rejectUnknownFields(
      input,
      input.freshness === "stale"
        ? ["status", "value", "freshness", "observedAt", "ageMs", "reason", "coverage"]
        : input.freshness === "skewed"
          ? ["status", "value", "freshness", "observedAt", "reason", "coverage"]
          : ["status", "value", "freshness", "observedAt", "coverage"],
    );
    if (input.freshness === "stale") {
      if (!Number.isInteger(input.ageMs) || (input.ageMs as number) < 0) {
        throw new Error("stale observation requires non-negative ageMs");
      }
      requireReason(input, "stale observation");
    } else if (input.freshness === "skewed") {
      if (hasOwn(input, "ageMs")) {
        throw new Error("ageMs cannot be computed for skewed observations");
      }
      requireReason(input, "skewed observation");
    } else if (hasOwn(input, "ageMs") || hasOwn(input, "reason")) {
      throw new Error("ageMs/reason are only valid for stale or skewed observations");
    }
    if (hasOwn(input, "coverage")) validateCoverage(input.coverage);
    if (hasOwn(input, "brokerVersion") || hasOwn(input, "sdkVersion")) {
      throw new Error("version evidence is only valid for unsupported observations");
    }
    return input as unknown as ObserveValue<T>;
  }

  rejectUnknownFields(
    input,
    input.status === "unsupported"
      ? ["status", "reason", "brokerVersion", "sdkVersion"]
      : ["status", "reason"],
  );
  requireReason(input, `${input.status} observation`);
  for (const field of ["value", "freshness", "observedAt", "ageMs", "coverage"]) {
    if (hasOwn(input, field)) {
      throw new Error(`${input.status} observation cannot carry ${field}`);
    }
  }
  if (input.status !== "unsupported" && (hasOwn(input, "brokerVersion") || hasOwn(input, "sdkVersion"))) {
    throw new Error("version evidence is only valid for unsupported observations");
  }
  if (input.status === "unsupported") {
    for (const field of ["brokerVersion", "sdkVersion"]) {
      if (hasOwn(input, field) && (typeof input[field] !== "string" || input[field].length === 0)) {
        throw new Error(`${field} must be a non-empty string when provided`);
      }
    }
  }
  return input as unknown as ObserveValue<T>;
}

export function encodeObserveValue<T>(value: ObserveValue<T>): string {
  parseObserveValue<T>(value);
  return JSON.stringify(value);
}
