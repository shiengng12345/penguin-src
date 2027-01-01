//! Does a Grafana data source cover a site × environment (P3, P4)? "No data" alone cannot say whether nothing happened
//! or the data source never receives that place's data, so Penguin asks Grafana with the labels the owner filled in
//! Settings › 站点与环境 (`sites::grafana_labels`, all must hold): a Prometheus source answers whether it has any series
//! with those labels in the window, a Loki source any stream. An SLS source is matched by the place's logstores (the 「SLS 日志」 card) instead.
//! Where the owner filled nothing, or Penguin cannot tell for a kind of data source, the answer is `unknown`: never a
//! guess. Read only. One answer for the Grafana page, the settings card's 「检查一下」 and the AI.
use std::collections::BTreeMap;

use serde_json::{json, Value};

use super::{error_kind, known_sources, label_values, loki_label_values, DataSource, Target};
use crate::ai_bridge::redact::scrub_text;
use crate::ai_bridge::BridgeError;
use crate::sites::grafana_labels::GrafanaLabel;
use crate::sites::SiteSlsLogstore;

/// The data sources checked at most in one go.
pub const MAX_SOURCES: usize = 30;
/// How far back a data source is asked whether it receives a place's data.
const LOOKBACK_MS: i64 = 7 * 86_400_000;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    pub site: String,
    pub env: String,
    pub labels: Vec<GrafanaLabel>,
    pub logstores: Vec<SiteSlsLogstore>,
}

impl Place {
    fn word(&self) -> String {
        // No place, only labels given: name the labels.
        if self.site.is_empty() {
            return pairs(&self.labels);
        }
        format!("{} · {}", self.site, self.env)
    }
}

/// Every configured site × environment, with its labels and logstores.
pub fn places(conn: &rusqlite::Connection) -> Vec<Place> {
    crate::sites::list_sites(conn)
        .into_iter()
        .flat_map(|s| {
            let site = s.key.clone();
            s.environments.into_iter().map(move |e| Place { site: site.clone(), env: e.env, labels: e.grafana_labels, logstores: e.sls_logstores })
        })
        .collect()
}

/// `{a="v",b="w"}`, values quoted as PromQL strings.
pub fn selector(labels: &[GrafanaLabel]) -> String {
    let one = |l: &GrafanaLabel| format!("{}=\"{}\"", l.name, l.value.replace('\\', "\\\\").replace('"', "\\\""));
    format!("{{{}}}", labels.iter().map(one).collect::<Vec<_>>().join(","))
}

fn pairs(labels: &[GrafanaLabel]) -> String {
    labels.iter().map(|l| format!("{}={}", l.name, l.value)).collect::<Vec<_>>().join("、")
}

pub fn is_sls(kind: &str) -> bool {
    let k = kind.to_ascii_lowercase();
    k.contains("aliyun") || k.contains("log-service") || k.contains("sls")
}

/// The place a dashboard shows: the one whose labels all equal a variable's single value there (names in any case,
/// values exactly). The most specific wins; two as specific as each other: none.
pub fn place_of<'a>(vars: &BTreeMap<String, Vec<String>>, places: &'a [Place]) -> Option<&'a Place> {
    // A variable is often named like its label in another case (`env` for `Env`); the value is exact.
    let value_of = |name: &str| vars.get(name).or_else(|| vars.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v));
    let holds = |p: &Place| !p.labels.is_empty() && p.labels.iter().all(|l| value_of(&l.name).is_some_and(|v| v.len() == 1 && v[0] == l.value));
    let best = places.iter().filter(|p| holds(p)).map(|p| p.labels.len()).max()?;
    let mut top = places.iter().filter(|p| holds(p) && p.labels.len() == best);
    let one = top.next()?;
    top.next().is_none().then_some(one)
}

fn text_field<'a>(query: &'a Value, keys: &[&str]) -> Option<&'a str> {
    keys.iter().find_map(|k| query.get(*k).and_then(Value::as_str)).filter(|s| !s.is_empty())
}

/// An SLS panel query against the place's logstores (and their projects, when the query names one): `covered`,
/// `not_covered`, or `unknown` (it names no logstore).
pub fn sls_state(query: &Value, place: &Place) -> &'static str {
    let Some(store) = text_field(query, &["logstore", "logStore", "LogStore"]) else { return "unknown" };
    let project = text_field(query, &["project", "Project"]);
    if place.logstores.iter().any(|l| l.logstore == store && project.is_none_or(|p| p == l.project)) {
        "covered"
    } else {
        "not_covered"
    }
}

/// An SLS source's answer for one query, said of its logstore.
fn sls_answer(ds: &DataSource, place: &Place, query: &Value) -> Value {
    let state = sls_state(query, place);
    let at = place.word();
    let store = text_field(query, &["logstore", "logStore", "LogStore"]).unwrap_or_default();
    let (zh, en) = match state {
        "covered" => (format!("数据源 {} 查的 logstore {store} 是 {at} 的（「SLS 日志」卡片里有）。", ds.name), format!("Data source {} reads logstore {store}, one of {at}'s (in the SLS 日志 card).", ds.name)),
        "not_covered" => (
            format!("数据源 {} 查的 logstore {store} 不在 {at} 的「SLS 日志」里：它不是 {at} 的日志。查不到不代表没发生。", ds.name),
            format!("Data source {} reads logstore {store}, not one of {at}'s SLS 日志: nothing found does not mean nothing happened.", ds.name),
        ),
        _ => (format!("这个 SLS 查询没写 logstore：不知道数据源 {} 管不管 {at}。", ds.name), format!("This SLS query names no logstore: whether {} covers {at} is not known.", ds.name)),
    };
    json!({ "uid": ds.uid, "name": ds.name, "type": ds.kind, "state": state, "reason": null, "logstore": store, "zh": zh, "en": en })
}

fn answer(ds: &DataSource, place: &Place, state: &str, reason: Option<String>) -> Value {
    let (name, at) = (&ds.name, place.word());
    let sel = pairs(&place.labels);
    let (zh, en) = match state {
        "covered" => (format!("数据源 {name} 收 {at} 的数据（有 {sel}）。"), format!("Data source {name} receives {at}'s data (it has {sel}).")),
        "not_covered" => (
            format!("数据源 {name} 里没有 {sel} 的数据：它不收 {at} 的数据。查不到不代表没发生。"),
            format!("Data source {name} has no data with {sel}: it does not receive {at}'s data. Nothing found does not mean nothing happened."),
        ),
        "down" => (
            format!("数据源 {name} 现在连不上（Grafana 说：{}）。读不到，不代表没出事。", reason.as_deref().unwrap_or("")),
            format!("Data source {name} cannot be reached now (Grafana says: {}). Unreadable does not mean all is well.", reason.as_deref().unwrap_or("")),
        ),
        "by_logstore" => (
            format!("SLS 类数据源：用「SLS 日志」卡片里 {at} 的 logstore 来认（{} 个）。", place.logstores.len()),
            format!("An SLS data source: matched by {at}'s logstores in the SLS 日志 card ({}).", place.logstores.len()),
        ),
        _ if place.labels.is_empty() => (
            format!("{at} 还没填 Grafana 标签：不知道数据源 {name} 管不管 {at}（Penguin 不猜）。"),
            format!("{at} has no Grafana labels yet: whether {name} covers {at} is not known (Penguin does not guess)."),
        ),
        _ => (
            format!("不知道数据源 {name}（{}）管不管 {at}{}。", ds.kind, reason.as_deref().map(|r| format!("：{r}")).unwrap_or_default()),
            format!("Whether {name} ({}) covers {at} is not known{}.", ds.kind, reason.as_deref().map(|r| format!(": {r}")).unwrap_or_default()),
        ),
    };
    json!({ "uid": ds.uid, "name": ds.name, "type": ds.kind, "state": state, "reason": reason, "zh": zh, "en": en })
}

/// One data source against the place, over `span` (epoch ms).
pub async fn of_source(t: &Target, ds: &DataSource, place: &Place, span: (i64, i64)) -> Value {
    if is_sls(&ds.kind) {
        return answer(ds, place, "by_logstore", None);
    }
    // Prometheus and Loki answer which values a label has among the series (streams) a selector matches; no other kind
    // has the same question (Tempo's tags, Elasticsearch's fields are not the places' labels): unknown, never a guess.
    if ds.kind != "prometheus" && ds.kind != "loki" {
        return answer(ds, place, "unknown", None);
    }
    let Some(first) = place.labels.first() else { return answer(ds, place, "unknown", None) };
    // Asked over a week at least: a place that was quiet for the panels' few hours is still covered.
    let start = span.0.min(span.1 - LOOKBACK_MS);
    let values = if ds.kind == "loki" {
        loki_label_values(t, &ds.uid, &first.name, &selector(&place.labels), start / 1000, span.1 / 1000).await
    } else {
        label_values(t, &ds.uid, &first.name, &[selector(&place.labels)], Some(start / 1000), Some(span.1 / 1000)).await
    };
    match values {
        Ok(values) if values.iter().any(|v| v == &first.value) => answer(ds, place, "covered", None),
        Ok(_) => answer(ds, place, "not_covered", None),
        Err(e) => {
            let reason = scrub_text(&e.message_en);
            // Down only when Grafana says the data source itself did not answer; a slow label lookup (a timeout) is unknown.
            let lower = reason.to_ascii_lowercase();
            let down = error_kind(&reason) == "datasource_down" && !lower.contains("timeout") && !lower.contains("timed out") && !lower.contains("504");
            answer(ds, place, if down { "down" } else { "unknown" }, Some(reason))
        }
    }
}

/// The 「检查一下」: every data source (or those in `uids`) against the place; and each SLS query in `sls` (`{uid,
/// project?, logstore}`, as a page's panels read them) by its logstore.
pub async fn check(t: &Target, place: &Place, span: (i64, i64), uids: Option<&[String]>, sls: &[Value]) -> Result<Value, BridgeError> {
    let all = known_sources(t).await?;
    let sls_queries: Vec<Value> = sls
        .iter()
        .filter_map(|q| {
            let uid = q.get("uid").and_then(Value::as_str)?;
            all.iter().find(|d| d.uid == uid && is_sls(&d.kind)).map(|ds| sls_answer(ds, place, q))
        })
        .collect();
    let chosen: Vec<&DataSource> = all.iter().filter(|d| uids.is_none_or(|u| u.contains(&d.uid))).take(MAX_SOURCES).collect();
    let mut out = Vec::with_capacity(chosen.len());
    for ds in chosen {
        out.push(of_source(t, ds, place, span).await);
    }
    Ok(json!({
        "place": { "site": place.site, "env": place.env, "labels": place.labels },
        "window": { "from": span.0, "to": span.1 },
        "checkedAt": super::insight::now_ms(),
        "datasources": out,
        "slsQueries": sls_queries,
    }))
}

/// Worst first: what most limits what an empty panel can say.
fn rank(state: &str) -> u8 {
    match state {
        "down" => 0,
        "not_covered" => 1,
        "unknown" => 2,
        _ => 3,
    }
}

/// `grafana_dashboard_read` for a known place: each panel with no data (or a failed read) says which empty it is
/// (`coverage`, and its sentence), and the answer says it once for the page. Each data source is asked once.
pub async fn for_panels(t: &Target, place: &Place, sources: &[DataSource], asked: &[Vec<serde_json::Map<String, Value>>], read: &mut [Value], span: (i64, i64)) -> Value {
    let mut seen: BTreeMap<String, Value> = BTreeMap::new();
    let at = place.word();
    let mut worst: Option<Value> = None;
    let mut empty = 0;
    let mut with_data = 0;
    for (summary, queries) in read.iter_mut().zip(asked) {
        if summary["state"] == "ok" {
            with_data += 1;
        }
        if !matches!(summary["state"].as_str(), Some("nodata" | "failed")) {
            continue;
        }
        // Fixed on another environment: what it says (its own sentence) stands; this place's coverage does not apply.
        if summary["diagnosis"] == "other_environment" {
            continue;
        }
        empty += 1;
        let mut panel: Option<(String, Value)> = None;
        for q in queries {
            let uid = q.get("datasource").and_then(|d| d.get("uid")).and_then(Value::as_str).unwrap_or_default().to_owned();
            let Some(ds) = sources.iter().find(|s| s.uid == uid) else { continue };
            if !seen.contains_key(&uid) {
                seen.insert(uid.clone(), of_source(t, ds, place, span).await);
            }
            let one = if is_sls(&ds.kind) { sls_answer(ds, place, &Value::Object(q.clone())) } else { seen[&uid].clone() };
            let state = one["state"].as_str().unwrap_or("unknown").to_owned();
            if panel.as_ref().is_none_or(|(s, _)| rank(&state) < rank(s)) {
                panel = Some((state, one));
            }
        }
        let Some((state, one)) = panel else { continue };
        let title = summary["title"].as_str().unwrap_or_default().to_owned();
        let name = one["name"].as_str().unwrap_or_default().to_owned();
        if summary["state"] == "nodata" {
            summary["sentence"] = json!(match state.as_str() {
                "covered" => format!("{title}: {name} covers {at}, and there was truly no data in this window."),
                "not_covered" => format!("{title}: no data, and data source {name} does not cover {at}: no data does not mean all is well."),
                "down" => format!("{title}: data source {name} cannot be reached; no data does not mean all is well."),
                _ => format!("{title}: no data, and whether {name} covers {at} is not known: no data does not mean all is well."),
            });
        }
        summary["coverage"] = json!(state);
        if worst.as_ref().is_none_or(|w| rank(&state) < rank(w["state"].as_str().unwrap_or(""))) {
            worst = Some(one);
        }
    }
    let Some(mut worst) = worst else {
        // No empty panel with a known source: there is data only when some panel read numbers and none is left unsaid.
        let (state, zh, en) = if empty == 0 && with_data > 0 {
            ("data", format!("{at}：有数据。"), format!("{at}: there is data."))
        } else {
            ("unknown", format!("不知道这些没有数据的图的数据源管不管 {at}：没有数据不代表没事。"), format!("Whether the empty panels' data sources cover {at} is not known: no data does not mean all is well."))
        };
        return json!({ "place": { "site": place.site, "env": place.env }, "state": state, "zh": zh, "en": en, "datasources": seen.into_values().collect::<Vec<_>>() });
    };
    if worst["state"] == "covered" {
        let window = format!("{} – {} MYT", crate::ops::pod_origin::myt(span.0).get(5..16).unwrap_or_default(), crate::ops::pod_origin::myt(span.1).get(5..16).unwrap_or_default());
        worst["zh"] = json!(format!("{} 覆盖 {at}，{window} 确实没有数据。", worst["name"].as_str().unwrap_or_default()));
        worst["en"] = json!(format!("{} covers {at}; there was truly no data {window}.", worst["name"].as_str().unwrap_or_default()));
    }
    json!({ "place": { "site": place.site, "env": place.env }, "state": worst["state"], "zh": worst["zh"], "en": worst["en"], "datasources": seen.into_values().collect::<Vec<_>>() })
}

/// `grafana_coverage` (the Grafana page and the settings card call it too).
pub async fn run(places: &dyn crate::ops::Places, a: &crate::ops::tools::GrafanaCoverageArgs) -> Result<Value, BridgeError> {
    let span = super::insight::window(a.from.as_deref(), a.to.as_deref())?;
    let sls = a.sls_queries.clone().unwrap_or_default();
    if sls.len() > MAX_SOURCES * 2 {
        return Err(BridgeError::invalid("sls_queries: at most 60"));
    }
    for q in &sls {
        super::check_uid("sls_queries.uid", q.get("uid").and_then(Value::as_str).unwrap_or_default())?;
    }
    if let Some(uids) = &a.datasource_uids {
        if uids.len() > MAX_SOURCES {
            return Err(BridgeError::invalid("datasource_uids: at most 30"));
        }
        for uid in uids {
            super::check_uid("datasource_uid", uid)?;
        }
    }
    let known = places.db().ok().map(|c| self::places(&c)).unwrap_or_default();
    let mut place = match (&a.site, &a.env) {
        (Some(site), Some(env)) => {
            let (site, env) = crate::ops::check_place(site, env)?;
            Some(known.iter().find(|p| p.site.eq_ignore_ascii_case(&site) && p.env.eq_ignore_ascii_case(&env)).cloned().ok_or_else(|| BridgeError::new("NOT_FOUND", format!("没有 {site} · {env} 这个环境（看 sites_list）"), format!("No environment {site} · {env} (see sites_list)"), false))?)
        }
        (None, None) => {
            let chosen = super::insight::chosen_of(a.vars.as_ref())?;
            place_of(&chosen, &known).cloned()
        }
        _ => return Err(BridgeError::invalid("site and env go together")),
    };
    // Labels given and no place named or matched: those labels are the question (UAT 1.16.0 answered datasources: []).
    if place.is_none() && a.labels.as_ref().is_some_and(|l| !l.is_empty()) {
        place = Some(Place { site: String::new(), env: String::new(), labels: Vec::new(), logstores: Vec::new() });
    }
    if let (Some(p), Some(labels)) = (place.as_mut(), &a.labels) {
        p.labels = crate::sites::grafana_labels::checked_grafana_labels(labels).map_err(BridgeError::invalid)?;
    }
    match place {
        Some(p) => check(&places.grafana()?, &p, span, a.datasource_uids.as_deref(), &sls).await,
        None => Ok(json!({ "place": null, "datasources": [],
            "zh": "没有哪个环境的 Grafana 标签和这些变量都对得上：不知道这个看板说的是哪里（在 设置 › 站点与环境 里给环境填 Grafana 标签）。",
            "en": "No environment's Grafana labels all match these variables: which place this dashboard shows is not known (set Grafana labels per environment in Settings › Sites)." })),
    }
}
