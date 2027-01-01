//! A short in-process cache for list / catalog reads an AI repeats (SLS projects, Grafana datasources, ...).
//! Only the upstream fetch is cached: the call has already passed `authorize` (permission, gate, audit row)
//! before it gets here. The key carries the target's identity (address, user and a digest of the credential),
//! so a changed address, credential or default project misses; nothing secret is kept in the key.
use std::collections::HashMap;
use std::future::Future;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use sha2::{Digest, Sha256};

use super::BridgeError;

pub(crate) const TTL: Duration = Duration::from_secs(45);
const MAX_ENTRIES: usize = 256;
/// A larger answer is not kept (the cache holds catalogs, not log pages).
const MAX_VALUE_BYTES: usize = 1024 * 1024;

type Entry = (Instant, Value);

fn map() -> &'static Mutex<HashMap<String, Entry>> {
    static MAP: OnceLock<Mutex<HashMap<String, Entry>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// A one-way digest of the parts that name a target (the credential among them).
pub(crate) fn identity(parts: &[&str]) -> String {
    let mut hash = Sha256::new();
    for part in parts {
        hash.update(part.as_bytes());
        hash.update([0u8]);
    }
    hash.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

/// The cached answer of `tool` for these arguments on this target, or `fetch`'s (kept when it succeeds).
/// Records "hit" / "miss" on the running AI call (`meta.cache`).
pub(crate) fn through<'a, F>(tool: &'a str, args: &'a Value, identity: &'a str, fetch: F) -> impl Future<Output = Result<Value, BridgeError>> + 'a
where
    F: Future<Output = Result<Value, BridgeError>> + 'a,
{
    // Not an async fn of its own: a wrapper future would hold `fetch` (a whole tool's future) a second time.
    kept(tool, args, identity, fetch, true)
}

/// `through` for a read a tool makes along the way (sls_find's index): the call's own `meta.cache` is left alone,
/// since its answer as a whole is not from the cache.
pub(crate) fn through_inner<'a, F>(tool: &'a str, args: &'a Value, identity: &'a str, fetch: F) -> impl Future<Output = Result<Value, BridgeError>> + 'a
where
    F: Future<Output = Result<Value, BridgeError>> + 'a,
{
    kept(tool, args, identity, fetch, false)
}

/// What is kept of `tool` for these arguments on this target is dropped (it may not be that target's answer).
pub(crate) fn forget(tool: &str, args: &Value, identity: &str) {
    map().lock().unwrap_or_else(|e| e.into_inner()).remove(&key_of(tool, args, identity));
}

fn key_of(tool: &str, args: &Value, identity: &str) -> String {
    // serde_json keeps object keys sorted: the arguments' text is their normal form.
    format!("{tool}\u{1f}{args}\u{1f}{identity}")
}

async fn kept<F>(tool: &str, args: &Value, identity: &str, fetch: F, mark: bool) -> Result<Value, BridgeError>
where
    F: Future<Output = Result<Value, BridgeError>>,
{
    let key = key_of(tool, args, identity);
    let now = Instant::now();
    let cached = {
        let mut map = map().lock().unwrap_or_else(|e| e.into_inner());
        match map.get(&key) {
            Some((at, value)) if now.duration_since(*at) < TTL => Some(value.clone()),
            Some(_) => {
                map.remove(&key);
                None
            }
            None => None,
        }
    };
    if let Some(value) = cached {
        if mark {
            super::mark_cache("hit");
        }
        return Ok(value);
    }
    let value = fetch.await?;
    if mark {
        super::mark_cache("miss");
    }
    if serde_json::to_vec(&value).map(|v| v.len()).unwrap_or(usize::MAX) <= MAX_VALUE_BYTES {
        let mut map = map().lock().unwrap_or_else(|e| e.into_inner());
        if map.len() >= MAX_ENTRIES {
            map.retain(|_, (at, _)| now.duration_since(*at) < TTL);
        }
        if map.len() >= MAX_ENTRIES {
            if let Some(oldest) = map.iter().min_by_key(|(_, (at, _))| *at).map(|(k, _)| k.clone()) {
                map.remove(&oldest);
            }
        }
        map.insert(key, (Instant::now(), value.clone()));
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::sync::atomic::{AtomicUsize, Ordering};

    #[tokio::test]
    async fn hits_within_the_ttl_and_misses_for_another_target_or_args() {
        let fetched = AtomicUsize::new(0);
        let fetch = || async {
            fetched.fetch_add(1, Ordering::SeqCst);
            Ok(json!(["a"]))
        };
        let id = identity(&["https://cache-test.example", "user", "secret-1"]);
        assert_eq!(through("cache_test", &json!({ "b": 1, "a": 2 }), &id, fetch()).await.unwrap(), json!(["a"]));
        through("cache_test", &json!({ "a": 2, "b": 1 }), &id, fetch()).await.unwrap();
        assert_eq!(fetched.load(Ordering::SeqCst), 1, "same args in another order: a hit");
        through("cache_test", &json!({ "a": 3 }), &id, fetch()).await.unwrap();
        assert_eq!(fetched.load(Ordering::SeqCst), 2, "other args: a miss");
        let rotated = identity(&["https://cache-test.example", "user", "secret-2"]);
        through("cache_test", &json!({ "a": 2, "b": 1 }), &rotated, fetch()).await.unwrap();
        assert_eq!(fetched.load(Ordering::SeqCst), 3, "a new credential: a miss");
        assert!(!id.contains("secret"), "the key keeps a digest, never the credential");
    }

    #[tokio::test]
    async fn a_forgotten_answer_is_read_again_and_only_it() {
        let fetched = AtomicUsize::new(0);
        let fetch = || async {
            fetched.fetch_add(1, Ordering::SeqCst);
            Ok(json!(1))
        };
        let (id, other) = (identity(&["https://cache-forget.example", "a"]), identity(&["https://cache-forget.example", "b"]));
        for id in [&id, &other] {
            through("cache_forget", &json!({}), id, fetch()).await.unwrap();
        }
        forget("cache_forget", &json!({}), &id);
        for id in [&id, &other] {
            through("cache_forget", &json!({}), id, fetch()).await.unwrap();
        }
        assert_eq!(fetched.load(Ordering::SeqCst), 3);
    }

    #[tokio::test]
    async fn a_failure_is_not_kept() {
        let id = identity(&["https://cache-fail.example"]);
        let err = through("cache_fail", &json!({}), &id, async { Err(BridgeError::failed("down")) }).await;
        assert!(err.is_err());
        let ok = through("cache_fail", &json!({}), &id, async { Ok(json!(1)) }).await.unwrap();
        assert_eq!(ok, json!(1));
    }
}
