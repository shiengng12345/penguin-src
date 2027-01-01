// One typed error envelope for every tool this MCP process serves itself: { code, message, retryable, details?,
// remediation }. A thrown Error, a { code, message } record or a nested { error: {...} } all normalize to it.

export interface ToolErrorEnvelope {
  code: string;
  message: string;
  retryable: boolean;
  details?: Record<string, unknown>;
  remediation?: string;
}

function errorRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function defaultRemediation(code: string): string {
  if (/TIMEOUT/u.test(code)) return "retry with a narrower scope and a smaller page limit; inspect the elapsed and budget values before retrying";
  if (code === "CANCELLED") return "retry the same request when the caller is ready";
  if (/CURSOR/u.test(code)) return "restart pagination from the first page with the same scope and options";
  if (/INVALID|MISSING|UNKNOWN/u.test(code)) return "inspect the live capability input schema, correct the request, and retry";
  return "inspect the typed details (mcp_health shows whether Penguin and this server are healthy), then retry the bounded request";
}

export function normalizeToolError(error: unknown, fallbackCode = "INTERNAL"): ToolErrorEnvelope {
  const record = errorRecord(error);
  const nested = record && errorRecord(record.error);
  const source = nested ?? record;
  const details = source && errorRecord(source.details);
  const code = typeof source?.code === "string" && source.code ? source.code : fallbackCode;
  const remediation = typeof source?.remediation === "string" && source.remediation
    ? source.remediation
    : typeof details?.remediation === "string" && details.remediation ? details.remediation : defaultRemediation(code);
  return {
    code,
    message: typeof source?.message === "string" && source.message ? source.message : error instanceof Error ? error.message : String(error),
    retryable: source?.retryable === true || /TIMEOUT/u.test(code),
    ...(details && Object.keys(details).length > 0 ? { details } : {}),
    remediation,
  };
}

export function toolErrorEnvelope(code: string, message: string): ToolErrorEnvelope {
  return normalizeToolError({ code, message });
}
