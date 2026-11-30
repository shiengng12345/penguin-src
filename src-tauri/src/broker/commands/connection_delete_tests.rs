//! Deleting a connection ends its topic sessions whatever the delete returns
//! (fail-closed, Invariant 9; review Minor 1, Ruling B15). `store::delete_connection`
//! runs three statements without a transaction, so a failure can leave the
//! connection row already gone; its sessions must not outlive it, or a
//! re-created connection with the same id could match an old session.

use super::connection::delete_row_ending_sessions;
use crate::broker::store::{self, ConnectionRow};
use crate::broker::topic_session::TopicSessionRegistry;

const T: &str = "persistent://public/p1/orders";

fn memory_db() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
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

/// A session of `c1` with one opened topic, plus a live session of `c2`.
fn sessions(registry: &TopicSessionRegistry) -> (String, String) {
    let deleted = registry.begin("c1", 1);
    registry.mark_opened(&deleted, "c1", 1, T, false).unwrap();
    let other = registry.begin("c2", 1);
    (deleted, other)
}

#[test]
fn a_successful_delete_ends_the_connections_sessions() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    let registry = TopicSessionRegistry::new();
    let (deleted, other) = sessions(&registry);

    delete_row_ending_sessions(&conn, &registry, "c1").unwrap();

    assert!(store::get_connection(&conn, "c1").unwrap().is_none());
    assert!(!registry.has_session(&deleted, "c1", 1));
    assert!(!registry.is_opened(&deleted, "c1", 1, T));
    assert!(
        registry.has_session(&other, "c2", 1),
        "other connections keep their sessions"
    );
}

#[test]
fn a_delete_that_fails_part_way_still_ends_the_connections_sessions() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    // The third DELETE (produce policies) fails after the connection row is gone.
    conn.execute_batch("DROP TABLE broker_produce_policies")
        .unwrap();
    let registry = TopicSessionRegistry::new();
    let (deleted, other) = sessions(&registry);

    let result = delete_row_ending_sessions(&conn, &registry, "c1");

    assert!(result.is_err(), "the delete's failure is still reported");
    assert!(
        store::get_connection(&conn, "c1").unwrap().is_none(),
        "row removed before the failure"
    );
    assert!(!registry.has_session(&deleted, "c1", 1));
    assert!(!registry.is_opened(&deleted, "c1", 1, T));
    assert!(registry.has_session(&other, "c2", 1));
}

#[test]
fn a_delete_takes_the_connections_site_binding_with_it() {
    let conn = memory_db();
    store::upsert_connection(&conn, &row("c1")).unwrap();
    conn.execute("INSERT INTO site_pulsars (connection_id, site_key, env) VALUES ('c1', 'CP', 'QAT')", []).unwrap();

    delete_row_ending_sessions(&conn, &TopicSessionRegistry::new(), "c1").unwrap();

    assert_eq!(crate::sites::pulsar_place(&conn, "c1"), None, "a connection saved later as c1 must not inherit it");
}
