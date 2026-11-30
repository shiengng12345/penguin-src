//! Tests for `broker::adapters::pulsar::admin_rest`, split into their own
//! file (via `#[path]`, same convention as `stats_tests.rs`). Included as
//! `mod tests;` from `admin_rest.rs`, so everything below is that module's
//! body directly — `super::` reaches its private items, including
//! `stats_request_path`.

use super::*;
use proptest::prelude::*;
use serde_json::Value;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio::time::{timeout, Duration};

fn fpms_topup() -> TopicRef {
    TopicRef {
        tenant: "public".into(),
        namespace: "default".into(),
        topic: "fpms_topup".into(),
        persistent: true,
    }
}

async fn read_request(stream: &mut tokio::net::TcpStream) -> String {
    let mut request = Vec::new();
    let mut buffer = [0_u8; 1024];
    while request.len() < 64 * 1024 {
        let read = stream
            .read(&mut buffer)
            .await
            .expect("HTTP test server should read the request");
        if read == 0 {
            break;
        }
        request.extend_from_slice(&buffer[..read]);
        if request.windows(4).any(|window| window == b"\r\n\r\n") {
            break;
        }
    }
    String::from_utf8_lossy(&request).into_owned()
}

async fn serve_once(listener: TcpListener, response: Vec<u8>) -> String {
    let (mut stream, _) = listener
        .accept()
        .await
        .expect("HTTP test server should accept one request");
    let request = read_request(&mut stream).await;
    let _ = stream.write_all(&response).await;
    request
}

async fn serve_oversized_close_delimited_body(listener: TcpListener) -> String {
    let (mut stream, _) = listener
        .accept()
        .await
        .expect("HTTP test server should accept one request");
    let request = read_request(&mut stream).await;
    let _ = stream
        .write_all(b"HTTP/1.1 200 OK\r\nConnection: close\r\n\r\n")
        .await;

    // Write the close-delimited body in bounded chunks. A single 16 MiB
    // write can make the fixture itself block behind the client's early
    // rejection, turning the assertion into a transport timeout instead of
    // exercising the response-byte budget.
    let chunk = vec![b'x'; 1024 * 1024];
    let mut remaining = TEST_CLOSE_DELIMITED_BODY_LIMIT_BYTES as usize + 1;
    while remaining > 0 {
        let size = remaining.min(chunk.len());
        if stream.write_all(&chunk[..size]).await.is_err() {
            break;
        }
        remaining -= size;
    }
    request
}

const TEST_CLOSE_DELIMITED_BODY_LIMIT_BYTES: u64 = 1024;

fn local_http_url(listener: &TcpListener) -> String {
    format!(
        "http://{}",
        listener.local_addr().expect("listener has an address")
    )
}

fn response(status: &str, headers: &str, body: &[u8]) -> Vec<u8> {
    let mut output = format!("HTTP/1.1 {status}\r\n{headers}").into_bytes();
    output.extend_from_slice(
        format!(
            "Content-Length: {}\r\nConnection: close\r\n\r\n",
            body.len()
        )
        .as_bytes(),
    );
    output.extend_from_slice(body);
    output
}

/// Task 1, spec §12.3 — corrected in fix round 1: the literal spec text
/// lists five parameters, not three (the original task brief paraphrased
/// only `getPreciseBacklog`/`subscriptionBacklogSize`/
/// `getEarliestTimeInBacklog`, omitting `excludePublishers`/
/// `excludeConsumers`). `get_topic_stats` must not silently inherit
/// whatever the broker's REST default happens to be for any of the five —
/// it must ask explicitly. Pinning the literal query string (rather than
/// only the `StatsRequestScope` struct in `stats_tests.rs`) is what
/// actually proves the URL this module builds carries them, not just that
/// the constant backing it has the right values.
#[test]
fn get_topic_stats_requests_the_safe_scope_explicitly() {
    let path = PulsarAdminRest::stats_request_path(&fpms_topup());
    assert!(
        path.contains("getPreciseBacklog=false"),
        "expected getPreciseBacklog=false in {path}"
    );
    assert!(
        path.contains("subscriptionBacklogSize=false"),
        "expected subscriptionBacklogSize=false in {path}"
    );
    assert!(
        path.contains("getEarliestTimeInBacklog=true"),
        "expected getEarliestTimeInBacklog=true in {path} (spec §6.1, Phase 0 V4b)"
    );
    assert!(
        path.contains("excludePublishers=false"),
        "expected excludePublishers=false in {path}"
    );
    assert!(
        path.contains("excludeConsumers=false"),
        "expected excludeConsumers=false in {path}"
    );
}

/// Not enough to build a string with the right substrings in it — the URL
/// this produces has to be exactly the one that reaches `get_raw`'s
/// `guard.check(&url)` call unmodified and passes it, the same origin check
/// every other request on this adapter goes through. `EndpointGuard` only
/// ever compares scheme/host/port (see its own doc), so a query string can
/// never be the thing that gets a request rejected here — this test proves
/// that stays true for all five parameters, rather than assuming it.
#[test]
fn the_url_carrying_those_parameters_passes_the_endpoint_guard() {
    let base = "http://localhost:8080";
    let guard = EndpointGuard::new(base).expect("guard for a plain http origin");
    let url = format!(
        "{base}{}",
        PulsarAdminRest::stats_request_path(&fpms_topup())
    );
    assert!(url.contains(
        "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&\
         excludePublishers=false&excludeConsumers=false"
    ));
    guard
        .check(&url)
        .expect("the guard must let the real request URL through");
}

/// Spec §6.1 / Phase 0 V4b: the shipped scope deliberately asks for the
/// backlog age and nothing else beyond the safe defaults.
#[test]
fn the_scope_backing_the_url_requests_only_the_backlog_age() {
    // Constants: checked when the test compiles.
    const {
        assert!(!TOPIC_STATS_REQUEST_SCOPE.precise_backlog);
        assert!(!TOPIC_STATS_REQUEST_SCOPE.subscription_backlog_size);
        assert!(TOPIC_STATS_REQUEST_SCOPE.earliest_time_in_backlog);
        assert!(!TOPIC_STATS_REQUEST_SCOPE.exclude_publishers);
        assert!(!TOPIC_STATS_REQUEST_SCOPE.exclude_consumers);
        assert!(!crate::broker::stats::TOPIC_STATS_NO_AGE_SCOPE.earliest_time_in_backlog);
    }
}

#[tokio::test]
async fn a_redirect_is_rejected_without_forwarding_the_bearer_token() {
    for status in [
        "301 Moved Permanently",
        "302 Found",
        "307 Temporary Redirect",
        "308 Permanent Redirect",
    ] {
        let destination = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("redirect destination should bind");
        let origin = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("redirect origin should bind");
        let destination_url = local_http_url(&destination);
        let origin_url = local_http_url(&origin);
        let origin_task = tokio::spawn(serve_once(
            origin,
            response(
                status,
                &format!("Location: {destination_url}/admin/v2/clusters\r\n"),
                b"redirect",
            ),
        ));

        let adapter =
            PulsarAdminRest::new(origin_url, 1_000, true, Some("redirect-secret".to_string()))
                .expect("local HTTP adapter should build");
        let error = adapter
            .list_clusters()
            .await
            .expect_err("Admin REST must fail closed on a redirect");
        assert_eq!(
            error.code,
            BrokerErrorCode::ReadOnlyBlocked,
            "status={status}"
        );
        assert!(error.message.contains("redirect"), "status={status}");

        let request = origin_task.await.expect("origin server task should finish");
        assert!(
            request
                .to_ascii_lowercase()
                .contains("authorization: bearer redirect-secret"),
            "status={status}"
        );
        assert!(
            timeout(Duration::from_millis(150), destination.accept()).await.is_err(),
            "redirect target must not receive a second request; status={status}"
        );
    }
}

#[tokio::test]
async fn a_declared_oversized_response_is_rejected_before_buffering_the_body() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("HTTP test server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MAX_RESPONSE_BYTES + 1
        )
        .into_bytes(),
    ));

    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = adapter
        .list_clusters()
        .await
        .expect_err("a response above the memory budget must fail closed");
    assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    assert!(error.message.contains("exceeded"));
    let request = task.await.unwrap();
    assert!(request.starts_with("GET /admin/v2/clusters HTTP/1.1"));
}

#[tokio::test]
async fn a_response_exactly_at_the_body_limit_is_accepted() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("HTTP test server should bind");
    let url = local_http_url(&listener);
    let body = vec![b'x'; MAX_RESPONSE_BYTES as usize];
    let task = tokio::spawn(serve_once(
        listener,
        response("200 OK", "Content-Type: text/plain\r\n", &body),
    ));

    let adapter = PulsarAdminRest::new(url, 5_000, true, None).unwrap();
    let version = adapter
        .broker_version()
        .await
        .expect("the exact response limit is inclusive");
    assert_eq!(version.len(), MAX_RESPONSE_BYTES as usize);
    assert!(task
        .await
        .unwrap()
        .starts_with("GET /admin/v2/brokers/version HTTP/1.1"));
}

#[tokio::test]
async fn a_chunked_response_exactly_at_the_body_limit_is_accepted() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_request(&mut stream).await;
        stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .await
            .unwrap();
        let chunk = vec![b'x'; 1024 * 1024];
        let mut remaining = MAX_RESPONSE_BYTES as usize;
        while remaining > 0 {
            let size = remaining.min(chunk.len());
            stream
                .write_all(format!("{size:X}\r\n").as_bytes())
                .await
                .unwrap();
            stream.write_all(&chunk[..size]).await.unwrap();
            stream.write_all(b"\r\n").await.unwrap();
            remaining -= size;
        }
        stream.write_all(b"0\r\n\r\n").await.unwrap();
        request
    });

    let adapter = PulsarAdminRest::new(url, 10_000, true, None).unwrap();
    let version = adapter
        .broker_version()
        .await
        .expect("chunked response exactly at the limit is valid");
    assert_eq!(version.len(), MAX_RESPONSE_BYTES as usize);
    assert!(task
        .await
        .unwrap()
        .starts_with("GET /admin/v2/brokers/version HTTP/1.1"));
}

#[tokio::test]
async fn a_chunked_response_is_bounded_even_without_content_length() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("HTTP test server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_request(&mut stream).await;
        let _ = stream
            .write_all(
                b"HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n",
            )
            .await;
        let mut remaining = MAX_RESPONSE_BYTES as usize + 1;
        let chunk = vec![b'x'; 1024 * 1024];
        while remaining > 0 {
            let size = remaining.min(chunk.len());
            if stream
                .write_all(format!("{size:X}\r\n").as_bytes())
                .await
                .is_err()
            {
                break;
            }
            if stream.write_all(&chunk[..size]).await.is_err() {
                break;
            }
            if stream.write_all(b"\r\n").await.is_err() {
                break;
            }
            remaining -= size;
        }
        request
    });

    let adapter = PulsarAdminRest::new(url, 5_000, true, None).unwrap();
    let error = adapter
        .list_clusters()
        .await
        .expect_err("chunked responses must use the same body budget");
    assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    assert!(task
        .await
        .unwrap()
        .starts_with("GET /admin/v2/clusters HTTP/1.1"));
}

#[tokio::test]
async fn a_single_oversized_close_delimited_body_is_bounded() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("HTTP test server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_oversized_close_delimited_body(listener));

    let adapter = PulsarAdminRest::new(url, 5_000, true, None)
        .unwrap()
        .with_test_response_body_limit(TEST_CLOSE_DELIMITED_BODY_LIMIT_BYTES);
    let error = adapter
        .list_clusters()
        .await
        .expect_err("a single oversized body must fail closed");
    assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    assert!(error.message.contains("exceeded"));
    assert!(task
        .await
        .unwrap()
        .starts_with("GET /admin/v2/clusters HTTP/1.1"));
}

#[tokio::test]
async fn a_401_response_is_not_retried_into_a_request_storm() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("HTTP test server should bind");
    let url = local_http_url(&listener);
    let (second_request_tx, second_request_rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener.accept().await.unwrap();
        let request = read_request(&mut stream).await;
        let _ = stream
            .write_all(&response(
                "401 Unauthorized",
                "Content-Type: application/json\r\n",
                br#"{"reason":"unauthorized"}"#,
            ))
            .await;
        let second = timeout(Duration::from_millis(150), listener.accept())
            .await
            .is_ok();
        let _ = second_request_tx.send(second);
        request
    });

    let adapter = PulsarAdminRest::new(url, 1_000, true, Some("secret".into())).unwrap();
    let error = adapter
        .list_clusters()
        .await
        .expect_err("401 must be surfaced as one authentication failure");
    assert_eq!(error.code, BrokerErrorCode::AuthenticationFailed);
    assert!(!second_request_rx.await.unwrap());
    assert!(task
        .await
        .unwrap()
        .contains("GET /admin/v2/clusters HTTP/1.1"));
}

#[tokio::test]
async fn broker_reason_is_redacted_before_it_reaches_the_public_error() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        response(
            "403 Forbidden",
            "Content-Type: application/json\r\n",
            br#"{"reason":"proxy echoed Bearer leaked-token and token=also-secret"}"#,
        ),
    ));

    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = adapter
        .list_clusters()
        .await
        .expect_err("a server reason must still be mapped as an authorization error");
    assert_eq!(error.code, BrokerErrorCode::Forbidden);
    assert!(!error.message.contains("leaked-token"));
    assert!(!error.message.contains("also-secret"));
    assert!(error.message.contains("Bearer ***"));
    assert!(error.message.contains("token=***"));
    let _ = task.await.unwrap();
}

#[tokio::test]
async fn a_not_modified_response_is_not_described_as_a_redirect() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response("304 Not Modified", "", b"")));

    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = adapter
        .list_clusters()
        .await
        .expect_err("304 is not a usable Admin response");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
    assert!(error.message.contains("not-modified"));
    assert!(!error.message.contains("redirect"));
    let _ = task.await.unwrap();
}

#[tokio::test]
async fn invalid_utf8_in_a_success_body_is_not_reported_as_a_broker_version() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response("200 OK", "", &[0xff, 0xfe])));

    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = adapter
        .broker_version()
        .await
        .expect_err("invalid UTF-8 must not become a version string");
    assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    assert!(task
        .await
        .unwrap()
        .starts_with("GET /admin/v2/brokers/version HTTP/1.1"));
}

#[tokio::test]
async fn invalid_utf8_in_an_http_error_body_does_not_hide_the_status_classification() {
    for (status, expected_code) in [
        ("401 Unauthorized", BrokerErrorCode::AuthenticationFailed),
        ("403 Forbidden", BrokerErrorCode::Forbidden),
        ("429 Too Many Requests", BrokerErrorCode::RateLimited),
        (
            "503 Service Unavailable",
            BrokerErrorCode::SourceUnavailable,
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = local_http_url(&listener);
        let task = tokio::spawn(serve_once(listener, response(status, "", &[0xff, 0xfe])));

        let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
        let error = adapter
            .list_clusters()
            .await
            .expect_err("an HTTP error must remain an HTTP error even with invalid UTF-8");
        assert_eq!(error.code, expected_code, "status={status}");
        let _ = task.await.unwrap();
    }
}

#[test]
fn broker_names_are_encoded_as_single_rest_path_segments() {
    let topic = TopicRef {
        tenant: "tenant/evil?query#fragment".into(),
        namespace: "namespace%2Fshadow".into(),
        topic: "orders#next?x=1".into(),
        persistent: true,
    };
    let path = topic.rest_path();

    assert_eq!(
        path,
        "persistent/tenant%2Fevil%3Fquery%23fragment/namespace%252Fshadow/orders%23next%3Fx%3D1"
    );
    assert_eq!(
        path.split('/').count(),
        4,
        "only the four structural segments remain"
    );
    assert!(!path.contains('?'), "a topic value must not start a query");
    assert!(
        !path.contains('#'),
        "a topic value must not start a fragment"
    );
}

#[test]
fn ordinary_broker_names_keep_a_readable_rest_path() {
    assert_eq!(
        fpms_topup().rest_path(),
        "persistent/public/default/fpms_topup"
    );
}

#[test]
fn dot_segments_and_double_encoding_cannot_escape_the_topic_path() {
    let topic = TopicRef {
        tenant: "..".into(),
        namespace: "../../admin".into(),
        topic: "orders%2Fshadow".into(),
        persistent: true,
    };
    let path = topic.rest_path();

    assert_eq!(
        path,
        "persistent/%252E%252E/%2E%2E%2F%2E%2E%2Fadmin/orders%252Fshadow"
    );
    assert!(!path.contains("/../"));
    assert!(!path.contains("/./"));
    assert!(
        path.contains("%252F"),
        "already-encoded slash must stay data"
    );
    assert_eq!(path.split('/').count(), 4);

    let single_dot = TopicRef {
        tenant: ".".into(),
        namespace: "default".into(),
        topic: "orders".into(),
        persistent: true,
    };
    assert_eq!(single_dot.rest_path(), "persistent/%252E/default/orders");
}

#[test]
fn admin_base_url_rejects_path_query_and_fragment() {
    for url in [
        "http://localhost:8080/admin",
        "http://localhost:8080?token=secret",
        "http://localhost:8080/#fragment",
    ] {
        let error = PulsarAdminRest::new(url.to_string(), 1_000, true, None)
            .expect_err("Admin adapter must receive an origin, not a URL suffix");
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked, "url={url}");
    }
}

#[test]
fn admin_base_url_parse_failure_is_a_local_policy_rejection_not_http_forbidden() {
    for url in ["not-a-url", "ftp://localhost:8080"] {
        let error = PulsarAdminRest::new(url.to_string(), 1_000, true, None)
            .expect_err("invalid Admin origins must fail before any HTTP request");
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked, "url={url}");
    }
}

#[tokio::test]
async fn encoded_dot_segments_remain_opaque_on_the_http_wire() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        response("200 OK", "Content-Type: application/json\r\n", b"{}"),
    ));

    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let topic = TopicRef {
        tenant: "..".into(),
        namespace: "../../admin".into(),
        topic: "orders%2Fshadow".into(),
        persistent: true,
    };
    adapter
        .get_topic_stats(&topic)
        .await
        .expect("encoded topic path should be accepted by the local HTTP server");

    let request = task.await.unwrap();
    let request_line = request.lines().next().unwrap_or_default();
    assert!(
        request_line.contains(
            "/admin/v2/persistent/%252E%252E/%2E%2E%2F%2E%2E%2Fadmin/orders%252Fshadow/stats?"
        ),
        "request line was: {request_line}"
    );
    assert!(!request_line.contains("/../"));
    assert!(!request_line.contains("/./"));
}

proptest! {
    #[test]
    fn arbitrary_broker_name_stays_one_path_segment(
        segment in prop::collection::vec(any::<char>(), 0..=64)
            .prop_map(|chars| chars.into_iter().collect::<String>()),
    ) {
        let encoded = encode_rest_path_segment(&segment);
        prop_assert!(!encoded.contains('/'), "encoded segment escaped: {encoded}");
        prop_assert!(!encoded.contains('?'), "encoded segment started a query: {encoded}");
        prop_assert!(!encoded.contains('#'), "encoded segment started a fragment: {encoded}");
    }
}

#[derive(Debug, Clone, Copy)]
enum B1Endpoint {
    NonPersistentTopics,
    PartitionMetadata,
    PartitionedStatsAggregate,
    PartitionedStatsPerPartition,
    LatestSchema,
    SchemaVersion,
    NamespaceRetention,
    NamespaceMessageTtl,
    NamespaceBacklogQuotaMap,
}

impl B1Endpoint {
    const ALL: &'static [Self] = &[
        Self::NonPersistentTopics,
        Self::PartitionMetadata,
        Self::PartitionedStatsAggregate,
        Self::PartitionedStatsPerPartition,
        Self::LatestSchema,
        Self::SchemaVersion,
        Self::NamespaceRetention,
        Self::NamespaceMessageTtl,
        Self::NamespaceBacklogQuotaMap,
    ];

    fn request_target(self) -> &'static str {
        match self {
            Self::NonPersistentTopics => "/admin/v2/non-persistent/public/default",
            Self::PartitionMetadata => {
                "/admin/v2/persistent/public/default/fpms_topup/partitions?checkAllowAutoCreation=false"
            }
            Self::PartitionedStatsAggregate => {
                "/admin/v2/persistent/public/default/fpms_topup/partitioned-stats?perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionedStatsPerPartition => {
                "/admin/v2/persistent/public/default/fpms_topup/partitioned-stats?perPartition=true&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            Self::LatestSchema => "/admin/v2/schemas/public/default/fpms_topup/schema",
            Self::SchemaVersion => "/admin/v2/schemas/public/default/fpms_topup/schema/7",
            Self::NamespaceRetention => "/admin/v2/namespaces/public/default/retention",
            Self::NamespaceMessageTtl => "/admin/v2/namespaces/public/default/messageTTL",
            Self::NamespaceBacklogQuotaMap => {
                "/admin/v2/namespaces/public/default/backlogQuotaMap"
            }
        }
    }

    fn success_fixture(self) -> &'static str {
        match self {
            Self::NonPersistentTopics => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/non-persistent-topics-success-synthetic-unverified.json"
            ),
            Self::PartitionMetadata => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/partition-metadata-success-synthetic-unverified.json"
            ),
            Self::PartitionedStatsAggregate | Self::PartitionedStatsPerPartition => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/partitioned-stats-success-synthetic-unverified.json"
            ),
            Self::LatestSchema => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/latest-schema-success-synthetic-unverified.json"
            ),
            Self::SchemaVersion => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/schema-version-success-synthetic-unverified.json"
            ),
            Self::NamespaceRetention => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-retention-success-synthetic-unverified.json"
            ),
            Self::NamespaceMessageTtl => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-message-ttl-success-synthetic-unverified.json"
            ),
            Self::NamespaceBacklogQuotaMap => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-backlog-quota-success-synthetic-unverified.json"
            ),
        }
    }

    fn empty_fixture(self) -> &'static str {
        match self {
            Self::NonPersistentTopics => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/non-persistent-topics-empty-synthetic-unverified.json"
            ),
            Self::PartitionMetadata => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/partition-metadata-empty-synthetic-unverified.json"
            ),
            Self::PartitionedStatsAggregate | Self::PartitionedStatsPerPartition => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/partitioned-stats-empty-synthetic-unverified.json"
            ),
            Self::LatestSchema => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/latest-schema-empty-synthetic-unverified.json"
            ),
            Self::SchemaVersion => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/schema-version-empty-synthetic-unverified.json"
            ),
            Self::NamespaceRetention => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-retention-empty-synthetic-unverified.json"
            ),
            Self::NamespaceMessageTtl => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-message-ttl-empty-synthetic-unverified.json"
            ),
            Self::NamespaceBacklogQuotaMap => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-backlog-quota-empty-synthetic-unverified.json"
            ),
        }
    }

    fn missing_fields_fixture(self) -> &'static str {
        match self {
            Self::NonPersistentTopics => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/non-persistent-topics-missing-fields-synthetic-unverified.json"
            ),
            Self::PartitionMetadata => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/partition-metadata-missing-fields-synthetic-unverified.json"
            ),
            Self::PartitionedStatsAggregate | Self::PartitionedStatsPerPartition => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/partitioned-stats-missing-fields-synthetic-unverified.json"
            ),
            Self::LatestSchema => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/latest-schema-missing-fields-synthetic-unverified.json"
            ),
            Self::SchemaVersion => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/schema-version-missing-fields-synthetic-unverified.json"
            ),
            Self::NamespaceRetention => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-retention-missing-fields-synthetic-unverified.json"
            ),
            Self::NamespaceMessageTtl => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-message-ttl-missing-fields-synthetic-unverified.json"
            ),
            Self::NamespaceBacklogQuotaMap => include_str!(
                "../../../../../tests/fixtures/broker/observe-b1/namespace-backlog-quota-missing-fields-synthetic-unverified.json"
            ),
        }
    }

    async fn call(self, adapter: &PulsarAdminRest) -> Result<Value, BrokerError> {
        let topic = fpms_topup();
        match self {
            Self::NonPersistentTopics => adapter
                .list_non_persistent_topics(&topic.tenant, &topic.namespace)
                .await
                .map(|value| serde_json::to_value(value).expect("topic list is JSON")),
            Self::PartitionMetadata => adapter.get_topic_partition_metadata(&topic).await,
            Self::PartitionedStatsAggregate => {
                adapter
                    .get_topic_partitioned_stats(&topic, PartitionedStatsMode::Aggregate)
                    .await
            }
            Self::PartitionedStatsPerPartition => {
                adapter
                    .get_topic_partitioned_stats(&topic, PartitionedStatsMode::PerPartition)
                    .await
            }
            Self::LatestSchema => adapter.get_latest_schema(&topic).await,
            Self::SchemaVersion => adapter.get_schema_version(&topic, 7).await,
            Self::NamespaceRetention => {
                adapter
                    .get_namespace_retention(&topic.tenant, &topic.namespace)
                    .await
            }
            Self::NamespaceMessageTtl => {
                adapter
                    .get_namespace_message_ttl(&topic.tenant, &topic.namespace)
                    .await
            }
            Self::NamespaceBacklogQuotaMap => {
                adapter
                    .get_namespace_backlog_quota_map(&topic.tenant, &topic.namespace)
                    .await
            }
        }
    }
}

fn fixture_value(fixture: &str) -> Value {
    serde_json::from_str(fixture).expect("synthetic-unverified fixture is valid JSON")
}

async fn invoke_b1_endpoint(
    endpoint: B1Endpoint,
    status: &str,
    body: &[u8],
    timeout_ms: u64,
) -> (Result<Value, BrokerError>, String) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("B1 fixture server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        response(status, "Content-Type: application/json\r\n", body),
    ));
    let adapter = PulsarAdminRest::new(url, timeout_ms, true, None)
        .expect("B1 local HTTP adapter should build");
    let result = endpoint.call(&adapter).await;
    let request = task.await.expect("B1 fixture server should finish");
    (result, request)
}

fn assert_exact_request_line(request: &str, target: &str) {
    let expected = format!("GET {target} HTTP/1.1");
    assert_eq!(request.lines().next().unwrap_or_default(), expected);
}

#[tokio::test]
async fn every_b1_endpoint_uses_an_exact_get_path_and_preserves_success_json() {
    for endpoint in B1Endpoint::ALL {
        let expected = fixture_value(endpoint.success_fixture());
        let (result, request) = invoke_b1_endpoint(
            *endpoint,
            "200 OK",
            endpoint.success_fixture().as_bytes(),
            1_000,
        )
        .await;
        let actual = result.expect("success fixture must reach the typed Admin method");
        assert_eq!(actual, expected, "endpoint={endpoint:?}");
        assert_exact_request_line(&request, endpoint.request_target());
    }
}

#[tokio::test]
async fn every_b1_endpoint_preserves_an_explicit_empty_response_without_inventing_defaults() {
    for endpoint in B1Endpoint::ALL {
        let expected = fixture_value(endpoint.empty_fixture());
        let (result, request) = invoke_b1_endpoint(
            *endpoint,
            "200 OK",
            endpoint.empty_fixture().as_bytes(),
            1_000,
        )
        .await;
        let actual = result.expect("empty JSON fixture must remain a successful raw response");
        assert_eq!(actual, expected, "endpoint={endpoint:?}");
        assert_exact_request_line(&request, endpoint.request_target());
    }
}

#[tokio::test]
async fn every_b1_endpoint_has_invalid_json_and_missing_field_evidence() {
    let invalid_json = include_bytes!(
        "../../../../../tests/fixtures/broker/observe-b1/invalid-json-synthetic-unverified.txt"
    );
    for endpoint in B1Endpoint::ALL {
        let (invalid_result, invalid_request) =
            invoke_b1_endpoint(*endpoint, "200 OK", invalid_json, 1_000).await;
        let invalid_error = invalid_result.expect_err("invalid JSON must not be accepted");
        assert_eq!(invalid_error.code, BrokerErrorCode::MalformedResponse);
        assert_exact_request_line(&invalid_request, endpoint.request_target());

        let missing = endpoint.missing_fields_fixture();
        let (missing_result, missing_request) =
            invoke_b1_endpoint(*endpoint, "200 OK", missing.as_bytes(), 1_000).await;
        if matches!(endpoint, B1Endpoint::NonPersistentTopics) {
            let error =
                missing_result.expect_err("a missing list shape must not become an empty list");
            assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
        } else {
            let actual = missing_result.expect("raw B1 object must preserve missing fields");
            assert_eq!(actual, fixture_value(missing), "endpoint={endpoint:?}");
        }
        assert_exact_request_line(&missing_request, endpoint.request_target());
    }
}

#[tokio::test]
async fn every_b1_endpoint_uses_the_shared_http_error_mapping() {
    let cases = [
        (
            "401 Unauthorized",
            401,
            BrokerErrorCode::AuthenticationFailed,
            false,
        ),
        ("403 Forbidden", 403, BrokerErrorCode::Forbidden, false),
        ("404 Not Found", 404, BrokerErrorCode::NotFound, false),
        (
            "429 Too Many Requests",
            429,
            BrokerErrorCode::RateLimited,
            true,
        ),
        (
            "503 Service Unavailable",
            503,
            BrokerErrorCode::SourceUnavailable,
            true,
        ),
    ];
    for endpoint in B1Endpoint::ALL {
        for (status, status_code, expected_code, retryable) in cases {
            let body = match status_code {
                401 => include_bytes!(
                    "../../../../../tests/fixtures/broker/observe-b1/errors-401-synthetic-unverified.json"
                )
                .as_slice(),
                403 => include_bytes!(
                    "../../../../../tests/fixtures/broker/observe-b1/errors-403-synthetic-unverified.json"
                )
                .as_slice(),
                404 => include_bytes!(
                    "../../../../../tests/fixtures/broker/observe-b1/errors-404-synthetic-unverified.json"
                )
                .as_slice(),
                429 => include_bytes!(
                    "../../../../../tests/fixtures/broker/observe-b1/errors-429-synthetic-unverified.json"
                )
                .as_slice(),
                503 => include_bytes!(
                    "../../../../../tests/fixtures/broker/observe-b1/errors-503-synthetic-unverified.json"
                )
                .as_slice(),
                _ => unreachable!("all B1 status cases have a fixture"),
            };
            let (result, request) = invoke_b1_endpoint(*endpoint, status, body, 1_000).await;
            let error = result.expect_err("non-success status must not become a value");
            assert_eq!(
                error.code, expected_code,
                "endpoint={endpoint:?}, status={status_code}"
            );
            assert_eq!(
                error.retryable, retryable,
                "endpoint={endpoint:?}, status={status_code}"
            );
            assert_exact_request_line(&request, endpoint.request_target());
        }
    }
}

#[tokio::test]
async fn a_b1_request_timeout_is_classified_without_retrying_or_changing_the_request_line() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("timeout fixture server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(async move {
        let (mut stream, _) = listener
            .accept()
            .await
            .expect("timeout request should arrive");
        let request = read_request(&mut stream).await;
        tokio::time::sleep(Duration::from_millis(1_500)).await;
        request
    });
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = B1Endpoint::PartitionedStatsPerPartition
        .call(&adapter)
        .await
        .expect_err("a stalled B1 response must time out");
    assert_eq!(error.code, BrokerErrorCode::Timeout);
    assert!(error.retryable);
    let request = task.await.expect("timeout fixture server should finish");
    assert_exact_request_line(
        &request,
        B1Endpoint::PartitionedStatsPerPartition.request_target(),
    );
}

#[tokio::test]
async fn a_b1_response_above_the_registered_body_budget_is_rejected_before_body_decode() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("budget fixture server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        format!(
            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MAX_RESPONSE_BYTES + 1
        )
        .into_bytes(),
    ));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = B1Endpoint::PartitionMetadata
        .call(&adapter)
        .await
        .expect_err("B1 body budget must fail closed");
    assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    assert!(error.message.contains("exceeded"));
    let request = task.await.expect("budget fixture server should finish");
    assert_exact_request_line(&request, B1Endpoint::PartitionMetadata.request_target());
}

#[tokio::test]
async fn an_http_status_wins_over_an_oversized_error_body() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("error budget fixture server should bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        format!(
            "HTTP/1.1 401 Unauthorized\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MAX_RESPONSE_BYTES + 1
        )
        .into_bytes(),
    ));

    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let error = B1Endpoint::LatestSchema
        .call(&adapter)
        .await
        .expect_err("HTTP authentication status must remain authoritative");
    assert_eq!(error.code, BrokerErrorCode::AuthenticationFailed);
    let request = task
        .await
        .expect("error budget fixture server should finish");
    assert_exact_request_line(&request, B1Endpoint::LatestSchema.request_target());
}

#[tokio::test]
async fn schema_b1_path_segments_are_encoded_before_the_request_reaches_http() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        response("200 OK", "Content-Type: application/json\r\n", b"{}"),
    ));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let topic = TopicRef {
        tenant: "tenant/evil?query#fragment".into(),
        namespace: "namespace%2Fshadow".into(),
        topic: "orders#next?x=1".into(),
        persistent: true,
    };
    adapter
        .get_schema_version(&topic, 7)
        .await
        .expect("encoded schema path should be accepted by the local server");
    let request = task.await.unwrap();
    assert_exact_request_line(
        &request,
        "/admin/v2/schemas/tenant%2Fevil%3Fquery%23fragment/namespace%252Fshadow/orders%23next%3Fx%3D1/schema/7",
    );
}

#[tokio::test]
async fn a_shared_pool_never_lets_more_than_four_requests_in_flight() {
    use std::sync::atomic::{AtomicUsize, Ordering::SeqCst};
    use std::sync::Arc;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let in_flight = Arc::new(AtomicUsize::new(0));
    let peak = Arc::new(AtomicUsize::new(0));
    let server = {
        let (in_flight, peak) = (in_flight.clone(), peak.clone());
        tokio::spawn(async move {
            let mut handlers = Vec::new();
            for _ in 0..10 {
                let (mut stream, _) = listener.accept().await.expect("accept");
                let (in_flight, peak) = (in_flight.clone(), peak.clone());
                handlers.push(tokio::spawn(async move {
                    let now = in_flight.fetch_add(1, SeqCst) + 1;
                    peak.fetch_max(now, SeqCst);
                    let _ = read_request(&mut stream).await;
                    tokio::time::sleep(Duration::from_millis(150)).await;
                    in_flight.fetch_sub(1, SeqCst);
                    let _ = stream
                        .write_all(&response(
                            "200 OK",
                            "Content-Type: application/json\r\n",
                            b"[\"standalone\"]",
                        ))
                        .await;
                }));
            }
            for handler in handlers {
                handler.await.expect("handler");
            }
        })
    };
    let pool = Arc::new(tokio::sync::Semaphore::new(
        crate::broker::admin_pool::ADMIN_MAX_IN_FLIGHT_PER_CONNECTION,
    ));
    let adapter = Arc::new(
        PulsarAdminRest::new(url, 5_000, true, None)
            .expect("adapter")
            .with_pool(pool),
    );
    let calls: Vec<_> = (0..10)
        .map(|_| {
            let adapter = adapter.clone();
            tokio::spawn(async move { adapter.list_clusters().await })
        })
        .collect();
    for call in calls {
        assert_eq!(
            call.await.expect("join").expect("ok"),
            vec!["standalone".to_string()]
        );
    }
    server.await.expect("server");
    let peak = peak.load(SeqCst);
    assert!(peak <= 4, "peak in-flight was {peak}");
    assert!(
        peak >= 2,
        "the fixture must overlap requests to prove anything (peak {peak})"
    );
}

#[test]
fn the_pool_is_one_semaphore_per_connection_id() {
    use crate::broker::admin_pool::{connection_admin_pool, ADMIN_MAX_IN_FLIGHT_PER_CONNECTION};
    let a1 = connection_admin_pool("pool-test-a");
    let a2 = connection_admin_pool("pool-test-a");
    let b = connection_admin_pool("pool-test-b");
    assert!(std::sync::Arc::ptr_eq(&a1, &a2));
    assert!(!std::sync::Arc::ptr_eq(&a1, &b));
    assert_eq!(a1.available_permits(), ADMIN_MAX_IN_FLIGHT_PER_CONNECTION);
}

#[tokio::test]
async fn waiting_for_a_permit_is_bounded_by_the_admin_timeout() {
    let pool = std::sync::Arc::new(tokio::sync::Semaphore::new(1));
    let _held = pool.clone().acquire_owned().await.unwrap();
    let adapter = PulsarAdminRest::new("http://127.0.0.1:9".to_string(), 5_000, true, None)
        .expect("adapter")
        .with_pool(pool);
    // The production wait is ADMIN_OPERATION_TIMEOUT_MS (10 s); the bound
    // itself is what is under test, so use a short one.
    let error = adapter
        .acquire_admin_permit_within(std::time::Duration::from_millis(50))
        .await
        .expect_err("must time out, not wait forever");
    assert_eq!(
        error.code,
        crate::broker::envelope::BrokerErrorCode::Timeout
    );
}

#[tokio::test]
async fn runtime_settings_are_reduced_inside_the_adapter() {
    let body = br#"{"statsUpdateFrequencyInSecs":"60","brokerDeleteInactiveTopicsEnabled":"true","tokenSecretKey":"data:SECRET-RUNTIME-VALUE"}"#;
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(
        listener,
        response("200 OK", "Content-Type: application/json\r\n", body),
    ));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
    let settings = adapter
        .get_broker_runtime_settings()
        .await
        .expect("settings");
    let request = task.await.expect("server");
    assert_exact_request_line(&request, "/admin/v2/brokers/configuration/runtime");
    assert_eq!(settings.stats_update_frequency_secs, Some(60));
    assert!(!format!("{settings:?}").contains("SECRET-RUNTIME-VALUE"));
}

#[tokio::test]
async fn a_denied_runtime_configuration_keeps_its_http_classification() {
    for (status, code) in [
        ("401 Unauthorized", BrokerErrorCode::AuthenticationFailed),
        ("403 Forbidden", BrokerErrorCode::Forbidden),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = local_http_url(&listener);
        let task = tokio::spawn(serve_once(
            listener,
            response(status, "", br#"{"reason":"superuser required"}"#),
        ));
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
        let error = adapter.get_broker_runtime_settings().await.unwrap_err();
        task.await.expect("server");
        assert_eq!(error.code, code, "{status}");
    }
}

#[tokio::test]
async fn inactive_policy_reads_use_exact_get_paths_and_treat_an_empty_body_as_unset() {
    let topic = TopicRef {
        tenant: "public".into(),
        namespace: "p1".into(),
        topic: "orders".into(),
        persistent: true,
    };
    for (body, expected) in [
        (&b""[..], None),
        (
            &br#"{"deleteWhileInactive":false}"#[..],
            Some(serde_json::json!({"deleteWhileInactive": false})),
        ),
    ] {
        let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
        let url = local_http_url(&listener);
        let task = tokio::spawn(serve_once(listener, response("200 OK", "", body)));
        let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
        let result = adapter
            .get_namespace_inactive_topic_policies("public", "p1")
            .await
            .expect("ok");
        assert_eq!(result, expected);
        assert_exact_request_line(
            &task.await.expect("server"),
            "/admin/v2/namespaces/public/p1/inactiveTopicPolicies",
        );
    }
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response("200 OK", "", b"")));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
    assert_eq!(
        adapter
            .get_topic_inactive_topic_policies_applied(&topic)
            .await
            .expect("ok"),
        None
    );
    assert_exact_request_line(
        &task.await.expect("server"),
        "/admin/v2/persistent/public/p1/orders/inactiveTopicPolicies?applied=true",
    );
}

#[tokio::test]
async fn broker_stats_topics_is_one_exact_get() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response("200 OK", "", b"{}")));
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).expect("adapter");
    assert_eq!(
        adapter.get_broker_stats_topics().await.expect("ok"),
        serde_json::json!({})
    );
    assert_exact_request_line(
        &task.await.expect("server"),
        "/admin/v2/broker-stats/topics",
    );
}

/// Phase 0 V5 open item: a multi-broker 307 on every Phase 1 summary-path
/// read fails closed (`READ_ONLY_BLOCKED`), carries the word "redirect", and
/// the `Location` target never receives a request. Fixture:
/// `synthetic-unverified`, modelled on Pulsar's `Response.temporaryRedirect`
/// topic-owner redirect (owner host in `Location`, `authoritative=false`,
/// empty body). Standalone never redirects (Phase 0 V5), so no live capture
/// exists.
#[tokio::test]
async fn the_recorded_multi_broker_307_fails_closed_on_every_phase1_summary_read() {
    let recorded =
        include_str!("../../../../tests/fixtures/broker/console-p1/admin-307-redirect.http")
            .replace("\r\n", "\n")
            .replace('\n', "\r\n");
    let topic = fpms_topup();
    for call in 0..8 {
        let destination = TcpListener::bind("127.0.0.1:0").await.expect("destination");
        let origin = TcpListener::bind("127.0.0.1:0").await.expect("origin");
        let reply = recorded.replace(
            "http://broker-2.pulsar.internal:8080",
            &local_http_url(&destination),
        );
        let origin_url = local_http_url(&origin);
        let task = tokio::spawn(serve_once(origin, reply.into_bytes()));
        let adapter = PulsarAdminRest::new(origin_url, 1_000, true, None).expect("adapter");
        let error = match call {
            0 => adapter.list_topics("public", "p1").await.map(|_| ()),
            1 => adapter
                .list_partitioned_topics("public", "p1")
                .await
                .map(|_| ()),
            2 => adapter
                .list_non_persistent_topics("public", "p1")
                .await
                .map(|_| ()),
            3 => adapter
                .list_non_persistent_partitioned_topics("public", "p1")
                .await
                .map(|_| ()),
            4 => adapter.get_broker_stats_topics().await.map(|_| ()),
            5 => adapter.get_broker_runtime_settings().await.map(|_| ()),
            6 => adapter
                .get_namespace_inactive_topic_policies("public", "p1")
                .await
                .map(|_| ()),
            _ => adapter
                .get_topic_inactive_topic_policies_applied(&topic)
                .await
                .map(|_| ()),
        }
        .expect_err("a 307 must never be followed");
        task.await.expect("origin served");
        assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked, "call {call}");
        assert!(
            error.message.contains("redirect"),
            "call {call}: {}",
            error.message
        );
        assert!(
            timeout(Duration::from_millis(150), destination.accept())
                .await
                .is_err(),
            "call {call}: the Location target must not be contacted"
        );
    }
}

/// The read path sends GET only: a registered write request (whose
/// `method()` now reports PUT) handed to it is refused before any
/// connection, never silently downgraded to a GET of the topic path.
#[tokio::test]
async fn the_read_path_refuses_a_registered_write_request_without_connecting() {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind");
    let url = local_http_url(&listener);
    let adapter = PulsarAdminRest::new(url, 1_000, true, None).unwrap();
    let create = AdminRequest::create_non_partitioned_topic(&fpms_topup()).unwrap();
    let error = adapter.get_raw(&create).await.expect_err("not a GET");
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
    assert!(timeout(Duration::from_millis(150), listener.accept())
        .await
        .is_err());
}

// --- message entry reads (get_entry: examinemessage, ledger entry) -----------------------

async fn entry_read(
    status: &str,
    headers: &str,
    body: &[u8],
    limit: Option<u64>,
) -> (Result<EntryResponse, BrokerError>, String) {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    let task = tokio::spawn(serve_once(listener, response(status, headers, body)));
    let mut adapter = PulsarAdminRest::new(url, 1_000, true, Some("entry-secret".to_string())).unwrap();
    if let Some(limit) = limit {
        adapter = adapter.with_test_response_body_limit(limit);
    }
    let result = adapter.examine_message(&fpms_topup(), false, 3).await;
    (result, task.await.unwrap())
}

#[tokio::test]
async fn an_entry_read_sends_the_token_and_keeps_only_the_pulsar_headers() {
    let (result, request) = entry_read(
        "200 OK",
        "X-Pulsar-Message-ID: 31:0\r\nX-Pulsar-num-batch-message: 2\r\nServer: jetty\r\nContent-Type: application/octet-stream\r\n",
        b"\x00\x01body",
        None,
    )
    .await;
    let entry = result.unwrap();
    assert_eq!(entry.status, 200);
    assert_eq!(entry.body, b"\x00\x01body");
    assert_eq!(entry.capped, None);
    let mut names: Vec<&str> = entry.headers.iter().map(|(name, _)| name.as_str()).collect();
    names.sort_unstable();
    assert_eq!(names, vec!["x-pulsar-message-id", "x-pulsar-num-batch-message"], "only x-pulsar-* headers");
    assert!(entry.headers.contains(&("x-pulsar-message-id".to_string(), "31:0".to_string())));
    assert!(request.starts_with("GET /admin/v2/persistent/public/default/fpms_topup/examinemessage?initialPosition=earliest&messagePosition=3 HTTP/1.1"), "{request}");
    assert!(request.to_ascii_lowercase().contains("authorization: bearer entry-secret"));
}

#[tokio::test]
async fn an_entry_read_passes_nothing_there_through_and_maps_every_other_failure() {
    for (status, kept) in [("404 Not Found", 404), ("405 Method Not Allowed", 405), ("412 Precondition Failed", 412)] {
        let (result, _) = entry_read(status, "", b"{\"reason\":\"no message\"}", None).await;
        assert_eq!(result.unwrap().status, kept, "{status}");
    }
    for (status, code) in [
        ("500 Internal Server Error", None),
        ("401 Unauthorized", Some(BrokerErrorCode::AuthenticationFailed)),
        ("403 Forbidden", Some(BrokerErrorCode::Forbidden)),
    ] {
        let (result, _) = entry_read(status, "", b"{\"reason\":\"boom\"}", None).await;
        let error = result.expect_err(status);
        if let Some(code) = code {
            assert_eq!(error.code, code, "{status}");
        }
    }
}

#[tokio::test]
async fn an_entry_read_refuses_a_redirect() {
    let (result, _) = entry_read("302 Found", "Location: http://127.0.0.1:1/elsewhere\r\n", b"", None).await;
    let error = result.unwrap_err();
    assert_eq!(error.code, BrokerErrorCode::ReadOnlyBlocked);
    assert!(error.message.contains("redirect"));
}

#[tokio::test]
async fn an_entry_past_the_limit_is_cut_there_and_marked() {
    let (result, _) = entry_read("200 OK", "X-Pulsar-Message-ID: 1:2\r\n", &[b'x'; 64], Some(16)).await;
    let entry = result.unwrap();
    assert_eq!(entry.body.len(), 16);
    assert_eq!(entry.capped, Some(16));
}

/// UAT 2026-11-29 (m41455-23/24): a namespace with no retention / TTL of its own answers 200 with an empty body;
/// that was "MalformedResponse: EOF", shown as unknown. It is "not set" (null): the broker's default applies.
#[tokio::test]
async fn an_empty_retention_or_ttl_body_is_not_set() {
    for endpoint in [B1Endpoint::NamespaceRetention, B1Endpoint::NamespaceMessageTtl] {
        let (result, _) = invoke_b1_endpoint(endpoint, "200 OK", b"", 1_000).await;
        assert_eq!(result.expect("empty body is not set, not malformed"), Value::Null, "endpoint={endpoint:?}");
    }
}

/// Two brokers behind a load balancer that picks one per TCP connection (CP UAT: active topics flapped between
/// loaded and idle). `brokers` is what `/admin/v2/brokers/{cluster}` lists; only the first `reachable` of them are
/// ever answered by the balancer.
async fn balanced_brokers(brokers: usize, reachable: usize) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    tokio::spawn(async move {
        let mut connection = 0usize;
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let broker = connection % reachable;
            connection += 1;
            tokio::spawn(async move {
                let mut buf = vec![0u8; 8192];
                loop {
                    let Ok(n) = socket.read(&mut buf).await else { return };
                    if n == 0 {
                        return;
                    }
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = request.split_whitespace().nth(1).unwrap_or("").to_owned();
                    let body = match path.as_str() {
                        "/admin/v2/clusters" => serde_json::json!(["c1"]),
                        "/admin/v2/brokers/c1" => serde_json::json!((0..brokers).map(|i| format!("broker-{i}:8080")).collect::<Vec<_>>()),
                        "/admin/v2/broker-stats/topics" => serde_json::json!({ "public/default": { format!("0x{broker}0000000_0x{broker}fffffff"): { "persistent": {
                            format!("persistent://public/default/on-broker-{broker}"): { "msgRateIn": 0.68, "publishers": [], "subscriptions": {} }
                        } } } }),
                        _ => serde_json::json!({ "reason": "not found" }),
                    };
                    let text = body.to_string();
                    let head = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n", text.len());
                    if socket.write_all(format!("{head}{text}").as_bytes()).await.is_err() {
                        return;
                    }
                }
            });
        }
    });
    url
}

/// Every broker's slice is read and merged: a topic loaded on either broker is in the snapshot, call after call.
#[tokio::test]
async fn the_snapshot_covers_every_broker_behind_the_balancer() {
    let adapter = PulsarAdminRest::new(balanced_brokers(2, 2).await, 2_000, true, None).unwrap();
    for _ in 0..10 {
        let raw = adapter.get_broker_stats_topics().await.unwrap();
        let snapshot = crate::broker::stats_snapshot::parse_namespace_snapshot(&raw, "public", "default").unwrap();
        let names: Vec<&String> = snapshot.topics.keys().collect();
        assert_eq!(names, ["persistent://public/default/on-broker-0", "persistent://public/default/on-broker-1"], "{raw}");
        assert_eq!(snapshot.unseen_brokers, None);
    }
}

/// A broker the balancer never reaches: the snapshot says so, and a topic it does not list is unknown, never idle.
#[tokio::test]
async fn a_broker_never_reached_makes_the_snapshot_partial_not_idle() {
    let adapter = PulsarAdminRest::new(balanced_brokers(3, 2).await, 2_000, true, None).unwrap();
    let raw = adapter.get_broker_stats_topics().await.unwrap();
    let snapshot = crate::broker::stats_snapshot::parse_namespace_snapshot(&raw, "public", "default").unwrap();
    assert_eq!(snapshot.unseen_brokers, Some((2, 3)), "{raw}");
    let (state, _, reasons) = crate::broker::topic_summary_join::classify_row_with(false, &["persistent://public/default/elsewhere".to_owned()], Some(Ok(&snapshot)));
    assert_eq!(state, crate::broker::topic_summary::TopicLoadState::Unknown, "{reasons:?}");
}

/// Reviewer: one broker that loads a bundle between two answers is still one broker, and a failed extra read keeps
/// what was read (marked partial) instead of failing the whole snapshot.
#[test]
fn a_broker_whose_bundles_change_is_one_broker() {
    let answer = |bundles: &[&str]| serde_json::json!({ "public/default": bundles.iter().map(|b| (b.to_string(), serde_json::json!({}))).collect::<serde_json::Map<_, _>>() });
    let mut merged = BrokerStatsMerge::default();
    merged.add(answer(&["0x0_0x1"]));
    merged.add(answer(&["0x0_0x1", "0x1_0x2"]));
    assert_eq!(merged.seen(), 1);
    merged.add(answer(&["0x8_0x9"]));
    merged.add(answer(&[]));
    merged.add(answer(&[]));
    assert_eq!(merged.seen(), 3);
}

#[tokio::test]
async fn a_failed_extra_read_keeps_the_first_answer_marked_partial() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = local_http_url(&listener);
    tokio::spawn(async move {
        let mut stats_reads = 0usize;
        loop {
            let Ok((mut socket, _)) = listener.accept().await else { return };
            let mut buf = vec![0u8; 8192];
            let Ok(n) = socket.read(&mut buf).await else { continue };
            let request = String::from_utf8_lossy(&buf[..n]).to_string();
            let path = request.split_whitespace().nth(1).unwrap_or("").to_owned();
            let (status, body) = match path.as_str() {
                "/admin/v2/clusters" => ("200 OK", serde_json::json!(["c1"]).to_string()),
                "/admin/v2/brokers/c1" => ("200 OK", serde_json::json!(["a:8080", "b:8080"]).to_string()),
                "/admin/v2/broker-stats/topics" => {
                    stats_reads += 1;
                    if stats_reads == 1 {
                        ("200 OK", serde_json::json!({ "public/default": { "0x0_0x1": { "persistent": { "persistent://public/default/t": { "msgRateIn": 1.0 } } } } }).to_string())
                    } else {
                        ("500 Internal Server Error", serde_json::json!({ "reason": "busy" }).to_string())
                    }
                }
                _ => ("404 Not Found", "{}".to_owned()),
            };
            let _ = socket.write_all(format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()).await;
        }
    });
    let adapter = PulsarAdminRest::new(url, 2_000, true, None).unwrap();
    let raw = adapter.get_broker_stats_topics().await.expect("the first answer is kept");
    let snapshot = crate::broker::stats_snapshot::parse_namespace_snapshot(&raw, "public", "default").unwrap();
    assert_eq!((snapshot.topics.len(), snapshot.unseen_brokers), (1, Some((1, 2))), "{raw}");
}
