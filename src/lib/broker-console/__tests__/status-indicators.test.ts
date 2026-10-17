import { describe, expect, it } from "vitest";
import { CAPABILITIES, CONNECTION, NOW, READ_ONLY_CONNECTION } from "@/test/console-fixtures";
import { CAPABILITY_EVIDENCE_TTL_MS } from "@/lib/broker-phase-d";
import { deriveIndicators, EVIDENCE_TTL_MS } from "../status-indicators";

describe("status indicators (spec §3.1): three states that never collapse", () => {
  it("reports Admin and Binary from their own probes", () => {
    const indicators = deriveIndicators(CONNECTION, NOW);
    expect(indicators.admin).toMatchObject({ state: "ok", latencyMs: 4, stale: false });
    expect(indicators.binary).toMatchObject({ state: "ok", latencyMs: 12 });
    const binaryDown = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: "connection refused" } } } };
    const split = deriveIndicators(binaryDown, NOW);
    expect(split.admin.state).toBe("ok");
    expect(split.binary).toMatchObject({ state: "failed", reason: "The request failed.", evidence: "connection refused" });
  });

  it("reports Admin failed while Binary stays ok", () => {
    const adminDown = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, list_clusters: { ...CAPABILITIES.endpoints.list_clusters, ok: false, reason: null } } } };
    const split = deriveIndicators(adminDown, NOW);
    expect(split.admin).toMatchObject({ state: "failed", reason: "The request failed." });
    expect(split.admin.evidence).toBeUndefined();
    expect(split.binary.state).toBe("ok");
  });

  it("never grants Produce from writable configuration alone", () => {
    expect(deriveIndicators(CONNECTION, NOW).produce).toEqual({
      state: "unknown", reason: "Produce permission is not measured.",
      evidence: "Writable configuration alone never grants Produce.",
    });
    expect(deriveIndicators(READ_ONLY_CONNECTION, NOW).produce).toEqual({ state: "locked", reason: "This connection is read-only." });
    expect(deriveIndicators({ ...CONNECTION, produceNamespaceAllowlist: [], produceTopicAllowlist: [] }, NOW).produce.reason).toBe("No Produce scope is configured for this connection.");
    expect(deriveIndicators({ ...CONNECTION, authType: "jwt", produceSecretHandleId: null }, NOW).produce.reason).toBe("A separate Produce credential is required.");
    const probed = { ...CONNECTION, capabilities: { ...CAPABILITIES, canProduceProbed: true, canProduce: true } };
    expect(deriveIndicators(probed, NOW).produce.state).toBe("allowed");
    const denied = { ...CONNECTION, capabilities: { ...CAPABILITIES, canProduceProbed: true, canProduce: false } };
    expect(deriveIndicators(denied, NOW).produce).toMatchObject({ state: "locked", reason: "The broker denied Produce." });
  });

  it("keeps the Produce-unknown reason to one short sentence", () => {
    const { reason } = deriveIndicators(CONNECTION, NOW).produce;
    expect(reason.split(/[.!?]\s/).length).toBe(1);
    expect(reason.length).toBeLessThanOrEqual(60);
  });

  it("marks old evidence stale and missing evidence unknown", () => {
    expect(deriveIndicators(CONNECTION, NOW + 16 * 60_000).admin.stale).toBe(true);
    expect(deriveIndicators(CONNECTION, NOW + 14 * 60_000).admin.stale).toBe(false);
    const never = deriveIndicators({ ...CONNECTION, lastStatus: "unknown", lastCheckedAt: null }, NOW);
    expect(never.admin.state).toBe("unknown");
    expect(never.binary.state).toBe("unknown");
    expect(deriveIndicators(null, NOW).admin.reason).toBe("No active connection.");
  });

  it("reports Admin ok only when both of its probes are present and ok", () => {
    const { list_clusters: _omitted, ...rest } = CAPABILITIES.endpoints;
    const partial = deriveIndicators({ ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: rest as typeof CAPABILITIES.endpoints } }, NOW);
    expect(partial.admin).toMatchObject({ state: "unknown", reason: "Only some endpoints were measured." });
    expect(partial.binary.state).toBe("ok");
  });

  it("never reports a stale Produce probe as current", () => {
    const allowed = { ...CONNECTION, capabilities: { ...CAPABILITIES, canProduceProbed: true, canProduce: true } };
    expect(deriveIndicators(allowed, NOW).produce).toMatchObject({ state: "allowed" });
    expect(deriveIndicators(allowed, NOW + 16 * 60_000).produce).toMatchObject({ state: "unknown", stale: true, reason: "Produce evidence is stale." });
    const denied = { ...CONNECTION, capabilities: { ...CAPABILITIES, canProduceProbed: true, canProduce: false } };
    expect(deriveIndicators(denied, NOW + 16 * 60_000).produce).toMatchObject({ state: "unknown", stale: true });
  });

  it("never reports Produce from a leftover probe when the connection is unmeasured", () => {
    const probed = { ...CAPABILITIES, canProduceProbed: true, canProduce: true };
    for (const unmeasured of [{ lastStatus: "unknown" as const }, { lastCheckedAt: null }]) {
      const result = deriveIndicators({ ...CONNECTION, capabilities: probed, ...unmeasured }, NOW);
      expect(result.admin.state).toBe("unknown");
      expect(result.produce).toMatchObject({ state: "unknown", reason: "Produce permission is not measured." });
    }
  });

  it("keeps the local evidence TTL equal to the old workspace's until the 1f cutover", () => {
    expect(EVIDENCE_TTL_MS).toBe(CAPABILITY_EVIDENCE_TTL_MS);
  });

  it.each([
    ["unreachable", "The broker could not be reached."],
    ["unauthorized", "The broker rejected the credentials."],
    ["forbidden", "The broker denied access."],
    ["tls_error", "The TLS handshake failed."],
  ] as const)("a failed latest check (%s) fails Admin and un-measures Binary and Produce", (lastStatus, reason) => {
    const probed = { ...CAPABILITIES, canProduceProbed: true, canProduce: true };
    const result = deriveIndicators({ ...CONNECTION, lastStatus, capabilities: probed }, NOW);
    expect(result.admin).toMatchObject({ state: "failed", reason, latencyMs: null });
    expect(result.binary).toMatchObject({ state: "unknown", reason: "The latest check failed." });
    expect(result.produce).toMatchObject({ state: "unknown", reason: "The latest check failed." });
  });

  it("keeps ok and unknown last statuses on the probe-derived path", () => {
    expect(deriveIndicators(CONNECTION, NOW).admin.state).toBe("ok");
    expect(deriveIndicators({ ...CONNECTION, lastStatus: "unknown" }, NOW).admin.state).toBe("unknown");
  });

  it("a stale failed probe stays failed and is marked stale", () => {
    const down = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: null } } } };
    expect(deriveIndicators(down, NOW + 16 * 60_000).binary).toMatchObject({ state: "failed", stale: true });
  });
});
