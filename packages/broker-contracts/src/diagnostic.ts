import type { BrokerSource, ResultEnvelope } from "./envelope.js";
import type { ObserveCoverage, ObserveFreshness, ObserveStatus } from "./observe.js";
import type { TopicDetail } from "./topic-detail.js";
import type { TopicSummary } from "./topic.js";

/**
 * Phase B diagnostic contract. It is intentionally a summary, not a copy of
 * TopicDetail: raw schema/policy payloads, publisher metadata, URLs, headers,
 * and credentials never cross this boundary. Phase D may add an export UI,
 * but it must consume this redacted shape rather than serializing a response.
 */
export interface TopicDiagnosticObserveStatus {
  status: ObserveStatus;
  freshness?: ObserveFreshness;
  observedAt?: string;
  coverage?: ObserveCoverage;
  /** Already-redacted broker reason; never a raw response body. */
  reason?: string;
}

export interface TopicDiagnosticSnapshot {
  schemaVersion: "phase-b-topic-v1";
  connectionId: string;
  topic: Pick<TopicSummary, "tenant" | "namespace" | "shortName" | "persistent">;
  source: BrokerSource;
  state: "ready" | "stale" | "partial" | "error";
  observedAt: string;
  freshnessMs: number;
  warnings: string[];
  observe: Record<string, TopicDiagnosticObserveStatus>;
}

/** The input is deliberately narrowed to the selected identity and envelope
 * metadata. `detail` is accepted only to summarize Observe statuses; its raw
 * values are never returned. */
export interface TopicDiagnosticInput {
  connectionId: string;
  topic: Pick<TopicSummary, "tenant" | "namespace" | "shortName" | "persistent">;
  envelope: Pick<ResultEnvelope<TopicDetail>, "source" | "observedAt" | "freshnessMs" | "warnings">;
  detail: TopicDetail | null;
  state: TopicDiagnosticSnapshot["state"];
}
