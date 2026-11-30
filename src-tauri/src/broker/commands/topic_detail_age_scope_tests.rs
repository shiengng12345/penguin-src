//! Ruling B13 (Plan 1b Task 1, fix round 1): only an opened topic's detail
//! read asks the broker for the backlog age. The legacy namespace overview
//! (`sample_overview`, up to `MAX_OVERVIEW_TOPICS_SAMPLED` topics the user
//! never opened) must send `getEarliestTimeInBacklog=false`, so it never
//! adds the spec §6.1 "Age cost" to its background reads. Proved on the HTTP
//! wire: the real `PulsarAdminRest` talks to a loopback server that records
//! every request target. The same wire proves the overview reads only the
//! topics the open rule lets it read (Phase 0 V6c), judged from the topic
//! lists read live, never from the cached list's partitions. Included as
//! `mod age_scope_tests;` from `topic_detail.rs`.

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
    } else if target == "/admin/v2/broker-stats/topics" {
        // Loaded on this broker: the topics the tests expect read.
        r#"{"public/default":{"0x00000000_0xffffffff":{"persistent":{"persistent://public/default/first":{},"persistent://public/default/second":{}}}}}"#
            .to_string()
    } else if target == "/admin/v2/namespaces/public/default/inactiveTopicPolicies" {
        // Pulsar deletes a topic with no subscription after a minute without use.
        r#"{"inactiveTopicDeleteMode":"delete_when_no_subscriptions","maxInactiveDurationSeconds":60,"deleteWhileInactive":true}"#
            .to_string()
    } else if target == "/admin/v2/persistent/public/default" {
        // Listed now: the plain topics, and no partition of `ghost`.
        r#"["persistent://public/default/first","persistent://public/default/second","persistent://public/default/quiet"]"#
            .to_string()
    } else if target == "/admin/v2/persistent/public/default/partitioned" {
        // `ghost` is partitioned, and the broker deleted every partition of it.
        r#"["persistent://public/default/ghost"]"#.to_string()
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
    let (_, _, warnings, unavailable) =
        sample_overview(&admin, "public", "default", &items, None).await;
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

/// Phase 0 V6c: reading an idle topic loads it, and under a deleting
/// inactive-topic policy Pulsar may then delete it with its messages. A plain
/// topic is read only when it is loaded, like a partitioned one; a partitioned
/// topic whose partitions were deleted is never read; each one left unread is
/// counted and named with its reason, never as "not found".
#[tokio::test]
async fn the_overview_reads_only_loaded_topics_and_says_why_it_left_the_rest() {
    let server = recording_server().await;
    let admin = PulsarAdminRest::new(server.url.clone(), 2_000, true, None).expect("adapter");

    let items = [item("first"), item("ghost"), item("quiet")];
    let (_, _, warnings, unavailable) =
        sample_overview(&admin, "public", "default", &items, None).await;
    let sent = server.targets.lock().unwrap().clone();
    assert!(
        !sent
            .iter()
            .any(|t| t.contains("/default/ghost") || t.contains("/default/quiet")),
        "the overview read a topic it must leave unread: {sent:?}"
    );
    assert!(
        sent.iter()
            .any(|t| t.starts_with("/admin/v2/persistent/public/default/first/stats?")),
        "{sent:?}"
    );
    assert!(
        sent.iter()
            .any(|t| t == "/admin/v2/persistent/public/default/first/internalStats"),
        "{sent:?}"
    );
    assert_eq!(unavailable, 2, "{warnings:?}");
    assert_eq!(warnings.len(), 2, "{warnings:?}");
    assert!(
        warnings[0].starts_with(
            "topic \"persistent://public/default/ghost\": not read: Partitions deleted by the \
             broker; only the partitioned metadata remains."
        ),
        "{warnings:?}"
    );
    assert!(
        warnings[1].starts_with(
            "topic \"persistent://public/default/quiet\": not read: Not loaded on this broker"
        ) && warnings[1].contains("its inactive-topic policy deletes inactive topics"),
        "{warnings:?}"
    );
}

/// A broker whose namespace policy deletes inactive topics: `topics` and
/// `parents` answer the two namespace lists (`None`: that list fails),
/// `loaded` names the snapshot's topics, and every stats read answers.
async fn lists_broker(
    topics: Option<&[&str]>,
    parents: Option<&[&str]>,
    loaded: &[&str],
) -> crate::ops::http::mock::Mock {
    use crate::ops::http::mock::{serve, Resp};
    use serde_json::json;
    fn names(short: &[&str]) -> Vec<String> {
        short
            .iter()
            .map(|name| format!("persistent://public/default/{name}"))
            .collect()
    }
    fn list(names: &Option<Vec<String>>) -> Resp {
        match names {
            Some(names) => Resp::json(200, json!(names)),
            None => Resp::json(500, json!({ "reason": "list unavailable" })),
        }
    }
    let (topics, parents) = (topics.map(names), parents.map(names));
    let loaded: serde_json::Map<String, serde_json::Value> = names(loaded)
        .into_iter()
        .map(|name| (name, json!({})))
        .collect();
    serve(move |req| match req.path.split('?').next().unwrap_or_default() {
        "/admin/v2/brokers/version" => Resp::text(200, "4.2.4"),
        "/admin/v2/persistent/public/default" => list(&topics),
        "/admin/v2/persistent/public/default/partitioned" => list(&parents),
        "/admin/v2/broker-stats/topics" => Resp::json(
            200,
            json!({ "public/default": { "0x00000000_0xffffffff": { "persistent": loaded } } }),
        ),
        "/admin/v2/namespaces/public/default/inactiveTopicPolicies" => Resp::json(
            200,
            json!({ "inactiveTopicDeleteMode": "delete_when_no_subscriptions", "maxInactiveDurationSeconds": 60, "deleteWhileInactive": true }),
        ),
        path if path.ends_with("stats") || path.ends_with("/internalStats") => {
            Resp::json(200, json!({ "subscriptions": {}, "cursors": {} }))
        }
        _ => Resp::json(404, json!({ "reason": "not part of the fixture" })),
    })
    .await
}

/// A cached row of a partitioned topic, with the partitions it listed then.
fn cached(name: &str, partitions: &[&str]) -> TopicSummaryDto {
    TopicSummaryDto {
        partitions: partitions.len(),
        partition_names: partitions
            .iter()
            .map(|partition| format!("persistent://public/default/{partition}"))
            .collect(),
        ..item(name)
    }
}

/// The overview's warnings, its not-read count and every request it sent.
async fn overview_of(
    broker: &crate::ops::http::mock::Mock,
    items: &[TopicSummaryDto],
) -> (Vec<String>, usize, Vec<String>) {
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).expect("adapter");
    let (_, _, warnings, unavailable) =
        sample_overview(&admin, "public", "default", items, None).await;
    let sent = broker.requests().into_iter().map(|req| req.path).collect();
    (warnings, unavailable, sent)
}

/// The cached list picks which topics are sampled, never their partitions.
/// Cached with one partition, `orders` is listed now with two, one of them
/// idle: partial under a deleting policy, so the `partitioned-stats` that
/// would load the idle partition is never sent.
#[tokio::test]
async fn the_overview_judges_a_partitioned_topic_by_the_partitions_listed_now() {
    let broker = lists_broker(
        Some(&["orders-partition-0", "orders-partition-1"]),
        Some(&["orders"]),
        &["orders-partition-0"],
    )
    .await;
    let (warnings, unavailable, sent) =
        overview_of(&broker, &[cached("orders", &["orders-partition-0"])]).await;
    assert!(
        !sent.iter().any(|path| path.contains("/default/orders")),
        "{sent:?}"
    );
    assert_eq!(unavailable, 1, "{warnings:?}");
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].starts_with(
            "topic \"persistent://public/default/orders\": not read: 1 of 2 partitions are in \
             this broker's stats snapshot"
        ),
        "{warnings:?}"
    );
}

/// Cached while only its metadata was left, `orders` has two loaded
/// partitions listed now: it is read, never reported as deleted.
#[tokio::test]
async fn the_overview_reads_a_topic_cached_metadata_only_whose_partitions_are_listed_now() {
    let partitions = ["orders-partition-0", "orders-partition-1"];
    let broker = lists_broker(Some(&partitions), Some(&["orders"]), &partitions).await;
    let (warnings, unavailable, sent) = overview_of(&broker, &[item("orders")]).await;
    assert!(warnings.is_empty(), "{warnings:?}");
    assert_eq!(unavailable, 0);
    assert!(
        sent.iter().any(|path| path.starts_with(
            "/admin/v2/persistent/public/default/orders/partitioned-stats?perPartition=false&"
        )),
        "{sent:?}"
    );
}

/// A topic the cached list still has but the lists no longer do is not read.
#[tokio::test]
async fn the_overview_never_reads_a_cached_topic_the_lists_no_longer_have() {
    let broker = lists_broker(Some(&["first"]), Some(&[]), &["first"]).await;
    let (warnings, unavailable, sent) = overview_of(&broker, &[item("gone")]).await;
    assert!(
        !sent.iter().any(|path| path.contains("/default/gone")),
        "{sent:?}"
    );
    assert_eq!(unavailable, 1);
    assert_eq!(
        warnings,
        [
            "topic \"persistent://public/default/gone\": not read: it is no longer in its \
             namespace's topic lists"
        ]
    );
}

/// With either topic list unreadable the cached partition names are never
/// used: a topic partitioned in the cache, or in the list that did answer, is
/// left unread with the list's error and counted; a loaded plain topic is
/// still read.
#[tokio::test]
async fn the_overview_reads_no_partitioned_topic_while_a_topic_list_fails() {
    let topics: &[&str] = &["first", "orders-partition-0", "orders-partition-1"];
    let parents: &[&str] = &["orders", "ghost"];
    // With the partitioned list down, `ghost` (cached with no partition) is
    // judged as a plain topic: idle, so it is left unread for that reason.
    for (topics, parents, unlisted) in [
        (None, Some(parents), &["ghost", "orders"][..]),
        (Some(topics), None, &["orders"][..]),
    ] {
        let broker = lists_broker(
            topics,
            parents,
            &["first", "orders-partition-0", "orders-partition-1"],
        )
        .await;
        let items = [
            item("first"),
            item("ghost"),
            cached("orders", &["orders-partition-0", "orders-partition-1"]),
        ];
        let (warnings, unavailable, sent) = overview_of(&broker, &items).await;
        assert!(
            !sent
                .iter()
                .any(|path| path.contains("/default/orders") || path.contains("/default/ghost")),
            "{sent:?}"
        );
        assert!(
            sent.iter()
                .any(|path| path.starts_with("/admin/v2/persistent/public/default/first/stats?")),
            "{sent:?}"
        );
        assert_eq!(unavailable, 2, "{warnings:?}");
        for name in unlisted {
            let reason = format!(
                "topic \"persistent://public/default/{name}\": not read: its partitions could \
                 not be listed now ("
            );
            assert!(
                warnings.iter().any(|w| w.starts_with(&reason)),
                "{name}: {warnings:?}"
            );
        }
    }
}

/// With the partitioned list down, a topic cached as plain whose partitions
/// the topic list now names is left unread because its partitions could not
/// be listed, never as an idle plain topic.
#[tokio::test]
async fn the_overview_says_a_cached_plain_topic_with_listed_partitions_could_not_be_listed() {
    let partitions: &[&str] = &["orders-partition-0", "orders-partition-1"];
    let broker = lists_broker(Some(partitions), None, partitions).await;
    let (warnings, unavailable, sent) = overview_of(&broker, &[item("orders")]).await;
    assert!(
        !sent.iter().any(|path| path.contains("/default/orders")),
        "{sent:?}"
    );
    assert_eq!(unavailable, 1);
    assert_eq!(warnings.len(), 1, "{warnings:?}");
    assert!(
        warnings[0].starts_with(
            "topic \"persistent://public/default/orders\": not read: its partitions could not \
             be listed now ("
        ),
        "{warnings:?}"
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
