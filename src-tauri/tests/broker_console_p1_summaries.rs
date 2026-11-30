//! Invariant 9, with no topic opened in this session (spec §11): the summary
//! command (Topics table, summary row, Subscriptions page and every
//! background refresh tick), the ⌘K name index and the Send target chooser
//! issue only namespace topic lists and `broker-stats/topics` — never a
//! loading read — for a namespace of idle and loaded topics. Offline: the
//! broker is a loopback recording server.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{build_topic_summaries, find_topic_in_lists, list_topic_names};
use penguin_lib::broker::observe::{classify_request_target, AdminOperationId, TopicLoadClass};
use penguin_lib::broker::ports::{BrokerAdmin, TopicRef};
use penguin_lib::broker::topic_summary::TopicLoadState;
use std::sync::Arc;
use support::recording_broker::{RecordingBroker, Reply, Route};

const SNAPSHOT: &str = include_str!("fixtures/broker/console-p1/broker-stats-topics.json");

const SUMMARY_SOURCES: &[AdminOperationId] = &[
    AdminOperationId::ListPersistentTopics,
    AdminOperationId::ListPersistentPartitionedTopics,
    AdminOperationId::ListNonPersistentTopics,
    AdminOperationId::ListNonPersistentPartitionedTopics,
    AdminOperationId::BrokerStatsTopics,
    // How many brokers the snapshot must cover (read beside it): non-loading too.
    AdminOperationId::ListClusters,
    AdminOperationId::ActiveBrokers,
];

pub fn namespace_route() -> Route {
    Arc::new(
        |method: &str, target: &str, _body: &[u8]| match (method, target) {
            ("GET", "/admin/v2/persistent/public/p1") => Reply::json(
                200,
                serde_json::json!([
                    "persistent://public/p1/orders",
                    "persistent://public/p1/events-partition-0",
                    "persistent://public/p1/events-partition-1",
                    "persistent://public/p1/no-publishers",
                    "persistent://public/p1/idle",
                    "persistent://public/p1/half-partition-0",
                    "persistent://public/p1/half-partition-1"
                ])
                .to_string(),
            ),
            ("GET", "/admin/v2/persistent/public/p1/partitioned") => Reply::json(
                200,
                serde_json::json!([
                    "persistent://public/p1/events",
                    "persistent://public/p1/half",
                    "persistent://public/p1/ghost"
                ])
                .to_string(),
            ),
            ("GET", "/admin/v2/non-persistent/public/p1") => {
                Reply::json(200, r#"["non-persistent://public/p1/live"]"#)
            }
            ("GET", "/admin/v2/non-persistent/public/p1/partitioned") => Reply::json(200, "[]"),
            ("GET", "/admin/v2/broker-stats/topics") => Reply::json(200, SNAPSHOT),
            ("GET", "/admin/v2/tenants") => Reply::json(200, r#"["public"]"#),
            ("GET", "/admin/v2/namespaces/public") => Reply::json(200, r#"["public/p1"]"#),
            _ => Reply::json(404, r#"{"reason":"not part of the fixture"}"#),
        },
    )
}

fn assert_only(requests: &[String], allowed: &[AdminOperationId]) {
    assert!(!requests.is_empty(), "the path issued no request at all");
    for request in requests {
        let (method, target) = request.split_once(' ').expect("METHOD target");
        let operation = classify_request_target(method, target)
            .unwrap_or_else(|| panic!("unregistered request {request}"));
        assert_eq!(
            operation.load_class(),
            TopicLoadClass::NonLoading,
            "{request} is a loading read"
        );
        assert!(
            allowed.contains(&operation),
            "{request} ({operation:?}) is outside the allowed sources"
        );
    }
}

async fn admin_for(broker: &RecordingBroker) -> PulsarAdminRest {
    PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).expect("adapter")
}

#[tokio::test]
async fn summary_refresh_ticks_issue_only_topic_lists_and_broker_stats() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    for _ in 0..3 {
        let dto = build_topic_summaries(&admin, "public", "p1", true, None)
            .await
            .data
            .expect("summaries");
        assert_eq!(dto.coverage.idle, 2);
        assert!(dto
            .rows
            .iter()
            .filter(|r| r.load_state == TopicLoadState::Idle)
            .all(|r| r.metrics.is_none()));
    }
    let requests = broker.requests();
    assert_eq!(requests.len(), 18, "{requests:#?}");
    assert_only(&requests, SUMMARY_SOURCES);
}

#[tokio::test]
async fn the_subscriptions_page_ranking_source_is_the_same_non_loading_command() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    let dto = build_topic_summaries(&admin, "public", "p1", false, None)
        .await
        .data
        .expect("summaries");
    let orders = dto.rows.iter().find(|r| r.short_name == "orders").unwrap();
    assert_eq!(
        orders
            .metrics
            .as_ref()
            .unwrap()
            .subscriptions
            .as_ref()
            .unwrap()
            .len(),
        2
    );
    assert_only(&broker.requests(), SUMMARY_SOURCES);
}

#[tokio::test]
async fn the_command_palette_name_index_uses_only_lists() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    assert_eq!(admin.list_tenants().await.unwrap(), ["public"]);
    assert_eq!(
        admin.list_namespaces("public").await.unwrap(),
        ["public/p1"]
    );
    let names = list_topic_names(&admin, "public", "p1", true)
        .await
        .unwrap()
        .names;
    assert!(names.iter().any(|n| n.short_name == "idle"));
    let mut allowed = SUMMARY_SOURCES.to_vec();
    allowed.retain(|op| *op != AdminOperationId::BrokerStatsTopics);
    allowed.extend([
        AdminOperationId::ListTenants,
        AdminOperationId::ListNamespaces,
    ]);
    assert_only(&broker.requests(), &allowed);
}

#[tokio::test]
async fn the_send_target_chooser_verifies_existence_from_lists_only() {
    let broker = RecordingBroker::canned(namespace_route()).await;
    let admin = admin_for(&broker).await;
    for (name, exists) in [
        ("idle", true),
        ("ghost", true),
        ("orders", true),
        ("missing", false),
    ] {
        let topic = TopicRef {
            tenant: "public".into(),
            namespace: "p1".into(),
            topic: name.into(),
            persistent: true,
        };
        assert_eq!(
            find_topic_in_lists(&admin, &topic).await.unwrap().exists,
            exists,
            "{name}"
        );
    }
    assert_only(&broker.requests(), &SUMMARY_SOURCES[..2]);
}

fn redirecting(redirect_path: &'static str) -> Route {
    let inner = namespace_route();
    Arc::new(move |method: &str, target: &str, body: &[u8]| {
        if target == redirect_path {
            Reply::redirect(
                "http://broker-2.pulsar.internal:8080/admin/v2/broker-stats/topics?authoritative=false",
            )
        } else {
            inner(method, target, body)
        }
    })
}

#[tokio::test]
async fn a_307_on_the_snapshot_makes_the_table_names_only_without_a_fallback() {
    let broker = RecordingBroker::canned(redirecting("/admin/v2/broker-stats/topics")).await;
    let admin = admin_for(&broker).await;
    let dto = build_topic_summaries(&admin, "public", "p1", true, None)
        .await
        .data
        .expect("names-only");
    assert!(dto.rows.iter().all(|r| r.metrics.is_none()));
    let wire = serde_json::to_value(&dto.snapshot).unwrap();
    assert_eq!(wire["state"], "unavailable");
    assert!(wire["reason"].as_str().unwrap().contains("redirect"));
    assert_only(&broker.requests(), SUMMARY_SOURCES);
}

#[tokio::test]
async fn a_307_on_a_topic_list_fails_the_summary_closed() {
    let broker = RecordingBroker::canned(redirecting("/admin/v2/persistent/public/p1")).await;
    let admin = admin_for(&broker).await;
    let envelope = build_topic_summaries(&admin, "public", "p1", false, None).await;
    assert!(envelope.data.is_none());
    let error = envelope.error.expect("error");
    assert!(error.message.contains("redirect"));
    assert_only(&broker.requests(), SUMMARY_SOURCES);
}
