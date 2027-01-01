function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasTypedMcpToolError(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.error)) return false;
  return typeof value.error.code === "string"
    && typeof value.error.message === "string"
    && typeof value.error.retryable === "boolean";
}

/** Human text is a convenience projection. Typed failures must retain their
 * complete machine-readable envelope because some MCP clients surface only
 * the text block when `isError` is true. */
export function mcpResultText(value: unknown): string {
  if (hasTypedMcpToolError(value)) return JSON.stringify(value, null, 2);
  if (isRecord(value) && Array.isArray(value.hits)) {
    const searchedLanes = isRecord(value.diagnostics) && Array.isArray(value.diagnostics.searchedLanes)
      ? value.diagnostics.searchedLanes.filter((lane): lane is string => typeof lane === "string")
      : [];
    return `${value.hits.length} hits${searchedLanes.length ? ` · lanes ${searchedLanes.join(",")}` : ""}`;
  }
  return JSON.stringify(value, null, 2);
}

/** One line about a bridged tool's answer: tool, counts, size, truncation, cache, the way it came, paging and next tools. */
export function bridgeSummaryText(data: unknown, meta: { tool: string; truncated: boolean; bytes: number; cache?: string; via?: unknown; nextCursor?: string; nextTools?: string[]; openInPenguin?: unknown }): string {
  const parts = [meta.tool];
  if (Array.isArray(data)) parts.push(`${data.length} items`);
  else if (isRecord(data)) {
    const counts = Object.entries(data).filter(([, v]) => Array.isArray(v)).slice(0, 4).map(([k, v]) => `${k}: ${(v as unknown[]).length}`);
    if (counts.length) parts.push(counts.join(", "));
  }
  parts.push(`${meta.bytes} bytes`);
  if (meta.truncated) parts.push("TRUNCATED: see structuredContent meta.omitted and meta.howToPage");
  if (meta.cache) parts.push(`cache ${meta.cache}`);
  // The way the answer came when it was not direct (the app's `meta.via`): the model reads this line, not `meta`.
  if (typeof meta.via === "string") parts.push(`via ${meta.via}: what it does not give is left empty`);
  if (meta.nextCursor) parts.push(`nextCursor ${meta.nextCursor}`);
  if (meta.nextTools?.length) parts.push(`next: ${meta.nextTools.join(", ")}`);
  // A link the owner can click to see this in Penguin (penguin_open opens it for them).
  if (typeof meta.openInPenguin === "string") parts.push(`open in Penguin: ${meta.openInPenguin}`);
  return parts.join(" · ");
}
