// Message prefixes of Rust's topic-session refusals (src-tauri/src/broker/
// topic_session.rs: stale_session_error, not_opened_error,
// partition_mismatch_error). All three share code READ_ONLY_BLOCKED, so the
// prefix is the contract the webview recognises them by.
export const TOPIC_SESSION_REFUSALS = {
  staleSession: "Stale topic session:",
  notOpened: "Not opened in this session:",
  layoutChanged: "Partition layout changed:",
} as const;
export type TopicSessionRefusal = keyof typeof TOPIC_SESSION_REFUSALS;

export function topicSessionRefusal(message: string): TopicSessionRefusal | null {
  return (Object.keys(TOPIC_SESSION_REFUSALS) as TopicSessionRefusal[]).find((kind) => message.startsWith(TOPIC_SESSION_REFUSALS[kind])) ?? null;
}
