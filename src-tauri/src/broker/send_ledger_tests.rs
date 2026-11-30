use super::*;
use crate::broker::store::{self, SendRecordRow};

fn property(key: &str, value: &str) -> SendProperty {
    SendProperty {
        key: key.into(),
        value: value.into(),
    }
}

fn db() -> Connection {
    let conn = Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    conn
}

/// An admitted send (a confirmation was issued: `producer_name` is set).
fn record(id: &str, status: &str, created_at: i64) -> SendRecordRow {
    SendRecordRow {
        request_id: id.into(),
        status: status.into(),
        connection_id: "c1".into(),
        config_version: 3,
        tenant: "shop".into(),
        namespace: "orders".into(),
        topic: "created".into(),
        persistent: true,
        payload_encoding: "json".into(),
        payload_length: 96,
        payload_sha256: "d".repeat(64),
        request_fingerprint: "fp".into(),
        producer_name: Some(format!("penguin-panel-s-{id}")),
        created_at,
        ..Default::default()
    }
}

fn auto(id: &str) -> SentIdentity {
    SentIdentity {
        id: id.into(),
        source: IdentitySource::Auto,
    }
}

fn insert(conn: &Connection, row: &SendRecordRow) {
    store::insert_send_record(conn, row).unwrap();
    if send_ledger_admitted(row) {
        put_identity(conn, &row.request_id, &auto("penguin-x"), None, None).unwrap();
    }
}

fn send_ledger_admitted(row: &SendRecordRow) -> bool {
    admitted(row)
}

// --- what the check found --------------------------------------------------------------------------

/// A database from before the check: its table gains the columns, and its rows keep what they had.
#[test]
fn a_ledger_table_from_before_the_check_gains_its_columns() {
    let conn = db();
    conn.execute_batch(
        "CREATE TABLE broker_send_ledger_extras (request_id TEXT PRIMARY KEY, identity_id TEXT, identity_source TEXT,
            traceparent TEXT, token_version INTEGER, sequence_id TEXT, resolution TEXT, resolved_at INTEGER);
         INSERT INTO broker_send_ledger_extras (request_id, identity_id, identity_source) VALUES ('old', 'penguin-old', 'auto');",
    )
    .unwrap();
    store::insert_send_record(&conn, &record("old", "accepted", 1)).unwrap();
    let row = get_row(&conn, "old", 5).unwrap().unwrap();
    assert_eq!((row.identity, row.check), (Some(auto("penguin-old")), None));
    let check = CheckRecord {
        rules: vec![crate::broker::send_check::RuleCount {
            rule: "placeholder.todo".into(),
            kind: "key".into(),
            count: 2,
        }],
        as_is: false,
        warnings_acked: true,
        binding_digest: None,
    };
    put_check(&conn, "old", &check).unwrap();
    ensure_table(&conn).unwrap();
    let row = get_row(&conn, "old", 5).unwrap().unwrap();
    assert_eq!(
        (row.identity, row.check),
        (Some(auto("penguin-old")), Some(check))
    );
    let columns: Vec<String> = conn
        .prepare("SELECT name FROM pragma_table_info('broker_send_ledger_extras')")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    for column in ["check_json", "verified_json", "dead_letter_json"] {
        assert!(columns.iter().any(|name| name == column), "{columns:?}");
    }
}

// --- identity --------------------------------------------------------------------------------------

#[test]
fn a_send_without_an_identity_gets_a_fresh_one_at_the_end() {
    let mut properties = vec![property("a", "1")];
    let identity = stamp_identity(&mut properties, None, || "penguin-new".into()).unwrap();
    assert_eq!(identity, auto("penguin-new"));
    assert_eq!(
        properties,
        vec![property("a", "1"), property(IDENTITY, "penguin-new")]
    );
}

#[test]
fn a_filled_identity_stays_as_typed_and_an_empty_one_is_replaced() {
    let mut properties = vec![property("X-Penguin-Id", "mine-1"), property("b", "2")];
    let identity = stamp_identity(&mut properties, None, || unreachable!()).unwrap();
    assert_eq!(identity.source, IdentitySource::User);
    assert_eq!(identity.id, "mine-1");
    assert_eq!(
        properties,
        vec![property("b", "2"), property(IDENTITY, "mine-1")]
    );

    let mut empty = vec![property(IDENTITY, "")];
    let identity = stamp_identity(&mut empty, None, || "penguin-fresh".into()).unwrap();
    assert_eq!(identity, auto("penguin-fresh"));
    assert_eq!(empty, vec![property(IDENTITY, "penguin-fresh")]);
}

#[test]
fn the_same_key_again_carries_the_stored_identity_whatever_was_filled() {
    let stored = auto("penguin-first");
    let mut properties = vec![property(IDENTITY, "typed-later")];
    let identity = stamp_identity(&mut properties, Some(&stored), || unreachable!()).unwrap();
    assert_eq!(identity, stored);
    assert_eq!(properties, vec![property(IDENTITY, "penguin-first")]);
}

#[test]
fn two_identity_rows_say_nothing_clear_and_are_refused() {
    let mut properties = vec![property(IDENTITY, "a"), property("X-PENGUIN-ID", "b")];
    assert!(stamp_identity(&mut properties, None, || "x".into()).is_err());
}

#[test]
fn a_fresh_id_is_penguin_and_a_uuid_v7_of_now() {
    let id = fresh_id(1_793_500_090_000);
    let uuid = uuid::Uuid::parse_str(id.strip_prefix("penguin-").unwrap()).unwrap();
    assert_eq!(uuid.get_version_num(), 7);
    let bytes = uuid.as_bytes();
    let mut time = [0_u8; 8];
    time[2..].copy_from_slice(&bytes[..6]);
    assert_eq!(u64::from_be_bytes(time), 1_793_500_090_000);
    assert_ne!(fresh_id(1), fresh_id(1));
}

#[test]
fn the_traceparent_is_the_property_a_person_added() {
    assert_eq!(
        traceparent_of(&[property("Traceparent", "00-ab-cd-01")]).as_deref(),
        Some("00-ab-cd-01")
    );
    assert_eq!(traceparent_of(&[property("a", "b")]), None);
}

#[test]
fn a_key_is_one_to_128_visible_characters() {
    assert!(valid_key("019a0000-0000-7000-8000-000000000001").is_ok());
    assert!(valid_key(&"k".repeat(128)).is_ok());
    assert!(valid_key("").is_err());
    assert!(valid_key(&"k".repeat(129)).is_err());
    assert!(valid_key("a b").is_err());
    assert!(valid_key("a\u{7}").is_err());
}

// --- the same key again ----------------------------------------------------------------------------

const TOPIC: (&str, &str, &str, bool) = ("shop", "orders", "created", true);

#[test]
fn a_key_nobody_holds_or_only_a_refusal_held_is_fresh() {
    assert_eq!(decide(None, "c1", TOPIC, "fp", 0), KeyDecision::Fresh);
    let mut refusal = record("k", "rejected", 1);
    refusal.producer_name = None;
    refusal.request_fingerprint = "other".into();
    assert_eq!(
        decide(Some(&refusal), "c1", TOPIC, "fp", 0),
        KeyDecision::Fresh
    );
}

#[test]
fn a_key_on_another_connection_or_for_other_bytes_is_refused() {
    let sent = record("k", "accepted", 1);
    assert_eq!(
        decide(Some(&sent), "c2", TOPIC, "fp", 0),
        KeyDecision::Refuse("KEY_ON_OTHER_CONNECTION", KEY_ON_OTHER_CONNECTION)
    );
    assert_eq!(
        decide(Some(&sent), "c1", TOPIC, "other", 0),
        KeyDecision::Refuse("KEY_CONTENT_CONFLICT", KEY_CONTENT_CONFLICT)
    );
    assert_eq!(
        decide(
            Some(&sent),
            "c1",
            ("shop", "orders", "refunded", true),
            "fp",
            0
        ),
        KeyDecision::Refuse("KEY_CONTENT_CONFLICT", KEY_CONTENT_CONFLICT)
    );
    // A row that never sent anything still holds its bytes: other bytes are another message.
    assert_eq!(
        decide(Some(&record("k", "rejected", 1)), "c1", TOPIC, "other", 0),
        KeyDecision::Refuse("KEY_CONTENT_CONFLICT", KEY_CONTENT_CONFLICT)
    );
}

#[test]
fn an_unknown_is_never_sent_again_and_a_sent_one_is_replayed() {
    assert_eq!(
        decide(Some(&record("k", "accepted", 1)), "c1", TOPIC, "fp", 0),
        KeyDecision::Replay
    );
    assert_eq!(
        decide(
            Some(&record("k", "unknownOutcome", 1)),
            "c1",
            TOPIC,
            "fp",
            0
        ),
        KeyDecision::Refuse("OUTCOME_UNKNOWN", OUTCOME_UNKNOWN)
    );
    assert_eq!(
        decide(Some(&record("k", "sending", 1)), "c1", TOPIC, "fp", 0),
        KeyDecision::Refuse("ALREADY_SENDING", ALREADY_SENDING)
    );
}

#[test]
fn a_row_that_never_left_goes_again_under_the_same_key() {
    for status in ["rejected", "cancelledBeforeSend", "awaitingConfirmation"] {
        assert_eq!(
            decide(Some(&record("k", status, 1)), "c1", TOPIC, "fp", 0),
            KeyDecision::Readmit,
            "{status}"
        );
    }
}

#[test]
fn a_standing_confirmation_is_a_send_under_way_until_it_expires() {
    let mut waiting = record("k", "awaitingConfirmation", 1);
    waiting.confirmation_expires_at = Some(100);
    // The ledger and the banner say SENDING, and the same key is refused alike.
    assert_eq!(state_of(&waiting, 99), "SENDING");
    assert_eq!(
        decide(Some(&waiting), "c1", TOPIC, "fp", 99),
        KeyDecision::Refuse("ALREADY_SENDING", ALREADY_SENDING)
    );
    // Expired unused: nothing left, so it may go again.
    assert_eq!(state_of(&waiting, 100), "NOT_SENT");
    assert_eq!(
        decide(Some(&waiting), "c1", TOPIC, "fp", 100),
        KeyDecision::Readmit
    );
}

#[test]
fn only_a_row_that_sent_nothing_is_replaced_and_only_a_refusal_frees_its_key() {
    let conn = db();
    for (id, status) in [
        ("r", "rejected"),
        ("c", "cancelledBeforeSend"),
        ("a", "awaitingConfirmation"),
        ("s", "sending"),
        ("u", "unknownOutcome"),
        ("k", "accepted"),
    ] {
        insert(&conn, &record(id, status, 1));
    }
    for id in ["r", "c", "a"] {
        assert!(store::delete_readmittable_send(&conn, id).unwrap(), "{id}");
    }
    for id in ["s", "u", "k"] {
        assert!(!store::delete_readmittable_send(&conn, id).unwrap(), "{id}");
    }
    // An admitted row is no refusal.
    assert!(!store::delete_refusal_send(&conn, "k").unwrap());
    let mut refusal = record("x", "rejected", 1);
    refusal.producer_name = None;
    insert(&conn, &refusal);
    assert!(store::delete_refusal_send(&conn, "x").unwrap());
}

// --- the rows ---------------------------------------------------------------------------------------

#[test]
fn a_record_reads_as_its_ledger_state() {
    let mut waiting = record("k", "awaitingConfirmation", 1);
    waiting.confirmation_expires_at = Some(100);
    assert_eq!(state_of(&waiting, 99), "SENDING");
    assert_eq!(state_of(&waiting, 100), "NOT_SENT");
    for (status, state) in [
        ("accepted", "ACKED"),
        ("sending", "SENDING"),
        ("unknownOutcome", "UNKNOWN"),
        ("rejected", "NOT_SENT"),
        ("cancelledBeforeSend", "NOT_SENT"),
    ] {
        assert_eq!(state_of(&record("k", status, 1), 0), state, "{status}");
    }
}

#[test]
fn a_row_carries_its_topic_identity_receipt_and_times() {
    let conn = db();
    let mut sent = record("k1", "accepted", 10);
    sent.started_at = Some(11);
    sent.ended_at = Some(12);
    sent.message_id = Some("ledger=18446744073709551615;entry=7;partition=-1".into());
    store::insert_send_record(&conn, &sent).unwrap();
    put_identity(
        &conn,
        "k1",
        &SentIdentity {
            id: "mine".into(),
            source: IdentitySource::User,
        },
        Some("00-ab-cd-01"),
        Some(2),
    )
    .unwrap();
    put_sequence_id(&conn, "k1", u64::MAX).unwrap();
    let row = get_row(&conn, "k1", 0).unwrap().unwrap();
    assert_eq!(row.state, "ACKED");
    assert_eq!(row.topic, "persistent://shop/orders/created");
    assert_eq!(row.identity.unwrap().id, "mine");
    assert_eq!(row.traceparent.as_deref(), Some("00-ab-cd-01"));
    assert_eq!(row.token_version, Some(2));
    // 64-bit ids stay text (Rule 0): every digit.
    assert_eq!(row.sequence_id.as_deref(), Some("18446744073709551615"));
    assert!(row.message_id.unwrap().contains("18446744073709551615"));
    assert_eq!((row.created_at, row.updated_at), (10, 12));
    let json = serde_json::to_value(get_row(&conn, "k1", 0).unwrap().unwrap()).unwrap();
    assert_eq!(json["requestId"], "k1");
    assert_eq!(json["identity"]["source"], "user");
}

#[test]
fn a_refusal_and_an_unknown_key_are_no_ledger_row() {
    let conn = db();
    let mut refusal = record("x", "rejected", 1);
    refusal.producer_name = None;
    insert(&conn, &refusal);
    assert_eq!(get_row(&conn, "x", 0).unwrap(), None);
    assert_eq!(get_row(&conn, "nobody", 0).unwrap(), None);
    assert!(list(&conn, &SendLedgerQuery::default(), 0)
        .unwrap()
        .items
        .is_empty());
}

fn ids(page: &SendLedgerPage) -> Vec<&str> {
    page.items
        .iter()
        .map(|row| row.request_id.as_str())
        .collect()
}

#[test]
fn the_ledger_lists_newest_first_and_filters_by_state_connection_topic_and_decision() {
    let conn = db();
    insert(&conn, &record("a", "accepted", 1));
    insert(&conn, &record("b", "unknownOutcome", 2));
    insert(&conn, &record("c", "unknownOutcome", 3));
    let mut other = record("d", "rejected", 4);
    other.connection_id = "c2".into();
    other.topic = "refunded".into();
    insert(&conn, &other);
    let mut waiting = record("e", "awaitingConfirmation", 5);
    waiting.confirmation_expires_at = Some(1_000);
    insert(&conn, &waiting);
    resolve(&conn, "b", Resolution::Abandoned, 9).unwrap();

    let all = list(&conn, &SendLedgerQuery::default(), 10).unwrap();
    assert_eq!(ids(&all), ["e", "d", "c", "b", "a"]);
    let query = |state: &str| SendLedgerQuery {
        state: Some(state.into()),
        ..Default::default()
    };
    assert_eq!(
        ids(&list(&conn, &query("UNKNOWN"), 10).unwrap()),
        ["c", "b"]
    );
    assert_eq!(ids(&list(&conn, &query("SENDING"), 10).unwrap()), ["e"]);
    // The confirmation ran out: nothing left.
    assert_eq!(
        ids(&list(&conn, &query("NOT_SENT"), 1_000).unwrap()),
        ["e", "d"]
    );
    assert_eq!(ids(&list(&conn, &query("ACKED"), 10).unwrap()), ["a"]);
    assert!(list(&conn, &query("VOIDED"), 10).unwrap().items.is_empty());
    assert!(list(&conn, &query("LOST"), 10).is_err());
    // An empty state is not "all": the page's adapter leaves the field out instead (penguinBrokerSendApi.ts).
    assert!(list(&conn, &query(""), 10).is_err());
    let undecided = SendLedgerQuery {
        state: Some("UNKNOWN".into()),
        undecided: Some(true),
        ..Default::default()
    };
    assert_eq!(ids(&list(&conn, &undecided, 10).unwrap()), ["c"]);
    let on_c2 = SendLedgerQuery {
        connection_id: Some("c2".into()),
        ..Default::default()
    };
    assert_eq!(ids(&list(&conn, &on_c2, 10).unwrap()), ["d"]);
    let on_topic = SendLedgerQuery {
        topic: Some("persistent://shop/orders/refunded".into()),
        ..Default::default()
    };
    assert_eq!(ids(&list(&conn, &on_topic, 10).unwrap()), ["d"]);
}

#[test]
fn the_ledger_pages_with_the_last_row_it_gave() {
    let conn = db();
    for (at, id) in ["a", "b", "c", "d", "e"].iter().enumerate() {
        insert(&conn, &record(id, "accepted", at as i64));
    }
    // Two sends in the same millisecond still page apart.
    insert(&conn, &record("f", "accepted", 4));
    let page = |after: Option<&str>| {
        list(
            &conn,
            &SendLedgerQuery {
                after: after.map(str::to_string),
                limit: Some(2),
                ..Default::default()
            },
            0,
        )
        .unwrap()
    };
    let first = page(None);
    assert_eq!(ids(&first), ["f", "e"]);
    assert_eq!(first.next_after.as_deref(), Some("e"));
    let second = page(Some("e"));
    assert_eq!(ids(&second), ["d", "c"]);
    let third = page(Some("c"));
    assert_eq!(ids(&third), ["b", "a"]);
    assert_eq!(third.next_after, None);
    let gone = list(
        &conn,
        &SendLedgerQuery {
            after: Some("nobody".into()),
            ..Default::default()
        },
        0,
    )
    .unwrap_err();
    assert_eq!(gone.code, BrokerErrorCode::NotFound);
}

#[test]
fn a_query_names_only_what_the_ledger_knows() {
    let parsed: Result<SendLedgerQuery, _> =
        serde_json::from_str(r#"{"state":"UNKNOWN","undecided":true,"organization":"x"}"#);
    assert!(parsed.is_err());
    let parsed: SendLedgerQuery =
        serde_json::from_str(r#"{"state":"UNKNOWN","undecided":true,"connectionId":"c1"}"#)
            .unwrap();
    assert_eq!(parsed.connection_id.as_deref(), Some("c1"));
}

// --- a person's decision --------------------------------------------------------------------------------

#[test]
fn an_unknown_is_resolved_once_and_sends_nothing() {
    let conn = db();
    insert(&conn, &record("u", "unknownOutcome", 1));
    let row = resolve(&conn, "u", Resolution::ConfirmedSent, 50).unwrap();
    assert_eq!(row.state, "UNKNOWN");
    assert_eq!(row.resolution.as_deref(), Some("CONFIRMED_SENT"));
    assert_eq!(row.updated_at, 50);
    let again = resolve(&conn, "u", Resolution::Abandoned, 60).unwrap_err();
    assert_eq!(again.code, BrokerErrorCode::Conflict);
    assert_eq!(
        get_row(&conn, "u", 0)
            .unwrap()
            .unwrap()
            .resolution
            .as_deref(),
        Some("CONFIRMED_SENT")
    );
    // The record itself is as it was.
    assert_eq!(
        store::get_send_record(&conn, "u").unwrap().unwrap().status,
        "unknownOutcome"
    );
}

#[test]
fn only_an_unknown_in_the_ledger_can_be_resolved() {
    let conn = db();
    insert(&conn, &record("k", "accepted", 1));
    assert_eq!(
        resolve(&conn, "k", Resolution::Abandoned, 2)
            .unwrap_err()
            .code,
        BrokerErrorCode::Conflict
    );
    assert_eq!(
        resolve(&conn, "nobody", Resolution::Abandoned, 2)
            .unwrap_err()
            .code,
        BrokerErrorCode::NotFound
    );
    let mut refusal = record("x", "unknownOutcome", 1);
    refusal.producer_name = None;
    store::insert_send_record(&conn, &refusal).unwrap();
    assert_eq!(
        resolve(&conn, "x", Resolution::Abandoned, 2)
            .unwrap_err()
            .code,
        BrokerErrorCode::NotFound
    );
}

#[test]
fn an_unknown_recorded_before_the_ledger_can_be_resolved_too() {
    let conn = db();
    // No extras row: the old Send tab's send.
    store::insert_send_record(&conn, &record("old", "unknownOutcome", 1)).unwrap();
    let row = resolve(&conn, "old", Resolution::Abandoned, 3).unwrap();
    assert_eq!(row.resolution.as_deref(), Some("ABANDONED"));
    assert_eq!(row.identity, None);
}

#[test]
fn a_row_admitted_again_forgets_its_old_outcome_but_keeps_its_identity() {
    let conn = db();
    insert(&conn, &record("k", "rejected", 1));
    put_sequence_id(&conn, "k", 4).unwrap();
    put_identity(&conn, "k", &auto("penguin-x"), None, None).unwrap();
    let extras = get(&conn, "k").unwrap();
    assert_eq!(extras.identity, Some(auto("penguin-x")));
    assert_eq!(extras.sequence_id, None);
}

#[test]
fn a_resolution_is_written_as_the_pages_name_it() {
    let parsed: Resolution = serde_json::from_str("\"CONFIRMED_SENT\"").unwrap();
    assert_eq!(parsed, Resolution::ConfirmedSent);
    assert!(serde_json::from_str::<Resolution>("\"RESENT\"").is_err());
}

// --- receipts for followed messages ----------------------------------------------------------------

/// A followed message finds Penguin's own send by its position, in either id form; a partition only rules a row
/// out when both sides name one (the ledger keeps none for a send to a one-partition topic's parent).
#[test]
fn receipts_for_matches_a_followed_message_by_position_and_partition() {
    use crate::broker::queue::FollowedMessage;
    let conn = db();
    let sent = |id: &str, message_id: &str, partition: Option<i64>| {
        let mut row = record(id, "accepted", 1);
        row.message_id = Some(message_id.into());
        row.partition_id = partition;
        insert(&conn, &row);
        get_row(&conn, id, 5).unwrap().unwrap()
    };
    let rows = vec![
        sent("a", "ledger=233844;entry=4;partition=-1;batch=-1", None),
        sent("b", "100:7:2", Some(2)),
        sent("c", "100:8", None),
    ];
    let follow = |id: &str, partition: Option<u32>| FollowedMessage { message_id: id.into(), partition };
    let found = receipts_for(
        &rows,
        &[
            follow("233844:4", Some(0)),
            follow("ledger=233844;entry=4;partition=-1;batch=-1", None),
            follow("100:7", Some(2)),
            follow("100:7", Some(1)),
            follow("233844:3", Some(0)),
            follow("not an id", None),
        ],
    );
    let ids: Vec<Option<&str>> = found.iter().map(|r| r.map(|r| r.request_id.as_str())).collect();
    assert_eq!(ids, vec![Some("a"), Some("a"), Some("b"), None, None, None]);
}
