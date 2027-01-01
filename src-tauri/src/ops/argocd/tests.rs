//! Argo CD against a fake API server: session login and expiry, problem-first lists, verdicts, diffs
//! (Secrets masked), logs, and the three writes.
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use zeroize::Zeroizing;

use super::*;
use crate::ops::http::mock::{serve, Mock, Req, Resp};

const PASSWORD: &str = "argo-pass-123";

struct Server {
    valid_token: Mutex<Option<String>>,
    logins: AtomicUsize,
    /// A newer Argo CD: it also keeps `status.sync.revision` (and the `spec.*` parts) in a filtered list.
    newer: AtomicBool,
}

/// The names Argo CD v2.13's `selectAppFields` keeps from `fields` (with `items.` before each). It drops any other
/// name without an error, a parent path such as `status.sync` included.
const ARGO_V2_13_KEYS: &[&str] = &[
    "metadata.name", "metadata.namespace", "metadata.annotations", "metadata.labels", "metadata.creationTimestamp",
    "metadata.deletionTimestamp", "spec", "status.sync.status", "status.health", "status.summary",
    "status.operationState.startedAt", "status.operationState.finishedAt", "status.operationState.phase",
    "status.operationState.operation.sync", "status.resources", "operation.sync",
];
/// The names a newer Argo CD keeps on top of v2.13's.
const ARGO_NEWER_KEYS: &[&str] = &[
    "spec.destination", "spec.project", "spec.source", "spec.sources", "spec.sourceHydrator", "spec.syncPolicy",
    "status.sourceHydrator", "status.sync.revision",
];

/// One app as a filtering Argo CD returns it: only the accepted names that `fields` asks for, each copied whole.
fn filtered(app: &Value, fields: &str, newer: bool) -> Value {
    let asked: Vec<&str> = fields.split(',').collect();
    let keys = ARGO_V2_13_KEYS.iter().chain(if newer { ARGO_NEWER_KEYS } else { &[] });
    let mut out = json!({});
    for key in keys.filter(|k| asked.contains(&format!("items.{k}").as_str())) {
        let Some(value) = app.pointer(&format!("/{}", key.replace('.', "/"))) else { continue };
        let mut at = &mut out;
        let parts: Vec<&str> = key.split('.').collect();
        for part in &parts[..parts.len() - 1] {
            at = at.as_object_mut().unwrap().entry(*part).or_insert_with(|| json!({}));
        }
        at[parts[parts.len() - 1]] = value.clone();
    }
    out
}

fn fixture_app(name: &str, health: &str, sync: &str, resources: Value) -> Value {
    json!({
        "metadata": { "name": name },
        "spec": { "project": "fpms", "destination": { "namespace": "fpms-nt" }, "source": { "repoURL": "https://git.example.invalid/fpms.git", "path": format!("apps/{name}"), "targetRevision": "main" }, "syncPolicy": { "automated": { "prune": false } } },
        "status": {
            "health": { "status": health },
            "sync": { "status": sync, "revision": "0e24814aaaabbbb" },
            "resources": resources,
            "history": [
                { "id": 4, "revision": "9b1d0c2", "deployedAt": "2026-11-20T10:00:00Z", "source": { "repoURL": "r", "path": "p" } },
                { "id": 5, "revision": "0e24814", "deployedAt": "2026-11-23T10:00:00Z", "source": { "repoURL": "r", "path": "p" } }
            ]
        }
    })
}

fn apps() -> Vec<Value> {
    vec![
        fixture_app("admin-app", "Healthy", "Synced", json!([{ "kind": "Deployment", "name": "admin", "namespace": "fpms-nt", "status": "Synced", "health": { "status": "Healthy" } }])),
        fixture_app("fpms-nt", "Degraded", "Synced", json!([
            { "kind": "Deployment", "name": "auth", "namespace": "fpms-nt", "status": "Synced", "health": { "status": "Healthy" } },
            { "group": "argoproj.io", "kind": "Rollout", "name": "ccms-rollout", "namespace": "fpms-nt", "status": "Synced", "health": { "status": "Degraded", "message": "CrashLoopBackOff" } }
        ])),
        fixture_app("payment", "Healthy", "OutOfSync", json!([
            { "kind": "ConfigMap", "name": "payment-config", "namespace": "fpms-nt", "status": "OutOfSync", "health": null },
            { "kind": "Secret", "name": "payment-secret", "namespace": "fpms-nt", "status": "OutOfSync" },
            { "kind": "Service", "name": "payment", "namespace": "fpms-nt", "status": "Synced", "health": { "status": "Healthy" } }
        ])),
    ]
}

fn handle(server: &Server, req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    if path == "/api/v1/session" && req.method == "POST" {
        let body = req.json();
        if body["username"] == "admin" && body["password"] == PASSWORD {
            let n = server.logins.fetch_add(1, Ordering::SeqCst) + 1;
            let token = format!("session-token-{n}");
            *server.valid_token.lock().unwrap() = Some(token.clone());
            return Resp::json(200, json!({ "token": token }));
        }
        return Resp::json(401, json!({ "error": "Invalid username or password", "message": "Invalid username or password" }));
    }
    let valid = server.valid_token.lock().unwrap().clone();
    let auth = req.header("authorization").unwrap_or("");
    if valid.is_none() || auth != format!("Bearer {}", valid.unwrap()) {
        return Resp::json(401, json!({ "error": "invalid session: token has expired", "message": "invalid session" }));
    }
    let find = |name: &str| apps().into_iter().find(|a| a["metadata"]["name"] == name);
    let parts: Vec<&str> = path.trim_start_matches("/api/v1/applications").trim_start_matches('/').split('/').filter(|s| !s.is_empty()).collect();
    match (req.method.as_str(), parts.as_slice()) {
        ("GET", []) => {
            let url = url::Url::parse(&format!("http://x{}", req.path)).unwrap();
            let fields = url.query_pairs().find(|(k, _)| k == "fields").map(|(_, v)| v.into_owned());
            let newer = server.newer.load(Ordering::SeqCst);
            let items: Vec<Value> = apps().iter().map(|a| fields.as_deref().map_or_else(|| a.clone(), |f| filtered(a, f, newer))).collect();
            Resp::json(200, json!({ "items": items }))
        }
        ("GET", [name]) => find(name).map(|a| Resp::json(200, a)).unwrap_or_else(|| Resp::json(404, json!({ "message": "applications.argoproj.io \"x\" not found" }))),
        ("GET", [_, "resource-tree"]) => Resp::json(200, json!({ "nodes": [
            { "uid": "p1", "kind": "Pod", "version": "v1", "images": ["registry.example.invalid/ccms:abc"], "name": "ccms-rollout-7bc87f7656-abcde", "namespace": "fpms-nt", "health": { "status": "Degraded", "message": "Back-off pulling image" },
              "parentRefs": [{ "uid": "rs1", "kind": "ReplicaSet", "name": "ccms-rollout-7bc87f7656" }], "createdAt": "2026-11-23T10:00:00Z",
              "info": [{ "name": "Status Reason", "value": "ImagePullBackOff" }, { "name": "Containers", "value": "0/1" }, { "name": "Node", "value": "node-a" }] },
            { "kind": "Pod", "name": "auth-5d9f-xyz12", "namespace": "fpms-nt", "health": { "status": "Healthy" } },
            { "uid": "rs1", "kind": "ReplicaSet", "group": "apps", "name": "ccms-rollout-7bc87f7656", "namespace": "fpms-nt",
              "parentRefs": [{ "uid": "ro1", "kind": "Rollout" }, { "kind": "Broken" }], "info": [{ "name": "Revision", "value": "Rev:12" }] }
        ] })),
        ("GET", [_, "resource", "links"]) => Resp::json(200, json!({ "items": [
            { "title": "Runbook", "url": "https://wiki.example.invalid/ccms", "description": "how to fix it", "iconClass": "fa-book" },
            { "title": "Script", "url": "javascript:alert(1)" },
            { "title": "Relative", "url": "/applications/x" }
        ] })),
        ("GET", [_, "resource"]) if req.path.contains("kind=Secret") => Resp::json(200, json!({ "manifest": json!({
            "kind": "Secret", "metadata": { "name": "payment-secret", "managedFields": [{ "manager": "x" }],
                "annotations": { "kubectl.kubernetes.io/last-applied-configuration": "{\"data\":{\"PASSWORD\":\"cGxhaW4=\"}}", "team": "pay" } },
            "data": { "PASSWORD": "cGxhaW4=" }, "stringData": { "TOKEN": "plain-token" }
        }).to_string() })),
        ("GET", [_, "resource"]) => {
            assert!(req.path.contains("kind=Pod") && req.path.contains("resourceName=ccms-rollout-7bc87f7656-abcde"), "{}", req.path);
            Resp::json(200, json!({ "manifest": json!({
                "spec": { "nodeName": "node-a" },
                "status": { "phase": "Running", "startTime": "2026-11-23T10:00:00Z",
                    "initContainerStatuses": [{ "name": "init", "image": "busybox", "ready": true, "restartCount": 0, "state": { "terminated": { "reason": "Completed", "exitCode": 0, "finishedAt": "2026-11-23T10:00:02Z" } } }],
                    "containerStatuses": [
                        { "name": "app", "image": "registry.example.invalid/ccms:abc", "ready": false, "started": false, "restartCount": 4, "state": { "waiting": { "reason": "CrashLoopBackOff", "message": "back-off 5m0s" } },
                          "lastState": { "terminated": { "exitCode": 1, "reason": "Error", "finishedAt": "2026-11-23T10:04:00Z" } } },
                        { "name": "sidecar", "image": "proxy:1", "ready": true, "started": true, "restartCount": 0, "state": { "running": { "startedAt": "2026-11-23T10:00:05Z" } } }
                    ] }
            }).to_string() }))
        }
        // Like the CP UAT Argo CD: a pod's events without its uid are refused (HTTP 400, 2026-11-29).
        ("GET", [_, "events"]) if !req.path.contains("resourceUID=") => Resp::json(400, json!({ "error": "resourceUID is required", "message": "resourceUID is required" })),
        ("GET", [_, "events"]) => Resp::json(200, json!({ "items": [
            { "type": "Normal", "reason": "Pulled", "message": "Successfully pulled image", "count": 1, "firstTimestamp": "2026-11-23T10:00:01Z", "lastTimestamp": "2026-11-23T10:00:01Z" },
            { "type": "Warning", "reason": "BackOff", "message": "Back-off restarting failed container", "count": 3, "firstTimestamp": "2026-11-23T10:01:00Z", "lastTimestamp": "2026-11-23T10:05:00Z" },
            { "type": "Normal", "reason": "Scheduled", "message": "assigned", "eventTime": "2026-11-23T09:59:59Z" }
        ] })),
        ("GET", [_, "managed-resources"]) => Resp::json(200, json!({ "items": [
            { "kind": "ConfigMap", "name": "payment-config", "namespace": "fpms-nt", "group": "",
              "targetState": json!({ "data": { "TIMEOUT": "5000" } }).to_string(),
              "normalizedLiveState": json!({ "data": { "TIMEOUT": "3000" }, "metadata": { "resourceVersion": "991", "managedFields": [] } }).to_string() },
            { "kind": "Secret", "name": "payment-secret", "namespace": "fpms-nt", "group": "",
              "targetState": json!({ "data": { "PASSWORD": "dGFyZ2V0LXNlY3JldA==" } }).to_string(),
              "liveState": json!({ "data": { "PASSWORD": "bGl2ZS1zZWNyZXQ=" } }).to_string() },
            { "kind": "Service", "name": "payment", "namespace": "fpms-nt", "group": "", "targetState": "{}", "liveState": "{}" }
        ] })),
        // What Kubernetes answers instead of logs, as Argo CD passes it on: one line, an error (CP UAT 2026-11-29).
        ("GET", [_, "logs"]) if req.path.contains("container=nope") => Resp::text(200, &json!({ "result": { "content": "container nope is not valid for pod ccms-rollout-7bc87f7656-abcde", "timeStamp": "" } }).to_string()),
        ("GET", [_, "logs"]) if req.path.contains("container=app") => Resp::text(200, &json!({ "result": { "content": "container \"app\" in pod \"ccms-rollout-7bc87f7656-abcde\" is waiting to start: trying and failing to pull image", "timeStamp": "" } }).to_string()),
        ("GET", [_, "logs"]) => Resp::text(200, &[
            json!({ "result": { "content": "starting ccms", "timeStamp": "2026-11-23T10:00:00Z", "podName": "p" } }).to_string(),
            json!({ "result": { "content": "panic: config missing", "timeStamp": "2026-11-23T10:00:01Z", "podName": "p" } }).to_string(),
            json!({ "result": { "content": "", "last": true } }).to_string(),
        ].join("\n")),
        ("POST", [name, "sync"]) | ("POST", [name, "rollback"]) => find(name).map(|a| Resp::json(200, a)).unwrap_or_else(|| Resp::json(404, json!({}))),
        ("DELETE", [_]) => Resp::json(200, json!({})),
        ("DELETE", [_, "resource"]) => Resp::json(200, json!({})),
        // One Argo CD has the v2 action call, an older one only the first.
        ("POST", ["payment", "resource", "actions", "v2"]) => Resp::json(404, json!({ "message": "Not Found" })),
        ("POST", [_, "resource", "actions", "v2"]) => Resp::json(200, json!({})),
        ("POST", [_, "resource", "actions"]) => Resp::json(200, json!({})),
        _ => Resp::json(404, json!({ "message": "no route" })),
    }
}

async fn fake() -> (Mock, Arc<Server>) {
    let server = Arc::new(Server { valid_token: Mutex::new(None), logins: AtomicUsize::new(0), newer: AtomicBool::new(false) });
    let state = Arc::clone(&server);
    (serve(move |req| handle(&state, req)).await, server)
}

fn target(mock: &Mock, password: &str) -> Target {
    Target::new(&mock.url, "admin".into(), Zeroizing::new(password.into())).unwrap()
}

#[tokio::test]
async fn logs_in_once_and_again_only_when_the_session_expires() {
    let (mock, server) = fake().await;
    let t = target(&mock, PASSWORD);
    list_apps(&t).await.unwrap();
    list_apps(&t).await.unwrap();
    assert_eq!(server.logins.load(Ordering::SeqCst), 1, "the session is reused");
    // The server forgets the session (expiry): one 401, one new login, the call succeeds.
    *server.valid_token.lock().unwrap() = Some("rotated-away".into());
    assert_eq!(list_apps(&t).await.unwrap().len(), 3);
    assert_eq!(server.logins.load(Ordering::SeqCst), 2);
    let login = mock.requests().into_iter().find(|r| r.path == "/api/v1/session").unwrap();
    assert_eq!(login.json()["username"], "admin");
}

#[tokio::test]
async fn the_list_asks_only_for_the_fields_a_row_reads() {
    let (mock, _server) = fake().await;
    let rows = list_apps(&target(&mock, PASSWORD)).await.unwrap();
    assert_eq!(rows.len(), 3, "the answer is read the same way");
    let asked = mock.requests().into_iter().find(|r| r.path.starts_with("/api/v1/applications?")).expect("the list was asked for");
    let url = url::Url::parse(&format!("http://x{}", asked.path)).unwrap();
    let fields = url.query_pairs().find(|(k, _)| k == "fields").map(|(_, v)| v.into_owned()).expect("fields sent");
    assert_eq!(fields, super::LIST_FIELDS);
    for needed in ["items.metadata.name", "items.spec", "items.status.health", "items.status.sync.status", "items.status.operationState.phase", "items.status.resources"] {
        assert!(fields.split(',').any(|f| f == needed), "{needed}");
    }
    // Argo CD drops a name it does not know without saying so: every name asked for must be one it keeps.
    for f in fields.split(',') {
        let key = f.strip_prefix("items.").unwrap_or(f);
        assert!(ARGO_V2_13_KEYS.contains(&key) || ARGO_NEWER_KEYS.contains(&key), "Argo CD would drop {f}");
    }
    // The list stays far smaller than every app in full (history and the rest are left out).
    let full = serde_json::to_vec(&apps()).unwrap().len();
    let asked_for = serde_json::to_vec(&apps().iter().map(|a| filtered(a, &fields, true)).collect::<Vec<_>>()).unwrap().len();
    println!("list bytes: {asked_for} filtered vs {full} in full");
    assert!(asked_for * 10 < full * 8, "{asked_for} vs {full}");
}

#[tokio::test]
async fn the_list_reads_sync_project_namespace_and_auto_sync_from_a_filtering_argo_cd() {
    for newer in [false, true] {
        let (mock, server) = fake().await;
        server.newer.store(newer, Ordering::SeqCst);
        let rows = list_apps(&target(&mock, PASSWORD)).await.unwrap();
        let sync: Vec<(&str, &str)> = rows.iter().map(|r| (r.name.as_str(), r.sync.as_str())).collect();
        assert_eq!(sync, vec![("fpms-nt", "Synced"), ("payment", "OutOfSync"), ("admin-app", "Synced")], "newer={newer}");
        for r in &rows {
            assert_eq!((r.project.as_str(), r.namespace.as_str(), r.auto_sync), ("fpms", "fpms-nt", true), "{} newer={newer}", r.name);
        }
        let payment = rows.iter().find(|r| r.name == "payment").unwrap();
        assert_eq!(payment.verdict.level, "busy", "an OutOfSync app is not fine (newer={newer})");
        assert!(payment.verdict.zh.starts_with("和 Git 不一致"), "{}", payment.verdict.zh);
    }
}

#[tokio::test]
async fn wrong_password_is_rejected_credentials_without_the_password() {
    let (mock, _) = fake().await;
    let error = list_apps(&target(&mock, "wrong-pass-999")).await.unwrap_err();
    assert_eq!(error.code, "CREDENTIALS_REJECTED");
    assert!(!format!("{error:?}").contains("wrong-pass-999"));
    assert_eq!(check(&target(&mock, "wrong-pass-999")).await.unwrap_err().code, "CREDENTIALS_REJECTED");
    check(&target(&mock, PASSWORD)).await.unwrap();
}

#[tokio::test]
async fn apps_come_problem_first_with_a_verdict() {
    let (mock, _) = fake().await;
    let rows = list_apps(&target(&mock, PASSWORD)).await.unwrap();
    assert_eq!(rows.iter().map(|r| (r.name.as_str(), r.verdict.level)).collect::<Vec<_>>(), vec![("fpms-nt", "problem"), ("payment", "busy"), ("admin-app", "ok")]);
    assert!(rows[0].verdict.zh.starts_with("1 个部署异常。异常：Rollout ccms-rollout（CrashLoopBackOff）"), "{}", rows[0].verdict.zh);
    assert!(rows[0].verdict.en.ends_with("1 resource fine."), "{}", rows[0].verdict.en);
    assert!(rows[1].verdict.zh.contains("2 个资源待同步"));
    // An older Argo CD has no `status.sync.revision` key in a list: the revision comes from each app's detail.
    assert_eq!(rows[0].revision.as_deref(), Some("0e24814"));
    assert!(rows[0].auto_sync);
    let (mock, server) = fake().await;
    server.newer.store(true, Ordering::SeqCst);
    let newer = list_apps(&target(&mock, PASSWORD)).await.unwrap();
    assert_eq!(newer.iter().map(|r| (r.name.as_str(), r.verdict.level)).collect::<Vec<_>>(), rows.iter().map(|r| (r.name.as_str(), r.verdict.level)).collect::<Vec<_>>());
    assert_eq!(newer[0].revision.as_deref(), Some("0e24814"));
    assert!(newer[0].auto_sync);
}

fn detail_reads(mock: &Mock) -> usize {
    mock.requests().iter().filter(|r| r.method == "GET" && { let p = r.path.split('?').next().unwrap(); p.starts_with("/api/v1/applications/") && p.matches('/').count() == 4 }).count()
}

#[tokio::test]
async fn an_older_argo_cd_list_gets_each_revision_from_cached_detail_reads() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    let rows = list_apps(&t).await.unwrap();
    assert!(rows.iter().all(|r| r.revision.as_deref() == Some("0e24814")), "{rows:?}");
    assert_eq!(detail_reads(&mock), 3, "one detail read per app without a revision");
    list_apps(&t).await.unwrap();
    assert_eq!(detail_reads(&mock), 3, "a second list within the cache time reads no detail again");
    // An app whose detail has no revision either is kept as none and not read again; a multi-source app's comes from
    // `revisions`.
    let never = json!({ "metadata": { "name": "never" }, "spec": { "project": "p" }, "status": { "sync": { "status": "Unknown" } } });
    let multi = json!({ "metadata": { "name": "multi" }, "spec": { "project": "p" }, "status": { "sync": { "status": "Synced", "revisions": ["fedcba9876", "x"] } } });
    let list = [never, multi];
    let mock2 = serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        if path == "/api/v1/session" {
            return Resp::json(200, json!({ "token": "t" }));
        }
        if path == "/api/v1/applications" {
            return Resp::json(200, json!({ "items": list.iter().map(|a| json!({ "metadata": a["metadata"], "spec": a["spec"] })).collect::<Vec<_>>() }));
        }
        list.iter().find(|a| format!("/api/v1/applications/{}", a["metadata"]["name"].as_str().unwrap()) == path).map(|a| Resp::json(200, a.clone())).unwrap_or_else(|| Resp::json(404, json!({})))
    })
    .await;
    let t2 = target(&mock2, PASSWORD);
    let rows = list_apps(&t2).await.unwrap();
    let rev = |n: &str| rows.iter().find(|r| r.name == n).unwrap().revision.clone();
    assert_eq!((rev("never"), rev("multi").as_deref().map(str::to_owned)), (None, Some("fedcba9".to_owned())));
    list_apps(&t2).await.unwrap();
    assert_eq!(detail_reads(&mock2), 2, "neither is read again within the cache time");
    // A newer Argo CD lists the revision itself: no detail is read.
    let (mock, server) = fake().await;
    server.newer.store(true, Ordering::SeqCst);
    list_apps(&target(&mock, PASSWORD)).await.unwrap();
    assert_eq!(detail_reads(&mock), 0);
}

#[tokio::test]
async fn app_detail_has_problem_resources_first_pods_and_history_newest_first() {
    let (mock, _) = fake().await;
    let detail = app(&target(&mock, PASSWORD), "fpms-nt").await.unwrap();
    assert_eq!(detail.resources[0].name, "ccms-rollout");
    assert_eq!(detail.pods[0].name, "ccms-rollout-7bc87f7656-abcde", "unhealthy pods first");
    assert_eq!(detail.history.iter().map(|h| h.id).collect::<Vec<_>>(), vec![5, 4]);
    // The tree keeps every node with its owners, the pod's reason and the ReplicaSet's rollout number.
    assert_eq!(detail.tree.len(), 3);
    let pod = &detail.tree[0];
    assert_eq!((pod.parents.clone(), pod.reason.as_deref(), pod.message.as_str()), (vec!["rs1".to_owned()], Some("ImagePullBackOff"), "Back-off pulling image"));
    assert_eq!(pod.created_at.as_deref(), Some("2026-11-23T10:00:00Z"));
    assert_eq!((pod.version.as_str(), pod.images.clone(), pod.node_name.as_deref(), pod.containers.as_deref()), ("v1", vec!["registry.example.invalid/ccms:abc".to_owned()], Some("node-a"), Some("0/1")));
    let rs = &detail.tree[2];
    assert_eq!((rs.revision.as_deref(), rs.parents.clone(), rs.group.as_str()), (Some("12"), vec!["ro1".to_owned()], "apps"), "a parent without a uid is dropped");
    assert!(detail.tree[1].parents.is_empty() && detail.tree[1].revision.is_none());
    assert_eq!(history(&target(&mock, PASSWORD), "fpms-nt").await.unwrap()[0].revision, "0e24814");
    assert_eq!(app(&target(&mock, PASSWORD), "nope").await.unwrap_err().code, "NOT_FOUND");
}

#[tokio::test]
async fn a_pod_reads_its_containers_and_events_come_newest_first() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    let p = pod(&t, "fpms-nt", "ccms-rollout-7bc87f7656-abcde", "fpms-nt").await.unwrap();
    assert_eq!((p.phase.as_str(), p.node_name.as_deref()), ("Running", Some("node-a")));
    // Argo CD's pod STATE (getPodStateReason): the waiting container's reason and message.
    assert_eq!((p.state.as_str(), p.state_message.as_deref()), ("CrashLoopBackOff", Some("back-off 5m0s")));
    // Every container, init ones first (as Argo CD's CONTAINER STATE lists them); each says how it stands.
    assert_eq!(p.containers.iter().map(|c| (c.name.as_str(), c.state.as_str(), c.ready, c.started, c.restarts, c.reason.as_deref(), c.exit_code)).collect::<Vec<_>>(),
        vec![("init", "terminated", true, false, 0, Some("Completed"), Some(0)), ("app", "waiting", false, false, 4, Some("CrashLoopBackOff"), None), ("sidecar", "running", true, true, 0, None, None)]);
    assert_eq!(p.containers[2].since.as_deref(), Some("2026-11-23T10:00:05Z"));
    assert_eq!(p.containers[1].last, Some(LastEnd { finished_at: Some("2026-11-23T10:04:00Z".into()), exit_code: Some(1), reason: Some("Error".into()), message: None }));
    let e = events(&t, "fpms-nt", "ccms-rollout-7bc87f7656-abcde", "fpms-nt", None, Some("1234-abcd")).await.unwrap();
    assert_eq!(e.iter().map(|e| (e.reason.as_str(), e.count)).collect::<Vec<_>>(), vec![("BackOff", 3), ("Pulled", 1), ("Scheduled", 1)]);
    assert_eq!(e[0].kind, "Warning");
    assert_eq!(events(&t, "fpms-nt", "x", "fpms-nt", None, Some("not a uid!")).await.unwrap_err().code, "INVALID_ARGS");
    // Without a uid: the one the resource tree gives that pod (Penguin already reads it), so Argo CD answers.
    let before = mock.requests().len();
    let e = events(&t, "fpms-nt", "ccms-rollout-7bc87f7656-abcde", "fpms-nt", None, None).await.unwrap();
    assert_eq!(e.len(), 3);
    let asked = mock.requests()[before..].iter().find(|r| r.path.contains("/events")).unwrap().path.clone();
    assert!(asked.contains("resourceUID=p1"), "{asked}");
    assert_eq!(pod(&t, "fpms-nt", "Bad_Name", "fpms-nt").await.unwrap_err().code, "INVALID_ARGS");
}

#[tokio::test]
async fn a_live_manifest_drops_managed_fields_and_masks_a_secret_everywhere() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    let m = manifest(&t, "payment", "Secret", "", "v1", "payment-secret", "fpms-nt").await.unwrap();
    let text = m.to_string();
    assert!(!text.contains("cGxhaW4=") && !text.contains("plain-token") && !text.contains("managedFields") && !text.contains("last-applied"), "{text}");
    assert_eq!((m["data"]["PASSWORD"].as_str(), m["metadata"]["annotations"]["team"].as_str()), (Some("********"), Some("pay")));
    let pod = manifest(&t, "fpms-nt", "Pod", "", "v1", "ccms-rollout-7bc87f7656-abcde", "fpms-nt").await.unwrap();
    assert_eq!(pod["spec"]["nodeName"], "node-a");
    assert_eq!(manifest(&t, "fpms-nt", "Pod;rm", "", "v1", "x", "fpms-nt").await.unwrap_err().code, "INVALID_ARGS");
}

#[tokio::test]
async fn one_resource_syncs_restarts_and_a_pod_restarts_by_deletion() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    sync_resource(&t, "fpms-nt", "argoproj.io", "Rollout", "ccms-rollout", "fpms-nt").await.unwrap();
    let sent = mock.requests().into_iter().rev().find(|r| r.path.ends_with("/sync")).unwrap();
    assert_eq!(sent.json()["resources"], json!([{ "group": "argoproj.io", "kind": "Rollout", "name": "ccms-rollout", "namespace": "fpms-nt" }]));
    assert_eq!(sent.json()["prune"], json!(false));

    restart(&t, "fpms-nt", "argoproj.io", "Rollout", "v1alpha1", "ccms-rollout", "fpms-nt").await.unwrap();
    let v2 = mock.requests().into_iter().rev().find(|r| r.path.contains("/actions/v2")).unwrap();
    assert_eq!((v2.json()["action"].as_str(), v2.json()["kind"].as_str()), (Some("restart"), Some("Rollout")));
    // An Argo CD without the v2 call takes the older one: the action's name as a JSON string body.
    restart(&t, "payment", "apps", "Deployment", "v1", "payment", "fpms-nt").await.unwrap();
    let v1 = mock.requests().into_iter().rev().find(|r| r.path.contains("/resource/actions?")).unwrap();
    assert!(v1.path.contains("kind=Deployment") && v1.path.contains("resourceName=payment"), "{}", v1.path);
    assert_eq!(v1.json(), json!("restart"));
    assert_eq!(restart(&t, "fpms-nt", "", "Pod", "v1", "x", "fpms-nt").await.unwrap_err().code, "INVALID_ARGS");

    restart_pod(&t, "fpms-nt", "ccms-rollout-7bc87f7656-abcde", "fpms-nt").await.unwrap();
    let del = mock.requests().into_iter().rev().find(|r| r.method == "DELETE").unwrap();
    assert!(del.path.contains("kind=Pod") && del.path.contains("resourceName=ccms-rollout-7bc87f7656-abcde") && del.path.contains("orphan=false"), "{}", del.path);
}

#[tokio::test]
async fn diff_lists_out_of_sync_resources_with_secrets_masked() {
    let (mock, _) = fake().await;
    let diffs = diff_with_resources(&target(&mock, PASSWORD), "payment").await.unwrap().0;
    assert_eq!(diffs.iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["payment-config", "payment-secret"]);
    let config = &diffs[0];
    assert!(config.live.as_ref().unwrap().contains("3000") && config.target.as_ref().unwrap().contains("5000"));
    assert!(!config.live.as_ref().unwrap().contains("resourceVersion"), "only the fields Git manages");
    let wire = serde_json::to_string(&diffs).unwrap();
    assert!(!wire.contains("dGFyZ2V0LXNlY3JldA==") && !wire.contains("bGl2ZS1zZWNyZXQ="), "{wire}");
}

/// CP UAT 2026-11-29: config-admin-ss was OutOfSync twice while the diff's live and target were the same 2,016 chars.
/// Then it is said, with what Argo CD compares by, and the whole states to look at.
#[test]
fn a_diff_that_cannot_explain_out_of_sync_says_so_with_the_compare_settings() {
    let app = json!({
        "metadata": { "annotations": { "argocd.argoproj.io/compare-options": "ServerSideDiff=true,IncludeMutationWebhook=true" } },
        "spec": { "ignoreDifferences": [{ "kind": "Secret", "jsonPointers": ["/data"] }, { "group": "apps", "kind": "Deployment", "jsonPointers": ["/spec/replicas"] }], "syncPolicy": { "syncOptions": ["RespectIgnoreDifferences=true"] } },
        "status": { "resources": [{ "kind": "Secret", "name": "config-admin-ss", "namespace": "fpms-nt-admin", "status": "OutOfSync", "health": { "message": "secret synced by vault" } }] },
    });
    let same = json!({ "data": { "A": "cGxhaW4=" } }).to_string();
    let item = json!({ "kind": "Secret", "name": "config-admin-ss", "namespace": "fpms-nt-admin", "group": "", "modified": true,
        "targetState": same, "normalizedLiveState": same, "liveState": json!({ "data": { "A": "cGxhaW4=" }, "metadata": { "managedFields": [{ "m": 1 }], "labels": { "x": "y" } } }).to_string() });
    let d = diff_of(&app, &item);
    assert_eq!(d.live, d.target, "the projected states are the same");
    let note = d.unexplained.as_ref().expect("said");
    assert_eq!((note.zh.as_str(), note.en.as_str()), ("当前返回的内容无法解释不同步", "What Argo CD returned does not explain why this is out of sync"));
    let c = d.compare.as_ref().unwrap();
    assert_eq!(c["compareOptions"], json!("ServerSideDiff=true,IncludeMutationWebhook=true"));
    assert_eq!(c["serverSideDiff"], json!(true));
    assert_eq!(c["ignoreDifferences"], json!([{ "kind": "Secret", "jsonPointers": ["/data"] }]), "only the entries for this kind");
    assert_eq!((c["syncOptions"].clone(), c["message"].clone(), c["modified"].clone()), (json!(["RespectIgnoreDifferences=true"]), json!("secret synced by vault"), json!(true)));
    // The whole live state (managed fields left out, a Secret's values masked), for a raw look.
    let raw = d.raw_live.as_ref().unwrap();
    assert!(raw.contains("\"x\"") && !raw.contains("managedFields") && !raw.contains("cGxhaW4="), "{raw}");
}

#[tokio::test]
async fn logs_read_the_ndjson_lines() {
    let (mock, _) = fake().await;
    let lines = logs(&target(&mock, PASSWORD), "fpms-nt", "ccms-rollout-7bc87f7656-abcde", Some("fpms-nt"), None, 100).await.unwrap();
    assert_eq!(lines.iter().map(|l| l.content.as_str()).collect::<Vec<_>>(), vec!["starting ccms", "panic: config missing"]);
    let asked = mock.requests().into_iter().find(|r| r.path.contains("/logs")).unwrap();
    assert!(asked.path.contains("tailLines=100") && asked.path.contains("follow=false") && asked.path.contains("namespace=fpms-nt"));
    assert!(logs(&target(&mock, PASSWORD), "fpms-nt", "Bad Pod", None, None, 10).await.is_err());
}

/// A wrong container name, or a container that never started, is not a log line: each its own outcome, 0 lines.
#[tokio::test]
async fn an_error_in_place_of_logs_is_said_so_not_counted_as_a_line() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    let bad = logs(&t, "fpms-nt", "ccms-rollout-7bc87f7656-abcde", Some("fpms-nt"), Some("nope"), 100).await.unwrap_err();
    assert_eq!(bad.code, "CONTAINER_INVALID", "{bad:?}");
    assert!(bad.message_zh.starts_with("容器名无效") && bad.message_zh.contains("init、app、sidecar"), "{}", bad.message_zh);
    assert!(bad.message_en.contains("init, app, sidecar"), "{}", bad.message_en);
    let waiting = logs(&t, "fpms-nt", "ccms-rollout-7bc87f7656-abcde", Some("fpms-nt"), Some("app"), 100).await.unwrap_err();
    assert_eq!(waiting.code, "CONTAINER_NOT_STARTED", "{waiting:?}");
    assert!(waiting.message_zh.starts_with("容器尚未启动") && waiting.message_zh.contains("CrashLoopBackOff"), "{}", waiting.message_zh);
    assert!(waiting.message_en.contains("trying and failing to pull image"), "{}", waiting.message_en);
}

/// CP UAT 2026-11-29: tail 2,001 lines hit the 256 KiB answer cap and kept the OLDEST 1,697 (ending 16:09), while the
/// newest (16:35) were dropped, with no way on. Past the size the newest lines stay, and a cursor reads older ones.
#[test]
fn a_log_larger_than_the_cap_keeps_its_newest_lines_and_pages_back_to_older_ones() {
    let lines: Vec<LogLine> = (0..2001).map(|i| LogLine { content: format!("{i:05} {}", "x".repeat(200)), time: format!("2026-11-29T16:{:02}:{:02}Z", i / 60 % 60, i % 60) }).collect();
    let page = newest_within(lines.clone(), None, LOG_BYTES).unwrap();
    let bytes = serde_json::to_string(&page).unwrap().len();
    assert!(bytes <= LOG_BYTES + 1024, "{bytes}");
    assert_eq!(page.lines.last().unwrap().content, lines[2000].content, "the newest line stays");
    assert!(page.lines.len() < 2001 && page.older_omitted == 2001 - page.lines.len());
    let cursor = page.older_cursor.clone().expect("older lines left");
    // The next page: the lines just before, again newest first kept, none twice, none missed.
    let older = newest_within(lines.clone(), Some(&cursor), LOG_BYTES).unwrap();
    assert_eq!(older.lines.last().unwrap().content, lines[2000 - page.lines.len()].content);
    let mut all: Vec<String> = older.lines.iter().chain(page.lines.iter()).map(|l| l.content.clone()).collect();
    let mut cursor = older.older_cursor.clone();
    while let Some(c) = cursor {
        let p = newest_within(lines.clone(), Some(&c), LOG_BYTES).unwrap();
        all.splice(0..0, p.lines.iter().map(|l| l.content.clone()));
        cursor = p.older_cursor;
    }
    assert_eq!(all, lines.iter().map(|l| l.content.clone()).collect::<Vec<_>>(), "every line once, in order");
    // A small log: whole, no cursor.
    let small = newest_within(lines[..10].to_vec(), None, LOG_BYTES).unwrap();
    assert_eq!((small.lines.len(), small.older_cursor.is_none()), (10, true));
    assert_eq!(newest_within(lines, Some("not a cursor"), LOG_BYTES).unwrap_err().code, "INVALID_ARGS");
    // Many lines in one second, paged in small pieces: still every line once.
    let burst: Vec<LogLine> = (0..50).map(|i| LogLine { content: format!("{i:03}"), time: "2026-11-29T16:35:00Z".into() }).collect();
    let (mut got, mut cursor): (Vec<String>, Option<String>) = (vec![], None);
    loop {
        let p = newest_within(burst.clone(), cursor.as_deref(), 400).unwrap();
        got.splice(0..0, p.lines.iter().map(|l| l.content.clone()));
        match p.older_cursor { Some(c) => cursor = Some(c), None => break }
    }
    assert_eq!(got, burst.iter().map(|l| l.content.clone()).collect::<Vec<_>>());
}

#[tokio::test]
async fn sync_never_prunes_and_rollback_names_the_history_id() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    sync(&t, "payment", Some("0e24814")).await.unwrap();
    rollback(&t, "payment", 4).await.unwrap();
    let sent = mock.requests();
    let sync_body = sent.iter().find(|r| r.path.ends_with("/sync")).unwrap().json();
    assert_eq!((sync_body["prune"].clone(), sync_body["revision"].clone()), (json!(false), json!("0e24814")));
    let rollback_body = sent.iter().find(|r| r.path.ends_with("/rollback")).unwrap().json();
    assert_eq!((rollback_body["id"].clone(), rollback_body["prune"].clone()), (json!(4), json!(false)));
    assert!(!sent.iter().any(|r| r.method == "DELETE"), "Penguin never deletes an Argo CD app");
    assert!(sync(&t, "payment", Some("main; rm")).await.is_err());
    assert!(rollback(&t, "payment", -1).await.is_err());
}

#[test]
fn names_are_kubernetes_names() {
    for ok in ["fpms-nt", "a", "auth.v2"] {
        assert!(check_name("app", ok).is_ok(), "{ok}");
    }
    for bad in ["", "Fpms", "-x", "x-", "a/b", "a b", "../x"] {
        assert!(check_name("app", bad).is_err(), "{bad}");
    }
}

/// CP UAT 2026-11-29: three Deployments unhealthy and three other resources out of sync; the verdict named only one.
#[test]
fn verdict_counts_and_names_every_unhealthy_and_out_of_sync_resource() {
    let app = json!({ "status": { "health": { "status": "Degraded" }, "sync": { "status": "OutOfSync" } } });
    let r = |kind: &str, name: &str, health: &str, sync: &str, message: &str| Resource { group: String::new(), kind: kind.into(), namespace: "cms-fpms".into(), name: name.into(), health: health.into(), message: message.into(), sync: sync.into(), hook: false };
    let resources = vec![
        r("Deployment", "auth-apiserver", "Degraded", "Synced", "Deployment does not have minimum availability."),
        r("Deployment", "cms-api", "Degraded", "Synced", ""),
        r("Deployment", "cms-worker", "Degraded", "Synced", "Progress deadline exceeded"),
        r("ConfigMap", "cms-config", "", "OutOfSync", ""),
        r("Service", "cms-api", "Healthy", "OutOfSync", ""),
        r("Ingress", "cms-web", "Healthy", "OutOfSync", ""),
        r("Service", "auth-apiserver", "Healthy", "Synced", ""),
    ];
    let v = verdict(&app, &resources, true);
    assert_eq!(v.level, "problem");
    assert!(v.zh.starts_with("3 个部署异常，3 个资源未同步"), "{}", v.zh);
    assert!(v.en.starts_with("3 deployments unhealthy, 3 resources out of sync"), "{}", v.en);
    for name in ["Deployment auth-apiserver", "Deployment cms-api", "Deployment cms-worker", "ConfigMap cms-config", "Service cms-api", "Ingress cms-web"] {
        assert!(v.zh.contains(name) && v.en.contains(name), "{name}: {} / {}", v.zh, v.en);
    }
    assert!(v.en.contains("Progress deadline exceeded"), "{}", v.en);
}

/// CP UAT 2026-11-29: 173 apps with no sync status in the list, 138 shown 「已同步，健康」. Only an explicit Synced is 已同步.
#[test]
fn verdict_says_synced_only_when_argo_cd_says_synced() {
    let of = |health: &str, sync: &str| verdict(&json!({ "status": { "health": { "status": health }, "sync": { "status": sync } } }), &[], true);
    let v = of("Healthy", "");
    assert_eq!((v.level, v.zh.as_str(), v.en.as_str()), ("busy", "健康；未取得同步状态", "Healthy; sync status not fetched"));
    let v = of("Healthy", "Unknown");
    assert_eq!((v.level, v.zh.as_str()), ("busy", "健康；同步状态未知"));
    let v = of("Unknown", "Unknown");
    assert_eq!(v.zh, "健康状态未知；同步状态未知");
    assert!(!of("", "").zh.contains("已同步"));
    assert_eq!(of("Healthy", "Synced").zh, "正常：已同步，健康");
}

/// CP UAT 2026-11-29: fpms-nt-route-stable-v2 had 0 pods and 69 missing resources, yet the first step offered was the logs.
#[test]
fn missing_resources_come_before_pods_and_logs() {
    let r = |name: &str, health: &str| Resource { group: String::new(), kind: "Deployment".into(), namespace: "ns".into(), name: name.into(), health: health.into(), message: String::new(), sync: "OutOfSync".into(), hook: false };
    let missing: Vec<Resource> = (0..69).map(|i| r(&format!("d{i}"), "Missing")).collect();
    let step = next_step(&missing, 0, "problem").unwrap();
    assert_eq!((step.kind, step.zh.as_str(), step.en.as_str(), step.count), ("missing_resources", "查看 69 个缺失资源", "See the 69 missing resources", 69));
    // Missing wins even when some pods run.
    assert_eq!(next_step(&missing, 3, "problem").unwrap().kind, "missing_resources");
    let sick = vec![r("api", "Degraded")];
    assert_eq!(next_step(&sick, 2, "problem").unwrap().kind, "logs");
    assert!(next_step(&sick, 0, "problem").is_none(), "no pod: no logs to offer");
    assert!(next_step(&[], 2, "ok").is_none());
}

#[test]
fn verdict_reports_a_failed_sync_first() {
    let app = json!({ "status": { "health": { "status": "Healthy" }, "sync": { "status": "Synced" }, "operationState": { "phase": "Failed", "message": "one or more objects failed to apply" } } });
    let v = verdict(&app, &[], true);
    assert_eq!(v.level, "problem");
    assert!(v.zh.starts_with("上次同步失败"));
    assert_eq!(v.en, "The last sync failed: one or more objects failed to apply");
    // No message (the list does not ask for it): the sentence ends there, without a dangling colon.
    let bare = verdict(&json!({ "status": { "operationState": { "phase": "Failed" } } }), &[], true);
    assert_eq!((bare.level, bare.zh.as_str(), bare.en.as_str()), ("problem", "上次同步失败", "The last sync failed"));
    let fine = json!({ "status": { "health": { "status": "Healthy" }, "sync": { "status": "Synced" } } });
    assert_eq!(verdict(&fine, &[], true).level, "ok");
}

/// Resources that may be only part of the app's (the platform's): a count they cannot give is left out, never "1".
#[test]
fn a_verdict_from_part_of_the_resources_gives_no_count_it_cannot_know() {
    let of = |health: &str, sync: &str, resources: &[Resource], whole: bool| verdict(&json!({ "status": { "health": { "status": health }, "sync": { "status": sync } } }), resources, whole);
    let r = |health: &str, sync: &str| Resource { group: String::new(), kind: "Deployment".into(), namespace: "ns".into(), name: "api".into(), health: health.into(), message: String::new(), sync: sync.into(), hook: false };
    let v = of("Missing", "Synced", &[], false);
    assert_eq!((v.level, v.zh.as_str(), v.en.as_str()), ("problem", "有资源还没创建（Missing）", "Some resources do not exist yet (Missing)"));
    assert_eq!(of("Missing", "Synced", &[], true).zh, "有 1 个资源还没创建（Missing）");
    let v = of("Healthy", "OutOfSync", &[], false);
    assert_eq!((v.level, v.zh.as_str(), v.en.as_str()), ("busy", "和 Git 不一致：有资源待同步", "Out of sync with Git: some resources differ"));
    assert_eq!(of("Healthy", "OutOfSync", &[], true).zh, "和 Git 不一致：1 个资源待同步");
    // What the part does name is counted as of what is listed, never as the app's whole count.
    let v = of("Healthy", "Synced", &[r("Missing", "Synced")], false);
    assert_eq!((v.zh.as_str(), v.en.as_str()), ("平台列出的资源中有 1 个还没创建（Missing）", "1 of the resources the platform lists do not exist yet (Missing)"));
    let v = of("Healthy", "OutOfSync", &[r("Healthy", "OutOfSync"), r("Healthy", "OutOfSync")], false);
    assert_eq!((v.zh.as_str(), v.en.as_str()), ("和 Git 不一致：平台列出的资源中有 2 个待同步", "Out of sync with Git: 2 of the resources the platform lists differ"));
    // Unhealthy ones: counted of what is listed, and the fine ones not counted at all.
    let v = of("Degraded", "OutOfSync", &[r("Degraded", "OutOfSync"), r("Healthy", "Synced")], false);
    assert_eq!(v.zh, "平台列出的资源中：1 个部署异常，1 个资源未同步。异常：Deployment api（Degraded）。未同步：Deployment api。");
    assert_eq!(v.en, "Of the resources the platform lists: 1 deployment unhealthy, 1 resource out of sync. Unhealthy: Deployment api (Degraded). Out of sync: Deployment api.");
    assert!(of("Degraded", "OutOfSync", &[r("Degraded", "OutOfSync"), r("Healthy", "Synced")], true).zh.ends_with("1 个资源正常。"));
}

#[test]
fn a_pod_state_follows_argo_cds_rules() {
    let of = |status: Value, spec: Value, meta: Value| pod_detail(&json!({ "metadata": meta, "spec": spec, "status": status }), "p", "ns");
    // Phase, unless the pod gives a reason; a container still running turns "Completed" back to Running.
    assert_eq!(of(json!({ "phase": "Running" }), json!({}), json!({})).state, "Running");
    assert_eq!(of(json!({ "phase": "Failed", "reason": "Evicted", "message": "low on memory" }), json!({}), json!({})).state, "Evicted");
    let mixed = json!({ "phase": "Running", "containerStatuses": [
        { "name": "a", "ready": true, "state": { "running": {} } }, { "name": "b", "state": { "terminated": { "reason": "Completed", "exitCode": 0 } } }] });
    assert_eq!(of(mixed.clone(), json!({}), json!({})).state, "Running");
    // An init container still working: Init:<i>/<n>, or its waiting reason.
    let init = json!({ "phase": "Pending", "initContainerStatuses": [{ "name": "i", "state": { "waiting": { "reason": "PodInitializing" } } }] });
    assert_eq!(of(init, json!({ "initContainers": [{ "name": "i" }] }), json!({})).state, "Init:0/1");
    let init = json!({ "phase": "Pending", "initContainerStatuses": [{ "name": "i", "state": { "waiting": { "reason": "ImagePullBackOff", "message": "no pull" } } }] });
    let p = of(init, json!({ "initContainers": [{ "name": "i" }] }), json!({}));
    assert_eq!((p.state.as_str(), p.state_message.as_deref()), ("Init:ImagePullBackOff", Some("Init:no pull")));
    // Exited without a reason; being deleted.
    let exited = json!({ "phase": "Failed", "containerStatuses": [{ "name": "a", "state": { "terminated": { "exitCode": 137, "signal": 9 } } }] });
    assert_eq!(of(exited, json!({}), json!({})).state, "Signal:9");
    assert_eq!(of(json!({ "phase": "Running" }), json!({}), json!({ "deletionTimestamp": "2026-11-28T00:00:00Z" })).state, "Terminating");
    assert_eq!(pod_detail(&json!({ "metadata": {} }), "p", "ns").state, "Unknown");
    // Readiness gates: only when every container is ready; false ones and missing ones apart.
    let gated = json!({ "phase": "Running", "containerStatuses": [{ "name": "a", "ready": true, "state": { "running": {} } }],
        "conditions": [{ "type": "target-health.elbv2.k8s.aws/x", "status": "False" }, { "type": "Ready", "status": "False" }] });
    let gates = json!({ "readinessGates": [{ "conditionType": "target-health.elbv2.k8s.aws/x" }, { "conditionType": "example.com/missing" }] });
    let p = of(gated.clone(), gates.clone(), json!({}));
    assert_eq!((p.readiness_gates_false, p.readiness_gates_missing), (vec!["target-health.elbv2.k8s.aws/x".to_owned()], vec!["example.com/missing".to_owned()]));
    let mut not_ready = gated;
    not_ready["containerStatuses"][0]["ready"] = json!(false);
    assert!(of(not_ready, gates, json!({})).readiness_gates_false.is_empty());
}

#[tokio::test]
async fn a_resources_links_keep_only_web_addresses() {
    let (mock, _) = fake().await;
    let t = target(&mock, PASSWORD);
    let found = links(&t, "fpms-nt", "ReplicaSet", "apps", "v1", "ccms-rollout-7bc87f7656", "fpms-nt").await.unwrap();
    assert_eq!(found, vec![Link { title: "Runbook".into(), url: "https://wiki.example.invalid/ccms".into(), description: Some("how to fix it".into()) }]);
    let asked = mock.requests().into_iter().find(|r| r.path.contains("/resource/links")).unwrap();
    for part in ["name=ccms-rollout-7bc87f7656", "resourceName=ccms-rollout-7bc87f7656", "namespace=fpms-nt", "kind=ReplicaSet", "group=apps", "version=v1"] {
        assert!(asked.path.contains(part), "{} lacks {part}", asked.path);
    }
    // The group is sent even when empty (Argo CD wants it there).
    links(&t, "fpms-nt", "Pod", "", "v1", "x", "fpms-nt").await.unwrap();
    assert!(mock.requests().into_iter().rev().find(|r| r.path.contains("/resource/links")).unwrap().path.split(['?', '&']).any(|p| p == "group="));
    assert_eq!(links(&t, "fpms-nt", "Pod;rm", "", "v1", "x", "fpms-nt").await.unwrap_err().code, "INVALID_ARGS");
}

/// CP UAT 2026-11-29 (#29): `config-internal` is a Rollout, a Service and a ConfigMap at once; asked without a uid,
/// the name alone matched three nodes, no uid was sent and Argo CD answered 400. The kind picks one; without a kind a
/// workload is picked before the rest.
#[tokio::test]
async fn events_without_a_uid_find_it_by_kind_namespace_and_name() {
    let mock = serve(|req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        if path == "/api/v1/session" {
            return Resp::json(200, json!({ "token": "t" }));
        }
        match path {
            "/api/v1/applications/fpms-nt-internal/resource-tree" => Resp::json(200, json!({ "nodes": [
                { "uid": "svc-1", "kind": "Service", "name": "config-internal", "namespace": "fpms-nt-internal" },
                { "uid": "cm-1", "kind": "ConfigMap", "name": "config-internal", "namespace": "fpms-nt-internal" },
                { "uid": "ro-1", "group": "argoproj.io", "kind": "Rollout", "name": "config-internal", "namespace": "fpms-nt-internal" },
                { "uid": "ro-other", "group": "argoproj.io", "kind": "Rollout", "name": "config-internal", "namespace": "elsewhere" },
                { "uid": "svc-2", "kind": "Service", "name": "shared-name", "namespace": "fpms-nt-internal" },
                { "uid": "cm-2", "kind": "ConfigMap", "name": "shared-name", "namespace": "fpms-nt-internal" },
            ] })),
            "/api/v1/applications/fpms-nt-internal/events" if !req.path.contains("resourceUID=") => Resp::json(400, json!({ "message": "resourceUID is required" })),
            "/api/v1/applications/fpms-nt-internal/events" => Resp::json(200, json!({ "items": [
                { "type": "Warning", "reason": "ApisixRouteCreateError", "message": "forbidden", "count": 9, "lastTimestamp": "2026-11-29T02:00:00Z" } ] })),
            _ => Resp::json(404, json!({ "message": "no route" })),
        }
    })
    .await;
    let t = target(&mock, PASSWORD);
    let uid_sent = |mock: &Mock| mock.requests().into_iter().rev().find(|r| r.path.contains("/events")).unwrap().path;
    let e = events(&t, "fpms-nt-internal", "config-internal", "fpms-nt-internal", None, None).await.unwrap();
    assert_eq!(e[0].reason, "ApisixRouteCreateError");
    assert!(uid_sent(&mock).contains("resourceUID=ro-1"), "a workload first: {}", uid_sent(&mock));
    events(&t, "fpms-nt-internal", "config-internal", "fpms-nt-internal", Some("Service"), None).await.unwrap();
    assert!(uid_sent(&mock).contains("resourceUID=svc-1"), "{}", uid_sent(&mock));
    events(&t, "fpms-nt-internal", "config-internal", "fpms-nt-internal", Some("ConfigMap"), None).await.unwrap();
    assert!(uid_sent(&mock).contains("resourceUID=cm-1"), "{}", uid_sent(&mock));
    // Same-named and none a workload: never a silent pick; the kinds to choose from are said.
    let e = events(&t, "fpms-nt-internal", "shared-name", "fpms-nt-internal", None, None).await.unwrap_err();
    assert_eq!(e.code, "INVALID_ARGS");
    assert!(e.message_en.contains("ConfigMap") && e.message_en.contains("Service"), "{}", e.message_en);
}

/// CP UAT 2026-11-29 (#30): highfive's list verdict was cut to 「上次同步失败：」 — no Argo CD version returns the last
/// sync's message in a list. A failed app is read in full, so its verdict carries the reason; OutOfSync is never 已同步.
#[tokio::test]
async fn a_failed_sync_in_the_list_says_why_and_out_of_sync_is_never_synced() {
    let full = |name: &str, phase: &str, sync: &str| json!({ "metadata": { "name": name }, "spec": { "project": "p", "destination": { "namespace": format!("{name}-ns") } },
        "status": { "health": { "status": "Healthy" }, "sync": { "status": sync, "revision": "abcdef1234" },
            "operationState": { "phase": phase, "message": format!("{name}: one or more objects failed to apply, reason: admission webhook denied") } } });
    let all = vec![full("highfive", "Failed", "Synced"), full("fpms", "Succeeded", "OutOfSync"), full("ok-app", "Succeeded", "Synced")];
    let list = all.clone();
    let mock = serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        if path == "/api/v1/session" {
            return Resp::json(200, json!({ "token": "t" }));
        }
        if path == "/api/v1/applications" {
            let url = url::Url::parse(&format!("http://x{}", req.path)).unwrap();
            let fields = url.query_pairs().find(|(k, _)| k == "fields").map(|(_, v)| v.into_owned()).unwrap();
            return Resp::json(200, json!({ "items": list.iter().map(|a| filtered(a, &fields, false)).collect::<Vec<_>>() }));
        }
        match list.iter().find(|a| format!("/api/v1/applications/{}", a["metadata"]["name"].as_str().unwrap()) == path) {
            Some(a) => Resp::json(200, a.clone()),
            None => Resp::json(404, json!({ "message": "no route" })),
        }
    })
    .await;
    let rows = list_apps(&target(&mock, PASSWORD)).await.unwrap();
    let row = |n: &str| rows.iter().find(|r| r.name == n).unwrap().clone();
    let high = row("highfive");
    assert_eq!(high.verdict.level, "problem");
    assert!(high.verdict.zh.starts_with("上次同步失败：highfive: one or more objects failed to apply"), "{}", high.verdict.zh);
    assert_eq!(high.operation_message.as_deref(), Some("highfive: one or more objects failed to apply, reason: admission webhook denied"));
    let fpms = row("fpms");
    assert_eq!((fpms.sync.as_str(), fpms.namespace.as_str()), ("OutOfSync", "fpms-ns"));
    assert_ne!(fpms.verdict.level, "ok");
    assert!(!fpms.verdict.zh.contains("已同步"), "{}", fpms.verdict.zh);
    assert_eq!(row("ok-app").verdict.level, "ok");
    // The failed app is read in full once (for its reason, and that read has its revision); this older Argo CD lists no
    // revision, so each other app is read once for it.
    let mut reads: Vec<String> = mock.requests().into_iter().map(|r| r.path).filter(|p| p.starts_with("/api/v1/applications/")).collect();
    reads.sort();
    assert_eq!(reads, vec!["/api/v1/applications/fpms", "/api/v1/applications/highfive", "/api/v1/applications/ok-app"]);
    assert_eq!(high.revision.as_deref(), Some("abcdef1"));
}

/// CP UAT 2026-11-29 (#32): tail_lines=5000 past the cap must end exactly where tail_lines=50 does, and say the time
/// range it kept.
#[test]
fn a_cut_log_ends_with_the_same_newest_lines_as_a_short_tail_and_says_its_range() {
    let all: Vec<LogLine> = (0..5000).map(|i| LogLine { content: format!("{i:05} {}", "y".repeat(300)), time: format!("2026-11-29T{:02}:{:02}:{:02}Z", 10 + i / 3600, i / 60 % 60, i % 60) }).collect();
    let big = newest_within(all.clone(), None, LOG_BYTES).unwrap();
    let small = newest_within(all[all.len() - 50..].to_vec(), None, LOG_BYTES).unwrap();
    assert!(big.older_cursor.is_some(), "the big one was cut");
    assert_eq!(big.lines[big.lines.len() - 50..], small.lines[..]);
    assert_eq!((big.kept_from.as_deref(), big.kept_to.as_deref()), (Some(big.lines[0].time.as_str()), Some("2026-11-29T11:23:19Z")));
}

/// CP UAT 2026-11-29 (#43): lines came back with timestamp null and ANSI colour codes. The time falls back to
/// `timeStampStr`; colour codes are taken out.
#[tokio::test]
async fn log_lines_have_a_time_and_no_colour_codes() {
    let mock = serve(|req: &Req| {
        if req.path.starts_with("/api/v1/session") {
            return Resp::json(200, json!({ "token": "t" }));
        }
        Resp::text(200, &[
            json!({ "result": { "content": "\u{1b}[32mINFO\u{1b}[0m started \u{1b}[1;31mok\u{1b}[m", "timeStamp": null, "timeStampStr": "2026-11-29T02:00:00.123Z" } }).to_string(),
            json!({ "result": { "content": "plain", "timeStamp": "2026-11-29T02:00:01Z" } }).to_string(),
        ].join("\n"))
    })
    .await;
    let lines = logs(&target(&mock, PASSWORD), "fpms-nt", "p-1", None, None, 10).await.unwrap();
    assert_eq!(lines, vec![
        LogLine { content: "INFO started ok".into(), time: "2026-11-29T02:00:00.123Z".into() },
        LogLine { content: "plain".into(), time: "2026-11-29T02:00:01Z".into() },
    ]);
}

/// CP UAT 2026-11-29 (#1): fpms-nt-internal said 「正在发布，等资源就绪」 while its two new Rollouts kept failing with
/// ApisixRouteCreateError (the service account may not create the ApisixRoute). A rollout in progress reads the
/// progressing workloads' own events and says what blocks it, when it last happened and why.
#[tokio::test]
async fn a_rollout_in_progress_says_what_blocks_it_from_the_workloads_events() {
    let ago = |m: i64| (chrono::Utc::now() - chrono::Duration::minutes(m)).format("%Y-%m-%dT%H:%M:%SZ").to_string();
    let (fresh, stale) = (ago(3), ago(180));
    let fresh_myt = (chrono::Utc::now() - chrono::Duration::minutes(3)).with_timezone(&chrono::FixedOffset::east_opt(8 * 3600).unwrap()).format("%Y-%m-%d %H:%M MYT").to_string();
    let mock = serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        match path {
            "/api/v1/session" => Resp::json(200, json!({ "token": "t" })),
            "/api/v1/applications/fpms-nt-internal" => Resp::json(200, json!({ "metadata": { "name": "fpms-nt-internal" }, "spec": { "destination": { "namespace": "fpms-nt-internal" } },
                "status": { "health": { "status": "Progressing" }, "sync": { "status": "Synced" }, "resources": [
                    { "group": "argoproj.io", "kind": "Rollout", "name": "config-internal", "namespace": "fpms-nt-internal", "status": "Synced", "health": { "status": "Progressing", "message": "more replicas need to be updated" } },
                    { "group": "argoproj.io", "kind": "Rollout", "name": "player-internal", "namespace": "fpms-nt-internal", "status": "Synced", "health": { "status": "Progressing" } },
                    { "kind": "Service", "name": "config-internal", "namespace": "fpms-nt-internal", "status": "Synced", "health": { "status": "Healthy" } } ] } })),
            "/api/v1/applications/fpms-nt-internal/resource-tree" => Resp::json(200, json!({ "nodes": [
                { "uid": "05c1", "kind": "Service", "name": "config-internal", "namespace": "fpms-nt-internal" },
                { "uid": "0a01", "group": "argoproj.io", "kind": "Rollout", "name": "config-internal", "namespace": "fpms-nt-internal", "health": { "status": "Progressing" } },
                { "uid": "0a02", "group": "argoproj.io", "kind": "Rollout", "name": "player-internal", "namespace": "fpms-nt-internal", "health": { "status": "Progressing" } } ] })),
            "/api/v1/applications/fpms-nt-internal/events" if req.path.contains("resourceUID=0a01") => Resp::json(200, json!({ "items": [
                { "type": "Normal", "reason": "RolloutUpdated", "message": "Rollout updated to revision 7", "count": 1, "lastTimestamp": "2026-11-29T01:00:00Z" },
                { "type": "Warning", "reason": "ApisixRouteCreateError", "message": "apisixroutes.apisix.apache.org is forbidden: User \"system:serviceaccount:argo-rollouts:argo-rollouts\" cannot create resource \"apisixroutes\"", "count": 41, "lastTimestamp": fresh } ] })),
            // An old warning (gone since) is no blocker.
            "/api/v1/applications/fpms-nt-internal/events" if req.path.contains("resourceUID=0a02") => Resp::json(200, json!({ "items": [
                { "type": "Warning", "reason": "FailedScheduling", "message": "0/3 nodes are available", "count": 2, "lastTimestamp": stale } ] })),
            "/api/v1/applications/fpms-nt-internal/events" => Resp::json(200, json!({ "items": [] })),
            _ => Resp::json(404, json!({ "message": "no route" })),
        }
    })
    .await;
    let d = app(&target(&mock, PASSWORD), "fpms-nt-internal").await.unwrap();
    assert_eq!(d.row.verdict.level, "busy");
    let zh = &d.row.verdict.zh;
    assert!(zh.starts_with("正在发布，被卡住：Rollout config-internal"), "{zh}");
    for part in ["ApisixRouteCreateError", &format!("最近一次 {fresh_myt}"), "共 41 次", "cannot create resource"] {
        assert!(zh.contains(part), "{part}: {zh}");
    }
    assert!(d.row.verdict.en.contains("ApisixRouteCreateError") && d.row.verdict.en.contains(&fresh_myt), "{}", d.row.verdict.en);
    assert!(!zh.contains("FailedScheduling"), "{zh}");
    assert_eq!(d.blocking.len(), 1);
    assert_eq!((d.blocking[0].kind.as_str(), d.blocking[0].name.as_str(), d.blocking[0].reason.as_str(), d.blocking[0].count), ("Rollout", "config-internal", "ApisixRouteCreateError", 41));
    // The Rollout's events were asked by its own uid, never the same-named Service's.
    assert!(mock.requests().iter().any(|r| r.path.contains("/events") && r.path.contains("resourceUID=0a01")));
    assert!(!mock.requests().iter().any(|r| r.path.contains("resourceUID=05c1")));
}

/// CP UAT 2026-11-29 (#35): every resource that is not fine is counted and named — Degraded, Missing, and also the ones
/// still progressing or of unknown health — so the 「N 个资源正常」 count never hides one.
#[test]
fn verdict_names_progressing_and_unknown_resources_too() {
    let app = json!({ "status": { "health": { "status": "Degraded" }, "sync": { "status": "Synced" } } });
    let r = |kind: &str, name: &str, health: &str| Resource { group: String::new(), kind: kind.into(), namespace: "fpms-nt-new".into(), name: name.into(), health: health.into(), message: String::new(), sync: "Synced".into(), hook: false };
    let resources = vec![r("Deployment", "a", "Degraded"), r("Deployment", "b", "Missing"), r("Rollout", "c", "Progressing"), r("Deployment", "d", "Unknown"), r("Service", "e", "Healthy"), r("Service", "f", "Healthy")];
    let v = verdict(&app, &resources, true);
    assert!(v.zh.starts_with("2 个部署异常"), "{}", v.zh);
    assert!(v.zh.contains("2 个资源发布中或状态未知：Rollout c（Progressing）、Deployment d（Unknown）"), "{}", v.zh);
    assert!(v.zh.ends_with("2 个资源正常。"), "{}", v.zh);
    assert!(v.en.contains("2 resources progressing or unknown: Rollout c (Progressing), Deployment d (Unknown)"), "{}", v.en);
}

/// CP UAT 2026-11-29 (#42): 67 OutOfSync resources, the answer cap kept 19 and there was no way to the rest. `offset`
/// goes on where a cut answer stopped (meta.omitted's `kept`), `resource` reads one by name: all 67 can be read.
#[test]
fn every_out_of_sync_resource_can_be_read_page_by_page_or_by_name() {
    let all: Vec<ResourceDiff> = (0..67).map(|i| ResourceDiff { group: String::new(), kind: "ConfigMap".into(), namespace: "fpms".into(), name: format!("cm-{i:02}"),
        live: Some("l".repeat(12_000)), target: Some("t".repeat(12_000)), unexplained: None, compare: None, raw_live: None, raw_target: None }).collect();
    let (mut seen, mut offset) = (Vec::new(), 0);
    loop {
        let mut page = serde_json::to_value(diff_page(all.clone(), offset, None)).unwrap();
        let cut = crate::ai_bridge::envelope::cap(&mut page, crate::ai_bridge::catalog::DEFAULT_RESULT_CAP);
        let got: Vec<String> = page.as_array().unwrap().iter().map(|d| d["name"].as_str().unwrap().to_owned()).collect();
        offset += got.len();
        seen.extend(got);
        if cut.is_none() {
            break;
        }
    }
    assert_eq!(seen, all.iter().map(|d| d.name.clone()).collect::<Vec<_>>(), "all 67, in order, none twice");
    assert_eq!(diff_page(all.clone(), 0, Some("cm-66")).iter().map(|d| d.name.as_str()).collect::<Vec<_>>(), vec!["cm-66"]);
    assert!(diff_page(all, 99, None).is_empty());
}

/// CP UAT 2026-11-29 (#17): config-public was at revision 2 with both ReplicaSets Healthy, yet its only Ready pod was of
/// revision 1. Per workload, each revision's pods and how many are ready; traffic share is not known from this.
#[test]
fn each_revision_says_its_pods_and_how_many_are_ready() {
    let node = |uid: &str, kind: &str, name: &str, parents: &[&str], revision: Option<&str>, containers: Option<&str>| TreeNode {
        uid: uid.into(), group: String::new(), kind: kind.into(), namespace: "fpms".into(), name: name.into(), health: "Healthy".into(), message: String::new(), reason: None,
        parents: parents.iter().map(|p| p.to_string()).collect(), created_at: None, revision: revision.map(str::to_owned), version: "v1".into(), images: vec![], node_name: None,
        containers: containers.map(str::to_owned), workload_state: None };
    let tree = vec![
        node("ro", "Rollout", "config-public", &[], None, None),
        node("rs1", "ReplicaSet", "config-public-6d8", &["ro"], Some("1"), None),
        node("rs2", "ReplicaSet", "config-public-7f9", &["ro"], Some("2"), None),
        node("p1", "Pod", "config-public-6d8-a", &["rs1"], None, Some("1/1")),
        node("p2", "Pod", "config-public-7f9-b", &["rs2"], None, Some("0/1")),
        node("dep", "Deployment", "push", &[], None, None),
        node("rs3", "ReplicaSet", "push-1", &["dep"], Some("4"), None),
        node("p3", "Pod", "push-1-a", &["rs3"], None, Some("2/2")),
        node("p4", "Pod", "push-1-b", &["rs3"], None, None),
    ];
    let r = by_revision(&tree);
    let rows: Vec<(&str, &str, usize, Option<usize>)> = r.iter().map(|x| (x.workload.as_str(), x.revision.as_str(), x.pods, x.ready)).collect();
    assert_eq!(rows, vec![("config-public", "2", 1, Some(0)), ("config-public", "1", 1, Some(1)), ("push", "4", 2, None)], "newest revision first; a pod without container counts makes ready unknown");
    assert_eq!(r[0].zh, "config-public 第 2 版：1 个 Pod，就绪 0 个");
    assert_eq!(r[2].zh, "push 第 4 版：2 个 Pod，就绪数未知");
}

/// CP UAT 2026-11-29 (#22): one ApisixRoute (same uid) belonged to two apps, Synced in one and OutOfSync in the other,
/// and was counted twice. Argo CD says so in a SharedResourceWarning condition: the detail names it as shared with
/// both apps, and each app keeps its own sync status of it.
#[test]
fn a_resource_two_apps_claim_is_named_as_shared() {
    let app = json!({ "status": { "conditions": [
        { "type": "SharedResourceWarning", "message": "ApisixRoute/fpms-route is part of applications argocd/fpms-nt-route and fpms-nt-route-stable-v2" },
        { "type": "SyncError", "message": "other" } ] } });
    let shared = shared_of(&app, "fpms-nt-route-stable-v2");
    assert_eq!(shared.len(), 1);
    let s = &shared[0];
    assert_eq!((s.kind.as_str(), s.name.as_str(), s.apps.clone()), ("ApisixRoute", "fpms-route", vec!["fpms-nt-route".to_owned(), "fpms-nt-route-stable-v2".to_owned()]));
    assert_eq!(s.zh, "ApisixRoute fpms-route 同时属于 fpms-nt-route、fpms-nt-route-stable-v2 两个应用；各应用的同步状态各自独立，合计资源时按 uid 去重");
    assert!(shared_of(&json!({}), "x").is_empty());
    // An app outside Argo CD's namespace is named `<ns>_<app>`.
    let other = json!({ "status": { "conditions": [{ "type": "SharedResourceWarning", "message": "ApisixRoute/fpms-route is part of applications team_fpms-nt-route and team_fpms-nt-route-stable-v2" }] } });
    assert_eq!(shared_of(&other, "fpms-nt-route-stable-v2")[0].apps, vec!["fpms-nt-route".to_owned(), "fpms-nt-route-stable-v2".to_owned()]);
}

/// CP UAT 2026-11-29 (#13): promotion-public restarted 1,054 times; its last end had a reason (Error) but no exit code
/// or time. Those are unknown (null), never a made-up exit code 0.
#[test]
fn a_last_end_without_an_exit_code_or_time_says_unknown_not_zero() {
    let p = pod_detail(&json!({ "status": { "phase": "Running", "containerStatuses": [
        { "name": "promotion-public", "ready": false, "restartCount": 1054, "state": { "waiting": { "reason": "CrashLoopBackOff" } }, "lastState": { "terminated": { "reason": "Error" } } } ] } }), "p", "ns");
    assert_eq!(p.containers[0].last, Some(LastEnd { finished_at: None, exit_code: None, reason: Some("Error".into()), message: None }));
}

/// Gap 2026-11-29: an AI never gets a ConfigMap's values from a diff (nor its last-applied copy of them), only each key,
/// its length and whether live and target differ; the owner's page keeps the values. A Secret's diff says the same for
/// both (its values never leave Rust), so a changed Secret value still reads as changed.
#[test]
fn a_diff_gives_an_ai_config_map_keys_and_whether_they_differ_never_the_values() {
    let app = json!({ "status": { "resources": [] } });
    let applied = json!({ "data": { "DB_URL": "postgres://u:plain-pass@db.example.invalid/x" } }).to_string();
    let item = json!({ "kind": "ConfigMap", "name": "cms-config", "namespace": "fpms", "group": "",
        "targetState": json!({ "data": { "DB_URL": "postgres://u:plain-pass@db.example.invalid/x", "TIMEOUT": "5000", "NEW_KEY": "fresh-value" }, "binaryData": { "BLOB": "YmxvYi10YXJnZXQ=" } }).to_string(),
        "normalizedLiveState": json!({ "data": { "DB_URL": "postgres://u:plain-pass@db.example.invalid/x", "TIMEOUT": "3000" }, "binaryData": { "BLOB": "YmxvYi1saXZl" } }).to_string(),
        "liveState": json!({ "data": { "DB_URL": "postgres://u:plain-pass@db.example.invalid/x", "TIMEOUT": "3000" }, "metadata": { "annotations": { "kubectl.kubernetes.io/last-applied-configuration": applied } } }).to_string() });
    let d = diff_of(&app, &item);
    // The owner's page: whole values.
    assert!(d.live.as_ref().unwrap().contains("3000") && d.target.as_ref().unwrap().contains("plain-pass"), "{d:?}");
    let mut ai = serde_json::to_value(vec![d.clone(), ResourceDiff { raw_live: item["liveState"].as_str().map(str::to_owned), raw_target: d.target.clone(), ..d }]).unwrap();
    hide_values_for_ai(&mut ai);
    let wire = ai.to_string();
    for plain in ["plain-pass", "3000", "5000", "fresh-value", "YmxvYi", "last-applied-configuration\\\":\\\"{"] {
        assert!(!wire.contains(plain), "{plain} reached the AI: {wire}");
    }
    let live: Value = serde_json::from_str(ai[0]["live"].as_str().unwrap()).unwrap();
    let target: Value = serde_json::from_str(ai[0]["target"].as_str().unwrap()).unwrap();
    assert_eq!((live["data"]["TIMEOUT"].as_str(), target["data"]["TIMEOUT"].as_str()), (Some("‹hidden: 4 chars, differs (值不同), live›"), Some("‹hidden: 4 chars, differs (值不同), target›")));
    assert_eq!(live["data"]["DB_URL"], target["data"]["DB_URL"]);
    assert!(live["data"]["DB_URL"].as_str().unwrap().contains("same (值相同)"), "{live}");
    assert!(target["data"]["NEW_KEY"].as_str().unwrap().contains("only on this side (另一边没有)"), "{target}");
    assert!(live["binaryData"]["BLOB"].as_str().unwrap().contains("differs"), "{live}");
    let raw: Value = serde_json::from_str(ai[1]["rawLive"].as_str().unwrap()).unwrap();
    assert!(raw["metadata"]["annotations"]["kubectl.kubernetes.io/last-applied-configuration"].as_str().unwrap().starts_with("‹hidden"), "{raw}");
    // A Secret: masked for everyone, and a changed value still reads as changed.
    let secret = json!({ "kind": "Secret", "name": "s", "namespace": "fpms", "group": "",
        "targetState": json!({ "data": { "A": "c2FtZQ==", "B": "dGFyZ2V0" } }).to_string(),
        "liveState": json!({ "data": { "A": "c2FtZQ==", "B": "bGl2ZQ==" } }).to_string() });
    let s = diff_of(&app, &secret);
    let wire = serde_json::to_string(&s).unwrap();
    assert!(!wire.contains("c2FtZQ") && !wire.contains("dGFyZ2V0") && !wire.contains("bGl2ZQ"), "{wire}");
    let (live, target): (Value, Value) = (serde_json::from_str(s.live.as_ref().unwrap()).unwrap(), serde_json::from_str(s.target.as_ref().unwrap()).unwrap());
    assert!(live["data"]["B"].as_str().unwrap().contains("differs") && live["data"]["A"].as_str().unwrap().contains("same"), "{live}");
    assert!(!wire.contains("chars"), "a Secret value's length is not said either: {wire}");
    assert_ne!(live, target, "the diff still shows the changed value");
}

/// CP UAT 1.16.0: argocd_workload without `namespace` got HTTP 400 from Argo CD (it needs one for a namespaced
/// resource). The namespace is taken from the app's own resource list.
#[tokio::test]
async fn a_workload_without_a_namespace_takes_it_from_the_app() {
    let mock = serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("");
        match path {
            "/api/v1/session" => Resp::json(200, json!({ "token": "t" })),
            "/api/v1/applications/fpms-nt-internal" => Resp::json(200, json!({ "metadata": { "name": "fpms-nt-internal" }, "spec": { "destination": { "namespace": "default" } },
                "status": { "health": { "status": "Progressing" }, "sync": { "status": "Synced" }, "resources": [
                    { "group": "argoproj.io", "kind": "Rollout", "name": "config-internal", "namespace": "fpms-nt-internal", "status": "Synced", "health": { "status": "Progressing", "message": "more replicas need to be updated" } } ] } })),
            "/api/v1/applications/fpms-nt-internal/resource" if req.path.contains("namespace=fpms-nt-internal") => Resp::json(200, json!({ "manifest": json!({ "spec": { "replicas": 1 }, "status": { "availableReplicas": 1 } }).to_string() })),
            "/api/v1/applications/fpms-nt-internal/resource" => Resp::json(400, json!({ "message": "Rollout argoproj.io config-internal not found as part of application fpms-nt-internal" })),
            "/api/v1/applications/fpms-nt-internal/resource-tree" => Resp::json(200, json!({ "nodes": [
                { "uid": "0a01", "group": "argoproj.io", "kind": "Rollout", "name": "config-internal", "namespace": "fpms-nt-internal" } ] })),
            "/api/v1/applications/fpms-nt-internal/events" => Resp::json(200, json!({ "items": [
                { "type": "Warning", "reason": "ApisixRouteCreateError", "message": "forbidden", "count": 7, "lastTimestamp": "2026-11-29T14:50:36Z" } ] })),
            _ => Resp::json(404, json!({ "message": "no route" })),
        }
    })
    .await;
    let s = workload_state(&target(&mock, PASSWORD), "fpms-nt-internal", "Rollout", "argoproj.io", "v1alpha1", "config-internal", "").await.unwrap();
    assert_eq!(s["namespace"], "fpms-nt-internal", "{s}");
    assert_eq!(s["state"], "progressing", "{s}");
    assert_eq!(s["blocking"]["reason"], "ApisixRouteCreateError");
    // Not a resource of the app at all: said plainly, not an HTTP 400.
    let err = workload_state(&target(&mock, PASSWORD), "fpms-nt-internal", "Rollout", "argoproj.io", "v1alpha1", "nope", "").await.unwrap_err();
    assert_eq!(err.code, "NOT_FOUND", "{err:?}");
}

/// UAT 1.16.0 (m35997): argocd_diff answered items=[] for three different things — a name the app does not have, a
/// resource that is in sync, and an offset past the last one. The empty answer now says which, in zh and en.
#[test]
fn an_empty_diff_says_whether_not_found_in_sync_or_past_the_end() {
    let r = |name: &str, sync: &str| Resource { group: String::new(), kind: "ConfigMap".into(), namespace: "fpms".into(), name: name.into(), health: String::new(), message: String::new(), sync: sync.into(), hook: false };
    let resources = vec![r("cm-a", "Synced"), r("cm-b", "OutOfSync")];
    let not_found = diff_empty(&resources, 0, 0, Some("nope"));
    assert_eq!((not_found["why"].as_str(), not_found["items"].as_array().map(Vec::len)), (Some("not_found"), Some(0)), "{not_found}");
    assert!(not_found["en"].as_str().unwrap().contains("nope") && not_found["zh"].as_str().unwrap().contains("没有"), "{not_found}");
    let in_sync = diff_empty(&resources, 0, 0, Some("cm-a"));
    assert_eq!(in_sync["why"], "in_sync", "{in_sync}");
    assert!(in_sync["zh"].as_str().unwrap().contains("一致"), "{in_sync}");
    let whole = diff_empty(&resources, 0, 0, None);
    assert_eq!(whole["why"], "in_sync", "{whole}");
    let past = diff_empty(&resources, 1, 5, None);
    assert_eq!((past["why"].as_str(), past["total"].as_u64()), (Some("past_end"), Some(1)), "{past}");
    assert!(past["en"].as_str().unwrap().contains("offset 5"), "{past}");
    // A named resource that does differ, asked past its one page: past the end, not "in sync".
    assert_eq!(diff_empty(&resources, 1, 1, Some("cm-b"))["why"], "past_end");
}
