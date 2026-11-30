//! The bridge transport: `~/.penguin/bridge.sock` (0600), the peer must be
//! this user (peer credentials), and the first line must carry this launch's
//! 32-byte token from `~/.penguin/bridge.token` (0600). NDJSON both ways:
//!
//! -> {"t":"hello","token":"<hex>","client":"claude-code 1.0","features":["status"],"session":"<uuid>"}
//!    (`session`: the MCP process's own id; a stream is read and closed only by the session that opened it)
//! <- {"t":"hello_ok","protocol":1,"app":"<version>"}
//! -> {"t":"call","id":"1","tool":"x","args":{},"reason":"why"}
//! <- {"t":"status","id":"1","waiting":"owner"|null}   (only with the "status" feature: the call waits for / got
//!                                                      the owner's confirmation; zero or more before the result)
//! <- {"t":"result","id":"1","ok":true,"data":...,"meta":{...}} | {"t":"result","id":"1","ok":false,"error":{...}}
//! -> {"t":"cancel","id":"1"}            (the call ends with CANCELLED)
//! -> {"t":"read","id":"2","cursor":"s-..","from":0,"max":100}
//! -> {"t":"close_stream","id":"3","cursor":"s-.."}
//! -> {"t":"echo","id":"4","data":...}    (latency probe; no tool, no audit)
//! -> {"t":"manifest","id":"5"}            (the tools this app serves)
//!
//! A hello may carry `"run":"<id>"` (penguin-mcp started for an Agent 任务 run, PENGUIN_AGENT_RUN_ID): that
//! connection may call only `agent_tasks::readonly::READ_ONLY_TOOLS` (anything else: AGENT_READ_ONLY), its audit
//! rows name the run, and what each call returned (cut, more pages, cache, error) is noted for the run's report.
use std::collections::HashMap;
use std::io::Write;
use std::os::unix::fs::{FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{mpsc, Semaphore};

use super::BridgeError;

pub(crate) const PROTOCOL: u64 = 1;
pub(crate) const MAX_LINE: usize = 1024 * 1024;
pub(crate) const MAX_RESPONSE: usize = 8 * 1024 * 1024;
const MAX_CONNECTIONS: usize = 32;
const MAX_INFLIGHT: usize = 16;
const HELLO_TIMEOUT: Duration = Duration::from_secs(5);

pub(crate) struct Bound {
    listener: UnixListener,
    token: Arc<String>,
    pub socket: PathBuf,
}

struct Status {
    listening: bool,
    socket: Option<String>,
    error: Option<String>,
}

fn status_slot() -> &'static Mutex<Status> {
    static SLOT: std::sync::OnceLock<Mutex<Status>> = std::sync::OnceLock::new();
    SLOT.get_or_init(|| Mutex::new(Status { listening: false, socket: None, error: None }))
}

pub(crate) fn status() -> (bool, Option<String>, Option<String>) {
    let s = status_slot().lock().unwrap_or_else(|e| e.into_inner());
    (s.listening, s.socket.clone(), s.error.clone())
}

pub(crate) fn penguin_dir() -> Option<PathBuf> {
    crate::app_paths::home_dir().map(|home| home.join(".penguin"))
}

/// Starts the server for this launch (product paths).
pub(crate) fn start() {
    let Some(dir) = penguin_dir() else {
        status_slot().lock().unwrap_or_else(|e| e.into_inner()).error = Some("no home directory".into());
        return;
    };
    tauri::async_runtime::spawn(async move {
        let result = bind(&dir.join("bridge.sock"), &dir.join("bridge.token"));
        {
            let mut s = status_slot().lock().unwrap_or_else(|e| e.into_inner());
            match &result {
                Ok(bound) => {
                    s.listening = true;
                    s.socket = Some(bound.socket.display().to_string());
                }
                Err(error) => {
                    eprintln!("ai bridge: not listening: {error}");
                    s.error = Some(error.clone());
                }
            }
        }
        if let Ok(bound) = result {
            run(bound, current_uid()).await;
        }
    });
}

pub(crate) fn current_uid() -> u32 {
    // SAFETY: geteuid has no preconditions and cannot fail.
    unsafe { libc::geteuid() }
}

fn random_token() -> Result<String, String> {
    let mut bytes = [0u8; 32];
    std::fs::File::open("/dev/urandom")
        .and_then(|mut f| std::io::Read::read_exact(&mut f, &mut bytes))
        .map_err(|e| format!("no randomness for the bridge token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The directory must be ours and not writable by others (no one may swap the socket).
fn check_dir(dir: &Path) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| format!("cannot create {}: {e}", dir.display()))?;
    let meta = std::fs::metadata(dir).map_err(|e| e.to_string())?;
    if meta.uid() != current_uid() {
        return Err(format!("{} belongs to another user", dir.display()));
    }
    if meta.mode() & 0o022 != 0 {
        return Err(format!("{} is writable by other users", dir.display()));
    }
    Ok(())
}

pub(crate) fn bind(socket: &Path, token_path: &Path) -> Result<Bound, String> {
    let dir = socket.parent().ok_or("socket path has no directory")?;
    check_dir(dir)?;
    match std::fs::symlink_metadata(socket) {
        Ok(meta) if meta.file_type().is_socket() => {
            if std::os::unix::net::UnixStream::connect(socket).is_ok() {
                return Err("another Penguin is already serving the AI bridge".into());
            }
            std::fs::remove_file(socket).map_err(|e| format!("cannot remove the stale socket: {e}"))?;
        }
        Ok(_) => return Err(format!("{} exists and is not a socket; not touching it", socket.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(e.to_string()),
    }
    let listener = UnixListener::bind(socket).map_err(|e| format!("cannot listen on {}: {e}", socket.display()))?;
    std::fs::set_permissions(socket, std::fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    let token = random_token()?;
    let tmp = token_path.with_extension(format!("tmp-{}", std::process::id()));
    let _ = std::fs::remove_file(&tmp);
    {
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(&tmp)
            .map_err(|e| format!("cannot write the bridge token: {e}"))?;
        file.write_all(token.as_bytes()).map_err(|e| e.to_string())?;
        file.sync_all().map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, token_path).map_err(|e| format!("cannot write the bridge token: {e}"))?;
    Ok(Bound { listener, token: Arc::new(token), socket: socket.to_path_buf() })
}

fn same_token(given: &str, expected: &str) -> bool {
    let (a, b) = (given.as_bytes(), expected.as_bytes());
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

pub(crate) async fn run(bound: Bound, expected_uid: u32) {
    let permits = Arc::new(Semaphore::new(MAX_CONNECTIONS));
    loop {
        let Ok((stream, _)) = bound.listener.accept().await else {
            tokio::time::sleep(Duration::from_millis(50)).await;
            continue;
        };
        let token = Arc::clone(&bound.token);
        match Arc::clone(&permits).try_acquire_owned() {
            Ok(permit) => {
                tokio::spawn(async move {
                    handle(stream, token, expected_uid).await;
                    drop(permit);
                });
            }
            Err(_) => {
                tokio::spawn(async move {
                    let mut stream = stream;
                    let line = error_line(None, &BridgeError::new("BUSY", "连接太多", "Too many connections", true));
                    let _ = stream.write_all(line.as_bytes()).await;
                });
            }
        }
    }
}

fn error_line(id: Option<&str>, error: &BridgeError) -> String {
    let mut v = json!({ "t": "result", "ok": false, "error": error });
    if let Some(id) = id {
        v["id"] = json!(id);
    }
    format!("{v}\n")
}

fn result_line(id: &str, result: Result<Value, BridgeError>) -> String {
    sized_line(id, match &result {
        Ok(data) => json!({ "t": "result", "id": id, "ok": true, "data": data }).to_string(),
        Err(error) => json!({ "t": "result", "id": id, "ok": false, "error": error }).to_string(),
    })
}

/// A tool call's answer: its data cut to the tool's budget, with `meta` beside it (`envelope`).
pub(crate) fn call_result_line(id: &str, tool: &str, result: Result<Value, BridgeError>, extra: &super::Extra) -> String {
    match result {
        Ok(mut data) => {
            let meta = super::envelope::finish(tool, id, &mut data, extra);
            sized_line(id, json!({ "t": "result", "id": id, "ok": true, "data": data, "meta": meta }).to_string())
        }
        Err(error) => result_line(id, Err(error)),
    }
}

fn sized_line(id: &str, line: String) -> String {
    if line.len() > MAX_RESPONSE {
        return error_line(
            Some(id),
            &BridgeError::new("RESULT_TOO_LARGE", "结果太大，请缩小范围或分页", "The result is too large; narrow it or page through it", false),
        );
    }
    format!("{line}\n")
}

enum Line {
    Text(Vec<u8>),
    Eof,
    TooLong,
}

async fn read_line<R: tokio::io::AsyncBufRead + Unpin>(reader: &mut R) -> std::io::Result<Line> {
    let mut buf = Vec::new();
    let mut limited = (&mut *reader).take(MAX_LINE as u64 + 1);
    let n = limited.read_until(b'\n', &mut buf).await?;
    if n == 0 {
        return Ok(Line::Eof);
    }
    if buf.last() != Some(&b'\n') {
        return Ok(if buf.len() > MAX_LINE { Line::TooLong } else { Line::Eof });
    }
    buf.pop();
    Ok(Line::Text(buf))
}

fn valid_id(id: &str) -> bool {
    (1..=64).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_graphic())
}

async fn handle(stream: UnixStream, token: Arc<String>, expected_uid: u32) {
    let peer_uid = stream.peer_cred().map(|c| c.uid()).ok();
    let (read, mut write) = stream.into_split();
    let (tx, mut rx) = mpsc::channel::<String>(256);
    let writer = tokio::spawn(async move {
        while let Some(line) = rx.recv().await {
            if write.write_all(line.as_bytes()).await.is_err() {
                break;
            }
        }
        let _ = write.shutdown().await;
    });
    let unauthorized = BridgeError::new("UNAUTHORIZED", "没有通过 Penguin 的验证", "Not authorized by Penguin", false);
    if peer_uid != Some(expected_uid) {
        let _ = tx.send(error_line(None, &unauthorized)).await;
        drop(tx);
        let _ = writer.await;
        return;
    }
    let mut reader = BufReader::new(read);
    let hello = match tokio::time::timeout(HELLO_TIMEOUT, read_line(&mut reader)).await {
        Ok(Ok(Line::Text(bytes))) => serde_json::from_slice::<Value>(&bytes).ok(),
        _ => None,
    };
    let run = hello.as_ref().and_then(|h| h.get("run")).cloned();
    let run_ok = match &run {
        None | Some(Value::Null) => true,
        Some(v) => v.as_str().is_some_and(crate::agent_tasks::readonly::valid_run_id),
    };
    let run: Option<String> = run.as_ref().and_then(Value::as_str).map(str::to_owned);
    // The MCP session (penguin-mcp's own id, one per AI client): the streams it opens are its own (`streams::SESSION`).
    let session: Option<String> = hello
        .as_ref()
        .and_then(|h| h["session"].as_str())
        .filter(|s| (1..=64).contains(&s.len()) && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'))
        .map(str::to_owned);
    let (client, wants_status) = match hello {
        Some(h) if run_ok && h["t"] == "hello" && h["token"].as_str().is_some_and(|t| same_token(t, &token)) => {
            // An older MCP process would read a status line as the answer: sent only to one that asks for it.
            let wants_status = h["features"].as_array().is_some_and(|f| f.iter().any(|v| v == "status"));
            let client = h["client"].as_str().unwrap_or("unknown client").chars().take(120).collect::<String>();
            let client = match &run {
                Some(run) => format!("{client} · Agent 任务 {run}"),
                None => client,
            };
            (client, wants_status)
        }
        _ => {
            let _ = tx.send(error_line(None, &unauthorized)).await;
            drop(tx);
            let _ = writer.await;
            return;
        }
    };
    let _ = tx
        .send(format!("{}\n", json!({ "t": "hello_ok", "protocol": PROTOCOL, "app": env!("CARGO_PKG_VERSION") })))
        .await;
    let inflight: Arc<Mutex<HashMap<String, tokio::task::AbortHandle>>> = Arc::default();
    loop {
        let line = match read_line(&mut reader).await {
            Ok(Line::Text(bytes)) => bytes,
            Ok(Line::TooLong) => {
                let e = BridgeError::new("REQUEST_TOO_LARGE", "请求超过 1 MiB", "The request is larger than 1 MiB", false);
                let _ = tx.send(error_line(None, &e)).await;
                break;
            }
            _ => break,
        };
        if line.iter().all(u8::is_ascii_whitespace) {
            continue;
        }
        let Ok(msg) = serde_json::from_slice::<Value>(&line) else {
            let _ = tx.send(error_line(None, &BridgeError::invalid("the line is not JSON"))).await;
            continue;
        };
        let id = msg["id"].as_str().unwrap_or("").to_string();
        if !valid_id(&id) {
            let _ = tx.send(error_line(None, &BridgeError::invalid("id must be 1-64 visible characters"))).await;
            continue;
        }
        match msg["t"].as_str().unwrap_or("") {
            "manifest" => {
                let _ = tx.send(result_line(&id, Ok(super::registry::manifest()))).await;
            }
            "echo" => {
                let _ = tx.send(format!("{}\n", json!({ "t": "echo", "id": id, "data": msg["data"] }))).await;
            }
            "call" => {
                let tool = msg["tool"].as_str().unwrap_or("").to_string();
                let args = msg.get("args").cloned().unwrap_or_else(|| json!({}));
                let reason = msg["reason"].as_str().map(str::to_owned);
                // No await while the map is locked.
                let refusal = {
                    let mut map = inflight.lock().unwrap_or_else(|e| e.into_inner());
                    if map.contains_key(&id) {
                        Some(BridgeError::invalid("a call with this id is still running"))
                    } else if map.len() >= MAX_INFLIGHT {
                        Some(BridgeError::new("BUSY", "同时进行的调用太多", "Too many calls in progress", true))
                    } else {
                        let (tx2, map2, id2, client2, run2, session2) = (tx.clone(), Arc::clone(&inflight), id.clone(), client.clone(), run.clone(), session.clone());
                        let waiting: Option<super::Waiting> = wants_status.then(|| {
                            let (tx3, id3) = (tx.clone(), id.clone());
                            Arc::new(move |on: bool| {
                                let line = json!({ "t": "status", "id": id3, "waiting": if on { json!("owner") } else { Value::Null } });
                                let _ = tx3.try_send(format!("{line}\n"));
                            }) as super::Waiting
                        });
                        let task = tokio::spawn(async move {
                            let call = super::REQUEST_ID.scope(id2.clone(), super::dispatch_traced(&client2, &tool, args, reason, waiting));
                            let run3 = run2.clone();
                            let call = async move {
                                match run3 {
                                    Some(run) => super::AGENT_RUN.scope(run, call).await,
                                    None => call.await,
                                }
                            };
                            let (result, extra) = match session2 {
                                Some(session) => super::streams::SESSION.scope(session, call).await,
                                None => call.await,
                            };
                            map2.lock().unwrap_or_else(|e| e.into_inner()).remove(&id2);
                            let line = call_result_line(&id2, &tool, result, &extra);
                            if let Some(run) = &run2 {
                                // What Penguin itself saw of the answer: the report's "数据不完整" is decided from this.
                                let sent: Value = serde_json::from_str(&line).unwrap_or_default();
                                crate::agent_tasks::note_call(run, &tool, sent["error"]["code"].as_str(), sent.get("meta"));
                            }
                            let _ = tx2.send(line).await;
                        });
                        map.insert(id.clone(), task.abort_handle());
                        None
                    }
                };
                if let Some(error) = refusal {
                    let _ = tx.send(error_line(Some(&id), &error)).await;
                }
            }
            "cancel" => {
                let handle = inflight.lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
                if let Some(handle) = handle {
                    handle.abort();
                    let _ = tx.send(result_line(&id, Err(BridgeError::cancelled()))).await;
                }
            }
            "read" => {
                let cursor = msg["cursor"].as_str().unwrap_or("");
                let from = msg["from"].as_u64().unwrap_or(0);
                let max = msg["max"].as_u64().unwrap_or(100) as usize;
                let result = if crate::app_update::blocked() {
                    Err(BridgeError::update_required())
                } else if crate::sase_gate::ensure_open().await.is_ok() {
                    let read = || super::streams::read(cursor, from, max).and_then(|r| serde_json::to_value(r).map_err(|e| BridgeError::internal(e.to_string())));
                    match &session {
                        Some(s) => super::streams::SESSION.sync_scope(s.clone(), read),
                        None => read(),
                    }
                } else {
                    Err(BridgeError::gate_blocked())
                };
                let _ = tx.send(result_line(&id, result)).await;
            }
            "close_stream" => {
                let close = || super::streams::close_checked(msg["cursor"].as_str().unwrap_or("")).map(|closed| json!({ "closed": closed }));
                let result = match &session {
                    Some(s) => super::streams::SESSION.sync_scope(s.clone(), close),
                    None => close(),
                };
                let _ = tx.send(result_line(&id, result)).await;
            }
            other => {
                let _ = tx.send(error_line(Some(&id), &BridgeError::invalid(format!("unknown message type {other:?}")))).await;
            }
        }
    }
    // The client went away: its calls end with it.
    for (_, handle) in inflight.lock().unwrap_or_else(|e| e.into_inner()).drain() {
        handle.abort();
    }
    drop(tx);
    let _ = writer.await;
}
