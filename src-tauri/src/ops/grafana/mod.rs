//! Grafana (one instance for every site), read only: a service-account token (bearer), or a user name and password
//! (basic), bound to the Grafana address,
//! and a client of its own that also trusts the company root CA the owner imported (`ca`), for that address only.
//! Only GET goes out, plus the one POST Grafana reads with (`/api/ds/query`), and that only for query languages that
//! cannot write (`QUERY_TYPES`): `allowed` refuses anything else before it is sent.
pub mod ca;
pub mod coverage;
pub mod insight;
pub mod judge;
pub mod read;
pub mod termination;

use std::collections::BTreeMap;
use std::sync::Mutex;
use std::time::{Duration, SystemTime};

use reqwest::Method;
use serde::Serialize;
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use url::Url;
use zeroize::Zeroizing;

use super::http;
use crate::ai_bridge::BridgeError;

const SYSTEM: &str = "Grafana";
pub const MAX_SEARCH: u32 = 5000;
pub const MAX_QUERIES: usize = 50;
const MAX_MATCHES: usize = 20;
/// Data sources whose query languages only read. A SQL data source would run whatever statement it is sent.
// Aliyun Log Service: its queries are log searches and analysis over a logstore, which cannot change data.
pub const QUERY_TYPES: &[&str] = &["prometheus", "loki", "elasticsearch", "tempo", "aliyun-log-service-datasource"];
/// Grafana's server-side expressions (math over the other queries' results).
const EXPRESSION: &str = "__expr__";

pub struct Target {
    pub base: Url,
    /// The token, or the password when `username` is set.
    pub token: Zeroizing<String>,
    /// Set: basic auth with `token` as the password; none: `token` is a bearer token.
    pub username: Option<String>,
    pub client: reqwest::Client,
    /// `client` keeping no connection: the one retry of a read whose connection failed (`http::send_on`).
    fresh: reqwest::Client,
}

impl Target {
    /// `ca`: the company root CA's PEM (Settings), trusted for this client alone.
    pub fn new(address: &str, token: Zeroizing<String>, ca: Option<&str>) -> Result<Target, BridgeError> {
        let base = http::base_url("Grafana 地址 / Grafana address", address)?;
        let (client, fresh) = client_for(&base, ca)?;
        Ok(Target { base, token, username: None, client, fresh })
    }
}

/// One pair of clients per (origin, CA), made like every Ops client (`http::builder`): built again when either changes,
/// or after `http::IDLE` unused (`http::kept`). Redirects are never followed, so the token never goes to another host;
/// hostnames are checked as always.
fn client_for(base: &Url, ca: Option<&str>) -> Result<(reqwest::Client, reqwest::Client), BridgeError> {
    /// (origin + CA key, (pooled client, no-pool twin for the one retry), last used).
    type Kept = (String, (reqwest::Client, reqwest::Client), SystemTime);
    static KEPT: Mutex<Option<Kept>> = Mutex::new(None);
    let key = format!("{}\u{0}{:x}", base.origin().ascii_serialization(), Sha256::digest(ca.unwrap_or_default().as_bytes()));
    let build = |mut builder: reqwest::ClientBuilder| -> Result<reqwest::Client, BridgeError> {
        if let Some(pem) = ca.filter(|p| !p.trim().is_empty()) {
            for der in ca::ders(pem).map_err(|e| BridgeError::invalid(format!("Grafana root CA: {e}")))? {
                let cert = reqwest::Certificate::from_der(&der).map_err(|e| BridgeError::invalid(format!("Grafana root CA: {e}")))?;
                builder = builder.add_root_certificate(cert);
            }
        }
        builder.build().map_err(|e| BridgeError::internal(format!("Grafana client: {e}")))
    };
    http::kept(&KEPT, key, SystemTime::now(), || Ok((build(http::builder())?, build(http::builder().pool_max_idle_per_host(0))?)))
}

/// Grafana is only read: GET anything, and POST to the query endpoint alone.
pub fn allowed(method: &Method, segments: &[&str]) -> bool {
    *method == Method::GET || (*method == Method::POST && segments == ["api", "ds", "query"])
}

/// A send that failed before any answer, in the owner's words. `gate_open`: the app gate (sign-in, terms; tests pass it).
pub fn send_error(gate_open: bool, url: &Url, error: &reqwest::Error) -> BridgeError {
    if gate_open && untrusted_certificate(error) {
        return BridgeError::new(
            "CERTIFICATE_UNTRUSTED",
            "Grafana 的证书不受信任：请到 设置 › 连接与凭据 › Grafana 读取并导入公司根证书（Internal Root CA）",
            "Grafana's certificate is not trusted: read and import the company root CA (Internal Root CA) in Settings › Connections and credentials › Grafana",
            false,
        );
    }
    if gate_open && error.is_timeout() && !error.is_connect() {
        return BridgeError::new("TIMEOUT", "Grafana 没有在 60 秒内应答，请稍后重试或缩小时间范围", "Grafana did not answer within 60 seconds; retry later or narrow the time range", true);
    }
    if !gate_open {
        return BridgeError::gate_blocked();
    }
    http::send_error(SYSTEM, url, error)
}

/// A TLS failure because the certificate was not trusted (the platform says so in its own words too).
pub(crate) fn untrusted_certificate(error: &(dyn std::error::Error + 'static)) -> bool {
    let mut next: Option<&(dyn std::error::Error + 'static)> = Some(error);
    while let Some(e) = next {
        let text = e.to_string().to_ascii_lowercase();
        if text.contains("certificate") || text.contains("unknownissuer") {
            return true;
        }
        next = e.source();
    }
    false
}

async fn call(t: &Target, method: Method, segments: &[&str], query: &[(&str, String)], body: Option<&Value>) -> Result<reqwest::Response, BridgeError> {
    if !allowed(&method, segments) {
        return Err(BridgeError::new("READ_ONLY", "Penguin 只读取 Grafana，不做任何修改", "Penguin only reads Grafana; it changes nothing there", false));
    }
    let mut url = http::join(&t.base, segments);
    if !query.is_empty() {
        url.query_pairs_mut().extend_pairs(query);
    }
    let builder = t.client.request(method, url.clone());
    let builder = match &t.username {
        Some(user) => builder.basic_auth(user, Some(t.token.as_str())),
        None => builder.bearer_auth(t.token.as_str()),
    };
    let mut builder = builder.header(reqwest::header::ACCEPT, "application/json");
    if let Some(body) = body {
        builder = builder.json(body);
    }
    http::send_on(builder, &t.fresh, async {}).await.map_err(|e| send_error(crate::sase_gate::is_open(), &url, &e))
}

async fn get(t: &Target, segments: &[&str], query: &[(&str, String)]) -> Result<Value, BridgeError> {
    http::json_or_error(SYSTEM, call(t, Method::GET, segments, query, None).await?).await.map_err(|e| rejected(t, e))
}

/// A 401 with a user name and password: say which of the two the owner should check.
fn rejected(t: &Target, e: BridgeError) -> BridgeError {
    if t.username.is_none() || e.code != "CREDENTIALS_REJECTED" {
        return e;
    }
    BridgeError::new(
        "CREDENTIALS_REJECTED",
        "Grafana 的用户名或密码不对，请到 设置 › 连接与凭据 重新填写",
        "Grafana's user name or password is wrong; update them in Settings › Connections and credentials",
        false,
    )
}

/// A uid (dashboard, data source) as Grafana makes them: letters, digits, `-`, `_`, `.`.
pub fn check_uid(what: &str, uid: &str) -> Result<(), BridgeError> {
    let ok = !uid.is_empty() && uid.len() <= 128 && uid.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.')) && uid != "." && uid != "..";
    if ok { Ok(()) } else { Err(BridgeError::invalid(format!("{what} must be 1-128 letters, digits, '-', '_' or '.'"))) }
}

/// A Prometheus label name.
pub fn check_label(label: &str) -> Result<(), BridgeError> {
    let ok = !label.is_empty() && label.len() <= 128 && label.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !label.starts_with(|c: char| c.is_ascii_digit());
    if ok { Ok(()) } else { Err(BridgeError::invalid("label must be a label name: letters, digits and '_', not starting with a digit")) }
}

fn text(v: &Value, pointer: &str) -> Option<String> {
    v.pointer(pointer).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

// --- health ---------------------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Health {
    pub version: String,
    pub database: Option<String>,
}

pub async fn health(t: &Target) -> Result<Health, BridgeError> {
    let answer = get(t, &["api", "health"], &[]).await?;
    Ok(Health { version: text(&answer, "/version").unwrap_or_default(), database: text(&answer, "/database") })
}

/// A credential check for Settings (`/api/health` answers without one).
pub async fn check(t: &Target) -> Result<(), BridgeError> {
    get(t, &["api", "search"], &[("type", "dash-db".into()), ("limit", "1".into())]).await.map(|_| ())
}

// --- alerts ---------------------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Alert {
    pub fingerprint: String,
    /// The rule's name (`rulename`), else `alertname`.
    pub name: String,
    pub alertname: String,
    pub folder: Option<String>,
    /// As the rule labels it (any text), when it does.
    pub severity: Option<String>,
    pub summary: Option<String>,
    pub description: Option<String>,
    /// The rule's evaluation error (`annotations.Error`).
    pub error: Option<String>,
    pub starts_at: String,
    pub updated_at: String,
    pub silenced: bool,
    pub dashboard_uid: Option<String>,
    pub panel_id: Option<i64>,
    pub rule_uid: Option<String>,
}

pub fn alert_of(item: &Value) -> Alert {
    let alertname = text(item, "/labels/alertname").unwrap_or_default();
    Alert {
        fingerprint: text(item, "/fingerprint").unwrap_or_default(),
        name: text(item, "/labels/rulename").unwrap_or_else(|| alertname.clone()),
        alertname,
        folder: text(item, "/labels/grafana_folder"),
        severity: text(item, "/labels/severity"),
        summary: text(item, "/annotations/summary"),
        description: text(item, "/annotations/description"),
        error: text(item, "/annotations/Error"),
        starts_at: text(item, "/startsAt").unwrap_or_default(),
        updated_at: text(item, "/updatedAt").unwrap_or_default(),
        silenced: item.pointer("/status/silencedBy").and_then(Value::as_array).is_some_and(|s| !s.is_empty()),
        dashboard_uid: text(item, "/annotations/__dashboardUid__"),
        panel_id: item.pointer("/annotations/__panelId__").and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok())),
        rule_uid: text(item, "/labels/__alert_rule_uid__"),
    }
}

/// The alerts firing now (Grafana's own Alertmanager).
pub async fn alerts(t: &Target) -> Result<Vec<Alert>, BridgeError> {
    Ok(alerts_raw(t).await?.iter().map(alert_of).collect())
}

/// The same list as Grafana answers it (each alert's labels included).
pub async fn alerts_raw(t: &Target) -> Result<Vec<Value>, BridgeError> {
    let answer = get(t, &["api", "alertmanager", "grafana", "api", "v2", "alerts"], &[("active", "true".into())]).await?;
    answer.as_array().cloned().ok_or_else(|| http::bad_response(SYSTEM, "alerts"))
}

// --- dashboards -----------------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DashboardHit {
    pub uid: String,
    pub title: String,
    pub folder_title: Option<String>,
    pub tags: Vec<String>,
    pub url: String,
}

/// Dashboards whose title matches `query` (all when none), at most `limit` (5000, Grafana's own cap).
pub async fn search(t: &Target, query: Option<&str>, limit: Option<u32>) -> Result<Vec<DashboardHit>, BridgeError> {
    let mut params = vec![("type", "dash-db".to_owned()), ("limit", limit.unwrap_or(MAX_SEARCH).clamp(1, MAX_SEARCH).to_string())];
    if let Some(q) = query.map(str::trim).filter(|q| !q.is_empty()) {
        if q.len() > 256 || q.chars().any(char::is_control) {
            return Err(BridgeError::invalid("query is at most 256 characters, without control characters"));
        }
        params.push(("query", q.to_owned()));
    }
    let answer = get(t, &["api", "search"], &params).await?;
    let items = answer.as_array().ok_or_else(|| http::bad_response(SYSTEM, "search"))?;
    Ok(items
        .iter()
        .map(|d| DashboardHit {
            uid: text(d, "/uid").unwrap_or_default(),
            title: text(d, "/title").unwrap_or_default(),
            folder_title: text(d, "/folderTitle"),
            tags: d.get("tags").and_then(Value::as_array).map(|t| t.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default(),
            url: text(d, "/url").unwrap_or_default(),
        })
        .collect())
}

/// One dashboard's JSON as Grafana keeps it (panels, variables…), with its folder.
pub async fn dashboard(t: &Target, uid: &str) -> Result<Value, BridgeError> {
    check_uid("uid", uid)?;
    let answer = get(t, &["api", "dashboards", "uid", uid], &[]).await?;
    let dashboard = answer.get("dashboard").cloned().ok_or_else(|| http::bad_response(SYSTEM, "dashboard"))?;
    Ok(json!({ "dashboard": dashboard, "folderTitle": text(&answer, "/meta/folderTitle"), "folderUid": text(&answer, "/meta/folderUid") }))
}

// --- data sources ---------------------------------------------------------------------------------

#[derive(Serialize, serde::Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DataSource {
    pub uid: String,
    pub name: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub is_default: bool,
}

/// How long a data source list read is handed out again (`known_sources`).
const SOURCES_KEPT: Duration = Duration::from_secs(45);

/// One Grafana and credential's last data source list (or failure) with when it was read. The one reading holds its
/// lock, so calls at the same time share one request; other Grafanas and credentials never wait for it.
type Kept = std::sync::Arc<tokio::sync::Mutex<Option<(tokio::time::Instant, Result<Vec<DataSource>, BridgeError>)>>>;
static SOURCES: Mutex<BTreeMap<String, Kept>> = Mutex::new(BTreeMap::new());

fn kept_sources(t: &Target) -> Kept {
    std::sync::Arc::clone(SOURCES.lock().unwrap_or_else(|e| e.into_inner()).entry(sources_key(t)).or_default())
}

/// The address and credential, digested as the AI's own cache does (`ai_bridge::cache::identity`): never the credential.
fn sources_key(t: &Target) -> String {
    crate::ai_bridge::cache::identity(&[t.base.as_str(), t.username.as_deref().unwrap_or_default(), &t.token])
}

/// Names and types only: never a data source's settings (passwords, basic auth, secure JSON). Always read anew, and
/// kept for `known_sources` unless a `known_sources` read is in flight or answered after this one was sent: waiting
/// for that read could take up to its timeout, and this list, asked for earlier, must not replace its newer one.
pub async fn datasources(t: &Target) -> Result<Vec<DataSource>, BridgeError> {
    let asked = tokio::time::Instant::now();
    let list = read_datasources(t).await?;
    if let Ok(mut kept) = kept_sources(t).try_lock() {
        if kept.as_ref().is_none_or(|(at, answer)| *at <= asked || answer.is_err()) {
            *kept = Some((tokio::time::Instant::now(), Ok(list.clone())));
        }
    }
    Ok(list)
}

/// `datasources`, read again only once this Grafana and credential's list is `SOURCES_KEPT` old (every card, the
/// whole-board read and the coverage check need it). Calls at the same time share one read, its failure too; a call
/// after a failure reads again.
pub async fn known_sources(t: &Target) -> Result<Vec<DataSource>, BridgeError> {
    let (entry, asked) = (kept_sources(t), tokio::time::Instant::now());
    let mut kept = entry.lock().await;
    if let Some((at, answer)) = kept.as_ref() {
        // Read while this call waited for it, or a list still young enough.
        if *at >= asked || (answer.is_ok() && at.elapsed() < SOURCES_KEPT) {
            return answer.clone();
        }
    }
    let answer = read_datasources(t).await;
    *kept = Some((tokio::time::Instant::now(), answer.clone()));
    answer
}

async fn read_datasources(t: &Target) -> Result<Vec<DataSource>, BridgeError> {
    let answer = match get(t, &["api", "datasources"], &[]).await {
        Ok(answer) => answer,
        // A Viewer token may not list data sources; the frontend settings list every one it may query (uid and type).
        Err(e) if e.code == "FORBIDDEN" => {
            let settings = get(t, &["api", "frontend", "settings"], &[]).await?;
            let map = settings.get("datasources").and_then(Value::as_object).ok_or_else(|| http::bad_response(SYSTEM, "datasources"))?;
            Value::Array(map.values().filter(|d| d.get("uid").and_then(Value::as_str).is_some_and(|u| !u.is_empty())).cloned().collect())
        }
        Err(e) => return Err(e),
    };
    let items = answer.as_array().ok_or_else(|| http::bad_response(SYSTEM, "datasources"))?;
    Ok(items
        .iter()
        .map(|d| DataSource {
            uid: text(d, "/uid").unwrap_or_default(),
            name: text(d, "/name").unwrap_or_default(),
            kind: text(d, "/type").unwrap_or_default(),
            is_default: d.get("isDefault").and_then(Value::as_bool).unwrap_or(false),
        })
        .collect())
}

/// The values of a label in a Prometheus data source (a dashboard variable's `label_values(metric{…}, label)`).
/// `start` / `end`: Unix seconds.
pub async fn label_values(t: &Target, ds_uid: &str, label: &str, matches: &[String], start: Option<i64>, end: Option<i64>) -> Result<Vec<String>, BridgeError> {
    let params = label_params(ds_uid, label, matches, start, end)?;
    let answer = get(t, &["api", "datasources", "uid", ds_uid, "resources", "api", "v1", "label", label, "values"], &params).await?;
    let values = answer.get("data").and_then(Value::as_array).ok_or_else(|| http::bad_response(SYSTEM, "label values"))?;
    Ok(values.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

/// A Loki data source's values of `label` among the streams `selector` (LogQL) matches, between two epoch seconds: Loki's
/// own label call through Grafana, the same read rights as a query. shortcut: a Loki older than 2.9 ignores `query`
/// and answers for every stream; upgrade to the series call if one is met.
pub async fn loki_label_values(t: &Target, ds_uid: &str, label: &str, selector: &str, start: i64, end: i64) -> Result<Vec<String>, BridgeError> {
    let mut params = label_params(ds_uid, label, &[selector.to_owned()], Some(start), Some(end))?;
    // Loki takes `query`, not `match[]`, and times in nanoseconds.
    params = params.into_iter().map(|(k, v)| match k { "match[]" => ("query", v), _ => (k, format!("{v}000000000")) }).collect();
    let answer = get(t, &["api", "datasources", "uid", ds_uid, "resources", "label", label, "values"], &params).await?;
    let values = answer.get("data").and_then(Value::as_array).ok_or_else(|| http::bad_response(SYSTEM, "label values"))?;
    Ok(values.iter().filter_map(Value::as_str).map(str::to_owned).collect())
}

/// The checked query of `label_values` (`match[]` once per selector).
pub fn label_params(ds_uid: &str, label: &str, matches: &[String], start: Option<i64>, end: Option<i64>) -> Result<Vec<(&'static str, String)>, BridgeError> {
    check_uid("datasource_uid", ds_uid)?;
    check_label(label)?;
    if matches.len() > MAX_MATCHES {
        return Err(BridgeError::invalid("at most 20 match selectors"));
    }
    if matches.iter().any(|m| m.trim().is_empty() || m.len() > 4096 || m.chars().any(char::is_control)) {
        return Err(BridgeError::invalid("a match selector is empty, longer than 4 KiB or has a control character"));
    }
    if let (Some(s), Some(e)) = (start, end) {
        if s > e {
            return Err(BridgeError::invalid("start is after end"));
        }
    }
    let mut params: Vec<(&'static str, String)> = matches.iter().map(|m| ("match[]", m.clone())).collect();
    params.extend(start.map(|s| ("start", s.to_string())));
    params.extend(end.map(|e| ("end", e.to_string())));
    Ok(params)
}

// --- annotations ----------------------------------------------------------------------------------

/// The checked query of `annotations`: the window (as `grafana_dashboard_read` takes it), one dashboard and/or tags.
pub fn annotation_params(from: &str, to: &str, dashboard_uid: Option<&str>, tags: &[String], limit: Option<u32>) -> Result<Vec<(&'static str, String)>, BridgeError> {
    let (from, to) = insight::window(Some(from), Some(to))?;
    let mut params = vec![("from", from.to_string()), ("to", to.to_string()), ("limit", limit.unwrap_or(100).clamp(1, 500).to_string())];
    if let Some(uid) = dashboard_uid {
        check_uid("dashboard_uid", uid)?;
        params.push(("dashboardUID", uid.to_owned()));
    }
    if tags.len() > 10 || tags.iter().any(|t| t.trim().is_empty() || t.len() > 100 || t.chars().any(char::is_control)) {
        return Err(BridgeError::invalid("tags: at most 10, each 1-100 characters on one line"));
    }
    params.extend(tags.iter().map(|t| ("tags", t.clone())));
    Ok(params)
}

/// GET /api/annotations: deploy markers and other notes, newest first. Who wrote one (login, email, avatar) is left out.
pub async fn annotations(t: &Target, params: &[(&'static str, String)]) -> Result<Value, BridgeError> {
    let answer = get(t, &["api", "annotations"], params).await?;
    let items = answer.as_array().ok_or_else(|| http::bad_response(SYSTEM, "annotations"))?;
    let iso = |ms: Option<i64>| ms.filter(|m| *m > 0).and_then(chrono::DateTime::from_timestamp_millis).map(|d| d.to_rfc3339_opts(chrono::SecondsFormat::Secs, true));
    let text = |v: &Value| {
        let t = crate::ai_bridge::redact::scrub_text(v.as_str().unwrap_or(""));
        if t.chars().count() > 500 { format!("{}…", t.chars().take(500).collect::<String>()) } else { t }
    };
    let list: Vec<Value> = items
        .iter()
        .map(|a| {
            let time = a.get("time").and_then(Value::as_i64);
            let end = a.get("timeEnd").and_then(Value::as_i64).filter(|e| Some(*e) != time);
            json!({
                "id": a.get("id"),
                "time": iso(time),
                "timeEnd": iso(end),
                "dashboardUid": a.get("dashboardUID").filter(|u| u.as_str().is_some_and(|u| !u.is_empty())),
                "panelId": a.get("panelId").filter(|p| p.as_i64().is_some_and(|p| p > 0)),
                "tags": a.get("tags").cloned().unwrap_or(json!([])),
                "text": text(a.get("text").unwrap_or(&Value::Null)),
            })
        })
        .collect();
    let limit = params.iter().find(|(k, _)| *k == "limit").and_then(|(_, v)| v.parse::<usize>().ok()).unwrap_or(100);
    let mut out = json!({ "count": list.len(), "truncated": list.len() >= limit, "annotations": list });
    if list.is_empty() {
        // Nothing found under these conditions (named): not "nothing happened".
        let conditions: serde_json::Map<String, Value> = params.iter().map(|(k, v)| ((*k).to_owned(), json!(v))).collect();
        out["none_found"] = json!({ "zh": "当前条件未找到注释", "en": "no annotation found for these conditions", "conditions": conditions });
    }
    Ok(out)
}

// --- queries --------------------------------------------------------------------------------------

/// What every query must pass before it is sent: an object naming its data source by uid, one of `QUERY_TYPES`
/// (looked up in Grafana, never taken from the query), or an expression.
pub fn check_queries(queries: &[Map<String, Value>], sources: &[DataSource]) -> Result<(), BridgeError> {
    if queries.is_empty() || queries.len() > MAX_QUERIES {
        return Err(BridgeError::invalid("queries holds 1 to 50 queries"));
    }
    for q in queries {
        let uid = q.get("datasource").and_then(|d| d.get("uid")).and_then(Value::as_str).unwrap_or_default();
        if uid == EXPRESSION {
            continue;
        }
        if uid.is_empty() {
            return Err(BridgeError::invalid("each query names its data source as datasource.uid (variables like ${DS} resolved)"));
        }
        let source = sources.iter().find(|s| s.uid == uid).ok_or_else(|| BridgeError::invalid(format!("no Grafana data source has the uid {uid}")))?;
        if !QUERY_TYPES.contains(&source.kind.as_str()) {
            return Err(BridgeError::invalid(format!("data source {} is of type {}: Penguin queries only {}", source.name, source.kind, QUERY_TYPES.join(", "))));
        }
    }
    Ok(())
}

fn check_time(what: &str, value: &str) -> Result<(), BridgeError> {
    if value.trim().is_empty() || value.len() > 64 || value.chars().any(char::is_control) {
        return Err(BridgeError::invalid(format!("{what} is a time such as now-1h or epoch milliseconds")));
    }
    Ok(())
}

/// What a data source's query error is: `datasource_auth` when the data source cannot sign in to its own backend
/// (a stale access key in Grafana: Grafana accepted Penguin, the data source behind it refused Grafana),
/// `datasource_down` when it (or its backend) did not answer (5xx, connection refused…), else `query`.
pub fn error_kind(error: &str) -> &'static str {
    let e: String = error.to_ascii_lowercase().chars().filter(|c| !c.is_whitespace()).collect();
    // Status and error-code forms only: SLS throttles with HTTP 403 (ReadQuotaExceed), and a parse error quotes the
    // query's own names back (auth_unauthorized_total).
    let auth = ["\"errorcode\":\"unauthorized\"", "401unauthorized", "\"httpcode\":401", "accesskeyidnotfound", "invalidaccesskeyid", "signaturenotmatch"];
    // The data source (or what is behind it) did not answer: a gateway / server status or a connection failure.
    let down = ["502badgateway", "503serviceunavailable", "504gatewaytime", "500internalservererror", "\"status\":502", "\"status\":503", "\"status\":504", "connectionrefused", "nosuchhost", "i/otimeout", "connectionreset", "dialtcp"];
    if auth.iter().any(|a| e.contains(a)) {
        "datasource_auth"
    } else if down.iter().any(|d| e.contains(d)) {
        "datasource_down"
    } else {
        "query"
    }
}

/// The plain line for a `datasource_auth` failure.
pub const DATASOURCE_AUTH: &str = "the Grafana data source cannot sign in to its backend (its access key is not recognised or not allowed); ask the Grafana admin to update the data source. Not a service problem, and not a Penguin block.";

/// Each refId told apart (`state`: ok, nodata or failed; a failure's `errorKind`, and `reason` for a data source that
/// cannot sign in), its error and notices scrubbed: upstream errors can carry a key ID (Aliyun's "AccessKeyId not
/// found: LTAI…").
fn mark_results(answer: &mut Value) {
    for result in answer["results"].as_object_mut().into_iter().flatten().map(|(_, r)| r) {
        let Some(r) = result.as_object_mut() else { continue };
        for frame in r.get_mut("frames").and_then(Value::as_array_mut).into_iter().flatten() {
            for notice in frame.pointer_mut("/schema/meta/notices").and_then(Value::as_array_mut).into_iter().flatten() {
                if let Some(Value::String(text)) = notice.get_mut("text") {
                    *text = crate::ai_bridge::redact::scrub_text(text);
                }
            }
        }
        let error = r.get("error").and_then(Value::as_str).filter(|e| !e.is_empty()).map(crate::ai_bridge::redact::scrub_text);
        let has_values = r.get("frames").and_then(Value::as_array).into_iter().flatten().any(|f| {
            f.pointer("/data/values").and_then(Value::as_array).into_iter().flatten().any(|c| c.as_array().is_some_and(|c| !c.is_empty()))
        });
        match error {
            Some(error) => {
                let kind = error_kind(&error);
                r.insert("state".into(), json!("failed"));
                r.insert("errorKind".into(), json!(kind));
                if kind == "datasource_auth" {
                    r.insert("reason".into(), json!(DATASOURCE_AUTH));
                }
                r.insert("error".into(), json!(error));
            }
            None => {
                r.insert("state".into(), json!(if has_values { "ok" } else { "nodata" }));
            }
        }
    }
}

/// Runs panel queries (`/api/ds/query`) and returns Grafana's answer: `results.{refId}.{status, error, frames}`, a
/// query's own error included (Grafana then answers 400 or 500 with the same shape), each refId marked by
/// `mark_results`.
pub async fn query(t: &Target, from: &str, to: &str, queries: &[Map<String, Value>]) -> Result<Value, BridgeError> {
    check_time("from", from)?;
    check_time("to", to)?;
    if queries.is_empty() || queries.len() > MAX_QUERIES {
        return Err(BridgeError::invalid("queries holds 1 to 50 queries"));
    }
    let needs_sources = queries.iter().any(|q| q.get("datasource").and_then(|d| d.get("uid")).and_then(Value::as_str) != Some(EXPRESSION));
    let mut sources = if needs_sources { known_sources(t).await? } else { Vec::new() };
    // A uid the kept list lacks may be a data source added since it was read: read the list once more before refusing.
    let uids = queries.iter().filter_map(|q| q.get("datasource")?.get("uid")?.as_str());
    if uids.filter(|u| *u != EXPRESSION && !u.is_empty()).any(|u| !sources.iter().any(|s| s.uid == u)) {
        sources = datasources(t).await?;
    }
    // Seconds, milliseconds, ISO or now-relative, sent as the milliseconds they mean; the answer says what was queried.
    let now = insight::now_ms();
    let span = (insight::time_ms(from, now)?, insight::time_ms(to, now)?);
    // A relative time goes as written (Grafana reads it the same); a number or ISO time as its milliseconds.
    let sent = |given: &str, ms: i64| if given.trim().starts_with("now") { given.to_owned() } else { ms.to_string() };
    let mut answer = query_with(t, &sent(from, span.0), &sent(to, span.1), queries, &sources, usize::MAX).await?;
    answer["window"] = insight::window_json(span, &[Some(from), Some(to)]);
    Ok(answer)
}

/// `query` with the data sources already read, and an answer refused past `max_bytes`.
pub async fn query_with(t: &Target, from: &str, to: &str, queries: &[Map<String, Value>], sources: &[DataSource], max_bytes: usize) -> Result<Value, BridgeError> {
    check_time("from", from)?;
    check_time("to", to)?;
    check_queries(queries, sources)?;
    let body = json!({ "from": from, "to": to, "queries": queries });
    let response = call(t, Method::POST, &["api", "ds", "query"], &[], Some(&body)).await?;
    let status = response.status().as_u16();
    let text = http::body_text_max(SYSTEM, response, max_bytes.min(http::MAX_BODY)).await?;
    match serde_json::from_str::<Value>(&text) {
        Ok(mut answer) if answer.get("results").is_some_and(Value::is_object) => {
            mark_results(&mut answer);
            Ok(answer)
        }
        _ if !(200..300).contains(&status) => Err(rejected(t, http::status_error(SYSTEM, status, &text))),
        _ => Err(http::bad_response(SYSTEM, "query results")),
    }
}

#[cfg(test)]
mod coverage_tests;
#[cfg(test)]
mod judge_tests;
#[cfg(test)]
pub(crate) mod tests;
