//! Offline: the opened-topic workspace query against a recording broker
//! (spec §4.2, §6.1, §11). It is the only Phase 1 path that issues loading
//! reads, and it refuses — before any HTTP request — a topic the session
//! registry does not hold as opened, or holds with another partition layout
//! (Invariant 9). Backlog-age thresholds use per-subscription ages only.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::anomaly::AnomalyKind;
use penguin_lib::broker::backlog_age::SubscriptionBacklogAge;
use penguin_lib::broker::commands::{build_topic_workspace, TopicWorkspaceDto};
use penguin_lib::broker::inactive_policy::InactivePolicySource;
use penguin_lib::broker::observe::ObserveStatus;
use penguin_lib::broker::ports::AgeScope;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use std::collections::BTreeMap;
use std::time::Duration;
use support::console_fixture::{console_route, loading_targets, orders_stats, MEASURED_QUERY};
use support::open_topic::open;
use support::recording_broker::{RecordingBroker, Reply};
use support::workspace_read::{
    gate, ms_ago, orders_stats_key, request, workspace, workspace_envelope,
};

const HOUR_MS: i64 = 3_600_000;

fn observed(dto: TopicWorkspaceDto) -> Box<penguin_lib::broker::commands::ObservedWorkspaceDto> {
    match dto {
        TopicWorkspaceDto::Observed(dto) => dto,
        other => panic!("expected observed, got {other:?}"),
    }
}

#[tokio::test]
async fn an_unopened_topic_gets_no_request_at_all() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let envelope = build_topic_workspace(
        &admin,
        &registry,
        &gate(&session, "orders", false),
        &request(AgeScope::Measured),
        None,
    )
    .await;
    assert!(envelope.data.is_none());
    let message = envelope.error.unwrap().message;
    assert!(
        message.starts_with("Not opened in this session:"),
        "{message}"
    );
    assert!(broker.requests().is_empty(), "{:#?}", broker.requests());
}

/// An opened topic is still refused once its session is stale: another
/// session began for the connection, the config version moved, the tab was
/// closed, or the gate names another connection.
#[tokio::test]
async fn a_stale_closed_or_foreign_session_gets_no_request_at_all() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    let mut wrong_version = gate(&session, "orders", false);
    wrong_version.config_version = 2;
    let mut foreign = gate(&session, "orders", false);
    foreign.connection_id = "c2".into();
    for stale in [wrong_version, foreign] {
        let envelope = workspace_envelope(&broker, &registry, &stale, AgeScope::Measured).await;
        assert!(envelope.data.is_none());
    }
    registry.close(&session, "persistent://public/p1/orders");
    let closed = workspace_envelope(
        &broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await;
    assert!(closed.data.is_none());
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    registry.begin("c1", 1);
    let ended = workspace_envelope(
        &broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await;
    assert!(ended.data.is_none());
    assert!(broker.requests().is_empty(), "{:#?}", broker.requests());
}

/// Review I3: the layout comes from the open rule, never from the webview.
#[tokio::test]
async fn a_mismatched_partitioned_flag_is_refused_before_any_request() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "events", false).await;
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    for (name, claimed) in [("events", false), ("orders", true)] {
        let envelope = workspace_envelope(
            &broker,
            &registry,
            &gate(&session, name, claimed),
            AgeScope::Measured,
        )
        .await;
        assert!(envelope.data.is_none(), "{name}");
        let message = envelope.error.unwrap().message;
        assert!(
            message.starts_with("Partition layout changed:"),
            "{message}"
        );
    }
    assert!(broker.requests().is_empty(), "{:#?}", broker.requests());
}

#[tokio::test]
async fn an_opened_plain_topic_reads_only_that_topic_with_the_age_scope() {
    let billing_earliest = ms_ago(5 * 60_000);
    let broker = RecordingBroker::canned(console_route(vec![(
        orders_stats_key(AgeScope::Measured),
        Reply::json(200, orders_stats(billing_earliest)),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "orders", false),
            AgeScope::Measured,
        )
        .await,
    );
    assert!(dto.stats.stats_request_scope.earliest_time_in_backlog);
    let ages: BTreeMap<_, _> = dto
        .subscription_ages
        .iter()
        .map(|a| (a.subscription.as_str(), a.age))
        .collect();
    match ages["billing"] {
        SubscriptionBacklogAge::Measured {
            age_ms,
            earliest_publish_ms,
        } => {
            assert_eq!(earliest_publish_ms, billing_earliest);
            assert!((5 * 60_000..HOUR_MS as u64).contains(&age_ms), "{age_ms}");
        }
        other => panic!("expected measured, got {other:?}"),
    }
    assert_eq!(ages["audit"], SubscriptionBacklogAge::NoBacklog);
    assert_eq!(dto.internal.status, ObserveStatus::Known);
    assert_eq!(
        dto.inactive_policy.value.as_ref().unwrap().source,
        InactivePolicySource::Broker
    );
    assert_eq!(dto.partition_count, None);
    let requests = broker.requests();
    assert!(requests.contains(&format!(
        "GET /admin/v2/persistent/public/p1/orders/stats?{MEASURED_QUERY}"
    )));
    let loading = loading_targets(&requests);
    assert!(!loading.is_empty());
    assert!(
        loading
            .iter()
            .all(|t| t.starts_with("/admin/v2/persistent/public/p1/orders/")),
        "{loading:#?}"
    );
}

/// Ruling B9: the delayed reply proves the elapsed time is measured, not 0.
#[tokio::test]
async fn the_no_age_scope_sends_false_and_reports_elapsed_time() {
    let broker = RecordingBroker::canned(console_route(vec![(
        orders_stats_key(AgeScope::NotMeasured),
        Reply::json(200, orders_stats(0)).delayed(Duration::from_millis(300)),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "orders", false),
            AgeScope::NotMeasured,
        )
        .await,
    );
    assert!(broker
        .requests()
        .iter()
        .any(|r| r.contains("/orders/stats?") && r.contains("getEarliestTimeInBacklog=false")));
    assert!(!dto.subscription_ages.is_empty());
    assert!(dto
        .subscription_ages
        .iter()
        .all(|a| a.age == SubscriptionBacklogAge::NotMeasured));
    assert!(dto.stats_elapsed_ms >= 300, "{}", dto.stats_elapsed_ms);
    let wire = serde_json::to_value(TopicWorkspaceDto::Observed(dto)).unwrap();
    assert!(wire["statsElapsedMs"].as_u64().unwrap() >= 300);
    assert_eq!(wire["state"], "observed");
    assert_eq!(wire["ageScope"], "notMeasured");
    assert_eq!(wire["subscriptionAges"][0]["age"]["state"], "notMeasured");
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
    assert!(dto.partitioned);
    assert_eq!(dto.stats.subscriptions[0].name, "s");
    assert_eq!(dto.stats.subscriptions[0].msg_backlog, Some(7));
    assert_eq!(dto.internal.status, ObserveStatus::NotRequested);
    let loading = loading_targets(&broker.requests());
    assert!(!loading.is_empty());
    assert!(
        loading
            .iter()
            .all(|t| t.starts_with("/admin/v2/persistent/public/p1/events/")),
        "{loading:#?}"
    );
}

fn age_checks(
    dto: &penguin_lib::broker::commands::ObservedWorkspaceDto,
) -> Vec<(bool, Option<String>)> {
    let anomalies = dto
        .anomalies
        .iter()
        .map(|a| (true, a.kind, a.subscription.clone()));
    let indeterminate = dto
        .indeterminate
        .iter()
        .map(|c| (false, c.kind, c.subscription.clone()));
    anomalies
        .chain(indeterminate)
        .filter(|(_, kind, _)| *kind == AnomalyKind::BacklogOlderThanThreshold)
        .map(|(raised, _, sub)| (raised, sub))
        .collect()
}

/// The topic-level age never decides; each subscription's measured age is
/// compared with the 1 h threshold (relative fixture times, Ruling B9).
#[tokio::test]
async fn the_backlog_age_threshold_is_evaluated_per_subscription() {
    for (ago, raised) in [(2 * HOUR_MS, true), (10 * 60_000, false)] {
        let broker = RecordingBroker::canned(console_route(vec![(
            orders_stats_key(AgeScope::Measured),
            Reply::json(200, orders_stats(ms_ago(ago))),
        )]))
        .await;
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
        let expected = if raised {
            vec![(true, Some("billing".to_string()))]
        } else {
            vec![]
        };
        assert_eq!(age_checks(&dto), expected, "billing published {ago} ms ago");
    }
}

/// Without a measured age the check is indeterminate per subscription with
/// a backlog — never silently clear (Invariant 6).
#[tokio::test]
async fn an_unmeasured_age_is_indeterminate_for_each_subscription_with_a_backlog() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "orders", false),
            AgeScope::NotMeasured,
        )
        .await,
    );
    assert_eq!(age_checks(&dto), [(false, Some("billing".to_string()))]);
}

/// 1a Ruling F3: a loaded topic with no subscriptions has nothing to age —
/// no subscription ages and no "unknown" age check, not an Unknown.
#[tokio::test]
async fn a_topic_without_subscriptions_has_no_age_check_rather_than_an_unknown_one() {
    let empty = r#"{"msgRateIn":0.0,"msgRateOut":0.0,"storageSize":0,"backlogSize":0,"publishers":[],"subscriptions":{}}"#;
    let key = Box::leak(
        format!("GET /admin/v2/persistent/public/p1/no-publishers/stats?{MEASURED_QUERY}")
            .into_boxed_str(),
    );
    let broker =
        RecordingBroker::canned(console_route(vec![(&*key, Reply::json(200, empty))])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "no-publishers", false).await;
    let dto = observed(
        workspace(
            &broker,
            &registry,
            &gate(&session, "no-publishers", false),
            AgeScope::Measured,
        )
        .await,
    );
    assert!(dto.stats.subscriptions.is_empty());
    assert!(dto.subscription_ages.is_empty());
    assert_eq!(age_checks(&dto), []);
}
