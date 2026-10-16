//! Ruling B13 (Plan 1b Task 1, fix round 1): only an opened topic's detail
//! read asks the broker for the backlog age. The legacy namespace overview
//! (`sample_overview`, up to `MAX_OVERVIEW_TOPICS_SAMPLED` topics the user
//! never opened) must send `getEarliestTimeInBacklog=false`, so it never
//! adds the spec §6.1 "Age cost" to its background reads. Proved on the HTTP
//! wire: the real `PulsarAdminRest` talks to a loopback server that records
//! every request target. Included as `mod age_scope_tests;` from
//! `topic_detail.rs`.

use super::*;
use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use crate::broker::anomaly::AnomalyKind;
use crate::broker::ports::AgeScope;
use std::sync::{Arc, Mutex};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

struct RecordingServer {
    url: String,
    targets: Arc<Mutex<Vec<String>>>,
    task: tokio::task::JoinHandle<()>,
}

impl Drop for RecordingServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

impl RecordingServer {
    fn stats_targets(&self) -> Vec<String> {
        self.targets
            .lock()
            .unwrap()
            .iter()
            .filter(|target| target.contains("/stats?"))
            .cloned()
            .collect()
    }
}

fn canned_body(target: &str) -> String {
    if target.contains("/internalStats") {
        r#"{"entriesAddedCounter":0,"numberOfEntries":0,"lastConfirmedEntry":"1:0","cursors":{}}"#
            .to_string()
    } else if target.contains("/stats?") {
        r#"{"msgRateIn":0.0,"oldestBacklogMessageAgeSeconds":-1,"subscriptions":{"s":{"msgBacklog":0,"consumers":[]}}}"#
            .to_string()
    } else if target == "/admin/v2/brokers/version" {
        "4.2.4".to_string()
    } else {
        r#"{"reason":"not part of the fixture"}"#.to_string()
    }
}

async fn recording_server() -> RecordingServer {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = format!("http://{}", listener.local_addr().expect("address"));
    let targets = Arc::new(Mutex::new(Vec::new()));
    let log = targets.clone();
    let task = tokio::spawn(async move {
        while let Ok((mut stream, _)) = listener.accept().await {
            let log = log.clone();
            tokio::spawn(async move {
                let mut head = Vec::new();
                let mut chunk = [0_u8; 1024];
                while !head.windows(4).any(|w| w == b"\r\n\r\n") {
                    match stream.read(&mut chunk).await {
                        Ok(0) | Err(_) => return,
                        Ok(read) => head.extend_from_slice(&chunk[..read]),
                    }
                }
                let head = String::from_utf8_lossy(&head).to_string();
                let target = head.split_whitespace().nth(1).unwrap_or("").to_string();
                log.lock().unwrap().push(target.clone());
                let body = canned_body(&target);
                let status = if body.contains("not part of the fixture") {
                    "404 Not Found"
                } else {
                    "200 OK"
                };
                let reply = format!(
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            });
        }
    });
    RecordingServer { url, targets, task }
}

fn item(name: &str) -> TopicSummaryDto {
    TopicSummaryDto {
        full_name: format!("persistent://public/default/{name}"),
        short_name: name.to_string(),
        tenant: "public".to_string(),
        namespace: "default".to_string(),
        persistent: true,
        partitions: 0,
        partition_names: Vec::new(),
    }
}

fn topic(name: &str) -> TopicRef {
    TopicRef {
        tenant: "public".to_string(),
        namespace: "default".to_string(),
        topic: name.to_string(),
        persistent: true,
    }
}

#[tokio::test]
async fn the_overview_never_asks_for_the_backlog_age_and_an_opened_topic_does() {
    let server = recording_server().await;
    let admin = PulsarAdminRest::new(server.url.clone(), 2_000, true, None).expect("adapter");

    let items = [item("first"), item("second")];
    let (_, _, warnings, unavailable) = sample_overview(&admin, "public", "default", &items).await;
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(unavailable, 0);
    let overview = server.stats_targets();
    assert_eq!(overview.len(), 2, "{overview:?}");
    for target in &overview {
        assert!(
            target.contains("getEarliestTimeInBacklog=false"),
            "the overview read an unopened topic with the age scope: {target}"
        );
    }

    server.targets.lock().unwrap().clear();
    let detail = build_topic_detail(&admin, &topic("opened"), AgeScope::Measured)
        .await
        .expect("detail");
    assert!(detail.stats.stats_request_scope.earliest_time_in_backlog);
    let opened = server.stats_targets();
    assert_eq!(
        opened,
        ["/admin/v2/persistent/public/default/opened/stats?getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"]
    );
}

#[tokio::test]
async fn the_overview_stamps_the_no_age_scope_it_actually_sent() {
    let server = recording_server().await;
    let admin = PulsarAdminRest::new(server.url.clone(), 2_000, true, None).expect("adapter");
    let detail = build_topic_detail(&admin, &topic("sampled"), AgeScope::NotMeasured)
        .await
        .expect("detail");
    assert!(!detail.stats.stats_request_scope.earliest_time_in_backlog);
    assert!(server.stats_targets()[0].contains("getEarliestTimeInBacklog=false"));
}

/// Review minor 1: the topic-level age is ignored on purpose, so the reason
/// must not claim the broker failed to report it.
#[tokio::test]
async fn the_topic_level_age_reason_says_it_is_not_trusted() {
    let server = recording_server().await;
    let admin = PulsarAdminRest::new(server.url.clone(), 2_000, true, None).expect("adapter");
    let detail = build_topic_detail(&admin, &topic("opened"), AgeScope::Measured)
        .await
        .expect("detail");
    let check = detail
        .indeterminate
        .iter()
        .find(|check| check.kind == AnomalyKind::BacklogOlderThanThreshold)
        .expect("the topic-level age check is indeterminate");
    assert!(check.reason.contains("not trusted"), "{}", check.reason);
    assert!(!check.reason.contains("did not report"), "{}", check.reason);
}
