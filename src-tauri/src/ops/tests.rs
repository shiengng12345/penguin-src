//! The AI path and the UI path of every Vault / Argo CD / Jenkins operation, against one fake server
//! that stands in all three systems: the check point comes first with the right permission row and
//! site × environment, a refusal sends nothing, the UI and the AI run the same operation, the console
//! follows as a bridge stream, and each call records its address status for Settings.
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::json;
use zeroize::Zeroizing;

use super::http::creds::SecretKind;
use super::http::mock::{serve, Mock, Req, Resp};
use super::tools::{self, call_tool, run, Gate, TOOLS};
use super::{argocd, grafana, jenkins, sls, vault, Places};
use crate::ai_bridge::{BridgeError, Capability, ConfirmSummary};
use crate::sites::Endpoint;

fn answer(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("").to_owned();
    // SLS (every call carries its API version): only GET is ever answered.
    if req.header("x-log-apiversion").is_some() {
        return match (req.method.as_str(), path.as_str()) {
            ("GET", "/") => Resp::json(200, json!({ "total": 1, "projects": [{ "projectName": "demo-project" }] })),
            ("GET", "/logstores") => Resp::json(200, json!({ "total": 1, "logstores": ["app-log"] })),
            ("GET", "/logstores/app-log/index") => Resp::json(200, json!({ "keys": { "level": { "type": "text" }, "requestId": { "type": "text" } } })),
            ("GET", "/logstores/app-log") if req.path.contains("type=histogram") => Resp::json(200, json!([{ "from": 1, "to": 2, "count": 3, "progress": "Complete" }])).with("x-log-progress", "Complete"),
            ("GET", "/logstores/app-log") if req.path.contains("type=context_log") => Resp::json(200, json!({ "logs": [], "progress": "Complete" })),
            ("GET", "/logstores/app-log") => Resp::json(200, json!([{ "__time__": "1", "level": "ERROR" }])).with("x-log-progress", "Complete"),
            _ => Resp::text(405, ""),
        };
    }
    let get = req.method == "GET";
    if path.starts_with("/v1/") {
        if path == "/v1/sys/internal/ui/mounts" {
            return Resp::json(200, json!({ "data": { "secret": { "FPMS-NT-V2/": { "type": "kv", "options": { "version": "2" } } } } }));
        }
        // vault_write's example creates auth/uat-new: it does not exist yet.
        if path.contains("/missing") || (get && path.ends_with("/data/auth/uat-new")) {
            return Resp::json(404, json!({ "errors": [] }));
        }
        if path.contains("/rejected") {
            return Resp::json(403, json!({ "errors": ["permission denied"] }));
        }
        if get && path.contains("/metadata/") && req.path.contains("list=true") {
            return Resp::json(200, json!({ "data": { "keys": ["uat", "uat-st"] } }));
        }
        if get && path.contains("/metadata/") {
            return Resp::json(200, json!({ "data": { "current_version": 12, "versions": { "12": { "created_time": "t", "deletion_time": "", "destroyed": false } } } }));
        }
        if get && path.contains("/data/") {
            return Resp::json(200, json!({ "data": { "data": { "DB_HOST": "pg-cp-uat.internal:5432", "SECRET_TOKEN": "current-secret-value" }, "metadata": { "version": 12, "created_time": "t", "deletion_time": "", "destroyed": false } } }));
        }
        if req.method == "POST" && path.contains("/data/") {
            return Resp::json(200, json!({ "data": { "version": 13 } }));
        }
        return Resp::text(204, "");
    }
    // Grafana (its API is under /api, Argo CD's under /api/v1).
    if path.starts_with("/api/") && !path.starts_with("/api/v1/") {
        return match (req.method.as_str(), path.as_str()) {
            ("GET", "/api/health") => Resp::json(200, json!({ "version": "11.2.0", "database": "ok" })),
            ("GET", "/api/datasources") => Resp::json(200, json!([{ "uid": "prom-uid", "name": "Prometheus", "type": "prometheus", "isDefault": true }])),
            ("GET", "/api/dashboards/uid/abc123") => Resp::json(200, json!({ "dashboard": {
                "uid": "abc123", "title": "Pods",
                "templating": { "list": [{ "name": "namespace", "type": "custom", "query": "fpms,ops", "current": { "value": "ops" } }] },
                "panels": [{ "id": 1, "type": "timeseries", "title": "Pod restarts", "targets": [{ "refId": "A", "expr": "restarts{namespace=\"$namespace\"}" }] }],
            }, "meta": { "folderTitle": "Ops" } })),
            ("GET", p) if p.ends_with("/values") => Resp::json(200, json!({ "status": "success", "data": ["fpms"] })),
            ("POST", "/api/ds/query") => Resp::json(200, json!({ "results": { "A": { "status": 200, "frames": [] } } })),
            ("GET", _) => Resp::json(200, json!([])),
            _ => Resp::text(405, ""),
        };
    }
    if path == "/api/v1/session" {
        return Resp::json(200, json!({ "token": "session-token" }));
    }
    if path.starts_with("/api/v1/applications") {
        let app = json!({ "metadata": { "name": "fpms-nt" }, "spec": {}, "status": { "health": { "status": "Healthy" }, "sync": { "status": "Synced" }, "history": [{ "id": 4, "revision": "abc" }] } });
        return match (req.method.as_str(), path.rsplit('/').next().unwrap_or("")) {
            ("GET", "applications") => Resp::json(200, json!({ "items": [app] })),
            ("GET", "resource-tree") => Resp::json(200, json!({ "nodes": [] })),
            ("GET", "managed-resources") => Resp::json(200, json!({ "items": [] })),
            ("GET", "logs") => Resp::text(200, &json!({ "result": { "content": "ready", "timeStamp": "t" } }).to_string()),
            ("DELETE", _) => Resp::json(200, json!({})),
            _ => Resp::json(200, app),
        };
    }
    // Jenkins.
    if path.ends_with("/logText/progressiveText") {
        let start: u64 = req.path.split("start=").nth(1).and_then(|s| s.parse().ok()).unwrap_or(0);
        return if start == 0 {
            Resp::text(200, "line one\n").with("X-Text-Size", "9").with("X-More-Data", "true")
        } else {
            Resp::text(200, "Finished: SUCCESS\n").with("X-Text-Size", "27").with("X-More-Data", "false")
        };
    }
    if path == "/queue/api/json" {
        return Resp::json(200, json!({ "items": [] }));
    }
    if path.ends_with("/api/json") {
        return Resp::json(200, json!({ "jobs": [{ "name": "FPMS_NT", "jobs": [] }], "builds": [], "property": [] }));
    }
    if req.method == "POST" {
        return Resp::text(201, "").with("Location", "http://x/queue/item/9/");
    }
    Resp::text(404, "")
}

struct FakePlaces {
    url: String,
    recorded: Mutex<Vec<(String, String, Endpoint, &'static str)>>,
    /// A database file of the test's own (jenkins_trigger's idempotency ledger); none: "not set".
    db: Option<std::path::PathBuf>,
    /// SLS regions stood in by mock servers (region, url); none: every region is the one mock.
    sls_regions: Vec<(&'static str, String)>,
}

impl FakePlaces {
    fn new(mock: &Mock) -> FakePlaces {
        FakePlaces { url: mock.url.clone(), recorded: Mutex::default(), db: None, sls_regions: Vec::new() }
    }
}

impl Places for FakePlaces {
    fn vault(&self, _site: &str, _env: &str) -> Result<vault::Target, BridgeError> {
        vault::Target::new(&self.url, Zeroizing::new("hvs.test".into()))
    }
    fn argocd(&self, _site: &str, _env: &str) -> Result<argocd::Target, BridgeError> {
        argocd::Target::new(&self.url, "admin".into(), Zeroizing::new("pw".into()))
    }
    fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
        jenkins::Target::new(&self.url, "dev".into(), Zeroizing::new("token".into()), SecretKind::Token)
    }
    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        grafana::Target::new(&self.url, Zeroizing::new("glsa_token".into()), None)
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        let regions: Vec<(&str, &str)> = self.sls_regions.iter().map(|(r, url)| (*r, url.as_str())).collect();
        Ok(sls::Target::at(&self.url, Some("sts-token"), None).with_test_regions(&regions))
    }
    fn address(&self, _site: &str, _env: &str, _kind: Endpoint) -> Option<String> {
        Some(self.url.clone())
    }
    fn record(&self, site: &str, env: &str, kind: Endpoint, _url: &str, status: &'static str) {
        self.recorded.lock().unwrap().push((site.into(), env.into(), kind, status));
    }
    fn db(&self) -> Result<rusqlite::Connection, BridgeError> {
        let path = self.db.as_ref().ok_or_else(|| BridgeError::new("NOT_CONFIGURED", "", "no test database", false))?;
        rusqlite::Connection::open(path).map_err(|e| BridgeError::internal(e.to_string()))
    }
}

/// What the gate was asked: capability id, site, env, and the dialog's summary.
type Asked = (String, Option<String>, Option<String>, ConfirmSummary);

#[derive(Default)]
struct FakeGate {
    deny: bool,
    asked: Mutex<Vec<Asked>>,
}

#[async_trait]
impl Gate for FakeGate {
    async fn check(&self, cap: &Capability, site: Option<&str>, env: Option<&str>, summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.asked.lock().unwrap().push((cap.id(), site.map(str::to_owned), env.map(str::to_owned), summary));
        if self.deny {
            Err(BridgeError::denied(cap))
        } else {
            Ok(())
        }
    }
    fn refuses(&self, _tool: &str, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.deny
    }
    fn owner_denies(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.deny
    }
}

/// Every tool by name with the permission row the owner's plan gives it.
const EXPECTED: &[(&str, &str, &str)] = &[
    ("vault_mounts", "vault.list", "allow"),
    ("vault_list", "vault.list", "allow"),
    ("vault_read", "vault.read_value", "deny"),
    ("vault_read_values", "vault.reveal_values", "ask"),
    ("vault_versions", "vault.list", "allow"),
    ("vault_write", "vault.write_value", "deny"),
    ("vault_patch", "vault.write_value", "deny"),
    ("vault_compare_keys", "vault.list", "allow"),
    ("argocd_list_apps", "argocd.read", "allow"),
    ("argocd_app", "argocd.read", "allow"),
    ("argocd_diff", "argocd.read", "allow"),
    ("argocd_history", "argocd.read", "allow"),
    ("argocd_pod", "argocd.read", "allow"),
    ("argocd_events", "argocd.read", "allow"),
    ("argocd_workload", "argocd.read", "allow"),
    ("argocd_logs", "argocd.read", "allow"),
    ("argocd_sync", "argocd.sync", "ask"),
    ("argocd_sync_resource", "argocd.sync", "ask"),
    ("argocd_restart", "argocd.restart", "ask"),
    ("argocd_restart_pod", "argocd.restart", "ask"),
    ("argocd_rollback", "argocd.rollback", "ask"),
    ("jenkins_list_jobs", "jenkins.read", "allow"),
    ("jenkins_builds", "jenkins.read", "allow"),
    ("jenkins_image_origin", "jenkins.read", "allow"),
    ("jenkins_console", "jenkins.read", "allow"),
    ("jenkins_queue", "jenkins.read", "allow"),
    ("jenkins_trigger", "jenkins.trigger", "ask"),
    ("jenkins_abort", "jenkins.abort", "ask"),
    ("grafana_health", "grafana.read", "allow"),
    ("grafana_alerts", "grafana.read", "allow"),
    ("grafana_search", "grafana.read", "allow"),
    ("grafana_dashboard", "grafana.read", "allow"),
    ("grafana_datasources", "grafana.read", "allow"),
    ("grafana_label_values", "grafana.read", "allow"),
    ("grafana_pod_termination", "grafana.read", "allow"),
    ("grafana_coverage", "grafana.read", "allow"),
    ("grafana_query", "grafana.read", "allow"),
    ("sls_projects", "sls.read", "allow"),
    ("sls_logstores", "sls.read", "allow"),
    ("sls_index", "sls.read", "allow"),
    ("sls_histogram", "sls.read", "allow"),
    ("sls_logs", "sls.read", "allow"),
    ("sls_field_values", "sls.read", "allow"),
    ("sls_context", "sls.read", "allow"),
    ("grafana_dashboard_read", "grafana.read", "allow"),
    ("grafana_compare", "grafana.read", "allow"),
    ("grafana_alert_summary", "grafana.read", "allow"),
    ("grafana_find_panels", "grafana.read", "allow"),
    ("grafana_panels", "grafana.read", "allow"),
    ("grafana_annotations", "grafana.read", "allow"),
    ("sls_find", "sls.read", "allow"),
    ("sls_validate_query", "sls.read", "allow"),
    ("sls_error_summary", "sls.read", "allow"),
    ("sls_patterns", "sls.read", "allow"),
    ("sls_compare", "sls.read", "allow"),
    ("sls_regions", "sls.read", "allow"),
    ("ops_investigate", "ops.investigate", "allow"),
    ("sls_pod_logs", "sls.read", "allow"),
];

#[test]
fn every_tool_has_the_planned_permission_row_and_a_valid_example() {
    assert_eq!(TOOLS.len(), EXPECTED.len());
    for (name, cap, default) in EXPECTED {
        let spec = tools::spec(name).unwrap_or_else(|| panic!("{name} is not a tool"));
        assert_eq!(spec.cap.id(), *cap, "{name}");
        assert_eq!(spec.cap.default.as_str(), *default, "{name}");
        assert_eq!(spec.cap.needs_site, !cap.starts_with("jenkins.") && !cap.starts_with("grafana.") && !cap.starts_with("sls.") && !cap.starts_with("ops."), "{name}");
        crate::ai_bridge::schema::validate(&(spec.schema)(), &(spec.example)()).unwrap_or_else(|e| panic!("{name}: {e}"));
        let schema = (spec.schema)();
        if name.starts_with("vault_") {
            assert_eq!(schema["required"].as_array().unwrap().contains(&json!("mount")), *name != "vault_mounts", "{name}: the mount is the caller's, never assumed");
            assert!(!schema.to_string().contains("FPMS") && !spec.description.contains("FPMS"), "{name}: no company mount in the tool text");
        }
    }
}

#[tokio::test]
async fn a_refused_ai_call_sends_nothing_that_changes_anything() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    for spec in TOOLS {
        let gate = FakeGate { deny: true, ..Default::default() };
        let before = mock.requests().len();
        let error = call_tool(spec.name, (spec.example)(), &gate, &places).await.unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED", "{}", spec.name);
        let sent = &mock.requests()[before..];
        // Not even vault_write's read for the dialog's diff: a refused write reads nothing with the owner's token.
        assert!(sent.is_empty(), "{} reached the server before its check: {sent:?}", spec.name);
        let asked = gate.asked.lock().unwrap();
        assert_eq!(asked[0].0, spec.cap.id(), "{}", spec.name);
    }
}

#[tokio::test]
async fn an_allowed_ai_call_runs_the_same_operation_as_the_ui() {
    let mock = serve(answer).await;
    // sls_pod_logs reads the place's SLS 日志 (CP × QAT).
    let places = FakePlaces { db: Some(sls_place_db(&[("demo-project", "app-log")])), ..FakePlaces::new(&mock) };
    for spec in TOOLS {
        // vault_patch reads, asks, then writes: its AI and UI runs are compared end to end against the fake Vault,
        // which keeps versions (vault::tests::patch_fake::the_ai_and_the_ui_run_the_same_patch); this mock does not.
        if spec.name == "vault_patch" {
            continue;
        }
        let gate = FakeGate::default();
        let args = (spec.example)();
        let mut ai = call_tool(spec.name, args.clone(), &gate, &places).await.unwrap_or_else(|e| panic!("{}: {e:?}", spec.name));
        let mut ui = run(spec.name, args, &places).await.unwrap_or_else(|e| panic!("{}: {e:?}", spec.name));
        // A now-relative window (grafana_query's now-1h) is read at each call's own moment.
        if spec.name == "grafana_query" {
            for v in [&mut ai, &mut ui] {
                v.as_object_mut().map(|o| o.remove("window"));
            }
        }
        // grafana_annotations names its now-relative window in none_found.conditions, read at each call's own moment too.
        if spec.name == "grafana_annotations" {
            for v in [&mut ai, &mut ui] {
                if let Some(c) = v.pointer_mut("/none_found/conditions").and_then(|c| c.as_object_mut()) {
                    c.remove("from");
                    c.remove("to");
                }
            }
        }
        // jenkins_console is bounded for an AI; vault_read gives an AI key names only (its own test below).
        if spec.name == "argocd_diff" && ui == json!([]) {
            // An empty diff tells an AI why (in_sync / not_found / past_end); the page keeps reading a list.
            assert_eq!(ai["why"], "in_sync", "{ai}");
        } else if !matches!(spec.name, "jenkins_console" | "vault_read") {
            assert_eq!(ai, ui, "{}", spec.name);
        }
        let asked = gate.asked.lock().unwrap();
        let site_ops = spec.cap.needs_site;
        // ops_investigate's children are asked for on their own rows (and Argo CD's with its site and env).
        for (_, site, env, _) in asked.iter().filter(|(cap, ..)| *cap == spec.cap.id()) {
            assert_eq!(site.is_some() && env.is_some(), site_ops, "{}: site and env are passed exactly for site operations", spec.name);
        }
    }
}

#[tokio::test]
async fn comparing_two_sites_needs_both_allowed_and_returns_no_value() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let args = json!({ "left": { "site": "CP", "env": "UAT" }, "right": { "site": "NP", "env": "UAT" }, "mount": "secret", "path": "auth/uat" });
    let result = call_tool("vault_compare_keys", args, &gate, &places).await.unwrap();
    let asked: Vec<_> = gate.asked.lock().unwrap().iter().map(|(c, s, e, _)| (c.clone(), s.clone(), e.clone())).collect();
    assert_eq!(asked, vec![
        ("vault.list".to_string(), Some("CP".to_string()), Some("UAT".to_string())),
        ("vault.list".to_string(), Some("NP".to_string()), Some("UAT".to_string())),
    ]);
    assert!(!result.to_string().contains("pg-cp-uat") && !result.to_string().contains("current-secret-value"));
    assert_eq!(result["inBoth"], json!(["DB_HOST", "SECRET_TOKEN"]));
}

#[tokio::test]
async fn comparing_reads_the_right_side_at_its_own_mount_and_path_and_gives_statuses_only() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let same = json!({ "left": { "site": "CP", "env": "UAT" }, "right": { "site": "CP", "env": "UAT" }, "mount": "secret", "path": "auth/uat" });
    let result = call_tool("vault_compare_keys", same, &gate, &places).await.unwrap();
    assert_eq!(result["fields"][0], json!({ "path": "DB_HOST", "status": "same" }));
    for args in [
        json!({ "left": { "site": "CP", "env": "UAT" }, "right": { "site": "NP", "env": "UAT" }, "mount": "secret", "path": "auth/uat", "right_path": "auth/missing" }),
        json!({ "left": { "site": "CP", "env": "UAT" }, "right": { "site": "NP", "env": "UAT" }, "mount": "secret", "path": "auth/uat", "right_mount": "missing-kv" }),
    ] {
        let result = call_tool("vault_compare_keys", args.clone(), &gate, &places).await.unwrap();
        assert_eq!((result["leftExists"].clone(), result["rightExists"].clone()), (json!(true), json!(false)), "{args}");
        assert!(result["fields"].as_array().unwrap().iter().all(|f| f["status"] == "left_only"), "{result}");
        assert!(!result.to_string().contains("pg-cp-uat") && !result.to_string().contains("current-secret-value"));
    }
}

#[tokio::test]
async fn an_ai_write_shows_the_owner_a_side_by_side_diff_and_returns_only_the_version() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let mut args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat", "data": { "DB_HOST": "pg-cp-uat.internal:5432", "DB_USER": "auth_svc", "SECRET_TOKEN": "new-secret-value" }, "cas": 12 });
    // Owner decision 2026-12-03 (Q1): an AI's vault_write only creates; an existing secret is changed with vault_patch.
    let refused = call_tool("vault_write", args.clone(), &gate, &places).await.unwrap_err();
    assert_eq!(refused.code, "INVALID_ARGS");
    assert!(refused.details.as_ref().unwrap()["fix"].as_str().unwrap().contains("vault_patch"), "{refused:?}");
    assert!(mock.requests().is_empty() && gate.asked.lock().unwrap().is_empty(), "refused before any read or dialog");
    // The owner's own save on the Vault page still writes a new version of an existing secret.
    assert_eq!(run("vault_write", args.clone(), &places).await.unwrap(), json!({ "version": 13 }));
    // cas 0 on a secret that exists: refused after one read, before any dialog (cas 0 could never land).
    args["cas"] = json!(0);
    let before = mock.requests().len();
    let refused = call_tool("vault_write", args.clone(), &gate, &places).await.unwrap_err();
    assert_eq!(refused.code, "INVALID_ARGS");
    assert!(refused.details.as_ref().unwrap()["fix"].as_str().unwrap().contains("vault_patch"), "{refused:?}");
    let sent: Vec<String> = mock.requests().into_iter().skip(before).map(|r| r.method).collect();
    assert_eq!(sent, ["GET"]);
    assert!(gate.asked.lock().unwrap().is_empty());

    // A new secret: asked with the new values in full, then created with cas 0.
    args["path"] = json!("auth/uat-new");
    let before = mock.requests().len();
    let result = call_tool("vault_write", args.clone(), &gate, &places).await.unwrap();
    assert_eq!(result, json!({ "version": 13 }));
    let asked = gate.asked.lock().unwrap();
    let (current, proposed) = asked[0].3.diff.clone().unwrap();
    assert!(current.is_empty() && proposed.contains("new-secret-value"));
    assert!(asked[0].3.payload_preview.is_empty(), "values sit only in the diff, which the audit never keeps");
    assert_eq!(asked[0].3.title, "修改 Vault 的值");
    assert_eq!(proposed, serde_json::to_string_pretty(&json!({ "DB_HOST": "pg-cp-uat.internal:5432", "DB_USER": "auth_svc", "SECRET_TOKEN": "new-secret-value" })).unwrap());
    let words = serde_json::to_string(asked[0].3.readable.as_ref().expect("vault_write is worded")).unwrap();
    assert!(words.contains("new-secret-value") && !words.contains("current-secret-value"), "values in full: {words}");
    // A create: every key is 新增 with its value in full, on the first screen; never "Penguin could not read the current
    // values" (the secret does not exist, so there is nothing to read).
    let create = asked[0].3.readable.as_ref().unwrap();
    assert_eq!(create.headline.zh, "在 CP UAT 新建 Vault 密钥 secret/auth/uat-new，3 个键");
    assert!(create.warnings.is_empty(), "{:?}", create.warnings);
    let first = crate::ai_bridge::readable::facts("vault_write", Some("CP"), Some("UAT"), &asked[0].3.cleaned());
    assert_eq!(first.strip.iter().map(|r| (r.raw_key.clone().unwrap(), r.change)).collect::<Vec<_>>(), ["DB_HOST", "DB_USER", "SECRET_TOKEN"].map(|k| (k.to_owned(), Some(crate::ai_bridge::readable::RowChange::Add))));
    assert!(first.strip.iter().any(|r| r.value == crate::ai_bridge::readable::ReadableValue::Change { before: None, after: Some("new-secret-value".into()) }));
    assert_eq!((first.object.value.zh.as_str(), first.action.value.zh.as_str()), ("secret/auth/uat-new", "新建 Vault 密钥"));
    crate::ai_bridge::readable::assert_fixture("vault-create", "vault_write", &asked[0].3);
    let posted = mock.requests().into_iter().skip(before).find(|r| r.method == "POST").unwrap();
    assert_eq!(posted.json()["options"]["cas"], json!(0));

    // The dialog contract fixture: the builder still words a whole replacement (current and new values in full).
    args["path"] = json!("auth/uat");
    let current = serde_json::to_string_pretty(&json!({ "DB_HOST": "pg-cp-uat.internal:5432", "SECRET_TOKEN": "current-secret-value" })).unwrap();
    let mut replacing = asked[0].3.clone();
    replacing.target = replacing.target.replace("auth/uat-new", "auth/uat");
    replacing.readable = Some(crate::ai_bridge::readable::vault_write(&args, &current));
    replacing.diff = Some((current, proposed));
    crate::ai_bridge::readable::assert_fixture("vault-write", "vault_write", &replacing);
}

#[tokio::test]
async fn the_ai_follows_a_jenkins_console_as_a_stream() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let opened = call_tool("jenkins_console", json!({ "job": "FPMS_NT/player-service-deploy", "build": 241, "follow": true }), &FakeGate::default(), &places).await.unwrap();
    let cursor = opened["cursor"].as_str().unwrap().to_owned();
    let mut text = String::new();
    let mut from = 0;
    for _ in 0..50 {
        let read = crate::ai_bridge::streams::read(&cursor, from, 100).unwrap();
        for item in &read.items {
            text.push_str(item["text"].as_str().unwrap());
        }
        from = read.next;
        if read.done {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
    }
    assert_eq!(text, "line one\nFinished: SUCCESS\n");
    // Without follow, one bounded chunk with the offset to read on from.
    let chunk = run("jenkins_console", json!({ "job": "FPMS_NT/player-service-deploy", "build": 241 }), &places).await.unwrap();
    assert_eq!((chunk["next"].clone(), chunk["more"].clone()), (json!(9), json!(true)));
}

#[tokio::test]
async fn ui_arguments_are_checked_like_the_ai_ones() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    for (name, args) in [
        ("vault_list", json!({ "site": "CP", "env": "UAT", "unexpected": 1 })),
        ("vault_list", json!({ "site": "C P", "env": "UAT" })),
        ("vault_read", json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "../sys" })),
        // No mount is assumed: one the caller does not name is refused, never filled in.
        ("vault_list", json!({ "site": "CP", "env": "UAT", "path": "auth" })),
        ("vault_read", json!({ "site": "CP", "env": "UAT", "mount": "  ", "path": "auth/uat" })),
        // The values tool checks the mount and the path the way vault_read does.
        ("vault_read_values", json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "../sys", "keys": ["A"] })),
        ("vault_read_values", json!({ "site": "CP", "env": "UAT", "mount": "  ", "path": "auth/uat", "keys": ["A"] })),
        ("vault_compare_keys", json!({ "left": { "site": "CP", "env": "UAT" }, "right": { "site": "NP", "env": "UAT" }, "path": "auth/uat" })),
        ("argocd_app", json!({ "site": "CP", "env": "QAT", "app": "Not A Name" })),
        ("jenkins_builds", json!({ "job": "a//b" })),
        ("jenkins_trigger", json!({ "job": "x", "parameters": { "A": { "nested": true } } })),
        ("grafana_dashboard", json!({ "uid": "../api/admin" })),
        ("grafana_label_values", json!({ "datasource_uid": "prom-uid", "label": "a/b" })),
        ("grafana_search", json!({ "query": "x", "unexpected": 1 })),
        ("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "line": 500 })),
        ("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "query": "* | delete from log" })),
        ("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "field": "level" })),
        ("sls_histogram", json!({ "project": "demo-project", "logstore": "app-log", "from": 5, "to": 4 })),
        ("sls_index", json!({ "project": "Demo", "logstore": "app-log" })),
        ("sls_index", json!({ "logstore": "app-log" })),
        ("sls_context", json!({ "project": "demo-project", "logstore": "app-log", "pack_id": "a-1", "pack_meta": "m", "back_lines": 101 })),
        ("sls_field_values", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2 })),
        ("sls_projects", json!({ "secret": "x" })),
    ] {
        assert_eq!(run(name, args.clone(), &places).await.unwrap_err().code, "INVALID_ARGS", "{name} {args}");
    }
    assert!(mock.requests().is_empty());
}

#[tokio::test]
async fn each_call_records_what_it_found_about_the_address() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    run("vault_list", json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth" }), &places).await.unwrap();
    run("vault_read", json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "missing/x" }), &places).await.unwrap();
    run("vault_read", json!({ "site": "NP", "env": "QAT", "mount": "secret", "path": "rejected/x" }), &places).await.unwrap_err();
    run("argocd_list_apps", json!({ "site": "CP", "env": "QAT" }), &places).await.unwrap();
    run("vault_read", json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "a/../b" }), &places).await.unwrap_err();
    let recorded: Vec<_> = places.recorded.lock().unwrap().iter().map(|(s, e, k, w)| (s.clone(), e.clone(), *k, *w)).collect();
    assert_eq!(recorded, vec![
        ("CP".into(), "UAT".into(), Endpoint::Vault, "ok"),
        ("CP".into(), "UAT".into(), Endpoint::Vault, "ok"),
        ("NP".into(), "QAT".into(), Endpoint::Vault, "credentials_rejected"),
        ("CP".into(), "QAT".into(), Endpoint::ArgoCd, "ok"),
    ]);
}

/// sls_logs pages on with nextCursor: the same search at the next offset, and a cursor never turns into another search.
#[tokio::test]
async fn sls_logs_pages_with_a_cursor_that_binds_the_search() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let first = call_tool("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600, "query": "level: ERROR", "line": 1, "reverse": true }), &gate, &places).await.unwrap();
    let cursor = first["nextCursor"].as_str().expect("a full page has a next cursor").to_owned();
    let second = call_tool("sls_logs", json!({ "cursor": cursor }), &gate, &places).await.unwrap();
    assert!(second["nextCursor"].is_string());
    let pages: Vec<(String, String)> = mock
        .requests()
        .iter()
        .map(|r| {
            let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(r.path.split_once('?').unwrap().1.as_bytes()).into_owned().collect();
            (format!("{} {} {} {} {}", q["from"], q["to"], q["query"], q["reverse"], q["line"]), q["offset"].clone())
        })
        .collect();
    assert_eq!(pages, vec![
        ("1700000000 1700003600 level: ERROR | with_pack_meta true 1".to_owned(), "0".to_owned()),
        ("1700000000 1700003600 level: ERROR | with_pack_meta true 1".to_owned(), "1".to_owned()),
    ]);
    // A page shorter than line has no next page.
    let last = run("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "line": 5 }), &places).await.unwrap();
    assert!(last.get("nextCursor").is_none());
    let before = mock.requests().len();
    for args in [json!({ "cursor": cursor, "query": "other" }), json!({ "cursor": cursor, "to": 1_700_009_999 }), json!({ "cursor": "not-a-cursor" }), json!({})] {
        assert_eq!(run("sls_logs", args.clone(), &places).await.unwrap_err().code, "INVALID_ARGS", "{args}");
    }
    assert_eq!(mock.requests().len(), before, "a bad cursor never reaches SLS");
}

/// CP UAT 2026-11-29: an SQL query with 3 result rows and page size 2 came back whole on page 1 with a cursor, and the
/// cursor's `offset` was refused by SLS. SQL pages with its own LIMIT offset,n; complete results carry no cursor.
#[tokio::test]
async fn sls_sql_results_page_by_their_own_limit_and_complete_ones_have_no_cursor() {
    let mock = serve(|req: &Req| {
        let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(req.path.split_once('?').map_or("", |p| p.1).as_bytes()).into_owned().collect();
        let query = q.get("query").cloned().unwrap_or_default();
        if !query.contains("select") {
            return Resp::json(404, json!({ "errorCode": "x", "errorMessage": "not this test" }));
        }
        // Like SLS: an analytic query takes no offset parameter.
        if q.get("offset").is_some_and(|o| o != "0") {
            return Resp::json(400, json!({ "errorCode": "ParameterInvalid", "errorMessage": "offset is not supported for sql" }));
        }
        let rows = vec![json!({ "status": "200", "n": "9" }), json!({ "status": "500", "n": "4" }), json!({ "status": "404", "n": "1" })];
        // The query's own LIMIT [offset,]n, as SQL applies it.
        let (skip, take) = match query.rsplit_once(" limit ") {
            Some((_, l)) => match l.split_once(',') {
                Some((o, n)) => (o.trim().parse().unwrap_or(0), n.trim().parse().unwrap_or(100)),
                None => (0, l.trim().parse().unwrap_or(100)),
            },
            None => (0usize, 100usize),
        };
        Resp::json(200, json!(rows.into_iter().skip(skip).take(take).collect::<Vec<_>>())).with("x-log-progress", "Complete")
    })
    .await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let sql = "* | select status, count(*) as n group by status order by n desc";
    let first = call_tool("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "query": sql, "line": 2 }), &gate, &places).await.unwrap();
    assert_eq!(first["logs"].as_array().unwrap().len(), 2, "{first}");
    let cursor = first["nextCursor"].as_str().expect("one row is left").to_owned();
    let second = call_tool("sls_logs", json!({ "cursor": cursor }), &gate, &places).await.unwrap();
    assert_eq!(second["logs"].as_array().unwrap().len(), 1, "{second}");
    assert!(second.get("nextCursor").is_none(), "complete: no cursor");
    // A query with its own LIMIT answers whole, without a cursor.
    let own = call_tool("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "query": format!("{sql} limit 3"), "line": 2 }), &gate, &places).await.unwrap();
    assert_eq!(own["logs"].as_array().unwrap().len(), 3);
    assert!(own.get("nextCursor").is_none());
    // CP UAT 2026-11-29 #39: the caller is told how to page such a query instead (LIMIT x,y).
    let repro = call_tool("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "query": format!("{sql} limit 0, 2"), "line": 2 }), &gate, &places).await.unwrap();
    assert!(repro.get("nextCursor").is_none(), "{repro}");
    assert!(repro["note"].as_str().is_some_and(|n| n.contains("LIMIT 2,2")), "{repro}");
    let last = call_tool("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "query": format!("{sql} limit 2, 2"), "line": 2 }), &gate, &places).await.unwrap();
    assert_eq!(last["logs"].as_array().unwrap().len(), 1);
    assert!(last.get("note").is_none(), "the last page: {last}");
}

/// A control that passed in CP UAT 2026-11-29 and must stay: 54 logs in 2 seconds (50 in the first), read 19 a page
/// by cursor, oldest first and newest first: 19 + 19 + 16, none twice, none missed.
#[tokio::test]
async fn sls_pages_through_logs_of_the_same_second_without_repeats_or_gaps() {
    let mock = serve(|req: &Req| {
        let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(req.path.split_once('?').map_or("", |p| p.1).as_bytes()).into_owned().collect();
        let (line, offset): (usize, usize) = (q["line"].parse().unwrap(), q["offset"].parse().unwrap());
        let mut all: Vec<serde_json::Value> = (0..54).map(|i| json!({ "__time__": (1_700_000_000 + i64::from(i >= 50)).to_string(), "__tag__:__pack_id__": format!("P-{i:02}"), "__pack_meta__": format!("0|M|{i}|0"), "n": i.to_string() })).collect();
        if q["reverse"] == "true" {
            all.reverse();
        }
        Resp::json(200, json!(all.into_iter().skip(offset).take(line).collect::<Vec<_>>())).with("x-log-progress", "Complete")
    })
    .await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    for reverse in [false, true] {
        let mut sizes = vec![];
        let mut seen: Vec<String> = vec![];
        let mut args = json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_000_002, "line": 19, "reverse": reverse });
        loop {
            let page = call_tool("sls_logs", args.clone(), &gate, &places).await.unwrap();
            let logs = page["logs"].as_array().unwrap();
            sizes.push(logs.len());
            seen.extend(logs.iter().map(|l| l["fields"]["n"].as_str().unwrap().to_owned()));
            match page["nextCursor"].as_str() {
                Some(c) => args = json!({ "cursor": c }),
                None => break,
            }
        }
        assert_eq!(sizes, vec![19, 19, 16], "reverse {reverse}");
        let mut want: Vec<String> = (0..54).map(|i: i32| i.to_string()).collect();
        if reverse {
            want.reverse();
        }
        assert_eq!(seen, want, "reverse {reverse}: none twice, none missed");
    }
}

/// jenkins_trigger with an idempotency key: the same key within 10 minutes answers the first receipt and builds once;
/// the key for another job is refused; a trigger without a key is unchanged.
#[tokio::test]
async fn a_jenkins_trigger_with_the_same_idempotency_key_builds_once() {
    let mock = serve(answer).await;
    let db = std::env::temp_dir().join(format!("pgjenkins-{}.sqlite3", uuid::Uuid::new_v4().simple()));
    let places = FakePlaces { db: Some(db.clone()), ..FakePlaces::new(&mock) };
    let gate = FakeGate::default();
    let args = json!({ "job": "FPMS_NT/player-service-deploy", "parameters": { "BRANCH": "main" }, "idempotency_key": "deploy-42" });
    let first = call_tool("jenkins_trigger", args.clone(), &gate, &places).await.unwrap();
    assert_eq!((first["queueId"].clone(), first["replayed"].clone()), (json!(9), json!(false)));
    let again = call_tool("jenkins_trigger", args, &gate, &places).await.unwrap();
    assert_eq!((again["queueId"].clone(), again["replayed"].clone()), (json!(9), json!(true)));
    let posts = || mock.requests().iter().filter(|r| r.method == "POST").count();
    assert_eq!(posts(), 1, "built once");
    assert_eq!(gate.asked.lock().unwrap().len(), 2, "each call still asks the owner (jenkins.trigger keeps ask)");
    let other = call_tool("jenkins_trigger", json!({ "job": "FPMS_NT/other", "idempotency_key": "deploy-42" }), &gate, &places).await.unwrap_err();
    assert_eq!(other.code, "CONFLICT");
    assert_eq!(run("jenkins_trigger", json!({ "job": "x", "idempotency_key": "has space" }), &places).await.unwrap_err().code, "INVALID_ARGS");
    // Without a key: a build every time, as before.
    run("jenkins_trigger", json!({ "job": "FPMS_NT/player-service-deploy" }), &places).await.unwrap();
    assert_eq!(posts(), 2);
    // An older receipt (over 10 minutes) no longer answers: the key builds again.
    rusqlite::Connection::open(&db).unwrap().execute("UPDATE jenkins_trigger_ledger SET created_at = created_at - 600001", []).unwrap();
    let later = run("jenkins_trigger", json!({ "job": "FPMS_NT/player-service-deploy", "parameters": { "BRANCH": "main" }, "idempotency_key": "deploy-42" }), &places).await.unwrap();
    assert_eq!((later["replayed"].clone(), posts()), (json!(false), 3));
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn in_tests_the_app_places_never_open_the_product_database() {
    let error = run("vault_list", json!({ "site": "CP", "env": "UAT", "mount": "secret" }), &super::AppPlaces).await.unwrap_err();
    assert_eq!(error.code, "NOT_CONFIGURED");
}

#[test]
fn a_credential_is_saved_only_for_the_address_the_owner_saw() {
    use super::commands::address_seen;
    // The same origin, written another way, or no address on either side: saved.
    assert!(address_seen(Some("http://vault.example"), Some("http://VAULT.example:80/")).is_ok());
    assert!(address_seen(None, None).is_ok());
    assert!(address_seen(None, Some("  ")).is_ok());
    // The AI moved the address while the form was open, or set one the form never showed: refused.
    for (now, shown) in [(Some("http://evil.example"), Some("http://vault.example")), (Some("http://vault.example"), None), (None, Some("http://vault.example"))] {
        let refused = address_seen(now, shown).unwrap_err();
        assert_eq!(refused.code, "ADDRESS_CHANGED", "{now:?} / {shown:?}");
        assert!(refused.message_zh.contains("凭据没有保存"), "{}", refused.message_zh);
    }
}

/// SLS through the AI: read only (one capability, Allow), the AccessKey and STS token never in an answer, and every
/// request a GET.
#[tokio::test]
async fn sls_tools_only_read_and_never_return_the_access_key() {
    let mock = serve(answer).await;
    let places = FakePlaces { db: Some(sls_place_db(&[("demo-project", "app-log")])), ..FakePlaces::new(&mock) };
    for spec in TOOLS.iter().filter(|s| s.name.starts_with("sls_")) {
        assert_eq!(spec.cap.id(), "sls.read", "{}", spec.name);
        let gate = FakeGate::default();
        let result = call_tool(spec.name, (spec.example)(), &gate, &places).await.unwrap_or_else(|e| panic!("{}: {e:?}", spec.name));
        let text = result.to_string();
        for secret in ["test-key-secret", "test-key-id", "sts-token"] {
            assert!(!text.contains(secret), "{}: {secret} in {text}", spec.name);
        }
        assert_eq!(gate.asked.lock().unwrap()[0].3.title, "查看 SLS 日志");
    }
    let sent = mock.requests();
    assert!(sent.len() >= 12, "{}", sent.len());
    assert!(sent.iter().all(|r| r.method == "GET" && r.body.is_empty()), "{sent:?}");
}

/// A test database with CP × QAT's SLS 日志 set (and CP × UAT left empty).
fn sls_place_db(stores: &[(&str, &str)]) -> std::path::PathBuf {
    let path = std::env::temp_dir().join(format!("pgsls-{}.sqlite3", uuid::Uuid::new_v4().simple()));
    let mut conn = rusqlite::Connection::open(&path).unwrap();
    crate::db::apply_schema(&conn).unwrap();
    crate::sites::upsert_site(&mut conn, "CP", None).unwrap();
    for env in ["QAT", "UAT"] {
        crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: "CP".into(), env: env.into(), ..Default::default() }).unwrap();
    }
    let list: Vec<crate::sites::SiteSlsLogstore> = stores.iter().map(|(p, l)| crate::sites::SiteSlsLogstore { project: (*p).into(), logstore: (*l).into(), region: None }).collect();
    crate::sites::add_sls_logstores(&mut conn, "CP", "QAT", &list).unwrap();
    path
}

/// sls_find and sls_error_summary by site and environment: with no logstore they read the logstores Settings ›
/// 站点与环境 sets there, in the owner's order, at most three (the rest named as skipped); one that fails says why and
/// the others still answer. A logstore named with site and env takes its project from there.
#[tokio::test]
async fn sls_find_and_error_summary_read_a_site_environments_logstores() {
    let mock = serve(answer).await;
    let db = sls_place_db(&[("qat-logs", "app-log"), ("other-logs", "app-log"), ("third-logs", "bare"), ("fourth-logs", "app-log")]);
    let places = FakePlaces { db: Some(db.clone()), ..FakePlaces::new(&mock) };
    let gate = FakeGate::default();
    let window = json!({ "from": 1_700_000_000, "to": 1_700_003_600 });
    let with = |extra: serde_json::Value| {
        let mut args = window.clone();
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        args
    };
    for (tool, extra) in [("sls_find", json!({ "site": "cp", "env": "qat", "id": "req-42" })), ("sls_error_summary", json!({ "site": "cp", "env": "qat" }))] {
        let out = call_tool(tool, with(extra), &gate, &places).await.unwrap_or_else(|e| panic!("{tool}: {e:?}"));
        assert_eq!((out["site"].clone(), out["env"].clone()), (json!("CP"), json!("QAT")), "{tool}: {out}");
        let read: Vec<String> = out["logstores"].as_array().unwrap().iter().map(|one| format!("{}/{}", one["project"].as_str().unwrap(), one["logstore"].as_str().unwrap())).collect();
        assert_eq!(read, ["qat-logs/app-log", "other-logs/app-log", "third-logs/bare"], "{tool}: the owner's order, three at most");
        assert!(out["logstores"][0]["result"].is_object() && out["logstores"][0].get("error").is_none(), "{tool}: {out}");
        assert!(out["logstores"][2]["error"]["code"].as_str().is_some(), "{tool}: one that fails says why: {out}");
        assert_eq!(out["skipped"], json!([{ "project": "fourth-logs", "logstore": "app-log" }]), "{tool}");
    }
    // Every call still asked under SLS's own row (read, no per-site row).
    assert!(gate.asked.lock().unwrap().iter().all(|(cap, site, env, _)| cap == "sls.read" && site.is_none() && env.is_none()));
    // A logstore named with site and env: its project comes from the place's list; one not there falls back as before.
    let one = run("sls_find", with(json!({ "site": "CP", "env": "QAT", "logstore": "app-log", "id": "req-42" })), &places).await.unwrap();
    assert!(one.get("logstores").is_none(), "one logstore: the tool's own answer");
    // Refused before SLS is asked: no logstore and no place, half a place, a place with nothing set, a bad place.
    let before = mock.requests().len();
    for (tool, args) in [
        ("sls_find", with(json!({ "id": "x" }))),
        ("sls_error_summary", with(json!({}))),
        ("sls_find", with(json!({ "site": "CP", "id": "x" }))),
        ("sls_error_summary", with(json!({ "site": "../x", "env": "QAT" }))),
    ] {
        let error = run(tool, args.clone(), &places).await.unwrap_err();
        assert_eq!(error.code, "INVALID_ARGS", "{tool} {args}");
    }
    // A place that is not there, or has nothing set, is not found (linkage item 2), not a bad argument.
    for args in [with(json!({ "site": "CP", "env": "UAT" })), with(json!({ "site": "CP", "env": "NOPE" }))] {
        assert_eq!(run("sls_error_summary", args.clone(), &places).await.unwrap_err().code, "NOT_FOUND", "{args}");
    }
    let empty = run("sls_error_summary", with(json!({ "site": "CP", "env": "UAT" })), &places).await.unwrap_err();
    assert!(empty.message_en.contains("CP · UAT") && empty.message_zh.contains("去设置"), "{empty:?}");
    assert_eq!(mock.requests().len(), before, "nothing reached SLS");
    let _ = std::fs::remove_file(&db);
}

/// A place's logstore keeps the region Settings › 站点与环境 stores for it (named on its own too), so it is read at that
/// region's SLS (`sls::Target::elsewhere`); a place's logstores are read at once, not one after another.
#[tokio::test]
async fn a_places_logstores_keep_their_region_and_are_read_at_once() {
    let path = sls_place_db(&[("bare-logs", "bare")]);
    {
        let mut conn = rusqlite::Connection::open(&path).unwrap();
        let one = |p: &str, l: &str, r: Option<&str>| crate::sites::SiteSlsLogstore { project: p.into(), logstore: l.into(), region: r.map(str::to_owned) };
        crate::sites::set_sls_logstores(&mut conn, "CP", "QAT", &[one("qat-logs", "app-log", Some("ap-southeast-1")), one("us-logs", "app-log", Some("us-west-1")), one("bare-logs", "bare", None)]).unwrap();
    }
    let mock = serve(answer).await;
    let places = FakePlaces { db: Some(path.clone()), ..FakePlaces::new(&mock) };
    let (_, named) = tools::place_stores(&places, Some("us-logs"), Some("app-log"), Some("CP"), Some("QAT")).unwrap();
    assert_eq!(named[0].region.as_deref(), Some("us-west-1"), "named with its project: that entry's region");
    let (_, named) = tools::place_stores(&places, None, Some("bare"), Some("CP"), Some("QAT")).unwrap();
    assert_eq!((named[0].project.as_str(), named[0].region.as_deref()), ("bare-logs", None));
    let (place, listed) = tools::place_stores(&places, None, None, Some("CP"), Some("QAT")).unwrap();
    let started = std::time::Instant::now();
    let out = tools::over_place(place.unwrap(), listed, (1_700_000_000, 1_700_003_600), |one: crate::sites::SiteSlsLogstore| async move {
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
        Ok(json!({ "read": one.logstore }))
    })
    .await
    .unwrap();
    assert!(started.elapsed() < std::time::Duration::from_millis(1000), "three reads at once, not 1.2 s one after another: {:?}", started.elapsed());
    let regions: Vec<serde_json::Value> = out["logstores"].as_array().unwrap().iter().map(|one| one["region"].clone()).collect();
    assert_eq!(regions, [json!("ap-southeast-1"), json!("us-west-1"), serde_json::Value::Null]);
    let _ = std::fs::remove_file(&path);
}

/// Owner decision 2026-11-28: a place's logstores in different regions are each read in their own region (none is
/// skipped as "another region"): sls_find and sls_error_summary over a place reach both regions' SLS.
#[tokio::test]
async fn a_place_with_logstores_in_two_regions_reads_each_in_its_own() {
    let path = sls_place_db(&[("one-logs", "app-log")]);
    {
        let mut conn = rusqlite::Connection::open(&path).unwrap();
        let one = |p: &str, r: &str| crate::sites::SiteSlsLogstore { project: p.into(), logstore: "app-log".into(), region: Some(r.into()) };
        crate::sites::set_sls_logstores(&mut conn, "CP", "QAT", &[one("one-logs", "zz-place-one"), one("two-logs", "zz-place-two")]).unwrap();
    }
    let (first, second) = (serve(answer).await, serve(answer).await);
    // Connected to the first region (its mock); the second region is another server.
    let places = FakePlaces { db: Some(path.clone()), sls_regions: vec![("zz-place-one", first.url.clone()), ("zz-place-two", second.url.clone())], ..FakePlaces::new(&first) };
    let window = json!({ "from": 1_700_000_000, "to": 1_700_003_600, "site": "CP", "env": "QAT" });
    for (tool, extra) in [("sls_find", json!({ "id": "req-42" })), ("sls_error_summary", json!({}))] {
        let (before_one, before_two) = (first.requests().len(), second.requests().len());
        let mut args = window.clone();
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        let out = run(tool, args, &places).await.unwrap_or_else(|e| panic!("{tool}: {e:?}"));
        let each = out["logstores"].as_array().unwrap();
        assert_eq!(each.len(), 2, "{tool}: both read, none skipped: {out}");
        assert!(each.iter().all(|one| one.get("error").is_none() && one["result"].is_object()), "{tool}: {out}");
        assert_eq!((each[0]["region"].as_str(), each[1]["region"].as_str()), (Some("zz-place-one"), Some("zz-place-two")));
        assert_eq!(out["skipped"], json!([]), "{tool}");
        assert!(first.requests().len() > before_one && second.requests().len() > before_two, "{tool}: each region's SLS was asked");
    }
    let _ = std::fs::remove_file(&path);
}

#[test]
fn sls_owner_settings_are_refused_inside_an_ai_call() {
    use crate::ai_bridge::{CallContext, CALL};
    let ctx = std::sync::Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let refused = CALL.sync_scope(ctx, || {
        (
            super::commands::sls_settings_get().unwrap_err().code,
            super::commands::sls_settings_set(None).unwrap_err().code,
            super::commands::sls_credential_set("id".into(), "secret".into(), None, None).unwrap_err().code,
        )
    });
    assert_eq!(refused, ("OWNER_ONLY".to_string(), "OWNER_ONLY".to_string(), "OWNER_ONLY".to_string()));
}


// --- ops_investigate ------------------------------------------------------------------------------------------

/// The generic mock, with an app that deployed and has a sick pod in the window, and Jenkins builds in and out of it.
fn investigated(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("").to_owned();
    if path == "/api/v1/applications/fpms-nt" {
        return Resp::json(200, json!({ "metadata": { "name": "fpms-nt" }, "spec": { "destination": { "namespace": "fpms" } }, "status": {
            "health": { "status": "Degraded" }, "sync": { "status": "OutOfSync" },
            // CP UAT 2026-11-29's shape: three Deployments unhealthy, three other resources out of sync.
            "resources": [
                { "kind": "Deployment", "name": "auth-apiserver", "namespace": "fpms", "status": "Synced", "health": { "status": "Degraded", "message": "Deployment does not have minimum availability." } },
                { "kind": "Deployment", "name": "cms-api", "namespace": "fpms", "status": "Synced", "health": { "status": "Degraded" } },
                { "kind": "Deployment", "name": "cms-worker", "namespace": "fpms", "status": "Synced", "health": { "status": "Degraded" } },
                { "kind": "ConfigMap", "name": "cms-config", "namespace": "fpms", "status": "OutOfSync" },
                { "kind": "Service", "name": "cms-api", "namespace": "fpms", "status": "OutOfSync", "health": { "status": "Healthy" } },
                { "kind": "Ingress", "name": "cms-web", "namespace": "fpms", "status": "OutOfSync", "health": { "status": "Healthy" } },
            ],
            "history": [
                { "id": 3, "revision": "old", "deployedAt": "2023-11-14T20:00:00Z" },
                { "id": 4, "revision": "eec65eb9f0", "deployedAt": "2023-11-14T22:30:00Z" },
            ],
        } }));
    }
    if path == "/api/v1/applications/fpms-nt/resource-tree" {
        return Resp::json(200, json!({ "nodes": [
            { "uid": "a1a1-0001", "kind": "Pod", "name": "api-1", "namespace": "fpms", "health": { "status": "Degraded" }, "images": ["registry.example.invalid/fpms-nt:main__20231114-2230-00"] },
            { "uid": "a2a2-0002", "kind": "Pod", "name": "api-2", "namespace": "fpms", "health": { "status": "Healthy" } },
            { "uid": "a3a3-0003", "kind": "Pod", "name": "api-3", "namespace": "fpms", "health": { "status": "Degraded" } },
            // Made days after the window (CP UAT 2026-11-29: a pod created 11-20 listed for an 11-19 incident).
            { "uid": "a0a0-0000", "kind": "Pod", "name": "api-0-late", "namespace": "fpms", "health": { "status": "Degraded" }, "createdAt": "2023-11-20T15:13:00Z" },
        ] }));
    }
    // Like the CP UAT Argo CD: a pod's events need its uid (HTTP 400 without); api-3's cannot be read at all.
    if path == "/api/v1/applications/fpms-nt/events" && !req.path.contains("resourceUID=") {
        return Resp::json(400, json!({ "error": "resourceUID is required", "message": "resourceUID is required" }));
    }
    if path == "/api/v1/applications/fpms-nt/events" && req.path.contains("resourceUID=a3a3-0003") {
        return Resp::json(503, json!({ "message": "the cluster did not answer" }));
    }
    if path == "/api/v1/applications/fpms-nt/events" {
        return Resp::json(200, json!({ "items": [
            { "type": "Warning", "reason": "BackOff", "message": "Back-off restarting failed container", "count": 7, "firstTimestamp": "2023-11-14T22:35:00Z", "lastTimestamp": "2023-11-14T22:50:00Z" },
            { "type": "Normal", "reason": "Pulled", "message": "old", "count": 1, "firstTimestamp": "2023-11-13T00:00:00Z", "lastTimestamp": "2023-11-13T00:00:00Z" },
        ] }));
    }
    // #241 pushed the manifest commit Argo CD synced (eec65eb); #239's console pushed nothing.
    if path.ends_with("/241/logText/progressiveText") {
        let text = include_str!("jenkins/testdata/console-deploy.txt");
        return Resp::text(200, text).with("X-Text-Size", &text.len().to_string()).with("X-More-Data", "false");
    }
    if path.ends_with("/239/logText/progressiveText") {
        return Resp::text(200, "Started\nFinished: SUCCESS\n").with("X-Text-Size", "25").with("X-More-Data", "false");
    }
    if path.ends_with("/api/json") && path.contains("/job/") {
        return Resp::json(200, json!({ "fullName": "FPMS_NT/player-service-deploy", "property": [], "builds": [
            // Same time, another namespace (CP UAT 2026-11-29: #24584 deployed to highfive): not the cause.
            { "number": 243, "result": "SUCCESS", "building": false, "timestamp": 1_700_002_000_000i64, "duration": 60_000, "actions": [{ "parameters": [{ "name": "Environment", "value": "highfive" }, { "name": "Services", "value": "fpms-nt-rollout," }] }] },
            // Same time, nothing says what it deployed.
            { "number": 242, "result": "SUCCESS", "building": false, "timestamp": 1_700_001_500_000i64, "duration": 60_000, "actions": [] },
            { "number": 241, "result": "FAILURE", "building": false, "timestamp": 1_700_001_000_000i64, "duration": 90_000, "actions": [{ "causes": [{ "userName": "dev" }] }, { "parameters": [{ "name": "Environment", "value": "fpms" }, { "name": "Services", "value": "fpms-nt-rollout," }, { "name": "Branch", "value": "main," }] }] },
            // Started before the window and still running in it (CP UAT 2026-11-29: #1640 ran 11:57–12:12, asked 12:00–12:05).
            { "number": 239, "result": "SUCCESS", "building": false, "timestamp": 1_699_999_500_000i64, "duration": 900_000, "actions": [{ "parameters": [{ "name": "Environment", "value": "fpms" }, { "name": "Services", "value": "fpms-nt-rollout," }] }] },
            { "number": 240, "result": "SUCCESS", "building": false, "timestamp": 1_699_000_000_000i64, "duration": 60_000, "actions": [] },
        ] }));
    }
    answer(req)
}

struct InvestigatePlaces(FakePlaces);

impl Places for InvestigatePlaces {
    fn vault(&self, site: &str, env: &str) -> Result<vault::Target, BridgeError> {
        self.0.vault(site, env)
    }
    fn argocd(&self, site: &str, env: &str) -> Result<argocd::Target, BridgeError> {
        self.0.argocd(site, env)
    }
    fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
        self.0.jenkins()
    }
    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        self.0.grafana()
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        self.0.sls()
    }
    fn address(&self, site: &str, env: &str, kind: Endpoint) -> Option<String> {
        self.0.address(site, env, kind)
    }
    fn record(&self, site: &str, env: &str, kind: Endpoint, url: &str, status: &'static str) {
        self.0.record(site, env, kind, url, status)
    }
    fn jenkins_address(&self) -> Option<String> {
        Some(self.0.url.clone())
    }
    fn db(&self) -> Result<rusqlite::Connection, BridgeError> {
        self.0.db()
    }
}

/// Refuses the rows named in `deny`, allows the rest.
#[derive(Default)]
struct RowGate {
    deny: Vec<&'static str>,
    asked: Mutex<Vec<Row>>,
}

/// A capability id, site and env the gate was asked about.
type Row = (String, Option<String>, Option<String>);

#[async_trait]
impl Gate for RowGate {
    async fn check(&self, cap: &Capability, site: Option<&str>, env: Option<&str>, _summary: ConfirmSummary) -> Result<(), BridgeError> {
        self.asked.lock().unwrap().push((cap.id(), site.map(str::to_owned), env.map(str::to_owned)));
        if self.deny.contains(&cap.id().as_str()) {
            Err(BridgeError::denied(cap))
        } else {
            Ok(())
        }
    }
    fn refuses(&self, _tool: &str, cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.deny.contains(&cap.id().as_str())
    }
    fn owner_denies(&self, cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        self.deny.contains(&cap.id().as_str())
    }
}

fn grafana_sls_args() -> serde_json::Value {
    json!({ "service": "fpms-nt", "from": 1_700_000_000, "to": 1_700_003_600, "grafana_uid": "abc123", "sls": { "project": "demo-project", "logstore": "app-log" } })
}

fn argo_jenkins_args() -> serde_json::Value {
    json!({ "service": "fpms-nt", "site": "CP", "env": "QAT", "from": 1_700_000_000, "to": 1_700_003_600, "argo_app": "fpms-nt", "jenkins_job": "FPMS_NT/player-service-deploy" })
}

#[tokio::test]
async fn an_investigation_checks_each_child_on_its_own_row_and_bundles_bounded_evidence() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    let cp = || (Some("CP".to_owned()), Some("QAT".to_owned()));
    let mut bundles = vec![];
    for (args, rows) in [
        (grafana_sls_args(), vec![("grafana.read".to_owned(), None, None), ("sls.read".into(), None, None)]),
        (argo_jenkins_args(), vec![("argocd.read".to_owned(), cp().0, cp().1), ("argocd.read".into(), cp().0, cp().1), ("argocd.read".into(), cp().0, cp().1), ("jenkins.read".into(), None, None), ("jenkins.read".into(), None, None)]),
    ] {
        let gate = RowGate::default();
        let bundle = call_tool("ops_investigate", args.clone(), &gate, &places).await.unwrap();
        let mut asked = gate.asked.lock().unwrap().clone();
        assert_eq!(asked.remove(0), ("ops.investigate".into(), None, None), "the bundle's own row first");
        asked.sort();
        assert_eq!(asked, rows, "each child on its own row, and only the sources named");
        // The UI's command gathers the same bundle.
        assert_eq!(run("ops_investigate", args, &places).await.unwrap(), bundle);
        bundles.push(bundle);
    }
    let (first, second) = (&bundles[0], &bundles[1]);
    for bundle in &bundles {
        assert!(bundle.get("scope").is_none() && bundle.get("note").is_none(), "no scope, no note: {bundle}");
    }
    let s = &first["sections"];
    assert_eq!(s.as_object().unwrap().keys().collect::<Vec<_>>(), ["grafana", "sls"], "only the sources named");
    for name in ["grafana", "sls"] {
        assert_eq!(s[name]["status"], json!("ok"), "{name}: {}", s[name]);
        assert!(s[name].get("environment").is_none(), "{name}: read with no site or env");
        assert!(s[name]["items"].as_array().unwrap().len() <= 10);
    }
    assert_eq!(first["window"], json!({ "from": "2023-11-14T22:13:20Z", "to": "2023-11-14T23:13:20Z" }));
    assert_eq!(s["grafana"]["items"][0]["title"], json!("Pod restarts"));
    assert!(s["grafana"]["link"].as_str().unwrap().contains("/d/abc123?from=1700000000000&to=1700003600000"));
    let s = &second["sections"];
    assert_eq!(s.as_object().unwrap().keys().collect::<Vec<_>>(), ["argocd", "jenkins"], "only the sources named");
    assert_eq!((s["argocd"]["environment"].clone(), s["jenkins"].get("environment")), (json!("CP/QAT"), None));
    let argo = s["argocd"]["items"].as_array().unwrap();
    assert_eq!(argo[0], json!({ "kind": "deploy", "at": "2023-11-14T22:30:00Z", "id": 4, "revision": "eec65eb9f0" }), "only the deploy in the window");
    assert_eq!((argo[1]["kind"].clone(), argo[1]["pod"].clone(), argo[1]["reason"].clone()), (json!("event"), json!("api-1"), json!("BackOff")), "events read with the pod's uid from the tree");
    // Events that cannot be read are said so, with why: never left out silently.
    assert_eq!((argo[2]["kind"].clone(), argo[2]["pod"].clone()), (json!("event_error"), json!("api-3")), "{}", argo[2]);
    assert!(argo[2]["zh"].as_str().unwrap().starts_with("事件未取得：") && argo[2]["en"].as_str().unwrap().starts_with("events not fetched: "), "{}", argo[2]);
    assert!(argo[2]["en"].as_str().unwrap().contains("503"), "{}", argo[2]);
    // With its code, as every error carries one (an expired platform token says PLATFORM_TOKEN_EXPIRED here).
    assert_eq!(argo[2]["code"], json!("SERVER_ERROR"), "{}", argo[2]);
    assert_eq!(argo.len(), 3, "the old event, the healthy pod and the pod made after the window are left out");
    assert!(argo.iter().all(|i| i["pod"] != json!("api-0-late")), "{argo:?}");
    assert_eq!(s["argocd"]["skipped"]["zh"], json!("1 个 Pod 是事后才创建的，已略过"), "{}", s["argocd"]);
    // The window's records apart from how the app stands now.
    assert_eq!((s["argocd"]["items_are"]["zh"].clone(), s["argocd"]["now"]["zh"].clone()), (json!("事故时段的记录"), json!("现在的状态")));
    // The same complete verdict argocd_app gives the AI: every unhealthy and out-of-sync resource.
    let verdict = &s["argocd"]["now"]["verdict"];
    assert!(verdict["zh"].as_str().unwrap().starts_with("3 个部署异常，3 个资源未同步"), "{verdict}");
    for name in ["auth-apiserver", "cms-api", "cms-worker", "cms-config", "cms-web"] {
        assert!(verdict["zh"].as_str().unwrap().contains(name) && verdict["en"].as_str().unwrap().contains(name), "{name}: {verdict}");
    }
    assert_eq!(s["argocd"]["link"], json!(format!("{}/applications/fpms-nt", mock.url)));
    let builds = s["jenkins"]["items"].as_array().unwrap();
    // Builds matched by namespace, service and image tag come first; the ones only the time links come after, labelled.
    assert_eq!(builds.iter().map(|b| (b["number"].as_u64().unwrap(), b["related"].as_str().unwrap())).collect::<Vec<_>>(), vec![(241, "confirmed"), (239, "confirmed"), (243, "same_time"), (242, "same_time")], "{builds:?}");
    // Start and end in Malaysia time.
    assert_eq!((builds[0]["start_myt"].clone(), builds[0]["end_myt"].clone()), (json!("2023-11-15 06:30:00 MYT"), json!("2023-11-15 06:31:30 MYT")));
    assert_eq!(builds[1]["start_myt"], json!("2023-11-15 06:05:00 MYT"));
    assert_eq!((builds[0]["number"].clone(), builds[0]["result"].clone(), builds[0]["duration_s"].clone()), (json!(241), json!("FAILURE"), json!(90)));
    assert_eq!(builds[0]["matched_by"], json!(["namespace", "service", "image_tag"]));
    // What the confirmed builds deployed, from their consoles, checked against Argo CD's sync history.
    assert_eq!(builds[0]["deploy"]["deploy"]["gitops_commit"], json!("eec65eb"), "{}", builds[0]);
    assert_eq!((builds[0]["deployed"]["state"].clone(), builds[0]["deployed"]["zh"].clone()), (json!("deployed"), json!("已部署（Argo 同步记录里有 eec65eb）")));
    assert_eq!(builds[1]["deployed"]["state"], json!("no_push_found"), "{}", builds[1]);
    assert!(builds[2].get("deploy").is_none(), "a same-time build's console is not read");
    assert!(builds[0].get("label_zh").is_none());
    for b in &builds[2..] {
        assert_eq!((b["label_zh"].clone(), b["label_en"].clone()), (json!("同时间构建，尚未确认相关"), json!("same-time build, not confirmed related")), "{b}");
    }
    assert_eq!(builds[2]["deploys_to"], json!(["highfive"]), "{}", builds[2]);
    assert_eq!(builds[0]["link"], json!(format!("{}/job/FPMS_NT/job/player-service-deploy/241/", mock.url)));
    for bundle in &bundles {
        let text = bundle.to_string();
        for secret in ["glsa_token", "sts-token", "session-token", "hvs.test", "test-key-secret"] {
            assert!(!text.contains(secret), "{secret} in {text}");
        }
        assert!(text.len() < 2 * 1024 * 1024);
    }
}

#[tokio::test]
async fn a_refused_or_failing_child_is_its_sections_error_and_the_rest_still_comes_back() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    let gate = RowGate { deny: vec!["sls.read"], ..Default::default() };
    let mut args = grafana_sls_args();
    args["grafana_uid"] = json!("missing-board");
    let bundle = call_tool("ops_investigate", args, &gate, &places).await.unwrap();
    let s = &bundle["sections"];
    assert_eq!((s["sls"]["status"].clone(), s["sls"]["error"]["code"].clone()), (json!("error"), json!("PERMISSION_DENIED")));
    assert_eq!(s["grafana"]["status"], json!("error"));
    let gate = RowGate { deny: vec!["jenkins.read"], ..Default::default() };
    let bundle = call_tool("ops_investigate", argo_jenkins_args(), &gate, &places).await.unwrap();
    assert_eq!((bundle["sections"]["argocd"]["status"].clone(), bundle["sections"]["jenkins"]["status"].clone()), (json!("ok"), json!("error")));
    // Only what is named is read.
    let only = call_tool("ops_investigate", json!({ "service": "x", "from": 1_700_000_000, "to": 1_700_003_600, "jenkins_job": "FPMS_NT/player-service-deploy" }), &RowGate::default(), &places).await.unwrap();
    assert_eq!(only["sections"].as_object().unwrap().keys().collect::<Vec<_>>(), ["jenkins"]);
    // The bundle refused: nothing read.
    let before = mock.requests().len();
    let deny = RowGate { deny: vec!["ops.investigate"], ..Default::default() };
    assert_eq!(call_tool("ops_investigate", grafana_sls_args(), &deny, &places).await.unwrap_err().code, "PERMISSION_DENIED");
    assert_eq!(mock.requests().len(), before);
}

/// CP UAT 2026-11-29: in app cms-fpms, choosing auth-apiserver, player-apiserver or fpmsinternal-rest each gave the
/// same 2 pods (truncated=false) and missed player-apiserver's. The chosen service's pods (by owner chain) come first;
/// app-wide is labelled, and pods left unread are named, with truncated true.
#[tokio::test]
async fn an_investigation_reads_the_chosen_services_pods_and_names_the_ones_it_skipped() {
    let mock = serve(|req: &Req| {
        let path = req.path.split('?').next().unwrap_or("").to_owned();
        match path.as_str() {
            "/api/v1/applications/cms-fpms" => Resp::json(200, json!({ "metadata": { "name": "cms-fpms" }, "spec": { "destination": { "namespace": "cms" } }, "status": { "health": { "status": "Degraded" }, "sync": { "status": "Synced" } } })),
            "/api/v1/applications/cms-fpms/resource-tree" => {
                let mut nodes = vec![];
                for (i, svc) in ["auth-apiserver", "fpmsinternal-rest", "player-apiserver"].iter().enumerate() {
                    nodes.push(json!({ "uid": format!("d{i}"), "kind": "Deployment", "group": "apps", "name": svc, "namespace": "cms", "health": { "status": "Degraded" } }));
                    nodes.push(json!({ "uid": format!("r{i}"), "kind": "ReplicaSet", "group": "apps", "name": format!("{svc}-7c9"), "namespace": "cms", "parentRefs": [{ "uid": format!("d{i}") }] }));
                    nodes.push(json!({ "uid": format!("p{i}"), "kind": "Pod", "name": format!("{svc}-7c9-x{i}"), "namespace": "cms", "health": { "status": "Degraded" }, "parentRefs": [{ "uid": format!("r{i}") }] }));
                }
                Resp::json(200, json!({ "nodes": nodes }))
            }
            "/api/v1/applications/cms-fpms/events" => Resp::json(200, json!({ "items": [{ "type": "Warning", "reason": "Unhealthy", "message": "Readiness probe failed: connection refused", "count": 2008, "firstTimestamp": "2023-11-14T22:35:00Z", "lastTimestamp": "2023-11-14T22:50:00Z" }] })),
            _ => answer(req),
        }
    })
    .await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    let args = |service: &str| json!({ "service": service, "site": "CP", "env": "UAT", "from": 1_700_000_000, "to": 1_700_003_600, "argo_app": "cms-fpms" });
    for svc in ["auth-apiserver", "player-apiserver", "fpmsinternal-rest"] {
        let bundle = run("ops_investigate", args(svc), &places).await.unwrap();
        let argo = &bundle["sections"]["argocd"];
        let pods: Vec<&str> = argo["items"].as_array().unwrap().iter().filter_map(|i| i["pod"].as_str()).collect();
        assert!(!pods.is_empty() && pods.iter().all(|p| p.starts_with(svc)), "{svc}: {pods:?}");
        assert_eq!((argo["pods_scope"].clone(), argo["truncated"].clone()), (json!("service"), json!(false)), "{svc}: {argo}");
    }
    // A service no workload is named after: the app's pods, labelled so, the ones not read named.
    let bundle = run("ops_investigate", args("cms"), &places).await.unwrap();
    let argo = &bundle["sections"]["argocd"];
    assert_eq!((argo["pods_scope"].clone(), argo["truncated"].clone()), (json!("app"), json!(true)), "{argo}");
    assert_eq!(argo["pods_skipped"]["zh"], json!("3 个异常 Pod，已查 2 个，漏查 player-apiserver-7c9-x2"), "{argo}");
}

/// Every source named is read in one bundle: Grafana, SLS, Argo CD and Jenkins together. A `scope` from an older
/// schema is accepted and changes nothing.
#[tokio::test]
async fn an_investigation_reads_every_source_it_names_together() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    for scope in [None, Some("production"), Some("non_production")] {
        let mut args = argo_jenkins_args();
        args["grafana_uid"] = json!("abc123");
        if let Some(scope) = scope {
            args["scope"] = json!(scope);
        }
        let gate = RowGate::default();
        let bundle = call_tool("ops_investigate", args, &gate, &places).await.unwrap();
        let s = &bundle["sections"];
        assert_eq!(s.as_object().unwrap().keys().collect::<Vec<_>>(), ["argocd", "grafana", "jenkins"], "{scope:?}: {bundle}");
        for name in ["argocd", "grafana", "jenkins"] {
            assert_eq!(s[name]["status"], json!("ok"), "{scope:?} {name}: {}", s[name]);
        }
        assert!(gate.asked.lock().unwrap().iter().any(|row| row.0 == "grafana.read"));
        // The panels are checked against the environment investigated (a panel fixed on another one is flagged).
        assert_eq!(s["grafana"]["checked_env"], json!("QAT"), "{}", s["grafana"]);
    }
}

#[tokio::test]
async fn an_investigation_refuses_what_it_cannot_read_before_reading_anything() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    let refused = |args: serde_json::Value| {
        let places = &places;
        async move { call_tool("ops_investigate", args, &RowGate::default(), places).await.unwrap_err() }
    };
    let mut no_site = argo_jenkins_args();
    no_site.as_object_mut().unwrap().remove("site");
    let mut no_place = argo_jenkins_args();
    no_place.as_object_mut().unwrap().remove("site");
    no_place.as_object_mut().unwrap().remove("env");
    for args in [
        json!({ "service": "x", "from": 1_700_000_000, "to": 1_700_003_600 }),
        json!({ "service": "x", "site": "CP", "env": "QAT", "from": 1_700_000_000, "to": 1_700_003_600 }),
        json!({ "service": "x", "from": 5, "to": 1, "jenkins_job": "a" }),
        json!({ "service": "", "from": 1, "to": 2, "jenkins_job": "a" }),
        json!({ "service": "x", "from": 1_700_000_000, "to": 1_700_003_600, "jenkins_job": "a", "unknown": 1 }),
        no_site,
        no_place,
    ] {
        assert_eq!(refused(args.clone()).await.code, "INVALID_ARGS", "{args}");
    }
    assert!(mock.requests().is_empty());
}

/// An environment whose name looks like production (PROD, PRD, LIVE, prod-sg) is read like any other configured one.
#[tokio::test]
async fn an_environment_named_like_production_is_investigated_like_any_other() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    for env in ["PROD", "prod-sg", "PRD", "live"] {
        let mut args = argo_jenkins_args();
        args["env"] = json!(env);
        let gate = RowGate::default();
        let bundle = call_tool("ops_investigate", args, &gate, &places).await.unwrap();
        let s = &bundle["sections"];
        assert_eq!((s["argocd"]["status"].clone(), s["argocd"]["environment"].clone()), (json!("ok"), json!(format!("CP/{env}"))), "{env}: {bundle}");
        assert_eq!(s["jenkins"]["status"], json!("ok"), "{env}");
        assert!(gate.asked.lock().unwrap().contains(&("argocd.read".to_owned(), Some("CP".to_owned()), Some(env.to_owned()))), "{env}");
    }
}

/// With site and env, ops_investigate reads the SLS logstores Settings › 站点与环境 sets there (all of them, or one of
/// them by name): one sls_error_summary call on SLS's own row, each logstore's groups and patterns marked with it. Any
/// configured environment, PROD too. A logstore the place does not list, or SLS with no place and no logstore, is
/// refused before anything is read.
#[tokio::test]
async fn an_investigation_with_a_place_reads_the_sls_logstores_set_for_it() {
    let mock = serve(investigated).await;
    let db = sls_place_db(&[("qat-logs", "app-log"), ("other-logs", "app-log")]);
    {
        let mut conn = rusqlite::Connection::open(&db).unwrap();
        crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: "CP".into(), env: "PROD".into(), ..Default::default() }).unwrap();
        crate::sites::add_sls_logstores(&mut conn, "CP", "PROD", &[crate::sites::SiteSlsLogstore { project: "prod-logs".into(), logstore: "app-log".into(), region: None }]).unwrap();
    }
    let places = InvestigatePlaces(FakePlaces { db: Some(db.clone()), ..FakePlaces::new(&mock) });
    let base = json!({ "service": "fpms-nt", "site": "cp", "env": "qat", "from": 1_700_000_000, "to": 1_700_003_600 });
    let with = |extra: serde_json::Value| {
        let mut args = base.clone();
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        args
    };
    let gate = RowGate::default();
    let bundle = call_tool("ops_investigate", with(json!({ "sls": {} })), &gate, &places).await.unwrap();
    assert_eq!(*gate.asked.lock().unwrap(), [("ops.investigate".to_owned(), None, None), ("sls.read".to_owned(), None, None)], "one SLS call, on SLS's own row");
    let sls = &bundle["sections"]["sls"];
    assert_eq!((sls["status"].clone(), sls["environment"].clone()), (json!("ok"), json!("CP/QAT")), "{bundle}");
    let marked: std::collections::BTreeSet<&str> = sls["items"].as_array().unwrap().iter().map(|item| item["logstore"].as_str().unwrap()).collect();
    assert_eq!(marked.into_iter().collect::<Vec<_>>(), ["other-logs/app-log", "qat-logs/app-log"], "{sls}");
    // PROD reads its own configured logstores, like QAT.
    let prod = call_tool("ops_investigate", with(json!({ "env": "PROD", "sls": {} })), &RowGate::default(), &places).await.unwrap();
    let sls = &prod["sections"]["sls"];
    assert_eq!((sls["status"].clone(), sls["environment"].clone()), (json!("ok"), json!("CP/PROD")), "{prod}");
    assert!(!sls["items"].as_array().unwrap().is_empty() && sls["items"].as_array().unwrap().iter().all(|item| item["logstore"] == json!("prod-logs/app-log")), "{sls}");
    // One of the place's own, by name: just that one.
    let one = call_tool("ops_investigate", with(json!({ "sls": { "project": "other-logs", "logstore": "app-log" } })), &RowGate::default(), &places).await.unwrap();
    assert_eq!(one["sections"]["sls"]["status"], json!("ok"), "{one}");
    assert!(one["sections"]["sls"]["items"].as_array().unwrap().iter().all(|item| item["logstore"] == json!("other-logs/app-log")));
    // Named without its project: marked with the place's project for it (its first entry of that name), never "/app-log".
    let bare = call_tool("ops_investigate", with(json!({ "sls": { "logstore": "app-log" } })), &RowGate::default(), &places).await.unwrap();
    let items = bare["sections"]["sls"]["items"].as_array().unwrap();
    assert!(!items.is_empty() && items.iter().all(|item| item["logstore"] == json!("qat-logs/app-log")), "{bare}");
    // Refused before SLS is read.
    let before = mock.requests().len();
    for (args, says) in [
        (with(json!({ "sls": { "logstore": "payment-prod" } })), "set for CP · QAT"),
        (json!({ "service": "x", "from": 1_700_000_000, "to": 1_700_003_600, "sls": {} }), "logstore"),
    ] {
        let error = call_tool("ops_investigate", args.clone(), &RowGate::default(), &places).await.unwrap_err();
        assert!(error.code == "INVALID_ARGS" && error.message_en.contains(says), "{args}: {error:?}");
    }
    assert_eq!(mock.requests().len(), before, "nothing reached SLS");
    // Project and logstore both given (UAT 1.16.0): read as named, set for the place or not.
    let named = call_tool("ops_investigate", with(json!({ "sls": { "project": "prod-logs", "logstore": "app-log" } })), &RowGate::default(), &places).await.unwrap();
    assert_eq!(named["sections"]["sls"]["status"], json!("ok"), "{named}");
    let _ = std::fs::remove_file(&db);
}

/// CP UAT 2026-11-29: SLS asked where no logstore is set. The SLS section alone says what to set and where; the
/// other sources still answer (before, the whole request was INVALID_ARGS and Jenkins' #1643 was lost).
#[tokio::test]
async fn an_investigation_where_sls_is_not_set_still_answers_the_other_sources() {
    let mock = serve(investigated).await;
    let db = sls_place_db(&[("qat-logs", "app-log")]);
    let places = InvestigatePlaces(FakePlaces { db: Some(db.clone()), ..FakePlaces::new(&mock) });
    let args = json!({ "service": "fpms-nt", "site": "cp", "env": "uat", "from": 1_700_000_000, "to": 1_700_003_600, "sls": {}, "jenkins_job": "FPMS_NT/player-service-deploy" });
    let bundle = call_tool("ops_investigate", args, &RowGate::default(), &places).await.unwrap();
    assert_eq!(bundle["sections"]["jenkins"]["status"], json!("ok"), "{bundle}");
    let sls = &bundle["sections"]["sls"];
    assert_eq!((sls["status"].clone(), sls["error"]["code"].clone()), (json!("error"), json!("NOT_CONFIGURED")), "{sls}");
    assert!(sls["error"]["zh"].as_str().unwrap().contains("设置 › 站点与环境 › CP › UAT"), "{sls}");
    // Project and logstore both given: read even where none is set (UAT 1.16.0).
    let args = json!({ "service": "fpms-nt", "site": "cp", "env": "uat", "from": 1_700_000_000, "to": 1_700_003_600, "sls": { "project": "uat-logs", "logstore": "app-log" } });
    let named = call_tool("ops_investigate", args, &RowGate::default(), &places).await.unwrap();
    assert_eq!(named["sections"]["sls"]["status"], json!("ok"), "{named}");
    let _ = std::fs::remove_file(&db);
}

#[tokio::test]
async fn an_ai_vault_read_gets_key_names_only_while_the_ui_keeps_the_values() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let args = json!({ "site": "CP", "env": "UAT", "mount": "secret", "path": "auth/uat" });
    let ui = run("vault_read", args.clone(), &places).await.unwrap();
    assert!(ui.to_string().contains("current-secret-value"), "the owner's Vault page sees the values: {ui}");
    let ai = call_tool("vault_read", args, &FakeGate::default(), &places).await.unwrap();
    assert!(!ai.to_string().contains("current-secret-value") && !ai.to_string().contains("pg-cp-uat"), "{ai}");
    assert!(ai.get("data").is_none(), "{ai}");
    assert_eq!(ai["keys"], json!(["DB_HOST", "SECRET_TOKEN"]));
    assert_eq!((ai["path"].clone(), ai["version"].clone()), (ui["path"].clone(), ui["version"].clone()));
}

/// The same fake target, with a Grafana token that can change (the owner rotates it in Settings).
struct RotatingPlaces {
    inner: FakePlaces,
    token: Mutex<String>,
}

impl Places for RotatingPlaces {
    fn vault(&self, site: &str, env: &str) -> Result<vault::Target, BridgeError> {
        self.inner.vault(site, env)
    }
    fn argocd(&self, site: &str, env: &str) -> Result<argocd::Target, BridgeError> {
        self.inner.argocd(site, env)
    }
    fn jenkins(&self) -> Result<jenkins::Target, BridgeError> {
        self.inner.jenkins()
    }
    fn grafana(&self) -> Result<grafana::Target, BridgeError> {
        grafana::Target::new(&self.inner.url, Zeroizing::new(self.token.lock().unwrap().clone()), None)
    }
    fn sls(&self) -> Result<sls::Target, BridgeError> {
        self.inner.sls()
    }
    fn address(&self, site: &str, env: &str, kind: Endpoint) -> Option<String> {
        self.inner.address(site, env, kind)
    }
    fn record(&self, site: &str, env: &str, kind: Endpoint, url: &str, status: &'static str) {
        self.inner.record(site, env, kind, url, status)
    }
}

#[tokio::test]
async fn catalog_reads_are_cached_per_target_below_the_check() {
    let mock = serve(answer).await;
    let places = RotatingPlaces { inner: FakePlaces::new(&mock), token: Mutex::new("glsa_one".into()) };
    let upstream = || mock.requests().iter().filter(|r| r.path.starts_with("/api/datasources")).count();
    let gate = FakeGate::default();
    let first = call_tool("grafana_datasources", json!({}), &gate, &places).await.unwrap();
    let second = call_tool("grafana_datasources", json!({}), &gate, &places).await.unwrap();
    assert_eq!(first, second);
    assert_eq!(upstream(), 1, "the second read came from the cache");
    assert_eq!(gate.asked.lock().unwrap().len(), 2, "a cached read still passes the check (and its audit) each time");
    // Denied with a warm cache: refused, nothing returned.
    let deny = FakeGate { deny: true, ..Default::default() };
    assert_eq!(call_tool("grafana_datasources", json!({}), &deny, &places).await.unwrap_err().code, "PERMISSION_DENIED");
    // A new credential is a new target: read again.
    *places.token.lock().unwrap() = "glsa_two".into();
    call_tool("grafana_datasources", json!({}), &gate, &places).await.unwrap();
    assert_eq!(upstream(), 2, "a changed credential misses");
    // A read outside the list is never cached.
    call_tool("grafana_health", json!({}), &gate, &places).await.unwrap();
    call_tool("grafana_health", json!({}), &gate, &places).await.unwrap();
    assert_eq!(mock.requests().iter().filter(|r| r.path.starts_with("/api/health")).count(), 2);
}

// --- linkage item 2: a place's three outcomes, its MYT window, and SLS times in any unit --------------------------------

/// A place that is not there says what is missing and lists what is (NOT_FOUND, Chinese and English): an unknown site
/// lists the sites, an unknown environment lists that site's, a place with no SLS 日志 says where to set them. Names
/// match exactly in any case: "qa" is not QAT. Nothing reaches SLS.
#[tokio::test]
async fn a_missing_place_says_what_is_missing_and_what_exists() {
    let mock = serve(answer).await;
    let db = sls_place_db(&[("qat-logs", "app-log")]);
    let places = FakePlaces { db: Some(db.clone()), ..FakePlaces::new(&mock) };
    let at = |site: &str, env: &str| json!({ "site": site, "env": env, "from": 1_700_000_000, "to": 1_700_003_600 });
    let env = run("sls_error_summary", at("cp", "prod"), &places).await.unwrap_err();
    assert_eq!(env.code, "NOT_FOUND", "{env:?}");
    assert!(env.message_zh.contains("CP 没有 PROD 环境") && env.message_zh.contains("CP 现有：QAT、UAT"), "{}", env.message_zh);
    assert!(env.message_en.contains("CP has no environment PROD") && env.message_en.contains("QAT, UAT"), "{}", env.message_en);
    let site = run("sls_find", json!({ "site": "zz", "env": "prod", "id": "x", "from": 1_700_000_000, "to": 1_700_003_600 }), &places).await.unwrap_err();
    assert_eq!(site.code, "NOT_FOUND");
    assert!(site.message_zh.contains("没有站点 ZZ") && site.message_zh.contains("现有站点：CP"), "{}", site.message_zh);
    assert!(site.message_en.contains("no site ZZ") && site.message_en.contains("Sites: CP"), "{}", site.message_en);
    assert_eq!(run("sls_error_summary", at("CP", "qa"), &places).await.unwrap_err().code, "NOT_FOUND", "no prefix matching");
    let unset = run("sls_error_summary", at("cp", "uat"), &places).await.unwrap_err();
    assert_eq!(unset.code, "NOT_FOUND");
    assert!(unset.message_zh.contains("CP · UAT") && unset.message_zh.contains("去设置"), "{}", unset.message_zh);
    assert!(mock.requests().is_empty(), "nothing reached SLS");
    let _ = std::fs::remove_file(&db);
}

/// Over a place each answer says one of found / none / incomplete / failed, names the place, and gives the window read
/// in UTC and MYT: a failed logstore's error is prefixed with place · logstore, incomplete ones are listed. When every
/// logstore read fails the call fails, each reason prefixed, with the window.
#[tokio::test]
async fn a_places_answer_says_its_outcome_place_and_myt_window() {
    let one = |l: &str| crate::sites::SiteSlsLogstore { project: "p".into(), logstore: l.into(), region: None };
    let place = || ("CP".to_owned(), "QAT".to_owned());
    let span = (1_700_000_000, 1_700_003_600);
    let mixed = tools::over_place(place(), vec![one("found"), one("partial"), one("broken"), one("later")], span, |s: crate::sites::SiteSlsLogstore| async move {
        match s.logstore.as_str() {
            "found" => Ok(json!({ "logs": [{ "time": 1 }], "complete": true })),
            "partial" => Ok(json!({ "total": 3, "coverage": { "complete": false } })),
            _ => Err(BridgeError::new("QUERY_ERROR", "查询语句写错了：bad", "The query is not valid: bad", false)),
        }
    })
    .await
    .unwrap();
    assert_eq!((mixed["outcome"].clone(), mixed["failed"].clone(), mixed["complete"].clone()), (json!("failed"), json!(1), json!(false)), "{mixed}");
    assert_eq!(mixed["incomplete"], json!(["partial"]));
    assert_eq!(mixed["place"], json!("CP · QAT"));
    assert_eq!(mixed["skipped"], json!([{ "project": "p", "logstore": "later" }]));
    assert!(mixed["logstores"][2]["error"]["message"].as_str().unwrap().starts_with("CP · QAT · broken: The query is not valid"), "{mixed}");
    let w = &mixed["window"];
    assert_eq!((w["from"].clone(), w["from_myt"].clone(), w["to_myt"].clone()), (json!("2023-11-14T22:13:20Z"), json!("2023-11-15 06:13:20 MYT"), json!("2023-11-15 07:13:20 MYT")), "{w}");
    assert!(w["text"].as_str().unwrap().ends_with("MYT (UTC+8)"), "{w}");
    assert!(mixed["message"].as_str().unwrap().contains("CP · QAT"), "{mixed}");

    let partial = tools::over_place(place(), vec![one("a"), one("b")], span, |s: crate::sites::SiteSlsLogstore| async move {
        Ok(json!({ "logs": [], "complete": s.logstore != "b" }))
    })
    .await
    .unwrap();
    assert_eq!((partial["outcome"].clone(), partial["incomplete"].clone()), (json!("incomplete"), json!(["b"])), "{partial}");
    let text = partial["message"].as_str().unwrap();
    assert!(text.contains("CP · QAT · b") && text.contains("2023-11-15 06:13:20") && text.contains("MYT (UTC+8)"), "{text}");

    let none = tools::over_place(place(), vec![one("a"), one("b")], span, |_s: crate::sites::SiteSlsLogstore| async move { Ok(json!({ "total": 0, "coverage": { "complete": true } })) }).await.unwrap();
    assert_eq!((none["outcome"].clone(), none["complete"].clone(), none["failed"].clone()), (json!("none"), json!(true), json!(0)), "{none}");
    assert!(none["message"].as_str().unwrap().contains("not an error"), "{none}");

    let found = tools::over_place(place(), vec![one("a")], span, |_s: crate::sites::SiteSlsLogstore| async move { Ok(json!({ "logs": [{ "time": 1 }], "complete": true })) }).await.unwrap();
    assert_eq!(found["outcome"], json!("found"));

    let all = tools::over_place(place(), vec![one("a"), one("b")], span, |s: crate::sites::SiteSlsLogstore| async move {
        Err(if s.logstore == "a" { BridgeError::new("QUERY_ERROR", "查询语句写错了", "The query is not valid", false) } else { BridgeError::new("TIMEOUT", "超时", "timed out", true) })
    })
    .await
    .unwrap_err();
    assert_eq!(all.code, "QUERY_ERROR");
    assert!(all.message_en.contains("CP · QAT · a: The query is not valid") && all.message_en.contains("CP · QAT · b: timed out") && all.message_en.contains("MYT (UTC+8)"), "{}", all.message_en);
    assert!(all.message_zh.contains("CP · QAT · a 查询失败") && all.message_zh.contains("MYT (UTC+8)"), "{}", all.message_zh);
}

/// SLS tools take from / to as unix seconds (a number below 1e11), epoch milliseconds or ISO 8601 with a zone; SLS is
/// asked in seconds, a conversion is said, and every answer gives the window read in UTC and MYT.
#[tokio::test]
async fn sls_tools_take_seconds_milliseconds_or_iso_and_say_the_window() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let asked = |mock: &Mock| -> (String, String) {
        let last = mock.requests().into_iter().last().unwrap();
        let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(last.path.split_once('?').map_or("", |p| p.1).as_bytes()).into_owned().collect();
        (q["from"].clone(), q["to"].clone())
    };
    let plain = run("sls_histogram", json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600 }), &places).await.unwrap();
    assert_eq!(asked(&mock), ("1700000000".to_owned(), "1700003600".to_owned()));
    assert_eq!((plain["window"]["from_myt"].clone(), plain["window"]["note"].clone()), (json!("2023-11-15 06:13:20 MYT"), serde_json::Value::Null), "{plain}");
    let mixed = run("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000_000_i64, "to": "2023-11-15T07:13:20+08:00" }), &places).await.unwrap();
    assert_eq!(asked(&mock), ("1700000000".to_owned(), "1700003600".to_owned()), "milliseconds and ISO become seconds");
    let note = mixed["window"]["note"].as_str().unwrap();
    assert!(note.contains("1700000000000") && note.contains("milliseconds") && note.contains("2023-11-15T07:13:20+08:00"), "{note}");
    assert_eq!(mixed["window"]["to"], json!("2023-11-14T23:13:20Z"));
    // A text number is a number; anything else is refused before SLS is asked.
    run("sls_histogram", json!({ "project": "demo-project", "logstore": "app-log", "from": "1700000000", "to": 1_700_003_600 }), &places).await.unwrap();
    let before = mock.requests().len();
    assert_eq!(run("sls_histogram", json!({ "project": "demo-project", "logstore": "app-log", "from": "yesterday", "to": 1_700_003_600 }), &places).await.unwrap_err().code, "INVALID_ARGS");
    assert_eq!(mock.requests().len(), before);
    // sls_compare's two windows too.
    let compared = run("sls_compare", json!({ "project": "demo-project", "logstore": "app-log", "baseline": { "from": 1_699_996_400_000_i64, "to": 1_700_000_000 }, "current": { "from": "2023-11-14T22:13:20Z", "to": 1_700_003_600 } }), &places).await.unwrap();
    assert_eq!(compared["window"]["current"]["from_myt"], json!("2023-11-15 06:13:20 MYT"), "{compared}");
    assert!(compared["window"]["baseline"]["note"].as_str().unwrap().contains("milliseconds"));
}

/// ops_investigate's window as the SLS tools take it (live replay 2026-12-02: a model sent epoch ms, read as seconds).
#[tokio::test]
async fn an_investigation_takes_seconds_milliseconds_or_iso() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    for (from, to) in [(json!(1_700_000_000), json!(1_700_003_600)), (json!(1_700_000_000_000_i64), json!("2023-11-15T07:13:20+08:00"))] {
        let rec = Recorded::default();
        let mut args = grafana_sls_args();
        args["from"] = from;
        args["to"] = to;
        super::investigate::investigate(args, &rec, &places).await.unwrap();
        let calls = rec.0.lock().unwrap().clone();
        let s = calls.iter().find(|(t, _)| *t == "sls_error_summary").unwrap();
        assert_eq!((s.1["from"].clone(), s.1["to"].clone()), (json!(1_700_000_000), json!(1_700_003_600)), "{:?}", s.1);
    }
    let mut bad = grafana_sls_args();
    bad["from"] = json!("yesterday");
    assert_eq!(super::investigate::investigate(bad, &Recorded::default(), &places).await.unwrap_err().code, "INVALID_ARGS");
}

/// ops_investigate over a place: its SLS section carries the place's outcome, the place and the MYT window.
#[tokio::test]
async fn an_investigation_over_a_place_says_the_sls_outcome_and_window() {
    let mock = serve(investigated).await;
    let db = sls_place_db(&[("qat-logs", "app-log")]);
    let places = InvestigatePlaces(FakePlaces { db: Some(db.clone()), ..FakePlaces::new(&mock) });
    let bundle = call_tool("ops_investigate", json!({ "service": "fpms-nt", "site": "cp", "env": "qat", "from": 1_700_000_000, "to": 1_700_003_600, "sls": {} }), &RowGate::default(), &places).await.unwrap();
    let sls = &bundle["sections"]["sls"];
    assert!(["found", "none", "incomplete", "failed"].contains(&sls["outcome"].as_str().unwrap_or_default()), "{sls}");
    assert_eq!(sls["place"], json!("CP · QAT"), "{sls}");
    assert_eq!(sls["window"]["from_myt"], json!("2023-11-15 06:13:20 MYT"), "{sls}");
    assert!(sls["message"].as_str().unwrap().contains("CP · QAT"), "{sls}");
    let _ = std::fs::remove_file(&db);
}

/// CP UAT 2026-11-29 #25: 178 big logs in a fixed window; page 1 (line 100) hit the AI's 256 KiB answer cap and showed
/// 11, yet nextCursor went on at 101 (165 never seen). Following only nextCursor must give the same 178 (packId,
/// packMeta) as small pages, no dupes, no gaps, and page 2 starts at offset 11.
#[tokio::test]
async fn sls_logs_next_cursor_follows_the_last_delivered_log() {
    const TOTAL: usize = 178;
    let big = "x".repeat(20 * 1024);
    let mock = serve(move |req: &Req| {
        let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(req.path.split_once('?').map(|p| p.1).unwrap_or("").as_bytes()).into_owned().collect();
        let (offset, line): (usize, usize) = (q["offset"].parse().unwrap(), q["line"].parse().unwrap());
        let rows: Vec<_> = (offset..TOTAL.min(offset + line))
            .map(|i| json!({ "__time__": "1700000000", "__tag__:__pack_id__": format!("P-{i}"), "__pack_meta__": format!("0|M|{i}|0"), "responseBody": big }))
            .collect();
        Resp::json(200, json!(rows)).with("x-log-progress", "Complete")
    })
    .await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let pair = |log: &serde_json::Value| (log["packId"].as_str().unwrap().to_owned(), log["packMeta"].as_str().unwrap().to_owned());
    let want: Vec<(String, String)> = (0..TOTAL).map(|i| (format!("P-{i}"), format!("0|M|{i}|0"))).collect();
    let mut seen = Vec::new();
    let mut args = json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600, "query": "GetPromotionConfig and responseBody", "line": 100 });
    let mut offsets = Vec::new();
    for _ in 0..TOTAL {
        let mut data = call_tool("sls_logs", args, &gate, &places).await.unwrap();
        // What the bridge does to every AI answer before it leaves.
        let cut = crate::ai_bridge::envelope::cap(&mut data, crate::ai_bridge::catalog::DEFAULT_RESULT_CAP);
        assert!(cut.is_none(), "sls_logs fits its own answer, nothing is cut after it");
        let page: Vec<_> = data["logs"].as_array().unwrap().iter().map(pair).collect();
        if seen.is_empty() {
            assert_eq!(data["truncated"], json!(true), "logs left out for the size are said");
        }
        seen.extend(page);
        let Some(cursor) = data["nextCursor"].as_str() else { break };
        args = json!({ "cursor": cursor });
        let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(mock.requests().last().unwrap().path.split_once('?').unwrap().1.as_bytes()).into_owned().collect();
        offsets.push(q["offset"].clone());
    }
    assert_eq!(seen, want, "the same 178 logs as small pages, in order, no dupes, no gaps");
    let second: std::collections::HashMap<String, String> = url::form_urlencoded::parse(mock.requests()[1].path.split_once('?').unwrap().1.as_bytes()).into_owned().collect();
    assert_eq!(second["offset"], "11", "page 2 starts right after the last log page 1 delivered ({offsets:?})");
}

/// The logs page asks the counts and the logs of one search at once; on 0 hits only the logs' answer looks for the
/// empty-field hint (one extra count of the tag query), not both (the counts' call says hint: false).
#[tokio::test]
async fn the_empty_field_hint_is_looked_up_once_per_page() {
    let mock = serve(|req: &Req| {
        if req.path.contains("type=histogram") {
            let n = if req.path.contains("__tag__") { 7 } else { 0 };
            return Resp::json(200, json!([{ "from": 1, "to": 2, "count": n, "progress": "Complete" }])).with("x-log-progress", "Complete");
        }
        Resp::json(200, json!([])).with("x-log-progress", "Complete")
    })
    .await;
    let places = FakePlaces::new(&mock);
    let search = json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2, "query": "_container_name_: ccms" });
    let mut counts = search.clone();
    counts["hint"] = json!(false);
    let histogram = run("sls_histogram", counts, &places).await.unwrap();
    assert!(histogram.get("emptyHint").is_none());
    assert_eq!(mock.requests().len(), 1, "the counts' call made no extra count");
    let logs = run("sls_logs", search.clone(), &places).await.unwrap();
    assert!(logs["emptyHint"].is_object(), "{logs}");
    // An AI's histogram still says it.
    assert!(run("sls_histogram", search, &places).await.unwrap()["emptyHint"].is_object());
}

/// CP UAT 2026-11-29 (#8, #34): highfive's sync failure of 11-29 03:42 was read into an 11-25 window, and the window
/// 03:33–03:47 that held it came back empty. A failed sync is a record of the window its finish time falls in (with its
/// reason); outside that window it is only part of how the app stands now, marked as not of the window.
#[tokio::test]
async fn an_investigation_puts_a_failed_sync_in_the_window_it_finished_in() {
    let finished = "2026-11-28T19:42:10Z"; // 11-29 03:42:10 MYT
    let mock = serve(move |req: &Req| {
        let path = req.path.split('?').next().unwrap_or("").to_owned();
        match path.as_str() {
            "/api/v1/applications/highfive" => Resp::json(200, json!({ "metadata": { "name": "highfive" }, "spec": { "destination": { "namespace": "highfive" } }, "status": {
                "health": { "status": "Healthy" }, "sync": { "status": "OutOfSync" },
                "operationState": { "phase": "Failed", "message": "one or more objects failed to apply, reason: Deployment.apps \"hf\" is invalid", "finishedAt": finished },
                "history": [{ "id": 9, "revision": "a1b2c3d", "deployedAt": "2026-11-25T02:30:00Z" }] } })),
            "/api/v1/applications/highfive/resource-tree" => Resp::json(200, json!({ "nodes": [] })),
            _ => answer(req),
        }
    })
    .await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    let at = |from: &str, to: &str| {
        let secs = |t: &str| chrono::DateTime::parse_from_rfc3339(t).unwrap().timestamp();
        json!({ "service": "highfive", "site": "CP", "env": "UAT", "from": secs(from), "to": secs(to), "argo_app": "highfive" })
    };
    // The window that holds the failure: the failure is its record, with the reason.
    let bundle = run("ops_investigate", at("2026-11-28T19:33:00Z", "2026-11-28T19:47:00Z"), &places).await.unwrap();
    let argo = &bundle["sections"]["argocd"];
    let items = argo["items"].as_array().unwrap();
    assert_eq!(items.len(), 1, "{argo}");
    assert_eq!((items[0]["kind"].clone(), items[0]["at"].clone(), items[0]["phase"].clone()), (json!("sync_failed"), json!(finished), json!("Failed")));
    assert!(items[0]["reason"].as_str().unwrap().contains("is invalid"), "{}", items[0]);
    assert_eq!(argo["now"]["operation"]["in_window"], json!(true), "{argo}");
    // The 11-25 deploy's window: the deploy only; the later failure is not of it, and the state now says so.
    let bundle = run("ops_investigate", at("2026-11-25T02:00:00Z", "2026-11-25T03:00:00Z"), &places).await.unwrap();
    let argo = &bundle["sections"]["argocd"];
    assert_eq!(argo["items"].as_array().unwrap().iter().map(|i| i["kind"].as_str().unwrap()).collect::<Vec<_>>(), vec!["deploy"], "{argo}");
    let op = &argo["now"]["operation"];
    assert_eq!((op["phase"].clone(), op["finished_at"].clone(), op["in_window"].clone()), (json!("Failed"), json!(finished), json!(false)), "{argo}");
    assert_eq!(op["zh"], json!("窗口之后才发生（2026-11-29 03:42:10 MYT），不属于这个时段"), "{op}");
}

/// Records each child call and answers with nothing found.
#[derive(Default)]
struct Recorded(Mutex<Vec<(&'static str, serde_json::Value)>>);

#[async_trait]
impl super::investigate::Children for Recorded {
    async fn call(&self, tool: &'static str, args: serde_json::Value) -> Result<serde_json::Value, BridgeError> {
        self.0.lock().unwrap().push((tool, args));
        Ok(match tool {
            "grafana_dashboard_read" => json!({ "panels": [], "dashboard": {} }),
            _ => json!({ "groups": [], "top_patterns": [] }),
        })
    }
}

/// CP UAT 2026-11-29 (#36): switching `service` left the Grafana and SLS reads the same. `grafana_vars` go to the
/// dashboard read and `sls.filter` to the error summary, so another service reads other data; without them each
/// section says it is not narrowed to the service. The environment is the place's, never a scope's.
#[tokio::test]
async fn an_investigation_narrows_grafana_and_sls_to_the_service_when_told_how() {
    let mock = serve(investigated).await;
    let places = InvestigatePlaces(FakePlaces::new(&mock));
    let mut seen = vec![];
    for svc in ["auth-apiserver", "player-apiserver"] {
        let rec = Recorded::default();
        let args = json!({ "service": svc, "from": 1_700_000_000, "to": 1_700_003_600, "grafana_uid": "abc123", "grafana_vars": { "container": svc },
            "sls": { "project": "demo-project", "logstore": "app-log", "filter": format!("level: error and __tag__:_container_name_: {svc}") } });
        let bundle = super::investigate::investigate(args, &rec, &places).await.unwrap();
        let calls = rec.0.lock().unwrap().clone();
        let g = calls.iter().find(|(t, _)| *t == "grafana_dashboard_read").unwrap();
        let s = calls.iter().find(|(t, _)| *t == "sls_error_summary").unwrap();
        assert_eq!((g.1["vars"].clone(), s.1["filter"].clone()), (json!({ "container": svc }), json!(format!("level: error and __tag__:_container_name_: {svc}"))));
        assert_eq!(bundle["sections"]["grafana"]["narrowed_to_service"], json!(true), "{bundle}");
        assert_eq!(bundle["sections"]["sls"]["narrowed_to_service"], json!(true), "{bundle}");
        seen.push((g.1.clone(), s.1.clone()));
    }
    assert_ne!(seen[0], seen[1], "another service, other queries");
    // A filter without the error condition would count every log as an error (sls.filter replaces it): refused,
    // nothing read. Variables that do not name the service are not called narrowed to it.
    let rec = Recorded::default();
    let mut no_error = grafana_sls_args();
    no_error["sls"]["filter"] = json!("__tag__:_container_name_: auth-apiserver");
    assert_eq!(super::investigate::investigate(no_error, &rec, &places).await.unwrap_err().code, "INVALID_ARGS");
    assert!(rec.0.lock().unwrap().is_empty());
    let mut other = grafana_sls_args();
    other["grafana_vars"] = json!({ "env": "qat" });
    let bundle = super::investigate::investigate(other, &rec, &places).await.unwrap();
    let g = &bundle["sections"]["grafana"];
    assert_eq!(g["narrowed_to_service"], json!(false), "{g}");
    assert!(g["service_note"]["zh"].as_str().unwrap().contains("没有服务名 fpms-nt"), "{g}");
    // Not told how: said so, never presented as the service's own data.
    let rec = Recorded::default();
    let bundle = super::investigate::investigate(grafana_sls_args(), &rec, &places).await.unwrap();
    for name in ["grafana", "sls"] {
        let sec = &bundle["sections"][name];
        assert_eq!(sec["narrowed_to_service"], json!(false), "{sec}");
        assert!(sec["service_note"]["zh"].as_str().unwrap().starts_with("没有按服务筛选"), "{sec}");
        assert!(sec.get("environment").is_none() && !sec.to_string().contains("production"), "{sec}");
    }
}

/// sls_logs and sls_histogram by site and environment (gap 2026-11-29): no logstore reads the place's first SLS
/// logstore, with its project and region, and says which (`place`); a logstore named with the place takes its project
/// from there; one the place does not list is refused, saying what is set there. Project / logstore alone still work.
#[tokio::test]
async fn sls_logs_and_histogram_take_a_site_and_env() {
    use base64::Engine;
    let path = sls_place_db(&[("qat-logs", "app-log")]);
    {
        let mut conn = rusqlite::Connection::open(&path).unwrap();
        let one = |p: &str, r: Option<&str>| crate::sites::SiteSlsLogstore { project: p.into(), logstore: "app-log".into(), region: r.map(str::to_owned) };
        crate::sites::set_sls_logstores(&mut conn, "CP", "QAT", &[one("qat-logs", Some("zz-place-two")), one("other-logs", None)]).unwrap();
    }
    let (first, second) = (serve(answer).await, serve(answer).await);
    let places = FakePlaces { db: Some(path.clone()), sls_regions: vec![("zz-place-one", first.url.clone()), ("zz-place-two", second.url.clone())], ..FakePlaces::new(&first) };
    let window = |extra: serde_json::Value| {
        let mut args = json!({ "from": 1_700_000_000, "to": 1_700_003_600 });
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        args
    };
    let gate = FakeGate::default();
    for tool in ["sls_histogram", "sls_logs"] {
        let before = second.requests().len();
        let out = call_tool(tool, window(json!({ "site": "cp", "env": "qat" })), &gate, &places).await.unwrap_or_else(|e| panic!("{tool}: {e:?}"));
        assert_eq!(out["place"]["project"], json!("qat-logs"), "{tool}: {out}");
        assert_eq!((out["place"]["site"].as_str(), out["place"]["logstore"].as_str()), (Some("CP"), Some("app-log")), "{tool}: {out}");
        assert_eq!(out["place"]["others"], json!(["other-logs/app-log"]), "{tool}: the rest are named: {out}");
        assert!(second.requests().len() > before, "{tool}: read in the logstore's own region");
    }
    // The next page keeps the place, so it is read in the same region.
    let page = run("sls_logs", window(json!({ "site": "CP", "env": "QAT", "line": 1 })), &places).await.unwrap();
    let cursor = page["nextCursor"].as_str().unwrap_or_else(|| panic!("{page}"));
    let search: serde_json::Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(cursor).unwrap()).unwrap();
    assert_eq!((search["project"].as_str(), search["site"].as_str(), search["env"].as_str()), (Some("qat-logs"), Some("CP"), Some("QAT")), "{search}");
    // Named with the place: its project from there.
    let named = run("sls_histogram", window(json!({ "site": "CP", "env": "QAT", "logstore": "app-log", "project": "other-logs" })), &places).await.unwrap();
    assert_eq!(named["place"]["project"], json!("other-logs"), "{named}");
    // Disagreeing with the place: refused before SLS is asked, saying what the place has.
    let asked = first.requests().len() + second.requests().len();
    for args in [window(json!({ "site": "CP", "env": "QAT", "logstore": "nope-log" })), window(json!({ "site": "CP", "env": "QAT", "project": "elsewhere-logs", "logstore": "app-log" }))] {
        let error = run("sls_logs", args.clone(), &places).await.unwrap_err();
        assert_eq!(error.code, "INVALID_ARGS", "{args}");
        assert!(error.message_zh.contains("qat-logs/app-log") && error.message_en.contains("CP · QAT"), "{error:?}");
    }
    assert_eq!(run("sls_histogram", window(json!({ "site": "CP" })), &places).await.unwrap_err().code, "INVALID_ARGS");
    assert_eq!(run("sls_histogram", window(json!({ "site": "CP", "env": "UAT" })), &places).await.unwrap_err().code, "NOT_FOUND");
    assert_eq!(first.requests().len() + second.requests().len(), asked, "nothing reached SLS");
    // Project and logstore alone: as before, no place.
    let plain = run("sls_histogram", window(json!({ "project": "demo-project", "logstore": "app-log" })), &places).await.unwrap();
    assert!(plain.get("place").is_none() && plain["total"].is_number(), "{plain}");
    let _ = std::fs::remove_file(&path);
}

/// Gap 2026-11-29: argocd_diff for an AI hides a ConfigMap's values (keys, lengths and 值不同 stay); the owner's page,
/// calling the same `run`, gets them whole.
#[tokio::test]
async fn argocd_diff_hides_config_map_values_from_an_ai_only() {
    fn config_diffed(req: &Req) -> Resp {
        let path = req.path.split('?').next().unwrap_or("");
        if path.ends_with("/managed-resources") {
            return Resp::json(200, json!({ "items": [{ "kind": "ConfigMap", "name": "cms-config", "namespace": "fpms", "group": "",
                "targetState": json!({ "data": { "TOKEN": "target-plain-value" } }).to_string(),
                "normalizedLiveState": json!({ "data": { "TOKEN": "live-plain-value" } }).to_string() }] }));
        }
        if path == "/api/v1/applications/fpms-nt" {
            return Resp::json(200, json!({ "metadata": { "name": "fpms-nt" }, "spec": {}, "status": { "sync": { "status": "OutOfSync" },
                "resources": [{ "kind": "ConfigMap", "name": "cms-config", "namespace": "fpms", "group": "", "status": "OutOfSync" }] } }));
        }
        answer(req)
    }
    let mock = serve(config_diffed).await;
    let places = FakePlaces::new(&mock);
    let args = json!({ "site": "CP", "env": "QAT", "app": "fpms-nt" });
    let page = run("argocd_diff", args.clone(), &places).await.unwrap().to_string();
    assert!(page.contains("live-plain-value") && page.contains("target-plain-value"), "the owner's page: {page}");
    let ai = call_tool("argocd_diff", args, &FakeGate::default(), &places).await.unwrap().to_string();
    assert!(!ai.contains("plain-value") && ai.contains("TOKEN") && ai.contains("值不同"), "{ai}");
}

/// sls-colour 2026-11-29: sls_histogram's by_level adds `levels` (one per bucket) beside the counts; without it the
/// answer is as before; sls_logs refuses it.
#[tokio::test]
async fn sls_histogram_by_level_adds_the_level_split() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let args = json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_000, "to": 1_700_003_600 });
    let plain = run("sls_histogram", args.clone(), &places).await.unwrap();
    assert!(plain.get("levels").is_none(), "{plain}");
    let mut with = args.clone();
    with["by_level"] = json!(true);
    let split = run("sls_histogram", with.clone(), &places).await.unwrap();
    assert_eq!(split["levels"]["buckets"].as_array().map(Vec::len), plain["buckets"].as_array().map(Vec::len), "{split}");
    assert!(["words", "level"].contains(&split["levels"]["by"].as_str().unwrap_or_default()), "{split}");
    assert_eq!(run("sls_logs", with, &places).await.unwrap_err().code, "INVALID_ARGS");
}

/// UAT 1.16.0: sls_logs gives each log's packId / packMeta, and sls_context refused them under those names.
#[tokio::test]
async fn sls_context_takes_pack_id_as_sls_logs_spells_it() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let schema = (crate::ops::tools::spec("sls_context").unwrap().schema)();
    for args in [
        json!({ "project": "demo-project", "logstore": "app-log", "packId": "a-1", "packMeta": "m" }),
        json!({ "project": "demo-project", "logstore": "app-log", "pack_id": "a-1", "pack_meta": "m" }),
    ] {
        assert_eq!(crate::ai_bridge::schema::validate(&schema, &args), Ok(()), "{args}");
        let code = run("sls_context", args.clone(), &places).await.err().map(|e| e.code);
        assert_ne!(code.as_deref(), Some("INVALID_ARGS"), "{args}");
    }
    for args in [json!({ "logstore": "app-log", "packId": "a-1" }), json!({ "logstore": "app-log", "pack_meta": "m" })] {
        let err = run("sls_context", args.clone(), &places).await.unwrap_err();
        assert_eq!(err.code, "INVALID_ARGS", "{args}");
    }
}

/// UAT 1.16.0: grafana_coverage with labels and no site/env answered datasources: [] ("no place"). The labels given are
/// checked as they are: the UAT gateway has unique_cluster_name=platform-fpms-uat, the prod one does not.
#[tokio::test]
async fn coverage_with_labels_and_no_place_checks_those_labels() {
    let mock = serve(|req: &Req| {
        let path = req.path.split('?').next().unwrap_or("").to_owned();
        match path.as_str() {
            "/api/datasources" => Resp::json(200, json!([
                { "uid": "dfooynt3zugw0d", "name": "gateway-singapore-test", "type": "prometheus" },
                { "uid": "bfnz9vkosgyrke", "name": "gateway-singapore-prod", "type": "prometheus" },
            ])),
            "/api/datasources/uid/dfooynt3zugw0d/resources/api/v1/label/unique_cluster_name/values" => Resp::json(200, json!({ "status": "success", "data": ["platform-fpms-uat"] })),
            "/api/datasources/uid/bfnz9vkosgyrke/resources/api/v1/label/unique_cluster_name/values" => Resp::json(200, json!({ "status": "success", "data": [] })),
            _ => Resp::json(404, json!({ "message": "not found" })),
        }
    })
    .await;
    let places = FakePlaces::new(&mock);
    let out = run("grafana_coverage", json!({ "labels": [{ "name": "unique_cluster_name", "value": "platform-fpms-uat" }], "from": "now-1h", "to": "now" }), &places).await.unwrap();
    let state = |uid: &str| out["datasources"].as_array().unwrap().iter().find(|d| d["uid"] == uid).map(|d| d["state"].clone());
    assert_eq!((state("dfooynt3zugw0d"), state("bfnz9vkosgyrke")), (Some(json!("covered")), Some(json!("not_covered"))), "{out}");
}

/// UAT 1.16.0: CP UAT's Argo CD showed credentials_rejected for ~10 minutes while argocd_list_apps worked: a 403 on
/// one app (a right the account lacks for that app, after a login that worked) was kept as the address's status.
#[test]
fn an_argo_403_on_one_app_does_not_mark_the_address_rejected() {
    let err = |code: &str| Err(BridgeError::new(code, "", "", false));
    assert_eq!(super::tools::record_word_for(Endpoint::ArgoCd, &err("FORBIDDEN")), None);
    assert_eq!(super::tools::record_word_for(Endpoint::ArgoCd, &err("CREDENTIALS_REJECTED")), Some("credentials_rejected"));
    // Vault answers 403 for a token it does not take: that one still counts.
    assert_eq!(super::tools::record_word_for(Endpoint::Vault, &err("FORBIDDEN")), Some("credentials_rejected"));
    assert_eq!(super::tools::record_word_for(Endpoint::ArgoCd, &Ok(json!([]))), Some("ok"));
}

/// Owner 2026-12-01 (docs/upgrade/sls-nested-logs-plan-2026-12-01.md): a pm2 batch (several pino lines in one SLS log)
/// reaches an AI with each line as appLogs beside the untouched fields, inside the answer's size; the UI's own read is
/// unchanged; a log too big with them keeps its fields and says how many were left out.
#[tokio::test]
async fn an_ai_gets_a_pm2_batchs_lines_as_app_logs_within_the_answers_size() {
    static FIXTURES: &str = include_str!("../../../src/workbench/vault/sls/fixtures/appLogs.json");
    let shapes: serde_json::Value = serde_json::from_str(FIXTURES).unwrap();
    let batch = shapes["pm2Batch"].as_str().unwrap().to_owned();
    let huge = "x".repeat(230 * 1024);
    let (content, filler) = (batch.clone(), huge.clone());
    let mock = serve(move |req: &Req| {
        let row = |i: usize| json!({ "__time__": "1796096612", "__tag__:__pack_id__": format!("P-{i}"), "__pack_meta__": format!("0|M|{i}|0"), "content": content, "big": if i == 0 && req.path.contains("huge") { filler.as_str() } else { "" } });
        if req.path.contains("context_log") {
            return Resp::json(200, json!({ "logs": [row(1), row(2)], "back_lines": 1, "forward_lines": 1, "progress": "Complete" }));
        }
        Resp::json(200, json!([row(0), row(1), json!({ "__time__": "1796096612", "content": "plain line" })])).with("x-log-progress", "Complete")
    })
    .await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let args = json!({ "project": "demo-project", "logstore": "app-log", "from": 1_796_000_000, "to": 1_796_100_000, "query": "*" });
    let ai = call_tool("sls_logs", args.clone(), &gate, &places).await.unwrap();
    let logs = ai["logs"].as_array().unwrap();
    assert_eq!(logs.len(), 3, "{ai}");
    assert_eq!(logs[0]["fields"]["content"], json!(batch), "the fields stay as they were");
    let app = logs[0]["appLogs"].as_array().expect("appLogs");
    assert_eq!(app.iter().map(|a| a["levelName"].as_str().unwrap()).collect::<Vec<_>>(), ["35", "INFO", "WARN", "35", "WARN", "INFO"]);
    assert_eq!((app[0]["timeMyt"].clone(), app[0]["field"].clone()), (json!("2026-12-01 11:43:31.226 MYT"), json!("content")));
    assert!(logs[2].get("appLogs").is_none(), "a log that is no batch has none");
    assert!(ai.to_string().len() <= 224 * 1024);
    // The UI's own read: no appLogs.
    let ui = run("sls_logs", args.clone(), &places).await.unwrap();
    assert!(ui["logs"].as_array().unwrap().iter().all(|l| l.get("appLogs").is_none()), "{ui}");

    // A first log over the size with them keeps its fields and says how many were left out; the rest wait for the next page.
    let mut huge_args = args.clone();
    huge_args["query"] = json!("huge");
    let cut = call_tool("sls_logs", huge_args, &gate, &places).await.unwrap();
    let first = &cut["logs"][0];
    assert_eq!((first.get("appLogs"), first["appLogsLeftOut"].clone()), (None, json!(6)), "{}", first["appLogsLeftOut"]);
    assert_eq!(first["fields"]["big"].as_str().map(str::len), Some(huge.len()));
    assert_eq!((cut["logs"].as_array().unwrap().len(), cut["truncated"].clone()), (1, json!(true)));

    // sls_context's logs carry them as well.
    let context = call_tool("sls_context", json!({ "project": "demo-project", "logstore": "app-log", "packId": "P-0", "packMeta": "0|M|0|0" }), &gate, &places).await.unwrap();
    assert!(context["logs"].as_array().unwrap().iter().all(|l| l["appLogs"].as_array().map(Vec::len) == Some(6)), "{context}");
}

/// Owner 2026-12-01: a field whose msg Node's util.inspect printed reaches an AI read as JSON (`unpacked`) beside the
/// untouched field, from sls_logs and sls_context (sls_find shares its post-step); the UI's read has none; a first log
/// too big leaves `unpacked` out before its appLogs.
#[tokio::test]
async fn an_ai_gets_fields_node_printed_as_unpacked_json_within_the_answers_size() {
    static APP: &str = include_str!("../../../src/workbench/vault/sls/fixtures/appLogs.json");
    static LOOSE: &str = include_str!("../../../src/workbench/vault/sls/fixtures/looseLogs.json");
    let (app, loose): (serde_json::Value, serde_json::Value) = (serde_json::from_str(APP).unwrap(), serde_json::from_str(LOOSE).unwrap());
    let case = |id: &str| loose["cases"].as_array().unwrap().iter().find(|c| c["id"] == id).unwrap().clone();
    let owner = case("ownerSingleLog");
    let (content, batch) = (owner["text"].as_str().unwrap().to_owned(), app["pm2BatchInspectMsg"].as_str().unwrap().to_owned());
    // Huge: a pm2 batch, a msg of 100 KB Node printed, and 60 KB of filler: it fits without `unpacked` only.
    let wide = json!({ "level": 50, "msg": format!("{{ a: '{}' }}", "x".repeat(100 * 1024)) }).to_string();
    let filler = "y".repeat(60 * 1024);
    let (c, b, w, f) = (content.clone(), batch.clone(), wide.clone(), filler.clone());
    let mock = serve(move |req: &Req| {
        if req.path.contains("huge") {
            return Resp::json(200, json!([{ "__time__": "1796096612", "content": b, "wide": w, "big": f }, { "__time__": "1796096612", "content": c }])).with("x-log-progress", "Complete");
        }
        let row = |i: usize| json!({ "__time__": "1796096612", "__tag__:__pack_id__": format!("P-{i}"), "__pack_meta__": format!("0|M|{i}|0"), "content": c, "pm2": b });
        if req.path.contains("context_log") {
            return Resp::json(200, json!({ "logs": [row(1), row(2)], "back_lines": 1, "forward_lines": 1, "progress": "Complete" }));
        }
        Resp::json(200, json!([row(0), json!({ "__time__": "1796096612", "content": "{\"level\":30,\"msg\":\"fine\"}" })])).with("x-log-progress", "Complete")
    })
    .await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let args = json!({ "project": "demo-project", "logstore": "app-log", "from": 1_796_000_000, "to": 1_796_100_000, "query": "*" });
    let ai = call_tool("sls_logs", args.clone(), &gate, &places).await.unwrap();
    let logs = ai["logs"].as_array().unwrap();
    assert_eq!(logs[0]["fields"]["content"], json!(content), "the field stays as it was");
    assert_eq!(logs[0]["unpacked"], json!({ "content": { "from": "json", "value": owner["expect"]["json"] } }), "{ai}");
    assert_eq!(logs[0]["appLogs"][0]["fields"]["msg"], case("screenshot/inspect")["expect"]["json"], "the batch's msg is the object");
    assert!(logs[1].get("unpacked").is_none(), "plain JSON adds nothing");
    let ui = run("sls_logs", args.clone(), &places).await.unwrap();
    assert!(ui["logs"].as_array().unwrap().iter().all(|l| l.get("unpacked").is_none()), "{ui}");

    let context = call_tool("sls_context", json!({ "project": "demo-project", "logstore": "app-log", "packId": "P-0", "packMeta": "0|M|0|0" }), &gate, &places).await.unwrap();
    assert!(context["logs"].as_array().unwrap().iter().all(|l| l["unpacked"]["content"]["from"] == "json" && l["appLogs"].as_array().map(Vec::len) == Some(2)), "{context}");

    let mut huge = args.clone();
    huge["query"] = json!("huge");
    let cut = call_tool("sls_logs", huge, &gate, &places).await.unwrap();
    let first = &cut["logs"][0];
    assert_eq!((first.get("unpacked"), first["unpackedLeftOut"].clone()), (None, json!(true)));
    assert_eq!((first["appLogs"].as_array().map(Vec::len), first.get("appLogsLeftOut")), (Some(2), None), "appLogs stay while they fit");
    assert!(cut.to_string().len() <= 224 * 1024 + 4096);
}

/// 11-30: an AI guessed for five minutes at a Services list that only page_choices fills. Without page_choices the
/// answer names the Active Choices parameters left empty and the call that reads them; Penguin's own form gets none.
#[tokio::test]
async fn jenkins_builds_without_page_choices_says_how_to_read_active_choices() {
    let mock = serve(|req: &Req| match req.path.split('?').next().unwrap_or("") {
        "/job/DEMO/job/deploy/api/json" => Resp::json(200, json!({ "fullName": "DEMO/deploy", "buildable": true, "builds": [], "property": [{ "parameterDefinitions": [
            { "name": "ENV", "type": "ChoiceParameterDefinition", "description": "", "choices": ["QAT", "UAT"], "defaultParameterValue": { "value": "QAT" } },
            { "name": "Services", "type": "CascadeChoiceParameter", "description": "" },
        ] }] })),
        _ => Resp::text(404, ""),
    })
    .await;
    let places = FakePlaces::new(&mock);
    let out = tools::jenkins_builds(json!({ "job": "DEMO/deploy", "limit": 3 }), &places, false).await.unwrap();
    assert_eq!(out["needsPageChoices"]["candidates"], json!(["Services"]), "{out}");
    assert_eq!(out["needsPageChoices"]["retry"], json!({ "job": "DEMO/deploy", "limit": 3, "page_choices": true }));
    assert!(out["parameters"][1]["choicesNote"].as_str().unwrap().contains("page_choices: true"), "{out}");
    let form = tools::jenkins_builds(json!({ "job": "DEMO/deploy" }), &places, true).await.unwrap();
    assert!(form.get("needsPageChoices").is_none());
}

#[tokio::test]
async fn jenkins_and_argocd_writes_are_worded_and_their_preview_stays_the_arguments() {
    let mock = serve(answer).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate { deny: true, ..Default::default() };
    let trigger = json!({
        "idempotency_key": "cp-uat-create-player-internal-route-hmac-r1-20261202",
        "job": "FPMS_NT/FPMS-NT-SWIM-CREATE",
        "parameters": { "ENV_TYPE": "uat", "FPMS_NT_SERVICES": "player-private,promotion,ccms,ccms-rust,payment-public,provider-public", "FPMS_SERVICES": "mgnt,mgnt-webserver", "FRONTEND": true, "NAMESPACE": "player-internal-route-r1", "SITE": "cp" }
    });
    let calls = [
        ("jenkins_trigger", trigger),
        ("jenkins_abort", json!({ "job": "FPMS_NT/FPMS-NT-SWIM-CREATE", "build": 42 })),
        ("argocd_sync", json!({ "app": "fpms-nt-player", "env": "QAT", "revision": "release/1.42", "site": "CP" })),
        ("argocd_sync_resource", json!({ "app": "fpms-nt-player", "env": "QAT", "site": "CP", "kind": "Deployment", "resource": "player", "namespace": "fpms-nt", "group": "apps" })),
        ("argocd_restart", json!({ "app": "fpms-nt-player", "env": "QAT", "site": "CP", "kind": "Deployment", "resource": "player", "namespace": "fpms-nt", "version": "v1", "group": "apps" })),
        ("argocd_restart_pod", json!({ "app": "fpms-nt-player", "env": "QAT", "namespace": "fpms-nt", "pod": "player-private-rollout-6d9f7c8b5-x2k4q", "site": "CP" })),
        ("argocd_rollback", json!({ "app": "fpms-nt-payment", "env": "UAT", "id": 37, "site": "CP" })),
        // The owner's case of 2026-12-24 (a Rollout), and a build that names its branch (asked on 12-07 to see it).
        ("argocd_restart", json!({ "app": "fpms-nt-public-uat", "env": "UAT", "site": "NP", "kind": "Rollout", "resource": "provider-public", "namespace": "fpms-nt", "group": "argoproj.io" })),
        ("jenkins_trigger", json!({ "job": "FPMS_NT/player-service-deploy", "parameters": { "SITE": "np", "ENV_TYPE": "uat", "BRANCH": "release/1.42", "FPMS_NT_SERVICES": "player-private,provider-public", "SKIP_TESTS": false, "NAMESPACE": "default" } })),
    ];
    for (tool, args) in &calls {
        let _ = call_tool(tool, args.clone(), &gate, &places).await;
    }
    let asked = gate.asked.lock().unwrap();
    assert_eq!(asked.len(), calls.len());
    for ((tool, args), (_, _, _, summary)) in calls.iter().zip(asked.iter()) {
        // The audit's payload_shape comes from the preview: it is the arguments laid out exactly as before.
        assert_eq!(summary.payload_preview, serde_json::to_string_pretty(args).unwrap(), "{tool}");
        assert_eq!(summary.diff, None, "{tool}");
        assert!(summary.readable.as_ref().is_some_and(|r| !r.headline.zh.is_empty() && !r.sections.is_empty()), "{tool}");
    }
    // The screenshot's preview, byte for byte.
    assert_eq!(asked[0].3.payload_preview, "{\n  \"idempotency_key\": \"cp-uat-create-player-internal-route-hmac-r1-20261202\",\n  \"job\": \"FPMS_NT/FPMS-NT-SWIM-CREATE\",\n  \"parameters\": {\n    \"ENV_TYPE\": \"uat\",\n    \"FPMS_NT_SERVICES\": \"player-private,promotion,ccms,ccms-rust,payment-public,provider-public\",\n    \"FPMS_SERVICES\": \"mgnt,mgnt-webserver\",\n    \"FRONTEND\": true,\n    \"NAMESPACE\": \"player-internal-route-r1\",\n    \"SITE\": \"cp\"\n  }\n}");
    assert_eq!(asked[0].3.readable.as_ref().unwrap().headline.zh, "在 CP UAT 部署 8 个服务和前端");
    for (index, name, tool) in [
        (0, "jenkins-trigger", "jenkins_trigger"),
        (2, "argocd-sync", "argocd_sync"),
        (5, "argocd-restart-pod", "argocd_restart_pod"),
        (6, "argocd-rollback", "argocd_rollback"),
        (7, "argocd-restart", "argocd_restart"),
        (8, "jenkins-trigger-branch", "jenkins_trigger"),
    ] {
        crate::ai_bridge::readable::assert_fixture(name, tool, &asked[index].3);
    }
    // The first screen: the branch and the revision are there, not only in the details.
    let first = |index: usize, tool: &str| crate::ai_bridge::readable::facts(tool, None, None, &asked[index].3.cleaned());
    assert!(first(8, "jenkins_trigger").strip.iter().any(|r| r.raw_key.as_deref() == Some("BRANCH")));
    assert!(first(2, "argocd_sync").strip.iter().any(|r| r.raw_key.as_deref() == Some("revision")));
    assert_eq!(first(7, "argocd_restart").object.value.zh, "provider-public");
}

// --- sls_logs with at (plan sls-open-in-place §5.2) ------------------------------------------------------------------

/// The newest log of `seconds_store`; its window is the hour before it.
const LAST_SECOND: i64 = 1_700_003_639;

/// 250 logs, one a second, `P-<i>` the i-th newest (at LAST_SECOND - i), each with `big` bytes of text: counts and
/// pages as SLS gives them, by window, order, offset and line.
fn seconds_store(big: usize) -> impl Fn(&Req) -> Resp + Send + Sync + 'static {
    move |req| {
        let q: std::collections::HashMap<String, String> = url::form_urlencoded::parse(req.path.split_once('?').map_or("", |p| p.1).as_bytes()).into_owned().collect();
        let num = |k: &str| q.get(k).and_then(|v| v.parse::<i64>().ok()).unwrap_or(0);
        let mut ids: Vec<i64> = (0..250).filter(|i| (num("from")..num("to")).contains(&(LAST_SECOND - i))).collect();
        if q.get("type").map(String::as_str) == Some("histogram") {
            return Resp::json(200, json!([{ "from": num("from"), "to": num("to"), "count": ids.len(), "progress": "Complete" }])).with("x-log-progress", "Complete");
        }
        if q.get("reverse").map(String::as_str) != Some("true") {
            ids.reverse();
        }
        let rows: Vec<_> = ids
            .into_iter()
            .skip(num("offset") as usize)
            .take(q.get("line").map_or(100, |_| num("line") as usize))
            .map(|i| json!({ "__time__": (LAST_SECOND - i).to_string(), "__tag__:__pack_id__": format!("P-{i}"), "__pack_meta__": format!("0|M|{i}|0"), "text": "x".repeat(big) }))
            .collect();
        Resp::json(200, json!(rows)).with("x-log-progress", "Complete")
    }
}

/// sls_logs over the hour of `seconds_store`, newest first in pages of 20, at the log `P-<i>`.
fn at_log(i: i64) -> serde_json::Value {
    json!({ "project": "demo-project", "logstore": "app-log", "from": LAST_SECOND + 1 - 3600, "to": LAST_SECOND + 1, "line": 20, "reverse": true, "at": { "time": LAST_SECOND - i, "pack_id": format!("P-{i}"), "pack_meta": format!("0|M|{i}|0") } })
}

fn pack_ids(answer: &serde_json::Value) -> Vec<String> {
    answer["logs"].as_array().unwrap().iter().map(|l| l["packId"].as_str().unwrap().to_owned()).collect()
}

fn offset_of(cursor: &serde_json::Value) -> u64 {
    use base64::Engine;
    let search: serde_json::Value = serde_json::from_slice(&base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(cursor.as_str().unwrap()).unwrap()).unwrap();
    search["offset"].as_u64().unwrap()
}

/// A gate that allows every call and paces the AI as the app does, here one call a minute per family.
struct PacedGate(sls::insight::RateLimit);

#[async_trait]
impl Gate for PacedGate {
    async fn check(&self, _: &Capability, _: Option<&str>, _: Option<&str>, _: ConfirmSummary) -> Result<(), BridgeError> {
        Ok(())
    }
    fn refuses(&self, _tool: &str, _: &Capability, _: Option<&str>, _: Option<&str>) -> bool {
        false
    }
    fn pace(&self, tool: &str) -> Result<(), BridgeError> {
        sls::insight::family(tool).map_or(Ok(()), |family| self.0.take(family))
    }
}

/// The page that holds the log, cut from the read that found it (its own count; more when logs follow it), and
/// located: the same for the logs page and the AI. An AI's call is one paced call whatever it reads inside.
#[tokio::test]
async fn sls_logs_at_answers_the_page_and_located() {
    let mock = serve(seconds_store(0)).await;
    let places = FakePlaces::new(&mock);
    let ui = run("sls_logs", at_log(137), &places).await.unwrap();
    assert_eq!(ui["located"], json!({ "found": true, "offset": 137, "page": 7, "row": 17 }));
    assert_eq!(pack_ids(&ui), (120..140).map(|i| format!("P-{i}")).collect::<Vec<_>>());
    assert_eq!((ui["count"].clone(), ui["complete"].clone()), (json!(20), json!(true)));
    assert_eq!(offset_of(&ui["nextCursor"]), 140, "the next page starts after this one");
    let sent: Vec<String> = mock.requests().iter().map(|r| r.path.split_once('?').unwrap().1.split('&').filter(|p| p.starts_with("type=") || p.starts_with("line=") || p.starts_with("offset=")).collect::<Vec<_>>().join("&")).collect();
    assert_eq!(sent, ["type=histogram", "type=log&line=100&offset=100"], "one count and one read of 100");
    let gate = PacedGate(sls::insight::RateLimit::new(1));
    let ai = call_tool("sls_logs", at_log(137), &gate, &places).await.unwrap();
    assert_eq!((ai["located"].clone(), pack_ids(&ai)), (ui["located"].clone(), pack_ids(&ui)));
    let before = mock.requests().len();
    assert_eq!(call_tool("sls_logs", at_log(137), &gate, &places).await.unwrap_err().code, "RATE_LIMITED");
    assert_eq!(mock.requests().len(), before, "the paced call never reaches SLS");
    // Not placed: page 1 with why.
    let outside = run("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_040, "to": 1_700_000_100, "line": 20, "at": at_log(5)["at"] }), &places).await.unwrap();
    assert_eq!(outside["located"], json!({ "found": false, "why": "outside_window" }));
    // Without at, nothing changes: no located.
    assert!(run("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1, "to": 2 }), &places).await.unwrap().get("located").is_none());
}

/// at reads its own page: never with offset or a cursor, only on sls_logs, and only with the logstore the log came
/// from (a place's first logstore may not hold it); a bad log is refused. None of these reaches SLS.
#[tokio::test]
async fn at_is_refused_with_offset_cursor_and_on_other_tools() {
    let mock = serve(seconds_store(0)).await;
    let places = FakePlaces::new(&mock);
    let first = run("sls_logs", json!({ "project": "demo-project", "logstore": "app-log", "from": 1_700_000_040, "to": 1_700_003_640, "line": 20 }), &places).await.unwrap();
    let cursor = first["nextCursor"].clone();
    let sent = mock.requests().len();
    let with = |extra: serde_json::Value| {
        let mut args = at_log(137);
        args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
        args
    };
    let mut no_logstore = at_log(137);
    no_logstore.as_object_mut().unwrap().remove("logstore");
    no_logstore.as_object_mut().unwrap().extend(json!({ "site": "CP", "env": "QAT" }).as_object().unwrap().clone());
    for (tool, args, says) in [
        ("sls_logs", with(json!({ "offset": 0 })), "give no offset"),
        ("sls_logs", with(json!({ "cursor": cursor })), "not with cursor"),
        ("sls_histogram", with(json!({ "line": null, "reverse": null })), "takes no line, offset, reverse, field or at"),
        ("sls_field_values", with(json!({ "line": null, "reverse": null, "field": "level" })), "by_level or at"),
        ("sls_logs", no_logstore, "at needs the logstore the log came from"),
        ("sls_logs", with(json!({ "at": { "time": 1, "pack_id": "P 1", "pack_meta": "m" } })), "packId"),
        ("sls_logs", with(json!({ "at": { "time": 1, "pack_id": "P-1" } })), "pack_meta"),
        ("sls_logs", with(json!({ "at": { "time": 1, "pack_id": "P-1", "pack_meta": "m", "row": 3 } })), "row"),
        ("sls_logs", with(json!({ "line": 0 })), "line is 1-100"),
    ] {
        let e = run(tool, args.clone(), &places).await.unwrap_err();
        assert_eq!(e.code, "INVALID_ARGS", "{tool} {args}");
        assert!(e.message_en.contains(says), "{tool}: {}", e.message_en);
    }
    assert_eq!(mock.requests().len(), sent, "no refusal reaches SLS");
}

/// nextCursor of an at page starts after its last delivered log: a middle slice of a short read still has more, the
/// last slice has none, and a page cut to the AI's answer size goes on after the logs it delivered.
#[tokio::test]
async fn an_at_page_next_cursor_starts_after_the_page() {
    let mock = serve(seconds_store(0)).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    // P-237: 180 logs come before its minute, so the read is 160..249 (90, short) and its page 12 is 220..239.
    let page = call_tool("sls_logs", at_log(237), &gate, &places).await.unwrap();
    assert_eq!(page["located"], json!({ "found": true, "offset": 237, "page": 12, "row": 17 }));
    assert_eq!((page["count"].clone(), offset_of(&page["nextCursor"])), (json!(20), 240));
    let next = call_tool("sls_logs", json!({ "cursor": page["nextCursor"] }), &gate, &places).await.unwrap();
    assert_eq!(pack_ids(&next), (240..250).map(|i| format!("P-{i}")).collect::<Vec<_>>());
    assert!(next.get("nextCursor").is_none());
    // The last page of a short read: no more.
    let last = call_tool("sls_logs", at_log(245), &gate, &places).await.unwrap();
    assert_eq!((last["located"]["page"].clone(), last["count"].clone()), (json!(13), json!(10)));
    assert!(last.get("nextCursor").is_none(), "{}", last["located"]);
    // Logs of 30 KB: the AI's answer holds fewer than 20; located still says where the log is.
    let mock = serve(seconds_store(30 * 1024)).await;
    let places = FakePlaces::new(&mock);
    let cut = call_tool("sls_logs", at_log(137), &gate, &places).await.unwrap();
    let delivered = pack_ids(&cut).len() as u64;
    assert!(delivered < 20 && cut["truncated"] == json!(true), "{delivered}");
    assert_eq!(cut["located"], json!({ "found": true, "offset": 137, "page": 7, "row": 17 }));
    assert_eq!(offset_of(&cut["nextCursor"]), 120 + delivered);
}

/// A rerun's job shaped like the plan's example (#25473 of FPMS-NT-SWIM-UPDATE; values made up): plain parameters, two
/// hidden references Jenkins' form fills in (IMAGE_TAG worked out otherwise than #25473 had it, CHART_VERSION as it
/// had it), a password, one added since (SKIP_TESTS) and one removed since (OLD_FLAG). #25474 ran with a choice no
/// longer offered.
const SWIM: &str = "/job/FPMS_NT/job/FPMS-NT-SWIM-UPDATE";

fn swim(req: &Req) -> Resp {
    swim_at(req, "img-def")
}

/// `swim` with Jenkins' form filling in `image` for IMAGE_TAG.
fn swim_at(req: &Req, image: &str) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    let plain = |name: &str, kind: &str, description: &str, default: serde_json::Value| json!({ "name": name, "type": kind, "description": description, "defaultParameterValue": { "value": default } });
    let s = |name: &str, value: &str| json!({ "_class": "hudson.model.StringParameterValue", "name": name, "value": value });
    let ran = |env: &str| json!([
        s("ENV_TYPE", env), s("NAMESPACE", "threebilliondrop-enhance"), s("FPMS_NT_SERVICES", "ccms-web"), s("VERSION", "121212121"), s("IMAGE_TAG", "img-abc,"),
        s("CHART_VERSION", "chart-1.8.2,"), { "_class": "hudson.model.PasswordParameterValue", "name": "DEPLOY_PASSWORD" },
        { "_class": "hudson.model.BooleanParameterValue", "name": "USE_DOCKER_CACHE", "value": true },
        s("OLD_FLAG", "true")
    ]);
    match (req.method.as_str(), path.strip_prefix(SWIM).unwrap_or("-")) {
        ("GET", "/api/json") => Resp::json(200, json!({ "fullName": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "buildable": true,
            "property": [{ "parameterDefinitions": [
                { "name": "ENV_TYPE", "type": "ChoiceParameterDefinition", "description": "", "choices": ["qat", "uat"], "defaultParameterValue": { "value": "qat" } },
                plain("NAMESPACE", "StringParameterDefinition", "", json!("")),
                plain("FPMS_NT_SERVICES", "StringParameterDefinition", "", json!("")),
                plain("VERSION", "StringParameterDefinition", "Required", json!("")),
                { "name": "IMAGE_TAG", "type": "DynamicReferenceParameter", "description": "" },
                { "name": "CHART_VERSION", "type": "DynamicReferenceParameter", "description": "" },
                plain("DEPLOY_PASSWORD", "PasswordParameterDefinition", "", json!("pw-default-1")),
                plain("SKIP_TESTS", "BooleanParameterDefinition", "", json!(false)),
                plain("USE_DOCKER_CACHE", "BooleanParameterDefinition", "", json!(true)),
            ] }],
            "builds": [{ "number": 25473, "queueId": 88001, "result": "SUCCESS", "building": false, "timestamp": 1_765_000_000_000i64, "duration": 1000, "actions": [{ "causes": [{ "userName": "albert" }] }, { "parameters": ran("uat") }] }]
        })),
        ("GET", "/25473/api/json") => Resp::json(200, json!({ "number": 25473, "building": false, "actions": [{ "parameters": ran("uat") }] })),
        ("GET", "/25474/api/json") => Resp::json(200, json!({ "number": 25474, "building": false, "actions": [{ "parameters": ran("prod") }] })),
        ("GET", "/build") => Resp::text(200, &format!(
            concat!(
                r#"<html><head data-crumb-header="Jenkins-Crumb" data-crumb-value="c"></head><body><form><div class="jenkins-form-item">"#,
                r#"<div name="parameter" class="hidden_uno_choice_parameter" id="choice-parameter-IMAGE_TAG"><input type="hidden" name="name" value="IMAGE_TAG" />"#,
                r#"<input type="hidden" name="value" value="{image}" /></div></div><div class="jenkins-form-item">"#,
                r#"<div name="parameter" class="hidden_uno_choice_parameter" id="choice-parameter-CHART_VERSION"><input type="hidden" name="name" value="CHART_VERSION" />"#,
                r#"<input type="hidden" name="value" value="chart-1.8.2" /></div></div></form></body></html>"#
            ),
            image = image
        )),
        ("POST", "/buildWithParameters") => Resp::text(201, "").with("Location", "http://x/queue/item/9/"),
        _ => Resp::text(404, ""),
    }
}

fn rerun_args(from: u64, parameters: serde_json::Value) -> serde_json::Value {
    json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "from_build": from, "parameters": parameters })
}

/// The last form posted to buildWithParameters, sorted by name.
fn sent_form(mock: &Mock) -> Vec<(String, String)> {
    let body = mock.requests().into_iter().rev().find(|r| r.path.ends_with("/buildWithParameters")).expect("a build was started").body;
    let mut form: Vec<(String, String)> = url::form_urlencoded::parse(body.as_bytes()).into_owned().collect();
    form.sort();
    form
}

/// Plan §6.2: one dialog (the rerun card, its own target), and what it showed is what is started.
#[tokio::test]
async fn jenkins_trigger_from_build_asks_with_the_rerun_card_and_runs_what_was_shown() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let out = call_tool("jenkins_trigger", rerun_args(25473, json!({ "VERSION": "121212122" })), &gate, &places).await.unwrap();
    let asked = gate.asked.lock().unwrap();
    assert_eq!(asked.len(), 1);
    let (cap, _, _, summary) = &asked[0];
    assert_eq!((cap.as_str(), summary.title.as_str(), summary.target.as_str()), ("jenkins.trigger", "照 #25473 重跑 Jenkins 构建", "Jenkins · FPMS_NT/FPMS-NT-SWIM-UPDATE · 重跑 #25473"));
    crate::ai_bridge::readable::assert_fixture("jenkins-rerun", "jenkins_trigger", summary);
    let pairs = |items: &[(&str, &str)]| items.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect::<Vec<_>>();
    assert_eq!(sent_form(&mock), pairs(&[
        ("CHART_VERSION", "chart-1.8.2"),
        ("ENV_TYPE", "uat"),
        ("FPMS_NT_SERVICES", "ccms-web"),
        ("IMAGE_TAG", "img-def"),
        ("NAMESPACE", "threebilliondrop-enhance"),
        ("SKIP_TESTS", "false"),
        ("USE_DOCKER_CACHE", "true"),
        ("VERSION", "121212122"),
    ]));
    assert_eq!((out["queueId"].clone(), out["fromBuild"].clone()), (json!(9), json!(25473)));
    let names = |key: &str| out[key].as_array().unwrap().iter().map(|r| r["name"].as_str().unwrap().to_owned()).collect::<Vec<_>>();
    assert_eq!((names("changed"), names("notCopied")), (vec!["VERSION".to_owned(), "IMAGE_TAG".into(), "SKIP_TESTS".into()], vec!["DEPLOY_PASSWORD".to_owned(), "OLD_FLAG".into()]));
    assert!(out["next"].as_str().unwrap().contains("queueId is 9"), "{out}");
}

#[tokio::test]
async fn a_blocked_rerun_is_refused_without_asking() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let error = call_tool("jenkins_trigger", rerun_args(25474, json!({})), &gate, &places).await.unwrap_err();
    assert_eq!((error.code.as_str(), error.retryable), ("RERUN_BLOCKED", false));
    assert!(gate.asked.lock().unwrap().is_empty(), "nothing to allow: the owner is not asked");
    assert_eq!(error.details.as_deref().unwrap()["candidates"], json!([{ "name": "ENV_TYPE", "choices": ["qat", "uat"] }]));
    // The page's own Start is refused the same way.
    assert_eq!(run("jenkins_trigger", rerun_args(25474, json!({})), &places).await.unwrap_err().code, "RERUN_BLOCKED");
    assert!(mock.requests().iter().all(|r| r.method != "POST"), "nothing was triggered");
}

#[tokio::test]
async fn a_rerun_needs_the_read_permission_too() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    for deny in ["jenkins.read", "jenkins.trigger"] {
        let gate = RowGate { deny: vec![deny], ..Default::default() };
        let error = call_tool("jenkins_trigger", rerun_args(25473, json!({})), &gate, &places).await.unwrap_err();
        assert_eq!(error.code, "PERMISSION_DENIED", "{deny}");
        assert!(error.message_en.contains(deny), "{deny}: {}", error.message_en);
    }
    assert!(mock.requests().is_empty(), "Jenkins was never read");
}

/// Owner rule: secrets never go to the AI, in the preview or the answer; the build Penguin starts still carries them.
#[tokio::test]
async fn the_ai_never_sees_hidden_or_password_values_in_a_rerun() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let preview = call_tool("jenkins_builds", json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "rerun_of": 25473 }), &gate, &places).await.unwrap();
    let started = call_tool("jenkins_trigger", rerun_args(25473, json!({ "DEPLOY_PASSWORD": "typed-pw-1" })), &gate, &places).await.unwrap();
    // A blocked rerun (#25474) answers every row in RERUN_BLOCKED's details: those too, a password typed for it included.
    let blocked = call_tool("jenkins_trigger", rerun_args(25474, json!({ "DEPLOY_PASSWORD": "typed-pw-1" })), &gate, &places).await.unwrap_err();
    assert_eq!(blocked.code, "RERUN_BLOCKED");
    let details = blocked.details.as_deref().unwrap().clone();
    for text in [preview.to_string(), started.to_string(), details.to_string(), blocked.message_zh.clone(), blocked.message_en.clone()] {
        assert!(!["img-abc", "img-def", "chart-1.8.2", "typed-pw-1", "pw-default-1"].iter().any(|secret| text.contains(secret)), "{text}");
    }
    for name in ["IMAGE_TAG", "CHART_VERSION", "DEPLOY_PASSWORD"] {
        let shown = details["rows"].as_array().unwrap().iter().find(|r| r["name"] == name).unwrap();
        assert!(["old", "send"].iter().all(|key| shown.get(key).is_none_or(|v| v == jenkins::HIDDEN_FOR_AI)), "{shown}");
    }
    let hidden = preview["rerun"]["rows"].as_array().unwrap().iter().find(|r| r["name"] == "IMAGE_TAG").unwrap();
    assert_eq!((hidden["old"].clone(), hidden["send"].clone()), (json!(jenkins::HIDDEN_FOR_AI), json!(jenkins::HIDDEN_FOR_AI)));
    let form = sent_form(&mock);
    assert!(form.contains(&("IMAGE_TAG".into(), "img-def".into())) && form.contains(&("CHART_VERSION".into(), "chart-1.8.2".into())) && form.contains(&("DEPLOY_PASSWORD".into(), "typed-pw-1".into())), "{form:?}");
    // Penguin's own popup reads the same preview with the values.
    let own = tools::jenkins_builds(json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "rerun_of": 25473 }), &places, true).await.unwrap();
    let hidden = own["rerun"]["rows"].as_array().unwrap().iter().find(|r| r["name"] == "IMAGE_TAG").unwrap();
    assert_eq!((hidden["old"].clone(), hidden["send"].clone()), (json!("img-abc"), json!("img-def")));
}

#[tokio::test]
async fn jenkins_builds_rerun_of_previews_without_asking() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let gate = FakeGate::default();
    let out = call_tool("jenkins_builds", json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "rerun_of": 25473 }), &gate, &places).await.unwrap();
    assert_eq!(gate.asked.lock().unwrap().iter().map(|a| a.0.as_str()).collect::<Vec<_>>(), vec!["jenkins.read"], "a read, allowed by default");
    assert!(mock.requests().iter().all(|r| r.method != "POST"));
    assert_eq!((out["rerun"]["fromBuild"].clone(), out["rerun"]["blocked"].clone()), (json!(25473), json!(false)));
    let states: Vec<String> = out["rerun"]["rows"].as_array().unwrap().iter().map(|r| format!("{} {}", r["name"].as_str().unwrap(), r["state"].as_str().unwrap())).collect();
    assert_eq!(states, ["ENV_TYPE same", "NAMESPACE same", "FPMS_NT_SERVICES same", "VERSION same", "IMAGE_TAG hidden", "CHART_VERSION same", "DEPLOY_PASSWORD password", "SKIP_TESTS added", "USE_DOCKER_CACHE same", "OLD_FLAG removed"]);
    assert_eq!(out["builds"][0]["queueId"], json!(88001));
    assert!(out.get("needsPageChoices").is_none(), "the build page was read");
    assert_eq!(call_tool("jenkins_builds", json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "rerun_of": 1 }), &gate, &places).await.unwrap_err().code, "NOT_FOUND");
}

/// A closed gate or a Jenkins whose network is down: every row refuses, and `check` answers why.
struct ClosedGate(&'static str);

#[async_trait]
impl Gate for ClosedGate {
    async fn check(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>, _summary: ConfirmSummary) -> Result<(), BridgeError> {
        Err(BridgeError::new(self.0, "关着", "closed", true))
    }
    fn refuses(&self, _tool: &str, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        true
    }
    fn owner_denies(&self, _cap: &Capability, _site: Option<&str>, _env: Option<&str>) -> bool {
        false
    }
}

#[tokio::test]
async fn a_closed_gate_or_a_network_refusal_is_not_reported_as_a_denied_read() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    for code in ["LOGIN_REQUIRED", "NETWORK_DOWN"] {
        let error = call_tool("jenkins_trigger", rerun_args(25473, json!({})), &ClosedGate(code), &places).await.unwrap_err();
        assert_eq!(error.code, code, "the gate's own answer");
    }
    assert!(mock.requests().is_empty(), "Jenkins was never read");
}

#[tokio::test]
async fn a_blocked_rerun_lists_every_row_and_gives_no_ready_retry() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let args = rerun_args(25474, json!({}));
    let mut error = call_tool("jenkins_trigger", args.clone(), &FakeGate::default(), &places).await.unwrap_err();
    error.fill_retry(&args);
    let details = error.details.as_deref().unwrap();
    let states: Vec<String> = details["rows"].as_array().unwrap().iter().map(|r| format!("{} {}", r["name"].as_str().unwrap(), r["state"].as_str().unwrap())).collect();
    assert_eq!(states, ["ENV_TYPE stale", "NAMESPACE same", "FPMS_NT_SERVICES same", "VERSION same", "IMAGE_TAG hidden", "CHART_VERSION same", "DEPLOY_PASSWORD password", "SKIP_TESTS added", "USE_DOCKER_CACHE same", "OLD_FLAG removed"]);
    // The values are the user's to give: nothing to resend as it is.
    let candidates = details["candidates"].as_array().unwrap();
    assert!(details.get("retry").is_none() && candidates.iter().all(|c| c.get("set").is_none() && c.get("retry").is_none()), "{details}");
    assert!(details["fix"].as_str().unwrap().starts_with("ask the user"), "{details}");
}

#[tokio::test]
async fn rerun_of_with_choice_values_is_refused() {
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let args = json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "rerun_of": 25473, "choice_values": { "ENV_TYPE": "qat" } });
    let error = call_tool("jenkins_builds", args, &FakeGate::default(), &places).await.unwrap_err();
    assert_eq!((error.code.as_str(), error.message_en.as_str()), ("INVALID_ARGS", "invalid arguments: rerun_of reads the lists with that build's values; leave out choice_values"));
    assert!(mock.requests().is_empty());
}

/// A test's own database file, gone with it.
struct Db(std::path::PathBuf);

impl Db {
    fn new() -> Db {
        Db(std::env::temp_dir().join(format!("pgrerun-{}.sqlite3", uuid::Uuid::new_v4().simple())))
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

#[tokio::test]
async fn an_idempotent_rerun_replays_the_first_receipt() {
    let mock = serve(swim).await;
    let db = Db::new();
    let places = FakePlaces { db: Some(db.0.clone()), ..FakePlaces::new(&mock) };
    let gate = FakeGate::default();
    let args = json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "from_build": 25473, "parameters": { "VERSION": "121212122" }, "idempotency_key": "rerun-25473" });
    let first = call_tool("jenkins_trigger", args.clone(), &gate, &places).await.unwrap();
    assert_eq!(first["replayed"], json!(false));
    let read = || mock.requests().len();
    let reads = read();
    let again = call_tool("jenkins_trigger", args, &gate, &places).await.unwrap();
    assert_eq!(read(), reads, "the replay reads nothing, #25473 neither");
    // The whole first answer, replayed.
    let mut expected = first.clone();
    expected["replayed"] = json!(true);
    assert_eq!(again, expected);
    assert_eq!(mock.requests().iter().filter(|r| r.method == "POST").count(), 1, "built once");
    {
        // The owner is still asked once more: the plain trigger card, saying nothing is triggered.
        let asked = gate.asked.lock().unwrap();
        assert_eq!(asked.len(), 2);
        let card = asked[1].3.readable.as_ref().unwrap();
        assert!(card.warnings.iter().any(|w| w.text.zh == "这个幂等键已经触发过一次（排队号 9）：允许后不会再触发，只把那次的结果给 AI。"), "{card:?}");
        // Nothing starts, and the first screen says so: no deploy badge or warning, that line is 注意, and the 动作
        // cell is not 重新构建 (REVIEW-1 S3).
        assert_eq!(card.badge, None);
        assert_eq!(card.warnings.iter().filter(|w| w.level == crate::ai_bridge::readable::Level::Warn).map(|w| w.text.zh.as_str()).collect::<Vec<_>>(), ["这个幂等键已经触发过一次（排队号 9）：允许后不会再触发，只把那次的结果给 AI。"]);
        assert!(asked[1].3.operation.starts_with("receipt: rerun #25473"), "{}", asked[1].3.operation);
        // The receipt ask never offers the 1-hour choice: it shares the rerun's remember key (RECHECK-A A3).
        assert_eq!((asked[0].3.never_remember, asked[1].3.never_remember), (false, true));
        crate::ai_bridge::readable::assert_fixture("jenkins-receipt", "jenkins_trigger", &asked[1].3);
        let first = crate::ai_bridge::readable::facts("jenkins_trigger", None, None, &asked[1].3.cleaned());
        assert_eq!((first.action.value.zh.as_str(), first.action.sub.as_ref().map(|s| s.zh.as_str())), ("取回上次的结果", Some("不会再触发")));
        // Its title says the same, in both languages (RECHECK-KP K10): not 运行 Jenkins 任务.
        assert_eq!((first.sentence.zh.as_str(), first.sentence.en.as_str()), ("取回 Jenkins 任务 FPMS-NT-SWIM-UPDATE 上次的结果", "Get the earlier result of Jenkins job FPMS-NT-SWIM-UPDATE"));
        assert_eq!(crate::ai_bridge::readable::facts("jenkins_trigger", None, None, &asked[0].3.cleaned()).action.value.zh, "重新构建");
    }
    // The page's own call with the key answers the same receipt.
    let page = run("jenkins_trigger", json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "from_build": 25473, "parameters": { "VERSION": "121212122" }, "idempotency_key": "rerun-25473" }), &places).await.unwrap();
    assert_eq!(page, expected);
    // The same key for another build, other parameters or a plain trigger is not the same call.
    for other in [
        json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "from_build": 25474, "parameters": { "VERSION": "121212122" }, "idempotency_key": "rerun-25473" }),
        json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "from_build": 25473, "idempotency_key": "rerun-25473" }),
        json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "parameters": { "VERSION": "121212122" }, "idempotency_key": "rerun-25473" }),
    ] {
        assert_eq!(call_tool("jenkins_trigger", other, &gate, &places).await.unwrap_err().code, "CONFLICT");
    }
    // Kept by its queue id, so the new build is labelled 照 #25473 重跑.
    let kept: (i64, i64) = rusqlite::Connection::open(&db.0).unwrap().query_row("SELECT queue_id, from_build FROM jenkins_rerun", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
    assert_eq!(kept, (9, 25473));
}

#[tokio::test]
async fn a_rerun_retry_is_not_a_conflict_when_a_hidden_value_changed_in_between() {
    let mock = serve(swim).await;
    let db = Db::new();
    let gate = FakeGate::default();
    let mut args = rerun_args(25473, json!({ "VERSION": "121212122" }));
    args["idempotency_key"] = json!("rerun-hidden");
    let first = call_tool("jenkins_trigger", args.clone(), &gate, &FakePlaces { db: Some(db.0.clone()), ..FakePlaces::new(&mock) }).await.unwrap();
    // Jenkins' form now works IMAGE_TAG out as img-ghi: a rerun planned now would send another form.
    let later = serve(|req| swim_at(req, "img-ghi")).await;
    let places = FakePlaces { db: Some(db.0.clone()), ..FakePlaces::new(&later) };
    let preview = tools::jenkins_builds(json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "rerun_of": 25473 }), &places, true).await.unwrap();
    assert!(preview["rerun"]["rows"].as_array().unwrap().iter().any(|r| r["name"] == "IMAGE_TAG" && r["send"] == "img-ghi"), "{preview}");
    let reads = later.requests().len();
    let again = call_tool("jenkins_trigger", args, &gate, &places).await.unwrap();
    assert_eq!((again["replayed"].clone(), again["queueId"].clone(), again["fromBuild"].clone()), (json!(true), first["queueId"].clone(), json!(25473)));
    assert_eq!(later.requests().len(), reads, "nothing read, nothing built");
}

/// Decided 2026-12-07 (fix round 2): `shown` is the page popup's own check, not in the AI's schema. One an AI sends is
/// dropped where its call comes in: the owner is asked and Jenkins sent exactly what the call without it gives, and it
/// never reaches the page's check (which refuses that same value with RERUN_CHANGED).
#[tokio::test]
async fn an_ai_sent_shown_is_dropped_and_changes_nothing() {
    let trigger = TOOLS.iter().find(|s| s.name == "jenkins_trigger").unwrap();
    assert!((trigger.schema)()["properties"].get("shown").is_none(), "not in the AI's schema");
    let mock = serve(swim).await;
    let places = FakePlaces::new(&mock);
    let with_shown = |mut args: serde_json::Value| {
        args["shown"] = json!({ "IMAGE_TAG": "not-what-jenkins-works-out" });
        args
    };
    assert_eq!(run("jenkins_trigger", with_shown(rerun_args(25473, json!({}))), &places).await.unwrap_err().code, "RERUN_CHANGED");
    assert!(mock.requests().iter().all(|r| r.method != "POST"), "the page's check refused it: nothing started");
    // An AI's rerun and plain trigger, each with it and then without it.
    for args in [rerun_args(25473, json!({})), json!({ "job": "FPMS_NT/FPMS-NT-SWIM-UPDATE", "parameters": { "VERSION": "121212122" } })] {
        let gate = FakeGate::default();
        let out = call_tool("jenkins_trigger", with_shown(args.clone()), &gate, &places).await.unwrap();
        assert_eq!(out["queueId"], json!(9), "{args}");
        let form = sent_form(&mock);
        call_tool("jenkins_trigger", args.clone(), &gate, &places).await.unwrap();
        assert_eq!(form, sent_form(&mock), "{args}");
        let asked = gate.asked.lock().unwrap();
        assert_eq!(asked.len(), 2, "{args}");
        assert_eq!(asked[0].3, asked[1].3, "the same card and preview: {args}");
        assert!(!asked[0].3.payload_preview.contains("shown"), "{}", asked[0].3.payload_preview);
    }
}

/// Plan §6.4: no new tool, command or permission row; a rerun is a jenkins_trigger and asks as one.
#[test]
fn rerun_uses_the_trigger_capability_and_nothing_new() {
    let spec = |name: &str| TOOLS.iter().find(|s| s.name == name).unwrap();
    assert_eq!((spec("jenkins_trigger").cap.id(), spec("jenkins_builds").cap.id()), ("jenkins.trigger".to_owned(), "jenkins.read".to_owned()));
    assert!((spec("jenkins_trigger").schema)()["properties"].get("from_build").is_some());
    assert!((spec("jenkins_builds").schema)()["properties"].get("rerun_of").is_some());
    assert_eq!(TOOLS.len(), EXPECTED.len());
    assert!(!TOOLS.iter().any(|s| s.name.contains("rerun") || s.name.contains("rebuild")));
}
