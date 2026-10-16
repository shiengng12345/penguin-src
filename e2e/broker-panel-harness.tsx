import { validateSendPayload, type SendPrepareRequest, type SendExecuteRequest } from "@penguin/broker-contracts";
import { createRoot } from "react-dom/client";
import { BrokerDiagnosticFixture } from "./broker-diagnostic-fixture";
import { completedNormalExplorerQuery, normalAppQuery } from "./phase-e-normal-protocol.mjs";
import { createPhaseEFrameWindow } from "./phase-e-frame-window.mjs";
import { nativeMeasurementDescriptor, measureReferenceNativeSearch } from "./phase-e-measurement-mode.mjs";
import type {
  BrokerConnection,
  CapabilitySnapshot,
  NamespaceSummary,
  OverviewReport,
  Page,
  ResultEnvelope,
  SendHistoryEntry,
  TopicObserveDto,
  TopicDetail,
  TopicSummary,
  TenantSummary,
} from "@penguin/broker-contracts";
import { useCallback, useState, type ReactNode } from "react";
import "../src/index.css";

declare const __PHASE_E_NATIVE_HARNESS__: boolean;
declare const __PHASE_E_NATIVE_MEASUREMENT_MODE__: "diagnostic" | "reference";

type InvokeArgs = Record<string, unknown>;
type InvokeHandler = (command: string, args?: InvokeArgs) => Promise<unknown>;

type NativeUiRun = {
  coldStartMs?: number;
  cachedPageSwitchMs: number;
  cachedTopicSearchMs: number;
  longTasksMs: number[];
  frameGapsMs: number[];
  pageSwitchFrameGapsMs: number[];
  topicSearchFrameGapsMs: number[];
  timingTrace?: NativeSearchTimingTrace;
};

type NativeSearchTimingTrace = {
  iteration: number;
  timeOriginEpochMs: number;
  actionStartedAtMs: number;
  actionEndedAtMs: number;
  input: { value: string; dispatchedAtMs: number; returnedAtMs: number };
  domBefore: { observedAtMs: number; text: string };
  domAfter: { observedAtMs: number; text: string; inputValue: string };
  timers: Array<{
    requestedDelayMs: number;
    scheduledAtMs: number;
    callbackAtMs: number | null;
    handlerSource: string;
    schedulingStack: string;
  }>;
  filterRequests: Array<{ observedAtMs: number; search: string }>;
  rafCallbacksAtMs: number[];
  rafFramesAtMs: number[];
  limitations: string[];
};

interface BrokerE2EState {
  calls: Array<{ command: string; args: InvokeArgs; nativeTimestampMs?: number }>;
  connections: BrokerConnection[];
  lastUpsert: { draft: Record<string, unknown>; secret: string | null } | null;
  sendExecuteStatus: "accepted" | "unknownOutcome" | "rejected" | "cancelledBeforeSend";
  /** Isolated save-dialog result only, no real native save or filesystem write. */
  diagnosticExportCancelled: boolean;
  failedNamespaces: string[];
  topicReadDelayMs: number;
  cachedTopics: boolean;
  emptyTopics?: boolean;
  topicSubscriptions?: TopicDetail["stats"]["subscriptions"];
  topicObservationAt?: string;
  topicCacheSkew?: boolean;
  fixtureCounts: {persistent:number;nonPersistent:number};
  /** Opt-in, browser-only visual state fixtures. They never reach a live broker. */
  connectionSaveError?: string;
  overviewResult?: ResultEnvelope<OverviewReport>;
  overviewDelayMs?: number;
  probeResult?: CapabilitySnapshot;
  sendHistory?: SendHistoryEntry[];
  requestModuleExit?: () => void;
  moduleExitCount?: number;
}

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke: InvokeHandler;
      transformCallback: () => number;
      unregisterCallback: () => void;
      [key: string]: unknown;
    };
    __PENGUIN_PHASE_E_NATIVE_INVOKE__?: InvokeHandler;
    __BROKER_E2E__: BrokerE2EState;
  }
}

const now = "2026-09-18T00:00:00.000Z";

function envelope<T>(data: T): ResultEnvelope<T> {
  return {
    data,
    source: "pulsar-admin-rest",
    observedAt: now,
    freshnessMs: 0,
    warnings: [],
  };
}

const defaultCapability: CapabilitySnapshot = {
  probedAt: 1_758_153_600_000,
  brokerVersion: "4.0.0-e2e-fixture",
  clusters: ["standalone"],
  endpoints: {
    broker_version: {
      path: "/admin/v2/brokers/version",
      method: "GET",
      status: 200,
      ok: true,
      latencyMs: 3,
      reason: null,
    },
    list_clusters: {path:"/admin/v2/clusters",method:"GET",status:200,ok:true,latencyMs:2,reason:null},
    binary_protocol: {
      path: "pulsar://fixture",
      method: "CONNECT",
      status: 200,
      ok: true,
      latencyMs: 4,
      reason: null,
    },
  },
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
  observeOperations: [{operationId:"listNonPersistentTopics",supported:true},{operationId:"latestSchema",supported:true},{operationId:"schemaVersion",supported:true}],
  source: "pulsar-admin-rest",
};

function fixtureConnection(id: string, name: string): BrokerConnection {
  return {
    id,
    kind: "pulsar",
    environmentKind: "fixture",
    environmentFingerprint: `fixture-${id}`,
    configVersion: 1,
    name,
    color: "blue",
    adminUrl: "http://127.0.0.1:8080",
    brokerUrl: "pulsar://127.0.0.1:6650",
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
    timeoutMs: 10_000,
    lastStatus: "unknown",
    lastCheckedAt: null,
    brokerVersion: null,
    capabilities: null,
    createdAt: 1,
    updatedAt: 1,
  };
}

const topics: TopicSummary[] = [
  {
    fullName: "persistent://public/default/orders",
    shortName: "orders",
    tenant: "public",
    namespace: "default",
    persistent: true,
    partitions: 2,
    partitionNames: [
      "persistent://public/default/orders-partition-0",
      "persistent://public/default/orders-partition-1",
    ],
  },
  {
    fullName: "non-persistent://public/default/heartbeats",
    shortName: "heartbeats",
    tenant: "public",
    namespace: "default",
    persistent: false,
    partitions: 0,
    partitionNames: [],
  },
  ...Array.from({ length: 999 }, (_, index): TopicSummary => ({
    fullName: `persistent://public/default/synthetic-${String(index + 1).padStart(4, "0")}`,
    shortName: `synthetic-${String(index + 1).padStart(4, "0")}`,
    tenant: "public",
    namespace: "default",
    persistent: true,
    partitions: index % 8 === 0 ? 4 : 0,
    partitionNames: index % 8 === 0
      ? Array.from({ length: 4 }, (_, partition) => `persistent://public/default/synthetic-${String(index + 1).padStart(4, "0")}-partition-${partition}`)
      : [],
  })),
];

// One deliberately long opaque identifier, still one of the 1000 persistent
// fixture rows. It is reached explicitly; the workspace never prefetches it.
const longTopic=topics[topics.length-1];
longTopic.shortName += "-" + "long-identity-".repeat(18) + "訂單";
longTopic.fullName = `persistent://public/default/${longTopic.shortName}`;

function known<T>(value: T) {
  return {
    status: "known" as const,
    value,
    observedAt: now,
    freshness: "live" as const,
  };
}

const observe: TopicObserveDto = {
  nonPersistentTopics: known(["non-persistent://public/default/heartbeats"]),
  partitionMetadata: known({ partitions: 2, deleted: false }),
  partitionedStats: known({
    mode: "perPartition",
    partitionCount: 2,
    returnedPartitionCount: 2,
    aggregate: null,
    perPartition: {},
    coverage: { covered: 2, total: 2, failed: [] },
    observation: {
      source: "admin-rest-fixture",
      units: { msgRateIn: "msg/s", msgThroughputIn: "B/s" },
      observedAt: now,
    },
  }),
  latestSchema: known({
    requestedVersion: null,
    reportedVersion: "7",
    raw: { type: "JSON", fields: [{ name: "orderId" }] },
  }),
  schemaVersion: known({
    requestedVersion: "7",
    reportedVersion: "7",
    raw: { version: 7 },
  }),
  namespaceRetention: known({
    scope: "namespace",
    kind: "retention",
    raw: { retentionTimeInMinutes: 60 },
  }),
  namespaceMessageTtl: known({
    scope: "namespace",
    kind: "messageTtl",
    raw: { messageTTLInSeconds: 300 },
  }),
  namespaceBacklogQuotaMap: known({
    scope: "namespace",
    kind: "backlogQuotaMap",
    raw: { destination_storage: { limit: 10 } },
  }),
};

const detail: TopicDetail = {
  topic: "orders",
  stats: {
    msgRateIn: 2,
    msgRateOut: 1,
    msgThroughputIn: 128,
    msgThroughputOut: 64,
    averageMsgSize: 32,
    storageSize: "128",
    backlogSize: "2",
    msgInCounter: "7",
    msgOutCounter: "3",
    ownerBroker: "broker-1",
    publishers: [],
    oldestBacklogMessageAge: { state: "seconds", seconds: 3 },
    subscriptions: [],
    statsRequestScope: {
      preciseBacklog: false,
      subscriptionBacklogSize: true,
      earliestTimeInBacklog: true,
      excludePublishers: false,
      excludeConsumers: false,
    },
  },
  internal: {
    entriesAddedCounter: "7",
    numberOfEntries: 7,
    lastConfirmedEntry: { ledgerId: 1, entryId: 6 },
    cursors: [],
  },
  anomalies: [],
  indeterminate: [],
  observe,
};

function page<T>(items: T[], query: Record<string, unknown> = {}): Page<T> {
  const offset = typeof query.offset === "number" && Number.isInteger(query.offset) ? query.offset : 0;
  const limit = typeof query.limit === "number" && Number.isInteger(query.limit) && query.limit > 0 ? query.limit : 25;
  return { items: items.slice(offset, offset + limit), total: items.length, offset, limit };
}

const state: BrokerE2EState = {
  calls: [],
  connections: [fixtureConnection("e2e-connection", "QAT fixture")],
  lastUpsert: null,
  sendExecuteStatus: "accepted",
  diagnosticExportCancelled: true,
  failedNamespaces: ["public/denied"], topicReadDelayMs: 0, cachedTopics: false,
  fixtureCounts: {persistent:topics.filter(topic=>topic.persistent).length,nonPersistent:topics.filter(topic=>!topic.persistent).length},
};
const diagnosticFixture=new BrokerDiagnosticFixture();
const sendTokens=new Map<string,string>();
let sendSequence=0;
window.__BROKER_E2E__ = state;

const nativeTauriAvailable = __PHASE_E_NATIVE_HARNESS__;
// These opt-in browser visual scenarios cannot alter the native measurement harness.
const evidenceScenario=nativeTauriAvailable?null:new URLSearchParams(location.search).get("evidenceScenario");
if(evidenceScenario==="no-connection")state.connections=[];
if(evidenceScenario==="loading")state.overviewDelayMs=3000;
const nativeMeasurement = nativeMeasurementDescriptor(nativeTauriAvailable ? __PHASE_E_NATIVE_MEASUREMENT_MODE__ : 'diagnostic');
const nativeReportPort = Number(import.meta.env.VITE_PHASE_E_NATIVE_REPORT_PORT ?? "17890");
const nativeUiIterations = Number(import.meta.env.VITE_PHASE_E_NATIVE_UI_ITERATIONS ?? "5");

function record(command: string, args: InvokeArgs): void {
  state.calls.push({
    command,
    args,
    ...(nativeTauriAvailable ? { nativeTimestampMs: performance.now() } : {}),
  });
}

const invoke: InvokeHandler = async (command, args = {}) => {
  record(command, args);
  switch (command) {
    case "db_list_app_values":
      return {"broker.activeConnectionId":"e2e-connection"};
    case "db_set_app_value":
    case "db_delete_app_value":
      return true;
    case "broker_list_connections":
      return state.connections;
    case "broker_test_connection": {
      if(evidenceScenario==="unprobed")return {...envelope(undefined),error:{code:"SOURCE_UNAVAILABLE",message:"Fixture probe did not yield evidence",retryable:true}};
      const connectionId = String(args.connectionId ?? "");
      const capability=state.probeResult??defaultCapability;
      state.connections = state.connections.map((connection) =>
        connection.id === connectionId
          ? { ...connection, lastStatus: "ok", lastCheckedAt: capability.probedAt, brokerVersion: capability.brokerVersion, capabilities: capability }
          : connection,
      );
      return envelope(capability);
    }
    case "broker_upsert_connection": {
      if (state.connectionSaveError) throw new Error(state.connectionSaveError);
      const draft = (args.draft ?? {}) as Record<string, unknown>;
      const secret = typeof args.secret === "string" ? args.secret : null;
      state.lastUpsert = { draft, secret };
      const id = String(draft.id ?? `e2e-${state.connections.length + 1}`);
      const existing = state.connections.find((connection) => connection.id === id);
      const connection: BrokerConnection = {
        ...fixtureConnection(id, String(draft.name ?? "Saved fixture")),
        ...draft,
        id,
        secretHandleId: secret ? "e2e-keychain-handle" : (draft.secretHandleId as string | null) ?? null,
        lastStatus: "unknown",
        lastCheckedAt: null,
        brokerVersion: null,
        capabilities: null,
        createdAt: existing?.createdAt ?? 2,
        updatedAt: 2,
      } as BrokerConnection;
      state.connections = existing
        ? state.connections.map((item) => (item.id === id ? connection : item))
        : [...state.connections, connection];
      return connection;
    }
    case "broker_delete_connection":
      state.connections = state.connections.filter((connection) => connection.id !== args.connectionId);
      return null;
    case "broker_get_overview":
      // Isolated namespace fixture, never a cluster aggregate or live broker evidence.
      if(state.overviewDelayMs)await new Promise(resolve=>setTimeout(resolve,state.overviewDelayMs));
      if(state.overviewResult)return state.overviewResult;
      return envelope({ tenant: "public", namespace: "default", topicsSampled: Math.min(topics.filter(topic=>topic.persistent).length, 25), topicsTotal: topics.filter(topic=>topic.persistent).length,
        truncated: topics.filter(topic=>topic.persistent).length > 25, anomalies: [], indeterminate: [], topicsUnavailable: 0 });
    case "broker_list_tenants":
      return envelope<TenantSummary[]>([{ name: "public" }]);
    case "broker_list_namespaces":
      return envelope<NamespaceSummary[]>([{ tenant: "public", name: "default", full: "public/default" }, { tenant:"public",name:"denied",full:"public/denied" }]);
    case "broker_list_topics":
      {
        if(state.topicReadDelayMs>0)await new Promise(resolve=>setTimeout(resolve,state.topicReadDelayMs));
        if(state.failedNamespaces.includes(`${args.tenant}/${args.namespace}`))return {...envelope(undefined),error:{code:"FORBIDDEN",message:"Fixture-only namespace denied",retryable:false}};
        const query = (args.query ?? {}) as Record<string, unknown>;
        const search = typeof query.search === "string" ? query.search.trim().toLowerCase() : "";
        const scopedTopics=state.emptyTopics?[]:topics.filter(topic=>topic.persistent && topic.tenant===args.tenant && topic.namespace===args.namespace);
        const filteredTopics = search ? scopedTopics.filter(topic=>topic.fullName.toLowerCase().includes(search)) : scopedTopics;
        const result={...envelope(page(filteredTopics, query)),...(state.topicObservationAt?{observedAt:state.topicObservationAt}:{}),...(state.topicCacheSkew?{cacheObservation:{servedAt:new Date().toISOString(),freshness:"skewed" as const,ageMs:null,identity:"fixture-only"}}:{})};
        return state.cachedTopics?{...result,source:"cache",freshnessMs:120000,warnings:["Fixture-only cache fallback; original observation retained"]}:result;
      }
    case "broker_list_non_persistent_topics": {
      if(args.capabilityKnown!==true)return envelope({status:"unsupported",reason:"Fixture capability unknown; request not sent",...(typeof args.brokerVersion==="string"?{brokerVersion:args.brokerVersion}:{})});
      return envelope(known(topics.filter(topic=>!topic.persistent&&topic.tenant===args.tenant&&topic.namespace===args.namespace).map(topic=>topic.fullName)));
    }
    case "broker_get_topic_detail":
    case "broker_get_topic_detail_observe": {
      const resource=topics.find(topic=>topic.shortName===args.topic&&topic.tenant===args.tenant&&topic.namespace===args.namespace&&topic.persistent===args.persistent);
      if(!resource)return {...envelope(undefined),error:{code:"NOT_FOUND",message:"Topic is not present in this fixture",retryable:false}};
      const request=command==="broker_get_topic_detail_observe"?(args.request??{}) as Record<string,unknown>:{};
      const unrequested={status:"notRequested" as const,reason:"Section was not requested by this fixture command"};
      const unsupported={status:"unsupported" as const,reason:"Fixture operation capability is not established; no request sent"};
      return envelope({...detail,topic:resource.shortName,stats:{...detail.stats,subscriptions:state.topicSubscriptions??detail.stats.subscriptions},observe:{
        nonPersistentTopics:request.nonPersistentTopics===true?(request.nonPersistentCapabilityKnown===true?observe.nonPersistentTopics:unsupported):unrequested,
        partitionMetadata:request.partitionMetadata===true?known({partitions:resource.partitions,deleted:false}):unrequested,
        partitionedStats:request.partitionedStatsMode?known({mode:request.partitionedStatsMode as "aggregate"|"perPartition",partitionCount:resource.partitions,returnedPartitionCount:0,aggregate:null,perPartition:{},coverage:{covered:0,total:resource.partitions,failed:resource.partitionNames},observation:{source:"admin-rest-fixture",units:{},observedAt:now}}):unrequested,
        latestSchema:request.latestSchema===true?(request.schemaCapabilityKnown===true?observe.latestSchema:unsupported):unrequested,
        schemaVersion:request.schemaVersion?(request.schemaCapabilityKnown===true?(request.schemaVersion==="7"?observe.schemaVersion:{status:"unknown" as const,reason:"This explicit schema version is absent from the fixture"}):unsupported):unrequested,
        namespaceRetention:request.namespacePolicies===true?observe.namespaceRetention:unrequested,
        namespaceMessageTtl:request.namespacePolicies===true?observe.namespaceMessageTtl:unrequested,
        namespaceBacklogQuotaMap:request.namespacePolicies===true?observe.namespaceBacklogQuotaMap:unrequested,
      }});
    }
    case "broker_list_send_history":
      return state.sendHistory ?? [];
    case "broker_preview_diagnostics":
    case "broker_export_diagnostics": {
      const request=(args.request??{}) as Record<string,unknown>;
      const document=request.document as {environment?:{connectionId?:string}}|undefined;
      const connection=state.connections.find(item=>item.id===document?.environment?.connectionId);
      return command==="broker_preview_diagnostics"?diagnosticFixture.preview(request,connection):diagnosticFixture.export(request,connection,state.diagnosticExportCancelled);
    }
    case "broker_send_prepare": {
      const request=args.request as SendPrepareRequest;
      const connection=state.connections.find(c=>c.id===request.connectionId);
      if(!connection)throw new Error("Unknown fixture send connection");
      const bytes=validateSendPayload(request.payload,request.payloadEncoding);
      const digest=await crypto.subtle.digest("SHA-256",new Uint8Array(bytes));
      const requestId=`e2e-send-${++sendSequence}`,confirmationToken=`fixture-only-${requestId}`;
      sendTokens.set(requestId,confirmationToken);
      return {requestId,status:"awaitingConfirmation",expiresAt:Date.now()+300_000,confirmationToken,error:null,preview:{
        connectionId:connection.id,configVersion:connection.configVersion,topic:request.topic,payloadEncoding:request.payloadEncoding,
        payloadLength:bytes.length,payloadSha256:Array.from(new Uint8Array(digest),b=>b.toString(16).padStart(2,"0")).join(""),
        keyPresent:request.key!==null,keyLength:request.key===null?0:validateSendPayload(request.key,request.keyEncoding).length,
        properties:request.properties,eventTimeMs:request.eventTimeMs,producerName:`penguin-panel-${requestId}`,allowRule:`namespace:${request.topic.tenant}/${request.topic.namespace}`,
      }};
    }
    case "broker_send_execute": {
      const request=args.request as SendExecuteRequest;
      if(sendTokens.get(request.requestId)!==request.confirmationToken)throw new Error("Invalid/replayed fixture confirmation");
      sendTokens.delete(request.requestId);
      if (state.sendExecuteStatus === "unknownOutcome") {
        return {
          requestId: request.requestId,
          status: "unknownOutcome",
          startedAt: 1_758_153_800_000,
          endedAt: 1_758_153_800_010,
          messageId: null,
          partition: null,
          producerName: "penguin-panel-e2e-send-1",
          closeConfirmed: false,
          error: {
            code: "unknownSendOutcome",
            message: "The broker receipt was not confirmed.",
            retryable: false,
            mayHavePublished: true,
          },
        };
      }
      if (state.sendExecuteStatus === "rejected") {
        return {
          requestId: request.requestId,
          status: "rejected",
          startedAt: 1_758_153_800_000,
          endedAt: 1_758_153_800_010,
          messageId: null,
          partition: null,
          producerName: "penguin-panel-e2e-send-1",
          closeConfirmed: false,
          error: {
            code: "producerConflict",
            message: "The Shared Producer is already busy.",
            retryable: false,
            mayHavePublished: false,
          },
        };
      }
      return {
        requestId: request.requestId,
        status: "accepted",
        startedAt: 1_758_153_800_000,
        endedAt: 1_758_153_800_010,
        messageId: "ledger=7;entry=9;partition=-1;batchIndex=-1;batchSize=-1;ackSet=;firstChunk=",
        partition: null,
        producerName: "penguin-panel-e2e-send-1",
        closeConfirmed: true,
        error: null,
      };
    }
    case "broker_cancel_send": {
      const request=args.request as SendExecuteRequest;
      if(sendTokens.get(request.requestId)!==request.confirmationToken)throw new Error("Invalid fixture cancellation");
      sendTokens.delete(request.requestId);
      return {
        requestId: request.requestId,
        status: "cancelledBeforeSend",
        startedAt: null,
        endedAt: 1_758_153_800_000,
        messageId: null,
        partition: null,
        producerName: "penguin-panel-e2e-send-1",
        closeConfirmed: null,
        error: null,
      };
    }
    default:
      throw new Error(`Unhandled test IPC command: ${command}`);
  }
};

// Native mode keeps the broker workload deterministic and run-scoped, but the
// evidence report itself must cross the real Tauri IPC boundary. The official
// @tauri-apps/api/core invoke implementation reads this global, so wrap only
// the broker fixture commands and delegate the report command to the original
// native handler.
let nativeReportInvoke: InvokeHandler | null = null;
if (nativeTauriAvailable) {
  const realInvoke = window.__TAURI_INTERNALS__?.invoke;
  nativeReportInvoke = realInvoke ?? null;
  window.__PENGUIN_PHASE_E_NATIVE_INVOKE__ = invoke;
}

if (!nativeTauriAvailable) {
  window.__TAURI_INTERNALS__ = {
    invoke,
    transformCallback: () => 0,
    unregisterCallback: () => undefined,
  };
}

{ const {hydratePersistedValues}=await import("../src/lib/app-persistence");await hydratePersistedValues(); }

const { BrokerPage } = await import("../src/components/broker/BrokerPage");

function Root(): ReactNode {
  const [moduleExited, setModuleExited] = useState(false);
  const registerModuleGuard = useCallback((guard: ((continuation: () => void) => void) | null) => {
    state.requestModuleExit = () => {
      const proceed = () => { state.moduleExitCount = (state.moduleExitCount ?? 0) + 1; setModuleExited(true); };
      if (guard) guard(proceed); else proceed();
    };
  }, []);
  // Match App's bounded viewport/flex host. The isolated fixture has no
  // Penguin global rail/header and is not native App acceptance evidence.
  return <div className="flex h-screen w-screen flex-col overflow-hidden" data-broker-fixture-host="viewport-v1">{moduleExited ? <p role="status">Isolated fixture module exited.</p> : <BrokerPage onClose={() => document.body.setAttribute("data-closed", "true")} onRegisterExitGuard={registerModuleGuard}/>}</div>;
}

createRoot(document.getElementById("root")!).render(<Root />);

function elementByRole(role: string, name: string): HTMLElement | null {
  return Array.from(document.querySelectorAll<HTMLElement>(`[role="${role}"]`)).find((element) => {
    const accessibleName = element.getAttribute("aria-label") ?? element.textContent?.trim() ?? "";
    return accessibleName === name;
  }) ?? null;
}

const nativeDestination=(name:string)=>document.querySelector<HTMLButtonElement>(`.broker-local-navigation button[title="${name}"]`);
const nativeQueryReady=(total:number)=>{try{const root=document.querySelector<HTMLElement>('[data-broker-current-identity]');const result=document.querySelector<HTMLElement>('[data-broker-query-result]');return nativeDestination('Explorer')?.getAttribute('aria-current')==='page'&&completedNormalExplorerQuery(JSON.parse(result?.dataset.brokerQueryResult??'null'),normalAppQuery(total===1?'persistent://public/default/orders':''),root?.dataset.brokerCurrentIdentity??'');}catch{return false;}};
function buttonByName(name: string): HTMLButtonElement | null {
  return Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find((button) => button.textContent?.trim() === name) ?? null;
}

async function waitForNative(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  while (!predicate()) {
    if (performance.now() >= deadline) throw new Error(`native Phase E harness readiness timeout: ${label}`);
    await new Promise((resolve) => window.setTimeout(resolve, 16));
  }
}

async function keyNativeRole(role: string, name: string, key: string): Promise<void> {
  await waitForNative(() => elementByRole(role, name) !== null, 10_000, `${role}:${name} visible`);
  const element = elementByRole(role, name);
  element?.focus();
  element?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
}

async function measureNative(action: () => Promise<void>): Promise<number> {
  const started = performance.now();
  await action();
  return performance.now() - started;
}

async function waitForNativePaint(): Promise<void> {
  await waitForNativeAnimationFrame();
  await waitForNativeAnimationFrame();
}

function waitForNativeAnimationFrame(trace?: NativeSearchTimingTrace): Promise<number> {
  return new Promise((resolve, reject) => {
    if (typeof requestAnimationFrame !== "function") {
      reject(new Error("requestAnimationFrame is unavailable in this WebView"));
      return;
    }
    requestAnimationFrame((timestamp) => {
      if (trace) {
        trace.rafFramesAtMs.push(timestamp);
        trace.rafCallbacksAtMs.push(performance.now());
      }
      resolve(timestamp);
    });
  });
}

function setNativeSearchValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

async function measureNativeSearch(
  iteration: number,
  findSearch: () => HTMLInputElement | null,
): Promise<{ durationMs: number; trace?: NativeSearchTimingTrace }> {
  if (nativeMeasurement.mode === 'reference') {
    return measureReferenceNativeSearch({
      now: () => performance.now(), getSearch: findSearch, setSearch: setNativeSearchValue,
      isFiltered: () => nativeQueryReady(1),
      waitFor: (predicate: () => boolean) => waitForNative(predicate, 10_000, `iteration-${iteration} reference search`),
      nextAnimationFrame: () => waitForNativeAnimationFrame(),
    });
  }
  const trace: NativeSearchTimingTrace = {
    iteration,
    timeOriginEpochMs: performance.timeOrigin,
    actionStartedAtMs: performance.now(),
    actionEndedAtMs: Number.NaN,
    input: {
      value: "persistent://public/default/orders",
      dispatchedAtMs: Number.NaN,
      returnedAtMs: Number.NaN,
    },
    domBefore: { observedAtMs: performance.now(), text: document.body.textContent ?? "" },
    domAfter: { observedAtMs: Number.NaN, text: "", inputValue: "" },
    timers: [],
    filterRequests: [],
    rafCallbacksAtMs: [],
    rafFramesAtMs: [],
    limitations: [
      "Records all function timers requested with delay50 inside this owned search window; callback source/stack and filtered query identify the observed path.",
      "Timer interception and DOM snapshots add measurement overhead; diagnostic only, not a controlled improvement or formal budget measurement.",
      "rAF callback delivery and frame timestamps do not prove physical display completion or OS keyboard dispatch.",
    ],
  };
  const callStart = state.calls.length;
  const originalSetTimeout = window.setTimeout;
  const wrappedSetTimeout = (
    handler: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ): number => {
    if (timeout !== 50 || typeof handler !== "function") {
      return Reflect.apply(originalSetTimeout, window, [handler, timeout, ...args]) as number;
    }
    const timer = {
      requestedDelayMs: timeout,
      scheduledAtMs: performance.now(),
      callbackAtMs: null as number | null,
      handlerSource: Function.prototype.toString.call(handler),
      schedulingStack: new Error("owned debounce observation").stack ?? "",
    };
    trace.timers.push(timer);
    const observedCallback = (...callbackArgs: unknown[]) => {
      timer.callbackAtMs = performance.now();
      return Reflect.apply(handler, window, callbackArgs);
    };
    return Reflect.apply(originalSetTimeout, window, [observedCallback, timeout, ...args]) as number;
  };
  window.setTimeout = wrappedSetTimeout as typeof window.setTimeout;
  try {
    await waitForNative(() => findSearch() !== null, 10_000, "topic search input visible");
    const search = findSearch();
    if (!search) throw new Error("native Phase E harness search input is missing during search");
    trace.input.dispatchedAtMs = performance.now();
    setNativeSearchValue(search, trace.input.value);
    trace.input.returnedAtMs = performance.now();
    await waitForNative(
      () => nativeQueryReady(1),
      10_000,
      `iteration-${iteration} search filtered`,
    );
    trace.domAfter = {
      observedAtMs: performance.now(),
      text: document.body.textContent ?? "",
      inputValue: search.value,
    };
    await waitForNativeAnimationFrame(trace);
    await waitForNativeAnimationFrame(trace);
    trace.actionEndedAtMs = performance.now();
    trace.filterRequests = state.calls.slice(callStart)
      .filter((call) => call.command === "broker_list_topics"
        && typeof call.nativeTimestampMs === "number")
      .map((call) => ({
        observedAtMs: call.nativeTimestampMs!,
        search: String((call.args.query as Record<string, unknown> | undefined)?.search ?? ""),
      }));
    return { durationMs: trace.actionEndedAtMs - trace.actionStartedAtMs, trace };
  } finally {
    window.setTimeout = originalSetTimeout;
  }
}

async function postNativeProbe(payload: unknown): Promise<void> {
  if (nativeTauriAvailable) {
    if (nativeReportInvoke) {
      try {
        await nativeReportInvoke("phase_e_native_report", { payload });
        return;
      } catch (error) {
        // Keep the HTTP collector as a diagnostic fallback. The runner records
        // the IPC failure through the blocked report when both channels fail.
        console.error("native Phase E IPC report failed", error);
      }
    } else {
      console.error("native Phase E Tauri IPC internals are unavailable");
    }
  }
  await fetch(`http://127.0.0.1:${nativeReportPort}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
}

async function postNativeStep(step: string): Promise<void> {
  await postNativeProbe({
    kind: "native-harness-step",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "diagnostic",
    result: {
      step,
      performanceAtMs: performance.now(),
      timeOriginEpochMs: performance.timeOrigin,
    },
  });
}

async function assertNativeInteractionEnvironment(): Promise<void> {
  const initialVisibilityState = document.visibilityState;
  const initialOnline = navigator.onLine !== false;
  await postNativeProbe({
    kind: "native-webview-state",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "diagnostic",
    result: {
      visibilityState: initialVisibilityState,
      online: initialOnline,
      sample: "initial",
    },
  });
  if (initialVisibilityState === "hidden") {
    const activate = window.__TAURI_INTERNALS__?.invoke;
    if (typeof activate === "function") {
      try {
        await activate("phase_e_native_activate");
      } catch (error) {
        await postNativeProbe({
          kind: "native-activation-error",
          phase: "E",
          stage: "E1",
          environment: "native-macos",
          claimClass: "diagnostic",
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  const started = performance.now();
  const deadline = started + 5_000;
  while ((document.visibilityState === "hidden" || navigator.onLine === false) && performance.now() < deadline) {
    await new Promise((resolve) => window.setTimeout(resolve, 50));
  }
  const visibilityState = document.visibilityState;
  const online = navigator.onLine !== false;
  await postNativeProbe({
    kind: "native-webview-state",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "diagnostic",
    result: {
      visibilityState,
      online,
      sample: "settled",
      waitedMs: Math.max(0, performance.now() - started),
    },
  });
  if (visibilityState === "hidden" || !online) {
    const reason = `native interaction environment unavailable: visibility=${visibilityState}, online=${online}`;
    throw new Error(reason);
  }
}

async function prepareNativeTopics(): Promise<void> {
  nativeDestination("Diagnostics")?.click();
  await waitForNative(()=>!!buttonByName("Run checks"));buttonByName("Run checks")?.click();
  await prepareNativeTopicTree();
}
async function prepareNativeTopicTree(): Promise<void> {
  nativeDestination("Explorer")?.click();
  await waitForNative(()=>!!elementByRole("treeitem","public"));
  if(elementByRole("treeitem","public")?.getAttribute("aria-expanded")!=="true")await keyNativeRole("treeitem","public","ArrowRight");
  await waitForNative(()=>!!elementByRole("treeitem","default"));
  elementByRole("treeitem","default")?.click();
  if(elementByRole("treeitem","default")?.getAttribute("aria-expanded")!=="true")await keyNativeRole("treeitem","default","ArrowRight");
  await waitForNative(()=>nativeQueryReady(1000));
}

async function runNativePhaseEProbe(): Promise<void> {
  const longTasksMs: number[] = [];
  let observer: PerformanceObserver | null = null;
  let longTaskApi: "available" | "unavailable" = "unavailable";
  const longTaskSupported = typeof PerformanceObserver !== "undefined"
    && Array.isArray(PerformanceObserver.supportedEntryTypes)
    && PerformanceObserver.supportedEntryTypes.includes("longtask");
  if (longTaskSupported) {
    try {
      observer = new PerformanceObserver((list) => {
        for (const entry of list.getEntries()) {
          if (Number.isFinite(entry.duration)) longTasksMs.push(entry.duration);
        }
      });
      observer.observe({ type: "longtask", buffered: true });
      longTaskApi = "available";
    } catch {
      observer = null;
    }
  }
  if (typeof requestAnimationFrame !== "function") {
    await postNativeProbe({
      kind: "blocked",
      phase: "E",
      stage: "E1",
      environment: "native-macos",
      claimClass: "reference-performance",
      status: "blocked",
      error: "requestAnimationFrame is unavailable in this WebView; no main-thread stall metric can be collected",
    });
    return;
  }
  const frameWindow = createPhaseEFrameWindow({
    requestFrame: callback => requestAnimationFrame(callback),
    cancelFrame: id => cancelAnimationFrame(id),
    now: () => performance.now(),
  });

  await waitForNative(
    () => nativeDestination("Dashboard")?.getAttribute("aria-current")==="page" && !!document.querySelector('select[aria-label="Active Broker connection"]'),
    10_000,
    "Connections fixture ready",
  );
  await assertNativeInteractionEnvironment();
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  await waitForNativeAnimationFrame();
  const webviewReadyAtEpochMs = performance.timeOrigin + performance.now();
  await postNativeProbe({
    kind: "ready",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "reference-performance",
    result: {
      subject: "penguin-tauri-native-app",
      buildProfile: "release",
      referenceMachine: true,
      webviewReadyAtEpochMs,
      measurement: nativeMeasurement,
    },
  });
  await new Promise((resolve) => window.setTimeout(resolve, 2_000));
  await prepareNativeTopics();
  await postNativeStep("prepare-complete");
  const findTopicSearch = () => document.querySelector<HTMLInputElement>('input[aria-label="Search topics"]');
  await waitForNative(() => findTopicSearch() !== null, 10_000, "topic search input visible");
  await postNativeStep("search-visible");

  const pageSwitchSamples: number[] = [];
  const pageSwitchFrameGaps: number[][] = [];
  const pageSwitchLongTasks: number[][] = [];
  for (let iteration = 0; iteration < nativeUiIterations; iteration += 1) {
    nativeDestination("Connections")?.click();
    await waitForNativePaint();
    await postNativeStep(`iteration-${iteration}-page-switch-start`);
    const longTaskStart = longTasksMs.length;
    frameWindow.start();
    let cachedPageSwitchMs: number;
    let actionFrameGaps: number[];
    try { cachedPageSwitchMs = await measureNative(async () => {
      nativeDestination("Explorer")?.click();
      await waitForNative(
        () => nativeQueryReady(1000),
        10_000,
        `iteration-${iteration} Topics selected`,
      );
      await waitForNativePaint();
    }); } finally { actionFrameGaps = frameWindow.stop(); }
    pageSwitchSamples.push(cachedPageSwitchMs);
    pageSwitchFrameGaps.push(actionFrameGaps);
    pageSwitchLongTasks.push(longTasksMs.slice(longTaskStart));
    await postNativeStep(`iteration-${iteration}-page-switch-complete`);
  }

  // Retained Explorer state resumes its completed current query on return.
  nativeDestination("Connections")?.click();
  await prepareNativeTopicTree();

  const searchSamples: Array<{
    cachedTopicSearchMs: number;
    longTasksMs: number[];
    frameGapsMs: number[];
    pageSwitchFrameGapsMs: number[];
    topicSearchFrameGapsMs: number[];
    timingTrace?: NativeSearchTimingTrace;
  }> = [];
  for (let iteration = 0; iteration < nativeUiIterations; iteration += 1) {
    await postNativeStep(`iteration-${iteration}-search-start`);
    const longTaskStart = longTasksMs.length;
    frameWindow.start();
    let measuredSearch: Awaited<ReturnType<typeof measureNativeSearch>>;
    let searchFrameGaps: number[];
    try { measuredSearch = await measureNativeSearch(iteration, findTopicSearch); }
    finally { searchFrameGaps = frameWindow.stop(); }
    const cachedTopicSearchMs = measuredSearch.durationMs;
    const searchLongTasks = longTasksMs.slice(longTaskStart);
    await postNativeStep(`iteration-${iteration}-search-filtered`);
    const search = findTopicSearch();
    if (!search) throw new Error("native Phase E harness search input is missing while resetting search");
    setNativeSearchValue(search, "");
    await waitForNative(
      () => nativeQueryReady(1000),
      10_000,
      `iteration-${iteration} search restored`,
    );
    await waitForNativePaint();
    await postNativeStep(`iteration-${iteration}-search-cleared`);
    await postNativeStep(`iteration-${iteration}-search-restored`);
    searchSamples.push({
      cachedTopicSearchMs,
      longTasksMs: [...(pageSwitchLongTasks[iteration] ?? []), ...searchLongTasks],
      frameGapsMs: [
        ...(pageSwitchFrameGaps[iteration] ?? []),
        ...searchFrameGaps,
      ],
      pageSwitchFrameGapsMs: pageSwitchFrameGaps[iteration] ?? [],
      topicSearchFrameGapsMs: searchFrameGaps,
      timingTrace: measuredSearch.trace,
    });
  }
  const uiRuns: NativeUiRun[] = pageSwitchSamples.map((cachedPageSwitchMs, iteration) => ({
    cachedPageSwitchMs,
    cachedTopicSearchMs: searchSamples[iteration]?.cachedTopicSearchMs ?? Number.NaN,
    longTasksMs: searchSamples[iteration]?.longTasksMs ?? [
      ...(pageSwitchLongTasks[iteration] ?? []),
      ...longTasksMs,
    ],
    frameGapsMs: searchSamples[iteration]?.frameGapsMs ?? pageSwitchFrameGaps[iteration] ?? [],
    pageSwitchFrameGapsMs: searchSamples[iteration]?.pageSwitchFrameGapsMs ?? pageSwitchFrameGaps[iteration] ?? [],
    topicSearchFrameGapsMs: searchSamples[iteration]?.topicSearchFrameGapsMs ?? [],
    timingTrace: searchSamples[iteration]?.timingTrace,
  }));
  observer?.disconnect();
  frameWindow.stop();

  const report = {
    schemaVersion: "phase-e-v1",
    phase: "E",
    stage: "E1",
    environment: "native-macos",
    claimClass: "reference-performance",
    status: "pass",
    command: "rtk pnpm broker:phase-e:native",
    result: {
      subject: "penguin-tauri-native-app",
      buildProfile: "release",
      referenceMachine: true,
      dataSource: "fixture",
      measurement: nativeMeasurement,
      webviewReadyAtEpochMs,
      uiRuns,
      longTaskApi,
      ...(longTaskApi === "unavailable"
        ? { mainThreadStallApi: "request-animation-frame-gap" }
        : {}),
    },
    limitations: [
      "The page uses a run-scoped in-memory Tauri IPC fixture; this does not prove external Pulsar latency or broker load.",
      "Process RSS/CPU and Release artifact identity are attached by the external native runner, not measured inside the WebView.",
      ...(observer ? [] : ["The WebView did not expose PerformanceObserver longtask; main-thread responsiveness is measured with raw requestAnimationFrame frame gaps only inside the measured page-switch and single-search-to-next-paint action windows."]),
      ...(observer ? [] : ["The rAF frame-gap value is a user-visible stall proxy and can include compositor or scheduling jitter; it is not equivalent to a PerformanceObserver longtask duration."]),
    ],
  };
  await postNativeProbe({ kind: "final", ...report });
}

if (nativeTauriAvailable) {
  void runNativePhaseEProbe().catch(async (error) => {
    try {
      await postNativeProbe({
        kind: "blocked",
        phase: "E",
        stage: "E1",
        environment: "native-macos",
        claimClass: "reference-performance",
        status: "blocked",
        error: error instanceof Error ? error.message : String(error),
        result: {
          diagnosticOnly: true,
          visibilityState: document.visibilityState,
          online: navigator.onLine !== false,
          observedAtMs: performance.now(),
          timeOriginEpochMs: performance.timeOrigin,
          domText: document.body.textContent?.slice(0, 16_000) ?? "",
          fixtureCalls: state.calls.slice(-80).map((call) => ({
            command: call.command,
            nativeTimestampMs: call.nativeTimestampMs,
          })),
          treeItems: Array.from(document.querySelectorAll<HTMLElement>('[role="treeitem"]'))
            .map((element) => ({
              label: element.getAttribute("aria-label"),
              text: element.textContent?.slice(0, 200) ?? "",
            })),
          limitation: "Owned fixture failure diagnostics only; not UI timing or process-ownership acceptance.",
        },
      });
    } catch (reportError) {
      console.error("native Phase E blocked report failed", reportError);
    }
  });
}
