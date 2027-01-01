//! Network check: every 5 s each configured intranet address is probed; an address is down after 3 failed rounds
//! in a row. Nothing is blocked globally: the AI bridge refuses only a tool of a down service (`refusal`). Nothing
//! preset: addresses come from 连接与凭据 and the owner's extras. See machine.rs for the rules and probe.rs for what
//! "reachable" means.
//!
//! `is_open` / `ensure_open` keep their names for their callers: they are the app gate (sign-in, terms) only.
pub(crate) mod machine;
pub(crate) mod probe;

#[cfg(test)]
mod tests;

use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use machine::{Machine, Phase, FAILS_TO_BLOCK};
use probe::TargetResult;

pub(crate) const ROUND_EVERY: Duration = Duration::from_secs(5);
/// A round older than this is no basis for refusing an AI call.
pub(crate) const STALE_AFTER: Duration = Duration::from_secs(20);
pub(crate) const EVENT: &str = "network-check";
const CONFIG_KEY: &str = "sase-gate:config";
const CONFIG_MAC_KEY: &str = "sase-gate:config:mac";
/// Five minutes of rounds: what Settings draws as the recent history (diagnostics print the last 20).
const TIMELINE: usize = 60;
const MAX_PROBES: usize = 48;

/// The owner's config; the default is empty (nothing preset).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Config {
    /// Extra hosts or URLs to probe besides the configured Vault / Argo CD / Jenkins / Grafana addresses (≤ 32).
    #[serde(default)]
    pub extra_targets: Vec<String>,
    /// Read and ignored: configs and export files from builds with SASE ranges (≤ 2.0.x). Never written, never used.
    #[serde(default, skip_serializing, rename = "ranges")]
    pub legacy_ranges: Vec<String>,
}

impl Config {
    pub(crate) fn validate(&self) -> Result<Vec<(String, u16)>, String> {
        if self.extra_targets.len() > 32 {
            return Err("at most 32 extra targets".into());
        }
        self.extra_targets.iter().map(|t| probe::parse_target(t)).collect()
    }
}

/// What another module reports to check (Sites: every Vault / Argo CD address per site × env, Jenkins, Grafana).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Planned {
    pub module: &'static str,
    pub site: Option<String>,
    pub env: Option<String>,
    pub url: String,
}

/// One row of the table: a module × place and the address it uses. Several rows may share one target (probed once).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Row {
    pub module: &'static str,
    pub site: Option<String>,
    pub env: Option<String>,
    pub extra: Option<String>,
    pub target: String,
}

struct TargetState {
    machine: Machine,
    last: Option<TargetResult>,
    checked_at: Option<SystemTime>,
}

#[derive(Default)]
pub(crate) struct State {
    rows: Vec<Row>,
    targets: HashMap<String, TargetState>,
    timeline: VecDeque<RoundSeen>,
    last_round_at: Option<SystemTime>,
    /// 仍然打开 pressed on a row's card, for that outage (its down_since). In memory only: gone on restart.
    opened: Vec<Opened>,
}

struct Opened {
    module: &'static str,
    site: Option<String>,
    env: Option<String>,
    down_since: Instant,
}

impl Opened {
    fn is(&self, row: &Row) -> bool {
        self.module == row.module && self.site == row.site && self.env == row.env
    }
}

/// The outage the user opened anyway is still on: the row's target is down since the same moment.
fn opened_now(opened: &[Opened], row: &Row, target: Option<&TargetState>) -> bool {
    target.filter(|t| t.machine.phase == Phase::Down).and_then(|t| t.machine.down_since).is_some_and(|d| opened.iter().any(|o| o.is(row) && o.down_since == d))
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default)
}

type Listener = Arc<dyn Fn(&Status) + Send + Sync>;

fn listener() -> &'static RwLock<Option<Listener>> {
    static L: OnceLock<RwLock<Option<Listener>>> = OnceLock::new();
    L.get_or_init(|| RwLock::new(None))
}

fn wakeup() -> &'static tokio::sync::Notify {
    static N: OnceLock<tokio::sync::Notify> = OnceLock::new();
    N.get_or_init(tokio::sync::Notify::new)
}

/// Other modules (Sites) add the Vault / Argo CD / Jenkins / Grafana addresses the owner configured.
pub(crate) type TargetProvider = fn() -> Vec<Planned>;

fn providers() -> &'static Mutex<Vec<TargetProvider>> {
    static P: OnceLock<Mutex<Vec<TargetProvider>>> = OnceLock::new();
    P.get_or_init(Default::default)
}

pub(crate) fn add_target_provider(provider: TargetProvider) {
    let mut list = providers().lock().unwrap_or_else(|e| e.into_inner());
    if !list.iter().any(|p| *p as usize == provider as usize) {
        list.push(provider);
    }
}

/// May the app and AI calls run now? The app gate only: the Lark sign-in, then 使用须知. The network never blocks
/// the app (each AI tool of a down service is refused on its own, `refusal`).
pub(crate) fn is_open() -> bool {
    crate::lark_login::lets_in() && crate::terms::accepted()
}

/// For other modules' commands: refuse while the app gate (sign-in, terms) is closed.
pub(crate) async fn ensure_open() -> Result<(), String> {
    if !crate::lark_login::ensure_in().await {
        return Err("请先在 Penguin 里用 Lark 登录 / Sign in with Lark in Penguin first".into());
    }
    if !crate::terms::accepted() {
        return Err("请先在 Penguin 里阅读并同意使用须知 / Read and accept the terms of use in Penguin first".into());
    }
    Ok(())
}

fn ms(t: SystemTime) -> i64 {
    t.duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

/// An `Instant` (past or future) as wall-clock milliseconds.
fn wall(at: Instant) -> i64 {
    let now_i = Instant::now();
    let now_s = SystemTime::now();
    let t = if at >= now_i { now_s + (at - now_i) } else { now_s - (now_i - at) };
    ms(t)
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Check {
    /// "vault" | "argocd" | "jenkins" | "grafana" | "platform" | "extra"
    pub module: &'static str,
    /// None: one for every site (Jenkins, Grafana, extra).
    pub site: Option<String>,
    pub env: Option<String>,
    /// module "extra": the config entry as typed.
    pub extra: Option<String>,
    /// "host:port"
    pub target: String,
    pub state: Phase,
    /// The last round's own result; None before the first round.
    pub ok: Option<bool>,
    pub latency_ms: Option<u64>,
    /// Why the last round failed.
    pub reason: Option<probe::Reason>,
    /// Failed rounds in a row.
    pub fails: u32,
    /// Wall ms it turned down (Some only while down).
    pub down_since: Option<i64>,
    /// Wall ms of its last round.
    pub checked_at: Option<i64>,
    /// The user pressed 仍然打开 for this outage: the AI is not refused for this row until it answers or a new outage starts.
    pub opened_anyway: bool,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoundSeen {
    pub at: i64,
    /// up == total
    pub ok: bool,
    /// Rows whose result was ok that round.
    pub up: u32,
    pub total: u32,
}

#[derive(Serialize, Debug, Clone, PartialEq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    pub last_round_at: Option<i64>,
    pub round_every_seconds: u64,
    pub fails_to_down: u32,
    /// Rows with state == up.
    pub up: u32,
    /// Rows.
    pub total: u32,
    /// In `plan` order.
    pub checks: Vec<Check>,
    /// Oldest first.
    pub timeline: Vec<RoundSeen>,
}

fn status_of(s: &State) -> Status {
    let checks: Vec<Check> = s
        .rows
        .iter()
        .map(|row| {
            let t = s.targets.get(&row.target);
            let last = t.and_then(|t| t.last.as_ref());
            let state = t.map_or(Phase::Checking, |t| t.machine.phase);
            Check {
                module: row.module,
                site: row.site.clone(),
                env: row.env.clone(),
                extra: row.extra.clone(),
                target: row.target.clone(),
                state,
                ok: last.map(|l| l.ok),
                latency_ms: last.and_then(|l| l.latency_ms),
                reason: last.and_then(|l| l.reason.clone()),
                fails: t.map_or(0, |t| t.machine.failures),
                down_since: t.filter(|_| state == Phase::Down).and_then(|t| t.machine.down_since).map(wall),
                checked_at: t.and_then(|t| t.checked_at).map(ms),
                opened_anyway: opened_now(&s.opened, row, t),
            }
        })
        .collect();
    Status {
        last_round_at: s.last_round_at.map(ms),
        round_every_seconds: ROUND_EVERY.as_secs(),
        fails_to_down: FAILS_TO_BLOCK,
        up: checks.iter().filter(|c| c.state == Phase::Up).count() as u32,
        total: checks.len() as u32,
        checks,
        timeline: s.timeline.iter().cloned().collect(),
    }
}

pub(crate) fn status() -> Status {
    #[cfg(test)]
    if let Some(forced) = FORCED.with(|f| f.borrow().clone()) {
        return forced;
    }
    status_of(&state().lock().unwrap_or_else(|e| e.into_inner()))
}

pub(crate) fn read_config() -> Config {
    #[cfg(test)]
    return Config::default();
    #[cfg(not(test))]
    stored_config().unwrap_or_default()
}

/// The stored config signed again (the integrity key was replaced): `sign` is the new key's MAC.
#[cfg(not(test))]
pub(crate) fn sign_config_again(sign: impl Fn(&str, &[&str]) -> String) -> Result<(), String> {
    match crate::db::app_value_get_internal(CONFIG_KEY.into())? {
        Some(raw) => crate::db::app_value_set_internal(CONFIG_MAC_KEY.into(), sign(CONFIG_KEY, &[&raw])),
        None => Ok(()),
    }
}

/// The config the owner saved, if one is stored and signed by Penguin (none: the empty default applies).
pub(crate) fn stored_config() -> Option<Config> {
    crate::db::app_value_get_internal(CONFIG_KEY.into())
        .ok()
        .flatten()
        .filter(|raw| {
            // A config written outside Penguin (no valid MAC) is ignored: only the configured addresses are checked.
            let mac = crate::db::app_value_get_internal(CONFIG_MAC_KEY.into()).ok().flatten().unwrap_or_default();
            let ok = crate::ai_bridge::integrity::verify(CONFIG_KEY, &[raw], &mac);
            if !ok {
                eprintln!("network check: the stored config was not written by Penguin; its extra addresses are ignored until it is saved again");
            }
            ok
        })
        .and_then(|raw| serde_json::from_str::<Config>(&raw).ok())
        .filter(|c| c.validate().is_ok())
}

/// 导入全部设置 with no network check config in the file: back to the empty default.
pub(crate) fn clear_config() -> Result<(), String> {
    crate::db::app_value_delete_internal(CONFIG_MAC_KEY.into())?;
    crate::db::app_value_delete_internal(CONFIG_KEY.into())?;
    owner_log("修改网络检查地址", "network check extra targets reset to the default by the owner (settings import)");
    wakeup().notify_one();
    Ok(())
}

/// Rows (providers first, in their order, then the extras) and the distinct (host, port) to probe, at most 48
/// (rows of a cut target are dropped). Unparsable URLs are skipped.
pub(crate) fn plan(config: &Config) -> (Vec<Row>, Vec<(String, u16)>) {
    let provided: Vec<Planned> = providers().lock().unwrap_or_else(|e| e.into_inner()).iter().flat_map(|p| p()).collect();
    plan_from(provided, config)
}

pub(crate) fn plan_from(provided: Vec<Planned>, config: &Config) -> (Vec<Row>, Vec<(String, u16)>) {
    let mut rows = Vec::new();
    let mut parsed = Vec::new();
    for p in provided {
        if let Ok(hp) = probe::parse_target(&p.url) {
            rows.push(Row { module: p.module, site: p.site, env: p.env, extra: None, target: format!("{}:{}", hp.0, hp.1) });
            parsed.push(hp);
        }
    }
    for text in &config.extra_targets {
        if let Ok(hp) = probe::parse_target(text) {
            rows.push(Row { module: "extra", site: None, env: None, extra: Some(text.clone()), target: format!("{}:{}", hp.0, hp.1) });
            parsed.push(hp);
        }
    }
    let mut kept = HashSet::new();
    let mut probes = Vec::new();
    for (row, hp) in rows.iter().zip(parsed) {
        if !kept.contains(&row.target) && probes.len() < MAX_PROBES {
            kept.insert(row.target.clone());
            probes.push(hp);
        }
    }
    rows.retain(|r| kept.contains(&r.target));
    (rows, probes)
}

/// A round's results landing in the state, as `run_round` records them after probing.
pub(crate) fn land(s: &mut State, rows: Vec<Row>, results: Vec<TargetResult>, now: Instant, at: SystemTime) -> Status {
    let probed: HashSet<&str> = results.iter().map(|r| r.target.as_str()).collect();
    s.targets.retain(|k, _| probed.contains(k.as_str()));
    let up = rows.iter().filter(|row| results.iter().any(|r| r.target == row.target && r.ok)).count() as u32;
    let total = rows.len() as u32;
    for result in results {
        let t = s.targets.entry(result.target.clone()).or_insert_with(|| TargetState { machine: Machine::new(now), last: None, checked_at: None });
        t.machine.on_round(now, result.ok);
        t.last = Some(result);
        t.checked_at = Some(at);
    }
    s.rows = rows;
    // An outage that ended (or a new one) ends its 仍然打开.
    s.opened.retain(|o| s.rows.iter().any(|r| o.is(r) && opened_now(std::slice::from_ref(o), r, s.targets.get(&r.target))));
    s.timeline.push_back(RoundSeen { at: ms(at), ok: up == total, up, total });
    while s.timeline.len() > TIMELINE {
        s.timeline.pop_front();
    }
    s.last_round_at = Some(at);
    status_of(s)
}

/// One round now: probe every address, land the results, tell the window. One round at a time (the poller, 再查一次
/// and the AI's recheck): a round asked while one runs waits for it, so results land and reach the window in order.
pub(crate) async fn run_round() -> Status {
    static ROUND: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ROUND.lock().await;
    let (rows, probes) = plan(&read_config());
    let results = probe::round(&probes).await;
    let status = land(&mut state().lock().unwrap_or_else(|e| e.into_inner()), rows, results, Instant::now(), SystemTime::now());
    publish(&status);
    status
}

fn publish(status: &Status) {
    let l = listener().read().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(l) = l {
        l(status);
    }
}

// --- the AI bridge's refusal -------------------------------------------------------------

#[cfg(test)]
thread_local! {
    static FORCED: std::cell::RefCell<Option<Status>> = const { std::cell::RefCell::new(None) };
}

/// Tests set the status `status` (and so `refusal` and network_status) reads instead of the live state (this thread only: a `#[tokio::test]` runs its
/// calls on its own thread, so parallel tests never see it).
#[cfg(test)]
pub(crate) fn force_status_for_tests(status: Option<Status>) {
    FORCED.with(|f| *f.borrow_mut() = status);
}

/// The MCP refusal: a Vault / Argo CD / Jenkins / Grafana tool (`tool`, when it is known) whose address for that
/// place is down now.
pub(crate) fn refusal(tool: Option<&str>, module: &str, site: Option<&str>, env: Option<&str>) -> Option<crate::ai_bridge::BridgeError> {
    refusal_at(crate::ops::app_places().as_ref(), &status(), ms(SystemTime::now()), tool, module, site, env)
}

/// `refusal_in` at `places`: a call that goes through the platform is reached at the platform's address, so that row
/// decides instead of the place's own (PLAN D13).
pub(crate) fn refusal_at(
    places: &dyn crate::ops::Places,
    status: &Status,
    now_ms: i64,
    tool: Option<&str>,
    module: &str,
    site: Option<&str>,
    env: Option<&str>,
) -> Option<crate::ai_bridge::BridgeError> {
    refusal_in(status, now_ms, crate::ops::platform::route::network_module(places, tool, module, site, env), site, env)
}

/// `platform`: asked only for a place that goes through it (`refusal`); no tool is of that module.
const CHECKED: [&str; 5] = ["vault", "argocd", "jenkins", "grafana", "platform"];

/// Rows of `module` whose site/env match (a row with site None matches any site; an asked site/env None matches any
/// row; ASCII case-insensitive). Refuse only when that set is non-empty and every row is down and not opened anyway, and
/// the last round is fresh: missing or stale data never refuses.
pub(crate) fn refusal_in(status: &Status, now_ms: i64, module: &str, site: Option<&str>, env: Option<&str>) -> Option<crate::ai_bridge::BridgeError> {
    if !CHECKED.contains(&module) {
        return None;
    }
    let last = status.last_round_at?;
    if now_ms - last > STALE_AFTER.as_millis() as i64 {
        return None;
    }
    let same = |row: &Option<String>, asked: Option<&str>| match (row, asked) {
        (Some(row), Some(asked)) => row.eq_ignore_ascii_case(asked),
        _ => true,
    };
    let rows: Vec<&Check> = status.checks.iter().filter(|c| c.module == module && same(&c.site, site) && same(&c.env, env)).collect();
    if rows.is_empty() || !rows.iter().all(|c| c.state == Phase::Down && !c.opened_anyway) {
        return None;
    }
    Some(down_error(rows[0]))
}

fn label(module: &str) -> &'static str {
    match module {
        "vault" => "Vault",
        "argocd" => "Argo CD",
        "jenkins" => "Jenkins",
        "grafana" => "Grafana",
        "platform" => "平台",
        _ => "其他地址",
    }
}

fn label_en(module: &str) -> &'static str {
    match module {
        "extra" => "Other address",
        "platform" => "Platform",
        other => label(other),
    }
}

fn place(check: &Check) -> Option<String> {
    let site = check.site.as_deref()?;
    Some(match check.env.as_deref() {
        Some(env) => format!("{site} · {env}"),
        None => site.to_string(),
    })
}

/// NETWORK_DOWN for one check: which service, where, and why.
pub(crate) fn down_error(check: &Check) -> crate::ai_bridge::BridgeError {
    let (zh_place, en_place) = match place(check) {
        Some(p) => (format!("（{p}）"), format!(" ({p})")),
        None => (" ".to_string(), String::new()),
    };
    let (zh_reason, en_reason) = match &check.reason {
        Some(r) => (r.zh(), r.en()),
        None => ("没有回应".to_string(), "no answer".to_string()),
    };
    crate::ai_bridge::BridgeError::new(
        "NETWORK_DOWN",
        format!("{}{zh_place}现在连不上：{zh_reason}。其他工具照常可用；用 network_status（recheck: true）可以让 Penguin 马上再查一次。如果检查有误（服务其实连得上），请用户在 Penguin 里点「仍然打开（检查可能有误）」：这次断开期间页面打开，你的调用也不再被拦。", label(check.module)),
        format!("{}{en_place} cannot be reached right now: {en_reason}. Other tools still work; network_status with recheck: true makes Penguin check again now. If the check is wrong (the service does answer), the user can press \"Open anyway (the check may be wrong)\" in Penguin: for this outage that opens the page and lets your calls through too.", label_en(check.module)),
        true,
    )
}

/// What network_status answers.
pub(crate) fn tool_view(status: &Status, rechecked: bool) -> Value {
    let checks: Vec<Value> = status
        .checks
        .iter()
        .map(|c| {
            json!({
                "module": c.module,
                "label": label(c.module),
                "site": c.site,
                "env": c.env,
                "target": c.target,
                "state": c.state,
                "reason": c.reason.as_ref().map(probe::Reason::zh),
                "reasonEn": c.reason.as_ref().map(probe::Reason::en),
                "latencyMs": c.latency_ms,
                "checkedAt": c.checked_at,
                "openedAnyway": c.opened_anyway,
            })
        })
        .collect();
    json!({
        "summary": format!("{}/{} 连得上", status.up, status.total),
        "up": status.up,
        "total": status.total,
        "rechecked": rechecked,
        "lastRoundAt": status.last_round_at,
        "roundEverySeconds": status.round_every_seconds,
        "failsToDown": status.fails_to_down,
        "checks": checks,
        "notChecked": "SLS 日志和 Pulsar 不在这里检查 / SLS logs and Pulsar are not checked here",
    })
}

// --- the poller ----------------------------------------------------------------------------

/// Starts the poller once.
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        // Older builds wrote the gate's state here for their MCP server; nothing reads it now.
        if let Some(home) = crate::app_paths::home_dir() {
            let _ = std::fs::remove_file(home.join(".penguin").join("gate-state.json"));
        }
        let emitter = app.clone();
        *listener().write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(move |status: &Status| {
            use tauri::Emitter;
            let _ = emitter.emit(EVENT, status);
        }));
        tauri::async_runtime::spawn(poll());
    });
}

/// Rounds every 5 s, and at once when asked (a config change); a sleep gap starts the wake grace.
async fn poll() {
    let mut last_mono = Instant::now();
    let mut last_wall = SystemTime::now();
    loop {
        // The monotonic clock stops during sleep; the wall clock does not.
        let mono = last_mono.elapsed();
        let wall_gap = SystemTime::now().duration_since(last_wall).unwrap_or_default();
        if wall_gap > mono + Duration::from_secs(3) {
            let now = Instant::now();
            for t in state().lock().unwrap_or_else(|e| e.into_inner()).targets.values_mut() {
                t.machine.on_wake(now);
            }
        }
        last_mono = Instant::now();
        last_wall = SystemTime::now();
        run_round().await;
        // shortcut: no network-change notification; the next 5 s round picks it up. Upgrade with SCNetworkReachability if 5 s is too slow.
        tokio::select! {
            _ = tokio::time::sleep(ROUND_EVERY) => {}
            _ = wakeup().notified() => {}
        }
    }
}

fn owner_log(title: &str, operation: &str) {
    let row = crate::ai_bridge::audit::Row {
        at: crate::ai_bridge::store::now_ms(),
        client: "Penguin (owner)".into(),
        tool: "network_check".into(),
        capability: "network.config".into(),
        site: None,
        env: None,
        title: title.into(),
        target: "网络检查".into(),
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
        eprintln!("network check: log write failed: {e}");
    }
}

// --- commands ----------------------------------------------------------------------------

/// The network check's state; the first call also starts the check and the AI bridge.
#[tauri::command]
pub(crate) fn sase_gate_status<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Status {
    crate::ai_bridge::start(app);
    status()
}

/// "Check again": one round now.
#[tauri::command]
pub(crate) async fn sase_gate_recheck() -> Status {
    run_round().await
}

#[tauri::command]
pub(crate) fn sase_gate_config_get() -> Config {
    read_config()
}

#[tauri::command]
pub(crate) fn sase_gate_config_set(config: Config) -> Result<Config, String> {
    config.validate()?;
    // Old files' ranges are read and dropped: never stored again.
    let config = Config { extra_targets: config.extra_targets, legacy_ranges: Vec::new() };
    let raw = serde_json::to_string(&config).map_err(|e| e.to_string())?;
    let mac = crate::ai_bridge::integrity::sign(CONFIG_KEY, &[&raw])?;
    crate::db::app_value_set_internal(CONFIG_MAC_KEY.into(), mac)?;
    crate::db::app_value_set_internal(CONFIG_KEY.into(), raw)?;
    owner_log("修改网络检查地址", "network check extra targets changed by the owner");
    wakeup().notify_one();
    Ok(config)
}

fn used_by(rows: &[Row], target: &str) -> String {
    rows.iter()
        .filter(|r| r.target == target)
        .map(|r| match (r.module, place_of_row(r)) {
            ("extra", _) => format!("extra {}", r.extra.as_deref().unwrap_or("")),
            (m, Some(p)) => format!("{} {p}", label(m)),
            (m, None) => label(m).to_string(),
        })
        .collect::<Vec<_>>()
        .join(", ")
}

fn place_of_row(r: &Row) -> Option<String> {
    let site = r.site.as_deref()?;
    Some(match r.env.as_deref() {
        Some(env) => format!("{site}·{env}"),
        None => site.to_string(),
    })
}

/// 仍然打开 on a row's 现在连不上 card: for this outage (`down_since`, the wall ms the window read) the AI is not
/// refused for that row either; it ends by itself when the row answers or a new outage starts. The owner's, never a
/// tool (aiForbiddenCommands). An outage that already ended changes nothing.
#[tauri::command]
pub(crate) fn sase_gate_open_anyway(module: String, site: Option<String>, env: Option<String>, down_since: i64) -> Status {
    let status = {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        open_anyway(&mut s, &module, site, env, down_since);
        status_of(&s)
    };
    publish(&status);
    status
}

pub(crate) fn open_anyway(s: &mut State, module: &str, site: Option<String>, env: Option<String>, down_since: i64) -> bool {
    let Some(row) = s.rows.iter().find(|r| r.module == module && r.site == site && r.env == env) else { return false };
    let Some(at) = s.targets.get(&row.target).filter(|t| t.machine.phase == Phase::Down).and_then(|t| t.machine.down_since) else { return false };
    // `wall` is worked out again on every read and may move by a millisecond; a new outage is at least a round apart.
    if (wall(at) - down_since).abs() > 1000 {
        return false;
    }
    let opened = Opened { module: row.module, site, env, down_since: at };
    s.opened.retain(|o| !o.is(row));
    s.opened.push(opened);
    true
}

/// "Copy diagnostics": every target's DNS, TCP and HTTP result, the route to the first address, each target's
/// state and the recent rounds. No secrets.
#[tauri::command]
pub(crate) async fn sase_gate_diagnostics() -> String {
    let (rows, probes) = plan(&read_config());
    let results = probe::round(&probes).await;
    let mut out = String::new();
    let now = ms(SystemTime::now());
    out.push_str(&format!("Penguin {} network check diagnostics, {now} ms since epoch\n", env!("CARGO_PKG_VERSION")));
    out.push_str(&format!("rule: reachable = DNS (system resolver) + a TCP connection by any route; down after {FAILS_TO_BLOCK} failed rounds in a row\n"));
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).redirect(reqwest::redirect::Policy::none()).build().ok();
    for r in &results {
        out.push_str(&format!("\n[{}] {} — used by: {}\n", if r.ok { "ok" } else { "fail" }, r.target, used_by(&rows, &r.target)));
        match &r.dns {
            Ok(ips) => out.push_str(&format!("  dns: {}\n", ips.join(", "))),
            Err(e) => out.push_str(&format!("  dns: {e}\n")),
        }
        for a in &r.addrs {
            out.push_str(&format!("  tcp {}: {} ({} ms)\n", a.addr, a.tcp, a.ms));
        }
        if let Some(client) = &client {
            let http = match client.get(format!("http://{}/", r.target)).send().await {
                Ok(resp) => format!("HTTP {}", resp.status().as_u16()),
                Err(e) => format!("error: {}", if e.is_timeout() { "timeout".to_string() } else { e.to_string() }),
            };
            out.push_str(&format!("  http: {http}\n"));
        }
        #[cfg(target_os = "macos")]
        if let Some(ip) = r.dns.as_ref().ok().and_then(|ips| ips.first()) {
            if let Ok(o) = std::process::Command::new("/sbin/route").args(["-n", "get", ip]).output() {
                let text = String::from_utf8_lossy(&o.stdout);
                let lines: Vec<&str> = text.lines().filter(|l| l.contains("interface") || l.contains("gateway")).collect();
                out.push_str(&format!("  route: {}\n", lines.join("; ").split_whitespace().collect::<Vec<_>>().join(" ")));
            }
        }
    }
    let s = state().lock().unwrap_or_else(|e| e.into_inner());
    out.push_str("\nstate (target: state, fails in a row):\n");
    let mut keys: Vec<&String> = s.targets.keys().collect();
    keys.sort();
    for key in keys {
        let m = &s.targets[key].machine;
        out.push_str(&format!("  {key}: {:?}, {}\n", m.phase, m.failures));
    }
    out.push_str("recent rounds (seconds ago: up/total):\n");
    for round in s.timeline.iter().rev().take(20) {
        out.push_str(&format!("  {}s: {}/{}\n", (now - round.at).max(0) / 1000, round.up, round.total));
    }
    crate::ai_bridge::redact::scrub_all(&out)
}
