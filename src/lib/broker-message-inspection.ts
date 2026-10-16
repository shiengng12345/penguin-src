import type { BrokerSource, ResultEnvelope } from "@penguin/broker-contracts";
import type { BrokerTopicRef } from "./broker-workspace";

/** Future contract only. No implementation, capability claim or IPC is shipped. */
export interface BrokerMessageBrowseRequest {
  target: BrokerTopicRef;
  limit: number;
  cursor: string | null;
  signal?: AbortSignal;
  /** Checked before starting and after completion, including logical cancellation. */
  eligible(): boolean;
}
export interface BrokerMessageBrowsePage {
  target: BrokerTopicRef;
  items: readonly {messageId: string; payload: Uint8Array; properties: Readonly<Record<string,string>>}[];
  nextCursor: string | null;
  provenance: {source: BrokerSource; observedAt: string; coverage: "boundedPage"};
  sideEffects: "none";
}
export interface BrokerReadOnlyMessageBrowseProvider {
  readonly sideEffects: "none";
  /** A provider must declare whether AbortSignal reaches transport or only invalidates delivery. */
  readonly abortEligibility: "transportAbort" | "logicalCancellation";
  browse(request: BrokerMessageBrowseRequest): Promise<ResultEnvelope<BrokerMessageBrowsePage>>;
}
