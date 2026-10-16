const EVIDENCE_LAYERS = [
  "fixture",
  "chromium-stub",
  "native-macos",
  "windows",
  "external-pulsar",
];

export const PHASE_E_EVIDENCE_LAYERS = Object.freeze([...EVIDENCE_LAYERS]);

export const PHASE_E_BUDGETS = Object.freeze({
  coldStartMsP95: Object.freeze({
    value: 2_000,
    threshold: 2_000,
    metric: "p95",
    direction: "lte",
    unit: "ms",
    requiredEnvironment: "native-macos",
  }),
  cachedPageSwitchMsP95: Object.freeze({
    value: 150,
    threshold: 150,
    metric: "p95",
    direction: "lte",
    unit: "ms",
    requiredEnvironment: "native-macos",
  }),
  cachedTopicSearchMsP95: Object.freeze({
    value: 100,
    threshold: 100,
    metric: "p95",
    direction: "lte",
    unit: "ms",
    requiredEnvironment: "native-macos",
  }),
  mainThreadLongTaskMs: Object.freeze({
    value: 50,
    threshold: 50,
    metric: "max",
    direction: "lte",
    unit: "ms",
    requiredEnvironment: "native-macos",
  }),
  idleMemoryMiB: Object.freeze({
    value: 250,
    threshold: 250,
    metric: "p95",
    direction: "lte",
    unit: "MiB",
    requiredEnvironment: "native-macos",
  }),
  activeMemoryMiB: Object.freeze({
    value: 450,
    threshold: 450,
    metric: "p95",
    direction: "lte",
    unit: "MiB",
    requiredEnvironment: "native-macos",
  }),
  idleCpuPercent: Object.freeze({
    value: 1,
    threshold: 1,
    metric: "p95",
    direction: "lte",
    unit: "single-core-percent",
    requiredEnvironment: "native-macos",
  }),
  longRunHours: Object.freeze({
    value: 8,
    threshold: 8,
    metric: "durationHours",
    direction: "gte",
    unit: "hours",
    requiredEnvironment: "native-macos",
  }),
});

const STAGES = new Set(["E0", "E1", "E2", "E3"]);
const CLAIM_CLASSES = new Set([
  "contract",
  "trend",
  "reference-performance",
  "fault",
  "security",
  "release",
]);
const STATUSES = new Set(["pass", "fail", "blocked", "deferred", "not-run"]);

function rounded(value) {
  return Number(value.toFixed(12));
}

function finiteSamples(samples) {
  if (!Array.isArray(samples) || samples.length === 0) {
    throw new TypeError("samples must contain at least one finite sample");
  }
  if (!samples.every((sample) => typeof sample === "number" && Number.isFinite(sample))) {
    throw new TypeError("samples must contain only finite numbers");
  }
  return samples;
}

export function percentile(samples, rank) {
  finiteSamples(samples);
  if (typeof rank !== "number" || !Number.isFinite(rank) || rank < 0 || rank > 1) {
    throw new RangeError("percentile must be between 0 and 1");
  }
  const sorted = [...samples].sort((left, right) => left - right);
  const index = (sorted.length - 1) * rank;
  const lower = Math.floor(index);
  const upper = Math.ceil(index);
  if (lower === upper) return rounded(sorted[lower]);
  const weight = index - lower;
  return rounded(sorted[lower] + (sorted[upper] - sorted[lower]) * weight);
}

export function summarizeSamples(samples) {
  finiteSamples(samples);
  const values = [...samples].sort((left, right) => left - right);
  const mean = values.reduce((total, value) => total + value, 0) / values.length;
  return {
    count: values.length,
    min: rounded(values[0]),
    max: rounded(values.at(-1)),
    mean: rounded(mean),
    p50: percentile(values, 0.5),
    p95: percentile(values, 0.95),
    p99: percentile(values, 0.99),
  };
}

export function validateEvidenceRecord(record) {
  if (!record || typeof record !== "object" || Array.isArray(record)) {
    throw new TypeError("evidence record must be an object");
  }
  if (record.schemaVersion !== "phase-e-v1") {
    throw new TypeError("evidence record schemaVersion must be phase-e-v1");
  }
  if (record.phase !== "E") throw new TypeError("evidence record phase must be E");
  if (!STAGES.has(record.stage)) throw new TypeError("evidence record stage is invalid");
  if (!EVIDENCE_LAYERS.includes(record.environment)) {
    throw new TypeError("evidence record environment is invalid");
  }
  if (!CLAIM_CLASSES.has(record.claimClass)) {
    throw new TypeError("evidence record claimClass is invalid");
  }
  if (!STATUSES.has(record.status)) throw new TypeError("evidence record status is invalid");
  if (typeof record.command !== "string" || record.command.trim() === "") {
    throw new TypeError("evidence record command is required");
  }
  if (!record.result || typeof record.result !== "object" || Array.isArray(record.result)) {
    throw new TypeError("evidence record result must be an object");
  }
  if (
    !Array.isArray(record.limitations) ||
    record.limitations.length === 0 ||
    !record.limitations.every((limitation) => typeof limitation === "string" && limitation.trim())
  ) {
    throw new TypeError("evidence record limitations must be a non-empty string array");
  }
  return record;
}

function validateBudget(budget) {
  if (!budget || typeof budget !== "object") throw new TypeError("budget is required");
  if (typeof budget.metric !== "string" || budget.metric.trim() === "") {
    throw new TypeError("budget metric is required");
  }
  if (!Number.isFinite(budget.threshold)) throw new TypeError("budget threshold must be finite");
  if (budget.direction !== "lte" && budget.direction !== "gte") {
    throw new TypeError("budget direction must be lte or gte");
  }
  if (!EVIDENCE_LAYERS.includes(budget.requiredEnvironment)) {
    throw new TypeError("budget requiredEnvironment is invalid");
  }
}

export function evaluateBudget(record, budget) {
  validateEvidenceRecord(record);
  validateBudget(budget);
  if (record.environment !== budget.requiredEnvironment) {
    return {
      status: "blocked",
      reason: `environment ${record.environment} cannot prove required ${budget.requiredEnvironment} budget`,
    };
  }
  const summary = record.result.summary ?? record.result.benchmark?.summary;
  const value = summary?.[budget.metric];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return { status: "blocked", reason: `result summary is missing finite ${budget.metric}` };
  }
  const passed = budget.direction === "lte" ? value <= budget.threshold : value >= budget.threshold;
  return passed
    ? { status: "pass", value }
    : { status: "fail", value, threshold: budget.threshold };
}

export function assertNoEvidencePromotion(records) {
  if (!Array.isArray(records)) throw new TypeError("records must be an array");
  for (const record of records) {
    validateEvidenceRecord(record);
    const result = record.result;
    const hasNestedKey = (value, key) => {
      if (!value || typeof value !== "object") return false;
      if (Array.isArray(value)) return value.some((item) => hasNestedKey(item, key));
      if (Object.prototype.hasOwnProperty.call(value, key)) return true;
      return Object.values(value).some((child) => hasNestedKey(child, key));
    };
    const hasReferenceMarker =
      result.referencePerformance === true ||
      hasNestedKey(result, "referencePerformance") ||
      hasNestedKey(result, "nativeReference") ||
      hasNestedKey(result, "referenceBudget");
    const hasPerformanceSummary = hasNestedKey(result, "summary") || hasNestedKey(result, "budgets");
    if (
      (record.environment === "fixture" || record.environment === "chromium-stub") &&
      (record.claimClass === "reference-performance" ||
        hasReferenceMarker ||
        (hasPerformanceSummary && record.claimClass !== "trend"))
    ) {
      throw new Error(`cannot promote ${record.environment} evidence to reference performance`);
    }
  }
  return true;
}
