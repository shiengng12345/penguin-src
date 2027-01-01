// The runtime the `penguin` CLI and the MCP server run from (~/.penguin/runtimes/<build>, verified, then made
// current), the `penguin` command on the user's PATH (~/.local/bin/penguin), and the app-start cleanup of what older
// Penguin builds wrote into the AI clients' own files.
use std::io::Read;
use std::path::{Path, PathBuf};

use sha2::Digest;
use tauri::Manager;

use crate::runtime::penguin_runtime::{
    runtime_root, RuntimeManager, RuntimeManifest, RuntimeNativeDependency, RuntimeSigning,
    RUNTIME_MANIFEST_SCHEMA,
};

pub(crate) const MCP_LAUNCHER_SCRIPT: &str = include_str!("../../scripts/penguin-mcp-launcher.mjs");
const CLI_LAUNCHER_SCRIPT: &str = include_str!("../../scripts/penguin-cli-launcher.mjs");

// The packaged CLI bundle (penguin.mjs + node) and MCP bundle, shipped as Tauri resources. Tauri rewrites `../foo`
// resources to `_up_/foo` under Resources; probe both layouts, then a workspace checkout (dev).
fn bundled_cli_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    if crate::app_paths::uses_owned_home() { return crate::startup::full_startup_assets().ok().map(|assets| assets.cli_bundle); }
    bundled_dir(app, "packages/cli/bundle", "penguin.mjs")
}

pub(crate) fn bundled_mcp_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    if crate::app_paths::uses_owned_home() { return crate::startup::full_startup_assets().ok().map(|assets| assets.mcp_bundle); }
    bundled_dir(app, "packages/mcp/bundle", "dist/index.js")
}

fn bundled_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>, relative: &str, entry: &str) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        let found = [resource_dir.join("_up_").join(relative), resource_dir.join(relative)]
            .into_iter()
            .find(|candidate| candidate.join(entry).is_file());
        if found.is_some() {
            return found;
        }
    }
    std::env::current_dir().ok().and_then(|cwd| {
        cwd.ancestors()
            .map(|ancestor| ancestor.join(relative))
            .find(|candidate| candidate.join(entry).is_file())
    })
}

fn runtime_source_fingerprint(paths: &[&Path]) -> u64 {
    // Artifact identity must survive copying the exact same .app from the build directory into /Applications.
    // Absolute paths and mtimes are installation metadata, not build identity, so hash only ordered file contents
    // with an explicit length delimiter.
    let mut hasher = sha2::Sha256::new();
    for path in paths {
        let before = hasher.clone();
        let result = (|| -> std::io::Result<()> {
            let mut file = std::fs::File::open(path)?;
            hasher.update(file.metadata()?.len().to_le_bytes());
            let mut buffer = [0u8; 65536];
            loop { let count = file.read(&mut buffer)?; if count == 0 { break; } hasher.update(&buffer[..count]); }
            Ok(())
        })();
        if result.is_err() {
            hasher = before;
            hasher.update(0_u64.to_le_bytes());
            hasher.update(b"missing-runtime-artifact");
        }
    }
    let digest = hasher.finalize();
    u64::from_le_bytes(digest[..8].try_into().expect("sha256 prefix is eight bytes"))
}

fn runtime_manifest_for_version(app_version: String, cli: &Path, mcp: &Path) -> RuntimeManifest {
    let native_dependencies = native_runtime_dependencies(cli);
    let fingerprint_paths = [cli.join("penguin.mjs"), cli.join("node"), mcp.join("dist/index.js")];
    let fingerprint = runtime_source_fingerprint(&fingerprint_paths.iter().map(PathBuf::as_path).collect::<Vec<_>>());
    RuntimeManifest {
        build_id: format!("{app_version}-{fingerprint:016x}"),
        app_version,
        // Filled in by the install probe: the MCP server reports the hash of the tools it serves.
        capability_hash: String::new(),
        schema_version: RUNTIME_MANIFEST_SCHEMA,
        cli_entry: "penguin.mjs".to_string(),
        mcp_entry: "mcp/dist/index.js".to_string(),
        node_path: "node".to_string(),
        created_at: format!("build:{fingerprint:016x}"),
        file_hashes: Default::default(),
        platform: std::env::consts::OS.to_string(),
        architecture: std::env::consts::ARCH.to_string(),
        native_dependencies,
        signing: RuntimeSigning {
            // A locally built runtime without release credentials is observably unsigned, not unknowable. Signed
            // release jobs set the explicit status.
            status: std::env::var("PENGUIN_SIGNING_STATUS").unwrap_or_else(|_| "unsigned".to_string()),
            identity: None,
            notarized: None,
        },
        ready: false,
    }
}

/// The one native file the runtime ships (scripts/vendor-penguin-runtime.mjs): the Node binary.
fn native_runtime_dependencies(cli: &Path) -> Vec<RuntimeNativeDependency> {
    let sha256 = crate::runtime::penguin_runtime::sha256_file(&cli.join("node"));
    vec![RuntimeNativeDependency {
        name: "bundled-node".to_string(),
        version: "bundled".to_string(),
        path: "node".to_string(),
        status: if sha256.is_empty() { "unavailable" } else { "ready" }.to_string(),
        sha256,
    }]
}

/// Synchronize the packaged CLI and MCP resources into one verified generation and make it current. The launcher
/// scripts are refreshed first: they read the manifest of whatever generation is current, and only this build's
/// launchers read this build's manifest.
pub(crate) fn sync_bundled_runtime<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<RuntimeManifest, String> {
    let cli = bundled_cli_dir(app).ok_or_else(|| "RUNTIME_NOT_INSTALLED: bundled CLI runtime missing".to_string())?;
    let mcp = bundled_mcp_dir(app).ok_or_else(|| "RUNTIME_NOT_INSTALLED: bundled MCP runtime missing".to_string())?;
    let home = crate::app_paths::home_dir().ok_or_else(|| "RUNTIME_NOT_INSTALLED: home directory missing".to_string())?;
    install_launcher_scripts(&home)?;
    let manager = RuntimeManager::new(runtime_root().ok_or_else(|| "RUNTIME_NOT_INSTALLED: home directory missing".to_string())?);
    let manifest = runtime_manifest_for_version(app.package_info().version.to_string(), &cli, &mcp);
    manager.install_bundled_runtime_from_bundles(&cli, &mcp, manifest)
}

/// The active generation's MCP entry and Node.
pub(crate) fn active_runtime_paths() -> Result<(PathBuf, PathBuf), String> {
    let root = runtime_root().ok_or_else(|| "RUNTIME_NOT_INSTALLED: home directory missing".to_string())?;
    let manager = RuntimeManager::new(&root);
    let manifest = manager.active_runtime()?;
    let current = manager.active_runtime_dir()?;
    let node = current.join(&manifest.node_path);
    let mcp = current.join(&manifest.mcp_entry);
    if !node.is_file() || !mcp.is_file() {
        return Err("RUNTIME_NOT_INSTALLED: active runtime paths are incomplete".to_string());
    }
    Ok((mcp, node))
}

pub(crate) fn sync_runtime_on_startup<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    // Complete before the launcher installation starts; otherwise the first process can observe a missing `current`
    // pointer.
    if let Err(error) = crate::startup::task("sync_runtime_on_startup", || sync_bundled_runtime(&app)) {
        eprintln!("runtime sync failed: {error}");
    }
}

/// The two launcher scripts (~/.penguin/bin/penguin-{mcp,cli}-launcher.mjs) the wrappers exec.
pub(crate) fn install_launcher_scripts(home: &Path) -> Result<(), String> {
    let dir = home.join(".penguin/bin");
    crate::app_paths::create_directory(&dir)?;
    for (name, script) in [("penguin-mcp-launcher.mjs", MCP_LAUNCHER_SCRIPT), ("penguin-cli-launcher.mjs", CLI_LAUNCHER_SCRIPT)] {
        let path = dir.join(name);
        if std::fs::read_to_string(&path).ok().as_deref() != Some(script) {
            write_atomic(&path, script)?;
        }
        ensure_executable(&path)?;
    }
    Ok(())
}

// Install a `penguin` launcher onto the user's PATH (~/.local/bin) so the CLI is usable from a terminal with zero
// manual setup. Refreshed on every launch, so it self-heals if the app is moved or updated. Off the main thread.
pub fn install_cli_command<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    std::thread::spawn(move || {
        let _ = crate::startup::task("install_cli_command", || install_cli_launcher(&app));
    });
}

fn install_cli_launcher<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    let home = PathBuf::from(crate::app_paths::home_environment().ok_or("no HOME")?);
    // A release build runs the verified generation only. A dev build with no packaged bundle runs the workspace CLI.
    if crate::app_paths::uses_owned_home() || !cfg!(debug_assertions) || bundled_cli_dir(app).is_some_and(|dir| dir.join("node").is_file()) {
        sync_bundled_runtime(app)?;
        return install_runtime_cli_launcher(&home);
    }
    let cli = std::env::current_dir()
        .ok()
        .and_then(|cwd| cwd.ancestors().map(|a| a.join("packages/cli/dist/bin.js")).find(|c| c.is_file()))
        .ok_or("penguin CLI not found (no packaged bundle, no workspace packages/cli/dist/bin.js)")?;
    let fallback = crate::mcp::detect_node_path()
        .map(|node| format!("exec \"{}\" \"{}\" \"$@\"\n", node.display(), cli.display()))
        .unwrap_or_else(|| "echo 'penguin: node not found' >&2\nexit 127\n".to_string());
    let script = format!(
        "#!/bin/sh\n# Auto-generated by Penguin.app — runs the workspace penguin CLI.\nif command -v node >/dev/null 2>&1; then\n  exec node \"{}\" \"$@\"\nfi\n{fallback}",
        cli.display()
    );
    let target = home.join(".local/bin/penguin");
    crate::app_paths::create_directory(target.parent().expect("bin dir"))?;
    write_launcher_script(&target, &script).map_err(|e| e.to_string())?;
    ensure_executable(&target)?;
    Ok(target)
}

fn install_runtime_cli_launcher(home: &Path) -> Result<PathBuf, String> {
    install_launcher_scripts(home)?;
    let bin_dir = home.join(".local/bin");
    crate::app_paths::create_directory(&bin_dir)?;
    let target = bin_dir.join("penguin");
    let script = crate::app_paths::checked_launcher_wrapper(home, crate::app_paths::LauncherKind::Cli)?;
    write_launcher_script(&target, &script).map_err(|e| e.to_string())?;
    ensure_executable(&target)?;
    Ok(target)
}

// Write the launcher script at `target`, skipping the write when the content is already current. A pre-existing
// `penguin` may be a SYMLINK (npm link / manual ln -s) pointing at a real CLI entry — fs::write follows symlinks, so
// writing through it would clobber that file with shell text. Remove the link and write a regular file instead.
fn write_launcher_script(target: &Path, script: &str) -> std::io::Result<()> {
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() {
        return (|| {
            let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
            let relative = io.relative(target)?;
            if io.read_text(&relative)?.as_deref() != Some(script) {
                io.atomic_write_mode(&relative, script.as_bytes(), 0o700)?;
            }
            io.executable(&relative)
        })().map_err(std::io::Error::other);
    }
    match std::fs::symlink_metadata(target) {
        Ok(meta) if meta.file_type().is_symlink() => std::fs::remove_file(target)?,
        Ok(meta) if meta.is_file() && std::fs::read_to_string(target).ok().as_deref() == Some(script) => return Ok(()),
        _ => {}
    }
    std::fs::write(target, script)
}

// Resources may be copied without the executable bit; restore it so the launcher and vendored node can be spawned.
#[cfg(unix)]
fn ensure_executable(path: &Path) -> Result<(), String> {
    if crate::app_paths::executable_owned(path)? { return Ok(()); }
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.mode() & 0o111 == 0 {
            perms.set_mode(0o755);
            std::fs::set_permissions(path, perms).map_err(|e| format!("{}: {e}", path.display()))?;
        }
    }
    Ok(())
}
#[cfg(not(unix))]
fn ensure_executable(_path: &Path) -> Result<(), String> { Ok(()) }

fn write_atomic(path: &Path, content: &str) -> Result<(), String> {
    if crate::app_paths::write_owned_text(path, content)? { return Ok(()); }
    let nonce = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or(0);
    let tmp = path.with_extension(format!("tmp.{}.{nonce}", std::process::id()));
    std::fs::write(&tmp, content).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))
}

// ---------------------------------------------------------------------------------------------------------------------
// App start: take out what an older Penguin wrote into the AI clients' own files. Only Penguin's own marked entries
// are touched — a `<!-- BEGIN PENGUIN <NAME> (auto-managed) -->` … `<!-- END PENGUIN <NAME> (auto-managed) -->` block
// in ~/.claude/CLAUDE.md or ~/.codex/AGENTS.md, and Claude Code hook commands marked `--managed-by=penguin` in
// ~/.claude/settings.json. This build writes neither. The user's own text and settings stay byte for byte (settings.json
// is re-serialised only when it holds such a hook). No file or folder is ever deleted.
// ---------------------------------------------------------------------------------------------------------------------

const BLOCK_PREFIX: &str = "<!-- BEGIN PENGUIN ";
const BLOCK_SUFFIX: &str = " (auto-managed) -->";
const HOOK_MARKER: &str = "--managed-by=penguin";

pub(crate) fn remove_retired_agent_integration_at_start() {
    let Some(home) = crate::app_paths::home_environment() else { return };
    if let Err(error) = retired_integration_cleanup_at(Path::new(&home)) {
        eprintln!("AI client cleanup failed: {error}");
    }
}

/// The files changed, for tests and the log.
fn retired_integration_cleanup_at(home: &Path) -> Result<Vec<String>, String> {
    let mut changed = Vec::new();
    // Hooks first: they inject into every Claude prompt, so a failing instructions write must not leave them in.
    let settings = home.join(".claude/settings.json");
    if let Ok(text) = std::fs::read_to_string(&settings) {
        if let Some(next) = remove_managed_hooks(&text)? {
            // Through a symlink to the file it points at.
            let file = std::fs::canonicalize(&settings).map_err(|e| format!("{}: {e}", settings.display()))?;
            atomic_write_preserving_permissions(&file, &next)?;
            changed.push(settings.display().to_string());
        }
    }
    for target in [home.join(".claude/CLAUDE.md"), home.join(".codex/AGENTS.md")] {
        let Ok(text) = std::fs::read_to_string(&target) else { continue };
        if let Some(next) = remove_managed_blocks(&text) {
            let file = std::fs::canonicalize(&target).map_err(|e| format!("{}: {e}", target.display()))?;
            atomic_write_preserving_permissions(&file, &next)?;
            changed.push(target.display().to_string());
        }
    }
    Ok(changed)
}

/// Every complete Penguin-managed block out: the marker region, the newline written after it and, when it ended the
/// file, the blank line written before it. None = no complete block, nothing to change. An unmatched BEGIN (no END of
/// the same name after it) is left alone.
fn remove_managed_blocks(existing: &str) -> Option<String> {
    let mut text = existing.to_string();
    let mut from = 0;
    let mut changed = false;
    while let Some(offset) = text[from..].find(BLOCK_PREFIX) {
        let start = from + offset;
        let name_start = start + BLOCK_PREFIX.len();
        let Some(name_len) = text[name_start..].find(BLOCK_SUFFIX) else { break };
        let name = &text[name_start..name_start + name_len];
        if name.is_empty() || name.contains('\n') || name.len() > 64 {
            from = name_start;
            continue;
        }
        let end_marker = format!("<!-- END PENGUIN {name}{BLOCK_SUFFIX}");
        let Some(end_offset) = text[start..].find(&end_marker) else {
            from = name_start;
            continue;
        };
        let end = start + end_offset + end_marker.len();
        let after = text[end..].strip_prefix('\n').unwrap_or(&text[end..]);
        let before = &text[..start];
        let before = match before.strip_suffix('\n') {
            Some(trimmed) if after.is_empty() && trimmed.ends_with('\n') => trimmed,
            _ => before,
        };
        let next = format!("{before}{after}");
        from = before.len();
        text = next;
        changed = true;
    }
    changed.then_some(text)
}

fn is_managed_hook(value: &serde_json::Value) -> bool {
    value.get("command").and_then(serde_json::Value::as_str).is_some_and(|command| command.contains(HOOK_MARKER))
}

/// Claude Code settings without Penguin's marked hook commands. Ok(None) when there is none (or the file is not a
/// settings object): the file is then left exactly as it is. Groups left empty are dropped; an event left with no
/// group is dropped; everything else is kept.
fn remove_managed_hooks(existing: &str) -> Result<Option<String>, String> {
    let Ok(mut root) = serde_json::from_str::<serde_json::Value>(existing) else { return Ok(None) };
    let Some(hooks) = root.get_mut("hooks").and_then(serde_json::Value::as_object_mut) else { return Ok(None) };
    let mut changed = false;
    let mut emptied = Vec::new();
    for (event, groups) in hooks.iter_mut() {
        let Some(groups) = groups.as_array_mut() else { continue };
        let before = groups.len();
        let mut removed = false;
        groups.retain_mut(|group| {
            let Some(commands) = group.get_mut("hooks").and_then(serde_json::Value::as_array_mut) else { return true };
            let count = commands.len();
            commands.retain(|command| !is_managed_hook(command));
            if commands.len() != count {
                removed = true;
                return !commands.is_empty();
            }
            true
        });
        if removed {
            changed = true;
            if groups.is_empty() && before > 0 {
                emptied.push(event.clone());
            }
        }
    }
    if !changed {
        return Ok(None);
    }
    for event in emptied {
        hooks.remove(&event);
    }
    serde_json::to_string_pretty(&root).map(|next| Some(format!("{next}\n"))).map_err(|e| e.to_string())
}

fn atomic_write_preserving_permissions(path: &Path, content: &str) -> Result<(), String> {
    use std::io::Write as _;
    let temp = path.with_extension(
        path.extension()
            .and_then(std::ffi::OsStr::to_str)
            .map(|ext| format!("{ext}.penguin.tmp"))
            .unwrap_or_else(|| "penguin.tmp".to_string()),
    );
    // A previous interrupted write may have left only Penguin's temporary file; remove_file does not follow symlinks.
    if temp.exists() {
        std::fs::remove_file(&temp).map_err(|e| format!("{}: {e}", temp.display()))?;
    }
    let result = (|| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new().write(true).create_new(true).open(&temp).map_err(|e| format!("{}: {e}", temp.display()))?;
        if let Ok(metadata) = std::fs::metadata(path) {
            file.set_permissions(metadata.permissions()).map_err(|e| format!("{}: {e}", temp.display()))?;
        }
        file.write_all(content.as_bytes()).map_err(|e| format!("{}: {e}", temp.display()))?;
        file.sync_all().map_err(|e| format!("{}: {e}", temp.display()))?;
        drop(file);
        std::fs::rename(&temp, path).map_err(|e| format!("{}: {e}", path.display()))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

#[cfg(test)]
#[path = "penguin_cli_tests.rs"]
mod tests;

#[cfg(all(test, unix))]
#[path = "owned_child_tests.rs"]
mod owned_child_tests;
