//! 「看日志（SLS）」 for one Argo CD pod: the place's first logstore, a pod field that really has values, the window.
use std::sync::Mutex;

use async_trait::async_trait;
use serde_json::{json, Value};

use super::investigate::Children;
use super::pod_logs::{resolve, Args};
use crate::ai_bridge::BridgeError;
use crate::sites::SiteSlsLogstore;

/// An SLS that indexes `fields` and has logs only for the queries in `hits`.
struct Sls {
    fields: Vec<&'static str>,
    hits: Vec<(&'static str, u64)>,
    asked: Mutex<Vec<(&'static str, Value)>>,
}

#[async_trait]
impl Children for Sls {
    async fn call(&self, tool: &'static str, args: Value) -> Result<Value, BridgeError> {
        self.asked.lock().unwrap().push((tool, args.clone()));
        match tool {
            "sls_index" => Ok(json!({ "fullText": true, "fields": self.fields.iter().map(|f| json!({ "name": f })).collect::<Vec<_>>() })),
            // u64::MAX: SLS has not finished counting (incomplete); u64::MAX - 1: the count fails.
            "sls_histogram" => match self.hits.iter().find(|(q, _)| Some(*q) == args["query"].as_str()).map_or(0, |(_, n)| *n) {
                u64::MAX => Ok(json!({ "total": 0, "complete": false })),
                n if n == u64::MAX - 1 => Err(BridgeError::timeout(30)),
                n => Ok(json!({ "total": n, "complete": true })),
            },
            _ => Err(BridgeError::internal("not asked for")),
        }
    }
}

const NOW: i64 = 1_795_606_200; // 2026-11-25 19:30 MYT
const POD: &str = "payment-gateway-86659d564-jsrx5";

fn stores() -> Vec<SiteSlsLogstore> {
    vec![
        SiteSlsLogstore { project: "demo-staging-logs".into(), logstore: "gateway-app-log".into(), region: None },
        SiteSlsLogstore { project: "demo-staging-logs".into(), logstore: "ingress-nginx".into(), region: None },
    ]
}

fn args(started: Option<&str>, gone: bool) -> Args {
    Args { site: "CP".into(), env: "UAT".into(), pod: POD.into(), service: Some("payment-gateway".into()), started_at: started.map(str::to_owned), gone, last_seen: None }
}

/// CP UAT 2026-11-29: plain `_container_name_` is empty there while `__tag__:_container_name_` / `__tag__:_pod_name_`
/// have values. The field picked is the first pod field that really has logs for this pod, and the query says it.
#[tokio::test]
async fn the_pod_field_picked_is_one_that_has_values() {
    let sls = Sls { fields: vec!["_pod_name_", "__tag__:_pod_name_", "_container_name_", "__tag__:_container_name_"], hits: vec![("__tag__:_pod_name_: \"payment-gateway-86659d564-jsrx5\"", 1284)], asked: Mutex::default() };
    let out = resolve(&sls, ("CP".into(), "UAT".into(), stores()), &args(Some("2026-11-25T10:59:00Z"), false), NOW).await.unwrap();
    assert_eq!((out["state"].clone(), out["logstore"].clone(), out["project"].clone()), (json!("ok"), json!("gateway-app-log"), json!("demo-staging-logs")), "the first logstore");
    assert_eq!((out["field"].clone(), out["query"].clone(), out["hits"].clone()), (json!("__tag__:_pod_name_"), json!(format!("__tag__:_pod_name_: \"{POD}\"")), json!(1284)));
    // From the pod's start (18:59 MYT, under an hour ago) to now.
    assert_eq!((out["from"].clone(), out["to"].clone()), (json!(NOW - 31 * 60), json!(NOW)));
    assert_eq!(out["link"], json!(format!("penguin://open/sls?project=demo-staging-logs&logstore=gateway-app-log&query=__tag__%3A_pod_name_%3A+%22{POD}%22&from={}&to={NOW}&site=CP&env=UAT", NOW - 31 * 60)));
    assert_eq!(out["zh"], json!(format!("日志（SLS）：CP · UAT · gateway-app-log · __tag__:_pod_name_: \"{POD}\" · 11-25 18:59–19:30 MYT")));
    assert_eq!(out["window"], json!("11-25 18:59–19:30 MYT"));
    // Only reads: the index and counts.
    assert!(sls.asked.lock().unwrap().iter().all(|(t, _)| matches!(*t, "sls_index" | "sls_histogram")));
}

/// No pod field has logs: the service's container field with the service name; then the pod name as words.
#[tokio::test]
async fn without_a_pod_field_with_values_the_service_then_the_text_is_searched() {
    let sls = Sls { fields: vec!["_pod_name_", "__tag__:_container_name_"], hits: vec![("__tag__:_container_name_: \"payment-gateway\"", 9)], asked: Mutex::default() };
    let out = resolve(&sls, ("CP".into(), "UAT".into(), stores()), &args(None, false), NOW).await.unwrap();
    assert_eq!((out["field"].clone(), out["query"].clone()), (json!("__tag__:_container_name_"), json!("__tag__:_container_name_: \"payment-gateway\"")));
    // No start known: the last hour.
    assert_eq!((out["from"].clone(), out["to"].clone()), (json!(NOW - 3600), json!(NOW)));
    let none = Sls { fields: vec![], hits: vec![], asked: Mutex::default() };
    let out = resolve(&none, ("CP".into(), "UAT".into(), stores()), &args(None, false), NOW).await.unwrap();
    assert_eq!((out["field"].clone(), out["query"].clone(), out["hits"].clone()), (json!(null), json!(format!("\"{POD}\"")), json!(0)));
}

/// A pod already gone: its life (start to last seen) plus 5 minutes. A place with no logstore: said where to set one,
/// no link, nothing read.
#[tokio::test]
async fn a_gone_pod_gets_its_life_and_a_place_without_a_logstore_says_where_to_set_one() {
    let sls = Sls { fields: vec!["__tag__:_pod_name_"], hits: vec![], asked: Mutex::default() };
    let mut a = args(Some("2026-11-25T08:00:00Z"), true);
    a.last_seen = Some("2026-11-25T09:00:00Z".into());
    let out = resolve(&sls, ("CP".into(), "UAT".into(), stores()), &a, NOW).await.unwrap();
    let at = |t: &str| chrono::DateTime::parse_from_rfc3339(t).unwrap().timestamp();
    assert_eq!((out["from"].clone(), out["to"].clone(), out["gone"].clone()), (json!(at("2026-11-25T08:00:00Z")), json!(at("2026-11-25T09:05:00Z")), json!(true)));
    let empty = Sls { fields: vec![], hits: vec![], asked: Mutex::default() };
    let out = resolve(&empty, ("CP".into(), "UAT".into(), vec![]), &args(None, false), NOW).await.unwrap();
    assert_eq!(out["state"], json!("no_logstore"));
    assert_eq!(out["zh"], json!("日志（SLS）：CP · UAT 还没有设日志库（设置 › 站点与环境 › CP › UAT ›「SLS 日志」）"));
    assert!(out.get("link").is_none() && empty.asked.lock().unwrap().is_empty());
    let mut bad = args(None, false);
    bad.pod = "Bad Pod;".into();
    assert_eq!(resolve(&empty, ("CP".into(), "UAT".into(), stores()), &bad, NOW).await.unwrap_err().code, "INVALID_ARGS");
}

/// Review 2026-11-29: an unfinished or failed count is not "no logs" (that skipped the real pod field and fell back to
/// the whole service); a start time in the future never makes a window that ends before it begins.
#[tokio::test]
async fn an_unfinished_count_keeps_the_pod_field_and_a_future_start_keeps_a_valid_window() {
    for unknown in [u64::MAX, u64::MAX - 1] {
        let sls = Sls { fields: vec!["__tag__:_pod_name_", "__tag__:_container_name_"], hits: vec![("__tag__:_pod_name_: \"payment-gateway-86659d564-jsrx5\"", unknown), ("__tag__:_container_name_: \"payment-gateway\"", 50)], asked: Mutex::default() };
        let out = resolve(&sls, ("CP".into(), "UAT".into(), stores()), &args(None, false), NOW).await.unwrap();
        assert_eq!((out["field"].clone(), out["hits"].clone()), (json!("__tag__:_pod_name_"), json!(null)), "{unknown}: {out}");
    }
    let sls = Sls { fields: vec![], hits: vec![], asked: Mutex::default() };
    let out = resolve(&sls, ("CP".into(), "UAT".into(), stores()), &args(Some("2026-11-26T00:00:00Z"), false), NOW).await.unwrap();
    assert!(out["from"].as_i64().unwrap() < out["to"].as_i64().unwrap(), "{out}");
}
