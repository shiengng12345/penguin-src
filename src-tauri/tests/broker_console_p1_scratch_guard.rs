//! Offline: the Phase 1 live tests' scratch guard (Ruling B7). The live
//! suites write to local Pulsar, which holds real business topics, so the
//! guard and the write audit must refuse everything outside
//! `public/penguin-p1-rs-<tag>-<pid>-<ms>`.
mod support;

use support::console_fixture::console_route;
use support::recording_broker::RecordingBroker;
use support::scratch::{assert_writes_stay_in, is_scratch_namespace, scratch_guard, ADMIN};

const NS: &str = "public/penguin-p1-rs-idle-123-1792161788815";

#[test]
fn only_run_scoped_scratch_namespaces_are_accepted() {
    for ns in [NS, "public/penguin-p1-rs-a1-1-2"] {
        assert!(is_scratch_namespace(ns), "should pass: {ns}");
        assert!(scratch_guard(ns, &format!("{ADMIN}/admin/v2/namespaces/{ns}")).is_ok());
    }
    let refused = [
        "public/default",
        "public/functions",
        "public",
        "",
        // Other prefixes: Phase 0's, other tenants, no `rs`.
        "public/penguin-p0-rs-idle-123-1792161788815",
        "public/penguin-p1-idle-123-1792161788815",
        "pulsar/penguin-p1-rs-idle-123-1792161788815",
        "other/penguin-p1-rs-idle-123-1792161788815",
        " public/penguin-p1-rs-idle-123-1792161788815",
        // Missing or malformed parts.
        "public/penguin-p1-rs-",
        "public/penguin-p1-rs-idle",
        "public/penguin-p1-rs-idle-123",
        "public/penguin-p1-rs--123-456",
        "public/penguin-p1-rs-idle--456",
        "public/penguin-p1-rs-idle-123-",
        "public/penguin-p1-rs-idle-12a-456",
        "public/penguin-p1-rs-idle-123-456x",
        "public/penguin-p1-rs-id_le-123-456",
        // Extra segments.
        "public/penguin-p1-rs-idle-123-456-7",
        "public/penguin-p1-rs-idle-123-456/default",
        "public/penguin-p1-rs-idle-123-456/",
        "public/penguin-p1-rs-idle-123-456/../default",
        "public/penguin-p1-rs-idle/x-123-456",
    ];
    for ns in refused {
        assert!(!is_scratch_namespace(ns), "should be refused: {ns:?}");
        // Even a URL that is "inside" a refused namespace is refused.
        let url = format!("{ADMIN}/admin/v2/persistent/{ns}/t");
        assert!(scratch_guard(ns, &url).is_err(), "guard must refuse {ns:?}");
    }
}

#[test]
fn urls_outside_the_scratch_namespace_are_refused() {
    let ok = [
        format!("{ADMIN}/admin/v2/namespaces/{NS}"),
        format!("{ADMIN}/admin/v2/persistent/{NS}"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/partitioned"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/t/unload"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/t/partitions?force=true"),
        format!("{ADMIN}/admin/v2/non-persistent/{NS}/t"),
    ];
    for url in &ok {
        assert!(scratch_guard(NS, url).is_ok(), "should pass: {url}");
    }
    let bad = [
        // Segment boundary: a longer namespace sharing the prefix.
        format!("{ADMIN}/admin/v2/namespaces/{NS}3"),
        format!("{ADMIN}/admin/v2/persistent/{NS}-x/t"),
        // Business namespaces, other routes and origins.
        format!("{ADMIN}/admin/v2/persistent/public/default/t"),
        format!("{ADMIN}/admin/v2/namespaces/public"),
        format!("{ADMIN}/admin/v2/namespaces/public/default"),
        format!("http://evil:8080/admin/v2/persistent/{NS}/t"),
        format!("{ADMIN}/admin/v3/persistent/{NS}/t"),
        format!("{ADMIN}/admin/v2/schemas/{NS}/t/schema"),
        // Dot segments, encoding, empty segments and special characters.
        format!("{ADMIN}/admin/v2/persistent/{NS}/../../default/t"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/./t"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/%2e%2e/t"),
        format!("{ADMIN}/admin/v2/persistent/{NS}//t"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/t#frag"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/t;x"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/t\\x"),
        format!("{ADMIN}/admin/v2/persistent/{NS}/t\nx"),
        String::new(),
    ];
    for url in &bad {
        assert!(
            scratch_guard(NS, url).is_err(),
            "should be refused: {url:?}"
        );
    }
}

#[test]
fn the_write_audit_accepts_reads_anywhere_and_writes_only_in_scratch() {
    assert_writes_stay_in(
        NS,
        &[
            "GET /admin/v2/broker-stats/topics".into(),
            "GET /admin/v2/persistent/public/default".into(),
            format!("PUT /admin/v2/persistent/{NS}/made"),
            format!("PUT /admin/v2/persistent/{NS}/made/partitions"),
        ],
    );
    let outside = [
        "PUT /admin/v2/persistent/public/default/made".to_string(),
        format!("PUT /admin/v2/namespaces/{NS}"),
        format!("PUT /admin/v2/persistent/{NS}3/made"),
        format!("PUT /admin/v2/persistent/{NS}/../default/made"),
        format!("DELETE /admin/v2/persistent/{NS}/%2e%2e/made"),
        format!("POST /admin/v2/persistent/{NS}"),
    ];
    for request in outside {
        let refused =
            std::panic::catch_unwind(|| assert_writes_stay_in(NS, std::slice::from_ref(&request)));
        assert!(refused.is_err(), "audit must refuse {request}");
    }
    let not_scratch = std::panic::catch_unwind(|| assert_writes_stay_in("public/default", &[]));
    assert!(
        not_scratch.is_err(),
        "the audit namespace must be a scratch one"
    );
}

/// Review m6 (Ruling G1): the live suites' proxy refuses a product write
/// outside the scratch namespace before it reaches the broker; reads and
/// scratch writes pass through. Offline: the upstream is a canned broker.
#[tokio::test]
async fn the_live_proxy_never_forwards_a_write_outside_scratch() {
    let upstream = RecordingBroker::canned(console_route(vec![])).await;
    let proxy = RecordingBroker::scratch_proxy(&upstream.url, NS).await;
    let client = reqwest::Client::new();
    let send = |method: reqwest::Method, path: String| {
        let request = client.request(method, format!("{}{path}", proxy.url));
        async move {
            request
                .send()
                .await
                .expect("proxy answers")
                .status()
                .as_u16()
        }
    };
    let outside = [
        (
            reqwest::Method::PUT,
            "/admin/v2/persistent/public/default/made".to_string(),
        ),
        (
            reqwest::Method::DELETE,
            "/admin/v2/persistent/public/default/orders".to_string(),
        ),
        (reqwest::Method::PUT, format!("/admin/v2/namespaces/{NS}")),
        (
            reqwest::Method::POST,
            format!("/admin/v2/persistent/{NS}/../default/x"),
        ),
    ];
    for (method, path) in outside {
        assert_eq!(
            send(method.clone(), path.clone()).await,
            403,
            "{method} {path}"
        );
    }
    assert!(
        upstream.requests().is_empty(),
        "refused writes must not be forwarded: {:?}",
        upstream.requests()
    );
    send(
        reqwest::Method::GET,
        "/admin/v2/persistent/public/p1".into(),
    )
    .await;
    send(
        reqwest::Method::PUT,
        format!("/admin/v2/persistent/{NS}/made"),
    )
    .await;
    assert_eq!(
        upstream.requests(),
        vec![
            "GET /admin/v2/persistent/public/p1".to_string(),
            format!("PUT /admin/v2/persistent/{NS}/made"),
        ]
    );
    assert_eq!(proxy.requests().len(), 6, "every attempt is still logged");
}
