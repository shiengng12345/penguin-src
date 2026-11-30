// packages/broker-contracts/src/connection.ts
import type { CapabilitySnapshot } from "./capability.js";

/** Only "pulsar" exists today. The union is here so adding a second kind
 *  does not require reshaping the table or the UI. */
export type BrokerKind = "pulsar";

/** Descriptive environment metadata; it is not proof that a real broker was reached. */
export type BrokerEnvironmentKind =
  | "local"
  | "fixture"
  | "development"
  | "qat"
  | "uat"
  | "staging"
  | "production"
  | "external"
  | "unknown";

export type ConnectionStatus =
  | "unknown" | "ok" | "unreachable" | "unauthorized" | "forbidden" | "tls_error";

export interface BrokerConnection {
  id: string;
  kind: BrokerKind;
  /** Persisted across the Rust/SQLite boundary; unknown is fail-closed. */
  environmentKind: BrokerEnvironmentKind;
  /** Rust-computed stable identity for the target/security configuration. */
  environmentFingerprint: string;
  /** Monotonic configuration revision; probe timestamps are not revisions. */
  configVersion: number;
  name: string;
  color: string;
  adminUrl: string;
  brokerUrl: string;
  authType: "none" | "jwt" | "oauth2" | "tls";
  /** Keychain-adapter reference (an opaque handle id), not the credential
   *  itself. Desktop production uses the platform secure credential store;
   *  the token never lives in this field or crosses back over IPC. */
  secretHandleId: string | null;
  /** Separate keychain handle used only for Produce. It never falls back to
   * secretHandleId, even when both credentials happen to be JWTs. */
  produceSecretHandleId?: string | null;
  /** Explicit Rust-enforced write scope. Empty arrays mean no write access. */
  produceNamespaceAllowlist?: string[];
  produceTopicAllowlist?: string[];
  defaultTenant: string;
  defaultNamespace: string;
  readOnly: boolean;
  tlsVerify: boolean;
  /** Optional PEM CA file used by both Admin HTTPS and pulsar+ssl binary TLS. */
  tlsCaPath: string | null;
  timeoutMs: number;
  lastStatus: ConnectionStatus;
  lastCheckedAt: number | null;
  brokerVersion: string | null;
  capabilities: CapabilitySnapshot | null;
  createdAt: number;
  updatedAt: number;
}

/** What the form collects. Excludes everything the backend owns. */
export type BrokerConnectionDraft = Omit<
  BrokerConnection,
  "id" | "environmentFingerprint" | "configVersion" | "lastStatus" | "lastCheckedAt" | "brokerVersion" | "capabilities" | "createdAt" | "updatedAt"
> & {
  secret?: string;
  produceSecret?: string;
  /** Read only when the connection is made (the Broker pages set it): any topic in it may be
   *  sent to while it holds a send token, and it is read-only without one. Ignored on every
   *  later save, so an existing connection keeps its allowlist. */
  sendAnyTopic?: boolean;
};
