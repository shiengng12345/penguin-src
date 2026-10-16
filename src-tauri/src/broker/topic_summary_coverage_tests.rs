//! Coverage-focused tests for `broker::topic_summary` (partial rows as lower
//! bounds, snapshot error mapping and codes, a skipped snapshot, subscription
//! edge cases), split out of `topic_summary_tests.rs` (via `#[path]`,
//! declared as a submodule of its `tests` module) to keep both files under
//! the 400-line cap. A descendant of
//! `topic_summary::tests`, so `use super::*;` brings in its helpers.

use super::*;
use crate::broker::stats_snapshot::SnapshotSubscription;

fn events_sub(snap: &mut NamespaceSnapshot, partition: u32) -> &mut SnapshotSubscription {
    snap.topics
        .get_mut(&format!(
            "persistent://public/p1/events-partition-{partition}"
        ))
        .unwrap()
        .subscriptions
        .as_mut()
        .unwrap()
        .get_mut("s")
        .unwrap()
}

fn half_loaded_snapshot() -> NamespaceSnapshot {
    let mut snap = snapshot();
    let first = snap.topics["persistent://public/p1/events-partition-0"].clone();
    snap.topics
        .insert("persistent://public/p1/half-partition-0".into(), first);
    snap
}

#[test]
fn a_partial_row_keeps_its_sums_but_marks_them_as_lower_bounds() {
    let snap = half_loaded_snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let half = row(&dto, "half");
    assert_eq!(half.load_state, TopicLoadState::Partial);
    assert!(half.metrics_are_lower_bounds);
    let metrics = half.metrics.as_ref().unwrap();
    assert_eq!(metrics.storage_size, Some(100));
    assert_eq!(metrics.msg_rate_in, Some(1.0));
    assert_eq!(metrics.publisher_count, Some(1));
    assert_eq!(metrics.consumer_count, Some(1));
    assert_eq!(
        metrics.subscriptions.as_ref().unwrap()[0].msg_backlog,
        Some(3)
    );
    assert_eq!(
        metrics.max_backlog,
        Some(MaxBacklogDto {
            subscription: "s".into(),
            msg_backlog: 3
        })
    );
    let reason = &half.unknown_reasons["partitions"];
    assert!(reason.starts_with("1 of 2 partitions"), "{reason}");
    assert!(reason.contains("lower bounds"), "{reason}");
    assert!(!reason.contains("carry no metrics"), "{reason}");
    let wire = serde_json::to_value(half).unwrap();
    assert_eq!(wire["metricsAreLowerBounds"], serde_json::json!(true));
}

#[test]
fn fully_loaded_and_unpartitioned_rows_carry_no_lower_bound_marker() {
    let snap = half_loaded_snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    for short in ["events", "orders", "live", "idle", "ghost"] {
        let r = row(&dto, short);
        assert!(!r.metrics_are_lower_bounds, "{short}");
        assert!(!r.unknown_reasons.contains_key("partitions"), "{short}");
    }
    let wire = serde_json::to_value(row(&dto, "events")).unwrap();
    assert_eq!(wire["metricsAreLowerBounds"], serde_json::json!(false));
}

#[test]
fn snapshot_errors_map_through_the_shared_observation_status() {
    let cases = [
        (
            BrokerErrorCode::AuthenticationFailed,
            ObserveStatus::Unauthorized,
        ),
        (BrokerErrorCode::Forbidden, ObserveStatus::Forbidden),
        (
            BrokerErrorCode::NotSupportedHere,
            ObserveStatus::Unsupported,
        ),
        (BrokerErrorCode::SourceUnavailable, ObserveStatus::Unknown),
    ];
    for (code, expected) in cases {
        let error = BrokerError {
            code,
            message: "boom".into(),
            retryable: false,
        };
        let dto = summarize(&lists(), Err(&error));
        match &dto.snapshot {
            SnapshotStatusDto::Unavailable {
                status,
                code: carried,
                reason,
            } => {
                assert_eq!(*status, expected, "{code:?}");
                assert_eq!(*carried, code);
                assert!(
                    reason.starts_with("Broker stats snapshot unavailable"),
                    "{reason}"
                );
            }
            other => panic!("{code:?}: {other:?}"),
        }
        let idle = row(&dto, "idle");
        assert!(idle.unknown_reasons["metrics"].starts_with("Broker stats snapshot unavailable"));
    }
}

#[test]
fn a_topic_with_no_subscriptions_has_zero_consumers_and_no_slowest_subscription() {
    let raw = serde_json::json!({"public/p1": {"b": {"persistent": {
        "persistent://public/p1/quiet": {"msgRateIn": 0.0, "msgRateOut": 0.0, "storageSize": 0, "publishers": [], "subscriptions": {}}
    }}}});
    let snap = parse_namespace_snapshot(&raw, "public", "p1").unwrap();
    let only = Lists {
        persistent: s(&["persistent://public/p1/quiet"]),
        partitioned: Vec::new(),
        np: Vec::new(),
        np_partitioned: Vec::new(),
    };
    let dto = summarize(&only, Ok(&snap));
    let quiet = row(&dto, "quiet");
    let metrics = quiet.metrics.as_ref().unwrap();
    assert_eq!(metrics.subscriptions, Some(Vec::new()));
    assert_eq!(metrics.consumer_count, Some(0));
    assert_eq!(metrics.max_backlog, None);
    // Ruling F3: the only reason is the measured "No subscriptions".
    assert_eq!(
        quiet.unknown_reasons.keys().collect::<Vec<_>>(),
        ["maxBacklog"],
        "{:?}",
        quiet.unknown_reasons
    );
    assert_eq!(quiet.unknown_reasons["maxBacklog"], NO_SUBSCRIPTIONS_REASON);
}

#[test]
fn differing_dispatcher_types_across_partitions_make_the_type_unknown() {
    let mut snap = snapshot();
    events_sub(&mut snap, 1).sub_type = SubscriptionType::Named {
        name: "Shared".into(),
    };
    let dto = summarize(&lists(), Ok(&snap));
    let metrics = row(&dto, "events").metrics.as_ref().unwrap();
    assert_eq!(
        metrics.subscriptions.as_ref().unwrap()[0].sub_type,
        SubscriptionType::Unknown
    );
}

#[test]
fn omitted_subscriptions_leave_consumer_count_and_max_backlog_unknown_with_reasons() {
    let mut snap = snapshot();
    snap.topics
        .get_mut("persistent://public/p1/events-partition-1")
        .unwrap()
        .subscriptions = None;
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events");
    let metrics = events.metrics.as_ref().unwrap();
    assert_eq!(
        (metrics.consumer_count, metrics.max_backlog.as_ref()),
        (None, None)
    );
    for key in ["subscriptions", "consumerCount", "maxBacklog"] {
        assert!(
            events.unknown_reasons[key].contains("omits subscriptions"),
            "{key}"
        );
    }
}

#[test]
fn an_overflowing_consumer_sum_is_unknown_and_says_so() {
    let mut snap = snapshot();
    events_sub(&mut snap, 0).consumer_count = Some(u64::MAX);
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events");
    assert_eq!(events.metrics.as_ref().unwrap().consumer_count, None);
    assert!(events.unknown_reasons["consumerCount"].contains("overflow"));
}

#[test]
fn the_idle_reason_names_this_broker_rather_than_the_cluster() {
    assert!(IDLE_REASON.contains("this broker"), "{IDLE_REASON}");
}

#[test]
fn an_unavailable_snapshot_carries_the_error_code_a_poller_acts_on() {
    // Ruling F1 (spec §6.1): 401/403 stop auto-refresh, 429 backs off. The
    // status alone folds 429 into `unknown`, so the code travels with it.
    for (code, status) in [
        (
            BrokerErrorCode::AuthenticationFailed,
            ObserveStatus::Unauthorized,
        ),
        (BrokerErrorCode::Forbidden, ObserveStatus::Forbidden),
        (BrokerErrorCode::RateLimited, ObserveStatus::Unknown),
        (BrokerErrorCode::Timeout, ObserveStatus::Unknown),
    ] {
        let error = BrokerError {
            code,
            message: "refused".into(),
            retryable: code == BrokerErrorCode::RateLimited,
        };
        match summarize(&lists(), Err(&error)).snapshot {
            SnapshotStatusDto::Unavailable {
                status: got_status,
                code: got_code,
                ..
            } => assert_eq!((got_status, got_code), (status, code)),
            other => panic!("expected unavailable for {code:?}, got {other:?}"),
        }
    }
}

#[test]
fn a_snapshot_not_requested_is_names_only_and_says_so() {
    let dto = summarize_snapshot(&lists(), None);
    assert_eq!(
        dto.snapshot,
        SnapshotStatusDto::NotRequested {
            reason: SNAPSHOT_NOT_REQUESTED_REASON.to_string()
        }
    );
    for r in &dto.rows {
        assert!(r.metrics.is_none(), "{}", r.full_name);
        if r.short_name == "ghost" {
            assert_eq!(r.load_state, TopicLoadState::PartitionsDeleted);
        } else {
            assert_eq!(r.load_state, TopicLoadState::Unknown, "{}", r.full_name);
            assert_eq!(r.unknown_reasons["metrics"], SNAPSHOT_NOT_REQUESTED_REASON);
        }
    }
    assert_eq!(dto.coverage.unknown, 6);
}

#[test]
fn a_loaded_topic_without_subscriptions_says_so_instead_of_unknown() {
    // Ruling F3: `live` is in the snapshot with `subscriptions: {}`. That is
    // a measured "no subscriptions", not an unknown backlog.
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let live = row(&dto, "live");
    assert_eq!(live.load_state, TopicLoadState::Loaded);
    let metrics = live.metrics.as_ref().unwrap();
    assert_eq!(metrics.subscriptions.as_deref(), Some(&[][..]));
    assert_eq!(metrics.max_backlog, None);
    assert_eq!(live.unknown_reasons["maxBacklog"], NO_SUBSCRIPTIONS_REASON);
    assert_eq!(NO_SUBSCRIPTIONS_REASON, "No subscriptions");
    let orders = row(&dto, "orders");
    assert!(!orders.unknown_reasons.contains_key("maxBacklog"));
}
