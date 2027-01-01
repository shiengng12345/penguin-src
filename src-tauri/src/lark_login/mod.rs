//! 用 Lark 登录: Penguin is usable only by someone signed in with the company's Lark account, through the built-in
//! app (企鹅APP). Design: docs/upgrade/lark-login/2026-11-28-penguin-lark-login-design.md; the owner's answers of
//! 2026-11-28 22:20 drop every Base part (no allowlist: who may use Penguin is the app's availability range) and every
//! optional hardening (O2–O5).
//!
//! The rule (`lets_in`): signed in and `now < min(last successful check + 24 h, refresh token expiry)`. A check runs at
//! start and every 4 h; a transient failure keeps the session within that grace. While closed, every app command but
//! `ALLOWED_WHILE_LOCKED` is refused (lib.rs; plugin permissions bypass that filter and are reviewed in
//! `PLUGIN_PERMISSIONS_WHILE_LOCKED`), every bridge and MCP call answers LOGIN_REQUIRED (the app gate's
//! `is_open` / `ensure_open` ask this first). The state is written
//! to `~/.penguin/login-state.json` for the MCP (no identity, no link). Boundary: the OS user (design §3.3).
//! Fixture builds (`owned-fixture-db`, packaged e2e) and unit tests keep the gate off; a product build never does.
mod app;
pub(crate) mod commands;
mod lark;
mod store;
#[cfg(test)]
mod tests;

use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tokio_util::sync::CancellationToken;
use zeroize::Zeroizing;

use lark::{Fail, Hosts};

const HOUR: i64 = 3_600_000;
const GRACE: i64 = 24 * HOUR;
const RECHECK: i64 = 4 * HOUR;
const MAX_GRANT: i64 = 365 * 24 * HOUR;
const TICK: i64 = 15 * 60_000;
const RETRIES: [i64; 2] = [60_000, 300_000];
const DECISION_WAIT: Duration = Duration::from_secs(15);
const MAX_POLLS: u32 = 600;
/// One poll-interval second (tests shorten it).
#[cfg(not(test))]
const SECOND: Duration = Duration::from_secs(1);
#[cfg(test)]
const SECOND: Duration = Duration::from_millis(5);

/// Commands the page may send while the gate is closed, each with why (design §6.6). Everything else is refused.
pub(crate) const ALLOWED_WHILE_LOCKED: &[(&str, &str)] = &[
    ("lark_login_status", "the sign-in page"),
    ("lark_login_begin", "the sign-in page"),
    ("lark_login_open_browser", "the sign-in page"),
    ("lark_login_cancel", "the sign-in page"),
    ("lark_login_recheck", "the sign-in page (重试)"),
    ("lark_login_sign_out", "the sign-in page (换个账号)"),
    ("db_list_app_values", "local app storage the start reads before the gate (theme, language); no company system"),
    ("db_get_app_value", "local app storage; refusing it would make the page drop saved settings"),
    ("db_set_app_value", "local app storage; refusing it would make the page stop saving settings for the session"),
    ("db_delete_app_value", "local app storage"),
    ("db_record_error_log", "the error log the start installs before the gate"),
    ("rest_store_load", "the start reads REST's local store before the gate; a refused read would start it empty"),
    ("refresh_app_icon_cache", "Dock icon cache"),
    ("app_update_state", "the update gate sits outside the sign-in: this build's version and the remembered requirement (local)"),
    ("app_update_record_check", "the update gate: what the public release feed said, kept locally"),
    ("app_update_set_phase", "the update gate: its own screen's state, kept locally for penguin_update_status"),
    ("app_update_busy", "the update gate: counts work already running; starts nothing and reads nothing"),
    ("app_update_stop_busy", "only ends work already running; starts nothing and reads nothing"),
    ("broker_live_close", "only ends work already running; starts nothing and reads nothing"),
    ("broker_live_ack", "only ends work already running; starts nothing and reads nothing"),
    ("broker_close_topic", "only ends work already running; starts nothing and reads nothing"),
    ("http_proxy_abort", "only ends work already running; starts nothing and reads nothing"),
    ("node_sidecar_cancel", "only ends work already running; starts nothing and reads nothing"),
];

pub(crate) fn allowed_while_locked(command: &str) -> bool {
    ALLOWED_WHILE_LOCKED.iter().any(|(name, _)| *name == command)
}

/// Wraps the app's command handler: while the gate is closed only `ALLOWED_WHILE_LOCKED` runs.
pub(crate) fn gate_invokes<R: tauri::Runtime>(handler: impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static) -> impl Fn(tauri::ipc::Invoke<R>) -> bool + Send + Sync + 'static {
    move |invoke| {
        if refused_while_locked(invoke.message.command()) {
            invoke.resolver.reject(crate::ai_bridge::BridgeError::login_required());
            return true;
        }
        handler(invoke)
    }
}

/// Whether the gate refuses this command now.
pub(crate) fn refused_while_locked(command: &str) -> bool {
    let refused = !lets_in() && !allowed_while_locked(command);
    if refused {
        // The ticker's sleep does not run while the Mac sleeps: a refusal makes it look now, so the window hears the
        // closed state (and live work ends) at once instead of up to 15 minutes later.
        wakeup().notify_one();
    }
    refused
}

/// Plugin permissions (src-tauri/capabilities/default.json) are dispatched by each plugin, not by `gate_invokes`: they
/// stay open while locked. Each is listed with why that is harmless; a new one must be added here on purpose.
/// None reaches a company system, and while locked the app is not rendered, so nothing on the page calls them.
// Reviewed data, read by the test that compares it with capabilities/default.json.
#[cfg_attr(not(test), allow(dead_code))]
pub(crate) const PLUGIN_PERMISSIONS_WHILE_LOCKED: &[(&str, &str)] = &[
    ("core:default", "the webview's own plumbing (events, window, paths); no Rust listener acts on a page event"),
    ("dialog:allow-open", "a local file picker"),
    ("dialog:allow-save", "a local save dialog"),
    ("shell:allow-open", "opens a link in the browser; reads nothing"),
    ("shell:allow-kill", "ends a process the page started"),
    ("store:default", "local key-value files on this Mac"),
    ("updater:default", "checks Penguin's public release page; an update keeps the gate"),
    ("process:allow-restart", "restarts Penguin, which starts locked"),
    ("process:allow-exit", "quits Penguin (使用须知's 不同意，退出 Penguin); reads nothing"),
    ("clipboard-manager:allow-write-text", "the local clipboard"),
    ("clipboard-manager:allow-read-text", "the local clipboard"),
    ("shell:allow-execute", "only the two fixed local commands (find node, install the gRPC packages); no company system"),
];

/// A profile field: its value, or why there is none (「没开权限」, 「Lark 没给」, 「看不到」).
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(tag = "state", content = "value", rename_all = "snake_case")]
pub(crate) enum Field {
    Value(String),
    ScopeMissing,
    Empty,
    Hidden,
}

impl Field {
    fn of(value: Option<String>, missing: &[String], field: &str) -> Field {
        if missing.iter().any(|s| s == lark::field_scope(field)) {
            return Field::ScopeMissing;
        }
        value.map_or(Field::Empty, Field::Value)
    }
    fn text(&self) -> Option<&str> {
        match self {
            Field::Value(v) => Some(v),
            _ => None,
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Profile {
    pub email: Field,
    pub enterprise_email: Field,
    pub employee_no: Field,
    pub mobile: Field,
    pub department: Field,
    pub department_ids: Vec<String>,
    pub job_title: Field,
    pub manager: Field,
    pub manager_id: Option<String>,
    /// The contact part was last read then (null: never); `contact_code` is the error a later read got.
    pub fetched_at: Option<i64>,
    pub contact_code: Option<i64>,
}

/// The signed-in person (a signed row; deleted on every sign-out). Only the window sees it; never the AI or a log.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Identity {
    pub open_id: String,
    pub union_id: Option<String>,
    pub tenant_key: String,
    pub name: Option<String>,
    pub en_name: Option<String>,
    pub avatar: Option<String>,
    pub avatar_source: Option<String>,
    pub scope: String,
    pub missing_scopes: Vec<String>,
    pub status_message: Option<String>,
    pub signed_in_at: i64,
    pub verified_at: i64,
    pub profile: Profile,
}

impl Identity {
    /// The card's values, for scrubbing Lark's text.
    fn known(&self) -> Vec<&str> {
        let p = &self.profile;
        [self.name.as_deref(), self.en_name.as_deref(), p.email.text(), p.enterprise_email.text(), p.employee_no.text(), p.mobile.text(), p.department.text(), p.job_title.text(), p.manager.text()]
            .into_iter()
            .flatten()
            .collect()
    }
}

/// Why the gate is closed: a code the page words, Lark's code, the scopes it names, who signed in last.
#[derive(Serialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Reason {
    pub code: String,
    pub lark_code: Option<i64>,
    pub scopes: Vec<String>,
    pub last_name: Option<String>,
}

struct Flow {
    id: u64,
    user_code: String,
    url: String,
    expires_at: i64,
    interval: u64,
    cancel: CancellationToken,
}

#[derive(Default)]
struct State {
    started: bool,
    unavailable: bool,
    identity: Option<Identity>,
    refresh_expires_at: i64,
    /// The refresh token this process last stored or used: another Penguin changed it if the store differs.
    known_refresh: Option<Zeroizing<String>>,
    flow: Option<Flow>,
    flows: u64,
    reason: Option<Reason>,
    checking: bool,
    /// The last check failed without an answer (Lark's code, if any): the grace is running.
    transient: Option<Option<i64>>,
    retries: usize,
    next_check_at: i64,
    was_open: bool,
    /// `known_refresh` is a rotation the secret store refused to save: the stored token is spent.
    unsaved: bool,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    state().lock().unwrap_or_else(|e| e.into_inner())
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// The last moment the session counts without a new successful check.
fn valid_until(identity: &Identity, refresh_expires_at: i64) -> i64 {
    (identity.verified_at + GRACE).min(refresh_expires_at)
}

fn open_at(s: &State, now: i64) -> bool {
    s.identity.as_ref().is_some_and(|i| now < valid_until(i, s.refresh_expires_at))
}

/// Builds that carry no gate: fixture builds (their UI must run beside the owner's Penguin) and unit tests.
fn gate_off() -> bool {
    cfg!(any(test, feature = "owned-fixture-db"))
}

#[cfg(test)]
thread_local! {
    /// 0: the gate is off (unit tests' default), 1: closed, 2: the real rule over this module's state.
    static FORCED: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}

/// Tests decide the gate for this thread (Some(true) open, Some(false) closed, None the real rule).
#[cfg(test)]
pub(crate) fn force_for_tests(open: Option<bool>) {
    FORCED.with(|f| f.set(match open { Some(true) => 0, Some(false) => 1, None => 2 }));
}

/// May Penguin (the window, its commands, the AI) be used now?
pub(crate) fn lets_in() -> bool {
    #[cfg(test)]
    {
        match FORCED.with(std::cell::Cell::get) {
            0 => true,
            1 => false,
            _ => open_at(&lock(), now_ms()),
        }
    }
    #[cfg(not(test))]
    {
        gate_off() || open_at(&lock(), now_ms())
    }
}

/// Closed only while the first decision (or a check) is still running and a session exists.
fn deciding() -> bool {
    let s = lock();
    !open_at(&s, now_ms()) && (s.checking || !s.started) && !s.unavailable
}

fn decisions() -> &'static tokio::sync::watch::Sender<()> {
    static D: OnceLock<tokio::sync::watch::Sender<()>> = OnceLock::new();
    D.get_or_init(|| tokio::sync::watch::channel(()).0)
}

/// For the app gate's `ensure_open`: while a check runs, wait for it (at most 15 s), then answer.
pub(crate) async fn ensure_in() -> bool {
    if lets_in() {
        return true;
    }
    #[cfg(test)]
    if FORCED.with(std::cell::Cell::get) != 2 {
        return false;
    }
    let mut decided = decisions().subscribe();
    let _ = tokio::time::timeout(DECISION_WAIT, async {
        while deciding() && decided.changed().await.is_ok() {}
    })
    .await;
    lets_in()
}

/// Whether a refusal now would be "still checking" rather than "sign in" (LOGIN_CHECKING vs LOGIN_REQUIRED).
pub(crate) fn checking() -> bool {
    #[cfg(test)]
    if FORCED.with(std::cell::Cell::get) != 2 {
        return false;
    }
    deciding()
}

// --- status -----------------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct FlowView {
    pub user_code: String,
    pub verification_url: String,
    pub expires_at: i64,
    pub interval: u64,
}

/// What the window shows. Never the app id or secret, a token or the device code.
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    /// not_set_up, app_unavailable, checking, waiting, signed_in, grace, offline (the grace is over), signed_out.
    pub phase: &'static str,
    pub identity: Option<Identity>,
    pub tenant_tail: Option<String>,
    pub valid_until: Option<i64>,
    pub next_check_at: Option<i64>,
    pub reason: Option<Reason>,
    pub transient_code: Option<i64>,
    pub flow: Option<FlowView>,
    /// A 重新登录 while the session stays open: its link and code, and why it ended (`flow` and `reason` stay empty
    /// while open, so the gate reads as before).
    pub reauth_flow: Option<FlowView>,
    pub reauth_reason: Option<Reason>,
    pub requested_scopes: &'static [&'static str],
    pub added_by_lark: &'static str,
}

fn status_of(s: &State, now: i64) -> Status {
    let open = open_at(s, now);
    let phase = if gate_off() && !cfg!(test) {
        "not_set_up"
    } else if s.unavailable {
        "app_unavailable"
    } else if s.flow.is_some() && !open {
        "waiting"
    } else if open {
        if s.transient.is_some() { "grace" } else { "signed_in" }
    } else if s.identity.is_some() && (s.checking || !s.started) {
        "checking"
    } else if s.identity.is_some() {
        // 24 h past the last successful check: closed, yet no new sign-in is needed once Lark answers again.
        "offline"
    } else {
        "signed_out"
    };
    let identity = s.identity.clone().map(|mut i| {
        // The tenant id stays in Rust; the page shows its last digits.
        i.tenant_key = String::new();
        i
    });
    let flow = s.flow.as_ref().map(|f| FlowView { user_code: f.user_code.clone(), verification_url: f.url.clone(), expires_at: f.expires_at, interval: f.interval });
    Status {
        phase,
        tenant_tail: s.identity.as_ref().map(|i| i.tenant_key.chars().rev().take(5).collect::<Vec<_>>().into_iter().rev().collect()),
        identity,
        valid_until: s.identity.as_ref().map(|i| valid_until(i, s.refresh_expires_at)),
        next_check_at: s.identity.as_ref().map(|_| s.next_check_at),
        reason: if open { None } else { s.reason.clone() },
        transient_code: s.transient.flatten(),
        flow: if open { None } else { flow.clone() },
        reauth_flow: if open { flow } else { None },
        reauth_reason: if open { s.reason.clone() } else { None },
        requested_scopes: &lark::REQUESTED_SCOPES,
        added_by_lark: lark::ADDED_BY_LARK,
    }
}

pub(crate) fn status() -> Status {
    status_of(&lock(), now_ms())
}

type Listener = Arc<dyn Fn(&Status) + Send + Sync>;
type Closer = Arc<dyn Fn() + Send + Sync>;

fn listener() -> &'static RwLock<Option<(Listener, Closer)>> {
    static L: OnceLock<RwLock<Option<(Listener, Closer)>>> = OnceLock::new();
    L.get_or_init(|| RwLock::new(None))
}

/// Tells the window and the MCP; on an open → closed change, ends the live work the window owned (design §6.6).
fn publish() -> Status {
    let now = now_ms();
    let (status, closed_now, file) = {
        let mut s = lock();
        let open = open_at(&s, now);
        let closed_now = s.was_open && !open;
        s.was_open = open;
        let file = serde_json::json!({
            "version": 1,
            "setUp": !gate_off() || cfg!(test),
            "signedIn": open,
            "validUntil": s.identity.as_ref().map(|i| valid_until(i, s.refresh_expires_at)),
            "checking": s.identity.is_some() && !open && (s.checking || !s.started),
            // 使用须知: whether the signed-in person accepted the current terms (a bool; never who).
            "termsAccepted": crate::terms::accepted_for(s.identity.as_ref().map(|i| i.open_id.as_str())),
            "updatedAt": now,
            "pid": std::process::id(),
        });
        (status_of(&s, now), closed_now, file)
    };
    #[cfg(unix)]
    if let Some(dir) = crate::app_paths::home_dir().map(|h| h.join(".penguin")) {
        if let Err(e) = write_state_file(&dir, &file) {
            eprintln!("lark-login: cannot write login-state.json: {e}");
        }
    }
    let hooks = listener().read().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some((tell, close)) = hooks {
        if closed_now {
            close();
        }
        tell(&status);
    }
    decisions().send_replace(());
    status
}

/// For the terms gate: the signed-in person's open_id and name (the window and the local record only; never the AI).
pub(crate) fn signed_in_user() -> Option<(String, Option<String>)> {
    lock().identity.as_ref().map(|i| (i.open_id.clone(), i.name.clone()))
}

/// Writes login-state.json again (the terms were just accepted) and tells the window.
pub(crate) fn republish() {
    let _ = publish();
}

/// `~/.penguin/login-state.json` (0600, atomic): `{version, setUp, signedIn, validUntil, checking, termsAccepted,
/// updatedAt, pid}`.
#[cfg(unix)]
pub(crate) fn write_state_file(dir: &std::path::Path, body: &serde_json::Value) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("login-state.json");
    let tmp = dir.join(format!("login-state.json.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    file.write_all(body.to_string().as_bytes()).map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

fn owner_log(title: &str, operation: &str) {
    let row = crate::ai_bridge::audit::Row {
        at: crate::ai_bridge::store::now_ms(),
        client: "Penguin (owner)".into(),
        tool: "lark_login".into(),
        capability: "gate.login".into(),
        site: None,
        env: None,
        title: title.into(),
        target: "Lark 登录".into(),
        operation: operation.into(),
        payload_shape: String::new(),
        args: String::new(),
        ai_reason: None,
        decision: "owner",
        error_code: None,
        duration_ms: 0,
        request_id: None,
    };
    if let Err(e) = crate::ai_bridge::store::open().and_then(|c| crate::ai_bridge::audit::insert(&c, &row)) {
        eprintln!("lark-login: log write failed: {e}");
    }
}

// --- start, the ticker ----------------------------------------------------------------------

/// Loads the session from disk (dropping it if the built-in app changed). Returns whether a session was loaded.
fn load(now: i64) -> bool {
    let mut s = lock();
    s.started = false;
    if !app::configured() {
        s.unavailable = true;
        s.reason = Some(Reason { code: "app_unavailable".into(), ..Default::default() });
        return false;
    }
    let tag = app::tag().unwrap_or_default();
    if store::read::<store::Pin>(store::TENANT).is_some_and(|pin| pin.app_tag != tag) {
        // The owner sealed another app: never send the old token to it (design §2.1).
        store::delete(store::IDENTITY);
        store::delete_refresh();
        s.reason = Some(Reason { code: "app_changed".into(), ..Default::default() });
        return false;
    }
    match (store::read::<Identity>(store::IDENTITY), store::refresh()) {
        (Some(identity), Some(refresh)) => {
            // A check runs at every start, however recent the last one (design §6.4 Timers).
            s.next_check_at = now;
            s.identity = Some(identity);
            s.refresh_expires_at = refresh.expires_at;
            s.known_refresh = Some(refresh.token);
            true
        }
        _ => false,
    }
}

/// Starts the gate once, from Rust `setup`, before any window asks (design §6.1).
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let emitter = app.clone();
        let windows = app.clone();
        *listener().write().unwrap_or_else(|e| e.into_inner()) = Some((
            Arc::new(move |status: &Status| {
                use tauri::Emitter;
                let _ = emitter.emit("lark-login", status);
            }),
            Arc::new(move || {
                use tauri::Manager;
                for label in windows.webview_windows().keys() {
                    crate::broker::live::close_window(label);
                }
            }),
        ));
        if gate_off() {
            lock().started = true;
            publish();
            return;
        }
        let has_session = load(now_ms());
        if !has_session {
            lock().started = true;
        }
        publish();
        if lock().unavailable {
            return;
        }
        tauri::async_runtime::spawn(ticker());
    });
}

fn wakeup() -> &'static tokio::sync::Notify {
    static N: OnceLock<tokio::sync::Notify> = OnceLock::new();
    N.get_or_init(tokio::sync::Notify::new)
}

/// Checks when due (start, every 4 h, the retries after a transient failure) and notices the grace ending.
async fn ticker() {
    loop {
        let now = now_ms();
        let (due, until) = {
            let s = lock();
            (s.identity.is_some() && now >= s.next_check_at, s.identity.as_ref().map(|i| valid_until(i, s.refresh_expires_at)))
        };
        if due {
            check(now).await;
        }
        lock().started = true;
        publish();
        let next = {
            let s = lock();
            let mut next = now_ms() + TICK;
            if s.identity.is_some() {
                next = next.min(s.next_check_at);
            }
            if let Some(until) = until.filter(|u| *u > now) {
                next = next.min(until);
            }
            next
        };
        let wait = Duration::from_millis((next - now_ms()).clamp(1_000, TICK) as u64);
        tokio::select! {
            _ = tokio::time::sleep(wait) => {}
            _ = wakeup().notified() => {}
        }
    }
}

// --- the check ------------------------------------------------------------------------------

fn single_flight() -> &'static tokio::sync::Mutex<()> {
    static ONE: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    ONE.get_or_init(Default::default)
}

/// Signs out locally: the token and the identity go, the gate closes with `reason` (None: a plain sign-out).
fn close(reason: Option<Reason>) {
    store::delete_refresh();
    store::delete(store::IDENTITY);
    let mut s = lock();
    let last_name = s.identity.as_ref().and_then(|i| i.name.clone());
    s.identity = None;
    s.known_refresh = None;
    s.unsaved = false;
    s.transient = None;
    s.retries = 0;
    s.checking = false;
    s.reason = reason.map(|r| Reason { last_name: r.last_name.or(last_name), ..r });
}

fn refused(code: &str, lark_code: Option<i64>) -> Option<Reason> {
    Some(Reason { code: code.into(), lark_code, ..Default::default() })
}

/// One check: refresh (rotated token stored first), the scope guard, "who is this", the card. Design §2.4, §6.3.
pub(crate) async fn check(now: i64) {
    let _one = single_flight().lock().await;
    {
        let mut s = lock();
        if s.identity.is_none() {
            return;
        }
        s.checking = true;
    }
    publish();
    let _file = store::lock().await;
    run_check(now).await;
    lock().checking = false;
    publish();
}

fn transient(now: i64, code: Option<i64>) {
    let mut s = lock();
    s.transient = Some(code);
    s.next_check_at = now + RETRIES.get(s.retries).copied().unwrap_or(TICK);
    s.retries += 1;
}

async fn run_check(now: i64) {
    let hosts = Hosts::lark();
    // A rotated token this process could not save is saved again now, and used: the stored one is already spent.
    let unsaved = {
        let s = lock();
        s.unsaved.then(|| s.known_refresh.clone().map(|token| store::Refresh { token, expires_at: s.refresh_expires_at })).flatten()
    };
    if let Some(mine) = &unsaved {
        if store::set_refresh(&mine.token, mine.expires_at).is_ok() {
            lock().unsaved = false;
        }
    }
    let Some(stored) = unsaved.or_else(store::refresh) else {
        close(refused("session_expired", None));
        return;
    };
    // Another Penguin on this home refreshed since this one did: take its result instead of spending the new token.
    let changed = lock().known_refresh.as_deref().is_some_and(|mine| mine.as_str() != stored.token.as_str());
    if changed {
        let mine = lock().identity.as_ref().map_or(0, |i| i.verified_at);
        if let Some(theirs) = store::read::<Identity>(store::IDENTITY).filter(|row| row.verified_at > mine) {
            let mut s = lock();
            s.next_check_at = (theirs.verified_at + RECHECK).min(stored.expires_at);
            s.identity = Some(theirs);
            s.refresh_expires_at = stored.expires_at;
            s.known_refresh = Some(stored.token);
            s.transient = None;
            s.retries = 0;
            return;
        }
    }
    let Some(identity) = lock().identity.clone() else { return };
    let tokens = match lark::refresh(&hosts, &stored.token).await {
        Ok(tokens) => tokens,
        Err(Fail::Transient(code)) => return transient(now, code),
        Err(Fail::Refused("token_rejected", code)) => {
            // Still within its own life, yet refused: used elsewhere (or revoked in 授权管理, or a lost answer).
            let reused = now < stored.expires_at && now < identity.signed_in_at + MAX_GRANT;
            return close(refused(if reused { "token_reused" } else { "session_expired" }, code));
        }
        Err(Fail::Refused(reason, code)) => return close(refused(reason, code)),
    };
    // A refresh token works once: the new one is stored before anything else (design §6.3 step 3).
    let (token, expires_at) = match &tokens.refresh {
        Some(new) => (new.clone(), now + tokens.refresh_expires_in * 1000),
        None => (stored.token.clone(), stored.expires_at),
    };
    #[cfg(test)]
    tests_pause_after_refresh().await;
    let saved = store::set_refresh(&token, expires_at);
    if let Err(e) = &saved {
        eprintln!("lark-login: storing the new refresh token failed (kept in memory, saved again at the next check): {e}");
    }
    {
        let mut s = lock();
        s.unsaved = saved.is_err();
        s.known_refresh = Some(token.clone());
        s.refresh_expires_at = expires_at;
    }
    let (scope, missing) = match tokens.scope.as_deref().map(lark::scope_check) {
        Some(Err(extra)) => {
            lark::revoke(&hosts, &token).await;
            return close(Some(Reason { code: "extra_scope".into(), scopes: extra, ..Default::default() }));
        }
        Some(Ok(missing)) => (tokens.scope.clone().unwrap_or_default(), missing),
        // No scope in a refresh answer: the stored one stands (lark-cli does the same).
        None => (identity.scope.clone(), identity.missing_scopes.clone()),
    };
    let who = match lark::user_info(&hosts, &tokens.access).await {
        Ok(who) => who,
        Err(Fail::Transient(code)) => return transient(now, code),
        Err(Fail::Refused(reason, code)) => return close(refused(reason, code)),
    };
    if who.open_id != identity.open_id {
        return close(refused("other_person", None));
    }
    if store::read::<store::Pin>(store::TENANT).is_some_and(|pin| pin.tenant_key != who.tenant_key) {
        return close(refused("other_tenant", None));
    }
    let mut next = build_identity(&hosts, &tokens.access, who, &scope, missing, Some(&identity), now).await;
    next.signed_in_at = identity.signed_in_at;
    next.status_message = identity.status_message.clone();
    if let Err(e) = store::write(store::IDENTITY, &next) {
        eprintln!("lark-login: storing the identity failed: {e}");
    }
    let mut s = lock();
    s.identity = Some(next);
    s.transient = None;
    s.retries = 0;
    s.next_check_at = (now + RECHECK).min(s.refresh_expires_at);
    s.reason = None;
}

/// The identity from "who is this" and, when its scopes allow, the contact record and the manager's name. A profile
/// read that fails keeps what `before` had; it never decides the gate (design §6.3 4b, 4c).
async fn build_identity(hosts: &Hosts, access: &str, who: lark::Who, scope: &str, missing: Vec<String>, before: Option<&Identity>, now: i64) -> Identity {
    let old = before.map(|i| i.profile.clone());
    let mut missing = missing;
    let mut profile = Profile {
        email: Field::of(who.email, &missing, "email"),
        enterprise_email: Field::of(who.enterprise_email, &missing, "enterpriseEmail"),
        employee_no: Field::of(who.employee_no, &missing, "employeeNo"),
        mobile: Field::of(who.mobile, &missing, "mobile"),
        department: Field::ScopeMissing,
        department_ids: Vec::new(),
        job_title: Field::ScopeMissing,
        manager: Field::ScopeMissing,
        manager_id: None,
        fetched_at: None,
        contact_code: None,
    };
    if lark::can_read_contact(&missing) {
        match lark::contact(hosts, access, &who.open_id).await {
            Ok(contact) => {
                profile.department_ids = contact.department_ids;
                profile.department = Field::of(contact.department, &missing, "department");
                profile.job_title = Field::of(contact.job_title, &missing, "jobTitle");
                profile.fetched_at = Some(now);
                let same_manager = old.as_ref().is_some_and(|p| p.manager_id == contact.leader && p.manager_id.is_some());
                profile.manager_id = contact.leader.clone();
                profile.manager = match contact.leader {
                    None => Field::of(None, &missing, "manager"),
                    Some(_) if same_manager => old.as_ref().map(|p| p.manager.clone()).unwrap_or(Field::Empty),
                    Some(_) if !lark::can_read_names(&missing) => Field::ScopeMissing,
                    Some(leader) => match lark::name_of(hosts, access, &leader).await {
                        Ok(name) => name.map_or(Field::Empty, Field::Value),
                        Err(lark::ProfileFail::Hidden) => Field::Hidden,
                        Err(lark::ProfileFail::ScopeMissing) => Field::ScopeMissing,
                        Err(lark::ProfileFail::Other(_)) => old.as_ref().map(|p| p.manager.clone()).unwrap_or(Field::Empty),
                    },
                };
            }
            Err(lark::ProfileFail::Hidden) => {
                profile.department = Field::Hidden;
                profile.job_title = Field::Hidden;
                profile.manager = Field::Hidden;
                profile.fetched_at = Some(now);
            }
            Err(lark::ProfileFail::ScopeMissing) => missing.push("contact:contact.base:readonly".into()),
            Err(lark::ProfileFail::Other(code)) => {
                if let Some(old) = old.clone() {
                    profile.department = old.department;
                    profile.department_ids = old.department_ids;
                    profile.job_title = old.job_title;
                    profile.manager = old.manager;
                    profile.manager_id = old.manager_id;
                    profile.fetched_at = old.fetched_at;
                }
                profile.contact_code = code;
            }
        }
    }
    let (avatar, avatar_source) = match (who.avatar_url, before) {
        (Some(url), Some(b)) if b.avatar_source.as_deref() == Some(url.as_str()) && b.avatar.is_some() => (b.avatar.clone(), Some(url)),
        (Some(url), _) => (lark::avatar(&url).await, Some(url)),
        (None, _) => (None, None),
    };
    Identity {
        open_id: who.open_id,
        union_id: who.union_id,
        tenant_key: who.tenant_key,
        name: who.name,
        en_name: who.en_name,
        avatar,
        avatar_source,
        scope: scope.to_owned(),
        missing_scopes: missing,
        status_message: None,
        signed_in_at: now,
        verified_at: now,
        profile,
    }
}

// --- the sign-in ------------------------------------------------------------------------------

type Opener = fn(&str) -> Result<(), String>;

/// How a verified sign-in link is opened (tests record it instead).
fn opener() -> &'static RwLock<Opener> {
    static O: OnceLock<RwLock<Opener>> = OnceLock::new();
    O.get_or_init(|| RwLock::new(open_in_browser))
}

fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open").arg(url).status().map_err(|e| e.to_string())?;
        if status.success() {
            return Ok(());
        }
        Err("the browser did not open".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("opening the browser from Penguin works on macOS only; use 复制登录链接".into())
    }
}

fn open_link(url: &str) -> Result<(), String> {
    if !lark::link_ok(url, &Hosts::lark()) {
        return Err("the sign-in link is not on Lark's sign-in host".into());
    }
    let open = *opener().read().unwrap_or_else(|e| e.into_inner());
    open(url)
}

fn end_flow(id: u64, reason: Option<Reason>) {
    let mut s = lock();
    if s.flow.as_ref().is_some_and(|f| f.id == id) {
        if let Some(flow) = s.flow.take() {
            flow.cancel.cancel();
        }
        if reason.is_some() {
            s.reason = reason;
        }
    }
}

/// 用浏览器登录 / 换一个新链接: a new link (any running one is cancelled), opened in the browser, then polled.
pub(crate) async fn begin() -> Result<Status, String> {
    cancel();
    let hosts = Hosts::lark();
    let device = match lark::device_authorization(&hosts).await {
        Ok(device) => device,
        Err(Fail::Refused(code, lark_code)) => {
            lock().reason = refused(code, lark_code);
            return Ok(publish());
        }
        Err(Fail::Transient(code)) => {
            lock().reason = refused("unreachable", code);
            return Ok(publish());
        }
    };
    let now = now_ms();
    let cancel = CancellationToken::new();
    let id = {
        let mut s = lock();
        s.flows += 1;
        let id = s.flows;
        s.reason = None;
        s.flow = Some(Flow {
            id,
            user_code: device.user_code,
            url: device.url.clone(),
            expires_at: now + device.expires_in as i64 * 1000,
            interval: device.interval,
            cancel: cancel.clone(),
        });
        id
    };
    let status = publish();
    if let Err(e) = open_link(&device.url) {
        eprintln!("lark-login: {e}");
    }
    tauri::async_runtime::spawn(poll_flow(id, device.device_code, device.interval, now + device.expires_in as i64 * 1000, cancel));
    Ok(status)
}

/// 再打开浏览器.
pub(crate) fn reopen() -> Result<(), String> {
    let url = lock().flow.as_ref().map(|f| f.url.clone()).ok_or("no sign-in is running")?;
    open_link(&url)
}

pub(crate) fn cancel() -> Status {
    let id = lock().flow.as_ref().map(|f| f.id);
    if let Some(id) = id {
        end_flow(id, None);
    }
    publish()
}

async fn poll_flow(id: u64, device_code: Zeroizing<String>, interval: u64, expires_at: i64, cancel: CancellationToken) {
    let hosts = Hosts::lark();
    let mut interval = interval.max(1);
    for _ in 0..MAX_POLLS {
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(SECOND * interval as u32) => {}
        }
        if now_ms() >= expires_at {
            break;
        }
        match lark::poll(&hosts, &device_code).await {
            Ok(lark::Poll::Pending) => {}
            Ok(lark::Poll::SlowDown) => interval = lark::next_interval(interval, true, false),
            Err(Fail::Transient(_)) => interval = lark::next_interval(interval, false, true),
            Err(Fail::Refused(code, lark_code)) => {
                end_flow(id, refused(code, lark_code));
                publish();
                return;
            }
            Ok(lark::Poll::Done(tokens)) => {
                if cancel.is_cancelled() {
                    return;
                }
                let reason = finish_sign_in(&hosts, tokens, now_ms()).await.err();
                end_flow(id, reason);
                publish();
                return;
            }
        }
        if cancel.is_cancelled() {
            return;
        }
    }
    end_flow(id, refused("link_expired", None));
    publish();
}

/// The tokens Lark gave on 授权: checked (scopes, who, company) before anything is stored. Err: nothing was stored.
async fn finish_sign_in(hosts: &Hosts, tokens: lark::Tokens, now: i64) -> Result<(), Reason> {
    let revoke = |tokens: &lark::Tokens| {
        let token = tokens.refresh.clone().unwrap_or_else(|| tokens.access.clone());
        let hosts = hosts.clone();
        async move { lark::revoke(&hosts, &token).await }
    };
    // An answer without its scopes is refused: nothing says what the token may read (fail closed).
    let Some(scope) = tokens.scope.clone() else {
        revoke(&tokens).await;
        return Err(Reason { code: "no_scope".into(), ..Default::default() });
    };
    let missing = match lark::scope_check(&scope) {
        Ok(missing) => missing,
        Err(extra) => {
            revoke(&tokens).await;
            return Err(Reason { code: "extra_scope".into(), scopes: extra, ..Default::default() });
        }
    };
    let who = match lark::user_info(hosts, &tokens.access).await {
        Ok(who) => who,
        Err(Fail::Refused(code, lark_code)) => return Err(Reason { code: code.into(), lark_code, ..Default::default() }),
        Err(Fail::Transient(code)) => return Err(Reason { code: "unreachable".into(), lark_code: code, ..Default::default() }),
    };
    let tag = app::tag().unwrap_or_default();
    let pin = store::read::<store::Pin>(store::TENANT).filter(|pin| pin.app_tag == tag);
    if pin.as_ref().is_some_and(|pin| pin.tenant_key != who.tenant_key) {
        revoke(&tokens).await;
        return Err(Reason { code: "other_tenant".into(), ..Default::default() });
    }
    let mut identity = build_identity(hosts, &tokens.access, who, &scope, missing, None, now).await;
    let known: Vec<&str> = identity.known().into_iter().chain([tokens.access.as_str()]).chain(tokens.refresh.as_deref().map(|t| t.as_str())).collect();
    identity.status_message = tokens_status_message(&tokens, &known);
    // Stored only now: the pin (first sign-in, or another app), the token, the identity. Under the check's locks, so a
    // check or a sign-out running meanwhile never interleaves with this commit.
    let _one = single_flight().lock().await;
    let _file = store::lock().await;
    if pin.is_none() {
        store::write(store::TENANT, &store::Pin { tenant_key: identity.tenant_key.clone(), app_tag: tag, pinned_at: now }).map_err(|_| Reason { code: "store_failed".into(), ..Default::default() })?;
    }
    // No refresh token (renewal off, 20074 / offline_access missing): the session lasts as long as the access token.
    let (token, expires_at) = match &tokens.refresh {
        Some(t) => (t.clone(), now + tokens.refresh_expires_in * 1000),
        None => (Zeroizing::new(String::new()), now + tokens.access_expires_in * 1000),
    };
    if !token.is_empty() {
        store::set_refresh(&token, expires_at).map_err(|_| Reason { code: "store_failed".into(), ..Default::default() })?;
    }
    store::write(store::IDENTITY, &identity).map_err(|_| Reason { code: "store_failed".into(), ..Default::default() })?;
    {
        let mut s = lock();
        s.identity = Some(identity);
        s.refresh_expires_at = expires_at;
        s.known_refresh = (!token.is_empty()).then_some(token);
        s.unsaved = false;
        s.reason = None;
        s.transient = None;
        s.retries = 0;
        s.next_check_at = (now + RECHECK).min(expires_at);
        s.started = true;
    }
    owner_log("Lark 登录成功", "Lark sign-in by the owner in the Penguin window");
    Ok(())
}

/// Lark's optional note on the grant (e.g. scopes awaiting approval), scrubbed and cut; never decides anything.
fn tokens_status_message(tokens: &lark::Tokens, known: &[&str]) -> Option<String> {
    tokens.status_message.as_deref().map(|text| lark::scrub(text, known)).filter(|text| !text.is_empty())
}

/// 退出 Lark 登录: revoke (best effort, ≤ 3 s), delete the token and the identity, lock.
pub(crate) async fn sign_out() -> Status {
    {
        // After any running check: it would otherwise save its rotated token and identity after this sign-out.
        let _one = single_flight().lock().await;
        let _file = store::lock().await;
        let live = lock().known_refresh.clone().map(|token| store::Refresh { token, expires_at: 0 }).or_else(store::refresh);
        if let Some(live) = live {
            lark::revoke(&Hosts::lark(), &live.token).await;
        }
        close(None);
    }
    owner_log("退出 Lark 登录", "Lark sign-out by the owner in the Penguin window");
    publish()
}

/// 重试 / 现在确认一次.
pub(crate) async fn recheck() -> Status {
    check(now_ms()).await;
    lock().started = true;
    wakeup().notify_one();
    publish()
}

/// Tests hold a check right after its refresh (reached, then go), to put a sign-out in between.
#[cfg(test)]
pub(super) static AFTER_REFRESH: Mutex<Option<Arc<(tokio::sync::Notify, tokio::sync::Notify)>>> = Mutex::new(None);

#[cfg(test)]
async fn tests_pause_after_refresh() {
    let hook = AFTER_REFRESH.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(hook) = hook {
        hook.0.notify_one();
        hook.1.notified().await;
    }
}
