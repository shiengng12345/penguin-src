//! Secret-safe Node sidecar for native gRPC and SDK calls. The WebView picks
//! one of two scripts embedded at build time and sends only its JSON input;
//! script and input reach `node -` over stdin only, so no other process can read
//! request URLs, bodies or auth metadata from argv. The child gets an
//! allowlisted environment (or the validated owned-fixture environment), its
//! own process group, a deadline and an output cap; timeout or cancellation
//! kills the whole group and then reaps the leader.
use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};

// Must match NODE_PATH_SETUP in src/lib/sidecar.ts (a test checks each part).
const NODE_PATH_SETUP_PARTS: [&str; 7] = [
    r#"export NVM_DIR="$HOME/.nvm""#,
    r#"[ -s "$NVM_DIR/nvm.sh" ] && . "$NVM_DIR/nvm.sh""#,
    r#"command -v nvm >/dev/null 2>&1 && (nvm use default >/dev/null 2>&1 || nvm use node >/dev/null 2>&1) || true"#,
    r#"export VOLTA_HOME="$HOME/.volta""#,
    r#"export PATH="$VOLTA_HOME/bin:$HOME/.fnm:/opt/homebrew/bin:/usr/local/bin:$PATH""#,
    r#"command -v fnm >/dev/null 2>&1 && eval "$(fnm env 2>/dev/null)""#,
    r#"command -v npm >/dev/null 2>&1 && export PATH="$(npm prefix -g)/bin:$PATH" || true"#,
];

pub(crate) fn node_path_setup() -> String {
    NODE_PATH_SETUP_PARTS.join("; ")
}

// Same list as SIDECAR_ENV_ALLOWLIST in packages/core/src/sidecar-runner.ts.
// The gRPC and TLS variables keep corporate CA bundles, cipher overrides,
// tracing and internal self-signed endpoints working as they did when the
// child inherited the whole environment.
pub(crate) const ENV_ALLOWLIST: [&str; 24] = [
    "HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
    "NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_TLS_REJECT_UNAUTHORIZED",
    "GRPC_DEFAULT_SSL_ROOTS_FILE_PATH", "GRPC_SSL_CIPHER_SUITES", "GRPC_TRACE", "GRPC_VERBOSITY",
    "HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY", "https_proxy", "http_proxy", "no_proxy", "grpc_proxy",
];

const DEFAULT_TIMEOUT_MS: u64 = 300_000;
const MAX_TIMEOUT_MS: u64 = 3_600_000;
const LABEL: &str = "node sidecar";
// A cancel can reach Rust before its run registers; it is kept this long.
const EARLY_CANCEL_TTL: std::time::Duration = std::time::Duration::from_secs(60);

/// The only scripts the WebView can run. Their bodies are embedded at compile
/// time from `sidecar-scripts/`, which `scripts/emit-sidecar-scripts.mjs`
/// writes from the built `@penguin/core` (part of the core package build).
#[derive(serde::Deserialize, Clone, Copy, Debug, PartialEq, Eq)]
#[serde(rename_all = "kebab-case")]
pub(crate) enum SidecarKind {
    GrpcNative,
    Sdk,
}

impl SidecarKind {
    pub(crate) fn script(self) -> &'static str {
        match self {
            SidecarKind::GrpcNative => include_str!("../sidecar-scripts/grpc-native.js"),
            SidecarKind::Sdk => include_str!("../sidecar-scripts/sdk.js"),
        }
    }
}

/// `process.argv[1] = "<input>";\n<script>`: the preamble the generated
/// scripts read, written only to the child's stdin.
pub(crate) fn stdin_payload(input: Option<&str>, script: &str) -> Result<Vec<u8>, String> {
    let Some(input) = input else {
        return Ok(script.as_bytes().to_vec());
    };
    serde_json::from_str::<serde_json::Value>(input)
        .map_err(|error| format!("node sidecar input is not JSON: {error}"))?;
    let literal = zeroize::Zeroizing::new(serde_json::to_string(input).map_err(|error| error.to_string())?);
    Ok(format!("process.argv[1] = {};\n{script}", literal.as_str()).into_bytes())
}

fn cached_node() -> &'static Mutex<Option<String>> {
    static NODE: OnceLock<Mutex<Option<String>>> = OnceLock::new();
    NODE.get_or_init(|| Mutex::new(None))
}

/// Runs a short lookup shell in its own process group with stdin closed and a
/// deadline; on timeout the whole group (login-shell descendants included) is
/// killed. Returns the last lines of stdout when the shell succeeded.
#[cfg(unix)]
pub(crate) async fn lookup_lines(
    command: std::process::Command,
    lines: usize,
    deadline: std::time::Duration,
    timeout_message: &str,
) -> Result<Option<Vec<String>>, String> {
    let output = crate::process_group::run(command, None, deadline, "lookup shell", timeout_message).await?;
    if output.code != Some(0) {
        return Ok(None);
    }
    let all: Vec<String> = output.stdout.lines().map(|line| line.trim().to_string()).collect();
    if all.len() < lines {
        return Ok(None);
    }
    Ok(Some(all[all.len() - lines..].to_vec()))
}

#[cfg(unix)]
async fn command_v_node(
    command: std::process::Command,
    deadline: std::time::Duration,
    timeout_message: &str,
) -> Result<Option<String>, String> {
    let lines = lookup_lines(command, 1, deadline, timeout_message).await?;
    Ok(lines
        .and_then(|lines| lines.into_iter().next())
        .filter(|path| path.starts_with('/')))
}

// Owned fixtures resolve inside their validated environment every time, like
// the old `owned-node-path` scope. Ordinary builds resolve once through a
// login shell (same lookup as getNodePath in src/lib/sidecar.ts) and
// re-resolve when the cached binary disappeared (node upgraded mid-session).
// The lookup counts against the call's deadline.
#[cfg(unix)]
async fn resolve_node(owned: bool, deadline: std::time::Duration, timeout_message: &str) -> Result<String, String> {
    if owned {
        let mut command = crate::app_paths::child_command("/bin/zsh")?;
        command.args(["-f", "-c", "command -v node"]);
        return command_v_node(command, deadline, timeout_message)
            .await?
            .ok_or_else(|| "node not found in the owned environment".into());
    }
    let cached = cached_node().lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(path) = cached.filter(|path| std::path::Path::new(path).is_file()) {
        return Ok(path);
    }
    let mut command = std::process::Command::new("/bin/zsh");
    command.args(["-l", "-c", &format!("{}; command -v node", node_path_setup())]);
    let path = command_v_node(command, deadline, timeout_message)
        .await?
        .ok_or("node not found (looked up through the login shell)")?;
    *cached_node().lock().unwrap_or_else(|e| e.into_inner()) = Some(path.clone());
    Ok(path)
}

#[cfg(unix)]
pub(crate) async fn run(payload: Vec<u8>, timeout_ms: u64) -> Result<crate::process_group::Output, String> {
    let started = std::time::Instant::now();
    let budget = std::time::Duration::from_millis(timeout_ms);
    let timeout_message = format!("node sidecar timed out after {timeout_ms}ms");
    let owned = crate::app_paths::application_child_context(None)?.is_some();
    let node = resolve_node(owned, budget, &timeout_message).await?;
    let remaining = budget.saturating_sub(started.elapsed());
    if remaining.is_zero() {
        return Err(timeout_message);
    }
    let mut command = if owned {
        // Revalidates the fixture and applies only its environment and home.
        crate::app_paths::child_command(&node)?
    } else {
        let mut command = std::process::Command::new(&node);
        command.env_clear();
        for key in ENV_ALLOWLIST {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        command
    };
    command.arg("-");
    crate::process_group::run(command, Some(payload), remaining, LABEL, &timeout_message).await
}

#[cfg(not(unix))]
pub(crate) async fn run(_: Vec<u8>, _: u64) -> Result<crate::process_group::Output, String> {
    Err("node sidecar requires Unix process groups".into())
}

enum Slot {
    Running(tokio::task::AbortHandle),
    // Cancel arrived before the run registered (both IPC calls race).
    Cancelled(std::time::Instant),
}

fn requests() -> std::sync::MutexGuard<'static, HashMap<String, Slot>> {
    static REQUESTS: OnceLock<Mutex<HashMap<String, Slot>>> = OnceLock::new();
    REQUESTS
        .get_or_init(|| Mutex::new(HashMap::new()))
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}

// Drops early-cancel markers older than the TTL; running entries and fresh
// markers stay.
fn prune_stale_cancels(map: &mut HashMap<String, Slot>, now: std::time::Instant) {
    map.retain(|_, slot| match slot {
        Slot::Running(_) => true,
        Slot::Cancelled(at) => now.saturating_duration_since(*at) < EARLY_CANCEL_TTL,
    });
}

/// IPC entry: the WebView names one of the embedded scripts and passes its
/// JSON input; it cannot supply code. A signed native gRPC call names its key
/// by environment and variable; Rust reads the key from the keychain and puts
/// it in the input it writes to the child's stdin (client_signing.rs).
#[tauri::command]
pub(crate) async fn node_sidecar_run(
    kind: SidecarKind,
    input: String,
    timeout_ms: Option<u64>,
    request_id: Option<String>,
    signing: Option<crate::client_signing::SigningRef>,
) -> Result<crate::process_group::Output, String> {
    let input = crate::client_signing::sidecar_input(kind, input, signing.as_ref(), crate::rest::keychain::active_adapter())?;
    run_script(kind.script().to_string(), Some(input), timeout_ms, request_id).await
}

pub(crate) async fn run_script(
    script: String,
    input: Option<String>,
    timeout_ms: Option<u64>,
    request_id: Option<String>,
) -> Result<crate::process_group::Output, String> {
    // A signed call's input holds its key: wiped when dropped, like the payload after it is written.
    let input = input.map(zeroize::Zeroizing::new);
    let payload = stdin_payload(input.as_ref().map(|input| input.as_str()), &script)?;
    let timeout_ms = timeout_ms.unwrap_or(DEFAULT_TIMEOUT_MS).clamp(1, MAX_TIMEOUT_MS);
    let task = {
        let mut map = requests();
        if let Some(id) = &request_id {
            match map.get(id) {
                Some(Slot::Running(_)) => {
                    return Err(format!("node sidecar request {id} is already running"));
                }
                Some(Slot::Cancelled(_)) => {
                    map.remove(id);
                    return Err("node sidecar cancelled".into());
                }
                None => {}
            }
        }
        let task = tokio::spawn(run(payload, timeout_ms));
        if let Some(id) = &request_id {
            map.insert(id.clone(), Slot::Running(task.abort_handle()));
        }
        task
    };
    let result = task.await;
    if let Some(id) = &request_id {
        requests().remove(id);
    }
    match result {
        Ok(output) => output,
        // Aborting drops the run future: ProcessGroup::drop kills the group and
        // tokio's kill_on_drop reaps the leader.
        Err(error) if error.is_cancelled() => Err("node sidecar cancelled".into()),
        Err(error) => Err(format!("node sidecar task failed: {error}")),
    }
}

#[tauri::command]
pub(crate) fn node_sidecar_cancel(request_id: String) -> bool {
    let mut map = requests();
    if let Some(Slot::Running(handle)) = map.get(&request_id) {
        handle.abort();
        map.remove(&request_id);
        return true;
    }
    let now = std::time::Instant::now();
    prune_stale_cancels(&mut map, now);
    map.insert(request_id, Slot::Cancelled(now));
    false
}

#[cfg(all(test, unix))]
#[path = "node_sidecar_tests.rs"]
mod tests;
