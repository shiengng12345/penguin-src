//! `ops_investigate`: one bounded evidence bundle about a service over a window, gathered by calling the other tools
//! (Grafana's dashboard read, SLS's error summary, Argo CD's app and events, Jenkins' builds). Each child call is a
//! call of its own: from the AI it goes through `ai_bridge::dispatch_child`, so it passes its own capability check
//! (its own row in the permission table, Ask included) and leaves its own audit row; from the UI it runs as the UI
//! runs it. The bundle has a section per source named (at most four), ten items each, 2 MB, 60 s; a section that fails
//! says why and the others still come back. Read only: every child is a read.
//!
//! Any configured site and environment is read the same way, whatever its name (owner decision 2026-11-28: no
//! production concept). SLS with site and env reads the logstores Settings › 站点与环境 sets there.
use std::time::Duration;

use async_trait::async_trait;
use serde::Deserialize;
use serde_json::{json, Value};

use super::{check_place, Places};
use crate::ai_bridge::BridgeError;
use crate::sites::Endpoint;

const MAX_ITEMS: usize = 10;
const MAX_BUNDLE: usize = 2 * 1024 * 1024;
const DEADLINE: Duration = Duration::from_secs(60);
/// Unhealthy pods whose events are read, at most.
const MAX_EVENT_PODS: usize = 2;
/// Confirmed builds whose consoles are read for what they deployed, at most.
const MAX_DEPLOY_READS: usize = 2;
/// The tools a bundle is made of; nothing else is called.
pub const CHILDREN: &[&str] = &["grafana_dashboard_read", "sls_error_summary", "argocd_app", "argocd_events", "jenkins_builds"];

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct SlsPlace {
    #[serde(default)]
    pub project: Option<String>,
    /// Without site and env: required. With them: one of the place's SLS 日志, or None for them all.
    #[serde(default)]
    pub logstore: Option<String>,
    /// SLS query words that narrow the logs to the service (e.g. `__tag__:_container_name_: auth-apiserver`).
    #[serde(default)]
    pub filter: Option<String>,
}

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Args {
    /// An older schema's `production` / `non_production`: accepted so such clients still work, and ignored.
    #[serde(default, rename = "scope")]
    _scope: Option<serde::de::IgnoredAny>,
    pub service: String,
    #[serde(default)]
    pub site: Option<String>,
    #[serde(default)]
    pub env: Option<String>,
    /// Unix seconds.
    pub from: i64,
    pub to: i64,
    #[serde(default)]
    pub grafana_uid: Option<String>,
    /// The dashboard's variables that narrow it to the service (e.g. `{"container": "auth-apiserver"}`).
    #[serde(default)]
    pub grafana_vars: Option<serde_json::Map<String, Value>>,
    #[serde(default)]
    pub sls: Option<SlsPlace>,
    #[serde(default)]
    pub argo_app: Option<String>,
    #[serde(default)]
    pub jenkins_job: Option<String>,
}

/// How a child tool is called.
#[async_trait]
pub trait Children: Send + Sync {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError>;
}

/// From the AI: each child is a bridge call of its own (check, confirm, audit).
pub struct Dispatched;

#[async_trait]
impl Children for Dispatched {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        if !CHILDREN.contains(&tool) {
            return Err(BridgeError::internal(format!("ops_investigate does not call {tool}")));
        }
        crate::ai_bridge::dispatch_child(tool, args).await
    }
}

/// From the UI: the same operations the UI's own commands run.
pub struct Ui<'a>(pub &'a dyn Places);

#[async_trait]
impl Children for Ui<'_> {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        super::tools::run(tool, args, self.0).await
    }
}

fn iso(secs: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(secs, 0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

/// RFC 3339 as unix seconds.
fn secs_of(text: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(text?).ok().map(|d| d.timestamp())
}

fn section(items: Vec<Value>, extra: Value) -> Value {
    let truncated = items.len() > MAX_ITEMS;
    let mut out = json!({ "status": "ok", "items": items.into_iter().take(MAX_ITEMS).collect::<Vec<_>>(), "truncated": truncated });
    if let (Some(o), Some(e)) = (out.as_object_mut(), extra.as_object()) {
        o.extend(e.clone());
    }
    out
}

/// Whether a section was narrowed to the service, and when not, that it is the whole dashboard's / logstore's data
/// (CP UAT 2026-11-29: switching the service left both reads the same).
fn narrowed(given: Option<String>, service: &str, what_zh: &str, what_en: &str, how: &str) -> Value {
    if let Some(given) = given {
        // Only conditions that name the service narrow to it (`{"env": "qat"}` narrows nothing to a service).
        if given.to_lowercase().contains(&service.to_lowercase()) {
            return json!({ "narrowed_to_service": true });
        }
        return json!({ "narrowed_to_service": false, "service_note": {
            "zh": format!("按给的 {how} 筛选了，但条件里没有服务名 {service}：不一定只是这个服务的数据"),
            "en": format!("filtered by the {how} given, but it does not name {service}: not necessarily this service's data"),
        } });
    }
    json!({ "narrowed_to_service": false, "service_note": {
        "zh": format!("没有按服务筛选：这是整个{what_zh}的数据，换服务结果不变；要只看这个服务，传 {how}"),
        "en": format!("Not narrowed to the service: this is the whole {what_en}, the same for any service; pass {how} to narrow it"),
    } })
}

fn failed(error: &BridgeError) -> Value {
    json!({ "status": "error", "error": { "code": error.code, "message": error.message_en, "zh": error.message_zh, "retryable": error.retryable }, "items": [], "truncated": false })
}

async fn grafana(c: &dyn Children, uid: &str, vars: Option<&serde_json::Map<String, Value>>, service: &str, env: Option<&str>, from: i64, to: i64) -> Result<Value, BridgeError> {
    let mut args = json!({ "uid": uid, "from": (from * 1000).to_string(), "to": (to * 1000).to_string() });
    if let Some(vars) = vars.filter(|v| !v.is_empty()) {
        args["vars"] = json!(vars);
    }
    if let Some(env) = env {
        // Each panel is checked against it: one fixed on another environment, a data source error, or no metrics.
        args["env"] = json!(env);
    }
    let read = c.call("grafana_dashboard_read", args).await?;
    let mut panels: Vec<Value> = read["panels"].as_array().cloned().unwrap_or_default();
    // What to look at first: over, near, spike, rising, errors; steady last.
    let rank = |p: &Value| match (p["verdict"].as_str(), p["error"].is_null()) {
        (Some("over"), _) => 0,
        (Some("near"), _) => 1,
        (Some("spike"), _) => 2,
        (Some("rising"), _) => 3,
        (_, false) => 4,
        (Some("nodata"), _) => 6,
        (Some("steady"), _) => 7,
        _ => 5,
    };
    panels.sort_by_key(rank);
    let items = panels
        .iter()
        .filter(|p| p["unsupported"].is_null())
        .map(|p| {
            let mut item = json!({ "panel_id": p["id"], "title": p["title"], "verdict": p["verdict"], "peakAt": p["peakAt"], "sentence": p["sentence"], "error": p["error"], "link": p["link"] });
            for key in ["diagnosis", "queried", "otherEnv"] {
                if let Some(v) = p.get(key).filter(|v| !v.is_null()) {
                    item[key] = v.clone();
                }
            }
            item
        })
        .collect();
    let mut out = section(items, json!({ "dashboard": read["dashboard"], "summary": read["summary"], "link": read["dashboard"]["link"], "partial": read["truncated"], "checked_env": env, "vars": vars }));
    extend(&mut out, narrowed(vars.filter(|v| !v.is_empty()).map(|v| Value::Object(v.clone()).to_string()), service, "仪表盘", "dashboard", "grafana_vars"));
    Ok(out)
}

fn extend(out: &mut Value, more: Value) {
    if let (Some(o), Value::Object(m)) = (out.as_object_mut(), more) {
        o.extend(m);
    }
}

/// One error summary's groups and patterns as items, each marked with its logstore when `mark` is given.
fn summary_items(out: &Value, mark: Option<&str>) -> Vec<Value> {
    let mut items: Vec<Value> = out["groups"].as_array().cloned().unwrap_or_default().into_iter().map(|g| json!({ "kind": "group", "group": g })).collect();
    items.extend(out["top_patterns"].as_array().cloned().unwrap_or_default().into_iter().map(|p| json!({ "kind": "pattern", "pattern": p })));
    if let Some(mark) = mark {
        for item in &mut items {
            item["logstore"] = json!(mark);
        }
    }
    items
}

async fn sls(c: &dyn Children, place: &SlsPlace, at: Option<&(String, String)>, service: &str, from: i64, to: i64) -> Result<Value, BridgeError> {
    let mut args = json!({ "from": from, "to": to });
    if let Some(l) = &place.logstore {
        args["logstore"] = json!(l);
    }
    if let Some(p) = &place.project {
        args["project"] = json!(p);
    }
    if let Some((site, env)) = at {
        (args["site"], args["env"]) = (json!(site), json!(env));
    }
    let filter = place.filter.as_deref().map(str::trim).filter(|f| !f.is_empty());
    if let Some(f) = filter {
        args["filter"] = json!(f);
    }
    let note = narrowed(filter.map(str::to_owned), service, "日志库", "logstore", "sls.filter");
    let mut out = sls_section(c, args, place, at).await?;
    extend(&mut out, note);
    Ok(out)
}

async fn sls_section(c: &dyn Children, args: Value, place: &SlsPlace, at: Option<&(String, String)>) -> Result<Value, BridgeError> {
    let out = c.call("sls_error_summary", args).await?;
    let Some(each) = out["logstores"].as_array() else {
        let mark = at.map(|_| format!("{}/{}", place.project.as_deref().unwrap_or_default(), place.logstore.as_deref().unwrap_or_default()));
        return Ok(section(summary_items(&out, mark.as_deref()), json!({ "filter": out["filter"], "group_by": out["group_by"], "total": out["total"], "coverage": out["coverage"] })));
    };
    // The place's logstores, each read on its own: its groups and patterns, or why it has none.
    let mut items = Vec::new();
    for one in each {
        let mark = format!("{}/{}", one["project"].as_str().unwrap_or_default(), one["logstore"].as_str().unwrap_or_default());
        match one.get("result") {
            Some(result) => items.extend(summary_items(result, Some(&mark))),
            None => items.push(json!({ "kind": "logstore_error", "logstore": mark, "error": one["error"] })),
        }
    }
    // The place's outcome (found / none / incomplete / failed), as sls_error_summary says it, with the MYT window.
    Ok(section(items, json!({ "place": out["place"], "outcome": out["outcome"], "message": out["message"], "window": out["window"], "failed": out["failed"], "incomplete": out["incomplete"], "logstores": each.iter().map(|one| json!({ "project": one["project"], "logstore": one["logstore"], "total": one["result"]["total"], "coverage": one["result"]["coverage"] })).collect::<Vec<_>>(), "skipped": out["skipped"] })))
}

/// What Argo CD tells the Jenkins section about the app: its namespaces and the image tags its pods run.
#[derive(Default)]
struct Known {
    namespaces: Vec<String>,
    tags: Vec<String>,
    /// Argo CD's sync history revisions (its last few), when the app was read.
    history: Option<Vec<String>>,
}

async fn argocd(c: &dyn Children, places: &dyn Places, (site, env): (&str, &str), app: &str, service: &str, from: i64, to: i64) -> Result<(Value, Known), BridgeError> {
    let detail = c.call("argocd_app", json!({ "site": site, "env": env, "app": app })).await?;
    let within = |t: Option<i64>| t.is_some_and(|t| (from..=to).contains(&t));
    let mut items: Vec<Value> = detail["history"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|h| within(secs_of(h["deployedAt"].as_str())))
        .map(|h| json!({ "kind": "deploy", "at": h["deployedAt"], "id": h["id"], "revision": h["revision"] }))
        .collect();
    // The last sync operation is a record of the window its finish time falls in, never of another (CP UAT 2026-11-29:
    // an 11-29 failure was read into an 11-25 window, and the window that held it came back empty).
    let op_at = detail["operationFinishedAt"].as_str();
    let op_in_window = within(secs_of(op_at));
    let failed_op = matches!(detail["operation"].as_str(), Some("Failed" | "Error"));
    if failed_op && op_in_window {
        items.push(json!({ "kind": "sync_failed", "at": op_at, "phase": detail["operation"], "reason": detail["operationMessage"] }));
    }
    let operation = detail["operation"].as_str().map(|phase| {
        let at_myt = secs_of(op_at).and_then(|t| myt(t * 1000));
        let (zh, en) = match (secs_of(op_at), &at_myt) {
            (Some(t), Some(m)) if t > to => (format!("窗口之后才发生（{m}），不属于这个时段"), format!("happened after the window ({m}), not part of it")),
            (Some(t), Some(m)) if t < from => (format!("窗口之前就已结束（{m}），不属于这个时段"), format!("ended before the window ({m}), not part of it")),
            (Some(_), Some(m)) => (format!("在这个时段内结束（{m}）"), format!("ended within the window ({m})")),
            _ => ("结束时间未知".to_owned(), "end time unknown".to_owned()),
        };
        json!({ "phase": phase, "finished_at": op_at, "message": detail["operationMessage"], "in_window": op_in_window, "zh": zh, "en": en })
    });
    let tree: Vec<&Value> = detail["tree"].as_array().into_iter().flatten().collect();
    let node = |uid: &str| tree.iter().find(|n| !uid.is_empty() && n["uid"].as_str() == Some(uid)).copied();
    // A pod created after the window cannot hold the incident's events (CP UAT 2026-11-29: a pod made a day later).
    let created_after = |p: &Value| node(p["uid"].as_str().unwrap_or_default()).and_then(|n| secs_of(n["createdAt"].as_str())).is_some_and(|t| t > to);
    // The chosen service's pods: those a workload named after it owns (pod → ReplicaSet → Deployment / Rollout…).
    // None is: the app's pods, said so (CP UAT 2026-11-29: three services gave the same two pods).
    let owned_by = |pod: &Value, workload: &str| {
        let mut at: Vec<String> = vec![pod["uid"].as_str().unwrap_or_default().to_owned()];
        for _ in 0..4 {
            let parents: Vec<String> = at.iter().filter_map(|u| node(u)).flat_map(|n| n["parents"].as_array().cloned().unwrap_or_default()).filter_map(|p| p.as_str().map(str::to_owned)).collect();
            if parents.iter().any(|p| p == workload) {
                return true;
            }
            at = parents;
        }
        false
    };
    let workloads: Vec<&str> = tree.iter().filter(|n| matches!(n["kind"].as_str(), Some("Deployment" | "Rollout" | "StatefulSet" | "DaemonSet")) && n["name"].as_str().is_some_and(|name| name.eq_ignore_ascii_case(service))).filter_map(|n| n["uid"].as_str()).collect();
    let scope = if workloads.is_empty() { "app" } else { "service" };
    let unhealthy: Vec<&Value> = detail["pods"].as_array().into_iter().flatten()
        .filter(|p| p["health"].as_str().is_some_and(|h| h != "Healthy"))
        .filter(|p| workloads.is_empty() || workloads.iter().any(|w| owned_by(p, w)))
        .collect();
    let later = unhealthy.iter().filter(|p| created_after(p)).count();
    let candidates: Vec<&Value> = unhealthy.into_iter().filter(|p| !created_after(p)).collect();
    let missed: Vec<String> = candidates.iter().skip(MAX_EVENT_PODS).filter_map(|p| p["name"].as_str().map(str::to_owned)).collect();
    for pod in candidates.iter().copied().take(MAX_EVENT_PODS) {
        let (Some(name), Some(namespace)) = (pod["name"].as_str(), pod["namespace"].as_str()) else { continue };
        // Its kind too: through the platform a resource's events are asked by kind.
        let mut args = json!({ "site": site, "env": env, "app": app, "resource": name, "namespace": namespace, "kind": "Pod" });
        // The uid the tree already gave: Argo CD refuses a pod's events without it.
        if let Some(uid) = pod["uid"].as_str().filter(|u| !u.is_empty()) {
            args["uid"] = json!(uid);
        }
        match c.call("argocd_events", args).await {
            Ok(events) => items.extend(events.as_array().into_iter().flatten().filter(|e| within(secs_of(e["last"].as_str()).or_else(|| secs_of(e["first"].as_str())))).map(|e| {
                json!({ "kind": "event", "pod": name, "at": e["last"], "type": e["kind"], "reason": e["reason"], "message": e["message"], "count": e["count"] })
            })),
            Err(e) => items.push(json!({ "kind": "event_error", "pod": name, "code": e.code, "error": e.message_en, "zh": format!("事件未取得：{}", e.message_zh), "en": format!("events not fetched: {}", e.message_en) })),
        }
    }
    let link = places.address(site, env, Endpoint::ArgoCd).map(|base| format!("{}/applications/{app}", base.trim_end_matches('/')));
    let mut known = Known::default();
    for n in tree.iter().filter(|n| n["kind"] == "Pod") {
        known.namespaces.extend(n["namespace"].as_str().filter(|s| !s.is_empty()).map(str::to_owned));
        known.tags.extend(n["images"].as_array().into_iter().flatten().filter_map(Value::as_str).filter_map(|i| i.rsplit_once(':')).map(|(_, tag)| tag.to_owned()));
    }
    known.namespaces.extend(detail["namespace"].as_str().filter(|s| !s.is_empty()).map(str::to_owned));
    known.history = Some(detail["history"].as_array().into_iter().flatten().filter_map(|h| h["revision"].as_str().map(str::to_owned)).collect());
    let skipped = (later > 0).then(|| json!({ "pods_created_later": later, "zh": format!("{later} 个 Pod 是事后才创建的，已略过"), "en": format!("{later} pods were created after the window and are left out") }));
    let skipped_pods = (!missed.is_empty()).then(|| {
        let (n, read) = (candidates.len(), candidates.len().min(MAX_EVENT_PODS));
        json!({ "pods": missed, "zh": format!("{n} 个异常 Pod，已查 {read} 个，漏查 {}", missed.join("、")), "en": format!("{n} unhealthy pods, {read} read, not read: {}", missed.join(", ")) })
    });
    let mut section = section(items, json!({
        "app": app,
        // `service`: the pods of the workload named after the service; `app`: the whole app's (no workload is).
        "pods_scope": scope,
        "pods_skipped": skipped_pods,
        "items_are": { "zh": "事故时段的记录", "en": "records from the incident window" },
        "skipped": skipped,
        // Not of the window: how the app stands as it is read.
        "now": { "zh": "现在的状态", "en": "state now", "health": detail["health"], "sync": detail["sync"], "verdict": detail["verdict"], "operation_message": detail["operationMessage"], "operation": operation },
        "link": link,
    }));
    if !missed.is_empty() {
        section["truncated"] = json!(true);
    }
    Ok((section, known))
}

/// Every value a build ran with, as lower-case words (`Services` = `a-rollout,b-rollout,` → both names).
fn words(value: &Value) -> Vec<String> {
    value.as_str().unwrap_or_default().split(|c: char| c == ',' || c == ';' || c.is_whitespace()).map(|w| w.trim().to_ascii_lowercase()).filter(|w| !w.is_empty()).collect()
}

/// How a build is tied to the service investigated: by the namespace it deployed to, the service it built, the image
/// tag the app's pods run (its branch part, `<branch>__<time>`). `deploys_to`: the namespaces it names when none is
/// the app's. Shortcut: namespace parameters are the ones named like Environment / Namespace; when a pipeline names
/// them otherwise, only service and tag tie it, until per-job parameter names are configurable.
fn ties(params: &serde_json::Map<String, Value>, service: &str, known: &Known) -> (Vec<&'static str>, Vec<String>) {
    let service = service.to_ascii_lowercase();
    let mut by = Vec::new();
    let place: Vec<String> = params.iter().filter(|(k, _)| matches!(k.to_ascii_lowercase().as_str(), "environment" | "env" | "namespace" | "k8s_namespace")).flat_map(|(_, v)| words(v)).collect();
    let deploys_to = if known.namespaces.is_empty() || place.is_empty() || place.iter().any(|p| known.namespaces.iter().any(|n| n.eq_ignore_ascii_case(p))) {
        if !place.is_empty() && !known.namespaces.is_empty() {
            by.push("namespace");
        }
        Vec::new()
    } else {
        place
    };
    let all: Vec<String> = params.values().flat_map(words).collect();
    if all.iter().any(|w| *w == service || w.starts_with(&format!("{service}-"))) {
        by.push("service");
    }
    let tag_keys: Vec<String> = known.tags.iter().flat_map(|t| [t.to_ascii_lowercase(), t.split("__").next().unwrap_or_default().to_ascii_lowercase()]).filter(|k| k.len() >= 3).collect();
    if all.iter().any(|w| tag_keys.contains(w)) {
        by.push("image_tag");
    }
    (by, deploys_to)
}

/// Malaysia time (UTC+8), as the owner reads Jenkins.
fn myt(ms: i64) -> Option<String> {
    let at = chrono::DateTime::from_timestamp_millis(ms)?;
    Some(at.with_timezone(&chrono::FixedOffset::east_opt(8 * 3600)?).format("%Y-%m-%d %H:%M:%S MYT").to_string())
}

async fn jenkins(c: &dyn Children, places: &dyn Places, job: &str, service: &str, known: &Known, from: i64, to: i64) -> Result<Value, BridgeError> {
    let detail = c.call("jenkins_builds", json!({ "job": job, "limit": 50 })).await?;
    let base = places.jenkins_address();
    let job_path: String = job.split('/').map(|p| format!("/job/{p}")).collect();
    let now_ms = chrono::Utc::now().timestamp_millis();
    let mut items: Vec<(bool, Value)> = detail["builds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|b| {
            let start = b["timestamp"].as_i64()?;
            // A build that ran across the window counts, not only one that started in it; a running one runs until now.
            let end = if b["building"].as_bool() == Some(true) { now_ms } else { start + b["durationMs"].as_i64().unwrap_or(0) };
            (start <= to * 1000 && end >= from * 1000).then_some((b, start, end))
        })
        .map(|(b, start, end)| {
            let empty = serde_json::Map::new();
            let (by, deploys_to) = ties(b["parameters"].as_object().unwrap_or(&empty), service, known);
            let confirmed = deploys_to.is_empty() && (by.contains(&"service") || by.contains(&"image_tag"));
            let mut item = json!({
                "number": b["number"], "result": b["result"], "building": b["building"],
                "at": iso(start / 1000), "start_myt": myt(start), "end_myt": if b["building"].as_bool() == Some(true) { None } else { myt(end) },
                "duration_s": b["durationMs"].as_i64().map(|d| d / 1000), "by": b["by"],
                "related": if confirmed { "confirmed" } else { "same_time" }, "matched_by": by,
                "link": base.as_ref().map(|u| format!("{}{job_path}/{}/", u.trim_end_matches('/'), b["number"])),
            });
            if !confirmed {
                // Never presented as the cause: only its time links it to the incident.
                item["label_zh"] = json!("同时间构建，尚未确认相关");
                item["label_en"] = json!("same-time build, not confirmed related");
            }
            if !deploys_to.is_empty() {
                item["deploys_to"] = json!(deploys_to);
            }
            (confirmed, item)
        })
        .collect();
    // Confirmed first; each group keeps Jenkins' newest-first order.
    items.sort_by_key(|(confirmed, _)| !confirmed);
    // What the confirmed builds deployed (their consoles), and whether Argo CD synced it.
    let numbers: Vec<u64> = items.iter().filter(|(c, _)| *c).filter_map(|(_, v)| v["number"].as_u64()).take(MAX_DEPLOY_READS).collect();
    if !numbers.is_empty() {
        match c.call("jenkins_builds", json!({ "job": job, "limit": 1, "deploy_of": numbers })).await {
            Ok(read) => {
                for (_, item) in items.iter_mut().filter(|(c, _)| *c) {
                    let Some(one) = item["number"].as_u64().and_then(|n| read["deploys"].get(n.to_string())) else { continue };
                    item["deploy"] = one.clone();
                    if let Ok(d) = serde_json::from_value::<super::jenkins::origin::Deploy>(one["deploy"].clone()) {
                        item["deployed"] = match &known.history {
                            Some(history) => super::jenkins::origin::deployed(&d, history),
                            None => json!({ "state": "argo_not_read", "zh": "没有读 Argo CD，无法确认是否已部署", "en": "Argo CD was not read: whether it deployed is not known" }),
                        };
                    }
                }
            }
            Err(e) => {
                for (_, item) in items.iter_mut().filter(|(c, _)| *c) {
                    item["deploy"] = json!({ "error": e.message_en, "zh": format!("控制台未取得：{}", e.message_zh) });
                }
            }
        }
    }
    Ok(section(items.into_iter().map(|(_, v)| v).collect(), json!({ "job": job, "link": base.map(|u| format!("{}{job_path}/", u.trim_end_matches('/'))) })))
}

/// A section within the bundle's time: its value, or why it has none.
async fn bounded(deadline: tokio::time::Instant, f: impl std::future::Future<Output = Result<Value, BridgeError>>) -> Value {
    within(deadline, f).await.unwrap_or_else(|e| e)
}

/// `bounded` for a section that also hands something on.
async fn within<T>(deadline: tokio::time::Instant, f: impl std::future::Future<Output = Result<T, BridgeError>>) -> Result<T, Value> {
    match tokio::time::timeout_at(deadline, f).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => Err(failed(&e)),
        Err(_) => Err(failed(&BridgeError::timeout(DEADLINE.as_secs()))),
    }
}

/// The bundle.
pub async fn investigate(mut args: Value, c: &dyn Children, places: &dyn Places) -> Result<Value, BridgeError> {
    // The window as every SLS tool takes it (seconds, epoch ms or ISO 8601): epoch ms were read as seconds (year 58000).
    crate::ops::tools::sls_seconds(Some(&mut args))?;
    let a: Args = serde_json::from_value(args).map_err(|e| BridgeError::invalid(crate::ai_bridge::redact::scrub_text(&e.to_string())))?;
    let service = a.service.trim();
    if service.is_empty() || service.len() > 128 || service.chars().any(char::is_control) {
        return Err(BridgeError::invalid("service is 1-128 characters on one line"));
    }
    super::sls::check_range(a.from, a.to)?;
    // sls.filter is sls_error_summary's filter: it replaces the error condition, so one without it would count every
    // log of the service as an error.
    if a.sls.as_ref().and_then(|s| s.filter.as_deref()).is_some_and(|f| !f.trim().is_empty() && !f.to_lowercase().contains("error")) {
        return Err(BridgeError::invalid("sls.filter replaces the error condition: include it, e.g. `level: error and __tag__:_container_name_: auth-apiserver`"));
    }
    if a.grafana_uid.is_none() && a.sls.is_none() && a.argo_app.is_none() && a.jenkins_job.is_none() {
        return Err(BridgeError::invalid("name at least one source: grafana_uid, sls, argo_app or jenkins_job"));
    }
    // The place Argo CD and SLS are read at (site and env with neither: unused).
    let place = match (&a.site, &a.env) {
        _ if a.argo_app.is_none() && a.sls.is_none() && a.grafana_uid.is_none() => None,
        (Some(site), Some(env)) => Some(check_place(site, env)?),
        (None, None) => None,
        _ => return Err(BridgeError::invalid("site and env go together")),
    };
    if a.argo_app.is_some() && place.is_none() {
        return Err(BridgeError::invalid("argo_app needs site and env"));
    }
    // SLS: with a place, what the owner set there (Settings › 站点与环境 › SLS 日志); without one, the logstore named.
    let sls_place = match (&a.sls, &place) {
        (Some(want), Some((site, env))) => {
            let (site, env, listed) = places.sls_place(site, env)?;
            // The logstore named: the place's entry, so its project is known (marked on each item) even when not named.
            let named = match (&want.logstore, &want.project) {
                (None, None) => (!listed.is_empty()).then_some(SlsPlace { project: None, logstore: None, filter: want.filter.clone() }),
                (None, Some(_)) => None,
                (Some(l), p) => listed.iter().find(|one| &one.logstore == l && p.as_ref().is_none_or(|p| &one.project == p)).map(|one| SlsPlace { project: Some(one.project.clone()), logstore: Some(l.clone()), filter: want.filter.clone() }),
            };
            match (named, &want.project, &want.logstore) {
                (Some(named), _, _) => Some(Ok((named, Some((site, env))))),
                // Project and logstore both given: read exactly that one, set for the place or not (UAT 1.16.0).
                (None, Some(p), Some(l)) => Some(Ok((SlsPlace { project: Some(p.clone()), logstore: Some(l.clone()), filter: want.filter.clone() }, None))),
                // None set there: this section says what to set; the other sources still answer (CP UAT 2026-11-29).
                (None, _, _) if listed.is_empty() => Some(Err(failed(&BridgeError::new(
                    "NOT_CONFIGURED",
                    format!("{site} · {env} 没有设置 SLS 日志库：到 设置 › 站点与环境 › {site} › {env} 添加 SLS 日志库（site_env_sls_add），或在 sls 里同时写 project 和 logstore"),
                    format!("no SLS logstore is set for {site} · {env}: add one in Settings › 站点与环境 › {site} › {env} (site_env_sls_add), or give sls both project and logstore"),
                    false,
                )))),
                (None, _, _) => return Err(BridgeError::invalid(format!("with site and env, sls reads the SLS logstores set for {site} · {env} in Settings › 站点与环境 (sites_list's slsLogstores): sls {{}} for them all, one of them by logstore, or any other by both project and logstore"))),
            }
        }
        (Some(want), None) if want.logstore.is_none() => return Err(BridgeError::invalid("sls without site and env names its logstore")),
        (Some(want), None) => Some(Ok((SlsPlace { project: want.project.clone(), logstore: want.logstore.clone(), filter: want.filter.clone() }, None))),
        (None, _) => None,
    };
    let deadline = tokio::time::Instant::now() + DEADLINE;
    let at = |(site, env): &(String, String)| format!("{site}/{env}");
    let (g, s, (ar, j)) = tokio::join!(
        async {
            match &a.grafana_uid {
                Some(uid) => Some(("grafana", bounded(deadline, grafana(c, uid, a.grafana_vars.as_ref(), service, place.as_ref().map(|p| p.1.as_str()), a.from, a.to)).await, None)),
                None => None,
            }
        },
        async {
            match &sls_place {
                Some(Ok((want, place))) => Some(("sls", bounded(deadline, sls(c, want, place.as_ref(), service, a.from, a.to)).await, place.as_ref().map(at))),
                Some(Err(missing)) => Some(("sls", missing.clone(), place.as_ref().map(at))),
                None => None,
            }
        },
        // Argo CD first, then Jenkins: a build is tied to the service by the namespaces and image tags Argo CD shows.
        async {
            let (ar, known) = match (&a.argo_app, &place) {
                (Some(app), Some(p)) => match within(deadline, argocd(c, places, (&p.0, &p.1), app, service, a.from, a.to)).await {
                    Ok((section, known)) => (Some(("argocd", section, Some(at(p)))), known),
                    Err(section) => (Some(("argocd", section, Some(at(p)))), Known::default()),
                },
                _ => (None, Known::default()),
            };
            let j = match &a.jenkins_job {
                Some(job) => Some(("jenkins", bounded(deadline, jenkins(c, places, job, service, &known, a.from, a.to)).await, None)),
                None => None,
            };
            (ar, j)
        },
    );
    let mut sections = serde_json::Map::new();
    for (name, mut value, environment) in [g, s, ar, j].into_iter().flatten() {
        if let Some(environment) = environment {
            value["environment"] = json!(environment);
        }
        sections.insert(name.to_owned(), value);
    }
    let names: Vec<String> = sections.keys().cloned().collect();
    let mut bundle = json!({
        "service": service,
        "window": { "from": iso(a.from), "to": iso(a.to) },
        "sections": sections,
        "truncated": false,
    });
    // 2 MB at most: the longest sections give up their items first.
    while bundle.to_string().len() > MAX_BUNDLE {
        let Some(name) = names.iter().max_by_key(|n| bundle["sections"][n.as_str()].to_string().len()) else { break };
        let name = name.as_str();
        let items = bundle["sections"][name]["items"].as_array_mut();
        match items {
            Some(list) if !list.is_empty() => {
                list.pop();
                bundle["sections"][name]["truncated"] = json!(true);
                bundle["truncated"] = json!(true);
            }
            _ => break,
        }
    }
    Ok(bundle)
}
