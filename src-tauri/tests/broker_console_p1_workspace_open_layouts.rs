//! Offline: the §4.2 open rule for partition layouts and the non-persistent
//! domain (Ruling B16): a gap in the listed partitions or a partially loaded
//! partitioned topic needs a confirm; a non-persistent topic is opened from
//! its own lists. Every open reads only non-loading sources (Invariant 9).
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{open_topic_with, OpenTopicRequest, OpenTopicResultDto};
use penguin_lib::broker::ports::TopicRef;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use penguin_lib::broker::topic_summary::TopicLoadState;
use support::console_fixture::{assert_non_loading, console_route, topic, v6b_settings};
use support::open_topic::open;
use support::recording_broker::{RecordingBroker, Reply};
fn persistent_list(names: &[&str]) -> (&'static str, Reply) {
    let names: Vec<String> = names
        .iter()
        .map(|name| format!("persistent://public/p1/{name}"))
        .collect();
    (
        "GET /admin/v2/persistent/public/p1",
        Reply::json(200, serde_json::json!(names).to_string()),
    )
}

/// Ruling B16: a gap in the listed partition indices means some partitions
/// were deleted, so every listed one being loaded does not make the topic
/// loaded. The metadata partition count is a loading read, unavailable
/// before open; the index gap is the non-loading evidence.
#[tokio::test]
async fn a_partitioned_topic_with_a_missing_listed_partition_is_never_loaded() {
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let complete = RecordingBroker::canned(console_route(vec![])).await;
    match open(&complete, &registry, &session, "events", false).await {
        OpenTopicResultDto::Opened { load_state, .. } => {
            assert_eq!(load_state, TopicLoadState::Loaded)
        }
        other => panic!("both partitions listed and loaded: {other:?}"),
    }
    registry.close(&session, "persistent://public/p1/events");
    // Only partition 1 is listed, and it is in the snapshot.
    let broker = RecordingBroker::canned(console_route(vec![persistent_list(&[
        "events-partition-1",
    ])]))
    .await;
    match open(&broker, &registry, &session, "events", false).await {
        OpenTopicResultDto::ConfirmRequired {
            load_state,
            partitions_listed,
            ..
        } => {
            assert_eq!(load_state, TopicLoadState::Partial);
            assert_eq!(partitions_listed, 1);
        }
        other => panic!("expected confirm, got {other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn a_partially_loaded_partitioned_topic_needs_a_confirm() {
    // Partitions 0 and 1 are in the snapshot, partition 2 is not.
    let broker = RecordingBroker::canned(console_route(vec![persistent_list(&[
        "events-partition-0",
        "events-partition-1",
        "events-partition-2",
    ])]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "events", false).await {
        OpenTopicResultDto::ConfirmRequired {
            load_state,
            partitioned,
            partitions_listed,
            ..
        } => {
            assert_eq!(load_state, TopicLoadState::Partial);
            assert!(partitioned);
            assert_eq!(partitions_listed, 3);
        }
        other => panic!("expected confirm, got {other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn a_loaded_non_persistent_topic_opens_from_its_own_lists() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let request = OpenTopicRequest {
        session_id: session.clone(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: TopicRef {
            persistent: false,
            ..topic("live")
        },
        confirmed: false,
    };
    match open_topic_with(&admin, &registry, &request, Some(&v6b_settings()))
        .await
        .expect("open")
    {
        OpenTopicResultDto::Opened {
            full_name,
            load_state,
            ..
        } => {
            assert_eq!(full_name, "non-persistent://public/p1/live");
            assert_eq!(load_state, TopicLoadState::Loaded);
        }
        other => panic!("{other:?}"),
    }
    let mut requests = broker.requests();
    requests.sort();
    assert_eq!(
        requests,
        [
            "GET /admin/v2/broker-stats/topics",
            // How many brokers the snapshot must cover.
            "GET /admin/v2/clusters",
            "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
            "GET /admin/v2/non-persistent/public/p1",
            "GET /admin/v2/non-persistent/public/p1/partitioned",
        ]
    );
    assert_non_loading(&requests);
    assert_eq!(
        registry.opened(&session),
        ["non-persistent://public/p1/live"]
    );
}
