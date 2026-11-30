//! The keyed send (`send_prepare_in` / `send_execute_in` with the pages' idempotency key as the
//! `request_id`) and its ledger. The first half never reaches a broker: what the same key again
//! means is decided before anything is checked. The second half is the real send against the
//! local Pulsar, `#[ignore]`d, in a namespace of its own (`public/penguin-day4-b2-<pid>-<ms>`),
//! created first and deleted after; nothing outside it is written or read.
//!
//! Run the live half: cd src-tauri && cargo test --lib broker::commands::send::keyed -- --ignored --test-threads=1
use super::*;
use crate::broker::send::{KeyEncoding, SendProperty};
use crate::broker::send_check::{Finding, Location, Note, RuleCount};
use crate::broker::send_ledger::{IdentitySource, LedgerExtras, Resolution, IDENTITY};
use base64::Engine;

fn db_with(row: &ConnectionRow, namespace: &str) -> rusqlite::Connection {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    store::upsert_connection(&conn, row).unwrap();
    store::upsert_produce_policy(
        &conn,
        &ProducePolicyRow {
            connection_id: row.id.clone(),
            namespace_allowlist_json: serde_json::to_string(&[namespace]).unwrap(),
            topic_allowlist_json: "[]".into(),
            ..Default::default()
        },
    )
    .unwrap();
    conn
}

fn connection(admin_url: &str) -> ConnectionRow {
    ConnectionRow {
        id: "c1".into(),
        kind: "pulsar".into(),
        environment_kind: "qat".into(),
        config_version: 1,
        name: "local".into(),
        color: "blue".into(),
        admin_url: admin_url.into(),
        broker_url: "pulsar://localhost:6650".into(),
        auth_type: "none".into(),
        secret_handle_id: None,
        default_tenant: "public".into(),
        default_namespace: "default".into(),
        read_only: false,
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

fn draft(
    namespace: &str,
    topic: &str,
    body: &str,
    properties: Vec<SendProperty>,
) -> SendPrepareRequest {
    SendPrepareRequest {
        connection_id: "c1".into(),
        topic: SendTopic {
            tenant: "public".into(),
            namespace: namespace.into(),
            topic: topic.into(),
            persistent: true,
        },
        payload: body.into(),
        payload_encoding: PayloadEncoding::Json,
        key: Some("order-77".into()),
        key_encoding: KeyEncoding::Utf8,
        properties,
        event_time_ms: None,
    }
}

fn property(key: &str, value: &str) -> SendProperty {
    SendProperty {
        key: key.into(),
        value: value.into(),
    }
}

/// The record the first send under `key` left, with the identity it carried.
fn sent_before(conn: &rusqlite::Connection, key: &str, status: &str, body: &str) {
    let identity = send_ledger::SentIdentity {
        id: "penguin-first".into(),
        source: IdentitySource::Auto,
    };
    let request = draft(
        "default",
        "orders",
        body,
        vec![property(IDENTITY, &identity.id)],
    );
    let prepared = validate_prepare_request(&request).unwrap();
    let row = store::get_connection(conn, "c1").unwrap().unwrap();
    let mut record = record_from_prepared(key, &request, &prepared, &row, 1, status, 5);
    record.producer_name = Some(producer_name(key));
    record.message_id = Some("ledger=118;entry=7;partition=-1".into());
    store::insert_send_record(conn, &record).unwrap();
    send_ledger::put_identity(conn, key, &identity, None, Some(1)).unwrap();
}

const KEY: &str = "019a0000-0000-7000-8000-000000000001";
// No broker answers here: anything that tried to reach one would fail, not pass.
const NOWHERE: &str = "http://127.0.0.1:9";

#[tokio::test]
async fn the_same_message_under_a_sent_key_is_answered_with_its_row_and_nothing_is_sent() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    sent_before(&conn, KEY, "accepted", r#"{"id":7}"#);
    // The identity is not typed again: the stored one goes, so the bytes are the same.
    let answer = send_prepare_in(
        &mut conn,
        draft("default", "orders", r#"{"id":7}"#, vec![]),
        Some(KEY.into()),
        10,
    )
    .await
    .unwrap();
    assert_eq!(answer.status, SendStatus::Accepted);
    assert_eq!(answer.confirmation_token, None);
    let row = answer.replay.expect("the row it was sent under");
    assert_eq!(
        (row.request_id.as_str(), row.state.as_str()),
        (KEY, "ACKED")
    );
    assert_eq!(answer.identity.unwrap().id, "penguin-first");
}

#[tokio::test]
async fn an_unknown_or_a_send_under_way_is_never_sent_again_by_its_key() {
    for (status, code) in [
        ("unknownOutcome", "OUTCOME_UNKNOWN"),
        ("sending", "ALREADY_SENDING"),
    ] {
        let mut conn = db_with(&connection(NOWHERE), "public/default");
        sent_before(&conn, KEY, status, r#"{"id":7}"#);
        let answer = send_prepare_in(
            &mut conn,
            draft("default", "orders", r#"{"id":7}"#, vec![]),
            Some(KEY.into()),
            10,
        )
        .await
        .unwrap();
        let error = answer.error.unwrap();
        assert_eq!(error.code, code);
        assert_eq!(answer.status, SendStatus::Rejected);
        assert_eq!(error.may_have_published, status == "unknownOutcome");
        // The row is as it was.
        assert_eq!(
            store::get_send_record(&conn, KEY).unwrap().unwrap().status,
            status
        );
    }
}

#[tokio::test]
async fn a_standing_confirmation_under_the_key_is_a_send_under_way() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    sent_before(&conn, KEY, "awaitingConfirmation", r#"{"id":7}"#);
    let mut record = store::get_send_record(&conn, KEY).unwrap().unwrap();
    record.confirmation_expires_at = Some(100);
    store::delete_readmittable_send(&conn, KEY).unwrap();
    store::insert_send_record(&conn, &record).unwrap();
    // The ledger says SENDING, and the same key is refused alike while the confirmation stands.
    assert_eq!(
        send_ledger::get_row(&conn, KEY, 99).unwrap().unwrap().state,
        "SENDING"
    );
    let answer = send_prepare_in(
        &mut conn,
        draft("default", "orders", r#"{"id":7}"#, vec![]),
        Some(KEY.into()),
        99,
    )
    .await
    .unwrap();
    assert_eq!(answer.error.unwrap().code, "ALREADY_SENDING");
    assert_eq!(
        store::get_send_record(&conn, KEY).unwrap().unwrap().status,
        "awaitingConfirmation"
    );
}

#[tokio::test]
async fn the_older_send_tab_without_a_key_is_not_stamped() {
    let mut row = connection(NOWHERE);
    row.read_only = true;
    let mut conn = db_with(&row, "public/default");
    let answer = send_prepare_in(
        &mut conn,
        draft("default", "orders", "{}", vec![property("a", "1")]),
        None,
        10,
    )
    .await
    .unwrap();
    assert_eq!(answer.error.unwrap().code, "readOnlyBlocked");
    assert_eq!(answer.identity, None);
    // Its record counts only what was typed: no `x-penguin-id` was added.
    let records = store::list_send_records(&conn, None, 10).unwrap();
    assert_eq!(records.len(), 1);
    assert_eq!(records[0].property_count, 1);
    // The keyed composer's prepare does stamp it.
    let keyed = send_prepare_in(
        &mut conn,
        draft("default", "orders", "{}", vec![property("a", "1")]),
        Some(KEY.into()),
        11,
    )
    .await
    .unwrap();
    assert_eq!(keyed.error.unwrap().code, "readOnlyBlocked");
    assert_eq!(
        store::get_send_record(&conn, KEY)
            .unwrap()
            .unwrap()
            .property_count,
        2
    );
}

#[tokio::test]
async fn other_bytes_under_a_used_key_are_refused_and_the_row_stays() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    sent_before(&conn, KEY, "accepted", r#"{"id":7}"#);
    let answer = send_prepare_in(
        &mut conn,
        draft("default", "orders", r#"{"id":8}"#, vec![]),
        Some(KEY.into()),
        10,
    )
    .await
    .unwrap();
    assert_eq!(answer.error.unwrap().code, "KEY_CONTENT_CONFLICT");
    let kept = store::get_send_record(&conn, KEY).unwrap().unwrap();
    assert_eq!((kept.status.as_str(), kept.created_at), ("accepted", 5));
}

#[tokio::test]
async fn a_key_or_an_identity_the_pages_cannot_mean_is_refused_before_anything_is_recorded() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    let bad_key = send_prepare_in(
        &mut conn,
        draft("default", "orders", "{}", vec![]),
        Some("a key".into()),
        10,
    )
    .await
    .unwrap();
    assert_eq!(bad_key.error.unwrap().code, "invalidTarget");
    let twice = vec![property(IDENTITY, "a"), property("X-Penguin-Id", "b")];
    let twice = send_prepare_in(
        &mut conn,
        draft("default", "orders", "{}", twice),
        Some(KEY.into()),
        10,
    )
    .await
    .unwrap();
    assert_eq!(twice.error.unwrap().code, "invalidProperties");
    assert!(store::list_send_records(&conn, None, 10)
        .unwrap()
        .is_empty());
}

#[tokio::test]
async fn a_refusal_claims_no_key_and_leaves_an_admitted_row_as_it_was() {
    let mut row = connection(NOWHERE);
    row.read_only = true;
    let mut conn = db_with(&row, "public/default");
    let refused = send_prepare_in(
        &mut conn,
        draft("default", "orders", "{}", vec![]),
        Some(KEY.into()),
        10,
    )
    .await
    .unwrap();
    assert_eq!(refused.error.unwrap().code, "readOnlyBlocked");
    assert_eq!(refused.identity, None);
    // Kept in the send records as before, but no ledger row, and the key is free for other bytes.
    assert_eq!(
        store::get_send_record(&conn, KEY).unwrap().unwrap().status,
        "rejected"
    );
    assert_eq!(send_ledger::get_row(&conn, KEY, 10).unwrap(), None);
    let again = send_prepare_in(
        &mut conn,
        draft("default", "orders", r#"{"other":1}"#, vec![]),
        Some(KEY.into()),
        11,
    )
    .await
    .unwrap();
    assert_eq!(again.error.unwrap().code, "readOnlyBlocked");

    // A row that was admitted and never left: a refusal of it again changes nothing.
    let mut conn = db_with(&row, "public/default");
    sent_before(&conn, "k2", "rejected", r#"{"id":7}"#);
    let refused = send_prepare_in(
        &mut conn,
        draft("default", "orders", r#"{"id":7}"#, vec![]),
        Some("k2".into()),
        12,
    )
    .await
    .unwrap();
    assert_eq!(refused.error.unwrap().code, "readOnlyBlocked");
    let kept = store::get_send_record(&conn, "k2").unwrap().unwrap();
    assert_eq!((kept.status.as_str(), kept.created_at), ("rejected", 5));
    assert!(send_ledger::get_row(&conn, "k2", 12).unwrap().is_some());
}

// --- Penguin's check on prepare (safe-sending spec §1.2, §1.5) -------------------------------------------

/// The incident's message, with neutral field names: unfilled placeholders at /id, /time and /ref.
const PLACEHOLDERS: &str = r#"{"id":"<新 UUID>","time":"<当前 UTC 时间，ISO 8601>","ref":"r-<当前毫秒时间戳>","amount":12}"#;

fn orders(body: &str) -> SendPrepareRequest {
    draft("default", "orders", body, vec![])
}

/// `body` as the AI or the page may write it: JSON, the same text as utf8, or its bytes as base64.
fn written_as(body: &str, encoding: PayloadEncoding) -> SendPrepareRequest {
    let mut request = orders(body);
    request.payload_encoding = encoding;
    if encoding == PayloadEncoding::Base64 {
        request.payload = base64::engine::general_purpose::STANDARD.encode(body);
    }
    request
}

fn owner(ack: Option<&str>) -> SendGate {
    SendGate::Owner(OwnerPress {
        ack: ack.map(str::to_string),
    })
}

async fn prepare_as(
    conn: &mut rusqlite::Connection,
    request: SendPrepareRequest,
    key: &str,
    gate: SendGate,
) -> SendPrepareResponse {
    send_prepare_checked(conn, request, Some(key.into()), 10, gate)
        .await
        .unwrap()
}

fn code(answer: &SendPrepareResponse) -> &str {
    answer
        .error
        .as_ref()
        .map_or("", |error| error.code.as_str())
}

fn places(findings: &[Finding]) -> Vec<String> {
    findings
        .iter()
        .map(|finding| match &finding.at {
            Location::Body { pointer } => pointer.clone(),
            Location::Key => "key".into(),
            Location::Property { name } => format!("property {name}"),
        })
        .collect()
}

/// A Pulsar Admin that lists persistent://public/default/orders (unpartitioned, no schema): enough for a prepare to
/// freeze a send. Nothing is produced here (no execute).
async fn orders_admin() -> crate::ops::http::mock::Mock {
    use crate::ops::http::mock::{serve, Resp};
    serve(|req| match req.path.split('?').next().unwrap_or_default() {
        "/admin/v2/persistent/public/default" => Resp::json(
            200,
            serde_json::json!(["persistent://public/default/orders"]),
        ),
        "/admin/v2/persistent/public/default/partitioned" => Resp::json(200, serde_json::json!([])),
        _ => Resp::json(404, serde_json::json!({ "reason": "Not found" })),
    })
    .await
}

#[tokio::test]
async fn a_placeholder_body_is_refused_before_the_broker_and_claims_no_key() {
    // The bytes the broker would get are checked however they are written: a JSON-only check is skipped by sending
    // the same text as utf8 or base64.
    for encoding in [
        PayloadEncoding::Json,
        PayloadEncoding::Utf8,
        PayloadEncoding::Base64,
    ] {
        for gate in [owner(None), SendGate::Ai] {
            let mut conn = db_with(&connection(NOWHERE), "public/default");
            let answer = prepare_as(
                &mut conn,
                written_as(PLACEHOLDERS, encoding),
                "refused-1",
                gate,
            )
            .await;
            // The check's code, not NOWHERE's topicVerificationFailed: nothing tried to reach a broker.
            assert_eq!(
                code(&answer),
                "SEND_CHECK_BLOCKED",
                "{encoding:?}: {:?}",
                answer.error
            );
            assert_eq!(
                (answer.status, answer.confirmation_token.as_deref()),
                (SendStatus::Rejected, None)
            );
            let check = answer.check.expect("the findings go with the refusal");
            assert_eq!(
                places(&check.blocking),
                ["/id", "/ref", "/time"],
                "{encoding:?}"
            );
            assert_eq!(check.notes, [Note::NoContract]);
            assert!(
                check.ack_digest.is_some(),
                "the owner's page needs it to go on"
            );
            // No ledger row: the key stays free for the corrected message.
            assert_eq!(send_ledger::get_row(&conn, "refused-1", 10).unwrap(), None);
        }
    }
}

/// Text serde_json refuses that a consumer may still read as JSON (a number past f64, a lone surrogate, nesting past
/// 128, a leading byte-order mark), sent as utf8 or base64: its strings are still checked, escapes read, so the AI's
/// prepare cannot hide a placeholder in it.
#[tokio::test]
async fn a_body_serde_json_refuses_still_has_its_strings_checked() {
    let deep = format!("{}{}", "[".repeat(129), "]".repeat(129));
    for (slot, pointer, rule, found) in [
        (r#""ref":"REPLACE_ME""#, "/ref", "placeholder.sentinel", "REPLACE_ME"),
        // `<` and `>` written as escapes: nothing in the raw text looks like a slot.
        (r#""id":"<新 UUID>""#, "/id", "placeholder.wholeAngle", "<新 UUID>"),
    ] {
        for body in [
            format!(r#"{{{slot},"n":1e400}}"#),
            format!(r#"{{{slot},"s":"\uD800"}}"#),
            format!(r#"{{{slot},"deep":{deep}}}"#),
            format!("\u{FEFF}{{{slot}}}"),
        ] {
            assert!(serde_json::from_str::<serde_json::Value>(&body).is_err(), "{body}");
            for encoding in [PayloadEncoding::Utf8, PayloadEncoding::Base64] {
                let mut conn = db_with(&connection(NOWHERE), "public/default");
                let answer =
                    prepare_as(&mut conn, written_as(&body, encoding), "malformed-1", SendGate::Ai).await;
                assert_eq!(
                    code(&answer),
                    "SEND_CHECK_BLOCKED",
                    "{encoding:?} {body}: {:?}",
                    answer.error
                );
                let check = answer.check.unwrap();
                assert!(
                    check.blocking.iter().any(|finding| finding.rule == rule
                        && finding.found.as_deref() == Some(found)),
                    "{body}: {check:?}"
                );
                // Past a byte-order mark it is JSON: each finding at its own place.
                if body.starts_with('\u{FEFF}') {
                    assert_eq!(places(&check.blocking), [pointer], "{body}");
                }
            }
        }
    }
}

#[tokio::test]
async fn the_fixed_body_passes_the_check_under_the_same_key() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    let refused = prepare_as(&mut conn, orders(PLACEHOLDERS), "fixed-1", SendGate::Ai).await;
    assert_eq!(code(&refused), "SEND_CHECK_BLOCKED");
    let fixed = r#"{"id":"0190b6a0-0000-7000-8000-000000000001","time":"2026-11-28T00:06:12Z","ref":"r-1764288372000","amount":12}"#;
    let answer = prepare_as(&mut conn, orders(fixed), "fixed-1", SendGate::Ai).await;
    // Past the check it reaches the topic check, which NOWHERE fails: the same key took the corrected message.
    assert_eq!(
        code(&answer),
        "topicVerificationFailed",
        "{:?}",
        answer.error
    );
    assert_eq!(answer.check, None, "only the check's own refusals carry it");
}

#[tokio::test]
async fn an_owner_ack_sends_exactly_what_was_refused() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    let body = r#"{"id":"<新 UUID>"}"#;
    let refused = prepare_as(&mut conn, orders(body), "ack-1", owner(None)).await;
    assert_eq!(code(&refused), "SEND_CHECK_BLOCKED");
    let digest = refused.check.unwrap().ack_digest.unwrap();
    // Another body with the same finding (the same rule at the same place): the digest names the bytes, so no.
    let other = prepare_as(
        &mut conn,
        orders(r#"{"id":"<另一个 UUID>"}"#),
        "ack-1",
        owner(Some(&digest)),
    )
    .await;
    assert_eq!(code(&other), "SEND_CHECK_BLOCKED", "{:?}", other.error);
    assert_ne!(
        other.check.unwrap().ack_digest.as_deref(),
        Some(digest.as_str())
    );
    // The refused message with its digest goes on, to the topic check (NOWHERE fails it).
    let acked = prepare_as(&mut conn, orders(body), "ack-1", owner(Some(&digest))).await;
    assert_eq!(code(&acked), "topicVerificationFailed", "{:?}", acked.error);
}

#[tokio::test]
async fn an_ai_call_cannot_pass_an_owner_ack() {
    let call = Arc::new(crate::ai_bridge::CallContext {
        client: "keyed-test".into(),
        tool: "broker_send_prepare",
        reason: None,
        authorized: Default::default(),
        audit_id: Default::default(),
        granted: Default::default(),
        dialogs: Default::default(),
        committing: Default::default(),
        import_held: Default::default(),
    });
    let refused = crate::ai_bridge::CALL
        .scope(
            call,
            broker_send_prepare(
                orders(PLACEHOLDERS),
                Some("ai-ack-1".into()),
                Some("0".repeat(64)),
            ),
        )
        .await;
    assert_eq!(
        refused.map(|answer| answer.error.map(|error| error.code)),
        Err("only the owner can go on past Penguin's check".to_string())
    );
}

#[tokio::test]
async fn warnings_stop_the_owner_before_the_broker_and_go_on_with_the_ack() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    let body = r#"{"at":"<HH:mm>"}"#;
    let stopped = prepare_as(&mut conn, orders(body), "warn-1", owner(None)).await;
    // Stopped before any network call (not topicVerificationFailed), with what to look at.
    assert_eq!(code(&stopped), "SEND_CHECK_WARNINGS", "{:?}", stopped.error);
    let check = stopped.check.unwrap();
    assert!(check.blocking.is_empty());
    assert_eq!(places(&check.warnings), ["/at"]);
    // No key claimed and no cancelled row: only the refusal is recorded.
    assert_eq!(send_ledger::get_row(&conn, "warn-1", 10).unwrap(), None);
    let records = store::list_send_records(&conn, None, 10).unwrap();
    assert!(
        records
            .iter()
            .all(|record| record.status == "rejected" && record.producer_name.is_none()),
        "{records:?}"
    );
    // The go-on press sends the same message with the digest: it goes on, to the topic check.
    let acked = prepare_as(
        &mut conn,
        orders(body),
        "warn-1",
        owner(check.ack_digest.as_deref()),
    )
    .await;
    assert_eq!(code(&acked), "topicVerificationFailed", "{:?}", acked.error);
}

#[tokio::test]
async fn warnings_are_frozen_for_the_ai() {
    let admin = orders_admin().await;
    let mut conn = db_with(&connection(&admin.url), "public/default");
    // Frozen at the real time: a wall-clock insert by another test in this process drops what expired by it.
    let answer = send_prepare_checked(
        &mut conn,
        orders(r#"{"at":"<HH:mm>"}"#),
        Some("warn-ai-1".into()),
        super::super::now_ms(),
        SendGate::Ai,
    )
    .await
    .unwrap();
    assert_eq!(
        answer.status,
        SendStatus::AwaitingConfirmation,
        "{:?}",
        answer.error
    );
    let check = answer.check.expect("the warnings go with the frozen send");
    assert_eq!(places(&check.warnings), ["/at"]);
    assert!(
        check.ack_digest.is_some(),
        "Rust's own answer names it; the MCP answer drops it"
    );
    // The owner's confirm card lists them above the message.
    let card = send_card_text("warn-ai-1").unwrap();
    assert!(
        card.contains("\n—— Penguin 的提醒 ——\n像一个尖括号占位字 · /at · <HH:mm>\n—— 讯息内容 ——\n{\"at\":\"<HH:mm>\"}"),
        "{card}"
    );
    remove_pending("warn-ai-1");
}

#[tokio::test]
async fn a_sent_key_replays_even_if_its_body_would_now_be_refused() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    // Sent before Penguin checked anything: the same press again is that send, never a refusal of it.
    sent_before(&conn, KEY, "accepted", PLACEHOLDERS);
    for gate in [owner(None), SendGate::Ai] {
        let answer = prepare_as(&mut conn, orders(PLACEHOLDERS), KEY, gate).await;
        assert_eq!(answer.status, SendStatus::Accepted, "{:?}", answer.error);
        assert!(answer.replay.is_some() && answer.check.is_none());
    }
}

#[tokio::test]
async fn refusal_rows_keep_no_payload_or_pointer() {
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    let blocked = prepare_as(
        &mut conn,
        orders(r#"{"private-field":"<新 UUID>"}"#),
        "row-1",
        SendGate::Ai,
    )
    .await;
    let warned = prepare_as(
        &mut conn,
        orders(r#"{"private-field":"<HH:mm>"}"#),
        "row-2",
        owner(None),
    )
    .await;
    assert_eq!(
        (code(&blocked), code(&warned)),
        ("SEND_CHECK_BLOCKED", "SEND_CHECK_WARNINGS")
    );
    // A fixed sentence with a count: the records keep no payload, so neither does the refusal's message.
    assert_eq!(
        blocked.error.unwrap().message,
        "Nothing was sent: 1 value looks like an unfilled placeholder (see check)."
    );
    for key in ["row-1", "row-2"] {
        let row = format!("{:?}", store::get_send_record(&conn, key).unwrap().unwrap());
        for kept in ["private-field", "新 UUID", "HH:mm"] {
            assert!(!row.contains(kept), "{key} keeps {kept}: {row}");
        }
        assert_eq!(
            send_ledger::get(&conn, key).unwrap(),
            LedgerExtras::default()
        );
    }
}

#[tokio::test]
async fn an_admitted_send_records_rule_counts_without_pointers_or_values() {
    let admin = orders_admin().await;
    let mut conn = db_with(&connection(&admin.url), "public/default");
    let mut request = orders(r#"{"x-secret-field":"<新 UUID>","x-when-field":"<HH:mm>"}"#);
    request.properties = vec![property("x-secret-prop", "${token-value}")];
    let refused = prepare_as(&mut conn, request.clone(), "counts-1", owner(None)).await;
    assert_eq!(code(&refused), "SEND_CHECK_BLOCKED");
    let digest = refused.check.unwrap().ack_digest;
    let admitted = prepare_as(&mut conn, request, "counts-1", owner(digest.as_deref())).await;
    assert_eq!(
        admitted.status,
        SendStatus::AwaitingConfirmation,
        "{:?}",
        admitted.error
    );
    remove_pending("counts-1");
    let count = |rule: &str, kind: &str| RuleCount {
        rule: rule.into(),
        kind: kind.into(),
        count: 1,
    };
    // The owner sent it as it was: the blocks and the warnings with it.
    assert_eq!(
        send_ledger::get_row(&conn, "counts-1", 10)
            .unwrap()
            .unwrap()
            .check,
        Some(CheckRecord {
            rules: vec![
                count("placeholder.angleWord", "body"),
                count("placeholder.templateVar", "property"),
                count("placeholder.wholeAngle", "body"),
            ],
            as_is: true,
            warnings_acked: true,
            binding_digest: None,
        })
    );
    let stored: String = conn
        .query_row(
            "SELECT check_json FROM broker_send_ledger_extras WHERE request_id = 'counts-1'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    for kept in [
        "x-secret-field",
        "x-when-field",
        "x-secret-prop",
        "新 UUID",
        "HH:mm",
        "token-value",
    ] {
        assert!(!stored.contains(kept), "the ledger keeps {kept}: {stored}");
    }
}

/// The check sits after the key's decision (a sent key replays) and before the token is read or the broker is asked.
#[test]
fn the_send_check_runs_before_anything_reaches_the_broker() {
    let source = include_str!("send.rs");
    let production = source.split("#[cfg(test)]").next().unwrap();
    let body = &production[production.find("async fn send_prepare_checked(").unwrap()..];
    // Only its own body: the same calls in `send_execute_in` below must not stand in for missing ones.
    let body = &body[..body[1..]
        .find("\n#[tauri::command]")
        .map_or(body.len(), |end| end + 1)];
    let at = |call: &str| {
        body.find(call)
            .unwrap_or_else(|| panic!("send_prepare_checked calls {call}"))
    };
    let check = at("send_check::check(");
    assert!(
        at("send_ledger::decide(") < check,
        "the key is decided first"
    );
    for later in [
        "resolve_secret(",
        "verify_topic_listed(",
        "verify_raw_payload_schema(",
    ] {
        assert!(check < at(later), "the check runs before {later}");
    }
}

/// Only the owner's Tauri command builds the owner's gate: `OwnerPress` cannot be made outside this module, and the
/// bridge's prepare goes through `send_prepare_for_ai`. This scan keeps the bridge off the owner's command too (spec
/// §1.2: the `CALL` check does not reach a spawned task): spacing, an alias or a group import does not hide a use.
#[test]
fn the_ai_bridge_never_builds_an_owner_gate() {
    fn sources(dir: &std::path::Path, out: &mut Vec<(std::path::PathBuf, String)>) {
        for entry in std::fs::read_dir(dir).unwrap() {
            let path = entry.unwrap().path();
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if path.is_dir() {
                sources(&path, out);
            } else if name.ends_with(".rs") && name != "tests.rs" && !name.ends_with("_tests.rs") {
                out.push((path.clone(), std::fs::read_to_string(&path).unwrap()));
            }
        }
    }
    let mut files = Vec::new();
    sources(
        &std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("src/ai_bridge"),
        &mut files,
    );
    assert!(
        files
            .iter()
            .any(|(path, _)| path.ends_with("tools/broker.rs")),
        "the scan reads the bridge's tools"
    );
    let mut as_is = 0;
    for (path, source) in &files {
        let code: String = source.split_whitespace().collect();
        for named in [
            "SendGate::Owner",
            "Owner(",
            "Owner{",
            "OwnerPress",
            "send_prepare_checked",
            "::broker_send_prepare",
            "{broker_send_prepare",
            ",broker_send_prepare",
        ] {
            assert!(!code.contains(named), "{path:?} names {named}");
        }
        // A call, however spaced; the tool descriptions' "broker_send_prepare (= your idempotencyKey)" is none.
        assert!(
            !code
                .match_indices("broker_send_prepare(")
                .any(|(at, call)| !code[at + call.len()..].starts_with('=')),
            "{path:?} calls the owner's prepare command"
        );
        as_is += code.matches("SendGate::AiAsIsFromCard(").count();
    }
    assert!(
        as_is <= 1,
        "only a held send's branch may build the card's as-is gate"
    );
}

// --- the real send, local Pulsar ---------------------------------------------------------------------

const ADMIN: &str = "http://localhost:8080";

struct Scratch {
    namespace: String,
    http: reqwest::Client,
}

impl Scratch {
    fn new() -> Self {
        let millis = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis();
        Self {
            namespace: format!("penguin-day4-b2-{}-{millis}", std::process::id()),
            http: reqwest::Client::new(),
        }
    }

    /// Every Admin URL this test sends is inside its own namespace.
    fn url(&self, kind: &str, rest: &str) -> String {
        assert!(matches!(kind, "namespaces" | "persistent"));
        assert!(self.namespace.starts_with("penguin-day4-b2-"));
        format!("{ADMIN}/admin/v2/{kind}/public/{}{rest}", self.namespace)
    }

    async fn call(&self, method: reqwest::Method, url: String) -> (u16, String) {
        let answer = self
            .http
            .request(method, &url)
            .send()
            .await
            .expect("admin reachable");
        let status = answer.status().as_u16();
        (status, answer.text().await.unwrap_or_default())
    }

    async fn create(&self, topic: &str) {
        let (status, body) = self
            .call(reqwest::Method::PUT, self.url("namespaces", ""))
            .await;
        assert_eq!(status, 204, "namespace: {body}");
        let (status, body) = self
            .call(
                reqwest::Method::PUT,
                self.url("persistent", &format!("/{topic}")),
            )
            .await;
        assert_eq!(status, 204, "topic: {body}");
    }

    /// Its topics, then the namespace (this broker refuses a forced namespace delete).
    async fn delete(&self) {
        let (status, body) = self
            .call(reqwest::Method::GET, self.url("namespaces", "/topics"))
            .await;
        assert_eq!(status, 200, "topics: {body}");
        let prefix = format!("persistent://public/{}/", self.namespace);
        for name in serde_json::from_str::<Vec<String>>(&body).unwrap() {
            let topic = name
                .strip_prefix(&prefix)
                .expect("a topic of this namespace");
            assert!(!topic.contains('/'));
            let (status, body) = self
                .call(
                    reqwest::Method::DELETE,
                    self.url("persistent", &format!("/{topic}?force=true")),
                )
                .await;
            assert_eq!(status, 204, "topic delete: {body}");
        }
        let (status, body) = self
            .call(reqwest::Method::DELETE, self.url("namespaces", ""))
            .await;
        assert_eq!(status, 204, "namespace delete: {body}");
        let (status, _) = self
            .call(reqwest::Method::GET, self.url("namespaces", ""))
            .await;
        assert_eq!(status, 404, "the namespace is gone");
    }

    async fn messages_in(&self, topic: &str) -> u64 {
        let (status, body) = self
            .call(
                reqwest::Method::GET,
                self.url("persistent", &format!("/{topic}/stats")),
            )
            .await;
        assert_eq!(status, 200, "stats: {body}");
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["msgInCounter"]
            .as_u64()
            .unwrap()
    }

    /// The newest entry's properties, as the broker holds them.
    async fn latest_properties(&self, topic: &str) -> String {
        let url = self.url(
            "persistent",
            &format!("/{topic}/examinemessage?initialPosition=latest&messagePosition=1"),
        );
        let answer = self.http.get(&url).send().await.expect("admin reachable");
        assert_eq!(answer.status().as_u16(), 200);
        answer
            .headers()
            .get("X-Pulsar-PROPERTY")
            .map(|value| value.to_str().unwrap_or_default().to_string())
            .unwrap_or_default()
    }
}

/// `send_prepare_in` then `send_execute_in` with the confirmation it gave: one press of Send.
async fn press(
    conn: &mut rusqlite::Connection,
    request: SendPrepareRequest,
    key: &str,
) -> (SendPrepareResponse, Option<SendExecuteResponse>) {
    // The per-connection send interval (`MIN_SEND_INTERVAL_MS`) between presses.
    tokio::time::sleep(Duration::from_millis(MIN_SEND_INTERVAL_MS as u64 + 50)).await;
    let prepared = send_prepare_in(conn, request, Some(key.into()), super::super::now_ms())
        .await
        .unwrap();
    let Some(token) = prepared.confirmation_token.clone() else {
        return (prepared, None);
    };
    let executed = send_execute_in(
        conn,
        SendExecuteRequest {
            request_id: prepared.request_id.clone(),
            confirmation_token: token,
        },
        super::super::now_ms(),
    )
    .await
    .unwrap();
    (prepared, Some(executed))
}

async fn live_body(scratch: &Scratch) {
    let namespace = format!("public/{}", scratch.namespace);
    scratch.create("orders").await;
    let mut conn = db_with(&connection(ADMIN), &namespace);
    let orders = || {
        draft(
            &scratch.namespace,
            "orders",
            r#"{"id":18446744073709551615,"note":"day4"}"#,
            vec![property(
                "traceparent",
                "00-abababababababababababababababab-cdcdcdcdcdcdcdcd-01",
            )],
        )
    };

    // One press: prepared, then sent, with the identity on the message.
    let (prepared, executed) = press(&mut conn, orders(), "live-key-1").await;
    let identity = prepared.identity.clone().unwrap();
    assert_eq!(identity.source, IdentitySource::Auto);
    let executed = executed.expect("a confirmation was issued");
    assert_eq!(
        executed.status,
        SendStatus::Accepted,
        "{:?}",
        executed.error
    );
    assert!(executed
        .message_id
        .as_deref()
        .unwrap()
        .starts_with("ledger="));
    assert_eq!(executed.sequence_id.as_deref(), Some("0"));
    assert_eq!(scratch.messages_in("orders").await, 1);
    let properties = scratch.latest_properties("orders").await;
    assert!(properties.contains(&identity.id), "{properties}");
    let row = send_ledger::get_row(&conn, "live-key-1", super::super::now_ms())
        .unwrap()
        .unwrap();
    assert_eq!(row.state, "ACKED");
    assert_eq!(row.sequence_id.as_deref(), Some("0"));
    assert_eq!(
        row.traceparent.as_deref(),
        Some("00-abababababababababababababababab-cdcdcdcdcdcdcdcd-01")
    );
    assert_eq!(row.message_id, executed.message_id);
    // No token on this connection: none was used.
    assert_eq!(row.token_version, None);

    // The same press again: answered with that row, nothing sent.
    let (replayed, executed) = press(&mut conn, orders(), "live-key-1").await;
    assert!(executed.is_none());
    assert_eq!(replayed.replay.unwrap().message_id, row.message_id);
    assert_eq!(scratch.messages_in("orders").await, 1);

    // Other bytes under that key: refused, nothing sent.
    let other = draft(&scratch.namespace, "orders", r#"{"id":2}"#, vec![]);
    let (conflict, executed) = press(&mut conn, other, "live-key-1").await;
    assert!(executed.is_none());
    assert_eq!(conflict.error.unwrap().code, "KEY_CONTENT_CONFLICT");
    assert_eq!(scratch.messages_in("orders").await, 1);

    // A person's own identity goes as typed.
    let mine = draft(
        &scratch.namespace,
        "orders",
        r#"{"id":3}"#,
        vec![property(IDENTITY, "mine-1")],
    );
    let (prepared, executed) = press(&mut conn, mine, "live-key-2").await;
    assert_eq!(prepared.identity.unwrap().source, IdentitySource::User);
    assert_eq!(executed.unwrap().status, SendStatus::Accepted);
    assert!(scratch.latest_properties("orders").await.contains("mine-1"));
    assert_eq!(scratch.messages_in("orders").await, 2);

    // A topic that is not there: refused before a producer opens, no ledger row, and the key is free.
    let missing = draft(&scratch.namespace, "missing", "{}", vec![]);
    let (refused, executed) = press(&mut conn, missing, "live-key-3").await;
    assert!(executed.is_none());
    assert_eq!(refused.error.unwrap().code, "topicNotFound");
    assert_eq!(send_ledger::get_row(&conn, "live-key-3", 0).unwrap(), None);
    let (prepared, executed) = press(
        &mut conn,
        draft(&scratch.namespace, "orders", r#"{"id":4}"#, vec![]),
        "live-key-3",
    )
    .await;
    assert!(prepared.error.is_none());
    assert_eq!(executed.unwrap().status, SendStatus::Accepted);
    assert_eq!(scratch.messages_in("orders").await, 3);

    // The ledger: newest first, filtered by topic; a sent row cannot be "resolved".
    let page = send_ledger::list(
        &conn,
        &send_ledger::SendLedgerQuery {
            topic: Some(format!("persistent://{namespace}/orders")),
            ..Default::default()
        },
        super::super::now_ms(),
    )
    .unwrap();
    let ids: Vec<_> = page
        .items
        .iter()
        .map(|row| row.request_id.as_str())
        .collect();
    assert_eq!(ids, ["live-key-3", "live-key-2", "live-key-1"]);
    assert!(send_ledger::resolve(&conn, "live-key-1", Resolution::Abandoned, 1).is_err());
}

#[test]
#[ignore = "needs the local Pulsar (localhost:8080 / 6650)"]
fn keyed_send_reaches_the_local_pulsar_once_per_key() {
    // The whole send path in a debug build is deeper than a test thread's stack: its own thread and runtime.
    std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(|| {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async {
                let scratch = Scratch::new();
                let outcome = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
                    live_body(&scratch),
                ))
                .await;
                // Deleted whatever happened above.
                scratch.delete().await;
                if let Err(panic) = outcome {
                    std::panic::resume_unwind(panic);
                }
            })
        })
        .unwrap()
        .join()
        .unwrap();
}

/// The shapes the page's adapter (`penguinBrokerSendApi.ts`) reads, as Rust writes them; its test reads this file.
#[tokio::test]
async fn the_send_answers_and_the_ledger_keep_their_wire_shape() {
    let identity = send_ledger::SentIdentity {
        id: "penguin-019a0000-0000-7000-8000-00000000000a".into(),
        source: IdentitySource::Auto,
    };
    let mut conn = db_with(&connection(NOWHERE), "public/default");
    sent_before(&conn, KEY, "accepted", r#"{"id":7}"#);
    send_ledger::put_sequence_id(&conn, KEY, 41).unwrap();
    // What Penguin's check found on that send, as the ledger keeps it: counts, never a place or a value.
    send_ledger::put_check(
        &conn,
        KEY,
        &CheckRecord {
            rules: vec![RuleCount {
                rule: "placeholder.angleWord".into(),
                kind: "body".into(),
                count: 1,
            }],
            as_is: false,
            warnings_acked: true,
            binding_digest: None,
        },
    )
    .unwrap();
    // A message the check refused: its findings, and the digest only the owner's go-on names.
    let blocked = send_prepare_in(
        &mut conn,
        orders(r#"{"id":"<新 UUID>","at":"<HH:mm>"}"#),
        Some("019a0000-0000-7000-8000-000000000003".into()),
        10,
    )
    .await
    .unwrap();
    let mut unknown = store::get_send_record(&conn, KEY).unwrap().unwrap();
    unknown.request_id = "019a0000-0000-7000-8000-000000000002".into();
    unknown.status = "unknownOutcome".into();
    unknown.message_id = None;
    unknown.created_at = 4;
    unknown.error_code = Some("unknownSendOutcome".into());
    unknown.error_message = Some("The broker receipt was not confirmed.".into());
    store::insert_send_record(&conn, &unknown).unwrap();
    send_ledger::put_identity(&conn, &unknown.request_id, &identity, None, Some(1)).unwrap();
    let page = send_ledger::list(&conn, &send_ledger::SendLedgerQuery::default(), 10).unwrap();
    let prepared = SendPrepareResponse {
        request_id: KEY.into(),
        status: SendStatus::AwaitingConfirmation,
        expires_at: Some(300_010),
        confirmation_token: Some("one-time-token".into()),
        preview: None,
        error: None,
        identity: Some(identity.clone()),
        replay: None,
        // A clean message: nothing found, and no contract bound to the topic.
        check: Some(SendCheck {
            notes: vec![Note::NoContract],
            ..SendCheck::default()
        }),
    };
    let replayed = SendPrepareResponse {
        status: SendStatus::Accepted,
        expires_at: None,
        confirmation_token: None,
        replay: send_ledger::get_row(&conn, KEY, 10).unwrap(),
        check: None,
        ..prepared.clone()
    };
    let refused = rejected_prepare(
        KEY.into(),
        error(
            "KEY_CONTENT_CONFLICT",
            send_ledger::KEY_CONTENT_CONFLICT,
            false,
            false,
        ),
    );
    let executed = SendExecuteResponse {
        request_id: KEY.into(),
        status: SendStatus::Accepted,
        started_at: Some(11),
        ended_at: Some(12),
        message_id: Some("ledger=18446744073709551615;entry=7;partition=-1;batchIndex=-1;batchSize=-1;ackSet=;firstChunk=".into()),
        partition: None,
        producer_name: Some(producer_name(KEY)),
        close_confirmed: Some(true),
        error: None,
        sequence_id: Some("41".into()),
    };
    let mut unknown_answer = rejected_execute(
        KEY.into(),
        binary_error(BinaryError::UnknownOutcome("late")),
    );
    unknown_answer.status = SendStatus::UnknownOutcome;
    unknown_answer.ended_at = Some(12);
    let resolved =
        send_ledger::resolve(&conn, &unknown.request_id, Resolution::Abandoned, 20).unwrap();
    let mut golden = serde_json::json!({
        "prepared": prepared,
        "replayed": replayed,
        "refused": refused,
        "blocked": blocked,
        "executed": executed,
        "unknown": unknown_answer,
        "page": page,
        "resolved": resolved,
    });
    // The session part of a producer name differs per run.
    for at in ["/executed/producerName", "/replayed/replay/producerName"] {
        *golden.pointer_mut(at).unwrap() =
            serde_json::json!("penguin-panel-<session>-019a0000-0000-7000-8000-000000000001");
    }
    for item in golden["page"]["items"].as_array_mut().unwrap() {
        item["producerName"] = serde_json::json!("penguin-panel-<session>");
    }
    golden["resolved"]["producerName"] = serde_json::json!("penguin-panel-<session>");
    crate::broker::wire_golden::assert_golden("send-ledger.wire.json", &golden);
}

/// Linkage item 3 on the local Pulsar: a topic with one partition, in a scratch namespace of its own (created first,
/// deleted after). The send records partition 0 and marks its partition as kept, and 讯息去向 says partition 0.
#[test]
#[ignore = "needs the local Pulsar (localhost:8080 / 6650)"]
fn a_send_to_a_one_partition_topic_records_partition_zero_on_the_local_pulsar() {
    std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(|| {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async {
                let scratch = Scratch::new();
                let outcome = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(async {
                    let (status, body) = scratch.call(reqwest::Method::PUT, scratch.url("namespaces", "")).await;
                    assert_eq!(status, 204, "namespace: {body}");
                    let created = scratch
                        .http
                        .put(scratch.url("persistent", "/single/partitions"))
                        .header("content-type", "application/json")
                        .body("1")
                        .send()
                        .await
                        .expect("admin reachable");
                    assert_eq!(created.status().as_u16(), 204, "one-partition topic");
                    let namespace = format!("public/{}", scratch.namespace);
                    let mut conn = db_with(&connection(ADMIN), &namespace);
                    let (_, executed) = press(&mut conn, draft(&scratch.namespace, "single", r#"{"n":1}"#, Vec::new()), "live-one-partition").await;
                    let executed = executed.expect("a confirmation was issued");
                    assert_eq!(executed.status, SendStatus::Accepted, "{:?}", executed.error);
                    assert_eq!(executed.partition, Some(0), "the one partition is partition 0");
                    let row = send_ledger::get_row(&conn, "live-one-partition", super::super::now_ms()).unwrap().unwrap();
                    assert_eq!((row.partition, row.partition_recorded), (Some(0), true));
                    let steps = crate::broker::journey::steps(&row, &crate::broker::journey::SubsRead::NotRead("topicNotLoaded"), None, &[], None);
                    assert_eq!(steps[1].facts["partition"], 0, "{:?}", steps[1]);
                }))
                .await;
                // The partitioned topic first (a partition cannot be deleted by itself), then the namespace.
                let _ = scratch.call(reqwest::Method::DELETE, scratch.url("persistent", "/single/partitions?force=true")).await;
                scratch.delete().await;
                if let Err(panic) = outcome {
                    std::panic::resume_unwind(panic);
                }
            })
        })
        .unwrap()
        .join()
        .unwrap();
}
