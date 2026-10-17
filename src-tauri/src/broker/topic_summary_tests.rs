//! Tests for `broker::topic_summary`, split into their own file (via
//! `#[path]`) so `topic_summary.rs` stays under the module size cap.

use super::*;
use crate::broker::envelope::BrokerErrorCode;
use crate::broker::stats_snapshot::parse_namespace_snapshot;

#[path = "topic_summary_coverage_tests.rs"]
mod coverage_tests;

#[path = "topic_summary_golden_tests.rs"]
mod golden_tests;

fn snapshot() -> NamespaceSnapshot {
    let raw: serde_json::Value = serde_json::from_str(include_str!(
        "../../tests/fixtures/broker/console-p1/broker-stats-topics.json"
    ))
    .unwrap();
    parse_namespace_snapshot(&raw, "public", "p1").unwrap()
}

fn s(values: &[&str]) -> Vec<String> {
    values.iter().map(|v| v.to_string()).collect()
}

struct Lists {
    persistent: Vec<String>,
    partitioned: Vec<String>,
    np: Vec<String>,
    np_partitioned: Vec<String>,
}

fn lists() -> Lists {
    Lists {
        persistent: s(&[
            "persistent://public/p1/orders",
            "persistent://public/p1/events",
            "persistent://public/p1/events-partition-0",
            "persistent://public/p1/events-partition-1",
            "persistent://public/p1/no-publishers",
            "persistent://public/p1/idle",
            "persistent://public/p1/half-partition-0",
            "persistent://public/p1/half-partition-1",
        ]),
        partitioned: s(&[
            "persistent://public/p1/events",
            "persistent://public/p1/half",
            "persistent://public/p1/ghost",
        ]),
        np: s(&["non-persistent://public/p1/live"]),
        np_partitioned: Vec::new(),
    }
}

fn summarize(
    lists: &Lists,
    snapshot: Result<&NamespaceSnapshot, &BrokerError>,
) -> TopicSummariesDto {
    summarize_snapshot(lists, Some(snapshot))
}

fn summarize_snapshot(
    lists: &Lists,
    snapshot: Option<Result<&NamespaceSnapshot, &BrokerError>>,
) -> TopicSummariesDto {
    summarize_namespace(&SummaryInput {
        tenant: "public",
        namespace: "p1",
        lists: NamespaceLists {
            persistent: &lists.persistent,
            persistent_partitioned: &lists.partitioned,
            non_persistent: Some((&lists.np, &lists.np_partitioned)),
        },
        snapshot,
        snapshot_observed_at: "2026-10-16T08:00:00+00:00",
        stats_update_frequency: StatsFrequencyDto {
            seconds: 60,
            assumed: false,
        },
    })
}

fn row<'a>(dto: &'a TopicSummariesDto, short: &str) -> &'a TopicSummaryRowDto {
    dto.rows
        .iter()
        .find(|r| r.short_name == short)
        .unwrap_or_else(|| panic!("no row {short}"))
}

#[test]
fn one_row_per_logical_topic_with_the_parent_never_double_counted() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let names: Vec<&str> = dto.rows.iter().map(|r| r.full_name.as_str()).collect();
    assert_eq!(
        names,
        [
            "non-persistent://public/p1/live",
            "persistent://public/p1/events",
            "persistent://public/p1/ghost",
            "persistent://public/p1/half",
            "persistent://public/p1/idle",
            "persistent://public/p1/no-publishers",
            "persistent://public/p1/orders",
        ]
    );
    let events = row(&dto, "events").metrics.as_ref().unwrap();
    assert_eq!(events.msg_rate_in, Some(3.0));
    assert_eq!(events.msg_rate_out, Some(2.0));
    assert_eq!(events.storage_size, Some(300));
    assert_eq!(events.publisher_count, Some(1));
    assert_eq!(events.partitions_loaded, 2);
}

#[test]
fn a_subscription_spread_over_partitions_is_summed_once() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events").metrics.as_ref().unwrap();
    let s = &events.subscriptions.as_ref().unwrap()[0];
    assert_eq!(
        (s.name.as_str(), s.msg_backlog, s.consumer_count),
        ("s", Some(7), Some(2))
    );
    assert_eq!(
        events.max_backlog,
        Some(MaxBacklogDto {
            subscription: "s".into(),
            msg_backlog: 7
        })
    );
}

#[test]
fn slowest_subscription_backlog_is_the_maximum_not_the_sum() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let orders = row(&dto, "orders").metrics.as_ref().unwrap();
    assert_eq!(
        orders.max_backlog,
        Some(MaxBacklogDto {
            subscription: "billing".into(),
            msg_backlog: 14
        })
    );
    assert_eq!(orders.consumer_count, Some(1));
}

#[test]
fn idle_topics_carry_no_metrics_and_say_why() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    for short in ["idle", "half"] {
        let r = row(&dto, short);
        assert_eq!(r.load_state, TopicLoadState::Idle, "{short}");
        assert!(r.metrics.is_none(), "{short}");
        assert_eq!(r.unknown_reasons["metrics"], IDLE_REASON);
    }
    assert_eq!(row(&dto, "half").partitions_listed, 2);
}

#[test]
fn a_partitioned_topic_without_listed_partitions_is_partitions_deleted_never_zeros() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let ghost = row(&dto, "ghost");
    assert_eq!(ghost.load_state, TopicLoadState::PartitionsDeleted);
    assert!(ghost.partitioned);
    assert_eq!(ghost.partitions_listed, 0);
    assert!(ghost.metrics.is_none());
    assert_eq!(ghost.unknown_reasons["metrics"], PARTITIONS_DELETED_REASON);
}

#[test]
fn some_loaded_partitions_make_the_row_partial() {
    let mut snap = snapshot();
    let first = snap.topics["persistent://public/p1/events-partition-0"].clone();
    snap.topics
        .insert("persistent://public/p1/half-partition-0".into(), first);
    let dto = summarize(&lists(), Ok(&snap));
    let half = row(&dto, "half");
    assert_eq!(half.load_state, TopicLoadState::Partial);
    assert_eq!(half.metrics.as_ref().unwrap().partitions_loaded, 1);
    assert!(half.unknown_reasons["partitions"].starts_with("1 of 2 partitions"));
}

/// Review m3 (Ruling G1, B16 shared): a gap in the listed partition indices
/// means partitions were deleted, so even with every listed one loaded the
/// table row is partial (lower bounds), exactly as the open rule decides.
#[test]
fn a_gap_in_the_listed_partitions_makes_a_loaded_row_partial() {
    let snap = snapshot();
    let mut gapped = lists();
    gapped
        .persistent
        .retain(|name| name != "persistent://public/p1/events-partition-0");
    let dto = summarize(&gapped, Ok(&snap));
    let events = row(&dto, "events");
    assert_eq!(events.load_state, TopicLoadState::Partial);
    assert!(events.metrics_are_lower_bounds);
    assert_eq!(events.partitions_listed, 1);
    assert_eq!(events.unknown_reasons["partitions"], PARTITION_GAP_REASON);
    assert_eq!(dto.coverage.partial, 1);
}

#[test]
fn a_partition_without_consumers_makes_the_consumer_count_unknown() {
    let mut snap = snapshot();
    snap.topics
        .get_mut("persistent://public/p1/events-partition-1")
        .unwrap()
        .subscriptions
        .as_mut()
        .unwrap()
        .get_mut("s")
        .unwrap()
        .consumer_count = None;
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events");
    let metrics = events.metrics.as_ref().unwrap();
    assert_eq!(
        metrics.subscriptions.as_ref().unwrap()[0].consumer_count,
        None
    );
    assert_eq!(metrics.consumer_count, None);
    assert!(events.unknown_reasons.contains_key("consumerCount"));
}

#[test]
fn omitted_publishers_and_storage_are_unknown_with_reasons() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let quiet = row(&dto, "no-publishers");
    assert_eq!(quiet.metrics.as_ref().unwrap().publisher_count, None);
    assert!(quiet.unknown_reasons["publisherCount"].contains("omits publishers"));
    let live = row(&dto, "live");
    assert!(!live.persistent);
    assert_eq!(live.metrics.as_ref().unwrap().storage_size, None);
    assert!(live.unknown_reasons.contains_key("storageSize"));
}

#[test]
fn an_unavailable_snapshot_makes_every_listed_row_unknown_and_names_only() {
    let denied = BrokerError {
        code: BrokerErrorCode::Forbidden,
        message: "superuser required".into(),
        retryable: false,
    };
    let dto = summarize(&lists(), Err(&denied));
    assert!(matches!(
        dto.snapshot,
        SnapshotStatusDto::Unavailable {
            status: ObserveStatus::Forbidden,
            code: BrokerErrorCode::Forbidden,
            ..
        }
    ));
    for r in &dto.rows {
        assert!(r.metrics.is_none(), "{}", r.full_name);
        let expected = if r.short_name == "ghost" {
            TopicLoadState::PartitionsDeleted
        } else {
            TopicLoadState::Unknown
        };
        assert_eq!(r.load_state, expected, "{}", r.full_name);
    }
    assert_eq!(
        dto.coverage,
        SummaryCoverageDto {
            total: 7,
            loaded: 0,
            partial: 0,
            idle: 0,
            unknown: 6,
            partitions_deleted: 1
        }
    );
}

#[test]
fn coverage_counts_add_up_to_the_listed_total() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    assert_eq!(
        dto.coverage,
        SummaryCoverageDto {
            total: 7,
            loaded: 4,
            partial: 0,
            idle: 2,
            unknown: 0,
            partitions_deleted: 1
        }
    );
    assert_eq!(dto.non_persistent, NonPersistentListing::Listed);
}

#[test]
fn snapshot_scope_is_reported_as_the_connection_broker_only() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let wire = serde_json::to_value(&dto.snapshot).unwrap();
    assert_eq!(
        wire,
        serde_json::json!({
            "state": "available",
            "observedAt": "2026-10-16T08:00:00+00:00",
            "scope": "connectionBroker"
        })
    );
}

#[test]
fn exotic_names_join_lists_and_snapshot_by_exact_full_name() {
    let raw = serde_json::json!({"public/p1": {"b": {"persistent": {
        "persistent://public/p1/a b%20ü": {"msgRateIn": 1.0, "msgRateOut": 0.0, "storageSize": 1, "publishers": [], "subscriptions": {}},
        "persistent://public/p1/my-partition-7": {"msgRateIn": 2.0, "msgRateOut": 0.0, "storageSize": 2, "publishers": [], "subscriptions": {}}
    }}}});
    let snap = parse_namespace_snapshot(&raw, "public", "p1").unwrap();
    let custom = Lists {
        persistent: s(&[
            "persistent://public/p1/a b%20ü",
            "persistent://public/p1/a b ü",
            "persistent://public/p1/my-partition-7",
        ]),
        partitioned: Vec::new(),
        np: Vec::new(),
        np_partitioned: Vec::new(),
    };
    let dto = summarize(&custom, Ok(&snap));
    assert_eq!(row(&dto, "a b%20ü").load_state, TopicLoadState::Loaded);
    assert_eq!(row(&dto, "a b ü").load_state, TopicLoadState::Idle);
    let plan = row(&dto, "my-partition-7");
    assert!(!plan.partitioned);
    assert_eq!(plan.metrics.as_ref().unwrap().msg_rate_in, Some(2.0));
}

#[test]
fn storage_size_crosses_the_wire_as_a_decimal_string() {
    let snap = snapshot();
    let dto = summarize(&lists(), Ok(&snap));
    let wire = serde_json::to_value(row(&dto, "orders")).unwrap();
    assert_eq!(wire["metrics"]["storageSize"], serde_json::json!("4096"));
    assert_eq!(wire["loadState"], serde_json::json!("loaded"));
}

#[test]
fn an_unmeasured_backlog_makes_the_slowest_subscription_unknown_never_zero() {
    let mut snap = snapshot();
    snap.topics
        .get_mut("persistent://public/p1/events-partition-1")
        .unwrap()
        .subscriptions
        .as_mut()
        .unwrap()
        .get_mut("s")
        .unwrap()
        .msg_backlog = None;
    let dto = summarize(&lists(), Ok(&snap));
    let events = row(&dto, "events");
    let metrics = events.metrics.as_ref().unwrap();
    assert_eq!(metrics.subscriptions.as_ref().unwrap()[0].msg_backlog, None);
    assert_eq!(metrics.max_backlog, None);
    assert!(events.unknown_reasons["maxBacklog"].contains("subscription s"));
}
