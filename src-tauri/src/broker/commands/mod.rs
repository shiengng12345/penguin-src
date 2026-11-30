//! Tauri commands. Every one takes `connectionId` explicitly — the "active"
//! connection is a UI concept and never an implicit backend default.
//!
//! Secrets follow DEC #195: the plaintext arrives once on upsert, goes
//! straight to the platform credential adapter, and is never returned. The
//! frontend only ever sees `secretHandleId` —
//! `ConnectionDto` has no plaintext field at all, so there is no field to
//! accidentally serialize across IPC.
//!
//! Divergence from the Task 14 brief: commands here don't take a
//! `tauri::AppHandle` parameter — nothing in this module needs one (the
//! connections DB opens by home-dir path, same as every other `db::`
//! command; see `crate::db::open_product_db_shared`), so it would be an
//! unused parameter. `broker_list_connections` / `broker_upsert_connection` /
//! `broker_delete_connection` also return `Result<_, String>` rather than a
//! bare value — every one of them touches SQLite or the keychain and can
//! fail, and `Result<T, String>` is this codebase's existing convention for
//! fallible commands (see `db.rs`).
//!
//! Split into submodules (Phase A Task 4) to keep every file at or under 400
//! lines: `connection` (connection CRUD + health probe), `topic` (topic
//! listing through the snapshot cache), `topology` (tenant/namespace listing
//! through the snapshot cache). This file re-exports only — every
//! `#[tauri::command]` at the `broker::commands::broker_*` path `lib.rs`'s
//! `generate_handler!` depends on, plus `list_topics_through_cache` /
//! `list_tenants_through_cache` / `list_namespaces_through_cache`, which the
//! `tests/broker_cache.rs` / `tests/broker_topology.rs` integration tests
//! call directly as `commands::list_*_through_cache` — and the handful of
//! helpers genuinely shared across submodules (`now_ms`, `load_row`,
//! `resolve_secret`, `KEYCHAIN_SERVICE`).

mod cache_read;
mod connection;
#[cfg(test)]
mod connection_delete_tests;
mod create_topic;
mod developer;
mod draft_check;
mod lifecycle;
mod messages;
mod queue;
mod send;
mod sends;
mod summaries;
mod topic;
mod topic_detail;
mod topology;
mod workspace;
mod workspace_dto;
mod workspace_query;

// Glob re-exports, deliberately: `#[tauri::command]` generates a hidden
// macro-companion item (`__cmd__broker_*`) alongside each command function,
// in the SAME module as the function. `generate_handler!` resolves commands
// by looking up that companion at the literal path given in `lib.rs`
// (`broker::commands::broker_*`), so naming only the function in a `pub use`
// re-exports the function but leaves its companion unreachable at this
// path — `cargo build` fails with "could not find `__cmd__broker_*` in
// `commands`". A glob brings every public item (functions and their hidden
// companions alike) across, which is what a plain top-level `commands.rs`
// gave lib.rs for free before this split.
pub use connection::*;
pub use create_topic::*;
pub use developer::*;
pub use draft_check::*;
pub use lifecycle::*;
pub use messages::*;
pub use queue::*;
pub use send::*;
pub use sends::*;
pub use summaries::*;
pub use topic::*;
pub use topic_detail::*;
pub use topology::*;
pub use workspace::*;
pub use workspace_dto::*;
pub use workspace_query::*;

use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use crate::broker::envelope::BrokerError;

/// How the Broker workbench's own commands refuse (lifecycle, messages): a
/// `BrokerError` crosses IPC whole, `{code, message, retryable}`, so the page
/// maps its code (409 for a conflict, `broker.refusal.<CODE>`, a stale
/// session) instead of matching English text; any other failure is its sentence.
#[derive(Debug, serde::Serialize)]
#[serde(untagged)]
pub enum CommandError {
    Broker(BrokerError),
    Other(String),
}

impl CommandError {
    pub fn message(&self) -> &str {
        match self {
            CommandError::Broker(error) => &error.message,
            CommandError::Other(message) => message,
        }
    }
}

impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.message())
    }
}

impl From<BrokerError> for CommandError {
    fn from(error: BrokerError) -> Self {
        CommandError::Broker(error)
    }
}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        CommandError::Other(message)
    }
}
use crate::broker::store::{self, ConnectionRow};

/// Separate keychain namespace from the REST module's `"penguin-rest"` —
/// same adapter, distinct account space, so a broker connection id can never
/// collide with a REST secret handle.
pub(crate) const KEYCHAIN_SERVICE: &str = "penguin-broker";

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// What every read through an archived connection is refused with.
pub(crate) const ARCHIVED_READS_NOTHING: &str = "This Pulsar is archived: it is not read and no topic of it is opened again.";

/// The connection's row for anything that reads through it (a session, an
/// open, a workspace, a listing, a connection test): an archived connection
/// is refused here, in Rust, whatever the page does.
pub(crate) fn load_row(connection_id: &str) -> Result<ConnectionRow, String> {
    readable_row(&crate::db::open_product_db_shared()?, connection_id)
}

fn readable_row(conn: &rusqlite::Connection, connection_id: &str) -> Result<ConnectionRow, String> {
    let row = stored_row(conn, connection_id)?;
    archived_refusal(conn, connection_id)?;
    Ok(row)
}

/// The row whatever its state: also the send path's, whose own gate
/// (`connection_extras::sending_refusal`) words an archived connection's refusal.
fn stored_row(conn: &rusqlite::Connection, connection_id: &str) -> Result<ConnectionRow, String> {
    store::get_connection(conn, connection_id)
        .map_err(|e| e.message)?
        .ok_or_else(|| format!("no broker connection found for id {connection_id:?}"))
}

pub(crate) fn archived_refusal(conn: &rusqlite::Connection, connection_id: &str) -> Result<(), String> {
    let extras = crate::broker::connection_extras::get(conn, connection_id).map_err(|e| e.message)?;
    if extras.archived_at.is_some() {
        return Err(ARCHIVED_READS_NOTHING.to_string());
    }
    Ok(())
}

/// Resolves a keychain handle to plaintext, for use inside this process
/// only. The caller must never place the returned value in anything that
/// crosses IPC, a log line, or an error message.
pub(crate) fn resolve_secret(secret_handle_id: Option<&str>) -> Result<Option<String>, String> {
    let Some(handle) = secret_handle_id else {
        return Ok(None);
    };
    crate::rest::keychain::active_adapter()
        .get(KEYCHAIN_SERVICE, handle)
        .map_err(|e| format!("reading the stored token failed: {e}"))?
        .map(Some)
        .ok_or_else(|| format!("no stored token for handle {handle:?}"))
}

/// The admin URL of every adapter `admin_for_row` built: tests count clients here, since hyper's pool may open a spare
/// TCP connection under load (an idle connection is returned to the pool by a spawned task).
#[cfg(test)]
pub(crate) static ADMIN_CLIENTS_BUILT: std::sync::Mutex<Vec<String>> = std::sync::Mutex::new(Vec::new());

/// Builds the Admin adapter for a stored connection, sharing that
/// connection's Rust-enforced four-request budget.
pub(crate) fn admin_for_row(
    row: &ConnectionRow,
    token: Option<String>,
) -> Result<PulsarAdminRest, BrokerError> {
    #[cfg(test)]
    ADMIN_CLIENTS_BUILT.lock().unwrap().push(row.admin_url.clone());
    Ok(PulsarAdminRest::new_with_ca(
        row.admin_url.clone(),
        row.timeout_ms as u64,
        row.tls_verify,
        token,
        row.tls_ca_path.as_deref(),
    )?
    .with_pool(crate::broker::admin_pool::connection_admin_pool(&row.id)))
}

/// The command preamble shared by every connection-scoped read: the stored
/// row, its secret resolved in-process, and the pooled Admin adapter. The
/// row is returned too for commands that read stored connection metadata.
pub(crate) fn admin_for_connection(
    connection_id: &str,
) -> Result<(ConnectionRow, PulsarAdminRest), String> {
    let row = load_row(connection_id)?;
    let admin = admin_for_loaded_row(&row)?;
    Ok((row, admin))
}

/// `admin_for_connection` for a row the caller already loaded: resolves the
/// secret in-process and builds the pooled adapter (building sends nothing).
pub(crate) fn admin_for_loaded_row(row: &ConnectionRow) -> Result<PulsarAdminRest, String> {
    let token = resolve_secret(row.secret_handle_id.as_deref())?;
    admin_for_row(row, token).map_err(|e| e.message)
}

/// The runtime settings captured by the last capability probe (spec §6.1:
/// read with the probe and on reconnect, not per refresh). `None` when the
/// connection was never probed after Phase 1 or the stored JSON is unreadable.
pub(crate) fn stored_runtime_settings(
    row: &ConnectionRow,
) -> Option<
    crate::broker::observe::ObserveValue<crate::broker::runtime_settings::BrokerRuntimeSettings>,
> {
    row.capabilities_json
        .as_deref()
        .and_then(|json| {
            serde_json::from_str::<crate::broker::capability::CapabilitySnapshot>(json).ok()
        })
        .and_then(|snapshot| snapshot.broker_settings)
}

#[cfg(test)]
mod admin_pool_routing_tests {
    /// Review M4: no command builds an unpooled adapter. Every constructor
    /// outside `admin_for_row` would bypass the four-request bound.
    #[test]
    fn every_command_builds_its_admin_adapter_through_the_pool() {
        for (file, source) in [
            ("topic.rs", include_str!("topic.rs")),
            ("topic_detail.rs", include_str!("topic_detail.rs")),
            ("topology.rs", include_str!("topology.rs")),
            ("send.rs", include_str!("send.rs")),
            ("summaries.rs", include_str!("summaries.rs")),
            ("workspace.rs", include_str!("workspace.rs")),
            ("create_topic.rs", include_str!("create_topic.rs")),
        ] {
            let production = source.split("#[cfg(test)]").next().unwrap();
            assert!(
                !production.contains("PulsarAdminRest::new_with_ca("),
                "{file} builds an unpooled adapter"
            );
        }
    }
}
