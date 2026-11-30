//! 「看日志（SLS）」 for one Argo CD pod (approved 2026-11-29, docs/upgrade/final/mockups/pod-logs-2026-11-29): the
//! place's first SLS logstore (Settings › 站点与环境 › SLS 日志), a field that really has this pod's logs, and the window
//! (from the pod's start, at most an hour back; a pod already gone: its life plus 5 minutes). One answer for the
//! button and the AI's `sls_pod_logs`; it only reads (the index and counts) and builds a link that opens the page.
use serde::Deserialize;
use serde_json::{json, Value};

use super::investigate::Children;
use crate::ai_bridge::BridgeError;
use crate::sites::SiteSlsLogstore;

/// Where a pod's name may be, most specific first (CP UAT 2026-11-29: plain `_container_name_` is empty on CP while
/// the `__tag__:` ones have values).
const POD_FIELDS: &[&str] = &["__tag__:_pod_name_", "_pod_name_", "pod", "pod_name", "podname", "k8s_pod_name"];
/// Where the service (the pod's workload) may be, when no pod field has its logs.
const SERVICE_FIELDS: &[&str] = &["__tag__:_container_name_", "_container_name_", "servicename", "service", "app"];
const HOUR: i64 = 3600;
/// A gone pod's window goes on this long after it was last seen.
const AFTER_GONE: i64 = 300;
/// All the counts together, at most (the tool has 30 s).
const COUNTING: std::time::Duration = std::time::Duration::from_secs(20);

#[derive(Deserialize, Debug)]
#[serde(deny_unknown_fields)]
pub struct Args {
    pub site: String,
    pub env: String,
    pub pod: String,
    /// The pod's workload (Deployment / Rollout name), for the service fields.
    #[serde(default)]
    pub service: Option<String>,
    /// When the pod started (RFC 3339).
    #[serde(default)]
    pub started_at: Option<String>,
    /// The pod is no longer in the cluster.
    #[serde(default)]
    pub gone: bool,
    /// When a gone pod was last seen (RFC 3339); now when not known.
    #[serde(default)]
    pub last_seen: Option<String>,
}

fn secs(at: Option<&str>) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(at?).ok().map(|d| d.timestamp())
}

fn myt(at: i64, fmt: &str) -> String {
    let east = chrono::FixedOffset::east_opt(8 * HOUR as i32).expect("UTC+8");
    chrono::DateTime::from_timestamp(at, 0).map(|d| d.with_timezone(&east).format(fmt).to_string()).unwrap_or_default()
}

fn kube_name(value: &str) -> bool {
    !value.is_empty() && value.len() <= 253 && value.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
}

/// The answer: `state` `ok` (with project, logstore, field, query, from, to, hits, link) or `no_logstore`; zh / en say it.
pub async fn resolve(c: &dyn Children, (site, env, listed): (String, String, Vec<SiteSlsLogstore>), a: &Args, now: i64) -> Result<Value, BridgeError> {
    if !kube_name(&a.pod) || a.service.as_deref().is_some_and(|s| !kube_name(s)) {
        return Err(BridgeError::invalid("pod and service are Kubernetes names"));
    }
    let place = format!("{site} · {env}");
    let Some(store) = listed.first() else {
        return Ok(json!({ "state": "no_logstore", "site": site, "env": env,
            "zh": format!("日志（SLS）：{place} 还没有设日志库（设置 › 站点与环境 › {site} › {env} ›「SLS 日志」）"),
            "en": format!("Logs (SLS): {place} has no logstore yet (Settings › Sites & environments › {site} › {env} › SLS logs)") }));
    };
    let born = secs(a.started_at.as_deref());
    let (from, to) = if a.gone {
        let last = secs(a.last_seen.as_deref()).unwrap_or(now);
        (born.unwrap_or(last - HOUR), last + AFTER_GONE)
    } else {
        (born.map_or(now - HOUR, |b| b.max(now - HOUR)), now)
    };
    // A start after the end (a clock ahead): the hour before the end.
    let from = if from >= to { to - HOUR } else { from };
    let index = c.call("sls_index", json!({ "project": store.project, "logstore": store.logstore, "examples": false })).await?;
    let has = |f: &&&str| index["fields"].as_array().into_iter().flatten().any(|x| x["name"].as_str() == Some(**f));
    // Pod fields first, then the service's, then the pod's name as words: the first that has logs in the window.
    let mut tries: Vec<(Option<&str>, String)> = POD_FIELDS.iter().filter(has).map(|f| (Some(*f), format!("{f}: \"{}\"", a.pod))).collect();
    if let Some(service) = &a.service {
        tries.extend(SERVICE_FIELDS.iter().filter(has).map(|f| (Some(*f), format!("{f}: \"{service}\""))));
    }
    tries.push((None, format!("\"{}\"", a.pod)));
    // hits None: not known (the count failed, ran out of time or SLS had not finished): that field is kept, never
    // passed over for a wider one as if it had no logs.
    let mut picked: Option<(Option<&str>, String, Option<u64>)> = None;
    let deadline = tokio::time::Instant::now() + COUNTING;
    for (field, query) in tries {
        let counted = tokio::time::timeout_at(deadline, c.call("sls_histogram", json!({ "project": store.project, "logstore": store.logstore, "from": from, "to": to, "query": query, "hint": false }))).await;
        let hits = match counted {
            Ok(Ok(v)) if v["complete"].as_bool() != Some(false) => v["total"].as_u64(),
            _ => None,
        };
        if hits != Some(0) {
            picked = Some((field, query, hits));
            break;
        }
        // None has logs: the first one tried stays (the page then shows its empty result).
        picked.get_or_insert((field, query, Some(0)));
    }
    let (field, query, hits) = picked.expect("the words are always tried");
    let window = format!("{}–{} MYT", myt(from, "%m-%d %H:%M"), myt(to, if myt(from, "%F") == myt(to, "%F") { "%H:%M" } else { "%m-%d %H:%M" }));
    let params: Vec<(String, String)> = [("project", store.project.clone()), ("logstore", store.logstore.clone()), ("query", query.clone()), ("from", from.to_string()), ("to", to.to_string()), ("site", site.clone()), ("env", env.clone())]
        .into_iter()
        .map(|(k, v)| (k.to_owned(), v))
        .collect();
    let link = crate::ai_bridge::open_link::build("sls", &params).map_err(BridgeError::invalid)?;
    Ok(json!({
        "state": "ok", "site": site, "env": env, "project": store.project, "logstore": store.logstore,
        "field": field, "query": query, "hits": hits, "from": from, "to": to, "window": window, "gone": a.gone, "link": link,
        "zh": format!("日志（SLS）：{place} · {} · {query} · {window}", store.logstore),
        "en": format!("Logs (SLS): {place} · {} · {query} · {window}", store.logstore),
    }))
}
