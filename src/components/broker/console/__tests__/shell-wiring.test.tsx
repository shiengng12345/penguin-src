import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { brokerTargetKey, type BrokerTopicRef } from "@/lib/broker-workspace";
import { openConfirmSentence } from "@/lib/broker-console/inactive-policy-copy";
import { emptyConsoleWorkspace, type ConsoleWorkspaceMetadata } from "@/lib/broker-console/workspace-state";
import { CONNECTION, NOW, OPEN_CONFIRM, READ_ONLY_CONNECTION, defaultHandlers, envelope } from "@/test/console-fixtures";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (command: string, args: Record<string, unknown> = {}) => {
    ipc.calls.push({ command, args });
    const handler = ipc.handlers[command];
    if (!handler) throw new Error(`unhandled IPC ${command}`);
    return handler(args);
  },
}));
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";
import { ConsoleShell } from "../shell/ConsoleShell";
import { ConsoleTopBar } from "../shell/ConsoleTopBar";
import { ConsoleWorkspacePanel, ConsoleWorkspaceTabs } from "../shell/ConsoleWorkspaceTabs";
import { OpenConfirmDialog } from "../shell/OpenConfirmDialog";
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");

const ref = (shortName: string): BrokerTopicRef => ({ connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: `persistent://public/p1/${shortName}`, tenant: "public", namespace: "p1", shortName, persistent: true });
const controller: UseBrokerConnectionsResult = { connections: [CONNECTION, READ_ONLY_CONNECTION], activeId: "c1", state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(async () => undefined) };
const persisted: ConsoleWorkspaceMetadata = { ...emptyConsoleWorkspace(), destination: "topics", tabs: [{ target: ref("orders"), tab: "overview", scrollTop: 0 }, { target: ref("idle"), tab: "config", scrollTop: 0 }], activeTabKey: brokerTargetKey(ref("orders")) };
const brokerCommands = () => ipc.calls.map((call) => call.command).filter((command) => command.startsWith("broker_"));
const opens = () => ipc.calls.filter((call) => call.command === "broker_open_topic");
const confirmFor = (args: Record<string, unknown>) => envelope({ ...structuredClone(OPEN_CONFIRM), fullName: `persistent://public/p1/${args.topic}` });

function Harness({ withDrawer = false }: { withDrawer?: boolean }) {
  const workspace = useConsoleWorkspace(controller, { persist: false, initialMetadata: persisted });
  const [drawer, setDrawer] = useState(withDrawer);
  const [expanded, setExpanded] = useState(false);
  return (
    <ConsoleShell
      topBar={<ConsoleTopBar controller={controller} connection={workspace.connection} nowMs={NOW} onSelectConnection={vi.fn()} onRetry={vi.fn()} onDiagnostics={vi.fn()} onPalette={vi.fn()} onHome={vi.fn()} />}
      destination={workspace.destination} onNavigate={workspace.setDestination} density={workspace.density}
      drawer={<ConsoleDrawer open={drawer} title="Send to orders" expanded={expanded} onExpandedChange={setExpanded} onClose={() => setDrawer(false)}>Body</ConsoleDrawer>}>
      <ConsoleWorkspaceTabs tabs={workspace.tabs} activeKey={workspace.activeTab?.key ?? null} onActivate={(key) => void workspace.activateTab(key)} onClose={workspace.closeTab} />
      <OpenConfirmDialog pending={workspace.pendingConfirm} onConfirm={(key) => void workspace.confirmOpen(key)} onCancel={workspace.cancelOpen} />
      <ConsoleWorkspacePanel activeKey={workspace.activeTab?.key ?? null}>Workspace</ConsoleWorkspacePanel>
      <button type="button" onClick={() => setDrawer(true)}>Send</button>
    </ConsoleShell>
  );
}

beforeEach(() => {
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers();
});

describe("console shell wiring", () => {
  it("restored tabs show by name and issue no topic IPC on mount (Invariant 9)", async () => {
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    await act(async () => { await Promise.resolve(); });
    const tabs = screen.getByRole("tablist", { name: "Open topics" });
    expect(within(tabs).getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["orders", "idle"]);
    expect(brokerCommands()).toEqual(["broker_begin_topic_session"]);
    expect(opens()).toHaveLength(0);
  });

  it("opens a restored tab only when the user activates it", async () => {
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    fireEvent.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    await waitFor(() => expect(opens()).toHaveLength(1));
    expect(opens()[0].args).toMatchObject({ topic: "idle", confirmed: false });
    expect(screen.getByRole("tab", { name: "persistent://public/p1/idle" })).toHaveAttribute("aria-selected", "true");
  });

  it("renders the generated confirm sentence and opens only on Open anyway", async () => {
    ipc.handlers.broker_open_topic = (args) => (args.confirmed ? envelope({ ...structuredClone(OPEN_CONFIRM), state: "opened", loadState: "loaded", fullName: `persistent://public/p1/${args.topic}` }) : confirmFor(args));
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    fireEvent.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    const dialog = await screen.findByRole("alertdialog", { name: "Open idle?" });
    const result = OPEN_CONFIRM as Extract<typeof OPEN_CONFIRM, { loadState: unknown }>;
    const sentence = openConfirmSentence({ loadState: result.loadState, policy: result.policy, partitioned: result.partitioned });
    expect(within(dialog).getByText(sentence)).toBeInTheDocument();
    // §3.2: one sentence, then the two actions.
    expect(dialog.querySelectorAll("p")).toHaveLength(1);
    expect(opens()).toHaveLength(1);
    fireEvent.click(within(dialog).getByRole("button", { name: "Open anyway" }));
    await waitFor(() => expect(opens()).toHaveLength(2));
    expect(opens()[1].args.confirmed).toBe(true);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("Cancel on the confirm keeps the tab restored without opening it", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    fireEvent.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(opens()).toHaveLength(1);
  });

  it("Escape closes the confirm before the drawer, then the drawer (C10)", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const user = userEvent.setup();
    render(<Harness withDrawer />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    await user.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    const dialog = await screen.findByRole("alertdialog");
    await waitFor(() => expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus());
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("complementary")).toBeNull();
  });

  it("an open status popover takes Escape before the confirm and the drawer", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const user = userEvent.setup();
    render(<Harness withDrawer />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    await user.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    await screen.findByRole("alertdialog");
    await user.click(screen.getByRole("button", { name: /^Admin:/ }));
    expect(screen.getByRole("dialog", { name: "Admin status" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog", { name: "Admin status" })).toBeNull();
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();
    expect(screen.getByRole("complementary")).toBeInTheDocument();
  });

  it("uses the tabs pattern: tabs own the tablist, close buttons sit beside them, the panel is labelled by the selected tab", () => {
    render(<Harness />);
    const list = screen.getByRole("tablist", { name: "Open topics" });
    const tabs = within(list).getAllByRole("tab");
    expect(tabs.map((tab) => tab.textContent)).toEqual(["orders", "idle"]);
    for (const tab of tabs) {
      expect(tab.parentElement).toHaveAttribute("role", "none");
      expect(tab.parentElement?.parentElement).toBe(list);
      expect(tab.closest("[role=tab]")).toBe(tab);
    }
    const close = screen.getByRole("button", { name: "Close persistent://public/p1/orders" });
    expect(close.closest("[role=tab]")).toBeNull();
    expect(close).not.toHaveAttribute("tabindex", "-1");
    const panel = screen.getByRole("tabpanel", { name: "persistent://public/p1/orders" });
    expect(tabs[0]).toHaveAttribute("aria-controls", panel.id);
    expect(tabs[1]).not.toHaveAttribute("aria-controls");
    expect(tabs.map((tab) => tab.getAttribute("tabindex"))).toEqual(["0", "-1"]);
  });

  it("moves focus between tabs with arrows, Home and End without opening anything", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    screen.getByRole("tab", { name: "persistent://public/p1/orders" }).focus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "persistent://public/p1/idle" })).toHaveFocus();
    await user.keyboard("{ArrowRight}");
    expect(screen.getByRole("tab", { name: "persistent://public/p1/orders" })).toHaveFocus();
    await user.keyboard("{ArrowLeft}");
    expect(screen.getByRole("tab", { name: "persistent://public/p1/idle" })).toHaveFocus();
    await user.keyboard("{Home}");
    expect(screen.getByRole("tab", { name: "persistent://public/p1/orders" })).toHaveFocus();
    await user.keyboard("{End}");
    expect(screen.getByRole("tab", { name: "persistent://public/p1/idle" })).toHaveFocus();
    expect(screen.getByRole("tab", { name: "persistent://public/p1/idle" })).toHaveAttribute("tabindex", "0");
    expect(screen.getByRole("tab", { name: "persistent://public/p1/orders" })).toHaveAttribute("tabindex", "-1");
    expect(opens()).toHaveLength(0);
    await user.keyboard("{Enter}");
    await waitFor(() => expect(opens()).toHaveLength(1));
  });

  it("describes the confirm by its sentence and returns focus to the opener on dismiss", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const user = userEvent.setup();
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    const idle = await screen.findByRole("tab", { name: "persistent://public/p1/idle" });
    await user.click(idle);
    const dialog = await screen.findByRole("alertdialog");
    const result = OPEN_CONFIRM as Extract<typeof OPEN_CONFIRM, { loadState: unknown }>;
    const sentence = openConfirmSentence({ loadState: result.loadState, policy: result.policy, partitioned: result.partitioned });
    expect(screen.getByRole("alertdialog", { description: sentence })).toBe(dialog);
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(idle).toHaveFocus();
  });

  it("tabbing out and activating another restored tab never confirms or loads", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const user = userEvent.setup();
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    await user.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    await screen.findByRole("alertdialog");
    await user.click(screen.getByRole("tab", { name: "persistent://public/p1/orders" }));
    await waitFor(() => expect(opens()).toHaveLength(2));
    expect(opens().every((call) => call.args.confirmed === false)).toBe(true);
    expect(ipc.calls.map((call) => call.command).filter((command) => !["broker_begin_topic_session", "broker_open_topic"].includes(command) && command.startsWith("broker_"))).toEqual([]);
  });

  it("Escape closes the confirm before the drawer even when focus left the dialog", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    const user = userEvent.setup();
    render(<Harness withDrawer />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    await user.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    await screen.findByRole("alertdialog");
    screen.getByRole("button", { name: "Send" }).focus();
    await user.keyboard("{Escape}");
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
  });

  it("leaving Topics cancels a pending confirm", async () => {
    ipc.handlers.broker_open_topic = confirmFor;
    render(<Harness />);
    await waitFor(() => expect(ipc.calls.some((call) => call.command === "broker_begin_topic_session")).toBe(true));
    fireEvent.click(await screen.findByRole("tab", { name: "persistent://public/p1/idle" }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: "Subscriptions" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Topics" }));
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(opens()).toHaveLength(1);
  });

  it("navigates destinations through the persisted workspace", async () => {
    render(<Harness />);
    expect(screen.getByRole("main")).toHaveAttribute("data-destination", "topics");
    fireEvent.click(screen.getByRole("button", { name: "Connections" }));
    expect(screen.getByRole("main")).toHaveAttribute("data-destination", "connections");
    expect(screen.getByRole("button", { name: "Connections" })).toHaveAttribute("aria-current", "page");
  });
});
