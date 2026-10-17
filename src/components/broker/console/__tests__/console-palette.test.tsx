import { act, fireEvent, render, screen } from "@testing-library/react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetBrokerPollingBudgetForTests } from "@/lib/broker-polling";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import type { ConsoleTabView } from "@/hooks/useConsoleWorkspace";
import { CONNECTION, OPEN_CONFIRM, defaultHandlers, envelope } from "@/test/console-fixtures";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";
import { OpenConfirmDialog } from "../shell/OpenConfirmDialog";

const ipc = vi.hoisted(() => ({ calls: [] as Array<{ command: string; args: Record<string, unknown> }>, handlers: {} as Record<string, (args: Record<string, unknown>) => unknown> }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: async (command: string, args: Record<string, unknown> = {}) => { ipc.calls.push({ command, args }); return ipc.handlers[command](args); } }));
const { useConsoleWorkspace } = await import("@/hooks/useConsoleWorkspace");
const { useTopicSummaries } = await import("@/hooks/useTopicSummaries");
const { MAX_INDEXED_NAMESPACES, NAME_INDEX_TTL_MS, resetNamespaceNameIndexForTests } = await import("@/hooks/useNamespaceNameIndex");
const { ConsolePalette } = await import("../palette/ConsolePalette");

const onClose = vi.fn();
const SEARCH = { name: "Search topics and commands" };
const PAYMENTS = { fullName: "persistent://public/default/payments", shortName: "payments", persistent: true, partitioned: false };
const onNavigate = vi.fn();
function Harness({ openTopic, navigate }: { openTopic?: (topic: unknown) => unknown; navigate?: (destination: string) => void } = {}) {
  const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const summaries = useTopicSummaries(workspace.connection, workspace.scope, { random: () => 0 });
  const effective = openTopic ? { ...workspace, openTopic: openTopic as typeof workspace.openTopic } : workspace;
  return <ConsolePalette workspace={effective} summaries={summaries} onClose={onClose} onRefresh={summaries.refresh} onNavigate={navigate ?? onNavigate} />;
}

/** A page that re-renders every second and hands the palette a fresh inline onClose each time (as 1e/1f do). */
function TickingParent() {
  const [, setTick] = useState(0);
  useEffect(() => { const timer = setInterval(() => setTick((value) => value + 1), 1000); return () => clearInterval(timer); }, []);
  const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
  const workspace = useConsoleWorkspace(controller, { persist: false });
  const summaries = useTopicSummaries(workspace.connection, workspace.scope, { random: () => 0 });
  return <ConsolePalette workspace={workspace} summaries={summaries} onClose={() => onClose()} onRefresh={() => summaries.refresh()} onNavigate={(destination) => onNavigate(destination)} />;
}
async function flush(ms = 0) { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); }
const nameListCalls = () => ipc.calls.filter((call) => call.command === "broker_list_topic_names");
const failure = { source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "SOURCE_UNAVAILABLE", message: "list failed", retryable: true } };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(Date.parse("2026-10-16T08:00:05Z"));
  resetBrokerPollingBudgetForTests();
  resetNamespaceNameIndexForTests();
  ipc.calls.length = 0;
  ipc.handlers = defaultHandlers({
    broker_list_topic_names: (args) => envelope(args.namespace === "default" ? [PAYMENTS] : []),
  });
});
afterEach(() => { vi.useRealTimers(); onClose.mockReset(); onNavigate.mockReset(); });

describe("ConsolePalette (spec §3)", () => {
  it("finds topics in the current namespace and, after warming, in other namespaces", async () => {
    render(<Harness />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "ordr" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/p1\/orders/ })).toBeInTheDocument();
    fireEvent.change(input, { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/default\/payments/ })).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { namespace: "default", topic: "payments", confirmed: false } });
    expect(onClose).toHaveBeenCalled();
  });

  it("indexes the current namespace too (Ruling D7): its topics are findable from the index alone", async () => {
    ipc.handlers.broker_get_topic_summaries = () => failure;
    ipc.handlers.broker_list_topic_names = (args) => envelope(args.namespace === "p1"
      ? [{ fullName: "persistent://public/p1/ledger", shortName: "ledger", persistent: true, partitioned: false }] : []);
    render(<Harness />);
    await flush();
    await flush();
    fireEvent.change(screen.getByRole("combobox", SEARCH), { target: { value: "ledg" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/p1\/ledger/ })).toBeInTheDocument();
    expect(nameListCalls().map((call) => call.args.namespace).sort()).toEqual(["default", "p1"]);
  });

  it("palette_uri_paste_uses_only_lists_and_the_open_rule", async () => {
    ipc.handlers.broker_find_topic = (args) => envelope({ fullName: `persistent://${args.tenant}/${args.namespace}/${args.topic}`, exists: args.topic === "known", partitioned: false, partitionsListed: 0 });
    render(<Harness />);
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "persistent://other/ns/nothing" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("No topic named persistent://other/ns/nothing exists.");
    fireEvent.change(input, { target: { value: "persistent://other/ns/known" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ipc.calls.at(-1)).toMatchObject({ command: "broker_open_topic", args: { tenant: "other", namespace: "ns", topic: "known" } });
    // Persistence (`db_*` app_kv) is not a Broker command and is `unclassified`; classify the broker_* calls only.
    const broker = ipc.calls.filter((call) => call.command.startsWith("broker_"));
    expect(broker.some((call) => call.command === "broker_find_topic")).toBe(true);
    expect(broker.every((call) => ["local", "nonLoading"].includes(ipcLoadClass(call.command)))).toBe(true);
  });

  it("a malformed pasted URI says so and opens nothing", async () => {
    render(<Harness />);
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "persistent://only/two" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent("That is not a valid topic URI.");
    expect(ipc.calls.some((call) => call.command === "broker_open_topic" || call.command === "broker_find_topic")).toBe(false);
  });

  it("a failed open stays in the palette with one sentence (onError)", async () => {
    render(<Harness openTopic={() => Promise.reject(new Error("open exploded"))} />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "paym" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(screen.getByRole("alert")).toHaveTextContent(/Could not open persistent:\/\/public\/default\/payments\./);
    expect(screen.getByRole("note", { hidden: true })).toHaveTextContent("open exploded");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("palette_warm_and_search_issue_only_non_loading_calls_until_a_result_is_chosen (Invariant 9)", async () => {
    render(<Harness />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    for (const value of ["o", "ordr", "paym", "persistent://other/ns/known"]) fireEvent.change(input, { target: { value } });
    await flush();
    const broker = ipc.calls.filter((call) => call.command.startsWith("broker_"));
    expect(broker.length).toBeGreaterThan(0);
    expect(broker.map((call) => ipcLoadClass(call.command)).filter((kind) => kind !== "local" && kind !== "nonLoading")).toEqual([]);
    expect(broker.some((call) => call.command === "broker_open_topic" || call.command === "broker_get_topic_workspace")).toBe(false);
  });

  it("a palette reopened while the index is warming sees the build finish (re-review R2)", async () => {
    ipc.handlers.broker_list_topic_names = (args) => new Promise((resolve) => setTimeout(() => resolve(envelope(args.namespace === "default" ? [PAYMENTS] : [])), 5_000));
    const first = render(<Harness />);
    await flush();
    expect(screen.getByText(/Indexing namespaces/)).toBeInTheDocument();
    first.unmount();
    render(<Harness />);
    await flush();
    expect(screen.getByText(/Indexing namespaces/)).toBeInTheDocument();
    await flush(10_000);
    await flush();
    expect(screen.queryByText(/Indexing namespaces/)).toBeNull();
    fireEvent.change(screen.getByRole("combobox", SEARCH), { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/default\/payments/ })).toBeInTheDocument();
  });

  it("a complete index is reused for the TTL and rebuilt after it (fake timers)", async () => {
    const first = render(<Harness />);
    await flush();
    await flush();
    const built = nameListCalls().length;
    expect(built).toBe(2);
    first.unmount();
    await flush(NAME_INDEX_TTL_MS - 1_000);
    render(<Harness />).unmount();
    await flush();
    expect(nameListCalls()).toHaveLength(built);
    await flush(2_000);
    render(<Harness />);
    await flush();
    await flush();
    expect(nameListCalls()).toHaveLength(built * 2);
  });

  it("stops at the namespace cap and says so in one sentence", async () => {
    ipc.handlers.broker_list_namespaces = () => envelope(Array.from({ length: MAX_INDEXED_NAMESPACES + 5 }, (_, i) => ({ tenant: "public", name: `n${i}`, full: `public/n${i}` })));
    ipc.handlers.broker_list_topic_names = () => envelope([]);
    render(<Harness />);
    await flush();
    await flush();
    expect(nameListCalls()).toHaveLength(MAX_INDEXED_NAMESPACES);
    expect(screen.getByText(`Only the first ${MAX_INDEXED_NAMESPACES} namespaces are searched.`)).toBeInTheDocument();
  });

  it("a failed index is shown once and retried on the next open, never cached", async () => {
    let failing = true;
    ipc.handlers.broker_list_topic_names = (args) => (failing && args.namespace === "default" ? failure : envelope(args.namespace === "default" ? [PAYMENTS] : []));
    const first = render(<Harness />);
    await flush();
    await flush();
    expect(screen.getByText("Some namespaces were not indexed.")).toBeInTheDocument();
    expect(screen.getByRole("note", { hidden: true })).toHaveTextContent("list failed");
    first.unmount();
    failing = false;
    render(<Harness />);
    await flush();
    await flush();
    expect(screen.queryByText("Some namespaces were not indexed.")).toBeNull();
    fireEvent.change(screen.getByRole("combobox", SEARCH), { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /persistent:\/\/public\/default\/payments/ })).toBeInTheDocument();
  });

  it("a list carrying a coverage warning is partial: one sentence, and not cached", async () => {
    let warn = true;
    ipc.handlers.broker_list_topic_names = (args) => envelope(args.namespace === "default" ? [PAYMENTS] : [], { warnings: warn ? ["Only 3 of 4 partitions were listed."] : [] });
    const first = render(<Harness />);
    await flush();
    await flush();
    expect(screen.getByText("Some namespaces were not indexed.")).toBeInTheDocument();
    first.unmount();
    warn = false;
    const before = nameListCalls().length;
    render(<Harness />);
    await flush();
    await flush();
    expect(nameListCalls().length).toBeGreaterThan(before);
    expect(screen.queryByText("Some namespaces were not indexed.")).toBeNull();
  });

  it("ranks the short name first (exact > prefix > substring > fuzzy) and says how many more match (Ruling D21)", async () => {
    const fuzzy = Array.from({ length: 60 }, (_, i) => ({ fullName: `persistent://public/aaa/p${i}a-y-m`, shortName: `p${i}a-y-m`, persistent: true, partitioned: false }));
    ipc.handlers.broker_list_namespaces = () => envelope([{ tenant: "public", name: "aaa", full: "public/aaa" }, { tenant: "public", name: "zzz", full: "public/zzz" }]);
    ipc.handlers.broker_list_topic_names = (args) => envelope(args.namespace === "aaa" ? fuzzy : [{ fullName: "persistent://public/zzz/paym", shortName: "paym", persistent: true, partitioned: false }]);
    render(<Harness />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "paym" } });
    expect(screen.getAllByRole("option")[0]).toHaveAccessibleName(/persistent:\/\/public\/zzz\/paym/);
    expect(screen.getAllByRole("option")).toHaveLength(50);
    expect(screen.getByText(/^\d+ more \u2014 refine the search$/).textContent).toBe("11 more \u2014 refine the search");
    fireEvent.change(input, { target: { value: "paym" } });
    fireEvent.change(input, { target: { value: "pay" } });
    expect(screen.getAllByRole("option")[0]).toHaveAccessibleName(/zzz\/paym/);
  });

  it("a second Enter while the open is in flight does nothing (busy until the open settles)", async () => {
    let release: () => void = () => {};
    const openTopic = vi.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    render(<Harness openTopic={openTopic} />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "paym" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getAllByRole("option")[0]);
    await flush();
    expect(openTopic).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    release();
    await flush();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("scrolls the active option into view on arrow navigation", async () => {
    const scroll = vi.fn();
    Element.prototype.scrollIntoView = scroll;
    render(<Harness />);
    await flush();
    await flush();
    scroll.mockClear();
    fireEvent.keyDown(screen.getByRole("combobox", SEARCH), { key: "ArrowDown" });
    expect(scroll).toHaveBeenCalledWith({ block: "nearest" });
    expect(scroll.mock.contexts.at(-1)).toBe(screen.getAllByRole("option")[1]);
  });

  it("a list call that throws is a partial-build warning, uncached, and the scan continues", async () => {
    let throwing = true;
    ipc.handlers.broker_list_topic_names = (args) => {
      if (throwing && args.namespace === "p1") throw new Error("socket closed");
      return envelope(args.namespace === "default" ? [PAYMENTS] : []);
    };
    const first = render(<Harness />);
    await flush();
    await flush();
    expect(screen.getByText("Some namespaces were not indexed.")).toBeInTheDocument();
    expect(screen.getByRole("note", { hidden: true })).toHaveTextContent("socket closed");
    fireEvent.change(screen.getByRole("combobox", SEARCH), { target: { value: "paym" } });
    expect(screen.getByRole("option", { name: /default\/payments/ })).toBeInTheDocument();
    first.unmount();
    throwing = false;
    const before = nameListCalls().length;
    render(<Harness />);
    await flush();
    await flush();
    expect(nameListCalls().length).toBeGreaterThan(before);
  });

  it("picking an index entry hands it to the open rule even if the topic was deleted since", async () => {
    ipc.handlers.broker_open_topic = () => envelope({ ...OPEN_CONFIRM, state: "notFound", fullName: "persistent://public/default/payments" });
    render(<Harness />);
    await flush();
    await flush();
    const input = screen.getByRole("combobox", SEARCH);
    fireEvent.change(input, { target: { value: "paym" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await flush();
    expect(ipc.calls.filter((call) => call.command === "broker_open_topic")).toHaveLength(1);
  });

  it("is a labelled modal dialog with listbox/option keyboard navigation, trapped focus, and restores focus on close", async () => {
    function Opener() {
      const [open, setOpen] = useState(false);
      return (<><button type="button" onClick={() => setOpen(true)}>Open palette</button>{open && <Palette onClose={() => setOpen(false)} />}</>);
    }
    function Palette({ onClose: close }: { onClose(): void }) {
      const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
      const workspace = useConsoleWorkspace(controller, { persist: false });
      const summaries = useTopicSummaries(workspace.connection, workspace.scope, { random: () => 0 });
      return <ConsolePalette workspace={workspace} summaries={summaries} onClose={close} onRefresh={summaries.refresh} onNavigate={workspace.setDestination} />;
    }
    render(<Opener />);
    const trigger = screen.getByRole("button", { name: "Open palette" });
    trigger.focus();
    fireEvent.click(trigger);
    await flush();
    await flush();
    const dialog = screen.getByRole("dialog", { name: "Broker command palette" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    const input = screen.getByRole("combobox", SEARCH);
    expect(input).toHaveFocus();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    // Only the input is tabbable, so Tab and Shift+Tab stay on it.
    fireEvent.keyDown(input, { key: "Tab" });
    expect(dialog.contains(document.activeElement)).toBe(true);
    const options = screen.getAllByRole("option");
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", options[0].id);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    expect(input).toHaveAttribute("aria-activedescendant", screen.getAllByRole("option")[1].id);
    fireEvent.keyDown(input, { key: "ArrowUp" });
    fireEvent.keyDown(input, { key: "ArrowUp" });
    expect(screen.getAllByRole("option").at(-1)).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(input, { key: "Escape" });
    await flush();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(trigger).toHaveFocus();
  });

  it("Escape closes only the palette: an open drawer and a pending open confirm stay (final review M8)", async () => {
    // 1c's drawer and confirm yield Escape to any [aria-modal="true"] dialog (final review I2);
    // the palette is a modal Dialog opened after them, the order a real session has.
    const onCancel = vi.fn();
    const pending = { key: "idle", tab: "overview", scrollTop: 0, status: { state: "confirm", result: OPEN_CONFIRM },
      target: { connectionId: "c1", configVersion: 1, environmentFingerprint: "fp-1", fullName: "persistent://public/p1/idle", tenant: "public", namespace: "p1", shortName: "idle", persistent: true } } as ConsoleTabView;
    function Layers() {
      const [drawer, setDrawer] = useState(true);
      const [palette, setPalette] = useState(false);
      const closeDrawer = useCallback(() => setDrawer(false), []);
      return (
        <div className="broker-console">
          <button type="button" onClick={() => setPalette(true)}>Palette</button>
          <OpenConfirmDialog pending={pending} onConfirm={vi.fn()} onCancel={onCancel} />
          <ConsoleDrawer open={drawer} title="Send to orders" expanded={false} onExpandedChange={vi.fn()} onClose={closeDrawer}>Body</ConsoleDrawer>
          {palette && <Harness />}
        </div>
      );
    }
    render(<Layers />);
    await flush();
    fireEvent.click(screen.getByRole("button", { name: "Palette" }));
    await flush();
    fireEvent.keyDown(screen.getByRole("combobox", SEARCH), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
    expect(onCancel).not.toHaveBeenCalled();
    expect(screen.getByRole("alertdialog", { name: "Open idle?" })).toBeInTheDocument();
    expect(screen.getByRole("complementary", { name: "Send to orders" })).toBeInTheDocument();
  });

  it("palette_rerender_with_new_onClose_neither_rescrolls_nor_reranks (Final review I1)", async () => {
    const scroll = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scroll;
    try {
      render(<TickingParent />);
      await flush();
      await flush();
      const input = screen.getByRole("combobox", SEARCH);
      fireEvent.change(input, { target: { value: "o" } });
      fireEvent.keyDown(input, { key: "ArrowDown" });
      const names = () => screen.getAllByRole("option").map((option) => option.getAttribute("aria-label"));
      const before = names();
      expect(before.length).toBeGreaterThan(1);
      const calls = scroll.mock.calls.length;
      await flush(5000);
      expect(scroll.mock.calls.length).toBe(calls);
      expect(names()).toEqual(before);
      expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
    } finally { Element.prototype.scrollIntoView = original; }
  });

  it("palette_destination_commands_go_through_onNavigate (Final review cross-plan 2)", async () => {
    const setDestination = vi.fn();
    function Guarded() {
      const controller = useMemo(() => ({ connections: [CONNECTION], activeId: "c1", state: "ready" as const, setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() }), []);
      const workspace = useConsoleWorkspace(controller, { persist: false });
      const summaries = useTopicSummaries(workspace.connection, workspace.scope, { random: () => 0 });
      return <ConsolePalette workspace={{ ...workspace, setDestination }} summaries={summaries} onClose={onClose} onRefresh={summaries.refresh} onNavigate={onNavigate} />;
    }
    render(<Guarded />);
    await flush();
    fireEvent.click(screen.getByRole("option", { name: /Go to Subscriptions/ }));
    await flush();
    expect(onNavigate).toHaveBeenCalledWith("subscriptions");
    expect(setDestination).not.toHaveBeenCalled();
    onNavigate.mockReset();
    fireEvent.click(screen.getByRole("option", { name: /Go to Connections/ }));
    await flush();
    expect(onNavigate).toHaveBeenCalledWith("connections");
    onNavigate.mockReset();
    fireEvent.click(screen.getByRole("option", { name: /Go to Topics/ }));
    await flush();
    expect(onNavigate).toHaveBeenCalledWith("topics");
    expect(setDestination).not.toHaveBeenCalled();
  });
});
