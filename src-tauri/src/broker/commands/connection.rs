//! Connection CRUD and health-probe commands — `broker_list_connections`,
//! `broker_upsert_connection`, `broker_delete_connection`,
//! `broker_test_connection` — and their DTO/helper support. Split out of the
//! former single-file `commands.rs` (Phase A Task 4, pure move: no behaviour
//! changed, only file location).

use crate::broker::capability::{self, CapabilitySnapshot};
use crate::broker::envelope::{BrokerError, BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::store::{self, ConnectionRow};
use serde::{Deserialize, Serialize};

use super::{load_row, now_ms, resolve_secret, KEYCHAIN_SERVICE};

/// What the frontend sees. Deliberately has no secret/token/credential field
/// of any kind — only opaque keychain references. Mirrors
/// `BrokerConnection` in `packages/broker-contracts/src/connection.ts`.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionDto {
    pub id: String,
    pub kind: String,
    #[serde(default = "default_environment_kind")]
    pub environment_kind: String,
    #[serde(default)]
    pub environment_fingerprint: String,
    #[serde(default = "default_config_version")]
    pub config_version: i64,
    pub name: String,
    pub color: String,
    pub admin_url: String,
    pub broker_url: String,
    pub auth_type: String,
    pub secret_handle_id: Option<String>,
    #[serde(default)]
    pub produce_secret_handle_id: Option<String>,
    #[serde(default)]
    pub produce_namespace_allowlist: Vec<String>,
    #[serde(default)]
    pub produce_topic_allowlist: Vec<String>,
    pub default_tenant: String,
    pub default_namespace: String,
    pub read_only: bool,
    pub tls_verify: bool,
    #[serde(default)]
    pub tls_ca_path: Option<String>,
    pub timeout_ms: i64,
    pub last_status: String,
    pub last_checked_at: Option<i64>,
    pub broker_version: Option<String>,
    pub capabilities: Option<CapabilitySnapshot>,
    pub created_at: i64,
    pub updated_at: i64,
    /// Read only when the connection is made: any topic in it may be sent to
    /// unless it holds a read token without a send token
    /// (`connection_extras::any_topic_read_only`). Ignored on every later save,
    /// so no save can widen an existing connection.
    #[serde(default, skip_serializing)]
    pub send_any_topic: bool,
}

fn default_environment_kind() -> String {
    "unknown".to_string()
}

fn default_config_version() -> i64 {
    1
}

pub(crate) fn row_to_dto(
    row: &ConnectionRow,
    policy: Option<&store::ProducePolicyRow>,
) -> ConnectionDto {
    let capabilities = row
        .capabilities_json
        .as_deref()
        .and_then(|json| serde_json::from_str::<CapabilitySnapshot>(json).ok());
    let namespace_allowlist = policy
        .and_then(|policy| serde_json::from_str(&policy.namespace_allowlist_json).ok())
        .unwrap_or_default();
    let topic_allowlist = policy
        .and_then(|policy| serde_json::from_str(&policy.topic_allowlist_json).ok())
        .unwrap_or_default();
    ConnectionDto {
        id: row.id.clone(),
        kind: row.kind.clone(),
        environment_kind: row.environment_kind.clone(),
        environment_fingerprint: crate::broker::cache::environment_fingerprint(row),
        config_version: row.config_version,
        name: row.name.clone(),
        color: row.color.clone(),
        admin_url: row.admin_url.clone(),
        broker_url: row.broker_url.clone(),
        auth_type: row.auth_type.clone(),
        secret_handle_id: row.secret_handle_id.clone(),
        produce_secret_handle_id: policy.and_then(|policy| policy.produce_secret_handle_id.clone()),
        produce_namespace_allowlist: namespace_allowlist,
        produce_topic_allowlist: topic_allowlist,
        default_tenant: row.default_tenant.clone(),
        default_namespace: row.default_namespace.clone(),
        read_only: row.read_only,
        tls_verify: row.tls_verify,
        tls_ca_path: row.tls_ca_path.clone(),
        timeout_ms: row.timeout_ms,
        last_status: row.last_status.clone(),
        last_checked_at: row.last_checked_at,
        broker_version: row.broker_version.clone(),
        capabilities,
        created_at: row.created_at,
        updated_at: row.updated_at,
        send_any_topic: false,
    }
}

/// Maps a probe failure to the connection's persisted status column so the
/// connection list can show *why* a connection is unhealthy without
/// re-running discovery.
fn status_for_error(code: BrokerErrorCode) -> &'static str {
    match code {
        BrokerErrorCode::AuthenticationFailed => "unauthorized",
        BrokerErrorCode::Forbidden => "forbidden",
        BrokerErrorCode::TlsError => "tls_error",
        _ => "unreachable",
    }
}

fn status_for_probe_reason(reason: Option<&str>) -> &'static str {
    let reason = reason.unwrap_or_default().to_ascii_lowercase();
    if reason.contains("tls") || reason.contains("certificate") || reason.contains("hostname") {
        "tls_error"
    } else if reason == "authorization" || reason.contains("forbidden") {
        "forbidden"
    } else if reason == "auth" || reason.contains("authentication") || reason.contains("jwt") {
        "unauthorized"
    } else {
        "unreachable"
    }
}

/// The connection row's summary must not say "ok" when either required
/// endpoint failed. The full endpoint evidence is still persisted in
/// `capabilities`; this compact status only drives the connection-list badge,
/// so it must reflect both independent transports instead of letting one
/// successful path hide the other.
fn status_for_snapshot(snapshot: &CapabilitySnapshot) -> &'static str {
    for name in ["broker_version", "list_clusters"] {
        if let Some(endpoint) = snapshot.endpoints.get(name) {
            if !endpoint.ok {
                return status_for_probe_reason(endpoint.reason.as_deref());
            }
        }
    }

    let Some(binary) = snapshot.endpoints.get("binary_protocol") else {
        // Legacy snapshots predate the Phase A binary endpoint. Keep their
        // Admin result visible, while the UI renders binary as not measured.
        return "ok";
    };
    if binary.ok {
        "ok"
    } else {
        status_for_probe_reason(binary.reason.as_deref())
    }
}

/// Probe-owned runtime fields are facts about the environment identity, not
/// editable connection metadata. Keep them only when an update preserves the
/// same target/security context and environment classification.
fn clear_probe_runtime_if_environment_changed(
    existing: &ConnectionRow,
    next: &mut ConnectionRow,
    credential_replaced: bool,
) {
    let same_environment = !credential_replaced
        && existing.environment_kind == next.environment_kind
        && crate::broker::cache::environment_fingerprint(existing)
            == crate::broker::cache::environment_fingerprint(next);
    if same_environment {
        return;
    }

    next.last_status = "unknown".to_string();
    next.last_checked_at = None;
    next.broker_version = None;
    next.capabilities_json = None;
}

fn persist_probe_result(row: &ConnectionRow, snapshot: &CapabilitySnapshot) -> Result<(), String> {
    let conn = crate::db::open_product_db_shared()?;
    let capabilities_json = serde_json::to_string(snapshot).map_err(|e| e.to_string())?;
    // The SQL revision predicate makes the stale-probe guard atomic. A
    // concurrent edit or deletion changes zero rows; the frontend's stable
    // UUID contract also prevents ordinary replacement from reusing an id.
    // In all guarded cases the observation is discarded without a fallback
    // upsert that could touch a newer config.
    let updated = store::update_probe_runtime_if_current(
        &conn,
        &row.id,
        row.config_version,
        store::ProbeRuntime {
            last_status: status_for_snapshot(snapshot),
            last_checked_at: snapshot.probed_at,
            broker_version: snapshot.broker_version.as_deref(),
            capabilities_json: Some(&capabilities_json),
            updated_at: snapshot.probed_at,
        },
    )
    .map_err(|e| e.message)?;
    if !updated {
        // Zero rows means the connection was deleted or its config revision
        // changed while the probe was in flight. Explicitly discard the
        // observation; never retry through a full-row upsert.
        return Ok(());
    }
    Ok(())
}

fn persist_probe_failure(row: &ConnectionRow, err: &BrokerError) -> Result<(), String> {
    let conn = crate::db::open_product_db_shared()?;
    let now = now_ms();
    // Deliberately do not clear broker_version/capabilities_json: the last
    // known-good measurement stays visible after one failed probe.
    let updated = store::update_probe_failure_if_current(
        &conn,
        &row.id,
        row.config_version,
        status_for_error(err.code),
        now,
        now,
    )
    .map_err(|e| e.message)?;
    if !updated {
        // A newer configuration owns the row now; the failed observation is
        // stale and must not alter its runtime state.
        return Ok(());
    }
    Ok(())
}

#[tauri::command]
pub async fn broker_list_connections() -> Result<Vec<ConnectionDto>, String> {
    let conn = crate::db::open_product_db_shared()?;
    let rows = store::list_connections(&conn).map_err(|e| e.message)?;
    rows.iter()
        .map(|row| {
            let policy = store::get_produce_policy(&conn, &row.id).map_err(|e| e.message)?;
            Ok(row_to_dto(row, policy.as_ref()))
        })
        .collect()
}

/// Writes any supplied `secret` to the keychain and stores only the
/// resulting handle. `draft.id` is required (like every other upsert
/// command in this codebase, e.g. `db_upsert_saved_request`) — the frontend
/// generates ids, the backend never invents one silently.
///
/// A `None`/empty `secret` on an update keeps whatever handle the row
/// already had; editing a connection's name must not silently drop its
/// saved credential.
#[tauri::command]
pub async fn broker_upsert_connection(
    draft: ConnectionDto,
    secret: Option<String>,
    produce_secret: Option<String>,
) -> Result<ConnectionDto, String> {
    let mut conn = crate::db::open_product_db_shared()?;
    let new_token = secret.as_deref().is_some_and(|s| !s.is_empty()) || produce_secret.as_deref().is_some_and(|s| !s.is_empty());
    let saved = save_connection_with_adapter(
        &mut conn,
        draft,
        secret,
        produce_secret,
        crate::rest::keychain::active_adapter(),
    )?;
    if new_token {
        crate::settings_transfer::credentials_changed();
    }
    Ok(saved)
}

/// Platform credentials cannot roll back with SQLite. Stage replacements under
/// unique handles and publish references only on DB commit; a failure never
/// changes the bytes behind an existing saved identity. Cleanup is best effort.
struct StagedCredentials<'a> {
    adapter: &'a dyn crate::rest::keychain::KeychainAdapter,
    new_handles: Vec<String>,
    old_handles: Vec<String>,
    committed: bool,
}
impl<'a> StagedCredentials<'a> {
    fn new(adapter: &'a dyn crate::rest::keychain::KeychainAdapter) -> Self {
        Self {
            adapter,
            new_handles: Vec::new(),
            old_handles: Vec::new(),
            committed: false,
        }
    }
    /// Writes a replacement under a new handle. Called before the SQLite
    /// transaction opens: the platform store may touch the database itself.
    fn stage(
        &mut self,
        prefix: &str,
        connection_id: &str,
        plaintext: Option<String>,
    ) -> Result<Option<String>, String> {
        let Some(plaintext) = plaintext.filter(|s| !s.is_empty()) else {
            return Ok(None);
        };
        let handle = format!("{prefix}:{connection_id}:{}", uuid::Uuid::new_v4().simple());
        // Register before save: even an adapter that partially writes then fails
        // must have its unreferenced handle removed by the rollback guard.
        self.new_handles.push(handle.clone());
        self.adapter
            .save(KEYCHAIN_SERVICE, &handle, &plaintext)
            .map_err(|_| "credential-store write failed".to_string())?;
        Ok(Some(handle))
    }
    /// The handle the row keeps: the staged one (the previous is then deleted
    /// after commit), or the previous one when nothing was staged.
    fn replace(&mut self, staged: Option<String>, previous: Option<&str>) -> Option<String> {
        match staged {
            Some(handle) => {
                self.old_handles.extend(previous.map(str::to_string));
                Some(handle)
            }
            None => previous.map(str::to_string),
        }
    }
    fn committed(mut self) {
        self.committed = true;
        for handle in &self.old_handles {
            let _ = self.adapter.delete(KEYCHAIN_SERVICE, handle);
        }
    }
}
impl Drop for StagedCredentials<'_> {
    fn drop(&mut self) {
        if !self.committed {
            for handle in &self.new_handles {
                let _ = self.adapter.delete(KEYCHAIN_SERVICE, handle);
            }
        }
    }
}

/// A connection that carries a token (JWT) only ever sends it over TLS: the
/// broker address is `pulsar+ssl://`, and the admin address is HTTPS (plain
/// http only to a literal loopback IP). Checked here, where every save and
/// every token set goes through, because Rust is the trust boundary.
pub(crate) fn token_transport(draft: &ConnectionDto) -> Result<(), String> {
    if draft.auth_type != "jwt" {
        return Ok(());
    }
    let tls = draft
        .broker_url
        .get(..13)
        .is_some_and(|scheme| scheme.eq_ignore_ascii_case("pulsar+ssl://"));
    if !tls {
        return Err("a token is only sent over an encrypted broker address (pulsar+ssl://)".to_string());
    }
    if !draft.admin_url.trim().is_empty() {
        crate::broker::capability::validate_admin_auth_transport(&draft.admin_url, "jwt").map_err(|e| e.message)?;
    }
    Ok(())
}

pub(super) fn save_connection_with_adapter(
    conn: &mut rusqlite::Connection,
    draft: ConnectionDto,
    secret: Option<String>,
    produce_secret: Option<String>,
    adapter: &dyn crate::rest::keychain::KeychainAdapter,
) -> Result<ConnectionDto, String> {
    if draft.id.trim().is_empty() {
        return Err("connection id is required".to_string());
    }
    token_transport(&draft)?;
    // An archived connection is final: its settings are not saved again.
    super::archived_refusal(conn, &draft.id)?;
    let credential_replaced = secret.as_deref().is_some_and(|value| !value.is_empty());
    // Stage under fresh handles before the write transaction: the platform store
    // cleans legacy rows through its own database connection, which would wait on
    // this transaction's lock. Declared before `transaction`, so on failure the
    // transaction rolls back (drops) first and the rollback deletes run unlocked.
    let mut staged = StagedCredentials::new(adapter);
    let staged_secret = staged.stage("conn", &draft.id, secret)?;
    let staged_produce = staged.stage("produce", &draft.id, produce_secret)?;
    // Serialize saved row/policy/handle replacement with final send claims.
    // No await, network or credential-store operation occurs while this SQLite write transaction is held.
    let transaction = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let existing = store::get_connection(&transaction, &draft.id).map_err(|e| e.message)?;
    let existing_policy =
        store::get_produce_policy(&transaction, &draft.id).map_err(|e| e.message)?;
    let secret_handle_id = staged.replace(
        staged_secret,
        existing
            .as_ref()
            .and_then(|row| row.secret_handle_id.as_deref()),
    );
    let produce_secret_handle_id = staged.replace(
        staged_produce,
        existing_policy
            .as_ref()
            .and_then(|policy| policy.produce_secret_handle_id.as_deref()),
    );

    let now = now_ms();
    let config_version = existing
        .as_ref()
        .map(|row| {
            row.config_version
                .checked_add(1)
                .ok_or_else(|| "connection revision exhausted".to_string())
        })
        .transpose()?
        .unwrap_or(1);
    let mut row = ConnectionRow {
        id: draft.id.clone(),
        kind: draft.kind.clone(),
        environment_kind: draft.environment_kind.clone(),
        config_version,
        name: draft.name.clone(),
        color: draft.color.clone(),
        admin_url: draft.admin_url.clone(),
        broker_url: draft.broker_url.clone(),
        auth_type: draft.auth_type.clone(),
        secret_handle_id,
        default_tenant: draft.default_tenant.clone(),
        default_namespace: draft.default_namespace.clone(),
        read_only: draft.read_only,
        tls_verify: draft.tls_verify,
        tls_ca_path: draft.tls_ca_path.clone(),
        timeout_ms: draft.timeout_ms,
        last_status: existing
            .as_ref()
            .map(|r| r.last_status.clone())
            .unwrap_or_else(|| "unknown".to_string()),
        last_checked_at: existing.as_ref().and_then(|r| r.last_checked_at),
        broker_version: existing.as_ref().and_then(|r| r.broker_version.clone()),
        capabilities_json: existing.as_ref().and_then(|r| r.capabilities_json.clone()),
        created_at: existing.as_ref().map(|r| r.created_at).unwrap_or(now),
        updated_at: now,
    };
    if let Some(existing) = existing.as_ref() {
        clear_probe_runtime_if_environment_changed(existing, &mut row, credential_replaced);
    }
    // Chosen when the connection is made, never by a later save.
    let send_any_topic = match existing {
        None => draft.send_any_topic,
        Some(_) => {
            crate::broker::connection_extras::get(&transaction, &draft.id)
                .map_err(|e| e.message)?
                .send_any_topic
        }
    };
    if send_any_topic {
        // The tokens decide, never the draft: read-only exactly while a read token is held without a send
        // token; a Pulsar that needs no token sends with none (`connection_extras::any_topic_read_only`).
        row.read_only = crate::broker::connection_extras::any_topic_read_only(
            &row.auth_type,
            row.secret_handle_id.is_some(),
            produce_secret_handle_id.is_some(),
        );
    }
    store::upsert_connection(&transaction, &row).map_err(|e| e.message)?;
    if existing.is_none() {
        // Written for a new id either way, so a row left from an earlier one cannot carry over.
        crate::broker::connection_extras::update(&transaction, &draft.id, now, |extras| {
            extras.send_any_topic = send_any_topic;
            Ok(())
        })
        .map_err(|e| e.message)?;
    }
    let policy = store::ProducePolicyRow {
        connection_id: draft.id.clone(),
        produce_secret_handle_id,
        namespace_allowlist_json: serde_json::to_string(&draft.produce_namespace_allowlist)
            .map_err(|e| e.to_string())?,
        topic_allowlist_json: serde_json::to_string(&draft.produce_topic_allowlist)
            .map_err(|e| e.to_string())?,
        updated_at: now,
    };
    store::upsert_produce_policy(&transaction, &policy).map_err(|e| e.message)?;
    transaction.commit().map_err(|e| e.to_string())?;
    staged.committed();
    Ok(row_to_dto(&row, Some(&policy)))
}

/// 导入全部设置: a connection saved as the form saves it, its tokens under fresh keychain handles.
pub(crate) fn import_connection(
    conn: &mut rusqlite::Connection,
    draft: ConnectionDto,
    token: Option<String>,
    produce_token: Option<String>,
) -> Result<(), String> {
    save_connection_with_adapter(conn, draft, token, produce_token, crate::rest::keychain::active_adapter()).map(|_| ())
}

/// 导入全部设置 replaces every connection: each goes as `broker_delete_connection` removes it.
pub(crate) fn remove_connection(conn: &rusqlite::Connection, connection_id: &str) -> Result<(), String> {
    if let Ok(Some(row)) = store::get_connection(conn, connection_id) {
        purge_secret(row.secret_handle_id.as_deref());
    }
    if let Ok(Some(policy)) = store::get_produce_policy(conn, connection_id) {
        purge_produce_secret(policy.produce_secret_handle_id.as_deref());
    }
    delete_row_ending_sessions(conn, crate::broker::topic_session::TopicSessionRegistry::global(), connection_id)
}

#[tauri::command]
pub async fn broker_delete_connection(connection_id: String) -> Result<(), String> {
    let conn = crate::db::open_product_db_shared()?;
    // Remove the keychain entry entirely — not an empty-string overwrite —
    // so deleting a connection never leaves a named `conn:{id}` entry
    // behind in the user's keychain forever. Best-effort: a keychain
    // failure here must not block the connection row itself from being
    // removed.
    if let Ok(Some(row)) = store::get_connection(&conn, &connection_id) {
        purge_secret(row.secret_handle_id.as_deref());
    }
    if let Ok(Some(policy)) = store::get_produce_policy(&conn, &connection_id) {
        purge_produce_secret(policy.produce_secret_handle_id.as_deref());
    }
    let deleted = delete_row_ending_sessions(
        &conn,
        crate::broker::topic_session::TopicSessionRegistry::global(),
        &connection_id,
    );
    crate::settings_transfer::credentials_changed();
    deleted
}

/// Deletes the connection's rows and ends its topic sessions whatever the
/// delete returns (fail-closed, Invariant 9): `store::delete_connection` is
/// not one transaction, so a part-way failure can already have removed the
/// row, and an old session must never match a re-created id.
pub(super) fn delete_row_ending_sessions(
    conn: &rusqlite::Connection,
    registry: &crate::broker::topic_session::TopicSessionRegistry,
    connection_id: &str,
) -> Result<(), String> {
    let result = store::delete_connection(conn, connection_id).map_err(|e| e.message);
    registry.end_connection(connection_id);
    result
}

/// Deletes a connection's keychain entry outright. A handle that was never
/// saved (`None`) is a no-op; `KeychainAdapter::delete` itself treats a
/// missing/already-deleted entry as success, not an error (see
/// `rest/keychain.rs`).
fn purge_secret(secret_handle_id: Option<&str>) {
    if let Some(handle) = secret_handle_id {
        let _ = crate::rest::keychain::active_adapter().delete(KEYCHAIN_SERVICE, handle);
    }
}

fn purge_produce_secret(secret_handle_id: Option<&str>) {
    if let Some(handle) = secret_handle_id {
        let _ = crate::rest::keychain::active_adapter().delete(KEYCHAIN_SERVICE, handle);
    }
}

#[tauri::command]
pub async fn broker_test_connection(
    connection_id: String,
) -> Result<ResultEnvelope<CapabilitySnapshot>, String> {
    let row = load_row(&connection_id)?;
    let token = resolve_secret(row.secret_handle_id.as_deref())?;

    match capability::discover_with_config_pooled(
        Some(crate::broker::admin_pool::connection_admin_pool(&row.id)),
        &row.admin_url,
        &row.broker_url,
        row.timeout_ms as u64,
        row.tls_verify,
        &row.auth_type,
        token,
        row.tls_ca_path.as_deref(),
        row.read_only,
    )
    .await
    {
        Ok(snapshot) => {
            persist_probe_result(&row, &snapshot)?;
            Ok(ResultEnvelope::ok(snapshot, BrokerSource::AdminRest))
        }
        Err(err) => {
            persist_probe_failure(&row, &err)?;
            Ok(ResultEnvelope::failed(err, BrokerSource::AdminRest))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn status_for_error_maps_the_four_operator_relevant_codes() {
        assert_eq!(
            status_for_error(BrokerErrorCode::AuthenticationFailed),
            "unauthorized"
        );
        assert_eq!(status_for_error(BrokerErrorCode::Forbidden), "forbidden");
        assert_eq!(status_for_error(BrokerErrorCode::TlsError), "tls_error");
        assert_eq!(status_for_error(BrokerErrorCode::Timeout), "unreachable");
        assert_eq!(
            status_for_error(BrokerErrorCode::SourceUnavailable),
            "unreachable"
        );
    }

    #[derive(Default)]
    struct CredentialFixture {
        inner: crate::rest::keychain::MockKeychain,
        saved: std::sync::Mutex<Vec<String>>,
    }
    impl crate::rest::keychain::KeychainAdapter for CredentialFixture {
        fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
            self.saved.lock().unwrap().push(account.into());
            self.inner.save(service, account, plaintext)
        }
        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            self.inner.get(service, account)
        }
        fn delete(&self, service: &str, account: &str) -> Result<(), String> {
            self.inner.delete(service, account)
        }
    }

    fn credential_fixture_row() -> ConnectionRow {
        ConnectionRow {
            id: "connection-1".into(),
            kind: "pulsar".into(),
            environment_kind: "qat".into(),
            config_version: 4,
            name: "QAT".into(),
            color: "blue".into(),
            admin_url: "https://qat.example.test".into(),
            broker_url: "pulsar+ssl://qat.example.test:6651".into(),
            auth_type: "jwt".into(),
            secret_handle_id: Some("conn:connection-1".into()),
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: true,
            tls_verify: true,
            tls_ca_path: Some("/tmp/qat-ca.pem".into()),
            timeout_ms: 10_000,
            last_status: "ok".into(),
            last_checked_at: Some(100),
            broker_version: Some("4.2.4".into()),
            capabilities_json: Some("{\"probedAt\":100}".into()),
            created_at: 1,
            updated_at: 100,
        }
    }
    #[test]
    fn credential_db_failure_keeps_original_reference_and_bytes() {
        use crate::rest::keychain::KeychainAdapter;
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let adapter = CredentialFixture::default();
        let row = credential_fixture_row();
        let original = row.secret_handle_id.as_deref().unwrap();
        adapter
            .save(KEYCHAIN_SERVICE, original, "fixture-old-observe")
            .unwrap();
        adapter
            .save(
                KEYCHAIN_SERVICE,
                "produce:connection-1",
                "fixture-old-produce",
            )
            .unwrap();
        store::upsert_connection(&conn, &row).unwrap();
        let policy = store::ProducePolicyRow {
            connection_id: row.id.clone(),
            produce_secret_handle_id: Some("produce:connection-1".into()),
            namespace_allowlist_json: "[]".into(),
            topic_allowlist_json: "[]".into(),
            updated_at: 1,
        };
        store::upsert_produce_policy(&conn, &policy).unwrap();
        conn.execute_batch("CREATE TRIGGER fail_policy BEFORE UPDATE ON broker_produce_policies BEGIN SELECT RAISE(ABORT, 'fixture forced policy failure'); END;").unwrap();
        let result = save_connection_with_adapter(
            &mut conn,
            row_to_dto(&row, Some(&policy)),
            Some("fixture-new-observe".into()),
            Some("fixture-new-produce".into()),
            &adapter,
        );
        assert!(result.is_err());
        let current = store::get_connection(&conn, &row.id).unwrap().unwrap();
        assert_eq!(current.config_version, row.config_version);
        assert_eq!(current.secret_handle_id, row.secret_handle_id);
        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, original).unwrap().as_deref(),
            Some("fixture-old-observe")
        );
        assert_eq!(
            adapter
                .get(KEYCHAIN_SERVICE, "produce:connection-1")
                .unwrap()
                .as_deref(),
            Some("fixture-old-produce")
        );
        for handle in adapter.saved.lock().unwrap().iter().skip(2) {
            assert_eq!(
                adapter.get(KEYCHAIN_SERVICE, handle).unwrap(),
                None,
                "failed save must clean the staged handle"
            );
        }
    }
    #[test]
    fn credential_commit_failure_preserves_old_bytes_and_cleans_staged_handles() {
        use crate::rest::keychain::KeychainAdapter;
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let adapter = CredentialFixture::default();
        let row = credential_fixture_row();
        let original = row.secret_handle_id.as_deref().unwrap();
        adapter
            .save(KEYCHAIN_SERVICE, original, "fixture-old-observe")
            .unwrap();
        store::upsert_connection(&conn, &row).unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON; CREATE TABLE fixture_parent(id TEXT PRIMARY KEY); CREATE TABLE fixture_deferred(id TEXT REFERENCES fixture_parent(id) DEFERRABLE INITIALLY DEFERRED); CREATE TRIGGER fail_commit AFTER UPDATE ON broker_connections BEGIN INSERT INTO fixture_deferred VALUES('missing'); END;").unwrap();
        let result = save_connection_with_adapter(
            &mut conn,
            row_to_dto(&row, None),
            Some("fixture-new-observe".into()),
            Some("fixture-new-produce".into()),
            &adapter,
        );
        assert!(result.is_err());
        assert_eq!(
            store::get_connection(&conn, &row.id)
                .unwrap()
                .unwrap()
                .config_version,
            row.config_version
        );
        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, original).unwrap().as_deref(),
            Some("fixture-old-observe")
        );
        for handle in adapter.saved.lock().unwrap().iter().skip(1) {
            assert_eq!(adapter.get(KEYCHAIN_SERVICE, handle).unwrap(), None);
        }
        assert!(store::get_produce_policy(&conn, &row.id).unwrap().is_none());
    }

    /// Like the platform store: every save and delete also writes `app_kv`
    /// through its own connection to the same database file.
    struct DatabaseTouchingStore {
        path: std::path::PathBuf,
        inner: crate::rest::keychain::MockKeychain,
    }
    impl DatabaseTouchingStore {
        fn touch(&self, sql: &str, account: &str) -> Result<(), String> {
            let other = rusqlite::Connection::open(&self.path).map_err(|e| e.to_string())?;
            other
                .busy_timeout(std::time::Duration::from_millis(500))
                .map_err(|e| e.to_string())?;
            other
                .execute(sql, rusqlite::params![account])
                .map(|_| ())
                .map_err(|e| e.to_string())
        }
    }
    impl crate::rest::keychain::KeychainAdapter for DatabaseTouchingStore {
        fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
            self.touch("INSERT INTO app_kv(key,value,updated_at) VALUES (?1,'staged',1)", account)?;
            self.inner.save(service, account, plaintext)
        }
        fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
            self.inner.get(service, account)
        }
        fn delete(&self, service: &str, account: &str) -> Result<(), String> {
            self.touch("DELETE FROM app_kv WHERE key = ?1", account)?;
            self.inner.delete(service, account)
        }
    }

    #[test]
    fn a_credential_store_that_writes_the_database_can_save_and_roll_back() {
        use crate::rest::keychain::KeychainAdapter;
        let path = std::env::temp_dir().join(format!(
            "penguin-credential-db-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let mut conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL;").unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let adapter = DatabaseTouchingStore {
            path: path.clone(),
            inner: Default::default(),
        };
        let row = credential_fixture_row();
        store::upsert_connection(&conn, &row).unwrap();
        let saved = save_connection_with_adapter(
            &mut conn,
            row_to_dto(&row, None),
            Some("fixture-read".into()),
            Some("fixture-send".into()),
            &adapter,
        )
        .expect("a store that writes app_kv must not wait on the save's own transaction");
        let produce = saved.produce_secret_handle_id.clone().unwrap();
        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, &produce).unwrap().as_deref(),
            Some("fixture-send")
        );
        let staged_rows = |conn: &rusqlite::Connection| -> i64 {
            conn.query_row("SELECT COUNT(*) FROM app_kv WHERE value='staged'", [], |r| r.get(0))
                .unwrap()
        };
        assert_eq!(staged_rows(&conn), 2);

        // A failure inside the transaction: the rollback deletes must also get through.
        conn.execute_batch("CREATE TRIGGER fail_policy BEFORE UPDATE ON broker_produce_policies BEGIN SELECT RAISE(ABORT, 'fixture forced policy failure'); END;").unwrap();
        let result = save_connection_with_adapter(
            &mut conn,
            saved.clone(),
            None,
            Some("fixture-send-2".into()),
            &adapter,
        );
        assert!(result.unwrap_err().contains("fixture forced policy failure"));
        assert_eq!(staged_rows(&conn), 2, "the failed save's staged handle is removed");
        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, &produce).unwrap().as_deref(),
            Some("fixture-send")
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn display_and_policy_saves_advance_revision_without_replacing_handles() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let adapter = CredentialFixture::default();
        let row = credential_fixture_row();
        store::upsert_connection(&conn, &row).unwrap();
        let mut draft = row_to_dto(&row, None);
        draft.produce_namespace_allowlist = vec!["public/approved".into()];
        let saved = save_connection_with_adapter(&mut conn, draft, None, None, &adapter).unwrap();
        assert_eq!(saved.config_version, 5);
        assert_eq!(saved.secret_handle_id, row.secret_handle_id);
        let mut renamed = saved;
        renamed.name = "display save".into();
        let saved = save_connection_with_adapter(
            &mut conn,
            renamed,
            Some(String::new()),
            Some(String::new()),
            &adapter,
        )
        .unwrap();
        assert_eq!(saved.config_version, 6);
        assert_eq!(saved.secret_handle_id, row.secret_handle_id);
        assert!(adapter.saved.lock().unwrap().is_empty());
    }

    #[test]
    fn credential_commit_switches_unique_handles_and_monotonic_revision() {
        use crate::rest::keychain::KeychainAdapter;
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let adapter = CredentialFixture::default();
        let row = credential_fixture_row();
        let original = row.secret_handle_id.as_deref().unwrap();
        adapter
            .save(KEYCHAIN_SERVICE, original, "fixture-old-observe")
            .unwrap();
        store::upsert_connection(&conn, &row).unwrap();
        let result = save_connection_with_adapter(
            &mut conn,
            row_to_dto(&row, None),
            Some("fixture-new-observe".into()),
            Some("fixture-new-produce".into()),
            &adapter,
        )
        .unwrap();
        assert_eq!(result.config_version, 5);
        let handle = result.secret_handle_id.as_deref().unwrap();
        assert_ne!(handle, original);
        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, handle).unwrap().as_deref(),
            Some("fixture-new-observe")
        );
        assert_eq!(adapter.get(KEYCHAIN_SERVICE, original).unwrap(), None);
        let current = store::get_connection(&conn, &row.id).unwrap().unwrap();
        assert_eq!(current.secret_handle_id, result.secret_handle_id);
        let policy = store::get_produce_policy(&conn, &row.id).unwrap().unwrap();
        assert_eq!(
            policy.produce_secret_handle_id,
            result.produce_secret_handle_id
        );
    }

    #[test]
    fn environment_edit_discards_old_probe_runtime_but_display_edit_keeps_it() {
        let existing = ConnectionRow {
            id: "connection-1".into(),
            kind: "pulsar".into(),
            environment_kind: "qat".into(),
            config_version: 4,
            name: "QAT".into(),
            color: "blue".into(),
            admin_url: "https://qat.example.test".into(),
            broker_url: "pulsar+ssl://qat.example.test:6651".into(),
            auth_type: "jwt".into(),
            secret_handle_id: Some("conn:connection-1".into()),
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: true,
            tls_verify: true,
            tls_ca_path: Some("/tmp/qat-ca.pem".into()),
            timeout_ms: 10_000,
            last_status: "ok".into(),
            last_checked_at: Some(100),
            broker_version: Some("4.2.4".into()),
            capabilities_json: Some("{\"probedAt\":100}".into()),
            created_at: 1,
            updated_at: 100,
        };

        let mut renamed = existing.clone();
        renamed.name = "QAT renamed".into();
        clear_probe_runtime_if_environment_changed(&existing, &mut renamed, false);
        assert_eq!(renamed.last_status, "ok");
        assert_eq!(renamed.last_checked_at, Some(100));
        assert_eq!(renamed.broker_version.as_deref(), Some("4.2.4"));
        assert!(renamed.capabilities_json.is_some());

        let mut moved = existing.clone();
        moved.admin_url = "https://prod.example.test".into();
        moved.broker_url = "pulsar+ssl://prod.example.test:6651".into();
        clear_probe_runtime_if_environment_changed(&existing, &mut moved, false);
        assert_eq!(moved.last_status, "unknown");
        assert_eq!(moved.last_checked_at, None);
        assert_eq!(moved.broker_version, None);
        assert_eq!(moved.capabilities_json, None);

        let mut reclassified = existing.clone();
        reclassified.environment_kind = "prod".into();
        clear_probe_runtime_if_environment_changed(&existing, &mut reclassified, false);
        assert_eq!(reclassified.last_status, "unknown");
        assert_eq!(reclassified.last_checked_at, None);
        assert_eq!(reclassified.broker_version, None);
        assert_eq!(reclassified.capabilities_json, None);

        let mut rotated_secret = existing.clone();
        clear_probe_runtime_if_environment_changed(&existing, &mut rotated_secret, true);
        assert_eq!(rotated_secret.last_status, "unknown");
        assert_eq!(rotated_secret.last_checked_at, None);
        assert_eq!(rotated_secret.broker_version, None);
        assert_eq!(rotated_secret.capabilities_json, None);
    }

    #[test]
    fn binary_failure_does_not_persist_an_overall_ok_status() {
        let snapshot = CapabilitySnapshot {
            probed_at: 1,
            broker_version: Some("4.2.4".into()),
            clusters: vec!["standalone".into()],
            endpoints: [(
                "binary_protocol".into(),
                crate::broker::capability::EndpointProbe {
                    path: "pulsar+ssl://broker:6651".into(),
                    method: "CONNECT".into(),
                    status: None,
                    ok: false,
                    latency_ms: Some(3),
                    reason: Some("TLS certificate or hostname verification failed".into()),
                },
            )]
            .into_iter()
            .collect(),
            discovery_status: crate::broker::capability::DiscoveryStatus::Unknown,
            can_peek: true,
            peek_requires_subscription: true,
            peek_on_partitioned_allowed: false,
            batch_frame_seen: false,
            binary_protocol_reachable: false,
            web_socket_enabled: false,
            can_produce: false,
            can_produce_probed: false,
            can_write: false,
            can_write_probed: false,
            has_metrics: true,
            warnings: vec![],
            broker_settings: None,
            source: BrokerSource::AdminRest,
        };
        assert_eq!(status_for_snapshot(&snapshot), "tls_error");

        let mut auth_snapshot = snapshot.clone();
        auth_snapshot
            .endpoints
            .get_mut("binary_protocol")
            .expect("the binary endpoint should exist")
            .reason = Some("Auth".into());
        assert_eq!(status_for_snapshot(&auth_snapshot), "unauthorized");

        let mut authorization_snapshot = snapshot.clone();
        authorization_snapshot
            .endpoints
            .get_mut("binary_protocol")
            .expect("the binary endpoint should exist")
            .reason = Some("Authorization".into());
        assert_eq!(status_for_snapshot(&authorization_snapshot), "forbidden");
    }

    #[test]
    fn admin_failure_does_not_persist_an_overall_ok_status_when_binary_is_reachable() {
        let snapshot = CapabilitySnapshot {
            probed_at: 1,
            broker_version: None,
            clusters: vec![],
            endpoints: [
                (
                    "broker_version".into(),
                    crate::broker::capability::EndpointProbe {
                        path: "/admin/v2/brokers/version".into(),
                        method: "GET".into(),
                        status: None,
                        ok: false,
                        latency_ms: Some(2),
                        reason: Some("SourceUnavailable".into()),
                    },
                ),
                (
                    "binary_protocol".into(),
                    crate::broker::capability::EndpointProbe {
                        path: "pulsar://broker:6650".into(),
                        method: "CONNECT".into(),
                        status: None,
                        ok: true,
                        latency_ms: Some(3),
                        reason: None,
                    },
                ),
            ]
            .into_iter()
            .collect(),
            discovery_status: crate::broker::capability::DiscoveryStatus::BinaryOnly,
            can_peek: true,
            peek_requires_subscription: true,
            peek_on_partitioned_allowed: false,
            batch_frame_seen: false,
            binary_protocol_reachable: true,
            web_socket_enabled: false,
            can_produce: false,
            can_produce_probed: false,
            can_write: false,
            can_write_probed: false,
            has_metrics: false,
            warnings: vec![],
            broker_settings: None,
            source: BrokerSource::AdminRest,
        };

        assert_eq!(status_for_snapshot(&snapshot), "unreachable");
    }

    /// Proves `broker_delete_connection`'s keychain cleanup removes the
    /// entry entirely rather than merely emptying it — reading it back must
    /// report absence (`None`), not `Some("")`. Exercises `purge_secret`
    /// directly (the same call `broker_delete_connection` makes) against an
    /// injected `MockKeychain`, since the full command also touches the
    /// real product SQLite connections table with no test seam to redirect
    /// it — the row-deletion half of `broker_delete_connection` is already
    /// covered in-memory by `broker_store.rs`'s `deleting_a_connection_reports_gone`.
    ///
    /// NOTE: `active_adapter()`'s backing `OnceLock` is process-wide and can
    /// only be set once; this test is written assuming it is the sole
    /// caller of `set_adapter_for_tests` in this binary (true today — grep
    /// confirms no other test calls it). If a future test starts calling
    /// `active_adapter()`/`set_adapter_for_tests` first, this test would
    /// silently start running the SystemKeychain adapter against the real
    /// product credential store instead of the mock.
    #[test]
    fn deleting_a_connection_removes_the_keychain_entry_not_just_empties_it() {
        crate::rest::keychain::set_adapter_for_tests(Box::new(
            crate::rest::keychain::MockKeychain::default(),
        ));
        let adapter = crate::rest::keychain::active_adapter();

        let handle = "conn:test-purge-secret";
        adapter.save(KEYCHAIN_SERVICE, handle, "s3cr3t").unwrap();
        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, handle).unwrap(),
            Some("s3cr3t".to_string())
        );

        purge_secret(Some(handle));

        assert_eq!(
            adapter.get(KEYCHAIN_SERVICE, handle).unwrap(),
            None,
            "the entry must be gone (None), not present-but-empty (Some(\"\"))"
        );
    }

    #[test]
    fn purging_a_connection_that_never_had_a_secret_is_a_no_op() {
        // No handle at all — must not panic or error.
        purge_secret(None);
    }
}
