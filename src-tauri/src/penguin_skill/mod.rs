//! Penguin Skill: the SKILL.md that teaches an AI client how to use Penguin's MCP tools, bundled into the app
//! (packages/mcp/skills/penguin/) and copied into each client's official user skill folder only when the user asks.
//!
//! - Install / uninstall are the window's commands only (no MCP tool): the user decides, never the AI.
//! - Penguin writes only the bundled files plus `.penguin-managed.json` (what it wrote, with hashes) inside
//!   `<skills>/penguin/`, and never anything else in those folders (never CLAUDE.md / AGENTS.md / GEMINI.md).
//! - Uninstall removes only files whose content is still what Penguin wrote, and is remembered in
//!   `~/.penguin/penguin-skill.json` so an update never puts it back.
//! - `refresh_on_start`: an installed copy older than the bundled one is replaced file by file (temp file, then
//!   rename). A file the user changed is never replaced silently: status lists it and the refresh skips that client.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;

#[cfg(test)]
mod tests;

/// Every file of the skill, by its path inside the skill folder. Add a reference file here and it is installed,
/// refreshed and uninstalled with the rest.
const BUNDLED: &[(&str, &str)] = &[("SKILL.md", include_str!("../../../packages/mcp/skills/penguin/SKILL.md"))];

const SKILL_NAME: &str = "penguin";
const MANIFEST: &str = ".penguin-managed.json";
const STATE: &str = ".penguin/penguin-skill.json";

/// One place a skill can go. `detect`: paths under home whose existence means the client is on this machine.
pub(crate) struct SkillClient {
    pub id: &'static str,
    pub label: &'static str,
    pub skills_dir: &'static str,
    pub detect: &'static [&'static str],
}

/// Official user-level skill folders (docs/upgrade/ai-session-speed-baseline-2026-12-01.md §3). Codex and Gemini CLI
/// both read `~/.agents/skills`, so one copy there serves both and Gemini never sees the skill twice.
pub(crate) const CLIENTS: &[SkillClient] = &[
    SkillClient { id: "claude_code", label: "Claude Code", skills_dir: ".claude/skills", detect: &[".claude", ".claude.json"] },
    SkillClient {
        id: "agents",
        label: "Codex · Gemini CLI",
        skills_dir: ".agents/skills",
        detect: &[".codex", ".gemini/settings.json", ".gemini/installation_id", ".agents"],
    },
];

static LOCK: Mutex<()> = Mutex::new(());

#[derive(Serialize, Deserialize)]
struct Manifest {
    version: String,
    /// Path inside the skill folder → sha256 of what Penguin wrote there.
    files: BTreeMap<String, String>,
}

#[derive(Default, Serialize, Deserialize)]
struct State {
    /// Clients the user uninstalled the skill from: never installed again by a refresh.
    #[serde(default)]
    uninstalled: BTreeSet<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SkillStatus {
    pub client: &'static str,
    pub label: &'static str,
    /// The skill folder, e.g. ~/.claude/skills/penguin.
    pub path: String,
    pub client_detected: bool,
    /// Penguin's manifest is there.
    pub installed: bool,
    pub installed_version: Option<String>,
    pub bundled_version: String,
    /// Installed and the bundled skill is newer.
    pub out_of_date: bool,
    /// Files at Penguin's paths whose content is neither what Penguin wrote nor the bundled one (the user edited
    /// them, or a skill Penguin did not install is there). Install needs `overwriteModified` to replace them.
    pub modified_files: Vec<String>,
    pub missing_files: Vec<String>,
    /// A `penguin` skill folder with content that Penguin did not install.
    pub conflict: bool,
    pub uninstalled_by_user: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct UninstallResult {
    pub removed_files: Vec<String>,
    /// Files Penguin wrote that the user changed since: left in place.
    pub kept_files: Vec<String>,
    pub status: SkillStatus,
}

fn sha256_hex(bytes: &[u8]) -> String {
    Sha256::digest(bytes).iter().map(|b| format!("{b:02x}")).collect()
}

/// App version + the first 12 hex of the bundle's content hash, e.g. `2.0.0+3f9a1c0b2d4e`.
pub(crate) fn bundled_version(app_version: &str) -> String {
    let mut hash = Sha256::new();
    for (path, content) in BUNDLED {
        hash.update(path.as_bytes());
        hash.update([0]);
        hash.update(content.as_bytes());
        hash.update([0]);
    }
    let hex: String = hash.finalize().iter().map(|b| format!("{b:02x}")).collect();
    format!("{app_version}+{}", &hex[..12])
}

/// Bundled is newer: a higher app version, or the same version with other content (dev builds). An unreadable
/// installed version counts as older; an older app never replaces a newer skill.
fn is_newer(bundled: &str, installed: &str) -> bool {
    let split = |v: &str| {
        let (app, hash) = v.split_once('+').unwrap_or((v, ""));
        (semver::Version::parse(app).ok(), hash.to_string())
    };
    match (split(bundled), split(installed)) {
        ((Some(b), bh), (Some(i), ih)) => b > i || (b == i && bh != ih),
        ((Some(_), _), (None, _)) => true,
        _ => false,
    }
}

fn client(id: &str) -> Result<&'static SkillClient, String> {
    CLIENTS.iter().find(|c| c.id == id).ok_or_else(|| format!("unknown skill client: {id}"))
}

fn skill_dir(home: &Path, c: &SkillClient) -> PathBuf {
    home.join(c.skills_dir).join(SKILL_NAME)
}

/// A path inside the skill folder: plain names only (no `..`, no root, no empty path). A tampered manifest can
/// never point Penguin outside the folder.
fn safe_rel(rel: &str) -> Option<PathBuf> {
    let path = Path::new(rel);
    let ok = !rel.is_empty() && path.components().all(|c| matches!(c, Component::Normal(_)));
    ok.then(|| path.to_path_buf())
}

fn is_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.file_type().is_symlink())
}

/// The skill folder and every folder between it and `rel` must be real folders, never links that lead elsewhere.
fn check_no_links(dir: &Path, rel: &Path) -> Result<(), String> {
    let mut at = dir.to_path_buf();
    if is_symlink(&at) {
        return Err(format!("{} is a symbolic link; Penguin will not write through it", at.display()));
    }
    for part in rel.components() {
        at.push(part);
        if is_symlink(&at) {
            return Err(format!("{} is a symbolic link; Penguin will not write through it", at.display()));
        }
    }
    Ok(())
}

/// Hash of a regular file; None when missing. A link or folder at a file path reads as foreign content.
fn file_hash(path: &Path) -> Option<String> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.is_file() => std::fs::read(path).ok().map(|b| sha256_hex(&b)),
        Ok(_) => Some(String::from("<not a regular file>")),
        Err(_) => None,
    }
}

fn read_manifest(dir: &Path) -> Option<Manifest> {
    let path = dir.join(MANIFEST);
    if is_symlink(&path) {
        return None;
    }
    serde_json::from_str(&std::fs::read_to_string(path).ok()?).ok()
}

fn read_state(home: &Path) -> State {
    std::fs::read_to_string(home.join(STATE)).ok().and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default()
}

fn write_state(home: &Path, state: &State) -> Result<(), String> {
    let path = home.join(STATE);
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
    }
    let text = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    write_atomic(&path, text.as_bytes())
}

/// Temp file next to the target, then rename: a reader sees the old file or the new one, never half of one.
fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let name = path.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let nanos = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = path.with_file_name(format!(".{name}.penguin-tmp-{}-{nanos}", std::process::id()));
    std::fs::write(&tmp, bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        format!("rename {}: {e}", path.display())
    })
}

/// The files at Penguin's paths that are not Penguin's: content neither as recorded nor as bundled.
fn modified_files(dir: &Path, manifest: Option<&Manifest>) -> (Vec<String>, Vec<String>) {
    let mut paths: BTreeSet<&str> = BUNDLED.iter().map(|(p, _)| *p).collect();
    if let Some(m) = manifest {
        paths.extend(m.files.keys().map(String::as_str));
    }
    let (mut modified, mut missing) = (Vec::new(), Vec::new());
    for rel in paths {
        let Some(safe) = safe_rel(rel) else { continue };
        let bundled = BUNDLED.iter().find(|(p, _)| *p == rel).map(|(_, c)| sha256_hex(c.as_bytes()));
        let recorded = manifest.and_then(|m| m.files.get(rel)).cloned();
        match file_hash(&dir.join(&safe)) {
            None if bundled.is_some() => missing.push(rel.to_string()),
            None => {}
            Some(h) if Some(&h) == bundled.as_ref() || Some(&h) == recorded.as_ref() => {}
            Some(_) => modified.push(rel.to_string()),
        }
    }
    (modified, missing)
}

fn status_of(home: &Path, c: &'static SkillClient, app_version: &str, state: &State) -> SkillStatus {
    let dir = skill_dir(home, c);
    let linked = is_symlink(&dir);
    let manifest = if linked { None } else { read_manifest(&dir) };
    let bundled_version = bundled_version(app_version);
    let has_content = std::fs::read_dir(&dir).is_ok_and(|mut entries| entries.next().is_some());
    let (modified_files, missing_files) =
        if manifest.is_some() || has_content { modified_files(&dir, manifest.as_ref()) } else { (Vec::new(), Vec::new()) };
    let installed = manifest.is_some();
    SkillStatus {
        client: c.id,
        label: c.label,
        path: dir.to_string_lossy().into_owned(),
        client_detected: c.detect.iter().any(|p| home.join(p).exists()),
        installed,
        out_of_date: manifest.as_ref().is_some_and(|m| is_newer(&bundled_version, &m.version)),
        installed_version: manifest.map(|m| m.version),
        bundled_version,
        conflict: linked || (!installed && has_content),
        modified_files,
        missing_files,
        uninstalled_by_user: state.uninstalled.contains(c.id),
    }
}

/// Writes the bundle into `dir`. Without `overwrite_modified` it refuses when any target file holds content that is
/// not Penguin's (nothing is written then). Files an older version wrote that the bundle no longer has are removed
/// when unchanged. The manifest is written last.
fn write_bundle(dir: &Path, app_version: &str, overwrite_modified: bool) -> Result<(), String> {
    check_no_links(dir, Path::new(""))?;
    let old = read_manifest(dir);
    let (modified, _) = modified_files(dir, old.as_ref());
    if !modified.is_empty() && !overwrite_modified {
        return Err(format!("these files in {} are not Penguin's (edited or another skill): {}", dir.display(), modified.join(", ")));
    }
    std::fs::create_dir_all(dir).map_err(|e| format!("create {}: {e}", dir.display()))?;
    let mut files = BTreeMap::new();
    for (rel, content) in BUNDLED {
        let safe = safe_rel(rel).ok_or_else(|| format!("bad bundled path {rel}"))?;
        check_no_links(dir, &safe)?;
        let target = dir.join(&safe);
        if let Some(parent) = target.parent() {
            std::fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
        }
        let hash = sha256_hex(content.as_bytes());
        if file_hash(&target).as_ref() != Some(&hash) {
            write_atomic(&target, content.as_bytes())?;
        }
        files.insert(rel.to_string(), hash);
    }
    if let Some(old) = &old {
        for (rel, recorded) in &old.files {
            if files.contains_key(rel) {
                continue;
            }
            let Some(safe) = safe_rel(rel) else { continue };
            if check_no_links(dir, &safe).is_err() {
                continue;
            }
            if file_hash(&dir.join(&safe)).as_ref() == Some(recorded) {
                remove_file_and_empty_parents(dir, &safe);
            }
        }
    }
    let manifest = Manifest { version: bundled_version(app_version), files };
    write_atomic(&dir.join(MANIFEST), serde_json::to_string_pretty(&manifest).map_err(|e| e.to_string())?.as_bytes())
}

fn remove_file_and_empty_parents(dir: &Path, rel: &Path) -> bool {
    if std::fs::remove_file(dir.join(rel)).is_err() {
        return false;
    }
    let mut parent = rel.parent();
    while let Some(p) = parent.filter(|p| !p.as_os_str().is_empty()) {
        if std::fs::remove_dir(dir.join(p)).is_err() {
            break;
        }
        parent = p.parent();
    }
    true
}

pub(crate) fn status_at(home: &Path, app_version: &str) -> Vec<SkillStatus> {
    let state = read_state(home);
    CLIENTS.iter().map(|c| status_of(home, c, app_version, &state)).collect()
}

pub(crate) fn install_at(home: &Path, app_version: &str, client_id: &str, overwrite_modified: bool) -> Result<SkillStatus, String> {
    let c = client(client_id)?;
    let _guard = LOCK.lock().map_err(|_| "penguin skill lock poisoned".to_string())?;
    write_bundle(&skill_dir(home, c), app_version, overwrite_modified)?;
    let mut state = read_state(home);
    if state.uninstalled.remove(c.id) {
        write_state(home, &state)?;
    }
    Ok(status_of(home, c, app_version, &state))
}

pub(crate) fn uninstall_at(home: &Path, app_version: &str, client_id: &str) -> Result<UninstallResult, String> {
    let c = client(client_id)?;
    let _guard = LOCK.lock().map_err(|_| "penguin skill lock poisoned".to_string())?;
    let dir = skill_dir(home, c);
    let (mut removed_files, mut kept_files) = (Vec::new(), Vec::new());
    if let (Some(manifest), Ok(())) = (read_manifest(&dir), check_no_links(&dir, Path::new(""))) {
        for (rel, recorded) in &manifest.files {
            let Some(safe) = safe_rel(rel) else { continue };
            let hash = file_hash(&dir.join(&safe));
            let bundled = BUNDLED.iter().find(|(p, _)| *p == rel.as_str()).map(|(_, content)| sha256_hex(content.as_bytes()));
            let ours = check_no_links(&dir, &safe).is_ok() && hash.is_some() && (hash.as_ref() == Some(recorded) || hash == bundled);
            if ours && remove_file_and_empty_parents(&dir, &safe) {
                removed_files.push(rel.clone());
            } else if hash.is_some() {
                kept_files.push(rel.clone());
            }
        }
        std::fs::remove_file(dir.join(MANIFEST)).map_err(|e| format!("remove {}: {e}", dir.join(MANIFEST).display()))?;
        let _ = std::fs::remove_dir(&dir); // only when nothing else is left in it
    }
    let mut state = read_state(home);
    state.uninstalled.insert(c.id.to_string());
    write_state(home, &state)?;
    Ok(UninstallResult { removed_files, kept_files, status: status_of(home, c, app_version, &state) })
}

/// For each client: "updated", "up_to_date", "not_installed", "uninstalled_by_user" or "skipped: <why>".
pub(crate) fn refresh_on_start_at(home: &Path, app_version: &str) -> Vec<(&'static str, String)> {
    let Ok(_guard) = LOCK.lock() else { return Vec::new() };
    let state = read_state(home);
    let bundled = bundled_version(app_version);
    CLIENTS
        .iter()
        .map(|c| {
            let dir = skill_dir(home, c);
            let outcome = if state.uninstalled.contains(c.id) {
                "uninstalled_by_user".to_string()
            } else {
                match read_manifest(&dir) {
                    None => "not_installed".to_string(),
                    Some(m) if !is_newer(&bundled, &m.version) => "up_to_date".to_string(),
                    Some(_) => match write_bundle(&dir, app_version, false) {
                        Ok(()) => "updated".to_string(),
                        Err(e) => format!("skipped: {e}"),
                    },
                }
            };
            (c.id, outcome)
        })
        .collect()
}

/// The skill folder an MCP client (as `mcp.rs` names it) reads; Claude Desktop and Antigravity have none here.
fn skill_client_for_mcp(name: &str) -> Option<&'static str> {
    match name {
        "Claude Code" => Some("claude_code"),
        "Codex CLI" | "Gemini CLI" => Some("agents"),
        _ => None,
    }
}

/// MCP setup also installs the skill (owner 2026-12-01: on by default) for each client it configured, unless the
/// user uninstalled it there. A copy already present is left to `refresh_on_start`; a folder holding files Penguin
/// did not write is skipped, never overwritten. Returns (client, "installed" | "skipped: <why>") for each attempt.
pub(crate) fn install_with_mcp_at(home: &Path, app_version: &str, mcp_clients: &[String]) -> Vec<(&'static str, String)> {
    let Ok(_guard) = LOCK.lock() else { return Vec::new() };
    let state = read_state(home);
    CLIENTS
        .iter()
        .filter(|c| mcp_clients.iter().any(|m| skill_client_for_mcp(m) == Some(c.id)))
        .filter(|c| !state.uninstalled.contains(c.id) && read_manifest(&skill_dir(home, c)).is_none())
        .map(|c| match write_bundle(&skill_dir(home, c), app_version, false) {
            Ok(()) => (c.id, "installed".to_string()),
            Err(e) => (c.id, format!("skipped: {e}")),
        })
        .collect()
}

/// Call once at app start (off the main thread): brings every installed copy up to the bundled version.
pub(crate) fn refresh_on_start(app_version: &str) {
    let Some(home) = crate::app_paths::home_dir() else { return };
    for (client, outcome) in refresh_on_start_at(&home, app_version) {
        if outcome != "not_installed" && outcome != "up_to_date" {
            eprintln!("[penguin-skill] {client}: {outcome}");
        }
    }
}

fn home() -> Result<PathBuf, String> {
    crate::app_paths::home_dir().ok_or_else(|| "No home directory".to_string())
}

#[tauri::command]
pub(crate) async fn penguin_skill_status<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> Result<Vec<SkillStatus>, String> {
    let version = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || Ok(status_at(&home()?, &version))).await.map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn penguin_skill_install<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    client: String,
    overwrite_modified: Option<bool>,
) -> Result<SkillStatus, String> {
    let version = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || install_at(&home()?, &version, &client, overwrite_modified.unwrap_or(false)))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub(crate) async fn penguin_skill_uninstall<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    client: String,
) -> Result<UninstallResult, String> {
    let version = app.package_info().version.to_string();
    tauri::async_runtime::spawn_blocking(move || uninstall_at(&home()?, &version, &client)).await.map_err(|e| e.to_string())?
}
