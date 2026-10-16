import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { BrokerConnection, Page, ResultEnvelope, TopicSummary } from "@penguin/broker-contracts";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { BrokerRuntimeCache } from "@/lib/broker-workspace";
import { useBrokerExplorer } from "../useBrokerExplorer";
const m = vi.hoisted(() => ({ tenants: vi.fn(), namespaces: vi.fn(), topics: vi.fn(), nonpersistent: vi.fn(), detail: vi.fn() }));
vi.mock("@/lib/broker-client", () => ({ listTenants: m.tenants, listNamespaces: m.namespaces, listTopics: m.topics, listNonPersistentTopics: m.nonpersistent, getTopicDetailObserve: m.detail }));
const c = { id: "A", configVersion: 1, environmentFingerprint: "fA", capabilities: null } as BrokerConnection;
const ok = <T,>(data: T): ResultEnvelope<T> => ({ data, source: "pulsar-admin-rest", observedAt: "2026-10-14T00:00:00Z", freshnessMs: 0, warnings: [] });
const topic = (tenant = "a", name = "orders"): TopicSummary => ({ fullName: `persistent://${tenant}/default/${name}`, shortName: name, tenant, namespace: "default", persistent: true, partitions: 0, partitionNames: [] });
const page = (tenant = "a", name = "orders", offset = 0, total = 1): Page<TopicSummary> => ({ items: [topic(tenant,name)], total, offset, limit: 25 });
beforeEach(() => { resetBrokerPollingBudgetForTests(); vi.clearAllMocks(); m.tenants.mockResolvedValue(ok([{name:"a"},{name:"b"}])); m.namespaces.mockImplementation((_id, tenant) => Promise.resolve(ok([{tenant, name:"default", full:`${tenant}/default` }]))); m.topics.mockImplementation((_id, tenant) => Promise.resolve(ok(page(tenant)))); });
const start = (enabled=true) => renderHook(() => useBrokerExplorer(c, new BrokerRuntimeCache(), { enabled, autoRefreshMs: 0 }));
it("reads only visible expanded branches and isolates concurrent tenant errors", async () => {
 const {result} = start(); act(() => result.current.setVisibleBranches(["tenants"])); await waitFor(() => expect(result.current.tenants.envelope?.data).toHaveLength(2));
 expect(m.namespaces).not.toHaveBeenCalled(); expect(m.topics).not.toHaveBeenCalled();
 act(() => { result.current.toggleTenant("a"); result.current.toggleTenant("b"); result.current.setVisibleBranches(["tenants",result.current.namespaceKey("a"),result.current.namespaceKey("b")]); });
 await waitFor(() => expect(m.namespaces).toHaveBeenCalledTimes(2));
 m.topics.mockImplementation((_id, tenant) => Promise.resolve(tenant==="a" ? {...ok(undefined),error:{code:"FORBIDDEN",message:"namespace denied",retryable:false}} : ok(page("b"))));
 act(() => { result.current.toggleNamespace("a","default"); result.current.toggleNamespace("b","default"); result.current.setVisibleBranches(["tenants", result.current.topicKey("a","default"), result.current.topicKey("b","default")]); });
 await waitFor(() => expect(result.current.topicBranch("a","default").state).toBe("error"));
 expect(result.current.topicBranch("b","default").envelope?.data?.items[0].tenant).toBe("b");
});
it("search resets server pagination and rejects a late previous query", async () => {
 const {result}=start(); act(() => {result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setVisibleBranches([result.current.topicKey("a","default")]);});
 await waitFor(()=>expect(m.topics).toHaveBeenCalledTimes(1));
 let resolveOld!: (v:ResultEnvelope<Page<TopicSummary>>)=>void; m.topics.mockReturnValueOnce(new Promise(r=>{resolveOld=r;}));
 act(()=>result.current.setSearch("a","default","old")); await waitFor(()=>expect(m.topics).toHaveBeenCalledTimes(2));
 m.topics.mockResolvedValueOnce(ok(page("a","new",0,60))); act(()=>result.current.setSearch("a","default","new"));
 await waitFor(()=>expect(result.current.topicBranch("a","default").envelope?.data?.items[0].shortName).toBe("new"));
 await act(async()=>resolveOld(ok(page("a","old")))); expect(result.current.topicBranch("a","default").envelope?.data?.items[0].shortName).toBe("new");
 m.topics.mockResolvedValueOnce(ok(page("a","page2",25,60))); act(()=>result.current.loadMore("a","default"));
 await waitFor(()=>expect(m.topics).toHaveBeenLastCalledWith("A","a","default",{offset:25,limit:25,search:"new"},false));
});
it("hidden, collapsed or merely restored branches issue no bulk reads", async()=>{
 const {result}=start(false);act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setVisibleBranches(["tenants",result.current.topicKey("a","default")]);}); await act(async()=>{});expect(m.tenants).not.toHaveBeenCalled();expect(m.topics).not.toHaveBeenCalled();
});
it("full-name jump verifies an opaque topic and preserves its exact bytes",async()=>{
 const {result}=start(); const full="non-persistent://a/default/a/b %2F?#雪";m.detail.mockResolvedValue(ok({topic:"a/b %2F?#雪",stats:{msgRateIn:0,msgRateOut:0,msgInCounter:"0",msgOutCounter:"0"},observe:{}}));
 let ref;await act(async()=>{ref=await result.current.verifyFullName(full);});expect(ref).toMatchObject({fullName:full,shortName:"a/b %2F?#雪",persistent:false});expect(m.detail).toHaveBeenCalledWith("A","a","default","a/b %2F?#雪",false,expect.any(Object));
});
it.each(["NOT_FOUND","FORBIDDEN"])("jump reports %s without opening or fabricating resources",async(code)=>{
 const {result}=start();m.detail.mockResolvedValue({...ok(undefined),error:{code,message:code,retryable:false}});await expect(result.current.verifyFullName("persistent://a/default/x")).rejects.toThrow(code);expect(result.current.observedTopics).toEqual([]);
});
it("jump rejects a mismatched actual response identity",async()=>{const {result}=start();m.detail.mockResolvedValue(ok({topic:"wrong"}));await expect(result.current.verifyFullName("persistent://a/default/x")).rejects.toThrow(/identity/i);});
it("non-persistent listing requires actual operation capability evidence",async()=>{
 const {result}=start();act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setDomain("a","default",false);result.current.setVisibleBranches([result.current.topicKey("a","default",false)]);});await act(async()=>{});expect(m.nonpersistent).not.toHaveBeenCalled();expect(result.current.topicBranch("a","default",false).state).toBe("notMeasured");
});

it("preserves bounded rolling pages while navigating beyond 100 and back",async()=>{
 const runtime=new BrokerRuntimeCache();m.topics.mockImplementation((_id,tenant,_ns,q)=>Promise.resolve(ok({...page(tenant,`offset-${q.offset}`,q.offset,300),items:Array.from({length:25},(_,i)=>topic(tenant,`topic-${q.offset+i}`))})));
 const {result}=renderHook(()=>useBrokerExplorer(c,runtime,{enabled:true,autoRefreshMs:0}));act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setVisibleBranches([result.current.topicKey("a","default")]);});
 await waitFor(()=>expect(result.current.topicBranch("a","default").state).toBe("ready"));
 for(let n=1;n<=5;n++){act(()=>result.current.loadMore("a","default"));await waitFor(()=>expect(result.current.topicBranch("a","default").envelope?.data?.offset).toBe(n*25));}
 const pages=result.current.topicPages("a","default");expect(pages.flatMap(p=>p.envelope?.data?.items??[])).toHaveLength(100);expect(pages[0].envelope?.data?.offset).toBe(50);
 act(()=>result.current.previousPage("a","default"));await waitFor(()=>expect(result.current.topicBranch("a","default").envelope?.data?.offset).toBe(100));
 act(()=>result.current.setSearch("a","default","topic-299"));await waitFor(()=>expect(m.topics).toHaveBeenLastCalledWith("A","a","default",{offset:0,limit:25,search:"topic-299"},false));
});
it("uses exactly four coordinator slots and never starts collapsed queued reads",async()=>{
 const releases:Array<()=>void>=[];m.topics.mockImplementation((_id,tenant)=>new Promise(resolve=>releases.push(()=>resolve(ok(page(tenant))))));
 const runtime=new BrokerRuntimeCache();const {result}=renderHook(()=>useBrokerExplorer(c,runtime,{enabled:true,autoRefreshMs:0}));
 act(()=>{for(let i=0;i<6;i++){result.current.toggleTenant(`t${i}`);result.current.toggleNamespace(`t${i}`,"default");}result.current.setVisibleBranches(Array.from({length:6},(_,i)=>result.current.topicKey(`t${i}`,"default")));});
 await waitFor(()=>expect(m.topics).toHaveBeenCalledTimes(4));act(()=>result.current.toggleNamespace("t5","default"));
 await act(async()=>{releases[0]();});await waitFor(()=>expect(m.topics).toHaveBeenCalledTimes(5));
 await act(async()=>{for(const release of releases.slice(1))release();});expect(m.topics).toHaveBeenCalledTimes(5);
});
it("retains full non-persistent availability and bounded actual page provenance",async()=>{
 const conn={...c,capabilities:{brokerVersion:"4-fixture",observeOperations:[{operationId:"listNonPersistentTopics",supported:true}]}} as BrokerConnection;
 m.nonpersistent.mockResolvedValue(ok({status:"known",freshness:"live",observedAt:"2026-10-14T01:00:00Z",value:Array.from({length:80},(_,i)=>`non-persistent://a/default/n-${i}`)}));
 const runtime=new BrokerRuntimeCache();const {result}=renderHook(()=>useBrokerExplorer(conn,runtime,{enabled:true,autoRefreshMs:0}));
 act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setDomain("a","default",false);result.current.setVisibleBranches([result.current.topicKey("a","default",false)]);});
 await waitFor(()=>expect(result.current.topicBranch("a","default",false).state).toBe("ready"));const branch=result.current.topicBranch("a","default",false);expect(branch.envelope?.data?.items).toHaveLength(25);expect(branch.observedTotal).toBe(80);expect(branch.nonPersistentObservation).toMatchObject({status:"known",freshness:"live",observedAt:"2026-10-14T01:00:00Z"});expect(m.nonpersistent).toHaveBeenCalledWith("A","a","default",true,"4-fixture");
 m.nonpersistent.mockResolvedValue(ok({status:"forbidden",reason:"domain denied"}));act(()=>result.current.refresh(result.current.topicKey("a","default",false)));await waitFor(()=>expect(result.current.topicBranch("a","default",false).state).toBe("stale"));expect(result.current.topicBranch("a","default",false).nonPersistentObservation).toEqual({status:"forbidden",reason:"domain denied"});
});
it("excludes mismatched persistent domain rows with original envelope evidence",async()=>{
 const invalid={...topic(),persistent:false,fullName:"non-persistent://a/default/orders"};m.topics.mockResolvedValue(ok({items:[invalid],total:1,offset:0,limit:25}));const {result}=start();act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setVisibleBranches([result.current.topicKey("a","default")]);});
 await waitFor(()=>expect(result.current.topicBranch("a","default").state).toBe("stale"));expect(result.current.observedTopics).toEqual([]);expect(result.current.topicBranch("a","default").upstreamEnvelope?.data?.items).toEqual([invalid]);expect(result.current.topicBranch("a","default").error).toMatch(/domain/);
});

it("bounds unpaged parent observations and exposes truthful navigation windows",async()=>{
 m.tenants.mockResolvedValue(ok(Array.from({length:700},(_,i)=>({name:`tenant-${i}`}))));const runtime=new BrokerRuntimeCache();const {result}=renderHook(()=>useBrokerExplorer(c,runtime,{enabled:true,autoRefreshMs:0}));act(()=>result.current.setVisibleBranches(["tenants"]));
 await waitFor(()=>expect(result.current.tenants.envelope?.data).toHaveLength(250));expect(result.current.tenants.parentWindow).toEqual({offset:0,limit:250,total:700});
 act(()=>result.current.pageParent("tenants",250));await waitFor(()=>expect(result.current.tenants.envelope?.data?.[0].name).toBe("tenant-250"));expect(result.current.tenants.parentWindow).toEqual({offset:250,limit:250,total:700});
});

it("current withdrawn capability supersedes a retained non-persistent snapshot",async()=>{
 const supported={...c,capabilities:{observeOperations:[{operationId:"listNonPersistentTopics",supported:true}]}} as BrokerConnection;
 const unsupported={...supported,capabilities:{observeOperations:[{operationId:"listNonPersistentTopics",supported:false,reason:"current probe denied"}]}} as BrokerConnection;
 m.nonpersistent.mockResolvedValue(ok({status:"known",freshness:"live",observedAt:"2026-10-14T01:00:00Z",value:["non-persistent://a/default/n"]}));
 const runtime=new BrokerRuntimeCache();const {result,rerender}=renderHook(({connection})=>useBrokerExplorer(connection,runtime,{enabled:true,autoRefreshMs:0}),{initialProps:{connection:supported}});
 act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setDomain("a","default",false);result.current.setVisibleBranches([result.current.topicKey("a","default",false)]);});
 await waitFor(()=>expect(result.current.topicBranch("a","default",false).state).toBe("ready"));rerender({connection:unsupported});
 expect(result.current.topicBranch("a","default",false).state).toBe("unsupported");expect(result.current.topicBranch("a","default",false).error).toMatch(/current probe denied/);
 act(()=>result.current.refresh(result.current.topicKey("a","default",false)));await act(async()=>{});expect(m.nonpersistent).toHaveBeenCalledTimes(1);
});

it("retires a non-persistent read when capability is withdrawn before its reply",async()=>{
 const supported={...c,capabilities:{observeOperations:[{operationId:"listNonPersistentTopics",supported:true}]}} as BrokerConnection;
 let reply!:(value:ResultEnvelope<unknown>)=>void;m.nonpersistent.mockReturnValue(new Promise(resolve=>{reply=resolve;}));
 const runtime=new BrokerRuntimeCache();const {result,rerender}=renderHook(({connection})=>useBrokerExplorer(connection,runtime,{enabled:true,autoRefreshMs:0}),{initialProps:{connection:supported}});
 act(()=>{result.current.toggleTenant("a");result.current.toggleNamespace("a","default");result.current.setDomain("a","default",false);result.current.setVisibleBranches([result.current.topicKey("a","default",false)]);});
 await waitFor(()=>expect(m.nonpersistent).toHaveBeenCalledTimes(1));rerender({connection:{...supported,capabilities:null}});
 await act(async()=>reply(ok({status:"known",freshness:"live",observedAt:"2026-10-14T01:00:00Z",value:["non-persistent://a/default/n"]})));
 expect(result.current.topicBranch("a","default",false).state).toBe("notMeasured");expect(result.current.topicBranch("a","default",false).envelope).toBeUndefined();expect(result.current.observedTopics).toEqual([]);
});

it("keeps one lifecycle notice separate from the original resource warning across repeated hides",async()=>{
 const runtime=new BrokerRuntimeCache();m.tenants.mockResolvedValue({...ok([{name:"a"}]),warnings:["Original resource warning."]});
 const {result,rerender}=renderHook(({enabled})=>useBrokerExplorer(c,runtime,{enabled,autoRefreshMs:0}),{initialProps:{enabled:true}});
 act(()=>result.current.setVisibleBranches(["tenants"]));await waitFor(()=>expect(result.current.tenants.envelope?.data).toHaveLength(1));
 const original=result.current.tenants.error;
 for(let i=0;i<3;i++){
  rerender({enabled:false});expect(result.current.tenants.error).toBe(original);expect(result.current.tenants.activityNotice).toBe("Explorer hidden; showing the original observation.");
  rerender({enabled:true});await act(async()=>{});
 }
 expect(m.tenants).toHaveBeenCalledTimes(1);
});
