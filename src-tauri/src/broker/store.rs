//! SQLite persistence for broker connections and topology snapshots.
//! Snapshots exist because Admin REST ignores pagination (spec V-A5): we fetch
//! the full list once, cache it, and page over the cache in Rust.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use rusqlite::{params, Connection, Row};

#[derive(Debug, Clone)]
pub struct ConnectionRow {
    pub id: String,
    pub kind: String,
    pub environment_kind: String,
    pub config_version: i64,
    pub name: String,
    pub color: String,
    pub admin_url: String,
    pub broker_url: String,
    pub auth_type: String,
    pub secret_handle_id: Option<String>,
    pub default_tenant: String,
    pub default_namespace: String,
    pub read_only: bool,
    pub tls_verify: bool,
    pub tls_ca_path: Option<String>,
    pub timeout_ms: i64,
    pub last_status: String,
    pub last_checked_at: Option<i64>,
    pub broker_version: Option<String>,
    pub capabilities_json: Option<String>,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ProducePolicyRow {
    pub connection_id: String,
    pub produce_secret_handle_id: Option<String>,
    pub namespace_allowlist_json: String,
    pub topic_allowlist_json: String,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SendRecordRow {
    pub request_id: String,
    pub status: String,
    pub connection_id: String,
    pub config_version: i64,
    pub environment_fingerprint: String,
    pub tenant: String,
    pub namespace: String,
    pub topic: String,
    pub persistent: bool,
    pub payload_encoding: String,
    pub payload_length: i64,
    pub payload_sha256: String,
    pub request_fingerprint: String,
    pub key_present: bool,
    pub key_length: i64,
    pub property_count: i64,
    pub event_time_ms: Option<i64>,
    pub producer_name: Option<String>,
    pub allow_rule: Option<String>,
    pub confirmation_hash: Option<String>,
    pub confirmation_expires_at: Option<i64>,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub message_id: Option<String>,
    pub partition_id: Option<i64>,
    pub close_confirmed: Option<bool>,
    pub error_code: Option<String>,
    pub error_message: Option<String>,
    pub error_retryable: Option<bool>,
    pub error_may_have_published: Option<bool>,
}

fn db_err(e: rusqlite::Error) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::SourceUnavailable,
        message: e.to_string(),
        retryable: false,
    }
}

fn from_row(r: &Row<'_>) -> rusqlite::Result<ConnectionRow> {
    Ok(ConnectionRow {
        id: r.get("id")?,
        kind: r.get("kind")?,
        environment_kind: r.get("environment_kind")?,
        config_version: r.get("config_version")?,
        name: r.get("name")?,
        color: r.get("color")?,
        admin_url: r.get("admin_url")?,
        broker_url: r.get("broker_url")?,
        auth_type: r.get("auth_type")?,
        secret_handle_id: r.get("secret_handle_id")?,
        default_tenant: r.get("default_tenant")?,
        default_namespace: r.get("default_namespace")?,
        read_only: r.get::<_, i64>("read_only")? != 0,
        tls_verify: r.get::<_, i64>("tls_verify")? != 0,
        tls_ca_path: r.get("tls_ca_path")?,
        timeout_ms: r.get("timeout_ms")?,
        last_status: r.get("last_status")?,
        last_checked_at: r.get("last_checked_at")?,
        broker_version: r.get("broker_version")?,
        capabilities_json: r.get("capabilities_json")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
    })
}

pub fn upsert_connection(conn: &Connection, row: &ConnectionRow) -> Result<(), BrokerError> {
    conn.execute(
        "INSERT INTO broker_connections (
            id, kind, environment_kind, config_version, name, color, admin_url, broker_url, auth_type, secret_handle_id,
            default_tenant, default_namespace, read_only, tls_verify, tls_ca_path, timeout_ms,
            last_status, last_checked_at, broker_version, capabilities_json,
            created_at, updated_at
         ) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22)
         ON CONFLICT(id) DO UPDATE SET
            kind=excluded.kind, environment_kind=excluded.environment_kind,
            config_version=excluded.config_version,
            name=excluded.name, color=excluded.color, admin_url=excluded.admin_url,
            broker_url=excluded.broker_url, auth_type=excluded.auth_type,
            secret_handle_id=excluded.secret_handle_id,
            default_tenant=excluded.default_tenant, default_namespace=excluded.default_namespace,
            read_only=excluded.read_only, tls_verify=excluded.tls_verify,
            tls_ca_path=excluded.tls_ca_path,
            timeout_ms=excluded.timeout_ms, last_status=excluded.last_status,
            last_checked_at=excluded.last_checked_at, broker_version=excluded.broker_version,
            capabilities_json=excluded.capabilities_json, updated_at=excluded.updated_at",
        params![
            row.id,
            row.kind,
            row.environment_kind,
            row.config_version,
            row.name,
            row.color,
            row.admin_url,
            row.broker_url,
            row.auth_type,
            row.secret_handle_id,
            row.default_tenant,
            row.default_namespace,
            row.read_only as i64,
            row.tls_verify as i64,
            row.tls_ca_path,
            row.timeout_ms,
            row.last_status,
            row.last_checked_at,
            row.broker_version,
            row.capabilities_json,
            row.created_at,
            row.updated_at,
        ],
    )
    .map(|_| ())
    .map_err(db_err)
}

/// Atomically persists only probe-owned runtime fields. The configuration
/// revision is part of the predicate so a user edit that races with a probe
/// wins without a read/modify/write window that could restore stale config.
/// What one probe found, for `update_probe_runtime_if_current`.
pub struct ProbeRuntime<'a> {
    pub last_status: &'a str,
    pub last_checked_at: i64,
    pub broker_version: Option<&'a str>,
    pub capabilities_json: Option<&'a str>,
    pub updated_at: i64,
}

pub fn update_probe_runtime_if_current(
    conn: &Connection,
    connection_id: &str,
    expected_config_version: i64,
    probe: ProbeRuntime<'_>,
) -> Result<bool, BrokerError> {
    let ProbeRuntime { last_status, last_checked_at, broker_version, capabilities_json, updated_at } = probe;
    conn.execute(
        "UPDATE broker_connections SET
            last_status = ?3,
            last_checked_at = ?4,
            broker_version = ?5,
            capabilities_json = ?6,
            updated_at = ?7
         WHERE id = ?1 AND config_version = ?2",
        params![
            connection_id,
            expected_config_version,
            last_status,
            last_checked_at,
            broker_version,
            capabilities_json,
            updated_at,
        ],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

/// Same atomic revision guard for a failed probe. Keep the last successful
/// capability snapshot while updating only the compact failure status.
pub fn update_probe_failure_if_current(
    conn: &Connection,
    connection_id: &str,
    expected_config_version: i64,
    last_status: &str,
    last_checked_at: i64,
    updated_at: i64,
) -> Result<bool, BrokerError> {
    conn.execute(
        "UPDATE broker_connections SET
            last_status = ?3,
            last_checked_at = ?4,
            updated_at = ?5
         WHERE id = ?1 AND config_version = ?2",
        params![
            connection_id,
            expected_config_version,
            last_status,
            last_checked_at,
            updated_at,
        ],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

pub fn list_connections(conn: &Connection) -> Result<Vec<ConnectionRow>, BrokerError> {
    let mut stmt = conn
        .prepare("SELECT * FROM broker_connections ORDER BY updated_at DESC")
        .map_err(db_err)?;
    let rows = stmt.query_map([], from_row).map_err(db_err)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_err)
}

pub fn get_connection(conn: &Connection, id: &str) -> Result<Option<ConnectionRow>, BrokerError> {
    let mut stmt = conn
        .prepare("SELECT * FROM broker_connections WHERE id = ?1")
        .map_err(db_err)?;
    let mut rows = stmt.query_map(params![id], from_row).map_err(db_err)?;
    match rows.next() {
        Some(r) => Ok(Some(r.map_err(db_err)?)),
        None => Ok(None),
    }
}

pub fn delete_connection(conn: &Connection, id: &str) -> Result<(), BrokerError> {
    conn.execute(
        "DELETE FROM broker_topology_snapshots WHERE connection_id = ?1",
        params![id],
    )
    .map_err(db_err)?;
    conn.execute("DELETE FROM broker_connections WHERE id = ?1", params![id])
        .map_err(db_err)?;
    conn.execute(
        "DELETE FROM broker_produce_policies WHERE connection_id = ?1",
        params![id],
    )
    .map_err(db_err)?;
    crate::broker::connection_extras::delete(conn, id)?;
    // A binding left behind would be picked up by a connection saved later under this id, at any address.
    conn.execute("DELETE FROM site_pulsars WHERE connection_id = ?1", params![id])
        .map_err(db_err)?;
    Ok(())
}

pub fn get_produce_policy(
    conn: &Connection,
    connection_id: &str,
) -> Result<Option<ProducePolicyRow>, BrokerError> {
    let mut stmt = conn
        .prepare(
            "SELECT connection_id, produce_secret_handle_id,
                    namespace_allowlist_json, topic_allowlist_json, updated_at
             FROM broker_produce_policies WHERE connection_id = ?1",
        )
        .map_err(db_err)?;
    let mut rows = stmt
        .query_map(params![connection_id], |row| {
            Ok(ProducePolicyRow {
                connection_id: row.get(0)?,
                produce_secret_handle_id: row.get(1)?,
                namespace_allowlist_json: row.get(2)?,
                topic_allowlist_json: row.get(3)?,
                updated_at: row.get(4)?,
            })
        })
        .map_err(db_err)?;
    match rows.next() {
        Some(row) => Ok(Some(row.map_err(db_err)?)),
        None => Ok(None),
    }
}

pub fn upsert_produce_policy(
    conn: &Connection,
    policy: &ProducePolicyRow,
) -> Result<(), BrokerError> {
    conn.execute(
        "INSERT INTO broker_produce_policies (
            connection_id, produce_secret_handle_id, namespace_allowlist_json,
            topic_allowlist_json, updated_at
         ) VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(connection_id) DO UPDATE SET
            produce_secret_handle_id = excluded.produce_secret_handle_id,
            namespace_allowlist_json = excluded.namespace_allowlist_json,
            topic_allowlist_json = excluded.topic_allowlist_json,
            updated_at = excluded.updated_at",
        params![
            policy.connection_id,
            policy.produce_secret_handle_id,
            policy.namespace_allowlist_json,
            policy.topic_allowlist_json,
            policy.updated_at,
        ],
    )
    .map(|_| ())
    .map_err(db_err)
}

fn send_record_from_row(row: &Row<'_>) -> rusqlite::Result<SendRecordRow> {
    Ok(SendRecordRow {
        request_id: row.get("request_id")?,
        status: row.get("status")?,
        connection_id: row.get("connection_id")?,
        config_version: row.get("config_version")?,
        environment_fingerprint: row.get("environment_fingerprint")?,
        tenant: row.get("tenant")?,
        namespace: row.get("namespace")?,
        topic: row.get("topic")?,
        persistent: row.get::<_, i64>("persistent")? != 0,
        payload_encoding: row.get("payload_encoding")?,
        payload_length: row.get("payload_length")?,
        payload_sha256: row.get("payload_sha256")?,
        request_fingerprint: row.get("request_fingerprint")?,
        key_present: row.get::<_, i64>("key_present")? != 0,
        key_length: row.get("key_length")?,
        property_count: row.get("property_count")?,
        event_time_ms: row.get("event_time_ms")?,
        producer_name: row.get("producer_name")?,
        allow_rule: row.get("allow_rule")?,
        confirmation_hash: row.get("confirmation_hash")?,
        confirmation_expires_at: row.get("confirmation_expires_at")?,
        created_at: row.get("created_at")?,
        started_at: row.get("started_at")?,
        ended_at: row.get("ended_at")?,
        message_id: row.get("message_id")?,
        partition_id: row.get("partition_id")?,
        close_confirmed: row
            .get::<_, Option<i64>>("close_confirmed")?
            .map(|value| value != 0),
        error_code: row.get("error_code")?,
        error_message: row.get("error_message")?,
        error_retryable: row
            .get::<_, Option<i64>>("error_retryable")?
            .map(|value| value != 0),
        error_may_have_published: row
            .get::<_, Option<i64>>("error_may_have_published")?
            .map(|value| value != 0),
    })
}

pub fn insert_send_record(conn: &Connection, record: &SendRecordRow) -> Result<(), BrokerError> {
    conn.execute(
        "INSERT INTO broker_send_records (
            request_id, status, connection_id, config_version, environment_fingerprint, tenant, namespace, topic,
            persistent, payload_encoding, payload_length, payload_sha256, request_fingerprint,
            key_present,
            key_length, property_count, event_time_ms, producer_name, allow_rule,
            confirmation_hash, confirmation_expires_at, created_at, started_at, ended_at,
            message_id, partition_id, close_confirmed, error_code, error_message,
            error_retryable, error_may_have_published
         ) VALUES (
            ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,
            ?21,?22,?23,?24,?25,?26,?27,?28,?29,?30,?31
         )",
        params![
            record.request_id,
            record.status,
            record.connection_id,
            record.config_version,
            record.environment_fingerprint,
            record.tenant,
            record.namespace,
            record.topic,
            record.persistent as i64,
            record.payload_encoding,
            record.payload_length,
            record.payload_sha256,
            record.request_fingerprint,
            record.key_present as i64,
            record.key_length,
            record.property_count,
            record.event_time_ms,
            record.producer_name,
            record.allow_rule,
            record.confirmation_hash,
            record.confirmation_expires_at,
            record.created_at,
            record.started_at,
            record.ended_at,
            record.message_id,
            record.partition_id,
            record.close_confirmed.map(|value| value as i64),
            record.error_code,
            record.error_message,
            record.error_retryable.map(|value| value as i64),
            record.error_may_have_published.map(|value| value as i64),
        ],
    )
    .map(|_| ())
    .map_err(db_err)
}

pub fn get_send_record(
    conn: &Connection,
    request_id: &str,
) -> Result<Option<SendRecordRow>, BrokerError> {
    let mut stmt = conn
        .prepare("SELECT * FROM broker_send_records WHERE request_id = ?1")
        .map_err(db_err)?;
    let mut rows = stmt
        .query_map(params![request_id], send_record_from_row)
        .map_err(db_err)?;
    match rows.next() {
        Some(row) => Ok(Some(row.map_err(db_err)?)),
        None => Ok(None),
    }
}

/// Atomically consumes the confirmation token and creates the durable pending
/// intent. A second call, an expired token, or a wrong digest changes zero
/// rows and therefore cannot reach the Producer adapter.
pub fn claim_send_for_execution(
    conn: &Connection,
    request_id: &str,
    confirmation_hash: &str,
    now_ms: i64,
) -> Result<bool, BrokerError> {
    conn.execute(
        "UPDATE broker_send_records
            SET status = 'sending', started_at = ?3,
                confirmation_hash = NULL, confirmation_expires_at = NULL
          WHERE request_id = ?1
            AND status = 'awaitingConfirmation'
            AND confirmation_hash = ?2
            AND confirmation_expires_at > ?3",
        params![request_id, confirmation_hash, now_ms],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

pub fn cancel_send(
    conn: &Connection,
    request_id: &str,
    confirmation_hash: &str,
    now_ms: i64,
) -> Result<bool, BrokerError> {
    conn.execute(
        "UPDATE broker_send_records
            SET status = 'cancelledBeforeSend', ended_at = ?3,
                confirmation_hash = NULL, confirmation_expires_at = NULL
          WHERE request_id = ?1
            AND status = 'awaitingConfirmation'
            AND confirmation_hash = ?2
            AND confirmation_expires_at > ?3",
        params![request_id, confirmation_hash, now_ms],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

pub fn update_send_record(
    conn: &Connection,
    record: &SendRecordRow,
    expected_status: &str,
) -> Result<bool, BrokerError> {
    conn.execute(
        "UPDATE broker_send_records SET
            status=?2, confirmation_hash=?3, confirmation_expires_at=?4,
            producer_name=?5, allow_rule=?6, created_at=?7,
            started_at=?8, ended_at=?9, message_id=?10, partition_id=?11,
            close_confirmed=?12, error_code=?13, error_message=?14,
            error_retryable=?15, error_may_have_published=?16
         WHERE request_id=?1 AND status=?17",
        params![
            record.request_id,
            record.status,
            record.confirmation_hash,
            record.confirmation_expires_at,
            record.producer_name,
            record.allow_rule,
            record.created_at,
            record.started_at,
            record.ended_at,
            record.message_id,
            record.partition_id,
            record.close_confirmed.map(|value| value as i64),
            record.error_code,
            record.error_message,
            record.error_retryable.map(|value| value as i64),
            record.error_may_have_published.map(|value| value as i64),
            expected_status,
        ],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

/// The same idempotency key again (`send_ledger::decide`): its row goes only while it has sent
/// nothing, so a concurrent execute that claimed it keeps it (the caller then answers "being sent").
pub fn delete_readmittable_send(conn: &Connection, request_id: &str) -> Result<bool, BrokerError> {
    conn.execute(
        "DELETE FROM broker_send_records
          WHERE request_id = ?1
            AND status IN ('rejected', 'cancelledBeforeSend', 'awaitingConfirmation')",
        params![request_id],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

/// A refusal before any confirmation claims no key: the same key may be used again for any message.
pub fn delete_refusal_send(conn: &Connection, request_id: &str) -> Result<bool, BrokerError> {
    conn.execute(
        "DELETE FROM broker_send_records WHERE request_id = ?1 AND producer_name IS NULL",
        params![request_id],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

pub fn expire_send(conn: &Connection, request_id: &str, now_ms: i64) -> Result<bool, BrokerError> {
    conn.execute(
        "UPDATE broker_send_records SET
            status='rejected', ended_at=?2, confirmation_hash=NULL,
            confirmation_expires_at=NULL, error_code='confirmationExpired',
            error_message='the confirmation token expired before execution',
            error_retryable=0, error_may_have_published=0
         WHERE request_id=?1 AND status='awaitingConfirmation'",
        params![request_id, now_ms],
    )
    .map(|changed| changed == 1)
    .map_err(db_err)
}

pub fn list_send_records(
    conn: &Connection,
    connection_id: Option<&str>,
    limit: usize,
) -> Result<Vec<SendRecordRow>, BrokerError> {
    let limit = limit.clamp(1, 500) as i64;
    if let Some(connection_id) = connection_id {
        let mut stmt = conn
            .prepare(
                "SELECT * FROM broker_send_records
                 WHERE connection_id = ?1
                 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![connection_id, limit], send_record_from_row)
            .map_err(db_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_err)
    } else {
        let mut stmt = conn
            .prepare("SELECT * FROM broker_send_records ORDER BY created_at DESC LIMIT ?1")
            .map_err(db_err)?;
        let rows = stmt
            .query_map(params![limit], send_record_from_row)
            .map_err(db_err)?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_err)
    }
}

pub fn list_send_records_for_environment(
    conn: &Connection,
    connection_id: &str,
    environment_fingerprint: &str,
    limit: usize,
) -> Result<Vec<SendRecordRow>, BrokerError> {
    let limit = limit.clamp(1, 500) as i64;
    let mut stmt = conn
        .prepare(
            "SELECT * FROM broker_send_records
             WHERE connection_id = ?1 AND environment_fingerprint = ?2
             ORDER BY created_at DESC LIMIT ?3",
        )
        .map_err(db_err)?;
    let rows = stmt
        .query_map(
            params![connection_id, environment_fingerprint, limit],
            send_record_from_row,
        )
        .map_err(db_err)?;
    rows.collect::<rusqlite::Result<Vec<_>>>().map_err(db_err)
}

pub fn recover_inflight_sends(conn: &Connection, now_ms: i64) -> Result<(), BrokerError> {
    // A process restart makes both in-flight sends and in-memory prepared bytes
    // unusable. Keep the former explicitly unknown and discard the latter as a
    // non-replayable confirmation instead of leaving stale AwaitingConfirmation
    // rows in history.
    conn.execute(
        "UPDATE broker_send_records SET
            status='unknownOutcome', ended_at=?1,
            error_code='unknownSendOutcome',
            error_message='application restarted while a send was in flight',
            error_retryable=0, error_may_have_published=1
         WHERE status='sending'",
        params![now_ms],
    )
    .map_err(db_err)?;
    conn.execute(
        "UPDATE broker_send_records SET
            status='rejected', ended_at=?1,
            confirmation_hash=NULL, confirmation_expires_at=NULL,
            error_code='confirmationReplayed',
            error_message='application restarted before confirmation; prepare again',
            error_retryable=0, error_may_have_published=0
         WHERE status='awaitingConfirmation'",
        params![now_ms],
    )
    .map(|_| ())
    .map_err(db_err)
}

pub fn put_snapshot(
    conn: &Connection,
    connection_id: &str,
    scope: &str,
    scope_key: &str,
    payload_json: &str,
) -> Result<(), BrokerError> {
    let id = format!("{connection_id}:{scope}:{scope_key}");
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    conn.execute(
        "INSERT INTO broker_topology_snapshots (id, connection_id, scope, scope_key, payload_json, observed_at)
         VALUES (?1,?2,?3,?4,?5,?6)
         ON CONFLICT(connection_id, scope, scope_key) DO UPDATE SET
            payload_json = excluded.payload_json, observed_at = excluded.observed_at",
        params![id, connection_id, scope, scope_key, payload_json, now],
    )
    .map(|_| ())
    .map_err(db_err)
}

/// One statement makes revision validation and snapshot replacement atomic with saves.
pub fn put_snapshot_if_current(
    conn: &Connection,
    row: &ConnectionRow,
    scope: &str,
    scope_key: &str,
    payload_json: &str,
    observed_at: i64,
) -> Result<bool, BrokerError> {
    let id = format!("{}:{scope}:{scope_key}", row.id);
    conn.execute(
        "INSERT INTO broker_topology_snapshots (id, connection_id, scope, scope_key, payload_json, observed_at)
         SELECT ?1, ?2, ?3, ?4, ?5, ?6 FROM broker_connections WHERE id=?2 AND config_version=?7
         ON CONFLICT(connection_id, scope, scope_key) DO UPDATE SET payload_json=excluded.payload_json, observed_at=excluded.observed_at",
        params![id, row.id, scope, scope_key, payload_json, observed_at, row.config_version],
    ).map(|changed| changed == 1).map_err(db_err)
}

/// Drops one cached snapshot. `refresh` does NOT call this — an explicit
/// refresh only bypasses reading the cache, since `put_snapshot`'s upsert
/// already overwrites the row on a successful refetch, and deleting first
/// would turn a recoverable broker failure into permanent data loss. The
/// real caller is cache self-healing: a row that fails to deserialize
/// (`commands::recover_from_corrupt_cache`) is a poisoned entry with no
/// antidote short of removing it and re-fetching from the broker.
/// Deleting a row that is not there is success, not an error — discarding a
/// view that was never cached, or already gone, is an ordinary thing to do.
pub fn delete_snapshot(
    conn: &Connection,
    connection_id: &str,
    scope: &str,
    scope_key: &str,
) -> Result<(), BrokerError> {
    conn.execute(
        "DELETE FROM broker_topology_snapshots
         WHERE connection_id = ?1 AND scope = ?2 AND scope_key = ?3",
        params![connection_id, scope, scope_key],
    )
    .map(|_| ())
    .map_err(db_err)
}

pub fn get_snapshot(
    conn: &Connection,
    connection_id: &str,
    scope: &str,
    scope_key: &str,
) -> Result<Option<(String, i64)>, BrokerError> {
    let mut stmt = conn
        .prepare(
            "SELECT payload_json, observed_at FROM broker_topology_snapshots
             WHERE connection_id = ?1 AND scope = ?2 AND scope_key = ?3",
        )
        .map_err(db_err)?;
    let mut rows = stmt
        .query_map(params![connection_id, scope, scope_key], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .map_err(db_err)?;
    match rows.next() {
        Some(r) => Ok(Some(r.map_err(db_err)?)),
        None => Ok(None),
    }
}
