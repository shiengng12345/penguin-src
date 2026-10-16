import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { TopicDetail } from "@penguin/broker-contracts";
import type { BrokerMetricSample } from "@/lib/broker-phase-d";
import { defaultTopicObserve } from "@/test/broker-observe-fixtures";
import { SHIPPED_SCOPE } from "@/test/broker-scope-fixtures";
import { BrokerTopicMetrics } from "../workspace/BrokerTopicMetrics";

const detail: TopicDetail = {
  topic: "persistent://public/default/metrics",
  stats: {
    msgRateIn: null, msgRateOut: null, msgThroughputIn: null, msgThroughputOut: null,
    averageMsgSize: null, storageSize: null, backlogSize: null, msgInCounter: "2", msgOutCounter: "2",
    ownerBroker: null, publishers: null, oldestBacklogMessageAge: { state: "unknown" },
    subscriptions: [], statsRequestScope: SHIPPED_SCOPE,
  },
  internal: { entriesAddedCounter: null, numberOfEntries: null, lastConfirmedEntry: null, cursors: [] },
  anomalies: [], indeterminate: [], observe: defaultTopicObserve(),
};

function sample(overrides: Partial<BrokerMetricSample> = {}): BrokerMetricSample {
  return {
    environmentFingerprint: "isolated", topic: detail.topic, observedAt: 1_000,
    msgRateIn: null, msgRateOut: null, msgInCounter: "9007199254740993", msgOutCounter: "10",
    quality: "live", ...overrides,
  };
}

function evidenceRows() {
  return within(screen.getByRole("table", { name: "Metric samples" }))
    .getAllByRole("row").slice(1).map(row => within(row).getAllByRole("cell").map(cell => cell.textContent));
}

describe("BrokerTopicMetrics", () => {
  it("retains real gap and u64 reset evidence when every rate is unknown", () => {
    render(<BrokerTopicMetrics detail={detail} samples={[
      sample(), sample({ observedAt: 31_000, msgInCounter: "2", msgOutCounter: "2" }),
    ]} />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(evidenceRows()).toEqual([
      ["1970-01-01T00:00:01.000Z", "Unknown", "Unknown", "Live"],
      ["1970-01-01T00:00:31.000Z", "Unknown", "Unknown", "Gap"],
      ["1970-01-01T00:00:31.000Z", "Unknown", "Unknown", "Baseline reset"],
    ]);
  });

  it("retains gap, outbound u64 reset and stale labels with only one usable rate observation", () => {
    render(<BrokerTopicMetrics detail={detail} samples={[
      sample({ msgRateIn: 4, msgInCounter: "1", msgOutCounter: "9007199254740993" }),
      sample({ observedAt: 31_000, msgInCounter: "2", msgOutCounter: "2" }),
      sample({ observedAt: 41_000, msgInCounter: "3", msgOutCounter: "3", quality: "stale" }),
    ]} />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(evidenceRows()).toEqual([
      ["1970-01-01T00:00:01.000Z", "4", "Unknown", "Live"],
      ["1970-01-01T00:00:31.000Z", "Unknown", "Unknown", "Gap"],
      ["1970-01-01T00:00:31.000Z", "Unknown", "Unknown", "Baseline reset"],
      ["1970-01-01T00:00:41.000Z", "Unknown", "Unknown", "Stale"],
    ]);
  });

  it("keeps zero observations compact without inventing evidence or a curve", () => {
    render(<BrokerTopicMetrics detail={detail} samples={[]} />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(evidenceRows()).toEqual([]);
    expect(screen.getByRole("status")).toHaveTextContent("No usable rate samples");
  });

  it.each([null, 4])("keeps one actual observation compact with inbound rate %s", msgRateIn => {
    render(<BrokerTopicMetrics detail={detail} samples={[sample({ msgRateIn, quality: "stale" })]} />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(evidenceRows()).toEqual([
      ["1970-01-01T00:00:01.000Z", msgRateIn === null ? "Unknown" : "4", "Unknown", "Stale"],
    ]);
    expect(screen.getByRole("status")).toHaveTextContent("No historical curve is inferred");
  });

  it("renders the existing curve for two usable actual observations", () => {
    render(<BrokerTopicMetrics detail={detail} samples={[
      sample({ msgRateIn: 4 }), sample({ observedAt: 11_000, msgRateIn: 5 }),
    ]} />);
    expect(screen.getByRole("img", { name: "Inbound message rate curve" })).toBeInTheDocument();
    const rows = evidenceRows();
    expect(rows).toHaveLength(2);
    expect(rows.map(row => [row[1], row[3]])).toEqual([["4", "Live"], ["5", "Live"]]);
  });
});
