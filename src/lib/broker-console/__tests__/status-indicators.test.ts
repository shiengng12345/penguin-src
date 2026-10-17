import { describe, expect, it } from "vitest";
import { CAPABILITIES, CONNECTION, NOW, READ_ONLY_CONNECTION } from "@/test/console-fixtures";
import { deriveIndicators } from "../status-indicators";

describe("status indicators (spec §3.1): three states that never collapse", () => {
  it("reports Admin and Binary from their own probes", () => {
    const indicators = deriveIndicators(CONNECTION, NOW);
    expect(indicators.admin).toMatchObject({ state: "ok", latencyMs: 4, stale: false });
    expect(indicators.binary).toMatchObject({ state: "ok", latencyMs: 12 });
    const binaryDown = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: "connection refused" } } } };
    const split = deriveIndicators(binaryDown, NOW);
    expect(split.admin.state).toBe("ok");
    expect(split.binary).toMatchObject({ state: "failed", reason: "connection refused" });
  });

  it("reports Admin failed while Binary stays ok", () => {
    const adminDown = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, list_clusters: { ...CAPABILITIES.endpoints.list_clusters, ok: false, reason: null } } } };
    const split = deriveIndicators(adminDown, NOW);
    expect(split.admin).toMatchObject({ state: "failed", reason: "The request failed." });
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
});
