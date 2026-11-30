// Which Broker IPC commands may load a topic on the broker (spec §6.1,
// Invariant 9, Phase 0 V6c). Recording-IPC tests assert that background
// paths never issue a `loading` command and that `loading` commands target
// only topics opened in this session. `explicitSend` / `explicitWrite` are
// user actions that load or create their target by design (spec §4.3, §4.6).
// A command missing here is `unclassified`, which no test accepts as safe.
export type IpcLoadClass = "local" | "nonLoading" | "loading" | "explicitSend" | "explicitWrite";

export const BROKER_IPC_LOAD_CLASS: Readonly<Record<string, IpcLoadClass>> = Object.freeze({
  broker_list_connections: "local",
  broker_upsert_connection: "local",
  broker_delete_connection: "local",
  broker_test_connection: "nonLoading",
  // Add Pulsar: the five-gate check of a typed (unsaved) Pulsar reads tenants, namespaces and grants, then
  // broker-stats/topics (non-loading, V6c), and looks up one topic with a producer or consumer in that snapshot (up to
  // 60 s old). Such a topic's bundle is normally owned, so the lookup normally loads nothing (Invariant 9); if its
  // clients left and its bundle was unloaded inside that window, the lookup could load that bundle and every topic in
  // it. The look on this computer is a bare handshake plus the broker version.
  broker_check_draft: "nonLoading",
  broker_find_local: "nonLoading",
  // The workbench Broker (src/workbench/broker): connection state beside its row, local only.
  broker_list_connection_extras: "local",
  broker_stop_connection: "local",
  broker_resume_connection: "local",
  broker_archive_connection: "local",
  broker_set_connection_masks: "local",
  broker_set_connection_token: "local",
  // A stored token read back for the settings page that shows it: Penguin's own store, no broker.
  broker_connection_token_value: "local",
  // examinemessage / ledger entry for a topic opened in this session (Invariant 9 gate in Rust).
  broker_view_messages: "loading",
  // Live view and search (src-tauri/src/broker/live): non-durable Readers on topics opened in this session only.
  broker_live_open: "loading",
  broker_search_open: "loading",
  broker_live_ack: "local",
  broker_live_close: "local",
  broker_list_topics: "nonLoading",
  broker_list_non_persistent_topics: "nonLoading",
  broker_list_tenants: "nonLoading",
  broker_list_namespaces: "nonLoading",
  broker_get_topic_summaries: "nonLoading",
  broker_find_topic: "nonLoading",
  broker_list_topic_names: "nonLoading",
  broker_begin_topic_session: "local",
  broker_close_topic: "local",
  broker_open_topic: "nonLoading",
  broker_get_create_topic_policy: "nonLoading",
  broker_get_topic_workspace: "loading",
  broker_queue_snapshot: "loading",
  broker_create_topic: "explicitWrite",
  broker_send_prepare: "explicitSend",
  broker_send_execute: "explicitSend",
  broker_cancel_send: "local",
  broker_list_send_history: "local",
  // The sends ledger: Penguin's own records; no broker is asked.
  broker_list_sends: "local",
  broker_get_send: "local",
  broker_resolve_send: "local",
  // 讯息去向: the ledger, then the send's topic and its dead-letter topics opened in this session without the open
  // rule's confirm (an idle topic is never loaded here), read by cursors and examinemessage.
  broker_send_journey: "loading",
  broker_preview_diagnostics: "local",
  broker_export_diagnostics: "local",
  // Legacy five-destination UI; unregistered by Plan 1f.
  broker_get_topic_detail: "loading",
  broker_get_topic_detail_observe: "loading",
  broker_get_overview: "loading",
});

export function ipcLoadClass(command: string): IpcLoadClass | "unclassified" {
  return Object.prototype.hasOwnProperty.call(BROKER_IPC_LOAD_CLASS, command) ? BROKER_IPC_LOAD_CLASS[command] : "unclassified";
}
