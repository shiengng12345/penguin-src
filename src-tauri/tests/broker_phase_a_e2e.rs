//! Live test. Requires: docker compose -f infra/broker/docker-compose.local.yml up -d
//!
//! Task 14: drives the same call sequence the UI does, against the live
//! broker — tenants -> namespaces -> topics (the topology tree's own path),
//! then one explicitly owned run-scoped topic's detail, then anomaly derivation
//! over that topic's live state. This is the regression-testable half
//! of the manual GUI walkthrough (task-14-brief.md, Step 4): it proves the
//! data path end to end without needing a running Tauri window, but it does
//! not — and cannot — prove the window itself renders correctly. See
//! task-14-report.md for the walkthrough checklist a human still owes this
//! phase.
//!
//! The test owns a run-scoped topic and subscription explicitly, deletes both
//! afterward, and asserts on the *shape* of `derive_anomalies` rather than a
//! fixed count. It therefore does not depend on an unavailable business
//! topic or mutate business data.
use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::anomaly::{derive_anomalies, AnomalyKind};
use penguin_lib::broker::ports::{BrokerAdmin, TopicRef};
use penguin_lib::broker::stats::parse_topic_stats;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{SystemTime, UNIX_EPOCH};

mod pulsar_ns;
use pulsar_ns::live_ns;

const ADMIN: &str = "http://localhost:8080";
static FIXTURE_COUNTER: AtomicU64 = AtomicU64::new(0);

fn fixture_topic() -> TopicRef {
    let ns = live_ns();
    let sequence = FIXTURE_COUNTER.fetch_add(1, Ordering::Relaxed);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock must be after the Unix epoch")
        .as_nanos();
    TopicRef {
        tenant: ns.tenant,
        namespace: ns.name,
        topic: format!(
            "broker-phase-a-e2e-{}-{nonce}-{sequence}",
            std::process::id()
        ),
        persistent: true,
    }
}

async fn create_fixture(topic: &TopicRef) {
    let http = reqwest::Client::new();
    let created = http
        .put(format!(
            "{ADMIN}/admin/v2/persistent/{}/{}/{}",
            topic.tenant, topic.namespace, topic.topic
        ))
        .send()
        .await
        .expect("fixture topic create request");
    assert!(
        created.status().is_success(),
        "fixture topic create returned {}",
        created.status()
    );
    let subscription = format!(
        "e2e-sub-{}",
        FIXTURE_COUNTER.fetch_add(1, Ordering::Relaxed)
    );
    let subscribed = http
        .put(format!(
            "{ADMIN}/admin/v2/persistent/{}/{}/{}/subscription/{subscription}",
            topic.tenant, topic.namespace, topic.topic
        ))
        .header("Content-Type", "application/json")
        .body(r#"{"ledgerId":-1,"entryId":-1}"#)
        .send()
        .await
        .expect("fixture subscription create request");
    assert!(
        subscribed.status().is_success(),
        "fixture subscription create returned {}",
        subscribed.status()
    );
}

async fn cleanup_fixture(topic: &TopicRef) {
    let http = reqwest::Client::new();
    let subscriptions: Vec<String> = http
        .get(format!(
            "{ADMIN}/admin/v2/persistent/{}/{}/{}/subscriptions",
            topic.tenant, topic.namespace, topic.topic
        ))
        .send()
        .await
        .expect("fixture subscription list request")
        .json()
        .await
        .expect("fixture subscription list JSON");
    for subscription in subscriptions {
        let deleted = http
            .delete(format!(
                "{ADMIN}/admin/v2/persistent/{}/{}/{}/subscription/{subscription}",
                topic.tenant, topic.namespace, topic.topic
            ))
            .send()
            .await
            .expect("fixture subscription delete request");
        assert!(
            deleted.status().is_success() || deleted.status().as_u16() == 404,
            "fixture subscription delete returned {}",
            deleted.status()
        );
    }
    let deleted = http
        .delete(format!(
            "{ADMIN}/admin/v2/persistent/{}/{}/{}",
            topic.tenant, topic.namespace, topic.topic
        ))
        .send()
        .await
        .expect("fixture topic delete request");
    assert!(
        deleted.status().is_success() || deleted.status().as_u16() == 404,
        "fixture topic delete returned {}",
        deleted.status()
    );
    let topics: Vec<String> = http
        .get(format!(
            "{ADMIN}/admin/v2/persistent/{}/{}",
            topic.tenant, topic.namespace
        ))
        .send()
        .await
        .expect("fixture topic residue request")
        .json()
        .await
        .expect("fixture topic residue JSON");
    assert!(
        !topics
            .iter()
            .any(|name| name.ends_with(&format!("/{}", topic.topic))),
        "fixture topic survived cleanup: {}",
        topic.topic
    );
}

#[tokio::test]
async fn the_console_path_works_against_the_real_broker() {
    let admin = PulsarAdminRest::new(ADMIN.into(), 10_000, true, None).unwrap();
    let topic = fixture_topic();
    create_fixture(&topic).await;

    // 1. tenants -> namespaces -> topics, the tree's own path
    let tenants = admin.list_tenants().await.expect("tenants");
    assert!(tenants.contains(&topic.tenant));

    let namespaces = admin
        .list_namespaces(&topic.tenant)
        .await
        .expect("namespaces");
    let full = format!("{}/{}", topic.tenant, topic.namespace);
    assert!(namespaces.contains(&full));

    let topics = admin
        .list_topics(&topic.tenant, &topic.namespace)
        .await
        .expect("topics");
    assert!(topics
        .iter()
        .any(|name| name.ends_with(&format!("/{}", topic.topic))));

    // 2. topic detail for the explicitly owned fixture topic
    let stats = parse_topic_stats(&admin.get_topic_stats(&topic).await.expect("stats"))
        .expect("stats parse");
    assert!(!stats.subscriptions.is_empty());

    // 3. anomaly derivation runs over real data without panicking, whatever
    //    the live state happens to be
    let found = derive_anomalies(&topic.topic, &stats, 3600);
    for a in &found {
        assert!(
            !a.observed_value.is_empty(),
            "every anomaly names its measurement"
        );
        assert!(
            matches!(
                a.kind,
                AnomalyKind::BacklogWithNoConsumer
                    | AnomalyKind::ConsumerBlockedOnUnacked
                    | AnomalyKind::BacklogOlderThanThreshold
            ),
            "unexpected kind {:?}",
            a.kind
        );
    }
    cleanup_fixture(&topic).await;
}
