//! #13 (owner's CP UAT r7, 2026-11-29): a pod's last termination as Grafana's kube-state-metrics keeps it, per
//! container: reason (`kube_pod_container_status_last_terminated_reason`), exit code (`..._exitcode`) and when it
//! ended (`..._timestamp`). What the metrics do not have is 未知, never guessed (an Error is not an OOM). For the Pod
//! detail beside Argo CD's own `lastState.terminated`. Read only: one instant query of three targets.
use std::collections::BTreeMap;

use serde_json::{json, Map, Value};

use super::{query_with, DataSource, Target};
use crate::ai_bridge::BridgeError;

const UNKNOWN: &str = "未知";

/// A namespace or pod name as Kubernetes allows it, so it is safe inside a PromQL string.
fn check_name(what: &str, v: &str) -> Result<(), BridgeError> {
    if v.is_empty() || v.len() > 253 || !v.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.') {
        return Err(BridgeError::invalid(format!("{what} is a Kubernetes name (a-z, 0-9, -, .)")));
    }
    Ok(())
}

/// The three instant queries, on the data source `uid` (a Prometheus one).
pub fn queries(source: &DataSource, namespace: &str, pod: &str) -> Result<Vec<Map<String, Value>>, BridgeError> {
    check_name("namespace", namespace)?;
    check_name("pod", pod)?;
    let sel = format!("namespace=\"{namespace}\", pod=\"{pod}\"");
    Ok([("reason", format!("kube_pod_container_status_last_terminated_reason{{{sel}}} == 1")), ("exit_code", format!("kube_pod_container_status_last_terminated_exitcode{{{sel}}}")), ("finished_at", format!("kube_pod_container_status_last_terminated_timestamp{{{sel}}}"))]
        .into_iter()
        .map(|(ref_id, expr)| {
            let q = json!({ "refId": ref_id, "expr": expr, "instant": true, "range": false, "datasource": { "uid": source.uid, "type": source.kind }, "intervalMs": 15_000, "maxDataPoints": 1 });
            q.as_object().cloned().unwrap_or_default()
        })
        .collect())
}

fn myt(seconds: f64) -> Option<String> {
    chrono::DateTime::from_timestamp(seconds as i64, 0).filter(|_| seconds.is_finite() && seconds > 0.0).zip(chrono::FixedOffset::east_opt(8 * 3600)).map(|(d, z)| d.with_timezone(&z).format("%Y-%m-%d %H:%M:%S MYT").to_string())
}

/// Per container from Grafana's answer (`results` by refId, frames with labels): reason, exit code, finished at,
/// each 未知 when the metrics do not have it.
pub fn parse(answer: &Value) -> Vec<Value> {
    #[derive(Default)]
    struct End {
        reason: Option<String>,
        exit_code: Option<i64>,
        finished: Option<f64>,
    }
    let mut by: BTreeMap<String, End> = BTreeMap::new();
    for ref_id in ["reason", "exit_code", "finished_at"] {
        for frame in answer.pointer(&format!("/results/{ref_id}/frames")).and_then(Value::as_array).into_iter().flatten() {
            let fields = frame.pointer("/schema/fields").and_then(Value::as_array).cloned().unwrap_or_default();
            let Some(at) = fields.iter().position(|f| f.get("type").and_then(Value::as_str) == Some("number")) else { continue };
            let labels = fields[at].get("labels").cloned().unwrap_or(Value::Null);
            let Some(container) = labels.get("container").and_then(Value::as_str) else { continue };
            let value = frame.pointer(&format!("/data/values/{at}")).and_then(Value::as_array).and_then(|v| v.iter().rev().find_map(Value::as_f64));
            let end = by.entry(container.to_owned()).or_default();
            match ref_id {
                "reason" => end.reason = labels.get("reason").and_then(Value::as_str).map(str::to_owned),
                "exit_code" => end.exit_code = value.map(|v| v as i64),
                _ => end.finished = value,
            }
        }
    }
    by.into_iter()
        .map(|(container, e)| {
            json!({
                "container": container,
                "reason": e.reason.clone().unwrap_or_else(|| UNKNOWN.into()),
                "exit_code": e.exit_code.map_or_else(|| json!(UNKNOWN), |c| json!(c)),
                "finished_at": e.finished.and_then(myt).unwrap_or_else(|| UNKNOWN.into()),
                "zh": format!("{container} 上次终止：原因 {}，退出码 {}，结束于 {}", e.reason.as_deref().unwrap_or(UNKNOWN), e.exit_code.map_or_else(|| UNKNOWN.to_owned(), |c| c.to_string()), e.finished.and_then(myt).unwrap_or_else(|| UNKNOWN.into())),
            })
        })
        .collect()
}

/// A pod's last termination per container, read now from the Prometheus data source `source_uid` through Grafana.
pub async fn last_termination(t: &Target, sources: &[DataSource], source_uid: &str, namespace: &str, pod: &str) -> Result<Value, BridgeError> {
    let source = sources.iter().find(|s| s.uid == source_uid && s.kind == "prometheus").ok_or_else(|| BridgeError::invalid(format!("{source_uid} is not a Prometheus data source of this Grafana")))?;
    let now = chrono::Utc::now().timestamp_millis();
    let answer = query_with(t, &(now - 300_000).to_string(), &now.to_string(), &queries(source, namespace, pod)?, sources, super::insight::MAX_ANSWER).await?;
    let containers = parse(&answer);
    // A query that failed is said as failed, never as "nothing there".
    let errors: Vec<Value> = ["reason", "exit_code", "finished_at"].iter().filter_map(|r| answer.pointer(&format!("/results/{r}/error")).and_then(Value::as_str).map(|e| json!({ "query": r, "error": e.chars().take(300).collect::<String>() }))).collect();
    let none = containers.is_empty() && errors.is_empty();
    Ok(json!({ "namespace": namespace, "pod": pod, "containers": containers, "errors": errors, "none_found": none.then_some("指标里没有这个 Pod 的上次终止记录（从未终止，或 kube-state-metrics 没有这些指标）") }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn frame(labels: Value, value: f64) -> Value {
        json!({ "schema": { "fields": [{ "name": "Time", "type": "time" }, { "name": "Value", "type": "number", "labels": labels }] }, "data": { "values": [[1_764_380_000_000_i64], [value]] } })
    }

    /// CP UAT r7: promotion-public's last reason is Error; its exit code and time are not in the metrics: 未知.
    #[test]
    fn the_last_termination_is_read_per_container_and_missing_fields_are_unknown() {
        let answer = json!({ "results": {
            "reason": { "frames": [frame(json!({ "container": "promotion-public", "reason": "Error" }), 1.0), frame(json!({ "container": "vault-proxy", "reason": "Completed" }), 1.0)] },
            "exit_code": { "frames": [frame(json!({ "container": "vault-proxy" }), 0.0)] },
            "finished_at": { "frames": [frame(json!({ "container": "vault-proxy" }), 1_795_919_220.0)] },
        } });
        let got = parse(&answer);
        assert_eq!(got[0], json!({ "container": "promotion-public", "reason": "Error", "exit_code": "未知", "finished_at": "未知", "zh": "promotion-public 上次终止：原因 Error，退出码 未知，结束于 未知" }));
        assert_eq!((got[1]["exit_code"].clone(), got[1]["finished_at"].clone()), (json!(0), json!("2026-11-29 10:27:00 MYT")));
        assert!(parse(&json!({ "results": {} })).is_empty());
    }

    #[test]
    fn names_are_checked_before_they_go_into_promql() {
        let ds = DataSource { uid: "prom".into(), name: "P".into(), kind: "prometheus".into(), is_default: true };
        assert!(queries(&ds, "cms-fpms", "auth-apiserver-695f5b5984-2b59b").is_ok());
        for bad in ["a\"}or vector(1)", "A", "", "x\ny"] {
            assert_eq!(queries(&ds, bad, "p").unwrap_err().code, "INVALID_ARGS", "{bad:?}");
        }
        let q = queries(&ds, "cms-fpms", "auth-apiserver-1").unwrap();
        assert_eq!(q[1]["expr"], json!("kube_pod_container_status_last_terminated_exitcode{namespace=\"cms-fpms\", pod=\"auth-apiserver-1\"}"));
        assert_eq!(q[0]["instant"], json!(true));
    }
}
