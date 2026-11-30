// Producers are the modules with continuous output (Pulsar live, Jenkins console, Argo logs).
#![allow(dead_code)]
//! Continuous output (Pulsar live messages, Jenkins console, Argo logs) as
//! "cursor + read": a tool opens a stream and returns its cursor; the client
//! reads items after a sequence number until `done`. Bounded per stream; the
//! oldest items go first and `dropped` says how many. Idle streams expire.
use std::collections::{HashMap, VecDeque};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::Serialize;
use serde_json::Value;

const MAX_ITEMS: usize = 10_000;
const MAX_BYTES: usize = 4 * 1024 * 1024;
/// All streams together: past this, the largest stream drops its oldest items (64 full streams measured +274 MB).
const TOTAL_BYTES: usize = 16 * 1024 * 1024;
const IDLE_EXPIRY: Duration = Duration::from_secs(600);
const MAX_STREAMS: usize = 64;
pub(crate) const MAX_READ_ITEMS: usize = 500;

struct Stream {
    items: VecDeque<(u64, Value, usize)>,
    next_seq: u64,
    bytes: usize,
    dropped: u64,
    done: bool,
    error: Option<super::BridgeError>,
    touched: Instant,
    cancel: Option<tokio_util::sync::CancellationToken>,
    /// What opened it was allowed as (None: opened outside an AI call): re-checked on every read.
    grant: Option<super::Grant>,
    /// The MCP session that opened it (its hello's `session`): only that one reads, lists or closes it.
    owner: Option<String>,
}

tokio::task_local! {
    /// The MCP session the running bridge message came from (`server.rs`, its hello's `session`).
    pub(crate) static SESSION: String;
}

fn caller() -> Option<String> {
    SESSION.try_with(Clone::clone).ok()
}

/// Another MCP session's stream (CP UAT 2026-11-29: a second client read and closed the first's): refused, untouched.
fn not_yours(s: &Stream) -> Option<super::BridgeError> {
    let other = s.owner.is_some() && s.owner != caller();
    other.then(|| super::BridgeError::new("STREAM_OTHER_SESSION", "这个流是另一个 AI 会话打开的，只有打开它的会话能读或关", "This stream was opened by another AI session; only that session can read or close it", false))
}

#[derive(Default)]
struct Streams {
    map: HashMap<String, Stream>,
    total_bytes: usize,
}

impl std::ops::Deref for Streams {
    type Target = HashMap<String, Stream>;
    fn deref(&self) -> &Self::Target {
        &self.map
    }
}

impl std::ops::DerefMut for Streams {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.map
    }
}

fn streams() -> &'static Mutex<Streams> {
    static MAP: OnceLock<Mutex<Streams>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

fn remove(all: &mut Streams, cursor: &str) -> Option<Stream> {
    let s = all.map.remove(cursor)?;
    all.total_bytes -= s.bytes;
    Some(s)
}

/// The writing end, held by the producer.
#[derive(Clone)]
pub struct StreamWriter {
    cursor: Arc<str>,
    cancel: tokio_util::sync::CancellationToken,
}

impl StreamWriter {
    pub fn cursor(&self) -> &str {
        &self.cursor
    }

    /// Cancelled when the reader closes the stream or it expires: stop producing.
    pub fn cancelled(&self) -> tokio_util::sync::CancellationToken {
        self.cancel.clone()
    }

    /// False when the stream is gone (closed or expired).
    pub fn push(&self, item: Value) -> bool {
        let size = item.to_string().len();
        let mut guard = streams().lock().unwrap_or_else(|e| e.into_inner());
        let all = &mut *guard;
        let Some(s) = all.map.get_mut(&*self.cursor) else { return false };
        if s.done {
            return false;
        }
        let seq = s.next_seq;
        s.next_seq += 1;
        s.bytes += size;
        all.total_bytes += size;
        s.items.push_back((seq, item, size));
        while s.items.len() > MAX_ITEMS || s.bytes > MAX_BYTES {
            let Some((_, _, n)) = s.items.pop_front() else { break };
            s.bytes -= n;
            all.total_bytes -= n;
            s.dropped += 1;
        }
        // Over the shared budget: the stream holding the most gives up its oldest item.
        while all.total_bytes > TOTAL_BYTES {
            let Some(largest) = all.map.iter().filter(|(_, s)| !s.items.is_empty()).max_by_key(|(_, s)| s.bytes).map(|(k, _)| k.clone()) else { break };
            let s = all.map.get_mut(&largest).expect("just found");
            let Some((_, _, n)) = s.items.pop_front() else { break };
            s.bytes -= n;
            all.total_bytes -= n;
            s.dropped += 1;
        }
        true
    }

    pub fn finish(&self, error: Option<super::BridgeError>) {
        let mut map = streams().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(s) = map.get_mut(&*self.cursor) {
            s.done = true;
            s.error = error;
        }
    }
}

fn sweep(all: &mut Streams) {
    let now = Instant::now();
    let mut freed = 0;
    all.map.retain(|_, s| {
        let keep = now.duration_since(s.touched) < IDLE_EXPIRY;
        if !keep {
            if let Some(c) = &s.cancel {
                c.cancel();
            }
            freed += s.bytes;
        }
        keep
    });
    all.total_bytes -= freed;
}

#[cfg(test)]
pub(crate) fn total_bytes() -> usize {
    streams().lock().unwrap_or_else(|e| e.into_inner()).total_bytes
}

/// Every stream ends (the AI permissions changed): producers stop, readers get STREAM_GONE.
pub(crate) fn close_all() {
    let mut all = streams().lock().unwrap_or_else(|e| e.into_inner());
    for (_, s) in all.map.drain() {
        if let Some(c) = s.cancel {
            c.cancel();
        }
    }
    all.total_bytes = 0;
}

pub fn open() -> Result<StreamWriter, super::BridgeError> {
    let mut map = streams().lock().unwrap_or_else(|e| e.into_inner());
    sweep(&mut map);
    if map.len() >= MAX_STREAMS {
        return Err(super::BridgeError::new("BUSY", "打开的流太多，请先关闭一些", "Too many open streams; close some first", true));
    }
    let cursor: Arc<str> = format!("s-{}", uuid::Uuid::new_v4()).into();
    let cancel = tokio_util::sync::CancellationToken::new();
    map.insert(
        cursor.to_string(),
        Stream {
            items: VecDeque::new(),
            next_seq: 0,
            bytes: 0,
            dropped: 0,
            done: false,
            error: None,
            touched: Instant::now(),
            cancel: Some(cancel.clone()),
            grant: super::CALL.try_with(|ctx| ctx.granted.lock().unwrap_or_else(|e| e.into_inner()).clone()).ok().flatten(),
            owner: caller(),
        },
    );
    Ok(StreamWriter { cursor, cancel })
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ReadResult {
    pub items: Vec<Value>,
    /// Pass back as `from` for the next read.
    pub next: u64,
    pub done: bool,
    pub dropped: u64,
    pub error: Option<super::BridgeError>,
}

pub fn read(cursor: &str, from: u64, max: usize) -> Result<ReadResult, super::BridgeError> {
    let max = max.clamp(1, MAX_READ_ITEMS);
    let mut map = streams().lock().unwrap_or_else(|e| e.into_inner());
    sweep(&mut map);
    let Some(s) = map.get_mut(cursor) else {
        return Err(super::BridgeError::new("STREAM_GONE", "这个流已经结束或过期", "This stream has ended or expired", false));
    };
    if let Some(error) = not_yours(s) {
        return Err(error);
    }
    // Access revoked since it opened (Deny now, or the gate closed): the stream ends.
    if let Some(Err(error)) = s.grant.as_ref().map(super::Grant::still_allowed) {
        if let Some(s) = remove(&mut map, cursor) {
            if let Some(c) = s.cancel {
                c.cancel();
            }
        }
        return Err(error);
    }
    let Some(s) = map.get_mut(cursor) else { unreachable!("checked above") };
    s.touched = Instant::now();
    let items: Vec<(u64, Value)> = s.items.iter().filter(|(seq, _, _)| *seq >= from).take(max).map(|(seq, v, _)| (*seq, v.clone())).collect();
    let next = items.last().map(|(seq, _)| seq + 1).unwrap_or_else(|| from.max(s.items.front().map(|(seq, _, _)| *seq).unwrap_or(s.next_seq)));
    let done = s.done && next >= s.next_seq;
    let result = ReadResult {
        items: items.into_iter().map(|(_, v)| v).collect(),
        next,
        done,
        dropped: s.dropped,
        error: if done { s.error.clone() } else { None },
    };
    if done {
        remove(&mut map, cursor);
    }
    Ok(result)
}

/// The streams opened in AI calls that are still open (`broker_sessions`): cursor, items waiting, whether the producer
/// finished, items dropped, seconds since the last read.
pub fn list_ai() -> Vec<Value> {
    let mut map = streams().lock().unwrap_or_else(|e| e.into_inner());
    sweep(&mut map);
    let now = Instant::now();
    let mut out: Vec<Value> = map
        .map
        .iter()
        .filter(|(_, s)| s.grant.is_some() && not_yours(s).is_none())
        .map(|(cursor, s)| serde_json::json!({ "cursor": cursor, "waiting": s.items.len(), "done": s.done, "dropped": s.dropped, "idleSeconds": now.duration_since(s.touched).as_secs() }))
        .collect();
    out.sort_by(|a, b| a["cursor"].as_str().cmp(&b["cursor"].as_str()));
    out
}

/// The reader is finished with it: the producer is told to stop. Another session's stream: false, left open.
pub fn close(cursor: &str) -> bool {
    close_checked(cursor).unwrap_or(false)
}

/// `close`, saying when the stream is another MCP session's (STREAM_OTHER_SESSION, left open).
pub fn close_checked(cursor: &str) -> Result<bool, super::BridgeError> {
    let mut all = streams().lock().unwrap_or_else(|e| e.into_inner());
    if let Some(error) = all.map.get(cursor).and_then(not_yours) {
        return Err(error);
    }
    let removed = remove(&mut all, cursor);
    drop(all);
    Ok(match removed {
        Some(s) => {
            if let Some(c) = s.cancel {
                c.cancel();
            }
            true
        }
        None => false,
    })
}
