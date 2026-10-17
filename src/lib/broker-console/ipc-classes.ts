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
  broker_create_topic: "explicitWrite",
  broker_send_prepare: "explicitSend",
  broker_send_execute: "explicitSend",
  broker_cancel_send: "local",
  broker_list_send_history: "local",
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
