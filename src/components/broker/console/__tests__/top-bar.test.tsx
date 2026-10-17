import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
import { CONNECTION, NOW, READ_ONLY_CONNECTION } from "@/test/console-fixtures";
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
    for (const name of ["Admin status", "Binary status", "Produce status"]) expect(screen.getByRole("button", { name })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Produce status" })).toHaveAttribute("data-state", "locked");

    fireEvent.click(screen.getByRole("button", { name: "Admin status" }));
    const popover = screen.getByRole("dialog", { name: "Admin status" });
    expect(popover).toHaveTextContent("4 ms");
    expect(popover).toHaveTextContent("Checked 1 min ago");
    fireEvent.click(within(popover).getByRole("button", { name: "Retry" }));
    expect(h.onRetry).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: "Produce status" }));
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
    expect(screen.getByRole("button", { name: "Admin status" })).toHaveAttribute("data-state", "unknown");
  });

  it("puts the Produce-unknown detail behind an Evidence disclosure", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: "Produce status" }));
    const popover = screen.getByRole("dialog", { name: "Produce status" });
    expect(popover).toHaveTextContent("Produce permission is not measured.");
    const evidence = within(popover).getByText("Evidence").closest("details") as HTMLDetailsElement;
    expect(evidence.open).toBe(false);
    expect(evidence).toHaveTextContent("Writable configuration alone never grants Produce.");
  });

  it("flags stale evidence in the popover", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW + 16 * 60_000} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: "Binary status" }));
    expect(screen.getByRole("dialog", { name: "Binary status" })).toHaveTextContent("Stale");
  });

  it("closes the popover on an outside press", () => {
    render(<ConsoleTopBar controller={controller} connection={CONNECTION} nowMs={NOW} {...handlers()} />);
    fireEvent.click(screen.getByRole("button", { name: "Admin status" }));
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
    fireEvent.click(screen.getByRole("button", { name: "Admin status" }));
    act(() => { fireEvent.keyDown(screen.getByRole("button", { name: "Admin status" }), { key: "Escape" }); });
    expect(screen.queryByRole("dialog", { name: "Admin status" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
