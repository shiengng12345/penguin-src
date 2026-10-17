// Neutral validation helpers shared by the persisted-workspace parsers
// (the legacy broker-workspace and the console workspace-state), so the two
// never grow divergent copies of the same bounds rules.
export const MAX_BROKER_TABS = 12;

export function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
export function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
export function boundedNumber(value: unknown, max: number, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, max) : fallback;
}
export function unique<T>(rows: T[], key: (row: T) => string, limit: number): T[] {
  const seen = new Set<string>();
  return rows.filter((row) => { const id = key(row); if (seen.has(id) || seen.size >= limit) return false; seen.add(id); return true; });
}
