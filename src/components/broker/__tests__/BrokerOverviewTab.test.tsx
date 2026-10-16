// BrokerOverviewTab — integration coverage for the Overview tab's wiring:
// `useBrokerOverview` -> `AnomalyPanel`. Mocks only `@/lib/broker-client`
// (the same seam `useBrokerTopology.test.tsx` mocks), so this exercises the
// real hook and the real panel together, without needing
// `useBrokerConnections`'s SQLite-backed chain — this component never
// touches it, only `connectionId`.
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { OverviewReport, ResultEnvelope } from "@penguin/broker-contracts";

const getOverviewMock = vi.fn();

vi.mock("@/lib/broker-client", () => ({
  getOverview: (...args: unknown[]) => getOverviewMock(...args),
}));

const { BrokerOverviewTab } = await import("../BrokerOverviewTab");

function envelope(overrides: Partial<ResultEnvelope<OverviewReport>> = {}): ResultEnvelope<OverviewReport> {
  return {
    data: {
      tenant: "public",
      namespace: "default",
      topicsSampled: 10,
      topicsTotal: 10,
      truncated: false,
      anomalies: [],
      indeterminate: [],
      topicsUnavailable: 0,
    },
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

describe("BrokerOverviewTab", () => {
  it.each([{ warnings: [] }, { warnings: ["Cached empty topic list"] }])("keeps a real namespace capability failure in an empty Dashboard sample ($warnings)", async ({ warnings }) => {
    getOverviewMock.mockResolvedValue(envelope({ warnings, data: { ...envelope().data!, topicsSampled: 0, topicsTotal: 0, anomalies: [{ kind: "capabilityProbeFailed", topic: "public/default", subscription: null, detail: "Namespace version probe was denied", observedValue: "Forbidden" }] } }));
    render(<BrokerOverviewTab connectionId="conn-1"/>);
    expect(await screen.findByRole("alert")).toHaveTextContent("Namespace version probe was denied");
    expect(screen.getByText(/No topic checks ran/)).toBeInTheDocument();
    expect(screen.queryByText(/Nothing was checked|Every check ran/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open topic" })).not.toBeInTheDocument();
  });
  it("keeps unknown cache freshness and error warnings visible", async () => {
    getOverviewMock.mockResolvedValueOnce(envelope({ source: "cache" }));
    const user = userEvent.setup();
    render(<BrokerOverviewTab connectionId="conn-1"/>);
    await screen.findByText("public/default");
    expect(screen.getByText(/cache freshness unknown/i)).toBeInTheDocument();
    expect(screen.queryByText(/every check ran/i)).not.toBeInTheDocument();
    getOverviewMock.mockResolvedValueOnce(envelope({ data: undefined, warnings: ["Read permission changed"], error: { code: "FORBIDDEN", message: "Read denied", retryable: false } }));
    await user.click(screen.getByRole("button", { name: "Refresh" }));
    expect(await screen.findByText("Read permission changed")).toBeInTheDocument();
  });
  it.each(["stale", "skewed"] as const)("never claims current all-clear for %s cache even without warnings", async (freshness) => {
    getOverviewMock.mockResolvedValue(envelope({ cacheObservation: { servedAt: "2026-10-14T00:00:00Z", freshness, ageMs: null, identity: "fixture" } }));
    render(<BrokerOverviewTab connectionId="conn-1"/>);
    await screen.findByText("public/default");
    expect(screen.queryByText(/every check ran/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/healthy/i)).not.toBeInTheDocument();
  });
  it("shows unavailable counts and exact denial after an error envelope", async () => {
    getOverviewMock.mockResolvedValue(envelope({ data: undefined, error: { code: "FORBIDDEN", message: "Read denied", retryable: false } }));
    render(<BrokerOverviewTab connectionId="conn-1"/>);
    expect(await screen.findByRole("alert")).toHaveTextContent("FORBIDDEN: Read denied");
    const coverage = screen.getByRole("region", { name: "Namespace coverage" });
    expect(coverage).toHaveTextContent("Unavailable");
    expect(coverage).not.toHaveTextContent("0");
    expect(screen.queryByText(/every check ran|healthy/i)).not.toBeInTheDocument();
  });
  it("opens an anomaly's exact opaque topic reference and refuses a mismatching namespace", async () => {
    const report = envelope().data!;
    getOverviewMock.mockResolvedValue(envelope({ data: { ...report, anomalies: [
      { kind: "backlogWithNoConsumer", topic: "订单/%2F #", subscription: "s", detail: "Backlog", observedValue: "9007199254740993" },
      { kind: "backlogWithNoConsumer", topic: "persistent://other/ns/topic", subscription: "s", detail: "Other scope", observedValue: "1" },
      { kind: "capabilityProbeFailed", topic: "public/default", subscription: null, detail: "Probe error", observedValue: "false" },
    ] } }));
    const onOpenTopic = vi.fn();
    const connection = { id: "conn-1", configVersion: 7, environmentFingerprint: "fp", name: "Fixture", lastStatus: "unknown", lastCheckedAt: null, readOnly: true } as import("@penguin/broker-contracts").BrokerConnection;
    render(<BrokerOverviewTab connectionId="conn-1" configVersion={7} environmentFingerprint="fp" connection={connection} onOpenTopic={onOpenTopic}/>);
    await userEvent.setup().click(await screen.findByRole("button", { name: "Open topic" }));
    expect(onOpenTopic).toHaveBeenCalledExactlyOnceWith({ connectionId: "conn-1", configVersion: 7, environmentFingerprint: "fp", tenant: "public", namespace: "default", shortName: "订单/%2F #", fullName: "persistent://public/default/订单/%2F #", persistent: true });
  });
  it("retains warnings on an empty sample without claiming checks ran", async () => {
    getOverviewMock.mockResolvedValue(envelope({ data: { ...envelope().data!, topicsSampled: 0, topicsTotal: 0 }, warnings: ["Empty cached scope is stale"] }));
    render(<BrokerOverviewTab connectionId="conn-1"/>);
    expect(await screen.findByText("Empty cached scope is stale")).toBeInTheDocument();
    expect(screen.getByText(/no topic checks ran/i)).toBeInTheDocument();
    expect(screen.queryByText(/no anomalies/i)).not.toBeInTheDocument();
  });
  it("keeps stale cache time and namespace coverage without claiming every check ran", async () => {
    getOverviewMock.mockResolvedValue(envelope({ cacheObservation: { ageMs: 0, identity: "fixture", servedAt: "2026-10-14T00:00:00Z", freshness: "stale" }, warnings: ["Old namespace cache"] }));
    render(<BrokerOverviewTab connectionId="conn-1" />);
    expect(await screen.findByText("public/default")).toBeInTheDocument();
    expect(screen.getByText(/2026-09-16T00:00:00.000Z/)).toBeInTheDocument();
    expect(screen.queryByText(/every check ran/i)).not.toBeInTheDocument();
    expect(screen.getByText(/complete cluster aggregate has not been observed/i)).toBeInTheDocument();
  });
  it("guides the user when no connection is active, without pretending a namespace was checked", () => {
    render(<BrokerOverviewTab connectionId={null} />);
    expect(screen.getByRole("status")).toHaveTextContent(/no active connection/i);
    expect(screen.queryByText(/no anomalies/i)).not.toBeInTheDocument();
  });

  it("shows a concrete anomaly the overview command found", async () => {
    getOverviewMock.mockResolvedValueOnce(
      envelope({
        data: {
          tenant: "public",
          namespace: "default",
          topicsSampled: 10,
          topicsTotal: 10,
          truncated: false,
          anomalies: [
            {
              kind: "backlogWithNoConsumer",
              topic: "persistent://public/default/fpms_topup",
              subscription: "anti_addiction_deposit_limit_fpmsnt",
              detail: "subscription has a backlog but no connected consumer",
              observedValue: "3400 messages",
            },
          ],
          indeterminate: [],
          topicsUnavailable: 0,
        },
      }),
    );
    render(<BrokerOverviewTab connectionId="conn-1" />);
    await waitFor(() => expect(screen.getByText(/3400 messages/)).toBeInTheDocument());
  });

  // Non-negotiable 4 (task-14-brief.md): a real report's `indeterminate`
  // must reach the panel, and its presence must suppress the "no anomalies"
  // wording — the wiring must not quietly substitute `[]`.
  it("wires a real report's indeterminate checks through, and does not claim all-clear", async () => {
    getOverviewMock.mockResolvedValueOnce(
      envelope({
        data: {
          tenant: "public",
          namespace: "default",
          topicsSampled: 10,
          topicsTotal: 10,
          truncated: false,
          anomalies: [],
          indeterminate: [
            {
              kind: "consumerBlockedOnUnacked",
              topic: "persistent://public/default/fpms_topup",
              subscription: "rg_deposit_accumulate_LOCAL",
              reason: "Pulsar did not report blockedOnUnackedMsgs for this consumer",
            },
          ],
          topicsUnavailable: 0,
        },
      }),
    );
    render(<BrokerOverviewTab connectionId="conn-1" />);
    await waitFor(() =>
      expect(screen.getByText(/Pulsar did not report blockedOnUnackedMsgs/)).toBeInTheDocument(),
    );
    expect(screen.queryByText(/no anomalies/i)).not.toBeInTheDocument();
  });

  it("shows the truncation notice when the sample did not cover the whole namespace", async () => {
    // `truncated: true` with no warnings is unreachable in production:
    // `build_overview` always pushes a truncation warning when it
    // truncates, which forces `deriveOverviewResult` to `"stale"`. The
    // warning is included here so this test exercises the combination that
    // can actually happen.
    getOverviewMock.mockResolvedValueOnce(
      envelope({
        data: {
          tenant: "public",
          namespace: "default",
          topicsSampled: 100,
          topicsTotal: 250,
          truncated: true,
          anomalies: [],
          indeterminate: [],
          topicsUnavailable: 0,
        },
        warnings: ["Sampled 100 of 250 topics in public/default (cap: 100)"],
      }),
    );
    render(<BrokerOverviewTab connectionId="conn-1" />);
    await waitFor(() => expect(screen.getByRole("note")).toHaveTextContent(/100 of 250/));
  });

  // Phase A final review, finding 1: a per-topic stats failure reaches the
  // panel as a free-text warning, but that must no longer let the panel
  // also claim "every check ran and found nothing wrong" underneath it —
  // this test used to assert exactly that false claim was present. A real
  // envelope carrying this warning also carries `topicsUnavailable: 1`
  // (`sample_overview` increments it at the same point it pushes the
  // warning), so the fixture reflects a real response, not a hand-picked
  // partial one.
  it("keeps a partial sample's findings AND its warning on screen, without claiming every check ran", async () => {
    getOverviewMock.mockResolvedValueOnce(
      envelope({
        data: {
          tenant: "public",
          namespace: "default",
          topicsSampled: 10,
          topicsTotal: 10,
          truncated: false,
          anomalies: [],
          indeterminate: [],
          topicsUnavailable: 1,
        },
        warnings: ['topic "orders": stats unavailable (timed out)'],
      }),
    );
    render(<BrokerOverviewTab connectionId="conn-1" />);
    await waitFor(() => expect(screen.getByText(/timed out/)).toBeInTheDocument());
    expect(screen.queryByText(/no anomalies found\. every check ran/i)).not.toBeInTheDocument();
    expect(screen.getByText(/could not be checked/i)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("re-fetches on refresh", async () => {
    getOverviewMock.mockResolvedValue(envelope());
    const user = userEvent.setup();
    render(<BrokerOverviewTab connectionId="conn-1" />);
    await waitFor(() => expect(getOverviewMock).toHaveBeenCalledTimes(1));
    await user.click(screen.getByRole("button", { name: /refresh/i }));
    await waitFor(() => expect(getOverviewMock).toHaveBeenCalledTimes(2));
  });
});


it.each([false,true])("distinguishes fresh measured zero from old zero (old=%s)",async(old)=>{
 const observedAt=new Date(Date.now()-(old?3600000:1000)).toISOString();
 getOverviewMock.mockResolvedValue(envelope({observedAt,data:{...envelope().data!,topicsTotal:0,topicsSampled:0}}));
 render(<BrokerOverviewTab connectionId="conn-1"/>);
 expect(await screen.findByRole("heading",{name:old?"No topics in the saved observation":"No topics observed"})).toBeInTheDocument();
 expect(screen.getByText(/No topic checks ran/)).toBeInTheDocument();expect(screen.queryByText(/Every check ran/)).not.toBeInTheDocument();
});
it("does not claim empty for a zero-sample report with nonzero namespace total",async()=>{
 getOverviewMock.mockResolvedValue(envelope({observedAt:new Date().toISOString(),data:{...envelope().data!,topicsTotal:10,topicsSampled:0}}));
 render(<BrokerOverviewTab connectionId="conn-1"/>);
 expect(await screen.findByRole("heading",{name:"No topic sample available"})).toBeInTheDocument();expect(screen.queryByText(/namespace has no topics/i)).not.toBeInTheDocument();
});
