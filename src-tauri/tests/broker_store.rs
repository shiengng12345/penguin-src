//! Store tests run against an in-memory SQLite so they never touch the user's DB.
use penguin_lib::broker::store::{self, ConnectionRow};

fn memory_db() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    penguin_lib::db::apply_schema(&conn).expect("schema applies to a fresh database");
    conn
}

fn row(id: &str) -> ConnectionRow {
    ConnectionRow {
        id: id.into(),
        kind: "pulsar".into(),
        environment_kind: "unknown".into(),
        config_version: 1,
        name: "Local".into(),
        color: "green".into(),
        admin_url: "http://localhost:8080".into(),
        broker_url: "pulsar://localhost:6650".into(),
        auth_type: "none".into(),
        secret_handle_id: None,
        default_tenant: "public".into(),
        default_namespace: "default".into(),
        read_only: true,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 10_000,
        last_status: "unknown".into(),
        last_checked_at: None,
        broker_version: None,
        capabilities_json: None,
        created_at: 1,
        updated_at: 1,
    }
}

#[test]
fn schema_is_idempotent() {
    let conn = memory_db();
    penguin_lib::db::apply_schema(&conn).expect("applying twice must not fail");
}

#[test]
fn legacy_connection_schema_gets_the_connection_metadata_migration() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    conn.execute_batch(
        "CREATE TABLE broker_connections (
            id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL,
            color TEXT NOT NULL, admin_url TEXT NOT NULL, broker_url TEXT NOT NULL,
            auth_type TEXT NOT NULL, secret_handle_id TEXT,
            default_tenant TEXT NOT NULL, default_namespace TEXT NOT NULL,
            read_only INTEGER NOT NULL, tls_verify INTEGER NOT NULL,
            timeout_ms INTEGER NOT NULL, last_status TEXT NOT NULL,
            last_checked_at INTEGER, broker_version TEXT, capabilities_json TEXT,
            created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
        );",
    )
    .unwrap();

    penguin_lib::db::apply_schema(&conn).expect("legacy schema migration applies");
    let has_column: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('broker_connections') WHERE name = 'tls_ca_path')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        has_column,
        "existing installations must gain tls_ca_path without a reset"
    );
    let has_environment_kind: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('broker_connections') WHERE name = 'environment_kind')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        has_environment_kind,
        "existing installations must gain environment_kind without a reset"
    );
    let has_config_version: bool = conn
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('broker_connections') WHERE name = 'config_version')",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert!(
        has_config_version,
        "existing installations must gain config_version without a reset"
    );
    penguin_lib::db::apply_schema(&conn).expect("migration remains idempotent");
}

#[test]
fn upsert_then_read_back() {
    let conn = memory_db();
    let mut expected = row("c1");
    expected.tls_ca_path = Some("/tmp/ca.pem".into());
    store::upsert_connection(&conn, &expected).unwrap();
    let got = store::get_connection(&conn, "c1")
        .unwrap()
        .expect("row exists");
    assert_eq!(got.name, "Local");
    assert!(
        got.read_only,
        "read_only defaults to true and survives a round trip"
    );
    assert_eq!(got.tls_ca_path.as_deref(), Some("/tmp/ca.pem"));
}

#[test]
fn probe_runtime_update_is_atomic_on_the_connection_revision() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();

    assert!(store::update_probe_runtime_if_current(
        &conn,
        "c1",
        1,
        store::ProbeRuntime {
            last_status: "ok",
            last_checked_at: 20,
            broker_version: Some("4.0.0"),
            capabilities_json: Some(r#"{"probed":true}"#),
            updated_at: 20,
        },
    )
    .unwrap());
    let observed = store::get_connection(&conn, "c1").unwrap().unwrap();
    assert_eq!(observed.last_status, "ok");
    assert_eq!(observed.broker_version.as_deref(), Some("4.0.0"));

    let mut edited = row("c1");
    edited.config_version = 2;
    edited.name = "Edited while probe was running".into();
    store::upsert_connection(&conn, &edited).unwrap();

    assert!(!store::update_probe_runtime_if_current(
        &conn,
        "c1",
        1,
        store::ProbeRuntime {
            last_status: "unreachable",
            last_checked_at: 30,
            broker_version: Some("stale"),
            capabilities_json: Some(r#"{"stale":true}"#),
            updated_at: 30,
        },
    )
    .unwrap());
    let current = store::get_connection(&conn, "c1").unwrap().unwrap();
    assert_eq!(current.name, "Edited while probe was running");
    assert_eq!(current.config_version, 2);
    assert_eq!(current.last_status, "unknown");
    assert_eq!(current.broker_version, None);
}

#[test]
fn failed_probe_runtime_update_is_also_discarded_after_a_revision_change() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    let mut edited = row("c1");
    edited.config_version = 2;
    edited.last_status = "ok".into();
    edited.broker_version = Some("4.0.0".into());
    store::upsert_connection(&conn, &edited).unwrap();

    assert!(
        !store::update_probe_failure_if_current(&conn, "c1", 1, "unreachable", 30, 30,).unwrap()
    );
    let current = store::get_connection(&conn, "c1").unwrap().unwrap();
    assert_eq!(current.last_status, "ok");
    assert_eq!(current.broker_version.as_deref(), Some("4.0.0"));
}

#[test]
fn produce_policy_is_separate_and_defaults_to_fail_closed() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    let default_policy = store::get_produce_policy(&conn, "c1").unwrap();
    assert!(default_policy.is_none());

    let policy = store::ProducePolicyRow {
        connection_id: "c1".into(),
        produce_secret_handle_id: Some("produce:c1".into()),
        namespace_allowlist_json: r#"["public/approved"]"#.into(),
        topic_allowlist_json: r#"["persistent://public/default/orders"]"#.into(),
        updated_at: 2,
    };
    store::upsert_produce_policy(&conn, &policy).unwrap();
    assert_eq!(
        store::get_produce_policy(&conn, "c1").unwrap(),
        Some(policy)
    );
}

#[test]
fn send_history_claim_is_atomic_and_never_persists_payload() {
    let conn = memory_db();
    let record = store::SendRecordRow {
        request_id: "request-1".into(),
        status: "awaitingConfirmation".into(),
        connection_id: "c1".into(),
        confirmation_hash: Some("hash-1".into()),
        confirmation_expires_at: Some(10_000),
        payload_length: 5,
        payload_sha256: "payload-digest".into(),
        ..Default::default()
    };
    store::insert_send_record(&conn, &record).unwrap();

    assert!(store::claim_send_for_execution(&conn, "request-1", "hash-1", 1).unwrap());
    assert!(!store::claim_send_for_execution(&conn, "request-1", "hash-1", 2).unwrap());
    assert_eq!(
        store::get_send_record(&conn, "request-1")
            .unwrap()
            .unwrap()
            .status,
        "sending"
    );

    let columns: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('broker_send_records')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    assert!(!columns.iter().any(|column| column == "payload"));
    assert!(!columns.iter().any(|column| column == "confirmation_token"));
}

#[test]
fn terminal_update_cannot_overwrite_a_recovered_unknown_outcome() {
    let conn = memory_db();
    let record = store::SendRecordRow {
        request_id: "request-terminal-guard".into(),
        status: "sending".into(),
        connection_id: "c1".into(),
        ..Default::default()
    };
    store::insert_send_record(&conn, &record).unwrap();

    store::recover_inflight_sends(&conn, 20).unwrap();
    let mut accepted = record;
    accepted.status = "accepted".into();
    accepted.ended_at = Some(21);
    assert!(!store::update_send_record(&conn, &accepted, "sending").unwrap());
    assert_eq!(
        store::get_send_record(&conn, "request-terminal-guard")
            .unwrap()
            .unwrap()
            .status,
        "unknownOutcome"
    );
}

#[test]
fn restart_recovery_marks_inflight_unknown_and_discards_prepared_confirmation() {
    let conn = memory_db();
    let record = store::SendRecordRow {
        request_id: "request-2".into(),
        status: "sending".into(),
        connection_id: "c1".into(),
        ..Default::default()
    };
    store::insert_send_record(&conn, &record).unwrap();
    let mut accepted = record.clone();
    accepted.request_id = "request-3".into();
    accepted.status = "accepted".into();
    store::insert_send_record(&conn, &accepted).unwrap();
    let mut awaiting = record;
    awaiting.request_id = "request-4".into();
    awaiting.status = "awaitingConfirmation".into();
    awaiting.confirmation_hash = Some("hash-awaiting".into());
    awaiting.confirmation_expires_at = Some(10_000);
    store::insert_send_record(&conn, &awaiting).unwrap();

    store::recover_inflight_sends(&conn, 20).unwrap();
    assert_eq!(
        store::get_send_record(&conn, "request-2")
            .unwrap()
            .unwrap()
            .status,
        "unknownOutcome"
    );
    assert_eq!(
        store::get_send_record(&conn, "request-3")
            .unwrap()
            .unwrap()
            .status,
        "accepted"
    );
    let recovered_awaiting = store::get_send_record(&conn, "request-4").unwrap().unwrap();
    assert_eq!(recovered_awaiting.status, "rejected");
    assert_eq!(
        recovered_awaiting.error_code.as_deref(),
        Some("confirmationReplayed")
    );
    assert!(recovered_awaiting.confirmation_hash.is_none());
}

#[test]
fn send_history_can_be_scoped_to_one_connection() {
    let conn = memory_db();
    let first = store::SendRecordRow {
        request_id: "request-c1".into(),
        connection_id: "c1".into(),
        created_at: 2,
        ..Default::default()
    };
    store::insert_send_record(&conn, &first).unwrap();

    let mut second = first.clone();
    second.request_id = "request-c2".into();
    second.connection_id = "c2".into();
    second.created_at = 1;
    store::insert_send_record(&conn, &second).unwrap();

    let c1 = store::list_send_records(&conn, Some("c1"), 50).unwrap();
    assert_eq!(c1.len(), 1);
    assert_eq!(c1[0].request_id, "request-c1");
    assert_eq!(store::list_send_records(&conn, None, 50).unwrap().len(), 2);
}

#[test]
fn send_history_can_be_scoped_to_the_current_environment_fingerprint() {
    let conn = memory_db();
    let current = store::SendRecordRow {
        request_id: "request-current-env".into(),
        connection_id: "c1".into(),
        environment_fingerprint: "env-current".into(),
        created_at: 2,
        ..Default::default()
    };
    store::insert_send_record(&conn, &current).unwrap();

    let mut old = current.clone();
    old.request_id = "request-old-env".into();
    old.environment_fingerprint = "env-old".into();
    old.created_at = 3;
    store::insert_send_record(&conn, &old).unwrap();

    let visible = store::list_send_records_for_environment(&conn, "c1", "env-current", 50).unwrap();
    assert_eq!(visible.len(), 1);
    assert_eq!(visible[0].request_id, "request-current-env");
}

#[test]
fn upsert_replaces_rather_than_duplicating() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    let mut updated = row("c1");
    updated.name = "Renamed".into();
    store::upsert_connection(&conn, &updated).unwrap();

    let all = store::list_connections(&conn).unwrap();
    assert_eq!(all.len(), 1);
    assert_eq!(all[0].name, "Renamed");
}

#[test]
fn no_column_can_hold_a_plaintext_secret() {
    // Guarantee 1: the table has no place to put a token even by accident.
    let conn = memory_db();
    let mut stmt = conn
        .prepare("SELECT name FROM pragma_table_info('broker_connections')")
        .unwrap();
    let cols: Vec<String> = stmt
        .query_map([], |r| r.get(0))
        .unwrap()
        .map(Result::unwrap)
        .collect();
    for banned in ["token", "password", "secret", "credential"] {
        assert!(
            !cols.iter().any(|c| c == banned),
            "broker_connections must not have a `{banned}` column"
        );
    }
    assert!(
        cols.iter().any(|c| c == "secret_handle_id"),
        "only a keychain reference is stored"
    );
}

#[test]
fn snapshots_are_unique_per_scope_and_overwrite() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    store::put_snapshot(&conn, "c1", "topics", "public/default", r#"["a"]"#).unwrap();
    store::put_snapshot(&conn, "c1", "topics", "public/default", r#"["a","b"]"#).unwrap();

    let (payload, _observed) = store::get_snapshot(&conn, "c1", "topics", "public/default")
        .unwrap()
        .unwrap();
    assert_eq!(
        payload, r#"["a","b"]"#,
        "a second write replaces rather than duplicating"
    );
}

#[test]
fn deleting_a_connection_reports_gone() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    store::delete_connection(&conn, "c1").unwrap();
    assert!(store::get_connection(&conn, "c1").unwrap().is_none());
}
