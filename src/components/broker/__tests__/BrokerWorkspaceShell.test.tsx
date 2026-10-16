import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { BrokerWorkspaceShell } from "../workspace/BrokerWorkspaceShell";
import type { BrokerConnection } from "@penguin/broker-contracts";
import type { UseBrokerConnectionsResult } from "@/hooks/useBrokerConnections";
afterEach(cleanup);
const connection = { id: "c", name: "Local", environmentKind: "local", configVersion: 1, environmentFingerprint: "f", readOnly: true, lastStatus: "unknown", lastCheckedAt: null } as BrokerConnection;
const controller: UseBrokerConnectionsResult = { connections: [connection], activeId: "c", state: "ready", setActive: vi.fn(), save: vi.fn(), remove: vi.fn(), test: vi.fn() };
it("uses one labeled local navigation, connection selector, honest evidence and real actions in every inherited theme", () => {
  const setDestination = vi.fn(), onClose = vi.fn(), onSearch = vi.fn();
  const { container, rerender } = render(<BrokerWorkspaceShell workspace={{ destination: "dashboard", setDestination, connectionController: controller, connection }} onClose={onClose} onSearch={onSearch}>Actual page</BrokerWorkspaceShell>);
  expect(screen.getByRole("status")).toHaveTextContent("Not measured");
  expect(screen.getByRole("combobox", { name: "Active Broker connection" })).toHaveValue("c");
  fireEvent.click(screen.getByRole("button", { name: "Explorer" })); expect(setDestination).toHaveBeenCalledWith("explorer");
  fireEvent.click(screen.getByRole("button", { name: "Home" })); expect(onClose).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Broker command palette" })); expect(onSearch).toHaveBeenCalledOnce();
  for (const theme of ["dark", "light", "penguin", "duck", "cat", "black-cat", "hamster", "rabbit"]) {
    container.setAttribute("data-theme", theme);
    expect(screen.getByRole("navigation", { name: "Broker destinations" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Playground" })).toBeVisible();
  }
  rerender(<BrokerWorkspaceShell workspace={{ destination: "connections", setDestination, connectionController: { ...controller, state: "error", error: "offline", connections: [], activeId: null }, connection: null }} onClose={onClose} onSearch={onSearch}>Actual error</BrokerWorkspaceShell>);
  expect(screen.getByRole("alert")).toHaveTextContent("Connections unavailable");
  expect(screen.getByRole("status")).toHaveTextContent("No active connection");
  rerender(<BrokerWorkspaceShell workspace={{ destination: "connections", setDestination, connectionController: { ...controller, state: "empty", connections: [], activeId: null }, connection: null }} onClose={onClose} onSearch={onSearch}>No saved connections</BrokerWorkspaceShell>);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("combobox")).toHaveDisplayValue("Select connection");
});
