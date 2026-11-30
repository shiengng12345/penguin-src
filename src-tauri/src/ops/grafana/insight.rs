//! The Grafana tools an AI reads with, built on `read` (the Grafana page's own rules): one dashboard's panels read
//! out as verdicts and plain sentences (`dashboard_read`), the same dashboard over two windows (`compare`), the alerts
//! folded by rule (`alert_summary`), and panels found by a word (`find_panels`). Read only, bounded everywhere, and
//! never Grafana's raw frames: numbers, verdicts and short previews only.
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use async_trait::async_trait;
use futures::stream::{self, StreamExt};
use serde_json::{json, Map, Value};

use super::read::{self, format_value, limit_of, panels_of, plan_panel, read_frames, read_panel, GrafanaVar, PanelData, PanelPlan, Reading, Resolved, Series, Verdict};
use super::{alerts, check_uid, dashboard, datasources, error_kind, label_values, query_with, search, Alert, DataSource, Target, DATASOURCE_AUTH};
use crate::ai_bridge::redact::scrub_text;
use crate::ai_bridge::BridgeError;

pub const MAX_PANELS: usize = 40;
/// Queries one tool call sends at most (every panel's targets together).
pub const MAX_PANEL_QUERIES: usize = 50;
pub const POINTS: u32 = 300;
/// One panel's answer from Grafana, at most.
pub const MAX_ANSWER: usize = 1024 * 1024;
pub const DEADLINE: Duration = Duration::from_secs(60);
/// grafana_dashboard_read answers within this, whatever is still running (UAT 1.16.0: 45 s, the client gave up):
/// under the MCP's 30 s hard limit, with what was read and what was not.
pub const READ_LIMIT: Duration = Duration::from_secs(27);
const PARALLEL: usize = 4;
const MAX_LABEL_CALLS: usize = 20;
const MAX_ALERT_GROUPS: usize = 25;
/// Dashboards whose panels `grafana_find_panels` reads, at most: the ones whose name matches first, then the others.
const MAX_FIND_DASHBOARDS: usize = 50;
const MAX_SERIES_COMPARED: usize = 10;
const TABLE_ROWS: usize = 5;
const TABLE_COLUMNS: usize = 6;

// --- arguments ----------------------------------------------------------------------------------------

/// Below this an epoch number is seconds (1e11 ms is 1973; 1e11 s is year 5138).
const SECONDS_BELOW: i64 = 100_000_000_000;

/// `now`, `now-3h` (s, m, h, d, w), epoch milliseconds or seconds (below 1e11: an SLS time, CP UAT 2026-11-29 queried
/// 1970), or ISO 8601 with a zone: as epoch milliseconds.
pub fn time_ms(value: &str, now_ms: i64) -> Result<i64, BridgeError> {
    let v = value.trim();
    let bad = || BridgeError::invalid(format!("{value:?} is not a time: use now, now-3h (s, m, h, d, w), epoch milliseconds or seconds, or ISO 8601 with a zone"));
    if let Ok(n) = v.parse::<i64>() {
        return match n {
            n if n < 0 => Err(bad()),
            n if n < SECONDS_BELOW => Ok(n * 1000),
            n => Ok(n),
        };
    }
    if let Ok(at) = chrono::DateTime::parse_from_rfc3339(v) {
        return Ok(at.timestamp_millis());
    }
    let Some(rest) = v.strip_prefix("now") else { return Err(bad()) };
    if rest.is_empty() {
        return Ok(now_ms);
    }
    let (sign, rest) = match rest.split_at(1) {
        ("-", r) => (-1, r),
        ("+", r) => (1, r),
        _ => return Err(bad()),
    };
    let unit = rest.chars().last().ok_or_else(bad)?;
    let n: i64 = rest[..rest.len() - unit.len_utf8()].parse().map_err(|_| bad())?;
    let ms = match unit {
        's' => 1_000,
        'm' => 60_000,
        'h' => 3_600_000,
        'd' => 86_400_000,
        'w' => 604_800_000,
        _ => return Err(bad()),
    };
    n.checked_mul(ms).and_then(|d| now_ms.checked_add(sign * d)).filter(|t| *t >= 0).ok_or_else(bad)
}

/// Said when a time was given in seconds where Grafana takes milliseconds.
pub fn seconds_note(values: &[Option<&str>]) -> Option<String> {
    let given: Vec<&str> = values.iter().flatten().map(|v| v.trim()).filter(|v| v.parse::<i64>().is_ok_and(|n| (0..SECONDS_BELOW).contains(&n))).collect();
    (!given.is_empty()).then(|| format!("{} read as unix seconds (Grafana takes milliseconds); the window below is what was queried", given.join(", ")))
}

/// The window as read: UTC and Malaysia time (UTC+8), and a note when a time was in seconds.
pub fn window_json(span: (i64, i64), given: &[Option<&str>]) -> Value {
    let myt = |ms: i64| {
        chrono::DateTime::from_timestamp_millis(ms).zip(chrono::FixedOffset::east_opt(8 * 3600)).map(|(d, z)| d.with_timezone(&z).format("%Y-%m-%d %H:%M:%S MYT").to_string())
    };
    json!({ "from": iso(span.0 as f64), "to": iso(span.1 as f64), "from_myt": myt(span.0), "to_myt": myt(span.1), "note": seconds_note(given) })
}

fn with_link(mut window: Value, link: String) -> Value {
    window["link"] = json!(link);
    window
}

pub fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

/// A window as epoch ms, `from` before `to`, at most 31 days.
pub fn window(from: Option<&str>, to: Option<&str>) -> Result<(i64, i64), BridgeError> {
    let now = now_ms();
    let (from, to) = (time_ms(from.unwrap_or("now-3h"), now)?, time_ms(to.unwrap_or("now"), now)?);
    if from >= to {
        return Err(BridgeError::invalid("from must be before to"));
    }
    if to - from > 31 * 86_400_000 {
        return Err(BridgeError::invalid("a window is at most 31 days"));
    }
    Ok((from, to))
}

/// `{name: value | [values]}` as the page's chosen values.
pub fn chosen_of(vars: Option<&Map<String, Value>>) -> Result<BTreeMap<String, Vec<String>>, BridgeError> {
    let mut out = BTreeMap::new();
    for (name, value) in vars.into_iter().flatten() {
        let values: Vec<String> = match value {
            Value::String(s) => vec![s.clone()],
            Value::Array(items) => items.iter().map(|i| i.as_str().map(str::to_owned)).collect::<Option<_>>().ok_or_else(|| BridgeError::invalid(format!("vars.{name}: a string or a list of strings")))?,
            _ => return Err(BridgeError::invalid(format!("vars.{name}: a string or a list of strings"))),
        };
        if values.is_empty() || values.len() > 50 || values.iter().any(|v| v.len() > 512 || v.chars().any(char::is_control)) {
            return Err(BridgeError::invalid(format!("vars.{name}: 1-50 values of at most 512 characters each")));
        }
        out.insert(name.clone(), values);
    }
    Ok(out)
}

fn iso(ms: f64) -> Option<String> {
    chrono::DateTime::from_timestamp_millis(ms as i64).filter(|_| ms.is_finite() && ms > 0.0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

fn short(text: &str, max: usize) -> String {
    let clean = scrub_text(text);
    if clean.chars().count() <= max {
        clean
    } else {
        format!("{}…", clean.chars().take(max).collect::<String>())
    }
}

// --- one dashboard --------------------------------------------------------------------------------------

/// `label_values` variables through Grafana, at most `MAX_LABEL_CALLS` per read (the rest keep their saved value).
struct GrafanaLabels<'a> {
    t: &'a Target,
    calls: AtomicUsize,
}

#[async_trait]
impl read::LabelSource for GrafanaLabels<'_> {
    async fn label_values(&self, uid: &str, label: &str, matches: &[String], start: i64, end: i64) -> Result<Vec<String>, BridgeError> {
        if self.calls.fetch_add(1, Ordering::SeqCst) >= MAX_LABEL_CALLS {
            return Err(BridgeError::invalid("too many variables to list"));
        }
        label_values(self.t, uid, label, matches, Some(start), Some(end)).await
    }

    async fn query_result(&self, source: &DataSource, expr: &str, at: i64) -> Result<Vec<String>, BridgeError> {
        if self.calls.fetch_add(1, Ordering::SeqCst) >= MAX_LABEL_CALLS {
            return Err(BridgeError::invalid("too many variables to list"));
        }
        let mut q = Map::new();
        q.insert("refId".into(), json!("A"));
        q.insert("datasource".into(), json!({ "uid": source.uid, "type": source.kind }));
        q.insert("expr".into(), json!(expr));
        q.insert("instant".into(), json!(true));
        q.insert("range".into(), json!(false));
        let at_ms = (at * 1000).to_string();
        let answer = query_with(self.t, &at_ms, &at_ms, &[q], std::slice::from_ref(source), MAX_ANSWER).await?;
        let mut out = Vec::new();
        for frame in answer.pointer("/results/A/frames").and_then(Value::as_array).into_iter().flatten() {
            let fields = frame.pointer("/schema/fields").and_then(Value::as_array).cloned().unwrap_or_default();
            let columns = frame.pointer("/data/values").and_then(Value::as_array).cloned().unwrap_or_default();
            let time = fields.iter().position(|f| f["type"] == "time").and_then(|i| columns.get(i)?.get(0)?.as_f64()).unwrap_or(0.0);
            for (i, field) in fields.iter().enumerate().filter(|(_, f)| f["type"] == "number") {
                let mut labels: BTreeMap<String, String> = field.get("labels").and_then(Value::as_object).into_iter().flatten().map(|(k, v)| (k.clone(), v.as_str().map_or_else(|| v.to_string(), str::to_owned))).collect();
                let name = labels.remove("__name__").unwrap_or_default();
                let value = columns.get(i).and_then(|c| c.get(0)).and_then(Value::as_f64).unwrap_or(0.0);
                out.push(read::query_result_text(&name, &labels, value, time));
            }
        }
        Ok(out)
    }
}

pub struct Board {
    pub uid: String,
    pub title: String,
    pub folder: Option<String>,
    pub dashboard: Value,
    pub sources: Vec<DataSource>,
    pub vars: Vec<GrafanaVar>,
    pub resolved: Resolved,
}

/// The dashboard, its data sources and its variables resolved (the AI's `vars` first, kept even when Grafana does
/// not list them).
pub async fn open_board(t: &Target, uid: &str, chosen: &BTreeMap<String, Vec<String>>, span: (i64, i64)) -> Result<Board, BridgeError> {
    check_uid("uid", uid)?;
    let answer = dashboard(t, uid).await?;
    let board = answer["dashboard"].clone();
    let vars = read::read_variables(&board);
    if let Some(unknown) = chosen.keys().find(|k| !vars.iter().any(|v| &v.name == *k)) {
        let names = vars.iter().map(|v| v.name.as_str()).collect::<Vec<_>>().join(", ");
        return Err(BridgeError::invalid(format!("the dashboard has no variable {unknown}; it has: {names}")));
    }
    let sources = datasources(t).await?;
    let labels = GrafanaLabels { t, calls: AtomicUsize::new(0) };
    let keep: BTreeSet<String> = chosen.keys().cloned().collect();
    let resolved = read::resolve_variables(&vars, chosen, &sources, (span.0 as f64, span.1 as f64), &labels, &keep).await;
    Ok(Board {
        uid: uid.to_owned(),
        title: board.get("title").and_then(Value::as_str).unwrap_or("").to_owned(),
        folder: answer.get("folderTitle").and_then(Value::as_str).map(str::to_owned),
        dashboard: board,
        sources,
        vars,
        resolved,
    })
}

impl Board {
    pub fn variables(&self) -> Value {
        Value::Array(
            self.vars
                .iter()
                .map(|v| {
                    let entry = self.resolved.values.get(&v.name);
                    json!({
                        "name": v.name,
                        "label": v.label,
                        "values": entry.map(|e| e.values.clone()).unwrap_or_default(),
                        "options_count": entry.map_or(0, |e| e.options.len()),
                        "read_only": self.resolved.read_only.contains(&v.name),
                    })
                })
                .collect(),
        )
    }

    /// The board in Grafana over `span`, with its variables (and one panel alone when `panel` is given).
    pub fn link(&self, base: &url::Url, span: (i64, i64), panel: Option<&Value>) -> String {
        let mut url = crate::ops::http::join(base, &["d", &self.uid]);
        {
            let mut q = url.query_pairs_mut();
            q.append_pair("from", &span.0.to_string()).append_pair("to", &span.1.to_string());
            for v in &self.vars {
                for value in self.resolved.values.get(&v.name).map(|e| e.values.as_slice()).unwrap_or_default() {
                    q.append_pair(&format!("var-{}", v.name), value);
                }
            }
            if let Some(id) = panel.and_then(|p| p.get("id")) {
                q.append_pair("viewPanel", &id.to_string());
            }
        }
        url.to_string()
    }

    /// The panels to read: all of them in Grafana's order, or the ones named (in that order); at most `MAX_PANELS`.
    pub fn panels(&self, ids: Option<&[i64]>, max: usize) -> Result<(Vec<Value>, bool), BridgeError> {
        let all = panels_of(&self.dashboard);
        let picked: Vec<Value> = match ids {
            None => all,
            Some(ids) => {
                let mut out = Vec::new();
                for id in ids {
                    let panel = all.iter().find(|p| p.get("id").and_then(Value::as_i64) == Some(*id)).ok_or_else(|| BridgeError::invalid(format!("the dashboard has no panel {id}")))?;
                    out.push(panel.clone());
                }
                out
            }
        };
        let truncated = picked.len() > max;
        Ok((picked.into_iter().take(max).collect(), truncated))
    }
}

pub enum Outcome {
    Data(PanelData),
    /// The query did not answer: its `errorKind` (timeout, too_large, grafana_auth: Grafana refused Penguin itself,
    /// query) and why.
    Error(&'static str, String),
    /// The panel is not read: its type, a data source Penguin does not query, no query, or the query budget.
    Unsupported(String),
}

/// Plans each panel (maxDataPoints 300) and runs the planned queries, four panels at a time, at most `budget`
/// queries in all, each answer at most 1 MB, all of it within `DEADLINE`. Panels keep their order.
pub async fn run_panels(t: &Target, board: &Board, panels: &[Value], span: (i64, i64), budget: &mut usize) -> Vec<Outcome> {
    run_panels_until(t, board, panels, span, budget, tokio::time::Instant::now() + DEADLINE).await
}

/// `run_panels` with its own deadline: a panel not answered by then is a `timeout` error, the others are kept.
pub async fn run_panels_until(t: &Target, board: &Board, panels: &[Value], span: (i64, i64), budget: &mut usize, deadline: tokio::time::Instant) -> Vec<Outcome> {
    let (from, to) = (span.0.to_string(), span.1.to_string());
    let plans: Vec<Result<Vec<Map<String, Value>>, Outcome>> = panels
        .iter()
        .map(|panel| match plan_panel(panel, &board.resolved.values, &board.sources, (span.0 as f64, span.1 as f64), POINTS) {
            PanelPlan::Query { mut queries } if queries.len() <= *budget => {
                *budget -= queries.len();
                for q in &mut queries {
                    if let Some(bare) = q.get("expr").and_then(Value::as_str).and_then(without_fill) {
                        q.insert("expr".into(), json!(bare));
                    }
                }
                if read::is_state_panel(panel) {
                    // A Ready panel asks for the window's end only; read the whole window so a short outage shows.
                    for q in &mut queries {
                        q.insert("instant".into(), json!(false));
                        q.insert("range".into(), json!(true));
                    }
                }
                Ok(queries)
            }
            PanelPlan::Query { .. } => Err(Outcome::Unsupported("not read: this call's query budget (50) is spent; name fewer panels with panel_ids".into())),
            PanelPlan::Unsupported => Err(Outcome::Unsupported(format!("Penguin does not read {} panels", panel.get("type").and_then(Value::as_str).unwrap_or("these")))),
            PanelPlan::Source { name } => Err(Outcome::Unsupported(format!("its data source {} is not one Penguin queries", if name.is_empty() { "(none)" } else { &name }))),
            PanelPlan::Empty => Err(Outcome::Unsupported("the panel has no query".into())),
        })
        .collect();
    let sources = &board.sources;
    stream::iter(plans)
        .map(|plan| {
            let (from, to) = (&from, &to);
            async move {
                let queries = match plan {
                    Ok(q) => q,
                    Err(outcome) => return outcome,
                };
                match tokio::time::timeout_at(deadline, query_with(t, from, to, &queries, sources, MAX_ANSWER)).await {
                    Err(_) => Outcome::Error("timeout", "not read in this call's time; read it alone with panel_ids".into()),
                    Ok(Err(e)) if e.code == "TOO_LARGE" => Outcome::Error("too_large", "Grafana's answer is larger than 1 MB; name this panel alone or narrow the window".into()),
                    Ok(Err(e)) if e.code == "CREDENTIALS_REJECTED" || e.code == "FORBIDDEN" => Outcome::Error("grafana_auth", short(&e.message_en, 300)),
                    Ok(Err(e)) => Outcome::Error(error_kind(&e.message_en), short(&e.message_en, 300)),
                    Ok(Ok(answer)) => Outcome::Data(read_frames(answer.get("results"))),
                }
            }
        })
        .buffered(PARALLEL)
        .collect()
        .await
}

fn shown(value: f64, unit: Option<&str>) -> String {
    let f = format_value(value, unit);
    match f.unit.as_str() {
        "" => f.number,
        "%" => format!("{}%", f.number),
        u => format!("{} {u}", f.number),
    }
}

fn clock(ms: f64) -> String {
    // MYT like every other time the owner reads (UAT 1.16.0: "14:15 UTC" beside "22:15 MYT").
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .zip(chrono::FixedOffset::east_opt(8 * 3600))
        .map(|(d, z)| d.with_timezone(&z).format("%H:%M MYT").to_string())
        .unwrap_or_default()
}

/// One plain English sentence about a reading.
pub fn sentence(title: &str, r: &Reading, unit: Option<&str>) -> String {
    let v = |n: f64| shown(n, unit);
    let limit = r.limit.map(v).unwrap_or_default();
    match r.verdict {
        Verdict::Nodata => format!("{title}: no data in this window."),
        Verdict::Steady => format!("{title}: steady around {} (peak {} at {}, now {}).", v(r.typical), v(r.peak), clock(r.peak_at), v(r.latest)),
        Verdict::Spike => format!("{title}: a short spike to {} at {}; otherwise around {}, now {}.", v(r.peak), clock(r.peak_at), v(r.typical), v(r.latest)),
        Verdict::Rising => format!("{title}: rising through the window, now {} (typical {}, peak {} at {}).", v(r.latest), v(r.typical), v(r.peak), clock(r.peak_at)),
        Verdict::Near => format!("{title}: close to its limit of {limit}: peak {} at {}, now {}.", v(r.peak), clock(r.peak_at), v(r.latest)),
        Verdict::Over => format!("{title}: over its limit of {limit}: now {} (peak {} at {}).", v(r.latest), v(r.peak), clock(r.peak_at)),
        // A state panel's sentence is `judge`'s (its value mappings), never a number's.
        Verdict::StateBad | Verdict::StateRecovered | Verdict::StateOk => format!("{title}: now {}.", v(r.latest)),
    }
}

fn unit_of(panel: &Value) -> Option<String> {
    panel.pointer("/fieldConfig/defaults/unit").and_then(Value::as_str).filter(|u| !u.is_empty()).map(str::to_owned)
}

fn title_of(panel: &Value) -> String {
    let title = panel.get("title").and_then(Value::as_str).unwrap_or("").trim();
    if title.is_empty() {
        format!("Panel {}", panel.get("id").map(Value::to_string).unwrap_or_default())
    } else {
        short(title, 200)
    }
}

/// What a panel measures: its own description, else the glossary word its title holds.
fn what_of(panel: &Value) -> Option<String> {
    panel.get("description").and_then(Value::as_str).map(str::trim).filter(|d| !d.is_empty()).map(|d| short(d, 200)).or_else(|| read::what_key(&title_of(panel)).map(str::to_owned))
}

fn table_preview(data: &PanelData) -> Option<Value> {
    let table = data.tables.first()?;
    let cut = |row: &Vec<Value>| -> Vec<Value> { row.iter().take(TABLE_COLUMNS).map(|c| c.as_str().map(|s| json!(short(s, 120))).unwrap_or_else(|| c.clone())).collect() };
    Some(json!({
        "columns": table.columns.iter().take(TABLE_COLUMNS).collect::<Vec<_>>(),
        "rows": table.rows.iter().take(TABLE_ROWS).map(cut).collect::<Vec<_>>(),
        "total_rows": table.rows.len(),
    }))
}

/// A panel as the AI reads it: numbers, a verdict and one sentence, never the frames.
pub fn panel_summary(panel: &Value, outcome: &Outcome, link: String, span: (i64, i64)) -> Value {
    let title = title_of(panel);
    let unit = unit_of(panel);
    let mut out = json!({
        "id": panel.get("id").cloned().unwrap_or(Value::Null),
        "title": title,
        "type": panel.get("type").and_then(Value::as_str).unwrap_or(""),
        "what": what_of(panel),
        "unit": unit,
        "limit": limit_of(panel),
        "verdict": Value::Null,
        "typical": Value::Null,
        "peak": Value::Null,
        "peakAt": Value::Null,
        "latest": Value::Null,
        "sentence": Value::Null,
        "state": Value::Null,
        "error": Value::Null,
        "errorKind": Value::Null,
        "unsupported": Value::Null,
        "link": link,
    });
    match outcome {
        Outcome::Unsupported(why) => {
            out["state"] = json!("not_read");
            out["unsupported"] = json!(why);
            out["sentence"] = json!(format!("{title}: not read ({why}); open it in Grafana."));
        }
        Outcome::Error(kind, error) => {
            out["state"] = json!("failed");
            out["errorKind"] = json!(kind);
            out["error"] = json!(error);
            out["sentence"] = json!(format!("{title}: the query failed: {error}"));
        }
        Outcome::Data(data) if data.series.is_empty() && data.tables.is_empty() && data.error.is_some() => {
            let error = short(data.error.as_deref().unwrap_or(""), 300);
            let kind = error_kind(&error);
            out["sentence"] = json!(if kind == "datasource_auth" { format!("{title}: {DATASOURCE_AUTH}") } else { format!("{title}: the query failed: {error}") });
            out["state"] = json!("failed");
            out["errorKind"] = json!(kind);
            out["error"] = json!(error);
        }
        Outcome::Data(data) => {
            if let Some(error) = &data.error {
                // Some queries answered, one failed: the numbers stand, the failure is still named.
                let error = short(error, 300);
                out["errorKind"] = json!(error_kind(&error));
                out["error"] = json!(error);
            }
            let r = read_panel(&data.series, limit_of(panel));
            if r.verdict == Verdict::Nodata && !data.tables.is_empty() {
                out["table"] = table_preview(data).unwrap_or(Value::Null);
                out["sentence"] = json!(format!("{title}: a table of {} rows (first {} shown).", data.tables[0].rows.len(), TABLE_ROWS.min(data.tables[0].rows.len())));
            } else {
                out["sentence"] = json!(sentence(&title, &r, unit.as_deref()));
            }
            out["verdict"] = json!(r.verdict);
            out["state"] = json!(if r.verdict == Verdict::Nodata && data.tables.is_empty() { "nodata" } else { "ok" });
            if r.verdict != Verdict::Nodata {
                out["typical"] = json!(r.typical);
                out["peak"] = json!(r.peak);
                out["peakAt"] = json!(iso(r.peak_at));
                out["latest"] = json!(r.latest);
            }
            super::judge::enrich(panel, data, span, &mut out);
        }
    }
    out
}

fn summary_of(panels: &[Value]) -> Value {
    let verdict = |p: &Value| p["verdict"].as_str().map(str::to_owned);
    let count = |f: &dyn Fn(&Value) -> bool| panels.iter().filter(|p| f(p)).count();
    json!({
        "total": panels.len(),
        "steady": count(&|p| matches!(verdict(p).as_deref(), Some("steady" | "state_ok"))),
        "watch": count(&|p| matches!(verdict(p).as_deref(), Some("spike" | "rising" | "near" | "over" | "state_bad" | "state_recovered"))),
        "nodata": count(&|p| verdict(p).as_deref() == Some("nodata")),
        "errors": count(&|p| !p["error"].is_null()),
        "unsupported": count(&|p| !p["unsupported"].is_null()),
        "zh": mixed_line(panels, true),
        "en": mixed_line(panels, false),
    })
}

/// "2 个无数据、1 个连接失败": what did not show numbers, by why, so an empty panel is never read as a healthy one.
fn mixed_line(panels: &[Value], zh: bool) -> Value {
    let count = |f: &dyn Fn(&Value) -> bool| panels.iter().filter(|p| f(p)).count();
    let kind = |p: &Value| p["errorKind"].as_str().map(str::to_owned);
    let parts = [
        (count(&|p| p["state"] == "nodata"), "个无数据", "with no data"),
        (count(&|p| p["state"] == "failed" && kind(p).as_deref() == Some("datasource_down")), "个连接失败", "connection failed"),
        (count(&|p| p["state"] == "failed" && kind(p).as_deref() == Some("datasource_auth")), "个数据源登录失败", "data source sign-in failed"),
        (count(&|p| p["state"] == "failed" && !matches!(kind(p).as_deref(), Some("datasource_down" | "datasource_auth"))), "个读取失败", "could not be read"),
    ];
    let said: Vec<String> = parts.iter().filter(|(n, ..)| *n > 0).map(|(n, z, e)| if zh { format!("{n} {z}") } else { format!("{n} {e}") }).collect();
    if said.is_empty() {
        Value::Null
    } else {
        json!(said.join(if zh { "、" } else { ", " }))
    }
}

#[derive(Default)]
pub struct ReadArgs<'a> {
    pub uid: &'a str,
    pub from: Option<&'a str>,
    pub to: Option<&'a str>,
    pub vars: Option<&'a Map<String, Value>>,
    pub panel_ids: Option<&'a [i64]>,
    /// The environment the panels should show: each panel then says what it queries and why it has nothing.
    pub env: Option<&'a str>,
    /// Every environment name configured in Penguin (Settings › 站点与环境), to spot a query fixed on another one.
    pub other_envs: &'a [String],
    /// With `env`, the site whose place's Grafana labels say whether each empty panel's data source covers it.
    pub site: Option<&'a str>,
    /// Every configured place (`coverage::places`): the one named (site + env), else the one the dashboard's own
    /// variables show (`coverage::place_of`).
    pub places: &'a [super::coverage::Place],
    /// The whole read's time (default `READ_LIMIT`; tests shorten it).
    pub limit: Option<Duration>,
}

/// `name="value"` (or `=~`, `!=`, `!~`) in a PromQL / LogQL expression.
/// An expression without its trailing `or vector(N)` / `or on() vector(N)`: that fill only draws N where nothing
/// matched, so read without it no match is no data, never a 0 (CP UAT 2026-11-29: 0% from no container).
pub fn without_fill(expr: &str) -> Option<String> {
    static RE: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r"(?is)\s+or\s+(?:on\s*\(\s*\)\s*)?vector\s*\(\s*[-+]?[0-9.]+\s*\)\s*$").expect("fill regex"));
    let m = RE.find(expr)?;
    Some(expr[..m.start()].to_owned()).filter(|bare| !bare.trim().is_empty())
}

fn has_fill(panel: &Value) -> bool {
    panel.get("targets").and_then(Value::as_array).into_iter().flatten().filter_map(|t| t.get("expr")?.as_str()).any(|e| without_fill(e).is_some())
}

/// Environment words a value is checked against: the configured environments, and PROD (named in dashboards'
/// defaults though not configured as a place here). Detection only, never a gate.
fn env_words(envs: &[String]) -> Vec<String> {
    let mut words = envs.to_vec();
    if !words.iter().any(|w| w.eq_ignore_ascii_case("prod")) {
        words.push("PROD".into());
    }
    words
}

fn matchers(expr: &str) -> Vec<(String, String, String)> {
    static RE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r#"([A-Za-z_][A-Za-z0-9_]*)\s*(=~|!~|!=|=)\s*"([^"]*)""#).expect("matcher regex"));
    RE.captures_iter(expr).map(|c| (c[1].to_owned(), c[2].to_owned(), c[3].to_owned())).collect()
}

/// What each query of a panel asks of which data source (variables resolved), each matcher marked `hardcoded` when the
/// panel's own text has a fixed value (no `$`); and the fixed values naming another configured environment than `env`.
/// Shortcut: only `expr` (Prometheus / Loki) is read, and only a value equal to an environment name (or one of its
/// `-`/`_` parts) counts; once each site × env names its Grafana labels, check those labels instead.
fn queried(panel: &Value, board: &Board, span: (i64, i64), env: &str, envs: &[String], chosen: &BTreeMap<String, Vec<String>>) -> (Value, Vec<Value>) {
    let envs = &env_words(envs);
    let raw: Vec<(String, String, String)> = panel.get("targets").and_then(Value::as_array).into_iter().flatten().filter_map(|t| t.get("expr")?.as_str()).flat_map(matchers).collect();
    let fixed = |l: &str, v: &str| raw.iter().any(|(rl, _, rv)| rl == l && rv == v && !rv.contains('$'));
    let mut list = Vec::new();
    if let read::PanelPlan::Query { queries } = plan_panel(panel, &board.resolved.values, &board.sources, (span.0 as f64, span.1 as f64), POINTS) {
        for q in &queries {
            let uid = q.get("datasource").and_then(|d| d.get("uid")).and_then(Value::as_str).unwrap_or_default();
            let name = board.sources.iter().find(|s| s.uid == uid).map_or_else(|| uid.to_owned(), |s| format!("{} ({uid})", s.name));
            let labels: Vec<Value> = q.get("expr").and_then(Value::as_str).map(matchers).unwrap_or_default().into_iter().map(|(l, op, v)| json!({ "label": l, "op": op, "value": v, "hardcoded": fixed(&l, &v) })).collect();
            list.push(json!({ "datasource": name, "labels": labels }));
        }
    }
    let is = |part: &str, name: &str| part.eq_ignore_ascii_case(name);
    let mut other = Vec::new();
    for (label, _, value) in raw.iter().filter(|(_, op, _)| !op.starts_with('!')) {
        // A value from a variable the caller did not choose is the dashboard's saved default: checked like a fixed one.
        let defaulted: Vec<String> = read::references(value).into_iter().filter(|n| !n.starts_with("__") && !chosen.contains_key(n) && board.resolved.values.contains_key(n)).collect();
        if value.contains('$') && (defaulted.is_empty() || read::references(value).iter().any(|n| chosen.contains_key(n))) {
            continue;
        }
        // A defaulted variable's own values (not the interpolated, escaped text: `(uat|prod)`, `a\\.b`).
        let raw_values: Vec<String> = if value.contains('$') { defaulted.iter().flat_map(|n| board.resolved.values[n].values.clone()).collect() } else { vec![value.clone()] };
        let value = if value.contains('$') { read::interpolate(value, &board.resolved.values) } else { value.clone() };
        let parts: Vec<&str> = raw_values.iter().flat_map(|v| v.split(['|', '-', '_', '.'])).filter(|p| !p.is_empty()).collect();
        if parts.iter().any(|p| is(p, env)) {
            continue;
        }
        if parts.iter().any(|p| envs.iter().any(|e| !is(e, env) && is(p, e))) {
            let mut found = json!({ "label": label, "value": value, "requested": env });
            if let Some(name) = defaulted.first() {
                found["variable"] = json!(name);
                found["variableValue"] = json!(board.resolved.values[name].values.join(","));
            }
            if !other.contains(&found) {
                other.push(found);
            }
        }
    }
    (json!(list), other)
}

/// The queries a panel sends (variables resolved), each naming its data source.
fn queries_of(panel: &Value, board: &Board, span: (i64, i64)) -> Vec<Map<String, Value>> {
    match plan_panel(panel, &board.resolved.values, &board.sources, (span.0 as f64, span.1 as f64), POINTS) {
        // As run: without a trailing `or vector(N)` fill (the extra re-checks too, or they bring the fake 0 back).
        read::PanelPlan::Query { mut queries } => {
            for q in &mut queries {
                if let Some(bare) = q.get("expr").and_then(Value::as_str).and_then(without_fill) {
                    q.insert("expr".into(), json!(bare));
                }
            }
            queries
        }
        _ => Vec::new(),
    }
}

/// Why a panel checked against an environment shows what it shows: `other_environment` (its query is fixed on
/// another one), `datasource_error`, `no_metrics` (the query ran, nothing matched), or none (it has numbers).
fn diagnose(summary: &mut Value, queried: Value, other: Vec<Value>) {
    let title = summary["title"].as_str().unwrap_or_default().to_owned();
    let diagnosis = if let Some(first) = other.iter().find(|o| o.get("variable").is_some()) {
        let (name, value, env) = (first["variable"].as_str().unwrap_or_default(), first["variableValue"].as_str().unwrap_or_default(), first["requested"].as_str().unwrap_or_default());
        summary["sentence"] = json!(format!("{title}：变量 {name} 没有指定，用的是仪表盘保存的 {name}={value}，不是 {env} 的，读到的是别的环境的数据：传 vars.{name} 指定 {env} 的值"));
        json!("other_environment")
    } else if let Some(first) = other.first() {
        summary["sentence"] = json!(format!(
            "{title}: this panel's query is fixed on {}=\"{}\", not {}: what it shows is another environment's.",
            first["label"].as_str().unwrap_or_default(),
            first["value"].as_str().unwrap_or_default(),
            first["requested"].as_str().unwrap_or_default()
        ));
        json!("other_environment")
    } else {
        match summary["state"].as_str() {
            Some("failed") if matches!(summary["errorKind"].as_str(), Some("query" | "datasource_auth" | "datasource_down")) => json!("datasource_error"),
            Some("nodata") => json!("no_metrics"),
            _ => Value::Null,
        }
    };
    summary["diagnosis"] = diagnosis;
    summary["queried"] = queried;
    summary["otherEnv"] = if other.is_empty() { Value::Null } else { json!(other) };
}

/// One more query where a panel's own misleads, from what is left of the budget: a pod count grouped by container
/// (#20: pods counted by pod, total and ready), and a `> 0` filter that hid a zero (#21: sampled or not).
async fn extra_reads(t: &Target, board: &Board, panels: &[Value], read: &mut [Value], span: (i64, i64), budget: &mut usize, until: tokio::time::Instant) {
    let (from, to) = (span.0.to_string(), span.1.to_string());
    // All of them within 20 seconds, so the panels already read are never lost to the tool's own time limit.
    let deadline = until.min(tokio::time::Instant::now() + Duration::from_secs(20));
    for (summary, panel) in read.iter_mut().zip(panels) {
        let planned = queries_of(panel, board, span);
        let (queries, pods) = match summary["state"].as_str() {
            Some("ok") => match super::judge::pod_count_queries(panel, &planned) {
                Some(q) => (q, true),
                None => continue,
            },
            Some("nodata") => match super::judge::zero_check_queries(&planned) {
                Some(q) => (q, false),
                None => continue,
            },
            _ => continue,
        };
        if queries.len() > *budget {
            continue;
        }
        *budget -= queries.len();
        let Ok(Ok(answer)) = tokio::time::timeout_at(deadline, query_with(t, &from, &to, &queries, &board.sources, MAX_ANSWER)).await else { continue };
        let data = read_frames(answer.get("results"));
        if pods {
            super::judge::apply_pod_counts(summary, &data, span);
        } else {
            super::judge::apply_zero_check(summary, &data);
        }
    }
}

/// `grafana_dashboard_read`.
pub async fn dashboard_read(t: &Target, a: &ReadArgs<'_>) -> Result<Value, BridgeError> {
    check_uid("uid", a.uid)?;
    let span = window(a.from, a.to)?;
    let chosen = chosen_of(a.vars)?;
    // One clock: the board and its variables, then the panels, the extra checks and coverage, each by its share.
    let limit = a.limit.unwrap_or(READ_LIMIT);
    let start = tokio::time::Instant::now();
    let by = |share: f64| start + limit.mul_f64(share);
    let board = tokio::time::timeout_at(by(0.3), open_board(t, a.uid, &chosen, span)).await.map_err(|_| {
        BridgeError::new("TIMEOUT", "仪表盘和它的变量没能及时读完：稍后再试，或用 vars 直接给出变量的值", "The dashboard and its variables were not read in time: retry, or give the variables' values in vars", true)
    })??;
    let (panels, truncated) = board.panels(a.panel_ids, MAX_PANELS)?;
    let mut budget = MAX_PANEL_QUERIES;
    let outcomes = run_panels_until(t, &board, &panels, span, &mut budget, by(0.8)).await;
    let mut read: Vec<Value> = panels.iter().zip(&outcomes).map(|(p, o)| panel_summary(p, o, board.link(&t.base, span, Some(p)), span)).collect();
    super::judge::across(&mut read);
    extra_reads(t, &board, &panels, &mut read, span, &mut budget, by(0.9)).await;
    for (summary, panel) in read.iter_mut().zip(&panels) {
        if summary["state"] == json!("nodata") && has_fill(panel) {
            summary["fill"] = json!({
                "zh": "没有匹配到指标：面板公式在没有数据时会显示 0（or vector(0)），那个 0 不是真实数据，这里按无数据算",
                "en": "No matching metrics: the panel's formula shows 0 when nothing matches (or vector(0)); that 0 is not data, read as no data here",
            });
        }
    }
    let mut defaults: BTreeMap<String, String> = BTreeMap::new();
    if let Some(env) = a.env {
        for (summary, panel) in read.iter_mut().zip(&panels) {
            let (q, other) = queried(panel, &board, span, env, a.other_envs, &chosen);
            for o in &other {
                if let (Some(name), Some(value)) = (o["variable"].as_str(), o["variableValue"].as_str()) {
                    defaults.insert(name.to_owned(), value.to_owned());
                }
            }
            diagnose(summary, q, other);
        }
    }
    let defaults = match (a.env, defaults.is_empty()) {
        (Some(env), false) => {
            let list = defaults.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("、");
            json!({
                "variables": defaults,
                "zh": format!("这些变量没有指定，用的是仪表盘保存的值，看起来不是 {env} 的：{list}。读到的是别的环境的数据；请在 vars 里指定 {env} 的值再读"),
                "en": format!("These variables were not given and kept the dashboard's saved values, which look like another environment than {env}: {list}. Pass {env}'s values in vars and read again"),
            })
        }
        _ => Value::Null,
    };
    let budget_spent = outcomes.iter().any(|o| matches!(o, Outcome::Unsupported(w) if w.contains("budget")));
    let named = match (a.site, a.env) {
        (Some(site), Some(env)) => a.places.iter().find(|p| p.site.eq_ignore_ascii_case(site) && p.env.eq_ignore_ascii_case(env)),
        _ => None,
    };
    let shown: BTreeMap<String, Vec<String>> = board.resolved.values.iter().map(|(k, e)| (k.clone(), e.values.clone())).collect();
    let coverage = match named.or_else(|| super::coverage::place_of(&shown, a.places)) {
        Some(place) => {
            let asked: Vec<Vec<Map<String, Value>>> = panels.iter().map(|p| queries_of(p, &board, span)).collect();
            let checked = tokio::time::timeout_at(by(1.0), super::coverage::for_panels(t, place, &board.sources, &asked, &mut read, span)).await;
            checked.unwrap_or_else(|_| json!({ "state": "unknown", "zh": "数据源覆盖没能及时查完：不知道没数据的面板是否覆盖这个环境", "en": "Coverage was not checked in time: whether the empty panels cover this place is not known" }))
        }
        None => Value::Null,
    };
    Ok(json!({
        "coverage": coverage,
        "defaults": defaults,
        "dashboard": { "uid": board.uid, "title": board.title, "folder": board.folder, "link": board.link(&t.base, span, None) },
        "window": window_json(span, &[a.from, a.to]),
        "variables": board.variables(),
        "summary": summary_of(&read),
        "memory": super::judge::memory_line(&read),
        "completeness": super::judge::completeness(&read, &panels, truncated),
        "truncated": truncated || budget_spent || read.iter().any(|p| p["series_truncated"] == json!(true)),
        "panels": read,
    }))
}

// --- two windows ----------------------------------------------------------------------------------------

fn reading_json(r: &Reading) -> Value {
    if r.verdict == Verdict::Nodata {
        return json!({ "verdict": "nodata" });
    }
    json!({ "verdict": r.verdict, "typical": r.typical, "peak": r.peak, "latest": r.latest })
}

fn delta(base: Option<f64>, now: Option<f64>) -> Value {
    match (base, now) {
        (Some(b), Some(n)) => json!({ "absolute": n - b, "percent": if b == 0.0 { Value::Null } else { json!(((n - b) / b.abs()) * 100.0) } }),
        _ => Value::Null,
    }
}

fn has_data(r: &Reading) -> Option<&Reading> {
    (r.verdict != Verdict::Nodata).then_some(r)
}

fn compare_panel(panel: &Value, base: &Outcome, now: &Outcome, spans: ((i64, i64), (i64, i64)), offset: usize) -> Value {
    let mut out = json!({ "id": panel.get("id").cloned().unwrap_or(Value::Null), "title": title_of(panel), "unit": unit_of(panel) });
    let (b, n) = match (base, now) {
        (Outcome::Data(b), Outcome::Data(n)) => (b, n),
        (Outcome::Unsupported(why), _) | (_, Outcome::Unsupported(why)) => {
            out["unsupported"] = json!(why);
            return out;
        }
        (Outcome::Error(_, e), _) | (_, Outcome::Error(_, e)) => {
            out["error"] = json!(e);
            return out;
        }
    };
    let limit = limit_of(panel);
    let (vb, vn) = (super::judge::verdict_of(panel, b, spans.0), super::judge::verdict_of(panel, n, spans.1));
    out["verdict"] = json!({ "baseline": vb, "current": vn, "changed": vb != vn });
    // A series is its query and its name: two targets of one pod (restarts in the last hour, in all) stay apart.
    let key = |s: &Series| (s.ref_id.clone(), s.name.clone());
    let mut keys: Vec<(String, String)> = n.series.iter().map(key).collect();
    for s in &b.series {
        if !keys.contains(&key(s)) {
            keys.push(key(s));
        }
    }
    let find = |list: &'_ [Series], k: &(String, String)| list.iter().find(|s| key(s) == *k).cloned();
    let has = |list: &[Series], k: &(String, String)| list.iter().any(|s| key(s) == *k && s.values.iter().any(Option::is_some));
    let came: Vec<String> = keys.iter().filter(|k| has(&n.series, k) && !has(&b.series, k)).map(|k| short(&k.1, 200)).collect();
    let went: Vec<String> = keys.iter().filter(|k| has(&b.series, k) && !has(&n.series, k)).map(|k| short(&k.1, 200)).collect();
    let series: Vec<Value> = keys
        .iter()
        .skip(offset)
        .take(MAX_SERIES_COMPARED)
        .map(|k| {
            let (sb, sn) = (find(&b.series, k), find(&n.series, k));
            let (rb, rn) = (sb.as_ref().map(|s| read_panel(std::slice::from_ref(s), limit)), sn.as_ref().map(|s| read_panel(std::slice::from_ref(s), limit)));
            let pick = |r: &Option<Reading>, f: fn(&Reading) -> f64| r.as_ref().and_then(has_data).map(f);
            // "Now" is the last sample only when it is current: a stale one is 无数据, the history still compared.
            let (cb, cn) = (sb.as_ref().and_then(|s| super::judge::current(s, spans.0)), sn.as_ref().and_then(|s| super::judge::current(s, spans.1)));
            let mut row = json!({
                "name": short(&k.1, 200),
                "query": k.0,
                "baseline": rb.as_ref().map(reading_json),
                "current": rn.as_ref().map(reading_json),
                "baseline_last_sample": sb.as_ref().and_then(super::judge::last_sample_myt),
                "current_last_sample": sn.as_ref().and_then(super::judge::last_sample_myt),
                "typical_delta": delta(pick(&rb, |r| r.typical), pick(&rn, |r| r.typical)),
                "peak_delta": delta(pick(&rb, |r| r.peak), pick(&rn, |r| r.peak)),
                "latest_delta": delta(cb, cn),
            });
            for (side, value, s) in [("baseline", cb, &sb), ("current", cn, &sn)] {
                if value.is_none() {
                    row[format!("{side}_now")] = json!(match s.as_ref().and_then(super::judge::last_sample_myt) {
                        Some(at) => format!("无数据（最后采样 {at}）"),
                        None => "无数据".to_owned(),
                    });
                    if let Some(r) = row[side].as_object_mut() {
                        r.insert("latest".into(), Value::Null);
                    }
                }
            }
            row
        })
        .collect();
    out["series_total"] = json!(keys.len());
    out["series_offset"] = json!(offset);
    out["series_shown"] = json!(series.len());
    out["series_came"] = json!(came);
    out["series_went"] = json!(went);
    out["series"] = json!(series);
    out
}

pub struct CompareArgs<'a> {
    pub uid: &'a str,
    pub baseline: (&'a str, &'a str),
    pub current: (&'a str, &'a str),
    pub vars: Option<&'a Map<String, Value>>,
    pub panel_ids: Option<&'a [i64]>,
    /// The page of series per panel (the `next_series_offset` of the previous answer); 0 first.
    pub series_offset: usize,
}

/// `grafana_compare`: the variables are resolved once (over the current window) and used for both windows; the
/// query budget is shared between them.
pub async fn compare(t: &Target, a: &CompareArgs<'_>) -> Result<Value, BridgeError> {
    check_uid("uid", a.uid)?;
    let base = window(Some(a.baseline.0), Some(a.baseline.1))?;
    let now = window(Some(a.current.0), Some(a.current.1))?;
    let chosen = chosen_of(a.vars)?;
    let board = open_board(t, a.uid, &chosen, now).await?;
    let (panels, truncated) = board.panels(a.panel_ids, MAX_PANELS / 2)?;
    let mut budget = MAX_PANEL_QUERIES / 2;
    let current = run_panels(t, &board, &panels, now, &mut budget).await;
    let mut budget = MAX_PANEL_QUERIES / 2;
    let baseline = run_panels(t, &board, &panels, base, &mut budget).await;
    let rows: Vec<Value> = panels.iter().zip(baseline.iter().zip(&current)).map(|(p, (b, n))| compare_panel(p, b, n, (base, now), a.series_offset)).collect();
    let changed = rows.iter().filter(|r| r.pointer("/verdict/changed") == Some(&json!(true))).count();
    let sum = |key: &str| rows.iter().filter_map(|r| r[key].as_u64()).sum::<u64>() as usize;
    let came_or_went: usize = rows.iter().map(|r| r["series_came"].as_array().map_or(0, Vec::len) + r["series_went"].as_array().map_or(0, Vec::len)).sum();
    let more = rows.iter().any(|r| r["series_total"].as_u64().unwrap_or(0) as usize > a.series_offset + r["series_shown"].as_u64().unwrap_or(0) as usize);
    let complete = super::judge::completeness(&rows, &panels, truncated);
    let shown = sum("series_shown");
    Ok(json!({
        "dashboard": { "uid": board.uid, "title": board.title, "folder": board.folder },
        "baseline": with_link(window_json(base, &[Some(a.baseline.0), Some(a.baseline.1)]), board.link(&t.base, base, None)),
        "current": with_link(window_json(now, &[Some(a.current.0), Some(a.current.1)]), board.link(&t.base, now, None)),
        "variables": board.variables(),
        "changed": changed,
        "series_came_or_went": came_or_went,
        "summary": super::judge::compare_summary(changed, came_or_went, shown, sum("series_total"), &complete, more),
        "completeness": complete,
        "next_series_offset": more.then_some(a.series_offset + MAX_SERIES_COMPARED),
        "truncated": truncated || more || complete["complete"] != json!(true),
        "panels": rows,
    }))
}

// --- alerts -----------------------------------------------------------------------------------------------

fn started_ms(a: &Alert) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(&a.starts_at).ok().map(|d| d.timestamp_millis())
}

fn rank(severity: &str) -> u8 {
    match severity {
        "critical" => 0,
        "warning" => 1,
        "other" => 2,
        _ => 3,
    }
}

/// Grafana's own "the data source failed / returned nothing" alerts: the monitoring is broken, not the service.
fn monitoring_broken(a: &Alert) -> bool {
    matches!(a.alertname.as_str(), "DatasourceError" | "DatasourceNoData")
}

/// `grafana_alert_summary`: firing alerts folded by rule; `new_within_hours` tells new from ongoing (by startsAt).
pub fn fold_alerts(all: &[Alert], now: i64, new_within_hours: u32, cursor: usize) -> Value {
    let window_ms = i64::from(new_within_hours) * 3_600_000;
    let mut groups: BTreeMap<String, Vec<&Alert>> = BTreeMap::new();
    for a in all {
        let key = a.rule_uid.clone().unwrap_or_else(|| format!("{}\u{0}{}", a.folder.as_deref().unwrap_or(""), a.name));
        groups.entry(key).or_default().push(a);
    }
    let mut firing = Vec::new();
    let mut silenced = Vec::new();
    let mut totals: BTreeMap<&'static str, usize> = BTreeMap::new();
    for list in groups.values() {
        let first = list[0];
        let severity = read::severity_of(first.severity.as_deref());
        let starts: Vec<i64> = list.iter().filter_map(|a| started_ms(a)).collect();
        let oldest = starts.iter().min().copied();
        let newest = starts.iter().max().copied();
        let is_new = newest.is_some_and(|n| now - n <= window_ms);
        let broken = list.iter().all(|a| monitoring_broken(a));
        let all_silenced = list.iter().all(|a| a.silenced);
        let instances = list.len();
        let error = list.iter().find_map(|a| a.error.clone()).map(|e| short(&e, 300));
        let summary = list.iter().find_map(|a| a.summary.clone()).map(|s| short(&s, 300));
        let since = oldest.map(|o| iso(o as f64).unwrap_or_default());
        let what = if broken {
            format!("monitoring broken: the data source behind \"{}\" failed or returned nothing ({}), not a service incident", first.name, if is_new { "new" } else { "stale" })
        } else {
            summary.clone().unwrap_or_else(|| first.name.clone())
        };
        let sentence = format!(
            "{} {} alert \"{}\"{}: {} instance{} firing since {}{}. {}",
            if is_new { "New" } else { "Ongoing" },
            severity,
            short(&first.name, 200),
            first.folder.as_deref().map(|f| format!(" in {}", short(f, 100))).unwrap_or_default(),
            instances,
            if instances == 1 { "" } else { "s" },
            since.as_deref().unwrap_or("an unknown time"),
            if all_silenced { " (silenced)" } else { "" },
            what
        );
        let row = json!({
            "name": short(&first.name, 200),
            "folder": first.folder,
            "severity": severity,
            "severity_raw": first.severity,
            "instances": instances,
            "new": is_new,
            "since": since,
            "latest_start": newest.and_then(|n| iso(n as f64)),
            "kind": if broken { "monitoring_broken" } else { "incident" },
            "dashboardUid": first.dashboard_uid,
            "panelId": first.panel_id,
            "ruleUid": first.rule_uid,
            "summary": summary,
            "error": error,
            "sentence": sentence,
        });
        if all_silenced {
            silenced.push(row);
        } else {
            *totals.entry(severity).or_default() += instances;
            firing.push(row);
        }
    }
    let key = |r: &Value| (r["kind"] != json!("incident"), rank(r["severity"].as_str().unwrap_or("")), !r["new"].as_bool().unwrap_or(false), std::cmp::Reverse(r["latest_start"].as_str().unwrap_or("").to_owned()));
    firing.sort_by_key(key);
    silenced.sort_by_key(key);
    let total = firing.len();
    let page: Vec<Value> = firing.into_iter().skip(cursor).take(MAX_ALERT_GROUPS).collect();
    let next = cursor + page.len();
    let silenced_total = silenced.len();
    let mut out = json!({
        "firing_instances": totals.values().sum::<usize>(),
        "by_severity": totals,
        "groups_total": total,
        "new_groups": page.iter().filter(|r| r["new"] == json!(true)).count(),
        "groups": page,
        "silenced": silenced.into_iter().take(MAX_ALERT_GROUPS).collect::<Vec<_>>(),
        "silenced_total": silenced_total,
        "next_cursor": (next < total).then(|| next.to_string()),
        "truncated": next < total || silenced_total > MAX_ALERT_GROUPS,
    });
    if total == 0 && silenced_total == 0 {
        // Nothing found under these conditions: not "no incident".
        out["none_found"] = json!({ "zh": "当前条件未找到告警", "en": "no alert found for these conditions", "conditions": { "state": "firing (active, in Grafana's alertmanager)", "new_within_hours": new_within_hours } });
    }
    out
}

pub async fn alert_summary(t: &Target, new_within_hours: Option<u32>, cursor: Option<&str>) -> Result<Value, BridgeError> {
    let hours = new_within_hours.unwrap_or(24);
    if !(1..=720).contains(&hours) {
        return Err(BridgeError::invalid("new_within_hours is 1-720"));
    }
    let cursor: usize = cursor.map(|c| c.parse().map_err(|_| BridgeError::invalid("cursor is the next_cursor of the previous answer"))).transpose()?.unwrap_or(0);
    Ok(fold_alerts(&alerts(t).await?, now_ms(), hours, cursor))
}

// --- finding panels ---------------------------------------------------------------------------------------

fn mentions(text: &str, term: &str) -> bool {
    text.to_lowercase().contains(term)
}

/// `grafana_find_panels`: dashboards whose title has `term` (Grafana's search), and the panels whose title or query
/// mentions it, read from those dashboards first and then the others (Grafana's search sees dashboard names only:
/// CP UAT 2026-11-29 a metric name scanned 0 dashboards), `MAX_FIND_DASHBOARDS` in all. It says what it searched.
pub async fn find_panels(t: &Target, term: &str, limit: Option<u32>) -> Result<Value, BridgeError> {
    let term = term.trim();
    if term.is_empty() || term.len() > 128 || term.chars().any(char::is_control) {
        return Err(BridgeError::invalid("term is 1-128 characters on one line"));
    }
    let limit = limit.unwrap_or(20).clamp(1, 20) as usize;
    let lower = term.to_lowercase();
    let (hits, every) = tokio::try_join!(search(t, Some(term), Some(100)), search(t, None, None))?;
    let fetched: Vec<_> = hits.iter().chain(every.iter().filter(|e| !hits.iter().any(|h| h.uid == e.uid))).take(MAX_FIND_DASHBOARDS).collect();
    let all = hits.len() + every.iter().filter(|e| !hits.iter().any(|h| h.uid == e.uid)).count();
    let uids: Vec<String> = fetched.iter().map(|h| h.uid.clone()).collect();
    let boards: Vec<Result<Value, BridgeError>> = stream::iter(uids).map(|uid| async move { dashboard(t, &uid).await }).buffered(PARALLEL).collect().await;
    let mut panels = Vec::new();
    let mut matched_total = 0;
    let mut panels_scanned = 0;
    let failed = boards.iter().filter(|b| b.is_err()).count();
    for (hit, board) in fetched.iter().zip(boards) {
        let Ok(board) = board else { continue };
        for panel in panels_of(&board["dashboard"]) {
            panels_scanned += 1;
            let title = title_of(&panel);
            let mut why: Vec<String> = Vec::new();
            if mentions(&title, &lower) {
                why.push("title".into());
            }
            for target in panel.get("targets").and_then(Value::as_array).into_iter().flatten() {
                for field in ["expr", "expression", "query"] {
                    if target.get(field).and_then(Value::as_str).is_some_and(|q| mentions(q, &lower)) {
                        why.push(format!("{field} of query {}", target.get("refId").and_then(Value::as_str).unwrap_or("?")));
                    }
                }
            }
            if why.is_empty() {
                continue;
            }
            matched_total += 1;
            if panels.len() < limit {
                let link = {
                    let mut url = crate::ops::http::join(&t.base, &["d", &hit.uid]);
                    url.query_pairs_mut().append_pair("viewPanel", &panel.get("id").map(Value::to_string).unwrap_or_default());
                    url.to_string()
                };
                panels.push(json!({ "uid": hit.uid, "dashboard": short(&hit.title, 200), "panel_id": panel.get("id"), "title": title, "type": panel.get("type"), "why": why, "link": link }));
            }
        }
    }
    Ok(json!({
        "dashboards": hits.iter().take(limit).map(|h| json!({ "uid": h.uid, "title": h.title, "folder": h.folder_title })).collect::<Vec<_>>(),
        "dashboards_total": hits.len(),
        "dashboards_scanned": fetched.len() - failed,
        "dashboards_failed": failed,
        "panels": panels,
        "panels_total": matched_total,
        "truncated": matched_total > limit || all > MAX_FIND_DASHBOARDS,
        "searched": searched(fetched.len() - failed, panels_scanned, all),
    }))
}

/// What a panel search looked through, so "nothing found" is never read past what was searched.
fn searched(dashboards: usize, panels: usize, all: usize) -> Value {
    let only_names = dashboards == 0;
    json!({
        "fields": ["dashboard title", "panel title", "expr", "expression", "query"],
        "dashboards_scanned": dashboards,
        "dashboards_listed": all,
        "panels_scanned": panels,
        "only_dashboard_names": only_names,
        "zh": if only_names { "只查了仪表盘名称，没有读到任何仪表盘的面板".to_owned() } else { format!("查了 {dashboards} 个仪表盘（共 {all} 个）的 {panels} 个面板：仪表盘名、面板标题和查询语句") },
        "en": if only_names { "Only dashboard names were searched; no dashboard's panels could be read".to_owned() } else { format!("Searched {panels} panels of {dashboards} dashboards (of {all}): dashboard names, panel titles and queries") },
    })
}

// --- one dashboard's catalog ----------------------------------------------------------------------------

const MAX_CATALOG_PANELS: u32 = 100;
const EXPR_CHARS: usize = 500;

/// A data source as a panel or target names it: `{uid, type}`, or a bare name / uid string (older dashboards).
fn source_of(v: Option<&Value>) -> Value {
    match v {
        Some(Value::Object(ds)) => json!({ "uid": ds.get("uid"), "type": ds.get("type") }),
        Some(Value::String(s)) => json!({ "uid": s }),
        _ => Value::Null,
    }
}

/// `grafana_panels`: one dashboard's panels and variables as it is saved, no query run, `limit` panels a page.
pub async fn panels(t: &Target, uid: &str, cursor: Option<&str>, limit: Option<u32>) -> Result<Value, BridgeError> {
    let start: usize = cursor.map(|c| c.parse().map_err(|_| BridgeError::invalid("cursor is the next_cursor of the previous page"))).transpose()?.unwrap_or(0);
    let limit = limit.unwrap_or(50).clamp(1, MAX_CATALOG_PANELS) as usize;
    let board = dashboard(t, uid).await?;
    let all = panels_of(&board["dashboard"]);
    let page: Vec<Value> = all
        .iter()
        .skip(start)
        .take(limit)
        .map(|p| {
            let targets: Vec<Value> = p
                .get("targets")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|q| {
                    let expr = ["expr", "expression", "query", "rawSql"].iter().find_map(|k| q.get(*k).and_then(Value::as_str)).unwrap_or("");
                    let mut target = json!({ "refId": q.get("refId"), "datasource": source_of(q.get("datasource")), "expr": short(expr, EXPR_CHARS), "hide": q.get("hide").and_then(Value::as_bool).unwrap_or(false) });
                    // An Aliyun SLS target needs its logstore (and project) to run again through grafana_query.
                    for key in ["logstore", "project"] {
                        if let Some(v) = q.get(key).and_then(Value::as_str) {
                            target[key] = json!(short(v, EXPR_CHARS));
                        }
                    }
                    target
                })
                .collect();
            json!({ "id": p.get("id"), "title": title_of(p), "type": p.get("type"), "datasource": source_of(p.get("datasource")), "targets": targets })
        })
        .collect();
    let variables: Vec<Value> = read::read_variables(&board["dashboard"])
        .into_iter()
        .map(|v| {
            json!({
                "name": v.name,
                "label": v.label,
                "type": v.kind,
                "current": v.saved,
                "query": short(&v.query, EXPR_CHARS),
                "datasourceUid": v.datasource_uid,
                "multi": v.multi,
                "includeAll": v.include_all,
                "options": v.options.iter().take(20).map(|o| &o.value).collect::<Vec<_>>(),
            })
        })
        .collect();
    let next = start + page.len();
    Ok(json!({
        "uid": uid,
        "title": board["dashboard"].get("title"),
        "folder": board.get("folderTitle"),
        "variables": variables,
        "panels": page,
        "panels_total": all.len(),
        "next_cursor": (next < all.len()).then(|| next.to_string()),
    }))
}
