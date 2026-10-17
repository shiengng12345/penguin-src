import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { SCROLL_SETTLE_MS, WORKSPACE_WRITE_DELAY_MS, emptyConsoleWorkspace, type ConsoleWorkspaceMetadata } from "@/lib/broker-console/workspace-state";
import { CONNECTION, defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
const store = vi.hoisted(() => ({ values: {} as Record<string, string>, writes: [] as Array<{ key: string; value: string }> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push({ command, args });
    const handler = ipc.handlers[command];
    if (!handler) throw new Error(`unhandled IPC ${command}`);
    return handler(args);
  },
}));
vi.mock("@/lib/app-persistence", () => ({
  getPersistedValue: (key: string) => store.values[key] ?? null,
  setPersistedValue: (key: string, value: string) => { store.writes.push({ key, value }); },
}));
const { useConsoleWorkspace } = await import("../useConsoleWorkspace");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const key = (shortName: string) => brokerTargetKey(ref(shortName));
const controller = (): UseBrokerConnectionsResult =>
  ({ connections: [CONNECTION], activeId: "c1", state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(async () => undefined) });
const persisted: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: [{ target: ref("orders"), tab: "overview", scrollTop: 0 }], activeTabKey: key("orders") };
const consoleWrites = () => store.writes.filter((write) => write.key === "broker.console.v2");
const lastWritten = () => JSON.parse(consoleWrites().at(-1)!.value) as ConsoleWorkspaceMetadata;
/** Lets the mocked IPC promises settle without moving the fake clock. */
const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
  store.values = {};
  store.writes.length = 0;
});
afterEach(() => {
  vi.useRealTimers();
});

describe("useConsoleWorkspace persistence", () => {
  it("writes nothing on mount and one scroll write after scrolling settles", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller(), { initialMetadata: persisted }));
    await settle();
    expect(result.current.sessionId).toBe("session-1");
    act(() => { for (let top = 1; top <= 20; top += 1) result.current.setScrollTop(key("orders"), top * 10); });
    await advance(SCROLL_SETTLE_MS - 1);
    expect(consoleWrites()).toHaveLength(0);
    await advance(1);
    expect(consoleWrites()).toHaveLength(1);
    expect(lastWritten().tabs[0].scrollTop).toBe(200);
  });

  it("writes an ordinary change after the short delay", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller(), { initialMetadata: persisted }));
    await settle();
    act(() => result.current.setTabSection(key("orders"), "config"));
    await advance(WORKSPACE_WRITE_DELAY_MS);
    expect(consoleWrites()).toHaveLength(1);
    expect(lastWritten().tabs[0].tab).toBe("config");
  });

  it("flushes the last state on unmount", async () => {
    const { result, unmount } = renderHook(() => useConsoleWorkspace(controller(), { initialMetadata: persisted }));
    await settle();
    act(() => result.current.setScrollTop(key("orders"), 999));
    expect(consoleWrites()).toHaveLength(0);
    unmount();
    expect(consoleWrites()).toHaveLength(1);
    expect(lastWritten().tabs[0].scrollTop).toBe(999);
  });

  it("flushes on pagehide and when the page becomes hidden, not when it becomes visible", async () => {
    const visibility = vi.spyOn(document, "visibilityState", "get");
    const { result } = renderHook(() => useConsoleWorkspace(controller(), { initialMetadata: persisted }));
    await settle();
    act(() => result.current.setScrollTop(key("orders"), 10));
    visibility.mockReturnValue("visible");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(consoleWrites()).toHaveLength(0);
    visibility.mockReturnValue("hidden");
    act(() => { document.dispatchEvent(new Event("visibilitychange")); });
    expect(consoleWrites()).toHaveLength(1);
    act(() => result.current.setScrollTop(key("orders"), 20));
    act(() => { window.dispatchEvent(new Event("pagehide")); });
    expect(consoleWrites()).toHaveLength(2);
    expect(lastWritten().tabs[0].scrollTop).toBe(20);
  });

  it("migrates the v1 workspace when no v2 value exists and its tabs issue no topic IPC", async () => {
    store.values["broker.workspace.v1"] = JSON.stringify({
      version: 1, destination: "explorer", activeTabKey: key("orders"), favorites: [], recents: [], explorerWidth: 236, playgroundTarget: null, explorers: [],
      tabs: [{ target: ref("orders"), section: "configuration", scrollTop: 40 }, { target: ref("idle"), section: "consumers", scrollTop: 0 }],
    });
    const { result } = renderHook(() => useConsoleWorkspace(controller()));
    await settle();
    expect(result.current.tabs.map((tab) => [tab.target.shortName, tab.tab, tab.scrollTop, tab.status.state]))
      .toEqual([["orders", "config", 40, "restored"], ["idle", "subscriptions", 0, "restored"]]);
    expect(ipc.calls.map((call) => call.command)).toEqual(["broker_begin_topic_session"]);
  });

  it("prefers a stored v2 workspace over the v1 one", async () => {
    store.values["broker.console.v2"] = JSON.stringify({ ...persisted, density: "comfortable" });
    store.values["broker.workspace.v1"] = JSON.stringify({ version: 1, tabs: [{ target: ref("legacy"), section: "overview", scrollTop: 0 }] });
    const { result } = renderHook(() => useConsoleWorkspace(controller()));
    await settle();
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual(["orders"]);
    expect(result.current.density).toBe("comfortable");
  });

  it("persist: false neither reads nor writes app_kv", async () => {
    store.values["broker.console.v2"] = JSON.stringify(persisted);
    const { result, unmount } = renderHook(() => useConsoleWorkspace(controller(), { persist: false }));
    await settle();
    expect(result.current.tabs).toEqual([]);
    act(() => result.current.setDensity("comfortable"));
    await advance(SCROLL_SETTLE_MS);
    unmount();
    expect(store.writes).toEqual([]);
  });
});
