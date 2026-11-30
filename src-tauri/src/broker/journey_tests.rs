use super::*;
use crate::broker::commands::{BodyAnswer, EntryAnswer, KeyValue, MessageAnswer};
use crate::broker::queue::{ProgressReason, ProgressState, SubscriptionProgressDto};
use crate::broker::send_ledger::{self, SendLedgerRow};

fn row(state: &str) -> SendLedgerRow {
    SendLedgerRow {
        request_id: "r1".into(),
        state: state.into(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: "persistent://t/ns/orders".into(),
        payload_length: 12,
        payload_sha256: "d".repeat(64),
        message_id: (state == "ACKED").then(|| "ledger=9;entry=4;partition=-1;batchIndex=-1".into()),
        partition: (state == "ACKED").then_some(0),
        producer_name: Some("penguin-panel-r1".into()),
        sequence_id: None,
        token_version: None,
        error_code: None,
        error_message: None,
        identity: None,
        traceparent: None,
        resolution: None,
        created_at: 1_764_338_020_000,
        updated_at: 1_764_338_021_000,
        check: None,
        partition_recorded: state == "ACKED",
    }
}

fn sub(name: &str, state: ProgressState, reason: Option<ProgressReason>) -> SubscriptionProgressDto {
    SubscriptionProgressDto {
        subscription: name.into(),
        state,
        proven: matches!(state, ProgressState::Read | ProgressState::Delivered),
        ahead_estimate: (state == ProgressState::Waiting).then_some(3),
        reason,
    }
}

fn of(row: &SendLedgerRow, subs: SubsRead, dead: Option<&DeadLetterRecord>, verified: Option<&VerifyRecord>) -> Vec<Step> {
    steps(row, &subs, dead, &[], verified)
}

fn states(steps: &[Step]) -> Vec<(StepName, StepState)> {
    steps.iter().map(|s| (s.step, s.state)).collect()
}

/// The journey ends at the dead-letter topic, in this order, and nothing beyond it is claimed.
#[test]
fn the_journey_has_four_steps_ending_at_the_dead_letter_topic() {
    let steps = of(&row("ACKED"), SubsRead::NotRead("topicNotLoaded"), None, None);
    assert_eq!(
        steps.iter().map(|s| s.step).collect::<Vec<_>>(),
        [StepName::Check, StepName::BrokerAck, StepName::Subscriptions, StepName::DeadLetter]
    );
}

/// A receipt alone proves the broker has it: every later step stays 未确认 with its reason.
#[test]
fn only_a_broker_ack_leaves_every_later_step_unconfirmed() {
    let steps = of(&row("ACKED"), SubsRead::NotRead("topicNotLoaded"), None, None);
    assert_eq!(
        states(&steps),
        [
            (StepName::Check, StepState::NotApplicable),
            (StepName::BrokerAck, StepState::Verified),
            (StepName::Subscriptions, StepState::Unconfirmed),
            (StepName::DeadLetter, StepState::Unconfirmed),
        ]
    );
    assert_eq!(steps[0].reason, "noCheckRecord");
    assert_eq!(steps[2].reason, "topicNotLoaded");
    assert_eq!(steps[3].reason, "noDeadLetterTopic");
    assert_eq!(steps[1].at, Some(1_764_338_021_000));
    assert_eq!(steps[1].at_text.as_deref(), Some("2025-11-28 21:53:41 MYT"));
}

#[test]
fn a_not_sent_row_marks_later_steps_not_applicable() {
    let steps = of(&row("NOT_SENT"), SubsRead::NoMessage, None, None);
    for step in &steps[1..] {
        assert_eq!((step.state, step.reason), (StepState::NotApplicable, "notSent"), "{step:?}");
    }
    assert!(actions(&row("NOT_SENT")).is_empty(), "nothing to check on a send that never left");
}

/// An UNKNOWN is only ever looked at: its one action reads, and a read that finds it changes nothing the person
/// decides (the row stays UNKNOWN, its resolution stays empty).
#[test]
fn an_unknown_send_is_never_resolved_or_resent_by_the_journey() {
    let unknown = row("UNKNOWN");
    assert_eq!(actions(&unknown), ["verify"]);
    let steps = of(&unknown, SubsRead::NoMessage, None, None);
    assert!(steps[1..].iter().all(|s| s.state == StepState::Unconfirmed), "{steps:?}");
    assert_eq!(steps[1].reason, "outcomeUnknown");
    assert_eq!(steps[2].reason, "noMessageId");

    let found = VerifyRecord { found: true, message_id: Some("9:4".into()), partition: Some(0), read: 3, complete: false, at: 5 };
    let steps = of(&unknown, SubsRead::NotRead("topicNotLoaded"), None, Some(&found));
    assert_eq!((steps[1].state, steps[1].reason), (StepState::Verified, "foundByVerify"));
    assert_eq!(steps[1].facts["conflict"], false);
    let abandoned = SendLedgerRow { resolution: Some("ABANDONED".into()), ..unknown.clone() };
    assert_eq!(of(&abandoned, SubsRead::NoMessage, None, Some(&found))[1].facts["conflict"], true);

    let missed = VerifyRecord { found: false, message_id: None, partition: None, read: 100, complete: false, at: 5 };
    let steps = of(&unknown, SubsRead::NoMessage, None, Some(&missed));
    assert_eq!((steps[1].state, steps[1].reason), (StepState::Unconfirmed, "verifyNotFound"));
}

/// The ledger keeps the found receipt in its own column and never touches the person's decision.
#[test]
fn a_verify_record_leaves_the_state_and_the_decision_alone() {
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    let record = crate::broker::store::SendRecordRow {
        request_id: "u1".into(),
        status: "unknownOutcome".into(),
        connection_id: "c1".into(),
        config_version: 1,
        tenant: "t".into(),
        namespace: "ns".into(),
        topic: "orders".into(),
        persistent: true,
        payload_encoding: "json".into(),
        payload_length: 2,
        payload_sha256: "d".repeat(64),
        request_fingerprint: "fp".into(),
        producer_name: Some("penguin-panel-u1".into()),
        created_at: 1,
        ..Default::default()
    };
    crate::broker::store::insert_send_record(&conn, &record).unwrap();
    let found = VerifyRecord { found: true, message_id: Some("9:4".into()), partition: Some(0), read: 1, complete: false, at: 2 };
    send_ledger::put_verified(&conn, "u1", &found).unwrap();
    let dead = DeadLetterRecord { topics: vec!["persistent://t/ns/orders.dlq".into()], read: 2, complete: true, matched: 1, at: 3, error: None };
    send_ledger::put_dead_letter(&conn, "u1", &dead).unwrap();
    let row = send_ledger::get_row(&conn, "u1", 10).unwrap().unwrap();
    assert_eq!((row.state.as_str(), row.resolution.as_deref()), ("UNKNOWN", None));
    let extras = send_ledger::get(&conn, "u1").unwrap();
    assert_eq!((extras.verified, extras.dead_letter), (Some(found), Some(dead)));
}

/// An old row's missing partition is said as such, never guessed as 0; a row written after the fix says it was kept.
#[test]
fn an_old_row_says_its_partition_was_not_recorded() {
    let old = SendLedgerRow { partition: None, partition_recorded: false, ..row("ACKED") };
    let ack = &of(&old, SubsRead::NotRead("topicNotLoaded"), None, None)[1];
    assert_eq!(ack.facts["partition"], serde_json::Value::Null);
    assert_eq!(ack.facts["partitionRecorded"], false);
    assert_eq!((ack.facts["ledger"].as_i64(), ack.facts["entry"].as_i64()), (Some(9), Some(4)));

    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    let record = crate::broker::store::SendRecordRow {
        request_id: "a1".into(),
        status: "accepted".into(),
        connection_id: "c1".into(),
        tenant: "t".into(),
        namespace: "ns".into(),
        topic: "orders".into(),
        persistent: true,
        payload_sha256: "d".repeat(64),
        producer_name: Some("penguin-panel-a1".into()),
        message_id: Some("ledger=9;entry=4;partition=-1".into()),
        ..Default::default()
    };
    crate::broker::store::insert_send_record(&conn, &record).unwrap();
    send_ledger::put_identity(&conn, "a1", &send_ledger::SentIdentity { id: "penguin-x".into(), source: send_ledger::IdentitySource::Auto }, None, None).unwrap();
    assert!(!send_ledger::get_row(&conn, "a1", 5).unwrap().unwrap().partition_recorded, "an old receipt");
    send_ledger::put_sequence_id(&conn, "a1", 7).unwrap();
    assert!(send_ledger::get_row(&conn, "a1", 5).unwrap().unwrap().partition_recorded, "a receipt the fixed path wrote");
}

/// Each subscription says only what its cursor proves: read, handed out and waiting are facts; past it without proof
/// (skipped, cleared, expired) is 未确认.
#[test]
fn each_subscription_says_only_what_its_cursor_proves() {
    let read = SubsRead::Read {
        subscriptions: vec![sub("audit", ProgressState::Read, None), sub("lark", ProgressState::Waiting, None)],
        reason: None,
        at: 7,
    };
    let step = &of(&row("ACKED"), read, None, None)[2];
    assert_eq!((step.state, step.reason), (StepState::Verified, "cursorsRead"));
    assert_eq!(step.parts.iter().map(|p| (p.name.as_str(), p.state, p.reason.as_str())).collect::<Vec<_>>(), [
        ("audit", StepState::Verified, "read"),
        ("lark", StepState::Verified, "waiting"),
    ]);
    assert_eq!(step.parts[1].ahead_estimate, Some(3));

    let passed = SubsRead::Read {
        subscriptions: vec![sub("audit", ProgressState::Passed, Some(ProgressReason::NoBaseline))],
        reason: None,
        at: 7,
    };
    let step = &of(&row("ACKED"), passed, None, None)[2];
    assert_eq!((step.state, step.reason), (StepState::Unconfirmed, "notAllProven"));
    assert_eq!((step.parts[0].state, step.parts[0].reason.as_str()), (StepState::Unconfirmed, "passed"));

    let trimmed = SubsRead::Read { subscriptions: vec![sub("audit", ProgressState::Unknown, None)], reason: Some(ProgressReason::LedgerTrimmed), at: 7 };
    let step = &of(&row("ACKED"), trimmed, None, None)[2];
    assert_eq!((step.state, step.reason), (StepState::Unconfirmed, "ledgerTrimmed"));

    let none = SubsRead::Read { subscriptions: vec![], reason: None, at: 7 };
    assert_eq!(of(&row("ACKED"), none, None, None)[2].state, StepState::NotApplicable);
}

/// The dead-letter step: found and a complete scan without it are facts; a partial scan never reads as done.
#[test]
fn a_partial_dead_letter_scan_does_not_read_as_done() {
    let base = DeadLetterRecord { topics: vec!["persistent://t/ns/orders.dlq".into()], read: 2, complete: true, matched: 1, at: 9, error: None };
    let step = &of(&row("ACKED"), SubsRead::NotRead("topicNotLoaded"), Some(&base), None)[3];
    assert_eq!((step.state, step.reason), (StepState::Verified, "inDeadLetter"));
    let clean = DeadLetterRecord { matched: 0, ..base.clone() };
    assert_eq!(of(&row("ACKED"), SubsRead::NoMessage, Some(&clean), None)[3].reason, "notInDeadLetter");
    let partial = DeadLetterRecord { matched: 0, complete: false, read: 200, ..base.clone() };
    let step = &of(&row("ACKED"), SubsRead::NoMessage, Some(&partial), None)[3];
    assert_eq!((step.state, step.reason), (StepState::Unconfirmed, "deadLetterPartial"));
    let shut = DeadLetterRecord { matched: 0, complete: false, read: 0, error: Some("deadLetterNotLoaded".into()), ..base };
    assert_eq!(of(&row("ACKED"), SubsRead::NoMessage, Some(&shut), None)[3].reason, "deadLetterNotLoaded");
    let named = steps(&row("ACKED"), &SubsRead::NoMessage, None, &["persistent://t/ns/orders.dlq".into()], None);
    assert_eq!((named[3].state, named[3].reason), (StepState::Unconfirmed, "deadLetterNotChecked"));
}

fn entry(producer: &str, properties: &[(&str, &str)]) -> EntryAnswer {
    let properties: Vec<KeyValue> = properties.iter().map(|(k, v)| KeyValue { key: (*k).into(), value: (*v).into() }).collect();
    EntryAnswer {
        entry_id: Some("1:1".into()),
        publish_time: None,
        producer_name: Some(producer.into()),
        properties: properties.clone(),
        messages: vec![MessageAnswer { index: 0, key: None, properties, size: 0, sha256: String::new(), body: BodyAnswer::Absent }],
        limits: Vec::new(),
    }
}

/// The dead-letter copy names where it came from in either client's form; ledger and entry match it (cluster-wide
/// ids), and the partition only when both sides know one.
#[tokio::test]
async fn the_dead_letter_copy_is_matched_by_its_origin_in_both_client_forms() {
    let book = vec![
        entry("dlq", &[("ORIGIN_MESSAGE_ID", "(9,4,0,-1)")]),
        entry("dlq", &[("ORIGIN_MESSAGE_ID", "9:4:0")]),
        entry("dlq", &[("ORIGIN_MESSAGE_ID", "9:5:0")]),
        entry("dlq", &[("ORIGIN_MESSAGE_ID", "9:4:3")]),
        entry("dlq", &[]),
    ];
    let reads = std::sync::Mutex::new(Vec::new());
    let scan = scan_entries(&["persistent://t/ns/orders.dlq-partition-0".into()], 50, |topic, at| {
        reads.lock().unwrap().push((topic, at));
        let got = book.get(at as usize - 1).cloned();
        async move { Ok(got) }
    }, |e| origin_matches(e, (9, 4), Some(0)))
    .await;
    assert_eq!((scan.read, scan.complete, scan.matched, scan.error), (5, true, 2, None));
    assert_eq!(reads.lock().unwrap().len(), 6, "one more read finds the end");
}

#[tokio::test]
async fn a_scan_stops_at_its_cap_and_says_it_is_not_complete() {
    let scan = scan_entries(&["a".into(), "b".into()], 3, |_, _| async { Ok(Some(entry("x", &[]))) }, |_| false).await;
    assert_eq!((scan.read, scan.complete, scan.matched), (3, false, 0));
    let failed = scan_entries(&["a".into()], 3, |_, _| async {
        Err(crate::broker::envelope::BrokerError { code: crate::broker::envelope::BrokerErrorCode::SourceUnavailable, message: "down".into(), retryable: true })
    }, |_| false)
    .await;
    assert_eq!((failed.complete, failed.error.as_deref()), (false, Some("down")));
}

/// 核对 on an UNKNOWN looks for the one producer this send used (a name made for it alone), nothing else.
#[tokio::test]
async fn verify_finds_the_send_by_its_own_producer_only() {
    let book = vec![entry("someone-else", &[]), entry("penguin-panel-r1", &[])];
    let scan = scan_entries(&["persistent://t/ns/orders".into()], 50, |_, at| {
        let got = book.get(at as usize - 1).cloned();
        async move { Ok(got) }
    }, |e| e.producer_name.as_deref() == Some("penguin-panel-r1"))
    .await;
    assert_eq!((scan.matched, scan.complete), (1, true));
}

/// A dead-letter topic is found by Pulsar's naming alone (`<topic>…dlq`, any case), never by a company's name.
#[test]
fn dead_letter_topics_are_named_by_pulsar_conventions() {
    let names = [
        "persistent://t/ns/orders",
        "persistent://t/ns/orders.dlq",
        "persistent://t/ns/orders-audit-DLQ",
        "persistent://t/ns/orders-RETRY",
        "persistent://t/ns/payments.dlq",
        "persistent://t/ns/ordersdlq",
    ];
    assert_eq!(
        dead_letter_candidates("persistent://t/ns/orders", names.iter().map(|s| s.to_string())),
        ["persistent://t/ns/orders.dlq", "persistent://t/ns/orders-audit-DLQ"]
    );
}

#[test]
fn a_dead_letter_origin_id_in_parentheses_is_a_message_id() {
    let (at, partition) = crate::broker::queue::parse_message_id("(9,4,0,-1)").unwrap();
    assert_eq!(((at.ledger_id, at.entry_id), partition), ((9, 4), Some(0)));
    let (_, partition) = crate::broker::queue::parse_message_id("(9,4,-1,-1)").unwrap();
    assert_eq!(partition, None);
}

/// A dead-letter topic may live in another namespace of the same tenant (`<topic>` matched by its own name there);
/// another tenant's never counts. The topic's own namespace comes first.
#[test]
fn a_dead_letter_topic_in_another_namespace_of_the_tenant_counts() {
    let names = [
        "persistent://t/ns/orders.dlq",
        "persistent://t/dlq-ns/orders-audit-DLQ",
        "persistent://other/ns/orders.dlq",
        "non-persistent://t/ns2/orders.dlq",
        "persistent://t/ns2/payments.dlq",
    ];
    assert_eq!(
        dead_letter_candidates("persistent://t/ns/orders", names.iter().map(|s| s.to_string())),
        ["persistent://t/ns/orders.dlq", "persistent://t/dlq-ns/orders-audit-DLQ"]
    );
}

fn forbidden() -> crate::broker::envelope::BrokerError {
    crate::broker::envelope::BrokerError { code: crate::broker::envelope::BrokerErrorCode::Forbidden, message: "not allowed".into(), retryable: false }
}

/// Nothing in its own namespace: the tenant's other namespaces are listed (with the connection's own rights, at most
/// MAX_DEAD_LETTER_NAMESPACES); a tenant this connection may not list is said so, and nothing else is tried.
#[tokio::test]
async fn dead_letter_topics_are_looked_for_across_the_tenant_within_a_bound() {
    let names = |ns: String| {
        let out: Vec<String> = match ns.as_str() {
            "ns" => vec!["persistent://t/ns/orders".into()],
            "dlq" => vec!["persistent://t/dlq/orders-sub-DLQ".into()],
            _ => vec![],
        };
        async move { Ok(out) }
    };
    let (found, scope) = find_dead_letter_topics("persistent://t/ns/orders", "t", "ns", true, || async { Ok(vec!["t/ns".into(), "t/a".into(), "t/dlq".into()]) }, names).await;
    assert_eq!(found, ["persistent://t/dlq/orders-sub-DLQ"]);
    assert_eq!((scope.namespaces, scope.others), (3, Others::Searched));

    // Found at home: no other namespace is listed.
    let home = |_: String| async { Ok(vec!["persistent://t/ns/orders.dlq".to_owned()]) };
    let (found, scope) = find_dead_letter_topics("persistent://t/ns/orders", "t", "ns", true, || async { panic!("not listed") }, home).await;
    assert_eq!((found.len(), scope.others), (1, Others::NotNeeded));

    // The connection may not list the tenant's namespaces: said so, only its own namespace searched.
    let (found, scope) = find_dead_letter_topics("persistent://t/ns/orders", "t", "ns", true, || async { Err(forbidden()) }, names).await;
    assert!(found.is_empty());
    assert_eq!((scope.namespaces, scope.others), (1, Others::Forbidden));

    // More namespaces than the bound: cut, and says how many were looked in.
    let many: Vec<String> = (0..50).map(|i| format!("t/n{i}")).collect();
    let (_, scope) = find_dead_letter_topics("persistent://t/ns/orders", "t", "ns", true, move || async move { Ok(many) }, names).await;
    assert_eq!((scope.namespaces as usize, scope.others), (1 + MAX_DEAD_LETTER_NAMESPACES, Others::Cut));
}

/// The dead-letter step says how far the search went when it found no topic.
#[test]
fn no_dead_letter_topic_says_where_it_was_looked_for() {
    let say = |others: Others, namespaces: u32| {
        let j = journey(row("ACKED"), &SubsRead::NoMessage, None, Vec::new(), DeadLetterScope { namespaces, others }, None, 0, 0);
        (j.steps[3].reason, j.steps[3].facts.clone())
    };
    assert_eq!(say(Others::NotNeeded, 1).0, "noDeadLetterTopic");
    assert_eq!(say(Others::Forbidden, 1).0, "noDeadLetterTopicOwnOnlyForbidden");
    assert_eq!(say(Others::Failed, 1).0, "noDeadLetterTopicOwnOnlyFailed");
    let (reason, facts) = say(Others::Searched, 4);
    assert_eq!((reason, facts["namespaces"].as_u64()), ("noDeadLetterTopicInTenant", Some(4)));
    assert_eq!(say(Others::Cut, 21).0, "noDeadLetterTopicCut");
}

/// 核对 pages through up to its cap, and a time limit stops it early as not complete (it says how many it read).
#[tokio::test]
async fn a_scan_past_its_time_limit_stops_and_says_it_is_not_complete() {
    let past = tokio::time::Instant::now();
    let scan = scan_entries_until(&["a".into()], 1000, Some(past), |_, _| async { Ok(Some(entry("x", &[]))) }, |_| false).await;
    assert_eq!((scan.read, scan.complete), (0, false));
}

/// A namespace with its own topic of the same name: its dead-letter topics are that topic's, never this send's. And
/// without 查失败区 (not wide) no other namespace is listed.
#[tokio::test]
async fn another_namespaces_own_topic_keeps_its_dead_letter_topics() {
    let names = [
        "persistent://t/ns2/orders",
        "persistent://t/ns2/orders-a-DLQ",
        "persistent://t/ns3/orders-sub-DLQ",
    ];
    assert_eq!(dead_letter_candidates("persistent://t/ns1/orders", names.iter().map(|s| s.to_string())), ["persistent://t/ns3/orders-sub-DLQ"]);
    let none = |_: String| async { Ok(Vec::<String>::new()) };
    let (found, scope) = find_dead_letter_topics("persistent://t/ns/orders", "t", "ns", false, || async { panic!("not listed when not asked") }, none).await;
    assert!(found.is_empty());
    assert_eq!(scope, DeadLetterScope::default());
}
