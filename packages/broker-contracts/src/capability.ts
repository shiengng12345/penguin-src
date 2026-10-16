// packages/broker-contracts/src/capability.ts
import type { BrokerSource } from "./envelope.js";
import type { ObserveValue } from "./observe.js";
import type { BrokerRuntimeSettings } from "./console.js";

export interface EndpointProbe {
  path: string;
  method: string;
  status: number | null;
  ok: boolean;
  latencyMs: number | null;
  reason: string | null;
}

export type DiscoveryStatus =
  | "unknown"
  | "healthy"
  | "admin_only"
  | "binary_only"
  | "both_failed";

/** Most flags here are measured per-connection, never configured, and each
 *  traces to a validation ID in the spec. Five are the exception —
 *  `canPeek`, `peekRequiresSubscription`, `peekOnPartitionedAllowed`,
 *  `webSocketEnabled`, and `batchFrameSeen` — the Rust side
 *  (`src-tauri/src/broker/capability.rs`) currently sends these as
 *  constants derived from a one-time measurement against local Pulsar
 *  4.2.4, not a live probe of each connection; they're marked below. That's
 *  fine today (nothing renders them yet), but Phase B must start probing
 *  them per-connection before any caller may treat them as measured facts.
 *  Separately, D0 does not measure Producer permission at all: callers must
 *  check `canProduceProbed` and must not infer permission from
 *  `binaryProtocolReachable`. */
export interface CapabilitySnapshot {
  probedAt: number;
  brokerVersion: string | null;
  clusters: string[];
  endpoints: Record<string, EndpointProbe>;
  canPeek: boolean;                  // V-B1 — constant today (measured once against 4.2.4), not yet probed per connection
  peekRequiresSubscription: boolean; // V-B3 — constant today (measured once against 4.2.4), not yet probed per connection
  peekOnPartitionedAllowed: boolean; // V-B4 — false on 4.2.4; constant today, not yet probed per connection
  batchFrameSeen: boolean;           // V-B5 — constant today (not yet observed by Phase B), not yet probed per connection
  binaryProtocolReachable: boolean;  // V-C3 — probed per connection
  webSocketEnabled: boolean;         // V-C1 — informational only, not a code path; constant today, not yet probed per connection
  canProduce: boolean;               // V-E5 — authorization result; false in D0 because no Producer probe is allowed
  /** True only after an explicit Producer-permission measurement. D0 performs
   *  a handshake only, so this remains false even when
   *  `binaryProtocolReachable` is true. */
  canProduceProbed: boolean;
  canWrite: boolean;                 // V-E8 — false in D0 because no write authorization probe is allowed
  /** D0 always leaves this false: a read-only Admin result, including 401/403,
   *  cannot establish a separate Producer/topic-write ACL result. A future
   *  explicit, approved write-permission measurement may set it true. A UI
   *  reading `canWriteProbed: false` must render "not measured", never
   *  "cannot write". */
  canWriteProbed: boolean;
  /** Whether both required transports were measured successfully, or which
   * side failed. `both_failed` is diagnostic evidence, never a healthy empty
   * capability result. */
  discoveryStatus: DiscoveryStatus;
  hasMetrics: boolean;
  warnings: string[];
  /** Spec §6.1: the seven runtime keys, read with the probe and on reconnect.
   *  Absent on snapshots persisted before Phase 1. 401/403 are expected on
   *  secured clusters; dependent values are then assumed or unknown. */
  brokerSettings?: ObserveValue<BrokerRuntimeSettings>;
  source: BrokerSource;
  /**
   * Phase B records operation-level Observe probes here when available. The
   * capability matrix UI and interaction remain Phase D; an absent field is
   * not evidence that every operation is supported.
   */
  observeOperations?: ObserveCapabilityProbe[];
}

export interface ObserveCapabilityProbe {
  operationId: string;
  supported: boolean;
  brokerVersion?: string;
  sdkVersion?: string;
  reason?: string;
}
