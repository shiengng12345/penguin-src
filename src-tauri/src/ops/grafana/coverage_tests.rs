//! Does a Grafana data source cover a site × environment (P3 / P4)? Asked of Grafana with the labels the owner filled
//! (all at once), never guessed: covered, not covered, down, SLS by logstore, unknown. And which place a dashboard's
//! variables show.
use std::collections::BTreeMap;

use serde_json::json;
use zeroize::Zeroizing;

use super::coverage::*;
use super::Target;
use crate::ops::http::mock::{serve, Mock, Req, Resp};
use crate::sites::grafana_labels::GrafanaLabel;
use crate::sites::SiteSlsLogstore;

fn grafana(req: &Req) -> Resp {
    let path = req.path.split('?').next().unwrap_or("");
    let query = urlencoding_decode(req.path.split_once('?').map(|(_, q)| q).unwrap_or(""));
    match path {
        "/api/datasources" => Resp::json(200, json!([
            { "uid": "prom-sg", "name": "prom-sg", "type": "prometheus", "isDefault": true },
            { "uid": "prom-us", "name": "prom-us", "type": "prometheus", "isDefault": false },
            { "uid": "sls-orders", "name": "sls-orders", "type": "aliyun-log-service-datasource", "isDefault": false },
            { "uid": "logs", "name": "logs", "type": "prometheus", "isDefault": false },
            { "uid": "orders-db", "name": "orders-db", "type": "mysql", "isDefault": false },
            { "uid": "loki-sg", "name": "loki-sg", "type": "loki", "isDefault": false },
        ])),
        // Loki's own label-values call (through Grafana), narrowed by a LogQL selector in `query`, times in nanoseconds.
        "/api/datasources/uid/loki-sg/resources/label/Env/values" if query.contains(r#"query={Env="PROD",Project="ORDERS"}"#) && query.contains("start=1763") && query.contains("000000000&") => Resp::json(200, json!({ "status": "success", "data": ["PROD"] })),
        "/api/datasources/uid/loki-sg/resources/label/Env/values" => Resp::json(200, json!({ "status": "success", "data": [] })),
        "/api/datasources/uid/prom-sg/resources/api/v1/label/Env/values" if query.contains("SLOW") => Resp::text(504, "Gateway Timeout: context deadline exceeded (timeout)"),
        "/api/datasources/uid/prom-sg/resources/api/v1/label/Env/values" if query.contains(r#"match[]={Env="PROD",Project="ORDERS"}"#) => Resp::json(200, json!({ "status": "success", "data": ["PROD"] })),
        "/api/datasources/uid/prom-sg/resources/api/v1/label/Env/values" | "/api/datasources/uid/prom-us/resources/api/v1/label/Env/values" => Resp::json(200, json!({ "status": "success", "data": [] })),
        "/api/dashboards/uid/cov" => Resp::json(200, json!({ "dashboard": { "uid": "cov", "title": "Orders", "templating": { "list": [
            { "name": "Env", "type": "custom", "query": "PROD,QAT", "current": { "value": "PROD", "text": "PROD" }, "options": [{ "value": "PROD", "text": "PROD" }, { "value": "QAT", "text": "QAT" }] }
        ] }, "panels": [
            { "id": 1, "type": "timeseries", "title": "Errors US", "datasource": { "uid": "prom-us", "type": "prometheus" }, "targets": [{ "refId": "A", "expr": "errors{Env=\"$Env\"}" }] },
            { "id": 2, "type": "timeseries", "title": "Errors SG", "datasource": { "uid": "prom-sg", "type": "prometheus" }, "targets": [{ "refId": "A", "expr": "errors{Env=\"$Env\"}" }] },
            { "id": 3, "type": "timeseries", "title": "Fixed on UAT", "datasource": { "uid": "prom-sg", "type": "prometheus" }, "targets": [{ "refId": "A", "expr": "errors{Env=\"UAT\"}" }] },
        ] }, "meta": {} })),
        // Its one empty panel's data source is not one Grafana lists: nothing can be said of it.
        "/api/dashboards/uid/lost" => Resp::json(200, json!({ "dashboard": { "uid": "lost", "title": "Lost", "templating": { "list": [] }, "panels": [
            { "id": 1, "type": "timeseries", "title": "Gone", "datasource": { "uid": "gone-ds", "type": "prometheus" }, "targets": [{ "refId": "A", "expr": "up" }] },
        ] }, "meta": {} })),
        "/api/ds/query" => Resp::json(200, json!({ "results": { "A": { "status": 200, "frames": [] } } })),
        "/api/datasources/uid/logs/resources/api/v1/label/Env/values" => Resp::text(502, "Post \"http://prom-logs:9090/api/v1/labels\": dial tcp 10.0.0.9:9090: connect: connection refused"),
        _ => Resp::text(404, "not found"),
    }
}

fn urlencoding_decode(q: &str) -> String {
    url::form_urlencoded::parse(q.as_bytes()).map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&")
}

fn target(mock: &Mock) -> Target {
    Target::new(&mock.url, Zeroizing::new("glsa_test".into()), None).unwrap()
}

fn l(name: &str, value: &str) -> GrafanaLabel {
    GrafanaLabel { name: name.into(), value: value.into() }
}

fn prod(labels: Vec<GrafanaLabel>) -> Place {
    Place { site: "CP".into(), env: "PROD".into(), labels, logstores: vec![SiteSlsLogstore { project: "demo-prod-logs".into(), logstore: "orders-prod".into(), region: None }] }
}

const SPAN: (i64, i64) = (1_764_052_200_000, 1_764_063_000_000);

#[tokio::test]
async fn each_data_source_is_checked_against_the_places_labels() {
    let mock = serve(grafana).await;
    let out = check(&target(&mock), &prod(vec![l("Env", "PROD"), l("Project", "ORDERS")]), SPAN, None, &[]).await.unwrap();
    let state = |uid: &str| out["datasources"].as_array().unwrap().iter().find(|d| d["uid"] == uid).map(|d| d["state"].as_str().unwrap().to_owned());
    assert_eq!(state("prom-sg").as_deref(), Some("covered"), "{out}");
    assert_eq!(state("prom-us").as_deref(), Some("not_covered"));
    assert_eq!(state("sls-orders").as_deref(), Some("by_logstore"));
    assert_eq!(state("logs").as_deref(), Some("down"));
    assert_eq!(state("orders-db").as_deref(), Some("unknown"));
    assert_eq!(state("loki-sg").as_deref(), Some("covered"), "Loki is asked by its label values too");
    let qat = check(&target(&mock), &prod(vec![l("Env", "QAT")]), SPAN, Some(&["loki-sg".to_owned()]), &[]).await.unwrap();
    assert_eq!(qat["datasources"][0]["state"], "not_covered", "{qat}");
    assert_eq!(out["place"]["site"], "CP");
    let down = out["datasources"].as_array().unwrap().iter().find(|d| d["uid"] == "logs").unwrap();
    assert!(down["reason"].as_str().unwrap().contains("connection refused"), "{down}");
    assert!(out["checkedAt"].as_i64().is_some());
    // A label lookup that timed out says unknown, not "cannot connect".
    let slow = check(&target(&mock), &prod(vec![l("Env", "SLOW")]), SPAN, Some(&["prom-sg".to_owned()]), &[]).await.unwrap();
    assert_eq!(slow["datasources"][0]["state"], "unknown", "{slow}");
    // Read only, and only the uids asked about when given.
    assert!(mock.requests().iter().all(|r| r.method == "GET"));
    let some = check(&target(&mock), &prod(vec![l("Env", "PROD"), l("Project", "ORDERS")]), SPAN, Some(&["prom-us".to_owned()]), &[]).await.unwrap();
    assert_eq!(some["datasources"].as_array().unwrap().len(), 1);
    // The page's SLS panels, each by the logstore its query reads (only for an SLS source).
    let asked = [json!({ "uid": "sls-orders", "logstore": "orders-prod" }), json!({ "uid": "sls-orders", "logstore": "orders-qat" }), json!({ "uid": "prom-sg", "logstore": "x" })];
    let sls = check(&target(&mock), &prod(vec![]), SPAN, None, &asked).await.unwrap();
    let states: Vec<&str> = sls["slsQueries"].as_array().unwrap().iter().map(|q| q["state"].as_str().unwrap()).collect();
    assert_eq!(states, ["covered", "not_covered"], "{}", sls["slsQueries"]);
}

#[tokio::test]
async fn a_place_with_no_labels_is_never_guessed() {
    let mock = serve(grafana).await;
    let out = check(&target(&mock), &prod(vec![]), SPAN, None, &[]).await.unwrap();
    for d in out["datasources"].as_array().unwrap() {
        assert!(matches!(d["state"].as_str(), Some("unknown" | "by_logstore")), "{d}");
    }
    assert!(!mock.requests().iter().any(|r| r.path.contains("/label/")), "nothing asked without labels");
    assert!(out["datasources"][0]["zh"].as_str().unwrap().contains("不猜"));
}

#[test]
fn a_selector_quotes_its_values() {
    assert_eq!(selector(&[l("Env", "PROD"), l("app", r#"a"b\c"#)]), r#"{Env="PROD",app="a\"b\\c"}"#);
}

#[test]
fn the_dashboards_variables_say_which_place_it_shows() {
    let places = vec![prod(vec![l("Env", "PROD")]), Place { site: "CP".into(), env: "QAT".into(), labels: vec![l("Env", "QAT")], logstores: vec![] }, Place { site: "NP".into(), env: "UAT".into(), labels: vec![], logstores: vec![] }];
    let vars = |pairs: &[(&str, &str)]| pairs.iter().map(|(k, v)| ((*k).to_owned(), vec![(*v).to_owned()])).collect::<BTreeMap<_, _>>();
    assert_eq!(place_of(&vars(&[("Env", "PROD"), ("pod", "x")]), &places).map(|p| p.env.as_str()), Some("PROD"));
    assert_eq!(place_of(&vars(&[("env", "qat")]), &places), None, "values are exact");
    // A dashboard variable named like the label in another case (env for Env) is the same name.
    assert_eq!(place_of(&vars(&[("env", "PROD")]), &places).map(|p| p.env.as_str()), Some("PROD"));
    assert_eq!(place_of(&vars(&[("pod", "x")]), &places), None);
    // Two places as specific as each other: none chosen.
    let twins = vec![prod(vec![l("Env", "PROD")]), Place { site: "AP".into(), env: "PROD".into(), labels: vec![l("Env", "PROD")], logstores: vec![] }];
    assert_eq!(place_of(&vars(&[("Env", "PROD")]), &twins), None);
}

#[test]
fn an_sls_query_is_covered_by_the_places_logstores() {
    let p = prod(vec![]);
    assert_eq!(sls_state(&json!({ "logstore": "orders-prod", "query": "*" }), &p), "covered");
    assert_eq!(sls_state(&json!({ "logStore": "orders-qat" }), &p), "not_covered");
    assert_eq!(sls_state(&json!({ "query": "*" }), &p), "unknown");
    // The project counts when the query names one: the same logstore name in another project is not this place's.
    assert_eq!(sls_state(&json!({ "project": "demo-prod-logs", "logstore": "orders-prod" }), &p), "covered");
    assert_eq!(sls_state(&json!({ "project": "other-logs", "logstore": "orders-prod" }), &p), "not_covered");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_ai_reads_which_kind_of_no_data_each_panel_has() {
    use super::insight::{dashboard_read, ReadArgs};
    let mock = serve(grafana).await;
    let places = vec![prod(vec![l("Env", "PROD"), l("Project", "ORDERS")])];
    // The place named, or found from the dashboard's own variables when its labels are all variables there.
    let envs = ["QAT".to_owned(), "UAT".to_owned(), "PROD".to_owned()];
    let read = dashboard_read(&target(&mock), &ReadArgs { uid: "cov", places: &places, site: Some("CP"), env: Some("PROD"), other_envs: &envs, ..Default::default() }).await.unwrap();
    let p = read["panels"].as_array().unwrap();
    assert_eq!((p[0]["state"].as_str(), p[0]["coverage"].as_str()), (Some("nodata"), Some("not_covered")), "{}", p[0]);
    assert_eq!(p[1]["coverage"], "covered", "{}", p[1]);
    assert!(p[0]["sentence"].as_str().unwrap().contains("does not cover CP · PROD"), "{}", p[0]["sentence"]);
    assert!(p[1]["sentence"].as_str().unwrap().contains("truly no data"), "{}", p[1]["sentence"]);
    // A panel fixed on another environment keeps saying so: its empty is not "truly nothing" here.
    assert_eq!(p[2]["diagnosis"], "other_environment", "{}", p[2]);
    assert!(p[2]["sentence"].as_str().unwrap().contains("UAT"), "{}", p[2]["sentence"]);
    assert!(p[2].get("coverage").is_none(), "{}", p[2]);
    assert_eq!(read["coverage"]["state"], "not_covered", "{}", read["coverage"]);
    // Coverage is asked over the last 7 days at least, not the 3-hour window: a quiet place is still covered.
    let label_calls: Vec<String> = mock.requests().iter().filter(|r| r.path.contains("/label/")).map(|r| urlencoding_decode(r.path.split_once('?').unwrap().1)).collect();
    let start: i64 = label_calls[0].split('&').find_map(|kv| kv.strip_prefix("start=")).unwrap().parse().unwrap();
    let end: i64 = label_calls[0].split('&').find_map(|kv| kv.strip_prefix("end=")).unwrap().parse().unwrap();
    assert!(end - start >= 7 * 86_400, "{}", label_calls[0]);
    // Empty panels whose data source is not known: unknown, never "there is data".
    let lost = dashboard_read(&target(&mock), &ReadArgs { uid: "lost", places: &places, site: Some("CP"), env: Some("PROD"), ..Default::default() }).await.unwrap();
    assert_eq!(lost["coverage"]["state"], "unknown", "{}", lost["coverage"]);
    assert!(read["coverage"]["zh"].as_str().unwrap().contains("查不到不代表没发生"), "{}", read["coverage"]);
    // No place known: nothing added, nothing asked of the labels.
    let before = mock.requests().iter().filter(|r| r.path.contains("/label/")).count();
    let plain = dashboard_read(&target(&mock), &ReadArgs { uid: "cov", ..Default::default() }).await.unwrap();
    assert!(plain["coverage"].is_null() && plain["panels"][0].get("coverage").is_none(), "{plain}");
    assert_eq!(mock.requests().iter().filter(|r| r.path.contains("/label/")).count(), before);
}
