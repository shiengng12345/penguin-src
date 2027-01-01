//! What a Grafana dashboard says, worked out in Rust for the AI tools: the same rules the Grafana page runs in
//! TypeScript (`src/workbench/vault/grafana/grafanaVars.ts`, `grafanaRead.ts`, `grafanaWords.ts`, `grafanaPlan.ts`),
//! ported one function for one function. Both sides are held to the same golden fixtures
//! (`testdata/golden/*.json`, checked by `tests.rs` here and by `grafanaParity.test.ts`), so the page and the AI
//! cannot drift apart. Pure: what to fetch is asked through `LabelSource`, nothing else leaves.
//!
//! Known difference: a variable's `regex` is a JavaScript pattern; Rust's `regex` has no look-around or
//! back-references, so such a pattern keeps every option here (as a pattern JavaScript cannot compile does there).
use std::collections::{BTreeMap, BTreeSet};
use std::sync::LazyLock;

use async_trait::async_trait;
use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use super::DataSource;
use crate::ai_bridge::BridgeError;

pub const ALL: &str = "$__all";
pub const EXPRESSION: &str = "__expr__";
const MIXED: &str = "-- Mixed --";
/// The panel types the page draws; others are named with "open in the browser".
pub const DRAWN: &[&str] = &["timeseries", "graph", "stat", "gauge", "bargauge", "table"];
/// The data source types `grafana::query` runs (`grafana::QUERY_TYPES`).
pub const QUERIED: &[&str] = super::QUERY_TYPES;

// --- JavaScript's own conversions -------------------------------------------------------------------

/// `String(n)` for the numbers dashboards hold.
fn js_number_text(n: f64) -> String {
    if n == 0.0 {
        "0".to_owned()
    } else if n.fract() == 0.0 && n.abs() < 1e21 {
        format!("{n:.0}")
    } else {
        n.to_string()
    }
}

/// `text()` of grafanaVars.ts: a string as is, a number written out, anything else empty.
fn text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Number(n)) => n.as_f64().map(js_number_text).unwrap_or_default(),
        _ => String::new(),
    }
}

fn non_empty(s: String) -> Option<String> {
    Some(s).filter(|s| !s.is_empty())
}

/// `Number(x)`.
fn js_number(v: &Value) -> f64 {
    match v {
        Value::Number(n) => n.as_f64().unwrap_or(f64::NAN),
        Value::Bool(b) => f64::from(u8::from(*b)),
        Value::Null => 0.0,
        Value::String(s) if s.trim().is_empty() => 0.0,
        Value::String(s) => s.trim().parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

// --- variables (grafanaVars.ts) ---------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct VarOption {
    pub text: String,
    pub value: String,
}

impl VarOption {
    fn same(value: &str) -> VarOption {
        VarOption { text: value.to_owned(), value: value.to_owned() }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct GrafanaVar {
    pub name: String,
    pub label: String,
    #[serde(rename = "type")]
    pub kind: String,
    pub query: String,
    pub datasource_uid: Option<String>,
    pub regex: Option<String>,
    pub multi: bool,
    pub include_all: bool,
    pub all_value: Option<String>,
    pub hidden: bool,
    pub saved: Vec<String>,
    pub options: Vec<VarOption>,
}

/// Splits `a, b, Mongos : s-` into options; `\,` keeps a comma; `text : value` names a value.
pub fn custom_options(query: &str) -> Vec<VarOption> {
    let mut parts = Vec::new();
    let mut current = String::new();
    let mut chars = query.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\\' && chars.peek() == Some(&',') {
            current.push(',');
            chars.next();
        } else if c == ',' {
            parts.push(std::mem::take(&mut current));
        } else {
            current.push(c);
        }
    }
    parts.push(current);
    parts
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .map(|part| match part.find(" : ") {
            None => VarOption::same(part),
            Some(at) => VarOption { text: part[..at].trim().to_owned(), value: part[at + 3..].trim().to_owned() },
        })
        .collect()
}

pub fn read_variables(dashboard: &Value) -> Vec<GrafanaVar> {
    let list = dashboard.pointer("/templating/list").and_then(Value::as_array).cloned().unwrap_or_default();
    list.iter()
        .filter_map(|v| {
            let v = v.as_object()?;
            let name = text(v.get("name"));
            if name.is_empty() {
                return None;
            }
            let kind = text(v.get("type"));
            let query = match v.get("query") {
                Some(Value::Object(q)) => text(q.get("query")),
                Some(Value::Array(_)) => String::new(),
                other => text(other),
            };
            let datasource_uid = match v.get("datasource") {
                Some(Value::String(s)) => Some(s.clone()),
                Some(Value::Object(ds)) => non_empty(text(ds.get("uid"))),
                _ => None,
            };
            let saved = match v.get("current").and_then(|c| c.get("value")) {
                Some(Value::Array(items)) => items.iter().map(|i| text(Some(i))).collect(),
                None | Some(Value::Null) => Vec::new(),
                Some(one) => vec![text(Some(one))],
            };
            let options = match kind.as_str() {
                "custom" | "interval" => custom_options(&query),
                "constant" | "textbox" => vec![VarOption::same(&query)],
                _ => Vec::new(),
            };
            Some(GrafanaVar {
                label: non_empty(text(v.get("label"))).unwrap_or_else(|| name.clone()),
                name,
                kind,
                query,
                datasource_uid,
                regex: non_empty(text(v.get("regex"))),
                multi: v.get("multi") == Some(&Value::Bool(true)),
                include_all: v.get("includeAll") == Some(&Value::Bool(true)),
                all_value: non_empty(text(v.get("allValue"))),
                hidden: v.get("hide").and_then(Value::as_f64) == Some(2.0),
                saved,
                options,
            })
        })
        .collect()
}

static REF: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\$\{([A-Za-z0-9_]+)(?::[^}]*)?\}|\[\[([A-Za-z0-9_]+)(?::[^\]]*)?\]\]|\$([A-Za-z0-9_]+)").expect("REF"));
static FORMAT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r":([A-Za-z0-9_]+)[}\]]$").expect("FORMAT"));

fn ref_name<'a>(c: &regex::Captures<'a>) -> &'a str {
    c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3)).map(|m| m.as_str()).unwrap_or("")
}

/// The variable names `source` refers to (`$x`, `${x}`, `${x:fmt}`, `[[x]]`), Grafana's own `$__…` aside.
pub fn references(source: &str) -> Vec<String> {
    let mut found: Vec<String> = Vec::new();
    for c in REF.captures_iter(source) {
        let name = ref_name(&c);
        if !name.is_empty() && !name.starts_with("__") && !found.iter().any(|f| f == name) {
            found.push(name.to_owned());
        }
    }
    found
}

/// Resolving order: each variable after the ones its query or datasource uses. A cycle is returned, not resolved.
pub fn resolve_order(vars: &[GrafanaVar]) -> (Vec<GrafanaVar>, Vec<String>) {
    let names: BTreeSet<&str> = vars.iter().map(|v| v.name.as_str()).collect();
    let needs: BTreeMap<&str, Vec<String>> = vars
        .iter()
        .map(|v| {
            let used = references(&format!("{} {}", v.query, v.datasource_uid.as_deref().unwrap_or("")));
            (v.name.as_str(), used.into_iter().filter(|n| names.contains(n.as_str()) && *n != v.name).collect())
        })
        .collect();
    let mut order: Vec<GrafanaVar> = Vec::new();
    let mut done: BTreeSet<String> = BTreeSet::new();
    let mut progressed = true;
    while progressed {
        progressed = false;
        for v in vars {
            if done.contains(&v.name) || !needs.get(v.name.as_str()).is_none_or(|n| n.iter().all(|x| done.contains(x))) {
                continue;
            }
            order.push(v.clone());
            done.insert(v.name.clone());
            progressed = true;
        }
    }
    let cyclic = vars.iter().filter(|v| !done.contains(&v.name)).map(|v| v.name.clone()).collect();
    (order, cyclic)
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct LabelValuesQuery {
    #[serde(rename = "match")]
    pub matches: Option<String>,
    pub label: String,
}

static LABEL_VALUES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^\s*label_values\s*\(\s*(.*)\)\s*$").expect("LABEL_VALUES"));
static LABEL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z_][A-Za-z0-9_]*$").expect("LABEL"));

/// `label_values(metric{…}, label)` or `label_values(label)`: the series match and the label to list.
pub fn parse_label_values(query: &str) -> Option<LabelValuesQuery> {
    let inner = LABEL_VALUES.captures(query)?.get(1)?.as_str();
    // The label is after the last comma outside braces.
    let mut depth = 0i64;
    let mut cut: Option<usize> = None;
    for (i, c) in inner.char_indices() {
        match c {
            '{' => depth += 1,
            '}' => depth -= 1,
            ',' if depth == 0 => cut = Some(i),
            _ => {}
        }
    }
    let label = match cut {
        None => inner.trim(),
        Some(at) => inner[at + 1..].trim(),
    };
    let matches = cut.map(|at| inner[..at].trim().to_owned()).filter(|m| !m.is_empty());
    LABEL.is_match(label).then(|| LabelValuesQuery { matches, label: label.to_owned() })
}

static SLASHED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^/(.*)/([gimsuy]*)$").expect("SLASHED"));

/// A JavaScript pattern (`/…/flags` or bare) as a Rust one; `None` when Rust cannot compile it.
fn js_regex(regex: &str) -> Option<Regex> {
    let trimmed = regex.trim();
    let (pattern, flags) = match SLASHED.captures(trimmed) {
        Some(c) => (c.get(1).map_or("", |m| m.as_str()).to_owned(), c.get(2).map_or("", |m| m.as_str()).replace('g', "")),
        None => (regex.to_owned(), String::new()),
    };
    let mut prefix = String::new();
    for flag in ['i', 'm', 's'] {
        if flags.contains(flag) {
            prefix.push(flag);
        }
    }
    let full = if prefix.is_empty() { pattern } else { format!("(?{prefix}){pattern}") };
    Regex::new(&full).ok()
}

/// A variable's `regex` (`/^gateway-singapore/`, flags allowed) applied to option values; a named group `text` /
/// `value` picks them out as Grafana does. A bad pattern keeps every option.
pub fn apply_regex(options: &[VarOption], regex: Option<&str>) -> Vec<VarOption> {
    let Some(regex) = regex.filter(|r| !r.is_empty()) else { return options.to_vec() };
    let Some(pattern) = js_regex(regex) else { return options.to_vec() };
    options
        .iter()
        .filter_map(|option| {
            let found = pattern.captures(&option.value)?;
            let text_g = found.name("text").map(|m| m.as_str());
            let value_g = found.name("value").map(|m| m.as_str());
            if text_g.is_some_and(|t| !t.is_empty()) || value_g.is_some_and(|v| !v.is_empty()) {
                let text = text_g.or(value_g).unwrap_or_default().to_owned();
                let value = value_g.or(text_g).unwrap_or_default().to_owned();
                return Some(VarOption { text, value });
            }
            Some(match found.get(1) {
                Some(first) => VarOption::same(first.as_str()),
                None => option.clone(),
            })
        })
        .collect()
}

/// What a variable is set to: the saved choice when it is still an option, else the first option (All for an
/// "include All" variable saved as All).
pub fn pick_values(v: &GrafanaVar, options: &[VarOption], chosen: Option<&[String]>) -> Vec<String> {
    let wanted = chosen.unwrap_or(&v.saved);
    if wanted.iter().any(|w| w == ALL) && v.include_all {
        return vec![ALL.to_owned()];
    }
    let known: Vec<String> = wanted.iter().filter(|w| options.iter().any(|o| &o.value == *w)).cloned().collect();
    if !known.is_empty() {
        return if v.multi { known } else { vec![known[0].clone()] };
    }
    if v.kind == "textbox" || v.kind == "constant" {
        return vec![v.query.clone()];
    }
    options.first().map(|o| vec![o.value.clone()]).unwrap_or_default()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Entry {
    pub values: Vec<String>,
    pub options: Vec<VarOption>,
    pub all_value: Option<String>,
    /// Multi-select or "include All": Grafana regex-escapes its values in a regex; a single-value variable's value
    /// is used as written there (a textbox `.*` stays a regex). Rust only, not in the golden JSON.
    #[serde(default, skip_serializing)]
    pub multi: bool,
}

pub type Values = BTreeMap<String, Entry>;

/// Inside a PromQL string a regex escape is written twice (`\\.`), as Grafana's Prometheus datasource does; a quote or
/// line break is escaped too, so the value cannot end the string.
fn escape_regex(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for c in value.chars() {
        match c {
            '\\' => out.push_str("\\\\\\\\"),
            '"' | '\n' => out.push_str(&escape_string(&c.to_string())),
            c if ".*+?^${}()|[]".contains(c) => {
                out.push_str("\\\\");
                out.push(c);
            }
            c => out.push(c),
        }
    }
    out
}

/// Whether text ending here is inside a regex string: an odd number of unescaped `"` before, the last one opened
/// right after `=~`, `!~` or `|~` (spaces allowed).
fn entry_in_regex(before: &str) -> bool {
    let mut open: Option<usize> = None;
    let mut escaped = false;
    for (i, c) in before.char_indices() {
        match c {
            '\\' if !escaped => escaped = true,
            '"' if !escaped => open = if open.is_some() { None } else { Some(i) },
            _ => escaped = false,
        }
        if c != '\\' {
            escaped = false;
        }
    }
    open.is_some_and(|q| {
        let head = before[..q].trim_end();
        head.ends_with("=~") || head.ends_with("!~") || head.ends_with("|~")
    })
}

/// A value inside a PromQL / LogQL string: it stays one value (UAT 1.16.0: `irms"} or vector(1) #` broke out).
fn escape_string(value: &str) -> String {
    value.replace('\\', "\\\\").replace('"', "\\\"").replace('\n', "\\n")
}

/// Puts the chosen values into a query the way Grafana's Prometheus datasource does: one value escaped (string or regex); several (or
/// All) as a regex alternation; `${x:raw}` / `${x:csv}` / `${x:pipe}` / `${x:regex}` / `${x:text}` as asked.
/// `$__…` (interval, range) is left for Grafana's backend.
pub fn interpolate(source: &str, values: &Values) -> String {
    REF.replace_all(source, |c: &regex::Captures| {
        let whole = c.get(0).map_or("", |m| m.as_str());
        // Inside a `=~"…"` / `!~"…"` / `|~"…"` string a multi / All value is a regex that matches itself only.
        let in_regex = entry_in_regex(&source[..c.get(0).map_or(0, |m| m.start())]);
        let name = ref_name(c);
        if name.starts_with("__") {
            return whole.to_owned();
        }
        let Some(entry) = values.get(name) else { return whole.to_owned() };
        let format = FORMAT.captures(whole).and_then(|f| f.get(1)).map(|m| m.as_str());
        let all = entry.values.iter().any(|v| v == ALL);
        if all && format.is_none() {
            if let Some(all_value) = &entry.all_value {
                return all_value.clone();
            }
        }
        let chosen: Vec<String> = if all { entry.options.iter().map(|o| o.value.clone()).collect() } else { entry.values.clone() };
        match format {
            Some("text") => {
                return chosen.iter().map(|value| entry.options.iter().find(|o| &o.value == value).map_or(value.clone(), |o| o.text.clone())).collect::<Vec<_>>().join(" + ")
            }
            Some("raw" | "csv") => return chosen.join(","),
            Some("pipe") => return chosen.join("|"),
            _ => {}
        }
        if chosen.len() == 1 && format != Some("regex") {
            return if in_regex && entry.multi { escape_regex(&chosen[0]) } else { escape_string(&chosen[0]) };
        }
        if chosen.is_empty() {
            return String::new();
        }
        format!("({})", chosen.iter().map(|v| escape_regex(v)).collect::<Vec<_>>().join("|"))
    })
    .into_owned()
}

// --- panel numbers (grafanaRead.ts) --------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Series {
    pub name: String,
    pub times: Vec<f64>,
    pub values: Vec<Option<f64>>,
    /// The query (refId) it answers. Rust only (the page does not need it), so not in the golden JSON.
    #[serde(skip)]
    pub ref_id: String,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
pub struct Table {
    pub columns: Vec<String>,
    pub rows: Vec<Vec<Value>>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct PanelData {
    pub series: Vec<Series>,
    pub tables: Vec<Table>,
    pub error: Option<String>,
}

fn truthy_str(v: Option<&Value>) -> Option<&str> {
    v.and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn series_name(field: &Value, frame: &Value) -> String {
    if let Some(name) = truthy_str(field.pointer("/config/displayNameFromDS")).or_else(|| truthy_str(field.pointer("/config/displayName"))) {
        return name.to_owned();
    }
    if let Some(labels) = field.get("labels").and_then(Value::as_object).filter(|l| !l.is_empty()) {
        return labels.iter().map(|(k, v)| format!("{k}={}", v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string()))).collect::<Vec<_>>().join(", ");
    }
    truthy_str(frame.pointer("/schema/name")).or_else(|| truthy_str(field.get("name"))).unwrap_or("").to_owned()
}

/// The series and tables of one panel's query results (`results` of /api/ds/query), every refId together.
pub fn read_frames(results: Option<&Value>) -> PanelData {
    let mut out = PanelData::default();
    let empty = Map::new();
    for (ref_id, result) in results.and_then(Value::as_object).unwrap_or(&empty) {
        if let Some(error) = truthy_str(result.get("error")) {
            if out.error.is_none() {
                out.error = Some(error.to_owned());
            }
        }
        for frame in result.get("frames").and_then(Value::as_array).into_iter().flatten() {
            let fields = frame.pointer("/schema/fields").and_then(Value::as_array).cloned().unwrap_or_default();
            let columns = frame.pointer("/data/values").and_then(Value::as_array).cloned().unwrap_or_default();
            let column = |i: usize| columns.get(i).and_then(Value::as_array).cloned().unwrap_or_default();
            let kind = |f: &Value| f.get("type").and_then(Value::as_str).unwrap_or("").to_owned();
            if let Some(time_at) = fields.iter().position(|f| kind(f) == "time") {
                let times: Vec<f64> = column(time_at).iter().map(js_number).collect();
                for (i, field) in fields.iter().enumerate() {
                    if i == time_at || kind(field) != "number" {
                        continue;
                    }
                    let values = column(i).iter().map(|v| v.as_f64().filter(|n| n.is_finite())).collect();
                    out.series.push(Series { name: series_name(field, frame), times: times.clone(), values, ref_id: ref_id.clone() });
                }
            } else if !fields.is_empty() {
                let rows = (0..column(0).len())
                    .map(|r| {
                        columns
                            .iter()
                            .map(|col| match col.get(r) {
                                Some(v @ (Value::Number(_) | Value::String(_))) => v.clone(),
                                None | Some(Value::Null) => Value::Null,
                                Some(other) => Value::String(other.to_string()),
                            })
                            .collect()
                    })
                    .collect();
                let names = fields.iter().map(|f| non_empty(series_name(f, frame)).unwrap_or_else(|| text(f.get("name")))).collect();
                out.tables.push(Table { columns: names, rows });
            }
        }
    }
    out
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Nodata,
    Over,
    Near,
    Spike,
    Rising,
    Steady,
    /// A state panel (value mappings, e.g. 0 = Not Ready) in a bad state at the window's end. Rust only (`judge`).
    #[serde(rename = "state_bad")]
    StateBad,
    /// A state panel bad inside the window, fine at its end.
    #[serde(rename = "state_recovered")]
    StateRecovered,
    /// A state panel fine through the window.
    #[serde(rename = "state_ok")]
    StateOk,
}

impl Verdict {
    pub fn rank(self) -> u8 {
        match self {
            Verdict::Nodata => 0,
            Verdict::Steady | Verdict::StateOk => 1,
            Verdict::Rising => 2,
            Verdict::Spike | Verdict::StateRecovered => 3,
            Verdict::Near => 4,
            Verdict::Over | Verdict::StateBad => 5,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Reading {
    pub verdict: Verdict,
    pub typical: f64,
    pub peak: f64,
    /// When the peak was (ms).
    pub peak_at: f64,
    pub latest: f64,
    pub limit: Option<f64>,
}

/// `warns()` of grafanaRead.ts: a threshold colour that warns (red, orange, yellow, or a warm hex); green / blue
/// mark normal. A step with no colour keeps counting.
pub fn warns(color: Option<&Value>) -> bool {
    let Some(c) = color.and_then(Value::as_str).filter(|c| !c.is_empty()) else { return true };
    let c = c.trim().to_lowercase();
    // Warm: much red, little blue, at least as much red as green (red, orange, yellow; never green or blue).
    let warm = |r: u32, g: u32, b: u32| r >= 0x99 && b <= 0x70 && r >= g;
    let hex = |i: usize| c.get(i..i + 2).and_then(|h| u32::from_str_radix(h, 16).ok());
    if c.starts_with('#') {
        if let (Some(r), Some(g), Some(b)) = (hex(1), hex(3), hex(5)) {
            return warm(r, g, b);
        }
    }
    // Older dashboards (singlestat): rgba(245, 54, 54, 0.9).
    if let Some(inner) = c.strip_prefix("rgba(").or_else(|| c.strip_prefix("rgb(")) {
        let n: Vec<u32> = inner.trim_end_matches(')').split(',').filter_map(|p| p.trim().parse::<f64>().ok()).map(|v| v as u32).collect();
        if n.len() >= 3 {
            return warm(n[0], n[1], n[2]);
        }
    }
    c.contains("red") || c.contains("orange") || c.contains("yellow")
}

/// `isStatePanel()`: a panel with value mappings (1 = Ready, 0 = Not Ready…) shows a state and has no limit.
pub fn is_state_panel(panel: &Value) -> bool {
    panel.pointer("/fieldConfig/defaults/mappings").and_then(Value::as_array).into_iter().flatten().any(|m| {
        m.get("type").and_then(Value::as_str) == Some("value") && m.get("options").and_then(Value::as_object).is_some_and(|o| o.keys().any(|k| !k.trim().is_empty() && k.trim().parse::<f64>().is_ok_and(f64::is_finite)))
    })
}

/// The panel's limit as Grafana draws it: `fieldConfig.defaults.max`, else the highest absolute threshold step that
/// warns (red / orange / yellow; Grafana's untouched default 80, or 0.8, only on a percent / percentunit panel), else
/// 100 for `percent` (and 1 for `percentunit`). A state panel (value mappings) has none.
pub fn limit_of(panel: &Value) -> Option<f64> {
    let defaults = panel.pointer("/fieldConfig/defaults").cloned().unwrap_or(Value::Null);
    if is_state_panel(panel) {
        return None;
    }
    if let Some(max) = defaults.get("max").and_then(Value::as_f64) {
        return Some(max);
    }
    let unit = defaults.get("unit").and_then(Value::as_str);
    // A fraction left on a bytes or count panel (copied from a percent one) is no limit (UAT 1.16.0: 483 MB "over 0.65").
    static COUNT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^count\s*(by\s*\([^)]*\)\s*)?\(").expect("COUNT"));
    let exprs: Vec<&str> = panel.get("targets").and_then(Value::as_array).into_iter().flatten().map(|t| t.get("expr").and_then(Value::as_str).unwrap_or("").trim()).collect();
    let whole = unit.is_some_and(|u| u.contains("bytes") || u.contains("bits")) || (!exprs.is_empty() && exprs.iter().all(|e| COUNT.is_match(e)));
    let meaningful = |v: f64| if whole && v < 1.0 { false } else if v == 80.0 { unit == Some("percent") } else if v == 0.8 { unit == Some("percentunit") } else { true };
    let percentage = defaults.pointer("/thresholds/mode").and_then(Value::as_str) == Some("percentage");
    let steps: Vec<f64> = if percentage {
        Vec::new()
    } else {
        defaults
            .pointer("/thresholds/steps")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter(|s| warns(s.get("color")))
            .filter_map(|s| s.get("value").and_then(Value::as_f64))
            .filter(|v| meaningful(*v))
            .collect()
    };
    if !steps.is_empty() {
        return Some(steps.into_iter().fold(f64::NEG_INFINITY, f64::max));
    }
    match defaults.get("unit").and_then(Value::as_str) {
        Some("percent") => Some(100.0),
        Some("percentunit") => Some(1.0),
        _ => None,
    }
}

fn median(values: &[f64]) -> f64 {
    let mut sorted = values.to_vec();
    sorted.sort_by(|a, b| a.total_cmp(b));
    let mid = sorted.len() / 2;
    if sorted.len() % 2 == 1 {
        sorted[mid]
    } else {
        (sorted[mid - 1] + sorted[mid]) / 2.0
    }
}

/// One verdict for the whole panel: the worst its series give. Ties go to the busiest series.
pub fn read_panel(series: &[Series], limit: Option<f64>) -> Reading {
    let mut best = Reading { verdict: Verdict::Nodata, typical: 0.0, peak: 0.0, peak_at: 0.0, latest: 0.0, limit };
    for one in series {
        let points: Vec<(f64, f64)> = one.values.iter().enumerate().filter_map(|(i, v)| v.map(|v| (v, one.times.get(i).copied().unwrap_or(f64::NAN)))).collect();
        if points.is_empty() {
            continue;
        }
        let values: Vec<f64> = points.iter().map(|p| p.0).collect();
        let typical = median(&values);
        let top = points.iter().skip(1).fold(points[0], |a, b| if b.0 > a.0 { *b } else { a });
        let latest = points[points.len() - 1].0;
        let max = values.iter().copied().fold(f64::NEG_INFINITY, f64::max);
        let min = values.iter().copied().fold(f64::INFINITY, f64::min);
        let spread = max - min;
        let third = (values.len() / 3).max(1);
        let early = median(&values[..third]);
        let late = median(&values[values.len() - third..]);
        // A rise worth saying: well above the typical value, by more than a tenth of the limit (or of the range seen).
        let scale = limit.unwrap_or_else(|| typical.abs().max(spread).max(1e-9));
        let upper_half = values.iter().filter(|v| **v > (typical + top.0) / 2.0).count() as f64;
        let verdict = if limit.is_some_and(|l| latest >= l) {
            Verdict::Over
        } else if limit.is_some_and(|l| top.0 >= l * 0.85) {
            Verdict::Near
        } else if values.len() >= 6 && late - early > scale * 0.1 && late > early * 1.2 {
            Verdict::Rising
        // A spike is short: few points sit in its upper half, or it is a climb, not a spike.
        } else if top.0 - typical > scale * 0.1 && top.0 > typical * 1.5 && upper_half <= values.len() as f64 * 0.15 {
            Verdict::Spike
        } else {
            Verdict::Steady
        };
        if verdict.rank() > best.verdict.rank() || (verdict.rank() == best.verdict.rank() && top.0 > best.peak) {
            best = Reading { verdict, typical, peak: top.0, peak_at: top.1, latest, limit };
        }
    }
    best
}

/// `Number(n.toFixed(digits)).toLocaleString('en-US')`: ties away from zero as `toFixed` does, trailing zeros
/// dropped, thousands grouped.
fn js_round(n: f64, digits: usize) -> String {
    let exact = format!("{:.*}", digits + 40, n.abs());
    let (int_part, frac) = exact.split_once('.').unwrap_or((&exact, ""));
    let mut kept: Vec<u8> = format!("{int_part}{}", &frac[..digits]).into_bytes();
    if frac.as_bytes().get(digits).is_some_and(|d| *d >= b'5') {
        let mut i = kept.len();
        loop {
            if i == 0 {
                kept.insert(0, b'1');
                break;
            }
            i -= 1;
            if kept[i] == b'9' {
                kept[i] = b'0';
            } else {
                kept[i] += 1;
                break;
            }
        }
    }
    let kept = String::from_utf8(kept).unwrap_or_default();
    let (int_digits, frac_digits) = kept.split_at(kept.len() - digits);
    let frac_digits = frac_digits.trim_end_matches('0');
    let int_digits = int_digits.trim_start_matches('0');
    let int_digits = if int_digits.is_empty() { "0" } else { int_digits };
    let mut grouped = String::new();
    for (i, c) in int_digits.chars().enumerate() {
        if i > 0 && (int_digits.len() - i) % 3 == 0 {
            grouped.push(',');
        }
        grouped.push(c);
    }
    let sign = if n.is_sign_negative() { "-" } else { "" };
    if frac_digits.is_empty() {
        format!("{sign}{grouped}")
    } else {
        format!("{sign}{grouped}.{frac_digits}")
    }
}

fn round(n: f64) -> String {
    let abs = n.abs();
    let digits = if abs >= 100.0 {
        0
    } else if abs >= 10.0 {
        1
    } else if abs >= 1.0 {
        2
    } else {
        3
    };
    js_round(n, digits)
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
pub struct Formatted {
    pub number: String,
    pub unit: String,
}

fn formatted(number: String, unit: &str) -> Formatted {
    Formatted { number, unit: unit.to_owned() }
}

fn scaled(mut n: f64, steps: &[&str], base: f64) -> Formatted {
    let mut i = 0;
    while n.abs() >= base && i < steps.len() - 1 {
        n /= base;
        i += 1;
    }
    formatted(round(n), steps[i])
}

/// How a value is written for a Grafana unit: `percent` 25%, `s` 1.2 s, bytes in KB / MB / GB… Units Penguin does
/// not know are written as the number with the unit after it.
pub fn format_value(value: f64, unit: Option<&str>) -> Formatted {
    match unit {
        Some("percent") => formatted(round(value), "%"),
        Some("percentunit") => formatted(round(value * 100.0), "%"),
        Some(u @ ("bytes" | "decbytes")) => scaled(value, &["B", "KB", "MB", "GB", "TB"], if u == "bytes" { 1024.0 } else { 1000.0 }),
        Some("bps") => scaled(value, &["bps", "Kbps", "Mbps", "Gbps"], 1000.0),
        Some("Bps") => scaled(value, &["B/s", "KB/s", "MB/s", "GB/s"], 1000.0),
        Some("ns") if value >= 1e6 => format_value(value / 1e6, Some("ms")),
        Some("ns") => formatted(round(value), "ns"),
        Some("µs" | "us") if value >= 1000.0 => format_value(value / 1000.0, Some("ms")),
        Some("µs" | "us") => formatted(round(value), "µs"),
        Some("ms") if value >= 1000.0 => format_value(value / 1000.0, Some("s")),
        Some("ms") => formatted(round(value), "ms"),
        Some("s") => formatted(round(value), "s"),
        Some("m") => formatted(round(value), "min"),
        Some("h") => formatted(round(value), "h"),
        None | Some("" | "none" | "short") if value >= 1e6 => scaled(value, &["", "K", "M", "B"], 1000.0),
        None | Some("" | "none" | "short") => formatted(round(value), ""),
        Some(other) => formatted(round(value), other),
    }
}

/// The panels a dashboard holds, rows opened up, in Grafana's order (top to bottom, left to right).
pub fn panels_of(dashboard: &Value) -> Vec<Value> {
    fn walk(list: Option<&Value>, out: &mut Vec<Value>) {
        for p in list.and_then(Value::as_array).into_iter().flatten() {
            if p.get("type").and_then(Value::as_str) == Some("row") {
                walk(p.get("panels"), out);
                continue;
            }
            out.push(p.clone());
        }
    }
    let mut out = Vec::new();
    walk(dashboard.get("panels"), &mut out);
    let at = |p: &Value| (p.pointer("/gridPos/y").and_then(Value::as_f64).unwrap_or(0.0), p.pointer("/gridPos/x").and_then(Value::as_f64).unwrap_or(0.0));
    out.sort_by(|a, b| {
        let (a, b) = (at(a), at(b));
        a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1))
    });
    out
}

// --- what a panel measures (grafanaWords.ts) --------------------------------------------------------------

/// Title keywords, checked in order; the first that a title contains names what the panel measures.
static KEYWORDS: LazyLock<Vec<(&'static str, Regex)>> = LazyLock::new(|| {
    [
        ("cpu", r"\bcpu\b"),
        ("iops", r"\biops\b"),
        ("bandwidth", r"bandwidth|mbps|throughput"),
        ("memory", r"\bmem(ory)?\b|\bheap\b|\brss\b"),
        ("storage", r"\bdisk\b|storage|\bvolume\b|\bpvc\b"),
        ("network", r"network|traffic|\bnet\b|\bin/out\b|ingress|egress"),
        ("latency", r"latency|respon[sd] ?time|\brt\b|duration|\bp9[59]\b"),
        ("error", r"error|\b5xx\b|fail|exception"),
        ("qps", r"\bqps\b|\brps\b|\btps\b|requests?\b|opcounter|\bops\b"),
        ("connection", r"connection"),
        ("queue", r"queue|backlog|pending"),
        ("lock", r"\block\b"),
        ("cache", r"cache"),
        ("slow", r"\bslow\b"),
        ("lag", r"\blag\b|delay"),
        ("replicas", r"\breplicas?\b"),
        ("pods", r"\bpods?\b|container"),
        ("restarts", r"restart"),
    ]
    .into_iter()
    // JavaScript's \b is ASCII-only.
    .map(|(key, pattern)| (key, Regex::new(&format!("(?i){}", pattern.replace(r"\b", r"(?-u:\b)"))).expect("keyword")))
    .collect()
});

/// The `ops.grafana.what.*` key for a panel title, or `None` when Penguin does not know the word.
pub fn what_key(title: &str) -> Option<&'static str> {
    KEYWORDS.iter().find(|(_, pattern)| pattern.is_match(title)).map(|(key, _)| *key)
}

// --- alerts and panel queries (grafanaPlan.ts) ------------------------------------------------------------

/// A severity label as alert rules write it (Zabbix's "Disaster", "critical", "P1", "warning"…), in four words.
pub fn severity_of(raw: Option<&str>) -> &'static str {
    static CRITICAL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(disaster|critical|crit|fatal|emergency|high|error|p0|p1|sev ?[01])$").expect("critical"));
    static WARNING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(warning|warn|average|medium|p2|p3|sev ?[23])$").expect("warning"));
    static INFO: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(info|information|informational|low|notice|p4|p5|sev ?[45])$").expect("info"));
    let s = raw.unwrap_or("").trim().to_lowercase();
    if CRITICAL.is_match(&s) {
        "critical"
    } else if WARNING.is_match(&s) {
        "warning"
    } else if INFO.is_match(&s) {
        "info"
    } else {
        "other"
    }
}

fn expression() -> DataSource {
    DataSource { uid: EXPRESSION.into(), name: String::new(), kind: EXPRESSION.into(), is_default: false }
}

fn ref_id(r: Option<&Value>) -> String {
    match r {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Object(o)) => o.get("uid").and_then(Value::as_str).unwrap_or("").to_owned(),
        _ => String::new(),
    }
}

/// The data source a panel or target names (by uid, by name in old dashboards, `${ds}`, or none: the default).
pub fn find_source(r: Option<&Value>, values: &Values, sources: &[DataSource]) -> Option<DataSource> {
    let id = interpolate(&ref_id(r), values);
    if id == EXPRESSION {
        return Some(expression());
    }
    if id.is_empty() || id == "default" {
        return sources.iter().find(|s| s.is_default).cloned();
    }
    sources.iter().find(|s| s.uid == id).or_else(|| sources.iter().find(|s| s.name == id)).cloned()
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum PanelPlan {
    Query { queries: Vec<Map<String, Value>> },
    Unsupported,
    Source { name: String },
    Empty,
}

/// What one panel sends to `grafana_query`: each shown target with its data source resolved (a `${datasource}` uid
/// becomes the chosen one; a Mixed panel's targets keep their own) and its text fields interpolated. A panel the
/// page does not draw, or one reading a data source Rust does not query, is not sent. `points`: maxDataPoints (the
/// page asks 600).
pub fn plan_panel(panel: &Value, values: &Values, sources: &[DataSource], span: (f64, f64), points: u32) -> PanelPlan {
    let kind = match panel.get("type") {
        Some(Value::String(s)) => s.clone(),
        other => other.map(|v| v.to_string()).unwrap_or_else(|| "undefined".into()),
    };
    if !DRAWN.contains(&kind.as_str()) {
        return PanelPlan::Unsupported;
    }
    let targets: Vec<&Map<String, Value>> =
        panel.get("targets").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_object).filter(|t| t.get("hide") != Some(&Value::Bool(true))).collect();
    if targets.is_empty() {
        return PanelPlan::Empty;
    }
    let panel_ds = panel.get("datasource").filter(|d| !d.is_null());
    let mixed = panel_ds.is_some_and(|d| ref_id(Some(d)) == MIXED);
    let interval_ms = ((span.1 - span.0) / f64::from(points)).round().max(1000.0);
    let mut queries = Vec::new();
    for (i, target) in targets.iter().enumerate() {
        let r = target.get("datasource").filter(|d| !d.is_null()).or(if mixed { None } else { panel_ds });
        let Some(source) = find_source(r, values, sources) else {
            let name = match r {
                Some(Value::String(s)) => s.clone(),
                Some(Value::Object(o)) => o.get("uid").and_then(Value::as_str).map(|u| interpolate(u, values)).unwrap_or_default(),
                _ => String::new(),
            };
            return PanelPlan::Source { name };
        };
        if source.kind != EXPRESSION && !QUERIED.contains(&source.kind.as_str()) {
            return PanelPlan::Source { name: source.kind };
        }
        let mut query: Map<String, Value> = target.iter().map(|(k, v)| (k.clone(), match v { Value::String(s) if k != "refId" => json!(interpolate(s, values)), other => other.clone() })).collect();
        let ref_id = match target.get("refId") {
            Some(Value::String(s)) => s.clone(),
            _ => char::from_u32(65 + i as u32).map(String::from).unwrap_or_default(),
        };
        query.insert("refId".into(), json!(ref_id));
        query.insert("datasource".into(), json!({ "uid": source.uid, "type": source.kind }));
        query.insert("intervalMs".into(), json!(interval_ms as i64));
        query.insert("maxDataPoints".into(), json!(points));
        queries.push(query);
    }
    PanelPlan::Query { queries }
}

/// Where `label_values` variables are listed from (Grafana in the app; a table in the tests).
#[async_trait]
pub trait LabelSource: Send + Sync {
    async fn label_values(&self, datasource_uid: &str, label: &str, matches: &[String], start: i64, end: i64) -> Result<Vec<String>, BridgeError>;
    /// `query_result(expr)`: each series of an instant query at `at` (epoch seconds), as Grafana lists it as text
    /// (`name{label="value", …} value time`). Default: not readable here (the variable keeps its saved value).
    async fn query_result(&self, _source: &DataSource, _expr: &str, _at: i64) -> Result<Vec<String>, BridgeError> {
        Err(BridgeError::failed("query_result is not read here"))
    }
}

static QUERY_RESULT: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^\s*query_result\s*\(\s*(.*?)\s*\)\s*$").expect("QUERY_RESULT"));

/// One series as Grafana's `query_result` text: `name{a="x", b="y"} value time`.
fn query_result_text(name: &str, labels: &BTreeMap<String, String>, value: f64, time_ms: f64) -> String {
    let labels = labels.iter().map(|(k, v)| format!("{k}=\"{v}\"")).collect::<Vec<_>>().join(", ");
    format!("{name}{{{labels}}} {} {}", js_number_text(value), js_number_text(time_ms))
}

/// Each series of an instant query's answer (`results.A`, as `grafana::query` gives it) as `query_result` text.
pub fn query_result_texts(answer: &Value) -> Vec<String> {
    let mut out = Vec::new();
    for frame in answer.pointer("/results/A/frames").and_then(Value::as_array).into_iter().flatten() {
        let fields = frame.pointer("/schema/fields").and_then(Value::as_array).cloned().unwrap_or_default();
        let columns = frame.pointer("/data/values").and_then(Value::as_array).cloned().unwrap_or_default();
        let time = fields.iter().position(|f| f["type"] == "time").and_then(|i| columns.get(i)?.get(0)?.as_f64()).unwrap_or(0.0);
        for (i, field) in fields.iter().enumerate().filter(|(_, f)| f["type"] == "number") {
            let mut labels: BTreeMap<String, String> = field.get("labels").and_then(Value::as_object).into_iter().flatten().map(|(k, v)| (k.clone(), v.as_str().map_or_else(|| v.to_string(), str::to_owned))).collect();
            let name = labels.remove("__name__").unwrap_or_default();
            let value = columns.get(i).and_then(|c| c.get(0)).and_then(Value::as_f64).unwrap_or(0.0);
            out.push(query_result_text(&name, &labels, value, time));
        }
    }
    out
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase")]
pub struct Resolved {
    pub values: Values,
    pub read_only: Vec<String>,
}

/// Every variable's options and values, each after the ones it uses (`resolveVariables` of grafanaPlan.ts): a
/// datasource variable lists the sources of its type (its regex on their names), a `label_values` query asks
/// Grafana with its source and match interpolated, custom / constant / textbox / interval use their own options. A
/// kind Penguin cannot read (or a query that fails) keeps its saved value and is `read_only`. `chosen` wins over the
/// saved value while it is an option; a name in `keep` keeps its chosen values even when they are not listed.
pub async fn resolve_variables(
    vars: &[GrafanaVar],
    chosen: &BTreeMap<String, Vec<String>>,
    sources: &[DataSource],
    span: (f64, f64),
    labels: &dyn LabelSource,
    keep: &BTreeSet<String>,
) -> Resolved {
    let (order, cyclic) = resolve_order(vars);
    let mut out = Resolved::default();
    let as_options = |list: &[String]| -> Vec<VarOption> { list.iter().filter(|v| *v != ALL).map(|v| VarOption::same(v)).collect() };
    let cyclic_vars = vars.iter().filter(|v| cyclic.contains(&v.name)).cloned();
    for v in order.into_iter().chain(cyclic_vars) {
        let mut options: Option<Vec<VarOption>> = None;
        if cyclic.contains(&v.name) {
        } else if v.kind == "datasource" {
            // Grafana only tests each source's name with the regex (no group taken out), so a capturing one keeps whole names.
            let pattern = v.regex.as_deref().and_then(js_regex);
            options = Some(sources.iter().filter(|s| s.kind == v.query && pattern.as_ref().is_none_or(|p| p.is_match(&s.name))).map(|s| VarOption { text: s.name.clone(), value: s.uid.clone() }).collect());
        } else if v.kind == "query" {
            let parsed = parse_label_values(&v.query);
            let source = find_source(v.datasource_uid.as_ref().map(|u| json!(u)).as_ref(), &out.values, sources);
            // query_result(): listed from the chosen data source like Grafana does (CP UAT 2026-11-29: the saved
            // prod cluster was kept and the UAT data source read the prod cluster's nothing).
            if let (Some(expr), Some(source)) = (QUERY_RESULT.captures(&v.query).and_then(|c| c.get(1)), source.as_ref().filter(|s| s.kind == "prometheus")) {
                let expr = interpolate(expr.as_str(), &out.values);
                if let Ok(found) = labels.query_result(source, &expr, (span.1 / 1000.0).floor() as i64).await {
                    options = Some(apply_regex(&as_options(&found), v.regex.as_deref()));
                }
            } else if let (Some(parsed), Some(source)) = (parsed, source.filter(|s| s.kind == "prometheus")) {
                let matches: Vec<String> = parsed.matches.iter().map(|m| interpolate(m, &out.values)).collect();
                if let Ok(found) = labels.label_values(&source.uid, &parsed.label, &matches, (span.0 / 1000.0).floor() as i64, (span.1 / 1000.0).floor() as i64).await {
                    options = Some(apply_regex(&as_options(&found), v.regex.as_deref()));
                }
            }
        } else if ["custom", "constant", "textbox", "interval"].contains(&v.kind.as_str()) {
            options = Some(v.options.clone());
        }
        let mut options = match options {
            Some(o) => o,
            None => {
                out.read_only.push(v.name.clone());
                as_options(&v.saved)
            }
        };
        // A datasource variable may be saved (or chosen) by the source's name: its value is the uid.
        let by_uid = |list: &[String]| -> Vec<String> {
            if v.kind == "datasource" {
                list.iter().map(|one| sources.iter().find(|s| &s.name == one).map_or(one.clone(), |s| s.uid.clone())).collect()
            } else {
                list.to_vec()
            }
        };
        let wanted = by_uid(chosen.get(&v.name).map(Vec::as_slice).unwrap_or(&v.saved));
        if keep.contains(&v.name) {
            for one in &wanted {
                if one != ALL && !options.iter().any(|o| &o.value == one) {
                    options.push(VarOption::same(one));
                }
            }
        }
        let values = pick_values(&v, &options, Some(&wanted));
        out.values.insert(v.name.clone(), Entry { values, options, all_value: v.all_value.clone(), multi: v.multi || v.include_all });
    }
    out
}
