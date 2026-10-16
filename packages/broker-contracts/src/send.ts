/** Phase C Send Message contracts. The topic is a structured value selected
 * from an observed broker response; there is deliberately no free-form topic
 * string in the prepare request. */

export const SEND_STATUSES = [
  "draft",
  "validated",
  "awaitingConfirmation",
  "sending",
  "accepted",
  "rejected",
  "cancelledBeforeSend",
  "unknownOutcome",
] as const;

export type SendStatus = (typeof SEND_STATUSES)[number];

export type SendPayloadEncoding = "utf8" | "json" | "base64";
export type SendKeyEncoding = "utf8" | "base64";

export interface SendTopic {
  tenant: string;
  namespace: string;
  topic: string;
  persistent: boolean;
}

export interface SendProperty {
  key: string;
  value: string;
}

export interface SendPrepareRequest {
  connectionId: string;
  topic: SendTopic;
  payload: string;
  payloadEncoding: SendPayloadEncoding;
  /** null means the Pulsar key is unset; an empty string is an explicit empty key. */
  key: string | null;
  keyEncoding: SendKeyEncoding;
  properties: SendProperty[];
  eventTimeMs: number | null;
}

export interface SendPreview {
  connectionId: string;
  configVersion: number;
  topic: SendTopic;
  payloadEncoding: SendPayloadEncoding;
  payloadLength: number;
  payloadSha256: string;
  keyPresent: boolean;
  keyLength: number;
  properties: SendProperty[];
  eventTimeMs: number | null;
  producerName: string;
  allowRule: string;
}

export type SendErrorCode =
  | "invalidPayload"
  | "invalidProperties"
  | "invalidTarget"
  | "readOnlyBlocked"
  | "produceCredentialMissing"
  | "targetNotAllowed"
  | "topicNotFound"
  | "topicVerificationFailed"
  | "confirmationExpired"
  | "confirmationReplayed"
  | "producerConflict"
  | "rateLimited"
  | "unknownSendOutcome"
  | "mayHavePublished"
  | "unsupported"
  | "internal";

export interface SendError {
  code: SendErrorCode;
  message: string;
  retryable: boolean;
  mayHavePublished: boolean;
}

export interface SendPrepareResponse {
  requestId: string;
  status: SendStatus;
  expiresAt: number | null;
  confirmationToken: string | null;
  preview: SendPreview | null;
  error: SendError | null;
}

export interface SendExecuteRequest {
  requestId: string;
  confirmationToken: string;
}

export interface SendExecuteResponse {
  requestId: string;
  status: SendStatus;
  startedAt: number | null;
  endedAt: number | null;
  messageId: string | null;
  partition: number | null;
  producerName: string | null;
  closeConfirmed: boolean | null;
  error: SendError | null;
}

export interface SendHistoryEntry {
  requestId: string;
  status: SendStatus;
  connectionId: string;
  configVersion: number;
  environmentFingerprint: string;
  topic: SendTopic;
  payloadEncoding: SendPayloadEncoding;
  payloadLength: number;
  payloadSha256: string;
  keyPresent: boolean;
  keyLength: number;
  propertyCount: number;
  eventTimeMs: number | null;
  producerName: string | null;
  allowRule: string | null;
  createdAt: number;
  startedAt: number | null;
  endedAt: number | null;
  messageId: string | null;
  partition: number | null;
  closeConfirmed: boolean | null;
  error: SendError | null;
}

export function isTerminalSendStatus(status: SendStatus): boolean {
  return status === "accepted"
    || status === "rejected"
    || status === "cancelledBeforeSend"
    || status === "unknownOutcome";
}

/** Decode the exact bytes that Rust will validate and send. This helper is
 * intentionally pure and does not trim or normalize user payload text. It is
 * only a fast renderer-side pre-check; Rust validates the same bytes again at
 * the trusted boundary before prepare/execute. */
export function validateSendPayload(input: string, encoding: SendPayloadEncoding): Uint8Array {
  if (encoding === "utf8" || encoding === "json") {
    if (encoding === "json") {
      try {
        JSON.parse(input);
      } catch {
        throw new Error("payload is not valid JSON");
      }
    }
    return new TextEncoder().encode(input);
  }

  if (input.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(input)) {
    throw new Error("payload is not valid base64");
  }
  try {
    const decoded = atob(input);
    return Uint8Array.from(decoded, (character) => character.charCodeAt(0));
  } catch {
    throw new Error("payload is not valid base64");
  }
}
