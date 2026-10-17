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

  it("does not call a stale value latest when the newest sample is a gap", () => {
    render(<Sparkline label="T" samples={[{ at: 1, value: 3 }, { at: 2, value: 5 }, { at: 3, value: null }]} />);
    expect(screen.getByRole("img", { name: "T: 2 samples, latest unknown, last measured 5" })).toBeInTheDocument();
  });

  it("centres a constant nonzero series but keeps a constant zero at the baseline", () => {
    const y = (samples: Array<{ at: number; value: number }>) => {
      const { container } = render(<Sparkline label="T" height={18} samples={samples} />);
      return container.querySelector('[data-testid="sparkline-segment"]')!.getAttribute("points")!.split(" ")[0].split(",")[1];
    };
    expect(y([{ at: 1, value: 4 }, { at: 2, value: 4 }])).toBe("8.5");
    expect(y([{ at: 1, value: 0 }, { at: 2, value: 0 }])).toBe("17.0");
  });

  it("sizes the empty state from width and height", () => {
    render(<Sparkline label="T" width={40} height={10} samples={[{ at: 1, value: 1 }]} />);
    const el = screen.getByRole("img", { name: "T: not enough samples" });
    expect(el).toHaveStyle({ width: "40px", height: "10px" });
  });

  it("draws an isolated measured sample between gaps as a point", () => {
    const { container } = render(<Sparkline label="T" samples={[
      { at: 1, value: 1 }, { at: 2, value: 2 }, { at: 3, value: null }, { at: 4, value: 3 }, { at: 5, value: null },
    ]} />);
    expect(container.querySelectorAll('[data-testid="sparkline-segment"]')).toHaveLength(1);
    expect(container.querySelectorAll('[data-testid="sparkline-point"]')).toHaveLength(1);
  });
});
