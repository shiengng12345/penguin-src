import { t } from '../lib/i18n'
// The response chip label ("gRPC UNIMPLEMENTED (12)") and the "Error details" explanation for a non-OK gRPC
// status, read from the Client's call record (status_code, nullable error).
interface GrpcResponseLike {
  status: string;
  status_code: number;
  body: string;
  headers: Record<string, string>;
  error?: string | null;
}

interface GrpcStatusMeta {
  name: string;
  explanation: string;
  hint: string;
  retryable: boolean;
}

export interface GrpcStatusSummary {
  code: number;
  name: string;
  title: string;
  message: string;
  transport: string | null;
  explanation: string;
  hint: string;
  retryable: boolean;
}

const GRPC_STATUS: Record<number, GrpcStatusMeta> = {
  1: {
    name: "CANCELLED",
    get explanation() { return t('grpc.1') },
    get hint() { return t('grpc.2') },
    retryable: true,
  },
  2: {
    name: "UNKNOWN",
    get explanation() { return t('grpc.3') },
    get hint() { return t('grpc.4') },
    retryable: false,
  },
  3: {
    name: "INVALID_ARGUMENT",
    get explanation() { return t('grpc.5') },
    get hint() { return t('grpc.6') },
    retryable: false,
  },
  4: {
    name: "DEADLINE_EXCEEDED",
    get explanation() { return t('grpc.7') },
    get hint() { return t('grpc.8') },
    retryable: true,
  },
  5: {
    name: "NOT_FOUND",
    get explanation() { return t('grpc.9') },
    get hint() { return t('grpc.10') },
    retryable: false,
  },
  6: {
    name: "ALREADY_EXISTS",
    get explanation() { return t('grpc.11') },
    get hint() { return t('grpc.12') },
    retryable: false,
  },
  7: {
    name: "PERMISSION_DENIED",
    get explanation() { return t('grpc.13') },
    get hint() { return t('grpc.14') },
    retryable: false,
  },
  8: {
    name: "RESOURCE_EXHAUSTED",
    get explanation() { return t('grpc.15') },
    get hint() { return t('grpc.16') },
    retryable: true,
  },
  9: {
    name: "FAILED_PRECONDITION",
    get explanation() { return t('grpc.17') },
    get hint() { return t('grpc.18') },
    retryable: false,
  },
  10: {
    name: "ABORTED",
    get explanation() { return t('grpc.19') },
    get hint() { return t('grpc.20') },
    retryable: true,
  },
  11: {
    name: "OUT_OF_RANGE",
    get explanation() { return t('grpc.21') },
    get hint() { return t('grpc.22') },
    retryable: false,
  },
  12: {
    name: "UNIMPLEMENTED",
    get explanation() { return t('grpc.23') },
    get hint() { return t('grpc.24') },
    retryable: false,
  },
  13: {
    name: "INTERNAL",
    get explanation() { return t('grpc.25') },
    get hint() { return t('grpc.26') },
    retryable: false,
  },
  14: {
    name: "UNAVAILABLE",
    get explanation() { return t('grpc.27') },
    get hint() { return t('grpc.28') },
    retryable: true,
  },
  15: {
    name: "DATA_LOSS",
    get explanation() { return t('grpc.29') },
    get hint() { return t('grpc.30') },
    retryable: false,
  },
  16: {
    name: "UNAUTHENTICATED",
    get explanation() { return t('grpc.31') },
    get hint() { return t('grpc.32') },
    retryable: false,
  },
};

const HTTP_STATUS_TEXT: Record<number, string> = {
  400: "Bad Request", // i18n-ignore
  401: "Unauthorized", // i18n-ignore
  403: "Forbidden", // i18n-ignore
  404: "Not Found", // i18n-ignore
  408: "Request Timeout", // i18n-ignore
  409: "Conflict", // i18n-ignore
  415: "Unsupported Media Type", // i18n-ignore
  429: "Too Many Requests", // i18n-ignore
  500: "Internal Server Error", // i18n-ignore
  502: "Bad Gateway", // i18n-ignore
  503: "Service Unavailable", // i18n-ignore
  504: "Gateway Timeout", // i18n-ignore
};

function headerValue(headers: Record<string, string>, name: string): string | undefined {
  const lowerName = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lowerName) return value;
  }
  return undefined;
}

function parseBody(body: string): { code?: number; message?: string } {
  if (!body) return {};
  try {
    const parsed = JSON.parse(body) as Record<string, unknown>;
    const code = typeof parsed.code === "number"
      ? parsed.code
      : typeof parsed.code === "string"
        ? Number.parseInt(parsed.code, 10)
        : undefined;
    const message = typeof parsed.message === "string"
      ? parsed.message
      : typeof parsed.details === "string"
        ? parsed.details
        : undefined;
    return { code: Number.isFinite(code) ? code : undefined, message };
  } catch {
    return {};
  }
}

function parseStatusCode(status: string): number | undefined {
  const match = status.match(/\bgRPC\s+(\d+)\b/i);
  if (!match) return undefined;
  return Number.parseInt(match[1], 10);
}

export function parseHttpStatusFromMessage(message: string): number | undefined {
  const match = message.match(/\bHTTP\s+(\d{3})\b/i);
  if (!match) return undefined;
  const code = Number.parseInt(match[1], 10);
  return Number.isFinite(code) ? code : undefined;
}

export function summarizeGrpcStatusResponse(response: GrpcResponseLike): GrpcStatusSummary | null {
  const body = parseBody(response.body);
  const codeText = headerValue(response.headers, "grpc-status");
  const headerCode = codeText ? Number.parseInt(codeText, 10) : undefined;
  // The actual RPC status first (grpc-status, then the call's status); the
  // body's `code` only when the RPC failed and it is a real gRPC code: a
  // successful answer's business `code` is not a gRPC status.
  const rpcCode = parseStatusCode(response.status);
  const rpcFailed = Boolean(response.error) || (rpcCode !== undefined && rpcCode !== 0) || !/^OK\b/i.test(response.status.trim());
  const bodyCode = rpcFailed && body.code !== undefined && body.code >= 1 && body.code <= 16 ? body.code : undefined;
  const candidateCode = Number.isFinite(headerCode)
    ? headerCode
    : rpcCode ?? bodyCode;

  if (candidateCode === undefined || !Number.isFinite(candidateCode) || candidateCode === 0) {
    return null;
  }
  const code = candidateCode;

  const meta = GRPC_STATUS[code] ?? {
    name: `CODE_${code}`,
    get explanation() { return t('grpc.33') },
    get hint() { return t('grpc.34') },
    retryable: false,
  };
  const message = headerValue(response.headers, "grpc-message") ?? body.message ?? response.error ?? "";
  const httpStatus = parseHttpStatusFromMessage(message);
  const transport = httpStatus
    ? `HTTP ${httpStatus} ${HTTP_STATUS_TEXT[httpStatus] ?? ""}`.trim()
    : message || null;

  return {
    code,
    name: meta.name,
    title: `${meta.name} (${code})`,
    message,
    transport,
    explanation: meta.explanation,
    hint: meta.hint,
    retryable: meta.retryable,
  };
}

const HMAC_REASONS = ['MISSING_HEADER', 'BAD_FORMAT', 'UNKNOWN_REQUESTER', 'TIMESTAMP_EXPIRED', 'SIGNATURE_MISMATCH'] as const

/** SPEC §6.1: the receiver refused the signature, in words. Any other UNAUTHENTICATED: null, HMAC is not blamed. */
export function hmacRejection(summary: Pick<GrpcStatusSummary, 'code' | 'message'> | null, body = ''): { reason: string; explanation: string } | null {
  if (summary?.code !== 16) return null
  const match = /HMAC verification failed: ([A-Z_]+)/.exec(`${summary.message} ${body}`)
  const reason = HMAC_REASONS.find((known) => known === match?.[1])
  return reason ? { reason, explanation: t(`hmac.reason.${reason}`) } : null
}

export function formatGrpcStatusBadgeLabel(summary: GrpcStatusSummary | null): string | null {
  if (!summary) return null;
  return `gRPC ${summary.title}`;
}
