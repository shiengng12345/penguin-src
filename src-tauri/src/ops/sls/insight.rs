//! The SLS tools an AI investigates with, on top of the plain reads in `mod.rs`: how to write a query for a logstore
//! (`query_guide`), whether a query may run (`validate`), errors counted per pod with their main patterns
//! (`error_summary`), the message patterns of a sample (`patterns`), two windows compared (`compare`), and the page
//! that holds one log (`locate`). Every request is still one of `mod.rs`' signed GETs; analytic SQL is built here,
//! bounded (`limit`), and checked read-only like any query. Answers are bounded: 100 rows, 64 KiB, samples of 2 KiB.
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::{json, Value};

use super::{applog, check_name, check_pack, check_range, context, histogram, index, is_analytic, logs, query_problems, sql_rows, strip_ansi, Field, Index, Log, Logs, Search, Target, MAX_LINES, OFFER_ROLES};
use crate::ai_bridge::redact::scrub_text;
use crate::ai_bridge::BridgeError;

/// Most logs `patterns` samples (20 pages of 100).
pub const MAX_SAMPLE: u32 = 2000;
const PAGE: u32 = 100;
const SAMPLE_BYTES: usize = 2 * 1024;
const MAX_SUMMARY_BYTES: usize = 64 * 1024;
const MAX_GROUPS: u32 = 20;
const MAX_TOP: usize = 20;
const PATTERN_CHARS: usize = 300;
/// Calls an AI makes per tool family a minute (`RateLimit`).
pub const CALLS_PER_MINUTE: usize = 10;

// --- the AI's pace ------------------------------------------------------------------------------------

/// At most `CALLS_PER_MINUTE` AI calls a minute per tool family; the next one is told to wait (retryable).
pub struct RateLimit {
    calls: Mutex<HashMap<&'static str, VecDeque<Instant>>>,
    per_minute: usize,
}

impl RateLimit {
    pub fn new(per_minute: usize) -> RateLimit {
        RateLimit { calls: Mutex::default(), per_minute }
    }

    pub fn take(&self, family: &'static str) -> Result<(), BridgeError> {
        let now = Instant::now();
        let mut calls = self.calls.lock().unwrap_or_else(|e| e.into_inner());
        let recent = calls.entry(family).or_default();
        while recent.front().is_some_and(|t| now.duration_since(*t) >= Duration::from_secs(60)) {
            recent.pop_front();
        }
        if recent.len() >= self.per_minute {
            let wait = 60 - recent.front().map_or(0, |t| now.duration_since(*t).as_secs());
            return Err(BridgeError::new(
                "RATE_LIMITED",
                format!("一分钟内查 SLS 太多次了（{family}，每分钟最多 {} 次），请 {wait} 秒后再试", self.per_minute),
                format!("Too many SLS calls this minute ({family}, at most {} a minute); retry in {wait} s", self.per_minute),
                true,
            ));
        }
        recent.push_back(now);
        Ok(())
    }
}

/// The app's one limit for AI calls.
pub static RATE: LazyLock<RateLimit> = LazyLock::new(|| RateLimit::new(CALLS_PER_MINUTE));

/// The family an SLS tool's calls count in; `None`: it calls nothing (sls_validate_query).
pub fn family(tool: &str) -> Option<&'static str> {
    match tool {
        "sls_projects" | "sls_logstores" | "sls_index" | "sls_regions" => Some("sls_catalog"),
        "sls_histogram" | "sls_logs" | "sls_field_values" | "sls_context" | "sls_find" => Some("sls_search"),
        "sls_error_summary" | "sls_patterns" | "sls_compare" => Some("sls_summary"),
        _ => None,
    }
}

// --- writing queries ------------------------------------------------------------------------------------

fn all_fields(index: &Index) -> Vec<&Field> {
    let mut out = Vec::new();
    for f in &index.fields {
        out.push(f);
        out.extend(f.json_keys.iter());
    }
    out
}

/// The first indexed field named one of `names` (exactly, ignoring case).
fn field_named<'a>(index: &'a Index, names: &[&str]) -> Option<&'a Field> {
    names.iter().find_map(|n| all_fields(index).into_iter().find(|f| f.name.eq_ignore_ascii_case(n)))
}

const LEVEL: &[&str] = &["level", "loglevel", "log_level", "severity", "lvl", "_level_"];
const MESSAGE: &[&str] = &["content", "message", "msg", "log", "body", "_content_"];
const POD: &[&str] = &["_pod_name_", "pod", "pod_name", "podname", "__tag__:_pod_name_", "k8s_pod_name"];
const SERVICE: &[&str] = &["servicename", "service", "service_name", "app", "_container_name_", "__tag__:_container_name_", "container", "application"];

fn quoted(name: &str) -> String {
    format!("\"{}\"", name.replace('"', "\"\""))
}

/// Whether a sample log holds a non-empty value for `name` (a `__tag__:` name among its tags).
fn has_value(log: &Log, name: &str) -> bool {
    let value = match name.strip_prefix("__tag__:") {
        Some(tag) => log.tags.get(tag),
        None => log.fields.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).map(|(_, v)| v),
    };
    value.is_some_and(|v| !v.is_null() && v.as_str() != Some(""))
}

/// `field_named`, preferring a field some log of `sample` has a value for (none has: the index alone decides).
fn field_with_values<'a>(index: &'a Index, names: &[&str], sample: &[Log]) -> Option<&'a Field> {
    let filled = |f: &&Field| sample.iter().any(|log| has_value(log, &f.name));
    names.iter().find_map(|n| all_fields(index).into_iter().filter(filled).find(|f| f.name.eq_ignore_ascii_case(n))).or_else(|| field_named(index, names))
}

/// Logs `guide` samples to see which fields hold values.
const GUIDE_SAMPLE: u32 = 20;

/// `query_guide` over a sample of the last 15 minutes' logs; a sample that cannot be read leaves the index alone.
pub async fn guide(t: &Target, project: &str, logstore: &str, index: &Index) -> (Vec<String>, Vec<String>) {
    let to = chrono::Utc::now().timestamp();
    let s = Search { project, logstore, from: to - 15 * 60, to, query: None, topic: None };
    // A slow logstore costs the examples their sample, not the index its answer.
    let read = tokio::time::timeout(Duration::from_secs(5), logs(t, &s, Some(GUIDE_SAMPLE), None, true)).await;
    let sample = read.ok().and_then(Result::ok).map(|page| page.logs).unwrap_or_default();
    query_guide(index, &sample)
}

/// How to write a query for this logstore, and six examples built from its own field names (those `sample` shows
/// values for, when there is one).
pub fn query_guide(index: &Index, sample: &[Log]) -> (Vec<String>, Vec<String>) {
    let mut hints = vec![
        "field: value matches a word in an indexed field (case-insensitive for text); * matches every log".to_owned(),
        "combine with and / or / not and parentheses; put a phrase or special characters in double quotes".to_owned(),
        "long / double fields compare: field > 100, field in [100 200)".to_owned(),
        "after | comes one SQL SELECT over the matched logs (counts, group by); field names in double quotes, strings in single quotes; __time__ is the log time in unix seconds".to_owned(),
        "only reading is allowed: no statement after the SELECT, nothing that writes".to_owned(),
    ];
    hints.push(if index.full_text { "full-text search is on: a bare word matches anywhere in a log".into() } else { "full-text search is off: name a field (field: value)".into() });
    let level = field_with_values(index, LEVEL, sample);
    let message = field_with_values(index, MESSAGE, sample);
    let service = field_with_values(index, SERVICE, sample).or_else(|| field_with_values(index, POD, sample));
    let numeric = all_fields(index).into_iter().find(|f| f.kind == "long" || f.kind == "double");
    let mut examples = Vec::new();
    if let Some(l) = level {
        examples.push(if l.kind == "long" { format!("* and {} >= 50", l.name) } else { format!("* and {}: error", l.name) });
    }
    if let (Some(m), Some(s)) = (message, service) {
        examples.push(format!("{}: ERROR and {}: <service>", m.name, s.name));
    } else if let Some(m) = message {
        examples.push(format!("{}: ERROR not {}: debug", m.name, m.name));
    }
    examples.push("* | select count(*) as n".into());
    if let Some(s) = service.or(level) {
        examples.push(format!("* | select {} as v, count(*) as n group by v order by n desc limit 10", quoted(&s.name)));
    }
    if let Some(n) = numeric {
        examples.push(format!("* and {} > 1000", n.name));
    }
    examples.push("* | select date_trunc('minute', __time__) as t, count(*) as n group by t order by t limit 1000".into());
    if index.full_text {
        examples.push("\"connection refused\" or timeout".into());
    }
    examples.truncate(6);
    (hints, examples)
}

/// `sls_validate_query`: the same read-only rules as running it.
pub fn validate(query: &str) -> Value {
    let q = if query.trim().is_empty() { "*" } else { query.trim() };
    let problems = query_problems(q);
    // Only Penguin's read-only rules are checked here: syntax and fields are SLS's to judge when it runs (CP UAT #18).
    let zh = if problems.is_empty() { "已通过只读规则检查，语法和字段尚未验证" } else { "没有通过只读规则检查（见 problems），没有运行" };
    json!({ "ok": problems.is_empty(), "kind": if is_analytic(q) { "analytic" } else { "search" }, "problems": problems, "checked": "read_only_rules", "zh": zh })
}

// --- patterns -------------------------------------------------------------------------------------------

static NORMALIZE: LazyLock<Vec<(Regex, &'static str)>> = LazyLock::new(|| {
    [
        (r#""(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'"#, "<str>"),
        (r"(?i)\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b", "<uuid>"),
        (r"\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b", "<ip>"),
        (r"(?i)\b0x[0-9a-f]+\b|\b[0-9a-f]{8,}\b", "<hex>"),
        (r"\d+(?:\.\d+)?", "<n>"),
        (r"\s+", " "),
    ]
    .into_iter()
    .map(|(p, to)| (Regex::new(p).expect("pattern"), to))
    .collect()
});

/// A message with its variable parts (quoted strings, uuids, IPs, hex ids, numbers) as placeholders.
pub fn pattern_of(message: &str) -> String {
    let mut out = hide_personal(&scrub_text(&strip_ansi(message)));
    for (pattern, to) in NORMALIZE.iter() {
        // A long run of digits alone is a number, not an id.
        out = pattern.replace_all(&out, |c: &regex::Captures| if *to == "<hex>" && c[0].bytes().all(|b| b.is_ascii_digit()) { "<n>".to_owned() } else { (*to).to_owned() }).into_owned();
    }
    let out = out.trim();
    if out.chars().count() > PATTERN_CHARS {
        format!("{}…", out.chars().take(PATTERN_CHARS).collect::<String>())
    } else {
        out.to_owned()
    }
}

/// Player / account identifiers and client IPs as `k=v` or `"k": v`, also as JSON escaped inside a text field
/// (CP UAT 2026-11-29 #40: compare samples showed them). The key must end on the identifier: playerCount stays.
/// shortcut: an unquoted list (`x-forwarded-for=1.2.3.4, 5.6.7.8`) or an object value is hidden only up to its first
/// `,` / `}`, upgrade to a JSON-aware pass if such a sample is seen.
static PERSONAL: LazyLock<Regex> = LazyLock::new(|| {
    let key = r"(?:[A-Za-z0-9_\-]*(?:player|account|member|user|login)(?:[_-]?(?:id|name|no|code|number))?|[A-Za-z0-9_\-]*(?:client|remote|real|user|login|src|source)[_-]?(?:ip|addr|address)|[A-Za-z0-9_\-]*forwarded[_-]?for|ip)";
    // A value escaped inside text: `\"…\"`, where a quote in it is `\\\"` and a backslash `\\\\`.
    let value = r#"\\"(?:\\\\\\"|\\\\\\\\|\\[^"\\]|[^"\\])*\\"|"(?:[^"\\]|\\.)*"|'[^']*'|[^\s,;&}\\]+"#;
    Regex::new(&format!(r#"(?i)((?:^|[^A-Za-z0-9_\-])\\?"?{key}\\?"?\s*[:=]\s*)({value})"#)).expect("pattern")
});

fn hide_personal(text: &str) -> String {
    PERSONAL.replace_all(text, |c: &regex::Captures| format!("{}{}", &c[1], crate::ai_bridge::redact::REDACTED)).into_owned()
}

/// A log's text as shown to the AI: ANSI taken out, secrets and player / client-IP fields hidden, at most 2 KiB.
pub fn sample_text(text: &str) -> String {
    let clean = scrub_text(&strip_ansi(text));
    let clean = hide_personal(&clean);
    if clean.len() <= SAMPLE_BYTES {
        return clean;
    }
    let mut cut = SAMPLE_BYTES;
    while !clean.is_char_boundary(cut) {
        cut -= 1;
    }
    format!("{}…", &clean[..cut])
}

/// A JSON log line (NestJS, pino, winston: `{"level":…,"message":…}`) as `level message`: grouped as it is, every value
/// is a quoted string and all lines fold into one `<str>` shape (CP UAT 2026-11-29 #40). `None`: not such a line.
fn json_message(text: &str) -> Option<String> {
    let Ok(Value::Object(o)) = serde_json::from_str::<Value>(text.trim()) else { return None };
    let said = |names: &[&str]| names.iter().find_map(|k| o.get(*k)).filter(|v| !v.is_null()).map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned));
    let message = said(&["message", "msg"])?;
    // A msg Node's util.inspect printed is named by its own message, not grouped by its shape.
    let message = super::loose::loose_message(&message).unwrap_or(message);
    Some(match said(LEVEL) {
        Some(level) => format!("{level} {message}"),
        None => message,
    })
}

/// The message of a log: its message-like field, else every field as `k=v`.
fn message_of(log: &Log) -> String {
    for name in MESSAGE {
        if let Some(v) = log.fields.iter().find(|(k, _)| k.eq_ignore_ascii_case(name)).and_then(|(_, v)| v.as_str()) {
            return v.to_owned();
        }
    }
    log.fields.iter().map(|(k, v)| format!("{k}={}", v.as_str().map(str::to_owned).unwrap_or_else(|| v.to_string()))).collect::<Vec<_>>().join(" ")
}

fn iso(secs: i64) -> Option<String> {
    chrono::DateTime::from_timestamp(secs, 0).map(|d| d.format("%Y-%m-%dT%H:%M:%SZ").to_string())
}

pub struct Pattern {
    pub pattern: String,
    pub count: u64,
    pub first: Option<i64>,
    pub last: Option<i64>,
    pub sample: String,
}

impl Pattern {
    fn to_json(&self) -> Value {
        json!({ "pattern": self.pattern, "count": self.count, "first_seen": self.first.and_then(iso), "last_seen": self.last.and_then(iso), "sample": self.sample })
    }
}

/// Logs grouped by signature, most frequent first.
pub fn group_patterns(logs: &[Log]) -> Vec<Pattern> {
    grouped(logs, false).0
}

/// A pm2 batch's application logs, each as `(its pattern, its own text, unix seconds)`; `errors`: only its ERROR /
/// FATAL lines when it has any (an error summary's batch matched for them, not for its INFO neighbours).
fn batch_entries(message: &str, errors: bool) -> Option<Vec<(String, String, Option<i64>)>> {
    let lines = applog::batch_in_field(message)?;
    let read: Vec<_> = lines.into_iter().map(|(text, o)| (applog::app_log_of(&o), text)).collect();
    let bad = |a: &Option<applog::AppLog>| a.as_ref().is_some_and(|a| a.level.tone == applog::Tone::Bad);
    let keep_bad = errors && read.iter().any(|(a, _)| bad(a));
    Some(
        read.into_iter()
            .filter(|(a, _)| !keep_bad || bad(a))
            .map(|(a, text)| match a {
                // The level by name, kept whole (pino's 35 would else read as a number).
                Some(a) if !a.text.is_empty() => {
                    let said = super::loose::loose_message(&a.text).unwrap_or(a.text);
                    (format!("{} {}", a.level.name.chars().take(20).collect::<String>(), pattern_of(&said)), text, a.at.map(|ms| ms.div_euclid(1000)))
                }
                a => (pattern_of(&json_message(&text).unwrap_or_else(|| text.clone())), text, a.and_then(|a| a.at).map(|ms| ms.div_euclid(1000))),
            })
            .collect(),
    )
}

/// Patterns, with how many sampled logs were pm2 batches and the application logs they held (each grouped on its own,
/// owner 2026-12-01: a batch is not one garbled pattern).
pub(super) fn grouped(logs: &[Log], errors: bool) -> (Vec<Pattern>, (usize, usize)) {
    let mut by: BTreeMap<String, Pattern> = BTreeMap::new();
    let mut batches = (0, 0);
    let mut count = |key: String, sample: &str, time: Option<i64>| {
        let p = by.entry(key.clone()).or_insert_with(|| Pattern { pattern: key, count: 0, first: None, last: None, sample: sample_text(sample) });
        p.count += 1;
        if let Some(t) = time {
            p.first = Some(p.first.map_or(t, |f| f.min(t)));
            p.last = Some(p.last.map_or(t, |l| l.max(t)));
        }
    };
    for log in logs {
        let message = message_of(log);
        if let Some(entries) = batch_entries(&message, errors) {
            batches = (batches.0 + 1, batches.1 + entries.len());
            for (key, text, at) in entries {
                count(key, &text, at.or(log.time));
            }
            continue;
        }
        count(pattern_of(json_message(&message).or_else(|| super::loose::loose_message(&message)).as_deref().unwrap_or(&message)), &message, log.time);
    }
    let mut out: Vec<Pattern> = by.into_values().collect();
    out.sort_by(|a, b| b.count.cmp(&a.count).then(a.pattern.cmp(&b.pattern)));
    (out, batches)
}

/// Advice when many sampled logs are Node util.inspect output cut short (`[Object]`, `... N more items`): at least 5
/// of them and a fifth of the sample. `None` otherwise.
pub(super) fn cut_advice(logs: &[Log]) -> Option<Value> {
    // What a log said: each pm2 batch line's msg, a JSON line's msg, else its text.
    let said = |text: String| -> Vec<String> {
        let msg = |o: &serde_json::Map<String, Value>| ["msg", "message"].iter().find_map(|k| o.get(*k)?.as_str().map(str::to_owned));
        match applog::batch_in_field(&text) {
            Some(lines) => lines.iter().filter_map(|(_, o)| msg(o)).collect(),
            None => match serde_json::from_str::<Value>(text.trim()) {
                Ok(Value::Object(o)) => msg(&o).into_iter().collect(),
                _ => vec![text],
            },
        }
    };
    let cut = logs.iter().filter(|log| said(message_of(log)).iter().any(|t| super::loose::cut_short(t))).count();
    let total = logs.len();
    (cut >= 5 && cut * 5 >= total).then(|| {
        json!({
            "en": format!("{cut} of {total} sampled logs are Node util.inspect output cut short ([Object], ... more items); logging JSON (JSON.stringify or a JSON logger) would keep whole objects."),
            "zh": format!("抽样的 {total} 条里有 {cut} 条是 Node 打印格式且被截断（[Object]、... more items），改为输出 JSON 日志可以保留完整对象。"),
        })
    })
}

/// What a sample's pm2 batches were split into, for an answer; `None` when it had none.
pub(super) fn batches_json((logs, lines): (usize, usize)) -> Option<Value> {
    (logs > 0).then(|| json!({ "sls_logs": logs, "app_logs": lines, "note": "pm2 batches were split: each application log in one is counted in its own pattern, so pattern counts are application logs" }))
}

pub struct Sample {
    pub logs: Vec<Log>,
    pub pages: u32,
    pub complete: bool,
}

/// Up to `max` of the newest logs `s` matches, 100 a page, four pages at a time, stopping at the first short page.
pub async fn sample(t: &Target, s: &Search<'_>, max: u32) -> Result<Sample, BridgeError> {
    let pages = max.div_ceil(PAGE).max(1);
    let mut out = Sample { logs: Vec::new(), pages: 0, complete: true };
    let mut next = 0;
    while next < pages {
        let batch = next..(next + 4).min(pages);
        next = batch.end;
        for page in futures::future::join_all(batch.map(|p| logs(t, s, Some(PAGE), Some(p * PAGE), true))).await {
            let page = page?;
            out.pages += 1;
            out.complete &= page.complete;
            let short = page.logs.len() < PAGE as usize;
            out.logs.extend(page.logs);
            if short {
                out.logs.truncate(max as usize);
                return Ok(out);
            }
        }
    }
    out.logs.truncate(max as usize);
    Ok(out)
}

/// A summary kept under 64 KiB: samples are cut shorter until it fits.
pub(crate) fn fit(mut value: Value, samples: &[&str]) -> Value {
    for max in [512usize, 128, 0] {
        if value.to_string().len() <= MAX_SUMMARY_BYTES {
            return value;
        }
        value["truncated"] = json!(true);
        for key in samples {
            for p in value.pointer_mut(key).and_then(Value::as_array_mut).into_iter().flatten() {
                if let Some(s) = p.get("sample").and_then(Value::as_str) {
                    let cut: String = s.chars().take(max).collect();
                    p["sample"] = json!(cut);
                }
            }
        }
    }
    value
}

pub struct Where<'a> {
    pub project: &'a str,
    pub logstore: &'a str,
    pub from: i64,
    pub to: i64,
}

fn search<'a>(w: &'a Where<'a>, query: &'a str) -> Search<'a> {
    Search { project: w.project, logstore: w.logstore, from: w.from, to: w.to, query: Some(query), topic: None }
}

fn checked_search(query: Option<&str>, what: &str) -> Result<String, BridgeError> {
    let q = query.map(str::trim).filter(|q| !q.is_empty()).unwrap_or("*").to_owned();
    if let Some(problem) = query_problems(&q).first() {
        return Err(BridgeError::invalid(problem));
    }
    if is_analytic(&q) {
        return Err(BridgeError::invalid(format!("{what} takes a search without a | part")));
    }
    Ok(q)
}

fn check_where(w: &Where<'_>) -> Result<(), BridgeError> {
    check_name("project", w.project)?;
    check_name("logstore", w.logstore)?;
    check_range(w.from, w.to)
}

/// `sls_patterns`.
pub async fn patterns(t: &Target, w: &Where<'_>, query: Option<&str>, top: Option<u32>) -> Result<Value, BridgeError> {
    check_where(w)?;
    let q = checked_search(query, "sls_patterns")?;
    let top = top.unwrap_or(10);
    if top == 0 || top as usize > MAX_TOP {
        return Err(BridgeError::invalid("top is 1-20"));
    }
    let s = search(w, &q);
    let total = histogram(t, &s).await?;
    let sampled = sample(t, &s, MAX_SAMPLE).await?;
    let (groups, batches) = grouped(&sampled.logs, false);
    let mut value = json!({
        "query": q,
        "patterns": groups.iter().take(top as usize).map(Pattern::to_json).collect::<Vec<_>>(),
        "patterns_total": groups.len(),
        "sampling": {
            "matched": total.total,
            "sampled": sampled.logs.len(),
            "pages": sampled.pages,
            "newest_first": true,
            "complete": total.complete && sampled.complete && (sampled.logs.len() as u64) >= total.total,
        },
        "truncated": groups.len() > top as usize,
    });
    if let Some(b) = batches_json(batches) {
        value["sampling"]["batches"] = b;
    }
    if let Some(advice) = cut_advice(&sampled.logs) {
        value["advice"] = advice;
    }
    Ok(fit(value, &["/patterns"]))
}

/// The default error filter: the level-like and message-like fields the logstore indexes, else full text.
pub fn error_filter(index: &Index) -> Result<String, BridgeError> {
    let mut parts = Vec::new();
    if let Some(l) = field_named(index, LEVEL).filter(|l| l.kind == "text") {
        parts.push(format!("{}: error", l.name));
    }
    if let Some(m) = field_named(index, MESSAGE).filter(|m| m.kind == "text") {
        parts.push(format!("{}: error", m.name));
    }
    if parts.is_empty() && index.full_text {
        parts.push("error".into());
    }
    if parts.is_empty() {
        return Err(BridgeError::invalid("this logstore indexes no level or message field and has no full-text index: pass filter (sls_index lists its fields)"));
    }
    Ok(parts.join(" or "))
}

/// The group-by field: the one asked (an indexed field), else a pod field the logstore indexes, else `__source__`.
pub fn group_field(index: &Index, asked: Option<&str>) -> Result<String, BridgeError> {
    match asked.map(str::trim).filter(|a| !a.is_empty()) {
        Some(a) if a == "__source__" || a == "__topic__" || all_fields(index).iter().any(|f| f.name == a) => Ok(a.to_owned()),
        Some(a) => Err(BridgeError::invalid(format!("group_by {a} is not an indexed field (sls_index lists them)"))),
        None => Ok(field_named(index, POD).map_or_else(|| "__source__".to_owned(), |f| f.name.clone())),
    }
}

/// `sls_error_summary`.
pub async fn error_summary(t: &Target, w: &Where<'_>, filter: Option<&str>, group_by: Option<&str>) -> Result<Value, BridgeError> {
    check_where(w)?;
    if let Some(f) = filter {
        checked_search(Some(f), "filter")?;
    }
    let idx = index(t, w.project, w.logstore).await?;
    let filter = match filter.map(str::trim).filter(|f| !f.is_empty()) {
        Some(f) => f.to_owned(),
        None => error_filter(&idx)?,
    };
    checked_search(Some(&filter), "filter")?;
    let group = group_field(&idx, group_by)?;
    let total_sql = format!("{filter} | select count(*) as n");
    // Not `first` / `last`: SLS reserves them, and such an alias fails the whole query as a syntax error.
    let groups_sql = format!("{filter} | select {} as g, count(*) as n, min(__time__) as first_seen, max(__time__) as last_seen group by g order by n desc limit {MAX_GROUPS}", quoted(&group));
    // Three independent reads at once (the AI's call already took its one turn of the rate limit).
    let (total_s, groups_s, sample_s) = (search(w, &total_sql), search(w, &groups_sql), search(w, &filter));
    let (total, groups, sampled) = tokio::try_join!(sql_rows(t, &total_s), sql_rows(t, &groups_s), sample(t, &sample_s, PAGE))?;
    let count = |r: &Value, k: &str| r.get(k).and_then(|v| v.as_u64().or_else(|| v.as_str()?.parse().ok())).unwrap_or(0);
    let secs = |r: &Value, k: &str| r.get(k).and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse::<f64>().ok().map(|f| f as i64)));
    let total_n = total.rows.first().map_or(0, |r| count(r, "n"));
    let rows: Vec<Value> = groups
        .rows
        .iter()
        .map(|r| {
            let value = r.get("g").and_then(|g| g.as_str().map(str::to_owned).or_else(|| (!g.is_null()).then(|| g.to_string())));
            json!({ "value": value.map(|v| sample_text(&v)), "count": count(r, "n"), "first_seen": secs(r, "first_seen").and_then(iso), "last_seen": secs(r, "last_seen").and_then(iso) })
        })
        .collect();
    let in_groups: u64 = rows.iter().map(|r| r["count"].as_u64().unwrap_or(0)).sum();
    let (patterns, batches) = grouped(&sampled.logs, true);
    let mut value = json!({
        "filter": filter,
        "group_by": group,
        "total": total_n,
        "groups": rows,
        "groups_truncated": groups.rows.len() as u32 >= MAX_GROUPS && in_groups < total_n,
        "top_patterns": patterns.iter().take(5).map(Pattern::to_json).collect::<Vec<_>>(),
        "patterns_from": { "sampled": sampled.logs.len(), "newest_first": true },
        // The counts (SQL) and the patterns (a sample of the newest logs) are complete or not each on their own.
        "coverage": { "complete": total.complete && groups.complete && sampled.complete, "sql_complete": total.complete && groups.complete, "sample_complete": sampled.complete, "scanned": total.processed_rows.or(groups.processed_rows) },
        "counts_are": counts_note(&idx),
        "truncated": false,
    });
    if let Some(b) = batches_json(batches) {
        value["patterns_from"]["batches"] = b;
    }
    if let Some(advice) = cut_advice(&sampled.logs) {
        value["advice"] = advice;
    }
    Ok(fit(value, &["/top_patterns"]))
}

/// Logs a minute.
fn rate(count: u64, from: i64, to: i64) -> f64 {
    count as f64 * 60.0 / (to - from).max(1) as f64
}

/// A rate as people read it: whole numbers from 10 up, one decimal below.
fn per_min(r: f64) -> String {
    if r >= 10.0 { format!("{r:.0}") } else { format!("{r:.1}") }
}

/// What a sample is: its size against the window's total, and the time its logs cover.
fn sample_json(s: &Sample, total: u64) -> Value {
    let times = s.logs.iter().filter_map(|l| l.time);
    json!({ "size": s.logs.len(), "total": total, "from": times.clone().min().and_then(iso), "to": times.max().and_then(iso) })
}

/// Up to `max` logs of a window. A window with more logs than that is read in 10 equal slices, `max / 10` newest of
/// each, so the sample spans the window instead of its last seconds (CP UAT 2026-11-29: 500 of 97,659 logs covered
/// ~2 s). Shortcut: slices weigh the same whatever their volume; read per-slice counts if a window's volume is uneven.
async fn spread_sample(t: &Target, w: &Where<'_>, q: &str, total: u64, max: u32) -> Result<Sample, BridgeError> {
    const SLICES: i64 = 10;
    if total <= u64::from(max) || w.to - w.from < SLICES {
        return sample(t, &search(w, q), max).await;
    }
    let step = (w.to - w.from) / SLICES;
    let slices: Vec<Where<'_>> = (0..SLICES).map(|i| Where { project: w.project, logstore: w.logstore, from: w.from + i * step, to: if i == SLICES - 1 { w.to } else { w.from + (i + 1) * step } }).collect();
    let per = max / SLICES as u32;
    let mut out = Sample { logs: Vec::new(), pages: 0, complete: true };
    let searches: Vec<Search<'_>> = slices.iter().map(|s| search(s, q)).collect();
    for one in futures::future::join_all(searches.iter().map(|s| sample(t, s, per))).await {
        let one = one?;
        out.pages += one.pages;
        out.complete &= one.complete;
        out.logs.extend(one.logs);
    }
    Ok(out)
}

/// `sls_compare`: counts and rates of both windows, and the patterns not seen in the baseline's sample or grown at least
/// twofold (estimated from samples of up to 500 logs each, scaled to the counts).
pub async fn compare(t: &Target, project: &str, logstore: &str, query: Option<&str>, base: (i64, i64), now: (i64, i64)) -> Result<Value, BridgeError> {
    const COMPARE_SAMPLE: u32 = 500;
    let wb = Where { project, logstore, from: base.0, to: base.1 };
    let wn = Where { project, logstore, from: now.0, to: now.1 };
    check_where(&wb)?;
    check_where(&wn)?;
    let q = checked_search(query, "sls_compare")?;
    let (hb, hn) = (histogram(t, &search(&wb, &q)).await?, histogram(t, &search(&wn, &q)).await?);
    let (sb, sn) = tokio::try_join!(spread_sample(t, &wb, &q, hb.total, COMPARE_SAMPLE), spread_sample(t, &wn, &q, hn.total, COMPARE_SAMPLE))?;
    let (rb, rn) = (rate(hb.total, base.0, base.1), rate(hn.total, now.0, now.1));
    // A pattern's rate a minute in a window: its share of the sample times the window's rate.
    let shares = |s: &Sample, r: f64| -> BTreeMap<String, (f64, Pattern)> {
        let n = s.logs.len().max(1) as f64;
        group_patterns(&s.logs).into_iter().map(|p| (p.pattern.clone(), (p.count as f64 / n * r, p))).collect()
    };
    let (pb, pn) = (shares(&sb, rb), shares(&sn, rn));
    let mut changed: Vec<(f64, Value)> = Vec::new();
    for (key, (now_rate, p)) in &pn {
        let before = pb.get(key).map(|(r, _)| *r);
        let kind = match before {
            // Only a sample of the baseline was read: absent there is not proof it never happened.
            None => "not_seen_in_baseline_sample",
            Some(b) if *now_rate >= b * 2.0 => "increased",
            _ => continue,
        };
        let mut row = p.to_json();
        row["change"] = json!(kind);
        row["rate_per_min"] = json!({ "baseline": before.unwrap_or(0.0), "current": now_rate, "estimated": true });
        row["estimate_zh"] = json!(format!("样本中出现 {} 次，估算每分钟约 {} 次", p.count, per_min(*now_rate)));
        row["estimate_en"] = json!(format!("seen {} times in the sample; estimated about {} a minute", p.count, per_min(*now_rate)));
        changed.push((*now_rate - before.unwrap_or(0.0), row));
    }
    changed.sort_by(|a, b| b.0.total_cmp(&a.0));
    let more = changed.len() > MAX_TOP;
    let percent = (rb != 0.0).then(|| (rn - rb) / rb * 100.0);
    let value = json!({
        "query": q,
        "baseline": { "from": iso(base.0), "to": iso(base.1), "count": hb.total, "rate_per_min": rb, "complete": hb.complete, "sampled": sb.logs.len(), "sample": sample_json(&sb, hb.total) },
        "current": { "from": iso(now.0), "to": iso(now.1), "count": hn.total, "rate_per_min": rn, "complete": hn.complete, "sampled": sn.logs.len(), "sample": sample_json(&sn, hn.total) },
        "rates_are": "pattern rates are estimates: a pattern's share of the sample times the window's measured rate",
        "delta": { "count": hn.total as i64 - hb.total as i64, "rate_per_min": rn - rb, "rate_percent": percent, "zh": change_zh(hb.total, hn.total, percent) },
        "patterns": changed.into_iter().take(MAX_TOP).map(|(_, v)| v).collect::<Vec<_>>(),
        "truncated": more,
    });
    Ok(fit(value, &["/patterns"]))
}

/// The change between two windows in words: no percent off a zero baseline (both counts kept), and a zero now is
/// only "no matching logs then", never "recovered" on its own (CP UAT 2026-11-29 #24).
pub(crate) fn change_zh(base: u64, now: u64, percent: Option<f64>) -> String {
    match (base, now, percent) {
        (0, _, _) | (_, _, None) => format!("基线为零，无法计算百分比（基线 {base} 条，当前 {now} 条）"),
        (_, 0, _) => format!("当前窗口 0 条（基线 {base} 条）：只说明这段时间没有匹配的日志，不能单凭短窗口为零判定已恢复，请再看之后的窗口"),
        (_, _, Some(p)) => format!("每分钟速率变化 {p:+.1}%（基线 {base} 条，当前 {now} 条）"),
    }
}

// --- one id -----------------------------------------------------------------------------------------------

/// What the counts count: logs, and requests only when an indexed request / trace id field can tell them apart (CP UAT
/// 2026-11-29 #14: 34 error logs, no request id: the affected requests are unknown).
pub(crate) fn counts_note(index: &Index) -> String {
    let id = all_fields(index).into_iter().find(|f| !f.name.to_ascii_lowercase().contains("span") && ID_FIELDS.iter().any(|n| f.name.eq_ignore_ascii_case(n)));
    match id {
        Some(f) => format!("这里是日志条数；受影响请求数要按 {} 去重另算", f.name),
        None => "只能报告日志条数，受影响请求数未知（这个 logstore 没有可去重的请求 ID 字段）".to_owned(),
    }
}

/// Field names a request or trace id is usually logged under (`sls_find`), matched ignoring case.
const ID_FIELDS: &[&str] = &["requestId", "request_id", "traceId", "trace_id", "x-penguin-id", "x_penguin_id", "reqId", "req_id", "spanId", "span_id"];

/// A field as a search names it: quoted when it holds more than letters, digits, `_` and `.`.
fn field_ref(name: &str) -> String {
    if name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
        name.to_owned()
    } else {
        quoted(name)
    }
}

/// `sls_find`: the logs carrying one request / trace id, newest first. It searches the id fields the logstore really
/// indexes (`fields` when given, else the usual names), or full text when it indexes none of them.
pub async fn find(t: &Target, w: &Where<'_>, id: &str, fields: &[String], limit: Option<u32>) -> Result<Value, BridgeError> {
    check_where(w)?;
    let id = id.trim();
    if id.is_empty() || id.len() > 256 || !id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.:/+=@".contains(c)) {
        return Err(BridgeError::invalid("id is 1-256 letters, digits or - _ . : / + = @"));
    }
    let limit = limit.unwrap_or(20);
    if limit == 0 || limit > PAGE {
        return Err(BridgeError::invalid("limit is 1-100"));
    }
    let idx = super::cached_index(t, w.project, w.logstore).await?;
    let known = all_fields(&idx);
    let searched: Vec<String> = if fields.is_empty() {
        known.iter().filter(|f| ID_FIELDS.iter().any(|n| f.name.eq_ignore_ascii_case(n))).map(|f| f.name.clone()).collect()
    } else {
        if let Some(f) = fields.iter().find(|f| !known.iter().any(|k| &k.name == *f)) {
            return Err(BridgeError::invalid(format!("{f} is not an indexed field (sls_index lists them)")));
        }
        fields.to_vec()
    };
    let phrase = format!("\"{id}\"");
    let query = if !searched.is_empty() {
        searched.iter().map(|f| format!("{}: {phrase}", field_ref(f))).collect::<Vec<_>>().join(" or ")
    } else if idx.full_text {
        phrase.clone()
    } else {
        return Err(BridgeError::invalid(format!("this logstore indexes none of {} and has no full-text index: pass fields (sls_index lists them)", ID_FIELDS.join(", "))));
    };
    let (mut page, mut more) = id_logs(t, w, &query, limit).await?;
    let mut out = json!({
        "id": id,
        "query": query,
        "searched_fields": searched,
        "full_text": searched.is_empty(),
        "hint": "pass a log's packId / packMeta to sls_context for what was logged around it",
    });
    // CP UAT 2026-12-01: the id was logged under reqid, a field this logstore does not index, so its indexed id fields
    // found nothing. With full text on, the quoted id is searched there too, in the same window (fields the caller
    // named are searched as named).
    if fields.is_empty() && !searched.is_empty() && page.logs.is_empty() && idx.full_text {
        (page, more) = id_logs(t, w, &phrase, limit).await?;
        out["field_query"] = json!(query);
        out["query"] = json!(phrase);
        out["full_text"] = json!(true);
        out["fallback"] = json!("full_text");
        out["fallback_note"] = json!(format!("{} found nothing, so the id was searched in full text", searched.join(", ")));
    }
    out["logs"] = json!(page.logs);
    out["complete"] = json!(page.complete);
    out["more"] = json!(more);
    Ok(out)
}

/// The newest `limit` logs `query` matches, and whether more exist: one past the limit decides (CP UAT 2026-11-29:
/// exactly 7 logs, limit 7, said more).
async fn id_logs(t: &Target, w: &Where<'_>, query: &str, limit: u32) -> Result<(super::Logs, bool), BridgeError> {
    let probe = (limit + 1).min(PAGE);
    let mut page = logs(t, &search(w, query), Some(probe), None, true).await?;
    let mut more = page.logs.len() as u32 > limit;
    if probe == limit && page.logs.len() as u32 == limit {
        more = !logs(t, &search(w, query), Some(1), Some(limit), true).await?.logs.is_empty();
    }
    page.logs.truncate(limit as usize);
    Ok((page, more))
}

// --- one log in its place -----------------------------------------------------------------------------------

/// SLS lists every log of a later minute before every log of an earlier one (newest first; oldest first the other way
/// round), so `locate` counts whole minutes (plan sls-open-in-place §2.2; Phase 0 P2a, P2a′).
pub const GRAIN: i64 = 60;
/// Most reads one look of `locate` makes (Phase 0 P10); past them, `too_many`.
pub const LOCATE_READS: u32 = 20;
/// Most logs listed before the log's minute that `locate` reads past (Phase 0 P5: SLS reads whole at 1M); `too_deep`.
pub const LOCATE_DEPTH: u64 = 1_000_000;
/// How long `locate` looks (Phase 0 P9: a count and a read take p95 681 ms); past it, `timeout`. 3 s in tests.
pub const LOCATE_DEADLINE: Duration = Duration::from_secs(if cfg!(test) { 3 } else { 20 });
/// Most SLS calls one `locate` makes, re-asks included (plan §2.2 'Worst case': 26, so 32 for an open): its looks share
/// all but two, kept for the one context call and page 1; past them, a look answers as when its reads are used up.
pub const LOCATE_CALLS: u32 = 26;

/// What one look of `locate` found.
enum Look {
    /// The page holding the log, cut from the read that found it, and `located`.
    Found(Logs, Value),
    /// `located` for a log not placed.
    Not(Value),
    /// The reads covered the log's minute from start to end and the log is not in them.
    Missed,
}

fn not_placed(why: &str) -> Value {
    json!({ "found": false, "why": why })
}

fn is_log(l: &Log, (_, pack_id, pack_meta): (i64, &str, &str)) -> bool {
    l.pack_id.as_deref() == Some(pack_id) && l.pack_meta.as_deref() == Some(pack_meta)
}

/// One log in its place in a search, for the logs page and an AI's `sls_logs` with `at`: the page of `size` logs (1-100,
/// default 100), listed `reverse` (newest first), that holds the log `(time, packId, packMeta)`, and `located`
/// {found: true, offset, page, row}; or page 1 and {found: false, why}, plus `read` (too_many), `before` (too_deep) or
/// `seconds` (timeout). The log is matched by its pair only; its time only picks its minute.
pub async fn locate(t: &Target, s: &Search<'_>, log: (i64, &str, &str), size: Option<u32>, reverse: bool) -> Result<(Logs, Value), BridgeError> {
    let query = s.checked()?;
    check_pack("packId", log.1)?;
    check_pack("packMeta", log.2)?;
    let size = size.unwrap_or(MAX_LINES);
    if size == 0 || size > MAX_LINES {
        return Err(BridgeError::invalid(format!("line is 1-{MAX_LINES}")));
    }
    let (mut first, mut left) = (None, LOCATE_CALLS - 2);
    let (page, located) = if is_analytic(&query) {
        (None, not_placed("analytic"))
    } else if log.0 < s.from || log.0 >= s.to {
        (None, not_placed("outside_window"))
    } else {
        match tokio::time::timeout(LOCATE_DEADLINE, walk(t, s, log, size, reverse, &mut first, &mut left)).await {
            Ok(walked) => walked?,
            Err(_) => (None, json!({ "found": false, "why": "timeout", "seconds": LOCATE_DEADLINE.as_secs() })),
        }
    };
    let page = match (page, first) {
        (Some(page), _) => page,
        // Not placed: page 1, from a read at offset 0 when one was made.
        (None, Some(read)) => cut(read, 0, size),
        (None, None) => logs(t, s, Some(size), Some(0), reverse).await?,
    };
    Ok((page, located))
}

/// `locate`'s looks: at the log's own time, and once more at the time SLS gives it when that is another minute of the
/// window (a hand-typed link). `first` keeps a read made at offset 0, for page 1; `left`: the looks' SLS calls.
async fn walk(t: &Target, s: &Search<'_>, log: (i64, &str, &str), size: u32, reverse: bool, first: &mut Option<Logs>, left: &mut u32) -> Result<(Option<Logs>, Value), BridgeError> {
    let (mut time, mut looked) = (log.0, false);
    loop {
        match look(t, s, log, time, size, reverse, first, left).await? {
            Look::Found(page, located) => return Ok((Some(page), located)),
            Look::Not(located) => return Ok((None, located)),
            // SLS said where the log is, and it is not listed there either.
            Look::Missed if looked => return Ok((None, not_placed("not_in_search"))),
            Look::Missed => looked = true,
        }
        let chosen = match OFFER_ROLES.scope(false, context(t, s.project, s.logstore, log.1, log.2, 0, 1)).await {
            // Phase 0 P11: a pair SLS does not have (expired, or made up) is a QUERY_ERROR.
            Err(e) if e.code == "QUERY_ERROR" => return Ok((None, not_placed("gone"))),
            Err(_) => return Ok((None, not_placed("not_found"))),
            Ok(around) => around.logs.into_iter().find(|l| l.index == Some(0) && is_log(l, log)),
        };
        match chosen.map(|l| l.time) {
            None => return Ok((None, not_placed("gone"))),
            Some(Some(r)) if r - r.rem_euclid(GRAIN) != time - time.rem_euclid(GRAIN) && (s.from..s.to).contains(&r) => time = r,
            Some(_) => return Ok((None, not_placed("not_in_search"))),
        }
    }
}

/// One look in the minute of `time`: count the logs listed before that minute, read from one row before the count (so
/// with a right count the first row is in an earlier-listed minute), step back while the reads do not cover the
/// minute's start (twice at most), read on while they do not cover its end. Each SLS call spends one of `left`.
#[allow(clippy::too_many_arguments)]
async fn look(t: &Target, s: &Search<'_>, log: (i64, &str, &str), time: i64, size: u32, reverse: bool, first: &mut Option<Logs>, left: &mut u32) -> Result<Look, BridgeError> {
    let m = time - time.rem_euclid(GRAIN);
    let (from, to) = if reverse { (m + GRAIN, s.to) } else { (s.from, m) };
    let before = if from < to { count_before(t, &Search { from, to, ..*s }, left).await? } else { 0 };
    if before > LOCATE_DEPTH {
        return Ok(Look::Not(json!({ "found": false, "why": "too_deep", "before": before })));
    }
    let earlier = |l: &Log| l.time.is_some_and(|secs| if reverse { secs >= m + GRAIN } else { secs < m });
    let past = |l: &Log| l.time.is_some_and(|secs| if reverse { secs < m } else { secs >= m + GRAIN });
    // Offsets and reads are whole pages, so the page that holds the log lies inside the read that finds it.
    let (page_size, r) = (u64::from(size), u64::from(size * (MAX_LINES / size)));
    let mut o = if before > 0 { page_size * ((before - 1) / page_size) } else { 0 };
    let (mut lo, mut hi, mut back, mut start, mut end) = (o, o, 0, false, false);
    let (mut in_minute, mut all_earlier) = (HashSet::new(), true);
    for _ in 0..LOCATE_READS {
        if !spend(left) {
            break;
        }
        let read = whole_read(t, s, r, o, reverse, left).await?;
        // A read SLS did not finish may lack rows listed before the log: the pair in it gives no exact place.
        if let Some(i) = read.logs.iter().position(|l| is_log(l, log)).filter(|_| read.complete) {
            let n = o + i as u64;
            let row = n % page_size;
            return Ok(Look::Found(cut(read, (n - row - o) as usize, size), json!({ "found": true, "offset": n, "page": n / page_size + 1, "row": row })));
        }
        for l in read.logs.iter().filter(|l| !earlier(l)) {
            all_earlier = false;
            if !past(l) {
                in_minute.insert((l.pack_id.clone(), l.pack_meta.clone()));
            }
        }
        let len = read.logs.len() as u64;
        if o <= lo {
            lo = o;
            start = o == 0 || read.logs.first().is_some_and(earlier);
        }
        if o >= hi {
            hi = o + len;
            end = len < r || read.logs.last().is_some_and(past);
        }
        let complete = read.complete;
        if o == 0 {
            *first = Some(read);
        }
        if !complete {
            return Ok(Look::Not(not_placed("incomplete")));
        }
        if !start {
            // The count was too high, or the read empty: the R logs before the reads.
            if back == 2 {
                return Ok(Look::Not(not_placed("incomplete")));
            }
            back += 1;
            o = lo.saturating_sub(r);
        } else if !end {
            // The count was too low: the R logs after them.
            o = hi;
        } else {
            return Ok(Look::Missed);
        }
    }
    // The reads used up, or the calls.
    Ok(Look::Not(if !start || all_earlier { not_placed("incomplete") } else { json!({ "found": false, "why": "too_many", "read": in_minute.len() }) }))
}

/// Takes one of the SLS calls `locate`'s looks have left; false when none is.
fn spend(left: &mut u32) -> bool {
    if *left == 0 {
        return false;
    }
    *left -= 1;
    true
}

/// The logs `s` matches over its range, for `locate`: the histogram's buckets inside the range, asked once more when SLS
/// did not finish; a role refused the chart: count(*), and no count at all (none, or no call left) is 0. A refusal asks
/// no other role.
async fn count_before(t: &Target, s: &Search<'_>, left: &mut u32) -> Result<u64, BridgeError> {
    OFFER_ROLES
        .scope(false, async {
            if !spend(left) {
                return Ok(0);
            }
            let mut chart = histogram(t, s).await;
            if chart.as_ref().is_ok_and(|h| !h.complete) && spend(left) {
                chart = histogram(t, s).await;
            }
            match chart {
                Ok(h) => Ok(h.buckets.iter().filter(|b| b.from >= s.from && b.to <= s.to).map(|b| b.count).sum()),
                Err(e) if e.code == "ROLE_DENIED" => Ok(if spend(left) { super::count(t, s).await.map_or(0, |(n, _)| n) } else { 0 }),
                Err(e) => Err(e),
            }
        })
        .await
}

/// GetLogs (its call already spent), asked once more when SLS did not finish and a call is left.
async fn whole_read(t: &Target, s: &Search<'_>, line: u64, offset: u64, reverse: bool, left: &mut u32) -> Result<Logs, BridgeError> {
    let read = logs(t, s, Some(line as u32), Some(offset as u32), reverse).await?;
    if read.complete || !spend(left) {
        return Ok(read);
    }
    logs(t, s, Some(line as u32), Some(offset as u32), reverse).await
}

/// The `size` logs of `read` from its row `from`: their own count, and more when logs follow them.
fn cut(mut read: Logs, from: usize, size: u32) -> Logs {
    let end = (from + size as usize).min(read.logs.len());
    let more = end < read.logs.len() || read.more;
    read.logs.truncate(end);
    read.logs.drain(..from.min(end));
    Logs { count: read.logs.len() as u64, more, ..read }
}
