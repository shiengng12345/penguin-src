// Shared by the Topics Sparkline and the workspace ConsoleChart (one gap rule,
// Invariant 6): a sample is measured only when it is a finite number; anything
// else breaks the line and is never drawn as zero.
export const isMeasured = (value: number | null | undefined): value is number => typeof value === "number" && Number.isFinite(value);

/** Maximal runs of consecutive measured points, each keeping its index in the input. */
export function measuredRuns<T extends { value: number | null }>(points: readonly T[]): Array<Array<{ point: T; index: number }>> {
  const runs: Array<Array<{ point: T; index: number }>> = [];
  let current: Array<{ point: T; index: number }> = [];
  points.forEach((point, index) => {
    if (isMeasured(point.value)) { current.push({ point, index }); return; }
    if (current.length) runs.push(current);
    current = [];
  });
  if (current.length) runs.push(current);
  return runs;
}
