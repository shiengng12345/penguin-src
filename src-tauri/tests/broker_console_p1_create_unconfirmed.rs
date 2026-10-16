//! Ruling B20 (B14 M3): only a definite answer may say "not created". A PUT
//! that may have reached the broker without a definite answer (dropped after
//! send, timeout, any 5xx) is never retried; one non-loading list read
//! decides: listed → created with the listed layout, otherwise unknown.
mod support;

use penguin_lib::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use penguin_lib::broker::commands::{
    create_topic_with, CreateTopicErrorCode, CreateTopicRequestDto, CreateTopicResultDto,
};
use penguin_lib::broker::envelope::{BrokerError, BrokerErrorCode};
use penguin_lib::broker::ports::{BrokerTopicCreator, CreateTopicOutcome, TopicRef};
use penguin_lib::broker::security::{WriteGuard, WritePermit};
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::Duration;
use support::console_fixture::{assert_non_loading, console_route};
use support::recording_broker::{RecordingBroker, Reply, Route};

const UNKNOWN: &str = "The topic may have been created; refresh the list to check.";

fn create(name: &str, partitions: u32) -> CreateTopicRequestDto {
    serde_json::from_value(serde_json::json!({
        "tenant": "public", "namespace": "p1", "name": name, "persistent": true, "partitions": partitions
    }))
    .unwrap()
}

async fn run(
    broker: &RecordingBroker,
    timeout_ms: u64,
    name: &str,
    partitions: u32,
) -> CreateTopicResultDto {
    let admin = PulsarAdminRest::new(broker.url.clone(), timeout_ms, true, None).unwrap();
    create_topic_with(
        &admin,
        &admin,
        &WriteGuard::new(false),
        &create(name, partitions),
    )
    .await
}

fn unknown() -> CreateTopicResultDto {
    CreateTopicResultDto::Failed {
        code: CreateTopicErrorCode::OutcomeUnknown,
        message: UNKNOWN.into(),
    }
}

/// The console fixture, answering `put` with `reply`; once the PUT has
/// arrived, `after` overrides the matching GETs (the lists the follow-up
/// existence read sees).
fn after_put(put: &'static str, reply: Reply, after: Vec<(&'static str, Reply)>) -> Route {
    let base = console_route(vec![]);
    let seen = Arc::new(AtomicBool::new(false));
    let after: HashMap<&'static str, Reply> = after.into_iter().collect();
    Arc::new(move |method: &str, target: &str, body: &[u8]| {
        let key = format!("{method} {target}");
        if key == put {
            seen.store(true, Ordering::SeqCst);
            return reply.clone();
        }
        if seen.load(Ordering::SeqCst) {
            if let Some(reply) = after.get(key.as_str()) {
                return reply.clone();
            }
        }
        base(method, target, body)
    })
}

/// Exactly one PUT, and every other request a registered non-loading read.
fn assert_one_put_and_non_loading_reads(broker: &RecordingBroker) {
    let (puts, reads): (Vec<String>, Vec<String>) = broker
        .requests()
        .into_iter()
        .partition(|r| r.starts_with("PUT "));
    assert_eq!(puts.len(), 1, "never retried: {puts:?}");
    assert_non_loading(&reads);
}

const PLAIN_LIST: &str = "GET /admin/v2/persistent/public/p1";
const PARTITIONED_LIST: &str = "GET /admin/v2/persistent/public/p1/partitioned";

#[tokio::test]
async fn a_connection_dropped_after_the_put_was_sent_is_unknown_when_not_listed() {
    let route = after_put(
        "PUT /admin/v2/persistent/public/p1/dropped",
        Reply::hang_up(),
        vec![],
    );
    let broker = RecordingBroker::canned(route).await;
    assert_eq!(run(&broker, 2_000, "dropped", 0).await, unknown());
    assert_one_put_and_non_loading_reads(&broker);
}

#[tokio::test]
async fn a_connection_dropped_after_the_put_is_created_when_the_lists_show_it() {
    let route = after_put(
        "PUT /admin/v2/persistent/public/p1/dropped",
        Reply::hang_up(),
        vec![(
            PLAIN_LIST,
            Reply::json(200, r#"["persistent://public/p1/dropped"]"#),
        )],
    );
    let broker = RecordingBroker::canned(route).await;
    assert_eq!(
        run(&broker, 2_000, "dropped", 0).await,
        CreateTopicResultDto::Created {
            full_name: "persistent://public/p1/dropped".into(),
            partitioned: false,
            partitions: 0
        }
    );
    assert_one_put_and_non_loading_reads(&broker);
}

#[tokio::test]
async fn every_5xx_with_the_topic_absent_is_unknown_not_a_failure() {
    for status in [500, 502, 503, 504] {
        let route = after_put(
            "PUT /admin/v2/persistent/public/p1/flaky",
            Reply::json(status, r#"{"reason":"upstream trouble"}"#),
            vec![],
        );
        let broker = RecordingBroker::canned(route).await;
        assert_eq!(run(&broker, 2_000, "flaky", 0).await, unknown(), "{status}");
        assert_one_put_and_non_loading_reads(&broker);
    }
}

#[tokio::test]
async fn a_5xx_resolved_as_created_reports_the_layout_the_lists_show() {
    let route = after_put(
        "PUT /admin/v2/persistent/public/p1/grown/partitions",
        Reply::json(500, r#"{"reason":"metadata store timeout"}"#),
        vec![
            (
                PLAIN_LIST,
                Reply::json(
                    200,
                    r#"["persistent://public/p1/grown-partition-0","persistent://public/p1/grown-partition-1"]"#,
                ),
            ),
            (
                PARTITIONED_LIST,
                Reply::json(200, r#"["persistent://public/p1/grown"]"#),
            ),
        ],
    );
    let broker = RecordingBroker::canned(route).await;
    assert_eq!(
        run(&broker, 2_000, "grown", 4).await,
        CreateTopicResultDto::Created {
            full_name: "persistent://public/p1/grown".into(),
            partitioned: true,
            partitions: 2
        },
        "the listed layout, not the request's 4"
    );
    assert_one_put_and_non_loading_reads(&broker);
}

#[tokio::test]
async fn a_timed_out_create_is_never_retried_and_the_lists_resolve_it() {
    let slow = || Reply::empty(204).delayed(Duration::from_millis(1_500));
    let put = "PUT /admin/v2/persistent/public/p1/slow";
    let listed = vec![(
        PLAIN_LIST,
        Reply::json(200, r#"["persistent://public/p1/slow"]"#),
    )];
    let broker = RecordingBroker::canned(after_put(put, slow(), listed)).await;
    assert!(matches!(
        run(&broker, 300, "slow", 0).await,
        CreateTopicResultDto::Created {
            partitioned: false,
            partitions: 0,
            ..
        }
    ));
    assert_one_put_and_non_loading_reads(&broker);

    let broker = RecordingBroker::canned(after_put(put, slow(), vec![])).await;
    assert_eq!(run(&broker, 300, "slow", 0).await, unknown());
    assert_one_put_and_non_loading_reads(&broker);

    let failing = vec![(PLAIN_LIST, Reply::json(500, r#"{"reason":"boom"}"#))];
    let broker = RecordingBroker::canned(after_put(put, slow(), failing)).await;
    assert_eq!(
        run(&broker, 300, "slow", 0).await,
        unknown(),
        "a failed list read is unknown too"
    );
    assert_one_put_and_non_loading_reads(&broker);
}

/// The adapter's `Err` means nothing reached the broker (here: connection
/// refused, so not even a PUT is recorded).
struct NeverConnects;

#[async_trait::async_trait]
impl BrokerTopicCreator for NeverConnects {
    async fn create_topic(
        &self,
        _permit: &WritePermit,
        _topic: &TopicRef,
        _partitions: u32,
    ) -> Result<CreateTopicOutcome, BrokerError> {
        Err(BrokerError {
            code: BrokerErrorCode::SourceUnavailable,
            message: "broker transport request failed".into(),
            retryable: true,
        })
    }
}

#[tokio::test]
async fn a_create_that_never_connected_is_definitely_not_created() {
    let broker = RecordingBroker::canned(console_route(vec![])).await;
    let admin = PulsarAdminRest::new(broker.url.clone(), 2_000, true, None).unwrap();
    let result = create_topic_with(
        &admin,
        &NeverConnects,
        &WriteGuard::new(false),
        &create("fresh", 0),
    )
    .await;
    assert_eq!(
        result,
        CreateTopicResultDto::Failed {
            code: CreateTopicErrorCode::Transport,
            message: "The topic was not created: broker transport request failed".into()
        }
    );
    assert_eq!(
        broker.requests(),
        [PLAIN_LIST, PARTITIONED_LIST],
        "only the existence check before the PUT; a definite answer needs no follow-up read"
    );
}

#[tokio::test]
async fn a_refused_existence_check_is_worded_as_a_listing_problem() {
    for (status, message) in [
        (403, "The topics in this namespace could not be listed (permission denied); nothing was created."),
        (401, "The broker did not accept this connection's credentials; the topic was not created."),
    ] {
        let broker = RecordingBroker::canned(console_route(vec![(
            PLAIN_LIST,
            Reply::json(status, r#"{"reason":"no"}"#),
        )]))
        .await;
        assert_eq!(
            run(&broker, 2_000, "fresh", 0).await,
            CreateTopicResultDto::Failed {
                code: CreateTopicErrorCode::Forbidden,
                message: message.into()
            },
            "{status}"
        );
        assert!(broker.requests().iter().all(|r| !r.starts_with("PUT ")));
    }
}
