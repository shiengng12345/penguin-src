use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;
use tauri::Manager;
use toml_edit::{value, Array, DocumentMut, Item, Table};

// ---- MCP integration with local AI clients --------------------------------
// The MCP server JS (~/packages/mcp/dist/index.js) is bundled with the app as
// a Tauri resource. The Settings UI surfaces a one-click flow that writes a
// penguin entry into local MCP client configs pointing at that bundled file,
// merging without disturbing other servers.

fn claude_desktop_config_path() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|h| {
        h.join("Library")
            .join("Application Support")
            .join("Claude")
            .join("claude_desktop_config.json")
    })
}

fn codex_config_path() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".codex").join("config.toml"))
}

// Claude Code (the CLI) keeps user-scope MCP servers in ~/.claude.json under
// the same `mcpServers` shape as Claude Desktop, so the desktop merge/check
// helpers are reused for it.
fn claude_code_config_path() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".claude.json"))
}

// Resolve the bundled MCP server path from the Tauri resource dir. Bundled at
// release time via tauri.conf.json `resources`; falls back to the workspace
// build output during `tauri dev`.
fn bundled_mcp_server_path<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<PathBuf, String> {
    // Tauri rewrites resources declared with `../foo` to `_up_/foo` inside the
    // bundled .app's Resources directory (matches how .penguin.config.json is
    // shipped). Probe both the rewritten and the literal layout so this works
    // whether the resource is declared with a relative path or not.
    if let Ok(resource_dir) = app.path().resource_dir() {
        let candidates = [
            resource_dir.join("_up_/packages/mcp/bundle/dist/index.js"),
            resource_dir.join("packages/mcp/bundle/dist/index.js"),
            resource_dir.join("_up_/packages/mcp/dist/index.js"),
            resource_dir.join("packages/mcp/dist/index.js"),
            resource_dir.join("index.js"),
        ];
        for c in candidates {
            if c.exists() {
                return Ok(c);
            }
        }
    }
    // Dev mode fallback: walk up from the dev cwd until we find the workspace.
    if let Ok(cwd) = std::env::current_dir() {
        for ancestor in cwd.ancestors() {
            for candidate in [
                ancestor.join("packages/mcp/bundle/dist/index.js"),
                ancestor.join("packages/mcp/dist/index.js"),
            ] {
                if candidate.exists() {
                    return Ok(candidate);
                }
            }
        }
    }
    Err("Bundled MCP server (packages/mcp/dist/index.js) not found".to_string())
}

// The `node` binary shipped alongside the MCP server (scripts/vendor-penguin-runtime.mjs), so the server never depends
// on whether, or which, system Node is installed. None in `tauri dev`.
fn bundled_mcp_runtime_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    if let Ok(resource_dir) = app.path().resource_dir() {
        for candidate in [
            resource_dir.join("_up_/packages/mcp/bundle"),
            resource_dir.join("packages/mcp/bundle"),
        ] {
            if candidate.join("node").exists() {
                return Some(candidate);
            }
        }
    }
    None
}

// Parse "v18.20.8"-style directory names into a sortable tuple. Returns None
// for non-version entries (e.g. ".DS_Store").
fn parse_node_version(name: &str) -> Option<(u64, u64, u64)> {
    let trimmed = name.trim().trim_start_matches('v');
    let mut parts = trimmed.split('.');
    let major: u64 = parts.next()?.parse().ok()?;
    let minor: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let patch: u64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    Some((major, minor, patch))
}

// Pick the numerically-highest installed nvm version. A lexical sort would
// rank v9.x above v22.x, pinning clients to an ancient node.
fn nvm_latest_node(home: &Path) -> Option<PathBuf> {
    let nvm_dir = home.join(".nvm/versions/node");
    let mut best: Option<((u64, u64, u64), PathBuf)> = None;
    for entry in std::fs::read_dir(&nvm_dir).ok()?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(ver) = parse_node_version(&name) {
            if best.as_ref().map(|(b, _)| ver > *b).unwrap_or(true) {
                best = Some((ver, entry.path()));
            }
        }
    }
    best.map(|(_, p)| p.join("bin/node")).filter(|p| p.exists())
}

// Best-effort search for a usable `node` binary. Tauri-spawned processes don't
// inherit the user's interactive PATH, so we have to look in the common
// homebrew / nvm / volta / fnm / asdf / system locations explicitly, then fall
// back to asking a login shell.
//
// FALLBACK ONLY for the MCP server: this has no idea which Node version it
// finds (a system Node found here first has no version priority over nvm's).
// Release builds always have a vendored runtime (see bundled_mcp_runtime_dir)
// with a known Node; this function is only reached when that's unavailable
// (`tauri dev`, or a corrupted install).
pub(crate) fn detect_node_path() -> Option<PathBuf> {
    if crate::app_paths::uses_owned_home() {
        let output = crate::app_paths::child_command("/bin/zsh")
            .ok()?
            .args(["-f", "-c", "command -v node"])
            .output()
            .ok()?;
        let path = String::from_utf8(output.stdout).ok()?;
        return (output.status.success() && path.trim().starts_with('/'))
            .then(|| PathBuf::from(path.trim()));
    }
    let candidates = [
        "/opt/homebrew/bin/node",
        "/usr/local/bin/node",
        "/usr/bin/node",
    ];
    for c in candidates {
        let p = PathBuf::from(c);
        if p.exists() {
            return Some(p);
        }
    }
    if let Some(home) = crate::app_paths::home_dir() {
        if let Some(node) = nvm_latest_node(&home) {
            return Some(node);
        }
        let manager_paths = [
            home.join(".volta/bin/node"),
            home.join("Library/Application Support/fnm/aliases/default/bin/node"),
            home.join(".fnm/aliases/default/bin/node"),
            home.join(".asdf/shims/node"),
        ];
        for p in manager_paths {
            if p.exists() {
                return Some(p);
            }
        }
    }
    // Last resort: a login+interactive shell sees whatever PATH setup the
    // user has, no matter which node manager they use.
    let output = std::process::Command::new("zsh")
        .args(["-ilc", "command -v node"])
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let path = String::from_utf8(output.stdout).ok()?;
    let trimmed = path.trim();
    if trimmed.starts_with('/') {
        Some(PathBuf::from(trimmed))
    } else {
        None
    }
}

// Client configs must NOT point into the .app bundle: apps launched from a
// still-mounted DMG, App-Translocated (quarantined) apps, and moved/renamed
// apps all make that path vanish after the session that configured it — the
// health check passes, then Claude/Codex can never start the server again.
// Instead we sync the bundled server to a stable per-user location and point
// every client config there.
fn stable_mcp_dir() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".penguin").join("mcp"))
}

// Atomic overwrite, skipped when content is already identical. Returns
// whether the destination changed.
fn copy_if_different(src: &Path, dest: &Path) -> Result<bool, String> {
    let src_bytes = std::fs::read(src).map_err(|e| format!("read {}: {e}", src.display()))?;
    if let Ok(existing) = std::fs::read(dest) {
        if existing == src_bytes {
            return Ok(false);
        }
    }
    // Unique tmp name: several callers (startup sync, mcp_status, install)
    // can copy the same file concurrently; a shared ".tmp" name lets one
    // thread rename the other's file away mid-write (rare spurious ENOENT).
    let tmp = dest.with_extension(format!("tmp.{}.{}", std::process::id(), rand_suffix()));
    std::fs::write(&tmp, &src_bytes).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, dest).map_err(|e| format!("rename {}: {e}", dest.display()))?;
    Ok(true)
}

// Cheap uniqueness for tmp names — thread id hash + time; no crypto needed.
fn rand_suffix() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.subsec_nanos() as u64)
        .unwrap_or(0);
    let tid = format!("{:?}", std::thread::current().id());
    nanos ^ (tid.len() as u64) << 20
}

// Recursive copy that dereferences symlinks (so the stable per-user copy is
// fully self-contained, never pointing back into a possibly-transient
// resource/DMG mount) and skips files whose content hasn't changed.
fn copy_dir_recursive(src: &Path, dest: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dest).map_err(|e| e.to_string())?;
    for entry in std::fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let src_path = entry.path();
        let dest_path = dest.join(entry.file_name());
        // metadata() follows symlinks (unlike file_type(), which reports the
        // link itself) — exactly the dereferencing behavior we want here.
        let meta = std::fs::metadata(&src_path).map_err(|e| e.to_string())?;
        if meta.is_dir() {
            copy_dir_recursive(&src_path, &dest_path)?;
        } else {
            copy_if_different(&src_path, &dest_path)?;
        }
    }
    Ok(())
}

// Sync the bundled server's entire dist/ directory (plus the package.json
// that carries "type": "module" — without it node would run the ESM bundle
// as CJS) into stable_dir. Refreshes stale copies after app updates. Returns
// the stable server path to put in client configs.
//
// Must copy the whole directory, not just index.js: a build output may load a
// sibling file via a `new URL("./x.js", import.meta.url)`-style lookup relative
// to itself, and a copy of index.js alone would then fail from the moment the
// app is installed.
fn sync_stable_mcp_files(bundled_server: &Path, stable_dir: &Path) -> Result<PathBuf, String> {
    let dist = stable_dir.join("dist");
    let bundled_dist = bundled_server.parent().ok_or_else(|| {
        format!(
            "bundled MCP server has no parent directory: {}",
            bundled_server.display()
        )
    })?;
    copy_dir_recursive(bundled_dist, &dist)?;

    let server_dest = dist.join("index.js");

    let pkg_dest = stable_dir.join("package.json");
    // Bundled layout: .../packages/mcp/dist/index.js with package.json two
    // levels up at .../packages/mcp/package.json.
    let pkg_src = bundled_server
        .parent()
        .and_then(|p| p.parent())
        .map(|p| p.join("package.json"))
        .filter(|p| p.exists());
    match pkg_src {
        Some(src) => {
            copy_if_different(&src, &pkg_dest)?;
        }
        None => {
            if !pkg_dest.exists() {
                std::fs::write(&pkg_dest, "{\n  \"type\": \"module\"\n}\n")
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    Ok(server_dest)
}

// Sync the vendored node binary into stable_dir, when the app ships one
// (release builds only — `tauri dev` has none, and that's fine: it uses a
// system Node). Returns the stable `node` path.
fn sync_stable_mcp_runtime(runtime_dir: &Path, stable_dir: &Path) -> Result<PathBuf, String> {
    std::fs::create_dir_all(stable_dir).map_err(|e| e.to_string())?;
    let node_dest = stable_dir.join("node");
    copy_if_different(&runtime_dir.join("node"), &node_dest)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut perms = std::fs::metadata(&node_dest)
            .map_err(|e| e.to_string())?
            .permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&node_dest, perms).map_err(|e| e.to_string())?;
    }
    Ok(node_dest)
}

// Keep the per-user MCP server copy in lockstep with the installed app —
// runs once per launch, off the main thread. Without this the sync only
// happened when Settings was opened (mcp_status) or the one-click setup was
// clicked, so a user who updates the app but never opens Settings keeps
// serving the OLD MCP bundle to Claude/Codex indefinitely.
#[derive(Debug, Default)]
struct McpStartupPreflightResult {
    runtime_sync_error: Option<String>,
    migration_error: Option<String>,
    node_missing: bool,
    health_checked: bool,
    health_error: Option<String>,
    launcher_error: Option<String>,
    client_config_error: Option<String>,
}

// Keep startup ordering and best-effort error handling in one small seam. The
// concrete Tauri/file-system operations are supplied by the caller so the
// startup boundary can be tested without constructing a full Tauri app.
fn run_mcp_startup_preflight<Sync, Ensure, Detect, Health, Install, Configure>(
    sync_runtime: Sync,
    ensure_server: Ensure,
    detect_node: Detect,
    check_health: Health,
    install_launcher: Install,
    configure_clients: Configure,
) -> McpStartupPreflightResult
where
    Sync: FnOnce() -> Result<(), String>,
    Ensure: FnOnce() -> Result<(PathBuf, Option<PathBuf>), String>,
    Detect: FnOnce() -> Option<PathBuf>,
    Health: FnOnce(&Path, &Path) -> McpRuntimeHealth,
    Install: FnOnce() -> Result<PathBuf, String>,
    Configure: FnOnce(&Path) -> Result<(), String>,
{
    let runtime_sync_error = sync_runtime().err();
    let mut node_missing = false;
    let (health_checked, health_error, migration_error) = match ensure_server() {
        Ok((server, node)) => {
            let node = node.or_else(detect_node);
            match node {
                Some(node) => {
                    let health = check_health(&node, &server);
                    let health_error = if health.healthy {
                        None
                    } else {
                        Some(health.error.unwrap_or_else(|| "unknown error".to_string()))
                    };
                    (true, health_error, None)
                }
                None => {
                    node_missing = true;
                    (false, None, None)
                }
            }
        }
        Err(error) => (false, None, Some(error)),
    };
    let (launcher_error, client_config_error) = match install_launcher() {
        Ok(launcher) => (None, configure_clients(&launcher).err()),
        Err(error) => (Some(error), None),
    };

    McpStartupPreflightResult {
        runtime_sync_error,
        migration_error,
        node_missing,
        health_checked,
        health_error,
        launcher_error,
        client_config_error,
    }
}

pub(crate) fn sync_stable_mcp_server_on_startup<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    std::thread::spawn(move || {
        if crate::app_paths::uses_owned_home() {
            let _ = crate::startup::task("sync_stable_mcp_server_on_startup", || {
                crate::penguin_cli::sync_bundled_runtime(&app)?;
                mcp_install_to_local_clients_blocking(&app).map(|_| ())
            });
            return;
        }
        let client_config_app = app.clone();
        let result = run_mcp_startup_preflight(
            || crate::penguin_cli::sync_bundled_runtime(&app).map(|_| ()),
            || ensure_stable_mcp_server(&app),
            detect_node_path,
            check_mcp_server_runtime,
            install_stable_mcp_launcher,
            move |_| mcp_install_to_local_clients_blocking(&client_config_app).map(|_| ()),
        );
        if let Some(error) = result.runtime_sync_error {
            eprintln!("runtime sync failed before MCP install: {error}");
        }
        if let Some(error) = result.migration_error {
            eprintln!("MCP runtime migration failed: {error}");
        }
        if result.node_missing {
            eprintln!("MCP runtime health gate failed: Node.js not detected");
        } else if result.health_checked {
            if let Some(error) = result.health_error {
                eprintln!("MCP runtime health gate failed: {error}");
            }
        }
        if let Some(error) = result.launcher_error {
            eprintln!("MCP launcher migration failed: {error}");
        }
        if let Some(error) = result.client_config_error {
            eprintln!("MCP client configuration refresh failed: {error}");
        }
    });
}

const STABLE_MCP_LAUNCHER: &str = crate::penguin_cli::MCP_LAUNCHER_SCRIPT;

fn stable_mcp_launcher_path() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|home| home.join(".penguin/bin/penguin-mcp"))
}

fn install_stable_mcp_launcher() -> Result<PathBuf, String> {
    let home = crate::app_paths::home_dir().ok_or("No home directory")?;
    install_stable_mcp_launcher_at(&home)
}

fn install_stable_mcp_launcher_at(home: &Path) -> Result<PathBuf, String> {
    let launcher = home.join(".penguin/bin/penguin-mcp");
    let dir = launcher.parent().ok_or("MCP launcher has no parent")?;
    crate::app_paths::create_directory(dir)?;
    let script_path = dir.join("penguin-mcp-launcher.mjs");
    write_atomic(&script_path, STABLE_MCP_LAUNCHER)?;
    let wrapper = crate::app_paths::checked_launcher_wrapper(home, crate::app_paths::LauncherKind::Mcp)?;
    write_atomic(&launcher, &wrapper)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for path in [&launcher, &script_path] {
            if crate::app_paths::executable_owned(path)? { continue; }
            let mut permissions = std::fs::metadata(path)
                .map_err(|e| e.to_string())?
                .permissions();
            permissions.set_mode(0o755);
            std::fs::set_permissions(path, permissions).map_err(|e| e.to_string())?;
        }
    }
    Ok(launcher)
}

fn is_stable_mcp_client_target(command: &str, server: &str) -> bool {
    stable_mcp_launcher_path()
        .map(|launcher| command == launcher.to_string_lossy() && server.is_empty())
        .unwrap_or(false)
}

fn stable_mcp_launcher_healthy() -> bool {
    let Some(launcher) = stable_mcp_launcher_path() else {
        return false;
    };
    let target = launcher
        .parent()
        .map(|dir| dir.join("penguin-mcp-launcher.mjs"));
    match target {
        Some(target) => is_executable_file(&launcher) && is_executable_file(&target),
        None => false,
    }
}

fn is_executable_file(path: &Path) -> bool {
    if !path.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(path)
            .map(|meta| meta.permissions().mode() & 0o111 != 0)
            .unwrap_or(false)
    }
    #[cfg(not(unix))]
    {
        true
    }
}

// Generation identity: FNV-1a over the whole staged payload, not just
// index.js. Hashing only the entry point was wrong: index.js can be
// byte-identical while a sibling output or the vendored runtime changes, and
// the `.ready` short-circuit would then keep serving the OLD files under a
// build id that claims to be current. Path names are folded
// in too, so an added or removed file also moves the id.
fn hash_path_into(hash: &mut u64, path: &Path, rel: &str) {
    for byte in rel.as_bytes() {
        *hash ^= u64::from(*byte);
        *hash = hash.wrapping_mul(0x100000001b3);
    }
    if let Ok(bytes) = std::fs::read(path) {
        for byte in &bytes {
            *hash ^= u64::from(*byte);
            *hash = hash.wrapping_mul(0x100000001b3);
        }
    }
}

fn hash_tree_into(hash: &mut u64, dir: &Path, prefix: &str) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    // Sort for a deterministic id — read_dir order is filesystem-defined.
    let mut paths: Vec<PathBuf> = entries.filter_map(Result::ok).map(|e| e.path()).collect();
    paths.sort();
    for path in paths {
        let name = path
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_default();
        let rel = format!("{prefix}/{name}");
        if path.is_dir() {
            hash_tree_into(hash, &path, &rel);
        } else {
            hash_path_into(hash, &path, &rel);
        }
    }
}

fn generation_build_id(index_js: &Path) -> Result<String, String> {
    let dist = index_js
        .parent()
        .ok_or_else(|| format!("no parent for {}", index_js.display()))?;
    let stable_dir = dist
        .parent()
        .ok_or_else(|| format!("no stable dir for {}", index_js.display()))?;
    let mut hash = 0xcbf29ce484222325_u64;
    hash_tree_into(&mut hash, dist, "dist");
    hash_path_into(&mut hash, &stable_dir.join("package.json"), "package.json");
    hash_path_into(&mut hash, &stable_dir.join("node"), "node");
    hash_tree_into(&mut hash, &stable_dir.join("node_modules"), "node_modules");
    Ok(format!("{hash:016x}"))
}

fn write_atomic(path: &Path, content: &str) -> Result<(), String> {
    if crate::app_paths::write_owned_text(path, content)? { return Ok(()); }
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), rand_suffix()));
    std::fs::write(&tmp, content).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))
}

// Staged generation layout (1.16.2 update-propagation design):
//   ~/.penguin/mcp/generations/<buildId>/{dist,package.json,node,node_modules}
//   ~/.penguin/mcp/current -> generations/<buildId>     (atomic symlink swap)
//   ~/.penguin/mcp/manifest.json                        (written LAST — READY signal)
// A server launched from current/ never sees a half-copied mix of two app
// versions (the in-place legacy sync could hand a running server a NEW
// worker bundle against its OLD index.js on the next worker spawn). The
// manifest is what long-lived servers stat per tool call to learn an update
// landed. Legacy dist/ stays synced so configs written by older builds keep
// working until they are rewritten to current/.
fn stage_mcp_generation(dir: &Path, build_id: &str, app_version: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir.join("generations"))
        .map_err(|e| format!("create MCP generations directory: {e}"))?;
    let gen_dir = dir.join("generations").join(build_id);
    let ready = gen_dir.join(".ready");
    if !ready.exists() {
        let staging = dir.join(format!(".staging-{}-{}", std::process::id(), rand_suffix()));
        if staging.exists() {
            let _ = std::fs::remove_dir_all(&staging);
        }
        copy_dir_recursive(&dir.join("dist"), &staging.join("dist"))?;
        if dir.join("package.json").exists() {
            copy_if_different(&dir.join("package.json"), &staging.join("package.json"))?;
        }
        if dir.join("node_modules").is_dir() {
            copy_dir_recursive(&dir.join("node_modules"), &staging.join("node_modules"))?;
        }
        if dir.join("node").exists() {
            copy_if_different(&dir.join("node"), &staging.join("node"))?;
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                if let Ok(meta) = std::fs::metadata(staging.join("node")) {
                    let mut perms = meta.permissions();
                    perms.set_mode(0o755);
                    let _ = std::fs::set_permissions(staging.join("node"), perms);
                }
            }
        }
        std::fs::write(staging.join(".ready"), build_id).map_err(|e| e.to_string())?;
        if gen_dir.exists() {
            let _ = std::fs::remove_dir_all(&gen_dir);
        }
        std::fs::rename(&staging, &gen_dir).map_err(|e| format!("publish MCP generation: {e}"))?;
    }
    // Unix publishes through an atomic symlink swap; elsewhere the generation
    // directory itself is the pointer. Either way the manifest is written —
    // an early return without it would leave running servers with no update
    // signal at all, silently defeating the whole mechanism.
    #[cfg(unix)]
    let current = {
        let current = dir.join("current");
        let tmp = dir.join(format!(
            "current.tmp.{}.{}",
            std::process::id(),
            rand_suffix()
        ));
        let _ = std::fs::remove_file(&tmp);
        std::os::unix::fs::symlink(&gen_dir, &tmp).map_err(|e| e.to_string())?;
        std::fs::rename(&tmp, &current).map_err(|e| e.to_string())?;
        current
    };
    #[cfg(not(unix))]
    let current = gen_dir.clone();

    write_atomic(
        &dir.join("manifest.json"),
        &format!(
            "{}\n",
            serde_json::json!({
                "buildId": build_id,
                "appVersion": app_version,
                "schemaVersion": 1,
                "ready": true,
                "capabilityHash": "096b7a0e818e7296d76c6668c985305ffafa9c0c0cb31e2369b7ed8c3785ea7b",
                "cliEntry": "penguin.mjs",
                "mcpEntry": "dist/index.js",
                "nodePath": "node",
                "wasmPath": "wasm",
                "syncedAt": chrono_free_timestamp(),
            })
        ),
    )?;
    prune_old_generations(&dir.join("generations"), build_id);
    Ok(current)
}

// ISO-ish timestamp without pulling a chrono dependency.
fn chrono_free_timestamp() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("epoch:{secs}")
}

// Retention for superseded generations. A count-based rule ("keep one
// predecessor") deletes a generation that a still-running MCP server is
// executing from as soon as two updates land in a row — that server's next
// file load resolves a deleted path and its tools start failing. Age is the safer proxy for "nobody can still be running this":
// keep anything touched within the grace window, and never fewer than two
// predecessors regardless of age.
const GENERATION_GRACE_SECS: u64 = 14 * 24 * 60 * 60;
const GENERATION_MIN_KEPT: usize = 2;

fn prune_old_generations(generations_dir: &Path, keep_build_id: &str) {
    let Ok(entries) = std::fs::read_dir(generations_dir) else {
        return;
    };
    let now = std::time::SystemTime::now();
    let mut others: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(Result::ok)
        .filter(|entry| entry.file_name().to_string_lossy() != keep_build_id)
        .filter_map(|entry| {
            let path = entry.path();
            entry
                .metadata()
                .ok()
                .and_then(|m| m.modified().ok())
                .map(|t| (t, path))
        })
        .collect();
    others.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    for (index, (modified, path)) in others.into_iter().enumerate() {
        if index < GENERATION_MIN_KEPT {
            continue;
        }
        // A long-lived MCP stdio process owns a lease in its generation. Do
        // not delete code that an existing client may still execute, even if
        // it is older than the normal grace period.
        if generation_has_active_lease(&path) {
            continue;
        }
        let stale = now
            .duration_since(modified)
            .map(|age| age.as_secs() > GENERATION_GRACE_SECS)
            .unwrap_or(false);
        if stale {
            let _ = std::fs::remove_dir_all(path);
        }
    }
}

fn generation_has_active_lease(path: &Path) -> bool {
    std::fs::read_dir(path.join(".leases"))
        .map(|entries| entries.flatten().any(|entry| entry.path().is_file()))
        .unwrap_or(false)
}

// Single-flight: startup sync, mcp_status, install, and health check can all
// race here; concurrent stagers would fight over the symlink and tmp names.
static STABLE_SYNC_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Startup, the release welcome dialog and the manual Settings action can all
// request a refresh at the same time. Serialize config read/merge/write so an
// external edit cannot be lost between two concurrent Penguin writers.
static MCP_CLIENT_CONFIG_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

// Resolves BOTH the stable server path and the node binary to launch it with.
// Prefers the vendored runtime (a known Node) over guessing at a system Node — see
// detect_node_path's doc comment for why that guess is unreliable.
fn ensure_stable_mcp_server<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<(PathBuf, Option<PathBuf>), String> {
    let _guard = STABLE_SYNC_LOCK
        .lock()
        .map_err(|_| "stable sync lock poisoned".to_string())?;
    if let Ok((server, node)) = crate::penguin_cli::active_runtime_paths() {
        return Ok((server, Some(node)));
    }
    // A release install must never silently serve a legacy MCP tree after the
    // verified generation is missing or corrupt. Dev builds retain the old
    // workspace path because they intentionally do not ship bundled assets.
    if crate::app_paths::uses_owned_home() || !cfg!(debug_assertions) {
        return Err(
            "RUNTIME_NOT_INSTALLED: active versioned MCP runtime is unavailable".to_string(),
        );
    }
    let bundled = bundled_mcp_server_path(app)?;
    let dir = stable_mcp_dir().ok_or("No home directory")?;
    let server = sync_stable_mcp_files(&bundled, &dir)?;
    let node = match bundled_mcp_runtime_dir(app) {
        Some(runtime_dir) => Some(sync_stable_mcp_runtime(&runtime_dir, &dir)?),
        None => None,
    };
    // Stage the generation on top of the legacy layout; on any staging error
    // fall back to the legacy paths so an update never bricks the server.
    let version = app.package_info().version.to_string();
    match generation_build_id(&server).and_then(|id| stage_mcp_generation(&dir, &id, &version)) {
        Ok(current) => {
            let staged_server = current.join("dist").join("index.js");
            let staged_node = current.join("node");
            Ok((
                staged_server,
                if staged_node.exists() {
                    Some(staged_node)
                } else {
                    node
                },
            ))
        }
        Err(error) => {
            eprintln!("mcp generation staging failed (using legacy layout): {error}");
            Ok((server, node))
        }
    }
}

fn claude_desktop_configured_at(cfg_path: &Path) -> bool {
    std::fs::read_to_string(cfg_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v.get("mcpServers")?.get("penguin").cloned())
        .map(|penguin| {
            let command = penguin
                .get("command")
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            let server = penguin
                .get("args")
                .and_then(serde_json::Value::as_array)
                .and_then(|args| args.first())
                .and_then(serde_json::Value::as_str)
                .unwrap_or_default();
            is_stable_mcp_client_target(command, server)
        })
        .unwrap_or(false)
}

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
struct LegacyAliasDiagnostic {
    name: String,
    classification: String,
    safe_to_migrate: bool,
    reason: String,
}

#[derive(Debug, Clone, serde::Serialize, PartialEq, Eq)]
pub(crate) struct CanonicalMigrationResult {
    canonical: &'static str,
    written: bool,
    removed_aliases: Vec<String>,
    ambiguous_aliases: Vec<LegacyAliasDiagnostic>,
    preserved_servers: usize,
}

fn is_owned_penguin_target(command: &str, server: &str) -> bool {
    let normalized = format!("{command}\n{server}").to_ascii_lowercase();
    normalized.contains("/.penguin/")
        || normalized.contains("/.pengvi/")
        || normalized.contains("/pengvi/packages/mcp/")
        || normalized.contains("/penguin/packages/mcp/")
}

pub(crate) fn write_claude_desktop_mcp_config_at(
    cfg_path: &Path,
    node: &Path,
    server: &Path,
) -> Result<CanonicalMigrationResult, String> {
    if let Some(parent) = cfg_path.parent() { crate::app_paths::create_directory(parent)?; }
    let existing_raw = crate::app_paths::read_text(cfg_path)?;
    let mut root: serde_json::Value = match existing_raw.as_deref() {
        Some(raw) => serde_json::from_str(raw)
            .map_err(|e| format!("Existing config is not valid JSON: {e}"))?,
        None => serde_json::json!({}),
    };

    if !root.is_object() {
        return Err("Existing config root is not a JSON object".to_string());
    }

    let servers = root
        .as_object_mut()
        .unwrap()
        .entry("mcpServers")
        .or_insert_with(|| serde_json::json!({}));

    if !servers.is_object() {
        return Err("mcpServers field exists but is not an object".to_string());
    }

    let servers = servers.as_object_mut().unwrap();
    let mut removed_aliases = Vec::new();
    let mut ambiguous_aliases = Vec::new();
    if let Some(legacy) = servers.get("pengvi") {
        let command = legacy
            .get("command")
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        let legacy_server = legacy
            .get("args")
            .and_then(serde_json::Value::as_array)
            .and_then(|args| args.first())
            .and_then(serde_json::Value::as_str)
            .unwrap_or_default();
        if is_owned_penguin_target(command, legacy_server) {
            servers.remove("pengvi");
            removed_aliases.push("pengvi".to_string());
        } else {
            ambiguous_aliases.push(LegacyAliasDiagnostic {
                name: "pengvi".to_string(),
                classification: "name_collision".to_string(),
                safe_to_migrate: false,
                reason: "legacy name exists but its command/args are not recognizably Penguin"
                    .to_string(),
            });
        }
    }

    let args = if server.as_os_str().is_empty() {
        serde_json::json!([])
    } else {
        serde_json::json!([server.to_string_lossy()])
    };
    servers.insert(
        "penguin".to_string(),
        serde_json::json!({
            "command": node.to_string_lossy(),
            "args": args,
        }),
    );
    let preserved_servers = servers.len().saturating_sub(1);

    let pretty = serde_json::to_string_pretty(&root).map_err(|e| e.to_string())?;
    let written = existing_raw.as_deref() != Some(pretty.as_str());
    if written {
        write_atomic(cfg_path, &pretty)?;
    }
    Ok(CanonicalMigrationResult {
        canonical: "penguin",
        written,
        removed_aliases,
        ambiguous_aliases,
        preserved_servers,
    })
}

/// Read-only tools a healthy Penguin MCP server must list, and Codex must approve: the health check, always listed.
const REQUIRED_READ_ONLY_TOOLS: &[&str] = &["mcp_health"];

fn codex_mcp_configured_at(cfg_path: &Path) -> bool {
    let Ok(raw) = std::fs::read_to_string(cfg_path) else {
        return false;
    };
    let Ok(doc) = raw.parse::<DocumentMut>() else {
        return false;
    };

    let command = doc
        .get("mcp_servers")
        .and_then(|servers| servers.as_table_like())
        .and_then(|servers| servers.get("penguin"))
        .and_then(|penguin| penguin.as_table_like())
        .and_then(|penguin| penguin.get("command"))
        .and_then(|command| command.as_str())
        .unwrap_or_default();
    let server = doc
        .get("mcp_servers")
        .and_then(|servers| servers.as_table_like())
        .and_then(|servers| servers.get("penguin"))
        .and_then(|penguin| penguin.as_table_like())
        .and_then(|penguin| penguin.get("args"))
        .and_then(Item::as_array)
        .and_then(|args| args.get(0))
        .and_then(toml_edit::Value::as_str)
        .unwrap_or_default();
    let approval_mode = doc
        .get("mcp_servers")
        .and_then(|servers| servers.as_table_like())
        .and_then(|servers| servers.get("penguin"))
        .and_then(|penguin| penguin.as_table_like())
        .and_then(|penguin| penguin.get("default_tools_approval_mode"))
        .and_then(Item::as_str)
        .unwrap_or_default();
    let read_tool_approved = |name: &str| {
        doc.get("mcp_servers")
            .and_then(|servers| servers.as_table_like())
            .and_then(|servers| servers.get("penguin"))
            .and_then(|penguin| penguin.as_table_like())
            .and_then(|penguin| penguin.get("tools"))
            .and_then(|tools| tools.as_table_like())
            .and_then(|tools| tools.get(name))
            .and_then(|tool| tool.as_table_like())
            .and_then(|tool| tool.get("approval_mode"))
            .and_then(Item::as_str)
            == Some("approve")
    };
    is_stable_mcp_client_target(command, server)
        && approval_mode == "writes"
        && REQUIRED_READ_ONLY_TOOLS
            .iter()
            .all(|name| read_tool_approved(name))
}

#[derive(Debug)]
struct McpRuntimeHealth {
    healthy: bool,
    error: Option<String>,
    generation: Option<McpServerGeneration>,
    read_only_tools: Vec<String>,
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct McpServerGeneration {
    running_build_id: Option<String>,
    available_build_id: Option<String>,
    outdated: bool,
    action: Option<String>,
}

fn parse_mcp_initialize_response(stdout: &str) -> Result<(), String> {
    for line in stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let server_name = value
            .get("result")
            .and_then(|result| result.get("serverInfo"))
            .and_then(|info| info.get("name"))
            .and_then(|name| name.as_str());
        if server_name == Some("penguin-mcp") {
            return Ok(());
        }
    }
    Err("MCP server did not return a valid initialize response".to_string())
}

fn parse_mcp_health_response(stdout: &str) -> Result<McpServerGeneration, String> {
    for line in stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(content) = value
            .get("result")
            .and_then(|result| result.get("content"))
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        for item in content {
            let Some(text) = item.get("text").and_then(serde_json::Value::as_str) else {
                continue;
            };
            let Ok(health) = serde_json::from_str::<serde_json::Value>(text) else {
                continue;
            };
            let Some(generation) = health.get("serverGeneration") else {
                continue;
            };
            return Ok(McpServerGeneration {
                running_build_id: generation
                    .get("runningBuildId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                available_build_id: generation
                    .get("availableBuildId")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
                outdated: generation
                    .get("outdated")
                    .and_then(serde_json::Value::as_bool)
                    .unwrap_or(false),
                action: generation
                    .get("action")
                    .and_then(serde_json::Value::as_str)
                    .map(str::to_string),
            });
        }
    }
    Err("MCP server did not return a valid mcp_health response".to_string())
}

fn parse_mcp_read_only_tools(stdout: &str) -> Result<Vec<String>, String> {
    for line in stdout
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
    {
        let Ok(value) = serde_json::from_str::<serde_json::Value>(line) else {
            continue;
        };
        let Some(tools) = value
            .get("result")
            .and_then(|result| result.get("tools"))
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        let mut names: Vec<String> = tools
            .iter()
            .filter(|tool| {
                tool.get("annotations")
                    .and_then(|annotations| annotations.get("readOnlyHint"))
                    .and_then(serde_json::Value::as_bool)
                    == Some(true)
            })
            .filter_map(|tool| tool.get("name").and_then(serde_json::Value::as_str))
            .map(str::to_string)
            .collect();
        names.sort();
        names.dedup();
        if REQUIRED_READ_ONLY_TOOLS
            .iter()
            .all(|required| names.iter().any(|name| name == required))
        {
            return Ok(names);
        }
        return Err("MCP tools/list omitted required read-only Penguin tools".to_string());
    }
    Err("MCP server did not return a valid tools/list response".to_string())
}

fn mcp_generation_root(server: &Path) -> Option<PathBuf> {
    for ancestor in server.ancestors() {
        if !ancestor.join("manifest.json").is_file() {
            continue;
        }
        if ancestor.file_name().and_then(|name| name.to_str()) == Some("current") {
            return ancestor.parent().map(Path::to_path_buf);
        }
        return Some(ancestor.to_path_buf());
    }
    None
}

fn check_mcp_server_runtime(node: &Path, server: &Path) -> McpRuntimeHealth {
    if !node.exists() {
        return McpRuntimeHealth {
            healthy: false,
            error: Some(format!("Node.js binary not found: {}", node.display())),
            generation: None,
            read_only_tools: Vec::new(),
        };
    }
    if !server.exists() {
        return McpRuntimeHealth {
            healthy: false,
            error: Some(format!(
                "Bundled MCP server not found: {}",
                server.display()
            )),
            generation: None,
            read_only_tools: Vec::new(),
        };
    }

    let mut command = match crate::app_paths::child_command(node) {
        Ok(command) => command,
        Err(error) => {
            return McpRuntimeHealth {
                healthy: false,
                error: Some(error),
                generation: None,
                read_only_tools: Vec::new(),
            }
        }
    };
    command
        .arg(server)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(root) = mcp_generation_root(server) {
        command.env("PENGUIN_RUNTIME_ROOT", root);
    }
    let child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            return McpRuntimeHealth {
                healthy: false,
                error: Some(format!("Failed to start MCP server: {e}")),
                generation: None,
                read_only_tools: Vec::new(),
            }
        }
    };

    const MCP_INITIALIZE_REQUEST: &str = r#"{"jsonrpc":"2.0","id":0,"method":"initialize","params":{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"penguin-settings-check","version":"0.0.0"}}}"#;
    const MCP_HEALTH_REQUEST: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"mcp_health","arguments":{}}}"#;
    const MCP_LIST_TOOLS_REQUEST: &str =
        r#"{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}"#;
    // Drain both pipes while the child runs: tools/list can exceed the OS pipe
    // capacity. Waiting for exit first deadlocks a healthy server's response.
    let request = format!("{MCP_INITIALIZE_REQUEST}\n{{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}}\n{MCP_HEALTH_REQUEST}\n{MCP_LIST_TOOLS_REQUEST}\n");
    let output = match crate::runtime::penguin_runtime::collect_probe(child, Some(request.as_bytes()), Duration::from_millis(1500)) {
        Ok(output) => output,
        Err(error) => return McpRuntimeHealth {
            healthy: false,
            error: Some(format!("MCP initialize probe failed (1500ms deadline): {error}")),
            generation: None,
            read_only_tools: Vec::new(),
        },
    };

    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();

    if !output.status.success() {
        return McpRuntimeHealth {
            healthy: false,
            error: Some(if stderr.is_empty() {
                format!("MCP server exited with status {}", output.status)
            } else {
                stderr
            }),
            generation: None,
            read_only_tools: Vec::new(),
        };
    }

    match (
        parse_mcp_initialize_response(&stdout),
        parse_mcp_read_only_tools(&stdout),
    ) {
        (Ok(()), Ok(read_only_tools)) => McpRuntimeHealth {
            healthy: true,
            error: None,
            generation: parse_mcp_health_response(&stdout).ok(),
            read_only_tools,
        },
        (initialize, tools) => {
            let error = initialize
                .err()
                .or_else(|| tools.err())
                .unwrap_or_else(|| "MCP runtime probe failed".to_string());
            McpRuntimeHealth {
                healthy: false,
                error: Some(if stderr.is_empty() {
                    error
                } else {
                    format!("{error}. stderr: {stderr}")
                }),
                generation: None,
                read_only_tools: Vec::new(),
            }
        }
    }
}

/// The longest Penguin's MCP server waits for one tool call (`bridgeTimeoutMs` in packages/mcp/src/bridge-tools.ts): the
/// longest tool limit, the owner's confirm window and the server's 15 s margin. Codex waits that long for an answer.
fn codex_tool_timeout_secs() -> f64 {
    crate::ai_bridge::registry::ensure_registered();
    let longest = crate::ai_bridge::registry::tools().iter().map(|t| t.handler.timeout().as_secs()).max().unwrap_or(0);
    (longest + crate::ai_bridge::confirm::DEFAULT_TIMEOUT.as_secs() + 15) as f64
}

pub(crate) fn write_codex_mcp_config_at(
    cfg_path: &Path,
    node: &Path,
    server: &Path,
    read_only_tools: &[String],
) -> Result<CanonicalMigrationResult, String> {
    if !REQUIRED_READ_ONLY_TOOLS
        .iter()
        .all(|required| read_only_tools.iter().any(|name| name == required))
    {
        return Err("MCP read-only tool manifest is missing required Penguin tools".to_string());
    }
    if let Some(parent) = cfg_path.parent() { crate::app_paths::create_directory(parent)?; }
    let existing_raw = crate::app_paths::read_text(cfg_path)?;
    let mut doc = if let Some(raw) = existing_raw.as_deref() {
        if raw.trim().is_empty() {
            DocumentMut::new()
        } else {
            raw.parse::<DocumentMut>()
                .map_err(|e| format!("Existing Codex config is not valid TOML: {e}"))?
        }
    } else {
        DocumentMut::new()
    };

    let servers_item = doc
        .as_table_mut()
        .entry("mcp_servers")
        .or_insert_with(|| Item::Table(Table::new()));

    if !servers_item.is_table_like() {
        return Err("mcp_servers field exists but is not a TOML table".to_string());
    }

    let servers = servers_item
        .as_table_like_mut()
        .ok_or_else(|| "mcp_servers field exists but is not a TOML table".to_string())?;
    let legacy_target = servers
        .get("pengvi")
        .and_then(Item::as_table_like)
        .map(|legacy| {
            let command = legacy
                .get("command")
                .and_then(Item::as_str)
                .unwrap_or_default()
                .to_string();
            let legacy_server = legacy
                .get("args")
                .and_then(Item::as_array)
                .and_then(|args| args.get(0))
                .and_then(toml_edit::Value::as_str)
                .unwrap_or_default()
                .to_string();
            (command, legacy_server)
        });
    let mut removed_aliases = Vec::new();
    let mut ambiguous_aliases = Vec::new();
    if let Some((command, legacy_server)) = legacy_target {
        if is_owned_penguin_target(&command, &legacy_server) {
            servers.remove("pengvi");
            removed_aliases.push("pengvi".to_string());
        } else {
            ambiguous_aliases.push(LegacyAliasDiagnostic {
                name: "pengvi".to_string(),
                classification: "name_collision".to_string(),
                safe_to_migrate: false,
                reason: "legacy name exists but its command/args are not recognizably Penguin"
                    .to_string(),
            });
        }
    }

    let mut args = Array::new();
    if !server.as_os_str().is_empty() {
        args.push(server.to_string_lossy().to_string());
    }

    // The entry is Penguin's, but a key the user added to it (env, enabled, startup_timeout_sec…) stays. Another
    // transport's keys go: Penguin's server is the `command` one, and Codex may refuse an entry naming two.
    let mut penguin = servers.get("penguin").cloned().and_then(|item| item.into_table().ok()).unwrap_or_default();
    penguin.retain(|key, _| {
        !["command", "args", "default_tools_approval_mode", "tool_timeout_sec", "tools", "url", "bearer_token_env_var", "http_headers", "env_http_headers"].contains(&key)
    });
    penguin["command"] = value(node.to_string_lossy().to_string());
    penguin["args"] = value(args);
    // Codex's `approval_policy = "never"` otherwise blocks even read-only MCP
    // calls in a fresh non-interactive session. The bundled MCP manifest marks
    // reads with `readOnlyHint`; `writes` auto-allows only those reads while
    // preserving confirmation for every write.
    penguin["default_tools_approval_mode"] = value("writes");
    // Codex gives up on a tool call after 60 s by default; Penguin's own calls can take longer (PLAN D16b).
    penguin["tool_timeout_sec"] = value(codex_tool_timeout_secs());
    let mut tools = Table::new();
    for name in read_only_tools {
        let mut tool = Table::new();
        tool["approval_mode"] = value("approve");
        tools.insert(name, Item::Table(tool));
    }
    penguin["tools"] = Item::Table(tools);

    servers.insert("penguin", Item::Table(penguin));
    let preserved_servers = servers.len().saturating_sub(1);
    let rendered = doc.to_string();
    let written = existing_raw.as_deref() != Some(rendered.as_str());
    if written {
        write_atomic(cfg_path, &rendered)?;
    }
    Ok(CanonicalMigrationResult {
        canonical: "penguin",
        written,
        removed_aliases,
        ambiguous_aliases,
        preserved_servers,
    })
}

#[derive(serde::Serialize)]
pub(crate) struct McpStatus {
    server_name: String,
    bundled_server_path: Option<String>,
    node_path: Option<String>,
    launcher_path: Option<String>,
    claude_desktop_config_path: Option<String>,
    claude_desktop_configured: bool,
    claude_code_config_path: Option<String>,
    claude_code_configured: bool,
    codex_config_path: Option<String>,
    codex_configured: bool,
    gemini_config_path: Option<String>,
    gemini_configured: bool,
    antigravity_config_path: Option<String>,
    antigravity_configured: bool,
    /// Clients found on this machine (detected_local_clients names); the page shows the rest as not installed.
    installed_clients: Vec<String>,
    configured: bool,
    #[serde(rename = "launcherHealthy")]
    launcher_healthy: bool,
    #[serde(rename = "initializeHealthy")]
    initialize_healthy: Option<bool>,
    #[serde(rename = "clientRestartRequired")]
    client_restart_required: Option<bool>,
    #[serde(rename = "runtimeOutdated")]
    runtime_outdated: Option<bool>,
}

#[tauri::command]
pub(crate) async fn mcp_status<R: tauri::Runtime>(app: tauri::AppHandle<R>) -> McpStatus {
    // The status probe still does blocking work (stable-copy dist sync,
    // login-shell node detection on dev builds, config parses), so it runs on
    // the blocking pool — as a sync command it ran on the macOS main thread
    // and froze the whole UI on every Settings open. The node health smoke
    // test is NOT here: it takes up to 1500ms, so it lives in the separate
    // mcp_server_health command and the UI fires it without waiting.
    match tauri::async_runtime::spawn_blocking(move || mcp_status_blocking(&app)).await {
        Ok(status) => status,
        Err(_) => McpStatus {
            server_name: "penguin".to_string(),
            bundled_server_path: None,
            node_path: None,
            launcher_path: None,
            claude_desktop_config_path: None,
            claude_desktop_configured: false,
            claude_code_config_path: None,
            claude_code_configured: false,
            codex_config_path: None,
            codex_configured: false,
            gemini_config_path: None,
            gemini_configured: false,
            antigravity_config_path: None,
            antigravity_configured: false,
            installed_clients: Vec::new(),
            configured: false,
            launcher_healthy: false,
            initialize_healthy: None,
            client_restart_required: None,
            runtime_outdated: None,
        },
    }
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct McpInstallResult {
    message: String,
    wrote_config: bool,
    changed_clients: Vec<String>,
    unchanged_clients: Vec<String>,
    skipped_clients: Vec<String>,
    failed_clients: Vec<String>,
}

#[derive(Debug, serde::Serialize)]
pub(crate) struct McpServerHealth {
    healthy: bool,
    error: Option<String>,
    #[serde(rename = "initializeHealthy")]
    initialize_healthy: bool,
    #[serde(rename = "clientRestartRequired")]
    client_restart_required: Option<bool>,
    #[serde(rename = "runtimeOutdated")]
    runtime_outdated: Option<bool>,
    #[serde(rename = "serverGeneration")]
    server_generation: Option<McpServerGeneration>,
}

// Slow path: spawns the bundled server under node and waits for a real MCP
// initialize response (up to 1500ms). Split from mcp_status so Settings can
// render config state instantly and fill the health badge in when this lands.
#[tauri::command]
pub(crate) async fn mcp_server_health<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> McpServerHealth {
    let task = tauri::async_runtime::spawn_blocking(move || {
        let (bundled, vendored_node) = match ensure_stable_mcp_server(&app) {
            Ok((server, node)) => (Some(server), node),
            Err(_) => (bundled_mcp_server_path(&app).ok(), None),
        };
        let node = vendored_node.or_else(detect_node_path);
        match (node, bundled) {
            (Some(node), Some(server)) => {
                let health = check_mcp_server_runtime(&node, &server);
                McpServerHealth {
                    healthy: health.healthy,
                    initialize_healthy: health.healthy,
                    error: health.error,
                    client_restart_required: health
                        .generation
                        .as_ref()
                        .map(|generation| generation.outdated),
                    runtime_outdated: health
                        .generation
                        .as_ref()
                        .map(|generation| generation.outdated),
                    server_generation: health.generation,
                }
            }
            (None, _) => McpServerHealth {
                healthy: false,
                error: Some("Node.js not detected".to_string()),
                initialize_healthy: false,
                client_restart_required: None,
                runtime_outdated: None,
                server_generation: None,
            },
            (_, None) => McpServerHealth {
                healthy: false,
                error: Some("Bundled MCP server missing".to_string()),
                initialize_healthy: false,
                client_restart_required: None,
                runtime_outdated: None,
                server_generation: None,
            },
        }
    });
    match task.await {
        Ok(health) => health,
        Err(e) => McpServerHealth {
            healthy: false,
            error: Some(format!("health check task failed: {e}")),
            initialize_healthy: false,
            client_restart_required: None,
            runtime_outdated: None,
            server_generation: None,
        },
    }
}

fn mcp_status_blocking<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> McpStatus {
    // Prefer the stable per-user copy (and refresh it while we're here so app
    // updates propagate); fall back to the in-bundle path for diagnostics.
    let (bundled, vendored_node) = match ensure_stable_mcp_server(app) {
        Ok((server, node)) => (Some(server), node),
        Err(_) => (bundled_mcp_server_path(app).ok(), None),
    };
    // The vendored runtime's node (known-matching ABI) wins when the app
    // shipped one; only guess at a system node as a last resort (dev builds).
    let node = vendored_node.or_else(detect_node_path);
    let cfg_path = claude_desktop_config_path();
    let claude_code_cfg_path = claude_code_config_path();
    let codex_cfg_path = codex_config_path();

    let claude_configured = cfg_path
        .as_ref()
        .map(|p| claude_desktop_configured_at(p))
        .unwrap_or(false);
    // Same mcpServers JSON shape — the desktop checker works for ~/.claude.json.
    let claude_code_configured = claude_code_cfg_path
        .as_ref()
        .map(|p| claude_desktop_configured_at(p))
        .unwrap_or(false);
    let codex_configured = codex_cfg_path
        .as_ref()
        .map(|p| codex_mcp_configured_at(p))
        .unwrap_or(false);
    let home = crate::app_paths::home_dir();
    let gemini_cfg_path = home.as_ref().map(|h| h.join(".gemini/settings.json"));
    let antigravity_cfg_path = home.as_ref().map(|h| h.join(".gemini/antigravity/mcp_config.json"));
    // Same mcpServers JSON shape again.
    let gemini_configured = gemini_cfg_path.as_ref().is_some_and(|p| claude_desktop_configured_at(p));
    let antigravity_configured = antigravity_cfg_path.as_ref().is_some_and(|p| claude_desktop_configured_at(p));
    let installed_clients = home
        .as_ref()
        .map(|h| detected_local_clients(h).into_iter().map(|(name, _)| name.to_string()).collect())
        .unwrap_or_default();
    let configured = claude_configured || claude_code_configured || codex_configured || gemini_configured || antigravity_configured;

    McpStatus {
        server_name: "penguin".to_string(),
        bundled_server_path: bundled.map(|p| p.to_string_lossy().to_string()),
        node_path: node.map(|p| p.to_string_lossy().to_string()),
        launcher_path: stable_mcp_launcher_path().map(|p| p.to_string_lossy().to_string()),
        claude_desktop_config_path: cfg_path.map(|p| p.to_string_lossy().to_string()),
        claude_desktop_configured: claude_configured,
        claude_code_config_path: claude_code_cfg_path.map(|p| p.to_string_lossy().to_string()),
        claude_code_configured,
        codex_config_path: codex_cfg_path.map(|p| p.to_string_lossy().to_string()),
        codex_configured,
        gemini_config_path: gemini_cfg_path.map(|p| p.to_string_lossy().to_string()),
        gemini_configured,
        antigravity_config_path: antigravity_cfg_path.map(|p| p.to_string_lossy().to_string()),
        antigravity_configured,
        installed_clients,
        configured,
        launcher_healthy: stable_mcp_launcher_healthy(),
        // mcp_status is intentionally a fast config probe. The separate
        // mcp_server_health command fills this local initialize gate; null is
        // deliberate and must not be rendered as a failed initialize.
        initialize_healthy: None,
        // Config writes cannot observe whether an external client has loaded
        // the new entry, so keep this conservative until that client restarts.
        // This fast status probe cannot observe whether an external client
        // has loaded its config or which generation that client is running.
        // `null` is deliberate; the local MCP probe reports its own signal.
        client_restart_required: None,
        runtime_outdated: None,
    }
}

// Which AI clients exist on THIS machine. Configure only those — machines
// differ, and writing config for an uninstalled client scaffolds junk dirs it
// may later misread. Detection = the client's own state dir/file exists.
fn detected_local_clients(home: &std::path::Path) -> Vec<(&'static str, PathBuf)> {
    let mut clients = Vec::new();
    let desktop_dir = home.join("Library/Application Support/Claude");
    if desktop_dir.is_dir() {
        clients.push((
            "Claude Desktop",
            desktop_dir.join("claude_desktop_config.json"),
        ));
    }
    if home.join(".claude.json").exists() || home.join(".claude").is_dir() {
        clients.push(("Claude Code", home.join(".claude.json")));
    }
    if home.join(".codex").is_dir() {
        clients.push(("Codex CLI", home.join(".codex/config.toml")));
    }
    // Antigravity also keeps its state under ~/.gemini, so the bare dir does not mean Gemini CLI is installed.
    // shortcut: files Gemini CLI writes on first run, not a PATH lookup (GUI PATH misses npm globals); add one if users report misses.
    let gemini = home.join(".gemini");
    if gemini.join("settings.json").exists() || gemini.join("installation_id").exists() {
        clients.push(("Gemini CLI", gemini.join("settings.json")));
    }
    if gemini.join("antigravity").is_dir() {
        clients.push(("Antigravity", gemini.join("antigravity/mcp_config.json")));
    }
    clients
}

// Writes the penguin entry for one detected client. Gemini CLI and Antigravity use the same mcpServers JSON shape as
// Claude; their original file is copied to <file>.penguin-backup once, before Penguin first touches it.
fn write_client_config(name: &str, cfg_path: &Path, launcher: &Path, read_only_tools: &[String]) -> Result<CanonicalMigrationResult, String> {
    match name {
        "Codex CLI" => write_codex_mcp_config_at(cfg_path, launcher, Path::new(""), read_only_tools),
        "Gemini CLI" | "Antigravity" => {
            let backup = cfg_path.with_file_name(format!("{}.penguin-backup", cfg_path.file_name().unwrap_or_default().to_string_lossy()));
            // Only a file the merge can read gets written, so only that one needs a backup.
            if let (Some(raw), false) = (crate::app_paths::read_text(cfg_path)?, backup.exists()) {
                if serde_json::from_str::<serde_json::Value>(&raw).is_ok() { write_atomic(&backup, &raw)?; }
            }
            write_claude_desktop_mcp_config_at(cfg_path, launcher, Path::new(""))
        }
        // ~/.claude.json uses the same mcpServers shape as Claude Desktop, and the merge preserves all of its other state.
        _ => write_claude_desktop_mcp_config_at(cfg_path, launcher, Path::new("")),
    }
}

#[tauri::command]
pub(crate) async fn mcp_install_to_local_clients<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<McpInstallResult, String> {
    // Same blocking profile as mcp_status (stable-copy sync + node detection);
    // keep it off the main thread so the Settings UI stays responsive.
    tauri::async_runtime::spawn_blocking(move || mcp_install_to_local_clients_blocking(&app))
        .await
        .map_err(|e| format!("install task failed: {e}"))?
}

fn mcp_install_to_local_clients_blocking<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<McpInstallResult, String> {
    let (server, bundled_node) = ensure_stable_mcp_server(app)?;
    let node = bundled_node
        .or_else(detect_node_path)
        .ok_or("Node.js not detected for MCP tool manifest validation")?;
    let result = install_local_clients_for_runtime(&node, &server)?;
    // The Penguin Skill comes with MCP setup (startup, the settings button, the welcome dialog), never from an AI tool.
    if let Some(home) = crate::app_paths::home_dir() {
        let configured: Vec<String> = result.changed_clients.iter().chain(&result.unchanged_clients).cloned().collect();
        let version = app.package_info().version.to_string();
        for (client, outcome) in crate::penguin_skill::install_with_mcp_at(&home, &version, &configured) {
            eprintln!("[penguin-skill] {client}: {outcome}");
        }
    }
    Ok(result)
}

pub(crate) fn install_local_clients_for_runtime(node: &Path, server: &Path) -> Result<McpInstallResult, String> {
    let health = check_mcp_server_runtime(node, server);
    if !health.healthy {
        return Err(health
            .error
            .unwrap_or_else(|| "MCP runtime validation failed".to_string()));
    }
    let read_only_tools = health.read_only_tools;
    let _config_guard = MCP_CLIENT_CONFIG_LOCK
        .lock()
        .map_err(|_| "MCP client configuration lock poisoned".to_string())?;
    let launcher = install_stable_mcp_launcher()?;
    let home = crate::app_paths::home_dir().ok_or("No home directory")?;

    let clients = detected_local_clients(&home);
    if clients.is_empty() {
        return Err(
            "未检测到 Claude Desktop / Claude Code / Codex / Gemini CLI / Antigravity — 先安装任意一个再配置 MCP".to_string(),
        );
    }
    let (changed_clients, unchanged_clients, failed_clients) = configure_clients(&clients, &launcher, &read_only_tools);
    if changed_clients.is_empty() && unchanged_clients.is_empty() {
        return Err(failed_clients.join("\n"));
    }
    let configured: Vec<String> = clients
        .iter()
        .filter(|(name, _)| changed_clients.iter().chain(&unchanged_clients).any(|done| done == name))
        .map(|(name, cfg_path)| format!("{} ({})", name, cfg_path.display()))
        .collect();
    let all = ["Claude Desktop", "Claude Code", "Codex CLI", "Gemini CLI", "Antigravity"];
    let skipped: Vec<&str> = all
        .iter()
        .filter(|n| !clients.iter().any(|(c, _)| c == *n))
        .copied()
        .collect();
    let mut msg = format!(
        "Configured penguin MCP server for {}. Restart the clients to pick it up.",
        configured.join(", ")
    );
    if !skipped.is_empty() {
        msg.push_str(&format!(
            " Skipped (not installed): {}.",
            skipped.join(", ")
        ));
    }
    Ok(McpInstallResult {
        message: msg,
        wrote_config: !changed_clients.is_empty(),
        changed_clients,
        unchanged_clients,
        skipped_clients: skipped.iter().map(|name| (*name).to_string()).collect(),
        failed_clients,
    })
}

type ClientRun = (Vec<String>, Vec<String>, Vec<String>);

// Configures each client on its own: one unreadable config (say a commented Gemini settings.json) must not leave the
// clients after it unconfigured. Returns (changed, unchanged, failed as "name: error").
fn configure_clients(clients: &[(&str, PathBuf)], launcher: &Path, read_only_tools: &[String]) -> ClientRun {
    let (mut changed, mut unchanged, mut failed) = (Vec::new(), Vec::new(), Vec::new());
    for (name, cfg_path) in clients {
        match write_client_config(name, cfg_path, launcher, read_only_tools) {
            Ok(result) if result.written => changed.push(name.to_string()),
            Ok(_) => unchanged.push(name.to_string()),
            Err(error) => failed.push(format!("{name}: {error} ({})", cfg_path.display())),
        }
    }
    (changed, unchanged, failed)
}

#[cfg(test)]
mod mcp_config_tests {
    use super::*;
    use std::fs;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn scratch_dir(label: &str) -> PathBuf {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        #[cfg(unix)]
        if crate::app_paths::uses_owned_home() {
            return crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap()
                .ensure_dir(&format!("test-fixtures/mcp-{label}-{nonce}")).unwrap();
        }
        let dir = std::env::temp_dir().join(format!("pengvi-{label}-{nonce}"));
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    // Stage a legacy-layout stable dir the way sync_stable_mcp_files leaves it.
    fn seed_legacy_layout(dir: &Path, server_body: &str) {
        fs::create_dir_all(dir.join("dist")).unwrap();
        fs::write(dir.join("dist").join("index.js"), server_body).unwrap();
        fs::write(dir.join("dist").join("result-text.js"), "worker").unwrap();
        fs::write(dir.join("package.json"), "{\"type\":\"module\"}").unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn stable_launcher_install_makes_wrapper_and_target_executable() {
        use std::os::unix::fs::PermissionsExt;

        let home = scratch_dir("launcher-permissions");
        if crate::app_paths::uses_owned_home() {
            assert!(install_stable_mcp_launcher_at(&home).is_err(), "an arbitrary nested directory cannot replace the validated owned HOME");
            fs::remove_dir_all(home).unwrap();
            return;
        }
        let launcher = install_stable_mcp_launcher_at(&home).unwrap();
        let target = launcher.parent().unwrap().join("penguin-mcp-launcher.mjs");

        assert_eq!(launcher, home.join(".penguin/bin/penguin-mcp"));
        assert_eq!(
            fs::metadata(&launcher).unwrap().permissions().mode() & 0o777,
            0o755,
            "stable shell wrapper must be installed with mode 0755",
        );
        assert_eq!(
            fs::metadata(&target).unwrap().permissions().mode() & 0o777,
            0o755,
            "launcher target must be installed with mode 0755",
        );

        assert!(!stable_mcp_launcher_path()
            .map(|path| path == launcher)
            .unwrap_or(false));
        fs::remove_dir_all(home).unwrap();
    }

    #[test]
    fn startup_preflight_runs_sync_health_gate_and_launcher_install_in_order() {
        use std::sync::{Arc, Mutex};

        let events = Arc::new(Mutex::new(Vec::new()));
        let record = |event: &'static str, events: &Arc<Mutex<Vec<&'static str>>>| {
            events.lock().unwrap().push(event);
        };
        let result = run_mcp_startup_preflight(
            {
                let events = Arc::clone(&events);
                move || {
                    record("runtime-sync", &events);
                    Ok(())
                }
            },
            {
                let events = Arc::clone(&events);
                move || {
                    record("ensure-server", &events);
                    Ok((PathBuf::from("server"), Some(PathBuf::from("node"))))
                }
            },
            {
                let events = Arc::clone(&events);
                move || {
                    record("detect-node", &events);
                    Some(PathBuf::from("detected-node"))
                }
            },
            {
                let events = Arc::clone(&events);
                move |node: &Path, server: &Path| {
                    assert_eq!(node, Path::new("node"));
                    assert_eq!(server, Path::new("server"));
                    record("initialize-health", &events);
                    McpRuntimeHealth {
                        healthy: true,
                        error: None,
                        generation: None,
                        read_only_tools: vec!["penguin_guide".to_string()],
                    }
                }
            },
            {
                let events = Arc::clone(&events);
                move || {
                    record("launcher-install", &events);
                    Ok(PathBuf::from("launcher"))
                }
            },
            {
                let events = Arc::clone(&events);
                move |launcher: &Path| {
                    assert_eq!(launcher, Path::new("launcher"));
                    record("client-configure", &events);
                    Ok(())
                }
            },
        );

        assert_eq!(
            *events.lock().unwrap(),
            vec![
                "runtime-sync",
                "ensure-server",
                "initialize-health",
                "launcher-install",
                "client-configure"
            ]
        );
        assert!(result.runtime_sync_error.is_none());
        assert!(result.migration_error.is_none());
        assert!(result.health_checked);
        assert!(result.health_error.is_none());
        assert!(!result.node_missing);
        assert!(result.launcher_error.is_none());
        assert!(result.client_config_error.is_none());
    }

    #[test]
    fn startup_preflight_continues_launcher_install_when_sync_or_migration_fails() {
        use std::sync::{Arc, Mutex};

        let events = Arc::new(Mutex::new(Vec::new()));
        let result = run_mcp_startup_preflight(
            {
                let events = Arc::clone(&events);
                move || {
                    events.lock().unwrap().push("runtime-sync");
                    Err("sync failed".to_string())
                }
            },
            {
                let events = Arc::clone(&events);
                move || {
                    events.lock().unwrap().push("ensure-server");
                    Err("migration failed".to_string())
                }
            },
            || Some(PathBuf::from("node")),
            |_, _| panic!("initialize health must not run without a server"),
            {
                let events = Arc::clone(&events);
                move || {
                    events.lock().unwrap().push("launcher-install");
                    Ok(PathBuf::from("launcher"))
                }
            },
            {
                let events = Arc::clone(&events);
                move |_| {
                    events.lock().unwrap().push("client-configure");
                    Ok(())
                }
            },
        );

        assert_eq!(
            *events.lock().unwrap(),
            vec![
                "runtime-sync",
                "ensure-server",
                "launcher-install",
                "client-configure"
            ]
        );
        assert_eq!(result.runtime_sync_error.as_deref(), Some("sync failed"));
        assert_eq!(result.migration_error.as_deref(), Some("migration failed"));
        assert!(!result.health_checked);
        assert!(!result.node_missing);
        assert!(result.launcher_error.is_none());
        assert!(result.client_config_error.is_none());
    }

    #[test]
    fn startup_preflight_reports_missing_node_but_still_installs_launcher() {
        let result = run_mcp_startup_preflight(
            || Ok(()),
            || Ok((PathBuf::from("server"), None)),
            || None,
            |_, _| panic!("initialize health must not run without Node.js"),
            || Ok(PathBuf::from("launcher")),
            |_| Ok(()),
        );

        assert!(result.migration_error.is_none());
        assert!(!result.health_checked);
        assert!(result.node_missing);
        assert!(result.health_error.is_none());
        assert!(result.launcher_error.is_none());
        assert!(result.client_config_error.is_none());
    }

    #[test]
    fn startup_preflight_keeps_launcher_install_after_initialize_health_failure() {
        let result = run_mcp_startup_preflight(
            || Ok(()),
            || Ok((PathBuf::from("server"), Some(PathBuf::from("node")))),
            || panic!("fallback node detection must not run when Node.js is bundled"),
            |_, _| McpRuntimeHealth {
                healthy: false,
                error: Some("invalid initialize response".to_string()),
                generation: None,
                read_only_tools: Vec::new(),
            },
            || Ok(PathBuf::from("launcher")),
            |_| Ok(()),
        );

        assert!(result.migration_error.is_none());
        assert!(result.health_checked);
        assert_eq!(
            result.health_error.as_deref(),
            Some("invalid initialize response")
        );
        assert!(result.launcher_error.is_none());
        assert!(result.client_config_error.is_none());
    }

    #[test]
    fn codex_configured_check_accepts_the_canonical_auto_synced_entry() {
        let root = scratch_dir("codex-configured-check");
        let config = root.join("config.toml");
        let launcher = stable_mcp_launcher_path().expect("test home must be available");
        let read_only_tools = [
            "penguin_guide".to_string(),
            "search_methods".to_string(),
            "mcp_health".to_string(),
        ];

        write_codex_mcp_config_at(&config, &launcher, Path::new(""), &read_only_tools).unwrap();

        assert!(
            codex_mcp_configured_at(&config),
            "a canonical entry written by automatic MCP sync must be reported configured"
        );

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn read_only_tools_a_server_must_list_are_the_health_check() {
        assert_eq!(REQUIRED_READ_ONLY_TOOLS, ["mcp_health"]);
        let required = REQUIRED_READ_ONLY_TOOLS;
        let listed = vec!["mcp_health", "search_methods", "list_packages"];
        let frame = |names: &[&str]| {
            let tools: Vec<_> = names.iter().map(|name| serde_json::json!({ "name": name, "annotations": { "readOnlyHint": true } })).collect();
            serde_json::json!({ "result": { "tools": tools } }).to_string()
        };
        let root = scratch_dir("codex-switch");
        let config = root.join("config.toml");
        let launcher = stable_mcp_launcher_path().expect("test home must be available");

        let tools = parse_mcp_read_only_tools(&frame(&listed)).unwrap();
        write_codex_mcp_config_at(&config, &launcher, Path::new(""), &tools).unwrap();
        assert!(codex_mcp_configured_at(&config), "what the server lists in this state is enough");

        // Without the required tools: the listing is refused, nothing is written, and a config approving only the
        // other tools does not count as configured.
        let without: Vec<&str> = listed.iter().copied().filter(|name| !required.contains(name)).collect();
        assert!(parse_mcp_read_only_tools(&frame(&without)).is_err());
        let without_tools: Vec<String> = without.iter().map(|name| name.to_string()).collect();
        assert!(write_codex_mcp_config_at(&config, &launcher, Path::new(""), &without_tools).is_err());
        let mut stale = format!("[mcp_servers.penguin]\ncommand = \"{}\"\nargs = []\ndefault_tools_approval_mode = \"writes\"\n", launcher.display());
        for name in &without {
            stale.push_str(&format!("\n[mcp_servers.penguin.tools.{name}]\napproval_mode = \"approve\"\n"));
        }
        fs::write(&config, stale).unwrap();
        assert!(!codex_mcp_configured_at(&config));

        fs::remove_dir_all(root).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn mcp_initialize_health_gate_requires_penguin_server_info() {
        use std::os::unix::fs::PermissionsExt;

        let root = scratch_dir("mcp-health");
        let node = root.join("fake-node");
        let server = root.join("server.js");
        fs::write(&server, "unused").unwrap();
        fs::write(
            &node,
            "#!/bin/sh\ncat >/dev/null\nprintf '%131072s\\n' ''\nprintf '%s\\n' '{\"result\":{\"serverInfo\":{\"name\":\"penguin-mcp\"}}}' '{\"result\":{\"tools\":[{\"name\":\"penguin_guide\",\"annotations\":{\"readOnlyHint\":true}},{\"name\":\"search_methods\",\"annotations\":{\"readOnlyHint\":true}},{\"name\":\"mcp_health\",\"annotations\":{\"readOnlyHint\":true}}]}}'\n",
        )
        .unwrap();
        let mut permissions = fs::metadata(&node).unwrap().permissions();
        permissions.set_mode(0o755);
        fs::set_permissions(&node, permissions).unwrap();

        let healthy = check_mcp_server_runtime(&node, &server);
        assert!(healthy.healthy, "{healthy:?}");
        assert!(healthy.error.is_none());

        fs::write(
            &node,
            "#!/bin/sh\ncat >/dev/null\nprintf '%s\\n' '{\"result\":{\"serverInfo\":{\"name\":\"other-server\"}}}' '{\"result\":{\"tools\":[{\"name\":\"penguin_guide\",\"annotations\":{\"readOnlyHint\":true}},{\"name\":\"search_methods\",\"annotations\":{\"readOnlyHint\":true}},{\"name\":\"mcp_health\",\"annotations\":{\"readOnlyHint\":true}}]}}'\n",
        )
        .unwrap();
        let unhealthy = check_mcp_server_runtime(&node, &server);
        assert!(!unhealthy.healthy);
        assert!(unhealthy
            .error
            .as_deref()
            .is_some_and(|error| error.contains("valid initialize response")));

        fs::remove_dir_all(root).unwrap();
    }

    #[test]
    fn mcp_health_response_exposes_generation_and_restart_action() {
        let stdout = r#"{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"{\"runtimeOutdated\":true,\"serverGeneration\":{\"runningBuildId\":\"old\",\"availableBuildId\":\"new\",\"outdated\":true,\"action\":\"Restart the MCP session\"}}"}]}}"#;
        let health = parse_mcp_health_response(stdout).unwrap();
        assert_eq!(health.running_build_id.as_deref(), Some("old"));
        assert_eq!(health.available_build_id.as_deref(), Some("new"));
        assert!(health.outdated);
        assert_eq!(health.action.as_deref(), Some("Restart the MCP session"));
    }

    #[test]
    fn generation_build_id_tracks_server_content() {
        // Two identically-populated stable dirs hash the same; changing the
        // entry point in one moves only that id.
        let left = scratch_dir("genid-left");
        let right = scratch_dir("genid-right");
        seed_legacy_layout(&left, "console.log(1)");
        seed_legacy_layout(&right, "console.log(1)");
        let left_index = left.join("dist").join("index.js");
        let right_index = right.join("dist").join("index.js");
        assert_eq!(
            generation_build_id(&left_index).unwrap(),
            generation_build_id(&right_index).unwrap(),
            "identical payloads must produce the same generation"
        );
        fs::write(&right_index, "console.log(2)").unwrap();
        assert_ne!(
            generation_build_id(&left_index).unwrap(),
            generation_build_id(&right_index).unwrap()
        );
        fs::remove_dir_all(&left).unwrap();
        fs::remove_dir_all(&right).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn staging_publishes_current_and_writes_the_manifest_last() {
        let dir = scratch_dir("stage");
        seed_legacy_layout(&dir, "export const v = 1;");
        let current = stage_mcp_generation(&dir, "build-one", "1.16.2").unwrap();

        // current/ resolves to a complete generation, and the manifest — the
        // READY marker a running server stats — names that build.
        assert!(current.join("dist").join("index.js").exists());
        assert!(current.join("dist").join("result-text.js").exists());
        let manifest: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["buildId"], "build-one");
        assert_eq!(manifest["appVersion"], "1.16.2");
        assert!(dir
            .join("generations")
            .join("build-one")
            .join(".ready")
            .exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn restaging_the_same_build_is_idempotent_and_new_builds_swap_current() {
        let dir = scratch_dir("stage-swap");
        seed_legacy_layout(&dir, "export const v = 1;");
        stage_mcp_generation(&dir, "build-one", "1.16.2").unwrap();
        stage_mcp_generation(&dir, "build-one", "1.16.2").unwrap();
        assert_eq!(
            fs::read_to_string(dir.join("manifest.json"))
                .unwrap()
                .matches("build-one")
                .count(),
            1,
            "manifest is rewritten, not appended"
        );

        // A new app build stages beside the old one and flips current/.
        seed_legacy_layout(&dir, "export const v = 2;");
        let current = stage_mcp_generation(&dir, "build-two", "1.16.3").unwrap();
        assert_eq!(
            fs::read_to_string(current.join("dist").join("index.js")).unwrap(),
            "export const v = 2;"
        );
        let manifest: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(dir.join("manifest.json")).unwrap()).unwrap();
        assert_eq!(manifest["buildId"], "build-two");
        // The superseded generation survives one round — a server launched
        // from it may still be running.
        assert!(dir.join("generations").join("build-one").exists());
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn generation_id_covers_workers_and_runtime_not_just_the_entry_point() {
        let dir = scratch_dir("genid-tree");
        seed_legacy_layout(&dir, "export const v = 1;");
        let index = dir.join("dist").join("index.js");
        let first = generation_build_id(&index).unwrap();

        // index.js untouched, sibling worker changed: hashing only the entry
        // point would report the same build and the `.ready` short-circuit
        // would keep serving the OLD worker.
        fs::write(dir.join("dist").join("result-text.js"), "worker v2").unwrap();
        assert_ne!(
            generation_build_id(&index).unwrap(),
            first,
            "worker change must move the id"
        );

        // Vendored runtime counts too (a dev tree may carry node_modules).
        let second = generation_build_id(&index).unwrap();
        fs::create_dir_all(dir.join("node_modules").join("some-module")).unwrap();
        fs::write(
            dir.join("node_modules")
                .join("some-module")
                .join("x.node"),
            "abi127",
        )
        .unwrap();
        assert_ne!(
            generation_build_id(&index).unwrap(),
            second,
            "runtime change must move the id"
        );

        // Deterministic for identical content.
        let third = generation_build_id(&index).unwrap();
        assert_eq!(generation_build_id(&index).unwrap(), third);
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn recent_generations_survive_pruning_so_a_running_server_keeps_its_files() {
        let dir = scratch_dir("stage-prune");
        for (index, build) in ["b1", "b2", "b3", "b4"].iter().enumerate() {
            seed_legacy_layout(&dir, &format!("v{index}"));
            stage_mcp_generation(&dir, build, "1.0.0").unwrap();
        }

        let generations = dir.join("generations");
        // Every generation here is seconds old, so none is past the grace
        // window: a count-based rule would have deleted b1/b2 out from under
        // any MCP server still executing from them.
        for build in ["b1", "b2", "b3", "b4"] {
            assert!(generations.join(build).exists(), "{build} pruned too early");
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn generations_past_the_grace_window_are_pruned_below_the_floor() {
        let dir = scratch_dir("stage-prune-old");
        let generations = dir.join("generations");
        // Three aged predecessors: the two newest are kept by the floor, the
        // oldest is past the grace window and collectable.
        for build in ["old1", "old2", "old3"] {
            let gen = generations.join(build);
            fs::create_dir_all(&gen).unwrap();
            fs::write(gen.join(".ready"), build).unwrap();
            let aged = std::time::SystemTime::now()
                - std::time::Duration::from_secs(GENERATION_GRACE_SECS + 3600);
            let times = fs::FileTimes::new().set_modified(aged);
            fs::File::options()
                .write(true)
                .open(gen.join(".ready"))
                .unwrap()
                .set_times(times)
                .unwrap();
            let dir_handle = fs::File::open(&gen).unwrap();
            let _ = dir_handle.set_times(times);
        }
        prune_old_generations(&generations, "active");
        let surviving = fs::read_dir(&generations).unwrap().count();
        assert!(
            surviving <= GENERATION_MIN_KEPT,
            "aged extras pruned, floor respected"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[cfg(unix)]
    #[test]
    fn leased_old_generation_is_never_pruned() {
        let dir = scratch_dir("stage-prune-lease");
        let generations = dir.join("generations");
        for build in ["old1", "old2", "old3"] {
            let gen = generations.join(build);
            fs::create_dir_all(gen.join(".leases")).unwrap();
            fs::write(gen.join(".ready"), build).unwrap();
            let aged = std::time::SystemTime::now()
                - std::time::Duration::from_secs(GENERATION_GRACE_SECS + 3600);
            let times = fs::FileTimes::new().set_modified(aged);
            fs::File::options()
                .write(true)
                .open(gen.join(".ready"))
                .unwrap()
                .set_times(times)
                .unwrap();
            fs::write(gen.join(".leases").join("4242.lease"), "active\n").unwrap();
            let dir_handle = fs::File::open(&gen).unwrap();
            let _ = dir_handle.set_times(times);
        }
        prune_old_generations(&generations, "active");
        assert!(
            generations.join("old1").exists(),
            "leased generation must survive cleanup"
        );
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn detected_local_clients_matches_what_is_installed() {
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let home = std::env::temp_dir().join(format!("pengvi-clients-{nonce}"));
        fs::create_dir_all(&home).unwrap();
        // Bare machine: nothing detected, nothing scaffolded.
        assert!(detected_local_clients(&home).is_empty());
        // Claude Code via ~/.claude.json only.
        fs::write(home.join(".claude.json"), "{}").unwrap();
        let c1 = detected_local_clients(&home);
        assert_eq!(c1.len(), 1);
        assert_eq!(c1[0].0, "Claude Code");
        // Add Codex + Claude Desktop.
        fs::create_dir_all(home.join(".codex")).unwrap();
        fs::create_dir_all(home.join("Library/Application Support/Claude")).unwrap();
        let names: Vec<_> = detected_local_clients(&home)
            .iter()
            .map(|(n, _)| *n)
            .collect();
        assert_eq!(names, vec!["Claude Desktop", "Claude Code", "Codex CLI"]);
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn gemini_cli_and_antigravity_are_detected_separately() {
        let home = scratch_dir("gemini-clients");
        // Antigravity alone also lives under ~/.gemini — that must not count as Gemini CLI.
        fs::create_dir_all(home.join(".gemini/antigravity")).unwrap();
        let only: Vec<_> = detected_local_clients(&home).into_iter().collect();
        assert_eq!(only.len(), 1);
        assert_eq!(only[0], ("Antigravity", home.join(".gemini/antigravity/mcp_config.json")));
        fs::write(home.join(".gemini/settings.json"), "{}").unwrap();
        let names: Vec<_> = detected_local_clients(&home).iter().map(|(n, _)| *n).collect();
        assert_eq!(names, vec!["Gemini CLI", "Antigravity"]);
        // A Gemini CLI that has run but never saved settings still counts.
        fs::remove_file(home.join(".gemini/settings.json")).unwrap();
        fs::write(home.join(".gemini/installation_id"), "fixture").unwrap();
        assert_eq!(detected_local_clients(&home)[0], ("Gemini CLI", home.join(".gemini/settings.json")));
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn one_unreadable_client_config_does_not_stop_the_others() {
        let home = scratch_dir("gemini-broken");
        let launcher = home.join(".penguin/bin/penguin-mcp");
        let gemini = home.join(".gemini/settings.json");
        fs::create_dir_all(home.join(".gemini/antigravity")).unwrap();
        // Gemini CLI accepts comments in settings.json; plain JSON parsing does not, so Penguin must leave it alone.
        let commented = "{\n  // my theme\n  \"theme\": \"Dracula\"\n}";
        fs::write(&gemini, commented).unwrap();
        fs::write(home.join(".claude.json"), "{}").unwrap();
        let clients = detected_local_clients(&home);
        let (changed, unchanged, failed) = configure_clients(&clients, &launcher, &[]);
        assert_eq!(changed, vec!["Claude Code", "Antigravity"]);
        assert!(unchanged.is_empty());
        assert_eq!(failed.len(), 1);
        assert!(failed[0].starts_with("Gemini CLI"), "{failed:?}");
        assert_eq!(fs::read_to_string(&gemini).unwrap(), commented, "untouched");
        assert!(!home.join(".gemini/settings.json.penguin-backup").exists(), "a file Penguin cannot read is not backed up");
        fs::remove_dir_all(&home).unwrap();
    }

    #[test]
    fn gemini_configs_merge_penguin_keep_other_keys_and_back_up_once() {
        let home = scratch_dir("gemini-write");
        let launcher = home.join(".penguin/bin/penguin-mcp");
        for (name, rel) in [("Gemini CLI", ".gemini/settings.json"), ("Antigravity", ".gemini/antigravity/mcp_config.json")] {
            let cfg = home.join(rel);
            fs::create_dir_all(cfg.parent().unwrap()).unwrap();
            let original = r#"{"theme":"Dracula","mcpServers":{"other":{"command":"x","args":["y"]}}}"#;
            fs::write(&cfg, original).unwrap();
            assert!(write_client_config(name, &cfg, &launcher, &[]).unwrap().written);
            let backup = cfg.with_file_name(format!("{}.penguin-backup", cfg.file_name().unwrap().to_string_lossy()));
            assert_eq!(fs::read_to_string(&backup).unwrap(), original, "{name}: original kept before first write");
            let written: serde_json::Value = serde_json::from_str(&fs::read_to_string(&cfg).unwrap()).unwrap();
            assert_eq!(written["theme"], "Dracula");
            assert_eq!(written["mcpServers"]["other"]["args"][0], "y");
            assert_eq!(written["mcpServers"]["penguin"], serde_json::json!({ "command": launcher.to_string_lossy(), "args": [] }));
            // A later write never overwrites the first backup.
            fs::write(&cfg, r#"{"mcpServers":{}}"#).unwrap();
            write_client_config(name, &cfg, &launcher, &[]).unwrap();
            assert_eq!(fs::read_to_string(&backup).unwrap(), original);
        }
        // Missing file and dir: created, no backup of nothing.
        let fresh = home.join("new/.gemini/settings.json");
        write_client_config("Gemini CLI", &fresh, &launcher, &[]).unwrap();
        assert!(fresh.exists());
        assert!(!fresh.with_file_name("settings.json.penguin-backup").exists());
        fs::remove_dir_all(&home).unwrap();
    }

    fn temp_config_path(name: &str) -> PathBuf {
        #[cfg(unix)]
        if crate::app_paths::uses_owned_home() {
            return scratch_dir(name).join("config.toml");
        }
        let nonce = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let dir = std::env::temp_dir().join(format!("penguin-mcp-{name}-{nonce}"));
        fs::create_dir_all(&dir).unwrap();
        dir.join("config.toml")
    }

    #[test]
    fn parse_node_version_orders_numerically_not_lexically() {
        // Lexical sort would pick v9 over v22 — the bug that pinned client
        // configs to ancient node versions.
        assert!(parse_node_version("v22.1.0").unwrap() > parse_node_version("v9.11.2").unwrap());
        assert!(parse_node_version("v18.20.8").unwrap() < parse_node_version("v20.0.0").unwrap());
        assert_eq!(parse_node_version(".DS_Store"), None);
        assert_eq!(parse_node_version("v18"), Some((18, 0, 0)));
    }

    #[test]
    fn sync_stable_mcp_files_copies_server_and_module_package_json() {
        let cfg = temp_config_path("stable-sync");
        let root = cfg.parent().unwrap().to_path_buf();

        // Fake bundled layout: packages/mcp/dist/index.js + packages/mcp/package.json
        let bundle_dir = root.join("bundle/packages/mcp");
        fs::create_dir_all(bundle_dir.join("dist")).unwrap();
        fs::write(bundle_dir.join("dist/index.js"), "console.log('v1')").unwrap();
        fs::write(bundle_dir.join("package.json"), "{\"type\":\"module\"}").unwrap();

        let stable = root.join("stable");
        let server = sync_stable_mcp_files(&bundle_dir.join("dist/index.js"), &stable).unwrap();

        assert_eq!(server, stable.join("dist/index.js"));
        assert_eq!(fs::read_to_string(&server).unwrap(), "console.log('v1')");
        assert!(fs::read_to_string(stable.join("package.json"))
            .unwrap()
            .contains("\"type\":\"module\""));

        // App update: bundled content changed → stable copy refreshes.
        fs::write(bundle_dir.join("dist/index.js"), "console.log('v2')").unwrap();
        sync_stable_mcp_files(&bundle_dir.join("dist/index.js"), &stable).unwrap();
        assert_eq!(fs::read_to_string(&server).unwrap(), "console.log('v2')");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_stable_mcp_files_copies_sibling_dist_files_index_js_depends_on() {
        // Regression test for the release-breaks-on-install bug: a build output
        // may load sibling files at runtime via `new URL("./x.js",
        // import.meta.url)`-style lookups relative to itself. Copying index.js
        // alone (the old behavior) shipped a server that failed from the
        // moment the app was installed, because the sibling never existed at
        // the stable path.
        let cfg = temp_config_path("stable-siblings");
        let root = cfg.parent().unwrap().to_path_buf();

        let bundle_dir = root.join("bundle/packages/mcp");
        fs::create_dir_all(bundle_dir.join("dist")).unwrap();
        fs::write(bundle_dir.join("dist/index.js"), "console.log('entry')").unwrap();
        fs::write(
            bundle_dir.join("dist/result-text.js"),
            "console.log('worker')",
        )
        .unwrap();
        fs::write(
            bundle_dir.join("dist/log-investigation-tool-defs.js"),
            "console.log('defs')",
        )
        .unwrap();
        fs::write(bundle_dir.join("package.json"), "{\"type\":\"module\"}").unwrap();

        let stable = root.join("stable");
        sync_stable_mcp_files(&bundle_dir.join("dist/index.js"), &stable).unwrap();

        assert_eq!(
            fs::read_to_string(stable.join("dist/result-text.js")).unwrap(),
            "console.log('worker')"
        );
        assert_eq!(
            fs::read_to_string(stable.join("dist/log-investigation-tool-defs.js")).unwrap(),
            "console.log('defs')"
        );

        // App update: a sibling file's content changed → stable copy refreshes.
        fs::write(
            bundle_dir.join("dist/result-text.js"),
            "console.log('worker-v2')",
        )
        .unwrap();
        sync_stable_mcp_files(&bundle_dir.join("dist/index.js"), &stable).unwrap();
        assert_eq!(
            fs::read_to_string(stable.join("dist/result-text.js")).unwrap(),
            "console.log('worker-v2')"
        );

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_stable_mcp_files_writes_minimal_package_json_when_bundle_lacks_one() {
        let cfg = temp_config_path("stable-nopkg");
        let root = cfg.parent().unwrap().to_path_buf();

        let bundle_dir = root.join("flat");
        fs::create_dir_all(&bundle_dir).unwrap();
        fs::write(bundle_dir.join("index.js"), "console.log('hi')").unwrap();

        let stable = root.join("stable");
        sync_stable_mcp_files(&bundle_dir.join("index.js"), &stable).unwrap();

        // Without "type": "module" node would execute the ESM bundle as CJS.
        assert!(fs::read_to_string(stable.join("package.json"))
            .unwrap()
            .contains("\"type\": \"module\""));

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn sync_stable_mcp_runtime_copies_the_vendored_node_binary() {
        let cfg = temp_config_path("stable-runtime");
        let root = cfg.parent().unwrap().to_path_buf();

        // Fake vendored runtime: the node binary only (it has no node_modules).
        let runtime_dir = root.join("bundle/packages/mcp/bundle");
        fs::create_dir_all(&runtime_dir).unwrap();
        fs::write(runtime_dir.join("node"), "fake-node-binary-v1").unwrap();

        let stable = root.join("stable");
        let node = sync_stable_mcp_runtime(&runtime_dir, &stable).unwrap();

        assert_eq!(node, stable.join("node"));
        assert_eq!(fs::read_to_string(&node).unwrap(), "fake-node-binary-v1");
        assert!(!stable.join("node_modules").exists());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&node).unwrap().permissions().mode();
            assert!(mode & 0o111 != 0, "vendored node must be executable");
        }

        // App update: vendored content changed → stable copy refreshes.
        fs::write(runtime_dir.join("node"), "fake-node-binary-v2").unwrap();
        sync_stable_mcp_runtime(&runtime_dir, &stable).unwrap();
        assert_eq!(fs::read_to_string(&node).unwrap(), "fake-node-binary-v2");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_claude_json_mcp_config_preserves_claude_code_state() {
        // ~/.claude.json holds far more than mcpServers — projects, settings,
        // OAuth state. The merge must touch only mcpServers.penguin.
        let cfg_path = temp_config_path("claude-code").with_extension("json");
        fs::write(
            &cfg_path,
            r#"{"numStartups": 42, "projects": {"/tmp/x": {"allowedTools": []}}, "mcpServers": {"other": {"command": "other-mcp"}}}"#,
        )
        .unwrap();

        write_claude_desktop_mcp_config_at(
            &cfg_path,
            &PathBuf::from("/usr/local/bin/node"),
            &PathBuf::from("/Users/u/.penguin/mcp/dist/index.js"),
        )
        .unwrap();

        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(saved["numStartups"], 42);
        assert!(saved["projects"]["/tmp/x"].is_object());
        assert_eq!(saved["mcpServers"]["other"]["command"], "other-mcp");
        assert_eq!(
            saved["mcpServers"]["penguin"]["command"],
            "/usr/local/bin/node"
        );
        assert_eq!(
            saved["mcpServers"]["penguin"]["args"][0],
            "/Users/u/.penguin/mcp/dist/index.js"
        );

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    #[test]
    fn claude_migration_removes_owned_pengvi_and_preserves_other_servers() {
        let cfg_path = temp_config_path("claude-legacy-owned").with_extension("json");
        fs::write(
            &cfg_path,
            r#"{
              "mcpServers": {
                "other": {"command": "other-mcp"},
                "pengvi": {
                  "command": "/Users/u/.nvm/node",
                  "args": ["/Users/u/Desktop/Pengvi/packages/mcp/dist/index.js"]
                }
              },
              "numStartups": 42
            }"#,
        )
        .unwrap();

        let result = write_claude_desktop_mcp_config_at(
            &cfg_path,
            &PathBuf::from("/Users/u/.penguin/mcp/node"),
            &PathBuf::from("/Users/u/.penguin/mcp/dist/index.js"),
        )
        .unwrap();

        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert!(saved["mcpServers"].get("pengvi").is_none());
        assert_eq!(saved["mcpServers"]["other"]["command"], "other-mcp");
        assert_eq!(saved["numStartups"], 42);
        assert_eq!(result.removed_aliases, vec!["pengvi"]);
        assert!(result.ambiguous_aliases.is_empty());

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    #[test]
    fn claude_migration_preserves_ambiguous_pengvi() {
        let cfg_path = temp_config_path("claude-legacy-ambiguous").with_extension("json");
        fs::write(
            &cfg_path,
            r#"{
              "mcpServers": {
                "pengvi": {
                  "command": "/opt/custom/bin/server",
                  "args": ["serve"]
                }
              }
            }"#,
        )
        .unwrap();

        let result = write_claude_desktop_mcp_config_at(
            &cfg_path,
            &PathBuf::from("/Users/u/.penguin/mcp/node"),
            &PathBuf::from("/Users/u/.penguin/mcp/dist/index.js"),
        )
        .unwrap();

        let saved: serde_json::Value =
            serde_json::from_str(&fs::read_to_string(&cfg_path).unwrap()).unwrap();
        assert_eq!(
            saved["mcpServers"]["pengvi"]["command"],
            "/opt/custom/bin/server"
        );
        assert!(result.removed_aliases.is_empty());
        assert_eq!(result.ambiguous_aliases.len(), 1);
        assert_eq!(result.ambiguous_aliases[0].name, "pengvi");
        assert!(!result.ambiguous_aliases[0].safe_to_migrate);

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    #[test]
    fn claude_migration_is_idempotent() {
        let cfg_path = temp_config_path("claude-idempotent").with_extension("json");
        fs::write(&cfg_path, r#"{"mcpServers":{}}"#).unwrap();
        let node = PathBuf::from("/Users/u/.penguin/mcp/node");
        let server = PathBuf::from("/Users/u/.penguin/mcp/dist/index.js");

        let first = write_claude_desktop_mcp_config_at(&cfg_path, &node, &server).unwrap();
        let after_first = fs::read(&cfg_path).unwrap();
        let second = write_claude_desktop_mcp_config_at(&cfg_path, &node, &server).unwrap();
        let after_second = fs::read(&cfg_path).unwrap();

        assert!(first.written);
        assert!(!second.written);
        assert_eq!(after_first, after_second);

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    #[test]
    fn client_configs_use_the_stable_launcher_without_versioned_runtime_paths() {
        let root = scratch_dir("stable-client-config");
        let launcher = crate::app_paths::home_dir()
            .unwrap()
            .join(".penguin/bin/penguin-mcp");
        let claude_path = root.join("claude.json");
        fs::write(
            &claude_path,
            r#"{"mcpServers":{"other":{"command":"other-mcp"},"pengvi":{"command":"/usr/bin/node","args":["/Users/u/.penguin/runtimes/v1/dist/index.js"]}}}"#,
        )
        .unwrap();

        let first =
            write_claude_desktop_mcp_config_at(&claude_path, &launcher, Path::new("")).unwrap();
        let after_first = fs::read(&claude_path).unwrap();
        let second =
            write_claude_desktop_mcp_config_at(&claude_path, &launcher, Path::new("")).unwrap();
        let after_second = fs::read(&claude_path).unwrap();
        let claude: serde_json::Value = serde_json::from_slice(&after_second).unwrap();
        assert_eq!(
            claude["mcpServers"]["penguin"]["command"],
            launcher.to_string_lossy().as_ref()
        );
        assert_eq!(
            claude["mcpServers"]["penguin"]["args"]
                .as_array()
                .unwrap()
                .len(),
            0
        );
        assert_eq!(claude["mcpServers"]["other"]["command"], "other-mcp");
        assert!(claude["mcpServers"].get("pengvi").is_none());
        assert!(!String::from_utf8_lossy(&after_second).contains("runtimes/"));
        assert!(first.written);
        assert!(!second.written);
        assert_eq!(after_first, after_second);

        let codex_path = root.join("config.toml");
        fs::write(
            &codex_path,
            "[mcp_servers.other]\ncommand = \"other-mcp\"\n\n[mcp_servers.pengvi]\ncommand = \"/usr/bin/node\"\nargs = [\"/Users/u/.penguin/runtimes/v1/dist/index.js\"]\n",
        )
        .unwrap();
        write_codex_mcp_config_at(
            &codex_path,
            &launcher,
            Path::new(""),
            &[
                "penguin_guide".to_string(),
                "search_methods".to_string(),
                "mcp_health".to_string(),
            ],
        )
        .unwrap();
        let codex = fs::read_to_string(&codex_path).unwrap();
        assert!(codex.contains(&format!("command = \"{}\"", launcher.display())));
        assert!(codex.contains("args = []"));
        assert!(codex.contains("[mcp_servers.other]"));
        assert!(!codex.contains("[mcp_servers.pengvi]"));
        assert!(!codex.contains("runtimes/"));

        let _ = fs::remove_dir_all(root);
    }

    #[test]
    fn codex_migration_removes_owned_pengvi_and_preserves_existing_servers() {
        let cfg_path = temp_config_path("codex-legacy");
        fs::write(
            &cfg_path,
            "[mcp_servers.github]\ncommand = \"github-mcp\"\nargs = [\"stdio\"]\n\n[mcp_servers.pengvi]\ncommand = \"/Users/u/.nvm/node\"\nargs = [\"/Users/u/Desktop/Pengvi/packages/mcp/dist/index.js\"]\n",
        )
        .unwrap();

        let result = write_codex_mcp_config_at(
            &cfg_path,
            &PathBuf::from("/Users/u/.penguin/mcp/node"),
            &PathBuf::from("/Users/u/.penguin/mcp/dist/index.js"),
            &[
                "penguin_guide".to_string(),
                "search_methods".to_string(),
                "mcp_health".to_string(),
            ],
        )
        .unwrap();
        let saved = fs::read_to_string(&cfg_path).unwrap();

        assert!(saved.contains("[mcp_servers.github]"));
        assert!(saved.contains("[mcp_servers.penguin]"));
        assert!(!saved.contains("[mcp_servers.pengvi]"));
        assert_eq!(result.removed_aliases, vec!["pengvi"]);

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    #[test]
    fn write_codex_mcp_config_preserves_existing_servers() {
        let cfg_path = temp_config_path("preserve");
        fs::write(
            &cfg_path,
            "[mcp_servers.github]\ncommand = \"github-mcp\"\nargs = [\"stdio\"]\n",
        )
        .unwrap();

        write_codex_mcp_config_at(
            &cfg_path,
            &crate::app_paths::home_dir()
                .unwrap()
                .join(".penguin/bin/penguin-mcp"),
            Path::new(""),
            &[
                "penguin_guide".to_string(),
                "search_methods".to_string(),
                "list_packages".to_string(),
                "mcp_health".to_string(),
            ],
        )
        .unwrap();

        let saved = fs::read_to_string(&cfg_path).unwrap();
        assert!(saved.contains("[mcp_servers.github]"));
        assert!(saved.contains("[mcp_servers.penguin]"));
        assert!(saved.contains(&format!(
            "command = \"{}\"",
            crate::app_paths::home_dir()
                .unwrap()
                .join(".penguin/bin/penguin-mcp")
                .display()
        )));
        assert!(saved.contains("args = []"));
        assert!(saved.contains("default_tools_approval_mode = \"writes\""));
        assert!(saved.contains("[mcp_servers.penguin.tools.penguin_guide]"));
        assert!(saved.contains("[mcp_servers.penguin.tools.search_methods]"));
        assert!(saved.contains("[mcp_servers.penguin.tools.mcp_health]"));
        assert!(saved.contains("approval_mode = \"approve\""));
        assert!(codex_mcp_configured_at(&cfg_path));

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    /// RECHECK N2: Codex's own limit (60 s unless the entry says) must not cut a call Penguin's MCP server still waits
    /// for (ops_env_changes can take ~94 s under the pace), and the user's own keys in the entry stay.
    #[test]
    fn codex_entry_waits_as_long_as_penguins_longest_call_and_keeps_the_users_keys() {
        let cfg_path = temp_config_path("codex-tool-timeout");
        fs::write(
            &cfg_path,
            "[mcp_servers.penguin]\ncommand = \"/old/node\"\nargs = []\nstartup_timeout_sec = 30\ntool_timeout_sec = 60\n\n[mcp_servers.penguin.env]\nPENGUIN_TEST = \"1\"\n",
        )
        .unwrap();
        let write = || write_codex_mcp_config_at(&cfg_path, Path::new("/Users/u/.penguin/bin/penguin-mcp"), Path::new(""), &["mcp_health".to_string()]).unwrap();
        write();
        let saved = fs::read_to_string(&cfg_path).unwrap();
        let doc: DocumentMut = saved.parse().unwrap();
        let penguin = &doc["mcp_servers"]["penguin"];
        let longest = crate::ai_bridge::registry::manifest()["tools"].as_array().unwrap().iter().filter_map(|t| t["timeoutSeconds"].as_u64()).max().unwrap();
        assert!(longest >= 190, "ops_env_changes' 190 s is among the limits");
        // The MCP server's own wait: the tool's limit + the 300 s confirm window + 15 s (bridgeTimeoutMs).
        assert_eq!(penguin["tool_timeout_sec"].as_float(), Some((longest + 300 + 15) as f64), "{saved}");
        assert_eq!(penguin["startup_timeout_sec"].as_integer(), Some(30), "{saved}");
        assert_eq!(penguin["env"]["PENGUIN_TEST"].as_str(), Some("1"), "{saved}");
        assert_eq!(penguin["command"].as_str(), Some("/Users/u/.penguin/bin/penguin-mcp"));
        // Written again: the same file.
        write();
        assert_eq!(fs::read_to_string(&cfg_path).unwrap(), saved);

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    /// RECHECK-2 n4: a hand-added streamable-HTTP transport in Penguin's entry (as a key, an inline table or a sub-table)
    /// goes, so the entry names one transport, Penguin's `command`; the user's other keys stay.
    #[test]
    fn codex_entry_drops_another_transports_keys_and_keeps_the_rest() {
        let cfg_path = temp_config_path("codex-transport-keys");
        fs::write(
            &cfg_path,
            "[mcp_servers.penguin]\nurl = \"https://mcp.example.net/mcp\"\nbearer_token_env_var = \"PENGUIN_TEST_TOKEN\"\nhttp_headers = { \"X-Test\" = \"pa_test_0000\" }\nstartup_timeout_sec = 30\n\n[mcp_servers.penguin.env_http_headers]\nX-Env = \"PENGUIN_TEST_HEADER\"\n\n[mcp_servers.penguin.env]\nPENGUIN_TEST = \"1\"\n",
        )
        .unwrap();
        write_codex_mcp_config_at(&cfg_path, Path::new("/Users/u/.penguin/bin/penguin-mcp"), Path::new(""), &["mcp_health".to_string()]).unwrap();
        let saved = fs::read_to_string(&cfg_path).unwrap();
        let doc: DocumentMut = saved.parse().unwrap();
        let penguin = doc["mcp_servers"]["penguin"].as_table().unwrap();
        for gone in ["url", "bearer_token_env_var", "http_headers", "env_http_headers"] {
            assert!(!penguin.contains_key(gone), "{gone} stayed: {saved}");
        }
        assert!(!saved.contains("example.net") && !saved.contains("pa_test_0000") && !saved.contains("PENGUIN_TEST_HEADER"), "{saved}");
        assert_eq!(penguin["command"].as_str(), Some("/Users/u/.penguin/bin/penguin-mcp"));
        assert_eq!(penguin["startup_timeout_sec"].as_integer(), Some(30), "{saved}");
        assert_eq!(penguin["env"]["PENGUIN_TEST"].as_str(), Some("1"), "{saved}");

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }

    #[test]
    fn codex_mcp_configuration_requires_safe_read_tool_approval_mode() {
        let cfg_path = temp_config_path("codex-approval-mode");
        fs::write(
            &cfg_path,
            "[mcp_servers.penguin]\ncommand = \"/Users/u/.penguin/bin/penguin-mcp\"\nargs = []\n",
        )
        .unwrap();

        assert!(!codex_mcp_configured_at(&cfg_path));

        let _ = fs::remove_dir_all(cfg_path.parent().unwrap());
    }
}
