//! How a Rollout / Deployment / StatefulSet stands now (P2), so "no logs" is never a guess: running (no logs = the app
//! wrote none), paused at a step since when, scaled to 0 (when, and whether Git says 0), or deleted (Argo CD shows it
//! Missing). One answer for the node popup and `argocd_workload`; the graph card's small tag comes from the tree alone.
use std::collections::{HashMap, HashSet};

use chrono::{Datelike, Timelike};
use serde_json::{json, Value};

use super::{Event, TreeNode};

pub const KINDS: [&str; 3] = ["Rollout", "Deployment", "StatefulSet"];

/// The API group and version Argo CD reads a workload kind under.
pub fn api_of(kind: &str) -> (&'static str, &'static str) {
    if kind == "Rollout" {
        ("argoproj.io", "v1alpha1")
    } else {
        ("apps", "v1")
    }
}

/// What Argo CD says of the resource: its health and, when the app manages it, its sync status.
pub struct Seen<'a> {
    pub health: &'a str,
    pub sync: Option<&'a str>,
    /// Argo CD's health message of the resource (e.g. "more replicas need to be updated").
    pub message: &'a str,
}

/// What holds a rollout up: the newest Warning event of the workload, else a Rollout / Deployment condition that failed.
fn blocker(live: &Value, events: &[Event]) -> Option<Value> {
    if let Some(e) = events.iter().filter(|e| e.kind == "Warning").max_by(|a, b| a.last.cmp(&b.last)) {
        return Some(json!({ "reason": e.reason, "message": e.message, "count": e.count, "last": e.last }));
    }
    let conditions = live.pointer("/status/conditions").and_then(Value::as_array)?;
    let failed = conditions.iter().find(|c| {
        let (kind, status) = (c.get("type").and_then(Value::as_str), c.get("status").and_then(Value::as_str));
        // Only these say something failed; Paused / Completed / Healthy are False in a normal rollout too.
        (kind == Some("ReplicaFailure") && status == Some("True")) || (matches!(kind, Some("Progressing" | "Available")) && status == Some("False"))
    })?;
    let text = |k: &str| failed.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    Some(json!({ "reason": text("reason"), "message": text("message"), "count": null, "last": failed.get("lastUpdateTime").and_then(Value::as_str) }))
}

/// `HH:MM` MYT (UTC+8) of a Kubernetes time (`2026-11-25T10:42:00Z`); the text itself when it is not one.
fn myt_clock(iso: &str) -> String {
    let parsed = iso.strip_suffix('Z').and_then(|t| chrono::NaiveDateTime::parse_from_str(t, "%Y-%m-%dT%H:%M:%S").ok());
    match parsed {
        Some(t) => {
            let t = t + chrono::Duration::hours(8);
            format!("{:02}-{:02} {:02}:{:02}", t.month(), t.day(), t.hour(), t.minute())
        }
        None => iso.to_owned(),
    }
}

fn num(v: &Value, pointer: &str) -> Option<i64> {
    v.pointer(pointer).and_then(Value::as_i64)
}

/// The newest event that says a ReplicaSet (or the workload) went to 0, or any event at all (`any`).
fn newest(events: &[Event], any: bool) -> Option<String> {
    events.iter().filter(|e| any || e.message.trim_end().ends_with(" to 0")).filter_map(|e| e.last.clone()).max()
}

pub fn state_of(kind: &str, live: Option<&Value>, seen: &Seen<'_>, events: &[Event]) -> Value {
    let what = kind.to_owned();
    let Some(live) = live.filter(|l| !l.is_null() && seen.health != "Missing") else {
        let last = newest(events, true);
        let when_zh = last.as_deref().map(|t| format!("最后一次看到它：{} MYT。", myt_clock(t))).unwrap_or_default();
        let when_en = last.as_deref().map(|t| format!(" Last seen {} MYT.", myt_clock(t))).unwrap_or_default();
        // No event at all: it may never have been created (added to Git, never synced), so that is said too.
        // Seen before (an event): deleted. Never seen: missing — maybe never created (in Git, never synced), maybe deleted.
        if last.is_none() {
            return json!({ "kind": what, "state": "missing", "lastSeen": null,
                "zh": format!("缺失：这个 {kind} 不在集群里（Argo 显示「缺失」）——可能从没建出来，也可能已经删掉了。它没有 Pod，所以没有日志。"),
                "en": format!("Missing: this {kind} is not in the cluster (Argo CD shows it Missing): maybe never created, maybe deleted. It has no Pods, so there are no logs.") });
        }
        return json!({ "kind": what, "state": "deleted", "lastSeen": last,
            "zh": format!("已删除：这个 {kind} 已经不在集群里了（Argo 显示「缺失」）。它没有 Pod，所以没有日志。{when_zh}"),
            "en": format!("Deleted: this {kind} is no longer in the cluster (Argo CD shows it Missing); it has no Pods, so there are no logs.{when_en}") });
    };
    let desired = num(live, "/spec/replicas").unwrap_or(1);
    let ready = num(live, "/status/availableReplicas").or_else(|| num(live, "/status/readyReplicas")).unwrap_or(0);
    let base = json!({ "kind": what, "ready": ready, "desired": desired, "step": null, "steps": null, "weight": null, "since": null, "inGit": null });
    let mut out = base;
    if desired == 0 {
        let since = newest(events, false);
        let in_git = seen.sync.map(|s| s == "Synced");
        let when_zh = since.as_deref().map(|t| format!("改成 0 的时间：{} MYT。", myt_clock(t))).unwrap_or_default();
        let when_en = since.as_deref().map(|t| format!(" Set to 0 at {} MYT.", myt_clock(t))).unwrap_or_default();
        let who_zh = match in_git {
            Some(true) => "Argo 显示已同步：Git 里写的应该就是 0。",
            Some(false) => "Argo 显示没同步：可能有人直接在集群里改过（也可能是别的设置不一样）。",
            None => "",
        };
        let who_en = match in_git {
            Some(true) => " Argo CD shows it Synced: Git most likely says 0.",
            Some(false) => " Argo CD shows it OutOfSync: it may have been changed in the cluster directly (or another setting differs).",
            None => "",
        };
        out["state"] = json!("zero");
        out["since"] = json!(since);
        out["inGit"] = json!(in_git);
        out["zh"] = json!(format!("缩到 0 个：Pod 的数量被设成 0，现在一个 Pod 都没有，所以不会有任何日志。{when_zh}{who_zh}"));
        out["en"] = json!(format!("Scaled to 0: no Pod runs, so there are no logs.{when_en}{who_en}"));
        return out;
    }
    let conditions = live.pointer("/status/pauseConditions").and_then(Value::as_array).filter(|c| !c.is_empty());
    let paused = live.pointer("/spec/paused").and_then(Value::as_bool).unwrap_or(false) || conditions.is_some() || live.pointer("/status/phase").and_then(Value::as_str) == Some("Paused");
    if paused {
        let steps = live.pointer("/spec/strategy/canary/steps").and_then(Value::as_array);
        let index = num(live, "/status/currentStepIndex");
        let weight = match (steps, index) {
            (Some(steps), Some(i)) => steps.iter().take(i as usize + 1).filter_map(|s| s.get("setWeight").and_then(Value::as_i64)).next_back(),
            _ => None,
        };
        let since = conditions.and_then(|c| c[0].get("startTime")).and_then(Value::as_str).map(str::to_owned);
        out["state"] = json!("paused");
        out["step"] = json!(index.map(|i| i + 1));
        out["steps"] = json!(steps.map(Vec::len));
        out["weight"] = json!(weight);
        out["since"] = json!(since);
        let at_zh = match (index, weight) {
            (Some(i), Some(w)) => format!("发布停在第 {} 步（新版本先接 {w}% 的请求）", i + 1),
            (Some(i), None) => format!("发布停在第 {} 步", i + 1),
            _ => "发布暂停了".into(),
        };
        let at_en = match (index, weight) {
            (Some(i), Some(w)) => format!("the rollout stopped at step {} (the new version takes {w}% of requests)", i + 1),
            (Some(i), None) => format!("the rollout stopped at step {}", i + 1),
            _ => "the rollout is paused".into(),
        };
        let since_zh = since.as_deref().map(|t| format!("，从 {} MYT 停到现在", myt_clock(t))).unwrap_or_default();
        let since_en = since.as_deref().map(|t| format!(", since {} MYT", myt_clock(t))).unwrap_or_default();
        out["zh"] = json!(format!("已暂停 {ready}/{desired}：{at_zh}{since_zh}。旧版本的 Pod 还在跑、还在打日志；要继续发布，需要有人点「继续」。"));
        out["en"] = json!(format!("Paused {ready}/{desired}: {at_en}{since_en}. The old version's Pods still run and log; someone has to press Resume to go on."));
        return out;
    }
    let argo_bad = seen.health == "Degraded";
    // Argo CD's own health counts too: Pods of the OLD revision can all be ready while the rollout is stuck (UAT 1.16.0).
    if ready >= desired && !argo_bad && seen.health != "Progressing" {
        out["state"] = json!("running");
        out["zh"] = json!(format!("在跑 {ready}/{desired}：{ready} 个 Pod 都好好的。如果查不到日志，是程序这段时间自己没打日志，不是停了。"));
        out["en"] = json!(format!("Running {ready}/{desired}: every Pod is fine. No logs means the app wrote none in that time, not that it stopped."));
        return out;
    }
    let block = blocker(live, events);
    out["state"] = json!(if argo_bad { "degraded" } else { "progressing" });
    out["argoHealth"] = json!(seen.health);
    out["argoMessage"] = json!(seen.message);
    out["blocking"] = block.clone().unwrap_or(Value::Null);
    let (head_zh, head_en) = match (argo_bad, ready >= desired) {
        (true, _) => ("有 Pod 起不来或发布失败，看 Pod 的状态和事件", "some Pods do not come up or the rollout failed; see their state and events"),
        (false, false) => ("正在发布，新的 Pod 还没全部就绪", "rolling out, new Pods not all ready yet"),
        (false, true) => ("Pod 都在跑，但发布还没完成，跑的可能还是旧版本", "the Pods run, but the rollout has not finished: they may still be the old version"),
    };
    let argo_zh = if seen.message.is_empty() { String::new() } else { format!("Argo CD 说：{}。", seen.message) };
    let argo_en = if seen.message.is_empty() { String::new() } else { format!(" Argo CD says: {}.", seen.message) };
    let (block_zh, block_en) = match &block {
        Some(b) => {
            let (reason, message) = (b["reason"].as_str().unwrap_or(""), b["message"].as_str().unwrap_or("").chars().take(200).collect::<String>());
            let count = b["count"].as_u64();
            let last = b["last"].as_str().map(myt_clock);
            let zh_when = [count.map(|c| format!("共 {c} 次")), last.as_ref().map(|t| format!("最近一次 {t} MYT"))].into_iter().flatten().collect::<Vec<_>>().join("，");
            let en_when = [count.map(|c| format!("{c} times")), last.as_ref().map(|t| format!("last {t} MYT"))].into_iter().flatten().collect::<Vec<_>>().join(", ");
            let (zh_when, en_when) = if zh_when.is_empty() { (String::new(), String::new()) } else { (format!("（{zh_when}）"), format!(" ({en_when})")) };
            (format!("卡在 {reason}{zh_when}：{message}。"), format!(" Blocked by {reason}{en_when}: {message}."))
        }
        None => (String::new(), String::new()),
    };
    out["zh"] = json!(format!("{ready}/{desired} 个 Pod 就绪：{head_zh}。{argo_zh}{block_zh}"));
    out["en"] = json!(format!("{ready}/{desired} Pods ready: {head_en}.{argo_en}{block_en}"));
    out
}

/// The graph card's tag: `paused` (Argo CD says Suspended) or `zero` (healthy, no Pod under it); none otherwise.
pub fn tag_workloads(tree: &mut [TreeNode]) {
    let mut children: HashMap<&str, Vec<&str>> = HashMap::new();
    for n in tree.iter() {
        for p in &n.parents {
            children.entry(p.as_str()).or_default().push(n.uid.as_str());
        }
    }
    let kinds: HashMap<&str, &str> = tree.iter().map(|n| (n.uid.as_str(), n.kind.as_str())).collect();
    let has_pod = |root: &str| {
        let (mut stack, mut seen) = (vec![root], HashSet::new());
        while let Some(uid) = stack.pop() {
            for c in children.get(uid).into_iter().flatten() {
                if kinds.get(c) == Some(&"Pod") {
                    return true;
                }
                if seen.insert(*c) {
                    stack.push(c);
                }
            }
        }
        false
    };
    let tags: Vec<Option<&'static str>> = tree
        .iter()
        .map(|n| match (KINDS.contains(&n.kind.as_str()), n.health.as_str()) {
            (false, _) => None,
            (true, "Suspended") => Some("paused"),
            (true, "Healthy") if !has_pod(&n.uid) => Some("zero"),
            _ => None,
        })
        .collect();
    for (n, tag) in tree.iter_mut().zip(tags) {
        n.workload_state = tag.map(str::to_owned);
    }
}
