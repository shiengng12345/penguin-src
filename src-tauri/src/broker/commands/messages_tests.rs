//! The messages view over a scripted Admin double: what it asks, what it
//! never asks (no peek route, no request naming a subscription), and how each
//! answer is worded.

use super::*;
use crate::broker::ports::PartitionedStatsMode;
use std::sync::Mutex;

/// Answers the message reads from a script and records every request.
/// A scripted broker answer: status, headers, body.
type Answer = (u16, Vec<(String, String)>, Vec<u8>);
/// One scripted entry: its (ledger, entry) id and the answer for it.
type ScriptedEntry = ((u64, u64), u16, Vec<(String, String)>, Vec<u8>);

#[derive(Default)]
struct Scripted {
    calls: Mutex<Vec<String>>,
    examine: Option<Answer>,
    entries: Vec<ScriptedEntry>,
    internal: Option<serde_json::Value>,
    partitions: Option<u64>,
}

fn fail(what: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::NotSupportedHere,
        message: format!("{what} is not scripted"),
        retryable: false,
    }
}

impl Scripted {
    fn note(&self, call: String) {
        self.calls.lock().unwrap().push(call);
    }
    fn calls(&self) -> Vec<String> {
        self.calls.lock().unwrap().clone()
    }
}

#[async_trait::async_trait]
impl BrokerAdmin for Scripted {
    async fn examine_message(
        &self,
        _topic: &TopicRef,
        latest: bool,
        position: u32,
    ) -> Result<EntryResponse, BrokerError> {
        self.note(format!(
            "examine {} {position}",
            if latest { "latest" } else { "earliest" }
        ));
        let (status, headers, body) = self.examine.clone().ok_or_else(|| fail("examine"))?;
        Ok(EntryResponse {
            status,
            headers,
            body,
            capped: None,
        })
    }
    async fn get_ledger_entry(
        &self,
        _topic: &TopicRef,
        ledger: u64,
        entry: u64,
    ) -> Result<EntryResponse, BrokerError> {
        self.note(format!("entry {ledger}:{entry}"));
        let (_, status, headers, body) = self
            .entries
            .iter()
            .find(|(at, ..)| *at == (ledger, entry))
            .cloned()
            .ok_or_else(|| fail("entry"))?;
        Ok(EntryResponse {
            status,
            headers,
            body,
            capped: None,
        })
    }
    async fn get_topic_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.note("internalStats".to_string());
        self.internal.clone().ok_or_else(|| fail("internalStats"))
    }
    async fn get_topic_partition_metadata(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.note("partitions".to_string());
        Ok(serde_json::json!({ "partitions": self.partitions.ok_or_else(|| fail("partitions"))? }))
    }
    async fn broker_version(&self) -> Result<String, BrokerError> {
        Err(fail("version"))
    }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> {
        Err(fail("clusters"))
    }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> {
        Err(fail("tenants"))
    }
    async fn list_namespaces(&self, _tenant: &str) -> Result<Vec<String>, BrokerError> {
        Err(fail("namespaces"))
    }
    async fn list_topics(&self, _t: &str, _n: &str) -> Result<Vec<String>, BrokerError> {
        Err(fail("topics"))
    }
    async fn list_partitioned_topics(
        &self,
        _t: &str,
        _n: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail("partitioned"))
    }
    async fn list_non_persistent_topics(
        &self,
        _t: &str,
        _n: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(fail("np"))
    }
    async fn get_topic_stats(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Err(fail("stats"))
    }
    async fn get_topic_partitioned_stats(
        &self,
        _topic: &TopicRef,
        _mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail("pstats"))
    }
    async fn get_latest_schema(&self, _topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        Err(fail("schema"))
    }
    async fn get_schema_version(
        &self,
        _topic: &TopicRef,
        _v: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail("schema"))
    }
    async fn get_namespace_retention(
        &self,
        _t: &str,
        _n: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail("retention"))
    }
    async fn get_namespace_message_ttl(
        &self,
        _t: &str,
        _n: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail("ttl"))
    }
    async fn get_namespace_backlog_quota_map(
        &self,
        _t: &str,
        _n: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(fail("quota"))
    }
}

fn topic() -> TopicRef {
    TopicRef {
        tenant: "shop".into(),
        namespace: "orders".into(),
        topic: "created".into(),
        persistent: true,
    }
}

fn headers(pairs: &[(&str, &str)]) -> Vec<(String, String)> {
    pairs
        .iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

fn examine(read_body: &[u8], extra: &[(&str, &str)]) -> Scripted {
    let mut all = vec![
        ("x-pulsar-message-id", "118:7"),
        ("x-pulsar-publish-time", "2026-11-01T02:26:40.000Z"),
        ("x-pulsar-producer-name", "qat-1"),
    ];
    all.extend_from_slice(extra);
    Scripted {
        examine: Some((200, headers(&all), read_body.to_vec())),
        ..Scripted::default()
    }
}

const EARLIEST_1: ViewRead = ViewRead::Examine {
    from: ViewFrom::Earliest,
    position: 1,
};

async fn view(admin: &Scripted, read: &ViewRead, rules: &[MaskRule], reveal: bool) -> ViewAnswer {
    view_with(admin, &topic(), false, read, rules, reveal)
        .await
        .unwrap()
}

#[tokio::test]
async fn a_json_message_keeps_every_digit_and_its_spelling() {
    let body = br#"{"id":18446744073709551615,"amount":1.10,"tenant":"shop"}"#;
    let admin = examine(
        body,
        &[(
            "x-pulsar-property",
            r#"{"tenant":"shop","traceparent":"00-ab"}"#,
        )],
    );
    let answer = view(&admin, &EARLIEST_1, &[], false).await;
    assert_eq!(answer.result, "ENTRY");
    let entry = answer.entry.clone().unwrap();
    assert_eq!(entry.entry_id.as_deref(), Some("118:7"));
    assert_eq!(entry.producer_name.as_deref(), Some("qat-1"));
    assert_eq!(entry.properties.len(), 2);
    let message = &entry.messages[0];
    assert_eq!(
        message.body,
        BodyAnswer::Json {
            text: String::from_utf8(body.to_vec()).unwrap()
        }
    );
    assert_eq!(message.size, body.len() as u64);
    assert_eq!(message.sha256.len(), 64);
    assert_eq!(admin.calls(), vec!["examine earliest 1"]);
    // The wire text of the answer keeps the digits too (Rule 1: no Value round trip).
    let wire = serde_json::to_string(&answer).unwrap();
    assert!(wire.contains("18446744073709551615"), "{wire}");
}

#[tokio::test]
async fn masking_rules_hide_matching_values_in_the_body_and_the_properties() {
    let body = br#"{"user":{"Password":"hunter2","name":"ann"},"list":[{"accessToken":42}]}"#;
    let admin = examine(
        body,
        &[("x-pulsar-property", r#"{"password":"p","trace":"abc"}"#)],
    );
    let rules = vec![
        MaskRule::Exact {
            exact: "password".into(),
        },
        MaskRule::Contains {
            contains: "token".into(),
        },
    ];
    let entry = view(&admin, &EARLIEST_1, &rules, false)
        .await
        .entry
        .unwrap();
    let BodyAnswer::Json { text } = &entry.messages[0].body else {
        panic!("json")
    };
    assert!(!text.contains("hunter2") && !text.contains("42"), "{text}");
    assert!(text.contains(r#""name":"ann""#), "{text}");
    assert!(text.contains(r#""Password":"***""#), "{text}");
    let password = entry
        .properties
        .iter()
        .find(|p| p.key == "password")
        .unwrap();
    assert_eq!(password.value, MASKED);
    assert_eq!(
        entry
            .properties
            .iter()
            .find(|p| p.key == "trace")
            .unwrap()
            .value,
        "abc"
    );
}

#[tokio::test]
async fn an_opaque_body_shows_its_size_and_hex_only_when_asked_and_never_a_credential_text() {
    let admin = examine(&[0xde, 0xad, 0xbe, 0xef], &[]);
    let hidden = view(&admin, &EARLIEST_1, &[], false).await.entry.unwrap();
    assert_eq!(
        hidden.messages[0].body,
        BodyAnswer::Opaque {
            size: 4,
            hex: None,
            withheld: false
        }
    );
    let shown = view(&admin, &EARLIEST_1, &[], true).await.entry.unwrap();
    assert_eq!(
        shown.messages[0].body,
        BodyAnswer::Opaque {
            size: 4,
            hex: Some("deadbeef".into()),
            withheld: false
        }
    );
    let secret = examine(b"the password is hunter2", &[]);
    let withheld = view(&secret, &EARLIEST_1, &[], true).await.entry.unwrap();
    assert_eq!(
        withheld.messages[0].body,
        BodyAnswer::Opaque {
            size: 23,
            hex: None,
            withheld: true
        }
    );
}

#[tokio::test]
async fn a_batch_is_split_with_each_messages_key_and_properties() {
    let mut frame = Vec::new();
    for (key, payload) in [("k1", &b"{\"n\":1}"[..]), ("k2", &b"{\"n\":2}"[..])] {
        let kv = [&[0x0A, 1][..], b"a", &[0x12, 1][..], b"b"].concat();
        let meta = [
            &[0x0A, kv.len() as u8][..],
            &kv,
            &[0x12, 2][..],
            key.as_bytes(),
            &[0x18, payload.len() as u8][..],
        ]
        .concat();
        frame.extend_from_slice(&(meta.len() as u32).to_be_bytes());
        frame.extend_from_slice(&meta);
        frame.extend_from_slice(payload);
    }
    let admin = examine(&frame, &[("x-pulsar-num-batch-message", "2")]);
    let entry = view(&admin, &EARLIEST_1, &[], false).await.entry.unwrap();
    assert_eq!(entry.messages.len(), 2);
    assert_eq!(entry.messages[1].index, 1);
    assert_eq!(entry.messages[1].key.as_deref(), Some("k2"));
    assert_eq!(
        entry.messages[1].properties,
        vec![KeyValue {
            key: "a".into(),
            value: "b".into()
        }]
    );
    assert_eq!(
        entry.messages[1].body,
        BodyAnswer::Json {
            text: "{\"n\":2}".into()
        }
    );
    assert!(entry.limits.is_empty());
}

#[tokio::test]
async fn a_still_compressed_encrypted_or_chunked_entry_says_so_beside_its_size() {
    let compressed = examine(
        b"xx",
        &[
            ("x-pulsar-compression", "LZ4"),
            ("x-pulsar-uncompressed-size", "40"),
        ],
    );
    let entry = view(&compressed, &EARLIEST_1, &[], false)
        .await
        .entry
        .unwrap();
    assert_eq!(
        entry.limits,
        vec![serde_json::json!({"kind": "unknown_compression"})]
    );
    // Decoded by the broker already: the declared size is the body's own.
    let decoded = examine(
        b"{\"a\":1}",
        &[
            ("x-pulsar-compression", "ZLIB"),
            ("x-pulsar-uncompressed-size", "7"),
        ],
    );
    assert!(view(&decoded, &EARLIEST_1, &[], false)
        .await
        .entry
        .unwrap()
        .limits
        .is_empty());
    let encrypted = examine(b"zz", &[("x-pulsar-is-encrypted", "true")]);
    assert_eq!(
        view(&encrypted, &EARLIEST_1, &[], false)
            .await
            .entry
            .unwrap()
            .limits[0]["kind"],
        "encrypted"
    );
    let chunk = examine(
        b"zz",
        &[
            ("x-pulsar-num-chunks-from-msg", "3"),
            ("x-pulsar-chunk-id", "1"),
        ],
    );
    assert_eq!(
        view(&chunk, &EARLIEST_1, &[], false)
            .await
            .entry
            .unwrap()
            .limits[0],
        serde_json::json!({"kind": "chunk", "chunk_id": 1, "chunks": 3})
    );
}

#[tokio::test]
async fn nothing_there_is_said_as_not_found_never_as_an_empty_entry() {
    for status in [404, 412] {
        let admin = Scripted {
            examine: Some((status, vec![], vec![])),
            ..Scripted::default()
        };
        assert_eq!(
            view(&admin, &EARLIEST_1, &[], false).await.result,
            "NOT_FOUND",
            "{status}"
        );
    }
    let refused = Scripted {
        examine: Some((405, vec![], vec![])),
        ..Scripted::default()
    };
    assert_eq!(
        view(&refused, &EARLIEST_1, &[], false).await.result,
        "UNSUPPORTED"
    );
    // A status that is neither an entry nor "nothing there" is a failure the page says, never an empty result.
    for status in [202, 206, 500] {
        let odd = Scripted {
            examine: Some((status, vec![], vec![])),
            ..Scripted::default()
        };
        let error = view_with(&odd, &topic(), false, &EARLIEST_1, &[], false)
            .await
            .unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::MalformedResponse, "{status}");
        assert!(error.message.contains(&format!("HTTP {status}")), "{}", error.message);
    }
}

#[tokio::test]
async fn position_zero_and_non_persistent_topics_are_answered_before_any_request() {
    let admin = Scripted::default();
    assert!(view_with(
        &admin,
        &topic(),
        false,
        &ViewRead::Examine {
            from: ViewFrom::Latest,
            position: 0
        },
        &[],
        false
    )
    .await
    .is_err());
    let np = TopicRef {
        persistent: false,
        ..topic()
    };
    let answer = view_with(&admin, &np, false, &EARLIEST_1, &[], false)
        .await
        .unwrap();
    assert_eq!(answer.result, "UNSUPPORTED");
    assert!(admin.calls().is_empty());
}

#[tokio::test]
async fn a_partitioned_parent_lists_its_partitions_and_reads_none() {
    let admin = Scripted {
        partitions: Some(3),
        ..Scripted::default()
    };
    let answer = view_with(&admin, &topic(), true, &EARLIEST_1, &[], false)
        .await
        .unwrap();
    assert_eq!(answer.result, "EXPAND_BY_PARTITION");
    assert_eq!(answer.partitions_total, Some(3));
    assert_eq!(
        answer.partitions[2],
        "persistent://shop/orders/created-partition-2"
    );
    assert_eq!(admin.calls(), vec!["partitions"]);
}

fn internal(mark_delete: &str, deleted: &str) -> serde_json::Value {
    serde_json::json!({
        "lastConfirmedEntry": "36:4",
        "ledgers": [{"ledgerId": 35, "entries": 5}, {"ledgerId": 36, "entries": 0}],
        "cursors": {"biz": {"markDeletePosition": mark_delete, "individuallyDeletedMessages": deleted}},
    })
}

fn entry_at(ledger: u64, entry: u64) -> ScriptedEntry {
    let id = format!("{ledger}:{entry}");
    (
        (ledger, entry),
        200,
        headers(&[("x-pulsar-message-id", id.as_str())]),
        b"{}".to_vec(),
    )
}

#[tokio::test]
async fn peek_walks_the_cursor_from_internal_stats_and_reads_by_ledger_entry_only() {
    // 35:0 and 35:2 acknowledged: unacknowledged are 35:1, 35:3, 35:4, then ledger 36.
    let admin = Scripted {
        internal: Some(internal("35:0", "[(35:1..35:2]]")),
        entries: vec![entry_at(35, 1), entry_at(35, 3), entry_at(36, 0)],
        ..Scripted::default()
    };
    let second = ViewRead::Peek {
        subscription: "biz".into(),
        position: 2,
    };
    // 35:1 is acknowledged individually ((35:1..35:2] covers 35:2 only): 2nd unacked is 35:3.
    let answer = view(&admin, &second, &[], false).await;
    assert_eq!(answer.entry.unwrap().entry_id.as_deref(), Some("35:3"));
    let fourth = ViewRead::Peek {
        subscription: "biz".into(),
        position: 4,
    };
    assert_eq!(
        view(&admin, &fourth, &[], false)
            .await
            .entry
            .unwrap()
            .entry_id
            .as_deref(),
        Some("36:0")
    );
    for call in admin.calls() {
        assert!(
            call == "internalStats" || call.starts_with("entry "),
            "{call}"
        );
    }
}

#[tokio::test]
async fn peek_on_a_missing_subscription_requests_nothing_that_names_it() {
    let admin = Scripted {
        internal: Some(internal("35:0", "[]")),
        ..Scripted::default()
    };
    let answer = view(
        &admin,
        &ViewRead::Peek {
            subscription: "ghost".into(),
            position: 1,
        },
        &[],
        false,
    )
    .await;
    assert_eq!(answer.result, "NO_SUCH_SUBSCRIPTION");
    assert_eq!(answer.subscription.as_deref(), Some("ghost"));
    assert_eq!(admin.calls(), vec!["internalStats"]);
}

#[tokio::test]
async fn peek_past_the_last_unacknowledged_entry_is_not_found() {
    let admin = Scripted {
        internal: Some(internal("36:4", "[]")),
        ..Scripted::default()
    };
    let answer = view(
        &admin,
        &ViewRead::Peek {
            subscription: "biz".into(),
            position: 1,
        },
        &[],
        false,
    )
    .await;
    assert_eq!(answer.result, "NOT_FOUND");
    assert_eq!(admin.calls(), vec!["internalStats"]);
}

#[tokio::test]
async fn peek_refuses_an_entry_the_broker_answered_for_another_position() {
    let mut wrong = entry_at(35, 1);
    wrong.2 = headers(&[("x-pulsar-message-id", "35:2")]);
    let admin = Scripted {
        internal: Some(internal("35:0", "[]")),
        entries: vec![wrong],
        ..Scripted::default()
    };
    let read = ViewRead::Peek {
        subscription: "biz".into(),
        position: 1,
    };
    assert!(view_with(&admin, &topic(), false, &read, &[], false)
        .await
        .is_err());
}

#[test]
fn deleted_ranges_parse_the_brokers_text_and_refuse_anything_else() {
    assert_eq!(deleted_ranges("[]"), Some(vec![]));
    assert_eq!(
        deleted_ranges("[(3:1..3:4], (5:7..5:9]]"),
        Some(vec![((3, 1), (3, 4)), ((5, 7), (5, 9))])
    );
    assert_eq!(deleted_ranges("nonsense"), None);
}

#[test]
fn the_gate_takes_an_opened_topic_or_a_partition_of_an_opened_partitioned_one() {
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let parent = "persistent://shop/orders/created";
    assert!(opened_gate(&registry, &session, "c1", 1, parent).is_err());
    registry
        .mark_opened(&session, "c1", 1, parent, true)
        .unwrap();
    assert_eq!(
        opened_gate(&registry, &session, "c1", 1, parent).ok(),
        Some(true)
    );
    assert_eq!(
        opened_gate(
            &registry,
            &session,
            "c1",
            1,
            &format!("{parent}-partition-2")
        )
        .ok(),
        Some(false)
    );
    // Another connection's session, or a newer configuration, opens nothing.
    assert!(opened_gate(&registry, &session, "c1", 2, parent).is_err());
    assert!(opened_gate(
        &registry,
        &session,
        "c1",
        1,
        "persistent://shop/orders/other"
    )
    .is_err());
    let plain = "persistent://shop/orders/plain";
    registry
        .mark_opened(&session, "c1", 1, plain, false)
        .unwrap();
    assert!(opened_gate(
        &registry,
        &session,
        "c1",
        1,
        &format!("{plain}-partition-0")
    )
    .is_err());
}

#[test]
fn the_request_text_is_strict_and_keeps_a_long_ledger_id() {
    let input: ViewInput = serde_json::from_str(
        r#"{"connection_id":"c1","session_id":"s","tenant":"shop","namespace":"orders","topic":"created","persistent":true,
            "read":{"kind":"ledger_entry","ledger_id":18446744073709551615,"entry_id":7}}"#,
    )
    .unwrap();
    assert_eq!(
        input.read,
        ViewRead::LedgerEntry {
            ledger_id: u64::MAX,
            entry_id: 7
        }
    );
    assert!(serde_json::from_str::<ViewInput>(r#"{"connection_id":"c1","extra":1}"#).is_err());
    assert!(serde_json::from_str::<ViewRead>(
        r#"{"kind":"peek","subscription":"s","position":1,"create":true}"#
    )
    .is_err());
}

#[tokio::test]
async fn peek_is_bounded_by_the_position_asked_never_by_the_backlog() {
    // Two billion entries, nearly all acknowledged as one range: the walk passes the range in one step.
    let stats = serde_json::json!({
        "lastConfirmedEntry": "35:1999999999",
        "ledgers": [{ "ledgerId": 35, "entries": 2_000_000_000_i64 }],
        "cursors": { "biz": { "markDeletePosition": "35:0", "individuallyDeletedMessages": "[(35:0..35:1999999990]]" } },
    });
    assert_eq!(
        unacknowledged_position(&stats, "biz", 1).unwrap(),
        Unacknowledged::At(35, 1_999_999_991)
    );
    // A position past examine's limit is refused before anything is asked.
    let admin = Scripted::default();
    let far = ViewRead::Peek {
        subscription: "biz".into(),
        position: crate::broker::observe::EXAMINE_MAX_POSITION + 1,
    };
    let error = view_with(&admin, &topic(), false, &far, &[], false).await.unwrap_err();
    assert!(error.message.contains("at most"), "{}", error.message);
    assert!(admin.calls().is_empty());
}
