// One way to check a pasted topic URI and one copy for the outcome, shared by
// the Topics filter and ⌘K (Ruling D10). The check reads the namespace topic
// lists only (`broker_find_topic`, non-loading); opening is a separate step
// through the §4.2 rule. A broker's own text is evidence for an ⓘ, never the
// sentence (spec §3.2).
import { findTopic } from "@/lib/broker-console-client";
import type { ParsedTopicUri } from "./topics-view";

export const INVALID_TOPIC_URI_SENTENCE = "That is not a valid topic URI.";
export const NOT_THIS_CONNECTION_SENTENCE = "That topic cannot be opened on this connection.";

/** Looks like a topic URI (has the scheme) but did not parse as one. */
export const isMalformedTopicUri = (text: string, parsed: ParsedTopicUri | null) =>
  parsed === null && /^(non-)?persistent:\/\//.test(text.trim());

export type UriVerdict = { ok: true } | { ok: false; sentence: string; info?: string };

export async function verifyTopicUri(connectionId: string, uri: ParsedTopicUri): Promise<UriVerdict> {
  const failed = (detail: string): UriVerdict => ({ ok: false, sentence: `Could not verify ${uri.fullName}.`, info: detail });
  try {
    const result = await findTopic(connectionId, { tenant: uri.tenant, namespace: uri.namespace, topic: uri.topic, persistent: uri.persistent });
    if (result.data) return result.data.exists ? { ok: true } : { ok: false, sentence: `No topic named ${uri.fullName} exists.` };
    return failed(result.error?.message ?? "No answer from the broker.");
  } catch (error) {
    return failed(error instanceof Error ? error.message : String(error));
  }
}
