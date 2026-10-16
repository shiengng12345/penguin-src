import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
const mocks = vi.hoisted(() => ({ list: vi.fn(), probe: vi.fn(), value: vi.fn(), persist: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/broker-client", () => ({ listConnections: mocks.list, testConnection: mocks.probe, upsertConnection: vi.fn(), deleteConnection: vi.fn() }));
vi.mock("@/lib/app-persistence", () => ({ getPersistedValue: mocks.value, setPersistedValue: mocks.persist, deletePersistedValue: mocks.remove }));
import { useBrokerConnections } from "../useBrokerConnections";
import type { BrokerConnection } from "@penguin/broker-contracts";
const row = { id: "A", configVersion: 1 } as BrokerConnection;
beforeEach(() => { vi.clearAllMocks(); mocks.value.mockReturnValue("A"); });
it("ignores an older connection list and clears a deleted active selection", async () => {
  let resolveOld!: (value: BrokerConnection[]) => void;
  mocks.list.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; })).mockResolvedValueOnce([]);
  mocks.probe.mockResolvedValue(undefined);
  const { result } = renderHook(useBrokerConnections);
  await waitFor(() => expect(result.current.state).toBe("empty"));
  expect(result.current.activeId).toBeNull();
  await act(async () => resolveOld([row]));
  expect(result.current.connections).toEqual([]);
  expect(mocks.remove).toHaveBeenCalledWith("broker.activeConnectionId");
});
it("does not apply list completion after unmount", async () => {
  let resolve!: (value: BrokerConnection[]) => void;
  mocks.value.mockReturnValue(null);
  mocks.list.mockReturnValue(new Promise((r) => { resolve = r; }));
  const { unmount } = renderHook(useBrokerConnections); unmount();
  await act(async () => resolve([row]));
  expect(mocks.persist).not.toHaveBeenCalled();
});
