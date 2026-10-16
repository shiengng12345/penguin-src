// useTopicDetail — state behind the topic detail pane `BrokerTopicsTab`
// opens on row selection. Same envelope discipline as every other
// broker-command hook: state from `data`/`warnings`, never `source`; every
// warning survives; a null/undefined `topic` (nothing selected) never
// issues a fetch at all.
import { act, renderHook, waitFor } from "@testing-library/react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type {
  CapabilitySnapshot,
  ObserveValue,
  ResultEnvelope,
  TopicDetail,
  TopicObserveDto,
  TopicSummary,
} from "@penguin/broker-contracts";
import { SHIPPED_SCOPE } from "@/test/broker-scope-fixtures";
import { defaultTopicObserve } from "@/test/broker-observe-fixtures";
import { withBrokerPollingSlot } from "@/lib/broker-polling";
import { BrokerRuntimeCache } from "@/lib/broker-workspace";

const getTopicDetailObserveMock = vi.fn();

vi.mock("@/lib/broker-client", () => ({
  getTopicDetailObserve: (...args: unknown[]) => getTopicDetailObserveMock(...args),
}));

const { useTopicDetail, deriveTopicDetailResult, buildTopicObserveRequest, primeVerifiedBrokerTopic } = await import("../useTopicDetail");

const TOPIC: TopicSummary = {
  fullName: "persistent://public/default/fpms_topup",
  shortName: "fpms_topup",
  tenant: "public",
  namespace: "default",
  persistent: true,
  partitions: 0,
  partitionNames: [],
};

const DETAIL: TopicDetail = {
  topic: "fpms_topup",
  stats: {
    msgRateIn: 1,
    msgRateOut: 1,
    msgThroughputIn: 1,
    msgThroughputOut: 1,
    averageMsgSize: 1,
    storageSize: "1",
    backlogSize: "0",
    msgInCounter: "1",
    msgOutCounter: "1",
    ownerBroker: "broker-1",
    publishers: [],
    oldestBacklogMessageAge: { state: "noBacklog" },
    subscriptions: [],
    // Whole-stage review item 4: the scope this codebase's `/stats` calls
    // actually send in production — see `src/test/broker-scope-fixtures.ts`.
    // This hook only passes the envelope's `data` through unchanged
    // (asserted below via `toEqual`), so the specific scope values are not
    // otherwise load-bearing for this file's tests.
    statsRequestScope: SHIPPED_SCOPE,
  },
  internal: {
    entriesAddedCounter: "1",
    numberOfEntries: 1,
    lastConfirmedEntry: { ledgerId: 1, entryId: 0 },
    cursors: [],
  },
  anomalies: [],
  indeterminate: [],
  observe: defaultTopicObserve(),
};

function envelope(overrides: Partial<ResultEnvelope<TopicDetail>> = {}): ResultEnvelope<TopicDetail> {
  return {
    data: DETAIL,
    source: "pulsar-admin-rest",
    observedAt: "2026-09-16T00:00:00.000Z",
    freshnessMs: 0,
    warnings: [],
    ...overrides,
  };
}

function known<T>(value: T): ObserveValue<T> {
  return {
    status: "known",
    value,
    freshness: "live",
    observedAt: "2026-09-18T00:00:00.000Z",
  };
}

beforeEach(() => {
  getTopicDetailObserveMock.mockReset();
});

describe("deriveTopicDetailResult", () => {
  it("is ready when data has no warnings", () => {
    expect(deriveTopicDetailResult(envelope()).state).toBe("ready");
  });

  it("is stale (not error) when data arrives alongside warnings, keeping every one", () => {
    const result = deriveTopicDetailResult(envelope({ warnings: ["a", "b"] }));
    expect(result.state).toBe("stale");
    expect(result.warnings).toEqual(["a", "b"]);
  });

  it("is error only when data is entirely absent", () => {
    const result = deriveTopicDetailResult({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-16T00:00:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "SOURCE_UNAVAILABLE", message: "connection refused", retryable: true },
    });
    expect(result.state).toBe("error");
    expect(result.errorMessage).toBe("connection refused");
  });
});

describe("useTopicDetail", () => {
  it("invalidates a queued detail before IPC when disabled while scheduler slots are held", async () => {
    const releases: Array<() => void> = [];
    const held = Array.from({ length: 4 }, () => withBrokerPollingSlot(() => new Promise<void>((resolve) => { releases.push(resolve); })));
    const { rerender } = renderHook(({ enabled }) => useTopicDetail("conn-queued", TOPIC, null, { enabled, autoRefreshMs: 0 }), { initialProps: { enabled: true } });
    rerender({ enabled: false });
    await act(async () => { releases.forEach((release) => release()); await Promise.all(held); });
    expect(getTopicDetailObserveMock).not.toHaveBeenCalled();
  });
  it("keeps exact original snapshot provenance and bounded metrics in the workspace cache", async () => {
    const cache = new BrokerRuntimeCache();
    getTopicDetailObserveMock.mockResolvedValue(envelope());
    const { result, rerender } = renderHook(({ enabled }) => useTopicDetail("conn-1", TOPIC, null, { enabled, configVersion: 3, environmentFingerprint: "f", runtimeCache: cache, autoRefreshMs: 0 }), { initialProps: { enabled: true } });
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({ data: undefined, observedAt: "2026-10-14T00:00:00Z", error: { code: "FORBIDDEN", message: "denied", retryable: false } }));
    act(() => result.current.refresh());
    await waitFor(() => expect(result.current.warnings.join()).toMatch(/denied/));
    expect(result.current.envelope?.observedAt).toBe("2026-09-16T00:00:00.000Z");
    expect(result.current.samples).toHaveLength(1);
    rerender({ enabled: false }); rerender({ enabled: true });
    await act(async () => {});
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2); // denied target remains stopped.
    expect(result.current.samples[0].msgInCounter).toBe("1");
  });
  it("disabled detail issues no initial/manual/poll IPC and retains historical snapshot", async () => {
    getTopicDetailObserveMock.mockResolvedValue(envelope());
    const { result, rerender } = renderHook(({ enabled }) => useTopicDetail("conn-1", TOPIC, null, { enabled, autoRefreshMs: 0 }), { initialProps: { enabled: false } });
    await act(async () => { result.current.refresh(); });
    expect(getTopicDetailObserveMock).not.toHaveBeenCalled();
    rerender({ enabled: true });
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));
    rerender({ enabled: false });
    await act(async () => { result.current.refresh(); });
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
    expect(result.current.detail).toEqual(DETAIL);
  });
  it("fetches nothing when no topic is selected", () => {
    renderHook(() => useTopicDetail("conn-1", null));
    expect(getTopicDetailObserveMock).not.toHaveBeenCalled();
  });

  it("fetches the selected topic's detail with its tenant/namespace/persistent flag", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, { partitionsOpen: true }));
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(getTopicDetailObserveMock).toHaveBeenCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      {
        nonPersistentTopics: true,
        nonPersistentCapabilityKnown: false,
        partitionMetadata: true,
        partitionedStatsMode: "perPartition",
        schemaCapabilityKnown: false,
        latestSchema: true,
        namespacePolicies: true,
      },
    );
    expect(result.current.detail).toEqual(DETAIL);
  });

  it("caches slow Observe sections and requests partitions only after the view opens", async () => {
    const slowObserve: TopicObserveDto = {
      ...defaultTopicObserve(),
      latestSchema: known({ requestedVersion: null, reportedVersion: "7", raw: { type: "JSON" } }),
      namespaceRetention: known({ scope: "namespace", kind: "retention", raw: { retentionTimeInMinutes: 60 } }),
      namespaceMessageTtl: known({ scope: "namespace", kind: "messageTtl", raw: { messageTTLInSeconds: 600 } }),
      namespaceBacklogQuotaMap: known({ scope: "namespace", kind: "backlogQuotaMap", raw: { destination_storage: "10G" } }),
    };
    getTopicDetailObserveMock.mockResolvedValueOnce(
      envelope({ data: { ...DETAIL, observe: slowObserve } }),
    );
    const { result, rerender } = renderHook(
      ({ partitionsOpen }) => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 0,
        partitionsOpen,
      }),
      { initialProps: { partitionsOpen: false } },
    );
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      expect.objectContaining({
        latestSchema: true,
        namespacePolicies: true,
        partitionMetadata: false,
        partitionedStatsMode: null,
      }),
    );

    getTopicDetailObserveMock.mockResolvedValueOnce(
      envelope({ data: { ...DETAIL, observe: defaultTopicObserve() } }),
    );
    rerender({ partitionsOpen: true });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      expect.objectContaining({
        latestSchema: false,
        namespacePolicies: false,
        partitionMetadata: true,
        partitionedStatsMode: "perPartition",
      }),
    );
    // The response omitted slow sections on this refresh, but the UI keeps
    // the last captured values instead of replacing them with notRequested.
    expect(result.current.detail?.observe.latestSchema).toEqual(slowObserve.latestSchema);
    expect(result.current.detail?.observe.namespaceRetention).toEqual(slowObserve.namespaceRetention);

    getTopicDetailObserveMock.mockResolvedValueOnce(
      envelope({ data: { ...DETAIL, observe: defaultTopicObserve() } }),
    );
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3));
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      expect.objectContaining({ latestSchema: true, namespacePolicies: true }),
    );
  });

  it("keeps a failed slow-section status in the five-minute cache until forced", async () => {
    const failedObserve: TopicObserveDto = {
      ...defaultTopicObserve(),
      latestSchema: { status: "forbidden", reason: "HTTP 403" },
    };
    getTopicDetailObserveMock.mockResolvedValueOnce(
      envelope({ data: { ...DETAIL, observe: failedObserve } }),
    );
    const { result, rerender } = renderHook(
      ({ partitionsOpen }) => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 0,
        partitionsOpen,
      }),
      { initialProps: { partitionsOpen: false } },
    );
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current.detail?.observe.latestSchema).toEqual(failedObserve.latestSchema);

    getTopicDetailObserveMock.mockResolvedValueOnce(
      envelope({ data: { ...DETAIL, observe: defaultTopicObserve() } }),
    );
    rerender({ partitionsOpen: true });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    expect(result.current.detail?.observe.latestSchema).toEqual(failedObserve.latestSchema);
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      expect.objectContaining({
        latestSchema: false,
        partitionMetadata: true,
        partitionedStatsMode: "perPartition",
      }),
    );
  });

  it("resets partition sampling when the selected Topic changes", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result, rerender } = renderHook(
      ({ topic, partitionsOpen }) => useTopicDetail("conn-1", topic, null, {
        autoRefreshMs: 0,
        partitionsOpen,
      }),
      { initialProps: { topic: TOPIC as TopicSummary | null, partitionsOpen: true } },
    );
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "fpms_topup",
      true,
      expect.objectContaining({ partitionMetadata: true, partitionedStatsMode: "perPartition" }),
    );

    const OTHER: TopicSummary = { ...TOPIC, shortName: "orders", fullName: "persistent://public/default/orders" };
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({ data: { ...DETAIL, topic: "orders" } }));
    rerender({ topic: OTHER, partitionsOpen: false });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "orders",
      true,
      expect.objectContaining({ partitionMetadata: false, partitionedStatsMode: null }),
    );
  });

  it("refetches when a different topic is selected", async () => {
    getTopicDetailObserveMock.mockResolvedValue(envelope());
    const { result, rerender } = renderHook(({ topic }) => useTopicDetail("conn-1", topic), {
      initialProps: { topic: TOPIC as TopicSummary | null },
    });
    await waitFor(() => expect(result.current.state).toBe("ready"));

    const OTHER: TopicSummary = { ...TOPIC, shortName: "orders", fullName: "persistent://public/default/orders" };
    rerender({ topic: OTHER });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    expect(getTopicDetailObserveMock).toHaveBeenLastCalledWith(
      "conn-1",
      "public",
      "default",
      "orders",
      true,
      expect.any(Object),
    );
  });

  it("clears the previous detail when the topic is deselected", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result, rerender } = renderHook(({ topic }) => useTopicDetail("conn-1", topic), {
      initialProps: { topic: TOPIC as TopicSummary | null },
    });
    await waitFor(() => expect(result.current.detail).not.toBeNull());

    rerender({ topic: null });
    await waitFor(() => expect(result.current.detail).toBeNull());
  });

  it("keeps data on screen on refresh failure that still yields a usable read", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC));
    await waitFor(() => expect(result.current.state).toBe("ready"));

    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({ warnings: ["a transient warning"] }));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.state).toBe("stale"));
    expect(result.current.detail).toEqual(DETAIL);
    expect(result.current.warnings).toEqual(["a transient warning"]);
  });

  // B4: a same-topic refresh failure retains the last explainable snapshot.
  // A topic/environment switch remains fail-closed and cannot inherit it.
  it("retains the last detail as stale when a same-topic refresh resolves to an error envelope", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC));
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    getTopicDetailObserveMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-16T00:00:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "SOURCE_UNAVAILABLE", message: "topic not found", retryable: false },
    });
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.state).toBe("stale"));
    expect(result.current.detail).toEqual(DETAIL);
    expect(result.current.warnings).toEqual(["topic not found"]);
  });

  it("retains the last detail as stale when a same-topic refresh rejects", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, { autoRefreshMs: 0 }));
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    getTopicDetailObserveMock.mockRejectedValueOnce(new Error("network unavailable"));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.state).toBe("stale"));
    expect(result.current.detail).toEqual(DETAIL);
    expect(result.current.warnings).toEqual(["network unavailable"]);
  });

  it("fails the initial load when the Observe request rejects", async () => {
    getTopicDetailObserveMock.mockRejectedValueOnce(new Error("initial network unavailable"));
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, { autoRefreshMs: 0 }));
    await waitFor(() => expect(result.current.state).toBe("error"));
    expect(result.current.detail).toBeNull();
    expect(result.current.errorMessage).toBe("initial network unavailable");
  });

  it("ignores a late response from the previous topic", async () => {
    let resolveFirst!: (value: ResultEnvelope<TopicDetail>) => void;
    let resolveSecond!: (value: ResultEnvelope<TopicDetail>) => void;
    const first = new Promise<ResultEnvelope<TopicDetail>>((resolve) => { resolveFirst = resolve; });
    const second = new Promise<ResultEnvelope<TopicDetail>>((resolve) => { resolveSecond = resolve; });
    getTopicDetailObserveMock.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const { result, rerender } = renderHook(
      ({ topic }) => useTopicDetail("conn-1", topic, null, { autoRefreshMs: 0 }),
      { initialProps: { topic: TOPIC as TopicSummary | null } },
    );
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1));

    const OTHER: TopicSummary = { ...TOPIC, shortName: "orders", fullName: "persistent://public/default/orders" };
    rerender({ topic: OTHER });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));

    resolveSecond(envelope({ data: { ...DETAIL, topic: "orders" } }));
    await waitFor(() => expect(result.current.detail?.topic).toBe("orders"));
    resolveFirst(envelope());
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.current.detail?.topic).toBe("orders");
  });

  it("ignores an older same-topic refresh after a newer refresh wins", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, { autoRefreshMs: 0 }));
    await waitFor(() => expect(result.current.state).toBe("ready"));

    let resolveOlder!: (value: ResultEnvelope<TopicDetail>) => void;
    let resolveNewer!: (value: ResultEnvelope<TopicDetail>) => void;
    const older = new Promise<ResultEnvelope<TopicDetail>>((resolve) => { resolveOlder = resolve; });
    const newer = new Promise<ResultEnvelope<TopicDetail>>((resolve) => { resolveNewer = resolve; });
    getTopicDetailObserveMock.mockReturnValueOnce(older).mockReturnValueOnce(newer);
    await act(async () => {
      result.current.refresh();
      result.current.refresh();
    });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3));

    resolveNewer(envelope({ observedAt: "2026-09-16T00:03:00.000Z" }));
    await waitFor(() => expect(result.current.lastObservedAt).toBe("2026-09-16T00:03:00.000Z"));
    resolveOlder(envelope({ observedAt: "2026-09-16T00:02:00.000Z" }));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(result.current.lastObservedAt).toBe("2026-09-16T00:03:00.000Z");
  });

  it("pauses auto-refresh without clearing the last snapshot and marks it stale", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope()).mockResolvedValueOnce(
      envelope({ observedAt: "2026-09-16T00:01:00.000Z" }),
    );
    const { result, rerender } = renderHook(
      ({ paused }) => useTopicDetail("conn-1", TOPIC, null, { paused, autoRefreshMs: 0 }),
      { initialProps: { paused: true } },
    );
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));
    await waitFor(() => expect(result.current.state).toBe("stale"));
    expect(result.current.paused).toBe(true);
    expect(result.current.lastObservedAt).toBe("2026-09-16T00:00:00.000Z");
    expect(result.current.lastSource).toBe("pulsar-admin-rest");
    expect(result.current.detail).toEqual(DETAIL);

    rerender({ paused: false });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current.lastObservedAt).toBe("2026-09-16T00:01:00.000Z");
  });

  it("keeps the paused notice when a manual refresh rejects", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result, rerender } = renderHook(
      ({ paused }) => useTopicDetail("conn-1", TOPIC, null, { paused, autoRefreshMs: 0 }),
      { initialProps: { paused: false } },
    );
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    rerender({ paused: true });
    await waitFor(() => expect(result.current.warnings).toContain("Auto-refresh paused; showing the last observed topic snapshot."));
    getTopicDetailObserveMock.mockRejectedValueOnce(new Error("paused refresh unavailable"));
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.state).toBe("stale"));
    expect(result.current.warnings).toEqual([
      "paused refresh unavailable",
      "Auto-refresh paused; showing the last observed topic snapshot.",
    ]);
  });

  it("clears the old snapshot when the same connection id changes environment", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope()).mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-16T00:02:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "SOURCE_UNAVAILABLE", message: "new environment unavailable", retryable: true },
    });
    const { result, rerender } = renderHook(
      ({ environmentFingerprint }) => useTopicDetail("conn-1", TOPIC, null, {
        environmentFingerprint,
        autoRefreshMs: 0,
      }),
      { initialProps: { environmentFingerprint: "environment-a" } },
    );
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    rerender({ environmentFingerprint: "environment-b" });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(result.current.state).toBe("error"));
    expect(result.current.detail).toBeNull();
    expect(result.current.lastObservedAt).toBeUndefined();
  });

  it("waits for an automatic detail read before scheduling the next one", async () => {
    vi.useFakeTimers();
    try {
      getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
      const { unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 10,
      }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);

      let resolveSecond!: (value: ResultEnvelope<TopicDetail>) => void;
      getTopicDetailObserveMock.mockReturnValueOnce(
        new Promise<ResultEnvelope<TopicDetail>>((resolve) => {
          resolveSecond = resolve;
        }),
      );
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);

      resolveSecond(envelope({ observedAt: "2026-09-18T00:01:00.000Z" }));
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops automatic detail reads after an authentication or authorization failure", async () => {
    vi.useFakeTimers();
    try {
      getTopicDetailObserveMock
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce({
          data: undefined,
          source: "pulsar-admin-rest",
          observedAt: "2026-09-18T00:01:00.000Z",
          freshnessMs: 0,
          warnings: [],
          error: { code: "FORBIDDEN", message: "access denied", retryable: false },
        });
      const { result, unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 10,
      }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);
      expect(result.current.warnings.join(" ")).toMatch(/stopped|access denied/i);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not retry an initial detail load after an authentication failure", async () => {
    vi.useFakeTimers();
    try {
      getTopicDetailObserveMock.mockResolvedValueOnce({
        data: undefined,
        source: "pulsar-admin-rest",
        observedAt: "2026-09-18T00:01:00.000Z",
        freshnessMs: 0,
        warnings: [],
        error: { code: "AUTHENTICATION_FAILED", message: "token expired", retryable: false },
      });
      const { result, unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 10,
      }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
      expect(result.current.warnings.join(" ")).toMatch(/stopped|token expired/i);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not resume detail polling automatically after auth failure and reconnect", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-18T00:01:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "FORBIDDEN", message: "access denied", retryable: false },
    });
    const { result, unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
      autoRefreshMs: 0,
    }));
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
      await Promise.resolve();
    });
    expect(result.current.activityPaused).toBe(false);
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);
    unmount();
  });

  it("clears an auth stop and loads the new Topic identity", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-18T00:01:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "FORBIDDEN", message: "access denied", retryable: false },
    });
    const OTHER: TopicSummary = { ...TOPIC, shortName: "orders", fullName: "persistent://public/default/orders" };
    const { result, rerender } = renderHook(
      ({ topic }) => useTopicDetail("conn-1", topic, null, { autoRefreshMs: 0 }),
      { initialProps: { topic: TOPIC as TopicSummary | null } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({ data: { ...DETAIL, topic: "orders" } }));
    rerender({ topic: OTHER });
    await waitFor(() => expect(result.current.detail?.topic).toBe("orders"));
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);
  });

  it("clears an auth stop and reloads when the environment identity changes", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-18T00:01:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "AUTHENTICATION_FAILED", message: "token expired", retryable: false },
    });
    const { result, rerender } = renderHook(
      ({ fingerprint }) => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 0,
        environmentFingerprint: fingerprint,
      }),
      { initialProps: { fingerprint: "environment-a" } },
    );
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    rerender({ fingerprint: "environment-b" });
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);
  });

  it("clears the detail snapshot when a stopped Topic is closed", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result, rerender } = renderHook(
      ({ topic }) => useTopicDetail("conn-1", topic, null, { autoRefreshMs: 0 }),
      { initialProps: { topic: TOPIC as TopicSummary | null } },
    );
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    getTopicDetailObserveMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-18T00:01:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "FORBIDDEN", message: "access denied", retryable: false },
    });
    await act(async () => {
      result.current.refresh();
      await Promise.resolve();
      await Promise.resolve();
    });
    rerender({ topic: null });
    await waitFor(() => expect(result.current.detail).toBeNull());
  });

  it("restarts automatic detail polling after a successful manual refresh", async () => {
    vi.useFakeTimers();
    try {
      getTopicDetailObserveMock
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce({
          data: undefined,
          source: "pulsar-admin-rest",
          observedAt: "2026-09-18T00:01:00.000Z",
          freshnessMs: 0,
          warnings: [],
          error: { code: "FORBIDDEN", message: "access denied", retryable: false },
        })
        .mockResolvedValueOnce(envelope({ observedAt: "2026-09-18T00:02:00.000Z" }))
        .mockResolvedValueOnce(envelope({ observedAt: "2026-09-18T00:03:00.000Z" }));
      const { result, unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 10,
      }));
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        result.current.refresh();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(result.current.state).toBe("ready");
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(4);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops again when a manual auth recovery attempt still fails", async () => {
    vi.useFakeTimers();
    try {
      const authFailure = {
        data: undefined,
        source: "pulsar-admin-rest" as const,
        observedAt: "2026-09-18T00:01:00.000Z",
        freshnessMs: 0,
        warnings: [],
        error: { code: "FORBIDDEN" as const, message: "access denied", retryable: false },
      };
      getTopicDetailObserveMock
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce(authFailure)
        .mockResolvedValueOnce(authFailure);
      const { result, unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 10,
      }));
      await act(async () => {
        await Promise.resolve();
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        result.current.refresh();
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);
      expect(result.current.warnings.join(" ")).toMatch(/stopped|access denied/i);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10_000);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);
      unmount();
    } finally {
      vi.useRealTimers();
    }
  });

  it("backs off the next automatic detail read after a rate-limited envelope", async () => {
    vi.useFakeTimers();
    const random = vi.spyOn(Math, "random").mockReturnValue(0);
    try {
      getTopicDetailObserveMock
        .mockResolvedValueOnce(envelope())
        .mockResolvedValueOnce({
          data: undefined,
          source: "pulsar-admin-rest",
          observedAt: "2026-09-18T00:01:00.000Z",
          freshnessMs: 0,
          warnings: [],
          error: { code: "RATE_LIMITED", message: "slow down", retryable: true },
        })
        .mockResolvedValueOnce(envelope({ observedAt: "2026-09-18T00:02:00.000Z" }));
      const { unmount } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, {
        autoRefreshMs: 10,
      }));
      await act(async () => {
        await Promise.resolve();
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);

      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2);
      await act(async () => {
        await vi.advanceTimersByTimeAsync(10);
      });
      expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(3);
      unmount();
    } finally {
      random.mockRestore();
      vi.useRealTimers();
    }
  });

  it("logically cancels an in-flight read while offline and refreshes on reconnect", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useTopicDetail("conn-1", TOPIC, null, { autoRefreshMs: 0 }));
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    let resolveOfflineRead!: (value: ResultEnvelope<TopicDetail>) => void;
    getTopicDetailObserveMock.mockReturnValueOnce(
      new Promise<ResultEnvelope<TopicDetail>>((resolve) => {
        resolveOfflineRead = resolve;
      }),
    );
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(2));

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(result.current.activityPaused).toBe(true);
    expect(result.current.warnings).toContain("Auto-refresh paused because the app is hidden or offline.");

    resolveOfflineRead(envelope({ observedAt: "2026-09-18T00:02:00.000Z" }));
    await act(async () => {
      await Promise.resolve();
    });
    expect(result.current.lastObservedAt).toBe("2026-09-16T00:00:00.000Z");

    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({ observedAt: "2026-09-18T00:03:00.000Z" }));
    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    await waitFor(() => expect(result.current.lastObservedAt).toBe("2026-09-18T00:03:00.000Z"));
    expect(result.current.activityPaused).toBe(false);
  });

  it("clears the old snapshot when the Topic changes while offline", async () => {
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope());
    const OTHER: TopicSummary = {
      ...TOPIC,
      shortName: "orders",
      fullName: "persistent://public/default/orders",
    };
    const { result, rerender } = renderHook(
      ({ topic }) => useTopicDetail("conn-1", topic, null, { autoRefreshMs: 0 }),
      { initialProps: { topic: TOPIC as TopicSummary | null } },
    );
    await waitFor(() => expect(result.current.detail).toEqual(DETAIL));

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: false });
    await act(async () => {
      window.dispatchEvent(new Event("offline"));
    });
    expect(result.current.activityPaused).toBe(true);

    rerender({ topic: OTHER });
    await waitFor(() => expect(result.current.detail).toBeNull());
    expect(result.current.warnings).toContain("Auto-refresh paused because the app is hidden or offline.");
    expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);

    Object.defineProperty(window.navigator, "onLine", { configurable: true, value: true });
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
  });
});


describe("explicit schema version observations", () => {
  it("passes exact decimal versions and retains independent slow cache entries", async () => {
    const response = (version: string) => envelope({data: {...DETAIL, observe: {...defaultTopicObserve(), schemaVersion: known({requestedVersion: version, reportedVersion: version, raw: {version}})}}});
    getTopicDetailObserveMock.mockImplementation((...args: unknown[]) => Promise.resolve(response((args[5] as {schemaVersion?: string}).schemaVersion ?? "none")));
    const {result, rerender} = renderHook(({schemaVersion}) => useTopicDetail("conn-version", TOPIC, null, {schemaVersion, environmentFingerprint:"version-f",autoRefreshMs:0}), {initialProps:{schemaVersion:"9007199254740993"}});
    await waitFor(() => expect(result.current.detail?.observe.schemaVersion).toMatchObject({status:"known",value:{requestedVersion:"9007199254740993"}}));
    expect(getTopicDetailObserveMock.mock.calls[0][5].schemaVersion).toBe("9007199254740993");
    rerender({schemaVersion:"0"});
    await waitFor(() => expect(result.current.detail?.observe.schemaVersion).toMatchObject({status:"known",value:{requestedVersion:"0"}}));
    const calls = getTopicDetailObserveMock.mock.calls.length;
    rerender({schemaVersion:"9007199254740993"});
    await waitFor(() => expect(result.current.detail?.observe.schemaVersion).toMatchObject({status:"known",value:{requestedVersion:"9007199254740993"}}));
    expect(getTopicDetailObserveMock.mock.calls.length).toBe(calls+1);
    expect(getTopicDetailObserveMock.mock.calls[calls][5].schemaVersion).toBeUndefined();
  });
  it("ignores a late version response and never labels the previous schema as the selected version", async () => {
    let resolveOld!:(value:ResultEnvelope<TopicDetail>)=>void;
    getTopicDetailObserveMock.mockReturnValueOnce(new Promise(resolve=>{resolveOld=resolve;}));
    const {result,rerender}=renderHook(({schemaVersion})=>useTopicDetail("conn-late-version",TOPIC,null,{schemaVersion,autoRefreshMs:0}),{initialProps:{schemaVersion:"7"}});
    getTopicDetailObserveMock.mockResolvedValueOnce(envelope({data:{...DETAIL,observe:{...defaultTopicObserve(),schemaVersion:known({requestedVersion:"8",reportedVersion:"8",raw:{version:"8"}})}}}));
    rerender({schemaVersion:"8"});await waitFor(()=>expect(result.current.detail?.observe.schemaVersion).toMatchObject({status:"known",value:{requestedVersion:"8"}}));
    await act(async()=>resolveOld(envelope({data:{...DETAIL,observe:{...defaultTopicObserve(),schemaVersion:known({requestedVersion:"7",reportedVersion:"7",raw:{version:"7"}})}}})));
    expect(result.current.detail?.observe.schemaVersion).toMatchObject({status:"known",value:{requestedVersion:"8"}});
  });
});

it("does not use measured latest-schema support as permission for an unmeasured version endpoint",()=>{
  const capabilities={observeOperations:[{operationId:"latestSchema",supported:true}]} as CapabilitySnapshot;
  expect(buildTopicObserveRequest(capabilities,{includeSlowObserve:false,schemaVersion:"7"})).toMatchObject({schemaVersion:"7",schemaCapabilityKnown:false,latestSchema:false});
});

it("does not let a basic verified handoff suppress a distinct explicit schema observation",async()=>{
  const runtime=new BrokerRuntimeCache();const target={...TOPIC,connectionId:"conn-handoff-version",configVersion:1,environmentFingerprint:"handoff-version"};
  primeVerifiedBrokerTopic(runtime,target,envelope(),buildTopicObserveRequest(null,{includePartitions:false}));
  getTopicDetailObserveMock.mockResolvedValueOnce(envelope({data:{...DETAIL,observe:{...defaultTopicObserve(),schemaVersion:known({requestedVersion:"7",reportedVersion:"7",raw:{version:"7"}})}}}));
  const {result}=renderHook(()=>useTopicDetail(target.connectionId,TOPIC,null,{schemaVersion:"7",environmentFingerprint:target.environmentFingerprint,runtimeCache:runtime,autoRefreshMs:0}));
  await waitFor(()=>expect(result.current.detail?.observe.schemaVersion).toMatchObject({status:"known",value:{requestedVersion:"7"}}));
  expect(getTopicDetailObserveMock).toHaveBeenCalledTimes(1);expect(getTopicDetailObserveMock.mock.calls[0][5].schemaVersion).toBe("7");
});
