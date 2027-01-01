//! Grafana against the in-repo mock server (and, for the certificate, a local TLS listener with a test CA made for
//! these tests only): answers are mapped without secrets, only reads go out, the token stays on its own address, and
//! failures read in the owner's words.
use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::Duration;

use rustls::pki_types::pem::PemObject;
use rustls::pki_types::PrivateKeyDer;
use serde_json::{json, Map, Value};
use zeroize::Zeroizing;

use super::*;
use crate::ops::http::mock::{serve, Hold, Mock, Req, Resp};

const ROOT: &str = include_str!("testdata/test-root-ca.pem");
const LEAF: &str = include_str!("testdata/test-leaf.pem");
const LEAF_KEY: &str = include_str!("testdata/test-leaf.key");
/// `openssl x509 -in testdata/test-root-ca.pem -noout -fingerprint -sha256`
const ROOT_SHA256: &str = "57:EA:83:C3:AA:64:C8:F1:93:07:8B:A7:B2:52:82:EC:06:C9:2B:F7:34:55:FC:D5:83:20:63:8D:13:46:D0:1C";

fn target(mock: &Mock) -> Target {
    Target::new(&mock.url, Zeroizing::new("glsa_test_token".into()), None).unwrap()
}

fn alert_item() -> Value {
    json!({
        "annotations": { "summary": "Pod restarts", "description": "too many", "Error": "no data", "__dashboardUid__": "dash1", "__panelId__": "12" },
        "startsAt": "2026-11-25T01:00:00Z",
        "updatedAt": "2026-11-25T01:05:00Z",
        "fingerprint": "f1",
        "receivers": [{ "name": "lark-webhook" }],
        "status": { "state": "suppressed", "silencedBy": ["s1"], "inhibitedBy": [] },
        "labels": { "alertname": "PodRestarts", "rulename": "Pod restarts (prod)", "grafana_folder": "Ops", "severity": "P1", "__alert_rule_uid__": "rule1" },
    })
}

/// An Aliyun SLS data source whose saved access key Aliyun no longer knows (a made-up ID in the real shape).
const DS_401: &str = r#"{"httpCode":401,"errorCode":"Unauthorized","errorMessage":"AccessKeyId not found: LTAI5tQx9ZkWm3PbRf7Yc2Dn","requestID":"6748A1"}"#;

fn grafana(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    match (req.method.as_str(), path) {
        ("GET", "/api/health") => Resp::json(200, json!({ "commit": "abc", "database": "ok", "version": "11.2.0" })),
        ("GET", "/api/alertmanager/grafana/api/v2/alerts") => Resp::json(200, json!([alert_item(), { "labels": { "alertname": "Bare" }, "status": { "silencedBy": [] } }])),
        ("GET", "/api/search") => Resp::json(200, json!([{ "uid": "dash1", "title": "Pods", "folderTitle": "Ops", "tags": ["k8s"], "url": "/d/dash1/pods", "type": "dash-db" }])),
        ("GET", "/api/dashboards/uid/dash1") => Resp::json(200, json!({ "dashboard": { "uid": "dash1", "panels": [{ "id": 12 }], "templating": { "list": [] } }, "meta": { "folderTitle": "Ops", "folderUid": "f1" } })),
        ("GET", "/api/datasources") => Resp::json(200, json!([
            { "uid": "prom", "name": "Prometheus", "type": "prometheus", "isDefault": true, "basicAuthUser": "admin", "basicAuthPassword": "ds-password", "password": "ds-password", "secureJsonFields": { "httpHeaderValue1": true }, "jsonData": { "httpHeaderName1": "X-Token" } },
            { "uid": "mysql", "name": "Orders DB", "type": "mysql", "isDefault": false, "user": "root", "password": "ds-password" },
        ])),
        ("GET", p) if p.starts_with("/api/datasources/uid/prom/resources/api/v1/label/") => Resp::json(200, json!({ "status": "success", "data": ["fpms", "kube-system"] })),
        ("POST", "/api/ds/query") => {
            let body = req.json();
            if body.to_string().contains("bad(") {
                return Resp::json(400, json!({ "results": { "A": { "status": 400, "error": "parse error" } } }));
            }
            if body.to_string().contains("signin(") {
                return Resp::json(500, json!({ "results": { "A": { "status": 500, "errorSource": "plugin", "error": DS_401, "frames": [{ "schema": { "meta": { "notices": [{ "severity": "error", "text": DS_401 }] } } }] } } }));
            }
            if body.to_string().contains("none(") {
                return Resp::json(200, json!({ "results": { "A": { "status": 200, "frames": [] } } }));
            }
            Resp::json(200, json!({ "results": { "A": { "status": 200, "frames": [{ "data": { "values": [[1], [2]] } }] } } }))
        }
        ("GET", "/api/denied") => Resp::json(403, json!({ "message": "Access denied" })),
        _ => Resp::json(404, json!({ "message": "not found" })),
    }
}

#[test]
fn an_alert_maps_rule_name_silence_and_dashboard_without_receivers() {
    let a = alert_of(&alert_item());
    assert_eq!((a.name.as_str(), a.alertname.as_str()), ("Pod restarts (prod)", "PodRestarts"));
    assert_eq!((a.folder.as_deref(), a.severity.as_deref(), a.error.as_deref()), (Some("Ops"), Some("P1"), Some("no data")));
    assert!(a.silenced);
    assert_eq!((a.dashboard_uid.as_deref(), a.panel_id, a.rule_uid.as_deref()), (Some("dash1"), Some(12), Some("rule1")));
    assert!(!serde_json::to_string(&a).unwrap().contains("lark-webhook"), "receivers are not returned");
    // No rulename: the alertname; no severity label: none (no default is made up).
    let bare = alert_of(&json!({ "labels": { "alertname": "Bare" }, "status": { "silencedBy": [] } }));
    assert_eq!((bare.name.as_str(), bare.severity, bare.silenced, bare.panel_id), ("Bare", None, false, None));
}

#[tokio::test]
async fn reads_map_grafana_answers_and_send_the_token_as_bearer() {
    let mock = serve(grafana).await;
    let t = target(&mock);
    assert_eq!(health(&t).await.unwrap(), Health { version: "11.2.0".into(), database: Some("ok".into()) });
    let alerts = alerts(&t).await.unwrap();
    assert_eq!(alerts.len(), 2);
    assert_eq!(alerts[0].fingerprint, "f1");
    let hits = search(&t, Some("pods"), Some(9999)).await.unwrap();
    assert_eq!(hits, vec![DashboardHit { uid: "dash1".into(), title: "Pods".into(), folder_title: Some("Ops".into()), tags: vec!["k8s".into()], url: "/d/dash1/pods".into() }]);
    let board = dashboard(&t, "dash1").await.unwrap();
    assert_eq!((board["dashboard"]["panels"][0]["id"].clone(), board["folderTitle"].clone()), (json!(12), json!("Ops")));
    let sources = datasources(&t).await.unwrap();
    assert_eq!(sources[0], DataSource { uid: "prom".into(), name: "Prometheus".into(), kind: "prometheus".into(), is_default: true });
    let shown = serde_json::to_string(&sources).unwrap();
    for secret in ["ds-password", "admin", "root", "X-Token", "secureJsonFields"] {
        assert!(!shown.contains(secret), "{secret} in {shown}");
    }
    let sent = mock.requests();
    assert!(sent.iter().all(|r| r.method == "GET" && r.header("authorization") == Some("Bearer glsa_test_token")), "{sent:?}");
    let search_path = &sent.iter().find(|r| r.path.starts_with("/api/search")).unwrap().path;
    assert!(search_path.contains("type=dash-db") && search_path.contains("limit=5000") && search_path.contains("query=pods"), "{search_path}");
    assert!(sent.iter().any(|r| r.path == "/api/alertmanager/grafana/api/v2/alerts?active=true"));
}

#[tokio::test]
async fn label_values_build_the_prometheus_query_and_refuse_bad_names_unsent() {
    let mock = serve(grafana).await;
    let t = target(&mock);
    let values = label_values(&t, "prom", "namespace", &["kube_pod_info{cluster=\"a b\"}".into()], Some(100), Some(200)).await.unwrap();
    assert_eq!(values, ["fpms", "kube-system"]);
    let path = mock.requests()[0].path.clone();
    assert_eq!(path, "/api/datasources/uid/prom/resources/api/v1/label/namespace/values?match%5B%5D=kube_pod_info%7Bcluster%3D%22a+b%22%7D&start=100&end=200");
    for (uid, label, matches, start, end) in [
        ("../admin", "namespace", vec![], None, None),
        ("prom", "name/../x", vec![], None, None),
        ("prom", "1abc", vec![], None, None),
        ("prom", "namespace", vec![" ".to_owned()], None, None),
        ("prom", "namespace", vec!["up".to_owned(); 21], None, None),
        ("prom", "namespace", vec![], Some(5), Some(1)),
    ] {
        assert_eq!(label_values(&t, uid, label, &matches, start, end).await.unwrap_err().code, "INVALID_ARGS", "{uid} {label}");
    }
    assert_eq!(mock.requests().len(), 1, "refused before sending");
}

fn q(uid: &str, expr: &str) -> Map<String, Value> {
    json!({ "refId": "A", "datasource": { "uid": uid, "type": "prometheus" }, "expr": expr }).as_object().unwrap().clone()
}

#[tokio::test]
async fn a_query_passes_through_and_only_read_only_data_sources_are_queried() {
    let mock = serve(grafana).await;
    let t = target(&mock);
    let answer = query(&t, "now-1h", "now", &[q("prom", "up")]).await.unwrap();
    assert_eq!(answer["results"]["A"]["frames"][0]["data"]["values"], json!([[1], [2]]));
    let posted = mock.requests().into_iter().find(|r| r.method == "POST").unwrap();
    assert_eq!(posted.json(), json!({ "from": "now-1h", "to": "now", "queries": [q("prom", "up")] }));
    // A query's own error comes back as Grafana words it, per refId.
    let failed = query(&t, "now-1h", "now", &[q("prom", "bad(")]).await.unwrap();
    assert_eq!(failed["results"]["A"]["error"], "parse error");
    // An expression needs no data source lookup.
    let expression = json!({ "refId": "B", "datasource": { "uid": "__expr__", "type": "__expr__" }, "type": "math", "expression": "$A * 2" }).as_object().unwrap().clone();
    query(&t, "now-1h", "now", &[q("prom", "up"), expression]).await.unwrap();

    let posts = || mock.requests().iter().filter(|r| r.method == "POST").count();
    let before = posts();
    // The type is Grafana's, not the caller's: a SQL data source labelled prometheus is still refused.
    let refused = query(&t, "now-1h", "now", &[q("mysql", "DELETE FROM orders")]).await.unwrap_err();
    assert!(refused.message_en.contains("mysql"), "{}", refused.message_en);
    let no_uid = json!({ "refId": "A", "datasource": "Prometheus", "expr": "up" }).as_object().unwrap().clone();
    for queries in [vec![], vec![q("prom", "up"); MAX_QUERIES + 1], vec![no_uid], vec![q("missing", "up")]] {
        assert_eq!(query(&t, "now-1h", "now", &queries).await.unwrap_err().code, "INVALID_ARGS");
    }
    assert_eq!(query(&t, "", "now", &[q("prom", "up")]).await.unwrap_err().code, "INVALID_ARGS");
    assert_eq!(posts(), before, "nothing refused was posted");
}

#[tokio::test]
async fn a_failed_query_is_scrubbed_and_told_apart_from_no_data() {
    let mock = serve(grafana).await;
    let t = target(&mock);
    let answer = query(&t, "now-1h", "now", &[q("prom", "signin(up)")]).await.unwrap();
    let text = answer.to_string();
    assert!(!text.contains("LTAI5tQx9ZkWm3PbRf7Yc2Dn") && text.contains("401") && text.contains("Unauthorized"), "{text}");
    let a = &answer["results"]["A"];
    assert_eq!((a["state"].clone(), a["errorKind"].clone()), (json!("failed"), json!("datasource_auth")), "{a}");
    assert!(a["reason"].as_str().unwrap().contains("Grafana admin"), "{a}");
    let none = query(&t, "now-1h", "now", &[q("prom", "none(up)")]).await.unwrap();
    assert_eq!((none["results"]["A"]["state"].clone(), none["results"]["A"]["errorKind"].clone()), (json!("nodata"), Value::Null));
    let ok = query(&t, "now-1h", "now", &[q("prom", "up")]).await.unwrap();
    assert_eq!(ok["results"]["A"]["state"], json!("ok"));
    let parse = query(&t, "now-1h", "now", &[q("prom", "bad(")]).await.unwrap();
    assert_eq!((parse["results"]["A"]["state"].clone(), parse["results"]["A"]["errorKind"].clone()), (json!("failed"), json!("query")));
}

/// Waits until `done` holds, for at most 10 s: a bound for a broken test, never a timing the test depends on.
async fn until(done: impl Fn() -> bool) -> bool {
    for _ in 0..2000 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
    done()
}

// --- F4: one data source list per Grafana and credential, kept 45 s ------------------------------------------------

#[tokio::test]
async fn queries_at_once_share_one_data_source_list_kept_45_seconds() {
    let mock = serve(grafana).await;
    let t = Target::new(&mock.url, Zeroizing::new("glsa_f4_share".into()), None).unwrap();
    let lists = || mock.requests().iter().filter(|r| r.path == "/api/datasources").count();
    let posts = || mock.requests().iter().filter(|r| r.method == "POST").count();
    let up = [q("prom", "up")];
    let six = futures::future::join_all((0..6).map(|_| query(&t, "now-1h", "now", &up))).await;
    assert!(six.iter().all(Result::is_ok), "{six:?}");
    assert_eq!((lists(), posts()), (1, 6), "six queries at once: one list read, shared");
    query(&t, "now-1h", "now", &up).await.unwrap();
    assert_eq!(lists(), 1, "within 45 s: the kept list");
    // The clock is paused between requests only: a paused clock would also run out the requests' own timeouts.
    tokio::time::pause();
    tokio::time::advance(Duration::from_secs(46)).await;
    tokio::time::resume();
    query(&t, "now-1h", "now", &up).await.unwrap();
    assert_eq!((lists(), posts()), (2, 8), "45 s on: read again");
}

#[tokio::test]
async fn a_uid_the_kept_list_lacks_reads_the_list_once_more() {
    let reads = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&reads);
    let mock = serve(move |req: &Req| match req.path.as_str() {
        // A data source added in Grafana after the first read.
        "/api/datasources" if seen.fetch_add(1, Ordering::SeqCst) > 0 => {
            Resp::json(200, json!([{ "uid": "prom", "name": "Prometheus", "type": "prometheus" }, { "uid": "fresh", "name": "Fresh", "type": "prometheus" }]))
        }
        "/api/datasources" => Resp::json(200, json!([{ "uid": "prom", "name": "Prometheus", "type": "prometheus" }])),
        _ => grafana(req),
    })
    .await;
    let t = Target::new(&mock.url, Zeroizing::new("glsa_f4_unknown".into()), None).unwrap();
    query(&t, "now-1h", "now", &[q("prom", "up")]).await.unwrap();
    query(&t, "now-1h", "now", &[q("fresh", "up")]).await.unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 2, "read once more for the new uid");
    query(&t, "now-1h", "now", &[q("fresh", "up")]).await.unwrap();
    assert_eq!(reads.load(Ordering::SeqCst), 2, "the list read again is kept");
    assert_eq!(query(&t, "now-1h", "now", &[q("missing", "up")]).await.unwrap_err().code, "INVALID_ARGS");
    assert_eq!(reads.load(Ordering::SeqCst), 3, "a uid Grafana does not have: one more read, then refused");
    assert_eq!(mock.requests().iter().filter(|r| r.method == "POST").count(), 3, "the refused query was not sent");
}

#[tokio::test]
async fn a_failed_list_read_is_shared_by_the_calls_waiting_and_not_kept() {
    let reads = Arc::new(AtomicUsize::new(0));
    let seen = Arc::clone(&reads);
    let mock = serve(move |req: &Req| match req.path.as_str() {
        "/api/datasources" if seen.fetch_add(1, Ordering::SeqCst) == 0 => Resp::json(500, json!({ "message": "database is locked" })),
        _ => grafana(req),
    })
    .await;
    let t = Target::new(&mock.url, Zeroizing::new("glsa_f4_failed".into()), None).unwrap();
    let three = futures::future::join_all((0..3).map(|_| known_sources(&t))).await;
    assert!(three.iter().all(|r| r.as_ref().is_err_and(|e| e.code == "SERVER_ERROR")), "{three:?}");
    assert_eq!(reads.load(Ordering::SeqCst), 1, "the calls at the same time shared the one failed read");
    assert_eq!(known_sources(&t).await.unwrap().len(), 2, "the next call reads again");
    assert_eq!(reads.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn a_list_read_dropped_half_way_keeps_nothing_and_holds_no_one() {
    let (hold, reads) = (Hold::default(), Arc::new(AtomicUsize::new(0)));
    let (held, seen) = (hold.clone(), Arc::clone(&reads));
    let mock = serve(move |req: &Req| match req.path.as_str() {
        "/api/datasources" if seen.fetch_add(1, Ordering::SeqCst) == 0 => grafana(req).held(&held),
        _ => grafana(req),
    })
    .await;
    let t = Target::new(&mock.url, Zeroizing::new("glsa_f4_dropped".into()), None).unwrap();
    // The caller goes away (a card scrolled off, a read cancelled) while Grafana has not answered.
    tokio::select! {
        _ = known_sources(&t) => panic!("the held read answered"),
        reached = until(|| reads.load(Ordering::SeqCst) == 1) => assert!(reached, "the read reached Grafana"),
    }
    hold.release();
    assert_eq!(known_sources(&t).await.unwrap().len(), 2);
    assert_eq!(reads.load(Ordering::SeqCst), 2, "read again: the dropped read kept nothing");
}

/// `datasources()` (the page's list on every dashboard open, the `grafana_datasources` and `grafana_pod_termination`
/// tools, `query()`'s read for an unknown uid) never waits for a `known_sources` read in flight, and its list, read
/// before that one, does not replace it.
#[tokio::test]
async fn a_fresh_list_never_waits_for_a_kept_list_read_nor_replaces_it() {
    let (first, second, reads) = (Hold::default(), Hold::default(), Arc::new(AtomicUsize::new(0)));
    let (held, seen) = ((first.clone(), second.clone()), Arc::clone(&reads));
    let mock = serve(move |req: &Req| match (req.path.as_str(), req.path == "/api/datasources" && seen.fetch_add(1, Ordering::SeqCst) == 0) {
        // datasources()'s read, sent first: Grafana still had a third source then.
        ("/api/datasources", true) => {
            Resp::json(200, json!([{ "uid": "prom", "name": "Prometheus", "type": "prometheus" }, { "uid": "old", "name": "Old", "type": "prometheus" }, { "uid": "mysql", "name": "Orders DB", "type": "mysql" }])).held(&held.0)
        }
        // known_sources()'s read, in flight while the first answers.
        ("/api/datasources", false) => grafana(req).held(&held.1),
        _ => grafana(req),
    })
    .await;
    let t = Target::new(&mock.url, Zeroizing::new("glsa_f4_fresh".into()), None).unwrap();
    let count = || reads.load(Ordering::SeqCst);
    let done = AtomicBool::new(false);
    let (fresh, kept, answered_while_held) = tokio::join!(
        async {
            let fresh = datasources(&t).await;
            done.store(true, Ordering::SeqCst);
            fresh
        },
        async {
            assert!(until(|| count() == 1).await, "datasources() reached Grafana first");
            known_sources(&t).await
        },
        async {
            assert!(until(|| count() == 2).await, "both reads in flight");
            first.release();
            let answered = until(|| done.load(Ordering::SeqCst)).await;
            second.release();
            answered
        }
    );
    assert!(answered_while_held, "datasources() waited for the known_sources() read in flight");
    assert_eq!((fresh.unwrap().len(), kept.unwrap().len()), (3, 2));
    assert_eq!(known_sources(&t).await.unwrap().len(), 2, "the list read first did not replace the one read after it");
    assert_eq!(count(), 2);
}

/// Nor when the `known_sources` read sent after it answers first: no read is in flight then, and the list asked for
/// earlier still leaves the newer one kept.
#[tokio::test]
async fn a_fresh_list_asked_for_before_the_kept_one_answered_never_replaces_it() {
    let (hold, reads) = (Hold::default(), Arc::new(AtomicUsize::new(0)));
    let (held, seen) = (hold.clone(), Arc::clone(&reads));
    let mock = serve(move |req: &Req| match req.path.as_str() {
        "/api/datasources" if seen.fetch_add(1, Ordering::SeqCst) == 0 => {
            Resp::json(200, json!([{ "uid": "prom", "name": "Prometheus", "type": "prometheus" }, { "uid": "old", "name": "Old", "type": "prometheus" }, { "uid": "mysql", "name": "Orders DB", "type": "mysql" }])).held(&held)
        }
        _ => grafana(req),
    })
    .await;
    let t = Target::new(&mock.url, Zeroizing::new("glsa_f4_older".into()), None).unwrap();
    let (fresh, kept) = tokio::join!(datasources(&t), async {
        assert!(until(|| reads.load(Ordering::SeqCst) == 1).await, "datasources() reached Grafana first");
        let kept = known_sources(&t).await;
        hold.release();
        kept
    });
    assert_eq!((fresh.unwrap().len(), kept.unwrap().len()), (3, 2));
    assert_eq!(known_sources(&t).await.unwrap().len(), 2, "the list asked for first did not replace the one that answered first");
    assert_eq!(reads.load(Ordering::SeqCst), 2);
}

#[tokio::test]
async fn each_credential_keeps_its_own_list_under_a_digest() {
    // The same Grafana lists other data sources to another token.
    let mock = serve(|req: &Req| match (req.path.as_str(), req.header("authorization")) {
        ("/api/datasources", Some("Bearer glsa_f4_viewer")) => Resp::json(200, json!([{ "uid": "prom", "name": "Prometheus", "type": "prometheus" }])),
        _ => grafana(req),
    })
    .await;
    let admin = Target::new(&mock.url, Zeroizing::new("glsa_f4_admin".into()), None).unwrap();
    let viewer = Target::new(&mock.url, Zeroizing::new("glsa_f4_viewer".into()), None).unwrap();
    assert_eq!(known_sources(&admin).await.unwrap().len(), 2);
    assert_eq!(known_sources(&viewer).await.unwrap().len(), 1, "never another credential's list");
    assert_eq!(known_sources(&admin).await.unwrap().len(), 2);
    assert_eq!(mock.requests().len(), 2, "one read each, then kept");
    let mut basic = Target::new(&mock.url, Zeroizing::new("glsa_f4_admin".into()), None).unwrap();
    basic.username = Some("admin".into());
    known_sources(&basic).await.unwrap();
    assert_eq!(mock.requests().len(), 3, "a user name and password is another credential");
    let keys: Vec<String> = SOURCES.lock().unwrap().keys().cloned().collect();
    assert!([&admin, &viewer, &basic].iter().all(|t| keys.contains(&sources_key(t))));
    assert!(keys.iter().all(|k| k.len() == 64 && k.chars().all(|c| c.is_ascii_hexdigit())), "digests only, never a token: {keys:?}");
}

#[test]
fn a_throttle_or_a_quoted_metric_name_is_not_a_sign_in_failure() {
    // SLS throttles with HTTP 403, and a parse error repeats the query's own names back.
    for error in [
        r#"{"httpCode":403,"errorCode":"ReadQuotaExceed","errorMessage":"Read quota exceed"}"#,
        r#"{"httpCode":403,"errorCode":"ShardReadQuotaExceed","errorMessage":"shard read quota exceed"}"#,
        "parse error near auth_unauthorized_total",
        "SQL error: column unauthorized_cnt is ambiguous",
    ] {
        assert_eq!(error_kind(error), "query", "{error}");
    }
    for error in [
        DS_401,
        r#"{"httpCode":401,"errorCode":"SignatureNotMatch","errorMessage":"signature not match"}"#,
        r#"{"errorCode": "InvalidAccessKeyId"}"#,
        "401 Unauthorized",
    ] {
        assert_eq!(error_kind(error), "datasource_auth", "{error}");
    }
}

#[tokio::test]
async fn only_get_and_the_query_post_can_be_sent() {
    assert!(allowed(&Method::GET, &["api", "dashboards", "uid", "x"]));
    assert!(allowed(&Method::POST, &["api", "ds", "query"]));
    for (method, path) in [
        (Method::POST, vec!["api", "dashboards", "db"]),
        (Method::POST, vec!["api", "alertmanager", "grafana", "api", "v2", "silences"]),
        (Method::POST, vec!["api", "ds", "query", "x"]),
        (Method::PUT, vec!["api", "ds", "query"]),
        (Method::DELETE, vec!["api", "dashboards", "uid", "x"]),
        (Method::PATCH, vec!["api", "datasources", "uid", "x"]),
    ] {
        assert!(!allowed(&method, &path), "{method} {path:?}");
    }
    let mock = serve(grafana).await;
    let t = target(&mock);
    for method in [Method::DELETE, Method::PUT, Method::PATCH, Method::POST] {
        let error = call(&t, method, &["api", "dashboards", "uid", "dash1"], &[], None).await.unwrap_err();
        assert_eq!(error.code, "READ_ONLY");
    }
    assert!(mock.requests().is_empty());
}

#[tokio::test]
async fn the_token_never_follows_a_redirect_to_another_address() {
    let elsewhere = serve(grafana).await;
    let to = format!("{}/api/health", elsewhere.url);
    let mock = serve(move |_| Resp::text(302, "").with("Location", &to)).await;
    let error = health(&target(&mock)).await.unwrap_err();
    assert_eq!(error.code, "FAILED");
    assert!(elsewhere.requests().is_empty(), "the redirect was not followed");
}

#[tokio::test]
async fn refusals_read_in_the_owners_words() {
    let mock = serve(|req: &Req| match req.path.as_str() {
        "/api/health" => Resp::json(401, json!({ "message": "invalid API key" })),
        _ => Resp::json(403, json!({ "message": "Access denied" })),
    })
    .await;
    let t = target(&mock);
    let rejected = health(&t).await.unwrap_err();
    assert_eq!(rejected.code, "CREDENTIALS_REJECTED");
    assert!(rejected.message_en.starts_with("Grafana rejected the credentials"), "{}", rejected.message_en);
    let forbidden = datasources(&t).await.unwrap_err();
    assert_eq!(forbidden.code, "FORBIDDEN");
    assert!(forbidden.message_zh.contains("Grafana"));
}

#[tokio::test]
async fn a_user_name_sends_basic_auth_and_a_401_names_the_password() {
    let mock = serve(|req: &Req| match req.header("authorization") {
        // admin:pw
        Some("Basic YWRtaW46cHc=") => Resp::json(200, json!({ "version": "11.2.0" })),
        _ => Resp::json(401, json!({ "message": "invalid username or password" })),
    })
    .await;
    let mut t = Target::new(&mock.url, Zeroizing::new("pw".into()), None).unwrap();
    t.username = Some("admin".into());
    assert_eq!(health(&t).await.unwrap().version, "11.2.0");
    t.token = Zeroizing::new("wrong".into());
    let rejected = health(&t).await.unwrap_err();
    assert_eq!(rejected.code, "CREDENTIALS_REJECTED");
    assert!(rejected.message_zh.contains("用户名或密码不对"), "{}", rejected.message_zh);
    // No user name: the token still goes as a bearer token.
    assert_eq!(health(&target(&mock)).await.unwrap_err().code, "CREDENTIALS_REJECTED");
    assert_eq!(mock.requests().last().unwrap().header("authorization"), Some("Bearer glsa_test_token"));
}

#[tokio::test]
async fn a_slow_grafana_is_a_timeout_and_a_closed_gate_says_sase() {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = Url::parse(&format!("http://{}/api/health", listener.local_addr().unwrap())).unwrap();
    tokio::spawn(async move {
        let mut held = Vec::new();
        while let Ok((socket, _)) = listener.accept().await {
            held.push(socket);
        }
    });
    let client = reqwest::Client::builder().timeout(Duration::from_millis(300)).no_proxy().build().unwrap();
    let error = client.get(url.clone()).send().await.unwrap_err();
    assert_eq!(send_error(true, &url, &error).code, "TIMEOUT");
    assert_eq!(send_error(false, &url, &error).code, BridgeError::gate_blocked().code);
}

// --- the company root CA --------------------------------------------------------------------------

#[test]
fn a_ca_is_checked_described_and_kept_without_anything_else_pasted() {
    let found = ca::parse(ROOT).unwrap();
    assert_eq!(found.len(), 1);
    assert_eq!((found[0].subject.as_str(), found[0].issuer.as_str()), ("Penguin Test Internal Root CA", "Penguin Test Internal Root CA"));
    assert!(found[0].self_signed);
    assert_eq!(found[0].sha256, ROOT_SHA256);
    assert_eq!(ca::parse(&found[0].pem).unwrap(), found, "the re-encoded PEM reads the same");
    let leaf = ca::parse(LEAF).unwrap();
    assert_eq!((leaf[0].subject.as_str(), leaf[0].issuer.as_str(), leaf[0].self_signed), ("127.0.0.1", "Penguin Test Internal Root CA", false));
    // A key pasted along is dropped: only certificates are kept.
    let both = ca::parse(&format!("{LEAF_KEY}\n{ROOT}")).unwrap();
    assert!(both.iter().all(|c| !c.pem.contains("PRIVATE")));
    for bad in ["", "not a certificate", LEAF_KEY, "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n"] {
        assert!(ca::parse(bad).is_err(), "{bad}");
    }
    assert!(ca::parse(&ROOT.repeat(11)).is_err(), "at most 10");
}

/// A TLS listener on 127.0.0.1 with the test leaf (and the root when `with_root`), answering one JSON per request.
pub(crate) fn tls_grafana(with_root: bool) -> (String, Arc<AtomicUsize>) {
    let mut chain = ca::ders(LEAF).unwrap();
    if with_root {
        chain.extend(ca::ders(ROOT).unwrap());
    }
    let key = PrivateKeyDer::from_pem_slice(LEAF_KEY.as_bytes()).unwrap();
    let config = Arc::new(
        rustls::ServerConfig::builder_with_provider(ca::provider())
            .with_safe_default_protocol_versions()
            .unwrap()
            .with_no_client_auth()
            .with_single_cert(chain, key)
            .unwrap(),
    );
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("https://127.0.0.1:{}", listener.local_addr().unwrap().port());
    let served = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&served);
    std::thread::spawn(move || {
        for socket in listener.incoming().flatten() {
            let (config, count) = (Arc::clone(&config), Arc::clone(&count));
            std::thread::spawn(move || {
                let mut tls = rustls::StreamOwned::new(rustls::ServerConnection::new(config).unwrap(), socket);
                let (mut buf, mut chunk) = (Vec::new(), [0u8; 4096]);
                while !buf.windows(4).any(|w| w == b"\r\n\r\n") {
                    match tls.read(&mut chunk) {
                        Ok(0) | Err(_) => return,
                        Ok(n) => buf.extend_from_slice(&chunk[..n]),
                    }
                }
                count.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"version":"11.2.0","database":"ok"}"#;
                let _ = write!(tls, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
                tls.conn.send_close_notify();
                let _ = tls.flush();
            });
        }
    });
    (url, served)
}

#[tokio::test]
async fn grafana_is_trusted_only_with_the_imported_root_ca() {
    let (url, served) = tls_grafana(false);
    let token = || Zeroizing::new("glsa_test_token".to_owned());
    let untrusted = Target::new(&url, token(), None).unwrap();
    let error = health(&untrusted).await.unwrap_err();
    // With the app gate open (signed in, terms accepted) the failure reads as the certificate.
    let url_parsed = Url::parse(&url).unwrap();
    let raw = untrusted.client.get(url_parsed.clone()).send().await.unwrap_err();
    assert_eq!(send_error(true, &url_parsed, &raw).code, "CERTIFICATE_UNTRUSTED");
    assert!(send_error(true, &url_parsed, &raw).message_en.contains("root CA"));
    assert_eq!(error.code, "CERTIFICATE_UNTRUSTED", "{error:?}");
    assert_eq!(served.load(Ordering::SeqCst), 0, "no request went over an untrusted connection");

    let trusted = Target::new(&url, token(), Some(ROOT)).unwrap();
    assert_eq!(health(&trusted).await.unwrap().version, "11.2.0");
    assert_eq!(served.load(Ordering::SeqCst), 1);
    // The root is trusted for its own names only: another host name for the same server is refused.
    let renamed = Target::new(&url.replace("127.0.0.1", "localhost"), token(), Some(ROOT)).unwrap();
    let refused = renamed.client.get(format!("{}/api/health", url.replace("127.0.0.1", "localhost"))).send().await.unwrap_err();
    assert!(untrusted_certificate(&refused), "{refused:?}");
}

#[tokio::test]
async fn the_chain_reader_records_the_certificates_and_sends_nothing() {
    let (url, served) = tls_grafana(true);
    let chain = tokio::task::spawn_blocking(move || ca::read_chain(&url)).await.unwrap().unwrap();
    assert_eq!(chain.len(), 2);
    assert_eq!((chain[0].subject.as_str(), chain[0].issuer.as_str()), ("127.0.0.1", "Penguin Test Internal Root CA"));
    assert!(chain[1].self_signed);
    assert_eq!(chain[1].sha256, ROOT_SHA256);
    assert_eq!(served.load(Ordering::SeqCst), 0, "no HTTP request, so no token");
    assert_eq!(ca::read_chain("http://grafana.example").unwrap_err().code, "INVALID_ARGS");
}

/// A Viewer token: listing data sources is refused, the frontend settings still name each one's uid and type.
fn viewer(req: &Req) -> Resp {
    match req.path.split('?').next().unwrap_or("") {
        "/api/datasources" => Resp::json(403, json!({ "message": "Permissions needed: datasources:read" })),
        "/api/frontend/settings" => Resp::json(200, json!({ "datasources": {
            "-- Grafana --": { "uid": "grafana", "type": "datasource", "name": "-- Grafana --" },
            "-- Mixed --": { "type": "datasource", "name": "-- Mixed --" },
            "SLS": { "uid": "sls", "type": "aliyun-log-service-datasource", "name": "SLS" },
            "Orders DB": { "uid": "mysql", "type": "mysql", "name": "Orders DB" },
        } })),
        _ => grafana(req),
    }
}

#[tokio::test]
async fn a_viewer_token_still_queries_through_the_frontend_settings_and_aliyun_logs_are_read_only() {
    let mock = serve(viewer).await;
    let t = target(&mock);
    let sources = datasources(&t).await.unwrap();
    assert_eq!(sources.iter().map(|s| s.uid.as_str()).collect::<Vec<_>>().len(), 3, "the uid-less entry is left out");
    query(&t, "now-1h", "now", &[q("sls", "* | select count(*)")]).await.unwrap();
    assert!(query(&t, "now-1h", "now", &[q("mysql", "select 1")]).await.unwrap_err().message_en.contains("mysql"));
}

// --- the golden fixtures shared with the Grafana page (grafanaParity.test.ts) -------------------------------------

mod golden {
    use std::collections::{BTreeMap, BTreeSet};

    use async_trait::async_trait;
    use serde::de::DeserializeOwned;
    use serde_json::{json, Value};

    use super::super::read::*;
    use super::super::DataSource;
    use crate::ai_bridge::BridgeError;

    const FIXTURES: &[(&str, &str)] =
        &[("vars.json", include_str!("testdata/golden/vars.json")), ("read.json", include_str!("testdata/golden/read.json")), ("plan.json", include_str!("testdata/golden/plan.json"))];

    /// Equal as JSON, numbers by value (Rust writes 5.0 where JavaScript writes 5).
    fn same(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
            (Value::Array(x), Value::Array(y)) => x.len() == y.len() && x.iter().zip(y).all(|(a, b)| same(a, b)),
            (Value::Object(x), Value::Object(y)) => x.len() == y.len() && x.iter().all(|(k, v)| y.get(k).is_some_and(|w| same(v, w))),
            _ => a == b,
        }
    }

    fn arg<T: DeserializeOwned>(args: &[Value], i: usize) -> T {
        serde_json::from_value(args[i].clone()).unwrap_or_else(|e| panic!("argument {i}: {e}"))
    }

    /// Label values by "uid|label|match&match" and `query_result` series by "uid|expr" (null or missing: the call
    /// fails), each call written down.
    #[derive(Default)]
    struct Table {
        labels: BTreeMap<String, Option<Vec<String>>>,
        results: BTreeMap<String, Option<Vec<String>>>,
        asked: std::sync::Mutex<Vec<String>>,
    }

    #[async_trait]
    impl LabelSource for Table {
        async fn label_values(&self, uid: &str, label: &str, matches: &[String], _start: i64, _end: i64) -> Result<Vec<String>, BridgeError> {
            self.asked.lock().unwrap().push(format!("{uid} {label} {}", matches.join("&")));
            self.labels.get(&format!("{uid}|{label}|{}", matches.join("&"))).cloned().flatten().ok_or_else(|| BridgeError::failed("no such label values"))
        }
        async fn query_result(&self, source: &DataSource, expr: &str, _at: i64) -> Result<Vec<String>, BridgeError> {
            self.asked.lock().unwrap().push(format!("{} query_result {expr}", source.uid));
            self.results.get(&format!("{}|{expr}", source.uid)).cloned().flatten().ok_or_else(|| BridgeError::failed("no such query_result"))
        }
    }

    /// A `resolveVariables` case's tables (its arguments 4 and 6).
    fn table(a: &[Value]) -> Table {
        Table { labels: arg(a, 4), results: if a.len() > 6 { arg(a, 6) } else { BTreeMap::new() }, ..Default::default() }
    }

    fn span(v: &Value) -> (f64, f64) {
        (v["from"].as_f64().unwrap(), v["to"].as_f64().unwrap())
    }

    async fn run(function: &str, a: &[Value]) -> Value {
        let s = |i: usize| a[i].as_str().map(str::to_owned);
        match function {
            "customOptions" => json!(custom_options(&s(0).unwrap())),
            "readVariables" => json!(read_variables(&a[0])),
            "references" => json!(references(&s(0).unwrap())),
            "resolveOrder" => {
                let (order, cyclic) = resolve_order(&read_variables(&a[0]));
                json!({ "order": order.iter().map(|v| v.name.clone()).collect::<Vec<_>>(), "cyclic": cyclic })
            }
            "parseLabelValues" => json!(parse_label_values(&s(0).unwrap())),
            "applyRegex" => json!(apply_regex(&arg::<Vec<VarOption>>(a, 0), s(1).as_deref())),
            "pickValues" => {
                let vars = read_variables(&a[0]);
                let chosen: Option<Vec<String>> = arg(a, 3);
                json!(pick_values(&vars[arg::<usize>(a, 1)], &arg::<Vec<VarOption>>(a, 2), chosen.as_deref()))
            }
            "interpolate" => json!(interpolate(&s(0).unwrap(), &arg::<Values>(a, 1))),
            "readFrames" => json!(read_frames(Some(&a[0]).filter(|v| !v.is_null()))),
            "limitOf" => json!(limit_of(&a[0])),
            "readPanel" => json!(read_panel(&arg::<Vec<Series>>(a, 0), arg(a, 1))),
            "formatValue" => json!(format_value(a[0].as_f64().unwrap(), s(1).as_deref())),
            "panelsOf" => json!(panels_of(&a[0]).iter().map(|p| p.get("id").cloned().unwrap_or(Value::Null)).collect::<Vec<_>>()),
            "whatKey" => json!(what_key(&s(0).unwrap())),
            "severityOf" => json!(severity_of(s(0).as_deref())),
            "planPanel" => json!(plan_panel(&a[0], &arg::<Values>(a, 1), &arg::<Vec<DataSource>>(a, 2), span(&a[3]), 600)),
            "resolveVariables" => {
                let keep: BTreeSet<String> = arg(a, 5);
                json!(resolve_variables(&read_variables(&a[0]), &arg(a, 1), &arg::<Vec<DataSource>>(a, 2), span(&a[3]), &table(a), &keep).await)
            }
            "queryResultTexts" => json!(query_result_texts(&a[0])),
            other => panic!("no Rust function for the fixture fn {other}"),
        }
    }

    #[tokio::test]
    async fn rust_gives_every_golden_answer_the_grafana_page_gives() {
        let mut count = 0;
        for (file, text) in FIXTURES {
            let fixture: Value = serde_json::from_str(text).unwrap();
            for case in fixture["cases"].as_array().unwrap() {
                let got = run(case["fn"].as_str().unwrap(), case["args"].as_array().unwrap()).await;
                let want = &case["expected"];
                assert!(same(&got, want), "{file}: {}\n  rust: {got}\n  ts:   {want}", case["name"]);
                count += 1;
            }
        }
        assert!(count > 100, "only {count} cases");
    }

    /// A `resolveVariables` golden case of plan.json resolved, with the calls it made.
    async fn golden_case(name: &str) -> (Resolved, Vec<String>) {
        let plan: Value = serde_json::from_str(FIXTURES.iter().find(|(file, _)| *file == "plan.json").unwrap().1).unwrap();
        let case = plan["cases"].as_array().unwrap().iter().find(|c| c["name"] == name).unwrap_or_else(|| panic!("no case {name}"));
        let a = case["args"].as_array().unwrap();
        let (tables, keep) = (table(a), arg::<BTreeSet<String>>(a, 5));
        let got = resolve_variables(&read_variables(&a[0]), &arg(a, 1), &arg::<Vec<DataSource>>(a, 2), span(&a[3]), &tables, &keep).await;
        (got, tables.asked.into_inner().unwrap())
    }

    /// The golden cases grafana.test.ts runs too, so both sides take one input and assert the same here and there.
    /// - Grafana only tests a data source's name with the variable's regex: taking a group out left the Kubernetes Pod
    ///   board's data source with no option, and 19 of its 22 panels queried empty values.
    /// - The Kubernetes Pod board's real variable shapes (12-07), names made up: the data source regex is an
    ///   alternation group and its saved value a uid; account and cluster are `query_result` lists of the chosen
    ///   source (CP UAT 2026-11-29); the hidden kubeDatasource is of a type Grafana has no source of; namespace, node
    ///   and pod hang off `${datasource}`; node and pod are include-all + multi, saved All with allValue `.*`.
    #[tokio::test]
    async fn data_source_regexes_and_the_kubernetes_pod_board_resolve_as_grafana_does() {
        let options = |got: &Resolved, name: &str| got.values[name].options.iter().map(|o| format!("{}={}", o.text, o.value)).collect::<Vec<_>>();
        let (got, _) = golden_case("variables: a data source regex only picks whole names (a capturing and a named group, saved by name)").await;
        assert_eq!(options(&got, "ds1"), ["arms-prom-prod=u-prod", "arms-prom-uat=u-uat"], "whole names, of its type only");
        assert_eq!(options(&got, "ds2"), ["kube-state-uat=u-kube"], "a named group takes nothing out either");
        assert_eq!(got.values["ds1"].values, ["u-uat"], "saved by name, set to its uid");
        assert_eq!(got.values["ds2"].values, ["u-kube"]);
        assert!(got.read_only.is_empty(), "{:?}", got.read_only);

        for (name, uid, account, cluster, namespace, accounts) in [
            ("the saved data source", "u-prod", "Alpha-PROD", "east-prod-1", "ns-a", &["Beta-PROD", "Alpha-PROD", "Beta-QAT"][..]),
            ("the test data source chosen", "u-test", "Beta-QAT", "east-qat-1", "ns-q", &["Beta-QAT", "Alpha-QAT"][..]),
        ] {
            let (got, asked) = golden_case(&format!("variables: Kubernetes Pod board (made-up names), {name}")).await;
            assert_eq!(options(&got, "datasource"), ["gateway-east-prod=u-prod", "gateway-east-test=u-test"], "{name}");
            assert_eq!(got.values["account"].options.iter().map(|o| o.value.as_str()).collect::<Vec<_>>(), accounts, "{name}");
            let values: Vec<Vec<String>> = ["datasource", "account", "cluster", "kubeDatasource", "namespace", "node", "pod"].iter().map(|v| got.values[*v].values.clone()).collect();
            let want: [&[&str]; 7] = [&[uid], &[account], &[cluster], &[], &[namespace], &[ALL], &[ALL]];
            assert_eq!(values, want, "{name}");
            assert!(got.read_only.is_empty(), "{name}: {:?}", got.read_only);
            assert_eq!(asked, [
                format!("{uid} query_result count by(account) (  label_replace(cpu_seconds_total, \"account\", \"$1\", \"unique_cluster_account\", \"Resource_(.*)\"))"),
                format!("{uid} query_result count by(unique_cluster_name) (cpu_seconds_total{{unique_cluster_account=~\"Resource_{account}\"}})"),
                format!("{uid} namespace kube_pod_created{{unique_cluster_account=~\"Resource_{account}\", unique_cluster_name=~\"{cluster}\"}}"),
                format!("{uid} node kube_pod_info{{namespace=\"{namespace}\", unique_cluster_account=~\"Resource_{account}\", unique_cluster_name=~\"{cluster}\"}}"),
                format!("{uid} pod kube_pod_info{{namespace=\"{namespace}\",node=~\".*.*\"}}"),
            ], "{name}");
        }
    }
}

// --- the AI's reading tools (insight.rs) against the mock ------------------------------------------------------

mod insight_tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

    use serde_json::{json, Value};
    use zeroize::Zeroizing;

    use super::super::insight::*;
    use super::super::{Alert, Target};
    use crate::ops::http::mock::{serve, Hold, Req, Resp};

    const T0: i64 = 1_700_000_000_000;

    fn frame(name: &str, values: &[f64]) -> Value {
        let times: Vec<i64> = (0..values.len() as i64).map(|i| T0 + i * 60_000).collect();
        json!({ "schema": { "fields": [{ "name": "Time", "type": "time" }, { "name": "v", "type": "number", "config": { "displayNameFromDS": name } }] }, "data": { "values": [times, values] } })
    }

    /// A frame of one value a minute whose last point is the window's end (`to`), as Prometheus answers.
    fn frame_at(name: &str, values: &[f64], end: i64) -> Value {
        let n = values.len() as i64;
        let times: Vec<i64> = (0..n).map(|i| end - (n - 1 - i) * 60_000).collect();
        json!({ "schema": { "fields": [{ "name": "Time", "type": "time" }, { "name": "v", "type": "number", "config": { "displayNameFromDS": name } }] }, "data": { "values": [times, values] } })
    }

    fn flat(base: f64) -> Vec<f64> {
        (0..30).map(|i| base + f64::from(i % 2)).collect()
    }

    fn board() -> Value {
        json!({
            "dashboard": {
                "uid": "svc", "title": "Service",
                "templating": { "list": [
                    { "name": "ds", "type": "datasource", "query": "prometheus", "current": { "value": "Prometheus" } },
                    { "name": "ns", "type": "query", "datasource": { "uid": "${ds}" }, "query": { "query": "label_values(kube_pod_info{cluster=\"c1\"}, namespace)" }, "current": { "value": "fpms" } },
                    { "name": "role", "type": "custom", "query": "api,worker", "multi": true, "includeAll": true, "current": { "value": ["$__all"] } },
                ] },
                "panels": [
                    { "id": 1, "type": "timeseries", "title": "CPU", "gridPos": { "x": 0, "y": 0 }, "datasource": { "uid": "${ds}" }, "fieldConfig": { "defaults": { "unit": "percent" } }, "targets": [{ "refId": "A", "expr": "cpu{ns=\"$ns\", role=~\"$role\"}" }] },
                    { "id": 2, "type": "timeseries", "title": "Error rate", "description": "5xx per second", "gridPos": { "x": 12, "y": 0 }, "datasource": { "uid": "${ds}" }, "targets": [{ "refId": "A", "expr": "spike{ns=\"$ns\"}" }] },
                    { "id": 3, "type": "row", "panels": [
                        { "id": 4, "type": "text", "title": "Notes", "gridPos": { "x": 0, "y": 9 } },
                        { "id": 5, "type": "table", "title": "Orders", "gridPos": { "x": 6, "y": 9 }, "datasource": { "uid": "mysql" }, "targets": [{ "refId": "A", "rawSql": "select 1" }] },
                        { "id": 6, "type": "timeseries", "title": "Broken", "gridPos": { "x": 12, "y": 9 }, "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "bad(" }] },
                        { "id": 7, "type": "timeseries", "title": "Huge", "gridPos": { "x": 18, "y": 9 }, "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "huge" }] },
                    ] },
                ],
            },
            "meta": { "folderTitle": "Ops" },
        })
    }

    /// The QAT payment board's shape: an SLS panel (logstore + query, an rpc path in it), a Prometheus panel with
    /// numbers, one with no data, and a text panel.
    fn sls_board() -> Value {
        json!({
            "dashboard": { "uid": "sls", "title": "Payment", "panels": [
                { "id": 1, "type": "timeseries", "title": "service qps", "datasource": { "uid": "sls-ds", "type": "aliyun-log-service-datasource" }, "targets": [{ "refId": "A", "project": "platform-qat", "logstore": "platform-fpms-qat", "query": "monitor_metrics | where rpc like '%/payment.FrontendWithdrawalService/InitiateWithdrawal%'", "xcol": "t", "ycol": "#:#cnt" }] },
                { "id": 2, "type": "timeseries", "title": "CPU", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "flat" }] },
                { "id": 3, "type": "timeseries", "title": "Quiet", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "none" }] },
                { "id": 4, "type": "text", "title": "Notes" },
            ] },
            "meta": {},
        })
    }

    /// CP UAT 2026-11-29's `FPMS · Pod Monitor`: a panel fixed on cluster="QAT", one on a data source that fails,
    /// one that answers with no series.
    fn pod_board() -> Value {
        json!({
            "dashboard": { "uid": "pods", "title": "FPMS · Pod Monitor", "panels": [
                { "id": 1, "type": "timeseries", "title": "Restarts", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "restarts{cluster=\"QAT\", namespace=\"cms-fpms\"}" }] },
                { "id": 2, "type": "timeseries", "title": "Memory", "datasource": { "uid": "prom-fpms" }, "targets": [{ "refId": "A", "expr": "mem{namespace=\"cms-fpms\"}" }] },
                { "id": 3, "type": "timeseries", "title": "CPU", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "none{namespace=\"cms-fpms\", pod=~\"auth-apiserver.*\"}" }] },
            ] },
            "meta": {},
        })
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn with_an_environment_each_panel_says_what_it_queries_and_why_it_has_nothing() {
        let (_mock, t, _) = mock().await;
        let envs = ["QAT".to_owned(), "UAT".to_owned(), "PROD".to_owned()];
        let read = dashboard_read(&t, &ReadArgs { uid: "pods", env: Some("UAT"), other_envs: &envs, ..Default::default() }).await.unwrap();
        let panels = read["panels"].as_array().unwrap();
        let (restarts, memory, cpu) = (&panels[0], &panels[1], &panels[2]);
        // 1: the query fixes another environment: its numbers are not UAT's, whatever they are.
        assert_eq!(restarts["diagnosis"], json!("other_environment"), "{restarts}");
        assert_eq!(restarts["otherEnv"], json!([{ "label": "cluster", "value": "QAT", "requested": "UAT" }]));
        assert!(restarts["sentence"].as_str().unwrap().contains("cluster=\"QAT\"") && restarts["sentence"].as_str().unwrap().contains("UAT"), "{}", restarts["sentence"]);
        assert_eq!(restarts["queried"][0]["datasource"], json!("Prometheus (prom)"));
        assert!(restarts["queried"][0]["labels"].as_array().unwrap().contains(&json!({ "label": "namespace", "op": "=", "value": "cms-fpms", "hardcoded": true })));
        // 2: the data source itself failed.
        assert_eq!(memory["diagnosis"], json!("datasource_error"), "{memory}");
        assert_eq!(memory["queried"][0]["datasource"], json!("Prometheus FPMS (prom-fpms)"));
        assert!(memory["error"].as_str().unwrap().contains("500"), "{memory}");
        // 3: the query ran and found no metrics.
        assert_eq!(cpu["diagnosis"], json!("no_metrics"), "{cpu}");
        assert_eq!(cpu["otherEnv"], json!(null));
        // Without an environment nothing is checked (and nothing added).
        let plain = dashboard_read(&t, &ReadArgs { uid: "pods", ..Default::default() }).await.unwrap();
        assert!(plain["panels"][0].get("diagnosis").is_none() && plain["panels"][0].get("queried").is_none(), "{}", plain["panels"][0]);
    }

    /// CP UAT 2026-11-29: CP UAT asked, the dashboard's saved cluster (platform-fpms-prod) was read and its `or
    /// vector(0)` formula reported 0% as data. A variable left at a default that names another environment is said
    /// per panel and for the page; a value only the fill gave is no data (没有匹配到), never 0.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn a_default_from_another_environment_and_a_filled_zero_are_never_read_as_data() {
        let (_mock, t, _) = mock().await;
        let envs = ["QAT".to_owned(), "UAT".to_owned()];
        let read = dashboard_read(&t, &ReadArgs { uid: "k8spod", env: Some("UAT"), other_envs: &envs, ..Default::default() }).await.unwrap();
        let p = read["panels"].as_array().unwrap();
        let (mem, status) = (p.iter().find(|x| x["id"] == 101).unwrap(), p.iter().find(|x| x["id"] == 43).unwrap());
        // The "> 0" re-check is run without the fill too (reviewer: it brought the fake 0 back).
        let warns = p.iter().find(|x| x["id"] == 9).unwrap();
        assert_eq!(warns["state"], json!("nodata"), "{warns}");
        for panel in [mem, status] {
            assert_eq!(panel["state"], json!("nodata"), "{panel}");
            assert!(panel["fill"]["zh"].as_str().unwrap().contains("没有匹配到"), "{panel}");
        }
        assert_eq!(mem["diagnosis"], json!("other_environment"), "{mem}");
        assert!(mem["sentence"].as_str().unwrap().contains("vars.cluster"), "{mem}");
        let defaults = read["defaults"]["zh"].as_str().unwrap();
        assert!(defaults.contains("cluster=platform-fpms-prod") && defaults.contains("account=platform-prod") && defaults.contains("UAT"), "{}", read["defaults"]);
        // Chosen by the caller: no warning, and its value is read.
        let vars = json!({ "cluster": "platform-fpms-uat", "account": "platform-test" });
        let chosen = dashboard_read(&t, &ReadArgs { uid: "k8spod", env: Some("UAT"), other_envs: &envs, vars: vars.as_object(), ..Default::default() }).await.unwrap();
        assert_eq!(chosen["defaults"], Value::Null, "{}", chosen["defaults"]);
        assert_ne!(chosen["panels"][0]["diagnosis"], json!("other_environment"));
    }

    /// UAT 1.16.0: a whole big dashboard ran 45 s and the client gave up with nothing. One clock per read: what is
    /// not read in time is named, with panel_ids to read it alone, and the answer comes before the limit.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn a_slow_panel_never_holds_the_answer_past_the_time_limit() {
        let (_mock, t, _) = mock().await;
        let started = std::time::Instant::now();
        let read = dashboard_read(&t, &ReadArgs { uid: "slow", limit: Some(std::time::Duration::from_secs(2)), ..Default::default() }).await.unwrap();
        assert!(started.elapsed() < std::time::Duration::from_millis(2600), "{:?}", started.elapsed());
        let c = &read["completeness"];
        assert_eq!((c["complete"].clone(), c["read"].clone(), c["total"].clone(), c["skipped"].clone()), (json!(false), json!(1), json!(2), json!([2])), "{c}");
        assert!(c["zh"].as_str().unwrap().contains("panel_ids"), "{c}");
        assert_eq!(read["panels"][0]["state"], json!("ok"));
    }

    /// F5's board: six panels, each answering ten times its number; Prometheus refuses panel 4's query. Panel 1's
    /// answer waits for `held`.
    fn six(req: &Req, held: &Hold) -> Resp {
        let path = req.path.split('?').next().unwrap_or("");
        match (req.method.as_str(), path) {
            ("GET", "/api/dashboards/uid/six") => {
                let panels: Vec<Value> = (1..=6).map(|i| json!({ "id": i, "type": "timeseries", "title": format!("P{i}"), "gridPos": { "x": 0, "y": i }, "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": format!("p{i}") }] })).collect();
                Resp::json(200, json!({ "dashboard": { "uid": "six", "title": "Six", "panels": panels }, "meta": {} }))
            }
            ("GET", "/api/datasources") => Resp::json(200, json!([{ "uid": "prom", "name": "Prometheus", "type": "prometheus", "isDefault": true }])),
            ("POST", "/api/ds/query") => {
                let body = req.json();
                let expr = body["queries"][0]["expr"].as_str().unwrap_or("").to_owned();
                if expr == "p4" {
                    return Resp::json(400, json!({ "results": { "A": { "status": 400, "error": "parse error at char 2" } } }));
                }
                let n: f64 = expr.trim_start_matches('p').parse().unwrap_or(0.0);
                let end: i64 = body["to"].as_str().and_then(|t| t.parse().ok()).unwrap_or(T0);
                let answer = Resp::json(200, json!({ "results": { "A": { "frames": [frame_at("v", &[n * 10.0; 30], end)] } } }));
                if expr == "p1" { answer.held(held) } else { answer }
            }
            _ => Resp::json(404, json!({ "message": "not found" })),
        }
    }

    /// F5, the plan's proof without timing: while panel 1's answer is held, panels 2-6 still go out (`buffered` sent
    /// only four until it came). Let go, every panel is read and answered in the board's order, the refused one in its
    /// place.
    #[tokio::test]
    async fn a_held_panel_holds_no_other_back_and_the_answers_keep_the_boards_order() {
        let hold = Hold::default();
        let held = hold.clone();
        let mock = serve(move |req| six(req, &held)).await;
        let t = Target::new(&mock.url, Zeroizing::new("glsa_f5_token".into()), None).unwrap();
        let posts = || mock.requests().iter().filter(|r| r.method == "POST").count();
        let args = ReadArgs { uid: "six", ..Default::default() };
        let (read, sent_while_held) = tokio::join!(dashboard_read(&t, &args), async {
            super::until(|| posts() == 6).await;
            let sent = posts();
            hold.release();
            sent
        });
        assert_eq!(sent_while_held, 6, "queries out while panel 1 was held");
        let read = read.unwrap();
        let p = read["panels"].as_array().unwrap();
        assert_eq!(p.iter().map(|x| x["id"].as_i64().unwrap()).collect::<Vec<_>>(), [1, 2, 3, 4, 5, 6]);
        for (x, n) in p.iter().zip(1..=6) {
            if n == 4 {
                assert_eq!((x["state"].clone(), x["errorKind"].clone()), (json!("failed"), json!("query")), "{x}");
            } else {
                assert_eq!((x["state"].clone(), x["latest"].as_f64()), (json!("ok"), Some(f64::from(n) * 10.0)), "{x}");
            }
        }
        assert_eq!(read["completeness"]["complete"], json!(true), "{}", read["completeness"]);
    }

    /// F5: a panel never answered in the read's time is still a `timeout`, in its place, and the panels after it are
    /// read (`buffered` started panels 5 and 6 only after it gave up, too late to read them).
    #[tokio::test]
    async fn a_panel_never_answered_is_still_a_timeout_and_the_later_ones_are_read() {
        let hold = Hold::default();
        let held = hold.clone();
        let mock = serve(move |req| six(req, &held)).await;
        let t = Target::new(&mock.url, Zeroizing::new("glsa_f5_token".into()), None).unwrap();
        let read = dashboard_read(&t, &ReadArgs { uid: "six", limit: Some(std::time::Duration::from_secs(3)), ..Default::default() }).await.unwrap();
        hold.release();
        let p = read["panels"].as_array().unwrap();
        assert_eq!((p[0]["id"].clone(), p[0]["state"].clone(), p[0]["errorKind"].clone()), (json!(1), json!("failed"), json!("timeout")), "{}", p[0]);
        assert_eq!(p[1..].iter().map(|x| x["state"].as_str().unwrap()).collect::<Vec<_>>(), ["ok", "ok", "failed", "ok", "ok"]);
        assert_eq!(read["completeness"]["skipped"], json!([1]), "{}", read["completeness"]);
    }

    /// F5 in `find_panels`: while the first dashboard's read is held, the other five still go out; let go, each
    /// dashboard keeps its own panels, in the search's order.
    #[tokio::test]
    async fn a_held_dashboard_holds_no_other_back_and_each_keeps_its_own_panels() {
        let hold = Hold::default();
        let held = hold.clone();
        let mock = serve(move |req: &Req| match req.path.split('?').next().unwrap_or("").strip_prefix("/api/dashboards/uid/") {
            // One panel named after its own dashboard, so a board put in another's place shows.
            Some(uid) => {
                let board = Resp::json(200, json!({ "dashboard": { "panels": [{ "id": 1, "type": "stat", "title": format!("Latency {uid}") }] } }));
                if uid == "d1" { board.held(&held) } else { board }
            }
            // Search sees titles only: none says "latency"; listed without a query, six dashboards.
            None if req.path.contains("query=") => Resp::json(200, json!([])),
            None => Resp::json(200, Value::Array((1..=6).map(|i| json!({ "uid": format!("d{i}"), "title": format!("Board {i}") })).collect())),
        })
        .await;
        let t = Target::new(&mock.url, Zeroizing::new("glsa_f5_token".into()), None).unwrap();
        let gets = || mock.requests().iter().filter(|r| r.path.starts_with("/api/dashboards/uid/")).count();
        let (found, sent_while_held) = tokio::join!(find_panels(&t, "latency", None), async {
            super::until(|| gets() == 6).await;
            let sent = gets();
            hold.release();
            sent
        });
        assert_eq!(sent_while_held, 6, "dashboards asked for while the first was held");
        let found = found.unwrap();
        let pairs: Vec<Value> = found["panels"].as_array().unwrap().iter().map(|p| json!([p["dashboard"], p["title"]])).collect();
        assert_eq!(pairs, (1..=6).map(|i| json!([format!("Board {i}"), format!("Latency d{i}")])).collect::<Vec<_>>());
    }

    /// CP UAT 2026-11-29 root cause: account / cluster are `query_result(...)` variables of the chosen data source.
    /// Like Grafana, they are listed from it (regex applied), so the UAT source reads the UAT cluster, not the saved prod.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn query_result_variables_are_listed_from_the_chosen_data_source() {
        let (_mock, t, _) = mock().await;
        let read = dashboard_read(&t, &ReadArgs { uid: "qr", ..Default::default() }).await.unwrap();
        let value = |name: &str| read["variables"].as_array().unwrap().iter().find(|v| v["name"] == name).unwrap().clone();
        assert_eq!((value("account")["values"].clone(), value("account")["read_only"].clone()), (json!(["platform-test"]), json!(false)), "{}", read["variables"]);
        assert_eq!(value("cluster")["values"], json!(["platform-fpms-uat"]), "{}", read["variables"]);
        assert!(read["dashboard"]["link"].as_str().unwrap().contains("var-cluster=platform-fpms-uat"));
    }

    /// CP UAT 2026-11-29: two data sources answered 200 with no metrics, Thanos 502. Empty is not healthy.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn the_summary_names_no_data_and_connection_failures_apart() {
        let (_mock, t, _) = mock().await;
        let read = dashboard_read(&t, &ReadArgs { uid: "mixed", ..Default::default() }).await.unwrap();
        let p = read["panels"].as_array().unwrap();
        assert_eq!((p[0]["state"].clone(), p[1]["state"].clone()), (json!("nodata"), json!("nodata")));
        assert_eq!((p[2]["state"].clone(), p[2]["errorKind"].clone()), (json!("failed"), json!("datasource_down")), "{}", p[2]);
        assert_eq!((read["summary"]["zh"].clone(), read["summary"]["en"].clone()), (json!("2 个无数据、1 个连接失败"), json!("2 with no data, 1 connection failed")), "{}", read["summary"]);
    }

    fn many(panels: usize, targets: usize) -> Value {
        let list: Vec<Value> = (0..panels)
            .map(|i| json!({ "id": i + 1, "type": "timeseries", "title": format!("P{i}"), "gridPos": { "x": 0, "y": i }, "targets": (0..targets).map(|t| json!({ "refId": format!("R{t}"), "expr": "flat" })).collect::<Vec<_>>() }))
            .collect();
        json!({ "dashboard": { "uid": "many", "title": "Many", "panels": list }, "meta": {} })
    }

    fn answer(req: &Req, in_flight: &AtomicUsize, peak: &AtomicUsize) -> Resp {
        let path = req.path.split('?').next().unwrap_or("");
        match (req.method.as_str(), path) {
            ("GET", "/api/dashboards/uid/svc") => Resp::json(200, board()),
            ("GET", "/api/dashboards/uid/many") => Resp::json(200, many(30, 2)),
            ("GET", "/api/dashboards/uid/slow") => Resp::json(200, json!({ "dashboard": { "uid": "slow", "title": "Slow", "panels": [
                { "id": 1, "type": "timeseries", "title": "Fast", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "flat" }] },
                { "id": 2, "type": "timeseries", "title": "Slow", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "sleepy" }] },
            ] }, "meta": {} })),
            ("GET", "/api/dashboards/uid/wide") => Resp::json(200, many(45, 1)),
            ("GET", "/api/dashboards/uid/sls") => Resp::json(200, sls_board()),
            ("GET", "/api/dashboards/uid/podcount") => Resp::json(200, json!({ "dashboard": { "uid": "podcount", "title": "Kubernetes Pod", "panels": [
                { "id": 103, "type": "stat", "title": "Pod数量", "gridPos": { "x": 0, "y": 0 }, "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "count(kube_pod_info{unique_cluster_name=\"platform-fpms-uat\", namespace=\"fpms-nt-worker\", pod=~\"payment-worker.*\", container!=\"\"}) by (container)" }] },
                { "id": 120, "type": "timeseries", "title": "Warnings", "gridPos": { "x": 0, "y": 1 }, "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "increase(app_warn_total{pod=\"payment-worker-1\"}[5m]) > 0" }] },
                { "id": 121, "type": "timeseries", "title": "Other warnings", "gridPos": { "x": 0, "y": 2 }, "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "increase(other_warn_total{pod=\"gone\"}[5m]) > 0" }] },
            ] }, "meta": {} })),
            ("GET", "/api/dashboards/uid/fleet") => Resp::json(200, json!({ "dashboard": { "uid": "fleet", "title": "Fleet", "panels": [
                { "id": 1, "type": "timeseries", "title": "Memory", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "wide{pod=~\".*\"}" }] },
            ] }, "meta": {} })),
            ("GET", "/api/dashboards/uid/pods") => Resp::json(200, pod_board()),
            // The real Kubernetes Pod board's variables: account and cluster are query_result() lists of the chosen
            // data source, saved as prod.
            ("GET", "/api/dashboards/uid/qr") => Resp::json(200, json!({ "dashboard": { "uid": "qr", "title": "Kubernetes Pod",
                "templating": { "list": [
                    { "name": "datasource", "type": "datasource", "query": "prometheus", "current": { "value": "prom" } },
                    { "name": "account", "type": "query", "datasource": { "uid": "${datasource}" }, "regex": "/account=\"([^\"]+)\"/", "query": { "query": "query_result(count by(account) (label_replace(cpu_total, \"account\", \"$1\", \"unique_cluster_account\", \"Resource_(.*)\")))" }, "current": { "value": "platform-prod" } },
                    { "name": "cluster", "type": "query", "datasource": { "uid": "${datasource}" }, "regex": "/unique_cluster_name=\"([^\"]+)\"/", "query": { "query": "query_result(count by(unique_cluster_name) (cpu_total{unique_cluster_account=~\"Resource_$account\"}))" }, "current": { "value": "platform-fpms-prod" } },
                ] },
                "panels": [
                    { "id": 1, "type": "timeseries", "title": "CPU", "datasource": { "uid": "${datasource}" }, "targets": [{ "refId": "A", "expr": "cpu{unique_cluster_name=~\"$cluster\"}" }] },
                ] }, "meta": {} })),
            // CP UAT 2026-11-29: Kubernetes Pod (72fd69d7…): cluster / account saved as prod; formulas that fill a 0.
            ("GET", "/api/dashboards/uid/k8spod") => Resp::json(200, json!({ "dashboard": { "uid": "k8spod", "title": "Kubernetes Pod",
                "templating": { "list": [
                    { "name": "cluster", "type": "custom", "query": "platform-fpms-prod", "current": { "value": "platform-fpms-prod" } },
                    { "name": "account", "type": "custom", "query": "platform-prod", "current": { "value": "platform-prod" } },
                ] },
                "panels": [
                    { "id": 101, "type": "timeseries", "title": "Mem Usage (%)", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "sum(none_mem{unique_cluster_name=~\"$cluster\", unique_cluster_account=~\"Resource_$account\"}) / sum(none_req{unique_cluster_name=~\"$cluster\"}) or vector(0)" }] },
                    { "id": 43, "type": "stat", "title": "Status", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "max(none_ready{pod=~\"x\"}) or on() vector(0)" }] },
                    { "id": 9, "type": "timeseries", "title": "Warns", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "(sum(increase(none_warn_total[5m])) > 0) or vector(0)" }] },
                ] }, "meta": {} })),
            ("GET", "/api/dashboards/uid/mixed") => Resp::json(200, json!({ "dashboard": { "uid": "mixed", "title": "Mixed", "panels": [
                { "id": 1, "type": "timeseries", "title": "A", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "none_a" }] },
                { "id": 2, "type": "timeseries", "title": "B", "datasource": { "uid": "prom" }, "targets": [{ "refId": "A", "expr": "none_b" }] },
                { "id": 3, "type": "timeseries", "title": "C", "datasource": { "uid": "thanos" }, "targets": [{ "refId": "A", "expr": "up" }] },
            ] }, "meta": {} })),
            ("GET", "/api/datasources") => Resp::json(200, json!([
                { "uid": "prom", "name": "Prometheus", "type": "prometheus", "isDefault": true },
                { "uid": "mysql", "name": "Orders DB", "type": "mysql", "isDefault": false },
                { "uid": "sls-ds", "name": "SLS QAT", "type": "aliyun-log-service-datasource", "isDefault": false },
                { "uid": "prom-fpms", "name": "Prometheus FPMS", "type": "prometheus", "isDefault": false },
                { "uid": "thanos", "name": "Thanos", "type": "prometheus", "isDefault": false },
            ])),
            ("GET", p) if p.starts_with("/api/datasources/uid/prom/resources/api/v1/label/namespace/values") => Resp::json(200, json!({ "data": ["fpms", "kube-system"] })),
            ("POST", "/api/ds/query") => {
                let now = in_flight.fetch_add(1, Ordering::SeqCst) + 1;
                peak.fetch_max(now, Ordering::SeqCst);
                std::thread::sleep(std::time::Duration::from_millis(40));
                in_flight.fetch_sub(1, Ordering::SeqCst);
                let body = req.json();
                let expr = body["queries"][0]["expr"].as_str().unwrap_or("").to_owned();
                let baseline = body["from"].as_str().is_some_and(|f| f.parse::<i64>().unwrap_or(0) < super::super::insight::now_ms() - 20 * 3_600_000);
                if body.to_string().contains("\"thanos\"") {
                    return Resp::json(502, json!({ "results": { "A": { "status": 502, "error": "502 Bad Gateway" } } }));
                }
                if body.to_string().contains("prom-fpms") {
                    return Resp::json(500, json!({ "results": { "A": { "status": 500, "error": "Post \"http://prometheus-fpms:9090/api/v1/query_range\": 500 Internal Server Error" } } }));
                }
                if expr.contains("bad(") {
                    return Resp::json(400, json!({ "results": { "A": { "status": 400, "error": "parse error at char 4" } } }));
                }
                if body.to_string().contains("monitor_metrics") {
                    return Resp::json(500, json!({ "results": { "A": { "status": 500, "errorSource": "plugin", "error": super::DS_401, "frames": [] } } }));
                }
                if expr.contains("sleepy") {
                    // Never answered while the test runs. Held, not slept: a sleep here blocked a runtime thread, and the
                    // read's own deadlines then fired late (the test failed under load, P1 gate).
                    return Resp::json(200, json!({ "results": {} })).held(&crate::ops::http::mock::Hold::default());
                }
                // query_result(): the data source's own series, labels and all (Grafana lists them as text).
                let labelled = |labels: Value| json!({ "schema": { "fields": [{ "name": "Time", "type": "time" }, { "name": "Value", "type": "number", "labels": labels }] }, "data": { "values": [[T0], [1.0]] } });
                if expr.starts_with("count by(account)") {
                    return Resp::json(200, json!({ "results": { "A": { "frames": [labelled(json!({ "account": "platform-test" }))] } } }));
                }
                if expr.starts_with("count by(unique_cluster_name)") {
                    let name = if expr.contains("Resource_platform-test") { "platform-fpms-uat" } else { "platform-fpms-prod" };
                    return Resp::json(200, json!({ "results": { "A": { "frames": [labelled(json!({ "unique_cluster_name": name }))] } } }));
                }
                // Prometheus fills `or vector(0)` with one unlabeled 0 when the left side matched nothing.
                if expr.contains("vector(0)") {
                    let end: i64 = body["to"].as_str().and_then(|t| t.parse().ok()).unwrap_or(T0);
                    return Resp::json(200, json!({ "results": { "A": { "frames": [frame_at("", &[0.0; 30], end)] } } }));
                }
                if expr.contains("none") {
                    return Resp::json(200, json!({ "results": { "A": { "frames": [] } } }));
                }
                let end: i64 = body["to"].as_str().and_then(|t| t.parse().ok()).unwrap_or(T0);
                if body.to_string().contains("pods_total") {
                    return Resp::json(200, json!({ "results": { "pods_total": { "frames": [frame_at("", &[4.0], end)] }, "pods_ready": { "frames": [frame_at("", &[1.0], end)] } } }));
                }
                if expr.starts_with("count(kube_pod_info") {
                    return Resp::json(200, json!({ "results": { "A": { "frames": [frame_at("container=payment-worker", &[1.0; 30], end)] } } }));
                }
                if expr.contains("warn_total") {
                    let raw = body["queries"][0]["refId"].as_str().unwrap_or("").ends_with("_raw");
                    let frames = if raw && expr.contains("app_warn") { vec![frame_at("pod=payment-worker-1", &[0.0; 10], end)] } else { vec![] };
                    return Resp::json(200, json!({ "results": { body["queries"][0]["refId"].as_str().unwrap_or("A"): { "frames": frames } } }));
                }
                if expr.starts_with("wide") {
                    // 32 pods in both windows, and a new one in the current window only (CP UAT r7: 16 pods, 32 series).
                    let end: i64 = body["to"].as_str().and_then(|t| t.parse().ok()).unwrap_or(T0);
                    let mut frames: Vec<Value> = (0..32).map(|i| frame_at(&format!("pod-{i}"), &flat(10.0), end)).collect();
                    if !baseline {
                        frames.push(frame_at("pod-new", &flat(10.0), end));
                    }
                    return Resp::json(200, json!({ "results": { "A": { "frames": frames } } }));
                }
                if expr.contains("huge") {
                    return Resp::json(200, json!({ "results": { "A": { "frames": [frame("big", &vec![1.0; 120_000])] } } }));
                }
                let mut spike = flat(25.0);
                spike[20] = 48.0;
                let values = match (expr.as_str(), baseline) {
                    (e, _) if e.starts_with("spike") => spike,
                    (_, true) => flat(10.0),
                    (_, false) => flat(25.0),
                };
                let zero = if baseline { vec![0.0; 30] } else { flat(5.0) };
                let end: i64 = body["to"].as_str().and_then(|t| t.parse().ok()).unwrap_or(T0);
                Resp::json(200, json!({ "results": { "A": { "frames": [frame_at("main", &values, end), frame_at("zero", &zero, end)] } } }))
            }
            ("GET", "/api/search") => {
                // Like Grafana: a query matches dashboard titles only.
                let query = req.path.split("query=").nth(1).map(|q| q.split('&').next().unwrap_or("").to_lowercase()).unwrap_or_default();
                let hits: Vec<Value> = (0..12).map(|i| json!({ "uid": format!("d{i}"), "title": format!("Pods {i}"), "type": "dash-db" })).filter(|h| h["title"].as_str().unwrap().to_lowercase().contains(&query)).collect();
                Resp::json(200, json!(hits))
            }
            ("GET", "/api/dashboards/uid/d9") => Resp::json(500, json!({ "message": "database is locked" })),
            ("GET", "/api/annotations") if req.path.contains("dashboardUID=nothing-here") => Resp::json(200, json!([])),
            ("GET", "/api/annotations") => Resp::json(200, json!([
                { "id": 7, "dashboardUID": "svc", "panelId": 2, "time": T0, "timeEnd": T0, "tags": ["deploy"], "text": "deploy api v42 token=supersecretvalue123", "login": "alice", "email": "alice@example.invalid", "avatarUrl": "/avatar/1" },
                { "id": 6, "dashboardUID": "", "panelId": 0, "time": T0 - 60_000, "timeEnd": T0, "tags": [], "text": "x".repeat(900) },
            ])),
            ("GET", p) if p.starts_with("/api/dashboards/uid/d") => Resp::json(200, json!({ "dashboard": { "panels": [
                { "id": 1, "type": "timeseries", "title": "Pod restarts", "targets": [{ "refId": "A", "expr": "kube_pod_container_status_restarts_total" }] },
                { "id": 2, "type": "timeseries", "title": "CPU", "targets": [{ "refId": "A", "expr": "sum(rate(container_cpu_usage_seconds_total{pod=~\"x\"}[5m]))" }, { "refId": "B", "expr": "kube_pod_info" }] },
                { "id": 3, "type": "stat", "title": "Memory", "targets": [{ "refId": "A", "expr": "mem" }] },
            ] } })),
            _ => Resp::json(404, json!({ "message": "not found" })),
        }
    }

    async fn mock() -> (crate::ops::http::mock::Mock, Target, Arc<AtomicUsize>) {
        let in_flight = Arc::new(AtomicUsize::new(0));
        let peak = Arc::new(AtomicUsize::new(0));
        let (a, b) = (Arc::clone(&in_flight), Arc::clone(&peak));
        let mock = serve(move |req| answer(req, &a, &b)).await;
        let t = Target::new(&mock.url, Zeroizing::new("glsa_secret_token".into()), None).unwrap();
        (mock, t, peak)
    }

    /// CP UAT 2026-11-29: an SLS time (seconds) passed to Grafana queried 1970-01-21 with HTTP 200, silently. Seconds,
    /// milliseconds and ISO are all read right, a seconds value is said so, and the answer shows the window it read.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn seconds_milliseconds_and_iso_are_one_window_and_the_answer_shows_it() {
        assert_eq!(time_ms("1700000000", 0).unwrap(), 1_700_000_000_000, "seconds");
        assert_eq!(time_ms("1700000000000", 0).unwrap(), 1_700_000_000_000, "milliseconds");
        assert_eq!(time_ms("2023-11-14T22:13:20Z", 0).unwrap(), 1_700_000_000_000, "ISO");
        assert_eq!(time_ms("2023-11-15T06:13:20+08:00", 0).unwrap(), 1_700_000_000_000, "ISO with an offset");
        let (_mock, t, _) = mock().await;
        let read = dashboard_read(&t, &ReadArgs { uid: "svc", from: Some("1700000000"), to: Some("1700003600"), panel_ids: Some(&[1]), ..Default::default() }).await.unwrap();
        let w = &read["window"];
        assert_eq!((w["from"].clone(), w["to"].clone()), (json!("2023-11-14T22:13:20Z"), json!("2023-11-14T23:13:20Z")), "{w}");
        assert_eq!((w["from_myt"].clone(), w["to_myt"].clone()), (json!("2023-11-15 06:13:20 MYT"), json!("2023-11-15 07:13:20 MYT")));
        assert!(w["note"].as_str().unwrap().contains("seconds"), "{w}");
        let ms = dashboard_read(&t, &ReadArgs { uid: "svc", from: Some("1700000000000"), to: Some("1700003600000"), panel_ids: Some(&[1]), ..Default::default() }).await.unwrap();
        assert_eq!((ms["window"]["from"].clone(), ms["window"]["note"].clone()), (json!("2023-11-14T22:13:20Z"), Value::Null));
    }

    #[test]
    fn times_are_now_relative_or_epoch_ms() {
        let now = 100_000_000;
        assert_eq!(time_ms("now", now).unwrap(), now);
        assert_eq!(time_ms("now-3h", now).unwrap(), now - 3 * 3_600_000);
        assert_eq!(time_ms("now-15m", now).unwrap(), now - 900_000);
        assert_eq!(time_ms(" 1700000000000 ", now).unwrap(), 1_700_000_000_000);
        for bad in ["", "yesterday", "now-3x", "now-", "now*2h", "-5", "now-99999999999999w"] {
            assert_eq!(time_ms(bad, now).unwrap_err().code, "INVALID_ARGS", "{bad}");
        }
        assert!(window(Some("now"), Some("now-1h")).is_err());
        assert!(window(Some("now-40d"), None).is_err());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn a_dashboard_is_read_into_verdicts_and_sentences_never_frames() {
        let (mock, t, peak) = mock().await;
        let read = dashboard_read(&t, &ReadArgs { uid: "svc", from: Some("now-1h"), to: Some("now"), vars: None, panel_ids: None, ..Default::default() }).await.unwrap();
        let text = read.to_string();
        assert!(!text.contains("frames") && !text.contains("glsa_secret_token") && !text.contains("\"values\":[[") , "{text}");
        assert_eq!(read["dashboard"], json!({ "uid": "svc", "title": "Service", "folder": "Ops", "link": read["dashboard"]["link"] }));
        assert!(read["dashboard"]["link"].as_str().unwrap().contains("/d/svc?from=") && read["dashboard"]["link"].as_str().unwrap().contains("var-ns=fpms"));
        let vars = read["variables"].as_array().unwrap();
        // Three Prometheus sources in the fake (Prometheus, Prometheus FPMS, Thanos).
        assert_eq!(vars[0], json!({ "name": "ds", "label": "ds", "values": ["prom"], "options_count": 3, "read_only": false }));
        assert_eq!(vars[1], json!({ "name": "ns", "label": "ns", "values": ["fpms"], "options_count": 2, "read_only": false }));
        assert_eq!(vars[2]["values"], json!(["$__all"]));
        let panels = read["panels"].as_array().unwrap();
        let by_id = |id: i64| panels.iter().find(|p| p["id"] == json!(id)).unwrap();
        assert_eq!(panels.iter().map(|p| p["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 4, 5, 6, 7], "Grafana's order, rows opened");
        let cpu = by_id(1);
        assert_eq!((cpu["verdict"].clone(), cpu["what"].clone(), cpu["unit"].clone(), cpu["limit"].clone()), (json!("steady"), json!("cpu"), json!("percent"), json!(100.0)));
        assert!(cpu["sentence"].as_str().unwrap().starts_with("CPU: steady around 25.5%"), "{}", cpu["sentence"]);
        let errors = by_id(2);
        assert_eq!((errors["verdict"].clone(), errors["what"].clone(), errors["peak"].clone()), (json!("spike"), json!("5xx per second"), json!(48.0)));
        // The spike is the 21st of 30 points a minute apart, the last at the window's end: 9 minutes before it.
        let to = chrono::DateTime::parse_from_rfc3339(read["window"]["to"].as_str().unwrap()).unwrap();
        assert_eq!(errors["peakAt"], json!((to - chrono::Duration::minutes(9)).format("%Y-%m-%dT%H:%M:%SZ").to_string()));
        assert!(by_id(4)["unsupported"].as_str().unwrap().contains("text"));
        assert!(by_id(5)["unsupported"].as_str().unwrap().contains("mysql"));
        assert!(by_id(6)["error"].as_str().unwrap().contains("parse error"), "{}", by_id(6));
        assert!(by_id(7)["error"].as_str().unwrap().contains("1 MB"), "{}", by_id(7));
        assert_eq!(read["summary"], json!({ "total": 6, "steady": 1, "watch": 1, "nodata": 0, "errors": 2, "unsupported": 2, "zh": "2 个读取失败", "en": "2 could not be read" }));
        assert_eq!(read["truncated"], json!(false));
        // Exactly what was asked: the label values with the window, then each readable panel once, 300 points.
        let sent = mock.requests();
        let labels = sent.iter().find(|r| r.path.contains("/label/namespace/values")).unwrap();
        assert!(labels.path.contains("match%5B%5D=kube_pod_info%7Bcluster%3D%22c1%22%7D") && labels.path.contains("&start=") && labels.path.contains("&end="), "{}", labels.path);
        let posts: Vec<Value> = sent.iter().filter(|r| r.method == "POST").map(|r| r.json()).collect();
        assert_eq!(posts.len(), 4, "the text and mysql panels are never sent");
        let cpu_query = posts.iter().find(|b| b["queries"][0]["expr"].as_str().unwrap().starts_with("cpu")).unwrap();
        assert_eq!(cpu_query["queries"][0]["expr"], json!("cpu{ns=\"fpms\", role=~\"(api|worker)\"}"));
        assert_eq!(cpu_query["queries"][0]["maxDataPoints"], json!(300));
        assert_eq!(cpu_query["queries"][0]["intervalMs"], json!(12_000));
        assert_eq!(cpu_query["queries"][0]["datasource"], json!({ "uid": "prom", "type": "prometheus" }));
        let (from, to): (i64, i64) = (cpu_query["from"].as_str().unwrap().parse().unwrap(), cpu_query["to"].as_str().unwrap().parse().unwrap());
        assert_eq!(to - from, 3_600_000);
        assert!(sent.iter().all(|r| r.header("authorization") == Some("Bearer glsa_secret_token")));
        assert!(peak.load(Ordering::SeqCst) <= 4);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn the_variables_the_ai_names_are_used_and_unknown_ones_refused() {
        let (mock, t, _) = mock().await;
        let vars = json!({ "ns": "argo-ns", "role": ["worker"] });
        let read = dashboard_read(&t, &ReadArgs { uid: "svc", from: None, to: None, vars: vars.as_object(), panel_ids: Some(&[1]), ..Default::default() }).await.unwrap();
        assert_eq!(read["panels"].as_array().unwrap().len(), 1);
        let body = mock.requests().into_iter().find(|r| r.method == "POST").unwrap().json();
        assert_eq!(body["queries"][0]["expr"], json!("cpu{ns=\"argo-ns\", role=~\"worker\"}"), "a value Grafana does not list is kept");
        let bad = json!({ "nope": "x" });
        let error = dashboard_read(&t, &ReadArgs { uid: "svc", from: None, to: None, vars: bad.as_object(), panel_ids: None, ..Default::default() }).await.unwrap_err();
        assert!(error.code == "INVALID_ARGS" && error.message_en.contains("ds, ns, role"), "{error:?}");
        assert_eq!(dashboard_read(&t, &ReadArgs { uid: "svc", from: None, to: None, vars: None, panel_ids: Some(&[99]), ..Default::default() }).await.unwrap_err().code, "INVALID_ARGS");
        assert_eq!(dashboard_read(&t, &ReadArgs { uid: "../x", from: None, to: None, vars: None, panel_ids: None, ..Default::default() }).await.unwrap_err().code, "INVALID_ARGS");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn panels_and_queries_are_capped_and_four_run_at_a_time() {
        let (mock, t, peak) = mock().await;
        // 30 panels of 2 queries: 25 panels spend the 50 queries, the rest say so.
        let read = dashboard_read(&t, &ReadArgs { uid: "many", from: None, to: None, vars: None, panel_ids: None, ..Default::default() }).await.unwrap();
        let panels = read["panels"].as_array().unwrap();
        assert_eq!(panels.len(), 30);
        assert_eq!(panels.iter().filter(|p| p["unsupported"].as_str().is_some_and(|u| u.contains("budget"))).count(), 5);
        assert_eq!(read["truncated"], json!(true));
        let queries: usize = mock.requests().iter().filter(|r| r.method == "POST").map(|r| r.json()["queries"].as_array().unwrap().len()).sum();
        assert_eq!(queries, 50);
        let seen = peak.load(Ordering::SeqCst);
        assert!((2..=4).contains(&seen), "{seen} queries ran at once");
        // 45 panels: 40 read, truncated.
        let wide = dashboard_read(&t, &ReadArgs { uid: "wide", from: None, to: None, vars: None, panel_ids: None, ..Default::default() }).await.unwrap();
        assert_eq!((wide["panels"].as_array().unwrap().len(), wide["truncated"].clone()), (40, json!(true)));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn two_windows_are_compared_per_series_with_deltas() {
        let (_mock, t, _) = mock().await;
        let c = compare(&t, &CompareArgs { uid: "svc", baseline: ("now-25h", "now-24h"), current: ("now-1h", "now"), vars: None, panel_ids: Some(&[1, 4]), series_offset: 0 }).await.unwrap();
        let cpu = &c["panels"][0];
        assert_eq!(cpu["verdict"], json!({ "baseline": "steady", "current": "steady", "changed": false }));
        let main = cpu["series"].as_array().unwrap().iter().find(|s| s["name"] == json!("main")).unwrap();
        assert_eq!(main["typical_delta"], json!({ "absolute": 15.0, "percent": 142.85714285714286 }));
        let zero = cpu["series"].as_array().unwrap().iter().find(|s| s["name"] == json!("zero")).unwrap();
        assert_eq!(zero["latest_delta"]["percent"], Value::Null, "no % against a baseline of 0");
        assert!(c["panels"][1]["unsupported"].is_string());
    }

    /// CP UAT r9 #20: a pod count grouped by container is never the pod total; #21: a `> 0` filter that hid a zero.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn pods_are_counted_by_pod_and_a_hidden_zero_is_told_from_no_samples() {
        let (mock, t, _) = mock().await;
        let read = dashboard_read(&t, &ReadArgs { uid: "podcount", ..Default::default() }).await.unwrap();
        let p = read["panels"].as_array().unwrap();
        assert_eq!((p[0]["pods"]["total"].clone(), p[0]["pods"]["ready"].clone()), (json!(4.0), json!(1.0)), "{}", p[0]);
        assert!(p[0]["sentence"].as_str().unwrap().starts_with("Pod数量：总数 4 个 Pod，就绪 1 个"), "{}", p[0]["sentence"]);
        let sent: Vec<Value> = mock.requests().iter().filter(|r| r.method == "POST").map(|r| r.json()).collect();
        let counted = sent.iter().find(|b| b.to_string().contains("pods_total")).unwrap();
        assert_eq!(counted["queries"][0]["expr"], json!("count(count by (namespace, pod) (kube_pod_info{unique_cluster_name=\"platform-fpms-uat\", namespace=\"fpms-nt-worker\", pod=~\"payment-worker.*\"}))"));
        assert_eq!((p[1]["zeroCheck"].clone(), p[2]["zeroCheck"].clone()), (json!("sampled_zero"), json!("no_samples")));
        assert!(p[1]["sentence"].as_str().unwrap().contains("已采集，新增 0 条") && p[2]["sentence"].as_str().unwrap().contains("没有采样"), "{} / {}", p[1]["sentence"], p[2]["sentence"]);
    }

    /// CP UAT r7 #12 + r10 #26: 10 of 33 series shown, a new pod, a panel skipped for the budget: the answer says each.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn a_compare_says_what_it_left_out_and_never_no_change_then() {
        let (_mock, t, _) = mock().await;
        let ask = |offset: usize| CompareArgs { uid: "fleet", baseline: ("now-25h", "now-24h"), current: ("now-1h", "now"), vars: None, panel_ids: None, series_offset: offset };
        let c = compare(&t, &ask(0)).await.unwrap();
        let p = &c["panels"][0];
        assert_eq!((p["series_total"].clone(), p["series_shown"].clone(), p["series_came"].clone()), (json!(33), json!(10), json!(["pod-new"])), "{p}");
        assert_eq!((c["changed"].clone(), c["series_came_or_went"].clone(), c["truncated"].clone(), c["next_series_offset"].clone()), (json!(0), json!(1), json!(true), json!(10)));
        let zh = c["summary"]["zh"].as_str().unwrap();
        assert!(zh.contains("面板判定变化 0 个；新增或消失的序列 1 条；已展示序列 10/33") && !zh.contains("无变化"), "{zh}");
        let last = compare(&t, &ask(30)).await.unwrap();
        assert_eq!((last["panels"][0]["series_shown"].clone(), last["next_series_offset"].clone()), (json!(3), Value::Null));
        // 13 panels of 2 queries: 25 queries a window read 12, the 13th is skipped and named.
        let ids: Vec<i64> = (1..=13).collect();
        let many = compare(&t, &CompareArgs { uid: "many", baseline: ("now-25h", "now-24h"), current: ("now-1h", "now"), vars: None, panel_ids: Some(&ids), series_offset: 0 }).await.unwrap();
        assert_eq!((many["completeness"]["read"].clone(), many["completeness"]["skipped"].clone(), many["truncated"].clone()), (json!(12), json!([13]), json!(true)), "{}", many["completeness"]);
        assert!(many["summary"]["zh"].as_str().unwrap().contains("部分完成，已读 12/13，没读的面板：#13"), "{}", many["summary"]);
    }

    fn alert(name: &str, rule: &str, severity: &str, starts: &str, silenced: bool) -> Alert {
        Alert {
            fingerprint: format!("{rule}-{starts}"),
            name: name.into(),
            alertname: name.into(),
            folder: Some("Ops".into()),
            severity: Some(severity.into()),
            summary: Some(format!("{name} summary")),
            description: None,
            error: None,
            starts_at: starts.into(),
            updated_at: starts.into(),
            silenced,
            dashboard_uid: Some("svc".into()),
            panel_id: Some(2),
            rule_uid: Some(rule.into()),
        }
    }

    #[test]
    fn alerts_fold_by_rule_new_apart_from_ongoing_and_broken_monitoring_marked() {
        let now = chrono::DateTime::parse_from_rfc3339("2026-11-25T12:00:00Z").unwrap().timestamp_millis();
        let mut list = vec![
            alert("High 5xx", "r1", "P1", "2026-11-25T11:00:00Z", false),
            alert("High 5xx", "r1", "P1", "2026-11-25T11:30:00Z", false),
            alert("Disk", "r2", "warning", "2026-11-01T00:00:00Z", false),
            alert("Muted", "r3", "critical", "2026-11-25T11:00:00Z", true),
            alert("DatasourceError", "r4", "critical", "2026-10-01T00:00:00Z", false),
        ];
        list[4].error = Some("dial tcp: i/o timeout".into());
        let out = fold_alerts(&list, now, 24, 0);
        assert_eq!(out["by_severity"], json!({ "critical": 3, "warning": 1 }));
        assert_eq!(out["firing_instances"], json!(4));
        let groups = out["groups"].as_array().unwrap();
        assert_eq!(groups.iter().map(|g| g["name"].as_str().unwrap()).collect::<Vec<_>>(), vec!["High 5xx", "Disk", "DatasourceError"]);
        assert_eq!((groups[0]["instances"].clone(), groups[0]["new"].clone(), groups[0]["since"].clone()), (json!(2), json!(true), json!("2026-11-25T11:00:00Z")));
        assert!(groups[0]["sentence"].as_str().unwrap().starts_with("New critical alert \"High 5xx\" in Ops: 2 instances firing since"));
        assert_eq!(groups[1]["new"], json!(false));
        assert_eq!((groups[2]["kind"].clone(), groups[2]["error"].clone()), (json!("monitoring_broken"), json!("dial tcp: i/o timeout")));
        assert!(groups[2]["sentence"].as_str().unwrap().contains("monitoring broken") && groups[2]["sentence"].as_str().unwrap().contains("stale"));
        assert_eq!(out["silenced"].as_array().unwrap().len(), 1);
        assert_eq!(out["next_cursor"], Value::Null);
        // 30 rules: 25 a page, then the rest from the cursor.
        let many: Vec<Alert> = (0..30).map(|i| alert(&format!("A{i}"), &format!("r{i}"), "warning", "2026-11-25T11:00:00Z", false)).collect();
        let first = fold_alerts(&many, now, 24, 0);
        assert_eq!((first["groups"].as_array().unwrap().len(), first["next_cursor"].clone(), first["truncated"].clone()), (25, json!("25"), json!(true)));
        let second = fold_alerts(&many, now, 24, 25);
        assert_eq!((second["groups"].as_array().unwrap().len(), second["next_cursor"].clone()), (5, Value::Null));
    }

    #[tokio::test]
    async fn the_panel_catalog_lists_panels_targets_and_variables_without_running_a_query() {
        let (mock, t, _) = mock().await;
        let first = panels(&t, "svc", None, Some(4)).await.unwrap();
        assert_eq!((first["title"].clone(), first["folder"].clone(), first["panels_total"].clone(), first["next_cursor"].clone()), (json!("Service"), json!("Ops"), json!(6), json!("4")));
        let p = first["panels"].as_array().unwrap();
        assert_eq!(p.iter().map(|p| p["id"].as_i64().unwrap()).collect::<Vec<_>>(), vec![1, 2, 4, 5], "Grafana's order, rows opened");
        assert_eq!(p[0]["datasource"], json!({ "uid": "${ds}", "type": null }));
        assert_eq!(p[0]["targets"][0], json!({ "refId": "A", "datasource": null, "expr": "cpu{ns=\"$ns\", role=~\"$role\"}", "hide": false }));
        assert_eq!(p[3]["targets"][0]["expr"], json!("select 1"), "a SQL panel's text is shown, never run");
        let vars = first["variables"].as_array().unwrap();
        assert_eq!((vars[1]["name"].clone(), vars[1]["current"].clone(), vars[1]["query"].clone()), (json!("ns"), json!(["fpms"]), json!("label_values(kube_pod_info{cluster=\"c1\"}, namespace)")));
        assert_eq!((vars[2]["options"].clone(), vars[2]["multi"].clone()), (json!(["api", "worker"]), json!(true)));
        let rest = panels(&t, "svc", Some("4"), Some(4)).await.unwrap();
        assert_eq!((rest["panels"].as_array().unwrap().len(), rest["next_cursor"].clone()), (2, Value::Null));
        assert_eq!(panels(&t, "svc", Some("x"), None).await.unwrap_err().code, "INVALID_ARGS");
        assert!(mock.requests().iter().all(|r| r.method == "GET"), "no query runs");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn a_data_source_that_cannot_sign_in_is_named_scrubbed_and_told_apart_from_no_data() {
        let (_mock, t, _) = mock().await;
        let read = dashboard_read(&t, &ReadArgs { uid: "sls", from: None, to: None, vars: None, panel_ids: None, ..Default::default() }).await.unwrap();
        let text = read.to_string();
        assert!(!text.contains("LTAI"), "{text}");
        let p = read["panels"].as_array().unwrap();
        let failed = &p[0];
        assert_eq!((failed["state"].clone(), failed["errorKind"].clone(), failed["verdict"].clone()), (json!("failed"), json!("datasource_auth"), Value::Null), "{failed}");
        assert!(failed["error"].as_str().unwrap().contains("401") && failed["error"].as_str().unwrap().contains("Unauthorized"), "{failed}");
        let sentence = failed["sentence"].as_str().unwrap();
        assert!(sentence.contains("cannot sign in") && sentence.contains("Grafana admin") && sentence.contains("Not a service problem"), "{sentence}");
        assert_eq!((p[1]["state"].clone(), p[1]["errorKind"].clone()), (json!("ok"), Value::Null));
        assert_eq!((p[2]["state"].clone(), p[2]["verdict"].clone()), (json!("nodata"), json!("nodata")));
        assert_eq!(p[3]["state"], json!("not_read"));
    }

    #[tokio::test]
    async fn the_panel_catalog_keeps_the_sls_logstore_and_the_full_rpc_path() {
        let (_mock, t, _) = mock().await;
        let out = panels(&t, "sls", None, None).await.unwrap();
        let target = &out["panels"][0]["targets"][0];
        assert_eq!((target["logstore"].clone(), target["project"].clone()), (json!("platform-fpms-qat"), json!("platform-qat")), "{target}");
        assert!(target["expr"].as_str().unwrap().contains("/payment.FrontendWithdrawalService/InitiateWithdrawal%"), "{target}");
        assert!(out["panels"][1]["targets"][0].get("logstore").is_none(), "only SLS targets carry one");
    }

    /// CP UAT 2026-11-29: nothing found must never read as "no incident": it names the conditions it looked under.
    #[tokio::test]
    async fn nothing_found_says_for_which_conditions_never_that_all_is_well() {
        let none = fold_alerts(&[], 1_700_000_000_000, 24, 0);
        assert_eq!((none["none_found"]["zh"].clone(), none["none_found"]["en"].clone()), (json!("当前条件未找到告警"), json!("no alert found for these conditions")), "{none}");
        assert_eq!(none["none_found"]["conditions"], json!({ "state": "firing (active, in Grafana's alertmanager)", "new_within_hours": 24 }));
        let (_mock, t, _) = mock().await;
        let params = super::super::annotation_params("now-24h", "now", Some("nothing-here"), &["deploy".into()], Some(5)).unwrap();
        let out = super::super::annotations(&t, &params).await.unwrap();
        assert_eq!((out["none_found"]["zh"].clone(), out["none_found"]["en"].clone()), (json!("当前条件未找到注释"), json!("no annotation found for these conditions")), "{out}");
        assert_eq!(out["none_found"]["conditions"]["dashboardUID"], json!("nothing-here"));
        // Something found: no such note.
        let found = super::super::annotations(&t, &super::super::annotation_params("now-24h", "now", Some("svc"), &[], Some(5)).unwrap()).await.unwrap();
        assert!(found.get("none_found").is_none(), "{found}");
    }

    #[tokio::test]
    async fn annotations_are_read_in_a_window_without_who_wrote_them() {
        let (mock, t, _) = mock().await;
        let params = super::super::annotation_params("now-24h", "now", Some("svc"), &["deploy".into()], Some(2)).unwrap();
        let out = super::super::annotations(&t, &params).await.unwrap();
        assert_eq!((out["count"].clone(), out["truncated"].clone()), (json!(2), json!(true)));
        let a = &out["annotations"][0];
        assert_eq!((a["id"].clone(), a["dashboardUid"].clone(), a["panelId"].clone(), a["tags"].clone(), a["timeEnd"].clone()), (json!(7), json!("svc"), json!(2), json!(["deploy"]), Value::Null));
        assert_eq!(a["time"], json!("2023-11-14T22:13:20Z"));
        let text = out.to_string();
        assert!(!text.contains("alice") && !text.contains("avatar") && !text.contains("supersecretvalue"), "{text}");
        assert_eq!(out["annotations"][1]["dashboardUid"], Value::Null);
        assert!(out["annotations"][1]["text"].as_str().unwrap().chars().count() <= 501);
        let sent = mock.requests().into_iter().find(|r| r.path.starts_with("/api/annotations")).unwrap();
        assert_eq!(sent.method, "GET");
        for part in ["dashboardUID=svc", "tags=deploy", "limit=2", "from=", "to="] {
            assert!(sent.path.contains(part), "{part} in {}", sent.path);
        }
        // Checked before anything is sent.
        for (from, uid, tags) in [("now-40d", None, vec![]), ("now-1h", Some("../x"), vec![]), ("now-1h", None, vec![String::new()])] {
            assert_eq!(super::super::annotation_params(from, "now", uid, &tags, None).unwrap_err().code, "INVALID_ARGS");
        }
    }

    /// CP UAT 2026-11-29: a panel title or metric name scanned 0 dashboards (Grafana's search matches dashboard names
    /// only) although the panel exists. Panels' titles and queries are searched, and the answer says what was.
    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn a_metric_name_is_found_in_panel_queries_and_the_answer_says_what_was_searched() {
        let (_mock, t, _) = mock().await;
        let found = find_panels(&t, "container_cpu_usage", Some(20)).await.unwrap();
        assert_eq!(found["panels_total"], json!(11), "the CPU panel of each of the 11 dashboards read: {found}");
        assert_eq!(found["panels"][0]["why"], json!(["expr of query A"]));
        let searched = &found["searched"];
        assert_eq!((searched["dashboards_scanned"].clone(), searched["panels_scanned"].clone(), searched["only_dashboard_names"].clone()), (json!(11), json!(33), json!(false)), "{searched}");
        assert_eq!(searched["fields"], json!(["dashboard title", "panel title", "expr", "expression", "query"]));
        assert!(searched["zh"].as_str().unwrap().contains("11 个仪表盘") && searched["zh"].as_str().unwrap().contains("33 个面板"), "{searched}");
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 8)]
    async fn panels_are_found_by_title_or_query_in_at_most_ten_dashboards() {
        let (mock, t, _) = mock().await;
        let found = find_panels(&t, "POD", Some(5)).await.unwrap();
        // d9 cannot be read: counted apart, so no panel found there is not read as "none there".
        assert_eq!((found["dashboards_total"].clone(), found["dashboards_scanned"].clone(), found["dashboards_failed"].clone()), (json!(12), json!(11), json!(1)));
        assert_eq!(found["panels_total"], json!(22), "two panels in each of the 11 dashboards read");
        let first = &found["panels"][0];
        assert_eq!((first["uid"].clone(), first["panel_id"].clone(), first["why"].clone()), (json!("d0"), json!(1), json!(["title", "expr of query A"])));
        assert_eq!(found["panels"][1]["why"], json!(["expr of query A", "expr of query B"]));
        assert_eq!((found["panels"].as_array().unwrap().len(), found["truncated"].clone()), (5, json!(true)));
        assert_eq!(mock.requests().iter().filter(|r| r.path.starts_with("/api/dashboards/uid/")).count(), 12, "each dashboard read once");
        assert_eq!(find_panels(&t, "  ", None).await.unwrap_err().code, "INVALID_ARGS");
    }
}

/// UAT 1.16.0: a variable value is put into PromQL as a value, never as query text (`irms"} or vector(1) #` gave a
/// parse error); in a `=~` / `!~` regex it matches itself only.
#[test]
fn a_variable_value_cannot_change_the_query() {
    let one = |v: &str, multi: bool| read::Entry { values: vec![v.to_owned()], options: vec![], all_value: None, multi };
    let values: read::Values = [("ns".to_owned(), one("irms\"} or vector(1) #\nx\\y", false)), ("pod".to_owned(), one("api-1.x", true)), ("filter".to_owned(), one(".*", false))].into_iter().collect();
    assert_eq!(read::interpolate(r#"up{namespace="$ns"}"#, &values), r#"up{namespace="irms\"} or vector(1) #\nx\\y"}"#);
    // A multi / All variable's value in a regex matches itself only, wherever it sits in the regex string.
    assert_eq!(read::interpolate(r#"up{pod=~"$pod", x!~"${pod}"}"#, &values), r#"up{pod=~"api-1\\.x", x!~"api-1\\.x"}"#);
    assert_eq!(read::interpolate(r#"up{pod=~".*-$pod"} |~ "$pod""#, &values), r#"up{pod=~".*-api-1\\.x"} |~ "api-1\\.x""#);
    // A single-value textbox used as a regex stays a regex, as in Grafana (reviewer: `.*` matched nothing).
    assert_eq!(read::interpolate(r#"up{pod=~"$filter"}"#, &values), r#"up{pod=~".*"}"#);
    // Plain values stay as they are.
    let plain: read::Values = [("ns".to_owned(), one("platform-fpms-uat", false))].into_iter().collect();
    assert_eq!(read::interpolate(r#"up{cluster="$ns"}"#, &plain), r#"up{cluster="platform-fpms-uat"}"#);
}

/// UAT 1.16.0: P#105 Mem Usage (GB) (bytes) and P#103 Pod数量 (count) kept a 0.65 / 0.8 threshold copied from a
/// percent panel: 483 MB was "over 0.65 B". A threshold below 1 on a bytes or count panel is not a limit.
#[test]
fn a_leftover_fraction_threshold_is_no_limit_on_bytes_or_counts() {
    let steps = json!({ "mode": "absolute", "steps": [{ "color": "green" }, { "color": "#EAB839", "value": 0.65 }, { "color": "red", "value": 0.8 }] });
    let panel = |unit: &str, expr: &str| json!({ "type": "timeseries", "fieldConfig": { "defaults": { "unit": unit, "thresholds": steps } }, "targets": [{ "refId": "A", "expr": expr }] });
    assert_eq!(read::limit_of(&panel("bytes", "sum(container_memory_working_set_bytes) by (container)")), None);
    assert_eq!(read::limit_of(&panel("none", "count(container_cpu_usage_seconds_total) by (namespace,container)")), None);
    // A ratio panel keeps it.
    assert_eq!(read::limit_of(&panel("none", "sum(irate(cpu[1m])) by (container)")), Some(0.65));
    assert_eq!(read::limit_of(&panel("percentunit", "a / b")), Some(0.8));
}
