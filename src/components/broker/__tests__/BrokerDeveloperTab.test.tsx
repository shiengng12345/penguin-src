import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { BrokerDeveloperTab } from "../BrokerDeveloperTab";

const connection: BrokerConnection = {
  id: "conn-developer",
  kind: "pulsar",
  environmentKind: "fixture",
  environmentFingerprint: "fixture-fingerprint",
  configVersion: 1,
  name: "Local fixture",
  color: "blue",
  adminUrl: "http://127.0.0.1:8080",
  brokerUrl: "pulsar://127.0.0.1:6650",
  authType: "none",
  secretHandleId: null,
  produceSecretHandleId: null,
  produceNamespaceAllowlist: [],
  produceTopicAllowlist: [],
  defaultTenant: "public",
  defaultNamespace: "default",
  readOnly: true,
  tlsVerify: true,
  tlsCaPath: null,
  timeoutMs: 10_000,
  lastStatus: "ok",
  lastCheckedAt: 1,
  brokerVersion: "4.2.4",
  capabilities: {
    probedAt: 1,
    brokerVersion: "4.2.4",
    clusters: ["standalone"],
    endpoints: {},
    canPeek: false,
    peekRequiresSubscription: false,
    peekOnPartitionedAllowed: false,
    batchFrameSeen: false,
    binaryProtocolReachable: true,
    webSocketEnabled: false,
    canProduce: false,
    canProduceProbed: false,
    canWrite: false,
    canWriteProbed: false,
    discoveryStatus: "healthy",
    hasMetrics: true,
    warnings: [],
    source: "pulsar-admin-rest",
    observeOperations: [
      { operationId: "latestSchema", supported: true, brokerVersion: "4.2.4" },
      { operationId: "namespaceRetention", supported: false, reason: "unsupported by broker" },
    ],
  },
  createdAt: 1,
  updatedAt: 2,
};

describe("BrokerDeveloperTab", () => {
  it("exposes actual raw evidence on demand and copies it without export IPC", async () => {
    const user = userEvent.setup();
    render(<BrokerDeveloperTab connection={connection}/>);
    expect(document.querySelector("pre")).toBeNull();
    const details = screen.getByText("Connection raw evidence").closest("details")!;
    details.open = true; fireEvent(details, new Event("toggle"));
    await user.click(await screen.findByRole("button", { name: "Copy connection raw evidence" }));
    expect(await navigator.clipboard.readText()).toContain('"connectionId": "conn-developer"');
    expect(screen.getByRole("status")).toHaveTextContent("Copied actual evidence");
    expect(screen.queryByRole("button", { name: /export/i })).not.toBeInTheDocument();
  });
  it("preserves endpoint denial, unsupported, unavailable, error and clock skew without configured TLS success", async () => {
    const endpoint = { method: "GET", path: "/test", status: null, latencyMs: null, ok: false, reason: null };
    render(<BrokerDeveloperTab connection={{ ...connection, lastCheckedAt: Date.now() + 60_000, capabilities: { ...connection.capabilities!, probedAt: Date.now() + 60_000, endpoints: { denied: { ...endpoint, status: 403 }, unsupported: { ...endpoint, reason: "unsupported" }, unavailable: { ...endpoint, reason: "timeout" }, error: endpoint } } }}/>);
    expect(screen.getByRole("row",{name:/denied Permission denied/})).toBeInTheDocument();
    expect(screen.getByRole("row",{name:/unsupported Unsupported/})).toBeInTheDocument();
    expect(screen.getByRole("row",{name:/unavailable Unavailable/})).toBeInTheDocument();
    expect(screen.getByRole("row",{name:/error Error/})).toBeInTheDocument();
    expect(screen.getByRole("table", { name: "Capability matrix" })).toHaveTextContent("Skew");
    expect(screen.getByText(/configuration does not establish a successful TLS handshake/i)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText(/^Healthy$/)).not.toBeInTheDocument());
  });
  it("does not render an unmeasured permission as a measured No", () => {
    render(<BrokerDeveloperTab connection={connection} />);
    const row = screen.getByRole("row",{name:/Producer permission Not measured/});
    expect(row).toHaveTextContent("Not measured");
    expect(row.children[2]).toHaveTextContent("Unavailable");
  });
  it("explains environment identity and keeps capability evidence states distinct", () => {
    render(<BrokerDeveloperTab connection={connection} />);

    fireEvent.click(screen.getByText("Advanced environment identity"));
    expect(screen.getByRole("region", { name: "Environment identity" })).toHaveTextContent("Local fixture");
    expect(screen.getByRole("region", { name: "Environment identity" })).toHaveTextContent("fixture");

    const matrix = screen.getByRole("table", { name: "Capability matrix" });
    expect(matrix).toHaveTextContent("Peek");
    expect(matrix).toHaveTextContent("Not measured");
    expect(matrix).toHaveTextContent("Measured");
    expect(matrix).toHaveTextContent("Unsupported");
    expect(matrix).toHaveTextContent("Latest schema");
  });

  it("does not fabricate capability evidence before a connection is probed", () => {
    render(<BrokerDeveloperTab connection={{ ...connection, capabilities: null }} />);
    expect(screen.getByRole("status")).toHaveTextContent(/not been probed/i);
    expect(screen.queryByRole("table", { name: "Capability matrix" })).not.toBeInTheDocument();
  });

  it("does not retain capability evidence after an edit invalidates the probe runtime", () => {
    render(
      <BrokerDeveloperTab
        connection={{
          ...connection,
          configVersion: 2,
          lastStatus: "unknown",
          lastCheckedAt: null,
          brokerVersion: null,
        }}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(/not been probed/i);
    expect(screen.queryByRole("table", { name: "Capability matrix" })).not.toBeInTheDocument();
  });

  it("labels the preserved capability snapshot stale after the latest probe fails", () => {
    render(
      <BrokerDeveloperTab
        connection={{
          ...connection,
          lastStatus: "unreachable",
          lastCheckedAt: 2,
        }}
      />,
    );

    expect(screen.getByRole("status")).toHaveTextContent(/latest capability probe failed/i);
    expect(screen.getByRole("table", { name: "Capability matrix" })).toHaveTextContent("stale");
  });

  it("requires an active connection", () => {
    render(<BrokerDeveloperTab connection={null} />);
    expect(screen.getByRole("status")).toHaveTextContent(/select an active connection/i);
  });
});


it("shows friendly read checks and non-HTTP Binary evidence without measuring Produce or TLS configuration",async()=>{
 const onTest=vi.fn().mockResolvedValue(undefined),at=Date.now();
 render(<BrokerDeveloperTab onTest={onTest} connection={{...connection,lastCheckedAt:at,capabilities:{...connection.capabilities!,probedAt:at,endpoints:{binary_protocol:{method:"CONNECT",path:"pulsar://fixture",status:null,latencyMs:3,ok:true,reason:null}}}}}/>);
 expect(onTest).not.toHaveBeenCalled();
 const row=screen.getByRole("row",{name:/Binary protocol handshake/});expect(row).toHaveTextContent("Reachable");expect(row).toHaveTextContent("3 ms");
 await userEvent.setup().click(screen.getByRole("button",{name:"Details for Binary protocol handshake"}));
 expect(screen.getByText("Not applicable (non-HTTP)")).toBeInTheDocument();
 expect(screen.getByText(/configuration does not establish a successful TLS handshake/i)).toBeInTheDocument();
 await userEvent.setup().click(screen.getByRole("button",{name:"Run checks"}));expect(onTest).toHaveBeenCalledExactlyOnceWith(connection.id);
});
