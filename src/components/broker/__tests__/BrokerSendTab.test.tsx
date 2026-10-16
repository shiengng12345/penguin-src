import { EditorView } from "@codemirror/view";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type {
  BrokerConnection,
  NamespaceSummary,
  Page,
  ResultEnvelope,
  SendExecuteResponse,
  SendHistoryEntry,
  SendPrepareResponse,
  TenantSummary,
  TopicDetail,
  TopicSummary,
} from "@penguin/broker-contracts";
import type { BrokerPayloadTemplate } from "@/lib/broker-phase-d";
import { withBrokerRead } from "@/lib/broker-read-coordinator";

const listTenantsMock = vi.fn();
const listNamespacesMock = vi.fn();
const listTopicsMock = vi.fn();
const getTopicDetailObserveMock = vi.fn();
const listSendHistoryMock = vi.fn();
const prepareSendMock = vi.fn();
const executeSendMock = vi.fn();
const cancelSendMock = vi.fn();
const listBrokerTemplatesMock = vi.fn();
const saveBrokerTemplateMock = vi.fn();
const deleteBrokerTemplateMock = vi.fn();

vi.mock("@/lib/broker-client", () => ({
  listTenants: (...args: unknown[]) => listTenantsMock(...args),
  listNamespaces: (...args: unknown[]) => listNamespacesMock(...args),
  listTopics: (...args: unknown[]) => listTopicsMock(...args),
  getTopicDetailObserve: (...args: unknown[]) => getTopicDetailObserveMock(...args),
  listSendHistory: (...args: unknown[]) => listSendHistoryMock(...args),
  prepareSend: (...args: unknown[]) => prepareSendMock(...args),
  executeSend: (...args: unknown[]) => executeSendMock(...args),
  cancelSend: (...args: unknown[]) => cancelSendMock(...args),
}));

vi.mock("@/lib/broker-template-store", () => ({
  listBrokerTemplates: (...args: unknown[]) => listBrokerTemplatesMock(...args),
  saveBrokerTemplate: (...args: unknown[]) => saveBrokerTemplateMock(...args),
  deleteBrokerTemplate: (...args: unknown[]) => deleteBrokerTemplateMock(...args),
}));

const { BrokerSendTab } = await import("../BrokerSendTab");

const CONNECTION: BrokerConnection = {
  id: "conn-1",
  kind: "pulsar",
  environmentKind: "fixture",
  environmentFingerprint: "fixture-fingerprint",
  configVersion: 1,
  name: "Local",
  color: "blue",
  adminUrl: "http://localhost:8080",
  brokerUrl: "pulsar://localhost:6650",
  authType: "none",
  secretHandleId: null,
  produceSecretHandleId: null,
  produceNamespaceAllowlist: ["public/default"],
  produceTopicAllowlist: [],
  defaultTenant: "public",
  defaultNamespace: "default",
  readOnly: false,
  tlsVerify: true,
  tlsCaPath: null,
  timeoutMs: 5_000,
  lastStatus: "ok",
  lastCheckedAt: 1,
  brokerVersion: "3.0.0",
  capabilities: null,
  createdAt: 1,
  updatedAt: 1,
};

const TOPIC: TopicSummary = {
  fullName: "persistent://public/default/orders",
  shortName: "orders",
  tenant: "public",
  namespace: "default",
  persistent: true,
  partitions: 0,
  partitionNames: [],
};

function envelope<T>(data: T): ResultEnvelope<T> {
  return {
    data,
    source: "pulsar-admin-rest",
    observedAt: "2026-09-19T00:00:00.000Z",
    freshnessMs: 0,
    warnings: [],
  };
}

function page(items: TopicSummary[]): Page<TopicSummary> {
  return { items, total: items.length, offset: 0, limit: 500 };
}

const PREPARED: SendPrepareResponse = {
  requestId: "req-1",
  status: "awaitingConfirmation",
  expiresAt: 1_000_000,
  confirmationToken: "one-time-confirmation-token",
  preview: {
    connectionId: "conn-1",
    configVersion: 1,
    topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
    payloadEncoding: "utf8",
    payloadLength: 5,
    payloadSha256: "a".repeat(64),
    keyPresent: false,
    keyLength: 0,
    properties: [],
    eventTimeMs: null,
    producerName: "penguin-panel-session-req-1",
    allowRule: "namespace:public/default",
  },
  error: null,
};

const TEMPLATE: BrokerPayloadTemplate = {
  id: "template-1",
  name: "Order JSON probe",
  environment: {
    connectionId: "conn-1",
    configVersion: 1,
    environmentKind: "fixture",
    displayName: "Local",
    fingerprint: "fixture-fingerprint",
  },
  topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
  schemaVersion: "7",
  payloadEncoding: "json",
  payload: '{"id":1}',
  key: null,
  keyEncoding: "utf8",
  properties: [],
  eventTimeMs: null,
  createdAt: 1,
  updatedAt: 1,
};

const SCHEMA_DETAIL = {
  observe: {
    latestSchema: {
      status: "known",
      value: { requestedVersion: null, reportedVersion: "7", raw: { type: "JSON" } },
      observedAt: "2026-09-19T00:00:00.000Z",
      freshness: "live",
    },
  },
} as unknown as TopicDetail;

beforeEach(() => {
  const tenants: TenantSummary[] = [{ name: "public" }];
  const namespaces: NamespaceSummary[] = [{ tenant: "public", name: "default", full: "public/default" }];
  listTenantsMock.mockReset().mockResolvedValue(envelope(tenants));
  listNamespacesMock.mockReset().mockResolvedValue(envelope(namespaces));
  listTopicsMock.mockReset().mockResolvedValue(envelope(page([TOPIC])));
  getTopicDetailObserveMock.mockReset().mockResolvedValue(envelope(SCHEMA_DETAIL));
  listSendHistoryMock.mockReset().mockResolvedValue([] satisfies SendHistoryEntry[]);
  prepareSendMock.mockReset();
  executeSendMock.mockReset();
  cancelSendMock.mockReset();
  listBrokerTemplatesMock.mockReset().mockResolvedValue([]);
  saveBrokerTemplateMock.mockReset().mockResolvedValue(undefined);
  deleteBrokerTemplateMock.mockReset().mockResolvedValue(undefined);
});

describe("BrokerSendTab", () => {
  it("accepts the workspace target only after it is observed in the exact current revision", async () => {
    const user = userEvent.setup();
    const initialTarget = { ...TOPIC, connectionId: CONNECTION.id, configVersion: CONNECTION.configVersion, environmentFingerprint: CONNECTION.environmentFingerprint };
    const { rerender } = render(<BrokerSendTab connection={CONNECTION} initialTarget={initialTarget} />);
    expect(screen.getByTitle(TOPIC.fullName)).toBeInTheDocument();
    expect(listTenantsMock).not.toHaveBeenCalled(); expect(listTopicsMock).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Choose topic" }));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Observed topic" })).toHaveValue(TOPIC.fullName));
    expect(prepareSendMock).not.toHaveBeenCalled(); expect(executeSendMock).not.toHaveBeenCalled();
    rerender(<BrokerSendTab connection={CONNECTION} initialTarget={{ ...initialTarget, configVersion: CONNECTION.configVersion + 1 }} />);
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Observed topic" })).toHaveValue(""));
  });
  it("offers only observed topics and freezes the editor after prepare", async () => {
    const user = userEvent.setup();
    prepareSendMock.mockResolvedValueOnce(PREPARED);
    render(<BrokerSendTab connection={CONNECTION} />);

    await user.click(screen.getByRole("button", { name: "Choose topic" }));
    await waitFor(() => expect(screen.getByRole("option", { name: TOPIC.fullName })).toBeInTheDocument());
    expect(screen.getByRole("combobox", { name: "Observed topic" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Full topic URI" })).toBeInTheDocument();

    await user.selectOptions(screen.getByRole("combobox", { name: "Observed topic" }), TOPIC.fullName);
    await user.click(screen.getByRole("textbox", { name: /^Payload/ }));
    await user.paste("hello");
    await user.click(screen.getByRole("button", { name: /prepare preview/i }));

    await waitFor(() => expect(screen.getByRole("heading", { name: /immutable confirmation preview/i })).toBeInTheDocument());
    expect(prepareSendMock).toHaveBeenCalledOnce();
    expect(prepareSendMock.mock.calls[0][0]).toMatchObject({
      connectionId: "conn-1",
      topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
      payload: "hello",
      payloadEncoding: "utf8",
    });
    expect(screen.getByRole("textbox", { name: /^Payload/ })).toHaveAttribute("contenteditable", "false");
    expect(screen.getByRole("combobox", { name: "Payload encoding" })).toBeDisabled();
    expect(screen.getByText(/editor is locked/i)).toBeInTheDocument();
  });

  it("treats an unknown outcome as terminal and does not offer an automatic retry", async () => {
    const user = userEvent.setup();
    const unknown: SendExecuteResponse = {
      requestId: "req-1",
      status: "unknownOutcome",
      startedAt: 1_000,
      endedAt: 2_000,
      messageId: null,
      partition: null,
      producerName: null,
      closeConfirmed: false,
      error: {
        code: "unknownSendOutcome",
        message: "The broker may already have published this message.",
        retryable: false,
        mayHavePublished: true,
      },
    };
    prepareSendMock.mockResolvedValueOnce(PREPARED);
    executeSendMock.mockResolvedValueOnce(unknown);
    render(<BrokerSendTab connection={CONNECTION} />);

    await user.click(screen.getByRole("button", { name: "Choose topic" }));
    await waitFor(() => expect(screen.getByRole("option", { name: TOPIC.fullName })).toBeInTheDocument());
    await user.selectOptions(screen.getByRole("combobox", { name: "Observed topic" }), TOPIC.fullName);
    await user.click(screen.getByRole("textbox", { name: /^Payload/ }));
    await user.paste("hello");
    await user.click(screen.getByRole("button", { name: /prepare preview/i }));
    await user.click(await screen.findByRole("button", { name: /confirm and send once/i }));

    await waitFor(() => expect(screen.getByText(/result: unknownOutcome/i)).toBeInTheDocument());
    expect(executeSendMock).toHaveBeenCalledOnce();
    expect(screen.getByText(/no automatic retry is available/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("saves a template only after an explicit sensitive-data confirmation", async () => {
    const user = userEvent.setup();
    const confirm = vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<BrokerSendTab connection={CONNECTION} />);
    await user.click(screen.getByRole("button", { name: "Choose topic" }));
    await waitFor(() => expect(screen.getByRole("option", { name: TOPIC.fullName })).toBeInTheDocument());
    await user.selectOptions(screen.getByRole("combobox", { name: "Observed topic" }), TOPIC.fullName);
    await user.click(screen.getByRole("textbox", { name: /^Payload/ }));
    await user.paste('{"id":1}');
    await user.click(screen.getByText("Templates", { selector: "summary" }));
    await user.click(screen.getByRole("button", { name: /save as template/i }));

    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/sensitive/i));
    expect(saveBrokerTemplateMock).toHaveBeenCalledWith(expect.objectContaining({
      topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
      schemaVersion: "7",
      payload: '{"id":1}',
    }));
    confirm.mockRestore();
  });

  it("applies only an environment-compatible template and never exposes a resend action in history", async () => {
    const user = userEvent.setup();
    listBrokerTemplatesMock.mockResolvedValue([{
      ...TEMPLATE,
      environment: { ...TEMPLATE.environment, fingerprint: "not-the-current-environment" },
    }]);
    const history: SendHistoryEntry = {
      requestId: "req-history",
      status: "unknownOutcome",
      connectionId: "conn-1",
      configVersion: 1,
      environmentFingerprint: "fixture-fingerprint",
      topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
      payloadEncoding: "json",
      payloadLength: 8,
      payloadSha256: "b".repeat(64),
      keyPresent: false,
      keyLength: 0,
      propertyCount: 0,
      eventTimeMs: null,
      producerName: null,
      allowRule: null,
      createdAt: 1,
      startedAt: 1,
      endedAt: 2,
      messageId: null,
      partition: null,
      closeConfirmed: false,
      error: null,
    };
    listSendHistoryMock.mockResolvedValue([history]);
    render(<BrokerSendTab connection={CONNECTION} />);
    await user.click(screen.getByRole("button", { name: "Choose topic" }));
    await waitFor(() => expect(screen.getByRole("option", { name: TOPIC.fullName })).toBeInTheDocument());
    await user.selectOptions(screen.getByRole("combobox", { name: "Observed topic" }), TOPIC.fullName);
    await user.click(screen.getByText("Templates", { selector: "summary" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Saved template" }), "template-1");
    await user.click(screen.getByRole("button", { name: /apply template/i }));
    expect(screen.getByRole("alert")).toHaveTextContent(/environmentChanged/i);

    await user.click(screen.getByRole("tab", { name: "Local history" }));
    await user.click(screen.getByRole("button", { name: /view history entry/i }));
    expect(screen.getByRole("region", { name: "Read-only send history view" })).toHaveTextContent("unknownOutcome");
    expect(screen.getByRole("region", { name: "Read-only send history view" })).toHaveTextContent("fixture-fingerprint");
    expect(screen.getByText(/never calls send\.execute/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /send again|replay/i })).not.toBeInTheDocument();
  });

  it("re-observes schema before applying a compatible template and blocks schema drift", async () => {
    const user = userEvent.setup();
    listBrokerTemplatesMock.mockResolvedValue([TEMPLATE]);
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({
      ...SCHEMA_DETAIL,
      observe: {
        ...SCHEMA_DETAIL.observe,
        latestSchema: {
          ...SCHEMA_DETAIL.observe.latestSchema,
          value: { requestedVersion: null, reportedVersion: "8", raw: { type: "JSON" } },
        },
      },
    } as TopicDetail));
    render(<BrokerSendTab connection={CONNECTION} />);

    await user.click(screen.getByRole("button", { name: "Choose topic" }));
    await waitFor(() => expect(screen.getByRole("option", { name: TOPIC.fullName })).toBeInTheDocument());
    await user.selectOptions(screen.getByRole("combobox", { name: "Observed topic" }), TOPIC.fullName);
    await user.selectOptions(screen.getByRole("combobox", { name: "Payload encoding" }), "json");
    await user.click(screen.getByText("Templates", { selector: "summary" }));
    await user.selectOptions(screen.getByRole("combobox", { name: "Saved template" }), "template-1");
    await user.click(screen.getByRole("button", { name: /apply template/i }));

    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/schemaChanged/i));
    expect(screen.getByRole("textbox", { name: /^Payload/ })).toHaveTextContent("");
    expect(getTopicDetailObserveMock).toHaveBeenCalledWith(
      "conn-1",
      "public",
      "default",
      "orders",
      true,
      { schemaCapabilityKnown: true, latestSchema: true },
    );
  });

  it("does not show a slower history response after switching environments", async () => {
    let resolveFirst!: (value: SendHistoryEntry[]) => void;
    let resolveSecond!: (value: SendHistoryEntry[]) => void;
    const first = new Promise<SendHistoryEntry[]>((resolve) => { resolveFirst = resolve; });
    const second = new Promise<SendHistoryEntry[]>((resolve) => { resolveSecond = resolve; });
    let historyCall = 0;
    listSendHistoryMock.mockImplementation(() => historyCall++ === 0 ? first : second);
    const otherConnection = { ...CONNECTION, configVersion: 2, environmentFingerprint: "fixture-fingerprint-2", name: "Other" };
    const oldHistory = { ...({
      requestId: "old-request",
      status: "unknownOutcome",
      connectionId: "conn-1",
      configVersion: 1,
      environmentFingerprint: "fixture-fingerprint",
      topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
      payloadEncoding: "utf8",
      payloadLength: 1,
      payloadSha256: "a".repeat(64),
      keyPresent: false,
      keyLength: 0,
      propertyCount: 0,
      eventTimeMs: null,
      producerName: null,
      allowRule: null,
      createdAt: 1,
      startedAt: 1,
      endedAt: 2,
      messageId: null,
      partition: null,
      closeConfirmed: false,
      error: null,
    } satisfies SendHistoryEntry) };
    const newHistory: SendHistoryEntry = { ...oldHistory, requestId: "new-request", status: "accepted", connectionId: "conn-1", environmentFingerprint: "fixture-fingerprint-2" };

    const view = render(<BrokerSendTab connection={CONNECTION} />);
    await waitFor(() => expect(listSendHistoryMock).toHaveBeenCalledWith("conn-1", 50));
    view.rerender(<BrokerSendTab connection={otherConnection} />);
    await waitFor(() => expect(listSendHistoryMock).toHaveBeenCalledTimes(2));
    await userEvent.setup().click(screen.getByRole("tab", { name: "Local history" }));
    resolveSecond([newHistory]);
    await waitFor(() => expect(screen.getByText("accepted")).toBeInTheDocument());

    resolveFirst([oldHistory]);
    await waitFor(() => expect(screen.queryByText("unknownOutcome")).not.toBeInTheDocument());
    expect(screen.getByText("accepted")).toBeInTheDocument();
  });
});

it("actual editor ModEnter prepares exact CRLF Unicode bytes once, never executes",async()=>{
 prepareSendMock.mockResolvedValueOnce({...PREPARED,preview:{...PREPARED.preview!,payloadSha256:"e".repeat(64)}});
 const target={...TOPIC,connectionId:CONNECTION.id,configVersion:1,environmentFingerprint:CONNECTION.environmentFingerprint};
 const {container}=render(<BrokerSendTab connection={CONNECTION} initialTarget={target}/>);
 const view=EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;
 const bytes=' \r\n{"你好":9007199254740993,"escaped":"\\u4f60"}  \n';
 act(()=>view.dispatch({changes:{from:0,to:view.state.doc.length,insert:bytes}}));
 fireEvent.keyDown(screen.getByRole('textbox',{name:'Payload'}),{key:'Enter',ctrlKey:true});
 await screen.findByRole('heading',{name:'Immutable confirmation preview'});
 expect(prepareSendMock).toHaveBeenCalledTimes(1);expect(prepareSendMock.mock.calls[0][0].payload).toBe(bytes);expect(executeSendMock).toHaveBeenCalledTimes(0);
});
it('verifies a full URI outside the loaded page and guards a delayed verification after editing',async()=>{
 const user=userEvent.setup();const full='non-persistent://public/default/outside-window';
 getTopicDetailObserveMock.mockResolvedValueOnce(envelope({...SCHEMA_DETAIL,topic:full}));
 const {container}=render(<BrokerSendTab connection={CONNECTION}/>);
 await user.click(screen.getByRole('button',{name:'Choose topic'}));
 await user.type(screen.getByRole('textbox',{name:'Full topic URI'}),full);await user.click(screen.getByRole('button',{name:'Verify full topic'}));
 await waitFor(()=>expect(screen.getByTitle(full)).toBeInTheDocument());
 let resolve!:(v:ResultEnvelope<TopicDetail>)=>void;getTopicDetailObserveMock.mockReturnValueOnce(new Promise<ResultEnvelope<TopicDetail>>(r=>resolve=r));
 await user.click(screen.getByRole('button',{name:'Choose topic'}));
 await user.clear(screen.getByRole('textbox',{name:'Full topic URI'}));await user.type(screen.getByRole('textbox',{name:'Full topic URI'}),'persistent://public/default/late');await user.click(screen.getByRole('button',{name:'Verify full topic'}));
 const editor=EditorView.findFromDOM(container.querySelector('.cm-editor')!)!;act(()=>editor.dispatch({changes:{from:0,insert:'new draft'}}));
 await act(async()=>resolve(envelope({...SCHEMA_DETAIL,topic:'persistent://public/default/late'})));
 expect(screen.getByRole('combobox',{name:'Observed topic'})).toHaveValue(full);expect(prepareSendMock).not.toHaveBeenCalled();
});

it("cancels queued chooser reads on close without discarding its selected target", async () => {
  const releases: Array<() => void> = [];
  const slots = Array.from({length: 4}, (_, i) => withBrokerRead(`task-2-queue-fixture-${i}`, () => new Promise<void>(resolve => releases.push(resolve))));
  await waitFor(() => expect(releases).toHaveLength(4));
  const user = userEvent.setup();
  const target = {...TOPIC, connectionId: CONNECTION.id, configVersion: 1, environmentFingerprint: CONNECTION.environmentFingerprint};
  render(<BrokerSendTab connection={CONNECTION} initialTarget={target}/>);
  await user.click(screen.getByRole("button", {name: "Choose topic"}));
  expect(listTenantsMock).not.toHaveBeenCalled(); expect(listNamespacesMock).not.toHaveBeenCalled(); expect(listTopicsMock).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", {name: "Close topic chooser"}));
  await act(async () => { releases.forEach(resolve => resolve()); await Promise.all(slots); });
  expect(listTenantsMock).not.toHaveBeenCalled(); expect(listNamespacesMock).not.toHaveBeenCalled(); expect(listTopicsMock).not.toHaveBeenCalled();
  expect(screen.getByTitle(TOPIC.fullName)).toBeInTheDocument();
  expect(prepareSendMock).not.toHaveBeenCalled(); expect(executeSendMock).not.toHaveBeenCalled();
});

it("ignores a fresh full-URI verification response after its chooser closes", async () => {
  const user = userEvent.setup();
  const target = {...TOPIC, connectionId: CONNECTION.id, configVersion: 1, environmentFingerprint: CONNECTION.environmentFingerprint};
  let resolve!: (value: ResultEnvelope<TopicDetail>) => void;
  getTopicDetailObserveMock.mockReturnValueOnce(new Promise<ResultEnvelope<TopicDetail>>(done => { resolve = done; }));
  render(<BrokerSendTab connection={CONNECTION} initialTarget={target}/>);
  await user.click(screen.getByRole("button", {name: "Choose topic"}));
  const full = "persistent://public/default/late-hidden-fixture";
  await user.type(screen.getByRole("textbox", {name: "Full topic URI"}), full);
  await user.click(screen.getByRole("button", {name: "Verify full topic"}));
  await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledOnce());
  await user.click(screen.getByRole("button", {name: "Close topic chooser"}));
  await act(async () => resolve(envelope({...SCHEMA_DETAIL, topic: full})));
  expect(screen.getByTitle(TOPIC.fullName)).toBeInTheDocument();
  expect(screen.queryByTitle(full)).not.toBeInTheDocument();
  expect(prepareSendMock).not.toHaveBeenCalled(); expect(executeSendMock).not.toHaveBeenCalled();
});
