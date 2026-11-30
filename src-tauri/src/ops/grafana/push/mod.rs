//! 告警推送 (Ops › Grafana › 告警推送): the owner's rules that push Grafana alerts to Lark through one of their bots.
//!
//! - A rule says which alerts (new only, or ongoing ones too; severities; folders; label matchers; whether Grafana's
//!   own "monitoring is broken" alerts count), where (a saved bot, and an app bot's chat), quiet hours, how often to
//!   remind while an alert still fires, and whether to say when it resolves. Nothing is preset.
//! - Only while Penguin runs: a task reads Grafana's firing alerts every 60 s (`start` / `stop`). The first good read
//!   after a start is a baseline: nothing is sent; alerts that began while Penguin was closed and still fire are
//!   offered as one "你不在时" card per rule (`digest_pending` / `digest_send`), never sent unasked.
//! - Each rule × firing (fingerprint + startsAt) is sent at most once (`store::State`, kept across restarts); a send
//!   whose result is unknown is recorded and never retried; one that sent nothing (no bot, rate limit) is tried at
//!   most `MAX_ATTEMPTS` times. During quiet hours new alerts are held and go as one card when they end, if still
//!   firing. "已恢复" goes only after the alert is absent from two successful reads in a row (a failed read changes
//!   nothing).
//! - Sending is the bots module's (`bots::send_as`, recorded in that bot's history as "告警推送：<rule>"); the bots
//!   module knows nothing of this one.
//! - The owner's commands (`commands`) refuse inside an AI call; the AI may only read the rules and the log
//!   (`grafana_push_rules_read`). Rules are standing authority to send: no AI tool creates, changes or enables one.
pub mod card;
pub mod commands;
pub mod store;

#[cfg(test)]
mod tests;

use std::collections::{BTreeMap, BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::LazyLock;
use std::time::Duration;

use regex::RegexBuilder;
use rusqlite::Connection;
use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::read::severity_of;
use super::{alert_of, Alert};
use crate::ai_bridge::BridgeError;
use crate::bots::{self, Button, Ctx, Message, Target, TargetKind};

pub const POLL_EVERY: Duration = Duration::from_secs(60);
/// A send that sent nothing (no bot, the rate limit, a token) is tried this many times, then given up.
pub const MAX_ATTEMPTS: i64 = 3;
/// A gone alert resolves after this many successful reads without it.
pub const CLEAN_POLLS: i64 = 2;
pub const RENOTIFY_HOURS: [u32; 5] = [0, 1, 4, 12, 24];
pub const SEVERITIES: [&str; 4] = ["critical", "warning", "info", "other"];
/// A digest card lists at most this many alerts (a Lark card is at most 30 KB).
const DIGEST_LINES: usize = 20;
const LAST_POLL: &str = "last_poll_at";

// --- types -----------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    /// Only alerts that start firing while Penguin watches.
    New,
    /// Those, and alerts already firing when Penguin started watching: reminded at the re-notify interval.
    Ongoing,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Matcher {
    pub key: String,
    /// `=` (equal) or `=~` (the whole value matches a regular expression).
    pub op: String,
    pub value: String,
}

/// Local clock times `HH:MM`; `end` before `start` runs past midnight.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Quiet {
    pub start: String,
    pub end: String,
}

/// A rule as the owner's form sends it and the database keeps it.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rule {
    pub name: String,
    pub enabled: bool,
    pub mode: Mode,
    /// Empty: every severity.
    #[serde(default)]
    pub severities: Vec<String>,
    /// Empty: every folder.
    #[serde(default)]
    pub folders: Vec<String>,
    #[serde(default)]
    pub matchers: Vec<Matcher>,
    /// Also Grafana's own DatasourceError / DatasourceNoData alerts (the monitoring is broken, not the service).
    #[serde(default)]
    pub include_broken: bool,
    pub bot_id: String,
    /// An app bot's chat; none for a webhook bot (its own group).
    #[serde(default)]
    pub chat_id: Option<String>,
    #[serde(default)]
    pub chat_name: Option<String>,
    #[serde(default)]
    pub quiet: Option<Quiet>,
    /// 0: never remind.
    #[serde(default)]
    pub renotify_hours: u32,
    pub send_resolved: bool,
    /// A card template the alerts go as (none: the built-in card).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub card: Option<card::RuleCard>,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuleDetail {
    pub id: String,
    pub rule: Rule,
    pub revision: i64,
    pub created_at: i64,
    pub updated_at: i64,
}

/// A rule as the page's card shows it: with its bot's name (None: the bot is gone) and today's sends.
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RuleView {
    #[serde(flatten)]
    pub detail: RuleDetail,
    pub bot_name: Option<String>,
    pub bot_kind: Option<&'static str>,
    /// The bot hears its cards' buttons (an app bot listening): the cards carry 已知道 and 静音 1 小时.
    pub bot_listens: bool,
    pub sent_today: i64,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogEntry {
    pub id: i64,
    pub at: i64,
    pub alert: String,
    /// `sent`, `failed`, `unknown`, `held`, or a button pressed on a card: `acked` (已知道), `muted` (静音 1 小时).
    pub outcome: String,
    pub error: Option<BridgeError>,
}

/// An alert as Grafana lists it, with its labels.
#[derive(Clone, Debug)]
pub struct Fired {
    pub alert: Alert,
    pub labels: BTreeMap<String, String>,
}

pub fn fired_of(item: &Value) -> Fired {
    let labels = item
        .get("labels")
        .and_then(Value::as_object)
        .map(|m| m.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.clone(), v.to_owned()))).collect())
        .unwrap_or_default();
    Fired { alert: alert_of(item), labels }
}

/// What a card needs of an alert, kept while it fires (an "已恢复" card is about an alert no longer listed).
#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase", default)]
pub struct Snap {
    pub name: String,
    pub severity: Option<String>,
    pub folder: Option<String>,
    pub summary: Option<String>,
    pub rule_uid: Option<String>,
    pub starts_at: String,
}

impl Snap {
    pub fn of(a: &Alert) -> Snap {
        Snap { name: a.name.clone(), severity: a.severity.clone(), folder: a.folder.clone(), summary: a.summary.clone(), rule_uid: a.rule_uid.clone(), starts_at: a.starts_at.clone() }
    }
}

/// Now, and the machine's offset from UTC (quiet hours and card times are local).
#[derive(Clone, Copy, Debug)]
pub struct Clock {
    pub now_ms: i64,
    pub offset_secs: i32,
}

impl Clock {
    pub fn now() -> Clock {
        let now = chrono::Local::now();
        Clock { now_ms: now.timestamp_millis(), offset_secs: now.offset().local_minus_utc() }
    }
    fn minute_of_day(&self) -> i64 {
        (self.now_ms.div_euclid(60_000) + i64::from(self.offset_secs / 60)).rem_euclid(1440)
    }
    /// The start of today, local, in epoch ms.
    pub fn midnight(&self) -> i64 {
        let local = self.now_ms + i64::from(self.offset_secs) * 1000;
        local - local.rem_euclid(86_400_000) - i64::from(self.offset_secs) * 1000
    }
}

// --- checks ----------------------------------------------------------------------------------

fn invalid(zh: &str, en: &str) -> BridgeError {
    BridgeError::new("INVALID_ARGS", zh, en, false)
}

fn plain(text: &str) -> bool {
    !text.chars().any(char::is_control)
}

pub fn not_found() -> BridgeError {
    BridgeError::new("NOT_FOUND", "没有这条规则（可能刚被删除）", "No such rule (it may have just been deleted)", false)
}

pub fn conflict() -> BridgeError {
    BridgeError::new("CONFLICT", "这条规则刚被改过（别的窗口或导入设置），请重新打开再改", "This rule was just changed elsewhere (another window or a settings import); reopen it and try again", false)
}

fn minutes(hhmm: &str) -> Option<i64> {
    let (h, m) = hhmm.split_once(':')?;
    if h.len() != 2 || m.len() != 2 {
        return None;
    }
    let (h, m): (i64, i64) = (h.parse().ok()?, m.parse().ok()?);
    ((0..24).contains(&h) && (0..60).contains(&m)).then_some(h * 60 + m)
}

fn matcher_regex(value: &str) -> Result<regex::Regex, regex::Error> {
    // Anchored like Prometheus' =~.
    RegexBuilder::new(&format!("^(?:{value})$")).size_limit(1 << 20).build()
}

/// The rule checked on its own (its bot is checked against the database by `save`): trimmed, each list without
/// repeats.
pub fn checked(rule: &Rule) -> Result<Rule, BridgeError> {
    let mut r = rule.clone();
    r.name = r.name.trim().to_owned();
    if r.name.is_empty() || r.name.chars().count() > 60 || !plain(&r.name) {
        return Err(invalid("规则要有名字，最多 60 个字", "A rule needs a name, at most 60 characters"));
    }
    let mut severities = Vec::new();
    for s in &r.severities {
        if !SEVERITIES.contains(&s.as_str()) {
            return Err(invalid("严重程度只能是 严重/警告/提示/其他", "A severity is critical, warning, info or other"));
        }
        if !severities.contains(s) {
            severities.push(s.clone());
        }
    }
    r.severities = severities;
    let mut folders: Vec<String> = Vec::new();
    for f in &r.folders {
        let f = f.trim();
        if f.is_empty() || f.chars().count() > 200 || !plain(f) {
            return Err(invalid("文件夹名不对", "A folder name is not valid"));
        }
        if !folders.iter().any(|x| x == f) {
            folders.push(f.to_owned());
        }
    }
    if folders.len() > 50 {
        return Err(invalid("最多选 50 个文件夹", "At most 50 folders"));
    }
    r.folders = folders;
    if r.matchers.len() > 20 {
        return Err(invalid("最多 20 个标签条件", "At most 20 label conditions"));
    }
    for m in &mut r.matchers {
        m.key = m.key.trim().to_owned();
        super::check_label(&m.key).map_err(|_| invalid("标签名只能有字母、数字和 _，不能以数字开头", "A label name is letters, digits and _, not starting with a digit"))?;
        if m.value.chars().count() > 512 || !plain(&m.value) {
            return Err(invalid("标签值最多 512 个字", "A label value is at most 512 characters"));
        }
        match m.op.as_str() {
            "=" => {}
            "=~" => {
                matcher_regex(&m.value).map_err(|_| invalid(&format!("「{}」不是有效的正则表达式", m.value), &format!("\"{}\" is not a valid regular expression", m.value)))?;
            }
            _ => return Err(invalid("标签条件只能是 = 或 =~", "A label condition is = or =~")),
        }
    }
    bots::check_id(&r.bot_id).map_err(|_| invalid("请选一个机器人", "Choose a bot"))?;
    r.chat_id = r.chat_id.map(|c| c.trim().to_owned()).filter(|c| !c.is_empty());
    if let Some(chat) = &r.chat_id {
        bots::check_receiver(chat)?;
    }
    r.chat_name = r.chat_name.map(|c| c.trim().chars().take(200).collect::<String>()).filter(|c| !c.is_empty() && plain(c));
    if let Some(q) = &r.quiet {
        match (minutes(&q.start), minutes(&q.end)) {
            (Some(a), Some(b)) if a != b => {}
            _ => return Err(invalid("安静时段要有开始和结束时间（HH:MM），两者不能一样", "Quiet hours need a start and an end (HH:MM) that differ")),
        }
    }
    if !RENOTIFY_HOURS.contains(&r.renotify_hours) {
        return Err(invalid("再提醒间隔只能是 不提醒/1/4/12/24 小时", "The reminder interval is off, 1, 4, 12 or 24 hours"));
    }
    Ok(r)
}

/// The rule's destination against its bot: an app bot needs one of its chats, a webhook bot sends to its own group.
fn check_destination(conn: &Connection, rule: &Rule) -> Result<bots::BotDetail, BridgeError> {
    let bot = bots::store::get(conn, &rule.bot_id)?.ok_or_else(|| invalid("选的机器人不在了，请重新选", "The chosen bot is gone; choose another"))?;
    match (&bot.config, &rule.chat_id) {
        (bots::Config::App { .. }, None) => Err(invalid("应用机器人要选发到哪个群", "An app bot needs a chat to send to")),
        (bots::Config::Webhook { .. }, Some(_)) => Err(invalid("群机器人只发到它自己的群，不用选群", "A group bot sends to its own group; leave the chat empty")),
        _ => Ok(bot),
    }
}

fn open(ctx: &Ctx) -> Result<Connection, BridgeError> {
    let conn = ctx.conn()?;
    store::apply_schema(&conn).map_err(BridgeError::internal)?;
    Ok(conn)
}

// --- rules: list, get, save, delete ----------------------------------------------------------

pub fn list(ctx: &Ctx, clock: &Clock) -> Result<Vec<RuleView>, BridgeError> {
    let conn = open(ctx)?;
    let bots: HashMap<String, bots::BotDetail> = bots::store::all(&conn)?.into_iter().map(|b| (b.id.clone(), b)).collect();
    store::rules(&conn)?
        .into_iter()
        .map(|detail| {
            let bot = bots.get(&detail.rule.bot_id);
            let sent_today = store::sent_since(&conn, &detail.id, clock.midnight())?;
            Ok(RuleView { bot_name: bot.map(|b| b.name.clone()), bot_kind: bot.map(|b| b.config.kind()), bot_listens: bot.is_some_and(listens), sent_today, detail })
        })
        .collect()
}

pub fn get(ctx: &Ctx, id: &str) -> Result<RuleDetail, BridgeError> {
    bots::check_id(id)?;
    store::rule(&open(ctx)?, id)?.ok_or_else(not_found)
}

/// Creates (`id` None) or replaces the rule at `revision`.
pub fn save(ctx: &Ctx, id: Option<&str>, revision: Option<i64>, rule: &Rule) -> Result<RuleDetail, BridgeError> {
    let rule = checked(rule)?;
    let conn = open(ctx)?;
    check_destination(&conn, &rule)?;
    card::check(ctx, &rule)?;
    let now = bots::store::now_ms();
    let id = match id {
        None => {
            if store::count(&conn)? >= store::MAX_RULES {
                return Err(invalid("规则太多了", "Too many rules"));
            }
            let id = format!("push_{}", uuid::Uuid::new_v4().simple());
            store::insert(&conn, &id, &rule, 1, now)?;
            id
        }
        Some(id) => {
            bots::check_id(id)?;
            let revision = revision.ok_or_else(|| BridgeError::invalid("revision"))?;
            if !store::update(&conn, id, revision, &rule, now)? {
                return Err(if store::rule(&conn, id)?.is_some() { conflict() } else { not_found() });
            }
            id.to_owned()
        }
    };
    store::rule(&conn, &id)?.ok_or_else(not_found)
}

pub fn delete(ctx: &Ctx, id: &str, revision: i64) -> Result<(), BridgeError> {
    bots::check_id(id)?;
    let mut conn = open(ctx)?;
    if !store::delete(&mut conn, id, revision)? {
        return Err(if store::rule(&conn, id)?.is_some() { conflict() } else { not_found() });
    }
    Ok(())
}

pub fn log(ctx: &Ctx, id: &str) -> Result<Vec<LogEntry>, BridgeError> {
    bots::check_id(id)?;
    store::log_of(&open(ctx)?, id)
}

// --- matching --------------------------------------------------------------------------------

/// Grafana's own "the data source failed / sent nothing" alerts: the monitoring is broken, not the service.
pub fn broken(a: &Alert) -> bool {
    matches!(a.alertname.as_str(), "DatasourceError" | "DatasourceNoData")
}

fn matcher_ok(m: &Matcher, value: Option<&String>) -> bool {
    let value = value.map(String::as_str).unwrap_or("");
    match m.op.as_str() {
        "=" => value == m.value,
        "=~" => matcher_regex(&m.value).is_ok_and(|re| re.is_match(value)),
        _ => false,
    }
}

/// Whether the rule's severities, folders and label conditions take the alert.
pub fn matches(rule: &Rule, f: &Fired) -> bool {
    let severity = severity_of(f.alert.severity.as_deref());
    (rule.severities.is_empty() || rule.severities.iter().any(|s| s == severity))
        && (rule.folders.is_empty() || f.alert.folder.as_ref().is_some_and(|folder| rule.folders.contains(folder)))
        && rule.matchers.iter().all(|m| matcher_ok(m, f.labels.get(&m.key)))
}

/// Matched, and not one the rule leaves out (silenced, or a broken-monitoring alert it does not take).
fn takes(rule: &Rule, f: &Fired) -> bool {
    matches(rule, f) && !f.alert.silenced && (rule.include_broken || !broken(&f.alert))
}

pub fn in_quiet(rule: &Rule, clock: &Clock) -> bool {
    let Some(q) = &rule.quiet else { return false };
    let (Some(start), Some(end)) = (minutes(&q.start), minutes(&q.end)) else { return false };
    let now = clock.minute_of_day();
    if start < end { now >= start && now < end } else { now >= start || now < end }
}

// --- cards -----------------------------------------------------------------------------------

fn sev_word(severity: &str) -> &'static str {
    match severity {
        "critical" => "严重",
        "warning" => "警告",
        "info" => "提示",
        _ => "其他",
    }
}

fn sev_color(severity: &str) -> &'static str {
    match severity {
        "critical" => "red",
        "warning" => "orange",
        "info" => "blue",
        _ => "grey",
    }
}

fn parse_ms(rfc3339: &str) -> Option<i64> {
    chrono::DateTime::parse_from_rfc3339(rfc3339).ok().map(|t| t.timestamp_millis())
}

/// How long, in plain words: 5 分钟, 3 小时, 72 天.
fn lasted(ms: i64) -> String {
    let minutes = (ms / 60_000).max(1);
    if minutes < 60 {
        format!("{minutes} 分钟")
    } else if minutes < 1440 {
        format!("{} 小时", minutes / 60)
    } else {
        format!("{} 天", minutes / 1440)
    }
}

/// A start time, local: 14:31, or 11月3日 14:31 when not today.
fn local_time(at_ms: i64, clock: &Clock) -> String {
    let Some(offset) = chrono::FixedOffset::east_opt(clock.offset_secs) else { return String::new() };
    let Some(at) = chrono::DateTime::from_timestamp_millis(at_ms) else { return String::new() };
    let at = at.with_timezone(&offset);
    if at_ms >= clock.midnight() {
        at.format("%H:%M").to_string()
    } else {
        at.format("%-m月%-d日 %H:%M").to_string()
    }
}

fn short(text: &str, max: usize) -> String {
    let mut out: String = text.chars().take(max).collect();
    if text.chars().count() > max {
        out.push('…');
    }
    out
}

/// The Grafana page of the alert's rule, or the alert list.
fn grafana_link(base: &str, rule_uid: Option<&str>) -> String {
    let base = base.trim_end_matches('/');
    match rule_uid.filter(|u| super::check_uid("rule", u).is_ok()) {
        Some(uid) => format!("{base}/alerting/grafana/{uid}/view"),
        None => format!("{base}/alerting/list"),
    }
}

fn buttons(base: &str, rule_uid: Option<&str>) -> Vec<Button> {
    let url = grafana_link(base, rule_uid);
    // Lark card links open http(s) only, so a penguin:// button is not a link: 在 Penguin 里初诊 is a callback button.
    if url.starts_with("http://") || url.starts_with("https://") {
        vec![Button { text: "在 Grafana 打开".into(), url }]
    } else {
        Vec::new()
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CardKind {
    New,
    Remind,
    Resolved,
}

/// One alert's card: a header coloured by severity, one plain line, then when it started, its folder, the rule.
pub fn alert_card(rule: &Rule, s: &Snap, kind: CardKind, base: &str, clock: &Clock) -> Message {
    let severity = severity_of(s.severity.as_deref());
    let name = short(if s.name.is_empty() { "Grafana 告警" } else { &s.name }, 150);
    let started = parse_ms(&s.starts_at);
    let long = started.map(|t| lasted(clock.now_ms - t)).unwrap_or_default();
    let what = s.summary.as_deref().map(str::trim).filter(|t| !t.is_empty()).map(|t| short(t.trim_end_matches('。'), 500)).unwrap_or_else(|| format!("「{name}」在响"));
    let (title, color, line) = match kind {
        CardKind::New => (format!("{} · {name}", sev_word(severity)), sev_color(severity), if long.is_empty() { format!("{what}。") } else { format!("{what}，已经响了 {long}。") }),
        CardKind::Remind => (format!("{} · {name}（还在响）", sev_word(severity)), sev_color(severity), format!("{what}，还在响，已经 {long} 了。")),
        CardKind::Resolved => (format!("已恢复 · {name}"), "green", if long.is_empty() { format!("「{name}」已经恢复。") } else { format!("「{name}」已经恢复，前后响了 {long}。") }),
    };
    let start = started.map(|t| format!("{}（{}前）", local_time(t, clock), long)).unwrap_or_else(|| "不知道".into());
    let body = format!("{line}\n\n**开始**　{start}\n**文件夹**　{}\n**规则**　{}", s.folder.as_deref().unwrap_or("无"), rule.name);
    Message::Card { title, color: color.into(), body, buttons: buttons(base, s.rule_uid.as_deref()) }
}

/// An app bot that listens hears its cards' buttons.
fn listens(bot: &bots::BotDetail) -> bool {
    matches!(bot.config, bots::Config::App { listen: true, .. })
}

/// What the card's buttons say they do: only Penguin's sending changes, never Grafana.
pub const ONLY_PENGUIN: &str = "「已知道」「静音 1 小时」只在 Penguin 里：Penguin 不再发，不会改 Grafana";

/// Opens this Penguin at the alert with a notice; 告警初诊 starts only when the owner presses 开始初诊 there. Nothing is said in the group.
pub const TRIAGE_BUTTON: &str = "在 Penguin 里初诊";
/// Owner 11-29: Agent 任务 is hidden for now, so new alert cards do not carry 在 Penguin 里初诊 (clicks on older cards still work).
pub const TRIAGE_SHOWN: bool = false;
/// Clicks on the same alert within this long (a 初诊's 3 minutes), by anyone in the group, do not bring Penguin forward
/// or ask again.
pub const TRIAGE_AGAIN_MS: i64 = 3 * 60_000;

/// When each alert's 初诊 was last handed to Penguin (fingerprint → ms).
fn triage_opened() -> &'static std::sync::Mutex<HashMap<String, i64>> {
    static OPENED: std::sync::OnceLock<std::sync::Mutex<HashMap<String, i64>>> = std::sync::OnceLock::new();
    OPENED.get_or_init(Default::default)
}

/// `message` with 在 Penguin 里初诊, 已知道 and 静音 1 小时 (their clicks come back over the bot's long connection to `on_button`).
pub fn with_buttons(message: &Message, rule_id: &str, s: &Snap, fingerprint: &str) -> Message {
    let value = |a: &str| serde_json::json!({ "penguin": "push", "a": a, "r": rule_id, "f": fingerprint, "s": s.starts_at });
    if let Message::Blocks { .. } = message {
        // A template card keeps its look; Penguin's three buttons and their note go under it.
        let mut card = message.content().1;
        let mut actions = vec![bots::chat::action_button("已知道", "default", value("ack")), bots::chat::action_button("静音 1 小时", "default", value("mute"))];
        if TRIAGE_SHOWN {
            actions.insert(0, bots::chat::action_button(TRIAGE_BUTTON, "primary", value("triage")));
        }
        if let Some(elements) = card.get_mut("elements").and_then(Value::as_array_mut) {
            elements.push(serde_json::json!({ "tag": "action", "actions": actions }));
            elements.push(serde_json::json!({ "tag": "note", "elements": [{ "tag": "plain_text", "content": ONLY_PENGUIN }] }));
        }
        return Message::RawCard { card };
    }
    let Message::Card { title, color, body, buttons } = message else { return message.clone() };
    let mut all: Vec<Value> = buttons.iter().map(|b| bots::chat::link_button(&b.text, &b.url)).collect();
    if TRIAGE_SHOWN {
        all.push(bots::chat::action_button(TRIAGE_BUTTON, "primary", value("triage")));
    }
    all.push(bots::chat::action_button("已知道", "default", value("ack")));
    all.push(bots::chat::action_button("静音 1 小时", "default", value("mute")));
    Message::RawCard { card: bots::chat::raw_card(title, color, body, all, Some(ONLY_PENGUIN)) }
}

/// 已知道 / 静音 1 小时 pressed on an alert card in `chat_id`: this rule stops reminding about (ack) or sending
/// anything about (mute, an hour) that alert. Only Penguin's own state changes; Grafana is never written.
pub fn on_button(ctx: &Ctx, bot: &bots::BotDetail, value: &Value, operator: &str, chat_id: &str) -> Result<bots::chat::Handled, BridgeError> {
    press(ctx, bot, value, operator, chat_id, bots::store::now_ms())
}

/// `on_button` at `now`.
pub fn press(ctx: &Ctx, bot: &bots::BotDetail, value: &Value, operator: &str, chat_id: &str, now: i64) -> Result<bots::chat::Handled, BridgeError> {
    let text = |k: &str| value.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let (action, rule_id, fingerprint, starts_at) = (text("a"), text("r"), text("f"), text("s"));
    let conn = open(ctx)?;
    let Some(rule) = store::rule(&conn, &rule_id)?.filter(|r| r.rule.bot_id == bot.id && r.rule.chat_id.as_deref().is_none_or(|c| c == chat_id)) else {
        return Ok(bots::chat::Handled::toast("error", "这条告警规则已经没有了"));
    };
    if action == "triage" {
        // Lark cannot open penguin:// itself: the listening Penguin hands the link to its own window, which only asks the
        // owner (no run until 开始初诊). Only the clicker's toast answers; the group hears nothing.
        let Ok(link) = crate::ai_bridge::open_link::build("grafana", &[("alert".to_owned(), fingerprint.clone())]) else {
            return Ok(bots::chat::Handled::toast("error", "这条告警认不出来"));
        };
        {
            let mut opened = triage_opened().lock().unwrap_or_else(|e| e.into_inner());
            opened.retain(|_, at| now - *at < TRIAGE_AGAIN_MS);
            if opened.contains_key(&fingerprint) {
                return Ok(bots::chat::Handled::toast("info", "已经请过 Penguin 的主人初诊这条了"));
            }
            opened.insert(fingerprint, now);
        }
        let shown = crate::ai_bridge::open_link::deliver(&link, "link");
        return Ok(bots::chat::Handled::toast("info", if shown { "已请 Penguin 的主人初诊：要主人在 Penguin 里点「开始初诊」才会查" } else { "已交给 Penguin，主人打开窗口后点「开始初诊」才会查" }));
    }
    let name = store::seen(&conn)?.get(&fingerprint).map(|s| s.snap.name.clone()).filter(|n| !n.is_empty()).unwrap_or_else(|| "这条告警".into());
    let (title, line, log, toast) = match action.as_str() {
        "ack" => {
            let st = store::state(&conn, &rule.id, &fingerprint, &starts_at)?.unwrap_or(store::State { rule_id: rule.id.clone(), fingerprint: fingerprint.clone(), starts_at: starts_at.clone(), status: String::new(), attempts: 0, last_sent_at: now });
            store::put_state(&conn, &store::State { status: "acked".into(), ..st })?;
            (format!("已知道 · {name}"), format!("<at id={operator}></at> 点了「已知道」：这条规则不再提醒它，恢复了还会说。"), "acked", "好的，Penguin 不再提醒这条")
        }
        "mute" => {
            store::mute(&conn, &rule.id, &fingerprint, now + 3_600_000, operator)?;
            let until = chrono::DateTime::from_timestamp_millis(now + 3_600_000).map(|t| t.with_timezone(&chrono::Local).format("%H:%M").to_string()).unwrap_or_default();
            (format!("已静音 · {name}"), format!("<at id={operator}></at> 点了「静音 1 小时」：到 {until} 前这条规则不发它。"), "muted", "静音 1 小时（只在 Penguin 里）")
        }
        _ => return Ok(bots::chat::Handled { answer: None, then: None }),
    };
    store::log(&conn, &rule.id, now, &format!("{} · {name}", if log == "acked" { "已知道" } else { "静音 1 小时" }), log, None)?;
    let card = bots::chat::raw_card(&title, "grey", &line, Vec::new(), Some("只在 Penguin 里，不会改 Grafana"));
    Ok(bots::chat::Handled::card("success", toast, card))
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DigestKind {
    /// Held through quiet hours.
    Quiet,
    /// Began while Penguin was closed.
    Away,
}

/// Several alerts in one card (quiet hours ended, or the "你不在时" offer), coloured by the most severe.
pub fn digest_card(rule: &Rule, items: &[Snap], kind: DigestKind, base: &str, clock: &Clock) -> Message {
    let rank = |s: &Snap| SEVERITIES.iter().position(|x| *x == severity_of(s.severity.as_deref())).unwrap_or(3);
    let worst = items.iter().map(rank).min().unwrap_or(3);
    let title = match kind {
        DigestKind::Quiet => format!("安静时段攒下 {} 条告警，还在响", items.len()),
        DigestKind::Away => format!("你不在时 · {} 条告警还在响", items.len()),
    };
    let mut lines: Vec<String> = items
        .iter()
        .take(DIGEST_LINES)
        .map(|s| {
            let long = parse_ms(&s.starts_at).map(|t| format!("（响了 {}）", lasted(clock.now_ms - t))).unwrap_or_default();
            format!("• {} · {}{long}", sev_word(severity_of(s.severity.as_deref())), short(&s.name, 120))
        })
        .collect();
    if items.len() > DIGEST_LINES {
        lines.push(format!("…还有 {} 条", items.len() - DIGEST_LINES));
    }
    let body = format!("{}\n\n**规则**　{}", lines.join("\n"), rule.name);
    Message::Card { title, color: sev_color(SEVERITIES[worst]).into(), body, buttons: buttons(base, None) }
}

/// The sample alert for 发一条测试: what a real one looks like, said to be a test.
fn test_snap(rule: &Rule, clock: &Clock) -> Snap {
    Snap {
        name: format!("测试 · {}", rule.name),
        severity: Some(rule.severities.first().cloned().unwrap_or_else(|| "critical".into())),
        folder: rule.folders.first().cloned(),
        summary: Some("这是 Penguin 告警推送的测试消息，不是真的告警".into()),
        rule_uid: None,
        starts_at: chrono::DateTime::from_timestamp_millis(clock.now_ms - 3 * 60_000).map(|t| t.to_rfc3339()).unwrap_or_default(),
    }
}

// --- sending ---------------------------------------------------------------------------------

/// The history line under the bot.
fn summary_of(rule: &Rule) -> String {
    format!("告警推送：{}", rule.name)
}

/// Sends with the rule's bot. `Err`: nothing was sent; else the result (sent, failed: Lark refused, unknown).
async fn deliver(ctx: &Ctx, rule: &Rule, message: &Message) -> Result<bots::SendResult, BridgeError> {
    let target = rule.chat_id.clone().map(|id| Target { kind: TargetKind::Chat, id });
    bots::send_as(ctx, &rule.bot_id, target, message, Some(summary_of(rule)), bots::Source::Grafana(rule.name.clone())).await
}

/// The connection shared across the sends' awaits (a rusqlite connection is not `Sync`). Never hold a guard across an
/// await: bind what a call returns first.
struct Db(std::sync::Mutex<Connection>);

impl Db {
    fn c(&self) -> std::sync::MutexGuard<'_, Connection> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Sends, logs one line, and says what the state becomes; None: nothing was sent.
async fn send_logged(ctx: &Ctx, db: &Db, rule_id: &str, rule: &Rule, message: &Message, what: &str, at: i64) -> Result<Option<&'static str>, BridgeError> {
    let outcome = deliver(ctx, rule, message).await;
    let (status, error) = match &outcome {
        Ok(r) => (Some(r.status), r.error.clone()),
        Err(e) => (None, Some(e.clone())),
    };
    store::log(&db.c(), rule_id, at, what, status.unwrap_or("failed"), error.as_ref())?;
    Ok(status)
}

pub async fn test_send(ctx: &Ctx, rule: &Rule, base: &str, clock: &Clock) -> Result<bots::SendResult, BridgeError> {
    let rule = checked(rule)?;
    check_destination(&open(ctx)?, &rule)?;
    card::check(ctx, &rule)?;
    let target = rule.chat_id.clone().map(|id| Target { kind: TargetKind::Chat, id });
    let message = card::card_for(ctx, &rule, &test_snap(&rule, clock), CardKind::New, base, clock);
    bots::send_as(ctx, &rule.bot_id, target, &message, Some(format!("{}（测试）", summary_of(&rule))), bots::Source::Grafana(rule.name.clone())).await
}

// --- the poll --------------------------------------------------------------------------------

/// What one run of Penguin knows beyond the database: whether its baseline is taken, the "你不在时" offer, and the
/// last successful read.
#[derive(Default)]
pub struct Run {
    pub baselined: bool,
    /// Rule id → the firings (fingerprint, startsAt) it would put in a "你不在时" card.
    pub digest: BTreeMap<String, Vec<(String, String)>>,
    pub last: Option<Vec<Fired>>,
    pub base: String,
}

fn state(rule_id: &str, f: &Fired, status: &str, attempts: i64, last_sent_at: i64) -> store::State {
    store::State { rule_id: rule_id.into(), fingerprint: f.alert.fingerprint.clone(), starts_at: f.alert.starts_at.clone(), status: status.into(), attempts, last_sent_at }
}

/// One read of Grafana (`fetched`: its alerts and address, or why it failed) and what the enabled rules do about it.
/// A failed read changes nothing.
pub async fn poll(ctx: &Ctx, run: &mut Run, fetched: Result<(Vec<Fired>, String), BridgeError>, clock: &Clock) -> Result<(), BridgeError> {
    let Ok((list, base)) = fetched else { return Ok(()) };
    let now = clock.now_ms;
    let db = Db(std::sync::Mutex::new(open(ctx)?));
    let baseline = !run.baselined;
    let (fresh, away, resolved, live) = {
        let conn = db.c();
        let previous = store::meta(&conn, LAST_POLL)?;
        let seen = store::seen(&conn)?;
        // What is listed now: new firings recorded (at a baseline: as old), the rest touched.
        let mut fresh: HashMap<String, (bool, i64)> = HashMap::new();
        let mut away: Vec<usize> = Vec::new();
        for (i, f) in list.iter().enumerate().filter(|(_, f)| !f.alert.fingerprint.is_empty()) {
            let fp = &f.alert.fingerprint;
            let row = match seen.get(fp) {
                Some(row) if row.starts_at == f.alert.starts_at => store::Seen { missing: 0, snap: Snap::of(&f.alert), ..row.clone() },
                _ => {
                    store::drop_other_firings(&conn, fp, &f.alert.starts_at)?;
                    if baseline && previous.is_some_and(|p| parse_ms(&f.alert.starts_at).is_some_and(|s| s > p)) {
                        away.push(i);
                    }
                    store::Seen { fingerprint: fp.clone(), starts_at: f.alert.starts_at.clone(), first_seen_at: now, is_new: !baseline, missing: 0, snap: Snap::of(&f.alert) }
                }
            };
            store::put_seen(&conn, &row)?;
            fresh.insert(fp.clone(), (row.is_new, row.first_seen_at));
        }
        // What is gone: counted; resolved after CLEAN_POLLS successful reads (never at a baseline: it sends nothing).
        let mut resolved = Vec::new();
        for row in seen.values().filter(|row| !fresh.contains_key(&row.fingerprint)) {
            let missing = row.missing + 1;
            if missing >= CLEAN_POLLS && !baseline {
                resolved.push((row.clone(), store::states_of(&conn, &row.fingerprint)?));
            } else {
                store::put_seen(&conn, &store::Seen { missing, ..row.clone() })?;
            }
        }
        let all_bots = bots::store::all(&conn)?;
        let bots: BTreeSet<String> = all_bots.iter().map(|b| b.id.clone()).collect();
        let hearing: BTreeSet<String> = all_bots.iter().filter(|b| listens(b)).map(|b| b.id.clone()).collect();
        let live: Vec<(RuleDetail, bool)> = store::rules(&conn)?.into_iter().filter(|r| r.rule.enabled && bots.contains(&r.rule.bot_id)).map(|r| { let h = hearing.contains(&r.rule.bot_id); (r, h) }).collect();
        (fresh, away, resolved, live)
    };

    if baseline {
        run.baselined = true;
        run.digest.clear();
        let conn = db.c();
        for (r, _) in &live {
            let mut items = Vec::new();
            for f in away.iter().map(|i| &list[*i]).filter(|f| takes(&r.rule, f)) {
                if store::state(&conn, &r.id, &f.alert.fingerprint, &f.alert.starts_at)?.is_none() {
                    items.push((f.alert.fingerprint.clone(), f.alert.starts_at.clone()));
                }
            }
            if !items.is_empty() {
                run.digest.insert(r.id.clone(), items);
            }
        }
    } else {
        for (row, states) in &resolved {
            for st in states {
                let Some((r, _)) = live.iter().find(|(r, _)| r.id == st.rule_id) else { continue };
                let muted = store::muted(&db.c(), &r.id, &row.fingerprint, now)?;
                if r.rule.send_resolved && matches!(st.status.as_str(), "sent" | "unknown" | "acked") && !in_quiet(&r.rule, clock) && !muted {
                    let card = card::card_for(ctx, &r.rule, &row.snap, CardKind::Resolved, &base, clock);
                    send_logged(ctx, &db, &r.id, &r.rule, &card, &format!("已恢复 · {}", row.snap.name), now).await?;
                }
            }
            store::forget(&db.c(), &row.fingerprint)?;
        }
        for (r, hears) in &live {
            rule_pass(ctx, &db, r, *hears, &list, &fresh, &base, clock).await?;
        }
    }
    run.last = Some(list);
    run.base = base;
    let conn = db.c();
    store::set_meta(&conn, LAST_POLL, now)
}

/// One rule over the alerts listed now: new ones sent (or held in quiet hours), failed ones tried again, reminders,
/// and what quiet hours held sent as one card once they are over.
/// `hears`: the rule's bot hears its cards' buttons (new and reminder cards carry 已知道 and 静音 1 小时).
#[allow(clippy::too_many_arguments)]
async fn rule_pass(ctx: &Ctx, db: &Db, r: &RuleDetail, hears: bool, list: &[Fired], fresh: &HashMap<String, (bool, i64)>, base: &str, clock: &Clock) -> Result<(), BridgeError> {
    let now = clock.now_ms;
    let quiet = in_quiet(&r.rule, clock);
    let every = i64::from(r.rule.renotify_hours) * 3_600_000;
    let mut held: Vec<(&Fired, i64)> = Vec::new();
    for f in list.iter().filter(|f| takes(&r.rule, f)) {
        let Some(&(is_new, first_seen)) = fresh.get(&f.alert.fingerprint) else { continue };
        let snap = Snap::of(&f.alert);
        let current = store::state(&db.c(), &r.id, &f.alert.fingerprint, &f.alert.starts_at)?;
        let muted = store::muted(&db.c(), &r.id, &f.alert.fingerprint, now)?;
        let card = |kind: CardKind| {
            let card = card::card_for(ctx, &r.rule, &snap, kind, base, clock);
            if hears { with_buttons(&card, &r.id, &snap, &f.alert.fingerprint) } else { card }
        };
        match current {
            // 静音 1 小时 pressed on an earlier card: this firing is not announced (reminders may follow after the hour).
            None if is_new && muted => {
                store::put_state(&db.c(), &state(&r.id, f, "muted", 0, now))?;
                store::log(&db.c(), &r.id, now, &format!("静音中 · {}", snap.name), "muted", None)?;
            }
            None if is_new && quiet => {
                store::put_state(&db.c(), &state(&r.id, f, "held", 0, 0))?;
                store::log(&db.c(), &r.id, now, &snap.name, "held", None)?;
            }
            None if is_new => {
                let card = card(CardKind::New);
                let status = send_logged(ctx, db, &r.id, &r.rule, &card, &snap.name, now).await?;
                store::put_state(&db.c(), &state(&r.id, f, status.unwrap_or("retry"), 1, now))?;
            }
            // Already firing when Penguin started watching: reminded later, never announced as new.
            None if r.rule.mode == Mode::Ongoing && every > 0 => store::put_state(&db.c(), &state(&r.id, f, "old", 0, first_seen))?,
            None => {}
            Some(st) if st.status == "retry" && st.attempts < MAX_ATTEMPTS && !quiet && !muted => {
                let card = card(CardKind::New);
                let status = send_logged(ctx, db, &r.id, &r.rule, &card, &snap.name, now).await?;
                let next = status.unwrap_or(if st.attempts + 1 >= MAX_ATTEMPTS { "failed" } else { "retry" });
                store::put_state(&db.c(), &store::State { status: next.into(), attempts: st.attempts + 1, last_sent_at: now, ..st })?;
            }
            Some(st) if st.status == "held" && !quiet => held.push((f, st.attempts)),
            // 已知道 (`acked`) stops the reminders; 静音 holds them for its hour.
            Some(st) if matches!(st.status.as_str(), "sent" | "unknown" | "failed" | "old" | "muted") && every > 0 && !quiet && !muted && now - st.last_sent_at >= every => {
                let card = card(CardKind::Remind);
                let status = send_logged(ctx, db, &r.id, &r.rule, &card, &format!("还在响 · {}", snap.name), now).await?;
                // Whatever happened, the next reminder is one interval away: a bot that fails is not asked every minute.
                let next = status.map_or_else(|| st.status.clone(), str::to_owned);
                store::put_state(&db.c(), &store::State { status: next, last_sent_at: now, ..st })?;
            }
            Some(_) => {}
        }
    }
    if !held.is_empty() {
        let snaps: Vec<Snap> = held.iter().map(|(f, _)| Snap::of(&f.alert)).collect();
        let card = digest_card(&r.rule, &snaps, DigestKind::Quiet, base, clock);
        let status = send_logged(ctx, db, &r.id, &r.rule, &card, &format!("安静时段汇总（{} 条）", held.len()), now).await?;
        for (f, attempts) in held {
            let next = status.unwrap_or(if attempts + 1 >= MAX_ATTEMPTS { "failed" } else { "held" });
            store::put_state(&db.c(), &state(&r.id, f, next, attempts + 1, now))?;
        }
    }
    Ok(())
}

// --- preview ---------------------------------------------------------------------------------

#[derive(Serialize, Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    /// Would be sent now.
    Send,
    /// This rule already sent it.
    Sent,
    /// Quiet hours: held, sent when they end if still firing.
    Quiet,
    /// Ongoing mode: already firing before Penguin watched; reminded at the interval.
    Remind,
    /// Already firing before Penguin watched: not sent.
    Old,
    /// Grafana's own broken-monitoring alert, which the rule does not take.
    Broken,
    /// Silenced in Grafana.
    Silenced,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PreviewItem {
    pub fingerprint: String,
    pub name: String,
    /// critical, warning, info or other.
    pub severity: &'static str,
    pub folder: Option<String>,
    pub starts_at: String,
    pub verdict: Verdict,
}

/// Which of `list` (firing now) the rule would take, and what it would do about each. Sends nothing.
pub fn preview(ctx: &Ctx, id: Option<&str>, rule: &Rule, list: &[Fired], clock: &Clock) -> Result<Vec<PreviewItem>, BridgeError> {
    let rule = checked(rule)?;
    let conn = open(ctx)?;
    let seen = store::seen(&conn)?;
    let quiet = in_quiet(&rule, clock);
    let mut out = Vec::new();
    for f in list.iter().filter(|f| matches(&rule, f)) {
        let a = &f.alert;
        let is_new = seen.get(&a.fingerprint).is_some_and(|s| s.starts_at == a.starts_at && s.is_new);
        let done = match id {
            Some(id) => store::state(&conn, id, &a.fingerprint, &a.starts_at)?.is_some_and(|s| matches!(s.status.as_str(), "sent" | "unknown" | "acked" | "muted")),
            None => false,
        };
        let verdict = if a.silenced {
            Verdict::Silenced
        } else if broken(a) && !rule.include_broken {
            Verdict::Broken
        } else if done {
            Verdict::Sent
        } else if !is_new {
            if rule.mode == Mode::Ongoing && rule.renotify_hours > 0 { Verdict::Remind } else { Verdict::Old }
        } else if quiet {
            Verdict::Quiet
        } else {
            Verdict::Send
        };
        out.push(PreviewItem { fingerprint: a.fingerprint.clone(), name: a.name.clone(), severity: severity_of(a.severity.as_deref()), folder: a.folder.clone(), starts_at: a.starts_at.clone(), verdict });
    }
    out.sort_by(|a, b| a.verdict.cmp(&b.verdict).then_with(|| b.starts_at.cmp(&a.starts_at)));
    Ok(out)
}

// --- "你不在时" ------------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DigestAlert {
    pub fingerprint: String,
    pub name: String,
    pub severity: &'static str,
    pub starts_at: String,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DigestOffer {
    pub rule_id: String,
    pub rule_name: String,
    /// Inside the rule's quiet hours now: sending holds them until they end.
    pub quiet: bool,
    pub alerts: Vec<DigestAlert>,
}

/// What the "你不在时" offer holds now: per enabled rule, the alerts that began while Penguin was closed and still fire.
pub fn digest_pending(ctx: &Ctx, run: &Run, clock: &Clock) -> Result<Vec<DigestOffer>, BridgeError> {
    let Some(last) = &run.last else { return Ok(Vec::new()) };
    let conn = open(ctx)?;
    let mut out = Vec::new();
    for (rule_id, items) in &run.digest {
        let Some(r) = store::rule(&conn, rule_id)?.filter(|r| r.rule.enabled) else { continue };
        let alerts: Vec<DigestAlert> = items
            .iter()
            .filter_map(|(fp, starts)| last.iter().find(|f| &f.alert.fingerprint == fp && &f.alert.starts_at == starts))
            .map(|f| DigestAlert { fingerprint: f.alert.fingerprint.clone(), name: f.alert.name.clone(), severity: severity_of(f.alert.severity.as_deref()), starts_at: f.alert.starts_at.clone() })
            .collect();
        if !alerts.is_empty() {
            let quiet = in_quiet(&r.rule, clock);
            out.push(DigestOffer { rule_id: r.id, rule_name: r.rule.name, quiet, alerts });
        }
    }
    Ok(out)
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DigestSent {
    pub rule_id: String,
    /// `sent`, `failed`, `unknown` or `held` (quiet hours: sent when they end).
    pub outcome: String,
}

/// The owner's answer to the offer: a card for each of `rule_ids` (held in its quiet hours); the offer is then gone,
/// for the rules not named too.
pub async fn digest_send(ctx: &Ctx, run: &mut Run, rule_ids: &[String], clock: &Clock) -> Result<Vec<DigestSent>, BridgeError> {
    let offers = digest_pending(ctx, run, clock)?;
    run.digest.clear();
    let db = Db(std::sync::Mutex::new(open(ctx)?));
    let now = clock.now_ms;
    let mut out = Vec::new();
    for offer in offers.into_iter().filter(|o| rule_ids.contains(&o.rule_id)) {
        let found = store::rule(&db.c(), &offer.rule_id)?;
        let Some(r) = found else { continue };
        let firing: Vec<&Fired> = run.last.iter().flatten().filter(|f| offer.alerts.iter().any(|a| a.fingerprint == f.alert.fingerprint && a.starts_at == f.alert.starts_at)).collect();
        let what = format!("你不在时汇总（{} 条）", firing.len());
        let outcome = if in_quiet(&r.rule, clock) {
            let conn = db.c();
            for f in &firing {
                store::put_state(&conn, &state(&r.id, f, "held", 0, 0))?;
            }
            store::log(&conn, &r.id, now, &what, "held", None)?;
            "held"
        } else {
            let snaps: Vec<Snap> = firing.iter().map(|f| Snap::of(&f.alert)).collect();
            let card = digest_card(&r.rule, &snaps, DigestKind::Away, &run.base, clock);
            let status = send_logged(ctx, &db, &r.id, &r.rule, &card, &what, now).await?;
            if let Some(status) = status {
                let conn = db.c();
                for f in &firing {
                    store::put_state(&conn, &state(&r.id, f, status, 1, now))?;
                }
            }
            status.unwrap_or("failed")
        };
        out.push(DigestSent { rule_id: r.id, outcome: outcome.into() });
    }
    Ok(out)
}

// --- the AI's read ---------------------------------------------------------------------------

/// The rules as the AI may read them: no credential, the bot by its name, and each rule's newest log lines.
pub fn read_for_ai(ctx: &Ctx, clock: &Clock, log_lines: usize) -> Result<Value, BridgeError> {
    let conn = open(ctx)?;
    let views = list(ctx, clock)?;
    let rules: Vec<Value> = views
        .into_iter()
        .map(|v| {
            let r = &v.detail.rule;
            let log: Vec<Value> = store::log_of(&conn, &v.detail.id)
                .unwrap_or_default()
                .into_iter()
                .take(log_lines)
                .map(|l| serde_json::json!({ "at": l.at, "alert": l.alert, "outcome": l.outcome, "error": l.error.map(|e| e.message_en) }))
                .collect();
            serde_json::json!({
                "id": v.detail.id,
                "name": r.name,
                "enabled": r.enabled,
                "which": r.mode,
                "severities": r.severities,
                "folders": r.folders,
                "matchers": r.matchers,
                "include_monitoring_broken": r.include_broken,
                "bot": v.bot_name,
                "chat": r.chat_name,
                "quiet_hours": r.quiet,
                "renotify_hours": r.renotify_hours,
                "send_resolved": r.send_resolved,
                "sent_today": v.sent_today,
                "recent_deliveries": log,
            })
        })
        .collect();
    Ok(serde_json::json!({ "rules": rules, "pushes_only_while_penguin_runs": true }))
}

// --- running while the app runs ----------------------------------------------------------------

static RUN: LazyLock<tokio::sync::Mutex<Run>> = LazyLock::new(Default::default);
static STOP: AtomicBool = AtomicBool::new(false);
static WAKE: LazyLock<tokio::sync::Notify> = LazyLock::new(tokio::sync::Notify::new);

pub fn run_state() -> &'static tokio::sync::Mutex<Run> {
    &RUN
}

/// Grafana's alerts now, with its address (for the cards' links).
pub async fn fetch() -> Result<(Vec<Fired>, String), BridgeError> {
    use crate::ops::Places;
    crate::sase_gate::ensure_open().await.map_err(|_| BridgeError::gate_blocked())?;
    let target = crate::ops::AppPlaces.grafana()?;
    let raw = super::alerts_raw(&target).await?;
    Ok((raw.iter().map(fired_of).collect(), target.base.to_string()))
}

async fn tick() {
    let ctx = Ctx::app();
    let clock = Clock::now();
    let enabled = open(&ctx).and_then(|conn| Ok((store::rules(&conn)?.iter().any(|r| r.rule.enabled), conn)));
    let mut run = RUN.lock().await;
    match enabled {
        Ok((false, conn)) => {
            // Nothing to push: Grafana is not read. The next read is a baseline, and only what begins after now is "while away".
            run.baselined = false;
            run.digest.clear();
            if let Err(e) = store::set_meta(&conn, LAST_POLL, clock.now_ms) {
                eprintln!("[alert push] {}", e.message_en);
            }
        }
        Ok((true, _)) => {
            let fetched = fetch().await;
            if let Err(e) = poll(&ctx, &mut run, fetched, &clock).await {
                eprintln!("[alert push] {}", e.message_en);
            }
        }
        Err(e) => eprintln!("[alert push] {}", e.message_en),
    }
}

/// Starts reading Grafana every `POLL_EVERY` while the app runs (`stop` ends it).
pub fn start() {
    tauri::async_runtime::spawn(async {
        while !STOP.load(Ordering::SeqCst) {
            tick().await;
            tokio::select! {
                _ = tokio::time::sleep(POLL_EVERY) => {}
                _ = WAKE.notified() => {}
            }
        }
    });
}

/// The app is quitting: nothing more is read or sent.
pub fn stop() {
    STOP.store(true, Ordering::SeqCst);
    WAKE.notify_one();
}

// --- settings export / import ------------------------------------------------------------------

/// A rule as the settings file holds it (its bot by id: the file's `bots.bots`, or a bot here).
#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RuleOut {
    pub id: String,
    pub rule: Rule,
}

/// Every rule whose bot is still here (one whose bot was deleted can send nothing and would name nothing in a file).
pub fn export(conn: &Connection) -> Result<Vec<RuleOut>, String> {
    store::apply_schema(conn)?;
    let bots: BTreeSet<String> = bots::store::all(conn).map_err(|e| e.message_en)?.into_iter().map(|b| b.id).collect();
    Ok(store::rules(conn).map_err(|e| e.message_en)?.into_iter().filter(|r| bots.contains(&r.rule.bot_id)).map(|r| RuleOut { id: r.id, rule: r.rule }).collect())
}

/// Refuses what `import` would. `bots`: the file's bots, when it replaces them (each rule's bot must be one).
pub fn check_import(rules: &[RuleOut], bots: Option<&[bots::BotOut]>) -> Result<(), String> {
    let mut ids = BTreeSet::new();
    for r in rules {
        bots::check_id(&r.id).map_err(|_| format!("bots.grafanaPushRules: the id {:?} is not valid", r.id))?;
        if !ids.insert(r.id.as_str()) {
            return Err(format!("bots.grafanaPushRules: two rules have the id {}", r.id));
        }
        checked(&r.rule).map_err(|e| format!("bots.grafanaPushRules: {}: {}", r.id, e.message_en))?;
        if let Some(bots) = bots {
            if !bots.iter().any(|b| b.id == r.rule.bot_id) {
                return Err(format!("bots.grafanaPushRules: rule {} uses bot {}, which the file does not hold", r.rule.name, r.rule.bot_id));
            }
        }
    }
    Ok(())
}

/// Replaces the rules with the file's, every one DISABLED (the owner turns each on after looking at it): nothing is
/// sent because of an import. Each rule's bot must be here (after the bots' import). A rule kept keeps what it already
/// sent (no repeats) and gets a new revision; one gone loses its states and log.
pub fn import(conn: &Connection, rules: &[RuleOut]) -> Result<(), String> {
    store::apply_schema(conn)?;
    check_import(rules, None)?;
    let before: HashMap<String, i64> = store::rules(conn).map_err(|e| e.message_en)?.into_iter().map(|r| (r.id, r.revision)).collect();
    conn.execute("DELETE FROM grafana_push_rules", []).map_err(|e| e.to_string())?;
    let now = bots::store::now_ms();
    for (i, r) in (0..).zip(rules) {
        let rule = Rule { enabled: false, ..checked(&r.rule).map_err(|e| e.message_en)? };
        check_destination(conn, &rule).map_err(|e| format!("bots.grafanaPushRules: {}: {}", rule.name, e.message_en))?;
        store::insert(conn, &r.id, &rule, before.get(&r.id).map_or(1, |n| n + 1), now + i).map_err(|e| e.message_en)?;
    }
    conn.execute("DELETE FROM grafana_push_state WHERE rule_id NOT IN (SELECT id FROM grafana_push_rules)", []).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM grafana_push_log WHERE rule_id NOT IN (SELECT id FROM grafana_push_rules)", []).map_err(|e| e.to_string())?;
    Ok(())
}

/// After the bots were replaced: a rule whose bot is gone (or no longer fits its chat) is turned off.
pub fn disable_orphans(conn: &Connection) -> Result<(), String> {
    store::apply_schema(conn)?;
    for r in store::rules(conn).map_err(|e| e.message_en)? {
        if r.rule.enabled && check_destination(conn, &r.rule).is_err() {
            store::update(conn, &r.id, r.revision, &Rule { enabled: false, ..r.rule }, bots::store::now_ms()).map_err(|e| e.message_en)?;
        }
    }
    Ok(())
}
