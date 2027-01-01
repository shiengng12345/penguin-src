//! Two read-only composite tools that answer a common job in ONE call (plan docs/upgrade/ai-session-speed-plan-2026-12-01.md
//! §2), built like `ops_investigate`: every read is a child call of an existing tool. From the AI each child goes through
//! `ai_bridge::dispatch_child`, so it passes its own capability check (its own permission row, Ask included) and leaves
//! its own audit row; the composite itself sits on `ops.investigate` (no new permission). A child that fails is that
//! part's error; the answer still comes back with the other parts.
//!
//! - `ops_pod_triage`: why a pod is failing = Argo CD pod state, container ends, events, log tail (errors first), the
//!   pod's SLS errors in its window, and the image's branch / build time (read from the tag, no Jenkins call).
//! - `ops_env_changes`: what changed in an environment = Argo CD sync history (rollbacks marked), the diff of apps still
//!   out of sync, and the Jenkins builds that made the images now running, merged into one timeline (newest first).
use std::time::Duration;

use async_trait::async_trait;
use futures::StreamExt;
use serde::Deserialize;
use serde_json::{json, Value};

use super::investigate::Children;
use super::tools::{Gate, Spec, OPS_INVESTIGATE};
use super::{check_place, Places};
use crate::ai_bridge::{BridgeError, ConfirmSummary, ToolFuture, ToolHandler};
use crate::sites::Endpoint;

#[cfg(test)]
#[path = "composite_tests.rs"]
mod tests;

pub const POD_TRIAGE: &str = "ops_pod_triage";
pub const ENV_CHANGES: &str = "ops_env_changes";

/// The read tools the two composites call; nothing else is called.
pub const CHILDREN: &[&str] = &[
    "argocd_list_apps", "argocd_app", "argocd_pod", "argocd_events", "argocd_logs", "argocd_history", "argocd_diff",
    "sls_pod_logs", "sls_error_summary", "grafana_pod_termination", "jenkins_image_origin", "jenkins_builds",
];

const TRIAGE_DEADLINE: Duration = Duration::from_secs(60);
/// Argo CD is read at most 3 times in 1.1 s (PLAN D16b): 200 apps' histories alone take about 73 s, the list up to
/// 15 s, the 10 changed apps read in full and diffed up to 80 reads, about 29 s.
const CHANGES_DEADLINE: Duration = Duration::from_secs(150);
/// Apps read to find a pod or workload when no app is named.
const MAX_SEARCH: usize = 6;
/// Log lines read from the pod, error lines kept, and newest lines kept.
const LOG_TAIL: u64 = 300;
const LOG_ERRORS: usize = 8;
const LOG_LAST: usize = 5;
const LINE_CHARS: usize = 400;
const MAX_EVENTS: usize = 10;
const MAX_EVIDENCE: usize = 15;
/// Apps whose history is read, how many at once; changed apps read in full; images looked up in Jenkins.
const MAX_APPS: usize = 200;
/// Apps whose history is read where Argo CD is read through the platform: its reads are slow on purpose (PLAN D9, D10).
const MAX_PLATFORM_HISTORIES: usize = 20;
const AT_ONCE: usize = 6;
const MAX_DETAIL: usize = 10;
const MAX_ORIGIN_IMAGES: usize = 16;
const MAX_WHO_JOBS: usize = 4;
const MAX_TIMELINE: usize = 80;
const MAX_WINDOW: i64 = 30 * 86_400;

// --- registration -------------------------------------------------------------------------------

fn place_props() -> serde_json::Map<String, Value> {
    let place = json!({ "type": "string", "pattern": "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$" });
    let mut props = serde_json::Map::new();
    props.insert("site".into(), json!({ "description": "site key, as sites_list lists it (e.g. CP)" }));
    props.insert("env".into(), json!({ "description": "environment of that site, as sites_list lists it (e.g. UAT); any environment" }));
    for key in ["site", "env"] {
        props[key].as_object_mut().expect("object").extend(place.as_object().expect("object").clone());
    }
    props
}

fn kube(text: &str) -> Value {
    json!({ "type": "string", "minLength": 1, "maxLength": 253, "description": text })
}

fn triage_schema() -> Value {
    let mut props = place_props();
    props.insert("app".into(), kube("the Argo CD app (argocd_list_apps); without it the pod or workload is looked for in the environment's apps (problem apps first, at most 6 read)"));
    props.insert("pod".into(), kube("the pod's name; without it the worst pod of the app (or of the workload) is triaged"));
    props.insert("workload".into(), kube("a Rollout / Deployment / StatefulSet name: triage its worst pod"));
    props.insert("namespace".into(), kube("the pod's namespace (default: the one Argo CD's tree gives)"));
    props.insert("container".into(), kube("the container whose log is read (default: the pod's default)"));
    props.insert("datasource_uid".into(), json!({ "type": "string", "pattern": "^[A-Za-z0-9._-]{1,128}$", "description": "a Prometheus data source uid holding kube-state-metrics (grafana_datasources): also read the pod's last termination there (grafana_pod_termination)" }));
    json!({ "type": "object", "required": ["site", "env"], "properties": props, "additionalProperties": false })
}

fn changes_schema() -> Value {
    let mut props = place_props();
    props.insert("since".into(), json!({ "type": ["integer", "string"], "description": "window start: unix seconds, RFC 3339, or a span back from now such as 90m, 6h, 7d (default 24h, at most 30d)" }));
    json!({ "type": "object", "required": ["site", "env"], "properties": props, "additionalProperties": false })
}

pub const TOOLS: &[Spec] = &[
    Spec {
        name: POD_TRIAGE,
        cap: OPS_INVESTIGATE,
        description: "Use first when asked why a pod / workload / app is failing (CrashLoopBackOff, OOMKilled, restarts, not ready) on a site and environment: ONE answer with verdict (zh / en, one sentence), evidence ranked (container ends first, then warning events, error log lines, the pod's SLS errors, the app's state, the image's branch and build time), and parts: argocd_app, argocd_pod (phase, each container's state and last end: reason, exitCode, finishedAt; never assume OOM unless OOMKilled), events (warnings first, at most 10), logs (error lines first, then the newest), sls (sls_pod_logs' field and window, then sls_error_summary of that pod there: total and top patterns), termination (grafana_pod_termination, only with datasource_uid), image (branch and build time from the tag; jenkins_image_origin in nextTools for the build). Each part is ok or error (why): one failing part never fails the answer. Name app, pod or workload (any one); otherPods lists the app's other unhealthy pods. openInPenguin opens the pod in Penguin; links.sls opens its logs. nextTools: ready calls for deeper reads only. Every read is its own permission-checked, audited call. Read only; at most 60 s.",
        schema: triage_schema,
        example: || json!({ "site": "CP", "env": "QAT", "app": "fpms-nt" }),
        timeout_secs: 90,
    },
    Spec {
        name: ENV_CHANGES,
        cap: OPS_INVESTIGATE,
        description: "Use first when asked what changed in a site and environment recently (since: default 24h): ONE timeline, newest first, of Argo CD syncs (from each app's history; kind argo_rollback when the revision is an older one again; argo_sync_failed for a failed last sync in the window) and the Jenkins builds that made the images the changed apps run now (jenkins_image_origin: job, number, result, started, who started it, the app commit; inWindow says whether the build started in the window). Each item: at (RFC 3339) and atMyt, kind, app, who (Jenkins builds; Argo CD's history does not record who synced), what (zh / en), links (Penguin, Jenkins, GitHub commit / compare). apps: each changed app with its sync now and, when still OutOfSync, its diff summary (argocd_diff: resource kinds and names, never values). verdict (zh / en) says it in one sentence. parts say which reads failed or were skipped (one failing app never fails the answer); many apps: histories read 6 at once, at most 200 apps, 10 changed apps read in full, 16 images looked up. Every read is its own permission-checked, audited call. Argo CD is read at most 3 times a second, so many apps take long. Read only; at most 150 s.",
        schema: changes_schema,
        example: || json!({ "site": "CP", "env": "QAT", "since": "24h" }),
        timeout_secs: 190,
    },
];

/// From the AI: each child is a bridge call of its own (check, confirm, audit).
pub struct Dispatched;

pub fn allowed(tool: &str) -> bool {
    CHILDREN.contains(&tool)
}

#[async_trait]
impl Children for Dispatched {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        if !allowed(tool) {
            return Err(BridgeError::internal(format!("the composite ops tools do not call {tool}")));
        }
        crate::ai_bridge::dispatch_child(tool, args).await
    }
}

struct Composite(&'static Spec);

impl ToolHandler for Composite {
    fn call(&self, args: Value) -> ToolFuture {
        let name = self.0.name;
        Box::pin(async move {
            let places = super::app_places();
            call(name, args, &super::tools::BridgeGate, places.as_ref(), &Dispatched).await
        })
    }
    fn description(&self) -> &'static str {
        self.0.description
    }
    fn input_schema(&self) -> Value {
        (self.0.schema)()
    }
    fn ui_command(&self) -> &'static str {
        self.0.name
    }
    fn example_args(&self) -> Value {
        (self.0.example)()
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(self.0.timeout_secs)
    }
}

/// Registers both tools on the AI bridge (`ops::tools::register` calls it).
pub fn register() {
    for spec in TOOLS {
        crate::ai_bridge::register_tool(spec.name, spec.cap, Composite(spec));
    }
}

fn summary(name: &str, args: &Value) -> ConfirmSummary {
    let s = |k: &str| args.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let place = format!("{} × {}", s("site"), s("env"));
    let (title, target, operation) = if name == POD_TRIAGE {
        let what = [s("app"), s("workload"), s("pod")].into_iter().filter(|p| !p.is_empty()).collect::<Vec<_>>().join(" · ");
        ("Pod 排查".to_owned(), format!("{place} · {what}"), "read Argo CD pod, events and logs, SLS errors (each checked on its own)".to_owned())
    } else {
        ("环境最近变更".to_owned(), place, "read Argo CD history and diffs, Jenkins builds (each checked on its own)".to_owned())
    };
    ConfirmSummary { title, target, operation, payload_preview: serde_json::to_string_pretty(args).unwrap_or_default(), diff: None, ai_reason: None, never_remember: false, readable: None, facts: None }
}

/// An AI call: the composite's own check (ops.investigate, audited), then each child through `children`.
pub async fn call(name: &str, args: Value, gate: &dyn Gate, places: &dyn Places, children: &dyn Children) -> Result<Value, BridgeError> {
    let spec = TOOLS.iter().find(|s| s.name == name).ok_or_else(|| BridgeError::invalid(format!("unknown tool {name}")))?;
    gate.check(&spec.cap, None, None, summary(name, &args)).await?;
    gate.pace(name)?;
    run(name, args, children, places).await
}

/// The run itself (children already decided by the caller).
pub async fn run(name: &str, args: Value, c: &dyn Children, places: &dyn Places) -> Result<Value, BridgeError> {
    match name {
        POD_TRIAGE => pod_triage(args, c, places).await,
        ENV_CHANGES => env_changes(args, c, places, chrono::Utc::now().timestamp()).await,
        _ => Err(BridgeError::invalid(format!("unknown operation {name}"))),
    }
}

// --- shared -------------------------------------------------------------------------------------

fn parse<T: serde::de::DeserializeOwned>(args: Value) -> Result<T, BridgeError> {
    serde_json::from_value(args).map_err(|e| BridgeError::invalid(crate::ai_bridge::redact::scrub_text(&e.to_string())))
}

fn failed(e: &BridgeError) -> Value {
    json!({ "status": "error", "error": { "code": e.code, "zh": e.message_zh, "en": e.message_en, "retryable": e.retryable } })
}

/// A part within the call's time: its value, or the part's error (and why, when a pace held the call's reads back:
/// the part is an Argo CD read, or ran after them).
async fn within<T>(deadline: tokio::time::Instant, f: impl std::future::Future<Output = Result<T, BridgeError>>) -> Result<T, Value> {
    cut_at(deadline, f, true).await
}

/// `within`; a cut says the pace only when `says_pace` (a part beside the Argo CD reads, not after them, blames it only
/// when it held a read back before the part started).
async fn cut_at<T>(deadline: tokio::time::Instant, f: impl std::future::Future<Output = Result<T, BridgeError>>, says_pace: bool) -> Result<T, Value> {
    match tokio::time::timeout_at(deadline, f).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(failed(&e)),
        Err(_) => {
            let (zh, en) = ("这部分没在本次调用的时限内读完", "this part did not finish within the call's time");
            Err(failed(&match crate::ai_bridge::paced().filter(|_| says_pace) {
                Some((why_zh, why_en)) => BridgeError::new("TIMEOUT", format!("{zh}。{why_zh}"), format!("{en}. {why_en}"), true),
                None => BridgeError::new("TIMEOUT", zh, en, true),
            }))
        }
    }
}

fn ok(mut part: Value) -> Value {
    part["status"] = json!("ok");
    part
}

fn secs_of(text: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text?).ok().map(|d| d.timestamp())
}

fn iso(secs: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(secs, 0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

fn myt(secs: i64) -> String {
    format!("{} MYT", super::pod_origin::myt(secs * 1000))
}

fn clip(text: &str, max: usize) -> String {
    let one: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    match one.char_indices().nth(max) {
        Some((at, _)) => format!("{}…", &one[..at]),
        None => one,
    }
}

fn open(module: &str, params: &[(&str, Option<&str>)]) -> Option<String> {
    let params: Vec<(String, String)> = params.iter().filter_map(|(k, v)| v.map(|v| ((*k).to_owned(), v.to_owned()))).collect();
    crate::ai_bridge::open_link::build(module, &params).ok()
}

fn name_arg(key: &str, value: &Option<String>) -> Result<Option<String>, BridgeError> {
    match value.as_deref().map(str::trim) {
        None | Some("") => Ok(None),
        Some(v) if v.len() > 253 || v.chars().any(char::is_control) => Err(BridgeError::invalid(format!("{key} is a name of at most 253 characters on one line"))),
        Some(v) => Ok(Some(v.to_owned())),
    }
}

fn tag_offset(places: &dyn Places) -> i32 {
    places.db().ok().as_ref().map_or(super::pod_origin::DEFAULT_OFFSET_MINUTES, crate::sites::jenkins_tag_offset)
}

// --- ops_pod_triage -----------------------------------------------------------------------------

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct TriageArgs {
    pub site: String,
    pub env: String,
    #[serde(default)]
    pub app: Option<String>,
    #[serde(default)]
    pub pod: Option<String>,
    #[serde(default)]
    pub workload: Option<String>,
    #[serde(default)]
    pub namespace: Option<String>,
    #[serde(default)]
    pub container: Option<String>,
    #[serde(default)]
    pub datasource_uid: Option<String>,
}

const WORKLOAD_KINDS: &[&str] = &["Rollout", "Deployment", "StatefulSet", "DaemonSet"];

fn tree(detail: &Value) -> Vec<&Value> {
    detail["tree"].as_array().into_iter().flatten().collect()
}

/// The workload that owns a pod (pod → ReplicaSet → Deployment / Rollout…), by the tree's parents.
fn owner<'a>(nodes: &[&'a Value], pod: &Value) -> Option<&'a Value> {
    let node = |uid: &str| nodes.iter().copied().find(|n| !uid.is_empty() && n["uid"].as_str() == Some(uid));
    let mut at: Vec<String> = pod["parents"].as_array().into_iter().flatten().filter_map(|p| p.as_str().map(str::to_owned)).collect();
    for _ in 0..4 {
        let parents: Vec<&Value> = at.iter().filter_map(|u| node(u)).collect();
        if let Some(w) = parents.iter().find(|n| n["kind"].as_str().is_some_and(|k| WORKLOAD_KINDS.contains(&k))) {
            return Some(w);
        }
        at = parents.iter().flat_map(|n| n["parents"].as_array().cloned().unwrap_or_default()).filter_map(|p| p.as_str().map(str::to_owned)).collect();
    }
    None
}

/// Worst first: what Argo CD says is wrong with a pod.
fn badness(pod: &Value) -> (u8, bool) {
    let rank = match pod["health"].as_str().unwrap_or_default() {
        "Degraded" => 0,
        "Missing" => 1,
        "Unknown" => 2,
        "Progressing" => 3,
        "Suspended" => 4,
        "Healthy" => 8,
        _ => 5,
    };
    (rank, pod["reason"].as_str().is_none_or(str::is_empty))
}

fn has_pod(detail: &Value, pod: Option<&str>, workload: Option<&str>) -> bool {
    tree(detail).iter().any(|n| match (pod, workload) {
        (Some(p), _) => n["kind"] == "Pod" && n["name"].as_str() == Some(p),
        (None, Some(w)) => n["kind"].as_str().is_some_and(|k| WORKLOAD_KINDS.contains(&k)) && n["name"].as_str().is_some_and(|n| n.eq_ignore_ascii_case(w)),
        _ => false,
    })
}

/// No app named: the app whose tree has the pod (or workload), read among the environment's likeliest apps.
async fn locate(c: &dyn Children, deadline: tokio::time::Instant, (site, env): (&str, &str), pod: Option<&str>, workload: Option<&str>) -> Result<(String, Value), Value> {
    let rows = within(deadline, c.call("argocd_list_apps", json!({ "site": site, "env": env }))).await?;
    let key = pod.or(workload).unwrap_or_default().to_ascii_lowercase();
    let mut apps: Vec<(u8, String)> = rows
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|r| {
            let name = r["name"].as_str()?.to_owned();
            // Its name in the pod's name first (pods are named after their workload, often after the app), then the apps
            // that are not healthy (a failing pod degrades its app), then the rest.
            let rank = if key.contains(&name.to_ascii_lowercase()) { 0 } else if r["health"].as_str() != Some("Healthy") { 1 } else { 2 };
            Some((rank, name))
        })
        .collect();
    apps.sort();
    let candidates: Vec<String> = apps.iter().take(MAX_SEARCH).map(|(_, n)| n.clone()).collect();
    // The apps named in the pod's name first: the others are read only when none of those has it (each read costs Argo
    // CD several, PLAN D16b).
    let named = apps.iter().take(MAX_SEARCH).filter(|(rank, _)| *rank == 0).count();
    for group in [&candidates[..named], &candidates[named..]] {
        let reads = futures::future::join_all(group.iter().map(|app| within(deadline, c.call("argocd_app", json!({ "site": site, "env": env, "app": app }))))).await;
        for (app, read) in group.iter().zip(reads) {
            match read {
                Ok(detail) if has_pod(&detail, pod, workload) => return Ok((app.clone(), detail)),
                _ => {}
            }
        }
    }
    let what = pod.map(|p| format!("Pod {p}")).or(workload.map(|w| format!("workload {w}"))).unwrap_or_default();
    Err(json!({ "status": "error", "error": {
        "code": "NOT_FOUND",
        "zh": format!("在 {site} · {env} 最可能的 {} 个应用里没找到 {what}；请传 app（argocd_list_apps 列出全部）", candidates.len()),
        "en": format!("{what} is not in the {} likeliest apps of {site} · {env}; pass app (argocd_list_apps lists them all)", candidates.len()),
        "retryable": false,
    }, "searched": candidates }))
}

struct Picked {
    name: String,
    namespace: Option<String>,
    uid: Option<String>,
    created_at: Option<String>,
    workload: Option<String>,
    node: Option<Value>,
    images: Vec<String>,
}

fn pick(detail: &Value, a: &TriageArgs, pod: Option<&str>, workload: Option<&str>) -> (Option<Picked>, Vec<String>) {
    let nodes = tree(detail);
    let pods: Vec<&Value> = nodes.iter().copied().filter(|n| n["kind"] == "Pod").collect();
    let owned = |p: &Value| owner(&nodes, p).and_then(|w| w["name"].as_str()).map(str::to_owned);
    let chosen: Option<&Value> = match pod {
        Some(name) => pods.iter().copied().find(|p| p["name"].as_str() == Some(name)),
        None => {
            let mut mine: Vec<&Value> = pods.iter().copied().filter(|p| workload.is_none_or(|w| owned(p).is_some_and(|o| o.eq_ignore_ascii_case(w)))).collect();
            mine.sort_by_key(|p| badness(p));
            mine.first().copied()
        }
    };
    let others: Vec<String> = pods
        .iter()
        .filter(|p| p["health"].as_str().is_some_and(|h| h != "Healthy") && chosen.is_none_or(|c| c["uid"] != p["uid"]))
        .filter_map(|p| p["name"].as_str().map(str::to_owned))
        .take(5)
        .collect();
    let text = |n: &Value, k: &str| n[k].as_str().filter(|s| !s.is_empty()).map(str::to_owned);
    let fallback_ns = a.namespace.clone().or_else(|| text(detail, "namespace"));
    let picked = match (chosen, pod) {
        (Some(n), _) => Some(Picked {
            name: text(n, "name").unwrap_or_default(),
            namespace: a.namespace.clone().or_else(|| text(n, "namespace")).or(fallback_ns),
            uid: text(n, "uid"),
            created_at: text(n, "createdAt"),
            workload: owned(n).or(workload.map(str::to_owned)),
            images: n["images"].as_array().into_iter().flatten().filter_map(|i| i.as_str().map(str::to_owned)).collect(),
            node: Some(n.clone()),
        }),
        // Named but not in Argo CD's tree (gone, or another app's): still read by name.
        (None, Some(name)) => Some(Picked { name: name.to_owned(), namespace: fallback_ns, uid: None, created_at: None, workload: workload.map(str::to_owned), node: None, images: Vec::new() }),
        (None, None) => None,
    };
    (picked, others)
}

fn is_error_line(line: &str) -> bool {
    static ERR: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)(error|exception|panic|fatal|traceback|oom|killed|refused|timed? ?out|failed|failure)").expect("regex"));
    ERR.is_match(line)
}

/// The log part: error lines first (newest first), then the newest lines.
fn logs_part(page: &Value) -> Value {
    let lines: Vec<(String, Value)> = page["lines"].as_array().into_iter().flatten().map(|l| (l["content"].as_str().unwrap_or_default().to_owned(), l["time"].clone())).collect();
    let line = |(text, time): &(String, Value)| json!({ "time": time, "text": clip(text, LINE_CHARS) });
    let errors: Vec<Value> = lines.iter().rev().filter(|(t, _)| is_error_line(t)).take(LOG_ERRORS).map(line).collect();
    let last: Vec<Value> = lines.iter().rev().take(LOG_LAST).rev().map(line).collect();
    ok(json!({ "read": lines.len(), "errors": errors, "last": last, "keptFrom": page["keptFrom"], "keptTo": page["keptTo"] }))
}

/// One error summary (or a place's several) as total and top patterns.
fn summary_part(out: &Value) -> (u64, Vec<Value>) {
    let each: Vec<&Value> = match out["logstores"].as_array() {
        Some(stores) => stores.iter().filter_map(|s| s.get("result")).collect(),
        None => vec![out],
    };
    let total = each.iter().filter_map(|r| r["total"].as_u64()).sum();
    let patterns = each.iter().flat_map(|r| r["top_patterns"].as_array().cloned().unwrap_or_default()).take(3).collect();
    (total, patterns)
}

async fn sls_part(c: &dyn Children, (site, env): (&str, &str), p: &Picked) -> Result<Value, BridgeError> {
    let mut args = json!({ "site": site, "env": env, "pod": p.name });
    if let Some(w) = &p.workload {
        args["service"] = json!(w);
    }
    if let Some(at) = &p.created_at {
        args["started_at"] = json!(at);
    }
    if p.node.is_none() {
        args["gone"] = json!(true);
    }
    let place = c.call("sls_pod_logs", args).await?;
    let mut part = json!({ "state": place["state"], "query": place["query"], "field": place["field"], "hits": place["hits"], "window": place["window"], "from": place["from"], "to": place["to"], "link": place["link"], "zh": place["zh"], "en": place["en"] });
    let Some(query) = place["query"].as_str().filter(|_| place["state"] == "ok") else { return Ok(ok(part)) };
    // shortcut: "error" etc. are full-text words, so a logstore without a full-text index fails this read (said in
    // summaryError); upgrade when sls_error_summary can AND its own built-in error condition with a narrowing query.
    let filter = format!("({query}) and (error or exception or fatal or panic)");
    let summary = c.call("sls_error_summary", json!({ "site": site, "env": env, "project": place["project"], "logstore": place["logstore"], "from": place["from"], "to": place["to"], "filter": filter })).await;
    match summary {
        Ok(out) => {
            let (total, patterns) = summary_part(&out);
            (part["errors"], part["topPatterns"], part["complete"]) = (json!(total), json!(patterns), out["coverage"]["complete"].clone());
        }
        Err(e) => part["summaryError"] = failed(&e)["error"].clone(),
    }
    Ok(ok(part))
}

fn compact_pod(pod: &Value) -> Value {
    let containers: Vec<Value> = pod["containers"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|c| json!({ "name": c["name"], "image": c["image"], "ready": c["ready"], "restarts": c["restarts"], "state": c["state"], "reason": c["reason"], "message": c["message"], "exitCode": c["exitCode"], "since": c["since"], "last": c["last"] }))
        .collect();
    ok(json!({ "phase": pod["phase"], "state": pod["state"], "stateMessage": pod["stateMessage"], "node": pod["nodeName"], "startedAt": pod["startedAt"], "containers": containers }))
}

/// Warnings first, newest first within each.
fn events_part(events: &Value) -> (Value, Vec<Value>) {
    let mut all: Vec<Value> = events.as_array().cloned().unwrap_or_default();
    all.sort_by_key(|e| (e["kind"] != "Warning", std::cmp::Reverse(secs_of(e["last"].as_str()).unwrap_or(0))));
    let kept: Vec<Value> = all.iter().take(MAX_EVENTS).map(|e| json!({ "type": e["kind"], "reason": e["reason"], "message": clip(e["message"].as_str().unwrap_or_default(), LINE_CHARS), "count": e["count"], "last": e["last"] })).collect();
    (ok(json!({ "items": kept, "total": all.len() })), all)
}

struct Verdict {
    level: &'static str,
    zh: String,
    en: String,
}

/// One sentence from the strongest evidence: a container's end, its waiting reason, an event, then the pod's state.
fn verdict(pod: Option<&Value>, node: Option<&Value>, events: &[Value], first_error: Option<&str>, sls_errors: Option<u64>) -> Verdict {
    let log_zh = first_error.map(|l| format!("；日志：{}", clip(l, 160))).unwrap_or_default();
    let log_en = first_error.map(|l| format!("; log: {}", clip(l, 160))).unwrap_or_default();
    let problem = |zh: String, en: String| Verdict { level: "problem", zh, en };
    let containers: Vec<&Value> = pod.map(|p| p["containers"].as_array().into_iter().flatten().collect()).unwrap_or_default();
    let restarts = |c: &Value| c["restarts"].as_u64().unwrap_or(0);
    let code = |v: &Value| v.as_i64().map_or("未知".to_owned(), |c| c.to_string());
    let code_en = |v: &Value| v.as_i64().map_or("unknown".to_owned(), |c| c.to_string());
    for c in &containers {
        let name = c["name"].as_str().unwrap_or("?");
        if c["reason"] == "OOMKilled" || c["last"]["reason"] == "OOMKilled" {
            return problem(
                format!("容器 {name} 因内存不足被杀（OOMKilled），已重启 {} 次{log_zh}", restarts(c)),
                format!("container {name} was killed for running out of memory (OOMKilled), {} restarts{log_en}", restarts(c)),
            );
        }
    }
    for c in &containers {
        let name = c["name"].as_str().unwrap_or("?");
        let reason = c["reason"].as_str().unwrap_or_default();
        if matches!(reason, "ImagePullBackOff" | "ErrImagePull" | "InvalidImageName") {
            let image = c["image"].as_str().unwrap_or_default();
            return problem(format!("容器 {name} 拉不到镜像 {image}（{reason}）"), format!("container {name} cannot pull image {image} ({reason})"));
        }
        if matches!(reason, "CreateContainerConfigError" | "CreateContainerError") {
            let why = clip(c["message"].as_str().unwrap_or_default(), 200);
            return problem(format!("容器 {name} 起不来，配置有误（{reason}）：{why}"), format!("container {name} cannot be created ({reason}): {why}"));
        }
        if reason == "CrashLoopBackOff" || (restarts(c) > 0 && !c["last"]["reason"].is_null()) {
            let last = c["last"]["reason"].as_str().unwrap_or("未知");
            return problem(
                format!("容器 {name} 反复崩溃（重启 {} 次）：上次以 {last} 结束，退出码 {}{log_zh}", restarts(c), code(&c["last"]["exitCode"])),
                format!("container {name} keeps crashing ({} restarts): last ended {}, exit code {}{log_en}", restarts(c), c["last"]["reason"].as_str().unwrap_or("unknown"), code_en(&c["last"]["exitCode"])),
            );
        }
    }
    let warning = |reason: &str| events.iter().find(|e| e["kind"] == "Warning" && e["reason"] == reason);
    if let Some(e) = warning("FailedScheduling") {
        let m = clip(e["message"].as_str().unwrap_or_default(), 200);
        return problem(format!("Pod 调度不上：{m}"), format!("the pod cannot be scheduled: {m}"));
    }
    if let Some(e) = warning("FailedMount").or_else(|| warning("FailedAttachVolume")) {
        let m = clip(e["message"].as_str().unwrap_or_default(), 200);
        return problem(format!("Pod 挂不上存储卷：{m}"), format!("the pod cannot mount a volume: {m}"));
    }
    if let Some(e) = warning("Unhealthy") {
        let m = clip(e["message"].as_str().unwrap_or_default(), 200);
        return problem(format!("健康检查不通过：{m}{log_zh}"), format!("the health probe fails: {m}{log_en}"));
    }
    if let Some(p) = pod {
        let all_ready = !containers.is_empty() && containers.iter().all(|c| c["ready"] == true);
        if p["state"] == "Running" && all_ready {
            let total: u64 = containers.iter().map(|c| restarts(c)).sum();
            let (zh, en) = match sls_errors.filter(|n| *n > 0) {
                Some(n) => (format!("，但这段时间 SLS 里有 {n} 条错误日志"), format!(", but SLS has {n} error logs in the window")),
                None => (String::new(), String::new()),
            };
            return Verdict { level: if sls_errors.unwrap_or(0) > 0 { "problem" } else { "ok" }, zh: format!("Pod 正在正常运行，容器都就绪（共重启 {total} 次）{zh}"), en: format!("the pod runs and every container is ready ({total} restarts){en}") };
        }
        let state = p["state"].as_str().unwrap_or("?");
        let m = p["stateMessage"].as_str().map(|m| format!("：{}", clip(m, 200))).unwrap_or_default();
        return problem(format!("Pod 状态 {state}{m}{log_zh}"), format!("the pod is {state}{m}{log_en}"));
    }
    match node {
        Some(n) => {
            let (health, reason) = (n["health"].as_str().unwrap_or("?"), n["reason"].as_str().unwrap_or_default());
            Verdict { level: if health == "Healthy" { "unknown" } else { "problem" }, zh: format!("没读到 Pod 详情；Argo CD 树里它是 {health} {reason}{log_zh}"), en: format!("the pod's detail was not read; Argo CD's tree says {health} {reason}{log_en}") }
        }
        None => Verdict { level: "unknown", zh: format!("没读到这个 Pod 的状态{log_zh}"), en: format!("the pod's state was not read{log_en}") },
    }
}

/// `ops_pod_triage`.
pub async fn pod_triage(args: Value, c: &dyn Children, places: &dyn Places) -> Result<Value, BridgeError> {
    let a: TriageArgs = parse(args)?;
    let (site, env) = check_place(&a.site, &a.env)?;
    let (app, pod, workload) = (name_arg("app", &a.app)?, name_arg("pod", &a.pod)?, name_arg("workload", &a.workload)?);
    for (key, v) in [("namespace", &a.namespace), ("container", &a.container)] {
        name_arg(key, v)?;
    }
    if app.is_none() && pod.is_none() && workload.is_none() {
        return Err(BridgeError::invalid("name the app, the pod or the workload (any one)"));
    }
    let deadline = tokio::time::Instant::now() + TRIAGE_DEADLINE;
    let place = (site.as_str(), env.as_str());
    let mut parts = serde_json::Map::new();
    // The app: named, or found by the pod / workload.
    let located = match &app {
        Some(app) => within(deadline, c.call("argocd_app", json!({ "site": site, "env": env, "app": app }))).await.map(|d| (app.clone(), d)),
        None => locate(c, deadline, place, pod.as_deref(), workload.as_deref()).await,
    };
    let (app, detail) = match located {
        Ok((name, detail)) => {
            parts.insert("argocd_app".into(), ok(json!({ "app": name, "health": detail["health"], "sync": detail["sync"], "verdict": detail["verdict"], "operationMessage": detail["operationMessage"], "blocking": detail["blocking"] })));
            (Some(name), Some(detail))
        }
        Err(error) => {
            parts.insert("argocd_app".into(), error);
            (app, None)
        }
    };
    let (picked, others) = match &detail {
        Some(d) => pick(d, &a, pod.as_deref(), workload.as_deref()),
        None => (pod.as_deref().map(|name| Picked { name: name.to_owned(), namespace: a.namespace.clone(), uid: None, created_at: None, workload: workload.clone(), node: None, images: Vec::new() }), Vec::new()),
    };
    let Some(p) = picked else {
        // No pod to triage: the app's (or workload's) own state says why.
        let (zh, en) = match &detail {
            Some(d) => (format!("{} 现在没有 Pod：{}", workload.as_deref().unwrap_or(app.as_deref().unwrap_or("?")), d["verdict"]["zh"].as_str().unwrap_or_default()), format!("{} has no pod now: {}", workload.as_deref().unwrap_or(app.as_deref().unwrap_or("?")), d["verdict"]["en"].as_str().unwrap_or_default())),
            None => ("没找到要排查的应用".to_owned(), "the app to triage was not found".to_owned()),
        };
        let mut next = vec![json!({ "tool": "argocd_list_apps", "args": { "site": site, "env": env }, "why": "list the environment's apps" })];
        if let (Some(app), Some(w)) = (&app, &workload) {
            next.insert(0, json!({ "tool": "argocd_workload", "args": { "site": site, "env": env, "app": app, "resource": w, "kind": "Rollout" }, "why": "why the workload has no pod (paused, scaled to zero, missing); kind as argocd_app's tree names it" }));
        }
        return Ok(json!({ "site": site, "env": env, "app": app, "pod": null, "verdict": { "level": "unknown", "zh": zh, "en": en }, "evidence": [], "parts": parts, "openInPenguin": app.as_deref().and_then(|app| open("argocd", &[("site", Some(&site)), ("env", Some(&env)), ("app", Some(app))])), "nextTools": next }));
    };
    let app_ref = app.as_deref();
    let argo = |tool: &'static str, extra: Value| {
        let mut args = json!({ "site": site, "env": env, "app": app_ref });
        if let (Some(o), Some(e)) = (args.as_object_mut(), extra.as_object()) {
            o.extend(e.clone());
        }
        within(deadline, c.call(tool, args))
    };
    let ns = p.namespace.as_deref();
    // SLS and Grafana run beside the Argo CD reads below: the pace used up their time only if it held a read back before.
    let paced_before = crate::ai_bridge::paced().is_some();
    let (pod_read, events_read, logs_read, sls_read, term_read) = tokio::join!(
        async {
            match (app_ref, ns) {
                (Some(_), Some(ns)) => Some(argo("argocd_pod", json!({ "pod": p.name, "namespace": ns })).await),
                _ => None,
            }
        },
        async {
            match (app_ref, ns) {
                (Some(_), Some(ns)) => {
                    let mut extra = json!({ "resource": p.name, "namespace": ns, "kind": "Pod" });
                    if let Some(uid) = &p.uid {
                        extra["uid"] = json!(uid);
                    }
                    Some(argo("argocd_events", extra).await)
                }
                _ => None,
            }
        },
        async {
            match app_ref {
                Some(_) => {
                    let mut extra = json!({ "pod": p.name, "tail_lines": LOG_TAIL });
                    if let Some(ns) = ns {
                        extra["namespace"] = json!(ns);
                    }
                    if let Some(container) = &a.container {
                        extra["container"] = json!(container);
                    }
                    Some(argo("argocd_logs", extra).await)
                }
                None => None,
            }
        },
        cut_at(deadline, sls_part(c, place, &p), paced_before),
        async {
            match (&a.datasource_uid, ns) {
                (Some(uid), Some(ns)) => Some(cut_at(deadline, c.call("grafana_pod_termination", json!({ "datasource_uid": uid, "namespace": ns, "pod": p.name })), paced_before).await),
                _ => None,
            }
        },
    );
    let skipped = |why_zh: &str, why_en: &str| json!({ "status": "skipped", "zh": why_zh, "en": why_en });
    let pod_detail = pod_read.as_ref().and_then(|r| r.as_ref().ok()).cloned();
    parts.insert("argocd_pod".into(), match &pod_read {
        Some(Ok(v)) => compact_pod(v),
        Some(Err(e)) => e.clone(),
        None => skipped("没有应用或命名空间，未读", "no app or namespace: not read"),
    });
    let events: Vec<Value> = match &events_read {
        Some(Ok(v)) => {
            let (part, all) = events_part(v);
            parts.insert("events".into(), part);
            all
        }
        Some(Err(e)) => {
            parts.insert("events".into(), e.clone());
            Vec::new()
        }
        None => {
            parts.insert("events".into(), skipped("没有应用或命名空间，未读", "no app or namespace: not read"));
            Vec::new()
        }
    };
    let logs = match &logs_read {
        Some(Ok(v)) => logs_part(v),
        Some(Err(e)) => e.clone(),
        None => skipped("没有应用，未读", "no app: not read"),
    };
    parts.insert("logs".into(), logs.clone());
    let sls = sls_read.unwrap_or_else(|e| e);
    parts.insert("sls".into(), sls.clone());
    if let Some(term) = term_read {
        parts.insert("termination".into(), term.map(|v| ok(json!({ "result": v }))).unwrap_or_else(|e| e));
    }
    // The image's branch and build time, from its tag (no Jenkins call).
    let images: Vec<String> = match &pod_detail {
        Some(d) => d["containers"].as_array().into_iter().flatten().filter_map(|c| c["image"].as_str().map(str::to_owned)).collect(),
        None => p.images.clone(),
    };
    let offset = tag_offset(places);
    let tags: Vec<Value> = images
        .iter()
        .map(|i| match super::pod_origin::parse_tag(i, offset) {
            Some(t) => json!({ "image": i, "branch": t.branch, "builtAt": iso(t.built_ms / 1000), "builtMyt": myt(t.built_ms / 1000) }),
            None => json!({ "image": i, "branch": null, "builtAt": null }),
        })
        .collect();
    parts.insert("image".into(), ok(json!({ "images": tags })));

    let first_error = logs["errors"].as_array().and_then(|e| e.first()).and_then(|l| l["text"].as_str()).map(str::to_owned);
    let sls_errors = sls["errors"].as_u64();
    let v = verdict(pod_detail.as_ref(), p.node.as_ref(), &events, first_error.as_deref(), sls_errors);

    // The evidence, strongest first.
    let argo_link = open("argocd", &[("site", Some(&site)), ("env", Some(&env)), ("app", app_ref), ("pod", Some(&p.name))]);
    let mut evidence: Vec<(u8, Value)> = Vec::new();
    for ct in pod_detail.as_ref().map(|d| d["containers"].as_array().cloned().unwrap_or_default()).unwrap_or_default() {
        let name = ct["name"].as_str().unwrap_or("?");
        if let Some(reason) = ct["last"]["reason"].as_str() {
            evidence.push((0, json!({ "source": "argocd_pod", "at": ct["last"]["finishedAt"], "link": argo_link,
                "zh": format!("容器 {name} 上次以 {reason} 结束（退出码 {}），重启 {} 次", ct["last"]["exitCode"].as_i64().map_or("未知".to_owned(), |c| c.to_string()), ct["restarts"].as_u64().unwrap_or(0)),
                "en": format!("container {name} last ended {reason} (exit code {}), {} restarts", ct["last"]["exitCode"].as_i64().map_or("unknown".to_owned(), |c| c.to_string()), ct["restarts"].as_u64().unwrap_or(0)) })));
        }
        if let Some(reason) = ct["reason"].as_str().filter(|_| ct["state"] != "running") {
            evidence.push((0, json!({ "source": "argocd_pod", "at": ct["since"], "link": argo_link, "zh": format!("容器 {name} 现在 {}：{reason}", ct["state"].as_str().unwrap_or("?")), "en": format!("container {name} is {} now: {reason}", ct["state"].as_str().unwrap_or("?")) })));
        }
    }
    for e in events.iter().filter(|e| e["kind"] == "Warning").take(3) {
        let m = clip(e["message"].as_str().unwrap_or_default(), 200);
        evidence.push((1, json!({ "source": "argocd_events", "at": e["last"], "zh": format!("事件 {}（{} 次）：{m}", e["reason"].as_str().unwrap_or("?"), e["count"]), "en": format!("event {} ({}×): {m}", e["reason"].as_str().unwrap_or("?"), e["count"]) })));
    }
    for l in logs["errors"].as_array().into_iter().flatten().take(3) {
        let t = l["text"].as_str().unwrap_or_default();
        evidence.push((2, json!({ "source": "argocd_logs", "at": l["time"], "zh": format!("日志：{t}"), "en": format!("log: {t}") })));
    }
    if let Some(n) = sls_errors {
        let top = sls["topPatterns"].as_array().and_then(|p| p.first()).and_then(|p| p["pattern"].as_str()).map(|t| clip(t, 160));
        evidence.push((3, json!({ "source": "sls_error_summary", "link": sls["link"], "zh": format!("SLS {}：{n} 条错误日志{}", sls["window"].as_str().unwrap_or_default(), top.as_ref().map(|t| format!("，最多的：{t}")).unwrap_or_default()), "en": format!("SLS {}: {n} error logs{}", sls["window"].as_str().unwrap_or_default(), top.as_ref().map(|t| format!(", most: {t}")).unwrap_or_default()) })));
    }
    if let Some(d) = &detail {
        if d["health"].as_str().is_some_and(|h| h != "Healthy") {
            evidence.push((4, json!({ "source": "argocd_app", "zh": format!("应用 {}：{}", app_ref.unwrap_or("?"), d["verdict"]["zh"].as_str().unwrap_or_default()), "en": format!("app {}: {}", app_ref.unwrap_or("?"), d["verdict"]["en"].as_str().unwrap_or_default()) })));
        }
    }
    for t in tags.iter().filter(|t| !t["branch"].is_null()) {
        evidence.push((5, json!({ "source": "image", "at": t["builtAt"], "zh": format!("镜像 {} 来自分支 {}，打包于 {}", t["image"].as_str().unwrap_or_default(), t["branch"].as_str().unwrap_or_default(), t["builtMyt"].as_str().unwrap_or_default()), "en": format!("image {} from branch {}, built {}", t["image"].as_str().unwrap_or_default(), t["branch"].as_str().unwrap_or_default(), t["builtMyt"].as_str().unwrap_or_default()) })));
    }
    evidence.sort_by_key(|(rank, _)| *rank);
    let evidence: Vec<Value> = evidence.into_iter().take(MAX_EVIDENCE).enumerate().map(|(i, (_, mut e))| {
        e["rank"] = json!(i + 1);
        e
    }).collect();

    // Deeper reads, ready to call.
    let mut next = Vec::new();
    if let Some(app) = app_ref {
        let mut more = json!({ "site": site, "env": env, "app": app, "pod": p.name, "tail_lines": 2000 });
        if let Some(ns) = ns {
            more["namespace"] = json!(ns);
        }
        next.push(json!({ "tool": "argocd_logs", "args": more, "why": "more of the pod's log (pass olderCursor as before for older lines)" }));
    }
    if let (Some(q), Some(from), Some(to)) = (sls["query"].as_str(), sls["from"].as_i64(), sls["to"].as_i64()) {
        next.push(json!({ "tool": "sls_logs", "args": { "site": site, "env": env, "query": q, "from": from, "to": to, "reverse": true }, "why": "the pod's own SLS logs in the window" }));
    }
    if !images.is_empty() {
        next.push(json!({ "tool": "jenkins_image_origin", "args": { "site": site, "env": env, "images": images.iter().take(8).collect::<Vec<_>>() }, "why": "the Jenkins build and commit that made the image" }));
    }
    if a.datasource_uid.is_none() {
        if let Some(ns) = ns {
            next.push(json!({ "tool": "grafana_pod_termination", "args": { "datasource_uid": "<from grafana_datasources>", "namespace": ns, "pod": p.name }, "why": "how the pod ended last per kube-state-metrics (when Argo CD no longer has it)" }));
        }
    }
    Ok(json!({
        "site": site, "env": env, "app": app, "pod": p.name, "namespace": p.namespace, "workload": p.workload,
        "verdict": { "level": v.level, "zh": v.zh, "en": v.en },
        "evidence": evidence,
        "parts": parts,
        "otherPods": others,
        "openInPenguin": argo_link,
        "links": { "argocd": argo_link, "sls": sls["link"], "argocdWeb": app_ref.and_then(|app| places.address(&site, &env, Endpoint::ArgoCd).map(|b| format!("{}/applications/{app}", b.trim_end_matches('/')))) },
        "nextTools": next,
    }))
}

// --- ops_env_changes ----------------------------------------------------------------------------

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct ChangesArgs {
    pub site: String,
    pub env: String,
    #[serde(default)]
    pub since: Option<Value>,
}

/// The window's start: unix seconds, RFC 3339, or `<n>m|h|d` back from now; default a day back; at most 30 days.
pub fn since_of(since: Option<&Value>, now: i64) -> Result<i64, BridgeError> {
    let bad = || BridgeError::invalid("since is unix seconds, RFC 3339, or a span back from now such as 90m, 6h, 7d");
    let at = match since {
        None | Some(Value::Null) => now - 86_400,
        Some(Value::Number(n)) => n.as_i64().ok_or_else(bad)?,
        Some(Value::String(s)) => {
            let s = s.trim();
            let span = |unit: i64| s[..s.len() - 1].trim().parse::<i64>().ok().filter(|n| *n > 0).map(|n| now - n * unit);
            match s.chars().last() {
                Some('m') => span(60),
                Some('h') => span(3_600),
                Some('d') => span(86_400),
                _ => None,
            }
            .or_else(|| secs_of(Some(s)))
            .ok_or_else(bad)?
        }
        Some(_) => return Err(bad()),
    };
    if at >= now || now - at > MAX_WINDOW {
        return Err(BridgeError::invalid("since must be before now and at most 30 days back"));
    }
    Ok(at)
}

struct Change {
    app: String,
    at: i64,
    kind: &'static str,
    revision: String,
    previous: Option<String>,
    id: Value,
    repo: String,
    path: String,
}

/// An app's history entries in the window (history is newest first): a sync, or a rollback when the revision is an older
/// one again (not the one just before it: that is a re-sync of the same revision).
fn changes_of(app: &str, history: &Value, since: i64, now: i64) -> Vec<Change> {
    let all: Vec<&Value> = history.as_array().into_iter().flatten().collect();
    all.iter()
        .enumerate()
        .filter_map(|(i, h)| {
            let at = secs_of(h["deployedAt"].as_str())?;
            if at < since || at > now {
                return None;
            }
            let revision = h["revision"].as_str().unwrap_or_default().to_owned();
            let previous = all.get(i + 1).and_then(|p| p["revision"].as_str()).map(str::to_owned);
            let back = all.iter().skip(i + 2).any(|o| o["revision"].as_str() == Some(revision.as_str())) && previous.as_deref() != Some(revision.as_str());
            Some(Change { app: app.to_owned(), at, kind: if back { "argo_rollback" } else { "argo_sync" }, revision, previous, id: h["id"].clone(), repo: h["repo"].as_str().unwrap_or_default().to_owned(), path: h["path"].as_str().unwrap_or_default().to_owned() })
        })
        .collect()
}

fn short(sha: &str) -> &str {
    sha.get(..7).unwrap_or(sha)
}

/// argocd_diff's answer as kinds and names (an in-sync app's answer says why it is empty).
fn diff_summary(diff: &Value) -> Value {
    match diff.as_array() {
        Some(items) => {
            let names: Vec<String> = items.iter().take(10).map(|d| format!("{}/{}", d["kind"].as_str().unwrap_or("?"), d["name"].as_str().unwrap_or("?"))).collect();
            json!({ "outOfSync": items.len(), "resources": names, "truncated": items.len() > 10 })
        }
        None => json!({ "outOfSync": 0, "why": diff["why"], "zh": diff["zh"], "en": diff["en"] }),
    }
}

/// The apps of a list, those whose own row says something is happening first (a sync running, a rollout, a failed
/// sync, out of sync), the rest in the list's order. The platform's list has no sync time to go by.
fn most_active_first(rows: &[Value]) -> Vec<String> {
    let rank = |r: &&Value| match (r["operation"].as_str(), r["health"].as_str(), r["sync"].as_str()) {
        (Some("Running"), ..) => 0,
        (_, Some("Progressing"), _) => 1,
        (Some("Failed" | "Error"), ..) => 2,
        (.., Some("OutOfSync")) => 3,
        _ => 4,
    };
    let mut rows: Vec<&Value> = rows.iter().collect();
    rows.sort_by_key(rank);
    rows.iter().filter_map(|r| r["name"].as_str().map(str::to_owned)).collect()
}

/// `ops_env_changes`, as of `now` (unix seconds).
pub async fn env_changes(args: Value, c: &dyn Children, places: &dyn Places, now: i64) -> Result<Value, BridgeError> {
    let a: ChangesArgs = parse(args)?;
    let (site, env) = check_place(&a.site, &a.env)?;
    let since = since_of(a.since.as_ref(), now)?;
    let deadline = tokio::time::Instant::now() + CHANGES_DEADLINE;
    let window = json!({ "from": iso(since), "to": iso(now), "fromMyt": myt(since), "toMyt": myt(now) });
    let env_link = open("argocd", &[("site", Some(&site)), ("env", Some(&env))]);
    let app_link = |app: &str| open("argocd", &[("site", Some(&site)), ("env", Some(&env)), ("app", Some(app))]);
    let mut parts = serde_json::Map::new();

    let rows = match within(deadline, c.call("argocd_list_apps", json!({ "site": site, "env": env }))).await {
        Ok(rows) => rows,
        Err(error) => {
            parts.insert("argocd_list_apps".into(), error);
            return Ok(json!({ "site": site, "env": env, "window": window,
                "verdict": { "zh": format!("读不到 {site} · {env} 的 Argo CD 应用列表，变更未知"), "en": format!("the Argo CD apps of {site} · {env} could not be read: changes unknown") },
                "timeline": [], "apps": [], "parts": parts, "openInPenguin": env_link,
                "nextTools": [{ "tool": "argocd_list_apps", "args": { "site": site, "env": env }, "why": "retry the list" }] }));
        }
    };
    let rows: Vec<Value> = rows.as_array().cloned().unwrap_or_default();
    // Through the platform only a few histories are read: the apps whose own row says something is happening first.
    let through_platform = matches!(super::platform::route::way_at(places, "argocd_history", &site, &env, None, 0), Some(super::platform::capability::Via::Platform(_)));
    let (names, most) = if through_platform { (most_active_first(&rows), MAX_PLATFORM_HISTORIES) } else { (rows.iter().filter_map(|r| r["name"].as_str().map(str::to_owned)).collect(), MAX_APPS) };
    let unlisted: Vec<String> = names.iter().skip(most).cloned().collect();
    parts.insert("argocd_list_apps".into(), ok(json!({ "apps": names.len(), "notRead": unlisted })));
    // Said in the verdict too, so "no sync" is never read as "none of the apps".
    let (left_zh, left_en) = if through_platform && !unlisted.is_empty() {
        (
            format!("。经过平台最多读 {MAX_PLATFORM_HISTORIES} 个应用的同步记录，另有 {} 个没有读，它们有没有变更未知", unlisted.len()),
            format!(". Through the platform at most {MAX_PLATFORM_HISTORIES} apps' sync histories are read: {} more were not read, so whether they changed is unknown", unlisted.len()),
        )
    } else {
        Default::default()
    };

    // Every app's history, a few at once; one that fails or runs out of time is named, the others still count.
    let (site_r, env_r) = (site.as_str(), env.as_str());
    let histories: Vec<(String, Result<Value, Value>)> = futures::stream::iter(names.iter().take(most).cloned())
        .map(|app| async move {
            let read = within(deadline, c.call("argocd_history", json!({ "site": site_r, "env": env_r, "app": app }))).await;
            (app, read)
        })
        .buffered(AT_ONCE)
        .collect()
        .await;
    let mut changes: Vec<Change> = Vec::new();
    let mut history_failed = Vec::new();
    for (app, read) in &histories {
        match read {
            Ok(h) => changes.extend(changes_of(app, h, since, now)),
            Err(e) => history_failed.push(json!({ "app": app, "error": e["error"] })),
        }
    }
    // Histories the call's time ran out on: said in the verdict too, so the answer that comes back in time says what it lacks.
    let late = history_failed.iter().filter(|f| f["error"]["code"] == "TIMEOUT").count();
    let (late_zh, late_en) = if late > 0 {
        let en = if late == 1 { ". 1 more app's sync history was not read in time, so whether it changed is unknown".to_owned() } else { format!(". {late} more apps' sync histories were not read in time, so whether they changed is unknown") };
        (format!("。另有 {late} 个应用的同步记录没在时限内读完，它们有没有变更未知"), en)
    } else {
        Default::default()
    };
    parts.insert("argocd_history".into(), json!({ "status": if history_failed.is_empty() { "ok" } else { "partial" }, "read": histories.len() - history_failed.len(), "failed": history_failed }));

    // The changed apps, newest change first; the first few read in full (images, last sync) and, when still out of sync, diffed.
    let mut changed: Vec<String> = Vec::new();
    let mut by_time: Vec<&Change> = changes.iter().collect();
    by_time.sort_by_key(|ch| std::cmp::Reverse(ch.at));
    for ch in &by_time {
        if !changed.contains(&ch.app) {
            changed.push(ch.app.clone());
        }
    }
    let row_of = |app: &str| rows.iter().find(|r| r["name"].as_str() == Some(app)).cloned().unwrap_or(Value::Null);
    let detailed: Vec<String> = changed.iter().take(MAX_DETAIL).cloned().collect();
    let reads = futures::future::join_all(detailed.iter().map(|app| {
        let out_of_sync = row_of(app)["sync"] == "OutOfSync";
        async move {
            let args = json!({ "site": site_r, "env": env_r, "app": app });
            let (detail, diff) = tokio::join!(within(deadline, c.call("argocd_app", args.clone())), async {
                if out_of_sync {
                    Some(within(deadline, c.call("argocd_diff", args.clone())).await)
                } else {
                    None
                }
            });
            (app.clone(), detail, diff)
        }
    }))
    .await;

    let mut timeline: Vec<(i64, Value)> = Vec::new();
    let mut detail_failed = Vec::new();
    let mut images: Vec<(String, String, i64)> = Vec::new();
    let offset = tag_offset(places);
    let mut diffs = serde_json::Map::new();
    for (app, detail, diff) in &reads {
        match detail {
            Ok(d) => {
                for img in tree(d).iter().filter(|n| n["kind"] == "Pod").flat_map(|n| n["images"].as_array().cloned().unwrap_or_default()) {
                    let Some(img) = img.as_str() else { continue };
                    if let Some(tag) = super::pod_origin::parse_tag(img, offset) {
                        if !images.iter().any(|(i, ..)| i == img) {
                            images.push((img.to_owned(), app.clone(), tag.built_ms));
                        }
                    }
                }
                // A failed last sync that ended in the window.
                if let (Some("Failed" | "Error"), Some(at)) = (d["operation"].as_str(), secs_of(d["operationFinishedAt"].as_str())) {
                    if (since..=now).contains(&at) {
                        let m = clip(d["operationMessage"].as_str().unwrap_or_default(), 300);
                        timeline.push((at, json!({ "at": iso(at), "atMyt": myt(at), "kind": "argo_sync_failed", "app": app, "who": null,
                            "what": { "zh": format!("{app} 同步失败：{m}"), "en": format!("{app} sync failed: {m}") }, "links": { "penguin": app_link(app) } })));
                    }
                }
            }
            Err(e) => detail_failed.push(json!({ "app": app, "error": e["error"] })),
        }
        match diff {
            Some(Ok(v)) => {
                diffs.insert(app.clone(), diff_summary(v));
            }
            Some(Err(e)) => {
                diffs.insert(app.clone(), json!({ "error": e["error"] }));
            }
            None => {}
        }
    }
    parts.insert("argocd_app".into(), json!({ "status": if detail_failed.is_empty() { "ok" } else { "partial" }, "read": reads.len() - detail_failed.len(), "failed": detail_failed, "notRead": changed.iter().skip(MAX_DETAIL).collect::<Vec<_>>() }));

    for ch in &changes {
        let links = super::pod_origin::web_links(&ch.repo, &ch.revision, ch.previous.as_deref());
        let (zh_kind, en_kind) = if ch.kind == "argo_rollback" { ("回滚（回到之前用过的版本）", "rolled back (to a revision used before)") } else { ("同步", "synced") };
        let from = ch.previous.as_deref().map(|p| format!("，之前 {}", short(p))).unwrap_or_default();
        let from_en = ch.previous.as_deref().map(|p| format!(", before {}", short(p))).unwrap_or_default();
        timeline.push((ch.at, json!({
            "at": iso(ch.at), "atMyt": myt(ch.at), "kind": ch.kind, "app": ch.app, "who": null,
            "revision": ch.revision, "previousRevision": ch.previous, "historyId": ch.id,
            "what": { "zh": format!("{} {zh_kind}到 {}{from}（{}）", ch.app, short(&ch.revision), ch.path), "en": format!("{} {en_kind} to {}{from_en} ({})", ch.app, short(&ch.revision), ch.path) },
            "links": { "penguin": app_link(&ch.app), "commit": links.as_ref().map(|l| l["commit"].clone()), "compare": links.as_ref().map(|l| l["compare"].clone()) },
        })));
    }

    // The Jenkins builds that made the changed apps' images (newest image first).
    images.sort_by_key(|(.., built)| std::cmp::Reverse(*built));
    let images_skipped = images.len().saturating_sub(MAX_ORIGIN_IMAGES);
    images.truncate(MAX_ORIGIN_IMAGES);
    let batches: Vec<Vec<String>> = images.chunks(8).map(|c| c.iter().map(|(i, ..)| i.clone()).collect()).collect();
    let origin_reads = futures::future::join_all(batches.iter().map(|batch| within(deadline, c.call("jenkins_image_origin", json!({ "site": site_r, "env": env_r, "images": batch }))))).await;
    let mut origins: Vec<Value> = Vec::new();
    let mut origin_failed = Vec::new();
    for read in origin_reads {
        match read {
            Ok(v) => origins.extend(v["origins"].as_array().cloned().unwrap_or_default()),
            Err(e) => origin_failed.push(e["error"].clone()),
        }
    }
    let matched: Vec<&Value> = origins.iter().filter(|o| o["state"] == "matched").collect();
    // Who started each build: its job's build list (a few jobs).
    let mut jobs: Vec<String> = Vec::new();
    for o in &matched {
        if let Some(job) = o["build"]["job"].as_str().filter(|j| !jobs.iter().any(|x| x == j)) {
            jobs.push(job.to_owned());
        }
    }
    jobs.truncate(MAX_WHO_JOBS);
    let who_reads = futures::future::join_all(jobs.iter().map(|job| within(deadline, c.call("jenkins_builds", json!({ "job": job, "limit": 50 }))))).await;
    let who = |job: &str, number: &Value| {
        jobs.iter().zip(&who_reads).find(|(j, _)| j.as_str() == job).and_then(|(_, r)| r.as_ref().ok()).and_then(|r| r["builds"].as_array()?.iter().find(|b| b["number"] == *number)?.get("by").cloned()).unwrap_or(Value::Null)
    };
    for o in &matched {
        let b = &o["build"];
        let Some(started) = b["startedAt"].as_i64().map(|ms| ms / 1000) else { continue };
        let job = b["job"].as_str().unwrap_or_default();
        let apps: Vec<&str> = images.iter().filter(|(i, ..)| Some(i.as_str()) == o["image"].as_str()).map(|(_, app, _)| app.as_str()).collect();
        let code = o["code"]["repo"].as_str().map(|r| format!("{r}@{}", short(o["code"]["commit"].as_str().unwrap_or_default())));
        let by = who(job, &b["number"]);
        let by_zh = by.as_str().map(|w| format!("，{w} 触发")).unwrap_or_default();
        let by_en = by.as_str().map(|w| format!(", started by {w}")).unwrap_or_default();
        timeline.push((started, json!({
            "at": iso(started), "atMyt": myt(started), "kind": "jenkins_build", "app": apps.first(), "apps": apps, "who": by,
            "job": job, "number": b["number"], "result": b["result"], "image": o["name"], "inWindow": (since..=now).contains(&started),
            "what": { "zh": format!("Jenkins {job} #{}（{}）打包 {}{}{by_zh}", b["number"], b["result"].as_str().unwrap_or("?"), o["name"].as_str().unwrap_or_default(), code.as_ref().map(|c| format!("，代码 {c}")).unwrap_or_default()),
                      "en": format!("Jenkins {job} #{} ({}) built {}{}{by_en}", b["number"], b["result"].as_str().unwrap_or("?"), o["name"].as_str().unwrap_or_default(), code.as_ref().map(|c| format!(", code {c}")).unwrap_or_default()) },
            "links": { "jenkins": b["url"], "penguin": open("jenkins", &[("job", Some(job)), ("build", Some(&b["number"].to_string()))]), "commit": o["links"]["commit"], "compare": o["links"]["compare"] },
        })));
    }
    let unmatched: Vec<Value> = origins.iter().filter(|o| o["state"] != "matched").map(|o| json!({ "image": o["image"], "state": o["state"], "zh": o["zh"], "en": o["en"] })).collect();
    let who_failed: Vec<Value> = jobs.iter().zip(&who_reads).filter_map(|(j, r)| r.as_ref().err().map(|e| json!({ "job": j, "error": e["error"] }))).collect();
    parts.insert("jenkins".into(), json!({
        "status": if origin_failed.is_empty() && who_failed.is_empty() { "ok" } else { "partial" },
        "images": images.len(), "imagesSkipped": images_skipped, "matched": matched.len(), "unmatched": unmatched, "failed": origin_failed, "whoFailed": who_failed,
    }));

    timeline.sort_by_key(|(at, _)| std::cmp::Reverse(*at));
    let truncated = timeline.len() > MAX_TIMELINE;
    let timeline: Vec<Value> = timeline.into_iter().take(MAX_TIMELINE).map(|(_, v)| v).collect();
    let apps: Vec<Value> = changed
        .iter()
        .map(|app| {
            let mine: Vec<&Change> = changes.iter().filter(|c| &c.app == app).collect();
            let row = row_of(app);
            json!({ "app": app, "changes": mine.len(), "lastChangeAt": mine.iter().map(|c| c.at).max().and_then(iso), "rollback": mine.iter().any(|c| c.kind == "argo_rollback"),
                "health": row["health"], "sync": row["sync"], "diff": diffs.get(app), "link": app_link(app) })
        })
        .collect();
    let syncs = changes.len();
    let rollbacks = changes.iter().filter(|c| c.kind == "argo_rollback").count();
    let builds = matched.len();
    let span_zh = format!("{} 至 {}", myt(since), myt(now));
    let verdict = match by_time.first() {
        None => json!({ "zh": format!("{site} · {env} 在 {span_zh} 没有 Argo CD 同步记录（读了 {} 个应用）{left_zh}{late_zh}", histories.len() - history_failed.len()), "en": format!("no Argo CD sync in {site} · {env} from {} to {} ({} apps read){left_en}{late_en}", myt(since), myt(now), histories.len() - history_failed.len()) }),
        Some(newest) => json!({
            "zh": format!("{site} · {env} 在 {span_zh} 有 {} 个应用变更：{syncs} 次同步（{rollbacks} 次疑似回滚），对上 {builds} 个 Jenkins 构建；最近一次：{} {}{left_zh}{late_zh}", changed.len(), newest.app, myt(newest.at)),
            "en": format!("{} apps changed in {site} · {env} from {} to {}: {syncs} syncs ({rollbacks} look like rollbacks), {builds} Jenkins builds matched; newest: {} at {}{left_en}{late_en}", changed.len(), myt(since), myt(now), newest.app, myt(newest.at)),
        }),
    };
    let mut next = Vec::new();
    if let Some(app) = diffs.iter().find(|(_, d)| d["outOfSync"].as_u64().unwrap_or(0) > 0).map(|(a, _)| a) {
        next.push(json!({ "tool": "argocd_diff", "args": { "site": site, "env": env, "app": app }, "why": "the out-of-sync resources' live vs target" }));
    }
    if let Some(b) = matched.first().map(|o| &o["build"]) {
        next.push(json!({ "tool": "jenkins_console", "args": { "job": b["job"], "build": b["number"] }, "why": "the newest matched build's console" }));
    }
    if let Some(app) = changed.first() {
        next.push(json!({ "tool": "ops_pod_triage", "args": { "site": site, "env": env, "app": app }, "why": "whether the newest change left a failing pod" }));
    }
    Ok(json!({
        "site": site, "env": env, "window": window,
        "verdict": verdict,
        "timeline": timeline, "truncated": truncated,
        "whoNote": { "zh": "Argo CD 的同步历史不记录是谁同步的；构建由谁触发见 Jenkins 条目", "en": "Argo CD's history does not record who synced; who started a build is on its Jenkins item" },
        "apps": apps,
        "parts": parts,
        "openInPenguin": env_link,
        "nextTools": next,
    }))
}
