// BrokerTopicsTab — integration coverage for Task 14's actual wiring: the
// topology tree drives which namespace the topic list shows, and clicking a
// topic row opens its detail pane with real subscription/anomaly/
// indeterminate data. Mocks only `@/lib/broker-client` (the same seam every
// other broker hook test in this suite mocks) — `useBrokerTopology`,
// `useTopicDetail`, and the local topic-list fetch inside this component
// are all real.
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type {
  BrokerConnection,
  NamespaceSummary,
  Page,
  ResultEnvelope,
  TenantSummary,
  TopicDetail,
  TopicSummary,
} from "@penguin/broker-contracts";
import { SHIPPED_SCOPE } from "@/test/broker-scope-fixtures";
import { defaultTopicObserve } from "@/test/broker-observe-fixtures";

const listTenantsMock = vi.fn();
const listNamespacesMock = vi.fn();
const listTopicsMock = vi.fn();
const getTopicDetailObserveMock = vi.fn();
const exportDiagnosticsMock = vi.fn();
const previewDiagnosticsMock = vi.fn();

vi.mock("@/lib/broker-client", () => ({
  listTenants: (...args: unknown[]) => listTenantsMock(...args),
  listNamespaces: (...args: unknown[]) => listNamespacesMock(...args),
  listTopics: (...args: unknown[]) => listTopicsMock(...args),
  getTopicDetail: (...args: unknown[]) => getTopicDetailObserveMock(...args),
  getTopicDetailObserve: (...args: unknown[]) => getTopicDetailObserveMock(...args),
  exportDiagnostics: (...args: unknown[]) => exportDiagnosticsMock(...args),
  previewDiagnostics: (...args: unknown[]) => previewDiagnosticsMock(...args),
}));

const { BrokerTopicInspector } = await import("../workspace/BrokerTopicInspector");
const { BrokerTopicTabs } = await import("../workspace/BrokerTopicTabs");
const { BrokerCapturedDiagnostic } = await import("../workspace/BrokerCapturedDiagnostic");
const { BrokerTopicsTab } = await import("../BrokerTopicsTab");
const { useBrokerWorkspace } = await import("@/hooks/useBrokerWorkspace");

const TENANTS: TenantSummary[] = [{ name: "public" }, { name: "pulsar" }];
const NAMESPACES: NamespaceSummary[] = [{ tenant: "public", name: "default", full: "public/default" }];

const TOPIC: TopicSummary = {
  fullName: "persistent://public/default/fpms_topup",
  shortName: "fpms_topup",
  tenant: "public",
  namespace: "default",
  persistent: true,
  partitions: 0,
  partitionNames: [],
};

const TOPIC_PAGE: Page<TopicSummary> = { items: [TOPIC], total: 1, offset: 0, limit: 25 };

const CONNECTION: BrokerConnection = {
  id: "conn-1",
  kind: "pulsar",
  environmentKind: "fixture",
  environmentFingerprint: "fixture-fingerprint",
  configVersion: 1,
  name: "Fixture broker",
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
  brokerVersion: "4.0.0-fixture",
  capabilities: null,
  createdAt: 1,
  updatedAt: 1,
};

const DETAIL: TopicDetail = {
  topic: "fpms_topup",
  stats: {
    msgRateIn: 2,
    msgRateOut: 2,
    msgThroughputIn: 200,
    msgThroughputOut: 200,
    averageMsgSize: 100,
    storageSize: "1000",
    backlogSize: "0",
    msgInCounter: "500",
    msgOutCounter: "500",
    ownerBroker: "broker-1",
    publishers: [],
    oldestBacklogMessageAge: { state: "noBacklog" },
    subscriptions: [
      { name: "anti_addiction_deposit_limit_fpmsnt", msgBacklog: 3400, unackedMessages: 0, msgRateOut: 1, subType: { state: "named", name: "Shared" }, consumers: [] },
      { name: "rg_deposit_accumulate_LOCAL", msgBacklog: 0, unackedMessages: 0, msgRateOut: 1, subType: { state: "named", name: "Shared" }, consumers: null },
    ],
    // Whole-stage review item 4: the scope this codebase's `/stats` calls
    // actually send in production, not the unrealistic all-flags-true scope
    // this fixture used to hardcode — see `src/test/broker-scope-fixtures.ts`.
    statsRequestScope: SHIPPED_SCOPE,
  },
  internal: { entriesAddedCounter: "10", numberOfEntries: 10, lastConfirmedEntry: { ledgerId: 1, entryId: -1 }, cursors: [] },
  anomalies: [],
  indeterminate: [
    {
      kind: "consumerBlockedOnUnacked",
      topic: "fpms_topup",
      subscription: "rg_deposit_accumulate_LOCAL",
      reason: "Pulsar did not report blockedOnUnackedMsgs for this consumer",
    },
  ],
  observe: defaultTopicObserve(),
};

function ok<T>(data: T, overrides: Partial<ResultEnvelope<T>> = {}): ResultEnvelope<T> {
  return {
    data,
    source: "pulsar-admin-rest",
    observedAt: "2026-09-16T00:00:00.000Z",
    freshnessMs: 0,
    warnings: [],
    ...overrides,
  };
}

beforeEach(() => {
  listTenantsMock.mockReset();
  listNamespacesMock.mockReset();
  listTopicsMock.mockReset();
  getTopicDetailObserveMock.mockReset();
  exportDiagnosticsMock.mockReset();
  previewDiagnosticsMock.mockReset();
  previewDiagnosticsMock.mockResolvedValue("# Preview redacted diagnostic\n\nRaw broker responses are excluded.\n");
});

async function navigateToTopics(
  user: ReturnType<typeof userEvent.setup>,
  props: {
    topicListAutoRefreshMs?: number;
    environmentConnection?: BrokerConnection | null;
    environmentFingerprint?: string | null;
  } = {},
) {
  listTenantsMock.mockResolvedValueOnce(ok(TENANTS));
  const view = render(<BrokerTopicsTab connectionId="conn-1" {...props} />);
  await screen.findByRole("treeitem", { name: "public" });

  listNamespacesMock.mockResolvedValueOnce(ok(NAMESPACES));
  await user.click(screen.getByRole("button", { name: "Expand public" }));
  await screen.findByRole("treeitem", { name: "default" });

  listTopicsMock.mockResolvedValueOnce(ok(TOPIC_PAGE));
  await user.click(screen.getByRole("button", { name: "Expand default" }));
  await screen.findByRole("treeitem",{name:"fpms_topup"});
  return view;
}

describe("BrokerTopicsTab", () => {
  it("keeps raw typed namespace spaces and submits that exact debounced query",async()=>{
    const user=userEvent.setup();await navigateToTopics(user,{topicListAutoRefreshMs:0});listTopicsMock.mockResolvedValue(ok(TOPIC_PAGE));
    const input=screen.getByRole("searchbox",{name:"Search topics"});await user.type(input," sales orders ");
    expect(input).toHaveValue(" sales orders ");await waitFor(()=>expect(listTopicsMock).toHaveBeenLastCalledWith("conn-1","public","default",{offset:0,limit:25,search:" sales orders "},false));
  });

  it("restores actual tree focus across forward and backward topic pages",async()=>{
    const user=userEvent.setup();await navigateToTopics(user,{topicListAutoRefreshMs:0});listTopicsMock.mockResolvedValue(ok({...TOPIC_PAGE,total:26}));
    await user.click(screen.getByRole("button",{name:"Refresh topics"}));const more=await screen.findByRole("treeitem",{name:/Load more topics/});act(()=>more.focus());
    let reply!:(value:ResultEnvelope<Page<TopicSummary>>)=>void;listTopicsMock.mockReturnValueOnce(new Promise(resolve=>{reply=resolve;}));fireEvent.keyDown(more,{key:"Enter"});
    await waitFor(()=>expect(listTopicsMock).toHaveBeenLastCalledWith("conn-1","public","default",{offset:25,limit:25},false));
    await act(async()=>reply(ok({...TOPIC_PAGE,offset:25,total:26})));
    await screen.findByRole("treeitem",{name:"Previous topic page"});await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole("treeitem",{name:"default"})));
    fireEvent.keyDown(document.activeElement!,{key:"ArrowDown"});await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole("treeitem",{name:TOPIC.shortName})));
    const previous=screen.getByRole("treeitem",{name:"Previous topic page"});act(()=>previous.focus());fireEvent.keyDown(previous,{key:"Enter"});
    await screen.findByRole("treeitem",{name:/Load more topics/});await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole("treeitem",{name:"default"})));
  });

  it("keeps external focus when a delayed topic page returns",async()=>{
    const user=userEvent.setup();await navigateToTopics(user,{topicListAutoRefreshMs:0});listTopicsMock.mockResolvedValue(ok({...TOPIC_PAGE,total:26}));
    await user.click(screen.getByRole("button",{name:"Refresh topics"}));const more=await screen.findByRole("treeitem",{name:/Load more topics/});act(()=>more.focus());
    let reply!:(value:ResultEnvelope<Page<TopicSummary>>)=>void;listTopicsMock.mockReturnValueOnce(new Promise(resolve=>{reply=resolve;}));fireEvent.keyDown(more,{key:"Enter"});
    await waitFor(()=>expect(listTopicsMock).toHaveBeenLastCalledWith("conn-1","public","default",{offset:25,limit:25},false));
    const input=screen.getByRole("searchbox",{name:"Search topics"});await user.click(input);await act(async()=>reply(ok({...TOPIC_PAGE,offset:25,total:26})));
    await screen.findByRole("treeitem",{name:"Previous topic page"});expect(document.activeElement).toBe(input);
  });

  it("restores actual focus through local parent-window paging",async()=>{
    listTenantsMock.mockResolvedValue(ok(Array.from({length:300},(_,i)=>({name:`tenant-${i}`}))));render(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={0}/>);
    const first=await screen.findByRole("treeitem",{name:"tenant-0"});const tree=screen.getByRole("tree",{name:"Broker resources"});
    Object.defineProperty(tree,"scrollTo",{configurable:true,value:({top}:{top:number})=>{tree.scrollTop=top;fireEvent.scroll(tree);}});
    Object.defineProperty(tree,"clientHeight",{configurable:true,value:400});Object.defineProperty(tree,"scrollHeight",{configurable:true,get:()=>parseFloat((tree.firstElementChild as HTMLElement).style.height)});
    act(()=>first.focus());act(()=>{tree.scrollTop=tree.scrollHeight-400;fireEvent.scroll(tree);});
    const more=await screen.findByRole("treeitem",{name:/Load more resources/});act(()=>more.focus());fireEvent.keyDown(more,{key:"Enter"});
    await screen.findByRole("treeitem",{name:/Previous resources \(250 of 300\)/});await waitFor(()=>expect(tree.contains(document.activeElement)).toBe(true));expect(listNamespacesMock).not.toHaveBeenCalled();
    act(()=>{tree.scrollTop=tree.scrollHeight-400;fireEvent.scroll(tree);});const previous=await screen.findByRole("treeitem",{name:/Previous resources \(250 of 300\)/});act(()=>previous.focus());expect(document.activeElement).toBe(previous);fireEvent.keyDown(previous,{key:"Enter"});
    await waitFor(()=>{expect(tree.contains(document.activeElement)).toBe(true);expect(document.activeElement?.getAttribute("aria-label")).toMatch(/^tenant-(\d+)$/);expect(Number(document.activeElement?.getAttribute("aria-label")?.slice(7))).toBeLessThan(250);});expect(listNamespacesMock).not.toHaveBeenCalled();
  });

  it("restores focused removed topic to its namespace after a refresh",async()=>{
    const user=userEvent.setup();listTenantsMock.mockResolvedValue(ok(TENANTS));listNamespacesMock.mockResolvedValue(ok(NAMESPACES));listTopicsMock.mockResolvedValue(ok(TOPIC_PAGE));
    render(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={0}/>);await user.click(await screen.findByRole("button",{name:"Expand public"}));await user.click(await screen.findByRole("button",{name:"Expand default"}));
    const row=await screen.findByRole("treeitem",{name:TOPIC.shortName});act(()=>row.focus());listTopicsMock.mockResolvedValue(ok({...TOPIC_PAGE,items:[],total:0}));
    act(()=>window.dispatchEvent(new Event("broker:refresh")));await waitFor(()=>expect(screen.queryByRole("treeitem",{name:TOPIC.shortName})).not.toBeInTheDocument());
    await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole("treeitem",{name:"default"})));expect(getTopicDetailObserveMock).not.toHaveBeenCalled();
  });

  it("provides a verified full-name jump in the real workspace Explorer", async () => {
    listTenantsMock.mockResolvedValue(ok(TENANTS));
    function Workspace() {
      const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()});
      return <><button onClick={()=>workspace.setDestination("explorer")}>Explore</button>{workspace.destination==="explorer"&&<BrokerTopicsTab connectionId={CONNECTION.id} workspace={workspace} environmentConnection={CONNECTION}/>}</>;
    }
    const user=userEvent.setup();render(<Workspace/>);await user.click(screen.getByRole("button",{name:"Explore"}));
    await user.click(screen.getByRole("button",{name:"Open topic…"}));expect(screen.getByRole("textbox",{name:"Full topic name"})).toBeInTheDocument();
  });


  it("opens two exact resource tabs, returns actual Inspector identity, and performs local menu actions",async()=>{
    const user=userEvent.setup();const second={...TOPIC,shortName:"second/topic 雪",fullName:"persistent://public/default/second/topic 雪"};
    listTenantsMock.mockResolvedValue(ok(TENANTS));listNamespacesMock.mockResolvedValue(ok(NAMESPACES));listTopicsMock.mockResolvedValue(ok({...TOPIC_PAGE,items:[TOPIC,second],total:2}));
    getTopicDetailObserveMock.mockImplementation((_id,_tenant,_ns,topic)=>Promise.resolve(ok({...DETAIL,topic})));
    function Fixture(){const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{initialDestination:"explorer",persist:false,explorerAutoRefreshMs:0});return <><button onClick={()=>workspace.setDestination("dashboard")}>Leave</button><button onClick={()=>workspace.setDestination("explorer")}>Return</button>{workspace.destination==="explorer"?<BrokerTopicsTab connectionId={CONNECTION.id} workspace={workspace}/>:<div>Other destination</div>}</>;}
    render(<Fixture/>);await user.click(await screen.findByRole("button",{name:"Expand public"}));await user.click(await screen.findByRole("button",{name:"Expand default"}));
    await user.click(await screen.findByRole("treeitem",{name:TOPIC.shortName}));await waitFor(()=>expect(within(screen.getByRole("tabpanel",{name:TOPIC.fullName})).getByRole("heading",{name:"Stats"})).toBeInTheDocument());
    await user.click(screen.getByRole("treeitem",{name:second.shortName}));await waitFor(()=>expect(within(screen.getByRole("tabpanel",{name:second.fullName})).getByRole("heading",{name:"Stats"})).toBeInTheDocument());
    expect(within(screen.getByRole("tablist",{name:"Open topics"})).getAllByRole("tab")).toHaveLength(2);expect(screen.getAllByRole("treeitem").filter(el=>el.getAttribute("aria-selected")==="true")).toHaveLength(1);
    await user.click(screen.getByRole("tab",{name:TOPIC.fullName}));expect(within(screen.getByRole("tabpanel",{name:TOPIC.fullName})).getByRole("heading",{name:"Stats"})).toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:`Actions for ${TOPIC.fullName}`}));await user.click(screen.getByRole("menuitem",{name:"Add favorite"}));expect(screen.getByText(/Favorites.*1/)).toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"Leave"}));await user.click(screen.getByRole("button",{name:"Return"}));expect(screen.getByRole("tabpanel",{name:TOPIC.fullName})).toHaveAttribute("data-broker-inspector-topic",TOPIC.fullName);expect(screen.getByRole("button",{name:"Collapse public"})).toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:`Close ${second.fullName}`}));expect(screen.queryByRole("tab",{name:second.fullName})).not.toBeInTheDocument();expect(screen.getByRole("tabpanel",{name:TOPIC.fullName})).toBeInTheDocument();await waitFor(()=>expect(document.activeElement).toBe(screen.getByRole("tab",{name:TOPIC.fullName})));
  });

  it("hands verified jump observation into the single Inspector without duplicate basic reads",async()=>{
    const user=userEvent.setup();listTenantsMock.mockResolvedValue(ok(TENANTS));getTopicDetailObserveMock.mockResolvedValue(ok({...DETAIL,topic:TOPIC.shortName}));
    function Fixture(){const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{initialDestination:"explorer",persist:false,explorerAutoRefreshMs:0});return <BrokerTopicsTab connectionId={CONNECTION.id} workspace={workspace}/>;}
    render(<Fixture/>);await user.click(screen.getByRole("button",{name:"Open topic…"}));await user.type(screen.getByRole("textbox",{name:"Full topic name"}),TOPIC.fullName);await user.click(screen.getByRole("button",{name:"Open"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);expect(screen.getByRole("tabpanel",{name:TOPIC.fullName})).toBeInTheDocument();
  });

  it("virtualizes parent hierarchy and keeps expansion separate from selection and keyboard focus",async()=>{
    const user=userEvent.setup();listTenantsMock.mockResolvedValue(ok(Array.from({length:700},(_,i)=>({name:`tenant-${i}`}))));render(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={0}/>);
    await screen.findByRole("treeitem",{name:"tenant-0"});expect(screen.getAllByRole("treeitem").length).toBeLessThan(30);expect(listNamespacesMock).not.toHaveBeenCalled();
    const first=screen.getByRole("treeitem",{name:"tenant-0"});await user.click(first);expect(listNamespacesMock).not.toHaveBeenCalled();
    listNamespacesMock.mockResolvedValue(ok([{tenant:"tenant-0",name:"default",full:"tenant-0/default"}]));fireEvent.keyDown(first,{key:"ArrowRight"});await screen.findByRole("treeitem",{name:"default"});
    await user.click(screen.getByRole("treeitem",{name:"default"}));expect(listTopicsMock).not.toHaveBeenCalled();expect(screen.getByRole("searchbox",{name:"Search topics"})).toBeEnabled();
    fireEvent.keyDown(screen.getByRole("treeitem",{name:"default"}),{key:"ArrowLeft"});await waitFor(()=>expect(document.activeElement).toHaveAttribute("aria-label","tenant-0"));
  });
  it("topic menus rove, copy exact opaque names, restore focus and hand an observed target into Playground",async()=>{
    const user=userEvent.setup();const clipboard=vi.fn().mockResolvedValue(undefined);Object.defineProperty(navigator,"clipboard",{configurable:true,value:{writeText:clipboard}});
    listTenantsMock.mockResolvedValue(ok(TENANTS));listNamespacesMock.mockResolvedValue(ok(NAMESPACES));listTopicsMock.mockResolvedValue(ok(TOPIC_PAGE));getTopicDetailObserveMock.mockResolvedValue(ok(DETAIL));
    function Fixture(){const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{initialDestination:"explorer",persist:false,explorerAutoRefreshMs:0});return workspace.destination==="explorer"?<BrokerTopicsTab connectionId={CONNECTION.id} workspace={workspace}/>:<div role="status">Playground target: {workspace.playgroundTarget?.fullName}</div>;}
    render(<Fixture/>);await user.click(await screen.findByRole("button",{name:"Expand public"}));await user.click(await screen.findByRole("button",{name:"Expand default"}));await user.click(await screen.findByRole("treeitem",{name:TOPIC.shortName}));await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    const trigger=screen.getByRole("button",{name:`Actions for ${TOPIC.fullName}`});await user.click(trigger);expect(document.activeElement).toHaveTextContent("Copy full topic name");fireEvent.keyDown(document.activeElement!,{key:"End"});expect(document.activeElement).toHaveTextContent("Close topic");fireEvent.keyDown(document.activeElement!,{key:"Escape"});expect(document.activeElement).toBe(trigger);
    await user.click(trigger);await user.click(screen.getByRole("menuitem",{name:"Copy full topic name"}));await waitFor(()=>expect(clipboard).toHaveBeenCalledWith(TOPIC.fullName));await waitFor(()=>expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await user.click(trigger);await user.click(screen.getByRole("menuitem",{name:"Open in Playground"}));await waitFor(()=>expect(screen.getByRole("status")).toHaveTextContent(TOPIC.fullName));
  });

  it("polls only the active exact topic while another tab stays inactive",async()=>{
    const user=userEvent.setup();const second={...TOPIC,fullName:"persistent://public/default/second",shortName:"second"};listTenantsMock.mockResolvedValue(ok(TENANTS));listNamespacesMock.mockResolvedValue(ok(NAMESPACES));listTopicsMock.mockResolvedValue(ok({...TOPIC_PAGE,items:[TOPIC,second],total:2}));getTopicDetailObserveMock.mockImplementation((_id,_t,_ns,topic)=>Promise.resolve(ok({...DETAIL,topic})));
    function Fixture(){const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{initialDestination:"explorer",persist:false,explorerAutoRefreshMs:0});return <BrokerTopicsTab connectionId={CONNECTION.id} workspace={workspace}/>;}
    render(<Fixture/>);await user.click(await screen.findByRole("button",{name:"Expand public"}));await user.click(await screen.findByRole("button",{name:"Expand default"}));await user.click(await screen.findByRole("treeitem",{name:TOPIC.shortName}));await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");await user.click(screen.getByRole("treeitem",{name:second.shortName}));await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await waitFor(()=>expect(screen.getByRole("tabpanel",{name:second.fullName})).toHaveTextContent("anti_addiction_deposit_limit_fpmsnt"));
    getTopicDetailObserveMock.mockClear();vi.useFakeTimers();try{
      // Register the newly active owner's timer under the fake clock. Timers
      // created before useFakeTimers are native timers, not measured here.
      await act(async()=>{fireEvent.click(screen.getByRole("tab",{name:TOPIC.fullName}));});
      await act(async()=>{fireEvent.click(screen.getByRole("tab",{name:second.fullName}));});
      getTopicDetailObserveMock.mockClear();await act(async()=>{await vi.advanceTimersByTimeAsync(10_000);});expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);expect(getTopicDetailObserveMock).toHaveBeenCalledWith("conn-1","public","default","second",true,expect.any(Object));}finally{vi.useRealTimers();}
  });
  it("workspace-owned Inspector makes one detail IPC and preserves it across a destination remount", async () => {
    const user = userEvent.setup();
    listTenantsMock.mockResolvedValue(ok(TENANTS));
    listNamespacesMock.mockResolvedValue(ok(NAMESPACES));
    listTopicsMock.mockResolvedValue(ok(TOPIC_PAGE));
    getTopicDetailObserveMock.mockResolvedValue(ok(DETAIL));
    function WorkspaceFixture() {
      const workspace = useBrokerWorkspace({ connections: [CONNECTION], activeId: CONNECTION.id, state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() });
      return <><button onClick={() => workspace.setDestination("explorer")}>Open Explorer</button><button onClick={() => workspace.setDestination("dashboard")}>Open Dashboard</button>
        {workspace.destination === "explorer" && <BrokerTopicsTab connectionId={CONNECTION.id} environmentConnection={CONNECTION} environmentFingerprint={CONNECTION.environmentFingerprint} workspace={workspace} />}</>;
    }
    render(<WorkspaceFixture />);
    await user.click(screen.getByRole("button", { name: "Open Explorer" }));
    await user.click(await screen.findByRole("button", { name: "Expand public" }));
    await user.click(await screen.findByRole("button", { name: "Expand default" }));
    await user.click(await screen.findByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Open Dashboard" }));
    expect(screen.queryByText("anti_addiction_deposit_limit_fpmsnt")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Open Explorer" }));
    await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    expect(getTopicDetailObserveMock.mock.calls[1]?.[5]).toMatchObject({ latestSchema: false, namespacePolicies: false, partitionMetadata: false });
  });
  it("prompts for a namespace before any topic list is shown", async () => {
    listTenantsMock.mockResolvedValueOnce(ok(TENANTS));
    render(<BrokerTopicsTab connectionId="conn-1" />);
    await screen.findByRole("treeitem", { name: "public" });
    expect(screen.getByText(/Choose a tenant and namespace/i)).toBeInTheDocument();
  });

  it("the topology tree drives which namespace's topics are listed", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user);
    expect(listTopicsMock).toHaveBeenCalledWith(
      "conn-1",
      "public",
      "default",
      { offset: 0, limit: 25 },
      false,
    );
  });

  it("debounces full-topic search, resets to the first page, and supports slash focus", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user);
    vi.useFakeTimers();
    try {
      listTopicsMock.mockClear();
      listTopicsMock.mockResolvedValue(ok(TOPIC_PAGE));
      const search = screen.getByRole("searchbox", { name: "Search topics" });

      fireEvent.keyDown(window, { key: "/" });
      expect(document.activeElement).toBe(search);

      fireEvent.change(search, { target: { value: "persistent://public/default/fpms_topup" } });
      expect(listTopicsMock).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(49);
      });
      expect(listTopicsMock).not.toHaveBeenCalled();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(1);
        await Promise.resolve();
      });
      expect(listTopicsMock).toHaveBeenCalledWith(
        "conn-1",
        "public",
        "default",
        { offset: 0, limit: 25, search: "persistent://public/default/fpms_topup" },
        false,
      );

      await act(async () => {
        fireEvent.keyDown(search, { key: "Escape" });
      });
      expect(search).toHaveValue("");
      expect(document.activeElement).not.toBe(search);
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens a topic's detail pane on row click, with its real subscriptions", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user);

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getAllByText("fpms_topup")[0]);

    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    expect(screen.getByText("rg_deposit_accumulate_LOCAL")).toBeInTheDocument();
    expect(getTopicDetailObserveMock).toHaveBeenCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      expect.any(Object),
    );
  });

  // Non-negotiable 4: `TopicDetail.indeterminate` must reach the panel —
  // it is carried inside `detail` itself, never re-mapped, so this also
  // proves the whole object is passed through rather than a lossy subset.
  it("shows the topic detail's indeterminate checks, distinct from its anomalies", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user);

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));

    await screen.findByText(/Pulsar did not report blockedOnUnackedMsgs/);
    expect(screen.queryByText(/every anomaly check had enough data to run/i)).not.toBeInTheDocument();
  });

  it("previews before exporting a redacted diagnostic document through the native save boundary", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");

    exportDiagnosticsMock.mockResolvedValueOnce({
      path: "/tmp/pulsar-diagnostic.json",
      format: "json",
      bytes: 512,
      cancelled: false,
    });
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));

    expect(exportDiagnosticsMock).not.toHaveBeenCalled();
    await waitFor(() => expect(previewDiagnosticsMock).toHaveBeenCalledWith(expect.any(Object), "markdown"));
    expect(screen.getByRole("dialog")).toHaveTextContent(/preview redacted diagnostic/i);
    expect(screen.getByLabelText("Diagnostic preview")).toHaveTextContent(/Raw broker responses/i);
    expect(screen.getByRole("button", { name: "Save JSON" })).toBeDisabled();

    await user.click(within(screen.getByRole("dialog")).getByRole("tab", { name: "JSON" }));
    await waitFor(() => expect(previewDiagnosticsMock).toHaveBeenCalledWith(expect.any(Object), "json"));
    await user.click(screen.getByRole("button", { name: "Save JSON" }));

    await waitFor(() => expect(exportDiagnosticsMock).toHaveBeenCalledTimes(1));
    const [defaultName, document] = exportDiagnosticsMock.mock.calls[0] as [string, Record<string, unknown>];
    expect(defaultName).toContain("fpms_topup");
    expect(exportDiagnosticsMock.mock.calls[0][2]).toBe("json");
    expect(document).not.toHaveProperty("payload");
    expect(JSON.stringify(document)).not.toMatch(/secret|token|credential|authorization/i);
    expect(screen.getByText(/diagnostic exported/i)).toBeInTheDocument();
  });

  it("closes the diagnostic preview on cancel without entering the native save boundary", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));
    await waitFor(() => expect(previewDiagnosticsMock).toHaveBeenCalled());

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));

    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(exportDiagnosticsMock).not.toHaveBeenCalled();
  });

  it("keeps native cancellation and rejection visible inside the diagnostic preview", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));
    await waitFor(() => expect(previewDiagnosticsMock).toHaveBeenCalled());

    exportDiagnosticsMock.mockResolvedValueOnce({
      path: null,
      format: "markdown",
      bytes: 0,
      cancelled: true,
    });
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save Markdown" }));
    expect(await within(screen.getByRole("dialog")).findByText(/diagnostic export cancelled/i)).toBeInTheDocument();

    await user.click(within(screen.getByRole("dialog")).getByRole("tab", { name: "JSON" }));
    await waitFor(() => expect(previewDiagnosticsMock).toHaveBeenCalledWith(expect.any(Object), "json"));
    exportDiagnosticsMock.mockRejectedValueOnce(new Error("native save failed"));
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save JSON" }));
    expect(await within(screen.getByRole("dialog")).findByText("native save failed")).toBeInTheDocument();
  });

  it("uses the selected Markdown format and invalidates preview on connection change", async () => {
    const user = userEvent.setup();
    const view = await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));

    exportDiagnosticsMock.mockResolvedValueOnce({
      path: "/tmp/pulsar-diagnostic.md",
      format: "markdown",
      bytes: 512,
      cancelled: false,
    });
    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save Markdown" }));
    await waitFor(() => expect(exportDiagnosticsMock).toHaveBeenCalledTimes(1));
    expect(exportDiagnosticsMock.mock.calls[0][0]).toMatch(/\.md$/);
    expect(exportDiagnosticsMock.mock.calls[0][2]).toBe("markdown");

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getAllByText("fpms_topup")[0]);
    await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    view.rerender(
      <BrokerTopicsTab
        connectionId="conn-2"
        topicListAutoRefreshMs={0}
        environmentConnection={CONNECTION}
        environmentFingerprint="changed-fingerprint"
      />,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("does not open a diagnostic preview when environment identity is mismatched", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "different-fingerprint",
    });

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));

    expect(previewDiagnosticsMock).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByText(/identity is not aligned/i)).toBeInTheDocument();
  });

  it("drops a native preview response that resolves after the connection identity changes", async () => {
    const user = userEvent.setup();
    const view = await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    let resolvePreview: ((content: string) => void) | undefined;
    previewDiagnosticsMock.mockReturnValueOnce(new Promise<string>((resolve) => {
      resolvePreview = resolve;
    }));
    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));
    await waitFor(() => expect(previewDiagnosticsMock).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    view.rerender(
      <BrokerTopicsTab
        connectionId="conn-2"
        topicListAutoRefreshMs={0}
        environmentConnection={CONNECTION}
        environmentFingerprint="changed-fingerprint"
      />,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    await act(async () => {
      resolvePreview?.("stale preview must not be committed");
    });
    expect(screen.queryByText("stale preview must not be committed")).not.toBeInTheDocument();
  });

  it("invalidates a ready preview when the environment config revision changes before save", async () => {
    const user = userEvent.setup();
    const view = await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));
    await waitFor(() => expect(screen.getByLabelText("Diagnostic preview")).toHaveTextContent(/Raw broker responses/i));

    view.rerender(
      <BrokerTopicsTab
        connectionId="conn-1"
        topicListAutoRefreshMs={0}
        environmentConnection={{ ...CONNECTION, configVersion: 2 }}
        environmentFingerprint="fixture-fingerprint"
      />,
    );
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(exportDiagnosticsMock).not.toHaveBeenCalled();
  });

  it("rejects a preview when the diagnostic renderer contract version changes before save", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user, {
      topicListAutoRefreshMs: 0,
      environmentConnection: CONNECTION,
      environmentFingerprint: "fixture-fingerprint",
    });

    previewDiagnosticsMock.mockImplementationOnce((document: { exportVersion: string }) => {
      document.exportVersion = "phase-d-developer-v1-sanitizer-0-limits-0";
      return Promise.resolve("# Preview redacted diagnostic");
    });
    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");
    if(!screen.getByText("Topic actions").parentElement?.hasAttribute("open"))await user.click(screen.getByText("Topic actions"));
    await user.click(screen.getByRole("button", { name: "Preview diagnostic" }));
    await waitFor(() => expect(screen.getByLabelText("Diagnostic preview")).toHaveTextContent(/Preview redacted diagnostic/i));

    await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Save Markdown" }));

    expect(await screen.findByText(/preview expired/i)).toBeInTheDocument();
    expect(exportDiagnosticsMock).not.toHaveBeenCalled();
  });

  // Non-negotiable 5: every rate-bearing screen carries the delivery notice.
  // `TopicDetailPanel` renders it twice on purpose (once over its own stats,
  // once over `SubscriptionTable`'s `msgRateOut` column) — both must say so.
  it("carries the delivery-not-completion notice on the topic detail's stats", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user);

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));

    const notices = await screen.findAllByRole("note");
    expect(notices.length).toBeGreaterThan(0);
    for (const notice of notices) {
      expect(notice).toHaveTextContent(/delivered to a consumer/i);
    }
  });

  // Non-negotiable 2 + 3: a stale topic list still shows its rows AND a
  // notice, and `deriveTopicResult` (pinned directly in
  // `BrokerTopicsTab.test.tsx`) keeps every one of the envelope's warnings —
  // `DataTable`'s shared status region (pre-existing, out of this task's
  // scope) renders one generic "stale" notice rather than the individual
  // warning strings, the same as it always has for `ConnectionTable`.
  it("keeps a stale topic list's rows on screen, marked as stale, rather than blanking them", async () => {
    listTenantsMock.mockResolvedValueOnce(ok(TENANTS));
    const user = userEvent.setup();
    render(<BrokerTopicsTab connectionId="conn-1" />);
    await screen.findByRole("treeitem", { name: "public" });

    listNamespacesMock.mockResolvedValueOnce(ok(NAMESPACES));
    await user.click(screen.getByRole("button", { name: "Expand public" }));
    await screen.findByRole("treeitem", { name: "default" });

    listTopicsMock.mockResolvedValueOnce(
      ok(TOPIC_PAGE, {
        source: "cache",
        warnings: ["Cached topic list is 90000 ms old, past its freshness window.", "one entry was malformed"],
      }),
    );
    await user.click(screen.getByRole("button", { name: "Expand default" }));

    await screen.findByRole("treeitem",{name:"fpms_topup"});
    const tree = screen.getByRole("tree");
    expect(within(tree).getByText("fpms_topup")).toBeInTheDocument();
    await user.click(within(tree).getByRole("button",{name:"Details for default"}));expect(screen.getByRole("dialog",{name:"default resource details"})).toHaveTextContent("Cached topic list");
    expect(screen.getByRole("dialog",{name:"default resource details"})).toHaveTextContent("Needs refresh");
  });

  it("closes the detail pane and clears it on Close", async () => {
    const user = userEvent.setup();
    await navigateToTopics(user);

    getTopicDetailObserveMock.mockResolvedValueOnce(ok(DETAIL));
    await user.click(screen.getByRole("treeitem",{name:"fpms_topup"}));
    await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Subscriptions"}));await screen.findByText("anti_addiction_deposit_limit_fpmsnt");

    await user.click(screen.getByRole("button", { name: `Close ${TOPIC.fullName}` }));
    expect(screen.queryByText("anti_addiction_deposit_limit_fpmsnt")).not.toBeInTheDocument();
  });

  it("refreshes the selected topic page on a non-overlapping 60-second scheduler", async () => {
    const user = userEvent.setup();
    const view = await navigateToTopics(user, { topicListAutoRefreshMs: 0 });
    listTopicsMock.mockClear();
    vi.useFakeTimers();
    try {
      view.rerender(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={10} />);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(listTopicsMock).toHaveBeenCalledWith(
        "conn-1",
      "public",
      "default",
      { offset: 0, limit: 25 },
      true,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops automatic topic-list reads after an authentication or authorization failure", async () => {
    const user = userEvent.setup();
    const view = await navigateToTopics(user, { topicListAutoRefreshMs: 0 });
    listTopicsMock.mockReset();
    listTopicsMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-18T00:01:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "FORBIDDEN", message: "topic list access denied", retryable: false },
    });
    vi.useFakeTimers();
    try {
      view.rerender(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={10} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry an initial topic-list load after an authentication failure", async () => {
    vi.useFakeTimers();
    try {
      listTenantsMock.mockResolvedValueOnce(ok(TENANTS));
      listNamespacesMock.mockResolvedValueOnce(ok(NAMESPACES));
      listTopicsMock.mockResolvedValueOnce({
        data: undefined,
        source: "pulsar-admin-rest",
        observedAt: "2026-09-18T00:01:00.000Z",
        freshnessMs: 0,
        warnings: [],
        error: { code: "AUTHENTICATION_FAILED", message: "token expired", retryable: false },
      });
      render(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={10} />);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole("button", { name: "Expand public" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      fireEvent.click(screen.getByRole("button", { name: "Expand default" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(1);

      Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
      await act(async () => {
        window.dispatchEvent(new Event("offline"));
      });
      Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
      await act(async () => {
        window.dispatchEvent(new Event("online"));
        await Promise.resolve();
      });

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("restarts automatic topic polling after a successful manual refresh", async () => {
    const user = userEvent.setup();
    const view = await navigateToTopics(user, { topicListAutoRefreshMs: 0 });
    const recoveredTopic: TopicSummary = {
      ...TOPIC,
      fullName: "persistent://public/default/recovered_topic",
      shortName: "recovered_topic",
    };
    const recoveredPage: Page<TopicSummary> = { items: [recoveredTopic], total: 1, offset: 0, limit: 25 };
    listTopicsMock.mockReset();
    listTopicsMock
      .mockResolvedValueOnce({
        data: undefined,
        source: "pulsar-admin-rest",
        observedAt: "2026-09-18T00:01:00.000Z",
        freshnessMs: 0,
        warnings: [],
        error: { code: "FORBIDDEN", message: "access denied", retryable: false },
      })
      .mockResolvedValueOnce(ok(recoveredPage))
      .mockResolvedValueOnce(ok(TOPIC_PAGE));
    vi.useFakeTimers();
    try {
      view.rerender(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={10} />);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(1);

      fireEvent.click(screen.getByRole("button", { name: "Refresh topics" }));
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(screen.getByRole("treeitem",{name:"recovered_topic"})).toBeInTheDocument();

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(listTopicsMock).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops an in-flight topic-list response when the namespace changes offline", async () => {
    listTenantsMock.mockResolvedValueOnce(ok(TENANTS));
    render(<BrokerTopicsTab connectionId="conn-1" topicListAutoRefreshMs={0} />);
    await screen.findByRole("treeitem", { name: "public" });
    const namespaces: NamespaceSummary[] = [
      ...NAMESPACES,
      { tenant: "public", name: "orders", full: "public/orders" },
    ];
    listNamespacesMock.mockResolvedValueOnce(ok(namespaces));
    fireEvent.click(screen.getByRole("button", { name: "Expand public" }));
    await screen.findByRole("treeitem", { name: "default" });
    await screen.findByRole("treeitem", { name: "orders" });

    let resolveOldTopics!: (value: ResultEnvelope<Page<TopicSummary>>) => void;
    listTopicsMock.mockReturnValueOnce(
      new Promise<ResultEnvelope<Page<TopicSummary>>>((resolve) => {
        resolveOldTopics = resolve;
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Expand default" }));
    await waitFor(() => expect(listTopicsMock).toHaveBeenCalledTimes(1));

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    fireEvent.click(screen.getByRole("button", { name: "Expand orders" }));
    expect(screen.getByRole("treeitem", {name:"orders"})).toBeInTheDocument();
    expect(listTopicsMock).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(screen.queryByText("fpms_topup")).not.toBeInTheDocument());

    resolveOldTopics(ok(TOPIC_PAGE));
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByText("fpms_topup")).not.toBeInTheDocument();

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
  });
});


describe("six-section workspace Inspector",()=>{
  async function openInspector() {
    const user=userEvent.setup();await navigateToTopics(user,{topicListAutoRefreshMs:0,environmentConnection:CONNECTION});
    getTopicDetailObserveMock.mockResolvedValue(ok(DETAIL));await user.click(screen.getByRole("treeitem",{name:TOPIC.shortName}));
    await screen.findByRole("heading",{name:"Stats"});return user;
  }
  it("switches all six sections with roving keyboard focus and no extra basic reads",async()=>{
    const user=await openInspector();const overview=screen.getByRole("tab",{name:"Overview"});act(()=>overview.focus());
    fireEvent.keyDown(overview,{key:"ArrowRight"});expect(screen.getByRole("tab",{name:"Messages"})).toHaveFocus();
    expect(screen.getByText(/Message browsing is unavailable/i)).toBeInTheDocument();
    expect(screen.queryByRole("table",{name:/message/i})).not.toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"View subscriptions"}));
    expect(screen.getByText("anti_addiction_deposit_limit_fpmsnt")).toBeInTheDocument();
    await user.click(screen.getByRole("tab",{name:"Consumers"}));expect(screen.getByText(/subscription-scoped/i)).toBeInTheDocument();
    expect(screen.getByText(/No consumers attached/)).toBeInTheDocument();expect(screen.getByText(/Consumer list unknown/)).toBeInTheDocument();
    await user.click(screen.getByRole("tab",{name:"Metrics"}));expect(screen.getByText(/One observed sample/)).toBeInTheDocument();expect(screen.queryByRole("img",{name:/curve/i})).not.toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab",{name:"Metrics"}),{key:"End"});expect(screen.getByRole("tab",{name:"Configuration"})).toHaveFocus();
    expect(screen.getByRole("heading",{name:"Namespace Policies"})).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab",{name:"Configuration"}),{key:"Home"});expect(screen.getByRole("tab",{name:"Overview"})).toHaveFocus();
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
  });
  it("loads partitions only after explicit expansion and keeps raw provenance reachable",async()=>{
    const user=await openInspector();expect(getTopicDetailObserveMock.mock.calls[0][5].partitionMetadata).toBe(false);
    await user.click(screen.getByText("Ledger and cursors detail"));expect(screen.getByText("1:-1")).toBeInTheDocument();
    await user.click(screen.getByText("Producer detail"));expect(screen.getByRole("heading",{name:"Producers"})).toBeInTheDocument();
    await user.click(screen.getByText("Partition detail"));await waitFor(()=>expect(getTopicDetailObserveMock.mock.calls[1][5].partitionMetadata).toBe(true));
    await user.click(screen.getByText("Raw observation evidence"));expect(screen.getByText(/statsRequestScope/)).toBeInTheDocument();
  });
  it("validates an explicit decimal string before requesting a schema version",async()=>{
    const user=await openInspector();await user.click(screen.getByRole("tab",{name:"Configuration"}));
    const input=screen.getByRole("textbox",{name:"Specific schema version"});await user.type(input,"-1");await user.click(screen.getByRole("button",{name:"Observe version"}));
    expect(screen.getByRole("alert")).toHaveTextContent(/nonnegative decimal/);expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
    await user.clear(input);await user.type(input,"9007199254740993");await user.click(screen.getByRole("button",{name:"Observe version"}));
    await waitFor(()=>expect(getTopicDetailObserveMock.mock.calls[1][5].schemaVersion).toBe("9007199254740993"));
  });
});


describe("retained Inspector evidence",()=>{
  it("captures original envelope identity/time across Diagnostics and blocks export after configuration rotation",async()=>{
    const user=userEvent.setup();listTenantsMock.mockResolvedValue(ok(TENANTS));getTopicDetailObserveMock.mockResolvedValue(ok(DETAIL));
    function Fixture({connection}:{connection:BrokerConnection}){
      const workspace=useBrokerWorkspace({connections:[connection],activeId:connection.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{initialDestination:"explorer",persist:false,explorerAutoRefreshMs:0});
      return <><button onClick={()=>workspace.setDestination("explorer")}>Return Explorer</button>{workspace.destination==="explorer"?<BrokerTopicsTab connectionId={connection.id} workspace={workspace} environmentConnection={connection}/>:<BrokerCapturedDiagnostic workspace={workspace}/>}</>;
    }
    const view=render(<Fixture connection={CONNECTION}/>);await user.click(screen.getByRole("button",{name:"Open topic…"}));await user.type(screen.getByRole("textbox",{name:"Full topic name"}),TOPIC.fullName);await user.click(screen.getByRole("button",{name:"Open"}));await screen.findByRole("heading",{name:"Stats"});
    await user.click(screen.getByText("Topic actions"));await user.click(screen.getByRole("button",{name:"Open in Diagnostics"}));
    const captured=screen.getByRole("region",{name:"Captured topic diagnostic"});expect(captured).toHaveTextContent(TOPIC.fullName);expect(captured).toHaveTextContent("configuration 1");expect(captured).toHaveTextContent("2026-09-16T00:00:00.000Z");
    view.rerender(<Fixture connection={{...CONNECTION,configVersion:2}}/>);expect(captured).toHaveTextContent("configuration 1");expect(captured).toHaveTextContent(/Export is blocked/);
    await user.click(screen.getByRole("button",{name:"Preview diagnostic"}));await screen.findByLabelText("Diagnostic preview");await waitFor(()=>expect(screen.getByRole("button",{name:"Save Markdown"})).toBeEnabled());
    await user.click(screen.getByRole("button",{name:"Save Markdown"}));expect(exportDiagnosticsMock).not.toHaveBeenCalled();expect(await screen.findByText(/preview expired/)).toBeInTheDocument();
    await user.click(screen.getByRole("button",{name:"Return Explorer"}));await user.click(screen.getByRole("button",{name:"Open topic…"}));await user.clear(screen.getByRole("textbox",{name:"Full topic name"}));await user.type(screen.getByRole("textbox",{name:"Full topic name"}),TOPIC.fullName);await user.click(screen.getByRole("button",{name:"Open"}));await screen.findByRole("heading",{name:"Stats"});
    await user.click(screen.getByText("Topic actions"));await user.click(screen.getByRole("button",{name:"Open in Diagnostics"}));expect(screen.getByRole("region",{name:"Captured topic diagnostic"})).toHaveTextContent("configuration 2");
    await user.click(screen.getByRole("button",{name:"Preview diagnostic"}));await waitFor(()=>expect(screen.getByRole("button",{name:"Save Markdown"})).toBeEnabled());exportDiagnosticsMock.mockResolvedValueOnce({cancelled:true,path:null,bytes:0,format:"markdown"});await user.click(screen.getByRole("button",{name:"Save Markdown"}));expect(await within(screen.getByRole("dialog")).findByText(/export cancelled/)).toBeInTheDocument();expect(exportDiagnosticsMock.mock.calls[0][1].environment.configVersion).toBe(2);
  });
  it("accumulates actual owner samples while Metrics is unmounted and does not read from Messages",async()=>{
    const user=userEvent.setup();let index=0;listTenantsMock.mockResolvedValue(ok(TENANTS));getTopicDetailObserveMock.mockImplementation(()=>Promise.resolve(ok(DETAIL,{observedAt:`2026-10-14T00:00:${String(index++*10).padStart(2,"0")}.000Z`})));
    function Fixture(){const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{initialDestination:"explorer",persist:false,explorerAutoRefreshMs:0});return <BrokerTopicsTab connectionId={CONNECTION.id} workspace={workspace}/>;}
    render(<Fixture/>);await user.click(screen.getByRole("button",{name:"Open topic…"}));await user.type(screen.getByRole("textbox",{name:"Full topic name"}),TOPIC.fullName);await user.click(screen.getByRole("button",{name:"Open"}));await screen.findByRole("heading",{name:"Stats"});
    await user.click(screen.getByRole("button",{name:"Refresh"}));await waitFor(()=>expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));await waitFor(()=>expect(screen.queryByTestId("topic-refresh-status")).not.toBeInTheDocument());
    await user.click(screen.getByRole("tab",{name:"Configuration"}));await user.click(screen.getByRole("button",{name:"Refresh"}));await waitFor(()=>expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3));await waitFor(()=>expect(screen.queryByTestId("topic-refresh-status")).not.toBeInTheDocument());
    await user.click(screen.getByRole("tab",{name:"Metrics"}));expect(within(screen.getByRole("table",{name:"Metric samples"})).getAllByRole("row")).toHaveLength(4);expect(screen.getByRole("img",{name:"Inbound message rate curve"})).toBeInTheDocument();
    await user.click(screen.getByRole("tab",{name:"Messages"}));expect(screen.queryByRole("table")).not.toBeInTheDocument();expect(screen.queryByText(/sample message/i)).not.toBeInTheDocument();expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);
    await user.click(screen.getByRole("button",{name:"Open in Playground"}));expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);
  });
  it("preserves excluded and unknown consumer observations in the standalone Consumers section",async()=>{
    const user=userEvent.setup();await navigateToTopics(user,{topicListAutoRefreshMs:0});getTopicDetailObserveMock.mockResolvedValue(ok({...DETAIL,stats:{...DETAIL.stats,statsRequestScope:{...SHIPPED_SCOPE,excludeConsumers:true}}}));
    await user.click(screen.getByRole("treeitem",{name:TOPIC.shortName}));await screen.findByRole("heading",{name:"Stats"});await user.click(screen.getByRole("tab",{name:"Consumers"}));
    expect(screen.getByText(/excluded consumer detail/)).toBeInTheDocument();expect(screen.getByText(/Consumer list unknown/)).toBeInTheDocument();expect(screen.queryByText(/No consumers attached/)).not.toBeInTheDocument();
  });
});

it("does not inherit partition expansion when activating another exact Topic",async()=>{
  const user=userEvent.setup();const second={...TOPIC,shortName:"second",fullName:"persistent://public/default/second"};
  listTenantsMock.mockResolvedValue(ok(TENANTS));listNamespacesMock.mockResolvedValue(ok(NAMESPACES));listTopicsMock.mockResolvedValue(ok({...TOPIC_PAGE,items:[TOPIC,second],total:2}));getTopicDetailObserveMock.mockImplementation((_id,_tenant,_ns,topic)=>Promise.resolve(ok({...DETAIL,topic})));
  render(<BrokerTopicsTab connectionId={CONNECTION.id} environmentConnection={CONNECTION} topicListAutoRefreshMs={0}/>);
  await user.click(await screen.findByRole("button",{name:"Expand public"}));await user.click(await screen.findByRole("button",{name:"Expand default"}));await user.click(await screen.findByRole("treeitem",{name:TOPIC.shortName}));await screen.findByRole("heading",{name:"Stats"});
  await user.click(screen.getByText("Partition detail"));await waitFor(()=>expect(getTopicDetailObserveMock.mock.calls.some(call=>call[3]===TOPIC.shortName&&call[5].partitionMetadata)).toBe(true));
  await user.click(screen.getByRole("treeitem",{name:second.shortName}));await waitFor(()=>expect(screen.getByRole("tabpanel",{name:second.fullName})).toBeInTheDocument());await screen.findByRole("heading",{name:"Stats"});
  expect(getTopicDetailObserveMock.mock.calls.filter(call=>call[3]===second.shortName).every(call=>call[5].partitionMetadata===false)).toBe(true);
});

it("gives separately rendered active panels unique IDs and exact tab control references",async()=>{
  const user=userEvent.setup();listTenantsMock.mockResolvedValue(ok(TENANTS));getTopicDetailObserveMock.mockResolvedValue(ok(DETAIL));
  function Instance({name}:{name:string}){const workspace=useBrokerWorkspace({connections:[CONNECTION],activeId:CONNECTION.id,state:"ready",setActive:vi.fn(),save:vi.fn(),remove:vi.fn(),test:vi.fn()},{persist:false,explorerAutoRefreshMs:0});return <section aria-label={`Workspace ${name}`}><button onClick={()=>workspace.openTopic({...TOPIC,connectionId:CONNECTION.id,configVersion:CONNECTION.configVersion,environmentFingerprint:CONNECTION.environmentFingerprint})}>Inspect instance {name}</button><BrokerTopicTabs workspace={workspace}/><BrokerTopicInspector workspace={workspace}/></section>;}
  render(<><Instance name="A"/><Instance name="B"/></>);await user.click(screen.getByRole("button",{name:"Inspect instance A"}));await user.click(screen.getByRole("button",{name:"Inspect instance B"}));
  const a=within(screen.getByRole("region",{name:"Workspace A"})),b=within(screen.getByRole("region",{name:"Workspace B"}));await a.findByRole("heading",{name:"Stats"});await b.findByRole("heading",{name:"Stats"});
  const panelA=a.getByRole("tabpanel",{name:TOPIC.fullName}),panelB=b.getByRole("tabpanel",{name:TOPIC.fullName});expect(panelA.id).not.toBe(panelB.id);expect(a.getByRole("tab",{name:TOPIC.fullName})).toHaveAttribute("aria-controls",panelA.id);expect(b.getByRole("tab",{name:TOPIC.fullName})).toHaveAttribute("aria-controls",panelB.id);
});
