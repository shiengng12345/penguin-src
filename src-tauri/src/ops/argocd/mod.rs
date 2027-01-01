//! Argo CD (v2.11): local user name and password, exchanged for a session token with
//! `POST /api/v1/session`. The token lives only in memory; when it expires (401) Penguin logs in again
//! once and repeats the call. Apps come back problem-first with a one-sentence verdict; writes (sync with
//! prune off, rollback, delete app) are plain calls here, and the AI reaches them only through `authorize`.
//! Read gently (PLAN D16, D16b; on 2026-12-22 fast reads took an Argo CD down five times): at most READS_AT_ONCE reads
//! per Argo CD and user at once, each held until its whole answer is in, and at most READS_A_SECOND sent in any
//! READ_WINDOW; writes never wait behind them, and callers that need a session share one login.
use std::collections::{HashMap, VecDeque};
use std::future::Future;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::Duration;

use futures::future::{BoxFuture, FutureExt};
use serde::Serialize;
use serde_json::{json, Value};
use url::Url;
use zeroize::Zeroizing;

use super::http::{self, base_url, client};
use crate::ai_bridge::BridgeError;

pub mod workload;

const SYSTEM: &str = "Argo CD";
pub(crate) const MAX_LOG_LINES: u32 = 5000;

#[derive(Clone)]
pub struct Target {
    pub base: Url,
    pub username: String,
    pub password: Zeroizing<String>,
}

impl Target {
    pub fn new(address: &str, username: String, password: Zeroizing<String>) -> Result<Target, BridgeError> {
        Ok(Target { base: base_url("Argo CD 地址 / Argo CD address", address)?, username, password })
    }
    fn key(&self) -> String {
        format!("{}\u{0}{}", self.base, self.username)
    }
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|e| e.into_inner())
}

fn sessions() -> &'static Mutex<HashMap<String, Zeroizing<String>>> {
    static MAP: OnceLock<Mutex<HashMap<String, Zeroizing<String>>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// A login on its way, which callers that need a session meanwhile wait for.
type Login = futures::future::Shared<BoxFuture<'static, Result<Zeroizing<String>, BridgeError>>>;

/// The login on its way per target, with its number (`Running`). A login is taken out when it ends.
fn logins() -> &'static Mutex<HashMap<String, (u64, Login)>> {
    static MAP: OnceLock<Mutex<HashMap<String, (u64, Login)>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Credentials changed: every cached session is dropped (the next call logs in again), and a login on its way is
/// neither joined by later calls nor kept when it ends (it was made with the old ones).
pub fn forget_sessions() {
    forget(|_| true);
}

/// `forget_sessions` for the targets whose key `which` picks.
fn forget(which: impl Fn(&str) -> bool) {
    lock(logins()).retain(|key, _| !which(key));
    lock(sessions()).retain(|key, _| !which(key));
}

/// Reads one Argo CD and user may have in flight (PLAN D16).
const READS_AT_ONCE: usize = 4;

/// The target's read permits (READS_AT_ONCE of them), shared by every call to it.
fn read_permits(t: &Target) -> Arc<tokio::sync::Semaphore> {
    static MAP: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Semaphore>>>> = OnceLock::new();
    let mut map = lock(MAP.get_or_init(Default::default));
    Arc::clone(map.entry(t.key()).or_insert_with(|| Arc::new(tokio::sync::Semaphore::new(READS_AT_ONCE))))
}

/// Reads one Argo CD and user may send in any READ_WINDOW, every page, tool and AI session together (PLAN D16b).
const READS_A_SECOND: usize = 3;
/// A second and a tenth: reads sent a second apart can arrive closer together over the network.
const READ_WINDOW: Duration = Duration::from_millis(1100);
/// Said with a call's time-out when the pace held its reads back (the AI asks again later instead of at once).
const PACED: (&str, &str) = (
    "Argo CD 读得慢：为了不把 Argo CD 读垮，Penguin 每秒最多向它读 3 次，这次要读的还没读完。请过一会儿再试，或少读一些（例如指定一个应用）",
    "Argo CD is read slowly: so as not to overload it, Penguin reads it at most 3 times a second, and this call still had reads to make. Try again in a while, or read less (for example name one app)",
);

/// Waits until the target may send a read: at most READS_A_SECOND in any READ_WINDOW. A read is counted only when it is
/// let go, and the window is looked at again under the lock each time a wait ends (C6): reads that waited through a
/// sleep of the Mac, or past their time, never go out together, and one whose caller gave up was never counted.
async fn pace(t: &Target) {
    static MAP: OnceLock<Mutex<HashMap<String, VecDeque<tokio::time::Instant>>>> = OnceLock::new();
    loop {
        let next = {
            let mut map = lock(MAP.get_or_init(Default::default));
            let now = tokio::time::Instant::now();
            // When the last READS_A_SECOND reads were let go, oldest first.
            let sent = map.entry(t.key()).or_default();
            if sent.len() < READS_A_SECOND || sent[0] + READ_WINDOW <= now {
                sent.push_back(now);
                if sent.len() > READS_A_SECOND {
                    sent.pop_front();
                }
                return;
            }
            sent[0] + READ_WINDOW
        };
        crate::ai_bridge::mark_paced(PACED.0, PACED.1);
        tokio::time::sleep_until(next).await;
    }
}

tokio::task_local! {
    /// The clock of a read on the side (`within`): set by the first call inside it that holds its permit.
    static CLOCK: tokio::sync::watch::Sender<Option<tokio::time::Instant>>;
}

/// `work` within `limit`, counted from when its first read holds its permit: time spent waiting for a permit behind the
/// target's other reads is not counted (PLAN D16); the wait for its turn (`pace`) after it is: usually two READ_WINDOWs
/// at most (only the READS_AT_ONCE holding a permit wait for a turn). None: the time ran out (`work` is dropped, its
/// permits with it).
async fn within<F: Future>(limit: Duration, work: F) -> Option<F::Output> {
    let (clock, mut started) = tokio::sync::watch::channel(None);
    let ends = async move {
        match started.wait_for(Option::is_some).await.map(|at| *at) {
            Ok(Some(at)) => tokio::time::sleep_until(at + limit).await,
            // `work` is done: its own branch answers.
            _ => std::future::pending().await,
        }
    };
    tokio::select! {
        out = CLOCK.scope(clock, work) => Some(out),
        () = ends => None,
    }
}

/// Kubernetes object names: lower-case letters, digits, `-` and `.`.
pub fn check_name(what: &str, name: &str) -> Result<String, BridgeError> {
    let name = name.trim();
    let ok = !name.is_empty()
        && name.len() <= 253
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '.')
        && name.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && name.chars().last().is_some_and(|c| c.is_ascii_alphanumeric());
    if ok {
        Ok(name.to_owned())
    } else {
        Err(BridgeError::invalid(format!("{what} must be a Kubernetes name (a-z, 0-9, '-', '.')")))
    }
}

/// A login is one small answer: one not back by then is not coming, and the calls waiting for it (a write too) are
/// told so instead of waiting the client's whole minute.
const LOGIN_LIMIT: Duration = Duration::from_secs(15);

async fn login(t: &Target) -> Result<Zeroizing<String>, BridgeError> {
    let at = http::join(&t.base, &["api", "v1", "session"]);
    let body = json!({ "username": t.username, "password": t.password.as_str() });
    let response = client().post(at.clone()).json(&body).timeout(LOGIN_LIMIT).send().await.map_err(|e| http::send_error(SYSTEM, &at, &e))?;
    let status = response.status().as_u16();
    let text = Zeroizing::new(http::body_text(SYSTEM, response).await?);
    if status == 401 || status == 403 {
        return Err(http::status_error(SYSTEM, 401, ""));
    }
    if !(200..300).contains(&status) {
        return Err(http::status_error(SYSTEM, status, &text));
    }
    let answer: Value = serde_json::from_str(&text).map_err(|_| http::bad_response(SYSTEM, "session"))?;
    let token = answer.get("token").and_then(Value::as_str).filter(|t| !t.is_empty()).ok_or_else(|| http::bad_response(SYSTEM, "session"))?;
    Ok(Zeroizing::new(token.to_owned()))
}

/// A login's entry in `logins()`, held by the login's own task: taken out however the login ends (an answer, an error, a
/// panic, a runtime that stops), and its session is kept only while the entry is still there (not after
/// `forget_sessions`).
struct Running {
    key: String,
    number: u64,
}

impl Running {
    fn keep(&self, token: &Zeroizing<String>) {
        let mut logins = lock(logins());
        if logins.get(&self.key).is_some_and(|(n, _)| *n == self.number) {
            lock(sessions()).insert(self.key.clone(), token.clone());
            logins.remove(&self.key);
        }
    }
}

impl Drop for Running {
    fn drop(&mut self) {
        let mut logins = lock(logins());
        if logins.get(&self.key).is_some_and(|(n, _)| *n == self.number) {
            logins.remove(&self.key);
        }
    }
}

/// The cached session, else the login on its way, else a new login that later callers share. The login runs on its
/// own task, so it ends (within LOGIN_LIMIT) even when every caller waiting for it gave up: a caller never joins a
/// login nobody drove on. A failure goes to the callers that waited for it, and the next call tries anew.
async fn session(t: &Target) -> Result<Zeroizing<String>, BridgeError> {
    static NUMBER: AtomicU64 = AtomicU64::new(0);
    let login = {
        let mut logins = lock(logins());
        // Looked at under the logins lock: a login that just ended has kept its session already.
        if let Some(token) = lock(sessions()).get(&t.key()).cloned() {
            return Ok(token);
        }
        match logins.get(&t.key()) {
            Some((_, running)) => running.clone(),
            None => {
                let (owned, running) = (t.clone(), Running { key: t.key(), number: NUMBER.fetch_add(1, Ordering::Relaxed) });
                let number = running.number;
                let task = tokio::spawn(async move {
                    let token = login(&owned).await?;
                    running.keep(&token);
                    Ok(token)
                });
                let next = async move { task.await.unwrap_or_else(|e| Err(BridgeError::internal(format!("the Argo CD login stopped: {e}")))) }.boxed().shared();
                logins.insert(t.key(), (number, next.clone()));
                next
            }
        }
    };
    login.await
}

/// One API call with the session token, its status and its whole body; a 401 (expired session) logs in again once. A
/// read first waits for one of the target's permits, then for its turn (`pace`) before each send, and holds the permit
/// until its whole answer is in (a log streams after its headers); a write never waits for either.
async fn call(t: &Target, method: reqwest::Method, at: Url, body: Option<&Value>) -> Result<(u16, String), BridgeError> {
    let read = method == reqwest::Method::GET;
    // Dropped with this future: an answer, an error, a time limit or a caller that gave up all free the permit.
    let _permit = if read { read_permits(t).acquire_owned().await.ok() } else { None };
    // A read on the side (`within`) is timed from here, not from when it began to wait.
    let _ = CLOCK.try_with(|clock| {
        clock.send_if_modified(|started| {
            let first = started.is_none();
            started.get_or_insert_with(tokio::time::Instant::now);
            first
        })
    });
    let mut retried = false;
    loop {
        let token = session(t).await?;
        if read {
            pace(t).await;
        }
        let mut builder = client().request(method.clone(), at.clone()).bearer_auth(token.as_str());
        if let Some(body) = body {
            builder = builder.json(body);
        }
        // The one retry of a read whose connection broke is a send too: it takes a turn of its own.
        let again = async {
            if read {
                pace(t).await;
            }
        };
        let response = http::send_paced(builder, again).await.map_err(|e| http::send_error(SYSTEM, &at, &e))?;
        let status = response.status().as_u16();
        if status == 401 && !retried {
            retried = true;
            // Only the session this call used: another call may already have logged in again.
            let mut cached = lock(sessions());
            if cached.get(&t.key()).is_some_and(|c| c.as_str() == token.as_str()) {
                cached.remove(&t.key());
            }
            continue;
        }
        return Ok((status, http::body_text(SYSTEM, response).await?));
    }
}

async fn call_json(t: &Target, method: reqwest::Method, at: Url, body: Option<&Value>) -> Result<Value, BridgeError> {
    let (status, text) = call(t, method, at, body).await?;
    http::json_of(SYSTEM, status, &text)
}

fn app_url(t: &Target, name: &str, rest: &[&str]) -> Url {
    let mut segments = vec!["api", "v1", "applications", name];
    segments.extend_from_slice(rest);
    http::join(&t.base, &segments)
}

/// A credential check for Settings: a fresh login, whose session is kept. It is the shared login (`session`, C7): one
/// already on its way is joined, never a second beside it, and its session is kept only if the credentials did not
/// change meanwhile (`Running::keep`; `forget_sessions` drops a login on its way).
pub async fn check(t: &Target) -> Result<(), BridgeError> {
    {
        // Under the logins lock, as `session` looks: the cached session goes, a login on its way stays to be joined.
        let _logins = lock(logins());
        lock(sessions()).remove(&t.key());
    }
    session(t).await.map(drop)
}

// --- reading -----------------------------------------------------------------------------------

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Verdict {
    /// `problem`, `busy` or `ok`.
    pub level: &'static str,
    pub zh: String,
    pub en: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppRow {
    pub name: String,
    pub project: String,
    pub namespace: String,
    pub health: String,
    pub sync: String,
    pub operation: Option<String>,
    pub revision: Option<String>,
    /// The last sync operation's message (a list reads it only for a failed sync: see `list_apps`).
    pub operation_message: Option<String>,
    pub auto_sync: bool,
    pub verdict: Verdict,
}

fn text(v: &Value, pointer: &str) -> String {
    v.pointer(pointer).and_then(Value::as_str).unwrap_or("").to_owned()
}

fn short_rev(rev: &str) -> String {
    rev.chars().take(7).collect()
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Resource {
    pub group: String,
    pub kind: String,
    pub namespace: String,
    pub name: String,
    pub health: String,
    pub message: String,
    pub sync: String,
    /// A sync hook (Argo CD shows no sync STATUS for one).
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub hook: bool,
}

fn resources_of(app: &Value) -> Vec<Resource> {
    let mut out: Vec<Resource> = app
        .pointer("/status/resources")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|r| Resource {
            group: text(r, "/group"),
            kind: text(r, "/kind"),
            namespace: text(r, "/namespace"),
            name: text(r, "/name"),
            health: text(r, "/health/status"),
            message: text(r, "/health/message"),
            sync: text(r, "/status"),
            hook: r.get("hook").and_then(Value::as_bool).unwrap_or(false),
        })
        .collect();
    out.sort_by_key(resource_rank);
    out
}

fn resource_rank(r: &Resource) -> u8 {
    match r.health.as_str() {
        "Degraded" | "Missing" => 0,
        "Progressing" | "Unknown" => 1,
        _ if r.sync == "OutOfSync" => 2,
        _ => 3,
    }
}

const WORKLOADS: &[&str] = &["Deployment", "Rollout", "StatefulSet", "DaemonSet", "ReplicaSet", "Job", "CronJob", "Pod"];

/// A Degraded app's verdict: how many resources are unhealthy and how many out of sync first, then every one by name
/// (CP UAT 2026-11-29: naming only the first hid two of three broken Deployments). `whole` false: the counts are said
/// to be of the resources listed, and the fine ones are not counted (the rest are not listed).
fn problem_counts(resources: &[Resource], fine: usize, whole: bool) -> Verdict {
    let bad: Vec<&Resource> = resources.iter().filter(|r| matches!(r.health.as_str(), "Degraded" | "Missing")).collect();
    let drift: Vec<&Resource> = resources.iter().filter(|r| r.sync == "OutOfSync").collect();
    let (zh_word, en_word) = if bad.iter().all(|r| WORKLOADS.contains(&r.kind.as_str())) { ("部署", "deployment") } else { ("资源", "resource") };
    let plural = |n: usize, word: &str| if n == 1 { format!("{n} {word}") } else { format!("{n} {word}s") };
    let why = |r: &Resource| if r.message.is_empty() { r.health.clone() } else { r.message.chars().take(120).collect::<String>().trim_end_matches(['.', '。']).to_owned() };
    let (mut zh, mut en) = (format!("{} 个{zh_word}异常", bad.len()), format!("{} unhealthy", plural(bad.len(), en_word)));
    if !drift.is_empty() {
        zh += &format!("，{} 个资源未同步", drift.len());
        en += &format!(", {} out of sync", plural(drift.len(), "resource"));
    }
    zh += &format!("。异常：{}", bad.iter().map(|r| format!("{} {}（{}）", r.kind, r.name, why(r))).collect::<Vec<_>>().join("、"));
    en += &format!(". Unhealthy: {}", bad.iter().map(|r| format!("{} {} ({})", r.kind, r.name, why(r))).collect::<Vec<_>>().join(", "));
    if !drift.is_empty() {
        zh += &format!("。未同步：{}", drift.iter().map(|r| format!("{} {}", r.kind, r.name)).collect::<Vec<_>>().join("、"));
        en += &format!(". Out of sync: {}", drift.iter().map(|r| format!("{} {}", r.kind, r.name)).collect::<Vec<_>>().join(", "));
    }
    // Neither broken nor fine: named too, so the count of fine ones never hides one (CP UAT 2026-11-29).
    let moving: Vec<&Resource> = resources.iter().filter(|r| matches!(r.health.as_str(), "Progressing" | "Unknown")).collect();
    if !moving.is_empty() {
        zh += &format!("。{} 个资源发布中或状态未知：{}", moving.len(), moving.iter().map(|r| format!("{} {}（{}）", r.kind, r.name, r.health)).collect::<Vec<_>>().join("、"));
        en += &format!(". {} progressing or unknown: {}", plural(moving.len(), "resource"), moving.iter().map(|r| format!("{} {} ({})", r.kind, r.name, r.health)).collect::<Vec<_>>().join(", "));
    }
    if !whole {
        return Verdict { level: "problem", zh: format!("{PART_ZH}{zh}。"), en: format!("{PART_EN}{en}.") };
    }
    Verdict { level: "problem", zh: format!("{zh}。{fine} 个资源正常。"), en: format!("{en}. {} fine.", plural(fine, "resource")) }
}

/// What the counts of a Degraded app's resources are of, when they are only part of them.
const PART_ZH: &str = "平台列出的资源中：";
const PART_EN: &str = "Of the resources the platform lists: ";

/// One sentence for what is wrong (or that nothing is), from the app and its resources. `whole` false: `resources`
/// may be only part of the app's (the platform lists the kinds it shows, and none in its app list), so a count is
/// said to be of what is listed, and one they cannot give is left out, never guessed.
pub fn verdict(app: &Value, resources: &[Resource], whole: bool) -> Verdict {
    let health = text(app, "/status/health/status");
    let sync = text(app, "/status/sync/status");
    let phase = text(app, "/status/operationState/phase");
    let op_message = text(app, "/status/operationState/message");
    let fine = resources.iter().filter(|r| resource_rank(r) == 3).count();
    let problem = |zh: String, en: String| Verdict { level: "problem", zh, en };
    let busy = |zh: String, en: String| Verdict { level: "busy", zh, en };
    if phase == "Failed" || phase == "Error" {
        let m: String = op_message.chars().take(200).collect();
        if m.is_empty() {
            return problem("上次同步失败".into(), "The last sync failed".into());
        }
        return problem(format!("上次同步失败：{m}"), format!("The last sync failed: {m}"));
    }
    if resources.iter().any(|r| r.health == "Degraded") {
        return problem_counts(resources, fine, whole);
    }
    if health == "Degraded" {
        return problem("应用状态异常（Degraded）".into(), "The app is unhealthy (Degraded)".into());
    }
    if health == "Missing" || resources.iter().any(|r| r.health == "Missing") {
        let missing = resources.iter().filter(|r| r.health == "Missing").count();
        if missing == 0 && !whole {
            return problem("有资源还没创建（Missing）".into(), "Some resources do not exist yet (Missing)".into());
        }
        if !whole {
            return problem(format!("平台列出的资源中有 {missing} 个还没创建（Missing）"), format!("{missing} of the resources the platform lists do not exist yet (Missing)"));
        }
        let missing = missing.max(1);
        return problem(format!("有 {missing} 个资源还没创建（Missing）"), format!("{missing} resources do not exist yet (Missing)"));
    }
    if phase == "Running" {
        return busy("正在同步".into(), "Syncing".into());
    }
    if health == "Progressing" {
        return busy("正在发布，等资源就绪".into(), "Rolling out; waiting for resources to be ready".into());
    }
    if sync == "OutOfSync" {
        let n = resources.iter().filter(|r| r.sync == "OutOfSync").count();
        if n == 0 && !whole {
            return busy("和 Git 不一致：有资源待同步".into(), "Out of sync with Git: some resources differ".into());
        }
        if !whole {
            return busy(format!("和 Git 不一致：平台列出的资源中有 {n} 个待同步"), format!("Out of sync with Git: {n} of the resources the platform lists differ"));
        }
        let n = n.max(1);
        return busy(format!("和 Git 不一致：{n} 个资源待同步"), format!("Out of sync with Git: {n} resources differ"));
    }
    if health == "Suspended" {
        return busy("已暂停".into(), "Suspended".into());
    }
    if health == "Healthy" && sync == "Synced" {
        return Verdict { level: "ok", zh: "正常：已同步，健康".into(), en: "Fine: synced and healthy".into() };
    }
    // Health and sync each as Argo CD gave them: only an explicit Synced is 已同步 (CP UAT 2026-11-29: a list without
    // sync status showed 138 apps as 已同步).
    let (hz, he) = match health.as_str() {
        "Healthy" => ("健康".to_owned(), "Healthy".to_owned()),
        "" => ("未取得健康状态".to_owned(), "Health status not fetched".to_owned()),
        "Unknown" => ("健康状态未知".to_owned(), "Health unknown".to_owned()),
        other => (format!("健康状态 {other}"), format!("Health {other}")),
    };
    let (sz, se) = match sync.as_str() {
        "Synced" => ("已同步".to_owned(), "synced".to_owned()),
        "" => ("未取得同步状态".to_owned(), "sync status not fetched".to_owned()),
        "Unknown" => ("同步状态未知".to_owned(), "sync status unknown".to_owned()),
        other => (format!("同步状态 {other}"), format!("sync {other}")),
    };
    busy(format!("{hz}；{sz}"), format!("{he}; {se}"))
}

fn row_of(app: &Value) -> AppRow {
    row_with(app, true)
}

/// An app's row from Argo CD's own app shape. `whole`: see `verdict`.
pub(crate) fn row_with(app: &Value, whole: bool) -> AppRow {
    let resources = resources_of(app);
    AppRow {
        name: text(app, "/metadata/name"),
        project: text(app, "/spec/project"),
        namespace: text(app, "/spec/destination/namespace"),
        health: text(app, "/status/health/status"),
        sync: text(app, "/status/sync/status"),
        operation: app.pointer("/status/operationState/phase").and_then(Value::as_str).map(str::to_owned),
        revision: app.pointer("/status/sync/revision").and_then(Value::as_str).map(short_rev),
        operation_message: opt(app, "/status/operationState/message"),
        auto_sync: app.pointer("/spec/syncPolicy/automated").is_some_and(|v| !v.is_null()),
        verdict: verdict(app, &resources, whole),
    }
}

pub(crate) fn level_rank(level: &str) -> u8 {
    match level {
        "problem" => 0,
        "busy" => 1,
        _ => 2,
    }
}

/// The fields of each app the list reads (`row_of`, `verdict`, `resources_of`). Argo CD keeps only names on its own
/// fixed list and drops any other silently (a parent such as `status.sync`, or `spec.project` on v2.13), so every
/// name here is one it knows: `spec` whole works on every version; `status.sync.revision` only on a newer one (an older
/// list has no revision, the detail does). No version returns the last sync's message, so a list verdict goes without it.
pub(crate) const LIST_FIELDS: &str = "items.metadata.name,items.spec,items.status.sync.status,items.status.sync.revision,\
items.status.health,items.status.operationState.phase,items.status.resources";

/// Failed apps the list reads in full for their reason, at most.
const MAX_FAILED_READS: usize = 30;

/// Every app this login may see, problems first (then busy, then fine), each group by name.
pub async fn list_apps(t: &Target) -> Result<Vec<AppRow>, BridgeError> {
    let mut at = http::join(&t.base, &["api", "v1", "applications"]);
    // Only what a row and its verdict read: the whole of every app (history, manifests, the last sync's result) is
    // many times larger and made the list wait seconds. Names Argo CD does not know come back empty, without an error
    // (see LIST_FIELDS). An Argo CD that ignores `fields` answers in full, as before.
    at.query_pairs_mut().append_pair("fields", LIST_FIELDS);
    let answer = call_json(t, reqwest::Method::GET, at, None).await?;
    let mut rows: Vec<AppRow> = answer.get("items").and_then(Value::as_array).into_iter().flatten().map(row_of).collect();
    // No list carries the last sync's message: a failed app is read in full so its verdict says why (CP UAT
    // 2026-11-29: highfive's was cut to 「上次同步失败：」). A read that fails, or is not back within the one SIDE_READ
    // all of them share (PLAN D16b), keeps the list's row; the ones back by then are kept.
    {
        use futures::StreamExt;
        let failed: Vec<(usize, String)> = rows.iter().enumerate().filter(|(_, r)| matches!(r.operation.as_deref(), Some("Failed" | "Error"))).map(|(i, r)| (i, r.name.clone())).take(MAX_FAILED_READS).collect();
        let mut reads: futures::stream::FuturesUnordered<_> = failed.into_iter().map(|(i, name)| async move { (i, call_json(t, reqwest::Method::GET, app_url(t, &name, &[]), None).await) }).collect();
        within(SIDE_READ, async {
            while let Some((i, read)) = reads.next().await {
                if let Ok(app) = read {
                    rows[i] = row_of(&app);
                }
            }
        })
        .await;
    }
    fill_revisions(t, &mut rows).await;
    rows.sort_by(|a, b| (level_rank(a.verdict.level), &a.name).cmp(&(level_rank(b.verdict.level), &b.name)));
    Ok(rows)
}

/// Detail reads at once, when a list has no revisions (an older Argo CD: see LIST_FIELDS).
const REV_READS_AT_ONCE: usize = 8;
/// All of a list's revision reads together, from when the first holds its permit: the ones not back by then come on a
/// later refresh (the cache keeps the rest).
const REV_READ_BUDGET: std::time::Duration = std::time::Duration::from_secs(6);
/// How long a read revision is reused. shortcut: a deploy within this time shows the old sha until it passes.
const REV_TTL: std::time::Duration = std::time::Duration::from_secs(120);

fn revisions() -> &'static Mutex<HashMap<String, (std::time::Instant, String)>> {
    static MAP: OnceLock<Mutex<HashMap<String, (std::time::Instant, String)>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Rows the list gave no revision: from the cache, else each app's detail (a few at once, within REV_READ_BUDGET).
async fn fill_revisions(t: &Target, rows: &mut [AppRow]) {
    use futures::StreamExt;
    let key = |name: &str| format!("{}\u{0}{name}", t.key());
    let mut missing = Vec::new();
    {
        let mut cache = revisions().lock().unwrap_or_else(|e| e.into_inner());
        cache.retain(|_, (at, _)| at.elapsed() < REV_TTL);
        for (i, row) in rows.iter_mut().enumerate().filter(|(_, r)| r.revision.is_none()) {
            match cache.get(&key(&row.name)) {
                // An app whose detail has no revision either (never synced) is kept as "" and not read again.
                Some((_, rev)) => row.revision = Some(rev.clone()).filter(|r| !r.is_empty()),
                None => missing.push(i),
            }
        }
    }
    if missing.is_empty() {
        return;
    }
    let names: Vec<(usize, String)> = missing.into_iter().map(|i| (i, rows[i].name.clone())).collect();
    let mut reads = futures::stream::iter(names).map(|(i, name)| async move { (i, call_json(t, reqwest::Method::GET, app_url(t, &name, &[]), None).await) }).buffer_unordered(REV_READS_AT_ONCE);
    within(REV_READ_BUDGET, async {
        while let Some((i, read)) = reads.next().await {
            // A read that failed is tried again next time; one that answered is kept, with or without a revision.
            let Ok(app) = read else { continue };
            // A multi-source app keeps its revisions in `revisions` (the first source's first).
            let rev = ["/status/sync/revision", "/status/sync/revisions/0"].iter().find_map(|p| app.pointer(p).and_then(Value::as_str).filter(|r| !r.is_empty())).map(short_rev).unwrap_or_default();
            revisions().lock().unwrap_or_else(|e| e.into_inner()).insert(key(&rows[i].name), (std::time::Instant::now(), rev.clone()));
            rows[i].revision = Some(rev).filter(|r| !r.is_empty());
        }
    })
    .await;
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    pub revision: String,
    pub deployed_at: String,
    pub repo: String,
    pub path: String,
}

/// One deployment of Argo CD's `status.history`.
pub(crate) fn history_entry(h: &Value) -> HistoryEntry {
    HistoryEntry {
        id: h.get("id").and_then(Value::as_i64).unwrap_or(0),
        revision: text(h, "/revision"),
        deployed_at: text(h, "/deployedAt"),
        repo: text(h, "/source/repoURL"),
        path: text(h, "/source/path"),
    }
}

fn history_of(app: &Value) -> Vec<HistoryEntry> {
    let mut out: Vec<HistoryEntry> = app.pointer("/status/history").and_then(Value::as_array).into_iter().flatten().map(history_entry).collect();
    out.reverse();
    out
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Pod {
    pub name: String,
    pub namespace: String,
    pub health: String,
    /// The pod's Kubernetes uid (from the resource tree): Argo CD wants it to read the pod's events.
    pub uid: String,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AppDetail {
    #[serde(flatten)]
    pub row: AppRow,
    pub repo: String,
    pub path: String,
    pub target_revision: String,
    pub operation_finished_at: Option<String>,
    pub conditions: Vec<String>,
    /// Problem resources first.
    pub resources: Vec<Resource>,
    pub pods: Vec<Pod>,
    /// Every node of Argo CD's resource tree, for the relationship view. Names and states only, never contents.
    pub tree: Vec<TreeNode>,
    pub history: Vec<HistoryEntry>,
    /// What to look at first, for the AI (the page has no button for it: the Diff tab counts missing resources, 概览 and 资源 list them), or none.
    pub next_step: Option<NextStep>,
    /// While a rollout is in progress: each progressing workload's newest warning event (what blocks it).
    pub blocking: Vec<Blocker>,
    /// Each workload's revisions that have pods: pods and ready pods per revision (`by_revision`).
    pub revisions: Vec<RevisionPods>,
    /// Resources other apps claim too (`shared_of`).
    pub shared: Vec<Shared>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Blocker {
    pub kind: String,
    pub name: String,
    pub namespace: String,
    pub reason: String,
    pub message: String,
    pub count: u64,
    /// When it last happened (RFC 3339).
    pub last: Option<String>,
}

/// One revision of a workload (its ReplicaSet's `Rev:N`): how many pods run it and how many are ready.
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RevisionPods {
    pub workload: String,
    pub kind: String,
    pub revision: String,
    pub pods: usize,
    /// None when a pod's ready containers are not known.
    pub ready: Option<usize>,
    pub zh: String,
    pub en: String,
}

/// Per workload, newest revision first: its pods and how many are ready, from the tree alone (CP UAT 2026-11-29:
/// config-public was at revision 2 while its only ready pod ran revision 1). Which share of traffic each gets is not
/// in the tree: that needs traffic metrics.
pub fn by_revision(tree: &[TreeNode]) -> Vec<RevisionPods> {
    let node = |uid: &str| tree.iter().find(|n| n.uid == uid);
    let mut out = Vec::new();
    for rs in tree.iter().filter(|n| n.kind == "ReplicaSet") {
        let (Some(revision), Some(owner)) = (&rs.revision, rs.parents.iter().find_map(|p| node(p))) else { continue };
        let pods: Vec<&TreeNode> = tree.iter().filter(|n| n.kind == "Pod" && n.parents.contains(&rs.uid)).collect();
        if pods.is_empty() {
            continue;
        }
        let ready_of = |p: &TreeNode| p.containers.as_deref().and_then(|c| c.split_once('/')).and_then(|(a, b)| Some((a.trim().parse::<u32>().ok()?, b.trim().parse::<u32>().ok()?))).map(|(a, b)| b > 0 && a == b);
        let ready = pods.iter().map(|p| ready_of(p)).collect::<Option<Vec<bool>>>().map(|r| r.into_iter().filter(|x| *x).count());
        let (zh_ready, en_ready) = match ready { Some(n) => (format!("就绪 {n} 个"), format!("{n} ready")), None => ("就绪数未知".to_owned(), "ready count unknown".to_owned()) };
        out.push(RevisionPods {
            workload: owner.name.clone(),
            kind: owner.kind.clone(),
            revision: revision.clone(),
            pods: pods.len(),
            ready,
            zh: format!("{} 第 {revision} 版：{} 个 Pod，{zh_ready}", owner.name, pods.len()),
            en: format!("{} revision {revision}: {} pods, {en_ready}", owner.name, pods.len()),
        });
    }
    let order = |r: &RevisionPods| std::cmp::Reverse(r.revision.parse::<u64>().unwrap_or(0));
    out.sort_by(|a, b| a.workload.cmp(&b.workload).then_with(|| order(a).cmp(&order(b))));
    out
}

/// A resource more than one app claims (Argo CD's SharedResourceWarning).
#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Shared {
    pub kind: String,
    pub name: String,
    /// Every app that claims it, this one included.
    pub apps: Vec<String>,
    pub zh: String,
    pub en: String,
}

/// The resources Argo CD says other apps claim too (`<Kind>/<name> is part of applications <a> and <b>`; an app name
/// may come as `<namespace>/<app>`). CP UAT 2026-11-29: one ApisixRoute was counted in two apps' totals.
pub fn shared_of(app: &Value, name: &str) -> Vec<Shared> {
    static SAID: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"^([^/\s]+)/(\S+) is part of applications? (\S+) and (\S+?)\.?$").expect("regex"));
    // `<ns>/<app>` or `<ns>_<app>` (an app outside Argo CD's namespace); a Kubernetes name has neither.
    let bare = |a: &str| a.rsplit(['/', '_']).next().unwrap_or(a).to_owned();
    list(app.get("status").unwrap_or(&Value::Null), "conditions")
        .iter()
        .filter(|c| text(c, "/type") == "SharedResourceWarning")
        .filter_map(|c| {
            let said = text(c, "/message");
            let m = SAID.captures(said.trim())?;
            let mut apps = vec![bare(&m[3]), bare(&m[4])];
            if !apps.iter().any(|a| a == name) {
                apps.push(name.to_owned());
            }
            let (kind, rname) = (m[1].to_owned(), m[2].to_owned());
            let n = if apps.len() == 2 { "两个".to_owned() } else { format!("{} 个", apps.len()) };
            Some(Shared {
                zh: format!("{kind} {rname} 同时属于 {} {n}应用；各应用的同步状态各自独立，合计资源时按 uid 去重", apps.join("、")),
                en: format!("{kind} {rname} belongs to {} apps: {}; each app has its own sync status of it; count it once (by uid) across apps", apps.len(), apps.join(", ")),
                kind,
                name: rname,
                apps,
            })
        })
        .collect()
}

/// Progressing workloads whose events are read, at most.
const MAX_BLOCKER_READS: usize = 4;
/// A warning older than this does not block a rollout now.
const BLOCKER_AGE: i64 = 30 * 60;
/// How long a read on the side of a list or detail may take before it is left out (on the direct path, from when it
/// holds its permit; a list's failed-app reads share one).
pub(crate) const SIDE_READ: std::time::Duration = std::time::Duration::from_secs(8);

/// An RFC 3339 time as `YYYY-MM-DD HH:MM MYT`.
fn myt_minute(at: &str) -> Option<String> {
    let t = chrono::DateTime::parse_from_rfc3339(at).ok()?;
    Some(t.with_timezone(&chrono::FixedOffset::east_opt(8 * 3600)?).format("%Y-%m-%d %H:%M MYT").to_string())
}

/// The progressing workloads whose events are read for what blocks a rollout, only when the verdict is the plain
/// "rolling out": a failed sync or a broken resource says more already.
pub(crate) fn moving(detail: &AppDetail) -> Vec<Resource> {
    if detail.row.health != "Progressing" || detail.row.verdict.level != "busy" {
        return Vec::new();
    }
    detail.resources.iter().filter(|r| r.health == "Progressing" && workload::KINDS.contains(&r.kind.as_str())).take(MAX_BLOCKER_READS).cloned().collect()
}

/// A rollout in progress: each moving workload's newest warning, from its own events (`read`, in `moving`'s order).
/// CP UAT 2026-11-29: 「等资源就绪」 hid two Rollouts failing with ApisixRouteCreateError for hours.
pub(crate) fn block(detail: &mut AppDetail, moving: &[Resource], read: Vec<Result<Vec<Event>, BridgeError>>) {
    let recent = chrono::Utc::now().timestamp() - BLOCKER_AGE;
    detail.blocking = moving
        .iter()
        .zip(read)
        .filter_map(|(r, e)| {
            // Only a recent warning blocks (an old one may have cleared since).
            let e = e.ok()?.into_iter().find(|e| e.kind == "Warning" && e.last.as_deref().and_then(|l| chrono::DateTime::parse_from_rfc3339(l).ok()).is_some_and(|l| l.timestamp() >= recent))?;
            Some(Blocker { kind: r.kind.clone(), name: r.name.clone(), namespace: r.namespace.clone(), reason: e.reason, message: e.message, count: e.count, last: e.last })
        })
        .collect();
    if !detail.blocking.is_empty() {
        detail.row.verdict = blocked_verdict(&detail.blocking);
    }
}

/// The verdict of a rollout that is blocked: every blocker, its reason, when it last happened and how often.
fn blocked_verdict(blocking: &[Blocker]) -> Verdict {
    let when = |b: &Blocker| b.last.as_deref().and_then(myt_minute).unwrap_or_else(|| "时间未知".into());
    let short = |m: &str| m.chars().take(200).collect::<String>();
    let zh = blocking.iter().map(|b| format!("{} {}：{}（最近一次 {}，共 {} 次）：{}", b.kind, b.name, b.reason, when(b), b.count, short(&b.message))).collect::<Vec<_>>().join("；");
    let en = blocking
        .iter()
        .map(|b| format!("{} {}: {} (last {}, {} times): {}", b.kind, b.name, b.reason, b.last.as_deref().and_then(myt_minute).unwrap_or_else(|| "time unknown".into()), b.count, short(&b.message)))
        .collect::<Vec<_>>()
        .join("; ");
    Verdict { level: "busy", zh: format!("正在发布，被卡住：{zh}"), en: format!("Rolling out, blocked: {en}") }
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct NextStep {
    /// `missing_resources` (the diff lists them) or `logs`.
    pub kind: &'static str,
    pub count: usize,
    pub zh: String,
    pub en: String,
}

/// Missing resources first: with none created there are no pods and no logs to read (CP UAT 2026-11-29: 69 missing,
/// 0 pods, and the logs were offered first). Else the logs, when something is wrong and a pod exists.
pub fn next_step(resources: &[Resource], pods: usize, level: &str) -> Option<NextStep> {
    let missing = resources.iter().filter(|r| r.health == "Missing").count();
    if missing > 0 {
        return Some(NextStep { kind: "missing_resources", count: missing, zh: format!("查看 {missing} 个缺失资源"), en: format!("See the {missing} missing resources") });
    }
    (level != "ok" && pods > 0).then(|| NextStep { kind: "logs", count: pods, zh: "查看日志".into(), en: "See the logs".into() })
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TreeNode {
    pub uid: String,
    pub group: String,
    pub kind: String,
    pub namespace: String,
    pub name: String,
    pub health: String,
    pub message: String,
    /// Kubernetes' short reason for a pod's state, e.g. `ImagePullBackOff`.
    pub reason: Option<String>,
    /// uids of the owners; empty for what the app manages itself.
    pub parents: Vec<String>,
    pub created_at: Option<String>,
    /// The ReplicaSet's rollout number (`Rev:12` → `12`).
    pub revision: Option<String>,
    /// The API version, as Argo CD's resource and event calls want it.
    pub version: String,
    pub images: Vec<String>,
    /// For a pod: the node it runs on, and ready containers of all (`1/1`).
    pub node_name: Option<String>,
    pub containers: Option<String>,
    /// For a Rollout / Deployment / StatefulSet: `paused` or `zero`, the graph card's tag (`workload::tag_workloads`).
    pub workload_state: Option<String>,
}

fn info(n: &Value, key: &str) -> Option<String> {
    n.get("info")?.as_array()?.iter().find(|i| i.get("name").and_then(Value::as_str) == Some(key))?.get("value")?.as_str().map(str::to_owned)
}

fn tree_of(tree: &Value) -> Vec<TreeNode> {
    let mut nodes = plain_tree(tree);
    workload::tag_workloads(&mut nodes);
    nodes
}

fn plain_tree(tree: &Value) -> Vec<TreeNode> {
    tree.get("nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|n| TreeNode {
            uid: text(n, "/uid"),
            group: text(n, "/group"),
            kind: text(n, "/kind"),
            namespace: text(n, "/namespace"),
            name: text(n, "/name"),
            health: text(n, "/health/status"),
            message: text(n, "/health/message"),
            reason: info(n, "Status Reason"),
            parents: n
                .get("parentRefs")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .map(|p| text(p, "/uid"))
                .filter(|u| !u.is_empty())
                .collect(),
            created_at: n.get("createdAt").and_then(Value::as_str).map(str::to_owned),
            revision: info(n, "Revision").map(|r| r.trim_start_matches("Rev:").to_owned()),
            version: text(n, "/version"),
            images: n.get("images").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect(),
            node_name: info(n, "Node"),
            containers: info(n, "Containers"),
            workload_state: None,
        })
        .collect()
}

pub async fn app(t: &Target, name: &str) -> Result<AppDetail, BridgeError> {
    let name = check_name("app", name)?;
    let (app, tree) = tokio::join!(
        call_json(t, reqwest::Method::GET, app_url(t, &name, &[]), None),
        call_json(t, reqwest::Method::GET, app_url(t, &name, &["resource-tree"]), None),
    );
    let app = app?;
    // The tree adds the pods (for logs) and the relationship view; an app without one still shows.
    let mut detail = detail_of(&app, &tree.unwrap_or(Value::Null), &name, history_of(&app), true);
    let moving = moving(&detail);
    let read = futures::future::join_all(moving.iter().map(|r| {
        // Asked by its uid in the tree.
        let uid = pick_uid(&detail.tree, Some(&r.kind), &r.name, &r.namespace).ok().flatten();
        let name = &name;
        // Its own short limit: a slow cluster leaves the plain verdict, never the whole app unread.
        async move { within(SIDE_READ, events(t, name, &r.name, &r.namespace, Some(&r.kind), uid.as_deref())).await.unwrap_or_else(|| Ok(Vec::new())) }
    }))
    .await;
    block(&mut detail, &moving, read);
    Ok(detail)
}

/// An app's detail from Argo CD's own app and resource-tree shapes and its history (newest first), before what blocks
/// a rollout is read (`moving`, `block`). `whole`: see `verdict`.
pub(crate) fn detail_of(app: &Value, tree: &Value, name: &str, history: Vec<HistoryEntry>, whole: bool) -> AppDetail {
    let mut pods: Vec<Pod> = tree
        .get("nodes")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter(|n| n.get("kind").and_then(Value::as_str) == Some("Pod"))
        .map(|n| Pod {
            name: text(n, "/name"),
            namespace: text(n, "/namespace"),
            health: text(n, "/health/status"),
            uid: text(n, "/uid"),
        })
        .collect();
    pods.sort_by(|a, b| (a.health == "Healthy", &a.name).cmp(&(b.health == "Healthy", &b.name)));
    let row = row_with(app, whole);
    let resources = resources_of(app);
    let tree = tree_of(tree);
    AppDetail {
        next_step: next_step(&resources, pods.len(), row.verdict.level),
        revisions: by_revision(&tree),
        shared: shared_of(app, name),
        blocking: Vec::new(),
        row,
        repo: text(app, "/spec/source/repoURL"),
        path: text(app, "/spec/source/path"),
        target_revision: text(app, "/spec/source/targetRevision"),
        operation_finished_at: app.pointer("/status/operationState/finishedAt").and_then(Value::as_str).map(str::to_owned),
        conditions: app
            .pointer("/status/conditions")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .map(|c| format!("{}: {}", text(c, "/type"), text(c, "/message")))
            .collect(),
        resources,
        pods,
        tree,
        history,
    }
}

pub async fn history(t: &Target, name: &str) -> Result<Vec<HistoryEntry>, BridgeError> {
    let name = check_name("app", name)?;
    let app = call_json(t, reqwest::Method::GET, app_url(t, &name, &[]), None).await?;
    Ok(history_of(&app))
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ResourceDiff {
    pub group: String,
    pub kind: String,
    pub namespace: String,
    pub name: String,
    /// Pretty JSON: what runs now (only the fields Git manages) and what Git wants.
    pub live: Option<String>,
    pub target: Option<String>,
    /// Set when `live` and `target` are the same, so they cannot explain the OutOfSync; then also what Argo CD compares
    /// by (`compare`) and the whole states (`raw_live`, `raw_target`: managed fields and last-applied left out, a
    /// Secret's values masked).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unexplained: Option<Said>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compare: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_live: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_target: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
pub struct Said {
    pub zh: String,
    pub en: String,
}

/// A state as a person may look at it whole: no managed fields, no last-applied copy (a Secret's values are hidden by
/// the caller, pairwise).
fn raw_state(mut v: Value) -> Value {
    if let Some(meta) = v.get_mut("metadata").and_then(Value::as_object_mut) {
        meta.remove("managedFields");
        if let Some(notes) = meta.get_mut("annotations").and_then(Value::as_object_mut) {
            notes.remove(LAST_APPLIED);
        }
    }
    v
}

const LAST_APPLIED: &str = "kubectl.kubernetes.io/last-applied-configuration";

/// `live`'s and `target`'s values (data, binaryData, stringData and a last-applied copy of them) as whether the other
/// side has the same value, and (`lengths`; never a Secret's) their length: the keys stay, the values never.
fn hide_pair(mut live: Option<&mut Value>, mut target: Option<&mut Value>, lengths: bool) {
    for at in ["/data", "/binaryData", "/stringData", "/metadata/annotations"] {
        let of = |v: &Option<&mut Value>| v.as_deref().and_then(|v| v.pointer(at)).cloned();
        let (l, t) = (of(&live), of(&target));
        for (side, other, name) in [(live.as_deref_mut(), &t, "live"), (target.as_deref_mut(), &l, "target")] {
            let Some(map) = side.and_then(|v| v.pointer_mut(at)).and_then(Value::as_object_mut) else { continue };
            for (key, v) in map.iter_mut().filter(|(k, _)| at != "/metadata/annotations" || *k == LAST_APPLIED) {
                let there = other.as_ref().and_then(|o| o.get(key));
                let chars = v.as_str().map_or_else(|| v.to_string().chars().count(), |s| s.chars().count());
                // A differing value names its side, so two of one length still read as a change.
                let how = match there {
                    Some(o) if o == v => "same (值相同)".to_owned(),
                    Some(_) => format!("differs (值不同), {name}"),
                    None => "only on this side (另一边没有)".to_owned(),
                };
                *v = Value::String(if lengths { format!("‹hidden: {chars} chars, {how}›") } else { format!("‹hidden: {how}›") });
            }
        }
    }
}

/// What an AI gets of `diff`'s ConfigMaps (the owner's page shows them whole): each value hidden by `hide_pair`, in
/// live / target and rawLive / rawTarget alike. A Secret's are hidden for everyone already (`diff_of`).
pub fn hide_values_for_ai(diffs: &mut Value) {
    for d in diffs.as_array_mut().into_iter().flatten() {
        if d.get("kind").and_then(Value::as_str) != Some("ConfigMap") {
            continue;
        }
        for (l, t) in [("live", "target"), ("rawLive", "rawTarget")] {
            let parse = |k: &str| d.get(k).and_then(Value::as_str).and_then(|s| serde_json::from_str::<Value>(s).ok());
            let (mut lv, mut tv) = (parse(l), parse(t));
            hide_pair(lv.as_mut(), tv.as_mut(), true);
            for (k, v) in [(l, lv), (t, tv)] {
                if let Some(v) = v {
                    d[k] = Value::String(serde_json::to_string_pretty(&v).unwrap_or_default());
                }
            }
        }
    }
}

/// One OutOfSync resource of `managed-resources` as live vs target (see `ResourceDiff`).
pub fn diff_of(app: &Value, item: &Value) -> ResourceDiff {
    let (kind, rname, ns, group) = (text(item, "/kind"), text(item, "/name"), text(item, "/namespace"), text(item, "/group"));
    let raw_target = state(item, "predictedLiveState").or_else(|| state(item, "targetState"));
    let raw_live = state(item, "normalizedLiveState").or_else(|| state(item, "liveState"));
    let mut target = raw_target.clone();
    let mut live = raw_live.clone();
    if let (Some(l), Some(tv)) = (&live, &target) {
        live = Some(project(l, tv));
    }
    // A Secret's values never leave Rust (Argo CD masks them too; this does not rely on it).
    if kind == "Secret" {
        hide_pair(live.as_mut(), target.as_mut(), false);
    }
    let pretty = |v: Option<Value>| v.map(|v| serde_json::to_string_pretty(&v).unwrap_or_default());
    let mut out = ResourceDiff { group: group.clone(), kind: kind.clone(), namespace: ns.clone(), name: rname.clone(), live: pretty(live), target: pretty(target), unexplained: None, compare: None, raw_live: None, raw_target: None };
    if out.live != out.target {
        return out;
    }
    let options = text(app, "/metadata/annotations/argocd.argoproj.io~1compare-options");
    let ignore: Vec<Value> = app.pointer("/spec/ignoreDifferences").and_then(Value::as_array).into_iter().flatten()
        .filter(|d| d.get("kind").and_then(Value::as_str) == Some(kind.as_str()) && d.get("group").and_then(Value::as_str).unwrap_or("") == group)
        .filter(|d| d.get("name").and_then(Value::as_str).is_none_or(|n| n == rname))
        .cloned().collect();
    let status = app.pointer("/status/resources").and_then(Value::as_array).into_iter().flatten().find(|r| text(r, "/kind") == kind && text(r, "/name") == rname && text(r, "/namespace") == ns);
    out.unexplained = Some(Said { zh: "当前返回的内容无法解释不同步".into(), en: "What Argo CD returned does not explain why this is out of sync".into() });
    out.compare = Some(json!({
        "ignoreDifferences": ignore,
        "compareOptions": options,
        "serverSideDiff": options.split(',').any(|o| o.trim().eq_ignore_ascii_case("ServerSideDiff=true")),
        "syncOptions": app.pointer("/spec/syncPolicy/syncOptions").cloned().unwrap_or(json!([])),
        "message": status.map(|r| text(r, "/health/message")).filter(|m| !m.is_empty()).or_else(|| status.map(|r| text(r, "/message"))),
        "modified": item.get("modified").cloned().unwrap_or(Value::Null),
    }));
    // The whole live state (not normalized), next to the whole target.
    let whole_live = state(item, "liveState").or(raw_live);
    let (mut whole_live, mut whole_target) = (whole_live.map(raw_state), raw_target.map(raw_state));
    if kind == "Secret" {
        hide_pair(whole_live.as_mut(), whole_target.as_mut(), false);
    }
    out.raw_live = pretty(whole_live);
    out.raw_target = pretty(whole_target);
    out
}

/// `live` cut down to the fields `target` names, so the diff shows only what Git manages.
fn project(live: &Value, target: &Value) -> Value {
    match (live, target) {
        (Value::Object(l), Value::Object(t)) => Value::Object(t.keys().filter_map(|k| l.get(k).map(|lv| (k.clone(), project(lv, &t[k])))).collect()),
        _ => live.clone(),
    }
}

fn state(item: &Value, field: &str) -> Option<Value> {
    item.get(field).and_then(Value::as_str).and_then(|s| serde_json::from_str::<Value>(s).ok()).filter(|v| !v.is_null())
}

/// The resources that differ from Git (OutOfSync), each as live vs target; and every resource of the app (to say
/// why an empty page is empty).
pub async fn diff_with_resources(t: &Target, name: &str) -> Result<(Vec<ResourceDiff>, Vec<Resource>), BridgeError> {
    let name = check_name("app", name)?;
    let (app, managed) = tokio::join!(
        call_json(t, reqwest::Method::GET, app_url(t, &name, &[]), None),
        call_json(t, reqwest::Method::GET, app_url(t, &name, &["managed-resources"]), None),
    );
    let app = app?;
    let resources = resources_of(&app);
    let out_of_sync: Vec<&Resource> = resources.iter().filter(|r| r.sync == "OutOfSync").collect();
    let managed = managed?;
    let mut out = Vec::new();
    for item in managed.get("items").and_then(Value::as_array).into_iter().flatten() {
        let (kind, rname, ns, group) = (text(item, "/kind"), text(item, "/name"), text(item, "/namespace"), text(item, "/group"));
        if out_of_sync.iter().any(|r| r.kind == kind && r.name == rname && r.namespace == ns && r.group == group) {
            out.push(diff_of(&app, item));
        }
    }
    Ok((out, resources))
}

/// Why a `diff` page is empty, for an AI (UAT 1.16.0: items=[] meant three things). `listed`: the out-of-sync
/// resources the request covers (all, or the named one); `offset`: how many it skipped.
pub fn diff_empty(resources: &[Resource], listed: usize, offset: usize, resource: Option<&str>) -> Value {
    let (why, zh, en) = if listed > 0 {
        ("past_end", format!("没有更多了：只有 {listed} 个资源和 Git 不一致，offset {offset} 已经过了最后一个。"), format!("Nothing more: {listed} resources differ from Git and offset {offset} is past the last one."))
    } else if let Some(name) = resource.filter(|r| !resources.iter().any(|x| x.name == *r)) {
        ("not_found", format!("这个应用里没有叫 {name} 的资源（argocd_app 列出它的资源）。"), format!("The app has no resource named {name} (argocd_app lists its resources)."))
    } else if let Some(name) = resource {
        ("in_sync", format!("{name} 和 Git 一致：没有差异。"), format!("{name} matches Git: no difference."))
    } else {
        ("in_sync", "整个应用和 Git 一致：没有差异。".to_owned(), "The whole app matches Git: no difference.".to_owned())
    };
    json!({ "items": [], "why": why, "total": listed, "zh": zh, "en": en })
}

/// One page of `diff`: from the `offset`-th resource on (where a cut answer stopped), or only the one named `resource`.
pub fn diff_page(diffs: Vec<ResourceDiff>, offset: usize, resource: Option<&str>) -> Vec<ResourceDiff> {
    diffs.into_iter().filter(|d| resource.is_none_or(|r| d.name == r)).skip(offset).collect()
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogLine {
    pub content: String,
    pub time: String,
}

/// Most bytes of log lines one answer carries (under the AI's 256 KiB answer cap, with room for the rest).
pub const LOG_BYTES: usize = 200 * 1024;

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LogPage {
    /// Oldest first, ending at the newest line read.
    pub lines: Vec<LogLine>,
    /// Older lines did not fit: pass this back as `before` for them.
    pub older_cursor: Option<String>,
    pub older_omitted: usize,
    /// The times of the oldest and newest line kept.
    pub kept_from: Option<String>,
    pub kept_to: Option<String>,
}

/// The newest lines that fit in `budget` bytes (CP UAT 2026-11-29: the answer cap cut the newest end and kept the
/// oldest). `before` (an `older_cursor`): only the lines older than the ones already given — before its time, and at
/// that same time all but the last `n` (`<time>#<n>`).
pub fn newest_within(mut lines: Vec<LogLine>, before: Option<&str>, budget: usize) -> Result<LogPage, BridgeError> {
    // Lines at the cursor's time given already (counted on, so a second page at the same second skips them too).
    let mut given: Option<(String, usize)> = None;
    if let Some(cursor) = before {
        let bad = || BridgeError::invalid("before is the olderCursor of a previous argocd_logs answer");
        let (time, n) = cursor.rsplit_once('#').ok_or_else(bad)?;
        let n: usize = n.parse().map_err(|_| bad())?;
        if time.len() > 64 || time.chars().any(char::is_control) {
            return Err(bad());
        }
        let same: Vec<usize> = lines.iter().enumerate().filter(|(_, l)| l.time == time).map(|(i, _)| i).collect();
        let dropped: std::collections::HashSet<usize> = same.iter().rev().take(n).copied().collect();
        lines = lines.into_iter().enumerate().filter(|(i, l)| l.time.as_str() < time || (l.time == time && !dropped.contains(i))).map(|(_, l)| l).collect();
        given = Some((time.to_owned(), n));
    }
    let mut used = 0;
    let mut keep = 0;
    for line in lines.iter().rev() {
        let size = line.content.len() + line.time.len() + 32;
        if used + size > budget && keep > 0 {
            break;
        }
        used += size;
        keep += 1;
    }
    let omitted = lines.len() - keep;
    let kept = lines.split_off(omitted);
    let older_cursor = (omitted > 0).then(|| {
        let oldest = &kept[0].time;
        let before = given.as_ref().filter(|(t, _)| t == oldest).map_or(0, |(_, n)| *n);
        format!("{oldest}#{}", before + kept.iter().filter(|l| &l.time == oldest).count())
    });
    let (kept_from, kept_to) = (kept.first().map(|l| l.time.clone()), kept.last().map(|l| l.time.clone()));
    Ok(LogPage { lines: kept, older_cursor, older_omitted: omitted, kept_from, kept_to })
}

/// Terminal colour and cursor codes (`ESC [ … m`).
static ANSI: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"\x1b\[[0-9;?]*[ -/]*[@-~]").expect("regex"));

/// The last `tail` lines of one pod (and container) of the app.
pub async fn logs(t: &Target, name: &str, pod: &str, namespace: Option<&str>, container: Option<&str>, tail: u32) -> Result<Vec<LogLine>, BridgeError> {
    let name = check_name("app", name)?;
    let pod = check_name("pod", pod)?;
    let mut at = app_url(t, &name, &["logs"]);
    {
        let mut q = at.query_pairs_mut();
        q.append_pair("podName", &pod);
        q.append_pair("tailLines", &tail.clamp(1, MAX_LOG_LINES).to_string());
        q.append_pair("follow", "false");
        if let Some(ns) = namespace.filter(|s| !s.is_empty()) {
            q.append_pair("namespace", &check_name("namespace", ns)?);
        }
        if let Some(c) = container.filter(|s| !s.is_empty()) {
            q.append_pair("container", &check_name("container", c)?);
        }
    }
    let (status, body) = call(t, reqwest::Method::GET, at, None).await?;
    if !(200..300).contains(&status) {
        return Err(http::status_error(SYSTEM, status, &body));
    }
    let mut lines = Vec::new();
    for raw in body.lines().filter(|l| !l.trim().is_empty()) {
        let Ok(v) = serde_json::from_str::<Value>(raw) else { continue };
        if let Some(error) = v.get("error") {
            let message = error.get("message").and_then(Value::as_str).unwrap_or("log stream error");
            return Err(http::status_error(SYSTEM, error.get("http_code").and_then(Value::as_u64).unwrap_or(500) as u16, &json!({ "message": message }).to_string()));
        }
        let r = v.get("result").unwrap_or(&v);
        if r.get("last").and_then(Value::as_bool) == Some(true) && text(r, "/content").is_empty() {
            continue;
        }
        // `timeStamp` can be null where `timeStampStr` is set (CP UAT 2026-11-29); colour codes are no text.
        let time = opt(r, "/timeStamp").or_else(|| opt(r, "/timeStampStr")).unwrap_or_default();
        lines.push(LogLine { content: plain_line(&text(r, "/content")), time });
    }
    if let [only] = lines.as_slice() {
        if not_logs(container, &only.content, None).is_some() {
            // The pod's own containers and states, when its namespace is known.
            let detail = match namespace.filter(|n| !n.is_empty()) {
                Some(ns) => self::pod(t, &name, &pod, ns).await.ok(),
                None => None,
            };
            if let Some(e) = not_logs(container, &only.content, detail.as_ref()) {
                return Err(e);
            }
        }
    }
    Ok(lines)
}

/// A log line without its terminal colour and cursor codes.
pub(crate) fn plain_line(content: &str) -> String {
    ANSI.replace_all(content, "").into_owned()
}

/// Kubernetes' answer in place of logs (Argo CD passes it on as one line): a container name the pod does not have, or
/// a container that has not started. Each is its own outcome with no log line (CP UAT 2026-11-29: both were counted as
/// one log line). `detail`: the pod's own containers and states, when it could be read.
pub(crate) fn not_logs(container: Option<&str>, line: &str, detail: Option<&PodDetail>) -> Option<BridgeError> {
    static INVALID: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"^container "?([^" ]+)"? is not valid for pod \S+$|^a container name must be specified for pod \S+, choose one of: \[([^\]]*)\]"#).expect("regex"));
    static WAITING: std::sync::LazyLock<regex::Regex> =
        std::sync::LazyLock::new(|| regex::Regex::new(r#"^container "?([^" ]+)"? in pod "?[^" ]+"? is waiting to start: (.+)$"#).expect("regex"));
    let line = line.trim();
    let invalid = INVALID.captures(line);
    let waiting = WAITING.captures(line);
    if let Some(c) = invalid {
        let asked = c.get(1).map_or_else(|| container.unwrap_or_default().to_owned(), |m| m.as_str().to_owned());
        let names: Vec<String> = match (detail, c.get(2)) {
            (Some(d), _) => d.containers.iter().map(|c| c.name.clone()).collect(),
            (None, Some(listed)) => listed.as_str().split_whitespace().map(str::to_owned).collect(),
            (None, None) => Vec::new(),
        };
        return Some(BridgeError::new(
            "CONTAINER_INVALID",
            format!("容器名无效：{asked}。这个 Pod 的容器：{}。没有读到业务日志。", names.join("、")),
            format!("Container name not valid: {asked}. This pod's containers: {}. No log lines were read.", names.join(", ")),
            false,
        ));
    }
    let c = waiting?;
    let name = c[1].to_owned();
    let said = c[2].to_owned();
    let reason = detail.and_then(|d| d.containers.iter().find(|x| x.name == name)).and_then(|x| x.reason.clone()).unwrap_or_else(|| said.clone());
    Some(BridgeError::new(
        "CONTAINER_NOT_STARTED",
        format!("容器尚未启动：{name}（{reason}：{said}）。没有业务日志。"),
        format!("Container not started yet: {name} ({reason}: {said}). No log lines."),
        true,
    ))
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Container {
    pub name: String,
    pub image: String,
    pub ready: bool,
    pub restarts: u64,
    /// `running`, `waiting` or `terminated`.
    pub state: String,
    /// Kubernetes' word for why it waits or ended (`CrashLoopBackOff`, `Completed`…).
    pub reason: Option<String>,
    pub message: Option<String>,
    /// When the container started running, or ended.
    pub since: Option<String>,
    /// Kubernetes' `started` flag (Argo CD: "It is started / not started").
    pub started: bool,
    /// The exit code when it ended.
    pub exit_code: Option<i64>,
    /// How it ended last time, when it ran before (`lastState.terminated`).
    pub last: Option<LastEnd>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LastEnd {
    pub finished_at: Option<String>,
    /// None: Kubernetes did not say (unknown, never 0).
    pub exit_code: Option<i64>,
    pub reason: Option<String>,
    pub message: Option<String>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PodDetail {
    pub name: String,
    pub namespace: String,
    /// Its Kubernetes uid, to pass to argocd_events.
    pub uid: Option<String>,
    pub phase: String,
    pub node_name: Option<String>,
    pub started_at: Option<String>,
    /// Argo CD's pod STATE (its `getPodStateReason`): `Running`, `CrashLoopBackOff`, `Init:0/1`, `Terminating`…
    pub state: String,
    /// Argo CD's STATE DETAILS.
    pub state_message: Option<String>,
    /// Readiness gates whose condition is False / missing, once every container is ready (else empty).
    pub readiness_gates_false: Vec<String>,
    pub readiness_gates_missing: Vec<String>,
    /// Init containers first, then the others, as Argo CD's CONTAINER STATE lists them.
    pub containers: Vec<Container>,
}

fn opt(v: &Value, pointer: &str) -> Option<String> {
    v.pointer(pointer).and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_owned)
}

fn containers_of(status: &Value, key: &str) -> Vec<Container> {
    status
        .get(key)
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|c| {
            let state = c.get("state").cloned().unwrap_or(Value::Null);
            // Argo CD's order: waiting, then terminated, then running.
            let (kind, inner) = ["waiting", "terminated", "running"].into_iter().find_map(|k| state.get(k).map(|v| (k, v.clone()))).unwrap_or(("waiting", Value::Null));
            let last = c.pointer("/lastState/terminated").map(|t| LastEnd {
                finished_at: opt(t, "/finishedAt"),
                exit_code: t.get("exitCode").and_then(Value::as_i64),
                reason: opt(t, "/reason"),
                message: opt(t, "/message"),
            });
            Container {
                name: text(c, "/name"),
                image: text(c, "/image"),
                ready: c.get("ready").and_then(Value::as_bool).unwrap_or(false),
                restarts: c.get("restartCount").and_then(Value::as_u64).unwrap_or(0),
                state: kind.to_owned(),
                reason: opt(&inner, "/reason"),
                message: opt(&inner, "/message"),
                since: opt(&inner, "/startedAt").or_else(|| opt(&inner, "/finishedAt")),
                started: c.get("started").and_then(Value::as_bool).unwrap_or(false),
                exit_code: if kind == "terminated" { inner.get("exitCode").and_then(Value::as_i64) } else { None },
                last,
            }
        })
        .collect()
}

/// One pod of the app as it runs now: phase, node and each container's state (from its live manifest). Only pods
/// are read this way, so no other kind's contents (a Secret's) can come back.
pub async fn pod(t: &Target, name: &str, pod: &str, namespace: &str) -> Result<PodDetail, BridgeError> {
    let name = check_name("app", name)?;
    let pod = check_name("pod", pod)?;
    let namespace = check_name("namespace", namespace)?;
    let mut at = app_url(t, &name, &["resource"]);
    at.query_pairs_mut()
        .append_pair("resourceName", &pod)
        .append_pair("namespace", &namespace)
        .append_pair("kind", "Pod")
        .append_pair("group", "")
        .append_pair("version", "v1");
    let answer = call_json(t, reqwest::Method::GET, at, None).await?;
    let manifest: Value = answer.get("manifest").and_then(Value::as_str).and_then(|m| serde_json::from_str(m).ok()).unwrap_or(Value::Null);
    Ok(pod_detail(&manifest, &pod, &namespace))
}

pub(crate) fn pod_detail(manifest: &Value, name: &str, namespace: &str) -> PodDetail {
    let status = manifest.get("status").cloned().unwrap_or(Value::Null);
    let mut containers = containers_of(&status, "initContainerStatuses");
    containers.extend(containers_of(&status, "containerStatuses"));
    let (state, state_message) = pod_state(manifest);
    let (readiness_gates_false, readiness_gates_missing) = readiness_gates(manifest);
    PodDetail {
        name: name.to_owned(),
        namespace: namespace.to_owned(),
        uid: opt(manifest, "/metadata/uid"),
        phase: text(&status, "/phase"),
        node_name: opt(manifest, "/spec/nodeName"),
        started_at: opt(&status, "/startTime"),
        state,
        state_message,
        readiness_gates_false,
        readiness_gates_missing,
        containers,
    }
}

fn list<'a>(v: &'a Value, key: &str) -> &'a [Value] {
    v.get(key).and_then(Value::as_array).map(Vec::as_slice).unwrap_or(&[])
}

/// Argo CD UI's `getPodStateReason` (utils.tsx), kubectl's STATUS column. Two places where the UI prints JavaScript's
/// `undefined` (an init container ended without a reason; a container ended without a signal) follow kubectl instead.
fn pod_state(pod: &Value) -> (String, Option<String>) {
    let Some(status) = pod.get("status").filter(|s| s.is_object()) else { return ("Unknown".to_owned(), None) };
    let phase = text(status, "/phase");
    let mut reason = opt(status, "/reason").unwrap_or_else(|| phase.clone());
    let mut message: Option<String> = None;
    if list(status, "conditions").iter().any(|c| text(c, "/type") == "PodScheduled" && text(c, "/reason") == "SchedulingGated") {
        reason = "SchedulingGated".to_owned();
    }
    let init_specs = list(pod.get("spec").unwrap_or(&Value::Null), "initContainers");
    let mut initializing = false;
    for (i, c) in list(status, "initContainerStatuses").iter().enumerate() {
        let ended = c.pointer("/state/terminated");
        let code = ended.and_then(|t| t.get("exitCode")).and_then(Value::as_i64).unwrap_or(0);
        if ended.is_some() && code == 0 {
            continue;
        }
        let always = init_specs.iter().any(|s| text(s, "/name") == text(c, "/name") && text(s, "/restartPolicy") == "Always");
        if c.get("started").and_then(Value::as_bool) == Some(true) && always {
            continue;
        }
        let waiting = opt(c, "/state/waiting/reason").filter(|r| r != "PodInitializing");
        if let Some(t) = ended {
            reason = format!("Init:ExitCode:{code}");
            if opt(t, "/reason").is_none() {
                message = opt(t, "/message");
            }
        } else if let Some(w) = waiting {
            reason = format!("Init:{w}");
            message = opt(c, "/state/waiting/message").map(|m| format!("Init:{m}"));
        } else {
            reason = format!("Init:{i}/{}", init_specs.len());
        }
        initializing = true;
        break;
    }
    let initialized = list(status, "conditions").iter().find(|c| text(c, "/type") == "Initialized").is_some_and(|c| text(c, "/status") == "True");
    if !initializing || initialized {
        let mut running = false;
        for c in list(status, "containerStatuses") {
            if let Some(w) = opt(c, "/state/waiting/reason") {
                reason = w;
                message = opt(c, "/state/waiting/message");
            } else if let Some(t) = c.pointer("/state/terminated") {
                (reason, message) = match opt(t, "/reason") {
                    Some(r) => (r, opt(t, "/message")),
                    None => match t.get("signal").and_then(Value::as_i64).unwrap_or(0) {
                        0 => (format!("ExitCode:{}", t.get("exitCode").and_then(Value::as_i64).unwrap_or(0)), None),
                        signal => (format!("Signal:{signal}"), None),
                    },
                };
            } else if c.get("ready").and_then(Value::as_bool) == Some(true) && c.pointer("/state/running").is_some() {
                running = true;
            }
        }
        if reason == "Completed" && running {
            reason = "Running".to_owned();
            message = None;
        }
    }
    if pod.pointer("/metadata/deletionTimestamp").is_some_and(|d| !d.is_null()) {
        if text(status, "/reason") == "NodeLost" {
            return ("Unknown".to_owned(), None);
        }
        if phase != "Failed" && phase != "Succeeded" {
            return ("Terminating".to_owned(), None);
        }
    }
    (reason, message.filter(|m| !m.is_empty()))
}

/// Argo CD UI's `getPodReadinessGatesState`, asked only once every container is ready (as its summary does).
fn readiness_gates(pod: &Value) -> (Vec<String>, Vec<String>) {
    let status = pod.get("status").unwrap_or(&Value::Null);
    let containers = list(status, "containerStatuses");
    if containers.is_empty() || containers.iter().any(|c| c.get("ready").and_then(Value::as_bool) != Some(true)) {
        return (Vec::new(), Vec::new());
    }
    let conditions = list(status, "conditions");
    let (mut not_passed, mut missing) = (Vec::new(), Vec::new());
    for gate in list(pod.get("spec").unwrap_or(&Value::Null), "readinessGates") {
        let kind = text(gate, "/conditionType");
        let mut of_kind = conditions.iter().filter(|c| text(c, "/type") == kind).peekable();
        if of_kind.peek().is_none() {
            missing.push(kind);
        // The first one of its type that says True or False counts.
        } else if of_kind.map(|c| text(c, "/status")).find(|s| s == "True" || s == "False").as_deref() == Some("False") {
            not_passed.push(kind);
        }
    }
    (not_passed, missing)
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Event {
    /// `Normal` or `Warning`.
    pub kind: String,
    pub reason: String,
    pub message: String,
    pub count: u64,
    pub first: Option<String>,
    pub last: Option<String>,
}

const MAX_EVENTS: usize = 100;

/// Kubernetes events about one resource of the app, newest first.
pub async fn events(t: &Target, name: &str, resource: &str, namespace: &str, kind: Option<&str>, uid: Option<&str>) -> Result<Vec<Event>, BridgeError> {
    let name = check_name("app", name)?;
    let resource = check_name("resource", resource)?;
    let namespace = check_name("namespace", namespace)?;
    let uid = check_uid(uid)?;
    let kind = kind.filter(|k| !k.is_empty()).map(|k| kube_word("kind", k, &[])).transpose()?;
    // No uid given: the one the resource tree gives that resource. Argo CD refuses a pod's events without it (HTTP 400,
    // CP UAT 2026-11-29). Not in the tree: asked by name, as before.
    let uid = match uid {
        Some(u) => Some(u.to_owned()),
        None => tree_uid(t, &name, kind.as_deref(), &resource, &namespace).await.map_err(|kinds| {
            BridgeError::invalid(format!("several resources are named {resource} in {namespace}: pass kind ({})", kinds.join(", ")))
        })?,
    };
    let mut at = app_url(t, &name, &["events"]);
    {
        let mut q = at.query_pairs_mut();
        q.append_pair("resourceName", &resource).append_pair("resourceNamespace", &namespace);
        if let Some(uid) = &uid {
            q.append_pair("resourceUID", uid);
        }
    }
    Ok(events_of(&call_json(t, reqwest::Method::GET, at, None).await?))
}

/// A Kubernetes uid when one is given (an empty one is none).
pub(crate) fn check_uid(uid: Option<&str>) -> Result<Option<&str>, BridgeError> {
    let uid = uid.filter(|u| !u.is_empty());
    if uid.is_some_and(|uid| !uid.chars().all(|c| c.is_ascii_hexdigit() || c == '-') || uid.len() > 64) {
        return Err(BridgeError::invalid("uid must be a Kubernetes uid"));
    }
    Ok(uid)
}

/// The events of Argo CD's own answer (`items`), newest first.
pub(crate) fn events_of(answer: &Value) -> Vec<Event> {
    let mut out: Vec<Event> = answer
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .map(|e| Event {
            kind: text(e, "/type"),
            reason: text(e, "/reason"),
            message: text(e, "/message"),
            count: e.get("count").and_then(Value::as_u64).unwrap_or(1).max(1),
            first: opt(e, "/firstTimestamp").or_else(|| opt(e, "/eventTime")),
            last: opt(e, "/lastTimestamp").or_else(|| opt(e, "/eventTime")).or_else(|| opt(e, "/firstTimestamp")),
        })
        .collect();
    out.sort_by(|a, b| b.last.cmp(&a.last));
    out.truncate(MAX_EVENTS);
    out
}

/// The uid of the node `(kind, namespace, resource)` in the app's resource tree, if the tree reads. Without a kind, one
/// name can be several kinds (CP UAT 2026-11-29: `config-internal` was a Rollout, a Service and a ConfigMap): a pod or
/// workload is taken before the rest, the first of the tree's order on a tie.
/// Err: several non-workload kinds share the name and no kind was given (never a silent pick).
async fn tree_uid(t: &Target, app: &str, kind: Option<&str>, resource: &str, namespace: &str) -> Result<Option<String>, Vec<String>> {
    let Ok(tree) = call_json(t, reqwest::Method::GET, app_url(t, app, &["resource-tree"]), None).await else { return Ok(None) };
    pick_uid(&plain_tree(&tree), kind, resource, namespace)
}

fn pick_uid(nodes: &[TreeNode], kind: Option<&str>, resource: &str, namespace: &str) -> Result<Option<String>, Vec<String>> {
    let found: Vec<&TreeNode> = nodes.iter().filter(|n| n.name == resource && n.namespace == namespace && !n.uid.is_empty() && kind.is_none_or(|k| n.kind == k)).collect();
    let rank = |n: &&TreeNode| WORKLOADS.iter().position(|w| *w == n.kind).unwrap_or(WORKLOADS.len());
    if found.len() > 1 && found.iter().all(|n| rank(n) == WORKLOADS.len()) {
        return Err(found.iter().map(|n| n.kind.clone()).collect());
    }
    Ok(found.into_iter().min_by_key(rank).map(|n| n.uid.clone()))
}

pub(crate) fn kube_word(what: &str, value: &str, extra: &[char]) -> Result<String, BridgeError> {
    let ok = value.len() <= 253 && value.chars().all(|c| c.is_ascii_alphanumeric() || extra.contains(&c));
    if ok {
        Ok(value.to_owned())
    } else {
        Err(BridgeError::invalid(format!("{what} is not a Kubernetes {what}")))
    }
}

/// A resource of the app as it runs now (its live manifest), for the owner's screen only: it can hold secret values
/// (env vars), so no AI tool returns it. Managed fields are left out; a Secret's values, and the copy of them in its
/// last-applied annotation, are masked.
pub async fn manifest(t: &Target, name: &str, kind: &str, group: &str, version: &str, resource: &str, namespace: &str) -> Result<Value, BridgeError> {
    let name = check_name("app", name)?;
    let resource = check_name("resource", resource)?;
    let kind = kube_word("kind", kind, &[])?;
    let group = kube_word("group", group, &['.', '-'])?;
    let version = kube_word("version", version, &[])?;
    let mut at = app_url(t, &name, &["resource"]);
    {
        let mut q = at.query_pairs_mut();
        q.append_pair("resourceName", &resource).append_pair("kind", &kind).append_pair("group", &group).append_pair("version", &version);
        if !namespace.is_empty() {
            q.append_pair("namespace", &check_name("namespace", namespace)?);
        }
    }
    let answer = call_json(t, reqwest::Method::GET, at, None).await?;
    let live: Value = answer.get("manifest").and_then(Value::as_str).and_then(|m| serde_json::from_str(m).ok()).unwrap_or(Value::Null);
    Ok(shown(live, &kind))
}

/// A live manifest as the owner's screen shows it: without managed fields, a Secret's values (and the copy of them in
/// its last-applied annotation) masked.
pub(crate) fn shown(mut live: Value, kind: &str) -> Value {
    if let Some(meta) = live.get_mut("metadata").and_then(Value::as_object_mut) {
        meta.remove("managedFields");
    }
    if kind == "Secret" {
        for key in ["data", "stringData"] {
            if let Some(values) = live.get_mut(key).and_then(Value::as_object_mut) {
                for v in values.values_mut() {
                    *v = Value::String("********".to_owned());
                }
            }
        }
        if let Some(notes) = live.pointer_mut("/metadata/annotations").and_then(Value::as_object_mut) {
            notes.remove("kubectl.kubernetes.io/last-applied-configuration");
        }
    }
    live
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Link {
    pub title: String,
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
}

/// The deep links Argo CD's settings give one resource (its SUMMARY tab's LINKS). Only web addresses are kept: a
/// `javascript:` or in-Argo path has nothing to open here.
pub async fn links(t: &Target, name: &str, kind: &str, group: &str, version: &str, resource: &str, namespace: &str) -> Result<Vec<Link>, BridgeError> {
    let name = check_name("app", name)?;
    let resource = check_name("resource", resource)?;
    let kind = kube_word("kind", kind, &[])?;
    let group = kube_word("group", group, &['.', '-'])?;
    let version = kube_word("version", version, &[])?;
    let mut at = app_url(t, &name, &["resource", "links"]);
    {
        let mut q = at.query_pairs_mut();
        q.append_pair("name", &resource).append_pair("resourceName", &resource).append_pair("kind", &kind).append_pair("version", &version);
        if !namespace.is_empty() {
            q.append_pair("namespace", &check_name("namespace", namespace)?);
        }
        // Argo CD wants the group there even when it is empty.
        q.append_pair("group", &group);
    }
    let answer = call_json(t, reqwest::Method::GET, at, None).await?;
    Ok(list(&answer, "items")
        .iter()
        .filter(|l| Url::parse(&text(l, "/url")).is_ok_and(|u| matches!(u.scheme(), "http" | "https")))
        .map(|l| Link { title: text(l, "/title"), url: text(l, "/url"), description: opt(l, "/description") })
        .collect())
}

// --- writing (the AI reaches these only after `authorize`) --------------------------------------

/// Sync to Git, never pruning (deleting) resources that left Git.
pub async fn sync(t: &Target, name: &str, revision: Option<&str>) -> Result<AppRow, BridgeError> {
    let name = check_name("app", name)?;
    let mut body = json!({ "prune": false, "dryRun": false });
    if let Some(rev) = revision.map(str::trim).filter(|r| !r.is_empty()) {
        if rev.len() > 200 || rev.chars().any(|c| c.is_control() || c.is_whitespace()) {
            return Err(BridgeError::invalid("revision must be one word"));
        }
        body["revision"] = json!(rev);
    }
    let app = call_json(t, reqwest::Method::POST, app_url(t, &name, &["sync"]), Some(&body)).await?;
    Ok(row_of(&app))
}

/// Syncs one resource of the app (a Deployment, a Rollout…) to Git, never pruning.
pub async fn sync_resource(t: &Target, name: &str, group: &str, kind: &str, resource: &str, namespace: &str) -> Result<AppRow, BridgeError> {
    let name = check_name("app", name)?;
    let resource = check_name("resource", resource)?;
    let kind = kube_word("kind", kind, &[])?;
    let group = kube_word("group", group, &['.', '-'])?;
    let namespace = if namespace.is_empty() { String::new() } else { check_name("namespace", namespace)? };
    let body = json!({ "prune": false, "dryRun": false, "resources": [{ "group": group, "kind": kind, "name": resource, "namespace": namespace }] });
    let app = call_json(t, reqwest::Method::POST, app_url(t, &name, &["sync"]), Some(&body)).await?;
    Ok(row_of(&app))
}

/// The workloads Argo CD can restart (a rolling restart: pods are replaced one by one, nothing else changes).
pub const RESTARTABLE: [&str; 4] = ["Deployment", "StatefulSet", "DaemonSet", "Rollout"];

/// A rolling restart of one workload through Argo CD's `restart` resource action: the v2 call first, the older one
/// when this Argo CD does not have it.
pub async fn restart(t: &Target, name: &str, group: &str, kind: &str, version: &str, resource: &str, namespace: &str) -> Result<(), BridgeError> {
    let name = check_name("app", name)?;
    let resource = check_name("resource", resource)?;
    let namespace = check_name("namespace", namespace)?;
    if !RESTARTABLE.contains(&kind) {
        return Err(BridgeError::invalid("only a Deployment, StatefulSet, DaemonSet or Rollout can be restarted"));
    }
    let group = kube_word("group", group, &['.', '-'])?;
    let version = kube_word("version", version, &[])?;
    let v2 = json!({ "name": name, "namespace": namespace, "resourceName": resource, "version": version, "group": group, "kind": kind, "action": "restart" });
    let (status, text) = call(t, reqwest::Method::POST, app_url(t, &name, &["resource", "actions", "v2"]), Some(&v2)).await?;
    if status != 404 && status != 405 {
        http::json_of(SYSTEM, status, &text)?;
        return Ok(());
    }
    let mut at = app_url(t, &name, &["resource", "actions"]);
    at.query_pairs_mut()
        .append_pair("namespace", &namespace)
        .append_pair("resourceName", &resource)
        .append_pair("version", &version)
        .append_pair("group", &group)
        .append_pair("kind", kind);
    call_json(t, reqwest::Method::POST, at, Some(&json!("restart"))).await?;
    Ok(())
}

/// Restarts one pod by deleting it: its ReplicaSet starts a new one in its place.
pub async fn restart_pod(t: &Target, name: &str, pod: &str, namespace: &str) -> Result<(), BridgeError> {
    let name = check_name("app", name)?;
    let pod = check_name("pod", pod)?;
    let namespace = check_name("namespace", namespace)?;
    let mut at = app_url(t, &name, &["resource"]);
    at.query_pairs_mut()
        .append_pair("resourceName", &pod)
        .append_pair("namespace", &namespace)
        .append_pair("kind", "Pod")
        .append_pair("group", "")
        .append_pair("version", "v1")
        .append_pair("force", "false")
        .append_pair("orphan", "false");
    call_json(t, reqwest::Method::DELETE, at, None).await?;
    Ok(())
}

/// Back to the deployment `id` in the history, never pruning.
pub async fn rollback(t: &Target, name: &str, id: i64) -> Result<AppRow, BridgeError> {
    let name = check_name("app", name)?;
    if id < 0 {
        return Err(BridgeError::invalid("id is a history id from argocd_history"));
    }
    let body = json!({ "id": id, "prune": false, "dryRun": false });
    let app = call_json(t, reqwest::Method::POST, app_url(t, &name, &["rollback"]), Some(&body)).await?;
    Ok(row_of(&app))
}

#[cfg(test)]
mod tests;
#[cfg(test)]
mod gentle_tests;
#[cfg(test)]
mod workload_tests;

/// `argocd_workload`: how a Rollout / Deployment / StatefulSet of the app stands now (`workload::state_of`). Its live
/// manifest is read but never returned (env values may be secret); one Argo CD shows Missing is not read at all.
pub async fn workload_state(t: &Target, app: &str, kind: &str, group: &str, version: &str, resource: &str, namespace: &str) -> Result<Value, BridgeError> {
    check_workload_kind(kind)?;
    let name = check_name("app", app)?;
    let resource = check_name("resource", resource)?;
    let detail = call_json(t, reqwest::Method::GET, app_url(t, &name, &[]), None).await?;
    let (managed, namespace) = workload_row(&detail, &name, kind, &resource, namespace)?;
    let live = if managed.as_ref().is_some_and(|r| r.health == "Missing") {
        None
    } else {
        match manifest(t, &name, kind, group, version, &resource, &namespace).await {
            Ok(live) => Some(live),
            Err(e) if e.code == "NOT_FOUND" => None,
            Err(e) => return Err(e),
        }
    };
    let events = events(t, &name, &resource, &namespace, Some(kind), None).await.unwrap_or_default();
    Ok(workload_answer(kind, &resource, &namespace, managed.as_ref(), live.as_ref(), &events))
}

pub(crate) fn check_workload_kind(kind: &str) -> Result<(), BridgeError> {
    if workload::KINDS.contains(&kind) {
        Ok(())
    } else {
        Err(BridgeError::invalid("kind is Rollout, Deployment or StatefulSet"))
    }
}

/// The workload's row in the app's own resource list (none: the app does not manage it) and its namespace: the one
/// asked, else the one that list names (Argo CD answers HTTP 400 without one, UAT 1.16.0).
pub(crate) fn workload_row(detail: &Value, name: &str, kind: &str, resource: &str, namespace: &str) -> Result<(Option<Resource>, String), BridgeError> {
    let found: Vec<Resource> = resources_of(detail).into_iter().filter(|r| r.kind == kind && r.name == resource && (namespace.is_empty() || r.namespace == namespace)).collect();
    let namespace = if namespace.is_empty() {
        let mut spaces: Vec<&str> = found.iter().map(|r| r.namespace.as_str()).collect();
        spaces.sort_unstable();
        spaces.dedup();
        match spaces.as_slice() {
            [] => {
                return Err(BridgeError::new(
                    "NOT_FOUND",
                    format!("应用 {name} 里没有叫 {resource} 的 {kind}（argocd_app 列出它的资源）"),
                    format!("app {name} has no {kind} named {resource} (argocd_app lists its resources)"),
                    false,
                ))
            }
            [one] => one.to_string(),
            many => return Err(BridgeError::invalid(format!("{kind} {resource} is in several namespaces ({}): pass namespace", many.join(", ")))),
        }
    } else {
        namespace.to_owned()
    };
    let managed = found.into_iter().find(|r| r.namespace == namespace);
    Ok((managed, namespace))
}

/// `workload::state_of` for the row `workload_row` found (one Argo CD shows Missing has no `live`), with its name
/// and namespace.
pub(crate) fn workload_answer(kind: &str, resource: &str, namespace: &str, managed: Option<&Resource>, live: Option<&Value>, events: &[Event]) -> Value {
    let seen = workload::Seen { health: managed.map_or("", |r| r.health.as_str()), sync: managed.map(|r| r.sync.as_str()), message: managed.map_or("", |r| r.message.as_str()) };
    let mut out = workload::state_of(kind, live, &seen, events);
    out["name"] = json!(resource);
    out["namespace"] = json!(namespace);
    out
}
