//! `ops_pod_triage` and `ops_env_changes` against fake child tools (no network, no keychain, invented names only).
use std::collections::HashMap;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::{BridgeError, Capability, ConfirmSummary};
use crate::ops::{argocd, grafana, jenkins, sls, vault};

type Rule = Arc<dyn Fn(&Value) -> Result<Value, BridgeError> + Send + Sync>;

/// Child tools by name; records every call; `delay_ms` per call to see how many history reads run at once.
#[derive(Default)]
struct Fake {
    rules: HashMap<&'static str, Rule>,
    calls: Mutex<Vec<(String, Value)>>,
    delay_ms: u64,
    running: AtomicUsize,
    most: AtomicUsize,
}

impl Fake {
    fn on(mut self, tool: &'static str, f: impl Fn(&Value) -> Result<Value, BridgeError> + Send + Sync + 'static) -> Self {
        self.rules.insert(tool, Arc::new(f));
        self
    }
    fn called(&self, tool: &str) -> Vec<Value> {
        self.calls.lock().unwrap().iter().filter(|(t, _)| t == tool).map(|(_, a)| a.clone()).collect()
    }
    fn tools(&self) -> Vec<String> {
        let mut t: Vec<String> = self.calls.lock().unwrap().iter().map(|(t, _)| t.clone()).collect();
        t.sort();
        t.dedup();
        t
    }
}

#[async_trait]
impl Children for Fake {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        assert!(allowed(tool), "{tool} is not a composite child");
        self.calls.lock().unwrap().push((tool.to_owned(), args.clone()));
        // Only the history reads are counted: the ones read over every app.
        if tool == "argocd_history" {
            let now = self.running.fetch_add(1, Ordering::SeqCst) + 1;
            self.most.fetch_max(now, Ordering::SeqCst);
        }
        if self.delay_ms > 0 {
            tokio::time::sleep(std::time::Duration::from_millis(self.delay_ms)).await;
        }
        if tool == "argocd_history" {
            self.running.fetch_sub(1, Ordering::SeqCst);
        }
        match self.rules.get(tool) {
            Some(rule) => rule(&args),
            None => Err(BridgeError::new("NOT_CONFIGURED", format!("假的 {tool} 没有设"), format!("fake {tool} not set"), false)),
        }
    }
}

struct FakePlaces;

impl Places for FakePlaces {
    fn vault(&self, _: &str, _: &str) -> Result<vault::Target, BridgeError> {
        Err(BridgeError::internal("no vault in these tests"))
    }
    fn argocd(&self, _: &str, _: &str) -> Result<argocd::Target, BridgeError> {
        Err(BridgeError::internal("no argo cd in these tests"))
    }
    fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
        Err(BridgeError::internal("no jenkins in these tests"))
    }
    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        Err(BridgeError::internal("no grafana in these tests"))
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        Err(BridgeError::internal("no sls in these tests"))
    }
    fn address(&self, _: &str, _: &str, kind: Endpoint) -> Option<String> {
        (kind == Endpoint::ArgoCd).then(|| "https://argo.example.invalid".to_owned())
    }
    fn record(&self, _: &str, _: &str, _: Endpoint, _: &str, _: &'static str) {}
}

fn err(code: &str, en: &str) -> BridgeError {
    BridgeError::new(code, en.to_owned(), en.to_owned(), false)
}

// --- pod triage fixtures --------------------------------------------------------------------------

const POD: &str = "demo-orders-7c9d8f6b5-x2k4p";
const IMAGE: &str = "registry.example.invalid/uat/demo-orders:release-x__20261201-1015-30";

fn app_detail() -> Value {
    json!({
        "name": "demo-orders", "namespace": "demo", "health": "Degraded", "sync": "Synced",
        "verdict": { "level": "problem", "zh": "有 Pod 异常", "en": "a pod is unhealthy" },
        "tree": [
            { "uid": "w1", "kind": "Rollout", "name": "demo-orders", "namespace": "demo", "parents": [], "health": "Degraded", "images": [] },
            { "uid": "rs1", "kind": "ReplicaSet", "name": "demo-orders-7c9d8f6b5", "namespace": "demo", "parents": ["w1"], "health": "Healthy", "images": [] },
            { "uid": "p1", "kind": "Pod", "name": POD, "namespace": "demo", "parents": ["rs1"], "health": "Degraded", "reason": "CrashLoopBackOff", "createdAt": "2026-12-01T02:20:00Z", "images": [IMAGE] },
            { "uid": "p2", "kind": "Pod", "name": "demo-orders-7c9d8f6b5-ok123", "namespace": "demo", "parents": ["rs1"], "health": "Healthy", "images": [IMAGE] },
            { "uid": "w2", "kind": "Deployment", "name": "demo-worker", "namespace": "demo", "parents": [], "health": "Progressing", "images": [] },
            { "uid": "rs2", "kind": "ReplicaSet", "name": "demo-worker-5d6", "namespace": "demo", "parents": ["w2"], "health": "Healthy", "images": [] },
            { "uid": "p3", "kind": "Pod", "name": "demo-worker-5d6-aaaaa", "namespace": "demo", "parents": ["rs2"], "health": "Progressing", "images": ["registry.example.invalid/uat/demo-worker:main"] },
        ],
    })
}

fn crashing_pod() -> Value {
    json!({ "name": POD, "namespace": "demo", "uid": "p1", "phase": "Running", "state": "CrashLoopBackOff", "nodeName": "node-a", "startedAt": "2026-12-01T02:20:00Z",
        "containers": [{ "name": "app", "image": IMAGE, "ready": false, "restarts": 7, "state": "waiting", "reason": "CrashLoopBackOff", "since": "2026-12-01T02:40:00Z",
            "last": { "reason": "OOMKilled", "exitCode": 137, "finishedAt": "2026-12-01T02:39:59Z" } }] })
}

fn triage_fake() -> Fake {
    Fake::default()
        .on("argocd_app", |a| if a["app"] == "demo-orders" { Ok(app_detail()) } else { Err(err("NOT_FOUND", "no such app")) })
        .on("argocd_pod", |_| Ok(crashing_pod()))
        .on("argocd_events", |_| Ok(json!([
            { "kind": "Normal", "reason": "Pulled", "message": "image pulled", "count": 8, "last": "2026-12-01T02:39:00Z" },
            { "kind": "Warning", "reason": "BackOff", "message": "Back-off restarting failed container app", "count": 7, "last": "2026-12-01T02:40:00Z" },
        ])))
        .on("argocd_logs", |_| Ok(json!({ "lines": [
            { "content": "starting demo-orders", "time": "2026-12-01T02:38:00Z" },
            { "content": "java.lang.OutOfMemoryError: Java heap space", "time": "2026-12-01T02:39:58Z" },
            { "content": "shutting down", "time": "2026-12-01T02:39:59Z" },
        ], "keptFrom": "2026-12-01T02:38:00Z", "keptTo": "2026-12-01T02:39:59Z" })))
        .on("sls_pod_logs", |a| Ok(json!({ "state": "ok", "project": "demo-cp-uat", "logstore": "app-log", "field": "__tag__:_pod_name_",
            "query": format!("__tag__:_pod_name_: \"{}\"", a["pod"].as_str().unwrap()), "hits": 40, "from": 1_764_555_600, "to": 1_764_559_200, "window": "12-01 10:20–11:20 MYT",
            "link": "penguin://open/sls?project=demo-cp-uat&logstore=app-log&from=1764555600&to=1764559200", "zh": "日志", "en": "logs" })))
        .on("sls_error_summary", |_| Ok(json!({ "total": 12, "top_patterns": [{ "pattern": "java.lang.OutOfMemoryError: <*>", "count": 12 }], "coverage": { "complete": true } })))
}

async fn triage(fake: &Fake, args: Value) -> Value {
    run(POD_TRIAGE, args, fake, &FakePlaces).await.unwrap()
}

#[tokio::test]
async fn triage_gives_cause_and_error_log_in_one_answer() {
    let fake = triage_fake();
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD })).await;
    assert_eq!(out["verdict"]["level"], "problem");
    let zh = out["verdict"]["zh"].as_str().unwrap();
    assert!(zh.contains("OOMKilled") && zh.contains("重启 7 次") && zh.contains("OutOfMemoryError"), "{zh}");
    assert!(out["verdict"]["en"].as_str().unwrap().contains("OOMKilled"));
    // Ranked: the container's end first, then the warning event, then the log line, then SLS.
    let sources: Vec<&str> = out["evidence"].as_array().unwrap().iter().map(|e| e["source"].as_str().unwrap()).collect();
    assert_eq!(&sources[..4], &["argocd_pod", "argocd_pod", "argocd_events", "argocd_logs"], "{sources:?}");
    assert!(sources.contains(&"sls_error_summary") && sources.contains(&"image"));
    assert_eq!(out["evidence"][0]["rank"], 1);
    assert!(out["parts"]["logs"]["errors"][0]["text"].as_str().unwrap().contains("OutOfMemoryError"));
    assert_eq!(out["parts"]["logs"]["last"].as_array().unwrap().len(), 3);
    assert_eq!(out["parts"]["events"]["items"][0]["reason"], "BackOff", "warnings first");
    assert_eq!(out["parts"]["sls"]["errors"], 12);
    assert_eq!(out["parts"]["image"]["images"][0]["branch"], "release-x");
    // The pod's SLS errors: the pod's own query, kept as an error search.
    let filter = fake.called("sls_error_summary")[0]["filter"].as_str().unwrap().to_owned();
    assert!(filter.contains(POD) && filter.contains("error"), "{filter}");
    assert_eq!(fake.called("sls_pod_logs")[0]["service"], "demo-orders", "the pod's workload");
    assert_eq!(fake.called("argocd_events")[0]["uid"], "p1", "the tree's uid");
    assert_eq!(out["openInPenguin"], "penguin://open/argocd?site=CP&env=UAT&app=demo-orders&pod=demo-orders-7c9d8f6b5-x2k4p");
    assert_eq!(out["links"]["argocdWeb"], "https://argo.example.invalid/applications/demo-orders");
    let next: Vec<&str> = out["nextTools"].as_array().unwrap().iter().map(|n| n["tool"].as_str().unwrap()).collect();
    assert!(next.contains(&"jenkins_image_origin") && next.contains(&"sls_logs") && next.contains(&"argocd_logs"), "{next:?}");
    let sls_next = out["nextTools"].as_array().unwrap().iter().find(|n| n["tool"] == "sls_logs").unwrap();
    assert_eq!(sls_next["args"]["from"], 1_764_555_600);
    assert_eq!(fake.tools(), vec!["argocd_app", "argocd_events", "argocd_logs", "argocd_pod", "sls_error_summary", "sls_pod_logs"], "no grafana without datasource_uid");
    assert_eq!(out["otherPods"], json!(["demo-worker-5d6-aaaaa"]));
}

#[tokio::test]
async fn triage_reports_each_failed_part_and_still_answers() {
    let fake = triage_fake()
        .on("argocd_logs", |_| Err(err("CONTAINER_NOT_STARTED", "container app is waiting: CrashLoopBackOff")))
        .on("sls_pod_logs", |_| Err(err("NOT_FOUND", "no SLS logstore")))
        .on("argocd_events", |_| Err(err("TIMEOUT", "slow")));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD })).await;
    assert_eq!(out["parts"]["logs"]["status"], "error");
    assert_eq!(out["parts"]["logs"]["error"]["code"], "CONTAINER_NOT_STARTED");
    assert_eq!(out["parts"]["sls"]["status"], "error");
    assert_eq!(out["parts"]["events"]["status"], "error");
    assert_eq!(out["parts"]["argocd_pod"]["status"], "ok");
    assert!(out["verdict"]["zh"].as_str().unwrap().contains("OOMKilled"), "the pod part still decides");
    assert!(fake.called("sls_error_summary").is_empty(), "no summary without the pod's logstore");
}

#[tokio::test]
async fn triage_sls_summary_failure_keeps_the_pod_window() {
    let fake = triage_fake().on("sls_error_summary", |_| Err(err("INVALID_ARGS", "no full-text index")));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD })).await;
    assert_eq!(out["parts"]["sls"]["status"], "ok");
    assert_eq!(out["parts"]["sls"]["summaryError"]["code"], "INVALID_ARGS");
    assert!(out["parts"]["sls"]["link"].as_str().unwrap().starts_with("penguin://open/sls"));
}

#[tokio::test]
async fn triage_picks_the_worst_pod_of_the_app_or_workload() {
    let fake = triage_fake();
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders" })).await;
    assert_eq!(out["pod"], POD, "Degraded before Progressing and Healthy");
    assert_eq!(out["workload"], "demo-orders");

    let fake = triage_fake().on("argocd_pod", |a| Ok(json!({ "name": a["pod"], "phase": "Pending", "state": "ContainerCreating", "containers": [] })));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "workload": "demo-worker" })).await;
    assert_eq!(out["pod"], "demo-worker-5d6-aaaaa");
    assert_eq!(out["workload"], "demo-worker");
    assert_eq!(out["otherPods"], json!([POD]));
}

#[tokio::test]
async fn triage_finds_the_app_of_a_pod_when_none_is_named() {
    let fake = triage_fake()
        .on("argocd_list_apps", |_| Ok(json!([{ "name": "alpha", "health": "Healthy" }, { "name": "beta", "health": "Degraded" }, { "name": "demo-orders", "health": "Degraded" }])))
        .on("argocd_app", |a| match a["app"].as_str() {
            Some("demo-orders") => Ok(app_detail()),
            Some("beta") => Err(err("TIMEOUT", "slow")),
            _ => Ok(json!({ "name": a["app"], "tree": [] })),
        });
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "pod": POD })).await;
    assert_eq!(out["app"], "demo-orders");
    assert_eq!(out["parts"]["argocd_app"]["status"], "ok");
    assert_eq!(fake.called("argocd_app")[0]["app"], "demo-orders", "its name is in the pod's: read first");
    // It has the pod: the others are not read at all (each app read costs Argo CD several reads, PLAN D16b).
    assert_eq!(fake.called("argocd_app").len(), 1);

    // The app named in the pod's name does not have it: the other likeliest apps are read after it.
    let fake = triage_fake()
        .on("argocd_list_apps", |_| Ok(json!([{ "name": "alpha", "health": "Healthy" }, { "name": "beta", "health": "Degraded" }, { "name": "demo", "health": "Healthy" }])))
        .on("argocd_app", |a| match a["app"].as_str() {
            Some("beta") => Ok(app_detail()),
            _ => Ok(json!({ "name": a["app"], "tree": [] })),
        });
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "pod": POD })).await;
    assert_eq!(out["app"], "beta");
    let read: Vec<Value> = fake.called("argocd_app").iter().map(|a| a["app"].clone()).collect();
    assert_eq!(read[0], "demo");
    assert_eq!(read.len(), 3, "{read:?}");
}

#[tokio::test]
async fn triage_without_its_app_still_reads_sls_by_pod() {
    let fake = triage_fake().on("argocd_list_apps", |_| Ok(json!([{ "name": "alpha", "health": "Healthy" }]))).on("argocd_app", |_| Ok(json!({ "tree": [] })));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "pod": "gone-pod-123" })).await;
    assert_eq!(out["parts"]["argocd_app"]["error"]["code"], "NOT_FOUND");
    assert_eq!(out["parts"]["argocd_app"]["searched"], json!(["alpha"]));
    assert_eq!(out["parts"]["argocd_pod"]["status"], "skipped");
    assert_eq!(out["parts"]["sls"]["status"], "ok");
    assert_eq!(fake.called("sls_pod_logs")[0]["gone"], true);
    assert_eq!(out["verdict"]["level"], "unknown");

    // The named app cannot be read: the same.
    let fake = triage_fake().on("argocd_app", |_| Err(err("UNAUTHORIZED", "argo login failed")));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD })).await;
    assert_eq!(out["parts"]["argocd_app"]["error"]["code"], "UNAUTHORIZED");
    assert_eq!(out["parts"]["sls"]["errors"], 12);
}

#[tokio::test]
async fn triage_of_a_healthy_pod_says_so() {
    let fake = triage_fake()
        .on("argocd_pod", |_| Ok(json!({ "name": POD, "phase": "Running", "state": "Running", "containers": [{ "name": "app", "image": IMAGE, "ready": true, "restarts": 0, "state": "running" }] })))
        .on("argocd_events", |_| Ok(json!([])))
        .on("argocd_logs", |_| Ok(json!({ "lines": [{ "content": "ok", "time": "2026-12-01T02:38:00Z" }] })))
        .on("sls_error_summary", |_| Ok(json!({ "total": 0, "top_patterns": [] })));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD })).await;
    assert_eq!(out["verdict"]["level"], "ok", "{}", out["verdict"]);
    assert!(out["verdict"]["zh"].as_str().unwrap().contains("正常运行"));
}

#[tokio::test]
async fn triage_reads_termination_with_a_data_source() {
    let fake = triage_fake().on("grafana_pod_termination", |_| Ok(json!({ "containers": [{ "container": "app", "reason": "OOMKilled" }] })));
    let out = triage(&fake, json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD, "datasource_uid": "prom-1" })).await;
    assert_eq!(out["parts"]["termination"]["status"], "ok");
    assert_eq!(fake.called("grafana_pod_termination")[0]["namespace"], "demo");
}

#[tokio::test]
async fn triage_refuses_without_a_target() {
    let fake = triage_fake();
    let e = run(POD_TRIAGE, json!({ "site": "CP", "env": "UAT" }), &fake, &FakePlaces).await.unwrap_err();
    assert_eq!(e.code, "INVALID_ARGS");
    let e = run(POD_TRIAGE, json!({ "site": "CP", "env": "UAT", "app": "x", "extra": 1 }), &fake, &FakePlaces).await.unwrap_err();
    assert_eq!(e.code, "INVALID_ARGS");
    assert!(fake.calls.lock().unwrap().is_empty());
}

// --- the gate -------------------------------------------------------------------------------------

#[derive(Default)]
struct Gatekeeper {
    deny: bool,
    asked: Mutex<Vec<String>>,
}

#[async_trait]
impl Gate for Gatekeeper {
    async fn check(&self, cap: &Capability, _: Option<&str>, _: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.asked.lock().unwrap().push(format!("{} {}", cap.id(), summary.title));
        if self.deny {
            Err(BridgeError::denied(cap))
        } else {
            Ok(())
        }
    }
    fn refuses(&self, _tool: &str, _: &Capability, _: Option<&str>, _: Option<&str>) -> bool {
        self.deny
    }
}

#[tokio::test]
async fn both_sit_on_ops_investigate_and_a_refusal_reads_nothing() {
    let gate = Gatekeeper::default();
    let fake = triage_fake();
    call(POD_TRIAGE, json!({ "site": "CP", "env": "UAT", "app": "demo-orders" }), &gate, &FakePlaces, &fake).await.unwrap();
    assert_eq!(*gate.asked.lock().unwrap(), vec!["ops.investigate Pod 排查".to_owned()]);

    let gate = Gatekeeper { deny: true, ..Default::default() };
    let fake = triage_fake();
    let e = call(ENV_CHANGES, json!({ "site": "CP", "env": "UAT" }), &gate, &FakePlaces, &fake).await.unwrap_err();
    assert_eq!(e.code, "PERMISSION_DENIED");
    assert!(fake.calls.lock().unwrap().is_empty());
    assert!(TOOLS.iter().all(|s| s.cap.id() == "ops.investigate"), "no new permission");
}

#[test]
fn children_are_reads_only() {
    for tool in ["argocd_sync", "argocd_rollback", "argocd_restart", "jenkins_trigger", "jenkins_abort", "vault_read", "vault_read_values", "vault_write", "vault_patch"] {
        assert!(!allowed(tool), "{tool}");
    }
    for tool in CHILDREN {
        let spec = crate::ops::tools::spec(tool).unwrap_or_else(|| panic!("{tool} is a tool"));
        assert!(["argocd.read", "jenkins.read", "grafana.read", "sls.read"].contains(&spec.cap.id().as_str()), "{tool}: {}", spec.cap.id());
    }
}

#[test]
fn schemas_and_examples_agree() {
    for spec in TOOLS {
        let schema = (spec.schema)();
        crate::ai_bridge::schema::validate(&schema, &(spec.example)()).unwrap_or_else(|e| panic!("{}: {e}", spec.name));
        assert!(crate::ai_bridge::schema::validate(&schema, &json!({ "site": "CP" })).is_err(), "{}: env required", spec.name);
    }
}

// --- env changes fixtures -------------------------------------------------------------------------

/// 2026-12-01T12:00:00Z.
const NOW: i64 = 1_796_126_400;
const ORDERS_IMAGE: &str = "registry.example.invalid/uat/demo-orders:release-x__20261201-1745-00";
const WALLET_IMAGE: &str = "registry.example.invalid/uat/demo-wallet:main__20261130-1000-00";

fn changes_fake() -> Fake {
    Fake::default()
        .on("argocd_list_apps", |_| Ok(json!([
            { "name": "demo-orders", "health": "Degraded", "sync": "OutOfSync" },
            { "name": "demo-wallet", "health": "Healthy", "sync": "Synced" },
            { "name": "demo-old", "health": "Healthy", "sync": "Synced" },
        ])))
        .on("argocd_history", |a| Ok(match a["app"].as_str().unwrap() {
            "demo-orders" => json!([
                { "id": 12, "revision": "aaaaaaa1111111", "deployedAt": "2026-12-01T10:00:00Z", "repo": "https://github.com/demo-org/deploy-config", "path": "uat/orders" },
                { "id": 11, "revision": "bbbbbbb2222222", "deployedAt": "2026-11-30T09:00:00Z", "repo": "https://github.com/demo-org/deploy-config", "path": "uat/orders" },
            ]),
            "demo-wallet" => json!([
                { "id": 7, "revision": "ccccccc3333333", "deployedAt": "2026-12-01T08:00:00Z", "repo": "https://git.example.invalid/demo/config", "path": "uat/wallet" },
                { "id": 6, "revision": "ddddddd4444444", "deployedAt": "2026-12-01T07:00:00Z", "repo": "https://git.example.invalid/demo/config", "path": "uat/wallet" },
                { "id": 5, "revision": "ccccccc3333333", "deployedAt": "2026-11-20T07:00:00Z", "repo": "https://git.example.invalid/demo/config", "path": "uat/wallet" },
            ]),
            _ => json!([{ "id": 3, "revision": "eeeeeee5555555", "deployedAt": "2026-11-01T00:00:00Z", "repo": "", "path": "" }]),
        }))
        .on("argocd_app", |a| Ok(match a["app"].as_str().unwrap() {
            "demo-orders" => json!({ "name": "demo-orders", "operation": "Failed", "operationFinishedAt": "2026-12-01T10:05:00Z", "operationMessage": "one or more objects failed to apply",
                "tree": [{ "uid": "p1", "kind": "Pod", "name": "demo-orders-1", "images": [ORDERS_IMAGE] }] }),
            _ => json!({ "name": a["app"], "operation": "Succeeded", "tree": [{ "uid": "p2", "kind": "Pod", "name": "demo-wallet-1", "images": [WALLET_IMAGE, "busybox:latest"] }] }),
        }))
        .on("argocd_diff", |_| Ok(json!([{ "kind": "Rollout", "name": "demo-orders" }, { "kind": "ConfigMap", "name": "orders-cfg" }])))
        .on("jenkins_image_origin", |a| Ok(json!({ "origins": a["images"].as_array().unwrap().iter().map(|i| if i.as_str().unwrap().contains("orders") {
            json!({ "image": i, "name": "demo-orders:release-x__20261201-1745-00", "state": "matched",
                "build": { "job": "DEMO/orders-deploy", "number": 241, "url": "https://jenkins.example.invalid/job/DEMO/job/orders-deploy/241/", "result": "SUCCESS", "startedAt": 1_796_118_270_000_i64 },
                "code": { "repo": "demo-org/orders", "commit": "abc1234def5678" }, "links": { "commit": "https://github.com/demo-org/orders/commit/abc1234def5678", "compare": null } })
        } else {
            json!({ "image": i, "state": "none", "zh": "找不到对应的构建", "en": "no matching build" })
        }).collect::<Vec<_>>() })))
        .on("jenkins_builds", |_| Ok(json!({ "builds": [{ "number": 240, "by": "someone-else" }, { "number": 241, "by": "alice-demo" }] })))
}

async fn changes(fake: &Fake, args: Value) -> Value {
    env_changes(args, fake, &FakePlaces, NOW).await.unwrap()
}

#[tokio::test]
async fn env_changes_merges_argo_and_jenkins_newest_first() {
    let fake = changes_fake();
    let out = changes(&fake, json!({ "site": "CP", "env": "UAT" })).await;
    let kinds: Vec<(&str, &str)> = out["timeline"].as_array().unwrap().iter().map(|t| (t["kind"].as_str().unwrap(), t["app"].as_str().unwrap())).collect();
    assert_eq!(kinds, vec![
        ("argo_sync_failed", "demo-orders"),
        ("argo_sync", "demo-orders"),
        ("jenkins_build", "demo-orders"),
        ("argo_rollback", "demo-wallet"),
        ("argo_sync", "demo-wallet"),
    ]);
    let build = &out["timeline"][2];
    assert_eq!(build["who"], "alice-demo");
    assert_eq!(build["inWindow"], true);
    assert_eq!(build["links"]["penguin"], "penguin://open/jenkins?job=DEMO%2Forders-deploy&build=241");
    assert!(build["what"]["zh"].as_str().unwrap().contains("demo-org/orders@abc1234"));
    let sync = &out["timeline"][1];
    assert_eq!(sync["previousRevision"], "bbbbbbb2222222");
    assert_eq!(sync["links"]["compare"], "https://github.com/demo-org/deploy-config/compare/bbbbbbb2222222...aaaaaaa1111111");
    assert_eq!(sync["atMyt"], "2026-12-01 18:00:00 MYT");
    assert!(out["timeline"][3]["what"]["zh"].as_str().unwrap().contains("回滚"));
    // apps: only those changed; the out-of-sync one diffed (kinds and names), the synced one not.
    let apps: Vec<&str> = out["apps"].as_array().unwrap().iter().map(|a| a["app"].as_str().unwrap()).collect();
    assert_eq!(apps, vec!["demo-orders", "demo-wallet"]);
    assert_eq!(out["apps"][0]["diff"]["outOfSync"], 2);
    assert_eq!(out["apps"][0]["diff"]["resources"], json!(["Rollout/demo-orders", "ConfigMap/orders-cfg"]));
    assert!(out["apps"][1]["diff"].is_null());
    assert_eq!(out["apps"][1]["rollback"], true);
    assert_eq!(fake.called("argocd_diff").len(), 1);
    assert_eq!(out["parts"]["jenkins"]["unmatched"][0]["state"], "none");
    assert_eq!(out["parts"]["jenkins"]["images"], 2, "busybox has no build tag");
    let zh = out["verdict"]["zh"].as_str().unwrap();
    assert!(zh.contains("2 个应用变更") && zh.contains("3 次同步") && zh.contains("1 次疑似回滚") && zh.contains("1 个 Jenkins 构建"), "{zh}");
    assert_eq!(out["openInPenguin"], "penguin://open/argocd?site=CP&env=UAT");
    let next: Vec<&str> = out["nextTools"].as_array().unwrap().iter().map(|n| n["tool"].as_str().unwrap()).collect();
    assert_eq!(next, vec!["argocd_diff", "jenkins_console", "ops_pod_triage"]);
}

#[tokio::test]
async fn env_changes_with_an_empty_window_reads_only_histories() {
    let fake = changes_fake();
    let out = changes(&fake, json!({ "site": "CP", "env": "UAT", "since": "1h" })).await;
    assert_eq!(out["timeline"], json!([]));
    assert_eq!(out["apps"], json!([]));
    assert!(out["verdict"]["zh"].as_str().unwrap().contains("没有 Argo CD 同步记录"));
    assert_eq!(fake.tools(), vec!["argocd_history", "argocd_list_apps"]);
    assert_eq!(out["window"]["from"], "2026-12-01T11:00:00Z");
}

#[tokio::test]
async fn env_changes_over_many_apps_reads_a_few_at_once_and_caps_the_rest() {
    let mut fake = changes_fake()
        .on("argocd_list_apps", |_| Ok(Value::Array((0..40).map(|i| json!({ "name": format!("app-{i:02}"), "health": "Healthy", "sync": "Synced" })).collect())))
        // Apps 0..12 changed in the window, one minute apart.
        .on("argocd_history", |a| {
            let i: i64 = a["app"].as_str().unwrap()[4..].parse().unwrap();
            Ok(if i < 12 { json!([{ "id": 1, "revision": format!("{i:07}abcdef"), "deployedAt": iso(NOW - 3600 - i * 60).unwrap(), "repo": "", "path": "p" }]) } else { json!([]) })
        });
    fake.delay_ms = 5;
    let out = changes(&fake, json!({ "site": "CP", "env": "UAT" })).await;
    assert_eq!(fake.called("argocd_history").len(), 40);
    let most = fake.most.load(Ordering::SeqCst);
    assert!(most <= AT_ONCE, "at most {AT_ONCE} reads at once, saw {most}");
    assert_eq!(fake.called("argocd_app").len(), MAX_DETAIL);
    assert_eq!(out["parts"]["argocd_app"]["notRead"], json!(["app-10", "app-11"]), "the oldest changes are not read in full");
    assert_eq!(out["apps"].as_array().unwrap().len(), 12);
    assert_eq!(out["timeline"][0]["app"], "app-00");
}

#[tokio::test]
async fn env_changes_reports_failed_parts_and_keeps_the_rest() {
    let fake = changes_fake()
        .on("argocd_history", |a| match a["app"].as_str() {
            Some("demo-wallet") => Err(err("TIMEOUT", "slow")),
            Some("demo-orders") => Ok(json!([{ "id": 12, "revision": "aaaaaaa1111111", "deployedAt": "2026-12-01T10:00:00Z", "repo": "", "path": "uat/orders" }])),
            _ => Ok(json!([])),
        })
        .on("jenkins_image_origin", |_| Err(err("NOT_CONFIGURED", "no jenkins address")))
        .on("argocd_diff", |_| Err(err("TIMEOUT", "slow")));
    let out = changes(&fake, json!({ "site": "CP", "env": "UAT", "since": 1_796_040_000 })).await;
    assert_eq!(out["parts"]["argocd_history"]["status"], "partial");
    assert_eq!(out["parts"]["argocd_history"]["failed"][0]["app"], "demo-wallet");
    assert_eq!(out["parts"]["jenkins"]["status"], "partial");
    assert_eq!(out["parts"]["jenkins"]["failed"][0]["code"], "NOT_CONFIGURED");
    assert_eq!(out["apps"][0]["diff"]["error"]["code"], "TIMEOUT");
    assert!(out["timeline"].as_array().unwrap().iter().any(|t| t["kind"] == "argo_sync"));

    let fake = changes_fake().on("argocd_list_apps", |_| Err(err("UNAUTHORIZED", "argo login failed")));
    let out = changes(&fake, json!({ "site": "CP", "env": "UAT" })).await;
    assert_eq!(out["parts"]["argocd_list_apps"]["error"]["code"], "UNAUTHORIZED");
    assert_eq!(fake.tools(), vec!["argocd_list_apps"]);
}

#[test]
fn since_takes_seconds_dates_and_spans() {
    assert_eq!(since_of(None, NOW).unwrap(), NOW - 86_400);
    assert_eq!(since_of(Some(&json!("90m")), NOW).unwrap(), NOW - 5_400);
    assert_eq!(since_of(Some(&json!("6h")), NOW).unwrap(), NOW - 21_600);
    assert_eq!(since_of(Some(&json!("7d")), NOW).unwrap(), NOW - 7 * 86_400);
    assert_eq!(since_of(Some(&json!("2026-12-01T00:00:00Z")), NOW).unwrap(), NOW - 43_200);
    assert_eq!(since_of(Some(&json!(NOW - 60)), NOW).unwrap(), NOW - 60);
    for bad in [json!("soon"), json!("0h"), json!("31d"), json!(NOW + 1), json!(true), json!("h")] {
        assert!(since_of(Some(&bad), NOW).is_err(), "{bad}");
    }
}

/// `changes_fake` whose history of `demo-old` never comes back; when `paced`, its read notes that a pace held it back
/// (as Argo CD's reads do on the AI's call).
struct LateHistory {
    fake: Fake,
    paced: bool,
}

#[async_trait]
impl Children for LateHistory {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        if tool == "argocd_history" && args["app"] == "demo-old" {
            if self.paced {
                crate::ai_bridge::mark_paced("读得慢", "read slowly");
            }
            std::future::pending::<()>().await;
        }
        self.fake.call(tool, args).await
    }
}

/// RECHECK N5 and N2: the answer comes back at the call's own time with what it has, says in the verdict what it lacks,
/// and a part cut by the time says the pace is why when the call was paced.
#[tokio::test(start_paused = true)]
async fn env_changes_out_of_time_answers_with_what_it_has_and_says_why() {
    for paced in [true, false] {
        let children = LateHistory { fake: changes_fake(), paced };
        let trace = Arc::new(crate::ai_bridge::Trace::default());
        let started = tokio::time::Instant::now();
        let out = crate::ai_bridge::TRACE.scope(trace, env_changes(json!({ "site": "CP", "env": "UAT" }), &children, &FakePlaces, NOW)).await.unwrap();
        assert!(started.elapsed() <= CHANGES_DEADLINE + std::time::Duration::from_secs(1), "{:?}", started.elapsed());
        let failed = &out["parts"]["argocd_history"]["failed"];
        assert_eq!(failed[0]["app"], "demo-old");
        let (zh, en) = (failed[0]["error"]["zh"].as_str().unwrap(), failed[0]["error"]["en"].as_str().unwrap());
        assert_eq!(failed[0]["error"]["code"], "TIMEOUT");
        assert!(zh.starts_with("这部分没在本次调用的时限内读完") && en.starts_with("this part did not finish within the call's time"), "{zh} / {en}");
        assert_eq!(zh.ends_with("读得慢") && en.ends_with("read slowly"), paced, "{zh} / {en}");
        // The other apps' changes are kept; the verdict says one app's history was not read in time.
        assert_eq!(out["apps"].as_array().unwrap().len(), 2);
        let verdict = (out["verdict"]["zh"].as_str().unwrap(), out["verdict"]["en"].as_str().unwrap());
        assert!(verdict.0.ends_with("另有 1 个应用的同步记录没在时限内读完，它们有没有变更未知"), "{}", verdict.0);
        assert!(verdict.1.ends_with(". 1 more app's sync history was not read in time, so whether it changed is unknown"), "{}", verdict.1);
    }
}

/// `triage_fake` whose pod read (held back by the pace), SLS and Grafana parts never come back; when `early`, the app's
/// read was held back too, before SLS and Grafana started.
struct LateTriage {
    fake: Fake,
    early: bool,
}

#[async_trait]
impl Children for LateTriage {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        if tool == "argocd_app" && self.early {
            crate::ai_bridge::mark_paced("读得慢", "read slowly");
        }
        if tool == "argocd_pod" {
            crate::ai_bridge::mark_paced("读得慢", "read slowly");
        }
        if matches!(tool, "argocd_pod" | "sls_pod_logs" | "grafana_pod_termination") {
            std::future::pending::<()>().await;
        }
        self.fake.call(tool, args).await
    }
}

/// RECHECK-2 n5: SLS and Grafana run beside the Argo CD reads. Cut by the call's time, they say the Argo CD pace is why
/// only when it held a read back before they started; the Argo CD part cut beside them always says it.
#[tokio::test(start_paused = true)]
async fn triage_blames_the_pace_only_for_parts_it_held_up() {
    let plain = ("这部分没在本次调用的时限内读完", "this part did not finish within the call's time");
    for early in [false, true] {
        let children = LateTriage { fake: triage_fake(), early };
        let trace = Arc::new(crate::ai_bridge::Trace::default());
        let args = json!({ "site": "CP", "env": "UAT", "app": "demo-orders", "pod": POD, "datasource_uid": "prom-1" });
        let out = crate::ai_bridge::TRACE.scope(trace, pod_triage(args, &children, &FakePlaces)).await.unwrap();
        let said = |part: &str| (out["parts"][part]["error"]["zh"].as_str().unwrap().to_owned(), out["parts"][part]["error"]["en"].as_str().unwrap().to_owned());
        for part in ["argocd_pod", "sls", "termination"] {
            assert_eq!(out["parts"][part]["error"]["code"], "TIMEOUT", "{part}: {}", out["parts"][part]);
        }
        assert_eq!(said("argocd_pod"), (format!("{}。读得慢", plain.0), format!("{}. read slowly", plain.1)), "early {early}");
        for part in ["sls", "termination"] {
            let want = if early { (format!("{}。读得慢", plain.0), format!("{}. read slowly", plain.1)) } else { (plain.0.to_owned(), plain.1.to_owned()) };
            assert_eq!(said(part), want, "{part}, early {early}");
        }
        assert_eq!(out["parts"]["events"]["status"], "ok", "the parts that came are kept");
    }
}
