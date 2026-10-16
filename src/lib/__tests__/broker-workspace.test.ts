import { describe, expect, it } from "vitest";
import { BrokerRuntimeCache, brokerTargetKey, emptyBrokerWorkspace, parseBrokerWorkspace, serializeBrokerWorkspace, reconcileBrokerWorkspace, parseBrokerFullTopicName } from "../broker-workspace";
import type { BrokerTopicRef } from "../broker-workspace";

const ref: BrokerTopicRef = { connectionId: "c", configVersion: 1, environmentFingerprint: "f", fullName: "persistent://public/default/a/b", tenant: "public", namespace: "default", shortName: "a/b", persistent: true };
describe("bounded workspace metadata", () => {
  it("isolates domains, revisions and opaque names without delimiter collisions", () => {
    expect(brokerTargetKey(ref)).not.toBe(brokerTargetKey({ ...ref, persistent: false }));
    expect(brokerTargetKey(ref)).not.toBe(brokerTargetKey({ ...ref, configVersion: 2 }));
    expect(brokerTargetKey({ ...ref, tenant: "a\u001fb", namespace: "c" })).not.toBe(brokerTargetKey({ ...ref, tenant: "a", namespace: "b\u001fc" }));
  });
  it("rejects invalid schema, oversized paths, malformed identities and nonfinite bounds", () => {
    expect(parseBrokerWorkspace('{"version":2}')).toEqual(emptyBrokerWorkspace());
    const metadata = emptyBrokerWorkspace();
    metadata.tabs = [{ target: { ...ref, shortName: "x".repeat(8193) }, section: "overview", scrollTop: 0 }];
    expect(parseBrokerWorkspace(JSON.stringify(metadata)).tabs).toEqual([]);
    metadata.tabs = [{ target: { ...ref, configVersion: -1 }, section: "overview", scrollTop: 0 }];
    expect(parseBrokerWorkspace(JSON.stringify(metadata)).tabs).toEqual([]);
    metadata.explorerWidth = Infinity;
    expect(parseBrokerWorkspace(JSON.stringify(metadata)).explorerWidth).toBe(236);
  });
  it("bounds lists and widths, removes missing/revised connections, whitelists serialized fields", () => {
    const metadata = emptyBrokerWorkspace();
    metadata.tabs = Array.from({ length: 30 }, (_, i) => ({ target: { ...ref, fullName: `${ref.fullName}${i}`, shortName: `a/b${i}` }, section: "overview", scrollTop: 0 }));
    metadata.recents = metadata.tabs.map(({ target }) => ({ target, lastOpenedAt: 1 }));
    metadata.favorites = metadata.tabs.map(({ target }) => target);
    metadata.explorerWidth = 900;
    const parsed = parseBrokerWorkspace(JSON.stringify(metadata));
    expect(parsed.tabs).toHaveLength(12); expect(parsed.explorerWidth).toBe(480);
    expect(reconcileBrokerWorkspace(parsed, []).tabs).toEqual([]);
    const revised = reconcileBrokerWorkspace(parsed, [{ id: "c", configVersion: 2, environmentFingerprint: "f" }]);
    expect(revised.tabs).toEqual([]); expect(revised.favorites).toEqual(parsed.favorites);
    const dirty = { ...parsed, payload: "private", confirmationToken: "token", evidence: {}, secret: "secret" };
    const persisted = JSON.parse(serializeBrokerWorkspace(dirty));
    expect(Object.keys(persisted).sort()).toEqual(["activeTabKey", "destination", "explorerWidth", "explorers", "favorites", "playgroundTarget", "recents", "tabs", "version"].sort());
    expect(Object.keys(persisted.tabs[0].target).sort()).toEqual(Object.keys(ref).sort());
    expect(persisted).not.toHaveProperty("payload"); expect(persisted).not.toHaveProperty("confirmationToken");
  });
  it("evicts runtime LRU slots independently of metadata and bounds branch memory", () => {
    const runtime = new BrokerRuntimeCache(2, 2);
    runtime.setTopic(ref, { marker: "A" });
    const b = { ...ref, fullName: "persistent://public/default/b", shortName: "b" };
    const c = { ...ref, fullName: "persistent://public/default/c", shortName: "c" };
    runtime.setTopic(b, { marker: "B" }); runtime.getTopic(ref);
    runtime.setTopic(c, { marker: "C" });
    expect(runtime.getTopic(b)).toBeUndefined(); expect(runtime.getTopic(ref)).toEqual({ marker: "A" });
    runtime.setBranch("one", { total: 1 }); runtime.setBranch("two", {}); runtime.setBranch("three", {});
    expect(runtime.getBranch("one")).toBeUndefined();
    runtime.prune([]); expect(runtime.getTopic(ref)).toBeUndefined();
  });
});

 it("restores bounded Explorer UI descriptors without runtime evidence", () => {
 const parsed = parseBrokerWorkspace(JSON.stringify({ ...emptyBrokerWorkspace(), explorers: [{identity:["A",1,"f"],expandedTenants:["public"],expandedNamespaces:[["public","default"]],queries:[{tenant:"public",namespace:"default",persistent:true,search:"orders",offset:25}],scrollTop:90,selectedNamespace:["public","default"],envelope:{data:"secret"}}] }));
 expect(parsed.explorers[0]).toMatchObject({expandedTenants:["public"],scrollTop:90,queries:[{offset:25,search:"orders"}]});
 expect(parsed.explorers[0]).not.toHaveProperty("envelope");
 });

it("full URI parsing preserves opaque bytes and rejects unsupported or incomplete targets",()=>{
 const conn={id:"c",configVersion:1,environmentFingerprint:"f"};const full="non-persistent://tenant/namespace/a/b %2F?#雪";
 expect(parseBrokerFullTopicName(conn,full)).toMatchObject({fullName:full,shortName:"a/b %2F?#雪",persistent:false});
 for(const value of ["http://tenant/ns/a","persistent:///ns/a","persistent://tenant//a","persistent://tenant/ns/","persistent://tenant/ns","/tenant/ns/a"])expect(parseBrokerFullTopicName(conn,value)).toBeNull();
});
it("bounds Explorer identity, parent, expansion and search metadata independently",()=>{
 const explorers=Array.from({length:20},(_,i)=>({identity:[`c${i}`,1,"f"],expandedTopics:Array.from({length:200},(_,j)=>`persistent://t/n/topic-${j}`),expandedTenants:Array.from({length:200},(_,j)=>`t-${j}`),expandedNamespaces:Array.from({length:200},(_,j)=>["t",`n-${j}`]),queries:Array.from({length:200},(_,j)=>({tenant:"t",namespace:`n-${j}`,persistent:true,offset:999999999,search:"search"})),parentOffsets:Array.from({length:200},(_,j)=>({branch:`b${j}`,offset:999999999})),scrollTop:Infinity}));
 const parsed=parseBrokerWorkspace(JSON.stringify({...emptyBrokerWorkspace(),explorers}));expect(parsed.explorers).toHaveLength(12);const ui=parsed.explorers[0];expect(ui.expandedTopics).toHaveLength(64);expect(ui.expandedTenants).toHaveLength(64);expect(ui.expandedNamespaces).toHaveLength(64);expect(ui.queries).toHaveLength(64);expect(ui.parentOffsets).toHaveLength(64);expect(ui.queries[0].search).toBe("search");expect(ui.scrollTop).toBe(0);
});
