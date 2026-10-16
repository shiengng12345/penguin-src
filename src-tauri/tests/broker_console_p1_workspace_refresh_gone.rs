//! Offline: how the opened-topic workspace query reports a topic that went
//! away after it was opened (spec §4.2, §6.1). A 404 is "gone" only when the
//! non-loading topic lists agree; a partitioned topic whose partitions are
//! no longer listed is "partitions deleted". Either carries whether the
//! effective inactive-topic policy deletes topics, or `None` when unread.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{build_topic_workspace, TopicWorkspaceDto};
use penguin_lib::broker::envelope::BrokerErrorCode;
use penguin_lib::broker::ports::AgeScope;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use support::console_fixture::{assert_non_loading, console_route, loading_targets};
use support::open_topic::open;
use support::recording_broker::{RecordingBroker, Reply};
use support::workspace_read::{gate, orders_stats_key, request, workspace, workspace_envelope};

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
    match workspace(
        &gone_broker,
        &registry,
        &gate(&session, "orders", false),
        AgeScope::Measured,
    )
    .await
    {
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

#[tokio::test]
async fn zero_partitioned_stats_without_listed_partitions_are_partitions_deleted() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "ghost", false).await;
    match workspace(
        &broker,
        &registry,
        &gate(&session, "ghost", true),
        AgeScope::Measured,
    )
    .await
    {
        TopicWorkspaceDto::PartitionsDeleted {
            full_name,
            deleted_by_inactive_policy,
        } => {
            assert_eq!(full_name, "persistent://public/p1/ghost");
            assert_eq!(deleted_by_inactive_policy, Some(true));
        }
        other => panic!("expected partitionsDeleted, got {other:?}"),
    }
}
