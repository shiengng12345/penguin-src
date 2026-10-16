import { describe, expect, it } from "vitest";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { brokerEnvironmentFingerprint } from "../broker-environment";

const connection: BrokerConnection = {
  id: "conn-1",
  kind: "pulsar",
  environmentKind: "qat",
  environmentFingerprint: "rust-fingerprint",
  configVersion: 1,
  name: "QAT",
  color: "blue",
  adminUrl: "https://admin-a.example.test",
  brokerUrl: "pulsar+ssl://broker-a.example.test:6651",
  authType: "jwt",
  secretHandleId: "keychain-a",
  defaultTenant: "public",
  defaultNamespace: "default",
  readOnly: true,
  tlsVerify: true,
  tlsCaPath: "/tmp/ca-a.pem",
  timeoutMs: 10_000,
  lastStatus: "unknown",
  lastCheckedAt: null,
  brokerVersion: null,
  capabilities: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("brokerEnvironmentFingerprint", () => {
  it("returns the Rust-computed fingerprint without deriving a renderer-side fallback", () => {
    const a = brokerEnvironmentFingerprint(connection);
    expect(a).toBe("rust-fingerprint");
    expect(brokerEnvironmentFingerprint({ environmentFingerprint: "new-rust-fingerprint" })).toBe(
      "new-rust-fingerprint",
    );
  });
});
