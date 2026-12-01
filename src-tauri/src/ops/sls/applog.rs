//! Application logs inside an SLS log (owner 2026-12-01, docs/upgrade/sls-nested-logs-plan-2026-12-01.md), the Rust
//! twin of `src/workbench/vault/sls/slsAppLog.ts` with the same rules and the same fixtures: pm2 in JSON mode puts
//! several pino lines into one SLS log, as one string of JSON lines (`batch_in`); each line reads as one application
//! log (`app_log_of`): its time in MYT to the millisecond, its level by name, its text, its trace.
use chrono::{DateTime, FixedOffset};
use serde_json::{json, Map, Value};

use super::loose;

/// shortcut: a string longer than this is not split (as the screen), it stays the text it is. Bytes here, UTF-16 units
/// in the screen's twin: the same for the ASCII logs seen.
pub const BATCH_MAX_BYTES: usize = 256 * 1024;
/// Most bytes of a label before the JSON in a field (`11:43:32 5|auth-app | {…}`), as the screen's `LABEL_MOST`.
const LABEL_MOST: usize = 120;

/// One line of a batch: its text as written, and the object it is.
pub type Line = (String, Map<String, Value>);

/// The objects a string of JSON lines holds, in order: two or more lines that are not blank, every one of them a whole
/// JSON object with something in it; `None` for anything else (one bad line and the whole string stays text).
pub fn batch_in(text: &str) -> Option<Vec<Line>> {
    if text.len() > BATCH_MAX_BYTES || !text.contains('\n') {
        return None;
    }
    let lines: Vec<&str> = text.split('\n').map(str::trim).filter(|l| !l.is_empty()).collect();
    if lines.len() < 2 {
        return None;
    }
    lines
        .into_iter()
        .map(|line| {
            if !line.starts_with('{') || !line.ends_with('}') {
                return None;
            }
            match serde_json::from_str::<Value>(line) {
                Ok(Value::Object(o)) if !o.is_empty() => Some((line.to_owned(), o)),
                _ => None,
            }
        })
        .collect()
}

/// The batch a field holds: the field itself, or a string in the JSON object it holds after a short one-line label
/// (pm2: `HH:mm:ss N|app | {"message":"<lines>","timestamp":…}`).
pub fn batch_in_field(value: &str) -> Option<Vec<Line>> {
    if let Some(lines) = batch_in(value) {
        return Some(lines);
    }
    let text = value.trim();
    if text.len() > BATCH_MAX_BYTES || !text.ends_with('}') {
        return None;
    }
    let start = text.find(['{', '['])?;
    if start > LABEL_MOST || text[..start].contains('\n') {
        return None;
    }
    let Ok(Value::Object(o)) = serde_json::from_str::<Value>(&text[start..]) else { return None };
    o.values().filter_map(Value::as_str).find_map(batch_in)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Tone {
    Quiet,
    Info,
    Warn,
    Bad,
    Plain,
}

#[derive(Debug, PartialEq)]
pub struct Level {
    /// As written (30, "error", "INFO").
    pub level: String,
    /// Its name (INFO, WARN…), or the level as written when it has none (pino's 35).
    pub name: String,
    pub tone: Tone,
}

#[derive(Debug, PartialEq)]
pub struct AppLog {
    /// Epoch milliseconds, when the log says when it was written.
    pub at: Option<i64>,
    /// `HH:mm:ss.SSS` in MYT; empty without a time.
    pub clock: String,
    pub level: Level,
    /// msg, else message, else context, else body; empty without any.
    pub text: String,
    pub trace: Option<String>,
}

// pino / bunyan numbers. 35 is this company's own level between info and warn: shown as written, not guessed.
fn numbered(n: f64) -> Option<(&'static str, Tone)> {
    if n.fract() != 0.0 {
        return None;
    }
    Some(match n as i64 {
        10 => ("TRACE", Tone::Quiet),
        20 => ("DEBUG", Tone::Quiet),
        30 => ("INFO", Tone::Info),
        40 => ("WARN", Tone::Warn),
        50 => ("ERROR", Tone::Bad),
        60 => ("FATAL", Tone::Bad),
        _ => return None,
    })
}

fn named(name: &str) -> Option<Tone> {
    Some(match name.to_ascii_lowercase().as_str() {
        "trace" | "debug" | "verbose" | "silly" => Tone::Quiet,
        "info" | "notice" | "log" | "http" => Tone::Info,
        "warn" | "warning" => Tone::Warn,
        "error" | "err" | "fatal" | "critical" | "crit" | "alert" | "emerg" | "emergency" | "panic" => Tone::Bad,
        _ => return None,
    })
}

/// The first of `keys` the object has (not null), as the screen's `a ?? b ?? c`.
fn first<'a>(o: &'a Map<String, Value>, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| o.get(*k).filter(|v| !v.is_null()))
}

fn digits(text: &str, decimals: bool) -> bool {
    let mut parts = text.splitn(2, '.');
    let whole = parts.next().unwrap_or_default();
    let ok = |p: &str| !p.is_empty() && p.bytes().all(|b| b.is_ascii_digit());
    ok(whole) && parts.next().is_none_or(|d| decimals && ok(d))
}

pub fn level_of(o: &Map<String, Value>) -> Option<Level> {
    let raw = first(o, &["level", "severityText", "severity", "levelname"])?;
    let number = match raw {
        Value::Number(n) => n.as_f64(),
        Value::String(s) if s.is_empty() => return None,
        Value::String(s) if digits(s, false) => s.parse::<f64>().ok(),
        Value::String(_) => None,
        _ => return None,
    };
    let written = raw.as_str().map_or_else(|| raw.to_string(), str::to_owned);
    if let Some(n) = number {
        return Some(match numbered(n) {
            Some((name, tone)) => Level { level: written, name: name.to_owned(), tone },
            None => Level { name: written.clone(), level: written, tone: Tone::Plain },
        });
    }
    Some(match named(&written) {
        Some(tone) => Level { name: written.to_uppercase(), level: written, tone },
        None => Level { name: written.clone(), level: written, tone: Tone::Plain },
    })
}

/// Epoch milliseconds from a number of seconds, milliseconds, micro- or nanoseconds (by its size), or an ISO text.
pub fn moment_of(value: Option<&Value>) -> Option<i64> {
    let number = match value? {
        Value::Number(n) => n.as_f64()?,
        Value::String(s) if digits(s, true) => s.parse::<f64>().ok()?,
        Value::String(s) => return DateTime::parse_from_rfc3339(s).ok().map(|d| d.timestamp_millis()),
        _ => return None,
    };
    // 2001–2286 in each unit: seconds 1e9–1e10, ms 1e12–1e13, µs 1e15–1e16, ns 1e18–1e19.
    let ms = if number >= 1e18 {
        number / 1e6
    } else if number >= 1e15 {
        number / 1e3
    } else if number >= 1e12 {
        number
    } else if (1e9..1e10).contains(&number) {
        number * 1000.0
    } else {
        return None;
    };
    Some(ms.floor() as i64)
}

fn myt(at: i64) -> Option<DateTime<FixedOffset>> {
    DateTime::from_timestamp_millis(at).zip(FixedOffset::east_opt(8 * 3600)).map(|(d, z)| d.with_timezone(&z))
}

/// `HH:mm:ss.SSS` in MYT, whatever the Mac's time zone.
pub fn clock_of(at: i64) -> String {
    myt(at).map(|d| d.format("%H:%M:%S%.3f").to_string()).unwrap_or_default()
}

/// `YYYY-MM-DD HH:mm:ss.SSS MYT`: the clock with its day, for an AI.
pub fn time_myt(at: i64) -> Option<String> {
    myt(at).map(|d| d.format("%Y-%m-%d %H:%M:%S%.3f MYT").to_string())
}

fn text_of(o: &Map<String, Value>, keys: &[&str]) -> Option<String> {
    keys.iter().find_map(|k| o.get(*k).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned))
}

const TIME: &[&str] = &["time", "timestamp", "@timestamp", "ts"];
const SAID: &[&str] = &["msg", "message", "context", "body"];
const TRACE: &[&str] = &["trace_id", "traceId", "trace"];
const SPAN: &[&str] = &["span_id", "spanId"];

/// How an object reads as one application log; `None` when it is not one (it needs a level, and a time or some text).
pub fn app_log_of(o: &Map<String, Value>) -> Option<AppLog> {
    let level = level_of(o)?;
    let at = moment_of(first(o, TIME));
    let text = text_of(o, SAID).unwrap_or_default();
    if at.is_none() && text.is_empty() {
        return None;
    }
    Some(AppLog { at, clock: at.map(clock_of).unwrap_or_default(), level, text, trace: text_of(o, TRACE) })
}

/// An AI answer's `appLogs` for a log's fields: every line of each pm2 batch a field holds, in order, with the field it
/// came from, its line (from 1), its time in MYT, level as written and by name, trace and span ids, text, and the
/// line's object (`fields`; shortcut: keys in name order and integers past 64 bits rounded, the log's own field keeps
/// the exact text). `None`: no field holds a batch.
pub fn app_logs_json(fields: &Map<String, Value>) -> Option<Vec<Value>> {
    let mut out = Vec::new();
    for (name, value) in fields {
        let Some(lines) = value.as_str().and_then(batch_in_field) else { continue };
        for (i, (_, mut o)) in lines.into_iter().enumerate() {
            let level = level_of(&o);
            let text = text_of(&o, SAID).unwrap_or_default();
            for one in o.values_mut() {
                unpack(one, 0);
            }
            out.push(json!({
                "field": name,
                "line": i + 1,
                "timeMyt": moment_of(first(&o, TIME)).and_then(time_myt),
                "level": level.as_ref().map(|l| l.level.clone()),
                "levelName": level.map(|l| l.name),
                "traceId": text_of(&o, TRACE),
                "spanId": text_of(&o, SPAN),
                "text": text,
                "fields": o,
            }));
        }
    }
    (!out.is_empty()).then_some(out)
}

/// How many strings deep JSON inside JSON is unpacked, as the screen's `UNPACK_DEPTH`; deeper stays text.
const UNPACK_DEPTH: usize = 3;
/// shortcut: the JSON is looked for from the first 8 brackets only, as the screen's `jsonIn`.
const STARTS: usize = 8;

/// `value` with each string that holds an object or list replaced by it, `depth` strings deep already, as the
/// screen's `slsJson.unpack`: JSON, an object Node's util.inspect wrote, a pm2 batch (a list of its lines, not a level
/// deeper), or either after a short one-line label (`[MKT] {…}`) or as `key: value` lines. A string over 256 KB stays
/// text. `true` when something was unpacked.
fn unpack(value: &mut Value, depth: usize) -> bool {
    match value {
        Value::String(text) if depth < UNPACK_DEPTH && !loose::too_big(text) => match string_in(text, depth) {
            Some(inner) => {
                *value = inner;
                true
            }
            None => false,
        },
        Value::Array(items) => items.iter_mut().fold(false, |done, one| unpack(one, depth) | done),
        Value::Object(o) => o.values_mut().fold(false, |done, one| unpack(one, depth) | done),
        _ => false,
    }
}

fn string_in(text: &str, depth: usize) -> Option<Value> {
    let next = depth + 1;
    // ASCII whitespace, as the screen's `trimSpace`: `trim` and JS `trim` differ on U+0085 and U+FEFF.
    let trimmed = text.trim_matches(|c: char| c.is_ascii_whitespace());
    if trimmed.starts_with(['{', '[']) && trimmed.ends_with(['}', ']']) {
        if let Ok(mut inner @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str::<Value>(trimmed) {
            unpack(&mut inner, next);
            return Some(inner);
        }
    }
    if let Some(mut inner) = loose::inspect_value(trimmed) {
        unpack(&mut inner, next);
        return Some(inner);
    }
    if let Some(lines) = batch_in(text) {
        return Some(Value::Array(lines.into_iter().map(|(_, o)| boxed(Value::Object(o), depth)).collect()));
    }
    labelled_in(trimmed, next)
}

fn boxed(mut value: Value, depth: usize) -> Value {
    unpack(&mut value, depth);
    value
}

/// Fewer than this many UTF-16 units, on one line: a label, not a sentence.
fn label_like(label: &str) -> bool {
    !label.contains('\n') && label.encode_utf16().count() <= LABEL_MOST
}

/// What a string holds after a short one-line label (JSON first, then util.inspect), or as a first line then
/// `key: value` lines, the label left out; the screen's `labelledIn`.
fn labelled_in(text: &str, depth: usize) -> Option<Value> {
    if let Some((_, fields)) = loose::fields_value(text) {
        return Some(boxed(fields, depth));
    }
    if !text.ends_with(['}', ']']) {
        return None;
    }
    // A bracket in the label itself (`[MKT] {…}`) is passed over (the first 8 only, as the screen); past the label's
    // room, util.inspect is tried.
    for (start, _) in text.match_indices(['{', '[']).take(STARTS) {
        if !label_like(&text[..start]) {
            break;
        }
        if start == 0 {
            continue;
        }
        if let Ok(inner @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str::<Value>(&text[start..]) {
            let inner = boxed(inner, depth);
            return loose::worth_opening(&inner).then_some(inner);
        }
    }
    let (label, inner, _) = loose::inspect_in(text)?;
    label_like(label).then(|| boxed(inner, depth))
}

/// The label before a log's JSON, a pm2 `|` at its end left out; `None` when nothing is left.
fn label_of(text: &str) -> Option<String> {
    let text = text.trim_end();
    let text = text.strip_suffix('|').unwrap_or(text).trim();
    (!text.is_empty()).then(|| text.to_owned())
}

/// What a log value holds and the label before it, the twin of the screen's `slsJson.jsonIn`, and whether it reads
/// otherwise than the raw text as JSON (`changed`).
struct Read {
    label: Option<String>,
    kind: &'static str,
    value: Value,
    changed: bool,
}

fn read_in(text: &str) -> Option<Read> {
    // Before the JSON: `key: value` lines ending in a JSON block would else be one long label.
    if let Some((label, fields)) = loose::fields_value(text) {
        return Some(Read { label: label_of(label), kind: "json", value: boxed(fields, 0), changed: true });
    }
    if !text.trim_end().ends_with(['}', ']']) {
        return None;
    }
    for (start, _) in text.match_indices(['{', '[']).take(STARTS) {
        let Ok(mut value @ (Value::Object(_) | Value::Array(_))) = serde_json::from_str::<Value>(&text[start..]) else { continue };
        let unpacked = unpack(&mut value, 0);
        if !loose::worth_opening(&value) {
            continue;
        }
        let label = label_of(&text[..start]);
        return Some(Read { changed: unpacked || label.is_some(), label, kind: "json", value });
    }
    let (label, value, _) = loose::inspect_in(text)?;
    Some(Read { label: label_of(label), kind: "inspect", value: boxed(value, 0), changed: true })
}

/// The object or list a log value holds, as JSON: `(label, "json" | "inspect", value)`, strings in it unpacked
/// (`unpack`); `None` when it holds none worth opening. The screen's `jsonIn` reads the same: the shared fixture
/// (fixtures/looseLogs.json `cases`) holds both to it; answers use `unpacked_json`.
#[cfg(test)]
pub fn json_in(text: &str) -> Option<(Option<String>, &'static str, Value)> {
    read_in(text).map(|r| (r.label, r.kind, r.value))
}

/// An AI answer's `unpacked` for a log's fields: each field whose text reads otherwise than as plain JSON (a string in
/// it was JSON or Node util.inspect text, or the field itself is such text or has a label), as
/// `{ from: "json" | "inspect", label?, value }`. A field holding a pm2 batch is left to `app_logs_json`. `None`: no
/// such field.
pub fn unpacked_json(fields: &Map<String, Value>) -> Option<Map<String, Value>> {
    let mut out = Map::new();
    for (name, value) in fields {
        let Some(text) = value.as_str() else { continue };
        if batch_in_field(text).is_some() {
            continue;
        }
        let Some(read) = read_in(text).filter(|r| r.changed) else { continue };
        let mut one = json!({ "from": read.kind, "value": read.value });
        if let Some(label) = read.label {
            one["label"] = json!(label);
        }
        out.insert(name.clone(), one);
    }
    (!out.is_empty()).then_some(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    static FIXTURES: &str = include_str!("../../../../src/workbench/vault/sls/fixtures/appLogs.json");
    fn shapes() -> Value {
        serde_json::from_str(FIXTURES).expect("fixtures")
    }
    fn shape(name: &str) -> String {
        shapes()[name].as_str().expect("text").to_owned()
    }
    /// The JSON object after a pm2 label, as the screen's `jsonIn` reads it.
    fn object_in(content: &str) -> Map<String, Value> {
        let start = content.find('{').expect("json");
        serde_json::from_str::<Value>(&content[start..]).expect("object").as_object().expect("object").clone()
    }
    /// The `message` string pm2 wrote.
    fn message_of(content: &str) -> String {
        object_in(content)["message"].as_str().expect("message").to_owned()
    }
    fn logs(text: &str) -> Vec<AppLog> {
        batch_in(text).expect("a batch").iter().map(|(_, o)| app_log_of(o).expect("an app log")).collect()
    }
    fn json(text: &str) -> Map<String, Value> {
        serde_json::from_str::<Value>(text).expect("json").as_object().expect("object").clone()
    }

    #[test]
    fn splits_the_auth_app_log_into_its_logs_in_order_the_rpc_log_staying_one() {
        let content = shape("pm2Batch");
        let logs = logs(&message_of(&content));
        assert_eq!(logs.iter().map(|l| l.level.name.as_str()).collect::<Vec<_>>(), ["35", "INFO", "WARN", "35", "WARN", "INFO"]);
        assert_eq!(logs[0].clock, "11:43:31.226");
        assert_eq!(logs[0].text, "[LoginConfigCacheManager] Cached login config data");
        assert!(logs[1].text.starts_with(r#"[MKT] {"provider":"unknown""#), "{}", logs[1].text);
        assert!(logs[5].text.contains("\nrequestBody: {\"phone\":\"63****0000\""), "{}", logs[5].text);
        assert_eq!(logs[0].trace.as_deref(), Some("0123456789abcdef0123456789abcdef"));
        // Found inside the field as SLS gives it: after the pm2 label, in the wrapper's message.
        assert_eq!(batch_in_field(&content).map(|b| b.len()), Some(6));
    }

    #[test]
    fn keeps_a_log_whose_msg_is_pretty_printed_json_as_one() {
        let logs = logs(&message_of(&shape("pm2BatchPrettyMsg")));
        assert_eq!(logs.iter().map(|l| l.level.name.as_str()).collect::<Vec<_>>(), ["INFO", "WARN"]);
        assert!(logs[0].text.contains("\"content-length\": ["), "{}", logs[0].text);
    }

    #[test]
    fn leaves_one_log_in_a_message_alone() {
        let content = shape("pm2OneInMessage");
        assert_eq!(batch_in_field(&content), None);
        let one = app_log_of(&json(message_of(&content).trim())).expect("an app log");
        assert_eq!((one.level.name.as_str(), one.level.tone, one.clock.as_str()), ("ERROR", Tone::Bad, "15:01:02.132"));
    }

    #[test]
    fn does_not_split_what_is_not_a_batch() {
        for (name, text) in shapes()["notBatch"].as_object().expect("notBatch") {
            let text = text.as_str().expect("text");
            assert_eq!(batch_in(text), None, "{name}");
            assert_eq!(batch_in_field(text), None, "{name}");
        }
    }

    #[test]
    fn does_not_split_a_string_longer_than_the_limit() {
        let line = json!({ "level": 30, "time": 1796108457445_i64, "msg": "x".repeat(1000) }).to_string();
        let big = vec![line.as_str(); BATCH_MAX_BYTES / line.len() + 2].join("\n");
        assert_eq!(batch_in(&big), None);
        assert_eq!(batch_in(&format!("{line}\r\n\r\n{line}\r\n")).map(|b| b.len()), Some(2));
    }

    #[test]
    fn keeps_the_digits_of_a_long_number() {
        let batch = batch_in("{\"level\":30,\"time\":1796108457445,\"id\":12345678901234567890}\n{\"level\":30,\"time\":1796108457445}").expect("a batch");
        assert_eq!(batch[0].1["id"].to_string(), "12345678901234567890");
    }

    #[test]
    fn reads_pino_after_the_pm2_label_and_bare_the_same_way() {
        let text = shape("afterFixPm2Text");
        assert_eq!(batch_in_field(&text), None, "one log a line is not a batch");
        let pm2 = app_log_of(&object_in(&text)).expect("an app log");
        assert_eq!(pm2.clock, "15:00:57.445");
        assert_eq!(pm2.level, Level { level: "30".into(), name: "INFO".into(), tone: Tone::Info });
        assert_eq!((pm2.text.as_str(), pm2.trace.as_deref()), ("Refreshed LIMIT_CONCURRENT_CALL_FUNCTIONS cache with 14 functions", None));
        let bare = app_log_of(&json(&shape("afterFixBare"))).expect("an app log");
        assert_eq!((bare.level.name.as_str(), bare.level.tone, bare.clock.as_str()), ("35", Tone::Plain, "15:01:01.259"));
    }

    #[test]
    fn reads_winston_and_open_telemetry() {
        let winston = app_log_of(&json(&shape("winston"))).expect("winston");
        assert_eq!((winston.level.name.as_str(), winston.level.tone, winston.clock.as_str(), winston.text.as_str()), ("ERROR", Tone::Bad, "15:01:02.857", "connect ECONNREFUSED"));
        let otel = app_log_of(shapes()["otel"].as_object().expect("otel")).expect("otel");
        assert_eq!((otel.level.name.as_str(), otel.level.tone, otel.clock.as_str()), ("INFO", Tone::Info, "11:43:31.307"));
        assert_eq!(otel.trace.as_deref(), Some("0123456789abcdef0123456789abcdef"));
    }

    #[test]
    fn maps_the_levels_keeps_one_it_does_not_know_and_needs_a_level() {
        let tone = |level: Value| app_log_of(&json(&json!({ "level": level, "msg": "x" }).to_string())).map(|l| l.level.tone);
        let levels = [json!(10), json!(20), json!(30), json!(40), json!(50), json!(60), json!(35), json!("warning"), json!("CRITICAL"), json!("custom")];
        let want = [Tone::Quiet, Tone::Quiet, Tone::Info, Tone::Warn, Tone::Bad, Tone::Bad, Tone::Plain, Tone::Warn, Tone::Bad, Tone::Plain];
        assert_eq!(levels.into_iter().map(tone).collect::<Vec<_>>(), want.map(Some));
        assert_eq!(app_log_of(&json(r#"{"level":"custom","msg":"x"}"#)).map(|l| l.level.name), Some("custom".into()));
        assert_eq!(app_log_of(&json(r#"{"level":"warning","msg":"x"}"#)).map(|l| l.level.name), Some("WARNING".into()));
        assert_eq!(app_log_of(&json(r#"{"msg":"no level"}"#)), None);
        assert_eq!(app_log_of(&json(r#"{"level":30}"#)), None);
        // pm2's own wrapper is not an application log.
        assert_eq!(app_log_of(&object_in(&shape("pm2Batch"))), None);
    }

    #[test]
    fn reads_a_time_in_any_unit_and_myt_whatever_the_zone() {
        let times = [json!(1796108457), json!(1796108457445_i64), json!("1796108457445000"), json!(1796108457445000000_i64), json!("2026-12-01T07:00:57.445Z"), json!(42), json!("soon")];
        let want = [Some(1796108457000), Some(1796108457445), Some(1796108457445), Some(1796108457445), Some(1796108457445), None, None];
        assert_eq!(times.iter().map(|t| moment_of(Some(t))).collect::<Vec<_>>(), want);
        let at = chrono::NaiveDate::from_ymd_opt(2026, 12, 1).and_then(|d| d.and_hms_milli_opt(16, 0, 0, 7)).expect("date").and_utc().timestamp_millis();
        assert_eq!(clock_of(at), "00:00:00.007");
        assert_eq!(time_myt(at).as_deref(), Some("2026-12-02 00:00:00.007 MYT"));
    }

    #[test]
    fn an_ai_answer_lists_each_line_of_a_batch_beside_the_fields() {
        let fields = json(&json!({ "content": shape("pm2Batch"), "_pod_name_": "auth-app-0" }).to_string());
        let app = app_logs_json(&fields).expect("app logs");
        assert_eq!(app.len(), 6);
        assert_eq!(app[0]["field"], "content");
        assert_eq!(app[0]["line"], 1);
        assert_eq!(app[0]["timeMyt"], "2026-12-01 11:43:31.226 MYT");
        assert_eq!((app[0]["level"].clone(), app[0]["levelName"].clone()), (json!("35"), json!("35")));
        assert_eq!((app[1]["level"].clone(), app[1]["levelName"].clone()), (json!("30"), json!("INFO")));
        assert_eq!(app[0]["traceId"], "0123456789abcdef0123456789abcdef");
        assert_eq!(app[0]["spanId"], "89abcdef01234567");
        assert_eq!(app[0]["text"], "[LoginConfigCacheManager] Cached login config data");
        assert_eq!(app[3]["fields"]["kafkaMessage"]["loginMethod"], "SMS");
        assert_eq!(app[5]["line"], 6);
        for name in ["pm2OneInMessage", "afterFixPm2Text", "afterFixBare", "winston"] {
            assert_eq!(app_logs_json(&json(&json!({ "content": shape(name) }).to_string())), None, "{name}");
        }
    }

    #[test]
    fn unpacks_a_json_msg_in_an_ai_answer_three_strings_deep_at_most() {
        // Made up: a pm2 batch whose first line's msg is pretty-printed JSON holding a string of JSON, and so on.
        let mut deep = json!({ "deepest": true });
        for _ in 0..UNPACK_DEPTH + 1 {
            deep = json!({ "inner": serde_json::to_string_pretty(&deep).expect("json") });
        }
        let msg = serde_json::to_string_pretty(&json!({ "code": "E_DEMO", "retries": [1, 2], "deep": deep })).expect("json");
        let batch = [json!({ "level": 50, "time": 1796108458987_i64, "msg": msg }).to_string(), json!({ "level": 30, "msg": "[Cache] miss", "list": "[1, 2]" }).to_string()].join("\n");
        let app = app_logs_json(&json(&json!({ "content": batch }).to_string())).expect("app logs");
        let read = &app[0]["fields"]["msg"];
        assert_eq!((read["code"].clone(), read["retries"].clone()), (json!("E_DEMO"), json!([1, 2])), "{read}");
        // The msg is the first string; `deep` holds three more: two unpacked, the last stays text.
        assert!(read["deep"]["inner"]["inner"].is_object(), "{read}");
        assert!(read["deep"]["inner"]["inner"]["inner"].is_string(), "{read}");
        // What it said stays the text it was; a list on one line is unpacked too, plain text is not.
        assert_eq!(app[0]["text"], msg);
        assert_eq!((app[1]["fields"]["list"].clone(), app[1]["fields"]["msg"].clone()), (json!([1, 2]), json!("[Cache] miss")));
        let mut big = json!(json!({ "pad": "x".repeat(BATCH_MAX_BYTES) }).to_string());
        unpack(&mut big, 0);
        assert!(big.is_string());
    }

    #[test]
    fn a_pm2_lines_msg_node_printed_reaches_an_ai_as_the_object_the_screen_shows() {
        static LOOSE: &str = include_str!("../../../../src/workbench/vault/sls/fixtures/looseLogs.json");
        let cases: Value = serde_json::from_str(LOOSE).expect("fixtures");
        let owner = cases["cases"].as_array().expect("cases").iter().find(|c| c["id"] == "screenshot/inspect").expect("case")["expect"]["json"].clone();
        let fields = json(&json!({ "content": shape("pm2BatchInspectMsg") }).to_string());
        let app = app_logs_json(&fields).expect("app logs");
        assert_eq!(app[0]["fields"]["msg"], owner);
        assert_eq!((app[0]["levelName"].clone(), app[1]["fields"]["msg"].clone()), (json!("ERROR"), json!("[Cache] miss")));
        // The batch's field is appLogs', not unpacked's.
        assert_eq!(unpacked_json(&fields), None);
    }

    #[test]
    fn unpacked_holds_only_fields_that_read_otherwise_than_as_their_json() {
        let fields = json(
            &json!({
                "content": json!({ "level": 50, "msg": "{ a: 1, b: [ 'x' ] }" }).to_string(),
                "plain": json!({ "level": 30, "msg": "fine" }).to_string(),
                "pm2": format!("15:01:02 3|app  | {}", json!({ "level": 30, "msg": "fine" })),
                "inspect": "Service { port: 8080 }",
                "text": "just words",
            })
            .to_string(),
        );
        let u = unpacked_json(&fields).expect("unpacked");
        assert_eq!(u["content"], json!({ "from": "json", "value": { "level": 50, "msg": { "a": 1, "b": ["x"] } } }));
        assert_eq!(u["pm2"], json!({ "from": "json", "label": "15:01:02 3|app", "value": { "level": 30, "msg": "fine" } }));
        assert_eq!(u["inspect"], json!({ "from": "inspect", "value": { "port": 8080 } }));
        assert_eq!(u.keys().collect::<Vec<_>>(), ["content", "inspect", "pm2"], "plain JSON and text add nothing");
    }

    #[test]
    fn reads_a_page_of_100_batched_logs_quickly() {
        let content = shape("pm2Batch");
        let started = std::time::Instant::now();
        for _ in 0..100 {
            batch_in_field(&content).expect("a batch").iter().for_each(|(_, o)| drop(app_log_of(o)));
        }
        let ms = started.elapsed().as_secs_f64() * 1000.0;
        eprintln!("100 batched logs: {ms:.1} ms");
        assert!(ms < 200.0, "{ms} ms");
    }
}
