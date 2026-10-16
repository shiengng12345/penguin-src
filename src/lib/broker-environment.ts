import type { BrokerConnection } from "@penguin/broker-contracts";

/**
 * Compatibility accessor for callers that still ask for a fingerprint. The
 * value is authoritative only when it came from Rust/SQLite; the renderer no
 * longer derives a second fingerprint algorithm from editable URL fields.
 */
export function brokerEnvironmentFingerprint(
  connection: Pick<BrokerConnection, "environmentFingerprint">,
): string {
  return connection.environmentFingerprint;
}
