//! SASE gate: Penguin (the whole app and every MCP tool) is usable only while
//! the company intranet is reachable through Aliyun SASE. See machine.rs for
//! the rules and probe.rs for what "reachable" means. The decision is also
//! written to `~/.penguin/gate-state.json` (0600) for the MCP server.
//!
//! Nothing is preset: the owner adds the SASE ranges (Settings › SASE). Until one is saved the gate has nothing to
//! check against and stays open (`is_set_up`).
//!
//! Penguin never controls SASE: it can only open the SASE app.
pub(crate) mod machine;
pub(crate) mod probe;

#[cfg(test)]
mod tests;

use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use machine::{Machine, Phase};
use probe::{Cidr, TargetResult};

pub(crate) const ROUND_EVERY: Duration = Duration::from_secs(5);
/// How long a call waits for the gate's decision while it is still checking (start, wake), instead of refusing.
const DECISION_WAIT: Duration = Duration::from_secs(15);
const CONFIG_KEY: &str = "sase-gate:config";
const CONFIG_MAC_KEY: &str = "sase-gate:config:mac";
pub(crate) const SASE_BUNDLE_ID: &str = "com.aliyun.security.sase";

/// The owner's config; the default is empty (nothing preset).
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Config {
    /// SASE address ranges (CIDR). A target counts only at an address inside them. None: the gate is not set up.
    pub ranges: Vec<String>,
    /// Extra hosts or URLs to probe besides the configured Vault / Argo CD / Jenkins servers.
    pub extra_targets: Vec<String>,
}

/// The ranges and the extra (host, port) targets of a valid config.
pub(crate) type Plan = (Vec<Cidr>, Vec<(String, u16)>);

impl Config {
    pub(crate) fn validate(&self) -> Result<Plan, String> {
        if self.ranges.len() > 16 {
            return Err("at most 16 SASE ranges".into());
        }
        if self.extra_targets.len() > 32 {
            return Err("at most 32 extra targets".into());
        }
        let ranges = self.ranges.iter().map(|r| Cidr::parse(r)).collect::<Result<Vec<_>, _>>()?;
        let targets = self.extra_targets.iter().map(|t| probe::parse_target(t)).collect::<Result<Vec<_>, _>>()?;
        Ok((ranges, targets))
    }
}

struct State {
    machine: Machine,
    last: Vec<TargetResult>,
    last_round_at: Option<SystemTime>,
    sase_running: Option<bool>,
}

fn state() -> &'static Mutex<State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(|| Mutex::new(State { machine: Machine::new(Instant::now()), last: Vec::new(), last_round_at: None, sase_running: None }))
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

/// Changed on every decision published (each round, an override): calls waiting for one look again.
fn decisions() -> &'static tokio::sync::watch::Sender<()> {
    static D: OnceLock<tokio::sync::watch::Sender<()>> = OnceLock::new();
    D.get_or_init(|| tokio::sync::watch::channel(()).0)
}

/// Other modules (Sites) add the Vault / Argo CD / Jenkins addresses the owner configured.
pub(crate) type TargetProvider = fn() -> Vec<String>;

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

#[cfg(test)]
static FORCED: std::sync::atomic::AtomicU8 = std::sync::atomic::AtomicU8::new(0);

/// Tests decide the gate (1 = open, 2 = blocked, 0 = the real machine).
#[cfg(test)]
pub(crate) fn force_for_tests(open: Option<bool>) {
    FORCED.store(match open { None => 0, Some(true) => 1, Some(false) => 2 }, std::sync::atomic::Ordering::SeqCst);
}

/// May the app and AI calls run now? The Lark sign-in is asked first (design §3.1: login, then SASE), so every caller
/// of this gate (the AI bridge, Grafana push, the bots' @ commands and listeners) also stops while Penguin is locked.
pub(crate) fn is_open() -> bool {
    // 使用须知 comes right after the sign-in, before SASE.
    if !crate::lark_login::lets_in() || !crate::terms::accepted() {
        return false;
    }
    #[cfg(test)]
    match FORCED.load(std::sync::atomic::Ordering::SeqCst) {
        1 => return true,
        2 => return false,
        _ => {}
    }
    state().lock().unwrap_or_else(|e| e.into_inner()).machine.is_open(Instant::now())
}

pub(crate) fn phase() -> Phase {
    state().lock().unwrap_or_else(|e| e.into_inner()).machine.phase
}

/// Closed only because no round has decided since the start or a wake.
fn undecided() -> bool {
    #[cfg(test)]
    if FORCED.load(std::sync::atomic::Ordering::SeqCst) != 0 {
        return false;
    }
    let s = state().lock().unwrap_or_else(|e| e.into_inner());
    s.machine.phase == Phase::Checking && !s.machine.is_open(Instant::now())
}

/// For other modules' commands: refuse while the gate is closed. While it is only still checking (start, wake),
/// the call waits for the gate's decision (at most `DECISION_WAIT`) and the poller runs a round now. Code that must
/// answer at once (a Lark card click is answered on its connection within 3 s) asks `is_open` instead.
pub(crate) async fn ensure_open() -> Result<(), String> {
    ensure_open_within(DECISION_WAIT).await
}

async fn ensure_open_within(bound: Duration) -> Result<(), String> {
    if !crate::lark_login::ensure_in().await {
        return Err("请先在 Penguin 里用 Lark 登录 / Sign in with Lark in Penguin first".into());
    }
    if !crate::terms::accepted() {
        return Err("请先在 Penguin 里阅读并同意使用须知 / Read and accept the terms of use in Penguin first".into());
    }
    let mut decided = decisions().subscribe();
    if undecided() {
        wakeup().notify_one();
        let _ = tokio::time::timeout(bound, async {
            while undecided() && decided.changed().await.is_ok() {}
        })
        .await;
    }
    if is_open() {
        Ok(())
    } else {
        Err("请先连接 SASE / Connect SASE first".into())
    }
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

#[derive(Serialize, Debug, Clone)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    pub phase: Phase,
    pub open: bool,
    pub failures: u32,
    pub override_until: Option<i64>,
    pub override_available_at: Option<i64>,
    pub last_round_at: Option<i64>,
    pub sase_running: Option<bool>,
    pub targets: Vec<TargetResult>,
    pub round_every_seconds: u64,
    /// The recent rounds, oldest first: when (wall clock, ms) and whether the intranet answered.
    pub timeline: Vec<RoundSeen>,
}

#[derive(Serialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct RoundSeen {
    pub at: i64,
    pub ok: bool,
}

fn status_of(s: &State) -> Status {
    let now = Instant::now();
    Status {
        phase: s.machine.phase,
        open: s.machine.is_open(now),
        failures: s.machine.failures,
        override_until: s.machine.override_until.filter(|u| *u > now).map(wall),
        override_available_at: s.machine.override_available_at().map(wall),
        last_round_at: s.last_round_at.map(ms),
        sase_running: s.sase_running,
        targets: s.last.clone(),
        round_every_seconds: ROUND_EVERY.as_secs(),
        timeline: s.machine.timeline.iter().map(|round| RoundSeen { at: wall(round.at), ok: round.ok }).collect(),
    }
}

pub(crate) fn status() -> Status {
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
            // A config written outside Penguin (no valid MAC) is ignored, and `is_set_up` fails closed on it.
            let mac = crate::db::app_value_get_internal(CONFIG_MAC_KEY.into()).ok().flatten().unwrap_or_default();
            let ok = crate::ai_bridge::integrity::verify(CONFIG_KEY, &[raw], &mac);
            if !ok {
                eprintln!("sase gate: the stored gate config was not written by Penguin; nothing opens the gate until it is saved again");
            }
            ok
        })
        .and_then(|raw| serde_json::from_str::<Config>(&raw).ok())
        .filter(|c| c.validate().is_ok())
}

/// Whether the gate checks anything: the owner saved a SASE range. A stored config Penguin cannot use (unsigned,
/// damaged) counts as set up, with no range nothing can satisfy (fail closed), until the owner saves it again.
/// shortcut: a process that deletes both config rows turns the gate off, like deleting any signed row puts its
/// default back (ai_bridge/integrity.rs: the boundary is the OS user); upgrade with a keychain marker if that matters.
pub(crate) fn is_set_up(config: &Config) -> bool {
    #[cfg(test)]
    return !config.ranges.is_empty();
    #[cfg(not(test))]
    {
        !config.ranges.is_empty() || (crate::db::app_value_get_internal(CONFIG_KEY.into()).ok().flatten().is_some() && stored_config().is_none())
    }
}

/// 导入全部设置 with no gate config in the file: back to the empty default (not set up).
pub(crate) fn clear_config() -> Result<(), String> {
    crate::db::app_value_delete_internal(CONFIG_MAC_KEY.into())?;
    crate::db::app_value_delete_internal(CONFIG_KEY.into())?;
    owner_log("修改 SASE 检查目标", "SASE gate config reset to the default by the owner (settings import)");
    wakeup().notify_one();
    Ok(())
}

/// The configured ranges and every target: extra, and the servers other modules report (all the owner's).
pub(crate) fn plan(config: &Config) -> Plan {
    let (ranges, mut all) = config.validate().unwrap_or_default();
    let provided: Vec<String> = providers().lock().unwrap_or_else(|e| e.into_inner()).iter().flat_map(|p| p()).collect();
    all.extend(provided.iter().filter_map(|t| probe::parse_target(t).ok()));
    let mut seen = std::collections::HashSet::new();
    all.retain(|t| seen.insert(t.clone()));
    all.truncate(48);
    (ranges, all)
}

fn sase_process_running() -> Option<bool> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/pgrep")
            .args(["-f", "/Applications/SASE.app/"])
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .status()
            .ok()
            .map(|s| s.success())
    }
    #[cfg(not(target_os = "macos"))]
    None
}

/// Writes `~/.penguin/gate-state.json` (0600, atomic) for the MCP server.
#[cfg(unix)]
pub(crate) fn write_state_file(dir: &std::path::Path, status: &Status, set_up: bool, ranges: &[Cidr], targets: &[(String, u16)]) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    let body = serde_json::json!({
        "version": 1,
        "phase": status.phase,
        "open": status.open,
        "overrideUntil": status.override_until,
        "setUp": set_up,
        "updatedAt": ms(SystemTime::now()),
        "ranges": ranges.iter().map(|r| r.to_string()).collect::<Vec<_>>(),
        "targets": targets.iter().map(|(h, p)| format!("{h}:{p}")).collect::<Vec<_>>(),
        "pid": std::process::id(),
    });
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("gate-state.json");
    let tmp = dir.join(format!("gate-state.json.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    file.write_all(body.to_string().as_bytes()).map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// One round for `config`: the probe results and whether it passed. Not set up: nothing is probed and it passes.
pub(crate) async fn decide(config: &Config, set_up: bool) -> (Plan, Vec<TargetResult>, bool) {
    let (ranges, targets) = plan(config);
    if !set_up {
        return ((ranges, targets), Vec::new(), true);
    }
    let results = probe::round(&targets, &ranges).await;
    let ok = results.iter().any(|r| r.ok);
    ((ranges, targets), results, ok)
}

async fn run_round() -> Status {
    let config = read_config();
    let set_up = is_set_up(&config);
    let ((ranges, targets), results, ok) = decide(&config, set_up).await;
    let running = tokio::task::spawn_blocking(sase_process_running).await.ok().flatten();
    let status = {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        s.machine.on_round(Instant::now(), ok);
        s.last = results;
        s.last_round_at = Some(SystemTime::now());
        s.sase_running = running;
        status_of(&s)
    };
    publish(&status, set_up, &ranges, &targets);
    status
}

fn publish(status: &Status, set_up: bool, ranges: &[Cidr], targets: &[(String, u16)]) {
    #[cfg(unix)]
    if let Some(dir) = crate::app_paths::home_dir().map(|h| h.join(".penguin")) {
        if let Err(e) = write_state_file(&dir, status, set_up, ranges, targets) {
            eprintln!("sase gate: cannot write gate-state.json: {e}");
        }
    }
    let l = listener().read().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(l) = l {
        l(status);
    }
    decisions().send_replace(());
}

/// Starts the poller once.
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    static STARTED: std::sync::Once = std::sync::Once::new();
    STARTED.call_once(|| {
        let emitter = app.clone();
        *listener().write().unwrap_or_else(|e| e.into_inner()) = Some(Arc::new(move |status: &Status| {
            use tauri::Emitter;
            let _ = emitter.emit("sase-gate", status);
        }));
        tauri::async_runtime::spawn(poll());
    });
}

/// Rounds every 5 s, and at once when asked (a config change, a call waiting for a decision); a sleep gap starts
/// the wake grace.
async fn poll() {
    let mut last_mono = Instant::now();
    let mut last_wall = SystemTime::now();
    loop {
        // The monotonic clock stops during sleep; the wall clock does not.
        let mono = last_mono.elapsed();
        let wall_gap = SystemTime::now().duration_since(last_wall).unwrap_or_default();
        if wall_gap > mono + Duration::from_secs(3) {
            state().lock().unwrap_or_else(|e| e.into_inner()).machine.on_wake(Instant::now());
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
        tool: "sase_gate".into(),
        capability: "gate.override".into(),
        site: None,
        env: None,
        title: title.into(),
        target: "SASE gate".into(),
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
        eprintln!("sase gate: log write failed: {e}");
    }
}

// --- commands ----------------------------------------------------------------------------

/// The gate's state; the first call also starts the gate and the AI bridge.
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

/// "Use anyway (this time)": after 8 s blocked, up to 4 h, this launch only. Logged.
#[tauri::command]
pub(crate) fn sase_gate_override() -> Result<Status, String> {
    let status = {
        let mut s = state().lock().unwrap_or_else(|e| e.into_inner());
        s.machine.try_override(Instant::now())?;
        status_of(&s)
    };
    owner_log("仍要使用（本次）", "SASE gate overridden by the owner for up to 4 hours");
    let config = read_config();
    let (ranges, targets) = plan(&config);
    publish(&status, is_set_up(&config), &ranges, &targets);
    Ok(status)
}

/// "Open SASE": the app only, never its connect button.
#[tauri::command]
pub(crate) fn sase_gate_open_sase() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open")
            .args(["-b", SASE_BUNDLE_ID])
            .status()
            .map_err(|e| e.to_string())?;
        if status.success() {
            return Ok(());
        }
        Err("SASE is not installed (/Applications/SASE.app)".into())
    }
    #[cfg(not(target_os = "macos"))]
    Err("SASE can be opened from Penguin on macOS only".into())
}

#[tauri::command]
pub(crate) fn sase_gate_config_get() -> Config {
    read_config()
}

#[tauri::command]
pub(crate) fn sase_gate_config_set(config: Config) -> Result<Config, String> {
    config.validate()?;
    let raw = serde_json::to_string(&config).map_err(|e| e.to_string())?;
    let mac = crate::ai_bridge::integrity::sign(CONFIG_KEY, &[&raw])?;
    crate::db::app_value_set_internal(CONFIG_MAC_KEY.into(), mac)?;
    crate::db::app_value_set_internal(CONFIG_KEY.into(), raw)?;
    owner_log("修改 SASE 检查目标", "SASE gate ranges or targets changed by the owner");
    wakeup().notify_one();
    Ok(config)
}

/// "Copy diagnostics": every target's DNS, TCP and HTTP result, the route to
/// the first address, the SASE process, and the recent timeline. No secrets.
#[tauri::command]
pub(crate) async fn sase_gate_diagnostics() -> String {
    let config = read_config();
    let set_up = is_set_up(&config);
    let (ranges, targets) = plan(&config);
    // Probed even when the gate is not set up: what the owner wants to see.
    let results = probe::round(&targets, &ranges).await;
    let mut out = String::new();
    let now = SystemTime::now();
    out.push_str(&format!("Penguin {} SASE diagnostics, {} ms since epoch\n", env!("CARGO_PKG_VERSION"), ms(now)));
    out.push_str("rule: connected = a TCP connection to any target at an address inside a SASE range (DNS through the system resolver)\n");
    if !set_up {
        out.push_str("not set up: no SASE range saved, so the gate checks nothing and stays open\n");
    }
    out.push_str(&format!("SASE ranges (a target counts only inside them): {}\n", ranges.iter().map(|r| r.to_string()).collect::<Vec<_>>().join(", ")));
    out.push_str(&format!("SASE process running: {:?}\n", tokio::task::spawn_blocking(sase_process_running).await.ok().flatten()));
    let client = reqwest::Client::builder().timeout(Duration::from_secs(3)).redirect(reqwest::redirect::Policy::none()).build().ok();
    for r in &results {
        out.push_str(&format!("\n[{}] {}\n", if r.ok { "ok" } else { "fail" }, r.target));
        match &r.dns {
            Ok(ips) => out.push_str(&format!("  dns: {}\n", ips.join(", "))),
            Err(e) => out.push_str(&format!("  dns: {e}\n")),
        }
        for a in &r.addrs {
            out.push_str(&format!("  tcp {} ({}): {}\n", a.addr, if a.in_range { "inside SASE range" } else { "outside SASE range" }, a.tcp));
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
    out.push_str(&format!("\nphase: {:?}, failures in a row: {}\n", s.machine.phase, s.machine.failures));
    let now_i = Instant::now();
    out.push_str("recent rounds (seconds ago: result):\n");
    for round in s.machine.timeline.iter().rev().take(20) {
        out.push_str(&format!("  {}s: {}\n", now_i.duration_since(round.at).as_secs(), if round.ok { "ok" } else { "fail" }));
    }
    crate::ai_bridge::redact::scrub_all(&out)
}
