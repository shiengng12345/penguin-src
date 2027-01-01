//! Jenkins (one shared instance, 2.504): an API token or a password (HTTP Basic). With a password,
//! every write carries a CSRF crumb from `/crumbIssuer` and the session cookie it was issued for; an
//! expired crumb is fetched again once. Jobs by full path (`FPMS_NT/player-service-deploy`), builds with
//! the last parameters (so a trigger can reuse them), the console read by byte offset
//! (`progressiveText`), the queue, trigger and abort, and a build run again with its parameters (`rerun`).
pub mod ledger;
pub mod notice;
pub mod origin;
pub mod rerun;
pub mod stages;
pub mod uno;

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use url::Url;
use zeroize::Zeroizing;

use super::http::creds::SecretKind;
use super::http::{self, base_url, client, json_or_error, path_segments};
use crate::ai_bridge::BridgeError;

const SYSTEM: &str = "Jenkins";
const MAX_PARAMS: usize = 100;
const MAX_PARAM_VALUE: usize = 64 * 1024;
const BUILDS_LISTED: u32 = 25;
const MAX_BUILDS_LISTED: u32 = 200;

pub struct Target {
    pub base: Url,
    pub username: String,
    pub secret: Zeroizing<String>,
    pub kind: SecretKind,
}

impl Target {
    pub fn new(address: &str, username: String, secret: Zeroizing<String>, kind: SecretKind) -> Result<Target, BridgeError> {
        Ok(Target { base: base_url("Jenkins 地址 / Jenkins address", address)?, username, secret, kind })
    }
    fn key(&self) -> String {
        format!("{}\u{0}{}", self.base, self.username)
    }
}

#[derive(Clone)]
struct Crumb {
    field: String,
    value: Zeroizing<String>,
    cookie: Zeroizing<String>,
}

fn crumbs() -> &'static Mutex<HashMap<String, Crumb>> {
    static MAP: OnceLock<Mutex<HashMap<String, Crumb>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Credentials changed: the cached crumbs go with them.
pub fn forget_crumb() {
    crumbs().lock().unwrap_or_else(|e| e.into_inner()).clear();
    uno::forget();
    held().lock().unwrap_or_else(|e| e.into_inner()).clear();
}

/// `FPMS_NT/a/b` -> `job/FPMS_NT/job/a/job/b`.
pub fn job_segments(job: &str) -> Result<Vec<String>, BridgeError> {
    let parts = path_segments("job", job, false)?;
    Ok(parts.into_iter().flat_map(|p| ["job".to_owned(), p]).collect())
}

fn at(t: &Target, segments: &[String], tail: &[&str]) -> Url {
    let mut all: Vec<&str> = segments.iter().map(String::as_str).collect();
    all.extend_from_slice(tail);
    http::join(&t.base, &all)
}

fn authed(t: &Target, builder: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
    builder.basic_auth(&t.username, Some(t.secret.as_str()))
}

async fn get(t: &Target, url: Url) -> Result<reqwest::Response, BridgeError> {
    http::send(authed(t, client().get(url.clone()))).await.map_err(|e| http::send_error(SYSTEM, &url, &e))
}

async fn get_json(t: &Target, mut url: Url, tree: &str) -> Result<Value, BridgeError> {
    url.query_pairs_mut().append_pair("tree", tree);
    json_or_error(SYSTEM, get(t, url).await?).await
}

/// `name=value` of each Set-Cookie (attributes dropped), for the crumb's session.
fn cookies_of(response: &reqwest::Response) -> String {
    response
        .headers()
        .get_all(reqwest::header::SET_COOKIE)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .filter_map(|v| v.split(';').next())
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .collect::<Vec<_>>()
        .join("; ")
}

async fn crumb(t: &Target, fresh: bool) -> Result<Option<Crumb>, BridgeError> {
    if t.kind == SecretKind::Token {
        // Jenkins does not ask an API-token call for a crumb.
        return Ok(None);
    }
    if !fresh {
        if let Some(c) = crumbs().lock().unwrap_or_else(|e| e.into_inner()).get(&t.key()).cloned() {
            return Ok(Some(c));
        }
    }
    let url = http::join(&t.base, &["crumbIssuer", "api", "json"]);
    let response = get(t, url).await?;
    if response.status().as_u16() == 404 {
        // CSRF protection is off on this Jenkins.
        return Ok(None);
    }
    let cookie = Zeroizing::new(cookies_of(&response));
    let answer = json_or_error(SYSTEM, response).await?;
    let field = answer.get("crumbRequestField").and_then(Value::as_str).unwrap_or("Jenkins-Crumb").to_owned();
    let value = answer.get("crumb").and_then(Value::as_str).ok_or_else(|| http::bad_response(SYSTEM, "crumb"))?;
    let crumb = Crumb { field, value: Zeroizing::new(value.to_owned()), cookie };
    crumbs().lock().unwrap_or_else(|e| e.into_inner()).insert(t.key(), crumb.clone());
    Ok(Some(crumb))
}

/// A write. A crumb Jenkins no longer accepts (403 naming the crumb) is fetched again once.
async fn post(t: &Target, url: Url, form: &[(String, String)]) -> Result<reqwest::Response, BridgeError> {
    let mut fresh = false;
    loop {
        let mut builder = authed(t, client().post(url.clone())).form(form);
        if let Some(c) = crumb(t, fresh).await? {
            builder = builder.header(c.field.as_str(), c.value.as_str());
            if !c.cookie.is_empty() {
                builder = builder.header(reqwest::header::COOKIE, c.cookie.as_str());
            }
        }
        let response = builder.send().await.map_err(|e| http::send_error(SYSTEM, &url, &e))?;
        if response.status().as_u16() == 403 && t.kind == SecretKind::Password && !fresh {
            let text = http::body_text(SYSTEM, response).await?;
            if text.to_ascii_lowercase().contains("crumb") {
                fresh = true;
                continue;
            }
            return Err(http::status_error(SYSTEM, 403, &text));
        }
        return Ok(response);
    }
}

async fn ok_or_error(response: reqwest::Response) -> Result<reqwest::Response, BridgeError> {
    let status = response.status().as_u16();
    // Jenkins answers many writes with a redirect (never followed): that is success.
    if (200..400).contains(&status) {
        return Ok(response);
    }
    let text = http::body_text(SYSTEM, response).await?;
    Err(http::status_error(SYSTEM, status, &text))
}

/// A credential check for Settings.
pub async fn check(t: &Target) -> Result<(), BridgeError> {
    let url = http::join(&t.base, &["api", "json"]);
    get_json(t, url, "mode").await.map(|_| ())
}

// --- jobs ---------------------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Job {
    pub name: String,
    /// The path tools and the UI use: `FPMS_NT/player-service-deploy`.
    pub full_name: String,
    /// `folder` or `job`.
    pub kind: &'static str,
    /// `failed`, `unstable`, `success`, `aborted`, `building`, `not_built`, `disabled` or `unknown`.
    pub status: &'static str,
    pub depth: u32,
}

pub fn status_of_color(color: &str) -> &'static str {
    if color.ends_with("_anime") {
        return "building";
    }
    match color {
        "red" => "failed",
        "yellow" => "unstable",
        "blue" | "green" => "success",
        "aborted" => "aborted",
        "notbuilt" | "nobuilt" => "not_built",
        "disabled" | "grey" => "disabled",
        _ => "unknown",
    }
}

fn tree_for(depth: u32) -> String {
    let mut tree = "name,_class,color".to_owned();
    for _ in 1..depth {
        tree = format!("name,_class,color,jobs[{tree}]");
    }
    format!("jobs[{tree}]")
}

fn flatten(jobs: &Value, prefix: &str, depth: u32, out: &mut Vec<Job>) {
    for job in jobs.as_array().into_iter().flatten() {
        let name = job.get("name").and_then(Value::as_str).unwrap_or("").to_owned();
        if name.is_empty() {
            continue;
        }
        let full_name = if prefix.is_empty() { name.clone() } else { format!("{prefix}/{name}") };
        let class = job.get("_class").and_then(Value::as_str).unwrap_or("");
        let folder = job.get("jobs").is_some() || class.contains("Folder") || class.contains("MultiBranch") || class.contains("OrganizationFolder");
        out.push(Job {
            name,
            full_name: full_name.clone(),
            kind: if folder { "folder" } else { "job" },
            status: if folder { "unknown" } else { status_of_color(job.get("color").and_then(Value::as_str).unwrap_or("")) },
            depth,
        });
        if let Some(children) = job.get("jobs") {
            flatten(children, &full_name, depth + 1, out);
        }
    }
}

/// The jobs and folders under `folder` (the top when empty), `depth` levels down (1..=4), as one list.
pub async fn list_jobs(t: &Target, folder: &str, depth: u32) -> Result<Vec<Job>, BridgeError> {
    let depth = depth.clamp(1, 4);
    let segments = if folder.trim().is_empty() { Vec::new() } else { job_segments(folder)? };
    let answer = get_json(t, at(t, &segments, &["api", "json"]), &tree_for(depth)).await?;
    let prefix = path_segments("folder", folder, true)?.join("/");
    let mut out = Vec::new();
    flatten(answer.get("jobs").unwrap_or(&Value::Null), &prefix, 0, &mut out);
    Ok(out)
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ParamDef {
    pub name: String,
    pub kind: String,
    pub description: String,
    pub default: Option<String>,
    pub choices: Vec<String>,
    /// Several choices may be ticked at once (sent comma-separated), as an Active Choices checkbox list. None: not
    /// known (dynamic choices that could not be read).
    pub multiple: Option<bool>,
    /// 选项未知: an Active Choices parameter whose choices could not be read (never "one choice only").
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices_note: Option<String>,
    /// Why they could not be read: an HTTP status, `timeout`, `unreachable`, `absent` or `unreadable`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub choices_why: Option<String>,
    /// How Jenkins' form shows it: `text`, `password`, `toggle`, `select`, `checklist`, `hidden` (Jenkins fills it in)
    /// or `unknown` (Active Choices not read).
    pub control: &'static str,
    /// What the form shows for each choice, when that is not the value itself (same order as `choices`).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub labels: Vec<String>,
    /// The parameters its choices depend on: read them again when one of these changes.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub referenced: Vec<String>,
    /// Its description says it must be filled in.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub required: bool,
    /// The list's only line said there is nothing to pick ("No services configured"): an empty list, not a choice.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub empty_text: Option<String>,
    /// A box of several lines (a text parameter, or an Active Choices `<textarea>`): its line breaks are its value.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub multiline: bool,
}

/// What an AI is shown in place of a hidden or password parameter's value (Penguin itself sends the real one).
pub const HIDDEN_FOR_AI: &str = "隐藏参数，值不给 AI";

/// The parameters whose values an AI never sees: passwords, and the ones Jenkins' form hides (filled in by Jenkins).
/// A page that cannot be read hides nothing more: masking every reference parameter then hid Branch / Version
/// (CP UAT 2026-11-29, Jenkins answered the build page 405).
async fn secret_names(t: &Target, job: &str, params: &[ParamDef]) -> Vec<String> {
    let mut names: Vec<String> = params.iter().filter(|p| p.control == "hidden" || p.control == "password").map(|p| p.name.clone()).collect();
    if params.iter().any(|p| p.kind == "DynamicReferenceParameter") {
        names.extend(uno::hidden(t, job).await.unwrap_or_default());
    }
    names
}

/// The AI's copy of a job: hidden and password parameters named, their values (default, last build, history) not.
pub async fn for_ai(t: &Target, job: &str, detail: &mut JobDetail) {
    let names = secret_names(t, job, &detail.parameters).await;
    for p in detail.parameters.iter_mut().filter(|p| names.contains(&p.name)) {
        p.default = Some(HIDDEN_FOR_AI.to_owned());
        p.choices.clear();
        p.labels.clear();
    }
    for values in std::iter::once(&mut detail.last_parameters).chain(detail.builds.iter_mut().map(|b| &mut b.parameters)) {
        for name in &names {
            if let Some(v) = values.get_mut(name) {
                *v = Value::String(HIDDEN_FOR_AI.to_owned());
            }
        }
    }
}

/// A description saying the value must be given (and not that it is optional).
fn says_required(description: &str) -> bool {
    let lower = description.to_lowercase();
    (lower.contains("required") || lower.contains("必填") || lower.contains("必须填")) && !lower.contains("optional") && !lower.contains("可选") && !lower.contains("选填")
}

/// The web form joins a reference parameter's value with the plugin's own empty box, so Jenkins stores `x,` (or `,`):
/// the value itself is what came before that last comma.
pub fn without_form_comma(value: &str) -> &str {
    value.strip_suffix(',').unwrap_or(value)
}

/// Active Choices parameters left without choices say so, and claim neither one nor several (CP UAT 2026-11-29 #23).
/// `read`: the build page was read (page_choices); when it was not, the note says how to get the choices (11-30: an
/// AI guessed for five minutes at a list that only page_choices fills).
fn mark_unknown_choices(params: &mut [ParamDef], read: bool) {
    for p in params.iter_mut().filter(|p| p.control == "unknown") {
        p.multiple = None;
        p.choices_note = Some(match &p.choices_why {
            Some(why) => format!("选项未知：{}", why_zh(why)),
            None if !read => "选项未知：没有读构建页；加 page_choices: true 再读一次就有选项和默认值".to_owned(),
            None => "选项未知".to_owned(),
        });
    }
}

fn why_zh(why: &str) -> String {
    match why {
        "timeout" => "Jenkins 超时没回答".into(),
        "unreachable" => "连不上 Jenkins".into(),
        "absent" => "构建页上没有这个参数".into(),
        "unreadable" => "Jenkins 的回答看不懂".into(),
        status => format!("Jenkins 回答 {status}"),
    }
}

/// Active Choices (uno-choice) parameters: Jenkins' API gives no choices for them, only the build page does.
fn is_active_choice(kind: &str) -> bool {
    matches!(kind, "ChoiceParameter" | "CascadeChoiceParameter" | "DynamicReferenceParameter")
}

/// An attribute's value, double-, single- or un-quoted (a reference script's own HTML may use any).
fn attr(tag: &str, name: &str) -> Option<String> {
    let re = regex::Regex::new(&format!(r#"\s{name}\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))"#)).ok()?;
    re.captures(tag).map(|c| {
        c.get(1).or_else(|| c.get(2)).or_else(|| c.get(3)).map_or("", |m| m.as_str()).replace("&quot;", "\"").replace("&#39;", "'").replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")
    })
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Build {
    pub number: u64,
    /// `SUCCESS`, `FAILURE`, `UNSTABLE`, `ABORTED`, `NOT_BUILT`, or none while building.
    pub result: Option<String>,
    pub building: bool,
    pub timestamp: i64,
    pub duration_ms: i64,
    pub by: Option<String>,
    /// The parameters this build ran with (password values never come back from Jenkins, and are left out).
    pub parameters: Map<String, Value>,
    /// The queue item it left (a trigger's answer names the same number).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queue_id: Option<u64>,
    /// The build it ran again: Penguin's own record, else the Rebuild plugin's cause.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rerun_of: Option<rerun::RerunOf>,
}

/// The cause the Rebuild plugin adds to a build rebuilt on Jenkins' page (an upstream cause naming the build).
const REBUILD_CAUSE: &str = "com.sonyericsson.rebuild.RebuildCause";

/// What a build ran with; a reference parameter's value without the web form's trailing comma (`commas`).
fn parameters_of(build: &Value, commas: &[&str]) -> Map<String, Value> {
    let mut out = Map::new();
    for action in build.get("actions").and_then(Value::as_array).into_iter().flatten() {
        for p in action.get("parameters").and_then(Value::as_array).into_iter().flatten() {
            if p.get("_class").and_then(Value::as_str).unwrap_or("").contains("Password") {
                continue;
            }
            if let (Some(name), Some(value)) = (p.get("name").and_then(Value::as_str), p.get("value").and_then(value_text)) {
                let value = if commas.contains(&name) { without_form_comma(&value).to_owned() } else { value };
                out.insert(name.to_owned(), Value::String(value));
            }
        }
    }
    out
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct JobDetail {
    pub full_name: String,
    pub buildable: bool,
    pub parameters: Vec<ParamDef>,
    /// The parameters the last build ran with (password values never come back from Jenkins).
    pub last_parameters: Map<String, Value>,
    /// Newest first.
    pub builds: Vec<Build>,
}

fn value_text(v: &Value) -> Option<String> {
    match v {
        Value::String(s) => Some(s.clone()),
        Value::Bool(b) => Some(b.to_string()),
        Value::Number(n) => Some(n.to_string()),
        _ => None,
    }
}

/// The job, its newest `limit` builds (BUILDS_LISTED when none, at most MAX_BUILDS_LISTED), and with `page_choices`
/// the Active Choices parameters' choices and defaults read as the build form reads them, the parameters they depend
/// on at `values` (else at their defaults).
pub async fn builds(t: &Target, job: &str, limit: Option<u32>, with_page_choices: bool, values: &Map<String, Value>) -> Result<JobDetail, BridgeError> {
    let segments = job_segments(job)?;
    let limit = limit.unwrap_or(BUILDS_LISTED).clamp(1, MAX_BUILDS_LISTED);
    let tree = format!(
        "fullName,buildable,property[parameterDefinitions[name,type,description,choices,defaultParameterValue[value]]],builds[number,queueId,result,building,timestamp,duration,actions[causes[_class,userName,shortDescription,upstreamBuild],parameters[_class,name,value]]]{{0,{limit}}}"
    );
    let answer = get_json(t, at(t, &segments, &["api", "json"]), &tree).await?;
    let parameters: Vec<ParamDef> = answer
        .get("property")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|p| p.get("parameterDefinitions").and_then(Value::as_array))
        .flatten()
        .map(|d| {
            let kind = d.get("type").and_then(Value::as_str).unwrap_or("");
            let choices: Vec<String> = d.get("choices").and_then(Value::as_array).map(|c| c.iter().filter_map(value_text).collect()).unwrap_or_default();
            let description = d.get("description").and_then(Value::as_str).unwrap_or("").to_owned();
            ParamDef {
            control: match kind {
                k if is_active_choice(k) => "unknown",
                k if k.contains("Password") => "password",
                k if k.contains("Boolean") => "toggle",
                _ if !choices.is_empty() => "select",
                _ => "text",
            },
            required: says_required(&description),
            name: d.get("name").and_then(Value::as_str).unwrap_or("").to_owned(),
            kind: kind.to_owned(),
            description,
            // A password parameter's default is not shown; nor an Active Choices one's (its script's fallback text).
            default: match d.get("type").and_then(Value::as_str).unwrap_or("") {
                "PasswordParameterDefinition" => None,
                kind if is_active_choice(kind) => None,
                _ => d.pointer("/defaultParameterValue/value").and_then(value_text),
            },
            choices,
            multiple: Some(false),
            choices_note: None,
            choices_why: None,
            labels: Vec::new(),
            referenced: Vec::new(),
            empty_text: None,
            multiline: kind == "TextParameterDefinition",
        }})
        .collect();
    let mut parameters = parameters;
    if with_page_choices {
        uno::read(t, job, &mut parameters, values).await;
    }
    mark_unknown_choices(&mut parameters, with_page_choices);
    let commas: Vec<&str> = parameters.iter().filter(|p| p.kind == "DynamicReferenceParameter").map(|p| p.name.as_str()).collect();
    let raw_builds = answer.get("builds").and_then(Value::as_array).cloned().unwrap_or_default();
    let last_parameters = raw_builds.first().map(|b| parameters_of(b, &commas)).unwrap_or_default();
    let builds = raw_builds
        .iter()
        .map(|b| {
            let causes: Vec<&Value> = b.get("actions").and_then(Value::as_array).into_iter().flatten().filter_map(|a| a.get("causes").and_then(Value::as_array)).flatten().collect();
            let rebuild = |c: &&Value| c.get("_class").and_then(Value::as_str) == Some(REBUILD_CAUSE);
            // Who: a person first (the plugin's cause may come before theirs), else the first other cause's words.
            let by = causes
                .iter()
                .find_map(|c| c.get("userName").and_then(Value::as_str))
                .or_else(|| causes.iter().filter(|c| !rebuild(c)).find_map(|c| c.get("shortDescription").and_then(Value::as_str)))
                .map(str::to_owned);
            Build {
                number: b.get("number").and_then(Value::as_u64).unwrap_or(0),
                result: b.get("result").and_then(Value::as_str).map(str::to_owned),
                building: b.get("building").and_then(Value::as_bool).unwrap_or(false),
                timestamp: b.get("timestamp").and_then(Value::as_i64).unwrap_or(0),
                duration_ms: b.get("duration").and_then(Value::as_i64).unwrap_or(0),
                by,
                parameters: parameters_of(b, &commas),
                // Jenkins says -1 when it does not know.
                queue_id: b.get("queueId").and_then(Value::as_u64).filter(|id| *id > 0),
                // A rerun of a rerun carries the causes copied from its source too: the largest build is the one rerun.
                rerun_of: causes.iter().filter(|c| rebuild(c)).filter_map(|c| c.get("upstreamBuild")?.as_u64()).max().map(|build| rerun::RerunOf { build, source: "jenkins" }),
            }
        })
        .collect();
    Ok(JobDetail {
        full_name: path_segments("job", job, false)?.join("/"),
        buildable: answer.get("buildable").and_then(Value::as_bool).unwrap_or(true),
        parameters,
        last_parameters,
        builds,
    })
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConsoleChunk {
    pub text: String,
    /// Pass back as `start` for the next read.
    pub next: u64,
    /// `more_log` or `running`: read again from `next`.
    pub more: bool,
    /// Unread log remains past `next` (this chunk was cut at `max_bytes`).
    pub more_log: bool,
    /// The build is still running (it may write more). Done: neither this nor `more_log`.
    pub running: bool,
    /// Cut at `max_bytes`: the next chunk is there already (a follower need not wait).
    pub cut: bool,
}

/// A console answer read only in part. `progressiveText` has no end offset: every request sends the whole
/// rest of the log, so a 50 MB console read in 4 MB pieces would come over the wire 6 times. The next piece
/// instead goes on reading this answer, and the log crosses the wire once.
struct Held {
    key: String,
    /// The log offset the next unread byte is at.
    at: u64,
    /// Read past the last piece's cut, not yet given out.
    extra: Vec<u8>,
    /// `None` once the answer has been read to its end.
    response: Option<reqwest::Response>,
    size: Option<u64>,
    more: bool,
    id: u64,
}

/// Answers kept at one time, and for how long one waits for its next piece.
const HELD_MAX: usize = 4;
const HELD_FOR: std::time::Duration = std::time::Duration::from_secs(30);
/// A finished build's answer waits longer: a piece read from no held answer and no anchor reads the text before it
/// again (Jenkins' raw offsets cannot be told from the text), and an AI's turn between pages often takes over 30 s.
/// shortcut: a re-read far into a long log after this still streams the text before it; keep a raw-offset map if seen slow.
const HELD_FOR_FINISHED: std::time::Duration = std::time::Duration::from_secs(300);

fn held() -> &'static Mutex<Vec<Held>> {
    static HELD: OnceLock<Mutex<Vec<Held>>> = OnceLock::new();
    HELD.get_or_init(Default::default)
}

fn take_held(key: &str, at: u64) -> Option<Held> {
    let mut all = held().lock().unwrap_or_else(|e| e.into_inner());
    let found = all.iter().position(|h| h.key == key && h.at == at)?;
    Some(all.swap_remove(found))
}

fn keep_held(mut one: Held) {
    let running = one.more;
    static IDS: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let id = IDS.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    one.id = id;
    {
        let mut all = held().lock().unwrap_or_else(|e| e.into_inner());
        // Another reader's answer of the same build stays: each reader goes on from its own offset.
        all.retain(|h| !(h.key == one.key && h.at == one.at));
        if all.len() >= HELD_MAX {
            all.remove(0);
        }
        all.push(one);
    }
    // Not asked for again in time (the page went elsewhere): the connection closes, Jenkins stops sending.
    let wait = if running { HELD_FOR } else { HELD_FOR_FINISHED };
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        held().lock().unwrap_or_else(|e| e.into_inner()).retain(|h| h.id != id);
    });
}

/// Where Jenkins' raw offsets meet the text a reader sees, per build: `(key, text, raw)`. progressiveText's `start` and
/// X-Text-Size count the raw log, hidden ConsoleNotes (`ESC[8mha:…ESC[0m`) and all, while the text it sends has them
/// taken out, so `start` / `next` count the text, and a read from the middle asks Jenkins from the nearest pair known
/// at or before it and skips the text up to it (CP UAT 2026-11-29 #27: page 2 read again came 8,576 bytes early).
const ANCHORS_MAX: usize = 512;

fn anchors() -> &'static Mutex<Vec<(String, u64, u64)>> {
    static ANCHORS: OnceLock<Mutex<Vec<(String, u64, u64)>>> = OnceLock::new();
    ANCHORS.get_or_init(Default::default)
}

/// The known `(text, raw)` pair nearest at or before `text` (the log's start when none is).
fn anchor_at(key: &str, text: u64) -> (u64, u64) {
    let all = anchors().lock().unwrap_or_else(|e| e.into_inner());
    all.iter().filter(|(k, t, _)| k == key && *t <= text).map(|(_, t, r)| (*t, *r)).max().unwrap_or((0, 0))
}

fn keep_anchor(key: &str, text: u64, raw: u64) {
    let mut all = anchors().lock().unwrap_or_else(|e| e.into_inner());
    if all.iter().any(|(k, t, _)| k == key && *t == text) {
        return;
    }
    if all.len() >= ANCHORS_MAX {
        all.remove(0);
    }
    all.push((key.to_owned(), text, raw));
}

/// Reads past the first `n` bytes of the answer; what came after them, and the rest of the answer. `None`: it ended first.
async fn skip(mut response: Option<reqwest::Response>, mut n: usize) -> Result<Option<(Vec<u8>, Option<reqwest::Response>)>, BridgeError> {
    while n > 0 {
        let Some(r) = response.as_mut() else { return Ok(None) };
        match r.chunk().await {
            Ok(Some(chunk)) if chunk.len() <= n => n -= chunk.len(),
            Ok(Some(chunk)) => return Ok(Some((chunk[n..].to_vec(), response))),
            Ok(None) => response = None,
            Err(_) => return Err(http::bad_response(SYSTEM, "the answer was cut off")),
        }
    }
    Ok(Some((Vec::new(), response)))
}

/// From `bytes` on, reads until there is more than `max` or the answer ends (then the response is gone).
async fn read_past(mut bytes: Vec<u8>, mut response: Option<reqwest::Response>, max: usize) -> Result<(Vec<u8>, Option<reqwest::Response>), BridgeError> {
    while bytes.len() <= max {
        let Some(r) = response.as_mut() else { break };
        match r.chunk().await {
            Ok(Some(chunk)) => bytes.extend_from_slice(&chunk),
            Ok(None) => response = None,
            Err(_) => return Err(http::bad_response(SYSTEM, "the answer was cut off")),
        }
    }
    Ok((bytes, response))
}

/// The console from byte `start`, at most `max_bytes` of it.
pub async fn console(t: &Target, job: &str, build: u64, start: u64, max_bytes: usize) -> Result<ConsoleChunk, BridgeError> {
    if build == 0 {
        return Err(BridgeError::invalid("build is a build number from 1"));
    }
    let segments = job_segments(job)?;
    let max = max_bytes.max(1024);
    let key = format!("{}\u{0}{job}\u{0}{build}", t.key());
    // The last piece stopped here: go on reading its answer. One that fails (timed out) is asked again.
    if let Some(h) = take_held(&key, start) {
        if let Ok((bytes, response)) = read_past(h.extra, h.response, max).await {
            return Ok(piece(key, bytes, response, start, h.size, h.more, max));
        }
    }
    let (from_text, from_raw) = anchor_at(&key, start);
    let mut url = at(t, &segments, &[&build.to_string(), "logText", "progressiveText"]);
    url.query_pairs_mut().append_pair("start", &from_raw.to_string());
    let response = get(t, url).await?;
    let status = response.status().as_u16();
    let size = response.headers().get("X-Text-Size").and_then(|v| v.to_str().ok()).and_then(|v| v.parse::<u64>().ok());
    let more = response.headers().get("X-More-Data").and_then(|v| v.to_str().ok()) == Some("true");
    if !(200..300).contains(&status) {
        let text = http::body_text(SYSTEM, response).await?;
        return Err(http::status_error(SYSTEM, status, &text));
    }
    let Some((after, response)) = skip(Some(response), (start - from_text) as usize).await? else {
        // Past the end of the log so far.
        return Ok(ConsoleChunk { text: String::new(), next: start, more, more_log: false, running: more, cut: false });
    };
    // Only `max` bytes (and the rest of the last network chunk) are read; the rest waits for the next piece.
    let (bytes, response) = read_past(after, response, max).await?;
    Ok(piece(key, bytes, response, start, size, more, max))
}

/// The piece out of what was read; what is past its cut is kept for the next piece.
fn piece(key: String, mut bytes: Vec<u8>, response: Option<reqwest::Response>, start: u64, size: Option<u64>, more: bool, max: usize) -> ConsoleChunk {
    let unread = response.is_some();
    if bytes.len() <= max && !unread {
        // Read to the answer's end: this text offset is Jenkins' raw X-Text-Size.
        if let Some(size) = size {
            keep_anchor(&key, start + bytes.len() as u64, size);
        }
        return bounded(bytes, false, start, more, max);
    }
    let extra = bytes.split_off(line_cut(&bytes, max));
    let chunk = bounded(bytes, true, start, more, max);
    keep_held(Held { key, at: chunk.next, extra, response, size, more, id: 0 });
    chunk
}

/// `max` or less, back to the first byte of a UTF-8 character.
fn char_cut(bytes: &[u8], max: usize) -> usize {
    let mut cut = max.min(bytes.len());
    while cut > 0 && cut < bytes.len() && bytes[cut] & 0xC0 == 0x80 {
        cut -= 1;
    }
    cut
}

/// Where a piece of `max` bytes at most ends: after its last whole line, else on a character boundary (one line longer
/// than `max`). A piece never ends mid-line when it can, so no reader is left holding half a line.
fn line_cut(bytes: &[u8], max: usize) -> usize {
    let cut = char_cut(bytes, max);
    if cut >= bytes.len() {
        return cut;
    }
    bytes[..cut].iter().rposition(|b| *b == b'\n').map_or(cut, |nl| nl + 1)
}

/// Valid UTF-8 (a console nearly always is) becomes the text without a second copy of the piece.
fn utf8(bytes: Vec<u8>) -> String {
    String::from_utf8(bytes).unwrap_or_else(|e| String::from_utf8_lossy(e.as_bytes()).into_owned())
}

/// At most `max` bytes (cut on a character boundary); a cut chunk asks for more from where it stopped.
fn bounded(mut bytes: Vec<u8>, unread: bool, start: u64, more: bool, max: usize) -> ConsoleChunk {
    if bytes.len() > max || unread {
        let cut = line_cut(&bytes, max);
        bytes.truncate(cut);
        return ConsoleChunk { text: utf8(bytes), next: start + cut as u64, more: true, more_log: true, running: more, cut: true };
    }
    // Read to the answer's end: the log so far (X-Text-Size counts raw bytes, never comparable with the text's).
    let next = start + bytes.len() as u64;
    ConsoleChunk { text: utf8(bytes), next, more, more_log: false, running: more, cut: false }
}

/// 总耗时 / 排队耗时 / 阶段耗时 of one build, each `None` (未知) when Jenkins does not say it.
#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct Timing {
    /// Still running: `total_ms` is the time so far (said 已运行, not 总耗时).
    #[serde(default)]
    pub running: bool,
    pub total_ms: Option<i64>,
    pub queue_ms: Option<i64>,
    pub stages: Vec<StageTime>,
    pub zh: String,
}

#[derive(Serialize, Deserialize, Debug, Clone, Default, PartialEq, Eq)]
pub struct StageTime {
    pub name: String,
    pub status: String,
    /// None: the stage did not run.
    pub duration_ms: Option<i64>,
}

/// `11 分 16.9 秒` / `4.2 秒`.
fn spoken_ms(ms: i64) -> String {
    let secs = |ms: i64| format!("{:.1}", ms as f64 / 1000.0).trim_end_matches(".0").to_owned();
    if ms < 60_000 {
        format!("{} 秒", secs(ms))
    } else {
        format!("{} 分 {} 秒", ms / 60_000, secs(ms % 60_000))
    }
}

/// A build's times: the pipeline's own record (`wfapi/describe`: total, queue, per stage), else the build's total
/// (`api/json`), else nothing. Best effort: what cannot be read is 未知, never a guess from the console.
pub async fn timing(t: &Target, job: &str, build: u64) -> Timing {
    let Ok(segments) = job_segments(job) else { return Timing { zh: timing_zh(None, None, &[]), ..Default::default() } };
    let n = build.to_string();
    let described = match get(t, at(t, &segments, &[&n, "wfapi", "describe"])).await {
        Ok(r) if r.status().is_success() => r.json::<Value>().await.ok(),
        _ => None,
    };
    let running = described.as_ref().and_then(|d| d.get("status")?.as_str().map(|s| s == "IN_PROGRESS" || s == "PAUSED_PENDING_INPUT")).unwrap_or(false);
    let (total_ms, queue_ms, stages) = match described {
        Some(d) => (
            d.get("durationMillis").and_then(Value::as_i64),
            d.get("queueDurationMillis").and_then(Value::as_i64),
            d.get("stages").and_then(Value::as_array).into_iter().flatten().map(|s| {
                let status = s.get("status").and_then(Value::as_str).unwrap_or("").to_owned();
                StageTime { name: s.get("name").and_then(Value::as_str).unwrap_or("").to_owned(), duration_ms: if status == "NOT_EXECUTED" { None } else { s.get("durationMillis").and_then(Value::as_i64) }, status }
            }).collect(),
        ),
        None => {
            let own = get_json(t, at(t, &segments, &[&n, "api", "json"]), "duration,actions[queuingDurationMillis]").await.ok();
            let queue = own.as_ref().and_then(|o| o.get("actions")?.as_array()?.iter().find_map(|a| a.get("queuingDurationMillis")?.as_i64()));
            (own.as_ref().and_then(|o| o.get("duration")?.as_i64()).filter(|d| *d > 0), queue, Vec::new())
        }
    };
    let mut zh = timing_zh(total_ms, queue_ms, &stages);
    if running {
        zh = zh.replacen("总耗时 ", "已运行（未结束）", 1);
    }
    Timing { zh, running, total_ms, queue_ms, stages }
}

fn timing_zh(total: Option<i64>, queue: Option<i64>, stages: &[StageTime]) -> String {
    let or_unknown = |v: Option<i64>| v.map_or("未知".to_owned(), spoken_ms);
    let stages = if stages.is_empty() {
        "阶段耗时 未知".to_owned()
    } else {
        let each: Vec<String> = stages.iter().map(|s| format!("{} {}", s.name, s.duration_ms.map_or_else(|| if s.status == "NOT_EXECUTED" { "未执行".to_owned() } else { "未知".to_owned() }, spoken_ms))).collect();
        format!("阶段耗时：{}", each.join("、"))
    };
    format!("总耗时 {} · 排队耗时 {} · {stages}", or_unknown(total), or_unknown(queue))
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct QueueItem {
    pub id: u64,
    pub job: String,
    pub why: String,
    pub since: i64,
    pub stuck: bool,
    pub blocked: bool,
}

/// `<any host>/<base path>/job/A/job/b/` -> `A/b` (Jenkins' own root URL often names another host).
fn job_of_url(base: &Url, url: &str) -> String {
    let path = Url::parse(url).map(|u| u.path().to_owned()).unwrap_or_default();
    let path = path.strip_prefix(base.path().trim_end_matches('/')).unwrap_or(&path);
    let parts: Vec<&str> = path.split('/').filter(|s| !s.is_empty()).collect();
    parts.chunks(2).filter(|pair| pair.len() == 2 && pair[0] == "job").map(|pair| percent_decode(pair[1])).collect::<Vec<_>>().join("/")
}

fn percent_decode(text: &str) -> String {
    url::form_urlencoded::parse(format!("x={}", text.replace('+', "%2B")).as_bytes()).next().map(|(_, v)| v.into_owned()).unwrap_or_default()
}

pub async fn queue(t: &Target) -> Result<Vec<QueueItem>, BridgeError> {
    let url = http::join(&t.base, &["queue", "api", "json"]);
    let answer = get_json(t, url, "items[id,why,inQueueSince,stuck,blocked,task[name,url]]").await?;
    Ok(answer
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|i| QueueItem {
            id: i.get("id").and_then(Value::as_u64).unwrap_or(0),
            job: i.pointer("/task/url").and_then(Value::as_str).map(|u| job_of_url(&t.base, u)).filter(|j| !j.is_empty()).unwrap_or_else(|| i.pointer("/task/name").and_then(Value::as_str).unwrap_or("").to_owned()),
            why: i.get("why").and_then(Value::as_str).unwrap_or("").to_owned(),
            since: i.get("inQueueSince").and_then(Value::as_i64).unwrap_or(0),
            stuck: i.get("stuck").and_then(Value::as_bool).unwrap_or(false),
            blocked: i.get("blocked").and_then(Value::as_bool).unwrap_or(false),
        })
        .collect())
}

pub fn check_parameters(parameters: &Map<String, Value>) -> Result<Vec<(String, String)>, BridgeError> {
    if parameters.len() > MAX_PARAMS {
        return Err(BridgeError::invalid("at most 100 parameters"));
    }
    parameters
        .iter()
        .map(|(k, v)| {
            if k.is_empty() || k.len() > 128 || k.chars().any(char::is_control) {
                return Err(BridgeError::invalid("a parameter name is empty, too long or has a control character"));
            }
            let value = value_text(v).ok_or_else(|| BridgeError::invalid(format!("parameter {k} must be text, a number or true/false")))?;
            if value.len() > MAX_PARAM_VALUE {
                return Err(BridgeError::invalid(format!("parameter {k} is longer than 64 KiB")));
            }
            Ok((k.clone(), value))
        })
        .collect()
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Triggered {
    /// The queue item Jenkins made (the build gets its number when it leaves the queue).
    pub queue_id: Option<u64>,
}

/// A job that defines parameters (Jenkins refuses `build` for it with an empty form: 400 "Nothing is submitted").
async fn has_parameters(t: &Target, segments: &[String]) -> Result<bool, BridgeError> {
    let answer = get_json(t, at(t, segments, &["api", "json"]), "property[parameterDefinitions[name]]").await?;
    Ok(answer.get("property").and_then(Value::as_array).into_iter().flatten().any(|p| p.get("parameterDefinitions").and_then(Value::as_array).is_some_and(|d| !d.is_empty())))
}

/// Starts a build; a job with parameters through `buildWithParameters` (what is not sent takes the job's default).
pub async fn trigger(t: &Target, job: &str, parameters: &Map<String, Value>) -> Result<Triggered, BridgeError> {
    let segments = job_segments(job)?;
    let mut form = check_parameters(parameters)?;
    // Only an empty form costs this read.
    let parameterized = !form.is_empty() || has_parameters(t, &segments).await?;
    if parameterized {
        // A hidden parameter not given (an AI is never shown its value) or given as the AI's placeholder: Penguin
        // reads it as Jenkins' form fills it. The placeholder itself is never sent.
        let hidden = uno::hidden(t, job).await.unwrap_or_default();
        let wanted: Vec<&String> = hidden.iter().filter(|n| form.iter().all(|(k, v)| k != *n || v == HIDDEN_FOR_AI)).collect();
        form.retain(|(_, v)| v != HIDDEN_FOR_AI);
        if !wanted.is_empty() {
            let given: Map<String, Value> = form.iter().map(|(k, v)| (k.clone(), Value::String(v.clone()))).collect();
            if let Ok(read) = builds(t, job, Some(1), true, &given).await {
                for p in read.parameters.iter().filter(|p| wanted.contains(&&p.name) && p.control == "hidden") {
                    form.push((p.name.clone(), p.default.clone().unwrap_or_default()));
                }
            }
        }
        // As the web form sends them: a reference parameter with the plugin's empty box gets its trailing comma.
        let commas = uno::extra_empty(t, job).await;
        for (_, value) in form.iter_mut().filter(|(name, _)| commas.contains(name)) {
            *value = format!("{},", without_form_comma(value));
        }
    }
    let tail = if parameterized { "buildWithParameters" } else { "build" };
    let response = ok_or_error(post(t, at(t, &segments, &[tail]), &form).await?).await?;
    let queue_id = response
        .headers()
        .get(reqwest::header::LOCATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|l| l.trim_end_matches('/').rsplit('/').next())
        .and_then(|id| id.parse().ok());
    Ok(Triggered { queue_id })
}

pub async fn abort(t: &Target, job: &str, build: u64) -> Result<(), BridgeError> {
    if build == 0 {
        return Err(BridgeError::invalid("build is a build number from 1"));
    }
    let segments = job_segments(job)?;
    ok_or_error(post(t, at(t, &segments, &[&build.to_string(), "stop"]), &[]).await?).await?;
    Ok(())
}

#[cfg(test)]
mod rerun_tests;
#[cfg(test)]
mod tests;
#[cfg(test)]
mod uno_tests;
