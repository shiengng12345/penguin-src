//! What still runs in Rust that an update would cut: each holds a place while it runs (cheap: a lock and a map).
use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Instant;

fn held() -> std::sync::MutexGuard<'static, HashMap<u64, (&'static str, Instant)>> {
    static H: OnceLock<Mutex<HashMap<u64, (&'static str, Instant)>>> = OnceLock::new();
    H.get_or_init(|| Mutex::new(HashMap::new())).lock().unwrap_or_else(|e| e.into_inner())
}

/// Released when dropped (the work ended, failed or was cancelled).
pub(crate) struct Hold(u64);

impl Drop for Hold {
    fn drop(&mut self) {
        held().remove(&self.0);
    }
}

pub(crate) fn hold(kind: &'static str) -> Hold {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let id = NEXT.fetch_add(1, Ordering::Relaxed);
    held().insert(id, (kind, Instant::now()));
    Hold(id)
}

/// One kind of running work: how many, and how long the oldest has run.
#[derive(serde::Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Busy {
    pub kind: &'static str,
    pub count: usize,
    pub oldest_seconds: Option<u64>,
}

pub(crate) fn list() -> Vec<Busy> {
    let mut out: Vec<Busy> = Vec::new();
    for (kind, since) in held().values() {
        let age = since.elapsed().as_secs();
        match out.iter_mut().find(|b| b.kind == *kind) {
            Some(b) => {
                b.count += 1;
                b.oldest_seconds = b.oldest_seconds.max(Some(age));
            }
            None => out.push(Busy { kind, count: 1, oldest_seconds: Some(age) }),
        }
    }
    let live = crate::broker::live::running_count();
    if live > 0 {
        out.push(Busy { kind: "broker_live", count: live, oldest_seconds: None });
    }
    out.sort_by_key(|b| b.kind);
    out
}

/// Ends what can end without losing anything: the Broker's live views and searches (read-only). A send already on
/// its way cannot be called back; it runs on until the restart, and one without its answer by then is not sent again.
pub(crate) fn stop() {
    crate::broker::live::close_every();
}
