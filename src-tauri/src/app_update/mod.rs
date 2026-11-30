//! 强制更新 (docs/upgrade/force-update-plan-2026-11-30.md): every release is required. The window checks
//! (src/lib/update-gate) and tells this module what it found; this module keeps the rule and the memory:
//! - a check that found a version strictly newer (SemVer, never "not equal") than this build requires it;
//! - a check that found nothing newer clears it (a withdrawn release lets everyone through again);
//! - a failed check changes nothing: never seen → not required (a GitHub hiccup must not lock everyone out),
//!   seen → still required, across restarts, until this build is at least that version.
//!
//! The requirement is kept in `~/.penguin/update-state.json` (0600, atomic), which the MCP reads too; while it holds,
//! every bridge call answers UPDATE_REQUIRED. Nothing here downloads, installs or restarts: only the person can, in
//! the window. Debug, fixture and test builds keep it off; a product build never does.
pub(crate) mod busy;
pub(crate) mod commands;
#[cfg(test)]
mod tests;

use std::path::Path;
use std::sync::{Mutex, OnceLock};

use semver::Version;
use serde::Deserialize;

const FILE: &str = "update-state.json";
/// What the window may say it is doing (shown to the AI by penguin_update_status).
const PHASES: &[&str] = &["idle", "checking", "required", "busy", "downloading", "installed", "failed"];

#[derive(Clone, Debug)]
pub(crate) struct State {
    current: Version,
    required: Option<Version>,
    phase: &'static str,
    downloaded: Option<u64>,
    total: Option<u64>,
    last_check_at: Option<i64>,
    last_check_ok: Option<bool>,
}

impl Default for State {
    fn default() -> Self {
        Self { current: Version::new(0, 0, 0), required: None, phase: "idle", downloaded: None, total: None, last_check_at: None, last_check_ok: None }
    }
}

/// A check's outcome, as the window reports it.
#[derive(Deserialize, Clone, Debug)]
#[serde(tag = "outcome", rename_all = "snake_case")]
pub(crate) enum Check {
    /// The feed offered this version (the updater offers only newer ones; it is compared again here).
    Found { version: String },
    /// The feed answered and offered nothing newer.
    None,
    /// No answer (offline, GitHub unreachable, a bad feed).
    Failed,
}

/// Whether this build checks at all: product builds only.
pub(crate) fn enabled() -> bool {
    !cfg!(any(debug_assertions, test, feature = "owned-fixture-db", feature = "packaged-e2e"))
}

/// SemVer precedence: build metadata never makes a version newer (as the window's and the MCP's `isNewer`).
fn newer(a: &Version, b: &Version) -> bool {
    a.cmp_precedence(b) == std::cmp::Ordering::Greater
}

fn blocks(enabled: bool, s: &State) -> bool {
    enabled && s.required.as_ref().is_some_and(|r| newer(r, &s.current))
}

fn apply_check(s: &mut State, check: &Check, now: i64) -> Result<(), String> {
    match check {
        Check::Found { version } => {
            let text = version.trim();
            let remote = Version::parse(text.strip_prefix('v').unwrap_or(text)).map_err(|e| format!("not a version: {e}"))?;
            s.required = newer(&remote, &s.current).then_some(remote);
        }
        Check::None => s.required = None,
        Check::Failed => {}
    }
    s.last_check_ok = Some(!matches!(check, Check::Failed));
    s.last_check_at = Some(now);
    if s.required.is_none() && s.phase != "checking" {
        s.phase = "idle";
    }
    Ok(())
}

fn apply_phase(s: &mut State, phase: &str, downloaded: Option<u64>, total: Option<u64>) -> Result<(), String> {
    let phase = PHASES.iter().copied().find(|p| *p == phase).ok_or_else(|| format!("unknown phase {phase:?}"))?;
    s.phase = phase;
    s.downloaded = downloaded;
    s.total = total;
    Ok(())
}

fn file_body(enabled: bool, s: &State, now: i64) -> serde_json::Value {
    serde_json::json!({
        "version": 1,
        "enabled": enabled,
        "current": s.current.to_string(),
        "required": s.required.as_ref().map(ToString::to_string),
        "phase": s.phase,
        "downloaded": s.downloaded,
        "total": s.total,
        "lastCheckAt": s.last_check_at,
        "lastCheckOk": s.last_check_ok,
        "updatedAt": now,
        "pid": std::process::id(),
    })
}

/// The remembered requirement from a private file of this user; anything else is "nothing remembered".
fn load(dir: &Path, current: Version) -> State {
    let mut s = State { current, ..State::default() };
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase")]
    struct Saved {
        version: u32,
        required: Option<String>,
        last_check_at: Option<i64>,
        last_check_ok: Option<bool>,
    }
    let path = dir.join(FILE);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let Ok(meta) = std::fs::symlink_metadata(&path) else { return s };
        // SAFETY: geteuid has no preconditions.
        if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return s;
        }
    }
    let Some(saved) = std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Saved>(&t).ok()) else { return s };
    if saved.version != 1 {
        return s;
    }
    s.required = saved.required.and_then(|r| Version::parse(&r).ok()).filter(|r| newer(r, &s.current));
    s.last_check_at = saved.last_check_at;
    s.last_check_ok = saved.last_check_ok;
    if s.required.is_some() {
        s.phase = "required";
    }
    s
}

#[cfg(unix)]
fn write_file(dir: &Path, body: &serde_json::Value) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE}.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    file.write_all(body.to_string().as_bytes()).map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(&tmp, dir.join(FILE)).map_err(|e| e.to_string())
}

// --- the running app's one state ------------------------------------------------------------

fn dir() -> Option<std::path::PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".penguin"))
}

fn cell() -> &'static Mutex<State> {
    static S: OnceLock<Mutex<State>> = OnceLock::new();
    S.get_or_init(|| Mutex::new(State::default()))
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    cell().lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |d| d.as_millis() as i64)
}

/// At launch, before any window asks: this build's version and what was remembered.
pub(crate) fn start(current: &str) {
    let current = Version::parse(current).unwrap_or_else(|_| Version::new(0, 0, 0));
    let loaded = match dir() {
        Some(d) if enabled() => load(&d, current.clone()),
        _ => State { current, ..State::default() },
    };
    let mut s = lock();
    *s = loaded;
    save(&s);
}

/// Writes the state for the MCP, while the caller holds the lock (two saves never interleave). Off builds write
/// `enabled: false` (the MCP lets everything through).
fn save(s: &State) {
    #[cfg(not(unix))]
    let _ = s;
    #[cfg(unix)]
    {
        let body = file_body(enabled(), s, now_ms());
        if let Some(d) = dir() {
            if let Err(e) = write_file(&d, &body) {
                eprintln!("app-update: cannot write {FILE}: {e}");
            }
        }
    }
}

#[cfg(test)]
thread_local! {
    /// Tests decide for this thread (Some(true) blocked); None: the real rule, which is off in tests.
    static FORCED: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

#[cfg(test)]
pub(crate) fn force_for_tests(blocked: Option<bool>) {
    FORCED.with(|f| f.set(blocked));
}

/// Whether every bridge call must answer UPDATE_REQUIRED now.
pub(crate) fn blocked() -> bool {
    #[cfg(test)]
    if let Some(forced) = FORCED.with(std::cell::Cell::get) {
        return forced;
    }
    blocks(enabled(), &lock())
}

/// What the window shows (the settings card, the gate on a cold start).
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    pub enabled: bool,
    pub current: String,
    pub required: Option<String>,
    pub blocked: bool,
    pub last_check_at: Option<i64>,
    pub last_check_ok: Option<bool>,
}

fn view_of(enabled: bool, s: &State) -> View {
    View {
        enabled,
        current: s.current.to_string(),
        required: s.required.as_ref().map(ToString::to_string),
        blocked: blocks(enabled, s),
        last_check_at: s.last_check_at,
        last_check_ok: s.last_check_ok,
    }
}

pub(crate) fn view() -> View {
    view_of(enabled(), &lock())
}

pub(crate) fn record_check(check: &Check) -> Result<View, String> {
    if enabled() {
        let mut s = lock();
        apply_check(&mut s, check, now_ms())?;
        save(&s);
    }
    Ok(view())
}

pub(crate) fn record_phase(phase: &str, downloaded: Option<u64>, total: Option<u64>) -> Result<(), String> {
    let mut s = lock();
    apply_phase(&mut s, phase, downloaded, total)?;
    if enabled() {
        save(&s);
    }
    Ok(())
}
