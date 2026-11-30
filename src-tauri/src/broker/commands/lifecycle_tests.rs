//! Stop, resume, archive, masking rules and tokens, on a real schema.

use super::*;
use crate::broker::store::{self, ConnectionRow};
use crate::broker::topic_session::TopicSessionRegistry;
use crate::rest::keychain::{KeychainAdapter, MockKeychain};

fn memory_db() -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    conn
}

fn row(id: &str) -> ConnectionRow {
    ConnectionRow {
        id: id.into(),
        kind: "pulsar".into(),
        environment_kind: "qat".into(),
        config_version: 1,
        name: "QAT".into(),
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

/// A connection a token may be set on: an encrypted broker address and HTTPS admin.
fn tls_row(id: &str) -> ConnectionRow {
    ConnectionRow {
        admin_url: "https://pulsar.example.test:8443".into(),
        broker_url: "pulsar+ssl://pulsar.example.test:6651".into(),
        ..row(id)
    }
}

fn with_connection(id: &str) -> rusqlite::Connection {
    let conn = memory_db();
    store::upsert_connection(&conn, &row(id)).unwrap();
    conn
}

#[test]
fn a_new_connection_reads_as_sending_with_no_rules_and_no_tokens() {
    let conn = with_connection("c1");
    let all = list_extras(&conn).unwrap();
    assert_eq!(
        all,
        vec![ConnectionExtrasDto {
            connection_id: "c1".into(),
            config_version: 1,
            stopped_at: None,
            archived_at: None,
            mask_rules: vec![],
            read_token_version: 0,
            send_token_version: 0,
            send_any_topic: false,
        }]
    );
    // One the Broker pages made may send to any topic: the page tells such a read-only one that a send token frees it.
    crate::broker::connection_extras::update(&conn, "c1", 5, |extras| {
        extras.send_any_topic = true;
        Ok(())
    })
    .unwrap();
    assert!(list_extras(&conn).unwrap()[0].send_any_topic);
}

#[test]
fn stop_keeps_its_first_time_and_resume_clears_it() {
    let conn = with_connection("c1");
    assert_eq!(
        set_stopped(&conn, "c1", true, 100).unwrap().stopped_at,
        Some(100)
    );
    assert_eq!(
        set_stopped(&conn, "c1", true, 200).unwrap().stopped_at,
        Some(100)
    );
    let extras = crate::broker::connection_extras::get(&conn, "c1").unwrap();
    assert_eq!(
        crate::broker::connection_extras::sending_refusal(&extras)
            .unwrap()
            .0,
        "sendingStopped"
    );
    assert_eq!(
        set_stopped(&conn, "c1", false, 300).unwrap().stopped_at,
        None
    );
}

#[test]
fn an_unknown_connection_is_refused_and_nothing_is_written() {
    let conn = memory_db();
    assert!(set_stopped(&conn, "ghost", true, 1).is_err());
    assert!(set_masks(&conn, "ghost", vec![], 1).is_err());
    assert!(crate::broker::connection_extras::list(&conn)
        .unwrap()
        .is_empty());
}

#[test]
fn archive_needs_the_version_read_and_ends_the_connections_topic_sessions() {
    let conn = with_connection("c1");
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    registry
        .mark_opened(
            &session,
            "c1",
            1,
            "persistent://public/default/orders",
            false,
        )
        .unwrap();
    let stale = archive(&conn, &registry, "c1", 7, 50).unwrap_err();
    assert!(stale.message().contains("changed since it was read"), "{stale}");
    assert!(matches!(&stale, CommandError::Broker(e) if e.code == crate::broker::envelope::BrokerErrorCode::Conflict), "a conflict crosses IPC as CONFLICT");
    assert!(registry.has_session(&session, "c1", 1));
    let archived = archive(&conn, &registry, "c1", 1, 60).unwrap();
    assert_eq!(archived.archived_at, Some(60));
    assert!(!registry.has_session(&session, "c1", 1));
    // Archived is final: no stop, no resume, no rules, no second archive.
    assert!(set_stopped(&conn, "c1", true, 70).is_err());
    assert!(set_masks(&conn, "c1", vec![], 70).is_err());
    assert!(archive(&conn, &registry, "c1", 1, 80).is_err());
    let extras = crate::broker::connection_extras::get(&conn, "c1").unwrap();
    assert_eq!(
        crate::broker::connection_extras::sending_refusal(&extras)
            .unwrap()
            .0,
        "connectionArchived"
    );
}

#[test]
fn masking_rules_are_checked_and_kept() {
    let conn = with_connection("c1");
    let rules = vec![
        MaskRule::Exact {
            exact: " password ".into(),
        },
        MaskRule::Contains {
            contains: "token".into(),
        },
    ];
    let saved = set_masks(&conn, "c1", rules, 5).unwrap();
    assert_eq!(
        saved.mask_rules,
        vec![
            MaskRule::Exact {
                exact: "password".into()
            },
            MaskRule::Contains {
                contains: "token".into()
            },
        ]
    );
    assert!(set_masks(&conn, "c1", vec![MaskRule::Exact { exact: "".into() }], 6).is_err());
    assert_eq!(list_extras(&conn).unwrap()[0].mask_rules.len(), 2);
}

#[test]
fn a_token_goes_to_the_credential_store_and_only_its_version_comes_back() {
    let mut conn = memory_db();
    store::upsert_connection(&conn, &tls_row("c1")).unwrap();
    let keychain = MockKeychain::new();
    let read = set_token(
        &mut conn,
        &keychain,
        "c1",
        TokenPurpose::Read,
        "read-secret".into(),
        10,
    )
    .unwrap();
    assert_eq!((read.read_token_version, read.send_token_version), (1, 0));
    let send = set_token(
        &mut conn,
        &keychain,
        "c1",
        TokenPurpose::Send,
        "send-secret".into(),
        11,
    )
    .unwrap();
    assert_eq!((send.read_token_version, send.send_token_version), (1, 1));
    let again = set_token(
        &mut conn,
        &keychain,
        "c1",
        TokenPurpose::Read,
        "read-2".into(),
        12,
    )
    .unwrap();
    assert_eq!(again.read_token_version, 2);
    let saved = store::get_connection(&conn, "c1").unwrap().unwrap();
    // A token makes the connection a JWT one; the read token is the row's own secret.
    assert_eq!(saved.auth_type, "jwt");
    let handle = saved.secret_handle_id.unwrap();
    assert_eq!(
        keychain
            .get(super::super::KEYCHAIN_SERVICE, &handle)
            .unwrap()
            .as_deref(),
        Some("read-2")
    );
    let policy = store::get_produce_policy(&conn, "c1").unwrap().unwrap();
    let produce = policy.produce_secret_handle_id.unwrap();
    assert_ne!(produce, handle);
    assert_eq!(
        keychain
            .get(super::super::KEYCHAIN_SERVICE, &produce)
            .unwrap()
            .as_deref(),
        Some("send-secret")
    );
    // The list every page reads carries no token: a token is read one at a time, by the page that shows it.
    let wire = serde_json::to_string(&list_extras(&conn).unwrap()).unwrap();
    assert!(
        !wire.contains("secret") && !wire.contains("read-2"),
        "{wire}"
    );
}

#[test]
fn a_stored_token_is_read_back_in_full_for_the_page_that_shows_it() {
    let mut conn = memory_db();
    store::upsert_connection(&conn, &tls_row("c1")).unwrap();
    let keychain = MockKeychain::new();
    // Never set: nothing to show, and that is not an error.
    for purpose in [TokenPurpose::Read, TokenPurpose::Send] {
        assert_eq!(token_value(&conn, &keychain, "c1", purpose).unwrap(), None);
    }
    set_token(&mut conn, &keychain, "c1", TokenPurpose::Read, "read-secret".into(), 1).unwrap();
    assert_eq!(token_value(&conn, &keychain, "c1", TokenPurpose::Read).unwrap().as_deref(), Some("read-secret"));
    // Each purpose reads its own: a read token is never shown as the send token.
    assert_eq!(token_value(&conn, &keychain, "c1", TokenPurpose::Send).unwrap(), None);
    set_token(&mut conn, &keychain, "c1", TokenPurpose::Send, "send-secret".into(), 2).unwrap();
    assert_eq!(token_value(&conn, &keychain, "c1", TokenPurpose::Send).unwrap().as_deref(), Some("send-secret"));
    assert_eq!(token_value(&conn, &keychain, "c1", TokenPurpose::Read).unwrap().as_deref(), Some("read-secret"));
    // Replaced: the page shows the new one.
    set_token(&mut conn, &keychain, "c1", TokenPurpose::Read, "read-2".into(), 3).unwrap();
    assert_eq!(token_value(&conn, &keychain, "c1", TokenPurpose::Read).unwrap().as_deref(), Some("read-2"));
    // A Pulsar that is not there is refused, never answered as "no token".
    assert!(token_value(&conn, &keychain, "nope", TokenPurpose::Read).is_err());
}

#[test]
fn a_token_saved_before_versions_were_counted_is_version_one_and_the_next_is_two() {
    let mut conn = memory_db();
    let mut held = tls_row("c1");
    held.secret_handle_id = Some("conn:c1:old".into());
    store::upsert_connection(&conn, &held).unwrap();
    assert_eq!(list_extras(&conn).unwrap()[0].read_token_version, 1);
    let keychain = MockKeychain::new();
    let next = set_token(
        &mut conn,
        &keychain,
        "c1",
        TokenPurpose::Read,
        "new".into(),
        5,
    )
    .unwrap();
    assert_eq!(next.read_token_version, 2);
}

#[test]
fn a_token_is_refused_unless_both_addresses_are_encrypted() {
    let keychain = MockKeychain::new();
    for (broker, admin) in [
        ("pulsar://pulsar.example.test:6650", "https://pulsar.example.test:8443"),
        ("pulsar://127.0.0.1:6650", "http://127.0.0.1:8080"),
        ("pulsar+ssl://pulsar.example.test:6651", "http://pulsar.example.test:8080"),
        ("pulsar+ssl://pulsar.example.test:6651", "http://localhost:8080"),
    ] {
        let mut conn = memory_db();
        store::upsert_connection(&conn, &ConnectionRow { broker_url: broker.into(), admin_url: admin.into(), ..row("c1") }).unwrap();
        for purpose in [TokenPurpose::Read, TokenPurpose::Send] {
            assert!(set_token(&mut conn, &keychain, "c1", purpose, "secret".into(), 1).is_err(), "{broker} {admin}");
        }
        let saved = store::get_connection(&conn, "c1").unwrap().unwrap();
        assert_eq!((saved.auth_type.as_str(), saved.secret_handle_id), ("none", None), "nothing stored: {broker} {admin}");
        assert_eq!(list_extras(&conn).unwrap()[0].read_token_version, 0);
    }
    // TLS to the broker, and plain http to a literal loopback admin address, is allowed.
    let mut conn = memory_db();
    store::upsert_connection(&conn, &ConnectionRow { broker_url: "pulsar+ssl://127.0.0.1:6651".into(), admin_url: "http://127.0.0.1:8080".into(), ..row("c1") }).unwrap();
    assert!(set_token(&mut conn, &keychain, "c1", TokenPurpose::Read, "secret".into(), 1).is_ok());
    // And the save path itself refuses a JWT connection over a plain address (the upsert command goes through it).
    let mut plain = super::super::connection::ConnectionDto { auth_type: "jwt".into(), ..super::super::connection::row_to_dto(&row("c2"), None) };
    assert!(super::super::connection::token_transport(&plain).is_err());
    plain.broker_url = "pulsar+ssl://pulsar.example.test:6651".into();
    plain.admin_url = "https://pulsar.example.test:8443".into();
    assert!(super::super::connection::token_transport(&plain).is_ok());
}

#[test]
fn an_empty_token_or_an_archived_connection_is_refused() {
    let mut conn = with_connection("c1");
    let keychain = MockKeychain::new();
    assert!(set_token(
        &mut conn,
        &keychain,
        "c1",
        TokenPurpose::Read,
        "  ".into(),
        1
    )
    .is_err());
    archive(&conn, &TopicSessionRegistry::new(), "c1", 1, 2).unwrap();
    assert!(set_token(
        &mut conn,
        &keychain,
        "c1",
        TokenPurpose::Send,
        "x".into(),
        3
    )
    .is_err());
}

#[test]
fn deleting_a_connection_removes_its_extras() {
    let conn = with_connection("c1");
    set_stopped(&conn, "c1", true, 1).unwrap();
    store::delete_connection(&conn, "c1").unwrap();
    assert!(crate::broker::connection_extras::list(&conn)
        .unwrap()
        .is_empty());
}

#[test]
fn the_wire_shape_is_camel_case() {
    let conn = with_connection("c1");
    let wire = serde_json::to_value(&list_extras(&conn).unwrap()[0]).unwrap();
    let keys: Vec<&str> = wire
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        vec![
            "archivedAt",
            "configVersion",
            "connectionId",
            "maskRules",
            "readTokenVersion",
            "sendAnyTopic",
            "sendTokenVersion",
            "stoppedAt"
        ]
    );
}

#[test]
fn a_refusal_crosses_ipc_with_its_code_and_anything_else_as_its_sentence() {
    let conn = with_connection("c1");
    let missing = set_stopped(&conn, "ghost", true, 1).unwrap_err();
    assert_eq!(
        serde_json::to_value(&missing).unwrap(),
        serde_json::json!({ "code": "NOT_FOUND", "message": "no broker connection found for id \"ghost\"", "retryable": false })
    );
    archive(&conn, &TopicSessionRegistry::new(), "c1", 1, 2).unwrap();
    let archived = set_masks(&conn, "c1", vec![], 3).unwrap_err();
    assert_eq!(serde_json::to_value(&archived).unwrap()["code"], "CONFLICT");
    assert_eq!(serde_json::to_value(CommandError::from("plain".to_string())).unwrap(), serde_json::json!("plain"));
}

#[test]
fn an_archived_connection_is_refused_by_every_read_and_every_save_in_rust() {
    let mut conn = with_connection("c1");
    assert!(super::super::readable_row(&conn, "c1").is_ok());
    archive(&conn, &TopicSessionRegistry::new(), "c1", 1, 2).unwrap();
    // The row every read goes through (a session, an open, a workspace, a listing, a connection test, a message view).
    assert_eq!(super::super::readable_row(&conn, "c1").unwrap_err(), super::super::ARCHIVED_READS_NOTHING);
    // The send path still loads it, so its own gate words the refusal.
    assert!(super::super::stored_row(&conn, "c1").is_ok());
    // The upsert's save path refuses it, and nothing changes.
    let draft = super::super::connection::row_to_dto(&store::get_connection(&conn, "c1").unwrap().unwrap(), None);
    let renamed = super::super::connection::ConnectionDto { name: "renamed".into(), ..draft };
    assert_eq!(save_connection_with_adapter(&mut conn, renamed, None, None, &MockKeychain::new()).unwrap_err(), super::super::ARCHIVED_READS_NOTHING);
    assert_eq!(store::get_connection(&conn, "c1").unwrap().unwrap().name, "QAT");
}

/// What the Broker pages save for a new Pulsar: any of its topics, read-only exactly while it
/// holds a read token without a send token.
fn any_topic_draft(id: &str) -> super::super::connection::ConnectionDto {
    super::super::connection::ConnectionDto {
        send_any_topic: true,
        ..super::super::connection::row_to_dto(&tls_row(id), None)
    }
}

fn read_only(conn: &rusqlite::Connection, id: &str) -> bool {
    store::get_connection(conn, id).unwrap().unwrap().read_only
}

#[test]
fn a_pulsar_made_by_the_pages_is_read_only_exactly_while_it_holds_a_read_token_without_a_send_token() {
    let keychain = MockKeychain::new();
    // A Pulsar that needs no token (auth none, no token at all) sends with none, whatever the draft said.
    let mut conn = memory_db();
    let mut draft = any_topic_draft("c1");
    draft.read_only = true;
    save_connection_with_adapter(&mut conn, draft, None, None, &keychain).unwrap();
    assert!(!read_only(&conn, "c1"));
    assert!(connection_extras::get(&conn, "c1").unwrap().send_any_topic);
    // A later save of the token-less one that says read-only cannot take sending away either.
    let saved = super::super::connection::row_to_dto(&store::get_connection(&conn, "c1").unwrap().unwrap(), None);
    save_connection_with_adapter(&mut conn, super::super::connection::ConnectionDto { read_only: true, ..saved }, None, None, &keychain).unwrap();
    assert!(!read_only(&conn, "c1"));
    // A read token alone never makes it writable: reading and sending stay apart.
    set_token(&mut conn, &keychain, "c1", TokenPurpose::Read, "read-secret".into(), 2).unwrap();
    assert!(read_only(&conn, "c1"));
    // The send token does, and the two are kept under separate handles.
    set_token(&mut conn, &keychain, "c1", TokenPurpose::Send, "send-secret".into(), 3).unwrap();
    assert!(!read_only(&conn, "c1"));
    let row = store::get_connection(&conn, "c1").unwrap().unwrap();
    let policy = store::get_produce_policy(&conn, "c1").unwrap().unwrap();
    let (read, send) = (row.secret_handle_id.unwrap(), policy.produce_secret_handle_id.clone().unwrap());
    assert_ne!(read, send);
    assert_eq!(keychain.get(super::super::KEYCHAIN_SERVICE, &read).unwrap().as_deref(), Some("read-secret"));
    assert_eq!(keychain.get(super::super::KEYCHAIN_SERVICE, &send).unwrap().as_deref(), Some("send-secret"));
    // A later save that says read-only cannot take writing away from a token it holds, nor
    // hand it out without one: the token decides.
    let saved = super::super::connection::row_to_dto(&store::get_connection(&conn, "c1").unwrap().unwrap(), Some(&policy));
    let renamed = super::super::connection::ConnectionDto { name: "renamed".into(), read_only: true, ..saved };
    save_connection_with_adapter(&mut conn, renamed, None, None, &keychain).unwrap();
    assert!(!read_only(&conn, "c1"));
    // Made with both tokens at once (Add Pulsar), it is writable from the start.
    let mut both = memory_db();
    save_connection_with_adapter(&mut both, any_topic_draft("c2"), Some("read".into()), Some("send".into()), &keychain)
        .unwrap();
    assert!(!read_only(&both, "c2"));
}

#[test]
fn an_existing_connection_keeps_its_allowlist_and_its_read_only_flag() {
    let keychain = MockKeychain::new();
    // Made before (no extras row), or made by the older settings page (no flag in its draft).
    let mut conn = memory_db();
    store::upsert_connection(&conn, &tls_row("old")).unwrap();
    store::upsert_produce_policy(
        &conn,
        &ProducePolicyRow {
            connection_id: "old".into(),
            namespace_allowlist_json: r#"["public/approved"]"#.into(),
            topic_allowlist_json: "[]".into(),
            ..Default::default()
        },
    )
    .unwrap();
    // A save that asks for any topic cannot widen it: the flag is read only when a connection is made.
    let widened = super::super::connection::ConnectionDto {
        send_any_topic: true,
        ..super::super::connection::row_to_dto(&tls_row("old"), store::get_produce_policy(&conn, "old").unwrap().as_ref())
    };
    save_connection_with_adapter(&mut conn, widened, None, None, &keychain).unwrap();
    assert!(!connection_extras::get(&conn, "old").unwrap().send_any_topic);
    // A send token does not turn its read-only flag off: that stays the older page's switch.
    set_token(&mut conn, &keychain, "old", TokenPurpose::Send, "send".into(), 2).unwrap();
    assert!(read_only(&conn, "old"));
    let policy = store::get_produce_policy(&conn, "old").unwrap().unwrap();
    assert_eq!(policy.namespace_allowlist_json, r#"["public/approved"]"#);
    // Made by the older page with its own switch and list: kept as given.
    let mut legacy = memory_db();
    let draft = super::super::connection::ConnectionDto {
        read_only: false,
        produce_topic_allowlist: vec!["persistent://public/approved/orders".into()],
        ..super::super::connection::row_to_dto(&tls_row("legacy"), None)
    };
    save_connection_with_adapter(&mut legacy, draft, None, None, &keychain).unwrap();
    assert!(!read_only(&legacy, "legacy"));
    assert!(!connection_extras::get(&legacy, "legacy").unwrap().send_any_topic);
}

#[test]
fn the_flag_never_crosses_back_to_the_page_and_a_draft_without_it_is_not_any_topic() {
    let dto = any_topic_draft("c1");
    let wire = serde_json::to_value(&dto).unwrap();
    assert!(wire.get("sendAnyTopic").is_none(), "{wire}");
    let mut draft = wire;
    let without: super::super::connection::ConnectionDto = serde_json::from_value(draft.clone()).unwrap();
    assert!(!without.send_any_topic);
    draft["sendAnyTopic"] = serde_json::json!(true);
    let with: super::super::connection::ConnectionDto = serde_json::from_value(draft).unwrap();
    assert!(with.send_any_topic);
}

#[test]
fn the_rule_is_the_tokens_held() {
    use connection_extras::any_topic_read_only as ro;
    // A send token: writable. A read token alone: read-only. No token and no auth: writable.
    assert!(!ro("jwt", true, true));
    assert!(!ro("jwt", false, true));
    assert!(ro("jwt", true, false));
    assert!(!ro("none", false, false));
    // A JWT row with neither token is not one the pages make: fail closed.
    assert!(ro("jwt", false, false));
}

/// The owner's "Local" was saved read-only under an earlier rule, by the Broker pages or before them. The launch
/// fix-up makes every Pulsar that needs no token at all writable to any of its topics, once, without re-adding it;
/// a row holding a token is left as it is.
#[test]
fn a_token_less_pulsar_saved_under_an_earlier_rule_is_fixed_up_once() {
    let conn = memory_db();
    let any_topic = |id: &str| connection_extras::update(&conn, id, 1, |extras| { extras.send_any_topic = true; Ok(()) }).unwrap();
    let sends_anywhere = |id: &str| connection_extras::get(&conn, id).unwrap().send_any_topic;
    // The earlier rules' rows: written as they were stored then.
    store::upsert_connection(&conn, &row("local")).unwrap();
    any_topic("local");
    store::upsert_connection(&conn, &ConnectionRow { auth_type: "jwt".into(), secret_handle_id: Some("conn:reader".into()), ..tls_row("reader") }).unwrap();
    any_topic("reader");
    store::upsert_connection(&conn, &ConnectionRow { auth_type: "jwt".into(), ..tls_row("jwt-empty") }).unwrap();
    any_topic("jwt-empty");
    // Saved before the any-topic flag (or by the older settings page): read-only, with an allowlist nothing edits.
    store::upsert_connection(&conn, &row("older")).unwrap();
    store::upsert_produce_policy(&conn, &ProducePolicyRow { connection_id: "older".into(), namespace_allowlist_json: "[]".into(), topic_allowlist_json: "[]".into(), ..Default::default() }).unwrap();
    // A token-less row from then that could already send to its list: it may now send to any of its topics.
    store::upsert_connection(&conn, &ConnectionRow { read_only: false, ..row("listed") }).unwrap();
    // Older, with a send token: left to its own switch (not this rule's).
    store::upsert_connection(&conn, &ConnectionRow { auth_type: "jwt".into(), ..tls_row("older-jwt") }).unwrap();
    store::upsert_produce_policy(&conn, &ProducePolicyRow { connection_id: "older-jwt".into(), produce_secret_handle_id: Some("conn:send".into()), ..Default::default() }).unwrap();
    assert!([("local", true), ("reader", true), ("jwt-empty", true), ("older", true), ("listed", false), ("older-jwt", true)].iter().all(|(id, ro)| read_only(&conn, id) == *ro));

    assert_eq!(connection_extras::fix_token_less_read_only(&conn).unwrap(), 3);
    for id in ["local", "older", "listed"] {
        assert!(!read_only(&conn, id), "{id} needs no token, so it sends");
        assert!(sends_anywhere(id), "{id} sends to any of its topics, as if added again");
    }
    assert!(read_only(&conn, "reader"), "a read token without a send token stays read-only");
    assert!(read_only(&conn, "jwt-empty"));
    assert!(read_only(&conn, "older-jwt") && !sends_anywhere("older-jwt"), "a row holding a token keeps its own switch");
    // Idempotent: a second run (the next launch) changes nothing.
    assert_eq!(connection_extras::fix_token_less_read_only(&conn).unwrap(), 0);
    // It is the launch's schema step: a row put back read-only is fixed by `apply_schema` again.
    store::upsert_connection(&conn, &row("local")).unwrap();
    assert!(read_only(&conn, "local"));
    crate::db::apply_schema(&conn).unwrap();
    assert!(!read_only(&conn, "local"));
    // A database whose extras table predates the any-topic column gains it, and its token-less rows are fixed too.
    let older_db = memory_db();
    older_db.execute_batch("DROP TABLE IF EXISTS broker_connection_extras; CREATE TABLE broker_connection_extras (connection_id TEXT PRIMARY KEY, stopped_at INTEGER, archived_at INTEGER, mask_rules_json TEXT NOT NULL DEFAULT '[]', read_token_sets INTEGER NOT NULL DEFAULT 0, send_token_sets INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL);").unwrap();
    store::upsert_connection(&older_db, &row("local")).unwrap();
    assert_eq!(connection_extras::fix_token_less_read_only(&older_db).unwrap(), 1);
    assert!(!read_only(&older_db, "local") && connection_extras::get(&older_db, "local").unwrap().send_any_topic);
}
