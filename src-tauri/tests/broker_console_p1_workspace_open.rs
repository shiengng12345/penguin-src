//! Offline: the §4.2 open rule against a recording broker (spec §4.2, §6.1,
//! §11). Opening a topic reads only non-loading sources — the namespace
//! topic lists, `broker-stats/topics` and the namespace policy (Invariant 9)
//! — and records the topic as opened only when no confirm is needed or the
//! user gave it.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{open_topic_with, OpenTopicRequest, OpenTopicResultDto};
use penguin_lib::broker::observe::{ObserveStatus, ObserveValue};
use penguin_lib::broker::runtime_settings::BrokerRuntimeSettings;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use penguin_lib::broker::topic_summary::TopicLoadState;
use support::console_fixture::{
    assert_non_loading, console_route, loading_targets, settings_without_topic_policies, topic,
    v6b_settings,
};
use support::recording_broker::{RecordingBroker, Reply};

async fn open(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
    confirmed: bool,
) -> OpenTopicResultDto {
    open_with(broker, registry, session, name, confirmed, &v6b_settings()).await
}

async fn open_with(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
    confirmed: bool,
    settings: &ObserveValue<BrokerRuntimeSettings>,
) -> OpenTopicResultDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let request = OpenTopicRequest {
        session_id: session.into(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: topic(name),
        confirmed,
    };
    open_topic_with(&admin, registry, &request, Some(settings))
        .await
        .expect("open")
}

#[tokio::test]
async fn an_idle_topic_under_the_default_policy_needs_a_confirm_and_is_not_opened() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "idle", false).await {
        OpenTopicResultDto::ConfirmRequired {
            load_state, policy, ..
        } => {
            assert_eq!(load_state, TopicLoadState::Idle);
            assert!(policy.value.unwrap().deletes);
        }
        other => panic!("expected confirm, got {other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn open_anyway_marks_the_topic_opened() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    assert!(matches!(
        open(&broker, &registry, &session, "idle", true).await,
        OpenTopicResultDto::Opened { .. }
    ));
    assert_eq!(registry.opened(&session), ["persistent://public/p1/idle"]);
    assert_eq!(
        registry.opened_partitioned(&session, "c1", 1, "persistent://public/p1/idle"),
        Some(false)
    );
    assert_non_loading(&broker.requests());
}

/// Invariant 9: the exact request lines of an open — and none of them is a
/// loading read, even for a loaded topic, a partitioned one, or a confirmed
/// open of an idle one.
#[tokio::test]
async fn opening_issues_exactly_the_lists_the_snapshot_and_the_namespace_policy() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    for (name, confirmed) in [("idle", true), ("orders", false), ("events", true)] {
        broker.clear();
        open(&broker, &registry, &session, name, confirmed).await;
        let mut requests = broker.requests();
        requests.sort();
        assert_eq!(
            requests,
            [
                "GET /admin/v2/broker-stats/topics",
                "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
                "GET /admin/v2/persistent/public/p1",
                "GET /admin/v2/persistent/public/p1/partitioned",
            ],
            "{name}"
        );
        assert!(loading_targets(&requests).is_empty(), "{name}");
        assert_non_loading(&requests);
    }
    assert_eq!(
        registry.opened(&session),
        [
            "persistent://public/p1/events",
            "persistent://public/p1/idle",
            "persistent://public/p1/orders"
        ]
    );
    assert_eq!(
        registry.opened_partitioned(&session, "c1", 1, "persistent://public/p1/events"),
        Some(true)
    );
}

#[tokio::test]
async fn a_loaded_topic_and_a_partitions_deleted_topic_open_directly() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "orders", false).await {
        OpenTopicResultDto::Opened { load_state, .. } => {
            assert_eq!(load_state, TopicLoadState::Loaded)
        }
        other => panic!("{other:?}"),
    }
    match open(&broker, &registry, &session, "ghost", false).await {
        OpenTopicResultDto::Opened {
            load_state,
            partitioned,
            partitions_listed,
            ..
        } => {
            assert_eq!(load_state, TopicLoadState::PartitionsDeleted);
            assert!(partitioned);
            assert_eq!(partitions_listed, 0);
        }
        other => panic!("{other:?}"),
    }
}

const KEEPING_NAMESPACE_POLICY: &str = r#"{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":false}"#;

#[tokio::test]
async fn a_namespace_policy_that_keeps_topics_opens_an_idle_topic_directly_when_topic_policies_are_off(
) {
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        Reply::json(200, KEEPING_NAMESPACE_POLICY),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let settings = settings_without_topic_policies();
    assert!(matches!(
        open_with(&broker, &registry, &session, "idle", false, &settings).await,
        OpenTopicResultDto::Opened { .. }
    ));
}

#[tokio::test]
async fn a_keeping_namespace_policy_still_needs_a_confirm_when_the_topic_may_have_its_own() {
    // Ruling F5: with topicLevelPoliciesEnabled=true (local Pulsar 4.2.4) the
    // idle topic's own policy is unread and may delete it.
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        Reply::json(200, KEEPING_NAMESPACE_POLICY),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "idle", false).await {
        OpenTopicResultDto::ConfirmRequired { policy, .. } => {
            let value = policy.value.unwrap();
            assert!(!value.deletes);
            assert!(value.topic_policy_may_differ);
        }
        other => panic!("expected confirm, got {other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn an_unreadable_policy_or_snapshot_still_requires_a_confirm() {
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        Reply::json(403, r#"{"reason":"denied"}"#),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    match open(&broker, &registry, &session, "idle", false).await {
        OpenTopicResultDto::ConfirmRequired { policy, .. } => {
            assert_eq!(policy.status, ObserveStatus::Forbidden)
        }
        other => panic!("{other:?}"),
    }
    // No snapshot access: the load state is unknown and counts as idle, so
    // even a topic loaded on the broker gets the confirm.
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/broker-stats/topics",
        Reply::json(403, r#"{"reason":"superuser required"}"#),
    )]))
    .await;
    match open(&broker, &registry, &session, "orders", false).await {
        OpenTopicResultDto::ConfirmRequired { load_state, .. } => {
            assert_eq!(load_state, TopicLoadState::Unknown)
        }
        other => panic!("{other:?}"),
    }
    assert!(registry.opened(&session).is_empty());
    assert_non_loading(&broker.requests());
}

#[tokio::test]
async fn a_missing_topic_is_not_found_and_a_stale_session_is_refused() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    assert!(matches!(
        open(&broker, &registry, &session, "missing", true).await,
        OpenTopicResultDto::NotFound { .. }
    ));
    assert!(registry.opened(&session).is_empty());
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    broker.clear();
    let stale = OpenTopicRequest {
        session_id: "not-a-session".into(),
        connection_id: "c1".into(),
        config_version: 1,
        topic: topic("orders"),
        confirmed: true,
    };
    let error = open_topic_with(&admin, &registry, &stale, Some(&v6b_settings()))
        .await
        .unwrap_err();
    assert!(error.message.starts_with("Stale topic session"));
    assert!(
        broker.requests().is_empty(),
        "a stale session issues no request"
    );
}

#[tokio::test]
async fn the_result_crosses_ipc_tagged_by_state_with_camel_case_fields() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let confirm =
        serde_json::to_value(open(&broker, &registry, &session, "half", false).await).unwrap();
    assert_eq!(confirm["state"], "confirmRequired");
    assert_eq!(confirm["fullName"], "persistent://public/p1/half");
    assert_eq!(confirm["loadState"], "idle");
    assert_eq!(confirm["partitioned"], true);
    assert_eq!(confirm["partitionsListed"], 2);
    assert_eq!(confirm["policy"]["value"]["deletes"], true);
    assert_eq!(confirm["policy"]["value"]["topicPolicyMayDiffer"], true);
    let opened =
        serde_json::to_value(open(&broker, &registry, &session, "orders", false).await).unwrap();
    assert_eq!(opened["state"], "opened");
    assert_eq!(opened["loadState"], "loaded");
    let missing =
        serde_json::to_value(open(&broker, &registry, &session, "nope", false).await).unwrap();
    assert_eq!(
        missing,
        serde_json::json!({"state": "notFound", "fullName": "persistent://public/p1/nope"})
    );
}
