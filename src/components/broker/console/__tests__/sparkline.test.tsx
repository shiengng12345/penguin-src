import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Sparkline } from "../primitives/Sparkline";

describe("Sparkline (spec §5: axis-free; gaps stay blank)", () => {
  it("splits the line at unknown samples and never draws them as zero", () => {
    const { container } = render(<Sparkline label="Backlog trend" samples={[
      { at: 1, value: 3 }, { at: 2, value: 5 }, { at: 3, value: null }, { at: 4, value: 4 }, { at: 5, value: 6 },
    ]} />);
    expect(screen.getByRole("img", { name: "Backlog trend: 4 samples, latest 6" })).toBeInTheDocument();
    const segments = container.querySelectorAll('[data-testid="sparkline-segment"]');
    expect(segments).toHaveLength(2);
    for (const segment of segments) expect(segment.getAttribute("points")!.split(" ")).toHaveLength(2);
    expect(container.querySelector("line, text")).toBeNull();
  });

  it("says when there is not enough to draw", () => {
    render(<Sparkline label="Backlog trend" samples={[{ at: 1, value: null }, { at: 2, value: 4 }]} />);
    expect(screen.getByRole("img", { name: "Backlog trend: not enough samples" })).toBeInTheDocument();
  });

  it("draws a measured zero at the baseline, not as a gap, and NaN as a gap", () => {
    const { container } = render(<Sparkline label="T" height={18} samples={[
      { at: 1, value: 0 }, { at: 2, value: 5 }, { at: 3, value: Number.NaN }, { at: 4, value: 0 }, { at: 5, value: 0 },
    ]} />);
    const segments = container.querySelectorAll('[data-testid="sparkline-segment"]');
    expect(segments).toHaveLength(2);
    expect(segments[0].getAttribute("points")!.split(" ")[0].split(",")[1]).toBe("17.0");
  });
});
