// The workspace read and the console's topic sessions together, over recorded
// IPC: what Rust is told when a topic is deleted or its session is refused.
import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { TOPIC_SESSION_REFUSALS } from "@/lib/broker-console/topic-session-refusals";
import { emptyConsoleWorkspace, type ConsoleWorkspaceMetadata } from "@/lib/broker-console/workspace-state";
import { CONNECTION, defaultHandlers, envelope } from "@/test/console-fixtures";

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
const { WorkspaceRuntime, useTopicWorkspace } = await import("../useTopicWorkspace");

const orders: BrokerTopicRef = { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/orders", tenant: "public", namespace: "p1", shortName: "orders", persistent: true };
const key = brokerTargetKey(orders);
const controller: UseBrokerConnectionsResult = { connections: [CONNECTION], activeId: "c1", state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(async () => undefined) };
const persisted: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), tabs: [{ target: orders, tab: "overview", scrollTop: 0 }], activeTabKey: key };
const noNeeds = { ledger: false, config: false, partitions: false };
const count = (command: string) => ipc.calls.filter((call) => call.command === command).length;

function mount() {
  const runtime = new WorkspaceRuntime();
  return renderHook(() => {
    const workspace = useConsoleWorkspace(controller, { persist: false, initialMetadata: persisted });
    const live = useTopicWorkspace(workspace, workspace.activeTab, noNeeds, runtime, { visible: workspace.workspaceVisible && workspace.destination === "topics", cadenceMs: [40, 40], random: () => 0 });
    return { workspace, live };
  });
}
const settle = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

beforeEach(() => {
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});

describe("topic sessions around the workspace read", () => {
  it("a_restored_tab_issues_no_workspace_read_until_it_is_activated", async () => {
    const { result } = mount();
    await waitFor(() => expect(result.current.workspace.sessionId).toBe("session-1"));
    await settle(150);
    expect(count("broker_get_topic_workspace")).toBe(0);
    await act(() => result.current.workspace.activateTab(key));
    await waitFor(() => expect(count("broker_get_topic_workspace")).toBeGreaterThan(0));
  });

  it("a_deleted_topic_ends_its_rust_session_and_is_never_read_again", async () => {
    ipc.handlers.broker_get_topic_workspace = () => envelope({ state: "gone", fullName: orders.fullName, deletedByInactivePolicy: true });
    const { result } = mount();
    await waitFor(() => expect(result.current.workspace.sessionId).toBe("session-1"));
    await act(() => result.current.workspace.activateTab(key));
    await waitFor(() => expect(result.current.workspace.tabs[0].status.state).toBe("gone"));
    await waitFor(() => expect(count("broker_close_topic")).toBe(1));
    expect(ipc.calls.find((call) => call.command === "broker_close_topic")?.args).toEqual({ sessionId: "session-1", fullName: orders.fullName });
    await settle(250);
    expect(count("broker_get_topic_workspace")).toBe(1);
  });

  it("a_stale_session_refusal_restarts_the_session_and_reopens_the_tab_in_view", async () => {
    let reads = 0;
    ipc.handlers.broker_get_topic_workspace = () => (++reads === 1
      ? { source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "READ_ONLY_BLOCKED", message: `${TOPIC_SESSION_REFUSALS.staleSession} open the topic again.`, retryable: false } }
      : defaultHandlers().broker_get_topic_workspace({}));
    const { result } = mount();
    await waitFor(() => expect(result.current.workspace.sessionId).toBe("session-1"));
    await act(() => result.current.workspace.activateTab(key));
    await waitFor(() => expect(result.current.workspace.sessionId).toBe("session-2"));
    await waitFor(() => expect(result.current.live.state).toBe("ready"));
    expect(ipc.calls.filter((call) => call.command === "broker_open_topic").map((call) => call.args.sessionId)).toEqual(["session-1", "session-2"]);
    expect(ipc.calls.filter((call) => call.command === "broker_get_topic_workspace").map((call) => call.args.sessionId)).toEqual(["session-1", "session-2"]);
  });

  it("a_not_opened_refusal_leaves_the_tab_name_only_and_stops_reading", async () => {
    ipc.handlers.broker_get_topic_workspace = () => ({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "READ_ONLY_BLOCKED", message: `${TOPIC_SESSION_REFUSALS.notOpened} open ${orders.fullName} first.`, retryable: false } });
    const { result } = mount();
    await waitFor(() => expect(result.current.workspace.sessionId).toBe("session-1"));
    await act(() => result.current.workspace.activateTab(key));
    await waitFor(() => expect(result.current.workspace.tabs[0].status.state).toBe("restored"));
    await settle(250);
    expect(count("broker_get_topic_workspace")).toBe(1);
    expect(count("broker_open_topic")).toBe(1);
  });
});
