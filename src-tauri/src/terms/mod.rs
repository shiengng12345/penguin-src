//! 使用须知 (docs/upgrade/terms-and-mcp-intro-plan-2026-11-30.md): after the Lark sign-in and before SASE, the person
//! ticks the 8 items once per Lark account on this Mac. The record stays on this Mac only, in
//! `~/.penguin/terms-state.json` (0600, atomic): `{version: 1, users: {<open_id>: {termsVersion, acceptedAt, name,
//! appVersion}}}`. Accepted = the signed-in person has a record of `TERMS_VERSION`; raising it asks everyone again.
//! Until then the SASE gate's `is_open`/`ensure_open` stay closed (every bridge call answers TERMS_REQUIRED) and
//! login-state.json says `termsAccepted: false` for the MCP. Only the window accepts: no tool, and the command refuses
//! inside an AI call. Builds without the sign-in (fixture builds, unit tests) keep it off, as the sign-in does.
pub(crate) mod commands;
#[cfg(test)]
mod tests;

use std::collections::BTreeMap;
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use serde::{Deserialize, Serialize};

/// Raised only when the text changes in substance (then everyone ticks again).
pub(crate) const TERMS_VERSION: &str = "2026-12";
const FILE: &str = "terms-state.json";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Record {
    pub terms_version: String,
    pub accepted_at: i64,
    pub name: Option<String>,
    pub app_version: String,
}

type Users = BTreeMap<String, Record>;

#[derive(Serialize, Deserialize)]
struct Saved {
    version: u32,
    users: Users,
}

/// The records from a private regular file of this user; anything else is "nobody accepted".
fn load(dir: &Path) -> Users {
    let path = dir.join(FILE);
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        let Ok(meta) = std::fs::symlink_metadata(&path) else { return Users::new() };
        // SAFETY: geteuid has no preconditions.
        if !meta.is_file() || meta.mode() & 0o077 != 0 || meta.uid() != unsafe { libc::geteuid() } {
            return Users::new();
        }
    }
    std::fs::read_to_string(&path)
        .ok()
        .and_then(|t| serde_json::from_str::<Saved>(&t).ok())
        .filter(|s| s.version == 1)
        .map(|s| s.users)
        .unwrap_or_default()
}

#[cfg(unix)]
fn write_file(dir: &Path, users: &Users) -> Result<(), String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string(&Saved { version: 1, users: users.clone() }).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!("{FILE}.tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    let mut file = std::fs::OpenOptions::new().write(true).create_new(true).mode(0o600).open(&tmp).map_err(|e| e.to_string())?;
    file.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    drop(file);
    std::fs::rename(&tmp, dir.join(FILE)).map_err(|e| e.to_string())
}

#[cfg(not(unix))]
fn write_file(_dir: &Path, _users: &Users) -> Result<(), String> {
    Err("terms state is kept on macOS only".into())
}

/// This person's record, only if it is of the current version.
fn current<'a>(users: &'a Users, open_id: &str) -> Option<&'a Record> {
    users.get(open_id).filter(|r| r.terms_version == TERMS_VERSION)
}

/// Adds or replaces this person's record (other people's stay).
fn accept_into(users: &mut Users, open_id: &str, name: Option<String>, now: i64) -> Record {
    let record = Record { terms_version: TERMS_VERSION.into(), accepted_at: now, name, app_version: env!("CARGO_PKG_VERSION").into() };
    users.insert(open_id.to_owned(), record.clone());
    record
}

// --- the running app's one copy ---------------------------------------------------------------

fn dir() -> Option<std::path::PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".penguin"))
}

/// Read once, then kept (accept writes through it).
fn cache() -> std::sync::MutexGuard<'static, Option<Users>> {
    static C: OnceLock<Mutex<Option<Users>>> = OnceLock::new();
    C.get_or_init(|| Mutex::new(None)).lock().unwrap_or_else(|e| e.into_inner())
}

fn with_users<T>(f: impl FnOnce(&mut Users) -> T) -> T {
    let mut c = cache();
    let users = c.get_or_insert_with(|| dir().map(|d| load(&d)).unwrap_or_default());
    f(users)
}

/// Builds that carry no sign-in carry no terms either (tests decide through `force_for_tests`).
#[cfg_attr(test, allow(dead_code))]
fn enabled() -> bool {
    !cfg!(any(test, feature = "owned-fixture-db"))
}

#[cfg(test)]
thread_local! {
    /// 0: accepted (unit tests' default), 1: not accepted, 2: the real rule over the file.
    static FORCED: std::cell::Cell<u8> = const { std::cell::Cell::new(0) };
}

/// Tests decide for this thread (Some(true) accepted, Some(false) not, None the real rule).
#[cfg(test)]
pub(crate) fn force_for_tests(accepted: Option<bool>) {
    FORCED.with(|f| f.set(match accepted { Some(true) => 0, Some(false) => 1, None => 2 }));
}

fn rule_on() -> bool {
    #[cfg(test)]
    return FORCED.with(std::cell::Cell::get) == 2;
    #[cfg(not(test))]
    enabled()
}

/// Whether this open_id (the signed-in person, from lark_login) has accepted the current version. Asked by
/// lark_login's publish while it holds its own lock: this never calls back into lark_login.
pub(crate) fn accepted_for(open_id: Option<&str>) -> bool {
    #[cfg(test)]
    match FORCED.with(std::cell::Cell::get) {
        0 => return true,
        1 => return false,
        _ => {}
    }
    if !rule_on() {
        return true;
    }
    open_id.is_some_and(|id| with_users(|u| current(u, id).is_some()))
}

/// May the signed-in person use Penguin, by the terms? (The sign-in itself is asked before this.)
pub(crate) fn accepted() -> bool {
    accepted_for(crate::lark_login::signed_in_user().map(|(id, _)| id).as_deref())
}

/// What the window shows: the gate (required) and Settings (the record).
#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct View {
    pub required: bool,
    pub terms_version: &'static str,
    pub record: Option<Record>,
}

pub(crate) fn view() -> View {
    let user = crate::lark_login::signed_in_user();
    let record = user.as_ref().and_then(|(id, _)| with_users(|u| current(u, id).cloned()));
    View { required: !accepted_for(user.as_ref().map(|(id, _)| id.as_str())), terms_version: TERMS_VERSION, record }
}

/// 同意并继续: records the signed-in person (only the window gets here).
pub(crate) fn accept() -> Result<View, String> {
    let Some((open_id, name)) = crate::lark_login::signed_in_user() else {
        return Err("请先用 Lark 登录 / Sign in with Lark first".into());
    };
    if rule_on() {
        let dir = dir().ok_or("no home folder")?;
        with_users(|users| {
            // Another Penguin may have written meanwhile: merge into what is on disk now.
            *users = load(&dir);
            accept_into(users, &open_id, name, crate::lark_login::now_ms());
            write_file(&dir, users)
        })?;
    }
    // The MCP reads termsAccepted from login-state.json.
    crate::lark_login::republish();
    Ok(view())
}
