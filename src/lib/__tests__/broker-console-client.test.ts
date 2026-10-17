import { beforeEach, describe, expect, it, vi } from "vitest";
import { OBSERVED_WORKSPACE, OPEN_CONFIRM, SUMMARIES, V6B_POLICY, defaultHandlers, envelope } from "@/test/console-fixtures";
import { ipcLoadClass } from "@/lib/broker-console/ipc-classes";
import existenceGolden from "../../../src-tauri/tests/fixtures/broker/console-p1/topic-existence.wire.json";
import namesGolden from "../../../src-tauri/tests/fixtures/broker/console-p1/topic-names.wire.json";
import createGolden from "../../../src-tauri/tests/fixtures/broker/console-p1/create-topic-results.wire.json";

const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({ invoke: (...args: unknown[]) => invokeMock(...args) }));
const client = await import("../broker-console-client");

const REF = { tenant: "public", namespace: "p1", topic: "x", persistent: true };
const REQUEST = { ageScope: "measured" as const, internalStats: true, inactivePolicy: true, observe: {} };
const CREATE = { tenant: "public", namespace: "p1", name: "new", persistent: true, partitions: 0 };

/** One call per exported client function, with a well-formed golden answer. */
const CALLS: Record<keyof typeof client, { call: () => Promise<unknown>; answer: unknown }> = {
  getTopicSummaries: { call: () => client.getTopicSummaries("c1", "public", "p1", true), answer: envelope(structuredClone(SUMMARIES)) },
  findTopic: { call: () => client.findTopic("c1", REF), answer: envelope(structuredClone(existenceGolden.partitioned)) },
  listTopicNames: { call: () => client.listTopicNames("c1", "public", "p1", true), answer: envelope(structuredClone(namesGolden)) },
  beginTopicSession: { call: () => client.beginTopicSession("c1"), answer: "session-1" },
  openTopic: { call: () => client.openTopic("c1", "s-1", REF, false), answer: envelope(structuredClone(OPEN_CONFIRM)) },
  closeTopic: { call: () => client.closeTopic("s-1", "persistent://public/p1/x"), answer: undefined },
  getTopicWorkspace: { call: () => client.getTopicWorkspace("c1", "s-1", REF, false, REQUEST), answer: envelope(structuredClone(OBSERVED_WORKSPACE)) },
  getCreateTopicPolicy: { call: () => client.getCreateTopicPolicy("c1", "public", "p1"), answer: envelope(structuredClone(V6B_POLICY)) },
  createTopic: { call: () => client.createTopic("c1", CREATE), answer: envelope(structuredClone(createGolden.created)) },
};

/** Adds an unpromised field to the DTO inside an envelope. */
function withExtraField(answer: unknown): unknown {
  const data = (answer as { data: unknown }).data;
  const tampered = Array.isArray(data) ? [{ ...data[0], extra: 1 }, ...data.slice(1)] : { ...(data as object), extra: 1 };
  return { ...(answer as object), data: tampered };
}

// Braces matter: a hook returning a function has it called as cleanup.
beforeEach(() => { invokeMock.mockReset(); });

describe("broker-console-client", () => {
  it("sends the exact command names and camelCase arguments", async () => {
    const expected: Record<keyof typeof client, [string, Record<string, unknown>]> = {
      getTopicSummaries: ["broker_get_topic_summaries", { connectionId: "c1", tenant: "public", namespace: "p1", includeNonPersistent: true, includeSnapshot: true }],
      findTopic: ["broker_find_topic", { connectionId: "c1", tenant: "public", namespace: "p1", topic: "x", persistent: true }],
      listTopicNames: ["broker_list_topic_names", { connectionId: "c1", tenant: "public", namespace: "p1", includeNonPersistent: true }],
      beginTopicSession: ["broker_begin_topic_session", { connectionId: "c1" }],
      openTopic: ["broker_open_topic", { connectionId: "c1", sessionId: "s-1", tenant: "public", namespace: "p1", topic: "x", persistent: true, confirmed: false }],
      closeTopic: ["broker_close_topic", { sessionId: "s-1", fullName: "persistent://public/p1/x" }],
      getTopicWorkspace: ["broker_get_topic_workspace", { connectionId: "c1", sessionId: "s-1", tenant: "public", namespace: "p1", topic: "x", persistent: true, partitioned: false, request: REQUEST }],
      getCreateTopicPolicy: ["broker_get_create_topic_policy", { connectionId: "c1", tenant: "public", namespace: "p1" }],
      createTopic: ["broker_create_topic", { connectionId: "c1", request: { tenant: "public", namespace: "p1", name: "new", persistent: true, partitions: 0 } }],
    };
    for (const [name, { call, answer }] of Object.entries(CALLS) as Array<[keyof typeof client, (typeof CALLS)[keyof typeof client]]>) {
      invokeMock.mockResolvedValueOnce(answer);
      await call();
      expect(invokeMock, name).toHaveBeenLastCalledWith(...expected[name]);
    }
  });

  it("skips the snapshot read only when asked (Ruling F1)", async () => {
    invokeMock.mockResolvedValueOnce(envelope(structuredClone(SUMMARIES)));
    await client.getTopicSummaries("c1", "public", "p1", false, false);
    expect(invokeMock).toHaveBeenLastCalledWith("broker_get_topic_summaries", { connectionId: "c1", tenant: "public", namespace: "p1", includeNonPersistent: false, includeSnapshot: false });
  });

  it("exposes no loading command except the workspace read (Invariant 9)", async () => {
    const issued = new Map<string, string>();
    for (const [name, { call, answer }] of Object.entries(CALLS)) {
      invokeMock.mockResolvedValueOnce(answer);
      await call();
      issued.set(name, invokeMock.mock.lastCall![0] as string);
    }
    expect([...issued.keys()].sort()).toEqual(Object.keys(client).sort());
    const byClass = (cls: string) => [...issued.values()].filter((command) => ipcLoadClass(command) === cls);
    expect(byClass("loading")).toEqual(["broker_get_topic_workspace"]);
    expect(byClass("explicitWrite")).toEqual(["broker_create_topic"]);
    expect(byClass("unclassified")).toEqual([]);
    for (const command of issued.values()) {
      expect(["local", "nonLoading", "loading", "explicitWrite"], command).toContain(ipcLoadClass(command));
    }
  });

  it("rejects a DTO carrying a field the backend did not promise, for every parsed command", async () => {
    for (const [name, { call, answer }] of Object.entries(CALLS)) {
      if (name === "beginTopicSession" || name === "closeTopic") continue;
      invokeMock.mockResolvedValueOnce(withExtraField(answer));
      await expect(call(), name).rejects.toThrow(/unknown field: extra/);
    }
  });

  it("rejects an idle summary row carrying metrics instead of rendering it", async () => {
    const broken = structuredClone(SUMMARIES);
    const idle = broken.rows.find((row) => row.loadState === "idle")!;
    idle.metrics = broken.rows.find((row) => row.metrics)!.metrics;
    invokeMock.mockResolvedValueOnce(envelope(broken));
    await expect(client.getTopicSummaries("c1", "public", "p1", true)).rejects.toThrow(/only loaded rows carry metrics/);
  });

  it("rejects a created result whose partition count contradicts its layout", async () => {
    invokeMock.mockResolvedValueOnce(envelope({ outcome: "created", fullName: "persistent://public/p1/new", partitioned: false, partitions: 3 }));
    await expect(client.createTopic("c1", CREATE)).rejects.toThrow(/partitions must be 0/);
  });

  it("passes a failed envelope through without parsing absent data", async () => {
    invokeMock.mockResolvedValueOnce({ source: "pulsar-admin-rest", observedAt: "x", freshnessMs: 0, warnings: [], error: { code: "FORBIDDEN", message: "no", retryable: false } });
    const result = await client.getTopicSummaries("c1", "public", "p1", false);
    expect(result.data).toBeUndefined();
    expect(result.error).toEqual({ code: "FORBIDDEN", message: "no", retryable: false });
  });

  it("keeps envelope warnings next to the parsed data", async () => {
    invokeMock.mockResolvedValueOnce(envelope(structuredClone(namesGolden), { warnings: ["Non-persistent topics could not be listed."] }));
    const result = await client.listTopicNames("c1", "public", "p1", true);
    expect(result.warnings).toEqual(["Non-persistent topics could not be listed."]);
    expect(result.data?.map((name) => name.shortName)).toEqual(["live", "events", "ghost", "idle", "orders"]);
  });

  it("accepts every answer the shared default handlers give", async () => {
    const handlers = defaultHandlers();
    invokeMock.mockImplementation((command: string, args: Record<string, unknown>) => handlers[command](args));
    const opened = await client.openTopic("c1", await client.beginTopicSession("c1"), { ...REF, topic: "orders" }, false);
    expect(opened.data).toMatchObject({ state: "opened", fullName: "persistent://public/p1/orders", loadState: "loaded" });
    expect((await client.findTopic("c1", REF)).data).toEqual({ fullName: "persistent://public/p1/x", exists: true, partitioned: false, partitionsListed: 0 });
    expect((await client.listTopicNames("c1", "public", "p1", true)).data).toHaveLength(SUMMARIES.rows.length);
    for (const call of [
      () => client.getTopicSummaries("c1", "public", "p1", true),
      () => client.getTopicWorkspace("c1", "session-1", REF, false, REQUEST),
      () => client.getCreateTopicPolicy("c1", "public", "p1"),
    ]) await expect(call()).resolves.toMatchObject({ source: "pulsar-admin-rest" });
  });

  it("validates the before-create policy observation", async () => {
    invokeMock.mockResolvedValueOnce(envelope(structuredClone(V6B_POLICY)));
    expect((await client.getCreateTopicPolicy("c1", "public", "p1")).data).toEqual({
      status: "known", freshness: "live", observedAt: "2026-10-16T08:00:00Z",
      value: {
        deletes: true, mode: "delete_when_no_subscriptions", maxInactiveSeconds: 60, checkFrequencySeconds: 60,
        source: "broker", partitionedMetadataDeleted: false, topicPolicyMayDiffer: true,
      },
    });

    const forbidden = { status: "forbidden", reason: "namespace inactive-topic policy: permission denied" };
    invokeMock.mockResolvedValueOnce(envelope(forbidden));
    expect((await client.getCreateTopicPolicy("c1", "public", "p1")).data).toEqual({ status: "forbidden", reason: "namespace inactive-topic policy: permission denied" });

    const known = structuredClone(V6B_POLICY) as unknown as { value: Record<string, unknown> };
    invokeMock.mockResolvedValueOnce(envelope({ ...known, value: { ...known.value, ttl: 1 } }));
    await expect(client.getCreateTopicPolicy("c1", "public", "p1")).rejects.toThrow(/unknown field: ttl/);

    invokeMock.mockResolvedValueOnce(envelope({ status: "known", observedAt: "2026-10-16T08:00:00Z", value: known.value }));
    await expect(client.getCreateTopicPolicy("c1", "public", "p1")).rejects.toThrow(/requires freshness/);
  });
});
