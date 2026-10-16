import { act, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { BrokerStatus } from "../workspace/BrokerStatus";
import { BrokerConnectionEvidence, EvidenceTime, endpointEvidence } from "../workspace/BrokerConnectionEvidence";
import { BrokerDeveloperTab } from "../BrokerDeveloperTab";
import { ConnectionTable } from "../ConnectionTable";
function nativeProbe(at: number): BrokerConnection {
  const ok = { method: "GET", path: "/admin/v2/brokers/version", ok: true, status: 200, latencyMs: 1, reason: null };
  return { id: "native-fixture", kind: "pulsar", name: "Native shaped", environmentKind: "fixture", environmentFingerprint: "f", configVersion: 1, color: "blue", adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650", authType: "oauth2", secretHandleId: null, defaultTenant: "public", defaultNamespace: "default", readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000, lastStatus: "unreachable", lastCheckedAt: at, brokerVersion: "4.2.4", createdAt: at, updatedAt: at,
    capabilities: { probedAt: at, brokerVersion: "4.2.4", clusters: [], endpoints: { broker_version: ok, list_clusters: { ...ok, path: "/admin/v2/clusters" }, binary_protocol: { ...ok, ok: false, status: null, reason: "NotSupported", method: "CONNECT", path: "pulsar-binary" } }, discoveryStatus: "admin_only", canPeek: false, peekRequiresSubscription: false, peekOnPartitionedAllowed: false, batchFrameSeen: false, binaryProtocolReachable: false, webSocketEnabled: false, canProduce: false, canProduceProbed: false, canWrite: false, canWriteProbed: false, hasMetrics: false, warnings: [], source: "pulsar-admin-rest" } };
}
afterEach(() => vi.useRealTimers());
it("ages a toolbar probe locally into stale without keeping the green current-evidence marker", () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  render(<BrokerStatus connection={nativeProbe(1_000_000)}/>);
  expect(screen.getByRole("status")).toHaveAttribute("data-evidence", "ok");
  act(() => vi.advanceTimersByTime(16 * 60_000));
  expect(screen.getByRole("status")).toHaveTextContent("Needs refresh");
  expect(screen.getByRole("status")).toHaveAttribute("data-evidence", "stale");
});
it("uses current endpoint evidence consistently across health, toolbar, list and matrix despite aggregate failure", () => {
  const connection = nativeProbe(Date.now());
  render(<><BrokerConnectionEvidence connection={connection}/><BrokerStatus connection={connection}/><ConnectionTable connections={[connection]} activeId={connection.id} state="ready" onTest={vi.fn()} onEdit={vi.fn()} onDelete={vi.fn()} onSetActive={vi.fn()}/><BrokerDeveloperTab connection={connection}/></>);
  expect(screen.getByRole("status")).toHaveTextContent("Admin · Reachable");
  expect(screen.getByRole("status")).not.toHaveTextContent(/unreachable|Stale/i);
  const option = screen.getByRole("option");
  expect(option).toHaveTextContent("Admin check: Reachable · Fresh");
  expect(screen.getByText("Binary").parentElement).toHaveTextContent("Unsupported · Measured");
  expect(screen.getByText("Aggregate last test").parentElement).toHaveTextContent("unreachable");
  expect(option).not.toHaveTextContent("Stale");
  const matrix = screen.getByRole("table", { name: "Capability matrix" });
  expect(within(matrix).getByText("Binary protocol reachable").closest("tr")).toHaveTextContent("Unsupported");
  expect(matrix).not.toHaveTextContent("stale");
  expect(screen.queryByText(/last known snapshot and is stale/)).not.toBeInTheDocument();
});
it("does not infer successful Admin evidence from a successful aggregate when required endpoints are absent", () => {
  const connection = nativeProbe(Date.now()); connection.lastStatus = "ok"; connection.capabilities!.endpoints = {};
  render(<BrokerConnectionEvidence connection={connection}/>);
  expect(screen.getByText("Admin").parentElement).toHaveTextContent("Not measured");
});
it("keeps successful Binary evidence current when a required Admin endpoint denies the same probe", () => {
  const connection = nativeProbe(Date.now()); connection.lastStatus = "forbidden";
  connection.capabilities!.endpoints.broker_version = { ...connection.capabilities!.endpoints.broker_version, ok: false, status: null, reason: "Forbidden" };
  connection.capabilities!.endpoints.binary_protocol = { ...connection.capabilities!.endpoints.binary_protocol, ok: true, reason: null };
  render(<BrokerConnectionEvidence connection={connection}/>);
  expect(screen.getByText("Admin").parentElement).toHaveTextContent("Permission denied · Measured");
  expect(screen.getByText("Binary").parentElement).toHaveTextContent("Reachable · Measured");
  expect(screen.getByRole("region")).not.toHaveTextContent("Stale");
});
it("distinguishes a genuinely retained old snapshot from a newly measured failure before TTL expiry", () => {
  const connection = nativeProbe(Date.now() - 1000); connection.lastCheckedAt! += 500;
  render(<BrokerDeveloperTab connection={connection}/>);
  expect(screen.getByRole("status")).toHaveTextContent(/last known snapshot and is stale/);
  expect(screen.getByText("Admin reads").parentElement).toHaveTextContent("ReachableNeeds refresh");
  expect(screen.getByRole("region", { name: "Endpoint checks" })).toHaveTextContent("Needs refresh");
  expect(screen.getByRole("row",{name:/Binary protocol handshake/})).toHaveTextContent("Unsupported");
  expect(screen.getByRole("table", { name: "Capability matrix" })).toHaveTextContent("stale");
});
it.each([[-20 * 60_000, "Stale"], [60_000, "Skew"]] as const)("applies snapshot TTL/skew independently of a fresh partial result (%s)", (offset, expected) => {
  render(<BrokerDeveloperTab connection={nativeProbe(Date.now() + offset)}/>);
  expect(screen.queryByText(/last known snapshot and is stale/)).not.toBeInTheDocument();
  expect(screen.getByText("Admin reads").parentElement).toHaveTextContent(expected === "Stale" ? "Needs refresh" : expected);
  expect(screen.getByRole("region", { name: "Endpoint checks" })).toHaveTextContent(expected === "Stale" ? "Needs refresh" : expected);
  expect(screen.getByRole("row",{name:/Binary protocol handshake/})).toHaveTextContent("Unsupported");
  expect(screen.getByRole("table", { name: "Capability matrix" })).toHaveTextContent(new RegExp(expected, "i"));
});
it.each([
  ["NotSupported", "Unsupported"], ["NotSupportedHere", "Unsupported"], ["not supported", "Unsupported"],
  ["NotMeasured permission denied", "Not measured"], ["NotRequested", "Not measured"], ["Auth", "Permission denied"], ["Authorization", "Permission denied"], ["AuthenticationFailed", "Permission denied"], ["Forbidden", "Permission denied"],
  ["SourceUnavailable", "Unavailable"], ["RateLimited", "Unavailable"], ["Timeout", "Unavailable"], ["Connect", "Unavailable"],
  ["NotFound", "Error"], ["Conflict", "Error"], ["SchemaIncompatible", "Error"], ["MalformedResponse", "Error"], ["TLS", "Error"],
])("maps actual native endpoint reason %s without needing HTTP status", (reason, expected) => {
  expect(endpointEvidence({ ok: false, status: null, method: "GET", path: "/admin/v2/brokers/version", latencyMs: 1, reason })).toBe(expected);
});
it("shows readable large intervals while preserving exact timestamp", () => {
  render(<EvidenceTime at={1} now={Date.UTC(2026, 9, 14)}/>);
  expect(screen.getByText(/56y ago/)).toHaveAttribute("dateTime", "1970-01-01T00:00:00.001Z");
});
it.each([401, 405])("keeps explicit not-measured reason ahead of HTTP status %s", (status) => {
  expect(endpointEvidence({ ok: false, status, method: "GET", path: "/admin/v2/brokers/version", latencyMs: null, reason: "NotMeasured" })).toBe("Not measured");
});

it("classifies a newly arrived probe against render time while retaining genuinely future skew", () => {
  vi.useFakeTimers(); vi.setSystemTime(1_000_000);
  const {rerender}=render(<BrokerStatus connection={nativeProbe(1_000_000)}/>);
  vi.setSystemTime(1_010_000);
  rerender(<BrokerStatus connection={nativeProbe(1_010_000)}/>);
  expect(screen.getByRole("status")).toHaveAttribute("data-evidence","ok");
  rerender(<BrokerStatus connection={nativeProbe(1_020_000)}/>);
  expect(screen.getByRole("status")).toHaveAttribute("data-evidence","skew");
});
