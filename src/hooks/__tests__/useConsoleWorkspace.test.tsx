import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, expectTypeOf, it, vi } from "vitest";
import type { BrokerConnection, ConnectionStatus, OpenTopicResult } from "@penguin/broker-contracts";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { TOPIC_SESSION_REFUSALS } from "@/lib/broker-console/topic-session-refusals";
import { emptyConsoleWorkspace, type ConsoleWorkspaceMetadata } from "@/lib/broker-console/workspace-state";
import { CONNECTION, OPEN_CONFIRM, READ_ONLY_CONNECTION, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push({ command, args });
    const handler = ipc.handlers[command];
    if (!handler) throw new Error(`unhandled IPC ${command}`);
    return handler(args);
  },
}));
import type { ConfirmResult, OpenedResult } from "../useConsoleWorkspace";
const { isUsableConnection, useConsoleWorkspace } = await import("../useConsoleWorkspace");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const key = (shortName: string) => brokerTargetKey(ref(shortName));
const controller = (activeId: string | null, connections = [CONNECTION, READ_ONLY_CONNECTION]): UseBrokerConnectionsResult =>
  ({ connections, activeId, state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(async () => undefined) });
const persisted: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: [{ target: ref("orders"), tab: "overview", scrollTop: 0 }, { target: ref("idle"), tab: "config", scrollTop: 0 }], activeTabKey: key("orders") };
const confirmBody = (args: Record<string, unknown>, extra: Partial<OpenTopicResult> = {}) => ({ ...structuredClone(OPEN_CONFIRM), fullName: `persistent://public/p1/${args.topic}`, ...extra });
const confirmFor = (args: Record<string, unknown>) => envelope(confirmBody(args));
const openedFor = (args: Record<string, unknown>) => envelope(confirmBody(args, { state: "opened", loadState: "loaded" }));
const brokerCommands = () => ipc.calls.map((call) => call.command).filter((command) => command.startsWith("broker_"));
const staleAnswer = () => ({ ...envelope(null), data: undefined, error: { code: "READ_ONLY_BLOCKED", message: `${TOPIC_SESSION_REFUSALS.staleSession} open the topic again.`, retryable: false } });
const opens = () => ipc.calls.filter((call) => call.command === "broker_open_topic");

beforeEach(() => {
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});

describe("open result types (Ruling C1)", () => {
  it("separate opened from confirmRequired without collapsing to never", () => {
    expectTypeOf<OpenedResult>().not.toBeNever();
    expectTypeOf<ConfirmResult>().not.toBeNever();
    expectTypeOf<OpenedResult["state"]>().toEqualTypeOf<"opened">();
    expectTypeOf<ConfirmResult["state"]>().toEqualTypeOf<"confirmRequired">();
    expectTypeOf<OpenedResult["partitionsListed"]>().toEqualTypeOf<number>();
  });
});

describe("isUsableConnection", () => {
  it("accepts a connection whose last check passed or was never measured", () => {
    expect(isUsableConnection(CONNECTION)).toBe(true);
    expect(isUsableConnection({ ...CONNECTION, lastStatus: "unknown" })).toBe(true);
  });

  it.each<ConnectionStatus>(["unreachable", "unauthorized", "forbidden", "tls_error"])("rejects a connection whose last check was %s", (lastStatus) => {
    expect(isUsableConnection({ ...CONNECTION, lastStatus })).toBe(false);
  });

  it("rejects no connection and a status it does not know", () => {
    expect(isUsableConnection(null)).toBe(false);
    expect(isUsableConnection({ ...CONNECTION, lastStatus: "degraded" } as unknown as BrokerConnection)).toBe(false);
  });
});

describe("useConsoleWorkspace", () => {
  it("restored_tabs_issue_no_topic_ipc_until_activated", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
    expect(brokerCommands()).toEqual(["broker_begin_topic_session"]);
    await act(() => result.current.activateTab(key("orders")));
    expect(ipc.calls.at(-1)).toEqual({ command: "broker_open_topic", args: { connectionId: "c1", sessionId: "session-1", tenant: "public", namespace: "p1", topic: "orders", persistent: true, confirmed: false } });
    expect(result.current.tabs[0].status.state).toBe("opened");
    expect(result.current.tabs[1].status.state).toBe("restored");
    expect(opens()).toHaveLength(1);
  });

  it("markRestored returns a tab to name-only and drops its pending confirm", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.topic === "idle" ? confirmFor(args) : openedFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    act(() => result.current.markRestored(key("orders")));
    expect(result.current.tabs[0].status.state).toBe("restored");
    await act(() => result.current.activateTab(key("idle")));
    expect(result.current.pendingConfirm?.key).toBe(key("idle"));
    act(() => result.current.markRestored(key("idle")));
    expect(result.current.pendingConfirm).toBeNull();
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
  });

  it("markRestored for a stale session starts a new session and re-opens the tab in view", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    act(() => result.current.markRestored(key("orders"), "staleSession"));
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    await waitFor(() => expect(result.current.tabs[0].status.state).toBe("opened"));
    expect(brokerCommands().filter((command) => command === "broker_begin_topic_session")).toHaveLength(2);
    expect(opens().map((call) => call.args.sessionId)).toEqual(["session-1", "session-2"]);
  });

  it("a second stale refusal within a minute does not restart again and leaves the tab name-only with one sentence (E18)", async () => {
    let clock = 1_000_000;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => clock);
    try {
      const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
      await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
      await act(() => result.current.activateTab(key("orders")));
      act(() => result.current.markRestored(key("orders"), "staleSession"));
      await waitFor(() => expect(result.current.tabs[0].status.state).toBe("opened"));
      expect(result.current.sessionId).toBe("session-2");
      clock += 30_000;
      act(() => result.current.markRestored(key("orders"), "staleSession"));
      expect(result.current.tabs[0].status).toEqual({ state: "failed", message: "This topic's session keeps expiring; open it again to retry.", evidence: "The broker refused this topic's session twice within a minute (stale session), so the app stopped re-opening it. Open it again to retry." });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(brokerCommands().filter((command) => command === "broker_begin_topic_session")).toHaveLength(2);
      clock += 61_000;
      await act(() => result.current.activateTab(key("orders")));
      act(() => result.current.markRestored(key("orders"), "staleSession"));
      await waitFor(() => expect(result.current.sessionId).toBe("session-3"));
    } finally {
      spy.mockRestore();
    }
  });

  it("markGone ends the topic's Rust session and shows the sentence (Ruling E5)", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    await act(async () => { result.current.markGone(key("orders"), "Deleted by the broker's inactive-topic policy.", "The policy deleted it."); });
    expect(result.current.tabs[0].status).toEqual({ state: "gone", sentence: "Deleted by the broker's inactive-topic policy.", evidence: "The policy deleted it." });
    await waitFor(() => expect(ipc.calls.filter((call) => call.command === "broker_close_topic")).toHaveLength(1));
    expect(ipc.calls.find((call) => call.command === "broker_close_topic")?.args).toEqual({ sessionId: "session-1", fullName: "persistent://public/p1/orders" });
  });

  it("asks for a confirm before the first read and opens only on Open anyway", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.confirmed ? openedFor(args) : confirmFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false }));
    await waitFor(() => expect(result.current.sessionId).not.toBeNull());
    await act(() => result.current.openTopic(ref("idle")));
    expect(result.current.activeTab?.status.state).toBe("confirm");
    expect(result.current.pendingConfirm?.key).toBe(key("idle"));
    expect(opens()).toHaveLength(1);
    await act(() => result.current.confirmOpen(key("idle")));
    expect(ipc.calls.at(-1)?.args.confirmed).toBe(true);
    expect(result.current.activeTab?.status.state).toBe("opened");
    expect(result.current.pendingConfirm).toBeNull();
  });

  it("an unknown load state still waits for the confirm and is never confirmed by the hook", async () => {
    ipc.handlers.broker_open_topic = (args) => envelope(confirmBody(args, { loadState: "unknown" }));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    const status = result.current.activeTab?.status;
    expect(status?.state === "confirm" ? status.result.loadState : null).toBe("unknown");
    await act(() => result.current.activateTab(key("orders")));
    expect(opens().map((call) => call.args.confirmed)).toEqual([false]);
    expect(result.current.pendingConfirm?.key).toBe(key("orders"));
  });

  it("confirmOpen does nothing for a tab that is not waiting for a confirm", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.confirmOpen(key("idle")));
    expect(opens()).toEqual([]);
    expect(result.current.tabs[1].status.state).toBe("restored");
  });

  it("a just-created plain topic opens confirmed in one call", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.confirmed ? openedFor(args) : confirmFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.openTopic(ref("created"), { confirmed: true }));
    expect(opens().map((call) => call.args.confirmed)).toEqual([true]);
    expect(result.current.activeTab?.status.state).toBe("opened");
    expect(result.current.pendingConfirm).toBeNull();
  });

  it("a partitioned topic opened unconfirmed under an unreadable policy stops at the confirm", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.confirmed ? openedFor(args)
      : envelope(confirmBody(args, { loadState: "partial", partitioned: true, partitionsListed: 2, policy: { status: "forbidden", reason: "denied" } })));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.openTopic(ref("parts")));
    expect(result.current.activeTab?.status.state).toBe("confirm");
    expect(opens().map((call) => call.args.confirmed)).toEqual([false]);
  });

  it("cancel removes a tab created by that open but keeps a restored tab name-only", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).not.toBeNull());
    await act(() => result.current.openTopic(ref("fresh")));
    act(() => result.current.cancelOpen(key("fresh")));
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual(["orders", "idle"]);
    expect(result.current.workspaceVisible).toBe(false);
    await act(() => result.current.activateTab(key("idle")));
    act(() => result.current.cancelOpen(key("idle")));
    expect(result.current.tabs.find((tab) => tab.key === key("idle"))?.status.state).toBe("restored");
    expect(result.current.pendingConfirm).toBeNull();
  });

  it("reports a missing topic and a refused open", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.topic === "orders"
      ? envelope({ state: "notFound", fullName: "persistent://public/p1/orders" })
      : { ...envelope(null), data: undefined, error: { code: "FORBIDDEN", message: "Access denied.", retryable: false } });
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    await act(() => result.current.activateTab(key("idle")));
    expect(result.current.tabs.map((tab) => tab.status)).toEqual([{ state: "notFound", evidence: "The broker answered that persistent://public/p1/orders does not exist." }, { state: "failed", message: "Access denied.", evidence: "FORBIDDEN: Access denied." }]);
  });

  it("a stale session answer starts a new session and re-issues that activation once, unconfirmed", async () => {
    let answers = 0;
    ipc.handlers.broker_open_topic = (args) => (++answers === 1 ? staleAnswer() : confirmFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    await waitFor(() => expect(result.current.pendingConfirm?.key).toBe(key("orders")));
    expect(result.current.sessionId).toBe("session-2");
    expect(brokerCommands()).toEqual(["broker_begin_topic_session", "broker_open_topic", "broker_begin_topic_session", "broker_open_topic"]);
    expect(opens().map((call) => [call.args.sessionId, call.args.confirmed])).toEqual([["session-1", false], ["session-2", false]]);
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["confirm", "restored"]);
    expect(result.current.workspaceVisible).toBe(true);
  });

  it("a stale retry keeps the newly-created mark, so Cancel on its confirm still removes the tab", async () => {
    let answers = 0;
    ipc.handlers.broker_open_topic = (args) => (++answers === 1 ? staleAnswer() : confirmFor(args));
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.openTopic(ref("fresh")));
    await waitFor(() => expect(result.current.pendingConfirm?.key).toBe(key("fresh")));
    expect(result.current.sessionId).toBe("session-2");
    act(() => result.current.cancelOpen(key("fresh")));
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual(["orders", "idle"]);
    expect(result.current.workspaceVisible).toBe(false);
  });

  describe("the stale retry runs only while its tab is still selected in Topics", () => {
    let releaseSession: () => void = () => undefined;
    beforeEach(() => {
      let begins = 0;
      ipc.handlers.broker_begin_topic_session = () => (++begins === 1 ? "session-1"
        : new Promise<string>((resolve) => { releaseSession = () => resolve(`session-${begins}`); }));
      let answers = 0;
      ipc.handlers.broker_open_topic = (args) => (++answers === 1 ? staleAnswer() : confirmFor(args));
    });
    const begins = () => ipc.calls.filter((call) => call.command === "broker_begin_topic_session");

    it("is dropped when the user selected another tab before the new session began", async () => {
      const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
      await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
      await act(() => result.current.activateTab(key("orders")));
      await waitFor(() => expect(begins()).toHaveLength(2));
      act(() => { void result.current.activateTab(key("idle")); });
      await act(async () => { releaseSession(); });
      await waitFor(() => expect(result.current.pendingConfirm?.key).toBe(key("idle")));
      await act(async () => { await Promise.resolve(); });
      expect(opens().map((call) => [call.args.topic, call.args.sessionId])).toEqual([["orders", "session-1"], ["idle", "session-2"]]);
      expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "confirm"]);
    });

    it("is dropped when the user left Topics before the new session began", async () => {
      const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
      await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
      await act(() => result.current.activateTab(key("orders")));
      await waitFor(() => expect(begins()).toHaveLength(2));
      act(() => result.current.setDestination("subscriptions"));
      await act(async () => { releaseSession(); });
      await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
      await act(async () => { await Promise.resolve(); });
      expect(opens().map((call) => call.args.topic)).toEqual(["orders"]);
      expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
    });
  });

  it("re-issues after a stale session only once, so a session that stays stale cannot loop", async () => {
    ipc.handlers.broker_open_topic = staleAnswer;
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    await waitFor(() => expect(result.current.sessionId).toBe("session-3"));
    await act(async () => { await Promise.resolve(); });
    expect(brokerCommands()).toEqual(["broker_begin_topic_session", "broker_open_topic", "broker_begin_topic_session", "broker_open_topic", "broker_begin_topic_session"]);
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
  });

  it("starts a new session on every connection switch and restores the tabs without topic IPC", async () => {
    const { result, rerender } = renderHook(({ active }) => useConsoleWorkspace(controller(active), { persist: false, initialMetadata: persisted }), { initialProps: { active: "c1" } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    rerender({ active: "c2" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    expect(result.current.tabs).toEqual([]);
    ipc.calls.length = 0;
    rerender({ active: "c1" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-3"));
    expect(result.current.tabs.map((tab) => tab.status.state)).toEqual(["restored", "restored"]);
    expect(brokerCommands()).toEqual(["broker_begin_topic_session"]);
    expect(ipc.calls[0].args).toEqual({ connectionId: "c1" });
  });

  it("a_late_open_result_from_an_older_session_is_ignored", async () => {
    let release: () => void = () => undefined;
    ipc.handlers.broker_open_topic = (args) => new Promise((resolve) => { release = () => resolve(openedFor(args)); });
    const { result, rerender } = renderHook(({ active }) => useConsoleWorkspace(controller(active), { persist: false, initialMetadata: persisted }), { initialProps: { active: "c1" } });
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.activateTab(key("orders")); });
    await waitFor(() => expect(opens()).toHaveLength(1));
    rerender({ active: "c2" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    rerender({ active: "c1" });
    await waitFor(() => expect(result.current.sessionId).toBe("session-3"));
    await act(async () => { release(); await pending; });
    expect(result.current.tabs.find((tab) => tab.key === key("orders"))?.status.state).toBe("restored");
  });

  it("a late open result for a tab closed meanwhile is dropped and its read ended", async () => {
    let release: () => void = () => undefined;
    ipc.handlers.broker_open_topic = (args) => new Promise((resolve) => { release = () => resolve(openedFor(args)); });
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    let pending: Promise<void> = Promise.resolve();
    act(() => { pending = result.current.activateTab(key("orders")); });
    await waitFor(() => expect(opens()).toHaveLength(1));
    act(() => result.current.closeTab(key("orders")));
    await act(async () => { release(); await pending; });
    expect(result.current.tabs.map((tab) => tab.target.shortName)).toEqual(["idle"]);
    await waitFor(() => expect(ipc.calls.at(-1)).toEqual({ command: "broker_close_topic", args: { sessionId: "session-1", fullName: "persistent://public/p1/orders" } }));
  });

  it("closing an opened tab ends its reads and reconnect restores the rest without topic IPC", async () => {
    const test = vi.fn(async () => undefined);
    const ctrl = { ...controller("c1"), test };
    const { result } = renderHook(() => useConsoleWorkspace(ctrl, { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.activateTab(key("orders")));
    await act(() => result.current.activateTab(key("idle")));
    act(() => result.current.closeTab(key("orders")));
    await waitFor(() => expect(ipc.calls.at(-1)).toEqual({ command: "broker_close_topic", args: { sessionId: "session-1", fullName: "persistent://public/p1/orders" } }));
    ipc.calls.length = 0;
    await act(() => result.current.reconnect());
    expect(test).toHaveBeenCalledWith("c1");
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
    expect(result.current.tabs.map((tab) => [tab.target.shortName, tab.status.state])).toEqual([["idle", "restored"]]);
    expect(brokerCommands()).toEqual(["broker_begin_topic_session"]);
  });

  it("reconnect starts a new session even when the connection test fails", async () => {
    const ctrl = { ...controller("c1"), test: vi.fn(async () => { throw new Error("unreachable"); }) };
    const { result } = renderHook(() => useConsoleWorkspace(ctrl, { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    await act(() => result.current.reconnect());
    await waitFor(() => expect(result.current.sessionId).toBe("session-2"));
  });

  it("lands on Connections when the active connection is not usable", async () => {
    const broken = { ...CONNECTION, lastStatus: "unreachable" as const };
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1", [broken]), { persist: false }));
    await waitFor(() => expect(result.current.destination).toBe("connections"));
  });

  it("stays on Topics when the active connection was never measured", async () => {
    const unmeasured = { ...CONNECTION, lastStatus: "unknown" as const };
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1", [unmeasured]), { persist: false }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    expect(result.current.destination).toBe("topics");
  });

  it("keeps per-tab section and scroll, favorites and settings for the active connection", async () => {
    const { result } = renderHook(() => useConsoleWorkspace(controller("c1"), { persist: false, initialMetadata: persisted }));
    await waitFor(() => expect(result.current.sessionId).toBe("session-1"));
    act(() => {
      result.current.setTabSection(key("idle"), "producers");
      result.current.setScrollTop(key("idle"), 120);
      result.current.toggleFavorite(ref("orders"));
      result.current.setDensity("comfortable");
      result.current.setAgeThresholdMs(60_000);
      result.current.setAgeThresholdMs(1);
      result.current.setScope({ namespace: "default" });
    });
    expect(result.current.tabs[1]).toMatchObject({ tab: "producers", scrollTop: 120 });
    expect(result.current.favorites.map((row) => row.shortName)).toEqual(["orders"]);
    expect([result.current.density, result.current.ageThresholdMs]).toEqual(["comfortable", 60_000]);
    expect(result.current.scope).toMatchObject({ connectionId: "c1", tenant: "public", namespace: "default" });
    act(() => result.current.toggleFavorite(ref("orders")));
    expect(result.current.favorites).toEqual([]);
  });
});
