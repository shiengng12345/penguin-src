//! Offline: how long the queue view waits before its first lane, against a
//! loopback broker that holds every answer 300 ms (a remote Pulsar over SASE),
//! through the app's pool of 4 Admin requests per connection. Opening the
//! topic, then the page's first queue read: the open's reads run side by side,
//! and the first draw needs only the stats (the cursors follow in the next read,
//! kept in the proof's strict order).
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{open_topic_with, queue_numbers_gated, queue_snapshot_gated, OpenTopicRequest, OpenTopicResultDto};
use penguin_lib::broker::queue::{CursorMemory, CursorRead};
use penguin_lib::broker::topic_session::TopicSessionRegistry;
use std::sync::Arc;
use std::time::{Duration, Instant};
use support::console_fixture::{console_route, topic, v6b_settings};
use support::recording_broker::{RecordingBroker, Reply, Route};

const LATENCY: Duration = Duration::from_millis(300);

/// The console fixture on a one-broker cluster, every answer held `LATENCY`.
fn slow_route() -> Route {
    let route = console_route(vec![
        ("GET /admin/v2/clusters", Reply::json(200, r#"["c1"]"#)),
        ("GET /admin/v2/brokers/c1", Reply::json(200, r#"["broker-0:8080"]"#)),
    ]);
    Arc::new(move |method: &str, target: &str, body: &[u8]| route(method, target, body).delayed(LATENCY))
}

#[tokio::test]
async fn the_first_lane_takes_three_round_trips_not_eight() {
    let broker = RecordingBroker::canned(slow_route()).await;
    let registry = TopicSessionRegistry::new();
    let session = registry.begin("c1", 1);
    let admin = PulsarAdminRest::new(broker.url.clone(), 5_000, true, None)
        .unwrap()
        .with_pool(Arc::new(tokio::sync::Semaphore::new(4)));
    let request = OpenTopicRequest { session_id: session.clone(), connection_id: "c1".into(), config_version: 1, topic: topic("orders"), confirmed: false };

    let started = Instant::now();
    let opened = open_topic_with(&admin, &registry, &request, Some(&v6b_settings())).await.expect("open");
    let open_ms = started.elapsed();
    assert!(matches!(opened, OpenTopicResultDto::Opened { .. }), "{opened:?}");
    let snapshot = queue_numbers_gated(&admin, &registry, &session, "c1", 1, &topic("orders"), Some(false)).await.expect("first draw");
    let drawn = started.elapsed();

    let calls = broker.requests();
    eprintln!("open {} ms, first lane {} ms, {} calls: {calls:#?}", open_ms.as_millis(), drawn.as_millis(), calls.len());
    assert_eq!(snapshot.partitions.len(), 1);
    assert_eq!(calls.len(), 7, "6 open reads, then one stats read");
    // The open's six reads in two waves of the pool of 4, then one stats read: three round trips, with room for a slow
    // machine; the old chain was eight.
    assert!(drawn < LATENCY * 4, "first lane after {} ms", drawn.as_millis());
    assert_eq!(snapshot.cursors, CursorRead::NotRequested);

    // The first draw left the topic's first look alone: the next read (even one not asking) takes the cursors, in the
    // proof's strict order: numbers, cursors, numbers.
    broker.clear();
    let memory = CursorMemory::default();
    let full = queue_snapshot_gated(&admin, &registry, &memory, &session, "c1", 1, &topic("orders"), Some(false), false, &[]).await.expect("cursors");
    assert_eq!(full.cursors, CursorRead::Read);
    let paths: Vec<String> = broker.requests().iter().map(|r| r.split('?').next().unwrap().to_owned()).collect();
    assert_eq!(
        paths,
        [
            "GET /admin/v2/persistent/public/p1/orders/stats",
            "GET /admin/v2/persistent/public/p1/orders/internalStats",
            "GET /admin/v2/persistent/public/p1/orders/stats",
        ]
    );
}
