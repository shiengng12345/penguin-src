//! Spec §11, Invariant 9 — restored tabs and an opened topic. Tabs restored
//! after an app restart, a reconnect or a connection switch issue no topic
//! read until activated; activation goes through the §4.2 rule; after it the
//! workspace reads (and its refresh ticks) touch that topic only, and they
//! stop when the tab closes. Every other topic gets only non-loading reads.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{build_topic_summaries, OpenTopicResultDto, TopicWorkspaceDto};
use penguin_lib::broker::ports::AgeScope;
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use support::console_fixture::{assert_non_loading, console_route, loading_targets, v6b_settings};
use support::open_topic::open;
use support::recording_broker::RecordingBroker;
use support::workspace_read::{gate, workspace_envelope};

const ORDERS: &str = "persistent://public/p1/orders";

async fn refresh(
    broker: &RecordingBroker,
    registry: &TopicSessionRegistry,
    session: &str,
    name: &str,
) -> Option<TopicWorkspaceDto> {
    workspace_envelope(
        broker,
        registry,
        &gate(session, name, false),
        AgeScope::Measured,
    )
    .await
    .data
}

#[tokio::test]
async fn restart_reconnect_and_switch_issue_no_read_for_restored_tabs() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;

    // Before: a session where `orders` was opened and read.
    let before_restart = TopicSessionRegistry::new();
    let old_session = before_restart.begin("c1", 1);
    open(&broker, &before_restart, &old_session, "orders", false).await;
    assert!(refresh(&broker, &before_restart, &old_session, "orders")
        .await
        .is_some());

    // App restart: the registry is new; the persisted tab still names the old session.
    let registry = TopicSessionRegistry::new();
    broker.clear();
    assert!(refresh(&broker, &registry, &old_session, "orders")
        .await
        .is_none());
    assert!(
        broker.requests().is_empty(),
        "restart: a restored tab issued {:?}",
        broker.requests()
    );

    // Reconnect: a new session for the same connection ends the old one.
    let first = registry.begin("c1", 1);
    open(&broker, &registry, &first, "orders", false).await;
    let reconnected = registry.begin("c1", 1);
    broker.clear();
    assert!(refresh(&broker, &registry, &first, "orders")
        .await
        .is_none());
    assert!(refresh(&broker, &registry, &reconnected, "orders")
        .await
        .is_none());
    assert!(
        broker.requests().is_empty(),
        "reconnect: {:?}",
        broker.requests()
    );

    // Connection switch away and back: still nothing until activated.
    let _other = registry.begin("c2", 1);
    let back = registry.begin("c1", 1);
    broker.clear();
    assert!(refresh(&broker, &registry, &back, "orders").await.is_none());
    assert!(refresh(&broker, &registry, &back, "idle").await.is_none());
    assert!(
        broker.requests().is_empty(),
        "switch: {:?}",
        broker.requests()
    );

    // Activation goes through the §4.2 rule: the idle tab needs the confirm and stays unread.
    broker.clear();
    assert!(matches!(
        open(&broker, &registry, &back, "idle", false).await,
        OpenTopicResultDto::ConfirmRequired { .. }
    ));
    assert!(refresh(&broker, &registry, &back, "idle").await.is_none());
    assert_non_loading(&broker.requests());

    // The loaded tab opens directly; its refresh ticks read that topic only.
    assert!(matches!(
        open(&broker, &registry, &back, "orders", false).await,
        OpenTopicResultDto::Opened { .. }
    ));
    broker.clear();
    for _ in 0..3 {
        assert!(refresh(&broker, &registry, &back, "orders").await.is_some());
    }
    let loading = loading_targets(&broker.requests());
    assert!(
        loading.len() >= 9,
        "three ticks of stats + internalStats + applied policy: {loading:#?}"
    );
    assert!(
        loading
            .iter()
            .all(|t| t.starts_with("/admin/v2/persistent/public/p1/orders/")),
        "{loading:#?}"
    );

    // Closing the tab stops it.
    registry.close(&back, ORDERS);
    broker.clear();
    assert!(refresh(&broker, &registry, &back, "orders").await.is_none());
    assert!(broker.requests().is_empty());
}

#[tokio::test]
async fn with_one_topic_opened_every_other_topic_still_gets_only_non_loading_reads() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    open(&broker, &registry, &session, "orders", false).await;
    broker.clear();
    for _ in 0..3 {
        // Review m7: a failing summary call must fail the test, not pass it
        // vacuously with no table read at all.
        let summaries = build_topic_summaries(&admin, "public", "p1", true, Some(&v6b_settings()))
            .await
            .data
            .expect("summaries");
        assert!(summaries.rows.iter().any(|row| row.short_name == "idle"));
        refresh(&broker, &registry, &session, "orders")
            .await
            .expect("orders refresh");
    }
    let loading = loading_targets(&broker.requests());
    assert!(
        loading
            .iter()
            .all(|t| t.starts_with("/admin/v2/persistent/public/p1/orders/")),
        "{loading:#?}"
    );
    for other in ["idle", "events", "half", "ghost", "no-publishers"] {
        let prefix = format!("/admin/v2/persistent/public/p1/{other}/");
        assert!(
            !loading.iter().any(|t| t.starts_with(&prefix)),
            "{other} was loaded"
        );
    }
}
