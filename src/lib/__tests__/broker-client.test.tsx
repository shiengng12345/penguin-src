// Proves the one line that keeps a broker token out of the persisted
// connection record: `broker-client.ts`'s `upsertConnection` sends `secret`
// only as its own dedicated invoke argument, never inside the `draft`
// object that gets serialized into the connection row. Checks the
// serialised payload rather than just the top-level `secret` key, so a
// nested copy (e.g. accidentally spread back into the draft) would be
// caught too, not just a literal `draft.secret` property.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerConnectionDraft, SendPrepareRequest } from "@penguin/broker-contracts";
import { PHASE_D_DIAGNOSTIC_EXPORT_VERSION } from "../broker-diagnostics";
import type { PhaseDDiagnosticExport } from "../broker-diagnostics";
import previewIpcFixture from "@/../tests/fixtures/broker/phase-d-preview-ipc.json";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

const {
  cancelSend,
  executeSend,
  exportDiagnostics,
  listSendHistory,
  listNonPersistentTopics,
  prepareSend,
  previewDiagnostics,
  upsertConnection,
} = await import("../broker-client");

const draft: BrokerConnectionDraft = {
  kind: "pulsar",
  environmentKind: "unknown",
  name: "Secure",
  color: "blue",
  adminUrl: "http://localhost:8081",
  brokerUrl: "pulsar://localhost:6651",
  authType: "jwt",
  secretHandleId: null,
  defaultTenant: "public",
  defaultNamespace: "default",
  readOnly: true,
  tlsVerify: true,
  tlsCaPath: null,
  timeoutMs: 10_000,
  secret: "super-secret",
};

const sendRequest: SendPrepareRequest = {
  connectionId: "conn-1",
  topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
  payload: "hello",
  payloadEncoding: "utf8",
  key: null,
  keyEncoding: "utf8",
  properties: [],
  eventTimeMs: null,
};

const diagnosticDocument = previewIpcFixture.request.document as unknown as PhaseDDiagnosticExport;

beforeEach(() => {
  invokeMock.mockReset();
});

describe("upsertConnection", () => {
  it("sends the token only in the dedicated secret argument, never inside the draft", async () => {
    invokeMock.mockResolvedValueOnce({ id: "conn-1" });

    await upsertConnection("conn-1", draft);

    expect(invokeMock).toHaveBeenCalledTimes(1);
    const [command, args] = invokeMock.mock.calls[0] as [string, { draft: unknown; secret: unknown }];

    expect(command).toBe("broker_upsert_connection");
    // Present in the dedicated field...
    expect(args.secret).toBe("super-secret");
    // ...and genuinely absent from the draft — as a top-level key...
    expect(args.draft).not.toHaveProperty("secret");
    // ...and absent from the draft's serialised form, so a nested copy
    // anywhere inside it would be caught too, not just a missing top-level key.
    expect(JSON.stringify(args.draft)).not.toContain("super-secret");
  });

  it("keeps the existing keychain handle (does not invent or clear one) when no secret is typed", async () => {
    invokeMock.mockResolvedValueOnce({ id: "conn-1" });
    const { secret: _secret, ...draftWithoutSecret } = draft;

    await upsertConnection("conn-1", draftWithoutSecret);

    const [, args] = invokeMock.mock.calls[0] as [string, { draft: unknown; secret: unknown }];
    expect(args.secret).toBeNull();
    expect(JSON.stringify(args.draft)).not.toContain("super-secret");
  });

  it("keeps Observe and Produce credentials in separate invoke arguments", async () => {
    invokeMock.mockResolvedValueOnce({ id: "conn-1" });

    await upsertConnection("conn-1", { ...draft, secret: "observe-secret", produceSecret: "produce-secret" });

    const [, args] = invokeMock.mock.calls[0] as [string, { draft: unknown; secret: unknown; produceSecret: unknown }];
    expect(args.secret).toBe("observe-secret");
    expect(args.produceSecret).toBe("produce-secret");
    expect(JSON.stringify(args.draft)).not.toContain("observe-secret");
    expect(JSON.stringify(args.draft)).not.toContain("produce-secret");
  });
});

describe("send command wrappers", () => {
  it("preserves the Rust command boundary and confirmation token as typed arguments", async () => {
    invokeMock
      .mockResolvedValueOnce({ requestId: "req-1", status: "awaitingConfirmation" })
      .mockResolvedValueOnce({ requestId: "req-1", status: "accepted" })
      .mockResolvedValueOnce({ requestId: "req-1", status: "cancelledBeforeSend" })
      .mockResolvedValueOnce([]);

    await prepareSend(sendRequest);
    await executeSend({ requestId: "req-1", confirmationToken: "one-time-token" });
    await cancelSend({ requestId: "req-1", confirmationToken: "one-time-token" });
    await listSendHistory("conn-1", 25);

    expect(invokeMock.mock.calls).toEqual([
      ["broker_send_prepare", { request: sendRequest }],
      ["broker_send_execute", { request: { requestId: "req-1", confirmationToken: "one-time-token" } }],
      ["broker_cancel_send", { request: { requestId: "req-1", confirmationToken: "one-time-token" } }],
      ["broker_list_send_history", { connectionId: "conn-1", limit: 25 }],
    ]);
  });
});

describe("diagnostic command wrappers", () => {
  it("matches the shared TS/Rust preview IPC fixture without a defaultName", async () => {
    invokeMock.mockResolvedValueOnce("# rendered preview");
    const request = previewIpcFixture.request as unknown as {
      format: "markdown";
      document: PhaseDDiagnosticExport;
    };

    expect(request.document.exportVersion).toBe(PHASE_D_DIAGNOSTIC_EXPORT_VERSION);
    await previewDiagnostics(request.document, request.format);

    expect(invokeMock).toHaveBeenCalledWith("broker_preview_diagnostics", {
      request,
    });
  });

  it("keeps preview and save payloads on their distinct Rust IPC contracts", async () => {
    invokeMock.mockResolvedValueOnce("# rendered preview").mockResolvedValueOnce({
      path: "/tmp/diagnostic.md",
      format: "markdown",
      bytes: 20,
      cancelled: false,
    });

    await previewDiagnostics(diagnosticDocument, "markdown");
    await exportDiagnostics("diagnostic.md", diagnosticDocument, "markdown");

    expect(invokeMock.mock.calls).toEqual([
      ["broker_preview_diagnostics", { request: { format: "markdown", document: diagnosticDocument } }],
      ["broker_export_diagnostics", { request: { defaultName: "diagnostic.md", format: "markdown", document: diagnosticDocument } }],
    ]);
  });
});

it("registered non-persistent wrapper preserves the actual Observe envelope and capability DTO",async()=>{
 const response={data:{status:"unsupported",reason:"operation unknown"},source:"pulsar-admin-rest",observedAt:"2026-10-14T00:00:00Z",freshnessMs:0,warnings:["not probed"]};invokeMock.mockResolvedValue(response);
 expect(await listNonPersistentTopics("c","tenant","namespace",false,null)).toBe(response);
 expect(invokeMock).toHaveBeenCalledWith("broker_list_non_persistent_topics",{connectionId:"c",tenant:"tenant",namespace:"namespace",capabilityKnown:false,brokerVersion:null});
});
