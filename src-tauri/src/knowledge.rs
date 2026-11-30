// Penguin Knowledge — Tauri bridge (Plan 2f / 4).
// The webview can't run Node, so these commands shell out to the bundled
// `penguin` CLI (the SAME tested query/index implementation the MCP tools use —
// §8.3 "CLI == MCP == UI same semantics"), plus a lightweight direct rusqlite
// read for a cheap status pill. Live auto-indexing (chokidar) runs inside a
// `penguin watch <path>` child process spawned per repo via WatchRegistry
// below; everything else here is one-shot index + query + status commands
// the Wiki UI (Plan 5) calls via `invoke`.
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Arc};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use sha2::Digest;
use tauri::Manager;

use crate::mcp::detect_node_path;
use crate::runtime::knowledge_runtime::{
    runtime_root, KnowledgeRuntimeManager, RuntimeManifest, RuntimeNativeDependency,
    RuntimeSigning, DEFAULT_CONTRACT_SCHEMA_VERSION, RUNTIME_MANIFEST_SCHEMA,
};

// Resolve the Node used to run the knowledge CLI. Unlike the MCP server (pure
// bundled JS, ABI-agnostic), the CLI loads NATIVE modules (better-sqlite3 and
// sqlite-vec), so
// it MUST run under a Node whose ABI matches the installed build. In dev that's
// the developer's own shell node — the one `pnpm install` built the native
// module against — so prefer it over homebrew/usr-local (which may be a
// different major with a mismatched ABI). Override with PENGUIN_NODE; packaged
// releases ship their own node + rebuilt natives. Cached (login-shell spawn is
// slow).
// Disk cache for the resolved dev node path. The login-shell probe below
// (`zsh -ilc`) can take seconds on a heavy .zshrc and ran on EVERY app launch —
// the biggest slice of "first Wiki entry is slow" in dev builds. Persisting the
// path lets every launch after the first skip the shell entirely. Busted
// (`clear_node_cache`) if a CLI call later fails like a stale/ABI-wrong node.
fn node_cache_file() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".penguin").join("node-path"))
}

pub(crate) fn clear_node_cache() {
    #[cfg(all(
        unix,
        any(feature = "owned-fixture-db", test)
    ))]
    if crate::app_paths::uses_owned_home() {
        if let Ok(io) = crate::app_paths::owned_io::OwnedHomeIo::from_environment() {
            let _ = io.remove_file(".penguin/node-path");
        }
        return;
    }
    if let Some(f) = node_cache_file() {
        let _ = std::fs::remove_file(f);
    }
}

fn probe_node() -> Option<PathBuf> {
    if crate::app_paths::uses_owned_home() {
        // No login/interactive profiles or inherited Node startup options.
        let out = crate::app_paths::child_command("/bin/zsh")
            .ok()?
            .args(["-f", "-c", "command -v node"])
            .output()
            .ok()?;
        let path = String::from_utf8(out.stdout).ok()?;
        return (out.status.success() && path.trim().starts_with('/'))
            .then(|| PathBuf::from(path.trim()));
    }
    // The dev's login-shell node (matches the native build's ABI).
    if let Ok(out) = std::process::Command::new("zsh")
        .args(["-ilc", "command -v node"])
        .output()
    {
        if out.status.success() {
            let p = String::from_utf8_lossy(&out.stdout).trim().to_string();
            let pb = PathBuf::from(&p);
            if !p.is_empty() && pb.exists() {
                return Some(pb);
            }
        }
    }
    detect_node_path()
}

#[cfg(all(test, unix))]
#[path = "owned_child_tests.rs"]
mod owned_child_tests;

#[cfg(all(test, unix))]
#[path = "knowledge_watch_registry_tests.rs"]
mod startup_watch_registry_tests;

fn resolve_node() -> Option<PathBuf> {
    #[cfg(all(
        unix,
        any(feature = "owned-fixture-db", test)
    ))]
    if crate::app_paths::uses_owned_home() {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().ok()?;
        let prior = io.read_text(".penguin/node-path").ok()?;
        let resolved = probe_node()?;
        let exact = resolved.to_str()?;
        if prior.as_deref() != Some(exact) {
            io.atomic_write(".penguin/node-path", exact.as_bytes())
                .ok()?;
        }
        return Some(resolved);
    }
    static NODE: std::sync::OnceLock<Option<PathBuf>> = std::sync::OnceLock::new();
    NODE.get_or_init(|| {
        if let Ok(p) = std::env::var("PENGUIN_NODE") {
            let pb = PathBuf::from(p);
            if pb.exists() {
                return Some(pb);
            }
        }
        // Prior launch's resolution — validated, so an upgraded/removed node
        // falls through to a fresh probe.
        if let Some(cache) = node_cache_file() {
            if let Ok(raw) = std::fs::read_to_string(&cache) {
                let pb = PathBuf::from(raw.trim());
                if pb.exists() {
                    return Some(pb);
                }
            }
        }
        let resolved = probe_node();
        if let Some(ref pb) = resolved {
            if let Some(cache) = node_cache_file() {
                if let Some(dir) = cache.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let _ = std::fs::write(&cache, pb.to_string_lossy().as_bytes());
            }
        }
        resolved
    })
    .clone()
}

fn knowledge_db_path() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|h| h.join(".penguin/knowledge/knowledge.db"))
}

// A fully self-contained CLI invocation: the Node to run, the CLI entry, and
// (packaged only) the wasm resource dir tree-sitter loads from.
struct CliInvocation {
    node: PathBuf,
    cli: PathBuf,
    wasm_dir: Option<PathBuf>,
    // True when this invocation is the packaged self-contained runtime: its
    // node_modules (better-sqlite3 prebuild) match ONLY the vendored node, so
    // the launcher must pin that node — a PATH node of a different ABI fails
    // to load the native module. Dev invocations run the workspace dist
    // against the workspace's own node_modules, which track the developer's
    // node — there the launcher prefers PATH so nvm switches keep working.
    self_contained: bool,
}

/// A resident JSONL query worker. The CLI remains the only implementation of
/// query semantics; Tauri only owns the process and transports canonical
/// requests. Serializing access is intentional: it keeps request/response
/// correlation deterministic while allowing the UI command itself to run on a
/// blocking worker thread.
pub struct QueryRuntimeState {
    worker: std::sync::Mutex<Option<Arc<ResidentQueryWorker>>>,
    active: std::sync::Mutex<HashMap<String, Arc<ResidentQueryWorker>>>,
    crashes: std::sync::Mutex<Vec<Instant>>,
}

impl Default for QueryRuntimeState {
    fn default() -> Self {
        Self {
            worker: std::sync::Mutex::new(None),
            active: std::sync::Mutex::new(HashMap::new()),
            crashes: std::sync::Mutex::new(Vec::new()),
        }
    }
}

impl Drop for QueryRuntimeState {
    fn drop(&mut self) {
        // Dropping the last Arc invokes ResidentQueryWorker::drop, which kills
        // and waits for the child. This is the app-exit orphan guarantee.
        if let Ok(mut worker) = self.worker.lock() {
            worker.take();
        }
    }
}

/// Replies the resident worker still owes, by request id.
type PendingReplies = Arc<std::sync::Mutex<HashMap<String, mpsc::Sender<Result<serde_json::Value, String>>>>>;

struct ResidentQueryWorker {
    child: std::sync::Mutex<Child>,
    reader: std::sync::Mutex<Option<std::thread::JoinHandle<()>>>,
    stdin: Arc<std::sync::Mutex<ChildStdin>>,
    pending: PendingReplies,
    next_id: AtomicU64,
}

impl Drop for ResidentQueryWorker {
    fn drop(&mut self) {
        if let Ok(mut child) = self.child.lock() {
            let _ = child.kill();
            let _ = child.wait();
        }
        if let Ok(mut reader) = self.reader.lock() {
            if let Some(reader) = reader.take() { let _ = reader.join(); }
        }
    }
}

impl ResidentQueryWorker {
    fn is_dead(&self) -> bool {
        self.child
            .lock()
            .map(|mut child| child.try_wait().ok().flatten().is_some())
            .unwrap_or(true)
    }
}

fn note_runtime_crash(state: &QueryRuntimeState) -> Result<bool, String> {
    let mut crashes = state
        .crashes
        .lock()
        .map_err(|_| "query runtime crash state poisoned".to_string())?;
    let cutoff = Instant::now() - Duration::from_secs(60);
    crashes.retain(|at| *at >= cutoff);
    crashes.push(Instant::now());
    Ok(crashes.len() >= 3)
}

// Keep this value synchronized with @penguin/knowledge-contracts. The
// handshake must reject a bundled CLI whose capability surface differs from
// the Tauri build; accepting any non-empty hash would allow silent drift.
const EXPECTED_CAPABILITY_HASH: &str =
    "612319c1e6048355cc469bb7ad1efb1a2b01afe34ea585897cbad9fd028e1d26";
const EXPECTED_SCHEMA_VERSION: u64 = 18;

fn validate_runtime_hello(frame: &serde_json::Value) -> Result<(), String> {
    if frame.get("type").and_then(|v| v.as_str()) != Some("hello") {
        return Err("RUNTIME_CAPABILITY_MISMATCH: query runtime handshake mismatch".to_string());
    }
    // The resident query-server now refuses to migrate a stale on-disk schema
    // (Phase 1B Task 9): when it can't open the store read-only, it has
    // nothing else to hand back yet (no request/response frame exists this
    // early), so it emits `{ type: "hello", error: { code, message } }`
    // instead of the normal handshake fields. Surface that distinguishably
    // rather than falling through to the generic capability-mismatch error
    // below, which would hide the real (actionable: "run `penguin index`")
    // reason behind every subsequent query failing the same way.
    if let Some(error) = frame.get("error") {
        let code = error
            .get("code")
            .and_then(|v| v.as_str())
            .unwrap_or("UNKNOWN");
        let message = error
            .get("message")
            .and_then(|v| v.as_str())
            .unwrap_or("query runtime reported an error during handshake");
        return Err(format!("{code}: {message}"));
    }
    if frame.get("protocolVersion").and_then(|v| v.as_u64()) != Some(1)
        || frame.get("schemaVersion").and_then(|v| v.as_u64()) != Some(EXPECTED_SCHEMA_VERSION)
        || frame.get("capabilityHash").and_then(|v| v.as_str()) != Some(EXPECTED_CAPABILITY_HASH)
    {
        return Err("RUNTIME_CAPABILITY_MISMATCH: query runtime handshake mismatch".to_string());
    }
    Ok(())
}

impl ResidentQueryWorker {
    fn spawn<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<Arc<Self>, String> {
        let inv = resolve_invocation(app)?;
        Self::spawn_invocation(inv)
    }

    fn spawn_invocation(inv: CliInvocation) -> Result<Arc<Self>, String> {
        let mut command = crate::app_paths::child_command(&inv.node)?;
        command
            .arg(&inv.cli)
            .arg("__query-server")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null());
        if let Some(wasm) = &inv.wasm_dir {
            command.env("PENGUIN_WASM_DIR", wasm);
        }
        let mut child = command
            .spawn()
            .map_err(|e| format!("query runtime launch failed: {e}"))?;
        let stdin = match child.stdin.take() {
            Some(stdin) => stdin,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("query runtime stdin unavailable".to_string());
            }
        };
        let stdout = match child.stdout.take() {
            Some(stdout) => stdout,
            None => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("query runtime stdout unavailable".to_string());
            }
        };
        let (hello_tx, hello_rx) = mpsc::channel();
        let hello_thread = std::thread::spawn(move || {
            let mut reader = BufReader::new(stdout);
            let mut hello = String::new();
            let result = reader.read_line(&mut hello);
            let _ = hello_tx.send((reader, hello, result));
        });
        let hello_result = hello_rx.recv_timeout(Duration::from_secs(10));
        if hello_result.is_err() { let _ = child.kill(); let _ = child.wait(); }
        let _ = hello_thread.join();
        let (hello_reader, hello, read_result) = hello_result.map_err(|e| format!("query runtime handshake timed out or disconnected: {e}"))?;
        if let Err(error) = read_result {
            let _ = child.kill(); let _ = child.wait();
            return Err(format!("query runtime handshake read failed: {error}"));
        }
        let frame: serde_json::Value = match serde_json::from_str(hello.trim()) {
            Ok(frame) => frame,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("query runtime handshake invalid: {error}"));
            }
        };
        if let Err(error) = validate_runtime_hello(&frame) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(error);
        }
        let pending: PendingReplies = Arc::new(std::sync::Mutex::new(HashMap::new()));
        let pending_reader = Arc::clone(&pending);
        let reader = std::thread::spawn(move || {
            let mut reader = hello_reader;
            loop {
                let mut line = String::new();
                let read_result = reader.read_line(&mut line);
                match read_result {
                    Ok(0) | Err(_) => break,
                    Ok(_) => {
                        let parsed = serde_json::from_str::<serde_json::Value>(line.trim());
                        let Some(id) = parsed
                            .as_ref()
                            .ok()
                            .and_then(|value| value.get("id"))
                            .and_then(|value| value.as_str())
                            .map(str::to_owned)
                        else {
                            continue;
                        };
                        let result = match parsed {
                            Ok(value)
                                if value.get("type").and_then(|v| v.as_str())
                                    == Some("response")
                                    && value.get("ok").and_then(|v| v.as_bool()) == Some(true) =>
                            {
                                Ok(value
                                    .get("result")
                                    .cloned()
                                    .unwrap_or(serde_json::Value::Null))
                            }
                            Ok(value) => Err(value
                                .get("error")
                                .and_then(|error| error.get("message"))
                                .and_then(|message| message.as_str())
                                .unwrap_or("query runtime error")
                                .to_string()),
                            Err(error) => Err(format!("query runtime response invalid: {error}")),
                        };
                        if let Ok(mut waiting) = pending_reader.lock() {
                            if let Some(sender) = waiting.remove(&id) {
                                let _ = sender.send(result);
                            }
                        }
                    }
                }
            }
            if let Ok(mut waiting) = pending_reader.lock() {
                for (_, sender) in waiting.drain() {
                    let _ = sender.send(Err("RUNTIME_RESTARTED".to_string()));
                }
            }
        });
        Ok(Arc::new(Self {
            child: std::sync::Mutex::new(child),
            reader: std::sync::Mutex::new(Some(reader)),
            stdin: Arc::new(std::sync::Mutex::new(stdin)),
            pending,
            next_id: AtomicU64::new(1),
        }))
    }

    fn write_frame(&self, frame: &serde_json::Value) -> Result<(), String> {
        self.stdin
            .lock()
            .map_err(|_| "query runtime stdin lock poisoned".to_string())
            .and_then(|mut stdin| {
                writeln!(stdin, "{}", frame)
                    .map_err(|e| format!("query runtime write failed: {e}"))?;
                stdin
                    .flush()
                    .map_err(|e| format!("query runtime flush failed: {e}"))
            })
    }

    fn cancel(&self, id: &str) -> Result<(), String> {
        self.write_frame(&serde_json::json!({ "type": "cancel", "id": id }))
    }

    fn request(
        &self,
        capability_id: &str,
        input: serde_json::Value,
        request_id: Option<String>,
    ) -> Result<serde_json::Value, String> {
        if self.is_dead() {
            return Err("RUNTIME_RESTARTED".to_string());
        }
        let id = request_id
            .unwrap_or_else(|| format!("tauri-{}", self.next_id.fetch_add(1, Ordering::Relaxed)));
        let frame = serde_json::json!({ "type": "request", "id": id, "capabilityId": capability_id, "input": input });
        let (sender, receiver) = mpsc::channel();
        self.pending
            .lock()
            .map_err(|_| "query runtime pending state poisoned".to_string())?
            .insert(id, sender);
        let write_result = self.write_frame(&frame);
        if let Err(error) = write_result {
            if let Ok(mut pending) = self.pending.lock() {
                pending.retain(|_, _| false);
            }
            return Err(error);
        }
        receiver
            .recv()
            .map_err(|_| "RUNTIME_RESTARTED".to_string())?
    }
}

fn resident_query<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    capability_id: &str,
    input: serde_json::Value,
    request_id: Option<String>,
) -> Result<serde_json::Value, String> {
    let state = app.state::<QueryRuntimeState>();
    let worker = {
        let mut guard = state
            .worker
            .lock()
            .map_err(|_| "query runtime lock poisoned".to_string())?;
        let dead = guard
            .as_ref()
            .map(|worker| worker.is_dead())
            .unwrap_or(true);
        if dead {
            if guard.is_some() && note_runtime_crash(&state)? {
                return Err("RUNTIME_CIRCUIT_OPEN".to_string());
            }
            *guard = Some(ResidentQueryWorker::spawn(app).inspect_err(|_| {
                let _ = note_runtime_crash(&state);
            })?);
        }
        guard.as_ref().expect("resident worker initialized").clone()
    };
    if let Some(id) = request_id.as_ref() {
        state
            .active
            .lock()
            .map_err(|_| "query runtime active state poisoned".to_string())?
            .insert(id.clone(), worker.clone());
    }
    let result = match worker.request(capability_id, input.clone(), request_id.clone()) {
        Ok(result) => Ok(result),
        Err(first) => {
            // A live worker returning Err just means the query itself failed
            // (an ordinary ok:false capability response — e.g. the
            // `knowledge.cli` compat bridge's structured BRANCH_NOT_INDEXED/
            // SCOPE_NOT_FOUND error, Phase 1B Task 8), not that the resident
            // process died. Restarting-and-retrying in that case would send
            // the SAME failing request again, and on the (deterministic)
            // second failure `map_err(|second| format!("{first}; restart
            // failed: {second}"))` below used to concatenate the two error
            // strings — corrupting the JSON payload the client depends on to
            // parse `{ code, message, candidates }` back out. Only tear the
            // worker down and retry when it has actually exited.
            if !worker.is_dead() {
                return Err(first);
            }
            let mut guard = state
                .worker
                .lock()
                .map_err(|_| "query runtime lock poisoned".to_string())?;
            if guard
                .as_ref()
                .map(|current| Arc::ptr_eq(current, &worker))
                .unwrap_or(false)
            {
                *guard = None;
            }
            drop(guard);
            if note_runtime_crash(&state)? {
                return Err(format!("RUNTIME_CIRCUIT_OPEN: {first}"));
            }
            let replacement = ResidentQueryWorker::spawn(app)?;
            let result = replacement
                .request(capability_id, input, request_id.clone())
                .map_err(|second| format!("{first}; restart failed: {second}"))?;
            let mut guard = state
                .worker
                .lock()
                .map_err(|_| "query runtime lock poisoned".to_string())?;
            *guard = Some(replacement);
            Ok(result)
        }
    };
    if let Some(id) = request_id {
        if let Ok(mut active) = state.active.lock() {
            active.remove(&id);
        }
    }
    result
}

#[tauri::command]
pub(crate) fn knowledge_query_cancel<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    request_id: String,
) -> Result<bool, String> {
    let state = app.state::<QueryRuntimeState>();
    let worker = state
        .active
        .lock()
        .map_err(|_| "query runtime active state poisoned".to_string())?
        .get(&request_id)
        .cloned();
    if let Some(worker) = worker {
        worker.cancel(&request_id)?;
        Ok(true)
    } else {
        Ok(false)
    }
}

// The packaged self-contained runtime dir (esbuild bundle + vendored node +
// node_modules + wasm), shipped as a Tauri resource. Tauri rewrites `../foo`
// resources to `_up_/foo` under Resources; probe both layouts.
fn bundled_runtime_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    if crate::app_paths::uses_owned_home() { return crate::startup::full_startup_assets().ok().map(|assets| assets.cli_bundle); }
    if let Ok(resource_dir) = app.path().resource_dir() {
        let candidates = [
            resource_dir.join("_up_/packages/knowledge-cli/bundle"),
            resource_dir.join("packages/knowledge-cli/bundle"),
            resource_dir.join("bundle"),
        ];
        if let Some(found) = candidates
            .into_iter()
            .find(|c| c.join("penguin.mjs").is_file())
        {
            return Some(found);
        }
    }
    std::env::current_dir().ok().and_then(|cwd| {
        cwd.ancestors()
            .map(|ancestor| ancestor.join("packages/knowledge-cli/bundle"))
            .find(|candidate| candidate.join("penguin.mjs").is_file())
    })
}

fn bundled_mcp_runtime_dir<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<PathBuf> {
    if crate::app_paths::uses_owned_home() { return crate::startup::full_startup_assets().ok().map(|assets| assets.mcp_bundle); }
    if let Ok(resource_dir) = app.path().resource_dir() {
        let candidates = [
            resource_dir.join("_up_/packages/mcp/bundle"),
            resource_dir.join("packages/mcp/bundle"),
        ];
        if let Some(found) = candidates
            .into_iter()
            .find(|c| c.join("dist/index.js").is_file())
        {
            return Some(found);
        }
    }
    std::env::current_dir().ok().and_then(|cwd| {
        cwd.ancestors()
            .map(|ancestor| ancestor.join("packages/mcp/bundle"))
            .find(|candidate| candidate.join("dist/index.js").is_file())
    })
}

fn runtime_source_fingerprint(paths: &[&Path]) -> u64 {
    // Artifact identity must survive copying the exact same .app from the
    // build directory into /Applications. Absolute paths and mtimes are
    // installation metadata, not build identity, so hash only ordered file
    // contents with an explicit length delimiter.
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
    u64::from_le_bytes(
        digest[..8]
            .try_into()
            .expect("sha256 prefix is eight bytes"),
    )
}

fn versioned_runtime_manifest<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    cli: &Path,
    mcp: &Path,
) -> RuntimeManifest {
    let app_version = app.package_info().version.to_string();
    runtime_manifest_for_version(app_version, cli, mcp)
}

fn runtime_manifest_for_version(app_version: String, cli: &Path, mcp: &Path) -> RuntimeManifest {
    let native_dependencies = native_runtime_dependencies(cli);
    // The semantic/vector subsystem and its local embedding model were
    // removed. Keep the existing `modelHash` protocol field for compatibility
    // with CLI/MCP clients, but make it identify this deterministic runtime
    // contract rather than a model that is no longer shipped.
    let model_hash = deterministic_runtime_model_hash();
    let mut fingerprint_paths = vec![
        cli.join("penguin.mjs"),
        cli.join("node"),
        mcp.join("dist/index.js"),
    ];
    fingerprint_paths.extend(
        native_dependencies
            .iter()
            .map(|dependency| cli.join(&dependency.path)),
    );
    let fingerprint_refs = fingerprint_paths
        .iter()
        .map(PathBuf::as_path)
        .collect::<Vec<_>>();
    let fingerprint = runtime_source_fingerprint(&fingerprint_refs);
    RuntimeManifest {
        build_id: format!("{app_version}-{fingerprint:016x}"),
        app_version,
        capability_hash: EXPECTED_CAPABILITY_HASH.to_string(),
        model_hash,
        schema_version: RUNTIME_MANIFEST_SCHEMA,
        contract_schema_version: DEFAULT_CONTRACT_SCHEMA_VERSION,
        contract_version: "2".to_string(),
        cli_entry: "penguin.mjs".to_string(),
        mcp_entry: "mcp/dist/index.js".to_string(),
        node_path: "node".to_string(),
        wasm_path: "wasm".to_string(),
        created_at: format!("build:{fingerprint:016x}"),
        file_hashes: Default::default(),
        platform: std::env::consts::OS.to_string(),
        architecture: std::env::consts::ARCH.to_string(),
        native_dependencies,
        signing: RuntimeSigning {
            status: std::env::var("PENGUIN_SIGNING_STATUS")
                // A locally built runtime without release credentials is
                // observably unsigned, not unknowable. Signed release jobs
                // set the explicit status (and later identity/notarization).
                .unwrap_or_else(|_| "unsigned".to_string()),
            identity: None,
            notarized: None,
        },
        ready: false,
    }
}

fn deterministic_runtime_model_hash() -> String {
    format!(
        "{:x}",
        sha2::Sha256::digest(b"penguin-deterministic-runtime-no-semantic-model-v1")
    )
}

fn native_runtime_dependencies(cli: &Path) -> Vec<RuntimeNativeDependency> {
    // Keep this list aligned with scripts/vendor-knowledge-runtime.mjs. The
    // knowledge runtime is deterministic source/index retrieval now; it does
    // not ship the removed Nomic/ONNX/Sharp semantic stack.
    let package_arch = match std::env::consts::ARCH {
        "aarch64" => "arm64",
        "x86_64" => "x64",
        other => other,
    };
    let package_platform = match std::env::consts::OS {
        "macos" => "darwin",
        "windows" => "windows",
        "linux" => "linux",
        other => other,
    };
    let sqlite_vec_path =
        format!("node_modules/sqlite-vec-{package_platform}-{package_arch}/vec0.dylib");
    let entries = vec![
        ("bundled-node", "node".to_string()),
        (
            "better-sqlite3",
            "node_modules/better-sqlite3/build/Release/better_sqlite3.node".to_string(),
        ),
        ("sqlite-vec", sqlite_vec_path),
    ];
    entries
        .into_iter()
        .map(|(name, relative)| {
            let path = cli.join(&relative);
            let sha256 = crate::runtime::knowledge_runtime::sha256_file(&path);
            RuntimeNativeDependency {
                name: name.to_string(),
                version: "bundled".to_string(),
                path: relative.to_string(),
                status: if sha256.is_empty() {
                    "unavailable"
                } else {
                    "ready"
                }
                .to_string(),
                sha256,
            }
        })
        .collect()
}

/// Synchronize the packaged CLI and MCP resources into one verified generation.
/// This is the only Tauri install/startup entry point that may activate a new
/// knowledge runtime.
pub(crate) fn sync_bundled_knowledge_runtime<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<RuntimeManifest, String> {
    let cli = bundled_runtime_dir(app)
        .ok_or_else(|| "RUNTIME_NOT_INSTALLED: bundled CLI runtime missing".to_string())?;
    let mcp = bundled_mcp_runtime_dir(app)
        .ok_or_else(|| "RUNTIME_NOT_INSTALLED: bundled MCP runtime missing".to_string())?;
    let manager = KnowledgeRuntimeManager::new(
        runtime_root()
            .ok_or_else(|| "RUNTIME_NOT_INSTALLED: home directory missing".to_string())?,
    );
    let manifest = versioned_runtime_manifest(app, &cli, &mcp);
    let previous = manager
        .active_knowledge_runtime()
        .ok()
        .map(|active| active.build_id);
    let installed = manager.install_bundled_knowledge_runtime_from_bundles(&cli, &mcp, manifest)?;
    if previous.as_deref() != Some(installed.build_id.as_str()) {
        if let Ok(mut state) = RUNTIME_SWITCH_STATE.lock() {
            *state = Some((previous, installed.build_id.clone()));
        }
    }
    Ok(installed)
}

pub(crate) fn active_knowledge_runtime_paths() -> Result<(PathBuf, PathBuf), String> {
    let root = runtime_root()
        .ok_or_else(|| "RUNTIME_NOT_INSTALLED: home directory missing".to_string())?;
    let manager = KnowledgeRuntimeManager::new(&root);
    let manifest = manager.active_knowledge_runtime()?;
    let current = manager.active_knowledge_runtime_dir()?;
    let node = current.join(&manifest.node_path);
    let mcp = current.join(&manifest.mcp_entry);
    if !node.is_file() || !mcp.is_file() {
        return Err("RUNTIME_NOT_INSTALLED: active runtime paths are incomplete".to_string());
    }
    Ok((mcp, node))
}

static RUNTIME_SWITCH_STATE: std::sync::Mutex<Option<(Option<String>, String)>> =
    std::sync::Mutex::new(None);

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeRuntimeSyncResult {
    previous_build_id: Option<String>,
    active_build_id: Option<String>,
    runtime_path: Option<String>,
    switched: bool,
    restart_required: bool,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeRuntimeHealth {
    healthy: bool,
    active_build_id: Option<String>,
    app_version: Option<String>,
    contract_version: Option<String>,
    capability_hash: Option<String>,
    model_hash: Option<String>,
    schema_version: Option<u32>,
    platform: Option<String>,
    architecture: Option<String>,
    native_dependencies: Vec<RuntimeNativeDependency>,
    signing: RuntimeSigning,
    runtime_path: Option<String>,
    error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeRuntimeRestartRequirement {
    required: bool,
    previous_build_id: Option<String>,
    active_build_id: Option<String>,
    action: Option<String>,
}

#[tauri::command]
pub(crate) async fn knowledge_runtime_sync<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<KnowledgeRuntimeSyncResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let manager = KnowledgeRuntimeManager::new(
            runtime_root()
                .ok_or_else(|| "RUNTIME_NOT_INSTALLED: home directory missing".to_string())?,
        );
        let previous = manager
            .active_knowledge_runtime()
            .ok()
            .map(|manifest| manifest.build_id);
        match sync_bundled_knowledge_runtime(&app) {
            Ok(active) => Ok(KnowledgeRuntimeSyncResult {
                previous_build_id: previous.clone(),
                active_build_id: Some(active.build_id.clone()),
                runtime_path: Some(manager.root().join("current").display().to_string()),
                switched: previous.as_deref() != Some(active.build_id.as_str()),
                restart_required: previous.as_deref() != Some(active.build_id.as_str()),
                error: None,
            }),
            Err(error) => Ok(KnowledgeRuntimeSyncResult {
                previous_build_id: previous,
                active_build_id: None,
                runtime_path: Some(manager.root().join("current").display().to_string()),
                switched: false,
                restart_required: false,
                error: Some(error),
            }),
        }
    })
    .await
    .map_err(|error| format!("runtime sync task failed: {error}"))?
}

#[tauri::command]
pub(crate) async fn knowledge_runtime_health() -> KnowledgeRuntimeHealth {
    tauri::async_runtime::spawn_blocking(|| {
        let Some(root) = runtime_root() else {
            return KnowledgeRuntimeHealth {
                healthy: false,
                active_build_id: None,
                app_version: None,
                contract_version: None,
                capability_hash: None,
                model_hash: None,
                schema_version: None,
                platform: None,
                architecture: None,
                native_dependencies: Vec::new(),
                signing: RuntimeSigning::default(),
                runtime_path: None,
                error: Some("RUNTIME_NOT_INSTALLED: home directory missing".to_string()),
            };
        };
        let manager = KnowledgeRuntimeManager::new(&root);
        match manager.active_knowledge_runtime() {
            Ok(active) => KnowledgeRuntimeHealth {
                healthy: true,
                active_build_id: Some(active.build_id),
                app_version: Some(active.app_version),
                contract_version: Some(active.contract_version),
                capability_hash: Some(active.capability_hash),
                model_hash: Some(active.model_hash),
                schema_version: Some(active.contract_schema_version),
                platform: Some(active.platform),
                architecture: Some(active.architecture),
                native_dependencies: active.native_dependencies,
                signing: active.signing,
                runtime_path: Some(root.join("current").display().to_string()),
                error: None,
            },
            Err(error) => KnowledgeRuntimeHealth {
                healthy: false,
                active_build_id: None,
                app_version: None,
                contract_version: None,
                capability_hash: None,
                model_hash: None,
                schema_version: None,
                platform: None,
                architecture: None,
                native_dependencies: Vec::new(),
                signing: RuntimeSigning::default(),
                runtime_path: Some(root.join("current").display().to_string()),
                error: Some(error),
            },
        }
    })
    .await
    .unwrap_or_else(|error| KnowledgeRuntimeHealth {
        healthy: false,
        active_build_id: None,
        app_version: None,
        contract_version: None,
        capability_hash: None,
        model_hash: None,
        schema_version: None,
        platform: None,
        architecture: None,
        native_dependencies: Vec::new(),
        signing: RuntimeSigning::default(),
        runtime_path: None,
        error: Some(format!("runtime health task failed: {error}")),
    })
}

#[tauri::command]
pub(crate) fn knowledge_runtime_restart_required() -> KnowledgeRuntimeRestartRequirement {
    let state = RUNTIME_SWITCH_STATE
        .lock()
        .ok()
        .and_then(|state| state.clone());
    match state {
        Some((previous_build_id, active_build_id)) => KnowledgeRuntimeRestartRequirement {
            required: previous_build_id.is_some(),
            previous_build_id,
            active_build_id: Some(active_build_id),
            action: Some(
                "Restart Claude/Codex MCP sessions to load the active Penguin runtime.".to_string(),
            ),
        },
        None => KnowledgeRuntimeRestartRequirement {
            required: false,
            previous_build_id: None,
            active_build_id: None,
            action: None,
        },
    }
}

pub(crate) fn sync_knowledge_runtime_on_startup<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    // Complete the gate before prewarm/launcher installation starts; otherwise
    // the first process can observe a missing `current` pointer and silently
    // choose a different runtime generation.
    if let Err(error) = crate::startup::task("sync_knowledge_runtime_on_startup", || sync_bundled_knowledge_runtime(&app)) {
        eprintln!("knowledge runtime sync failed: {error}");
    }
}

// Resources may be copied without the executable bit; restore it so the
// vendored node can be spawned.
#[cfg(unix)]
fn ensure_executable(path: &std::path::Path) -> Result<(), String> {
    if crate::app_paths::executable_owned(path)? { return Ok(()); }
    use std::os::unix::fs::PermissionsExt;
    if let Ok(meta) = std::fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.mode() & 0o111 == 0 {
            perms.set_mode(0o755);
            let _ = std::fs::set_permissions(path, perms);
        }
    }
    Ok(())
}
#[cfg(not(unix))]
fn ensure_executable(_path: &std::path::Path) -> Result<(), String> { Ok(()) }

fn runtime_nonce() -> u64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

fn write_atomic(path: &Path, content: &str) -> Result<(), String> {
    if crate::app_paths::write_owned_text(path, content)? { return Ok(()); }
    let tmp = path.with_extension(format!("tmp.{}.{}", std::process::id(), runtime_nonce()));
    std::fs::write(&tmp, content).map_err(|e| format!("write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, path).map_err(|e| format!("rename {}: {e}", path.display()))
}

// Resolve how to run the CLI: prefer the packaged self-contained bundle (its
// own node + vendored native + wasm), else dev mode (system node + the
// tsc-built dist/bin.js walked up from cwd).
fn resolve_invocation<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
) -> Result<CliInvocation, String> {
    // Debug builds prefer the LIVE tsc dist (its schema stays in lockstep with
    // the dev CLI — a stale packaged bundle would otherwise trip the schema
    // downgrade guard on a dev-upgraded DB). Release builds are fail-closed:
    // the versioned manager must be the only source of a packaged runtime.
    if crate::app_paths::uses_owned_home() {
        return bundled_invocation(app).ok_or_else(|| "owned verified runtime unavailable".into());
    }
    if cfg!(debug_assertions) {
        if let Some(inv) = dev_invocation(app) {
            return Ok(inv);
        }
        if let Some(inv) = bundled_invocation(app) {
            return Ok(inv);
        }
    } else {
        if let Some(inv) = bundled_invocation(app) {
            return Ok(inv);
        }
    }
    Err("penguin CLI not found (no dev dist/bin.js, no packaged bundle)".to_string())
}

// The packaged self-contained runtime (own node + vendored native + wasm).
fn bundled_invocation<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<CliInvocation> {
    if let Ok(manager) = runtime_root().map(KnowledgeRuntimeManager::new).ok_or(()) {
        if let Ok(manifest) = manager.active_knowledge_runtime() {
            let Ok(root) = manager.active_knowledge_runtime_dir() else {
                return None;
            };
            let node = root.join(&manifest.node_path);
            let cli = root.join(&manifest.cli_entry);
            if node.is_file() && cli.is_file() {
                ensure_executable(&node).ok()?;
                return Some(CliInvocation {
                    node,
                    cli,
                    wasm_dir: Some(root.join(&manifest.wasm_path)),
                    self_contained: true,
                });
            }
        }
    }
    // In a release build, falling back into the .app would bypass the
    // versioned activation pointer after a failed or partial installation.
    if crate::app_paths::uses_owned_home() || !cfg!(debug_assertions) {
        return None;
    }
    let dir = bundled_runtime_dir(app)?;
    let node = dir.join("node");
    let cli = dir.join("penguin.mjs");
    if node.exists() && cli.exists() {
        ensure_executable(&node).ok()?;
        Some(CliInvocation {
            node,
            cli,
            wasm_dir: Some(dir.join("wasm")),
            self_contained: true,
        })
    } else {
        None
    }
}

// Dev: the tsc-built entry (from packaged Resources or a cwd walk-up) run under
// the developer's own ABI-matched Node.
fn dev_invocation<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Option<CliInvocation> {
    let mut cli: Option<PathBuf> = None;
    if let Ok(resource_dir) = app.path().resource_dir() {
        for c in [
            resource_dir.join("_up_/packages/knowledge-cli/dist/bin.js"),
            resource_dir.join("packages/knowledge-cli/dist/bin.js"),
            resource_dir.join("bin.js"),
        ] {
            if c.exists() {
                cli = Some(c);
                break;
            }
        }
    }
    if cli.is_none() {
        if let Ok(cwd) = std::env::current_dir() {
            for ancestor in cwd.ancestors() {
                let candidate = ancestor.join("packages/knowledge-cli/dist/bin.js");
                if candidate.exists() {
                    cli = Some(candidate);
                    break;
                }
            }
        }
    }
    Some(CliInvocation {
        node: resolve_node()?,
        cli: cli?,
        wasm_dir: None,
        self_contained: false,
    })
}

// Install a `penguin` launcher onto the user's PATH (~/.local/bin) so the CLI is
// usable from a terminal with zero manual setup (no chicken-and-egg `penguin
// install`). We write a tiny wrapper that execs the SAME node + bundled CLI the
// app itself uses — robust even when the user has no node / an ABI-mismatched
// node. Idempotent: refreshed on every launch, so it self-heals if the app is
// moved or updated. Runs off the main thread (resolve_invocation may probe node).
pub fn install_cli_command<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    std::thread::spawn(move || {
        let _ = crate::startup::task("install_cli_command", || install_launcher(&app));
    });
}

// Synchronous core of the launcher install — also invoked by the one-click
// CLI setup command so onboarding can install on demand and report errors.
fn install_runtime_cli_launcher(home: &Path) -> Result<PathBuf, String> {
    let launcher_dir = home.join(".penguin/bin");
    crate::app_paths::create_directory(&launcher_dir)?;
    write_atomic(&launcher_dir.join("penguin-cli-launcher.mjs"), include_str!("../../scripts/knowledge-cli-launcher.mjs"))?;
    let bin_dir = home.join(".local/bin");
    crate::app_paths::create_directory(&bin_dir)?;
    let target = bin_dir.join("penguin");
    let script = crate::app_paths::checked_launcher_wrapper(home, crate::app_paths::LauncherKind::Cli)?;
    write_launcher_script(&target, &script).map_err(|e| e.to_string())?;
    ensure_executable(&target)?;
    Ok(target)
}

fn install_launcher<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<PathBuf, String> {
    let inv = resolve_invocation(app)?;
    let home = crate::app_paths::home_environment().ok_or("no HOME")?;
    let bin_dir = PathBuf::from(&home).join(".local/bin");
    crate::app_paths::create_directory(&bin_dir)?;
    let target = bin_dir.join("penguin");
    let stable_runtime = if inv.self_contained {
        sync_bundled_knowledge_runtime(app)?;
        Some(runtime_root().ok_or("no runtime root")?.join("current"))
    } else {
        None
    };
    let launch_inv = stable_runtime
        .as_ref()
        .map(|dir| CliInvocation {
            node: dir.join("node"),
            cli: dir.join("penguin.mjs"),
            wasm_dir: Some(dir.join("wasm")),
            self_contained: true,
        })
        .unwrap_or(inv);
    let wasm_line = launch_inv
        .wasm_dir
        .as_ref()
        .map(|w| format!("export PENGUIN_WASM_DIR=\"{}\"\n", w.display()))
        .unwrap_or_default();
    // Which node the wrapper runs depends on what the CLI target is:
    // - packaged self-contained runtime → PIN the vendored node. Its
    //   node_modules ship a better-sqlite3 prebuild for exactly that ABI; a
    //   PATH node of another major version fails to load the native module.
    // - dev workspace dist → prefer the PATH node (nvm/asdf/homebrew switches
    //   included). The workspace's node_modules track the developer's node,
    //   so a pinned absolute path is what goes stale here — it broke the CLI
    //   the moment better-sqlite3 was rebuilt for a newer node.
    let script = if launch_inv.self_contained {
        return install_runtime_cli_launcher(&PathBuf::from(&home));
    } else {
        format!(
            "#!/bin/sh\n# Auto-generated by Penguin.app — runs the workspace knowledge CLI.\n# Uses the `node` on your PATH when available (matches the workspace's\n# node_modules); falls back to the node detected at install time.\n{}if command -v node >/dev/null 2>&1; then\n  exec node \"{}\" \"$@\"\nfi\nexec \"{}\" \"{}\" \"$@\"\n",
            wasm_line,
            launch_inv.cli.display(),
            launch_inv.node.display(),
            launch_inv.cli.display(),
        )
    };
    write_launcher_script(&target, &script).map_err(|e| e.to_string())?;
    ensure_executable(&target)?;
    Ok(target)
}

fn local_bin_dir() -> Option<PathBuf> {
    crate::app_paths::home_environment().map(|h| PathBuf::from(h).join(".local/bin"))
}

fn bin_dir_on_path(bin_dir: &std::path::Path) -> bool {
    std::env::var_os("PATH")
        .map(|p| std::env::split_paths(&p).any(|e| e == bin_dir))
        .unwrap_or(false)
}

// Idempotently ensure an rc file puts ~/.local/bin on PATH. Returns true when
// a line was appended, false when the rc file already covers it. Detection is
// content-based (any mention of `.local/bin`), so a user's own PATH line —
// however they wrote it — counts and we never append a duplicate.
fn ensure_zshrc_path(rc: &std::path::Path, appended_line: &str) -> std::io::Result<bool> {
    let current = std::fs::read_to_string(rc).unwrap_or_default();
    if current.contains(".local/bin") {
        return Ok(false);
    }
    let mut next = current;
    if !next.is_empty() && !next.ends_with('\n') {
        next.push('\n');
    }
    next.push_str(appended_line);
    std::fs::write(rc, next)?;
    Ok(true)
}

// Which rc files to touch — and with what syntax — for the user's login shell.
// Different machines run different shells: zsh (macOS default), bash (most
// Linux), fish (own non-POSIX syntax). Unknown shells get an empty list and
// the caller surfaces a manual hint instead of guessing.
fn rc_targets_for_shell(home: &std::path::Path, shell: &str) -> Vec<(PathBuf, String)> {
    const POSIX_LINE: &str = "\n# Added by Penguin.app — penguin CLI lives in ~/.local/bin\nexport PATH=\"$HOME/.local/bin:$PATH\"\n";
    const FISH_LINE: &str = "\n# Added by Penguin.app — penguin CLI lives in ~/.local/bin\nfish_add_path -g $HOME/.local/bin\n";
    match shell {
        "zsh" => vec![(home.join(".zshrc"), POSIX_LINE.to_string())],
        "bash" => {
            let mut t = vec![(home.join(".bashrc"), POSIX_LINE.to_string())];
            // macOS login shells read ~/.bash_profile, not ~/.bashrc — cover an
            // existing one too (never create it: absence means bashrc rules).
            let profile = home.join(".bash_profile");
            if profile.exists() {
                t.push((profile, POSIX_LINE.to_string()));
            }
            t
        }
        "fish" => vec![(home.join(".config/fish/config.fish"), FISH_LINE.to_string())],
        _ => vec![],
    }
}

fn login_shell() -> String {
    std::env::var("SHELL")
        .ok()
        .and_then(|s| s.rsplit('/').next().map(String::from))
        .unwrap_or_default()
}

// Guidance files for AI clients that are actually present on THIS machine —
// never scaffold config dirs for tools the user hasn't installed.
fn guidance_targets(home: &std::path::Path) -> Vec<PathBuf> {
    let mut targets = Vec::new();
    if home.join(".claude").is_dir() || home.join(".claude.json").exists() {
        targets.push(home.join(".claude/CLAUDE.md"));
    }
    if home.join(".codex").is_dir() {
        targets.push(home.join(".codex/AGENTS.md"));
    }
    targets
}

/// Code knowledge for AI clients, the same switch as CODE_KNOWLEDGE_TOOLS_ENABLED in
/// packages/mcp/src/knowledge-tool-defs.ts (which turns the MCP server's code-knowledge tools off; a test keeps
/// the two in step). false (owner, 2026-11-27: "关掉先"): the guidance setup never writes the "use Penguin
/// Knowledge" block and removes one written earlier (app start does too); the Claude hooks are not installed, and app
/// start takes out the ones installed earlier; nothing indexes in the background ("停"): no warm query worker or
/// live-index watchers at app start (a watcher a crashed app left is stopped), and the commands that index refuse, the
/// CLI passthrough's indexing verbs included; the MCP health check needs mcp_health instead of the code-knowledge pair
/// (mcp.rs). To turn it back on: true here and there, then rebuild.
pub(crate) const CODE_KNOWLEDGE_TOOLS_ENABLED: bool = false;

/// Ok while code knowledge is on; while it is off, the refusal of everything that would build or update the index.
fn indexing_allowed(enabled: bool) -> Result<(), String> {
    if enabled {
        return Ok(());
    }
    Err("CODE_KNOWLEDGE_OFF: 代码知识库已关闭，Penguin 暂不建立或更新代码索引。The code knowledge base is turned off: Penguin does not build or update the code index for now.".to_string())
}

/// indexing_allowed for the CLI argv knowledge_query and knowledge_query_once pass through: only the verbs that build or
/// update the index ask (a sub-action counts wherever it sits, so a flag in front of it cannot hide it).
fn cli_indexing_allowed(args: &[String], enabled: bool) -> Result<(), String> {
    let action = |actions: &[&str]| args.iter().skip(1).any(|arg| actions.contains(&arg.as_str()));
    let indexes = match args.first().map(String::as_str) {
        Some("init" | "index" | "rebuild" | "watch" | "materialize") => true,
        Some("corpus") => action(&["run", "resume", "retry"]),
        Some("revisions") => action(&["migrate"]),
        Some("source") => action(&["sync"]),
        _ => false,
    };
    if indexes {
        indexing_allowed(enabled)
    } else {
        Ok(())
    }
}

const GUIDANCE_BEGIN: &str = "<!-- BEGIN PENGUIN KNOWLEDGE (auto-managed) -->";
const GUIDANCE_END: &str = "<!-- END PENGUIN KNOWLEDGE (auto-managed) -->";

// User-global agent guidance (~/.claude/CLAUDE.md, ~/.codex/AGENTS.md): same
// marker block the repo-level `penguin init` writes (agent-guidance.ts), so a
// re-run replaces exactly this region and never touches the user's own prose.
fn global_guidance_block() -> String {
    [
        GUIDANCE_BEGIN,
        "## Penguin Knowledge",
        "",
        "Code repos on this machine are indexed by **Penguin Knowledge** (a local code",
        "knowledge graph). Before reading files to understand or change code, query it —",
        "faster and more precise than grep/manual reading:",
        "",
        "- Start MCP code-understanding work with `knowledge_explore` (source, flow, tests, trust)",
        "- Use `knowledge_search` for exact symbol discovery and `get_node` for one source",
        "- Use `explore_graph` for narrow traversal; inspect `queryDiagnostics` before trusting empty results",
        "- `penguin context <symbol|route>` — callers, callees, types, routes, tests, notes",
        "- `penguin flow <endpoint|symbol>` — linear execution chain (endpoint→service→db→…)",
        "- `penguin affected <file>…` — blast radius of a change; `penguin search <query>` — find symbols",
        "- `penguin architecture` — repo overview; `penguin services` — cross-service map",
        "",
        "The same data is exposed as `penguin` MCP tools when the MCP server is configured.",
        "Re-index after edits with `penguin index`.",
        GUIDANCE_END,
    ]
    .join("\n")
}

// Insert/replace the managed block in a file's content. None = already current.
fn reconcile_guidance_block(existing: Option<&str>, fresh: &str) -> Option<String> {
    let existing = match existing {
        None => return Some(format!("{fresh}\n")),
        Some(e) => e,
    };
    if let (Some(start), Some(end)) = (existing.find(GUIDANCE_BEGIN), existing.find(GUIDANCE_END)) {
        if end > start {
            let next = format!(
                "{}{}{}",
                &existing[..start],
                fresh,
                &existing[end + GUIDANCE_END.len()..]
            );
            return if next == existing { None } else { Some(next) };
        }
    }
    let sep = if existing.ends_with('\n') {
        "\n"
    } else {
        "\n\n"
    };
    Some(format!("{existing}{sep}{fresh}\n"))
}

// Take the managed block out: the marker region, the newline written after it and, when it ended the file, the blank
// line written before it (reconcile_guidance_block's own). None = no complete block, nothing to change. Only whitespace
// can come out different from before the setup: an empty file comes back as "\n" (the setup wrote "" and "\n" alike),
// text with no final newline gains one, the blank line stays when the user wrote after the block, and a file the setup
// created stays as an empty file. Prose quoting both markers counts as the block, as it does for the setup.
fn remove_guidance_block(existing: &str) -> Option<String> {
    let start = existing.find(GUIDANCE_BEGIN)?;
    let end = start + existing[start..].find(GUIDANCE_END)? + GUIDANCE_END.len();
    let after = existing[end..]
        .strip_prefix('\n')
        .unwrap_or(&existing[end..]);
    let before = &existing[..start];
    let before = match before.strip_suffix('\n') {
        Some(trimmed) if after.is_empty() && trimmed.ends_with('\n') => trimmed,
        _ => before,
    };
    Some(format!("{before}{after}"))
}

const PENGUIN_HOOK_MARKER: &str = "--managed-by=penguin";

fn is_penguin_managed_hook(value: &serde_json::Value) -> bool {
    value
        .get("command")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|command| command.contains(PENGUIN_HOOK_MARKER))
}

// Claude settings hold a hook the hook setup installed (only these SessionStart/UserPromptSubmit entries are Penguin's).
fn has_penguin_hooks(settings: &str) -> bool {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(settings) else {
        return false;
    };
    ["SessionStart", "UserPromptSubmit"].into_iter().any(|event| {
        root["hooks"][event].as_array().into_iter().flatten().any(|group| {
            group["hooks"].as_array().into_iter().flatten().any(is_penguin_managed_hook)
        })
    })
}

// Third-party prompt/session hooks already installed (e.g. a codegraph
// prompt-hook). Penguin never removes them — reconcile only touches
// penguin-managed entries — but the UI must be able to tell the user "two
// context injectors will both fire and waste tokens; pick one". Invalid or
// absent settings simply report no conflicts.
fn third_party_context_hooks(existing: &str) -> Vec<String> {
    let Ok(root) = serde_json::from_str::<serde_json::Value>(existing) else {
        return Vec::new();
    };
    let mut found = Vec::new();
    for event in ["SessionStart", "UserPromptSubmit"] {
        let Some(groups) = root
            .get("hooks")
            .and_then(|hooks| hooks.get(event))
            .and_then(serde_json::Value::as_array)
        else {
            continue;
        };
        for group in groups {
            let Some(commands) = group.get("hooks").and_then(serde_json::Value::as_array) else {
                continue;
            };
            for command in commands {
                if is_penguin_managed_hook(command) {
                    continue;
                }
                if let Some(text) = command.get("command").and_then(serde_json::Value::as_str) {
                    let brief: String = text.chars().take(80).collect();
                    let entry = format!("{event}: {brief}");
                    if !found.contains(&entry) {
                        found.push(entry);
                    }
                }
            }
        }
    }
    found
}

// Reconcile only Penguin-owned command hooks inside Claude Code settings.
// Unknown top-level fields, event groups, matchers, and third-party commands
// are preserved. Invalid JSON is an error so callers never overwrite it.
fn reconcile_claude_hooks(
    existing: &str,
    session_start: bool,
    user_prompt_submit: bool,
) -> Result<Option<String>, String> {
    let mut root: serde_json::Value =
        serde_json::from_str(existing).map_err(|e| format!("invalid Claude settings JSON: {e}"))?;
    if !root.is_object() {
        return Err("invalid Claude settings JSON: root must be an object".to_string());
    }
    let before = root.clone();
    let needs_hooks = session_start || user_prompt_submit || root.get("hooks").is_some();
    if !needs_hooks {
        return Ok(None);
    }
    let hooks = root
        .as_object_mut()
        .expect("object checked above")
        .entry("hooks")
        .or_insert_with(|| serde_json::json!({}));
    let hooks = hooks
        .as_object_mut()
        .ok_or("invalid Claude settings JSON: hooks must be an object")?;

    for event in ["SessionStart", "UserPromptSubmit"] {
        if let Some(groups) = hooks.get_mut(event) {
            let groups = groups.as_array_mut().ok_or_else(|| {
                format!("invalid Claude settings JSON: hooks.{event} must be an array")
            })?;
            groups.retain_mut(|group| {
                let Some(commands) = group.get_mut("hooks") else {
                    return true;
                };
                let Some(commands) = commands.as_array_mut() else {
                    return true;
                };
                commands.retain(|command| !is_penguin_managed_hook(command));
                !commands.is_empty()
            });
        }
    }

    let mut install = |event: &str, enabled: bool, command: &str, matcher: bool| {
        if !enabled {
            return;
        }
        let mut group = serde_json::json!({
            "hooks": [{"type": "command", "command": command}]
        });
        if matcher {
            group
                .as_object_mut()
                .expect("literal object")
                .insert("matcher".to_string(), serde_json::json!(""));
        }
        hooks
            .entry(event.to_string())
            .or_insert_with(|| serde_json::json!([]))
            .as_array_mut()
            .expect("event validated or newly created")
            .push(group);
    };
    install(
        "SessionStart",
        session_start,
        "penguin hook session-start --managed-by=penguin",
        true,
    );
    install(
        "UserPromptSubmit",
        user_prompt_submit,
        "penguin hook user-prompt-submit --managed-by=penguin",
        false,
    );

    if root == before {
        Ok(None)
    } else {
        serde_json::to_string_pretty(&root)
            .map(|next| Some(format!("{next}\n")))
            .map_err(|e| e.to_string())
    }
}

#[derive(Serialize)]
pub struct HookSetupResult {
    pub supported: bool,
    pub written: bool,
    pub settings_path: String,
    pub enabled: Vec<&'static str>,
    // Non-penguin SessionStart/UserPromptSubmit hook commands found in the
    // settings (preserved, never removed) — surfaced so the UI can warn about
    // duplicate context injection.
    pub conflicts: Vec<String>,
}

fn atomic_write_preserving_permissions(
    path: &std::path::Path,
    content: &str,
) -> Result<(), String> {
    use std::io::Write as _;

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|e| format!("{}: {e}", parent.display()))?;
    }
    let temp = path.with_extension(
        path.extension()
            .and_then(std::ffi::OsStr::to_str)
            .map(|ext| format!("{ext}.penguin.tmp"))
            .unwrap_or_else(|| "penguin.tmp".to_string()),
    );
    // A previous interrupted write may have left only Penguin's temporary
    // file. Remove that path first; remove_file does not follow symlinks.
    if temp.exists() {
        std::fs::remove_file(&temp).map_err(|e| format!("{}: {e}", temp.display()))?;
    }

    let result = (|| -> Result<(), String> {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)
            .map_err(|e| format!("{}: {e}", temp.display()))?;
        if let Ok(metadata) = std::fs::metadata(path) {
            file.set_permissions(metadata.permissions())
                .map_err(|e| format!("{}: {e}", temp.display()))?;
        }
        file.write_all(content.as_bytes())
            .map_err(|e| format!("{}: {e}", temp.display()))?;
        file.sync_all()
            .map_err(|e| format!("{}: {e}", temp.display()))?;
        drop(file);
        std::fs::rename(&temp, path).map_err(|e| format!("{}: {e}", path.display()))?;
        Ok(())
    })();

    if result.is_err() {
        let _ = std::fs::remove_file(&temp);
    }
    result
}

fn setup_claude_hooks_at(
    settings_path: &std::path::Path,
    session_start: bool,
    user_prompt_submit: bool,
) -> Result<HookSetupResult, String> {
    let existing = if settings_path.exists() {
        std::fs::read_to_string(settings_path)
            .map_err(|e| format!("{}: {e}", settings_path.display()))?
    } else {
        "{}".to_string()
    };
    let next = reconcile_claude_hooks(&existing, session_start, user_prompt_submit)?;
    let written = next.is_some();
    let conflicts = third_party_context_hooks(&existing);
    if let Some(next) = next {
        atomic_write_preserving_permissions(settings_path, &next)?;
    }
    let mut enabled = Vec::new();
    if session_start {
        enabled.push("SessionStart");
    }
    if user_prompt_submit {
        enabled.push("UserPromptSubmit");
    }
    Ok(HookSetupResult {
        supported: true,
        written,
        settings_path: settings_path.display().to_string(),
        enabled,
        conflicts,
    })
}

// Claude Code exposes native lifecycle hooks. Codex receives the same Penguin
// context through the canonical MCP plus its managed AGENTS.md instructions;
// it does not currently expose an equivalent settings hook contract here.
#[tauri::command]
pub(crate) fn knowledge_agent_hook_setup(
    session_start: bool,
    user_prompt_submit: bool,
) -> Result<HookSetupResult, String> {
    let home = PathBuf::from(crate::app_paths::home_environment().ok_or("no HOME")?);
    hook_setup_at(&home, CODE_KNOWLEDGE_TOOLS_ENABLED, session_start, user_prompt_submit)
}

// `enabled` false (code knowledge off): installing a hook refuses and changes nothing (app start already took Penguin's
// hooks out); turning both off still takes them out, as the owner asks.
fn hook_setup_at(
    home: &Path,
    enabled: bool,
    session_start: bool,
    user_prompt_submit: bool,
) -> Result<HookSetupResult, String> {
    if !enabled && (session_start || user_prompt_submit) {
        return Err("CODE_KNOWLEDGE_OFF: 代码知识库已关闭，暂不安装 Claude Code 的 Penguin 钩子。The code knowledge base is turned off: Penguin's Claude Code hooks are not installed for now.".to_string());
    }
    let settings = home.join(".claude/settings.json");
    if !home.join(".claude").is_dir() && !home.join(".claude.json").exists() {
        return Ok(HookSetupResult {
            supported: false,
            written: false,
            settings_path: settings.display().to_string(),
            enabled: Vec::new(),
            conflicts: Vec::new(),
        });
    }
    setup_claude_hooks_at(&settings, session_start, user_prompt_submit)
}

#[derive(Serialize)]
pub struct GuidanceSetupResult {
    // Files written or refreshed (client detected on this machine).
    pub written: Vec<String>,
    // Clients not found here — nothing scaffolded for them.
    pub skipped: Vec<String>,
}

// Write/refresh the global Penguin guidance in the user-level instruction
// files of AI clients that exist on THIS machine (Claude Code / Codex) —
// while code knowledge is off, remove it there instead.
#[tauri::command]
pub(crate) fn knowledge_agent_guidance_setup() -> Result<GuidanceSetupResult, String> {
    let home = crate::app_paths::home_environment().ok_or("no HOME")?;
    guidance_setup_at(&PathBuf::from(home), CODE_KNOWLEDGE_TOOLS_ENABLED)
}

// App start (lib.rs): while code knowledge is off, an old "use Penguin Knowledge" block comes out of the AI clients' own
// instructions, the user's text byte for byte, and Penguin's Claude hooks come out of ~/.claude/settings.json. Never
// writes either: with the switch on, app start leaves the files alone.
pub(crate) fn remove_agent_guidance_at_start() {
    let Some(home) = crate::app_paths::home_environment() else {
        return;
    };
    if let Err(error) = guidance_at_start(Path::new(&home), CODE_KNOWLEDGE_TOOLS_ENABLED) {
        eprintln!("AI guidance cleanup failed: {error}");
    }
}

fn guidance_at_start(home: &Path, enabled: bool) -> Result<Vec<String>, String> {
    if enabled {
        return Ok(Vec::new());
    }
    // The hooks put code knowledge into every Claude prompt. settings.json is rewritten (keys re-serialised, other
    // entries kept) only when it holds one, through a symlink to the file it points at; before the guidance, so a
    // failing guidance write cannot leave them in.
    let settings = home.join(".claude/settings.json");
    let hooks = match std::fs::read_to_string(&settings) {
        Ok(text) if has_penguin_hooks(&text) => std::fs::canonicalize(&settings)
            .map_err(|e| format!("{}: {e}", settings.display()))
            .and_then(|file| setup_claude_hooks_at(&file, false, false))
            .map(|_| Some(settings.display().to_string())),
        _ => Ok(None),
    };
    let mut written = guidance_setup_at(home, false)?.written;
    written.extend(hooks?);
    Ok(written)
}

// `enabled`: write or refresh the block; off: only take out a block already there (nothing else is written).
fn guidance_setup_at(home: &Path, enabled: bool) -> Result<GuidanceSetupResult, String> {
    let fresh = global_guidance_block();
    let targets = guidance_targets(home);
    let mut skipped = Vec::new();
    if !home.join(".claude").is_dir() && !home.join(".claude.json").exists() {
        skipped.push("Claude Code".to_string());
    }
    if !home.join(".codex").is_dir() {
        skipped.push("Codex".to_string());
    }
    let mut written = Vec::new();
    for target in targets {
        let existing = std::fs::read_to_string(&target).ok();
        let next = if enabled {
            reconcile_guidance_block(existing.as_deref(), &fresh)
        } else {
            existing.as_deref().and_then(remove_guidance_block)
        };
        if let Some(next) = next {
            std::fs::write(&target, next).map_err(|e| format!("{}: {e}", target.display()))?;
            written.push(target.display().to_string());
        }
    }
    Ok(GuidanceSetupResult { written, skipped })
}

#[derive(Serialize)]
pub struct CliSetupStatus {
    // The ~/.local/bin/penguin launcher exists.
    pub installed: bool,
    // ~/.local/bin is on the app-captured user PATH (terminal can resolve it).
    pub on_path: bool,
    // Setup appended a PATH line to the shell's rc — new terminals only.
    pub rc_updated: bool,
    pub bin_dir: String,
    // The user's login shell (basename of $SHELL); empty when undetectable.
    pub shell: String,
    // Set when we could NOT wire PATH automatically (unknown shell) — the UI
    // shows this as a manual instruction instead of claiming success.
    pub manual_hint: Option<String>,
}

#[tauri::command]
pub(crate) fn knowledge_cli_status() -> CliSetupStatus {
    let bin_dir = local_bin_dir();
    let installed = bin_dir
        .as_ref()
        .map(|d| d.join("penguin").exists())
        .unwrap_or(false);
    let on_path = bin_dir
        .as_ref()
        .map(|d| bin_dir_on_path(d))
        .unwrap_or(false);
    CliSetupStatus {
        installed,
        on_path,
        rc_updated: false,
        bin_dir: bin_dir.map(|d| d.display().to_string()).unwrap_or_default(),
        shell: login_shell(),
        manual_hint: None,
    }
}

// One-click CLI setup from onboarding: write the launcher now (not just at app
// start) and make sure ~/.local/bin reaches the user's zsh PATH. Off the main
// thread — install_launcher may probe node via a login shell.
#[tauri::command]
pub(crate) async fn knowledge_cli_setup<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
) -> Result<CliSetupStatus, String> {
    tauri::async_runtime::spawn_blocking(move || {
        install_launcher(&app)?;
        let bin_dir = local_bin_dir().ok_or("no HOME")?;
        let home = PathBuf::from(crate::app_paths::home_environment().ok_or("no HOME")?);
        let shell = login_shell();
        let mut rc_updated = false;
        let mut manual_hint = None;
        if !bin_dir_on_path(&bin_dir) {
            let targets = rc_targets_for_shell(&home, &shell);
            if targets.is_empty() {
                // Unknown shell — don't guess at rc syntax; tell the user.
                manual_hint = Some(format!(
                    "无法识别你的 shell({}),请手动把 {} 加入 PATH",
                    if shell.is_empty() { "未知" } else { &shell },
                    bin_dir.display(),
                ));
            }
            for (rc, line) in targets {
                if let Some(dir) = rc.parent() {
                    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
                }
                rc_updated |= ensure_zshrc_path(&rc, &line)
                    .map_err(|e| format!("could not update {}: {e}", rc.display()))?;
            }
        }
        Ok(CliSetupStatus {
            installed: true,
            on_path: bin_dir_on_path(&bin_dir) || rc_updated,
            rc_updated,
            bin_dir: bin_dir.display().to_string(),
            shell,
            manual_hint,
        })
    })
    .await
    .map_err(|e| format!("cli setup task failed: {e}"))?
}

// Write the launcher script at `target`, skipping the write when the content
// is already current (avoids needless disk churn on every launch). A
// pre-existing `penguin` may be a SYMLINK (npm link / manual ln -s) pointing at
// dist/bin.js itself — fs::write follows symlinks, so writing through it would
// clobber the real CLI entry with shell text. Remove the link and write a
// regular file instead.
fn write_launcher_script(target: &std::path::Path, script: &str) -> std::io::Result<()> {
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
        Ok(meta)
            if meta.is_file()
                && std::fs::read_to_string(target).ok().as_deref() == Some(script) =>
        {
            return Ok(());
        }
        _ => {}
    }
    std::fs::write(target, script)
}

#[cfg(test)]
mod tests {
    use super::{
        ensure_zshrc_path, native_runtime_dependencies, note_runtime_crash, reconcile_claude_hooks,
        reconcile_guidance_block, runtime_source_fingerprint, validate_runtime_hello,
        write_launcher_script, QueryRuntimeState,
    };
    use std::path::{Path, PathBuf};

    #[test]
    fn guidance_block_appends_replaces_and_noops() {
        let fresh = super::global_guidance_block();
        assert!(fresh.find("knowledge_explore").unwrap() < fresh.find("knowledge_search").unwrap());
        assert!(fresh.contains("queryDiagnostics"));
        // Missing file → block plus trailing newline.
        let created = reconcile_guidance_block(None, &fresh).unwrap();
        assert!(created.starts_with(super::GUIDANCE_BEGIN) && created.ends_with("-->\n"));
        // Already current → no write.
        assert!(reconcile_guidance_block(Some(&created), &fresh).is_none());
        // User prose around a stale block survives; block content refreshed.
        let stale = format!(
            "# my notes\n{}\nold penguin text\n{}\ntail prose\n",
            super::GUIDANCE_BEGIN,
            super::GUIDANCE_END
        );
        let next = reconcile_guidance_block(Some(&stale), &fresh).unwrap();
        assert!(next.starts_with("# my notes\n"), "prose before block kept");
        assert!(next.ends_with("\ntail prose\n"), "prose after block kept");
        assert!(!next.contains("old penguin text"), "stale block replaced");
        // File without a block → appended after user content.
        let plain = reconcile_guidance_block(Some("# mine\n"), &fresh).unwrap();
        assert!(plain.starts_with("# mine\n") && plain.contains(super::GUIDANCE_BEGIN));
    }

    const RC_LINE: &str = "\n# Added by Penguin.app\nexport PATH=\"$HOME/.local/bin:$PATH\"\n";

    #[test]
    fn resident_runtime_circuit_opens_after_three_crashes() {
        let state = QueryRuntimeState::default();
        assert!(!note_runtime_crash(&state).unwrap());
        assert!(!note_runtime_crash(&state).unwrap());
        assert!(note_runtime_crash(&state).unwrap());
    }

    #[test]
    fn native_runtime_dependencies_match_the_deterministic_bundle() {
        let names = native_runtime_dependencies(Path::new("/nonexistent/penguin-bundle"))
            .into_iter()
            .map(|dependency| dependency.name)
            .collect::<Vec<_>>();

        assert_eq!(
            names,
            vec!["bundled-node", "better-sqlite3", "sqlite-vec",],
            "the manifest must not require the removed semantic model/ONNX/Sharp runtime"
        );
    }

    #[test]
    fn runtime_fingerprint_is_content_stable_across_install_paths() {
        let nonce = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let root = std::env::temp_dir().join(format!(
            "penguin-runtime-fingerprint-{}-{nonce}",
            std::process::id()
        ));
        let left = root.join("build/runtime.bin");
        let right = root.join("Applications/Penguin/runtime.bin");
        std::fs::create_dir_all(left.parent().unwrap()).unwrap();
        std::fs::create_dir_all(right.parent().unwrap()).unwrap();
        std::fs::write(&left, b"same packaged runtime").unwrap();
        std::fs::write(&right, b"same packaged runtime").unwrap();
        assert_eq!(
            runtime_source_fingerprint(&[left.as_path()]),
            runtime_source_fingerprint(&[right.as_path()]),
        );
        std::fs::write(&right, b"different packaged runtime").unwrap();
        assert_ne!(
            runtime_source_fingerprint(&[left.as_path()]),
            runtime_source_fingerprint(&[right.as_path()]),
        );
        let _ = std::fs::remove_dir_all(root);
    }

    #[test]
    fn resident_runtime_rejects_protocol_schema_and_capability_drift() {
        let valid = serde_json::json!({ "type": "hello", "protocolVersion": 1, "schemaVersion": super::EXPECTED_SCHEMA_VERSION, "capabilityHash": super::EXPECTED_CAPABILITY_HASH });
        assert!(validate_runtime_hello(&valid).is_ok());
        for invalid in [
            serde_json::json!({ "type": "hello", "protocolVersion": 2, "schemaVersion": super::EXPECTED_SCHEMA_VERSION, "capabilityHash": super::EXPECTED_CAPABILITY_HASH }),
            serde_json::json!({ "type": "hello", "protocolVersion": 1, "schemaVersion": 17, "capabilityHash": super::EXPECTED_CAPABILITY_HASH }),
            serde_json::json!({ "type": "hello", "protocolVersion": 1, "schemaVersion": super::EXPECTED_SCHEMA_VERSION, "capabilityHash": "stale" }),
            serde_json::json!({ "type": "hello", "protocolVersion": 1, "capabilityHash": super::EXPECTED_CAPABILITY_HASH }),
        ] {
            assert!(validate_runtime_hello(&invalid)
                .unwrap_err()
                .starts_with("RUNTIME_CAPABILITY_MISMATCH"));
        }
    }

    // Phase 1B Task 9: the resident query-server refuses to migrate a stale
    // on-disk schema and emits `{ type: "hello", error: { code, message } }`
    // instead of the normal handshake fields when it can't open the store.
    // The bridge must surface that distinguishably (as `SCHEMA_OUTDATED: ...`)
    // rather than the generic capability-mismatch error a missing
    // schemaVersion/capabilityHash would otherwise trip.
    #[test]
    fn resident_runtime_surfaces_schema_outdated_hello_error_distinguishably() {
        let error_hello = serde_json::json!({
            "type": "hello",
            "error": { "code": "SCHEMA_OUTDATED", "message": "knowledge database schema is outdated; run `penguin index` to upgrade" }
        });
        let err = validate_runtime_hello(&error_hello).unwrap_err();
        assert!(err.starts_with("SCHEMA_OUTDATED:"), "{err}");
        assert!(err.contains("penguin index"), "{err}");
    }

    #[test]
    fn rc_targets_follow_the_users_shell() {
        let d = tmp_dir("shells");
        // zsh → ~/.zshrc with POSIX export syntax.
        let zsh = super::rc_targets_for_shell(&d, "zsh");
        assert_eq!(zsh.len(), 1);
        assert!(zsh[0].0.ends_with(".zshrc") && zsh[0].1.contains("export PATH="));
        // bash without a .bash_profile → just ~/.bashrc.
        let bash = super::rc_targets_for_shell(&d, "bash");
        assert_eq!(bash.len(), 1);
        assert!(bash[0].0.ends_with(".bashrc"));
        // macOS bash logins read .bash_profile — cover it too when it exists.
        std::fs::write(d.join(".bash_profile"), "# existing\n").unwrap();
        let bash2 = super::rc_targets_for_shell(&d, "bash");
        assert_eq!(bash2.len(), 2, ".bashrc + existing .bash_profile");
        // fish uses its own builtin, NOT export PATH=.
        let fish = super::rc_targets_for_shell(&d, "fish");
        assert_eq!(fish.len(), 1);
        assert!(fish[0].0.ends_with("config.fish") && fish[0].1.contains("fish_add_path"));
        assert!(!fish[0].1.contains("export PATH="), "fish syntax differs");
        // unknown shell → nothing to write; caller must surface a manual hint.
        assert!(super::rc_targets_for_shell(&d, "nushell").is_empty());
    }

    #[test]
    fn guidance_targets_only_include_installed_clients() {
        let d = tmp_dir("clients");
        // Nothing installed → nothing written, no junk dirs created.
        assert!(super::guidance_targets(&d).is_empty());
        // Claude Code present (either ~/.claude dir or ~/.claude.json).
        std::fs::create_dir_all(d.join(".claude")).unwrap();
        let t1 = super::guidance_targets(&d);
        assert_eq!(t1.len(), 1);
        assert!(t1[0].ends_with(".claude/CLAUDE.md"));
        // Codex present too.
        std::fs::create_dir_all(d.join(".codex")).unwrap();
        let t2 = super::guidance_targets(&d);
        assert_eq!(t2.len(), 2);
        assert!(t2[1].ends_with(".codex/AGENTS.md"));
    }

    #[test]
    fn guidance_switch_off_removes_only_the_block_and_never_writes_one() {
        let home = tmp_dir("guidance-off");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        // Claude Code: the user's own text with the block the setup appended earlier; Codex: no file yet.
        let mine = "# mine\n\nkeep this\n";
        let claude = home.join(".claude/CLAUDE.md");
        let fresh = super::global_guidance_block();
        let with_block = reconcile_guidance_block(Some(mine), &fresh).unwrap();
        std::fs::write(&claude, with_block).unwrap();
        let result = super::guidance_setup_at(&home, false).unwrap();
        // Only the block goes: the user's text stays byte for byte.
        assert_eq!(std::fs::read_to_string(&claude).unwrap(), mine);
        let agents = home.join(".codex/AGENTS.md");
        assert!(!agents.exists(), "never written while off");
        assert_eq!(result.written, vec![claude.display().to_string()]);
        let again = super::guidance_setup_at(&home, false).unwrap();
        assert!(again.written.is_empty(), "nothing left to remove: no write");
    }

    #[test]
    fn guidance_removal_takes_exactly_the_marker_region() {
        let fresh = super::global_guidance_block();
        let remove = |text: &str| super::remove_guidance_block(text);
        let appended = |mine: &str| reconcile_guidance_block(Some(mine), &fresh).unwrap();
        // A block between the user's lines: both sides stay, blank line included.
        let between = format!("# a\n\n{fresh}\n# b\n");
        assert_eq!(remove(&between).unwrap(), "# a\n\n# b\n");
        // A file the setup created holds nothing else.
        let created = reconcile_guidance_block(None, &fresh).unwrap();
        assert_eq!(remove(&created).unwrap(), "");
        // Appended to text without a final newline: the text stays.
        assert_eq!(remove(&appended("# mine")).unwrap(), "# mine\n");
        // Whitespace only: an empty file comes back as one newline.
        assert_eq!(remove(&appended("")).unwrap(), "\n");
        // No block, a lone marker, or markers out of order: untouched.
        let (begin, end) = (super::GUIDANCE_BEGIN, super::GUIDANCE_END);
        assert!(remove("# mine\n").is_none());
        assert!(remove(&format!("# mine\n{begin}\n")).is_none());
        assert!(remove(&format!("{end}\nx\n{begin}\n")).is_none());
    }

    #[test]
    fn guidance_switch_on_writes_the_block_once() {
        let home = tmp_dir("guidance-on");
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let agents = home.join(".codex/AGENTS.md");
        let result = super::guidance_setup_at(&home, true).unwrap();
        assert_eq!(result.written, vec![agents.display().to_string()]);
        assert_eq!(result.skipped, vec!["Claude Code".to_string()]);
        let written = std::fs::read_to_string(&agents).unwrap();
        assert!(written.contains(super::GUIDANCE_BEGIN));
        let again = super::guidance_setup_at(&home, true).unwrap();
        assert!(again.written.is_empty(), "already current");
    }

    #[test]
    fn guidance_switch_mirrors_the_mcp_switch() {
        // One decision in two places: the MCP server's code-knowledge tools and this guidance block.
        let path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../packages/mcp/src/knowledge-tool-defs.ts");
        let mcp = std::fs::read_to_string(&path).unwrap();
        let on = super::CODE_KNOWLEDGE_TOOLS_ENABLED;
        let line = format!("export const CODE_KNOWLEDGE_TOOLS_ENABLED: boolean = {on};");
        let shown = path.display();
        assert!(mcp.lines().any(|l| l == line), "{shown} must say `{line}`");
    }

    #[test]
    fn nothing_starts_indexing_while_code_knowledge_is_off() {
        // These entries need a running App, so this covers only their call sites: each one consults the switch before
        // it starts anything. (The needles are built at run time so this test's own text never matches them.)
        let source = include_str!("knowledge.rs");
        for (entry, starts) in [
            ("fn prewarm<", "std::thread::spawn"),
            ("fn restore_watch_autostart<", "std::thread::spawn"),
            ("fn knowledge_watch_toggle<", "persist_watch_autostart(&repo_id, Some("),
            ("async fn knowledge_reindex<", "spawn_blocking"),
            ("async fn knowledge_corpus_start<", "corpus_status_path("),
            ("async fn knowledge_corpus_control<", "spawn_blocking"),
            // Any CLI argv passes through these two, `index` included.
            ("async fn knowledge_query<", "tauri::async_runtime::spawn_blocking"),
            ("async fn knowledge_query_once<", "tauri::async_runtime::spawn_blocking"),
            // A watcher a crashed app left running.
            ("fn cleanup_legacy_orphan_watchers(", "Command::new(\"ps\")"),
        ] {
            let body = source.split_once(&format!("pub(crate) {entry}")).unwrap().1;
            let before = body.split_once(starts).unwrap().0;
            assert!(before.contains("CODE_KNOWLEDGE_TOOLS_ENABLED"), "{entry} must check the switch before {starts}");
        }
        let start = "knowledge::remove_agent_guidance_at_start";
        assert_eq!(include_str!("lib.rs").matches(start).count(), 1, "app start takes an old guidance block out");
    }

    #[test]
    fn indexing_refusal_says_why_in_chinese_and_english_only_while_off() {
        assert_eq!(super::indexing_allowed(true), Ok(()));
        let refusal = super::indexing_allowed(false).unwrap_err();
        assert!(refusal.starts_with("CODE_KNOWLEDGE_OFF: 代码知识库已关闭"), "{refusal}");
        assert!(refusal.contains("The code knowledge base is turned off"), "{refusal}");
    }

    #[test]
    fn the_cli_passthrough_refuses_only_the_verbs_that_index_while_off() {
        let args = |line: &str| line.split_whitespace().map(String::from).collect::<Vec<_>>();
        for line in [
            "init /r", "index /r --dry-run --json", "index /r --confirm=token", "rebuild /r", "watch /r --progress-events",
            "materialize r --branch main", "corpus run /p", "corpus --json resume --status s", "corpus retry --status s",
            "revisions migrate --apply", "source sync md",
        ] {
            let refusal = super::cli_indexing_allowed(&args(line), false).unwrap_err();
            assert!(refusal.starts_with("CODE_KNOWLEDGE_OFF"), "{line}: {refusal}");
            assert_eq!(super::cli_indexing_allowed(&args(line), true), Ok(()), "{line}");
        }
        for line in [
            "", "search login --json", "callers GetLoginURL", "status", "corpus status --status s", "corpus pause --status s",
            "corpus cancel --status s", "source list", "revisions", "note list", "evidence list",
        ] {
            assert_eq!(super::cli_indexing_allowed(&args(line), false), Ok(()), "{line}");
        }
    }

    #[test]
    fn a_watcher_a_crashed_app_left_is_spared_only_while_code_knowledge_is_on() {
        let mut gone = std::process::Command::new("/usr/bin/true").spawn().unwrap();
        let dead = gone.id();
        gone.wait().unwrap();
        let alive = std::process::id();
        let lease = |child_pid, owner_pid| super::WatchLease {
            lease_token: None, repo_id: "r".into(), root_path: PathBuf::new(), child_pid, owner_pid,
            child_identity: None, owner_identity: None,
        };
        // On: a live watcher's lease spares it, as before.
        assert!(super::lease_keeps_orphan(&lease(alive, dead), true));
        // Off: only while the app that started it still runs.
        assert!(!super::lease_keeps_orphan(&lease(alive, dead), false));
        assert!(super::lease_keeps_orphan(&lease(alive, alive), false));
        // A dead watcher's lease spares nothing.
        assert!(!super::lease_keeps_orphan(&lease(dead, alive), true));
        assert!(!super::lease_keeps_orphan(&lease(dead, alive), false));
    }

    #[test]
    fn claude_hook_install_follows_the_switch() {
        // Only while off: switched on, the real command would write the real HOME's ~/.claude/settings.json.
        if !super::CODE_KNOWLEDGE_TOOLS_ENABLED {
            assert!(super::knowledge_agent_hook_setup(true, true).is_err());
        }
        let home = tmp_dir("hook-switch");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let settings = home.join(".claude/settings.json");
        // On: installs, as before the switch.
        let on = super::hook_setup_at(&home, true, true, true).unwrap();
        assert!(on.written && on.enabled == vec!["SessionStart", "UserPromptSubmit"]);
        let installed = std::fs::read(&settings).unwrap();
        // Off: every install refuses, in Chinese and English, and the hooks already there stay byte for byte.
        for (session_start, user_prompt_submit) in [(true, false), (false, true), (true, true)] {
            let refusal = super::hook_setup_at(&home, false, session_start, user_prompt_submit).err().expect("refused");
            assert!(refusal.contains("代码知识库已关闭") && refusal.contains("turned off"), "{refusal}");
            assert_eq!(std::fs::read(&settings).unwrap(), installed);
        }
        // Turning both off is the owner's own choice and still takes Penguin's hooks out.
        assert!(super::hook_setup_at(&home, false, false, false).unwrap().written);
        assert!(!std::fs::read_to_string(&settings).unwrap().contains(super::PENGUIN_HOOK_MARKER));
    }

    #[test]
    fn app_start_only_takes_an_old_guidance_block_out() {
        let home = tmp_dir("guidance-start");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        std::fs::create_dir_all(home.join(".codex")).unwrap();
        let claude = home.join(".claude/CLAUDE.md");
        let agents = home.join(".codex/AGENTS.md");
        let mine = "# mine\n\nkeep this\n";
        let with_block = reconcile_guidance_block(Some(mine), &super::global_guidance_block()).unwrap();
        std::fs::write(&claude, &with_block).unwrap();
        // On: app start neither writes nor removes a block (only the guidance setup writes one).
        assert!(super::guidance_at_start(&home, true).unwrap().is_empty());
        assert_eq!(std::fs::read_to_string(&claude).unwrap(), with_block);
        assert!(!agents.exists());
        // Off: the old block goes and the user's text stays byte for byte; still nothing new is written.
        assert_eq!(super::guidance_at_start(&home, false).unwrap(), vec![claude.display().to_string()]);
        assert_eq!(std::fs::read_to_string(&claude).unwrap(), mine);
        assert!(!agents.exists());
        assert!(super::guidance_at_start(&home, false).unwrap().is_empty(), "nothing left: no write");
    }

    #[cfg(unix)]
    #[test]
    fn app_start_takes_penguins_claude_hooks_out_only_while_off() {
        let home = tmp_dir("hooks-start");
        std::fs::create_dir_all(home.join(".claude")).unwrap();
        let settings = home.join(".claude/settings.json");
        let read = || std::fs::read_to_string(&settings).unwrap();
        std::fs::write(&settings, r#"{"theme":"dark","hooks":{"PreToolUse":[{"matcher":"Bash","hooks":[{"type":"command","command":"rtk hook claude"}]}],"UserPromptSubmit":[{"hooks":[{"type":"command","command":"codegraph prompt-hook"}]}]}}"#).unwrap();
        assert!(super::hook_setup_at(&home, true, true, true).unwrap().written);
        let installed = read();
        // On: app start leaves the hooks alone.
        assert!(super::guidance_at_start(&home, true).unwrap().is_empty());
        assert_eq!(read(), installed);
        // Off: Penguin's hooks go (they put code knowledge into every prompt); everything else stays.
        assert_eq!(super::guidance_at_start(&home, false).unwrap(), vec![settings.display().to_string()]);
        let left = read();
        assert!(!left.contains(super::PENGUIN_HOOK_MARKER), "{left}");
        let json: serde_json::Value = serde_json::from_str(&left).unwrap();
        assert_eq!(json["theme"], "dark");
        assert!(left.contains("rtk hook claude") && left.contains("codegraph prompt-hook"), "{left}");
        assert!(super::guidance_at_start(&home, false).unwrap().is_empty(), "nothing left: no write");
        assert_eq!(read(), left);
        // Settings without a Penguin hook are never rewritten, byte for byte: the marker outside a hook, an empty group
        // (which the hook setup would drop), broken JSON.
        let marker = super::PENGUIN_HOOK_MARKER;
        for text in [
            format!("{{\n    \"note\": \"{marker}\",\n    \"hooks\": {{\"SessionStart\": [{{\"hooks\": []}}]}}\n}}"),
            format!("{{ \"hooks\": \"penguin hook session-start {marker}\""),
        ] {
            std::fs::write(&settings, &text).unwrap();
            assert!(super::guidance_at_start(&home, false).unwrap().is_empty(), "{text}");
            assert_eq!(read(), text);
        }
        // A symlinked settings.json (dotfiles) stays a link; the file it points at loses the hooks.
        let dotfiles = home.join("dotfiles-settings.json");
        std::fs::write(&dotfiles, &installed).unwrap();
        std::fs::remove_file(&settings).unwrap();
        std::os::unix::fs::symlink(&dotfiles, &settings).unwrap();
        assert_eq!(super::guidance_at_start(&home, false).unwrap(), vec![settings.display().to_string()]);
        assert!(std::fs::symlink_metadata(&settings).unwrap().file_type().is_symlink());
        assert!(!std::fs::read_to_string(&dotfiles).unwrap().contains(marker));
    }

    #[test]
    fn claude_hooks_are_opt_in_preserve_existing_and_are_idempotent() {
        let existing = r#"{
          "theme": "dark",
          "hooks": {
            "PreToolUse": [{
              "matcher": "Bash",
              "hooks": [{"type":"command","command":"rtk hook claude"}]
            }],
            "UserPromptSubmit": [{
              "hooks": [{"type":"command","command":"codegraph prompt-hook"}]
            }]
          }
        }"#;
        let installed = reconcile_claude_hooks(existing, true, true)
            .unwrap()
            .expect("first setup writes");
        let json: serde_json::Value = serde_json::from_str(&installed).unwrap();
        assert_eq!(json["theme"], "dark");
        let rendered = serde_json::to_string(&json).unwrap();
        assert!(rendered.contains("rtk hook claude"));
        assert!(rendered.contains("codegraph prompt-hook"));
        assert!(rendered.contains("penguin hook session-start --managed-by=penguin"));
        assert!(rendered.contains("penguin hook user-prompt-submit --managed-by=penguin"));
        assert!(reconcile_claude_hooks(&installed, true, true)
            .unwrap()
            .is_none());
    }

    #[test]
    fn disabling_claude_hooks_removes_only_penguin_managed_entries() {
        let existing = r#"{
          "hooks": {
            "SessionStart": [{"matcher":"","hooks":[
              {"type":"command","command":"penguin hook session-start --managed-by=penguin"},
              {"type":"command","command":"other session hook"}
            ]}],
            "UserPromptSubmit": [
              {"hooks":[{"type":"command","command":"penguin hook user-prompt-submit --managed-by=penguin"}]},
              {"hooks":[{"type":"command","command":"other prompt hook"}]}
            ]
          }
        }"#;
        let disabled = reconcile_claude_hooks(existing, false, false)
            .unwrap()
            .expect("managed hooks removed");
        assert!(!disabled.contains("--managed-by=penguin"));
        assert!(disabled.contains("other session hook"));
        assert!(disabled.contains("other prompt hook"));
    }

    #[test]
    fn invalid_claude_settings_are_never_rewritten() {
        assert!(reconcile_claude_hooks("{broken", true, true).is_err());
    }

    #[test]
    fn third_party_context_hooks_are_reported_but_never_removed() {
        let existing = r#"{
          "hooks": {
            "UserPromptSubmit": [
              {"hooks":[{"type":"command","command":"codegraph prompt-hook"}]},
              {"hooks":[{"type":"command","command":"penguin hook user-prompt-submit --managed-by=penguin"}]}
            ],
            "PreToolUse": [{"hooks":[{"type":"command","command":"rtk hook claude"}]}]
          }
        }"#;
        let conflicts = super::third_party_context_hooks(existing);
        // PreToolUse is not a context injector — only prompt/session events count.
        assert_eq!(
            conflicts,
            vec!["UserPromptSubmit: codegraph prompt-hook".to_string()]
        );
        assert_eq!(
            super::third_party_context_hooks("{broken"),
            Vec::<String>::new()
        );
        assert_eq!(super::third_party_context_hooks("{}"), Vec::<String>::new());
    }

    #[test]
    fn hook_setup_writes_once_and_reports_enabled_events() {
        let d = tmp_dir("claude-hook-setup");
        let settings = d.join("settings.json");
        std::fs::write(&settings, "{\"custom\":true}\n").unwrap();
        let first = super::setup_claude_hooks_at(&settings, true, false).unwrap();
        assert!(first.written);
        assert_eq!(first.enabled, vec!["SessionStart"]);
        assert!(std::fs::read_to_string(&settings)
            .unwrap()
            .contains("penguin hook session-start"));
        let second = super::setup_claude_hooks_at(&settings, true, false).unwrap();
        assert!(!second.written, "same setup is a no-op");
    }

    #[cfg(unix)]
    #[test]
    fn atomic_settings_write_preserves_permissions_and_leaves_no_temp_file() {
        use std::os::unix::fs::PermissionsExt;

        let d = tmp_dir("atomic-settings");
        let settings = d.join("settings.json");
        std::fs::write(&settings, "{\"before\":true}\n").unwrap();
        std::fs::set_permissions(&settings, std::fs::Permissions::from_mode(0o600)).unwrap();

        super::atomic_write_preserving_permissions(&settings, "{\"after\":true}\n").unwrap();

        assert_eq!(
            std::fs::read_to_string(&settings).unwrap(),
            "{\"after\":true}\n"
        );
        assert_eq!(
            std::fs::metadata(&settings).unwrap().permissions().mode() & 0o777,
            0o600
        );
        assert!(!settings.with_extension("json.penguin.tmp").exists());
    }

    #[test]
    fn zshrc_append_is_idempotent_and_respects_user_lines() {
        let d = tmp_dir("zshrc");
        let rc = d.join(".zshrc");
        // Fresh file: appended once, second call is a no-op.
        assert!(ensure_zshrc_path(&rc, RC_LINE).unwrap());
        assert!(!ensure_zshrc_path(&rc, RC_LINE).unwrap());
        assert_eq!(
            std::fs::read_to_string(&rc)
                .unwrap()
                .matches(".local/bin")
                .count(),
            1,
            "no duplicate PATH lines"
        );
        // A user-authored line mentioning .local/bin counts — never append.
        let user_rc = d.join(".zshrc-user");
        std::fs::write(&user_rc, "path+=(\"$HOME/.local/bin\")\n").unwrap();
        assert!(!ensure_zshrc_path(&user_rc, RC_LINE).unwrap());
        assert_eq!(
            std::fs::read_to_string(&user_rc).unwrap(),
            "path+=(\"$HOME/.local/bin\")\n"
        );
        // Existing content without trailing newline stays intact.
        let ragged = d.join(".zshrc-ragged");
        std::fs::write(&ragged, "alias ll='ls -la'").unwrap();
        assert!(ensure_zshrc_path(&ragged, RC_LINE).unwrap());
        let body = std::fs::read_to_string(&ragged).unwrap();
        assert!(
            body.starts_with("alias ll='ls -la'\n"),
            "newline inserted before append"
        );
        assert!(body.contains(".local/bin"));
    }

    fn tmp_dir(name: &str) -> PathBuf {
        #[cfg(unix)]
        if crate::app_paths::uses_owned_home() {
            let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().unwrap();
            let relative = format!("repos/launcher-{name}");
            io.remove_tree(&relative).unwrap();
            let d = io.ensure_dir(&relative).unwrap();
            if name.starts_with("watch-") {
                io.ensure_dir(&format!("{relative}/repo")).unwrap();
                io.atomic_write(".penguin/owned-repositories.json", serde_json::to_string(&vec![format!("{relative}/repo")]).unwrap().as_bytes()).unwrap();
            }
            return d;
        }
        let d =
            std::env::temp_dir().join(format!("pengvi-launcher-{}-{}", name, std::process::id()));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    #[cfg(unix)]
    #[test]
    fn replaces_preexisting_symlink_without_clobbering_its_target() {
        let d = tmp_dir("symlink");
        // A stale `penguin` symlink (npm link / manual ln -s) pointing at the
        // CLI entry itself — writing through it must not clobber bin.js.
        let cli = d.join("bin.js");
        std::fs::write(&cli, "console.log('cli')\n").unwrap();
        let target = d.join("penguin");
        std::os::unix::fs::symlink(&cli, &target).unwrap();

        let wrapper = "#!/bin/sh\nexec node bin.js\n";
        if crate::app_paths::uses_owned_home() {
            assert!(write_launcher_script(&target, wrapper).is_err());
            assert!(std::fs::symlink_metadata(&target).unwrap().file_type().is_symlink());
            assert_eq!(std::fs::read_to_string(&cli).unwrap(), "console.log('cli')\n");
            return;
        }
        write_launcher_script(&target, wrapper).unwrap();

        assert_eq!(
            std::fs::read_to_string(&cli).unwrap(),
            "console.log('cli')\n",
            "symlink target (the real CLI) must stay intact"
        );
        let meta = std::fs::symlink_metadata(&target).unwrap();
        assert!(
            !meta.file_type().is_symlink(),
            "launcher must become a regular file"
        );
        assert_eq!(std::fs::read_to_string(&target).unwrap(), wrapper);
    }

    #[test]
    fn writes_fresh_launcher_and_is_idempotent() {
        let d = tmp_dir("fresh");
        let target = d.join("penguin");
        let wrapper = "#!/bin/sh\nexec node bin.js\n";
        write_launcher_script(&target, wrapper).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), wrapper);
        // Second write with same content is a no-op and must not error.
        write_launcher_script(&target, wrapper).unwrap();
        assert_eq!(std::fs::read_to_string(&target).unwrap(), wrapper);
    }

    #[test]
    fn watch_status_serializes_repo_id_as_camel_case() {
        // Real bug: the frontend's `WatchStatus` TS interface
        // (src/lib/knowledge-client.ts) expects `repoId`, but this struct had
        // no #[serde(rename_all = "camelCase")], so it serialized as
        // `repo_id`. Every call to knowledge_watch_status (on mount, and on
        // every auto-refresh tick) silently produced `repoId: undefined` on
        // every row, so the frontend's `watching` Set could never contain a
        // real repo id — the "自动同步" toggle highlight reverted to
        // off-looking on every refresh even though the watcher was still
        // genuinely running.
        let status = super::WatchStatus {
            repo_id: "repo_abc".into(),
            watching: true,
        };
        let json = serde_json::to_value(&status).unwrap();
        assert_eq!(
            json["repoId"], "repo_abc",
            "must serialize as camelCase repoId, not repo_id"
        );
        assert_eq!(json["watching"], true);
    }

    #[test]
    fn watch_lease_key_uses_the_canonical_repository_path() {
        let d = tmp_dir("watch-canonical");
        let repo = d.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let plain = super::watch_lease_path(&d, &repo).unwrap();
        if crate::app_paths::uses_owned_home() {
            assert!(super::watch_lease_path(&d, &repo.join(".")).is_err());
            assert_eq!(plain, super::watch_lease_path(&d, &repo).unwrap());
            return;
        }
        let dotted = super::watch_lease_path(&d, &repo.join(".")).unwrap();
        assert_eq!(plain, dotted);
    }

    #[test]
    fn watch_lease_rejects_a_second_live_owner() {
        let d = tmp_dir("watch-live-owner");
        let repo = d.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let first =
            super::try_acquire_watch_lease(&d, "repo-a", &repo, std::process::id()).unwrap();
        let second = super::try_acquire_watch_lease(&d, "repo-b", &repo, std::process::id());
        assert!(second.is_err(), "a live canonical root must have one owner");
        std::fs::remove_file(first).unwrap();
    }

    #[test]
    fn watch_lease_replaces_a_stale_owner() {
        let d = tmp_dir("watch-stale-owner");
        let repo = d.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        let path = super::watch_lease_path(&d, &repo).unwrap();
        std::fs::write(
            &path,
            serde_json::json!({
                "repo_id": "old",
                "root_path": repo,
                "child_pid": 999_999_999_u32,
                "owner_pid": 999_999_999_u32
            })
            .to_string(),
        )
        .unwrap();
        let acquired =
            super::try_acquire_watch_lease(&d, "new", &repo, std::process::id()).unwrap();
        let lease: super::WatchLease =
            serde_json::from_str(&std::fs::read_to_string(acquired).unwrap()).unwrap();
        assert_eq!(lease.repo_id, "new");
        assert_eq!(lease.owner_pid, std::process::id());
    }

    #[test]
    fn watch_command_parser_accepts_only_penguin_watch_processes() {
        assert_eq!(
            super::parse_watch_command(
                "node /opt/penguin/bin.js watch /Users/me/repo --progress-events",
            ),
            Some(PathBuf::from("/Users/me/repo")),
        );
        assert_eq!(
            super::parse_watch_command("node app.js index /Users/me/repo"),
            None
        );
        assert_eq!(
            super::parse_watch_command("npm run watch /Users/me/repo"),
            None
        );
    }
}

// Run the bundled CLI with args and return the complete process output. Keeping
// this capture separate lets diagnostic commands return a structured JSON
// report even when the report correctly uses a non-zero exit code to signal a
// reconciliation gap.
fn run_cli_capture<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    args: &[String],
) -> Result<std::process::Output, String> {
    let inv = resolve_invocation(app)?;
    let mut cmd = crate::app_paths::child_command(&inv.node)?;
    cmd.arg(&inv.cli);
    if let Some(wasm) = &inv.wasm_dir {
        cmd.env("PENGUIN_WASM_DIR", wasm);
    }
    for a in args {
        cmd.arg(a);
    }
    cmd.output()
        .map_err(|e| format!("penguin CLI failed to launch: {e}"))
}

// Run the bundled CLI with args and return stdout. Single source of query/index
// logic — no duplication of the query layer in Rust.
fn run_cli<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    args: &[String],
) -> Result<String, String> {
    let out = run_cli_capture(app, args)?;
    if !out.status.success() {
        let code = out.status.code().unwrap_or(-1);
        let stderr = String::from_utf8_lossy(&out.stderr);
        // A wrong/stale cached node surfaces as command-not-found (127) or a
        // better-sqlite3 ABI mismatch — drop the cache so the next launch
        // re-probes instead of failing forever.
        if code == 127 || stderr.contains("NODE_MODULE_VERSION") {
            clear_node_cache();
        }
        return Err(format!("penguin CLI exit {}: {}", code, stderr.trim()));
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

// Reconciliation is intentionally fail-closed: a mismatch must be visible to
// the caller, but the structured report is still the useful result. Preserve
// stdout for that case instead of turning it into a generic Tauri error.
fn run_cli_report<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    args: &[String],
) -> Result<String, String> {
    let out = run_cli_capture(app, args)?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() || !stdout.trim().is_empty() {
        return Ok(stdout);
    }
    let code = out.status.code().unwrap_or(-1);
    let stderr = String::from_utf8_lossy(&out.stderr);
    if code == 127 || stderr.contains("NODE_MODULE_VERSION") {
        clear_node_cache();
    }
    Err(format!("penguin CLI exit {}: {}", code, stderr.trim()))
}

// Warm the knowledge CLI path off the UI thread at startup. The first query
// otherwise pays, on the Wiki-open critical path: login-shell node resolution
// (`zsh -ilc`, seconds on a heavy .zshrc), node cold-start, better-sqlite3
// native load, and paging in a large knowledge.db — which made first entry into
// the Wiki feel very slow. A cheap `status` call at launch pre-pays all of it
// (populating the resolve_node cache + OS file cache) so the first real query is
// warm. Best-effort: failures (no DB yet, etc.) are ignored.
pub(crate) fn prewarm<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    // No warm query worker while code knowledge is off.
    if !CODE_KNOWLEDGE_TOOLS_ENABLED {
        return;
    }
    std::thread::spawn(move || {
        let _ = crate::startup::task("prewarm", || {
            if !knowledge_db_path().map(|path| path.exists()).unwrap_or(false) {
                return if crate::app_paths::uses_owned_home() { Err("owned prewarm database is absent".into()) } else { Ok(()) };
            }
            let state = app.state::<QueryRuntimeState>();
            let mut guard = state.worker.lock().map_err(|_| "query runtime lock poisoned")?;
            if !guard.as_ref().is_some_and(|worker| !worker.is_dead()) {
                *guard = Some(ResidentQueryWorker::spawn(&app)?);
            }
            Ok(())
        });
    });
}

// Like run_cli but streams stderr: lines `PENGUIN_PROGRESS {json}` (emitted by
// the CLI under --progress-events) become `knowledge-index-progress` Tauri
// events so the Wiki can show a live bar; stdout is collected as the final
// report. Same event pattern as the package watcher (packages.rs).
fn run_cli_streaming<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    args: &[String],
) -> Result<String, String> {
    use std::io::{BufRead, BufReader, Read};
    use std::process::Stdio;
    use tauri::Emitter;

    let inv = resolve_invocation(app)?;
    let mut cmd = crate::app_paths::child_command(&inv.node)?;
    cmd.arg(&inv.cli);
    if let Some(wasm) = &inv.wasm_dir {
        cmd.env("PENGUIN_WASM_DIR", wasm);
    }
    let mut child = cmd
        .args(args)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("penguin CLI failed to launch: {e}"))?;

    let stderr = child.stderr.take();
    let app_evt = app.clone();
    let err_handle = std::thread::spawn(move || {
        let mut tail = String::new();
        if let Some(stderr) = stderr {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("PENGUIN_PROGRESS ") {
                    if let Ok(payload) = serde_json::from_str::<serde_json::Value>(rest) {
                        let _ = app_evt.emit("knowledge-index-progress", payload);
                    }
                } else {
                    tail.push_str(&line);
                    tail.push('\n');
                }
            }
        }
        tail
    });

    let mut stdout_buf = String::new();
    if let Some(mut stdout) = child.stdout.take() {
        let _ = stdout.read_to_string(&mut stdout_buf);
    }
    let status = child
        .wait()
        .map_err(|e| format!("penguin CLI wait failed: {e}"))?;
    let stderr_tail = err_handle.join().unwrap_or_default();
    if !status.success() {
        return Err(format!(
            "penguin CLI exit {}: {}",
            status.code().unwrap_or(-1),
            stderr_tail.trim()
        ));
    }
    Ok(stdout_buf)
}

// Generic query passthrough for the Wiki UI: e.g. args = ["search","gameurl"]
// or ["callers","GetLoginURL"]. Always JSON. Returns the CLI's raw JSON string
// (the webview parses it) so the UI shares the CLI/MCP query semantics exactly.
#[tauri::command]
pub(crate) async fn knowledge_query<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    args: Vec<String>,
) -> Result<String, String> {
    let request_id = args
        .iter()
        .find_map(|arg| arg.strip_prefix("--request-id=").map(ToOwned::to_owned));
    let mut full: Vec<String> = args
        .into_iter()
        .filter(|arg| !arg.starts_with("--request-id="))
        .collect();
    if !full.iter().any(|a| a == "--json") {
        full.push("--json".to_string());
    }
    cli_indexing_allowed(&full, CODE_KNOWLEDGE_TOOLS_ENABLED)?;
    // run_cli spawns a Node process and blocks until it exits. A *sync*
    // #[tauri::command] runs on the main thread, so that block froze the whole
    // webview for the query's duration (the "服务图 freezes the app" bug). Async
    // + spawn_blocking moves it to a worker thread; the UI stays responsive.
    tauri::async_runtime::spawn_blocking(move || {
        if full.first().map(String::as_str) == Some("search") && full.iter().any(|arg| arg == "--mode" || arg == "--compact") {
            let query = full.get(1).cloned().unwrap_or_default();
            let mode = full.windows(2).find(|pair| pair[0] == "--mode").map(|pair| pair[1].clone()).unwrap_or_else(|| "auto".to_string());
            let input = serde_json::json!({ "query": query, "mode": mode, "options": { "compact": true }, "page": { "limit": 50 } });
            return resident_query(&app, "knowledge.search", input, request_id.clone()).map(|result| result.to_string());
        }
        if full.first().map(String::as_str) == Some("get-hit") {
            let file_path = full.get(1).cloned().unwrap_or_default();
            let snapshot_id = full.windows(2).find(|pair| pair[0] == "--snapshot").map(|pair| pair[1].clone()).unwrap_or_default();
            let start_line = full.windows(2).find(|pair| pair[0] == "--line").and_then(|pair| pair[1].parse::<u64>().ok());
            let start_byte = full.windows(2).find(|pair| pair[0] == "--start-byte").and_then(|pair| pair[1].parse::<u64>().ok());
            let input = serde_json::json!({ "filePath": file_path, "snapshotId": snapshot_id, "startLine": start_line, "startByte": start_byte });
            return resident_query(&app, "knowledge.get_hit", input, request_id.clone()).map(|result| result.to_string());
        }
        resident_query(&app, "knowledge.cli", serde_json::json!({ "args": full }), request_id)
            .map(|result| result.to_string())
    })
        .await
        .map_err(|e| format!("knowledge query task failed: {e}"))?
}

/// Explicit one-shot diagnostic fallback. UI code never calls this command;
/// it exists for runtime debugging when the resident process is unhealthy.
#[tauri::command]
pub(crate) async fn knowledge_query_once<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    args: Vec<String>,
) -> Result<String, String> {
    let mut full: Vec<String> = args
        .into_iter()
        .filter(|arg| !arg.starts_with("--request-id="))
        .collect();
    if !full.iter().any(|arg| arg == "--json") {
        full.push("--json".to_string());
    }
    cli_indexing_allowed(&full, CODE_KNOWLEDGE_TOOLS_ENABLED)?;
    tauri::async_runtime::spawn_blocking(move || run_cli(&app, &full))
        .await
        .map_err(|error| format!("knowledge one-shot task failed: {error}"))?
}

/// Canonical capability/input bridge used by the modern Wiki client. Unlike
/// `knowledge_query`, this command never accepts CLI argv; the resident
/// protocol receives the capability id and typed JSON input directly.
#[tauri::command]
pub(crate) async fn knowledge_query_canonical<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    capability_id: String,
    input: serde_json::Value,
    request_id: Option<String>,
) -> Result<String, String> {
    if !matches!(
        capability_id.as_str(),
        "knowledge.search"
            | "knowledge.get_hit"
            | "knowledge.status_panel"
            | "knowledge.storage_report"
            | "knowledge.maintenance"
            | "knowledge.semantic_status"
            | "knowledge.semantic_control"
    ) {
        return Err("CANONICAL_CAPABILITY_NOT_ALLOWED".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || {
        resident_query(&app, &capability_id, input, request_id).map(|result| result.to_string())
    })
    .await
    .map_err(|error| format!("canonical knowledge query task failed: {error}"))?
}

// One-shot incremental index of a repo (headless), returns the JSON report.
#[tauri::command]
pub(crate) async fn knowledge_reindex<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: Option<String>,
) -> Result<String, String> {
    indexing_allowed(CODE_KNOWLEDGE_TOOLS_ENABLED)?;
    let mut args = vec!["index".to_string()];
    if let Some(p) = path {
        args.push(p);
    }
    args.push("--json".to_string());
    args.push("--progress-events".to_string());
    // Indexing can run for minutes — never on the main thread, or the whole UI
    // freezes for the entire index. Streams knowledge-index-progress events.
    let app_for_run = app.clone();
    let result =
        tauri::async_runtime::spawn_blocking(move || run_cli_streaming(&app_for_run, &args))
            .await
            .map_err(|e| format!("knowledge reindex task failed: {e}"))?;
    if result.is_ok() {
        use tauri::Emitter;
        let _ = app.emit(
            "knowledge-semantic-status-changed",
            serde_json::json!({ "reason": "INDEX_ENQUEUED" }),
        );
    }
    result
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct KnowledgeCorpusLaunch {
    pub status_path: String,
    pub control_path: String,
    pub pid: u32,
}

fn corpus_status_path(requested: Option<String>) -> Result<PathBuf, String> {
    if let Some(path) = requested {
        let candidate = PathBuf::from(path);
        return if candidate.is_absolute() {
            Ok(candidate)
        } else {
            std::env::current_dir()
                .map(|cwd| cwd.join(candidate))
                .map_err(|e| format!("cannot resolve corpus status path: {e}"))
        };
    }
    let home = crate::app_paths::home_dir().ok_or("home directory unavailable")?;
    let jobs = home.join(".penguin").join("jobs");
    std::fs::create_dir_all(&jobs)
        .map_err(|e| format!("cannot create corpus job directory: {e}"))?;
    let nonce = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_nanos())
        .unwrap_or(0);
    Ok(jobs.join(format!(
        "full-corpus-tauri-{}-{nonce}.json",
        std::process::id()
    )))
}

fn spawn_corpus_background<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    root_path: String,
    mode: String,
    status_path: PathBuf,
) -> Result<KnowledgeCorpusLaunch, String> {
    use tauri::Emitter;

    if !matches!(mode.as_str(), "index" | "rebuild" | "both") {
        return Err("corpus mode must be index, rebuild, or both".to_string());
    }
    if let Some(parent) = status_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("cannot create corpus status directory: {e}"))?;
    }
    let inv = resolve_invocation(app)?;
    let mut command = crate::app_paths::child_command(&inv.node)?;
    command
        .arg(&inv.cli)
        .args(["corpus", "run", &root_path, "--mode", &mode, "--status"])
        .arg(&status_path)
        .args(["--progress-events", "--json"])
        // The Tauri owner has already initiated this local job. The CLI still
        // guards direct pipes/automation; this explicit environment marker
        // only authorizes this app-owned background child.
        .env("PENGUIN_KNOWLEDGE_TRUSTED_BACKGROUND", "1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped());
    if let Some(wasm) = &inv.wasm_dir {
        command.env("PENGUIN_WASM_DIR", wasm);
    }
    let mut child = command
        .spawn()
        .map_err(|e| format!("corpus worker launch failed: {e}"))?;
    let pid = child.id();
    let stderr = child.stderr.take();
    let app_event = app.clone();
    let status_for_event = status_path.clone();
    std::thread::spawn(move || {
        let mut stderr_tail = String::new();
        if let Some(stderr) = stderr {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("PENGUIN_PROGRESS ") {
                    if let Ok(payload) = serde_json::from_str::<serde_json::Value>(rest) {
                        let _ = app_event.emit("knowledge-corpus-progress", payload);
                    }
                } else {
                    stderr_tail.push_str(&line);
                    stderr_tail.push('\n');
                    if stderr_tail.len() > 8_000 {
                        let keep_from = stderr_tail.len().saturating_sub(8_000);
                        stderr_tail = stderr_tail[keep_from..].to_string();
                    }
                }
            }
        }
        let exit = child.wait();
        let payload = serde_json::json!({
            "statusPath": status_for_event,
            "pid": pid,
            "exitCode": exit.as_ref().ok().and_then(std::process::ExitStatus::code),
            "ok": exit.as_ref().map(std::process::ExitStatus::success).unwrap_or(false),
            "stderr": stderr_tail.trim(),
        });
        let _ = app_event.emit("knowledge-corpus-status-changed", payload);
    });
    Ok(KnowledgeCorpusLaunch {
        status_path: status_path.display().to_string(),
        control_path: format!("{}.control.json", status_path.display()),
        pid,
    })
}

/// Start a cold full-corpus job and return immediately. The child owns the
/// indexer writer; its status/control sidecars remain usable after the UI is
/// closed or a new Penguin window/session is opened.
#[tauri::command]
pub(crate) async fn knowledge_corpus_start<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: Option<String>,
    mode: Option<String>,
    status_path: Option<String>,
) -> Result<KnowledgeCorpusLaunch, String> {
    indexing_allowed(CODE_KNOWLEDGE_TOOLS_ENABLED)?;
    let root_path = path.unwrap_or_else(|| {
        std::env::current_dir()
            .map(|cwd| cwd.display().to_string())
            .unwrap_or_default()
    });
    let mode = mode.unwrap_or_else(|| "both".to_string());
    let status_path = corpus_status_path(status_path)?;
    tauri::async_runtime::spawn_blocking(move || {
        spawn_corpus_background(&app, root_path, mode, status_path)
    })
    .await
    .map_err(|e| format!("corpus start task failed: {e}"))?
}

/// Read the durable status sidecar without opening the knowledge database.
#[tauri::command]
pub(crate) async fn knowledge_corpus_status(status_path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        std::fs::read_to_string(&status_path)
            .map_err(|e| format!("cannot read corpus status {}: {e}", status_path))
    })
    .await
    .map_err(|e| format!("corpus status task failed: {e}"))?
}

/// Keep pause/resume/cancel/retry on the canonical CLI control surface. This
/// command is short-lived and never opens the database or steals the writer.
#[tauri::command]
pub(crate) async fn knowledge_corpus_control<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    action: String,
    status_path: String,
) -> Result<String, String> {
    if !matches!(action.as_str(), "pause" | "resume" | "cancel" | "retry") {
        return Err("corpus action must be pause, resume, cancel, or retry".to_string());
    }
    // Resume and retry index again; pause and cancel only stop a job, so they stay allowed while code knowledge is off.
    if matches!(action.as_str(), "resume" | "retry") {
        indexing_allowed(CODE_KNOWLEDGE_TOOLS_ENABLED)?;
    }
    let args = vec![
        "corpus".to_string(),
        action,
        "--status".to_string(),
        status_path,
        "--json".to_string(),
    ];
    tauri::async_runtime::spawn_blocking(move || run_cli(&app, &args))
        .await
        .map_err(|e| format!("corpus control task failed: {e}"))?
}

/// Run the independent source-versus-persisted reconciliation through the
/// canonical CLI. Unlike a normal query, a failed reconciliation still returns
/// its JSON body so the UI can show the exact gaps and remediation.
#[tauri::command]
pub(crate) async fn knowledge_corpus_reconcile<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    path: Option<String>,
    strict: Option<bool>,
) -> Result<String, String> {
    let root_path = path.unwrap_or_else(|| {
        std::env::current_dir()
            .map(|cwd| cwd.display().to_string())
            .unwrap_or_default()
    });
    let mut args = vec![
        "corpus".to_string(),
        "reconcile".to_string(),
        root_path,
        "--json".to_string(),
    ];
    if strict.unwrap_or(false) {
        args.push("--strict".to_string());
    }
    tauri::async_runtime::spawn_blocking(move || run_cli_report(&app, &args))
        .await
        .map_err(|e| format!("corpus reconcile task failed: {e}"))?
}

#[derive(Serialize)]
pub(crate) struct KnowledgeDbStatus {
    db_path: String,
    exists: bool,
    repos: i64,
    symbols: i64,
    notes: i64,
}

// Cheap status pill: a direct rusqlite read (no Node spawn) so the UI can show
// "initialized?" + counts. The COUNTs still touch a large table (~0.3s on a big
// DB), so run off the main thread — a sync command would freeze the UI on every
// Wiki mount.
#[tauri::command]
pub(crate) async fn knowledge_db_status() -> KnowledgeDbStatus {
    tauri::async_runtime::spawn_blocking(db_status_blocking)
        .await
        .unwrap_or(KnowledgeDbStatus {
            db_path: String::new(),
            exists: false,
            repos: 0,
            symbols: 0,
            notes: 0,
        })
}

fn db_status_blocking() -> KnowledgeDbStatus {
    let path = knowledge_db_path();
    let db_path = path
        .as_ref()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_default();
    let exists = path.as_ref().map(|p| p.exists()).unwrap_or(false);
    if !exists {
        return KnowledgeDbStatus {
            db_path,
            exists: false,
            repos: 0,
            symbols: 0,
            notes: 0,
        };
    }
    let count = |conn: &rusqlite::Connection, sql: &str| -> i64 {
        conn.query_row(sql, [], |r| r.get(0)).unwrap_or(0)
    };
    match rusqlite::Connection::open(path.expect("path checked above")) {
        Ok(c) => KnowledgeDbStatus {
            db_path,
            exists: true,
            repos: count(&c, "SELECT COUNT(*) FROM repos"),
            symbols: count(&c, "SELECT COUNT(*) FROM nodes WHERE node_type='symbol'"),
            notes: count(&c, "SELECT COUNT(*) FROM nodes WHERE node_type='note'"),
        },
        Err(_) => KnowledgeDbStatus {
            db_path,
            exists: true,
            repos: 0,
            symbols: 0,
            notes: 0,
        },
    }
}

// --- Live auto-index watcher (Wiki's "自动同步" toggle) ---------------------
// `startWatcher()` (packages/knowledge-indexer) has always been fully built
// and tested but never actually launched anywhere — this is that missing
// wire-up. One `penguin watch <path> --progress-events` child process per
// repo, spawned on toggle-on, kept in this registry, and stopped on
// toggle-off or app exit. Killed via SIGTERM (graceful — lets the CLI's watch
// verb close its DB cleanly) rather than a hard kill, wherever possible.
#[derive(Clone, Debug, Deserialize, Serialize)]
struct WatchLease {
    #[serde(default)]
    lease_token: Option<String>,
    repo_id: String,
    root_path: PathBuf,
    child_pid: u32,
    owner_pid: u32,
    #[serde(default)]
    child_identity: Option<WatchIdentity>,
    #[serde(default)]
    owner_identity: Option<WatchIdentity>,
}

#[derive(Clone)]
struct WatchReservation { path: PathBuf, token: Option<String> }
impl AsRef<Path> for WatchReservation { fn as_ref(&self) -> &Path { &self.path } }
impl std::ops::Deref for WatchReservation { type Target = Path; fn deref(&self) -> &Path { &self.path } }

#[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
fn with_owned_watch_guard<T>(path: &Path, operation: impl FnOnce(&crate::app_paths::owned_io::OwnedHomeIo, &str) -> Result<T, String>) -> Result<T, String> {
    let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
    let relative = io.relative(path)?;
    let guard = format!(".penguin/watch-lease-guards/{:016x}.lock", stable_watch_hash(&path.to_string_lossy()));
    io.with_exclusive_lock(&guard, |_| operation(&io, &relative))
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
struct WatchIdentity { pid: u32, uid: u32, start_seconds: u64, start_micros: u64, executable: String, device: u64, inode: u64 }

#[cfg(target_os = "macos")]
fn watch_identity(pid: u32) -> Option<WatchIdentity> {
    use std::os::unix::fs::MetadataExt;
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as i32;
    if pid == 0 || unsafe { libc::proc_pidinfo(pid as i32, libc::PROC_PIDTBSDINFO, 0, (&mut info as *mut libc::proc_bsdinfo).cast(), size) } != size || info.pbi_pid != pid || info.pbi_uid != unsafe { libc::geteuid() } { return None; }
    let mut executable = vec![0u8; libc::PROC_PIDPATHINFO_MAXSIZE as usize];
    let length = unsafe { libc::proc_pidpath(pid as i32, executable.as_mut_ptr().cast(), executable.len() as u32) };
    if length <= 0 { return None; }
    let path = std::ffi::CStr::from_bytes_until_nul(&executable).ok()?.to_str().ok()?.to_string();
    let metadata = std::fs::metadata(&path).ok()?;
    Some(WatchIdentity { pid, uid: info.pbi_uid, start_seconds: info.pbi_start_tvsec, start_micros: info.pbi_start_tvusec, executable: path, device: metadata.dev(), inode: metadata.ino() })
}
#[cfg(not(target_os = "macos"))]
fn watch_identity(_pid: u32) -> Option<WatchIdentity> { None }

fn canonical_watch_root(root_path: &Path) -> Result<PathBuf, String> {
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() {
        crate::app_paths::owned_io::OwnedHomeIo::from_environment()?.check_repository(root_path)?;
        return Ok(root_path.to_path_buf());
    }
    std::fs::canonicalize(root_path).map_err(|e| {
        format!(
            "cannot canonicalize watcher root {}: {e}",
            root_path.display()
        )
    })
}

fn stable_watch_hash(value: &str) -> u64 {
    let mut hash = 0xcbf29ce484222325_u64;
    for byte in value.as_bytes() {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn watch_lease_dir() -> Result<PathBuf, String> {
    crate::app_paths::home_dir()
        .map(|home| home.join(".penguin").join("watch-locks"))
        .ok_or_else(|| "home directory unavailable for watcher lease".to_string())
}

fn watch_lease_path(lease_dir: &Path, root_path: &Path) -> Result<PathBuf, String> {
    crate::app_paths::create_directory(lease_dir)?;
    let canonical = canonical_watch_root(root_path)?;
    let key = stable_watch_hash(&canonical.to_string_lossy());
    Ok(lease_dir.join(format!("{key:016x}.json")))
}

fn process_is_alive(pid: u32) -> bool {
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() {
        if pid == 0 || pid > i32::MAX as u32 { return false; }
        return unsafe { libc::kill(pid as i32, 0) } == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM);
    }
    pid > 0
        && Command::new("kill")
            .args(["-0", &pid.to_string()])
            .output()
            .map(|output| output.status.success())
            .unwrap_or(false)
}

fn lease_is_live(lease: &WatchLease) -> bool {
    if crate::app_paths::uses_owned_home() {
        let identity = if lease.child_pid > 0 { &lease.child_identity } else { &lease.owner_identity };
        if let Some(identity) = identity { return watch_identity(identity.pid).as_ref() == Some(identity); }
        // Unknown old records are conservative for dedupe and never signalable.
        return process_is_alive(if lease.child_pid > 0 { lease.child_pid } else { lease.owner_pid });
    }
    if lease.child_pid > 0 {
        process_is_alive(lease.child_pid)
    } else {
        process_is_alive(lease.owner_pid)
    }
}

// Does a live lease spare its orphaned watcher at app start? On: yes, the new app counts it as running. Off: only while
// the app that started it still runs, so one a crashed app left behind is stopped like an unleased one.
fn lease_keeps_orphan(lease: &WatchLease, enabled: bool) -> bool {
    lease_is_live(lease) && (enabled || process_is_alive(lease.owner_pid))
}

fn read_watch_lease(path: &Path) -> Option<WatchLease> {
    serde_json::from_str(&crate::app_paths::read_text(path).ok()??).ok()
}

fn write_watch_lease(reservation: &WatchReservation, lease: &WatchLease) -> Result<(), String> {
    use std::io::Write;
    let path = &reservation.path;
    let body =
        serde_json::to_vec(lease).map_err(|e| format!("cannot encode watcher lease: {e}"))?;
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() {
        return with_owned_watch_guard(path, |io, relative| {
            let expected = reservation.token.as_ref().ok_or("owned lease reservation has no token")?;
            let current: WatchLease = serde_json::from_str(&io.read_text(relative)?.ok_or("owned lease reservation disappeared")?).map_err(|e| e.to_string())?;
            if current.lease_token.as_ref() != Some(expected) || lease.lease_token.as_ref() != Some(expected) { return Err("owned lease reservation was superseded".into()); }
            io.atomic_write(relative, &body)
        });
    }
    let temp = path.with_extension(format!("{}.tmp", std::process::id()));
    let result = (|| {
        let mut file = std::fs::File::create(&temp)
            .map_err(|e| format!("cannot create watcher lease update: {e}"))?;
        file.write_all(&body)
            .and_then(|_| file.sync_all())
            .map_err(|e| format!("cannot write watcher lease update: {e}"))?;
        std::fs::rename(&temp, path).map_err(|e| format!("cannot publish watcher lease: {e}"))
    })();
    if result.is_err() {
        let _ = std::fs::remove_file(temp);
    }
    result
}

fn try_acquire_watch_lease(
    lease_dir: &Path,
    repo_id: &str,
    root_path: &Path,
    owner_pid: u32,
) -> Result<WatchReservation, String> {
    use std::io::Write;

    let canonical = canonical_watch_root(root_path)?;
    let path = watch_lease_path(lease_dir, &canonical)?;
    let lease = WatchLease {
        lease_token: crate::app_paths::uses_owned_home().then(|| uuid::Uuid::new_v4().to_string()),
        repo_id: repo_id.to_string(),
        root_path: canonical,
        child_pid: 0,
        owner_pid,
        child_identity: None,
        owner_identity: watch_identity(owner_pid),
    };
    let body =
        serde_json::to_vec(&lease).map_err(|e| format!("cannot encode watcher lease: {e}"))?;

    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() {
        return with_owned_watch_guard(&path, |io, relative| {
            if !io.create_new(relative, &body)? {
                let existing: WatchLease = serde_json::from_str(&io.read_text(relative)?.ok_or("owned lease disappeared")?).map_err(|e| e.to_string())?;
                if lease_is_live(&existing) { return Err(format!("watcher already running for {}", root_path.display())); }
                #[cfg(test)]
                owned_child_tests::lease_stale_barrier();
                io.remove_file(relative)?;
                if !io.create_new(relative, &body)? { return Err("owned lease was concurrently acquired".into()); }
            }
            Ok(WatchReservation { path: path.clone(), token: lease.lease_token.clone() })
        });
    }
    for _ in 0..2 {
        match std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&path)
        {
            Ok(mut file) => {
                if let Err(e) = file.write_all(&body).and_then(|_| file.sync_all()) {
                    let _ = std::fs::remove_file(&path);
                    return Err(format!("cannot write watcher lease: {e}"));
                }
                return Ok(WatchReservation { path, token: None });
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                if read_watch_lease(&path).as_ref().is_some_and(lease_is_live) {
                    return Err(format!(
                        "watcher already running for {}",
                        root_path.display()
                    ));
                }
                std::fs::remove_file(&path)
                    .map_err(|remove| format!("cannot replace stale watcher lease: {remove}"))?;
            }
            Err(e) => return Err(format!("cannot acquire watcher lease: {e}")),
        }
    }
    Err(format!(
        "could not acquire watcher lease for {}",
        root_path.display()
    ))
}

fn remove_matching_watch_lease(path: &WatchReservation, child_pid: u32) {
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() { let _ = remove_owned_watch_lease(path, Some(child_pid)); return; }
    if read_watch_lease(path).is_some_and(|lease| lease.child_pid == child_pid) {
        let _ = remove_watch_lease(path);
    }
}

#[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
fn remove_owned_watch_lease(reservation: &WatchReservation, child_pid: Option<u32>) -> Result<(), String> {
    with_owned_watch_guard(&reservation.path, |io, relative| {
        let expected = reservation.token.as_ref().ok_or("owned lease release has no token")?;
        let Some(body) = io.read_text(relative)? else { return Ok(()); };
        let current: WatchLease = serde_json::from_str(&body).map_err(|e| e.to_string())?;
        if current.lease_token.as_ref() == Some(expected) && child_pid.is_none_or(|pid| current.child_pid == pid) { io.remove_file(relative)?; }
        Ok(())
    })
}

fn remove_watch_lease(path: &WatchReservation) -> Result<(), String> {
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() { return remove_owned_watch_lease(path, None); }
    std::fs::remove_file(path).map_err(|e| e.to_string())
}

fn live_watch_lease_for_repo(repo_id: &str) -> Option<(PathBuf, WatchLease)> {
    let dir = watch_lease_dir().ok()?;
    #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
    if crate::app_paths::uses_owned_home() {
        let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment().ok()?;
        for relative in io.files(".penguin/watch-locks").ok()? {
            let path = io.path(&relative).ok()?;
            let lease: WatchLease = serde_json::from_str(&io.read_text(&relative).ok()??).ok()?;
            if lease_is_live(&lease) && lease.repo_id == repo_id { return Some((path, lease)); }
        }
        return None;
    }
    for entry in std::fs::read_dir(dir).ok()?.flatten() {
        let path = entry.path();
        let Some(lease) = read_watch_lease(&path) else {
            continue;
        };
        if !lease_is_live(&lease) {
            let _ = std::fs::remove_file(path);
            continue;
        }
        if lease.repo_id == repo_id {
            return Some((path, lease));
        }
    }
    None
}

fn parse_watch_command(command: &str) -> Option<PathBuf> {
    let marker = " watch ";
    let index = command.find(marker)?;
    let executable = &command[..index];
    if !executable.contains("knowledge-cli") && !executable.contains("/penguin") {
        return None;
    }
    let args = &command[index + marker.len()..];
    let root = args.strip_suffix(" --progress-events")?.trim();
    (!root.is_empty()).then(|| PathBuf::from(root))
}

// One-time migration for old app versions that had no lease. Only exact,
// orphaned `knowledge-cli ... watch <root> --progress-events` processes are
// touched; watchers still owned by a live parent are never killed here.
// While code knowledge is off, a leased one whose app died goes too.
pub(crate) fn cleanup_legacy_orphan_watchers() {
    // This user-global migration belongs to explicit product startup. A
    // direct fixture call must return before resolving home/lease paths or
    // spawning process tools, even when its owned root is missing or invalid.
    if crate::app_paths::uses_owned_home() {
        return;
    }
    let leased_pids: std::collections::HashSet<u32> = watch_lease_dir()
        .ok()
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| read_watch_lease(&entry.path()))
        .filter(|lease| lease_keeps_orphan(lease, CODE_KNOWLEDGE_TOOLS_ENABLED))
        .map(|lease| lease.child_pid)
        .filter(|pid| *pid > 0)
        .collect();
    let Ok(output) = Command::new("ps")
        .args(["-axo", "pid=,ppid=,command="])
        .output()
    else {
        return;
    };
    let body = String::from_utf8_lossy(&output.stdout);
    for line in body.lines() {
        let mut parts = line.split_whitespace();
        let (Some(pid), Some(ppid)) = (parts.next(), parts.next()) else {
            continue;
        };
        let command = parts.collect::<Vec<_>>().join(" ");
        let (Ok(pid), Ok(ppid)) = (pid.parse::<u32>(), ppid.parse::<u32>()) else {
            continue;
        };
        if ppid == 1 && !leased_pids.contains(&pid) && parse_watch_command(&command).is_some() {
            let _ = Command::new("kill")
                .args(["-TERM", &pid.to_string()])
                .status();
        }
    }
}

struct WatchChild {
    child: std::process::Child,
    reader: Option<std::thread::JoinHandle<()>>,
    lease_path: WatchReservation,
}

pub struct WatchRegistry {
    children: std::sync::Mutex<HashMap<String, WatchChild>>,
}

impl Default for WatchRegistry {
    fn default() -> Self {
        Self {
            children: std::sync::Mutex::new(HashMap::new()),
        }
    }
}

impl Drop for WatchRegistry {
    fn drop(&mut self) { self.stop_all(); }
}

impl WatchRegistry {
    fn is_running(&self, repo_id: &str) -> bool {
        let mut guard = self.children.lock().unwrap();
        let Some(entry) = guard.get_mut(repo_id) else {
            return live_watch_lease_for_repo(repo_id).is_some();
        };
        match entry.child.try_wait() {
            Ok(None) => true,
            _ => {
                if let Some(entry) = guard.remove(repo_id) {
                    remove_matching_watch_lease(&entry.lease_path, entry.child.id());
                    if let Some(reader) = entry.reader { let _ = reader.join(); }
                }
                false
            }
        }
    }

    fn insert(&self, repo_id: String, child: std::process::Child, lease_path: WatchReservation, reader: Option<std::thread::JoinHandle<()>>) {
        let previous = self.children.lock().unwrap()
            .insert(repo_id, WatchChild { child, lease_path, reader });
        if let Some(previous) = previous {
            let pid = previous.child.id();
            terminate_gracefully(previous.child);
            if let Some(reader) = previous.reader { let _ = reader.join(); }
            remove_matching_watch_lease(&previous.lease_path, pid);
        }
    }

    fn stop(&self, repo_id: &str) {
        let entry = self.children.lock().unwrap().remove(repo_id);
        if let Some(entry) = entry {
            let pid = entry.child.id();
            terminate_gracefully(entry.child);
            if let Some(reader) = entry.reader { let _ = reader.join(); }
            remove_matching_watch_lease(&entry.lease_path, pid);
        } else if let Some((path, lease)) = live_watch_lease_for_repo(repo_id) {
            // Persisted PID-only records never authorize an owned signal.
            // Only the registry's retained Child can authorize owned cleanup.
            if crate::app_paths::uses_owned_home() { return; }
            if lease.child_pid > 0 { terminate_pid_gracefully(lease.child_pid); }
            let _ = std::fs::remove_file(path);
        }
    }

    // App-exit cleanup — an orphaned watcher would otherwise keep running
    // (and keep writing to the DB) after the app that started it is gone.
    pub(crate) fn stop_all(&self) {
        let children: Vec<_> = self
            .children
            .lock()
            .unwrap()
            .drain()
            .map(|(_, entry)| entry)
            .collect();
        for entry in children {
            let pid = entry.child.id();
            terminate_gracefully(entry.child);
            if let Some(reader) = entry.reader { let _ = reader.join(); }
            remove_matching_watch_lease(&entry.lease_path, pid);
        }
    }
}

// SIGTERM first (the watch verb's own handler closes chokidar + the DB
// cleanly), falling back to SIGKILL only if it doesn't exit promptly — a
// stuck child must not block app shutdown indefinitely.
fn terminate_gracefully(mut child: std::process::Child) {
    if matches!(child.try_wait(), Ok(Some(_))) { return; }
    #[cfg(unix)]
    unsafe { libc::kill(child.id() as i32, libc::SIGTERM); }
    #[cfg(not(unix))]
    { let _ = Command::new("kill").args(["-TERM", &child.id().to_string()]).output(); }
    for _ in 0..40 {
        if let Ok(Some(_)) = child.try_wait() {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = child.kill();
    let _ = child.wait();
}

fn terminate_pid_gracefully(pid: u32) {
    let pid_text = pid.to_string();
    let _ = Command::new("kill").args(["-TERM", &pid_text]).status();
    for _ in 0..40 {
        if !process_is_alive(pid) {
            return;
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let _ = Command::new("kill").args(["-KILL", &pid_text]).status();
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct WatchStatus {
    repo_id: String,
    watching: bool,
}

#[tauri::command]
pub(crate) fn knowledge_watch_status(
    registry: tauri::State<'_, WatchRegistry>,
    repo_ids: Vec<String>,
) -> Vec<WatchStatus> {
    repo_ids
        .into_iter()
        .map(|id| {
            let watching = registry.is_running(&id);
            WatchStatus {
                repo_id: id,
                watching,
            }
        })
        .collect()
}

// Which repos the user chose to watch, persisted so an app restart brings
// the watchers back without re-toggling — before this, every launch silently
// started with live indexing OFF for every repo, which is the freshness gap
// agents feel the most. repoId → rootPath.
fn watch_autostart_path() -> Result<PathBuf, String> {
    crate::app_paths::home_dir()
        .map(|home| home.join(".penguin").join("watch-autostart.json"))
        .ok_or_else(|| "home directory unavailable for watch autostart".to_string())
}

fn read_watch_autostart() -> HashMap<String, String> {
    let Ok(path) = watch_autostart_path() else {
        return HashMap::new();
    };
    crate::app_paths::read_text(&path)
        .ok().flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

// Serialises the read-modify-write. The bulk "watch all repos" button fires
// one toggle per repo in parallel; unguarded, each would read the same old
// map and the last write would drop every sibling's entry.
static WATCH_AUTOSTART_LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());

fn persist_watch_autostart(repo_id: &str, root_path: Option<&str>) -> Result<(), String> {
    let path = watch_autostart_path()?;
    let _guard = WATCH_AUTOSTART_LOCK.lock().map_err(|_| "watch autostart lock poisoned")?;
    let mut entries = read_watch_autostart_checked()?;
    match root_path {
        Some(root) => { canonical_watch_root(Path::new(root))?; entries.insert(repo_id.to_string(), root.to_string()); }
        None => { entries.remove(repo_id); }
    }
    if let Some(parent) = path.parent() { crate::app_paths::create_directory(parent)?; }
    let serialized = serde_json::to_string_pretty(&entries).map_err(|e| e.to_string())?;
    write_atomic(&path, &serialized)
}

fn read_watch_autostart_checked() -> Result<HashMap<String, String>, String> {
    if crate::app_paths::uses_owned_home() {
        let path = watch_autostart_path()?;
        return match crate::app_paths::read_text(&path)? { Some(raw) => serde_json::from_str(&raw).map_err(|e| format!("invalid owned autostart: {e}")), None => Ok(HashMap::new()) };
    }
    Ok(read_watch_autostart())
}

// App-startup restore for the persisted watch set. Off the main thread; each
// spawn is idempotent (lease + is_running dedupe), a repo whose checkout
// moved or vanished is skipped and dropped from the persisted set.
pub(crate) fn restore_watch_autostart<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    // While code knowledge is off no watcher comes back; the persisted set is kept for when it is on again.
    if !CODE_KNOWLEDGE_TOOLS_ENABLED {
        return;
    }
    std::thread::spawn(move || {
        let _ = crate::startup::task("restore_watch_autostart", || {
            let registry = app.state::<WatchRegistry>();
            restore_watch_entries(&registry, |repo_id, root_path| start_watch_child(&app, &registry, repo_id, root_path))?;
            Ok(())
        });
    });
}

fn restore_watch_entries(registry: &WatchRegistry, mut start: impl FnMut(String, String) -> Result<bool, String>) -> Result<(), String> {
            for (repo_id, root_path) in read_watch_autostart_checked()? {
                // Validate the allowlist before the missing-root branch; an
                // outside path is an error, never silently read or persisted.
                #[cfg(all(unix, any(feature = "owned-fixture-db", test)))]
                if crate::app_paths::uses_owned_home() {
                    let io = crate::app_paths::owned_io::OwnedHomeIo::from_environment()?;
                    if !io.repository_roots()?.contains(&PathBuf::from(&root_path)) { return Err("autostart root outside owned allowlist".into()); }
                    let relative = io.relative(Path::new(&root_path))?;
                    if !io.directory_exists(&relative)? { persist_watch_autostart(&repo_id, None)?; continue; }
                    io.validate_tree(&relative)?;
                }
                if !Path::new(&root_path).is_dir() { persist_watch_autostart(&repo_id, None)?; continue; }
                if !registry.is_running(&repo_id) { start(repo_id, root_path)?; }
            }
    Ok(())
}

#[tauri::command]
pub(crate) fn knowledge_watch_toggle<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    registry: tauri::State<'_, WatchRegistry>,
    repo_id: String,
    root_path: String,
    enable: bool,
) -> Result<bool, String> {
    if !enable {
        registry.stop(&repo_id);
        persist_watch_autostart(&repo_id, None)?;
        return Ok(false);
    }
    // Turning a watcher off (above) stays allowed while code knowledge is off; turning one on does not.
    indexing_allowed(CODE_KNOWLEDGE_TOOLS_ENABLED)?;
    persist_watch_autostart(&repo_id, Some(&root_path))?;
    if registry.is_running(&repo_id) {
        return Ok(true);
    }
    start_watch_child(&app, &registry, repo_id, root_path)
}

fn start_watch_child<R: tauri::Runtime>(
    app: &tauri::AppHandle<R>,
    registry: &WatchRegistry,
    repo_id: String,
    root_path: String,
) -> Result<bool, String> {
    use tauri::Emitter;
    let emit = app.clone();
    let event_repo = repo_id.clone();
    start_watch_invocation(resolve_invocation(app), registry, repo_id, root_path, move |payload| {
        let _ = emit.emit("knowledge-watch-event", serde_json::json!({ "repoId": event_repo, "payload": payload }));
    })
}

fn start_watch_invocation(
    invocation: Result<CliInvocation, String>, registry: &WatchRegistry,
    repo_id: String, root_path: String,
    emit: impl Fn(serde_json::Value) + Send + 'static,
) -> Result<bool, String> {
    use std::io::{BufRead, BufReader};
    use std::process::Stdio;

    let canonical_root = canonical_watch_root(Path::new(&root_path))?;
    let lease_dir = watch_lease_dir()?;
    let lease_path = match try_acquire_watch_lease(
        &lease_dir,
        &repo_id,
        Path::new(&root_path),
        std::process::id(),
    ) {
        Ok(path) => path,
        Err(message) if message.starts_with("watcher already running") => return Ok(true),
        Err(message) => return Err(message),
    };

    let inv = match invocation {
        Ok(inv) => inv,
        Err(error) => {
            let _ = remove_watch_lease(&lease_path);
            return Err(error);
        }
    };
    let mut cmd = match crate::app_paths::child_command(&inv.node) {
        Ok(command) => command,
        Err(error) => {
            let _ = remove_watch_lease(&lease_path);
            return Err(error);
        }
    };
    cmd.arg(&inv.cli)
        .arg("watch")
        .arg(&root_path)
        .arg("--progress-events");
    if let Some(wasm) = &inv.wasm_dir {
        cmd.env("PENGUIN_WASM_DIR", wasm);
    }
    let mut child = match cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(child) => child,
        Err(error) => {
            let _ = remove_watch_lease(&lease_path);
            return Err(format!("penguin watch failed to launch: {error}"));
        }
    };
    let child_pid = child.id();
    let lease = WatchLease {
        lease_token: lease_path.token.clone(),
        repo_id: repo_id.clone(),
        root_path: canonical_root,
        child_pid,
        owner_pid: std::process::id(),
        child_identity: watch_identity(child_pid),
        owner_identity: watch_identity(std::process::id()),
    };
    if let Err(error) = write_watch_lease(&lease_path, &lease) {
        terminate_gracefully(child);
        let _ = remove_watch_lease(&lease_path);
        return Err(error);
    }

    // This thread lives for the child's whole lifetime (until stopped), not
    // just one call — same PENGUIN_PROGRESS-line convention as
    // run_cli_streaming, forwarded as a distinct event name since these are
    // recurring per-file-change runs, not one index's progress.
    let (ready_tx, ready_rx) = mpsc::channel();
    let reader = if let Some(stderr) = child.stderr.take() {
        let repo_id_evt = repo_id.clone();
        let lease_path_evt = lease_path.clone();
        Some(std::thread::spawn(move || {
            for line in BufReader::new(stderr).lines().map_while(Result::ok) {
                if let Some(rest) = line.strip_prefix("PENGUIN_PROGRESS ") {
                    if let Ok(payload) = serde_json::from_str::<serde_json::Value>(rest) {
                        if payload.get("phase").and_then(|v| v.as_str()) == Some("watch-started") { let _ = ready_tx.send(()); }
                        emit(payload);
                    }
                } else {
                    // A real crash/error the child prints to stderr (anything
                    // that isn't a PENGUIN_PROGRESS line) used to be silently
                    // dropped here — surface it so a dying watcher is
                    // diagnosable from the app's own log instead of invisible.
                    eprintln!("penguin watch ({repo_id_evt}) stderr: {line}");
                }
            }
            remove_matching_watch_lease(&lease_path_evt, child_pid);
        }))
    } else { None };
    if crate::app_paths::uses_owned_home() && ready_rx.recv_timeout(Duration::from_secs(8)).is_err() {
        terminate_gracefully(child); if let Some(reader) = reader { let _ = reader.join(); } let _ = remove_watch_lease(&lease_path); return Err("owned watcher did not announce actual readiness".into());
    }
    registry.insert(repo_id, child, lease_path, reader);
    Ok(true)
}
