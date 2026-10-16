import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { BrokerConnection } from "@penguin/broker-contracts";
import { useBrokerWorkspace } from "../useBrokerWorkspace";
import type { UseBrokerConnectionsResult } from "../useBrokerConnections";
import { withBrokerPollingSlot } from "@/lib/broker-polling";
import { defaultTopicObserve } from "@/test/broker-observe-fixtures";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
const mocks = vi.hoisted(() => ({ get: vi.fn(() => null), set: vi.fn(), detail: vi.fn() }));
vi.mock("@/lib/app-persistence", () => ({ getPersistedValue: mocks.get, setPersistedValue: mocks.set }));
vi.mock("@/lib/broker-client", () => ({ getTopicDetailObserve: mocks.detail }));
const a = { id: "A", configVersion: 1, environmentFingerprint: "fA", capabilities: null } as BrokerConnection;
const b = { ...a, id: "B", environmentFingerprint: "fB" };
const ref = (connection = a, topic = "orders"): BrokerTopicRef => ({ connectionId: connection.id, configVersion: connection.configVersion, environmentFingerprint: connection.environmentFingerprint, fullName: `persistent://public/default/${topic}`, tenant: "public", namespace: "default", shortName: topic, persistent: true });
const controller = (activeId: string): UseBrokerConnectionsResult => ({ connections: [a, b], activeId, state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() });
beforeEach(() => { vi.clearAllMocks(); mocks.detail.mockResolvedValue({ source: "pulsar-admin-rest", observedAt: "2026-10-14T00:00:00Z", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "denied", retryable: false } }); });
it("preserves scoped metadata and stopped auth across connection/destination switches", async () => {
  const { result, rerender } = renderHook(({ id }) => useBrokerWorkspace(controller(id)), { initialProps: { id: "A" } });
  act(() => result.current.openTopic(ref()));
  await waitFor(() => expect(result.current.inspector.state).toBe("error"));
  act(() => { result.current.setSection("consumers"); result.current.setScrollTop(123); result.current.toggleFavorite(ref()); result.current.setDestination("dashboard"); });
  rerender({ id: "B" });
  expect(result.current.tabs).toEqual([]);
  act(() => result.current.openTopic(ref(b)));
  await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(2));
  rerender({ id: "A" });
  await waitFor(() => expect(result.current.activeTopic?.connectionId).toBe("A"));
  expect(result.current.section).toBe("consumers"); expect(result.current.activeTab?.scrollTop).toBe(123);
  await act(async () => {});
  expect(mocks.detail).toHaveBeenCalledTimes(2); // A remains stopped; no remount auth bypass.
  expect(result.current.favorites).toEqual([ref()]);
  act(() => result.current.inspector.refresh());
  await waitFor(() => expect(mocks.detail).toHaveBeenCalledTimes(3));
  const persisted = JSON.parse(mocks.set.mock.calls.at(-1)![1]);
  expect(persisted.activeTabKey === brokerTargetKey(ref()) || persisted.activeTabKey === brokerTargetKey(ref(b))).toBe(true);
  expect(persisted).not.toHaveProperty("runtime"); expect(persisted).not.toHaveProperty("inspector");
});
it("bounds tabs and recents, rejects another connection target and clears closed runtime slots", async () => {
  const { result } = renderHook(() => useBrokerWorkspace(controller("A")));
  act(() => result.current.openTopic(ref(b)));
  expect(result.current.tabs).toEqual([]);
  act(() => { for (let i = 0; i < 65; i++) result.current.openTopic(ref(a, `topic-${i}`)); });
  expect(result.current.tabs).toHaveLength(12); expect(result.current.recents).toHaveLength(50);
  await waitFor(() => expect(result.current.inspector.state).toBe("error"));
  const current = result.current.activeTopic!;
  expect(result.current.runtime.getTopic(current)).toBeDefined();
  act(() => result.current.closeTabs("all"));
  expect(result.current.runtime.getTopic(current)).toBeUndefined();
  expect(result.current.tabs).toEqual([]);
});

it("never evicts or closes a sending target when opening resource thirteen", () => {
 const { result } = renderHook(() => useBrokerWorkspace(controller("A")));
 act(() => { result.current.openTopic(ref(a,"sending")); result.current.protectSendTarget(brokerTargetKey(ref(a,"sending")),true); });
 act(() => { for(let i=0;i<12;i++) result.current.openTopic(ref(a,`extra-${i}`)); });
 expect(result.current.tabs).toHaveLength(12);
 expect(result.current.tabs.some(t=>t.target.shortName==="sending")).toBe(true);
 act(()=>result.current.closeTabs("all"));
 expect(result.current.tabs.map(t=>t.target.shortName)).toEqual(["sending"]);
});

it("namespace presentation pauses the same owner, timer and queued partition/schema reads until same-key activation", async () => {
 const detail={topic:"orders",stats:{subscriptions:[],msgInCounter:"1",msgOutCounter:"1"},observe:defaultTopicObserve()};
 mocks.detail.mockResolvedValue({data:detail,source:"pulsar-admin-rest",observedAt:new Date().toISOString(),freshnessMs:0,warnings:[]});
 vi.useFakeTimers();
 const {result,unmount}=renderHook(()=>useBrokerWorkspace(controller("A"),{persist:false}));
 await act(async()=>result.current.openTopic(ref()));
 expect(result.current.inspector.detail?.topic).toBe("orders");
 const owner=result.current.inspectorId,cache=result.current.runtime,snapshot=result.current.inspector.envelope;
 const releases:Array<()=>void>=[];
 const held=Array.from({length:4},()=>withBrokerPollingSlot(()=>new Promise<void>(resolve=>releases.push(resolve))));
 try {
  act(()=>{result.current.setPartitionsOpen(true);result.current.setSchemaVersion("7");});
  act(()=>result.current.showNamespace());
  expect(result.current.namespaceView).toBe(true);
  await act(async()=>{releases.forEach(release=>release());await Promise.all(held);await vi.advanceTimersByTimeAsync(120000);result.current.inspector.refresh();});
  expect(mocks.detail).toHaveBeenCalledTimes(1);
  expect(result.current.activeTopic).toEqual(ref());expect(result.current.inspector.envelope).toBe(snapshot);
  expect(result.current.runtime).toBe(cache);expect(result.current.inspectorId).toBe(owner);
  await act(async()=>result.current.openTopic(ref()));
  expect(result.current.namespaceView).toBe(false);expect(mocks.detail).toHaveBeenCalledTimes(2);
  expect(mocks.detail).toHaveBeenLastCalledWith("A","public","default","orders",true,expect.objectContaining({partitionMetadata:true,schemaVersion:"7"}));
  expect(result.current.runtime).toBe(cache);expect(result.current.inspectorId).toBe(owner);
  act(()=>result.current.showNamespace());
  await act(async()=>result.current.activateTab(brokerTargetKey(ref())));
  expect(result.current.namespaceView).toBe(false);
 } finally {unmount();vi.useRealTimers();releases.forEach(release=>release());}
});
