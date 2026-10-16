//! Offline: the workspace refresh of an opened partitioned topic (spec §4.2,
//! §6.1). The non-loading topic lists are read first: a parent no longer
//! listed is gone, and one with no listed partitions is "partitions deleted",
//! both without the loading `partitioned-stats` read (Phase 0 V6c). Fewer
//! listed partitions than the topic has makes the aggregate a lower bound —
//! partial coverage is never presented as complete (Invariant 6).
mod support;

use penguin_lib::broker::commands::TopicWorkspaceDto;
use penguin_lib::broker::observe::ObserveStatus;
use penguin_lib::broker::ports::AgeScope;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use support::console_fixture::{
    assert_non_loading, console_route, loading_targets, settings_without_topic_policies,
};
use support::open_topic::open;
use support::recording_broker::{RecordingBroker, Reply};
use support::workspace_read::{
    gate, observed, refusal, stats_key, workspace, workspace_envelope_with,
};

fn aggregate(metadata: serde_json::Value) -> String {
    serde_json::json!({
        "msgRateIn": 1.0, "msgRateOut": 1.0, "storageSize": 10, "backlogSize": 1,
        "publishers": [], "subscriptions": {}, "metadata": metadata, "partitions": {}
    })
    .to_string()
}

#[tokio::test]
async fn a_partitioned_aggregate_is_read_from_the_top_level_of_partitioned_stats() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    broker.clear();
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "events", true),
            AgeScope::Measured,
        )
        .await,
    );
    assert_eq!(dto.partition_count, Some(2));
    assert_eq!(dto.partitions_listed, Some(2));
    assert!(!dto.metrics_are_lower_bounds);
    assert!(dto.partitioned);
    assert_eq!(dto.stats.subscriptions[0].name, "s");
    assert_eq!(dto.stats.subscriptions[0].msg_backlog, Some(7));
    assert_eq!(dto.internal.status, ObserveStatus::NotRequested);
    let requests = broker.requests();
    let loading = loading_targets(&requests);
    assert!(!loading.is_empty());
    assert!(
        loading
            .iter()
            .all(|t| t.starts_with("/admin/v2/persistent/public/p1/events/")),
        "{loading:#?}"
    );
    // The lists come before the loading aggregate read.
    let lists = requests
        .iter()
        .position(|r| r == "GET /admin/v2/persistent/public/p1/partitioned");
    let stats = requests
        .iter()
        .position(|r| r.contains("/events/partitioned-stats?"));
    assert!(lists.unwrap() < stats.unwrap(), "{requests:#?}");
    let wire = serde_json::to_value(TopicWorkspaceDto::Observed(dto)).unwrap();
    assert_eq!(wire["partitionsListed"], 2);
    assert_eq!(wire["metricsAreLowerBounds"], false);
}

/// `half` lists partitions 0 and 1 while the topic reports 3.
#[tokio::test]
async fn fewer_listed_partitions_than_the_topic_has_make_the_metrics_lower_bounds() {
    let broker = RecordingBroker::canned(console_route(vec![(
        stats_key("half", true, AgeScope::Measured),
        Reply::json(
            200,
            aggregate(serde_json::json!({"partitions": 3, "deleted": false})),
        ),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "half", true).await;
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "half", true),
            AgeScope::Measured,
        )
        .await,
    );
    assert_eq!(dto.partition_count, Some(3));
    assert_eq!(dto.partitions_listed, Some(2));
    assert!(dto.metrics_are_lower_bounds);
    let wire = serde_json::to_value(TopicWorkspaceDto::Observed(dto)).unwrap();
    assert_eq!(wire["metricsAreLowerBounds"], true);
}

/// Without a reported partition count, completeness is unknown and is
/// never presented as complete.
#[tokio::test]
async fn an_unreported_partition_count_makes_the_metrics_lower_bounds() {
    let broker = RecordingBroker::canned(console_route(vec![(
        stats_key("events", true, AgeScope::Measured),
        Reply::json(200, aggregate(serde_json::json!({}))),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "events", true),
            AgeScope::Measured,
        )
        .await,
    );
    assert_eq!(dto.partition_count, None);
    assert_eq!(dto.partitions_listed, Some(2));
    assert!(dto.metrics_are_lower_bounds);
}

/// A plain topic has no partitions to list and full coverage.
#[tokio::test]
async fn a_plain_topic_has_no_listed_partition_count_and_complete_metrics() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "orders", false),
            AgeScope::Measured,
        )
        .await,
    );
    assert_eq!(dto.partitions_listed, None);
    assert!(!dto.metrics_are_lower_bounds);
}

#[tokio::test]
async fn no_listed_partitions_are_partitions_deleted_without_the_loading_read() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "ghost", false).await;
    broker.clear();
    let envelope = workspace_envelope_with(
        &broker,
        &registry,
        &gate(&session, "ghost", true),
        AgeScope::Measured,
        Some(&settings_without_topic_policies()),
    )
    .await;
    match envelope.data.expect("partitions deleted") {
        TopicWorkspaceDto::PartitionsDeleted {
            full_name,
            deleted_by_inactive_policy,
        } => {
            assert_eq!(full_name, "persistent://public/p1/ghost");
            assert_eq!(deleted_by_inactive_policy, Some(true));
        }
        other => panic!("expected partitionsDeleted, got {other:?}"),
    }
    let requests = broker.requests();
    assert!(
        !requests.iter().any(|r| r.contains("partitioned-stats")),
        "{requests:#?}"
    );
    assert_non_loading(&requests);
    // Ruling B18: topic-level policies possible and none read → no verdict.
    match workspace(
        &broker,
        &registry,
        &gate(&session, "ghost", true),
        AgeScope::Measured,
    )
    .await
    {
        TopicWorkspaceDto::PartitionsDeleted {
            deleted_by_inactive_policy,
            ..
        } => {
            assert_eq!(deleted_by_inactive_policy, None)
        }
        other => panic!("expected partitionsDeleted, got {other:?}"),
    }
}

/// A parent no longer in the partitioned list is gone, also without the
/// loading read.
#[tokio::test]
async fn an_unlisted_partitioned_parent_is_gone_without_the_loading_read() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    let gone = RecordingBroker::canned(console_route(vec![
        (
            "GET /admin/v2/persistent/public/p1/partitioned",
            Reply::json(200, "[]"),
        ),
        ("GET /admin/v2/persistent/public/p1", Reply::json(200, "[]")),
    ]))
    .await;
    match workspace(
        &gone,
        &registry,
        &gate(&session, "events", true),
        AgeScope::Measured,
    )
    .await
    {
        TopicWorkspaceDto::Gone { full_name, .. } => {
            assert_eq!(full_name, "persistent://public/p1/events")
        }
        other => panic!("expected gone, got {other:?}"),
    }
    assert_non_loading(&gone.requests());
}

/// The lists now show a plain topic of that name: the layout recorded at
/// open no longer holds, so the read is refused before any loading read.
#[tokio::test]
async fn a_parent_now_listed_as_a_plain_topic_is_refused_as_a_layout_change() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    let plain = RecordingBroker::canned(console_route(vec![
        (
            "GET /admin/v2/persistent/public/p1/partitioned",
            Reply::json(200, "[]"),
        ),
        (
            "GET /admin/v2/persistent/public/p1",
            Reply::json(200, r#"["persistent://public/p1/events"]"#),
        ),
    ]))
    .await;
    let message = refusal(
        workspace_envelope_with(
            &plain,
            &registry,
            &gate(&session, "events", true),
            AgeScope::Measured,
            None,
        )
        .await,
    );
    assert!(
        message.starts_with("Partition layout changed:"),
        "{message}"
    );
    assert_non_loading(&plain.requests());
}
