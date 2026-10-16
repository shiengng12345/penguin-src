import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrokerPayloadTemplate } from "../broker-phase-d";

const hydrateMock = vi.fn();
const getMock = vi.fn();
const setMock = vi.fn();
const deleteMock = vi.fn();

vi.mock("../app-persistence", () => ({
  hydratePersistedValues: (...args: unknown[]) => hydrateMock(...args),
  getPersistedValue: (...args: unknown[]) => getMock(...args),
  setPersistedValueConfirmed: (...args: unknown[]) => setMock(...args),
  deletePersistedValue: (...args: unknown[]) => deleteMock(...args),
}));

const { deleteBrokerTemplate, listBrokerTemplates, saveBrokerTemplate } = await import("../broker-template-store");

const template: BrokerPayloadTemplate = {
  id: "template-1",
  name: "Order probe",
  environment: {
    connectionId: "conn-1",
    configVersion: 1,
    environmentKind: "fixture",
    displayName: "Fixture",
    fingerprint: "env-1",
  },
  topic: { tenant: "public", namespace: "default", topic: "orders", persistent: true },
  schemaVersion: null,
  payloadEncoding: "json",
  payload: '{"id":1}',
  key: null,
  keyEncoding: "utf8",
  properties: [],
  eventTimeMs: null,
  createdAt: 1,
  updatedAt: 1,
};

describe("broker template store", () => {
  beforeEach(() => {
    hydrateMock.mockReset().mockResolvedValue({});
    getMock.mockReset().mockReturnValue(null);
    setMock.mockReset();
    deleteMock.mockReset();
  });

  it("persists templates under an environment-scoped key with a bounded list", async () => {
    await saveBrokerTemplate(template);
    expect(setMock).toHaveBeenCalledOnce();
    expect(setMock.mock.calls[0][0]).toContain("broker:templates:");
    expect(JSON.parse(setMock.mock.calls[0][1])).toEqual([template]);
  });

  it("loads only valid templates and does not leak malformed storage into the UI", async () => {
    getMock.mockReturnValue(JSON.stringify([template, { id: "broken" }, "not-an-object"]));
    await expect(listBrokerTemplates(template.environment)).resolves.toEqual([template]);
  });

  it("deletes one template without deleting the environment namespace", async () => {
    getMock.mockReturnValue(JSON.stringify([template]));
    await deleteBrokerTemplate(template.environment, template.id);
    expect(setMock).toHaveBeenCalledWith(expect.stringContaining("broker:templates:"), "[]");
    expect(deleteMock).not.toHaveBeenCalled();
  });
});
