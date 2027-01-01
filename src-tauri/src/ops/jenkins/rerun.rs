//! 「用同样参数再跑」: a build run again with the values it ran with, for the page and the AI alike (`jenkins_trigger`
//! with `from_build`; `jenkins_builds` with `rerun_of` shows it first). Penguin reads build #N's own values and the job
//! as it is now, says per parameter what is sent (as it was, changed, left out, or what blocks the rerun), and starts
//! it through `trigger` (`buildWithParameters`) like any build: never the Rebuild plugin's pages. The build it starts
//! is told by its queue id, kept on this Mac (`jenkins_rerun`: numbers and the job's path only), or by the plugin's
//! own cause.
use std::collections::HashMap;

use rusqlite::types::Value as Sql;
use rusqlite::{params, Connection};
use serde::Serialize;
use serde_json::{json, Map, Value};

use super::{at, builds, check_parameters, get_json, job_segments, mark_unknown_choices, secret_names, trigger, uno, value_text, without_form_comma};
use super::{Build, JobDetail, ParamDef, Target, HIDDEN_FOR_AI, MAX_PARAM_VALUE};
use crate::ai_bridge::BridgeError;
use crate::ops::Places;

/// Records are kept 90 days. One marks a build that started within a day after it (Jenkins numbers its queue again
/// after a restart), or up to 5 minutes before it (this Mac's clock against Jenkins').
const KEEP_MS: i64 = 90 * 24 * 3600 * 1000;
const MATCH_WITHIN_MS: i64 = 24 * 3600 * 1000;
const CLOCK_SLACK_MS: i64 = 5 * 60 * 1000;
/// A choice no longer offered: the list's choices now, at most this many, for the AI.
const OFFERED: usize = 50;
/// An AI sees at most this much of one value (Penguin still sends it whole).
const AI_VALUE_CHARS: usize = 2000;
/// A value over 64 KiB reaches an AI this far, with its size (the page has it whole).
const AI_TOO_BIG_CHARS: usize = 200;

/// The build a build ran again: `penguin` (a rerun from this Mac) or `jenkins` (the Rebuild plugin's cause).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct RerunOf {
    pub build: u64,
    pub source: &'static str,
}

/// What happens to one parameter. Checked in this order, the first that fits counts: file, password, hidden (`same`
/// when Jenkins works it out as #N had it), added (or removed), no value given back, required but empty, over 64 KiB,
/// choices not read, choice no longer offered, as it was. A value given now (`override`) is checked again for required,
/// size and choices.
#[derive(Serialize, Debug, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Same,
    Override,
    Added,
    AddedUnknown,
    Removed,
    Password,
    Hidden,
    Unread,
    Lost,
    Stale,
    File,
    Required,
    TooBig,
}

impl State {
    /// The rerun cannot start as it is.
    pub fn blocks(self) -> bool {
        matches!(self, State::Stale | State::File | State::Required | State::TooBig)
    }
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct Row {
    pub name: String,
    pub state: State,
    /// What #N ran with.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub old: Option<String>,
    /// What goes to Jenkins (hidden: what Jenkins' form works out now, sent by `trigger`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub send: Option<String>,
    /// Why the choices could not be read (`unread`): an HTTP status, timeout, unreachable, absent or unreadable.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub why: Option<String>,
    /// The picks no longer offered (`stale`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub gone: Vec<String>,
    /// `too_big`: the whole value's size in bytes.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bytes: Option<usize>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Rerun {
    pub from_build: u64,
    pub blocked: bool,
    /// The job's parameters in its order, then the ones #N had that the job no longer has.
    pub rows: Vec<Row>,
    /// Hidden and password parameters: an AI never sees their values.
    #[serde(skip)]
    secret: Vec<String>,
    /// Each choice no longer offered: the list's choices now.
    #[serde(skip)]
    offered: Vec<(String, Vec<String>)>,
}

/// One of #N's parameters as Jenkins gives it back.
#[derive(Debug, Clone, PartialEq, Eq)]
enum Ran {
    Value(String),
    /// Jenkins never gives a password back.
    Password,
    File,
    /// The name without a value Jenkins exports (some plugins' parameters).
    NoValue,
}

/// What build `n` ran with, in Jenkins' order: name, class and value as they are. Unlike `parameters_of`, a name
/// without a value stays, so a parameter added since is told apart from one whose value Jenkins does not give back.
async fn build_values(t: &Target, segments: &[String], n: u64) -> Result<Vec<(String, Ran)>, BridgeError> {
    let answer = get_json(t, at(t, segments, &[&n.to_string(), "api", "json"]), "number,building,actions[parameters[_class,name,value,jobName,number]]").await?;
    let mut out: Vec<(String, Ran)> = Vec::new();
    for p in answer.get("actions").and_then(Value::as_array).into_iter().flatten().filter_map(|a| a.get("parameters").and_then(Value::as_array)).flatten() {
        let Some(name) = p.get("name").and_then(Value::as_str) else { continue };
        if out.iter().any(|(seen, _)| seen == name) {
            continue;
        }
        let class = p.get("_class").and_then(Value::as_str).unwrap_or("");
        let ran = if class.contains("Password") {
            Ran::Password
        } else if class.contains("FileParameterValue") {
            Ran::File
        } else if class.contains("RunParameterValue") {
            // Jenkins reads a run parameter given as text as `job#number`.
            match (p.get("jobName").and_then(Value::as_str), p.get("number").and_then(value_text)) {
                (Some(job), Some(number)) => Ran::Value(format!("{job}#{number}")),
                _ => Ran::NoValue,
            }
        } else {
            p.get("value").and_then(value_text).map_or(Ran::NoValue, Ran::Value)
        };
        out.push((name.to_owned(), ran));
    }
    Ok(out)
}

fn gone(n: u64) -> BridgeError {
    BridgeError::new(
        "NOT_FOUND",
        format!("Jenkins 里已经没有 #{n} 了（构建记录被清理了），复制不了它的参数。"),
        format!("Jenkins no longer has #{n} (its record was cleaned up), so its parameters cannot be copied."),
        false,
    )
}

fn not_given(name: &str, why: &str) -> BridgeError {
    BridgeError::invalid(format!("{name} {why}"))
}

/// The picks of `value` its list no longer offers (one choice, or each of several); a switch takes only true or false
/// (Jenkins would read any other text as false).
fn gone_of(p: &ParamDef, value: &str) -> Vec<String> {
    let offered = |v: &str| p.choices.iter().any(|c| c == v);
    match p.control {
        "toggle" if value != "true" && value != "false" => vec![value.to_owned()],
        "select" if !value.is_empty() && !offered(value) => vec![value.to_owned()],
        "checklist" => value.split(',').map(str::trim).filter(|v| !v.is_empty() && !offered(v)).map(str::to_owned).collect(),
        _ => Vec::new(),
    }
}

/// The first `chars` characters of a longer value, and how many follow.
fn cut(value: &str, chars: usize) -> Option<(&str, usize)> {
    value.char_indices().nth(chars).map(|(at, _)| (&value[..at], value[at..].chars().count()))
}

/// What a rerun of build `from` sends, parameter by parameter, with `overrides` (names given new values: the AI's
/// `parameters`, or the edited form) on top; and the job as it is now, its Active Choices read at #N's values (for the
/// form that edits it), `limit` builds listed.
pub async fn plan(t: &Target, job: &str, from: u64, overrides: &Map<String, Value>, limit: Option<u32>) -> Result<(JobDetail, Rerun), BridgeError> {
    if from == 0 {
        return Err(BridgeError::invalid("from_build is a build number from 1"));
    }
    let segments = job_segments(job)?;
    // The AI's placeholder for a hidden value is no value (as in `trigger`).
    let overrides: Map<String, Value> = overrides.iter().filter(|(_, v)| v.as_str() != Some(HIDDEN_FOR_AI)).map(|(k, v)| (k.clone(), v.clone())).collect();
    let given: HashMap<String, String> = check_parameters(&overrides)?.into_iter().collect();
    let none = Map::new();
    let (detail, ran) = tokio::join!(builds(t, job, limit, false, &none), build_values(t, &segments, from));
    let mut detail = detail?;
    let mut ran = ran.map_err(|e| if e.code == "NOT_FOUND" { gone(from) } else { e })?;
    let reference = |name: &str| detail.parameters.iter().any(|p| p.name == name && p.kind == "DynamicReferenceParameter");
    for (name, ran) in ran.iter_mut() {
        if let Ran::Value(v) = ran {
            if reference(name) {
                *v = without_form_comma(v).to_owned();
            }
        }
    }
    let page_hidden = if detail.parameters.iter().any(|p| p.kind == "DynamicReferenceParameter") { uno::hidden(t, job).await.unwrap_or_default() } else { Vec::new() };
    if let Some(name) = given.keys().find(|name| !detail.parameters.iter().any(|p| &p.name == *name)) {
        return Err(not_given(name, "is not a parameter of this job"));
    }
    // The lists are read at #N's values and the new ones; hidden values are left to be worked out again, as the form does.
    let mut values: Map<String, Value> = ran
        .iter()
        .filter(|(name, _)| !page_hidden.contains(name))
        .filter_map(|(name, ran)| match ran {
            Ran::Value(v) => Some((name.clone(), json!(v))),
            _ => None,
        })
        .collect();
    values.extend(given.iter().map(|(k, v)| (k.clone(), json!(v))));
    uno::read(t, job, &mut detail.parameters, &values).await;
    mark_unknown_choices(&mut detail.parameters, true);
    let secret = secret_names(t, job, &detail.parameters).await;
    // A value Jenkins fills in cannot be given: hidden on the page, or a field the page has no box for (known only now
    // that the lists are read). A password can.
    if let Some(name) = given.keys().find(|name| secret.contains(name) && detail.parameters.iter().any(|p| &p.name == *name && p.control != "password")) {
        return Err(not_given(name, "is filled in by Jenkins and cannot be given"));
    }
    let ran_of: HashMap<&str, &Ran> = ran.iter().map(|(name, ran)| (name.as_str(), ran)).collect();
    let (mut rows, mut offered) = (Vec::new(), Vec::new());
    for p in &detail.parameters {
        let old = ran_of.get(p.name.as_str()).copied();
        let over = given.get(&p.name);
        let mut row = Row { name: p.name.clone(), state: State::Same, old: None, send: None, why: None, gone: Vec::new(), bytes: None };
        if let Some(Ran::Value(v)) = old {
            row.old = Some(v.clone());
        }
        if p.kind.contains("FileParameter") || old == Some(&Ran::File) {
            row.state = State::File;
        } else if p.control == "password" {
            // Jenkins never gives a password back: one given now is sent, else the job's default password applies.
            match over.filter(|v| !v.is_empty()) {
                Some(v) => (row.state, row.send) = (State::Override, Some(v.clone())),
                None => row.state = State::Password,
            }
        } else if secret.contains(&p.name) {
            // Worked out again by `trigger` as Jenkins' form does; what it is now, when the page could be read. Worked
            // out as #N had it, it goes as it was: `same`, on the page's popup and the AI's card alike.
            row.send = (p.control == "hidden").then(|| p.default.clone().unwrap_or_default());
            row.state = if row.send.is_some() && row.send == row.old { State::Same } else { State::Hidden };
        } else {
            // A value given that is what the rerun would send anyway is no change.
            let value = match (over, old) {
                (Some(v), Some(Ran::Value(was))) if was == v => Ok((State::Same, v.clone())),
                (Some(v), None) if p.default.as_ref() == Some(v) => Ok((State::Added, v.clone())),
                (Some(v), _) => Ok((State::Override, v.clone())),
                (None, Some(Ran::Value(v))) => Ok((State::Same, v.clone())),
                (None, Some(_)) => Err(State::Lost),
                (None, None) => p.default.clone().map(|d| (State::Added, d)).ok_or(State::AddedUnknown),
            };
            match value {
                Err(state) => row.state = state,
                Ok((state, value)) => {
                    let gone = gone_of(p, &value);
                    // Added since #N comes before the checks (plan §3.2): its default goes as it is. #N's values and
                    // the ones given now are checked.
                    row.state = if state == State::Added {
                        State::Added
                    } else if p.required && value.trim().is_empty() {
                        State::Required
                    } else if value.len() > MAX_PARAM_VALUE {
                        row.bytes = Some(value.len());
                        State::TooBig
                    } else if p.control == "unknown" {
                        row.why = p.choices_why.clone();
                        if state == State::Override { State::Override } else { State::Unread }
                    } else if !gone.is_empty() {
                        let choices = if p.control == "toggle" { vec!["true".to_owned(), "false".to_owned()] } else { p.choices.iter().take(OFFERED).cloned().collect() };
                        offered.push((p.name.clone(), choices));
                        row.gone = gone;
                        State::Stale
                    } else {
                        state
                    };
                    if !row.state.blocks() {
                        row.send = Some(value);
                    }
                }
            }
        }
        rows.push(row);
    }
    for (name, ran) in &ran {
        if !detail.parameters.iter().any(|p| &p.name == name) {
            let old = if let Ran::Value(v) = ran { Some(v.clone()) } else { None };
            rows.push(Row { name: name.clone(), state: State::Removed, old, send: None, why: None, gone: Vec::new(), bytes: None });
        }
    }
    let blocked = rows.iter().any(|r| r.state.blocks());
    Ok((detail, Rerun { from_build: from, blocked, rows, secret, offered }))
}

impl Rerun {
    /// The form Penguin sends: every value copied or changed (empty and false too), and the hidden values as the check
    /// worked them out (the ones shown: `trigger` works out only one it could not). A password not given now is left to
    /// the job's default.
    pub fn send(&self) -> Map<String, Value> {
        self.rows
            .iter()
            .filter(|r| matches!(r.state, State::Same | State::Override | State::Added | State::Unread | State::Hidden))
            .filter_map(|r| Some((r.name.clone(), Value::String(r.send.clone()?))))
            .collect()
    }

    /// Each value the page's popup showed for a parameter Jenkins fills in (`shown`, name to value) is what this plan
    /// sends: worked out again as 开始 is pressed, it came out the same (D5: what goes is what the owner saw). Such a
    /// row is `hidden`, or `same` when it came out as #N had it.
    pub fn sends_as_shown(&self, shown: &Map<String, Value>) -> bool {
        shown.iter().all(|(name, value)| self.secret.contains(name) && self.rows.iter().any(|r| &r.name == name && r.send.as_deref() == value.as_str()))
    }

    /// The AI's copy: hidden and password values read `HIDDEN_FOR_AI`, `send` is left out where it is `old` (compared
    /// before masking), a value over 64 KiB is its first 200 characters (with `bytes`), a long one is cut (Penguin
    /// sends it whole).
    pub fn mask(&mut self) {
        for r in &mut self.rows {
            if r.send.is_some() && r.send == r.old {
                r.send = None;
            }
            let secret = self.secret.contains(&r.name);
            let chars = if r.state == State::TooBig { AI_TOO_BIG_CHARS } else { AI_VALUE_CHARS };
            for value in [&mut r.old, &mut r.send].into_iter().flatten() {
                let shown = if secret {
                    Some(HIDDEN_FOR_AI.to_owned())
                } else if r.state == State::TooBig {
                    cut(value, chars).map(|(head, _)| format!("{head}…"))
                } else {
                    cut(value, chars).map(|(head, more)| format!("{head}… (+{more} characters not shown; Penguin sends the whole value)"))
                };
                if let Some(shown) = shown {
                    *value = shown;
                }
            }
        }
    }
}

#[cfg(test)]
impl Rerun {
    /// A plan as `plan` makes it (card tests).
    pub fn of(from_build: u64, rows: Vec<Row>) -> Rerun {
        let blocked = rows.iter().any(|r| r.state.blocks());
        Rerun { from_build, blocked, rows, secret: Vec::new(), offered: Vec::new() }
    }
}

/// RERUN_BLOCKED: what cannot be copied as it was, and why, with every row (as an AI may see them: the page shows
/// them in place of its own). Nothing was triggered. The choices offered now come without a ready retry: the values
/// are the user's to give.
pub fn refusal(plan: &Rerun) -> BridgeError {
    let mut shown = plan.clone();
    shown.mask();
    let blocked: Vec<&Row> = shown.rows.iter().filter(|r| r.state.blocks()).collect();
    let words = |r: &&Row| match r.state {
        State::Stale => (format!("{}（选项里已经没有 {}）", r.name, r.gone.join("、")), format!("{} ({} {} no longer a choice)", r.name, r.gone.join(", "), if r.gone.len() == 1 { "is" } else { "are" })),
        State::File => (format!("{}（文件参数）", r.name), format!("{} (a file parameter)", r.name)),
        State::Required => (format!("{}（必填，当时是空的）", r.name), format!("{} (required, was empty)", r.name)),
        _ => (format!("{}（超过 64 KiB）", r.name), format!("{} (over 64 KiB)", r.name)),
    };
    let (zh, en): (Vec<String>, Vec<String>) = blocked.iter().map(words).unzip();
    let (n, k) = (plan.from_build, blocked.len());
    let example = blocked.iter().find(|r| r.state != State::File).map_or("VERSION", |r| r.name.as_str());
    let candidates = shown.offered.iter().map(|(name, choices)| json!({ "name": name, "choices": choices })).collect();
    let mut error = BridgeError::new(
        "RERUN_BLOCKED",
        format!("#{n} 有 {k} 项不能照原样重跑，没有触发：{}", zh.join("、")),
        format!("#{n} cannot be rerun as it was ({k} cannot be copied); nothing was triggered: {}", en.join(", ")),
        false,
    )
    .with_details(candidates, format!("ask the user for these values and pass them in parameters, e.g. {{\"{example}\": \"…\"}}; a file parameter can only be rerun on the Jenkins page"));
    if let Some(details) = error.details.as_deref_mut() {
        details["rows"] = json!(shown.rows);
    }
    error
}

/// The page's 开始 when a value Jenkins fills in came out otherwise than its popup showed: nothing was started, and the
/// popup checks again to show the new value.
pub fn not_as_shown() -> BridgeError {
    BridgeError::new(
        "RERUN_CHANGED",
        "Jenkins 自己填的值刚变了，和弹窗里的不一样，所以没有开始。弹窗已经重新对照，看过新的值再按「开始」。",
        "A value Jenkins fills in itself just changed and is not what the popup showed, so nothing was started. The popup has checked again: look at the new value, then press Start.",
        false,
    )
}

/// Starts the rerun `plan` (the one shown) through `trigger`, never the Rebuild plugin, and keeps which build it
/// copied by the queue id Jenkins gives it. With an idempotency `key`, the first answer is kept (`asked`: the parameters
/// as given; the build number counts too). The answer is the AI's copy, hidden and password values masked, for every
/// caller.
pub async fn start(places: &dyn Places, t: &Target, job: &str, plan: &Rerun, asked: &Map<String, Value>, key: Option<&str>) -> Result<Value, BridgeError> {
    let go = async {
        if plan.blocked {
            return Err(refusal(plan));
        }
        let queue_id = trigger(t, job, &plan.send()).await?.queue_id;
        if let Some(queue_id) = queue_id {
            record(places, t.base.as_str(), job, queue_id, plan.from_build);
        }
        Ok(answer(job, plan, queue_id))
    };
    match key {
        Some(key) => super::ledger::trigger_once(places, key, job, asked, Some(plan.from_build), go).await,
        None => go.await,
    }
}

/// What a started rerun answers: what was not copied, what differs from #N, what went unchecked, and how to find it.
fn answer(job: &str, plan: &Rerun, queue_id: Option<u64>) -> Value {
    let mut shown = plan.clone();
    shown.mask();
    let rows = |states: &[State]| -> Vec<Value> {
        shown
            .rows
            .iter()
            .filter(|r| states.contains(&r.state))
            .map(|r| {
                let mut row = json!(r);
                if let Some(sent) = row.as_object_mut().and_then(|m| m.remove("send")) {
                    row["sent"] = sent;
                }
                row
            })
            .collect()
    };
    let mut out = json!({
        "queueId": queue_id,
        "job": job,
        "fromBuild": plan.from_build,
        "notCopied": rows(&[State::Password, State::Removed, State::Lost, State::AddedUnknown]),
        "changed": rows(&[State::Override, State::Added, State::Hidden]),
        "next": match queue_id {
            Some(q) => format!("jenkins_builds with this job: the build whose queueId is {q} is this rerun (jenkins_queue while it waits)"),
            None => "jenkins_builds with this job: Jenkins gave no queue id, so this rerun is the next new build (jenkins_queue while it waits)".to_owned(),
        },
    });
    // Sent as it was without a check: its list could not be read.
    let unchecked: Vec<&str> = shown.rows.iter().filter(|r| r.state == State::Unread).map(|r| r.name.as_str()).collect();
    if !unchecked.is_empty() {
        out["unchecked"] = json!(unchecked);
    }
    out
}

fn ensure(conn: &Connection) -> rusqlite::Result<()> {
    conn.execute_batch(
        "CREATE TABLE IF NOT EXISTS jenkins_rerun (
            base       TEXT    NOT NULL,
            job        TEXT    NOT NULL,
            queue_id   INTEGER NOT NULL,
            from_build INTEGER NOT NULL,
            created_at INTEGER NOT NULL,
            PRIMARY KEY (base, job, queue_id)
        );",
    )
}

/// A job's full path as `jenkins_builds` names it.
fn job_path(job: &str) -> String {
    crate::ops::http::path_segments("job", job, false).map_or_else(|_| job.to_owned(), |p| p.join("/"))
}

/// Keeps which build a rerun copied, by the queue id Jenkins gave it. Best effort: the build has started either way.
pub fn record(places: &dyn Places, base: &str, job: &str, queue_id: u64, from: u64) {
    let kept = places.db().and_then(|conn| keep(&conn, base, &job_path(job), queue_id, from, crate::ai_bridge::store::now_ms()).map_err(|e| BridgeError::internal(e.to_string())));
    if let Err(e) = kept {
        eprintln!("jenkins rerun record: {}", crate::ai_bridge::redact::scrub_text(&e.message_en));
    }
}

/// One record (records older than 90 days go first). Jenkins folds an identical request into the queue item it already
/// has: the same queue id again keeps the first record.
pub(super) fn keep(conn: &Connection, base: &str, job: &str, queue_id: u64, from: u64, now: i64) -> rusqlite::Result<()> {
    ensure(conn)?;
    conn.execute("DELETE FROM jenkins_rerun WHERE created_at < ?1", [now - KEEP_MS])?;
    conn.execute(
        "INSERT INTO jenkins_rerun (base, job, queue_id, from_build, created_at) VALUES (?1, ?2, ?3, ?4, ?5) ON CONFLICT(base, job, queue_id) DO NOTHING",
        params![base, job, queue_id as i64, from as i64, now],
    )?;
    Ok(())
}

/// Marks the builds a rerun from this Mac started (`rerun_of`, source penguin, over the plugin's cause). Nothing is
/// marked when the database cannot be read.
pub fn label(places: &dyn Places, base: &str, job: &str, builds: &mut [Build]) {
    if builds.iter().all(|b| b.queue_id.is_none()) {
        return;
    }
    let Ok(conn) = places.db() else { return };
    if let Err(e) = mark(&conn, base, &job_path(job), builds) {
        eprintln!("jenkins rerun lookup: {}", crate::ai_bridge::redact::scrub_text(&e.to_string()));
    }
}

/// One lookup for all the builds' queue ids; a record marks only a build that started within a day after it.
pub(super) fn mark(conn: &Connection, base: &str, job: &str, builds: &mut [Build]) -> rusqlite::Result<()> {
    ensure(conn)?;
    let ids: Vec<i64> = builds.iter().filter_map(|b| b.queue_id).map(|q| q as i64).collect();
    let marks = vec!["?"; ids.len()].join(",");
    let mut statement = conn.prepare(&format!("SELECT queue_id, from_build, created_at FROM jenkins_rerun WHERE base = ? AND job = ? AND queue_id IN ({marks})"))?;
    let args = [Sql::Text(base.to_owned()), Sql::Text(job.to_owned())].into_iter().chain(ids.into_iter().map(Sql::Integer));
    let found = statement.query_map(rusqlite::params_from_iter(args), |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?, r.get::<_, i64>(2)?)))?.collect::<rusqlite::Result<Vec<_>>>()?;
    for b in builds.iter_mut() {
        let Some(queue_id) = b.queue_id else { continue };
        let made = found.iter().find(|(id, _, at)| *id == queue_id as i64 && (at - CLOCK_SLACK_MS..=at + MATCH_WITHIN_MS).contains(&b.timestamp));
        if let Some((_, from, _)) = made {
            b.rerun_of = Some(RerunOf { build: *from as u64, source: "penguin" });
        }
    }
    Ok(())
}
