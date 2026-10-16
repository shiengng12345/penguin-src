//! Session, open-rule and workspace commands (spec §3, §4.2, §6.1;
//! Invariant 9). Every loading read in Phase 1 is reachable only through
//! `broker_get_topic_workspace`, which consults `TopicSessionRegistry` before
//! it builds a single request.

use super::load_row;
use crate::broker::topic_session::TopicSessionRegistry;

/// Starts a new topic session for the connection's current configuration
/// and ends every older session of that connection. The webview calls this
/// whenever the active connection identity (id, config version,
/// fingerprint) changes — a reconnect or a connection switch.
#[tauri::command]
pub async fn broker_begin_topic_session(connection_id: String) -> Result<String, String> {
    let row = load_row(&connection_id)?;
    Ok(TopicSessionRegistry::global().begin(&row.id, row.config_version))
}

/// Closing a tab stops its workspace refresh: later reads for it are refused.
#[tauri::command]
pub async fn broker_close_topic(session_id: String, full_name: String) -> Result<(), String> {
    TopicSessionRegistry::global().close(&session_id, &full_name);
    Ok(())
}
