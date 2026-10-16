import { render, screen, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { BrokerMetricSample } from "@/lib/broker-phase-d";
import { BrokerMetricCurve } from "../BrokerMetricCurve";

const samples: BrokerMetricSample[] = [
  {
    environmentFingerprint: "env",
    topic: "orders",
    observedAt: 1_000,
    msgRateIn: 4,
    msgRateOut: 2,
    msgInCounter: "10",
    quality: "live",
  },
  {
    environmentFingerprint: "env",
    topic: "orders",
    observedAt: 8_000,
    msgRateIn: null,
    msgRateOut: null,
    msgInCounter: null,
    quality: "gap",
  },
  {
    environmentFingerprint: "env",
    topic: "orders",
    observedAt: 8_000,
    msgRateIn: 1,
    msgRateOut: 1,
    msgInCounter: "2",
    quality: "baselineReset",
  },
];

describe("BrokerMetricCurve", () => {
  it("renders a bounded, accessible series with explicit gap and reset evidence", () => {
    render(<BrokerMetricCurve samples={samples} expectedIntervalMs={1_000} />);
    const region = screen.getByRole("region", { name: "Short-term metrics" });
    expect(within(region).getByText("Gap")).toBeInTheDocument();
    expect(within(region).getByText(/baseline reset/i)).toBeInTheDocument();
    expect(within(region).getByText(/no interpolation/i)).toBeInTheDocument();
    expect(within(region).getByRole("table", { name: "Metric samples" })).toBeInTheDocument();
    expect(within(region).getAllByTestId("metric-curve-segment")).toHaveLength(2);
  });

  it("does not present stale or reset samples as live curve segments", () => {
    render(<BrokerMetricCurve samples={[
      { ...samples[0], observedAt: 1_000 },
      { ...samples[0], observedAt: 2_000, quality: "stale" },
      { ...samples[0], observedAt: 3_000, quality: "live" },
    ]} expectedIntervalMs={1_000} />);
    const segments = screen.getAllByTestId("metric-curve-segment");
    expect(segments.map((segment) => segment.getAttribute("data-quality"))).toEqual(["live", "stale", "live"]);
    expect(segments[1]).toHaveAttribute("stroke-dasharray", "4 3");
    expect(screen.getByTestId("metric-curve-quality-marker")).toHaveAttribute("data-quality", "stale");
  });

  it("does not invent a curve when there are no samples", () => {
    render(<BrokerMetricCurve samples={[]} expectedIntervalMs={1_000} />);
    expect(screen.getByRole("status")).toHaveTextContent(/no metric samples/i);
    expect(screen.queryByRole("table", { name: "Metric samples" })).not.toBeInTheDocument();
  });
});
