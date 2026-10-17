//! Offline: how the opened-topic workspace query reports a topic that went
//! away after it was opened (spec §4.2, §6.1). A 404 is "gone" only when the
//! non-loading topic lists agree; a partitioned topic whose partitions are
//! no longer listed is "partitions deleted". Either carries whether the
//! effective inactive-topic policy deletes topics: from the topic's applied
//! policy read earlier in this session, else from the namespace policy and
//! broker keys only when no topic-level policy can override them (Ruling
//! F5, B18); otherwise `None` (Invariant 6).
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{build_topic_workspace, TopicWorkspaceDto};
use penguin_lib::broker::envelope::BrokerErrorCode;
use penguin_lib::broker::ports::AgeScope;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use support::console_fixture::{
    assert_non_loading, console_route, loading_targets, settings_without_topic_policies,
    v6b_settings,
};
use support::open_topic::open;
use support::recording_broker::{RecordingBroker, Reply};
use support::workspace_read::{
    gate, observed, orders_stats_key, refusal, request, workspace, workspace_envelope,
    workspace_envelope_with,
};

const ORDERS_NOT_FOUND: &str = r#"{"reason":"Topic persistent://public/p1/orders not found"}"#;

/// `orders` answers 404 and is no longer in the namespace list.
fn gone_route() -> support::recording_broker::Route {
    console_route(vec![
        (
            orders_stats_key(AgeScope::Measured),
            Reply::json(404, ORDERS_NOT_FOUND),
        ),
        (
            "GET /admin/v2/persistent/public/p1",
            Reply::json(200, r#"["persistent://public/p1/idle"]"#),
        ),
    ])
}

#[tokio::test]
async fn a_404_after_open_is_reported_as_gone_with_the_policy_verdict() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let gone_broker = RecordingBroker::canned(gone_route()).await;
    let envelope = workspace_envelope_with(
        &gone_broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
        Some(&settings_without_topic_policies()),
    )
    .await;
    match envelope.data.expect("gone") {
        TopicWorkspaceDto::Gone {
            full_name,
            deleted_by_inactive_policy,
        } => {
            assert_eq!(full_name, "persistent://public/p1/orders");
            assert_eq!(deleted_by_inactive_policy, Some(true));
        }
        other => panic!("expected gone, got {other:?}"),
    }
    // Gone is confirmed from the lists and the namespace policy only: the
    // single loading read is the stats read that answered 404.
    let requests = gone_broker.requests();
    let loading = loading_targets(&requests);
    assert_eq!(loading.len(), 1, "{requests:#?}");
    let after: Vec<String> = requests
        .into_iter()
        .filter(|r| !r.contains("/orders/stats?"))
        .collect();
    assert_non_loading(&after);
    let wire = serde_json::to_value(TopicWorkspaceDto::Gone {
        full_name: "persistent://public/p1/orders".into(),
        deleted_by_inactive_policy: None,
    })
    .unwrap();
    assert_eq!(
        wire,
        serde_json::json!({"state": "gone", "fullName": "persistent://public/p1/orders", "deletedByInactivePolicy": null})
    );
}

/// Without readable broker keys the policy verdict is unknown (`None`),
/// never a guessed `false` (Invariant 6).
#[tokio::test]
async fn a_gone_topic_under_an_unreadable_policy_has_no_verdict() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let gone_broker = RecordingBroker::canned(gone_route()).await;
    let admin = PulsarAdminRest::new(gone_broker.url.clone(), 2_000, true, None).unwrap();
    let envelope = build_topic_workspace(
        &admin,
        &registry,
        &gate(&session, "orders", false),
        &request(AgeScope::Measured),
        None,
    )
    .await;
    match envelope.data {
        Some(TopicWorkspaceDto::Gone {
            deleted_by_inactive_policy,
            ..
        }) => {
            assert_eq!(deleted_by_inactive_policy, None)
        }
        other => panic!("expected gone, got {other:?}"),
    }
}

#[tokio::test]
async fn a_404_while_the_topic_is_still_listed_is_an_error_not_gone() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let flaky = RecordingBroker::canned(console_route(vec![(
        orders_stats_key(AgeScope::Measured),
        Reply::json(404, ORDERS_NOT_FOUND),
    )]))
    .await;
    let envelope = workspace_envelope(
        &flaky,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await;
    assert!(
        envelope.data.is_none(),
        "a still-listed topic is never reported as deleted"
    );
    assert_eq!(envelope.error.unwrap().code, BrokerErrorCode::NotFound);
}

/// Ruling B18: with topic-level policies possible and no applied policy
/// read in this session, the namespace/broker verdict settles nothing.
#[tokio::test]
async fn a_gone_topic_whose_own_policy_may_differ_has_no_verdict() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let gone_broker = RecordingBroker::canned(gone_route()).await;
    let gone = workspace(
        &gone_broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await;
    match gone {
        TopicWorkspaceDto::Gone {
            deleted_by_inactive_policy,
            ..
        } => {
            assert_eq!(deleted_by_inactive_policy, None)
        }
        other => panic!("expected gone, got {other:?}"),
    }
}

/// Ruling B18: the topic's applied policy (topic level included), read by an
/// earlier refresh of this session, decides — here it keeps topics although
/// the namespace/broker policy deletes them.
#[tokio::test]
async fn a_gone_topic_uses_the_applied_policy_read_earlier_in_this_session() {
    for (deletes, expected) in [(false, Some(false)), (true, Some(true))] {
        let applied = format!(
            r#"{{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":{deletes}}}"#
        );
        let broker = RecordingBroker::canned(console_route(vec![(
            "GET /admin/v2/persistent/public/p1/orders/inactiveTopicPolicies?applied=true",
            Reply::json(200, applied),
        )]))
        .await;
        let registry = TopicSessionRegistry::new();
        let session = registry.begin("c1", 1);
        open(&broker, &registry, &session, "orders", false).await;
        let first = observed(
            workspace(
                &broker,
                &registry,
                &gate(&session, "orders", false),
                AgeScope::Measured,
            )
            .await,
        );
        assert_eq!(
            first.inactive_policy.value.as_ref().unwrap().deletes,
            deletes
        );
        let gone_broker = RecordingBroker::canned(gone_route()).await;
        match workspace(
            &gone_broker,
            &registry,
            &gate(&session, "orders", false),
            AgeScope::Measured,
        )
        .await
        {
            TopicWorkspaceDto::Gone {
                deleted_by_inactive_policy,
                ..
            } => {
                assert_eq!(
                    deleted_by_inactive_policy, expected,
                    "applied deletes={deletes}"
                )
            }
            other => panic!("expected gone, got {other:?}"),
        }
    }
}

/// A fresh open forgets the applied policy of the earlier open.
#[tokio::test]
async fn reopening_forgets_the_earlier_applied_policy() {
    let keeps = r#"{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":false}"#;
    let broker = RecordingBroker::canned(console_route(vec![(
        "GET /admin/v2/persistent/public/p1/orders/inactiveTopicPolicies?applied=true",
        Reply::json(200, keeps),
    )]))
    .await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    workspace(
        &broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await;
    open(&broker, &registry, &session, "orders", false).await;
    let gone_broker = RecordingBroker::canned(gone_route()).await;
    let envelope = workspace_envelope_with(
        &gone_broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
        Some(&v6b_settings()),
    )
    .await;
    assert!(matches!(
        envelope.data,
        Some(TopicWorkspaceDto::Gone {
            deleted_by_inactive_policy: None,
            ..
        })
    ));
}

/// Review m2 (Ruling G1): a plain topic deleted and recreated as partitioned
/// answers its `/stats` with 404 while the lists still name it — that is a
/// layout change (1e returns the tab to name-only), not a raw "not found".
#[tokio::test]
async fn a_404_from_a_topic_recreated_partitioned_is_a_layout_change() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    let recreated = RecordingBroker::canned(console_route(vec![
        (
            orders_stats_key(AgeScope::Measured),
            Reply::json(404, ORDERS_NOT_FOUND),
        ),
        (
            "GET /admin/v2/persistent/public/p1",
            Reply::json(200, r#"["persistent://public/p1/orders-partition-0"]"#),
        ),
        (
            "GET /admin/v2/persistent/public/p1/partitioned",
            Reply::json(200, r#"["persistent://public/p1/orders"]"#),
        ),
    ]))
    .await;
    let envelope = workspace_envelope(
        &recreated,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await;
    let message = refusal(envelope);
    assert_eq!(
        message,
        "Partition layout changed: open persistent://public/p1/orders again."
    );
}
