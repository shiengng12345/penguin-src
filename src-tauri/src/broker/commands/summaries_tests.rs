use super::*;
use crate::broker::envelope::BrokerErrorCode;
use crate::broker::observe::ObserveFreshness;
use crate::broker::ports::PartitionedStatsMode;
use crate::broker::runtime_settings::settings_observation;
use crate::broker::topic_summary::{SnapshotStatusDto, TopicLoadState};
use serde_json::Value;
use std::sync::atomic::{AtomicUsize, Ordering};

/// Every loading method panics: a summary, existence or name path that
/// reaches one fails the test instead of silently loading a topic.
struct StrictNonLoadingAdmin {
    persistent: Result<Vec<String>, BrokerError>,
    partitioned: Vec<String>,
    non_persistent: Result<Vec<String>, BrokerError>,
    snapshot: Result<Value, BrokerError>,
    snapshot_reads: AtomicUsize,
}

fn strict(snapshot: Result<Value, BrokerError>) -> StrictNonLoadingAdmin {
    StrictNonLoadingAdmin {
        persistent: Ok(vec![
            "persistent://public/p1/orders".into(),
            "persistent://public/p1/idle".into(),
            "persistent://public/p1/events-partition-0".into(),
            "persistent://public/p1/events-partition-1".into(),
        ]),
        partitioned: vec![
            "persistent://public/p1/events".into(),
            "persistent://public/p1/ghost".into(),
        ],
        non_persistent: Ok(vec!["non-persistent://public/p1/live".into()]),
        snapshot,
        snapshot_reads: AtomicUsize::new(0),
    }
}

fn error(code: BrokerErrorCode, message: &str) -> BrokerError {
    BrokerError {
        code,
        message: message.into(),
        retryable: false,
    }
}

#[async_trait::async_trait]
impl BrokerAdmin for StrictNonLoadingAdmin {
    async fn broker_version(&self) -> Result<String, BrokerError> {
        panic!("summary paths never probe the version")
    }
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> {
        panic!("summary paths never list clusters")
    }
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> {
        Ok(vec!["public".into()])
    }
    async fn list_namespaces(&self, _: &str) -> Result<Vec<String>, BrokerError> {
        Ok(vec!["public/p1".into()])
    }
    async fn list_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> {
        self.persistent.clone()
    }
    async fn list_partitioned_topics(&self, _: &str, _: &str) -> Result<Vec<String>, BrokerError> {
        Ok(self.partitioned.clone())
    }
    async fn list_non_persistent_topics(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Vec<String>, BrokerError> {
        self.non_persistent.clone()
    }
    async fn list_non_persistent_partitioned_topics(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Ok(Vec::new())
    }
    async fn get_broker_stats_topics(&self) -> Result<Value, BrokerError> {
        self.snapshot_reads.fetch_add(1, Ordering::SeqCst);
        self.snapshot.clone()
    }
    async fn get_topic_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> {
        panic!("loading read topicStats")
    }
    async fn get_topic_internal_stats(&self, _: &TopicRef) -> Result<Value, BrokerError> {
        panic!("loading read topicInternalStats")
    }
    async fn get_topic_partition_metadata(&self, _: &TopicRef) -> Result<Value, BrokerError> {
        panic!("loading read topicPartitions")
    }
    async fn get_topic_partitioned_stats(
        &self,
        _: &TopicRef,
        _: PartitionedStatsMode,
    ) -> Result<Value, BrokerError> {
        panic!("loading read topicPartitionedStats")
    }
    async fn get_latest_schema(&self, _: &TopicRef) -> Result<Value, BrokerError> {
        panic!("loading read latestSchema")
    }
    async fn get_schema_version(&self, _: &TopicRef, _: u64) -> Result<Value, BrokerError> {
        panic!("loading read schemaVersion")
    }
    async fn get_namespace_retention(&self, _: &str, _: &str) -> Result<Value, BrokerError> {
        panic!("not a summary source")
    }
    async fn get_namespace_message_ttl(&self, _: &str, _: &str) -> Result<Value, BrokerError> {
        panic!("not a summary source")
    }
    async fn get_namespace_backlog_quota_map(
        &self,
        _: &str,
        _: &str,
    ) -> Result<Value, BrokerError> {
        panic!("not a summary source")
    }
}

fn fixture() -> Value {
    serde_json::from_str(include_str!(
        "../../../tests/fixtures/broker/console-p1/broker-stats-topics.json"
    ))
    .unwrap()
}

#[tokio::test]
async fn an_oversized_snapshot_degrades_to_names_only_without_a_stats_fallback() {
    let admin = strict(Err(error(
        BrokerErrorCode::MalformedResponse,
        "response exceeded 16777216 bytes for /admin/v2/broker-stats/topics",
    )));
    let envelope = build_topic_summaries(&admin, "public", "p1", true, None).await;
    let dto = envelope.data.expect("names-only summaries still succeed");
    assert!(dto.rows.iter().all(|r| r.metrics.is_none()));
    assert!(dto.rows.iter().all(|r| matches!(
        r.load_state,
        TopicLoadState::Unknown | TopicLoadState::PartitionsDeleted
    )));
    match dto.snapshot {
        SnapshotStatusDto::Unavailable { reason, .. } => {
            assert!(reason.contains("exceeded"), "{reason}")
        }
        other => panic!("expected unavailable, got {other:?}"),
    }
}

#[tokio::test]
async fn a_skipped_snapshot_is_never_read_and_the_lists_still_refresh() {
    // Ruling F1: after a 401/403 on the snapshot, a poller keeps the names
    // fresh without re-issuing the denied privileged read.
    let admin = strict(Ok(fixture()));
    let envelope =
        build_topic_summaries_with(&admin, "public", "p1", true, SnapshotRequest::Skip, None).await;
    assert_eq!(admin.snapshot_reads.load(Ordering::SeqCst), 0);
    let dto = envelope.data.expect("names-only summaries");
    assert!(matches!(
        dto.snapshot,
        SnapshotStatusDto::NotRequested { .. }
    ));
    assert_eq!(dto.coverage.total, 5);
    assert!(dto.rows.iter().all(|r| r.metrics.is_none()));
}

#[test]
fn an_omitted_include_snapshot_flag_includes_the_snapshot() {
    assert_eq!(SnapshotRequest::from_flag(None), SnapshotRequest::Include);
    assert_eq!(
        SnapshotRequest::from_flag(Some(true)),
        SnapshotRequest::Include
    );
    assert_eq!(
        SnapshotRequest::from_flag(Some(false)),
        SnapshotRequest::Skip
    );
}

#[tokio::test]
async fn the_default_summary_reads_the_snapshot_once() {
    let admin = strict(Ok(fixture()));
    let envelope = build_topic_summaries(&admin, "public", "p1", true, None).await;
    assert_eq!(admin.snapshot_reads.load(Ordering::SeqCst), 1);
    assert!(matches!(
        envelope.data.unwrap().snapshot,
        SnapshotStatusDto::Available { .. }
    ));
}

#[tokio::test]
async fn a_rate_limited_snapshot_keeps_its_code_in_a_successful_envelope() {
    let admin = strict(Err(BrokerError {
        code: BrokerErrorCode::RateLimited,
        message: "Too Many Requests".into(),
        retryable: true,
    }));
    let envelope = build_topic_summaries(&admin, "public", "p1", true, None).await;
    assert!(envelope.error.is_none());
    match envelope.data.unwrap().snapshot {
        SnapshotStatusDto::Unavailable { code, .. } => {
            assert_eq!(code, BrokerErrorCode::RateLimited)
        }
        other => panic!("expected unavailable, got {other:?}"),
    }
}

#[tokio::test]
async fn a_failed_topic_list_fails_the_whole_summary() {
    let mut admin = strict(Ok(fixture()));
    admin.persistent = Err(error(BrokerErrorCode::Forbidden, "no list permission"));
    let envelope = build_topic_summaries(&admin, "public", "p1", false, None).await;
    assert!(envelope.data.is_none());
    assert_eq!(envelope.error.unwrap().code, BrokerErrorCode::Forbidden);
}

#[tokio::test]
async fn a_failed_non_persistent_list_is_one_warning_not_a_failure() {
    let mut admin = strict(Ok(fixture()));
    admin.non_persistent = Err(error(BrokerErrorCode::NotFound, "not found"));
    let envelope = build_topic_summaries(&admin, "public", "p1", true, None).await;
    let dto = envelope.data.expect("persistent rows still render");
    assert_eq!(
        dto.non_persistent,
        crate::broker::topic_summary::NonPersistentListing::NotListed
    );
    assert_eq!(envelope.warnings.len(), 1);
    assert!(envelope.warnings[0].starts_with("Non-persistent topics are not listed"));
}

#[test]
fn denied_runtime_settings_make_the_stats_frequency_assumed() {
    let forbidden = settings_observation(Err(error(BrokerErrorCode::Forbidden, "denied")));
    assert_eq!(
        stats_frequency(Some(&forbidden)),
        StatsFrequencyDto {
            seconds: 60,
            assumed: true
        }
    );
    assert_eq!(
        stats_frequency(None),
        StatsFrequencyDto {
            seconds: 60,
            assumed: true
        }
    );
    let mut settings = crate::broker::runtime_settings::reduce_runtime_configuration(
        &serde_json::json!({"statsUpdateFrequencyInSecs": "30"}),
    )
    .unwrap();
    let known = ObserveValue::known(
        settings.clone(),
        ObserveFreshness::Live,
        "2026-10-16T08:00:00Z",
    );
    assert_eq!(
        stats_frequency(Some(&known)),
        StatsFrequencyDto {
            seconds: 30,
            assumed: false
        }
    );
    settings.stats_update_frequency_secs = Some(0);
    let zero = ObserveValue::known(settings, ObserveFreshness::Live, "2026-10-16T08:00:00Z");
    assert_eq!(
        stats_frequency(Some(&zero)),
        StatsFrequencyDto {
            seconds: 60,
            assumed: true
        }
    );
}

#[tokio::test]
async fn find_topic_treats_partitioned_metadata_without_partitions_as_existing() {
    let admin = strict(Ok(fixture()));
    let topic = |name: &str, persistent: bool| TopicRef {
        tenant: "public".into(),
        namespace: "p1".into(),
        topic: name.into(),
        persistent,
    };
    let ghost = find_topic_in_lists(&admin, &topic("ghost", true))
        .await
        .unwrap();
    assert_eq!(
        (ghost.exists, ghost.partitioned, ghost.partitions_listed),
        (true, true, 0)
    );
    let events = find_topic_in_lists(&admin, &topic("events", true))
        .await
        .unwrap();
    assert_eq!(
        (events.exists, events.partitioned, events.partitions_listed),
        (true, true, 2)
    );
    let idle = find_topic_in_lists(&admin, &topic("idle", true))
        .await
        .unwrap();
    assert_eq!((idle.exists, idle.partitioned), (true, false));
    assert!(
        !find_topic_in_lists(&admin, &topic("missing", true))
            .await
            .unwrap()
            .exists
    );
    assert!(
        find_topic_in_lists(&admin, &topic("live", false))
            .await
            .unwrap()
            .exists
    );
    assert_eq!(idle.full_name, "persistent://public/p1/idle");
}

#[tokio::test]
async fn list_topic_names_folds_partitions_into_logical_names() {
    let admin = strict(Ok(fixture()));
    let listing = list_topic_names(&admin, "public", "p1", true)
        .await
        .unwrap();
    assert!(listing.warnings.is_empty());
    let names = listing.names;
    let full: Vec<&str> = names.iter().map(|n| n.full_name.as_str()).collect();
    assert_eq!(
        full,
        [
            "non-persistent://public/p1/live",
            "persistent://public/p1/events",
            "persistent://public/p1/ghost",
            "persistent://public/p1/idle",
            "persistent://public/p1/orders",
        ]
    );
    assert!(
        names
            .iter()
            .find(|n| n.short_name == "events")
            .unwrap()
            .partitioned
    );
}

#[tokio::test]
async fn a_failed_non_persistent_name_list_is_one_warning_not_a_silent_gap() {
    let mut admin = strict(Ok(fixture()));
    admin.non_persistent = Err(error(BrokerErrorCode::Forbidden, "no list permission"));
    let listing = list_topic_names(&admin, "public", "p1", true)
        .await
        .unwrap();
    assert!(listing.names.iter().all(|n| n.persistent));
    assert_eq!(listing.warnings.len(), 1);
    assert!(
        listing.warnings[0].starts_with("Non-persistent topics are not listed"),
        "{:?}",
        listing.warnings
    );
}

#[tokio::test]
async fn existence_wire_shape_matches_the_golden_file() {
    let admin = strict(Ok(fixture()));
    let mut cases = serde_json::Map::new();
    for (case, name) in [
        ("partitioned", "events"),
        ("partitionsDeleted", "ghost"),
        ("absent", "missing"),
    ] {
        let topic = TopicRef {
            tenant: "public".into(),
            namespace: "p1".into(),
            topic: name.into(),
            persistent: true,
        };
        let dto = find_topic_in_lists(&admin, &topic).await.unwrap();
        cases.insert(case.into(), serde_json::to_value(dto).unwrap());
    }
    crate::broker::wire_golden::assert_golden("topic-existence.wire.json", &Value::Object(cases));
}

#[tokio::test]
async fn topic_names_wire_shape_matches_the_golden_file() {
    let admin = strict(Ok(fixture()));
    let listing = list_topic_names(&admin, "public", "p1", true)
        .await
        .unwrap();
    crate::broker::wire_golden::assert_golden(
        "topic-names.wire.json",
        &serde_json::to_value(listing.names).unwrap(),
    );
}
