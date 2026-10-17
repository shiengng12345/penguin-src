import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { CAPABILITIES, CONNECTION, NOW, READ_ONLY_CONNECTION } from "@/test/console-fixtures";
import { ConsoleDrawer } from "../primitives/ConsoleDrawer";
import { ConsoleTopBar } from "../shell/ConsoleTopBar";

const controller: UseBrokerConnectionsResult = {
  connections: [CONNECTION, READ_ONLY_CONNECTION], activeId: "c2", state: "ready",
  setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn(),
};
const handlers = () => ({ onSelectConnection: vi.fn(), onRetry: vi.fn(), onDiagnostics: vi.fn(), onPalette: vi.fn(), onHome: vi.fn() });

describe("ConsoleTopBar", () => {
  it("shows the environment chip, the read-only lock and three separate statuses", () => {
    const h = handlers();
    render(<ConsoleTopBar controller={controller} connection={READ_ONLY_CONNECTION} nowMs={NOW} {...h} />);
    expect(screen.getByRole("combobox", { name: "Active Broker connection" })).toHaveTextContent("QAT");
    expect(screen.getByText("qat")).toBeInTheDocument();
    expect(screen.getByLabelText("Read-only connection")).toBeInTheDocument();
    for (const name of ["Admin: ok", "Binary: ok", "Produce: locked"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Produce: locked" })).toHaveAttribute("data-state", "locked");

    fireEvent.click(screen.getByRole("button", { name: /^Admin:/ }));
    const popover = screen.getByRole("dialog", { name: "Admin status" });
    expect(popover).toHaveTextContent("4 ms");
    expect(popover).toHaveTextContent("Checked 1 min ago");
    fireEvent.click(within(popover).getByRole("button", { name: "Retry" }));
    expect(h.onRetry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: /^Produce:/ }));
    expect(screen.queryByRole("dialog", { name: "Admin status" })).toBeNull();
    const produce = screen.getByRole("dialog", { name: "Produce status" });
    expect(produce).toHaveTextContent("This connection is read-only.");
    fireEvent.click(within(produce).getByRole("button", { name: "Diagnostics" }));
    expect(h.onDiagnostics).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole("button", { name: /Search topics and commands/ }));
    expect(h.onPalette).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Home" }));
    expect(h.onHome).toHaveBeenCalledOnce();
  });

  it("selects another connection through the switcher", () => {
    const h = handlers();
    render(<ConsoleTopBar controller={controller} connection={READ_ONLY_CONNECTION} nowMs={NOW} {...h} />);
    fireEvent.click(screen.getByRole("combobox", { name: "Active Broker connection" }));
    fireEvent.click(screen.getByRole("option", { name: /Local/ }));
    expect(h.onSelectConnection).toHaveBeenCalledWith("c1");
  });

  it("shows no environment chip or lock without a connection", () => {
    render(<ConsoleTopBar controller={{ ...controller, connections: [], activeId: null, state: "empty" }} connection={null} nowMs={NOW} {...handlers()} />);
    expect(screen.queryByLabelText("Read-only connection")).toBeNull();
    expect(screen.getByRole("button", { name: "Admin: not measured" })).toHaveAttribute("data-state", "unknown");
  });

  it("puts the Produce-unknown detail behind an Evidence disclosure", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Produce:/ }));
    const popover = screen.getByRole("dialog", { name: "Produce status" });
    expect(popover).toHaveTextContent("Produce permission is not measured.");
    const evidence = within(popover).getByText("Evidence").closest("details") as HTMLDetailsElement;
    expect(evidence.open).toBe(false);
    expect(evidence).toHaveTextContent("Writable configuration alone never grants Produce.");
  });

  it("flags stale evidence in the popover", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW + 16 * 60_000} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Binary:/ }));
    expect(screen.getByRole("dialog", { name: "Binary status" })).toHaveTextContent("Stale");
  });

  it("marks stale evidence on the indicator itself, by name, state and glyph", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW + 16 * 60_000} {...handlers()} />);
    const admin = screen.getByRole("button", { name: "Admin: stale" });
    expect(admin).toHaveAttribute("data-state", "stale");
    expect(admin).toHaveTextContent("◔");
    expect(screen.getByRole("button", { name: "Binary: stale" })).toBeInTheDocument();
  });

  it("never lets staleness hide a failure on the trigger", () => {
    const down = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: null } } } };
    render(<ConsoleTopBar controller={controller} connection={down} nowMs={NOW + 16 * 60_000} {...handlers()} />);
    const binary = screen.getByRole("button", { name: "Binary: failed (stale)" });
    expect(binary).toHaveAttribute("data-state", "failed");
    expect(binary).toHaveTextContent("✕◔");
  });

  it("shows a failed latest check as Admin failed with Binary and Produce not measured", () => {
    render(<ConsoleTopBar controller={controller} connection={{ ...CONNECTION, lastStatus: "unreachable" }} nowMs={NOW} {...handlers()} />);
    expect(screen.getByRole("button", { name: "Admin: failed" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Binary: not measured" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Produce: not measured" })).toBeInTheDocument();
  });

  it("distinguishes ok, failed and not-measured by name and non-colour glyph", () => {
    const down = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: "connection refused" } } } };
    render(<ConsoleTopBar controller={controller} connection={down} nowMs={NOW} {...handlers()} />);
    expect(screen.getByRole("button", { name: "Admin: ok" })).toHaveTextContent("✓");
    expect(screen.getByRole("button", { name: "Binary: failed" })).toHaveTextContent("✕");
    expect(screen.getByRole("button", { name: "Produce: not measured" })).toHaveTextContent("?");
  });

  it("puts raw broker text behind Evidence and keeps primary copy to one sentence", () => {
    const down = { ...CONNECTION, capabilities: { ...CAPABILITIES, endpoints: { ...CAPABILITIES.endpoints, binary_protocol: { ...CAPABILITIES.endpoints.binary_protocol, ok: false, reason: "connection refused" } } } };
    render(<ConsoleTopBar controller={controller} connection={down} nowMs={NOW} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: "Binary: failed" }));
    const popover = screen.getByRole("dialog", { name: "Binary status" });
    expect(popover).toHaveTextContent("The request failed.");
    expect(within(popover).getByText("connection refused").closest("details")).not.toBeNull();
  });

  it("returns focus to the trigger when the popover closes", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW} {...handlers()} />);
    const trigger = screen.getByRole("button", { name: "Admin: ok" });
    fireEvent.click(trigger);
    fireEvent.keyDown(trigger, { key: "Escape" });
    expect(trigger).toHaveFocus();
    fireEvent.click(trigger);
    fireEvent.click(within(screen.getByRole("dialog", { name: "Admin status" })).getByRole("button", { name: "Retry" }));
    expect(trigger).toHaveFocus();
  });

  it("ignores Escape while an input method is composing", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: "Admin: ok" }));
    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    expect(screen.getByRole("dialog", { name: "Admin status" })).toBeInTheDocument();
  });

  it("closes the popover on an outside press", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: /^Admin:/ }));
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "Admin status" })).toBeNull();
  });
});

describe("Escape layering (status popover above the drawer)", () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => { vi.useRealTimers(); });

  it("closes only the popover first, then the drawer", () => {
    const onClose = vi.fn();
    render(
      <>
        <ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={Date.now()} {...handlers()} />
        <main><ConsoleDrawer open title="Send" expanded={false} onExpandedChange={vi.fn()} onClose={onClose}>body</ConsoleDrawer></main>
      </>,
    );
    fireEvent.click(screen.getByRole("button", { name: /^Admin:/ }));
    act(() => { fireEvent.keyDown(screen.getByRole("button", { name: /^Admin:/ }), { key: "Escape" }); });
    expect(screen.queryByRole("dialog", { name: "Admin status" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
