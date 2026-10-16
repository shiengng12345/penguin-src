// useBrokerOverview — proves the envelope interpretation behind the
// Overview tab, the same shape of test `useBrokerTopology.test.tsx` runs
// for the topology tree: a single-fetch command whose `data` and
// `warnings` can arrive together (a partial success, never an error), and
// whose `indeterminate` must survive into the returned `report` verbatim —
// never defaulted to `[]` when a real report exists (task-14-brief.md,
// non-negotiable 4).
import { act, renderHook, waitFor } from "@testing-library/react";
import { useLayoutEffect } from "react";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { OverviewReport, ResultEnvelope } from "@penguin/broker-contracts";

const getOverviewMock = vi.fn();

vi.mock("@/lib/broker-client", () => ({
  getOverview: (...args: unknown[]) => getOverviewMock(...args),
}));

const { useBrokerOverview, deriveOverviewResult } = await import("../useBrokerOverview");

const REPORT: OverviewReport = {
  tenant: "public",
  namespace: "default",
  topicsSampled: 10,
  topicsTotal: 10,
  truncated: false,
  anomalies: [],
  indeterminate: [],
  topicsUnavailable: 0,
};

function envelope(overrides: Partial<ResultEnvelope<OverviewReport>> = {}): ResultEnvelope<OverviewReport> {
  return {
    data: REPORT,
    source: "pulsar-admin-rest",
    observedAt: "2026-09-16T00:00:00.000Z",
    freshnessMs: 0,
    warnings: [],
    ...overrides,
  };
}

beforeEach(() => {
  getOverviewMock.mockReset();
});

describe("deriveOverviewResult", () => {
  it("is ready when data has no warnings and topics were sampled", () => {
    expect(deriveOverviewResult(envelope()).state).toBe("ready");
  });

  it("is stale (not error) when data arrives alongside warnings", () => {
    const result = deriveOverviewResult(envelope({ warnings: ["one topic's stats were unavailable"] }));
    expect(result.state).toBe("stale");
    expect(result.warnings).toEqual(["one topic's stats were unavailable"]);
  });

  it("keeps every warning, not just the first", () => {
    const result = deriveOverviewResult(envelope({ warnings: ["first", "second"] }));
    expect(result.warnings).toEqual(["first", "second"]);
  });

  it("is empty when the namespace genuinely has no topics, not stale", () => {
    const result = deriveOverviewResult(
      envelope({ data: { ...REPORT, topicsSampled: 0, topicsTotal: 0 } }),
    );
    expect(result.state).toBe("empty");
  });

  it("is error only when data is entirely absent, regardless of source", () => {
    const result = deriveOverviewResult({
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

describe("useBrokerOverview", () => {
  it.each([
    { label: "connection switch", next: { id: "B", version: 1, fingerprint: "A" } },
    { label: "same-ID revision rotation", next: { id: "A", version: 2, fingerprint: "A" } },
    { label: "same-ID fingerprint rotation", next: { id: "A", version: 1, fingerprint: "B" } },
  ])("masks all prior results during the first $label commit", async ({ next }) => {
    let resolveNext!: (value: ResultEnvelope<OverviewReport>) => void;
    getOverviewMock.mockResolvedValueOnce(envelope({ warnings: ["original A warning"] })).mockReturnValueOnce(new Promise((resolve) => { resolveNext = resolve; }));
    const commits: Array<{ identity: string; value: ReturnType<typeof useBrokerOverview> }> = [];
    const { result, rerender } = renderHook(({ id, version, fingerprint }) => {
      const value = useBrokerOverview(id, { configVersion: version, environmentFingerprint: fingerprint });
      useLayoutEffect(() => { commits.push({ identity: JSON.stringify([id, version, fingerprint]), value }); });
      return value;
    }, { initialProps: { id: "A", version: 1, fingerprint: "A" } });
    await waitFor(() => expect(result.current.state).toBe("stale"));
    rerender(next);
    try {
      const changed = commits.filter((commit) => commit.identity === JSON.stringify([next.id, next.version, next.fingerprint]));
      expect(changed.length).toBeGreaterThan(0);
      for (const { value } of changed) {
        expect(value.report).toBeNull(); expect(value.envelope).toBeNull();
        expect(value.state).toBe("loading"); expect(value.warnings).toEqual([]); expect(value.errorMessage).toBeUndefined();
      }
    } finally { await act(async () => resolveNext(envelope())); }
  });
  it("ignores A's late Overview after B and blocks disabled reads", async () => {
    let resolveA!: (value: ResultEnvelope<OverviewReport>) => void;
    getOverviewMock.mockReturnValueOnce(new Promise((resolve) => { resolveA = resolve; })).mockResolvedValueOnce(envelope({ data: { ...REPORT, namespace: "B" } }));
    const { result, rerender } = renderHook(({ id, enabled }) => useBrokerOverview(id, { enabled, configVersion: 1, environmentFingerprint: id }), { initialProps: { id: "A", enabled: true } });
    rerender({ id: "B", enabled: true });
    await waitFor(() => expect(result.current.report?.namespace).toBe("B"));
    await act(async () => { resolveA(envelope()); });
    expect(result.current.report?.namespace).toBe("B");
    rerender({ id: "B", enabled: false });
    await act(async () => result.current.refresh());
    expect(getOverviewMock).toHaveBeenCalledTimes(2);
  });
  it("populates report from a successful fetch", async () => {
    getOverviewMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useBrokerOverview("conn-1"));
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current.report).toEqual(REPORT);
  });

  // The exact trap non-negotiable 4 exists to catch: a real report whose
  // `anomalies` is empty but `indeterminate` is not must reach the caller
  // with `indeterminate` intact, never collapsed to `[]`.
  it("carries a real report's indeterminate checks through untouched", async () => {
    const withIndeterminate: OverviewReport = {
      ...REPORT,
      indeterminate: [
        {
          kind: "consumerBlockedOnUnacked",
          topic: "persistent://public/default/fpms_topup",
          subscription: "rg_deposit_accumulate_LOCAL",
          reason: "Pulsar did not report blockedOnUnackedMsgs for this consumer",
        },
      ],
    };
    getOverviewMock.mockResolvedValueOnce(envelope({ data: withIndeterminate }));
    const { result } = renderHook(() => useBrokerOverview("conn-1"));
    await waitFor(() => expect(result.current.report).not.toBeNull());
    expect(result.current.report?.indeterminate).toHaveLength(1);
    expect(result.current.report?.indeterminate[0]?.reason).toMatch(/blockedOnUnackedMsgs/);
  });

  it("keeps a partial sample's rows AND its warning on refresh failure", async () => {
    getOverviewMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useBrokerOverview("conn-1"));
    await waitFor(() => expect(result.current.state).toBe("ready"));

    getOverviewMock.mockResolvedValueOnce(
      envelope({ warnings: ['topic "orders": stats unavailable (timed out)'] }),
    );
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.state).toBe("stale"));
    expect(result.current.report).toEqual(REPORT);
    expect(result.current.warnings.join(" ")).toMatch(/timed out/);
  });

  it("does not query when there is no active connection", () => {
    renderHook(() => useBrokerOverview(null));
    expect(getOverviewMock).not.toHaveBeenCalled();
  });

  // Phase A final review, finding 3: `setReport` only ran on the
  // truthy-data branch and the `catch` block — an *error envelope* (`data:
  // undefined`, no thrown exception) fell through neither, so a failed
  // refresh left the previous report sitting in state. Shared
  // clear-on-failure policy (see useBrokerTopology.ts's header): whenever a
  // fetch does not yield a real `data` value, already-loaded data is
  // cleared rather than retained.
  it("clears the stale report when a refresh resolves to an error envelope, not just when it throws", async () => {
    getOverviewMock.mockResolvedValueOnce(envelope());
    const { result } = renderHook(() => useBrokerOverview("conn-1"));
    await waitFor(() => expect(result.current.report).toEqual(REPORT));

    getOverviewMock.mockResolvedValueOnce({
      data: undefined,
      source: "pulsar-admin-rest",
      observedAt: "2026-09-16T00:00:00.000Z",
      freshnessMs: 0,
      warnings: [],
      error: { code: "SOURCE_UNAVAILABLE", message: "connection refused", retryable: true },
    });
    await act(async () => {
      result.current.refresh();
    });
    await waitFor(() => expect(result.current.state).toBe("error"));
    expect(result.current.report).toBeNull();
  });
});
