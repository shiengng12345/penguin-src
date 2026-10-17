import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ConsoleChart, type ChartSeries } from "../workspace/ConsoleChart";

const BOTTOM = "118.0"; // H(140) - B(22)
const clock = (ms: number) => `${String(new Date(ms).getHours()).padStart(2, "0")}:${String(new Date(ms).getMinutes()).padStart(2, "0")}`;
const T0 = new Date(2026, 9, 18, 10, 14, 0).getTime();
const backlog = (points: ChartSeries["points"]): ChartSeries[] => [{ label: "Backlog", tone: "brand", points }];

describe("ConsoleChart (spec §4.2, §5)", () => {
  it("leaves gaps blank, labels the axes and shows the session range as a label", () => {
    const { container } = render(<ConsoleChart title="Backlog" caption="every refresh" nowMs={T0 + 240_000} series={backlog([
      { at: T0, value: 10 }, { at: T0 + 60_000, value: 20 }, { at: T0 + 120_000, value: null }, { at: T0 + 180_000, value: 15 }, { at: T0 + 240_000, value: 30 },
    ])} />);
    const figure = screen.getByRole("figure", { name: "Backlog" });
    expect(container.querySelectorAll('[data-testid="chart-segment"]')).toHaveLength(2);
    expect(figure).toHaveTextContent(`Since ${clock(T0)}`);
    expect(figure).not.toHaveTextContent("Session:");
    const labels = [...figure.querySelectorAll("[data-axis-label]")].map((el) => el.textContent);
    expect(labels).toEqual(expect.arrayContaining(["0", "15", "30", clock(T0), clock(T0 + 240_000)]));
    for (const path of container.querySelectorAll('[data-testid="chart-segment"]')) expect(path.getAttribute("d")).not.toContain(` ${BOTTOM}`);
  });

  it("draws a step series as horizontal then vertical moves and stops the hold at a gap", () => {
    const { container } = render(<ConsoleChart title="Rates" caption="60 s avg" nowMs={T0 + 200_000} series={[
      { label: "In", tone: "brand", step: true, points: [{ at: T0, value: 0 }, { at: T0 + 18_200, value: 10 }, { at: T0 + 76_600, value: 13 }, { at: T0 + 100_000, value: null }, { at: T0 + 150_000, value: 5 }] },
    ]} />);
    const segments = container.querySelectorAll('[data-testid="chart-segment"]');
    const first = segments[0].getAttribute("d")!;
    expect(first).toMatch(/H/);
    expect(first).toMatch(/V/);
    // the first run ends at the gap (x for T0+100 s of 200 s), not at the chart's end
    const lastH = Number(first.match(/H([\d.]+)$/)![1]);
    expect(lastH).toBeCloseTo(40 + (100 / 200) * (360 - 40 - 8), 1);
  });

  it("draws a single-point run as a dot, and a measured zero on the baseline", () => {
    const { container } = render(<ConsoleChart title="Backlog" caption="x" nowMs={T0 + 120_000} series={backlog([
      { at: T0, value: 0 }, { at: T0 + 30_000, value: 0 }, { at: T0 + 60_000, value: null }, { at: T0 + 90_000, value: 8 }, { at: T0 + 120_000, value: null },
    ])} />);
    expect(container.querySelectorAll('[data-testid="chart-segment"]')).toHaveLength(1);
    expect(container.querySelector('[data-testid="chart-segment"]')!.getAttribute("d")).toContain(` ${BOTTOM}`);
    expect(container.querySelectorAll('[data-testid="chart-point"]')).toHaveLength(1);
  });

  it("keeps a constant nonzero series apart from zero and never plots unknown as zero", () => {
    const d = (value: number) => {
      const { container, unmount } = render(<ConsoleChart title="B" caption="x" nowMs={T0 + 60_000} series={backlog([{ at: T0, value }, { at: T0 + 60_000, value }])} />);
      const path = container.querySelector('[data-testid="chart-segment"]')!.getAttribute("d")!;
      unmount();
      return path;
    };
    expect(d(0)).toContain(` ${BOTTOM}`);
    expect(d(4)).not.toContain(` ${BOTTOM}`);
  });

  it("treats NaN as a gap", () => {
    const { container } = render(<ConsoleChart title="B" caption="x" nowMs={T0 + 120_000} series={backlog([
      { at: T0, value: 1 }, { at: T0 + 30_000, value: 2 }, { at: T0 + 60_000, value: Number.NaN }, { at: T0 + 90_000, value: 3 }, { at: T0 + 120_000, value: 4 },
    ])} />);
    expect(container.querySelectorAll('[data-testid="chart-segment"]')).toHaveLength(2);
  });

  it("says when there is nothing to draw yet", () => {
    render(<ConsoleChart title="Rates" caption="60 s avg" nowMs={0} series={[{ label: "In", tone: "brand", points: [] }]} />);
    expect(screen.getByRole("figure", { name: "Rates" })).toHaveTextContent("No samples yet");
    expect(screen.queryByTestId("chart-segment")).toBeNull();
  });

  it("summarises the chart in an aria-label and offers the points as a keyboard-reachable table", async () => {
    render(<ConsoleChart title="Backlog" caption="x" nowMs={T0 + 120_000} series={[
      { label: "Backlog", tone: "brand", points: [{ at: T0, value: 10 }, { at: T0 + 60_000, value: null }, { at: T0 + 120_000, value: 30 }] },
    ]} />);
    expect(screen.getByRole("img", { name: /^Backlog chart: Backlog, 2 samples, latest 30, from 10 to 30/ })).toBeInTheDocument();
    const summary = screen.getByText("Data");
    expect(summary.tagName).toBe("SUMMARY");
    await userEvent.tab();
    expect(summary).toHaveFocus();
    const table = screen.getByRole("table", { name: "Backlog data" });
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(4);
    expect(rows[2]).toHaveTextContent("—");
    expect(within(rows[2]).getByRole("cell")).toHaveTextContent(/^—$/);
  });

  it("keeps the Data table and aria summary exact while axis ticks stay rounded (E20)", () => {
    render(<ConsoleChart title="Backlog" caption="x" nowMs={T0 + 60_000} series={backlog([{ at: T0, value: 12345 }, { at: T0 + 60_000, value: 1234567 }])} />);
    expect(screen.getByRole("img", { name: /latest 1,234,567, from 12,345 to 1,234,567/ })).toBeInTheDocument();
    const cells = within(screen.getByRole("table", { name: "Backlog data" })).getAllByRole("cell").map((c) => c.textContent);
    expect(cells).toEqual(["12,345", "1,234,567"]);
    const ticks = [...document.querySelectorAll('[data-axis-label="y"]')].map((el) => el.textContent);
    expect(ticks).toContain("1,230,000");
  });

  it("labels Data rows to the second and keeps repeated series labels apart", () => {
    render(<ConsoleChart title="Rates" caption="x" nowMs={T0 + 40_000} series={[
      { label: "In", tone: "brand", points: [{ at: T0, value: 1 }, { at: T0 + 18_000, value: 2 }] },
      { label: "In", tone: "green", points: [{ at: T0, value: 3 }, { at: T0 + 18_000, value: 4 }] },
    ]} />);
    const rows = within(screen.getByRole("table", { name: "Rates data" })).getAllByRole("row");
    expect(rows[1].querySelector("th")!.textContent).not.toBe(rows[2].querySelector("th")!.textContent);
    expect(rows[1].querySelector("th")!.textContent).toMatch(/^\d\d:\d\d:\d\d$/);
  });

  it("tells series apart without colour", () => {
    const { container } = render(<ConsoleChart title="Rates" caption="x" nowMs={T0 + 60_000} series={[
      { label: "In", tone: "brand", points: [{ at: T0, value: 1 }, { at: T0 + 60_000, value: 2 }] },
      { label: "Out", tone: "green", points: [{ at: T0, value: 3 }, { at: T0 + 60_000, value: 4 }] },
    ]} />);
    const marks = [...container.querySelectorAll('[data-testid="chart-segment"]')].map((el) => el.getAttribute("data-series"));
    expect(marks).toEqual(["0", "1"]);
    expect([...container.querySelectorAll(".bc-chart-legend li")].map((el) => el.getAttribute("data-series"))).toEqual(["0", "1"]);
  });

  it("holds a final step run to the end of the session and draws a lone step point as a held line", () => {
    const { container } = render(<ConsoleChart title="Rates" caption="x" nowMs={T0 + 100_000} series={[
      { label: "In", tone: "brand", step: true, points: [{ at: T0, value: 2 }, { at: T0 + 20_000, value: 5 }] },
      { label: "Out", tone: "green", step: true, points: [{ at: T0 + 50_000, value: 3 }] },
    ]} />);
    const [a, b] = [...container.querySelectorAll('[data-testid="chart-segment"]')].map((el) => el.getAttribute("d")!);
    const endX = 40 + 312;
    expect(Number(a.match(/H([\d.]+)$/)![1])).toBeCloseTo(endX, 1);
    expect(Number(b.match(/H([\d.]+)$/)![1])).toBeCloseTo(endX, 1);
    expect(container.querySelector('[data-testid="chart-point"]')).toBeNull();
  });

  it("treats Infinity as a gap", () => {
    const { container } = render(<ConsoleChart title="B" caption="x" nowMs={T0 + 120_000} series={backlog([
      { at: T0, value: 1 }, { at: T0 + 30_000, value: 2 }, { at: T0 + 60_000, value: Number.POSITIVE_INFINITY }, { at: T0 + 90_000, value: 3 }, { at: T0 + 120_000, value: 4 },
    ])} />);
    expect(container.querySelectorAll('[data-testid="chart-segment"]')).toHaveLength(2);
  });

  it("formats each series by its kind in the summary and Data table (E21)", () => {
    render(<ConsoleChart title="Backlog" caption="x" nowMs={T0 + 60_000} series={[
      { label: "Backlog", kind: "backlog", tone: "brand", points: [{ at: T0, value: 0 }, { at: T0 + 60_000, value: 1234 }] },
      { label: "Rate", tone: "green", points: [{ at: T0, value: 12.34 }, { at: T0 + 60_000, value: 0 }] },
      { label: "Consumers", kind: "count", tone: "amber", points: [{ at: T0, value: 1234 }, { at: T0 + 60_000, value: 2 }] },
    ]} />);
    expect(screen.getByRole("img", { name: /Backlog, 2 samples, latest ≈ 1,234, from 0 to ≈ 1,234/ })).toBeInTheDocument();
    expect(screen.getByRole("img", { name: /Rate, 2 samples, latest 0, from 0 to 12\.3/ })).toBeInTheDocument();
    const cells = within(screen.getByRole("table", { name: "Backlog data" })).getAllByRole("cell").map((c) => c.textContent);
    expect(cells).toEqual(["0", "12.3", "1,234", "≈ 1,234", "0", "2"]);
  });

  it("marks single-point dots by series shape", () => {
    const one = (label: string, tone: ChartSeries["tone"]): ChartSeries => ({ label, tone, points: [{ at: T0, value: 1 }, { at: T0 + 1000, value: null }] });
    const { container } = render(<ConsoleChart title="D" caption="x" nowMs={T0 + 1000} series={[one("a", "brand"), one("b", "green"), one("c", "amber")]} />);
    expect([...container.querySelectorAll('[data-testid="chart-point"]')].map((el) => el.tagName.toLowerCase())).toEqual(["circle", "rect", "polygon"]);
  });
});
