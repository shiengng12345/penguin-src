import { render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionTable } from "../ConnectionTable";
import type { BrokerConnection } from "@penguin/broker-contracts";
import type { CapabilitySnapshot } from "@penguin/broker-contracts";

const base: BrokerConnection = {
  id: "c1", kind: "pulsar", environmentKind: "local", environmentFingerprint: "local-fingerprint", configVersion: 1, name: "Local", color: "green",
  adminUrl: "http://localhost:8080", brokerUrl: "pulsar://localhost:6650",
  authType: "none", secretHandleId: null,
  defaultTenant: "public", defaultNamespace: "default",
  readOnly: true, tlsVerify: true, tlsCaPath: null, timeoutMs: 10000,
  lastStatus: "ok", lastCheckedAt: 1, brokerVersion: "4.2.4",
  capabilities: null, createdAt: 1, updatedAt: 1,
};

const handlers = { onTest: vi.fn(), onEdit: vi.fn(), onDelete: vi.fn(), onSetActive: vi.fn() };

const binaryMeasured: CapabilitySnapshot = {
  probedAt: 1,
  brokerVersion: "4.2.4",
  clusters: ["standalone"],
  endpoints: {
    binary_protocol: {
      path: "pulsar://localhost:6650",
      method: "CONNECT",
      status: null,
      ok: true,
      latencyMs: 2,
      reason: null,
    },
  },
  discoveryStatus: "healthy",
  canPeek: true,
  peekRequiresSubscription: true,
  peekOnPartitionedAllowed: false,
  batchFrameSeen: false,
  binaryProtocolReachable: true,
  webSocketEnabled: false,
  canProduce: false,
  canProduceProbed: false,
  canWrite: false,
  canWriteProbed: false,
  hasMetrics: true,
  warnings: [],
  source: "pulsar-admin-rest",
};

describe("ConnectionTable", () => {
  afterEach(() => vi.restoreAllMocks());
  it.each([
    ["fresh", 0, "ok", 0, "Fresh"],
    ["expired", -16 * 60_000, "ok", -16 * 60_000, "Needs refresh"],
    ["retained after newer failed check", -10_000, "unreachable", 0, "Retained · Needs refresh"],
    ["future observation", 60_000, "ok", 60_000, "Clock skew"],
    ["observation newer than last check", 0, "ok", -1000, "Clock skew"],
  ] as const)("visibly qualifies the %s Admin observation without implying Produce authorization", (_scenario, offset, status, checkedOffset, freshness) => {
    const now = 1_800_000_000_000;
    vi.spyOn(Date, "now").mockReturnValue(now);
    const admin = { path: "/admin/v2/brokers/version", method: "GET", status: 200, ok: true, latencyMs: 1, reason: null };
    const connection = { ...base, readOnly: false, lastStatus: status, lastCheckedAt: now + checkedOffset,
      capabilities: { ...binaryMeasured, probedAt: now + offset, endpoints: { broker_version: admin, list_clusters: { ...admin, path: "/admin/v2/clusters" } } } };
    render(<ConnectionTable connections={[connection]} activeId={null} state="ready" {...handlers}/>);
    const row = screen.getByRole("option");
    expect(row).toHaveTextContent("Read-write configured");
    expect(row).toHaveTextContent(`Admin check: Reachable · ${freshness}`);
    expect(row).toHaveAttribute("aria-description", expect.stringContaining("Producer: Not measured"));
    expect(row).toHaveAttribute("aria-description", expect.stringContaining(`Aggregate: ${status === "ok" ? "OK" : "Unreachable"}`));
    for (const action of Object.values(handlers)) expect(action).not.toHaveBeenCalled();
  });
  it("visibly identifies an unmeasured Admin endpoint independently of aggregate success", () => {
    render(<ConnectionTable connections={[{ ...base, capabilities: binaryMeasured }]} activeId={null} state="ready" {...handlers}/>);
    expect(screen.getByRole("option")).toHaveTextContent("Admin check: Not measured");
    expect(screen.getByRole("option")).not.toHaveTextContent("Reachable");
  });

  it("shows the measured broker version, not a configured one", () => {
    render(<ConnectionTable connections={[base]} activeId={null} state="ready" {...handlers} />);
    expect(screen.getByRole("option")).toHaveAttribute("aria-description", expect.stringContaining("Version: 4.2.4"));
  });

  it("renders status as text, not colour alone", () => {
    render(<ConnectionTable connections={[base]} activeId={null} state="ready" {...handlers} />);
    expect(screen.getByRole("option")).toHaveAttribute("aria-description", expect.stringContaining("Aggregate: OK"));
  });

  it("shows unknown before a connection has been tested", () => {
    const untested = { ...base, lastStatus: "unknown" as const, brokerVersion: null };
    render(<ConnectionTable connections={[untested]} activeId={null} state="ready" {...handlers} />);
    expect(screen.getByRole("option")).toHaveAttribute("aria-description", expect.stringContaining("Version: Not measured"));
    // Never render a version we have not measured.
    expect(screen.queryByText("4.2.4")).not.toBeInTheDocument();
  });

  it("shows binary handshake status separately from Admin status", () => {
    render(
      <ConnectionTable
        connections={[{ ...base, capabilities: binaryMeasured }]}
        activeId={null}
        state="ready"
        {...handlers}
      />,
    );
    expect(screen.getByRole("option")).toHaveAttribute("aria-description", expect.stringContaining("Binary: Reachable"));
  });

  it("renders binary authorization rejection as a diagnostic state", () => {
    const failed: CapabilitySnapshot = {
      ...binaryMeasured,
      discoveryStatus: "binary_only",
      binaryProtocolReachable: false,
      endpoints: {
        binary_protocol: {
          ...binaryMeasured.endpoints.binary_protocol,
          ok: false,
          reason: "Authorization",
        },
      },
    };
    render(
      <ConnectionTable
        connections={[{ ...base, capabilities: failed, lastStatus: "forbidden" }]}
        activeId={null}
        state="ready"
        {...handlers}
      />,
    );
    expect(screen.getByRole("option")).toHaveAttribute("aria-description", expect.stringContaining("Binary: Permission denied"));
  });

  it("does not present a successful binary handshake as Producer permission", () => {
    render(
      <ConnectionTable
        connections={[{ ...base, capabilities: binaryMeasured }]}
        activeId={null}
        state="ready"
        {...handlers}
      />,
    );
    expect(screen.getByRole("option")).toHaveAttribute("aria-description", expect.stringContaining("Producer: Not measured"));
    expect(screen.queryByText(/producer permission granted/i)).not.toBeInTheDocument();
  });

  it("marks the active connection", () => {
    render(<ConnectionTable connections={[base]} activeId="c1" state="ready" {...handlers} />);
    expect(screen.getByRole("option", { name: /local/i })).toHaveAttribute("aria-current", "true");
  });

  it("shows a read-only badge so a writable connection is visibly different", () => {
    render(<ConnectionTable connections={[base]} activeId={null} state="ready" {...handlers} />);
    expect(screen.getByText(/read.?only/i)).toBeInTheDocument();
  });

  it("shows the empty state when there are no connections", () => {
    render(<ConnectionTable connections={[]} activeId={null} state="empty" {...handlers} />);
    expect(screen.getByRole("status")).toHaveTextContent(/no/i);
  });

  it("shows the admin URL, with a title so the full value is available on hover", () => {
    // The admin URL previously wasn't rendered at all — it must now appear,
    // and carry a title (jsdom has no layout engine, so "does this actually
    // get visually truncated at some width" isn't assertable; the title
    // attribute that recovers the full value on hover is).
    render(<ConnectionTable connections={[base]} activeId={null} state="ready" {...handlers} />);
    expect(screen.getByTitle(base.adminUrl)).toHaveTextContent(base.adminUrl);
  });

  it("keeps full target evidence in the selectable master item", () => {
    render(<ConnectionTable connections={[base]} activeId={null} state="ready" {...handlers} />);
    const option = screen.getByRole("option", { name: /local/i });
    expect(option).toHaveTextContent(base.adminUrl);
    expect(option).toHaveAttribute("aria-selected", "true");
    expect(option).toHaveAttribute("tabindex", "0");
  });
});
