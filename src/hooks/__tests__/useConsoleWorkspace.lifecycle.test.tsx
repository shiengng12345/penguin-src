import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { TOPIC_SESSION_REFUSALS, topicSessionRefusal } from "@/lib/broker-console/topic-session-refusals";
import { MAX_CONSOLE_TABS, emptyConsoleWorkspace, type ConsoleWorkspaceMetadata } from "@/lib/broker-console/workspace-state";
import { CONNECTION, READ_ONLY_CONNECTION, defaultHandlers } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push({ command, args });
    const handler = ipc.handlers[command];
    if (!handler) throw new Error(`unhandled IPC ${command}`);
    return handler(args);
  },
}));
const { useConsoleWorkspace } = await import("../useConsoleWorkspace");

const ref = (shortName: string, connectionId = "c1", configVersion = 1, environmentFingerprint = "fp-1"): BrokerTopicRef =>
  ({ connectionId, configVersion, environmentFingerprint, fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const key = (shortName: string) => brokerTargetKey(ref(shortName));
const controller = (state: UseBrokerConnectionsResult["state"] = "ready", connections = [CONNECTION, READ_ONLY_CONNECTION]): UseBrokerConnectionsResult =>
  ({ connections, activeId: "c1", state, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(async () => undefined) });
const tabsOf = (...targets: BrokerTopicRef[]) => targets.map((target) => ({ target, tab: "overview" as const, scrollTop: 0 }));
const commands = (name: string) => ipc.calls.filter((call) => call.command === name);

beforeEach(() => {
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});

describe("topic session refusal prefixes", () => {
  it("name the three Rust refusals and classify messages by prefix", () => {
    expect(TOPIC_SESSION_REFUSALS).toEqual({ staleSession: "Stale topic session:", notOpened: "Not opened in this session:", layoutChanged: "Partition layout changed:" });
    expect(topicSessionRefusal("Stale topic session: open the topic again.")).toBe("staleSession");
    expect(topicSessionRefusal("Not opened in this session: open persistent://public/p1/a first.")).toBe("notOpened");
    expect(topicSessionRefusal("Partition layout changed: open persistent://public/p1/a again.")).toBe("layoutChanged");
    expect(topicSessionRefusal("Access denied.")).toBeNull();
  });
});

describe("useConsoleWorkspace lifecycle", () => {
  it("drops tabs of a deleted connection or a changed revision once the list is ready, keeping favorites by connection", async () => {
    const live = ref("orders");
    const otherLive = ref("qat", "c2", 1, "fp-2");
    const changedRevision = ref("old", "c1", 2, "fp-1");
    const deleted = ref("gone", "c9");
    const initial: ConsoleWorkspaceMetadata = {
      ...emptyConsoleWorkspace(), tabs: tabsOf(live, changedRevision, deleted, otherLive), activeTabKey: brokerTargetKey(changedRevision),
      favorites: [changedRevision, deleted], recents: [{ target: changedRevision, lastOpenedAt: 1 }, { target: deleted, lastOpenedAt: 2 }],
    };
    const { result, rerender } = renderHook(({ state }) => useConsoleWorkspace(controller(state), { persist: false, initialMetadata: initial }), { initialProps: { state: "loading" as UseBrokerConnectionsResult["state"] } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    expect(result.current.metadata.tabs).toHaveLength(4);
    rerender({ state: "ready" });
    await waitFor(() => expect(result.current.metadata.tabs.map((tab) => tab.target.shortName)).toEqual(["orders", "qat"]));
    expect(result.current.metadata.activeTabKey).toBeNull();
    expect(result.current.metadata.favorites.map((row) => row.shortName)).toEqual(["old"]);
    expect(result.current.metadata.recents.map((row) => row.target.shortName)).toEqual(["old"]);
  });

  it("favorites and recents survive an edit of their connection (configVersion bump, I1)", async () => {
    const edited = { ...CONNECTION, configVersion: 2 };
    const before = ref("orders");
    const after = ref("orders", "c1", 2);
    const initial: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), favorites: [before], recents: [{ target: before, lastOpenedAt: 1 }] };
    // Still loading: reconcile has not re-stamped anything, so this pins the hook's own matching.
    const { result, rerender } = renderHook(({ state }) => useConsoleWorkspace(controller(state, [edited, READ_ONLY_CONNECTION]), { persist: false, initialMetadata: initial }),
      { initialProps: { state: "loading" as UseBrokerConnectionsResult["state"] } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    expect(result.current.metadata.favorites).toEqual([before]);
    expect(result.current.favorites).toEqual([after]);
    expect(result.current.recents.map((row) => row.target)).toEqual([after]);
    await act(() => result.current.openTopic(after));
    expect(result.current.metadata.recents.map((row) => row.target)).toEqual([after]);
    // The same topic under the new revision is the same favourite: toggling removes it.
    act(() => result.current.toggleFavorite(after));
    expect(result.current.metadata.favorites).toEqual([]);
    act(() => result.current.toggleFavorite(after));
    rerender({ state: "ready" });
    act(() => result.current.toggleFavorite(before));
    expect(result.current.metadata.favorites).toEqual([]);
  });

  it("a favourite added before an edit is still shown and removable after it", async () => {
    const { result, rerender } = renderHook(({ version }) => useConsoleWorkspace(controller("ready", [{ ...CONNECTION, configVersion: version }, READ_ONLY_CONNECTION]), { persist: false }), { initialProps: { version: 1 } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    act(() => result.current.toggleFavorite(ref("orders")));
    rerender({ version: 2 });
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    expect(result.current.favorites).toEqual([ref("orders", "c1", 2)]);
    act(() => result.current.toggleFavorite(ref("orders", "c1", 2)));
    expect(result.current.metadata.favorites).toEqual([]);
  });

  it("at the tab cap evicts the oldest non-active tab, ending Rust reads when it was opened", async () => {
    const names = Array.from({ length: MAX_CONSOLE_TABS }, (_, index) => `t${index}`);
    const initial: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: tabsOf(...names.map((name) => ref(name))), activeTabKey: key("t1") };
    const { result } = renderHook(() => useConsoleWorkspace(controller(), { persist: false, initialMetadata: initial }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("t0")));
    await act(() => result.current.activateTab(key("t1")));
    await act(() => result.current.openTopic(ref("new")));
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual([...names.slice(1), "new"]);
    await waitFor(() => expect(commands("broker_close_topic").map((call) => call.args)).toEqual([{ sessionId: "session-1", fullName: "persistent://public/p1/t0" }]));
    await act(() => result.current.openTopic(ref("newer")));
    // "new" is now active, so the next eviction takes t1, never the active tab.
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual([...names.slice(2), "new", "newer"]);
  });

  it("the cap counts hidden tabs of another connection and never evicts the active tab", async () => {
    const hidden = ref("qat", "c2", 1, "fp-2");
    const names = Array.from({ length: MAX_CONSOLE_TABS - 1 }, (_, index) => `t${index}`);
    const initial: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: tabsOf(hidden, ...names.map((name) => ref(name))), activeTabKey: brokerTargetKey(hidden) };
    const { result } = renderHook(() => useConsoleWorkspace(controller(), { persist: false, initialMetadata: initial }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.openTopic(ref("new")));
    expect(result.current.metadata.tabs.map((tab) => tab.target.shortName)).toEqual(["qat", ...names.slice(1), "new"]);
    expect(commands("broker_close_topic")).toEqual([]);
  });

  it("a reopen waits for the pending close of the same topic", async () => {
    let releaseClose: () => void = () => undefined;
    ipc.handlers.broker_close_topic = () => new Promise<void>((resolve) => { releaseClose = resolve; });
    const initial: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: tabsOf(ref("orders"), ref("idle")), activeTabKey: key("orders") };
    const { result } = renderHook(() => useConsoleWorkspace(controller(), { persist: false, initialMetadata: initial }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    act(() => result.current.closeTab(key("orders")));
    let reopened: Promise<void> = Promise.resolve();
    act(() => { reopened = result.current.openTopic(ref("orders")); });
    await waitFor(() => expect(commands("broker_close_topic")).toHaveLength(1));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(commands("broker_open_topic")).toHaveLength(1);
    await act(async () => { releaseClose(); await reopened; });
    expect(ipc.calls.filter((call) => call.command.startsWith("broker_") && call.command !== "broker_begin_topic_session").map((call) => call.command))
      .toEqual(["broker_open_topic", "broker_close_topic", "broker_open_topic"]);
    expect(result.current.activeTab?.status.state).toBe("opened");
  });

  it("returns stable actions across renders and state changes", async () => {
    const { result, rerender } = renderHook(() => useConsoleWorkspace(controller(), { persist: false, initialMetadata: { ...emptyConsoleWorkspace(), tabs: tabsOf(ref("orders")) } }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    const actions = () => Object.entries(result.current).filter(([, value]) => typeof value === "function");
    const before = actions();
    expect(before).toHaveLength(16);
    act(() => result.current.setDensity("comfortable"));
    await act(() => result.current.activateTab(key("orders")));
    rerender();
    const after = new Map(actions());
    for (const [name, fn] of before) expect([name, after.get(name) === fn]).toEqual([name, true]);
    expect(result.current.sessionId).toBe("session-1");
  });
});
