import { describe, expect, it } from "vitest";
import {
  SEND_STATUSES,
  type SendPrepareRequest,
  type SendStatus,
  isTerminalSendStatus,
  validateSendPayload,
} from "../../../packages/broker-contracts/src/send.js";

describe("Phase C send contracts", () => {
  it("keeps terminal status semantics explicit", () => {
    const terminal: SendStatus[] = ["accepted", "rejected", "cancelledBeforeSend", "unknownOutcome"];
    expect(terminal.every(isTerminalSendStatus)).toBe(true);
    expect(SEND_STATUSES).toContain("awaitingConfirmation");
    expect(isTerminalSendStatus("sending")).toBe(false);
  });

  it("validates UTF-8, JSON, and base64 without changing bytes", () => {
    expect(validateSendPayload("hello", "utf8")).toEqual(new TextEncoder().encode("hello"));
    expect(validateSendPayload('{"ok":true}', "json")).toEqual(new TextEncoder().encode('{"ok":true}'));
    expect(validateSendPayload("AAH/", "base64")).toEqual(new Uint8Array([0, 1, 255]));
    expect(Array.from(validateSendPayload("YWJjZA==", "base64"))).toEqual(Array.from(new TextEncoder().encode("abcd")));
    expect(() => validateSendPayload("not-json", "json")).toThrow();
    expect(() => validateSendPayload("bad*base64", "base64")).toThrow();
    expect(() => validateSendPayload("====", "base64")).toThrow();
  });

  it("does not model a free-form topic input", () => {
    const request: SendPrepareRequest = {
      connectionId: "conn-1",
      topic: {
        tenant: "public",
        namespace: "approved",
        topic: "orders",
        persistent: true,
      },
      payload: "hello",
      payloadEncoding: "utf8",
      key: null,
      keyEncoding: "utf8",
      properties: [],
      eventTimeMs: null,
    };
    expect(request.topic).toEqual(expect.objectContaining({ tenant: "public", namespace: "approved" }));
    expect(request).not.toHaveProperty("topicName");
  });
});
