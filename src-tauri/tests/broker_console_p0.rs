//! Phase 0 (console redesign) live probes V10b (ruling R14), V11 and V12.
//! Test-only: this file
//! is never linked into the app (B-01/B-03 stay intact: the shipped app never
//! constructs a Consumer or Reader). Requires local Pulsar 4.2.4 on
//! :8080/:6650 (container `broker-pulsar-local`).
//!
//! Every test lives in its own run-scoped scratch namespace
//! `public/penguin-p0-rs-<tag>-<pid>-<ms>`. Every Admin URL is derived from
//! that namespace (the only exception is the read-only
//! `GET /admin/v2/namespaces/public` used to verify cleanup).
//!
//! Cleanup is panic-safe: the probe body runs under `catch_unwind`, then any
//! pulsar-perf process for this run is checked for (and stopped), then
//! cleanup always runs, then the original panic or error is resurfaced. The
//! broker has `forceDeleteNamespaceAllowed=false`, so cleanup mirrors
//! `scripts/broker-console-p0/harness.mjs` `deleteScratchTopics`: delete each
//! topic (partitioned parents via `/partitions?force=true`), then delete the
//! now-empty namespace without force, then verify it is no longer listed.
//! Cleanup collects errors instead of returning early and always attempts the
//! namespace delete and the re-verification.
//!
//! Scope (controller rulings R11, R12): Phase 2 reads messages via Admin REST
//! only. V11 is kept as fallback-design evidence (a non-durable Reader must
//! not move a business cursor). V12 validates the actual Phase 2 decode path:
//! produce, read back every entry via Admin REST, and run
//! `batch_frame::parse_batch` over each batched body. V12 asserts only that
//! the probe itself ran correctly; expected properties of the data (such as
//! `parse_batch` not returning keys) are recorded, never asserted.
//!
//! Run:
//!   cargo test --test broker_console_p0 -- --ignored --nocapture --test-threads=1
use futures::{FutureExt, StreamExt};
use penguin_lib::broker::adapters::pulsar::batch_frame::parse_batch;
use pulsar::{
    compression::Compression, consumer::InitialPosition, producer::ProducerOptions,
    ConsumerOptions, Pulsar, TokioExecutor,
};
use serde_json::{json, Map, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::panic::AssertUnwindSafe;
use std::time::Duration;

const ADMIN: &str = "http://localhost:8080";
const BROKER: &str = "pulsar://localhost:6650";
const CONTAINER: &str = "broker-pulsar-local";
/// `DOCKER_HOST` from the environment; the fallback is Colima's default
/// socket under the current user's home directory (no hard-coded user path).
fn docker_host() -> String {
    docker_host_from(std::env::var("DOCKER_HOST").ok(), std::env::var("HOME").ok())
}
fn docker_host_from(env: Option<String>, home: Option<String>) -> String {
    match env {
        Some(v) if !v.is_empty() => v,
        _ => format!(
            "unix://{}/.colima/default/docker.sock",
            home.unwrap_or_default()
        ),
    }
}
const PRODUCED: u32 = 20;
/// pulsar-perf payload size. 64 B batches (640 B) stay below the Java
/// client's minimum body size for compression and go out uncompressed even
/// with `-z`; 1000 B x 10 = ~10 KB batches are actually compressed (checked:
/// ZLIB stored ~80 B/msg vs NONE ~1014 B/msg).
const PERF_SIZE: usize = 1000;
/// Hard cap (seconds) passed to every pulsar-perf run via `-time`.
const PERF_TIME_CAP: &str = "15";
/// Outer wall-clock cap on the `docker exec` itself.
const PERF_WALL_CAP: Duration = Duration::from_secs(90);

fn evidence(id: &str, v: Value) {
    println!("P0-EVIDENCE {}", json!({ "id": id, "data": v }));
}

/// Admin URL guard for the Rust probes: the URL must be `{ADMIN}/admin/v2/{kind}/{ns}`
/// followed by `/`, `?` or the end of the string (a segment boundary, so
/// `…-rs-v11-1-2` does not also admit `…-rs-v11-1-23`), and must contain no dot
/// segment, percent-encoding, backslash, `#`, `;` or control character.
fn scratch_guard(ns: &str, url: &str) -> Result<(), String> {
    if url
        .chars()
        .any(|c| c.is_control() || c == '\\' || c == '#' || c == ';')
    {
        return Err(format!("scratch guard: forbidden character in {url:?}"));
    }
    let scoped = ["persistent", "non-persistent", "namespaces"].iter().any(|k| {
        let prefix = format!("{ADMIN}/admin/v2/{k}/{ns}");
        match url.strip_prefix(&prefix) {
            Some(rest) => rest.is_empty() || rest.starts_with('/') || rest.starts_with('?'),
            None => false,
        }
    });
    if !scoped {
        return Err(format!("scratch guard: {url} is outside {ns}"));
    }
    let path = url.split('?').next().unwrap_or("");
    let segments: Vec<&str> = path
        .strip_prefix(ADMIN)
        .unwrap_or("")
        .split('/')
        .skip(1)
        .collect();
    if path.contains('%') || segments.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return Err(format!("scratch guard: suspicious path {url}"));
    }
    Ok(())
}

struct Scratch {
    ns: String,
    http: reqwest::Client,
}

/// One Admin REST GET with every `X-Pulsar-*` header and the raw body bytes.
struct RawGet {
    status: u16,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

impl Scratch {
    async fn new(tag: &str) -> Scratch {
        let ns = format!(
            "public/penguin-p0-rs-{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        );
        let http = reqwest::Client::builder()
            .timeout(Duration::from_secs(30))
            .build()
            .expect("http client");
        let s = Scratch { ns, http };
        let r = s.http.put(s.ns_url()).send().await.expect("create ns");
        // Nothing to clean up if this fails: the namespace was not created.
        assert_eq!(r.status().as_u16(), 204, "create scratch namespace");
        s
    }

    fn ns_url(&self) -> String {
        format!("{ADMIN}/admin/v2/namespaces/{}", self.ns)
    }
    fn topic(&self, name: &str) -> String {
        format!("persistent://{}/{name}", self.ns)
    }
    /// Admin path of a persistent topic in the scratch namespace. Topic names
    /// are fixed literals in this file; reject anything that could escape.
    fn path(&self, name: &str) -> Result<String, String> {
        if name.is_empty()
            || !name
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
        {
            return Err(format!("scratch guard: bad topic name {name:?}"));
        }
        Ok(format!("{ADMIN}/admin/v2/persistent/{}/{name}", self.ns))
    }
    fn guard(&self, url: &str) -> Result<(), String> {
        scratch_guard(&self.ns, url)
    }
    async fn put(&self, url: String) -> Result<u16, String> {
        self.guard(&url)?;
        Ok(self
            .http
            .put(&url)
            .send()
            .await
            .map_err(|e| format!("PUT {url}: {e}"))?
            .status()
            .as_u16())
    }
    async fn json(&self, url: String) -> Result<Value, String> {
        self.guard(&url)?;
        self.http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("GET {url}: {e}"))?
            .json()
            .await
            .map_err(|e| format!("GET {url} json: {e}"))
    }
    async fn raw(&self, url: String) -> Result<RawGet, String> {
        self.guard(&url)?;
        let r = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("GET {url}: {e}"))?;
        let status = r.status().as_u16();
        let mut headers = BTreeMap::new();
        for (k, v) in r.headers() {
            let k = k.as_str().to_ascii_lowercase();
            if k.starts_with("x-pulsar") {
                let v = String::from_utf8_lossy(v.as_bytes()).to_string();
                headers
                    .entry(k)
                    .and_modify(|e: &mut String| {
                        e.push_str(" | ");
                        e.push_str(&v)
                    })
                    .or_insert(v);
            }
        }
        let body = r
            .bytes()
            .await
            .map_err(|e| format!("GET {url} body: {e}"))?
            .to_vec();
        Ok(RawGet {
            status,
            headers,
            body,
        })
    }
    /// Creates a scratch topic plus a `keepalive` subscription so the broker's
    /// inactive-topic GC (`delete_when_no_subscriptions`, 60s) cannot delete it
    /// mid-test.
    async fn create_topic(&self, name: &str) -> Result<(), String> {
        let s = self.put(self.path(name)?).await?;
        if s != 204 {
            return Err(format!("create topic {name}: HTTP {s}"));
        }
        let s = self
            .put(format!("{}/subscription/keepalive", self.path(name)?))
            .await?;
        if s != 204 {
            return Err(format!("create keepalive sub on {name}: HTTP {s}"));
        }
        Ok(())
    }

    async fn delete_status(&self, url: String) -> Result<u16, String> {
        self.guard(&url)?;
        Ok(self
            .http
            .delete(&url)
            .send()
            .await
            .map_err(|e| format!("DELETE {url}: {e}"))?
            .status()
            .as_u16())
    }

    async fn list(&self, url: String) -> Result<Vec<String>, String> {
        let v = self.json(url).await?;
        Ok(v.as_array()
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str())
                    .map(|x| x.rsplit('/').next().unwrap_or(x).to_string())
                    .collect()
            })
            .unwrap_or_default())
    }

    /// One pass of harness.mjs `deleteScratchTopics`. Never returns early:
    /// errors are collected so the namespace delete is still attempted.
    async fn delete_topics(&self, log: &mut Vec<Value>, errors: &mut Vec<String>) {
        for kind in ["persistent", "non-persistent"] {
            let base = format!("{ADMIN}/admin/v2/{kind}/{}", self.ns);
            let partitioned = match self.list(format!("{base}/partitioned")).await {
                Ok(p) => p,
                Err(e) => {
                    errors.push(e);
                    Vec::new()
                }
            };
            for n in &partitioned {
                match self
                    .delete_status(format!("{base}/{n}/partitions?force=true"))
                    .await
                {
                    Ok(st) => log.push(json!({ "kind": kind, "partitioned": n, "status": st })),
                    Err(e) => errors.push(e),
                }
            }
            let all = match self.list(base.clone()).await {
                Ok(a) => a,
                Err(e) => {
                    errors.push(e);
                    Vec::new()
                }
            };
            let is_child = |n: &str| match n.rfind("-partition-") {
                Some(i) => {
                    n[i + 11..].chars().all(|c| c.is_ascii_digit())
                        && partitioned.iter().any(|p| p == &n[..i])
                }
                None => false,
            };
            for n in all.iter().filter(|n| !is_child(n)) {
                match self.delete_status(format!("{base}/{n}?force=true")).await {
                    Ok(st) => log.push(json!({ "kind": kind, "topic": n, "status": st })),
                    Err(e) => errors.push(e),
                }
            }
        }
    }

    async fn listed(&self) -> Result<bool, String> {
        let list: Vec<String> = self
            .http
            .get(format!("{ADMIN}/admin/v2/namespaces/public"))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        Ok(list.contains(&self.ns))
    }

    /// Mirrors harness.mjs `deleteScratchTopics` + `runWithScratchWith`
    /// cleanup. Up to three passes (a topic recreated by a straggling client
    /// makes the namespace delete fail with 409); every pass always attempts
    /// the namespace delete and the re-verification.
    async fn cleanup(&self) -> Result<Value, String> {
        let mut log = Vec::new();
        let mut errors: Vec<String> = Vec::new();
        let mut gone = false;
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            let mut pass_errors = Vec::new();
            self.delete_topics(&mut log, &mut pass_errors).await;
            match self.delete_status(self.ns_url()).await {
                Ok(st) => {
                    log.push(json!({ "attempt": attempt, "namespace": self.ns, "status": st }));
                    if st != 204 && st != 404 {
                        pass_errors.push(format!("delete namespace: HTTP {st}"));
                    }
                }
                Err(e) => pass_errors.push(e),
            }
            match self.listed().await {
                Ok(still) => gone = !still,
                Err(e) => pass_errors.push(format!("verify: {e}")),
            }
            errors.extend(pass_errors.iter().map(|e| format!("attempt {attempt}: {e}")));
            if gone {
                break;
            }
        }
        if gone {
            Ok(json!({ "ns": self.ns, "steps": log, "verifiedGone": true, "transientErrors": errors }))
        } else {
            Err(format!(
                "{} still listed after cleanup; errors {errors:?}; log {log:?}",
                self.ns
            ))
        }
    }

    /// Read-only check that no pulsar-perf / pulsar-client process for this
    /// run's scratch namespace is still alive in the container (`kill_on_drop`
    /// only kills the local docker CLI, not the JVM inside the container). A
    /// straggler is recorded and then stopped with `pkill -f <scratch-ns>`, a
    /// pattern that can only match processes carrying this run's namespace.
    async fn quiesce_container_processes(&self) -> Value {
        let pgrep = |ns: String| async move {
            tokio::process::Command::new("docker")
                .env("DOCKER_HOST", docker_host())
                .args(["exec", CONTAINER, "pgrep", "-af", ns.as_str()])
                .kill_on_drop(true)
                .output()
                .await
                .map(|o| {
                    json!({ "code": o.status.code(),
                            "stdout": String::from_utf8_lossy(&o.stdout).to_string() })
                })
                .unwrap_or_else(|e| json!({ "error": e.to_string() }))
        };
        let before = pgrep(self.ns.clone()).await;
        // pgrep exit 1 = no match.
        if before["code"] == json!(1) {
            return json!({ "pgrepBefore": before, "stragglers": false });
        }
        let kill = tokio::process::Command::new("docker")
            .env("DOCKER_HOST", docker_host())
            .args(["exec", CONTAINER, "pkill", "-f", self.ns.as_str()])
            .kill_on_drop(true)
            .output()
            .await
            .map(|o| json!({ "code": o.status.code() }))
            .unwrap_or_else(|e| json!({ "error": e.to_string() }));
        tokio::time::sleep(Duration::from_secs(3)).await;
        let after = pgrep(self.ns.clone()).await;
        json!({ "pgrepBefore": before, "stragglers": true, "pkill": kill, "pgrepAfter": after })
    }
}

/// Runs `body` with panic-safe cleanup: catch_unwind around the probe, then
/// container-process check, then cleanup, then resurface the original panic
/// or error (cleanup failure is surfaced too).
async fn with_scratch<F>(tag: &str, body: F)
where
    F: for<'a> FnOnce(&'a Scratch) -> futures::future::BoxFuture<'a, Result<(), String>>,
{
    let s = Scratch::new(tag).await;
    let outcome = AssertUnwindSafe(body(&s)).catch_unwind().await;
    let procs = s.quiesce_container_processes().await;
    println!("P0-PROCS {tag} {procs}");
    let cleanup = s.cleanup().await;
    println!("P0-CLEANUP {tag} {cleanup:?}");
    match outcome {
        Err(panic) => {
            eprintln!("{tag}: probe panicked; cleanup result: {cleanup:?}");
            std::panic::resume_unwind(panic);
        }
        Ok(Err(e)) => panic!("{tag}: {e}; cleanup: {cleanup:?}"),
        Ok(Ok(())) => {
            cleanup.unwrap_or_else(|e| panic!("{tag} cleanup: {e}"));
        }
    }
}

async fn client() -> Result<Pulsar<TokioExecutor>, String> {
    Pulsar::builder(BROKER, TokioExecutor)
        .build()
        .await
        .map_err(|e| format!("pulsar client: {e}"))
}

/// A Reader's own client: the vendored client builds a Reader only on one that cannot create a topic.
async fn reader_client() -> Result<Pulsar<TokioExecutor>, String> {
    Pulsar::builder(BROKER, TokioExecutor)
        .never_create_topics()
        .with_limits(EVIDENCE_READER_FRAMES)
        .build()
        .await
        .map_err(|e| format!("pulsar reader client: {e}"))
}

/// V11: a random-named non-durable Reader leaves a durable control
/// subscription's cursor unchanged and leaves no residual subscription.
#[tokio::test]
#[ignore]
async fn v11_non_durable_reader_preserves_business_cursor() {
    with_scratch("v11", |s| Box::pin(v11_body(s))).await;
}

fn cursor_positions(c: &Value) -> Result<(String, String), String> {
    match (c["markDeletePosition"].as_str(), c["readPosition"].as_str()) {
        (Some(m), Some(r)) => Ok((m.to_string(), r.to_string())),
        _ => Err(format!("cursor positions missing: {c}")),
    }
}

async fn v11_body(s: &Scratch) -> Result<(), String> {
    let name = "v11";
    s.create_topic(name).await?;
    let st = s
        .put(format!("{}/subscription/biz-control", s.path(name)?))
        .await?;
    if st != 204 {
        return Err(format!("create biz-control: HTTP {st}"));
    }
    let p = client().await?;
    let mut producer = p
        .producer()
        .with_topic(s.topic(name))
        .build()
        .await
        .map_err(|e| e.to_string())?;
    for i in 0..30 {
        producer
            .send_non_blocking(format!("m{i}").into_bytes())
            .await
            .map_err(|e| e.to_string())?
            .await
            .map_err(|e| e.to_string())?;
    }
    let before = s.json(format!("{}/internalStats", s.path(name)?)).await?["cursors"]
        ["biz-control"]
        .clone();
    let backlog_before = s.json(format!("{}/stats", s.path(name)?)).await?["subscriptions"]
        ["biz-control"]["msgBacklog"]
        .as_u64()
        .unwrap_or(0);
    if backlog_before != 30 {
        return Err(format!("control backlog {backlog_before} != 30"));
    }
    let reader_sub = format!("penguin-reader-{}", uuid::Uuid::new_v4());
    let reading = reader_client().await?;
    let mut reader = reading
        .reader()
        .with_topic(s.topic(name))
        .with_subscription(&reader_sub)
        .with_consumer_name("penguin-p0")
        .with_options(capped_reader(
            ConsumerOptions::default()
                .with_initial_position(InitialPosition::Earliest)
                .durable(false),
        ))
        .into_reader::<Vec<u8>>()
        .await
        .map_err(|e| e.to_string())?;
    let mut read = 0;
    while read < 30 {
        match tokio::time::timeout(Duration::from_secs(10), reader.next()).await {
            Ok(Some(Ok(_))) => read += 1,
            Ok(Some(Err(e))) => return Err(format!("reader error at {read}: {e}")),
            Ok(None) => return Err(format!("reader ended at {read}")),
            Err(_) => return Err(format!("reader timed out at {read}")),
        }
    }
    let during_subs = s.json(format!("{}/subscriptions", s.path(name)?)).await?;
    let during_cursor = s.json(format!("{}/internalStats", s.path(name)?)).await?["cursors"]
        ["biz-control"]
        .clone();
    drop(reader);
    drop(producer);
    drop(p);
    tokio::time::sleep(Duration::from_secs(2)).await;
    let after = s.json(format!("{}/internalStats", s.path(name)?)).await?["cursors"]
        ["biz-control"]
        .clone();
    let backlog_after = s.json(format!("{}/stats", s.path(name)?)).await?["subscriptions"]
        ["biz-control"]["msgBacklog"]
        .as_u64();
    let after_subs = s.json(format!("{}/subscriptions", s.path(name)?)).await?;
    let residual = after_subs
        .as_array()
        .map(|a| {
            a.iter()
                .any(|x| x.as_str().unwrap_or("").contains("penguin-reader-"))
        })
        .unwrap_or(false);
    // Positions must be present: two nulls would otherwise compare equal.
    let positions = cursor_positions(&before).and_then(|b| Ok((b, cursor_positions(&after)?)));
    let cursor_unchanged = matches!(&positions, Ok((b, a)) if b == a);
    evidence(
        "V11",
        json!({
            "readerSub": reader_sub,
            "before": before, "during": during_cursor, "after": after,
            "backlogBefore": backlog_before, "backlogAfter": backlog_after,
            "read": read, "duringSubs": during_subs, "afterSubs": after_subs,
            "positionsPresent": positions.is_ok(),
            "cursorUnchanged": cursor_unchanged, "residualReaderSub": residual,
        }),
    );
    positions?;
    if !cursor_unchanged {
        return Err("business cursor moved".into());
    }
    if residual {
        return Err("reader subscription left behind".into());
    }
    Ok(())
}

/// What the vendored producer was told to send for message `i`.
fn expected_payload(i: u32) -> String {
    format!("{{\"i\":{i}}}")
}

fn hex_prefix(b: &[u8], n: usize) -> String {
    b.iter().take(n).map(|x| format!("{x:02x}")).collect()
}

fn preview(b: &[u8]) -> String {
    let s = String::from_utf8_lossy(b).to_string();
    if s.chars().count() > 80 {
        format!("{}…", s.chars().take(80).collect::<String>())
    } else {
        s
    }
}

/// Test-local, independent decode of each frame's `SingleMessageMetadata`
/// (properties=1, partition_key=2, payload_size=3, compacted_out=4,
/// event_time=5, sequence_id=8, null_value=9, null_partition_key=10). Used
/// only to show what the body itself carries versus what `parse_batch`
/// returns; it is evidence plumbing, not a product decoder.
struct FrameMeta {
    key: Option<String>,
    props: Vec<(String, String)>,
    event_time: Option<u64>,
    compacted_out: Option<bool>,
    null_value: Option<bool>,
    null_partition_key: Option<bool>,
    sequence_id: Option<u64>,
    payload: Vec<u8>,
}

impl FrameMeta {
    fn to_json(&self) -> Value {
        json!({
            "key": self.key, "props": self.props, "eventTime": self.event_time,
            "compactedOut": self.compacted_out, "nullValue": self.null_value,
            "nullPartitionKey": self.null_partition_key, "sequenceId": self.sequence_id,
            "payloadLen": self.payload.len(), "payload": preview(&self.payload),
        })
    }
}

fn varint(b: &[u8], pos: &mut usize) -> Option<u64> {
    let mut v = 0u64;
    for shift in (0..64).step_by(7) {
        let byte = *b.get(*pos)?;
        *pos += 1;
        v |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            return Some(v);
        }
    }
    None
}

fn decode_kv(b: &[u8]) -> Option<(String, String)> {
    let (mut pos, mut k, mut v) = (0usize, String::new(), String::new());
    while pos < b.len() {
        let tag = varint(b, &mut pos)?;
        if tag & 7 != 2 {
            return None;
        }
        let len = varint(b, &mut pos)? as usize;
        let s = String::from_utf8_lossy(b.get(pos..pos.checked_add(len)?)?).to_string();
        pos += len;
        match tag >> 3 {
            1 => k = s,
            2 => v = s,
            _ => {}
        }
    }
    Some((k, v))
}

fn walk_frames(body: &[u8], num: u32) -> Result<Vec<FrameMeta>, String> {
    let mut out = Vec::new();
    let mut pos = 0usize;
    while out.len() < num as usize {
        let ml = u32::from_be_bytes(
            body.get(pos..pos + 4)
                .ok_or("truncated meta len")?
                .try_into()
                .map_err(|_| "len")?,
        ) as usize;
        pos += 4;
        let meta = body
            .get(pos..pos.checked_add(ml).ok_or("overflow")?)
            .ok_or("truncated meta")?;
        pos += ml;
        let mut fm = FrameMeta {
            key: None,
            props: vec![],
            event_time: None,
            compacted_out: None,
            null_value: None,
            null_partition_key: None,
            sequence_id: None,
            payload: vec![],
        };
        let mut size = None;
        let mut mp = 0usize;
        while mp < meta.len() {
            let tag = varint(meta, &mut mp).ok_or("bad tag")?;
            match tag & 7 {
                0 => {
                    let v = varint(meta, &mut mp).ok_or("bad varint")?;
                    match tag >> 3 {
                        3 => size = Some(v as usize),
                        4 => fm.compacted_out = Some(v != 0),
                        5 => fm.event_time = Some(v),
                        8 => fm.sequence_id = Some(v),
                        9 => fm.null_value = Some(v != 0),
                        10 => fm.null_partition_key = Some(v != 0),
                        _ => {}
                    }
                }
                2 => {
                    let len = varint(meta, &mut mp).ok_or("bad len")? as usize;
                    let f = meta
                        .get(mp..mp.checked_add(len).ok_or("overflow")?)
                        .ok_or("truncated field")?;
                    mp += len;
                    match tag >> 3 {
                        1 => fm.props.push(decode_kv(f).ok_or("bad kv")?),
                        2 => fm.key = Some(String::from_utf8_lossy(f).to_string()),
                        _ => {}
                    }
                }
                1 => mp += 8,
                5 => mp += 4,
                w => return Err(format!("wire type {w}")),
            }
        }
        let size = size.ok_or("no payload_size")?;
        fm.payload = body
            .get(pos..pos.checked_add(size).ok_or("overflow")?)
            .ok_or("truncated payload")?
            .to_vec();
        pos += size;
        fm.props.sort();
        out.push(fm);
    }
    Ok(out)
}

#[derive(Clone, Copy, PartialEq)]
enum Source {
    ParseBatch,
    Headers,
}

/// One recovered message (from parse_batch or from a non-batched entry).
struct Recovered {
    source: Source,
    payload: Vec<u8>,
    key: Option<String>,
    props: Vec<(String, String)>,
}

/// Properties of a non-batched entry, as the REST headers expose them.
/// Pulsar 4.2.4 serves them as one JSON object in `X-Pulsar-PROPERTY`; the
/// per-key `X-Pulsar-PROPERTY-<k>` form is accepted as a fallback.
fn header_props(h: &BTreeMap<String, String>) -> Vec<(String, String)> {
    if let Some(Value::Object(m)) = h
        .get("x-pulsar-property")
        .and_then(|v| serde_json::from_str::<Value>(v).ok())
    {
        let mut out: Vec<(String, String)> = m
            .iter()
            .map(|(k, v)| {
                (
                    k.clone(),
                    v.as_str().map(str::to_string).unwrap_or_else(|| v.to_string()),
                )
            })
            .collect();
        out.sort();
        return out;
    }
    let mut out: Vec<(String, String)> = h
        .iter()
        .filter_map(|(k, v)| {
            k.strip_prefix("x-pulsar-property-")
                .map(|p| (p.to_string(), v.clone()))
        })
        .collect();
    out.sort();
    out
}

fn header_key(h: &BTreeMap<String, String>) -> Option<String> {
    ["x-pulsar-key", "x-pulsar-partitionkey", "x-pulsar-partition-key"]
        .iter()
        .find_map(|k| h.get(*k).cloned())
}

/// What the read-back compares against.
enum Expect {
    /// Vendored producer: `{"i":i}` / `k-i` / `p=v<i>` for i in 0..n.
    Vendored(u32),
    /// pulsar-perf: every payload is the same fixed `size`-byte A-Z payload,
    /// byte-equal to `reference` (the perf-none payload) when given.
    Perf {
        size: usize,
        reference: Option<Vec<u8>>,
    },
    /// Record only (tombstone/compaction, encrypted).
    Free,
}

/// Per-topic read-back result: the evidence plus the counters the V12
/// probe-integrity assertions use.
struct ReadBack {
    summary: Value,
    detail: Value,
    first_payload: Option<Vec<u8>>,
    msg_in: u64,
    recovered: usize,
    declared: u64,
    parse_errors: usize,
    walk_errors: usize,
    surviving_failures: usize,
}

/// Reads every entry of a scratch topic via Admin REST
/// (`ledger/<l>/entry/<e>`), plus `examinemessage`, and summarises how well
/// `parse_batch` recovers what was produced.
async fn read_back(s: &Scratch, name: &str, expect: &Expect) -> Result<ReadBack, String> {
    let stats = s.json(format!("{}/internalStats", s.path(name)?)).await?;
    let topic_stats = s.json(format!("{}/stats", s.path(name)?)).await?;
    let ledgers = stats["ledgers"].as_array().cloned().unwrap_or_default();
    let current = stats["currentLedgerEntries"].as_u64().unwrap_or(0);
    let mut entries = Vec::new();
    let mut recovered: Vec<Recovered> = Vec::new();
    let mut headers_seen = BTreeSet::new();
    let mut batched_entries = 0u32;
    let mut parsed_ok = 0u32;
    let mut parse_errors = Vec::new();
    let mut compression_headers = BTreeSet::new();
    let mut size_headers = Vec::new();
    let mut entry_failures: Vec<Value> = Vec::new();
    let mut surviving_failures = 0usize;
    let mut in_body: Vec<FrameMeta> = Vec::new();
    let mut walk_errors: Vec<String> = Vec::new();
    let mut declared = 0u64;
    for (li, l) in ledgers.iter().enumerate() {
        let lid = l["ledgerId"].as_i64().ok_or("ledgerId missing")?;
        let mut n = l["entries"].as_u64().unwrap_or(0);
        if n == 0 && li == ledgers.len() - 1 {
            n = current; // the open ledger reports entries=0
        }
        for e in 0..n {
            let url = format!("{}/ledger/{lid}/entry/{e}", s.path(name)?);
            let mut g = s.raw(url.clone()).await?;
            let mut first_failure = Value::Null;
            if g.status != 200 {
                // Record the failure in full, then retry once.
                first_failure = json!({ "status": g.status,
                    "body": String::from_utf8_lossy(&g.body).chars().take(2000).collect::<String>() });
                tokio::time::sleep(Duration::from_millis(500)).await;
                g = s.raw(url).await?;
            }
            if g.status != 200 {
                surviving_failures += 1;
                entry_failures.push(json!({ "entry": format!("{lid}:{e}"), "first": first_failure.clone(),
                    "retry": { "status": g.status,
                        "body": String::from_utf8_lossy(&g.body).chars().take(2000).collect::<String>() } }));
            } else if !first_failure.is_null() {
                entry_failures.push(json!({ "entry": format!("{lid}:{e}"),
                    "first": first_failure.clone(), "retry": { "status": 200 } }));
            }
            headers_seen.extend(g.headers.keys().cloned());
            if let Some(c) = g.headers.get("x-pulsar-compression") {
                compression_headers.insert(c.clone());
            }
            let num = g
                .headers
                .get("x-pulsar-num-batch-message")
                .and_then(|v| v.trim().parse::<u32>().ok());
            let mut parse = Value::Null;
            let mut frames = Value::Null;
            if g.status == 200 {
                declared += num.map(u64::from).unwrap_or(1);
                if let Some(num) = num {
                    batched_entries += 1;
                    match walk_frames(&g.body, num) {
                        Ok(f) => {
                            frames = json!(f.iter().map(FrameMeta::to_json).collect::<Vec<_>>());
                            in_body.extend(f);
                        }
                        Err(err) => {
                            walk_errors.push(format!("{lid}:{e}: {err}"));
                            frames = json!({ "error": err });
                        }
                    }
                    match parse_batch(&g.body, num) {
                        Ok(msgs) => {
                            parsed_ok += 1;
                            parse = json!({
                                "ok": true,
                                "count": msgs.len(),
                                "messages": msgs.iter().take(3).map(|m| json!({
                                    "index": m.index, "key": m.partition_key,
                                    "props": m.properties, "payload": preview(&m.payload),
                                    "payloadLen": m.payload.len(),
                                })).collect::<Vec<_>>(),
                            });
                            for m in msgs {
                                let mut props = m.properties;
                                props.sort();
                                recovered.push(Recovered {
                                    source: Source::ParseBatch,
                                    payload: m.payload,
                                    key: m.partition_key,
                                    props,
                                });
                            }
                        }
                        Err(err) => {
                            parse_errors.push(format!("{lid}:{e}: {err}"));
                            parse = json!({ "ok": false, "error": err.to_string() });
                        }
                    }
                } else {
                    recovered.push(Recovered {
                        source: Source::Headers,
                        payload: g.body.clone(),
                        key: header_key(&g.headers),
                        props: header_props(&g.headers),
                    });
                }
            }
            for k in ["x-pulsar-uncompressed-size", "x-pulsar-batch-size"] {
                if let Some(v) = g.headers.get(k) {
                    size_headers.push(json!({ "entry": format!("{lid}:{e}"), "header": k,
                        "value": v, "bodyLen": g.body.len() }));
                }
            }
            entries.push(json!({
                "ledger": lid, "entry": e, "status": g.status, "firstFailure": first_failure,
                "headers": g.headers, "bodyLen": g.body.len(), "bodyHex64": hex_prefix(&g.body, 64),
                "bodyPreview": preview(&g.body), "parse": parse, "frames": frames,
            }));
        }
    }

    let ex = s
        .raw(format!(
            "{}/examinemessage?initialPosition=earliest&messagePosition=1",
            s.path(name)?
        ))
        .await?;
    headers_seen.extend(ex.headers.keys().cloned());
    let ex_num = ex
        .headers
        .get("x-pulsar-num-batch-message")
        .and_then(|v| v.trim().parse::<u32>().ok());
    let ex_parse = match ex_num {
        Some(n) => match parse_batch(&ex.body, n) {
            Ok(m) => json!({ "ok": true, "count": m.len(),
                "firstPayload": m.first().map(|x| preview(&x.payload)),
                "firstKey": m.first().and_then(|x| x.partition_key.clone()) }),
            Err(e) => json!({ "ok": false, "error": e.to_string() }),
        },
        None => Value::Null,
    };
    let examine = json!({
        "status": ex.status, "headers": ex.headers, "bodyLen": ex.body.len(),
        "bodyHex64": hex_prefix(&ex.body, 64), "bodyPreview": preview(&ex.body), "parse": ex_parse,
    });

    let from_batch: Vec<&Recovered> = recovered
        .iter()
        .filter(|r| r.source == Source::ParseBatch)
        .collect();
    let from_headers: Vec<&Recovered> = recovered
        .iter()
        .filter(|r| r.source == Source::Headers)
        .collect();
    // Keys/properties are reported per source: parse_batch results versus
    // REST headers of non-batched entries (never mixed under one label).
    let mut metadata_sources = json!({
        "parseBatchMessages": from_batch.len(),
        "parseBatchReturnsKeys": if from_batch.is_empty() { Value::Null } else { json!(from_batch.iter().any(|r| r.key.is_some())) },
        "parseBatchReturnsProps": if from_batch.is_empty() { Value::Null } else { json!(from_batch.iter().any(|r| !r.props.is_empty())) },
        "headerMessages": from_headers.len(),
        "headersCarryKeys": if from_headers.is_empty() { Value::Null } else { json!(from_headers.iter().any(|r| r.key.is_some())) },
        "headersCarryProps": if from_headers.is_empty() { Value::Null } else { json!(from_headers.iter().any(|r| !r.props.is_empty())) },
        "framesDecoded": in_body.len(),
        "walkErrors": walk_errors,
        "frameKeysPresent": in_body.iter().filter(|f| f.key.is_some()).count(),
        "frameKeysSample": in_body.iter().take(12).map(|f| f.key.clone()).collect::<Vec<_>>(),
    });

    let n_ok = |n: u32| recovered.len() == n as usize;
    let (payloads_match, keys_match, props_match, rest_body_compressed) = match expect {
        Expect::Vendored(n) => {
            let n = *n;
            let pm = n_ok(n)
                && recovered
                    .iter()
                    .enumerate()
                    .all(|(i, r)| r.payload == expected_payload(i as u32).into_bytes());
            let km = n_ok(n)
                && recovered
                    .iter()
                    .enumerate()
                    .all(|(i, r)| r.key.as_deref() == Some(format!("k-{i}").as_str()));
            let prm = n_ok(n)
                && recovered
                    .iter()
                    .enumerate()
                    .all(|(i, r)| r.props == vec![("p".to_string(), format!("v{i}"))]);
            if let Value::Object(m) = &mut metadata_sources {
                let all = |f: &dyn Fn(usize, &FrameMeta) -> bool| {
                    !in_body.is_empty() && in_body.iter().enumerate().all(|(i, x)| f(i, x))
                };
                m.insert("keysInBody".into(), json!(all(&|i, f| f.key.as_deref() == Some(format!("k-{i}").as_str()))));
                m.insert("propsInBody".into(), json!(all(&|i, f| f.props == vec![("p".to_string(), format!("v{i}"))])));
                m.insert("eventTimeInBody".into(), json!(all(&|i, f| f.event_time == Some(1_700_000_000_000 + i as u64))));
                m.insert("payloadsInBody".into(), json!(all(&|i, f| f.payload == expected_payload(i as u32).into_bytes())));
            }
            // Payloads byte-identical to what was produced => the body is not
            // compressed as served.
            let cow = if pm {
                json!(false)
            } else if !parse_errors.is_empty() && !compression_headers.is_empty() {
                json!(true)
            } else {
                Value::Null
            };
            (json!(pm), json!(km), json!(prm), cow)
        }
        Expect::Perf { size, reference } => {
            let plain = !recovered.is_empty()
                && recovered.iter().all(|r| {
                    r.payload.len() == *size && r.payload.iter().all(|b| b.is_ascii_uppercase())
                });
            let all_same = !recovered.is_empty()
                && recovered.iter().all(|r| r.payload == recovered[0].payload);
            let eq_ref = reference
                .as_ref()
                .map(|rf| !recovered.is_empty() && recovered.iter().all(|r| &r.payload == rf));
            let cow = if plain {
                json!(false)
            } else if !parse_errors.is_empty() {
                json!(true)
            } else {
                Value::Null
            };
            (
                json!({ "allPlainAZOfSize": plain, "allIdentical": all_same,
                        "byteEqualToPerfNone": eq_ref, "recovered": recovered.len() }),
                Value::Null,
                Value::Null,
                cow,
            )
        }
        Expect::Free => (Value::Null, Value::Null, Value::Null, Value::Null),
    };
    let msg_in = topic_stats["msgInCounter"].as_u64().unwrap_or(0);
    let summary = json!({
        "entries": entries.len(),
        "batchedEntries": batched_entries,
        "parsedOk": format!("{parsed_ok}/{batched_entries}"),
        "recoveredMessages": recovered.len(),
        "declaredMessages": declared,
        "msgInCounter": msg_in,
        "payloadsMatch": payloads_match,
        "keysMatch": keys_match,
        "propsMatch": props_match,
        "restBodyCompressed": rest_body_compressed,
        "compressionHeader": compression_headers,
        "headersSeen": headers_seen,
        "parseErrors": parse_errors,
        "entryFailures": entry_failures,
        "metadataSources": metadata_sources,
        "sizeHeadersVsBody": size_headers.iter().take(4).collect::<Vec<_>>(),
        "storage": {
            "internalTotalSize": stats["totalSize"], "numberOfEntries": stats["numberOfEntries"],
            "storageSize": topic_stats["storageSize"], "bytesInCounter": topic_stats["bytesInCounter"],
            "msgInCounter": topic_stats["msgInCounter"],
            "bytesPerMsg": topic_stats["storageSize"].as_f64().map(|b| b / (msg_in.max(1) as f64)),
        },
    });
    let detail = json!({
        "internalStats": {
            "numberOfEntries": stats["numberOfEntries"], "ledgers": stats["ledgers"],
            "currentLedgerEntries": stats["currentLedgerEntries"],
            "compactedLedger": stats["compactedLedger"],
        },
        "entries": entries,
        "examine": examine,
    });
    Ok(ReadBack {
        summary,
        detail,
        first_payload: recovered.first().map(|r| r.payload.clone()),
        msg_in,
        recovered: recovered.len(),
        declared,
        parse_errors: parse_errors.len(),
        walk_errors: walk_errors.len(),
        surviving_failures,
    })
}

/// Produces 20 messages with the vendored producer: key `k-<i>`, property
/// `p=v<i>`, event_time `1700000000000+i`, payload `{"i":<i>}`.
async fn produce_vendored(
    p: &Pulsar<TokioExecutor>,
    topic: String,
    opts: ProducerOptions,
) -> Result<Value, String> {
    let batching = opts.batch_size.map(|b| b > 1).unwrap_or(false);
    let fut = async {
        let mut producer = p
            .producer()
            .with_topic(topic)
            .with_options(opts)
            .build()
            .await
            .map_err(|e| format!("producer build: {e}"))?;
        let mut pending = Vec::new();
        for i in 0..PRODUCED {
            let msg = producer
                .create_message()
                .with_content(expected_payload(i).into_bytes())
                .with_key(format!("k-{i}"))
                .with_property("p", format!("v{i}"))
                .event_time(1_700_000_000_000 + i as u64);
            pending.push(
                msg.send_non_blocking()
                    .await
                    .map_err(|e| format!("send {i}: {e}"))?,
            );
        }
        if batching {
            producer
                .send_batch()
                .await
                .map_err(|e| format!("send_batch: {e}"))?;
        }
        let mut receipts = Vec::new();
        for f in pending {
            let r = f.await.map_err(|e| format!("receipt: {e}"))?;
            receipts.push(format!("{:?}", r.message_id));
        }
        let _ = producer.close().await;
        Ok::<Value, String>(json!({ "sent": PRODUCED, "receipts": receipts.len() }))
    };
    tokio::time::timeout(Duration::from_secs(60), fut)
        .await
        .map_err(|_| "produce timed out after 60s".to_string())?
}

/// Flags this file may pass to `pulsar-perf produce` / `pulsar-client
/// produce` (the harness allow-list plus `-time`, and the R12 additions
/// `-mk`, `-k`/`-v` for pulsar-perf encryption, `-k` for pulsar-client key).
const EXEC_FLAGS: &[&str] = &[
    "-m", "-s", "-z", "-bm", "-r", "--disable-batching", "-time", "-mk", "-k", "-v",
];
const EXEC_BOOLEAN_FLAGS: &[&str] = &["--disable-batching"];

/// Runs a scratch-only produce CLI inside the container. The topic URI is
/// always derived from the scratch namespace and every extra flag must be
/// allow-listed. `kill_on_drop` plus an outer wall-clock cap; the JVM inside
/// the container is additionally capped by `-time` (pulsar-perf) and checked
/// for with pgrep before cleanup.
async fn produce_cli(s: &Scratch, bin: &str, name: &str, extra: &[&str]) -> Value {
    if !["bin/pulsar-perf", "bin/pulsar-client"].contains(&bin) {
        return json!({ "error": format!("scratch guard: bin {bin}") });
    }
    let uri = s.topic(name);
    if s.path(name).is_err() || !uri.starts_with(&format!("persistent://{}/", s.ns)) {
        return json!({ "error": "scratch guard: topic" });
    }
    let mut i = 0;
    while i < extra.len() {
        let f = extra[i];
        if !EXEC_FLAGS.contains(&f) || f.contains("://") || f.contains("localhost") {
            return json!({ "error": format!("scratch guard: flag {f}") });
        }
        i += if EXEC_BOOLEAN_FLAGS.contains(&f) { 1 } else { 2 };
    }
    if i != extra.len() {
        return json!({ "error": "scratch guard: flag missing its value" });
    }
    let mut args: Vec<&str> = vec!["exec", CONTAINER, bin, "produce", uri.as_str()];
    if bin == "bin/pulsar-perf" {
        args.extend(["-time", PERF_TIME_CAP, "-r", "100000"]);
    }
    args.extend(extra);
    let started = std::time::Instant::now();
    let out = tokio::time::timeout(
        PERF_WALL_CAP,
        tokio::process::Command::new("docker")
            .env("DOCKER_HOST", docker_host())
            .args(&args)
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let secs = started.elapsed().as_secs_f64();
    match out {
        Ok(Ok(o)) => {
            let tail = |b: &[u8]| {
                let t = String::from_utf8_lossy(b).to_string();
                let n = t.chars().count();
                t.chars().skip(n.saturating_sub(1500)).collect::<String>()
            };
            json!({ "args": args, "code": o.status.code(), "secs": secs,
                    "stdoutTail": tail(&o.stdout), "stderrTail": tail(&o.stderr) })
        }
        Ok(Err(e)) => json!({ "args": args, "error": e.to_string(), "secs": secs }),
        Err(_) => json!({ "args": args, "error": "wall-clock cap hit; docker CLI killed", "secs": secs }),
    }
}

fn produce_ok(v: &Value) -> bool {
    v.get("error").is_none() && v.get("code").map(|c| c == &json!(0)).unwrap_or(true)
}

/// Tombstone/compaction case (R12 c). Returns produce evidence. The vendored
/// producer has no `null_value` field (its `producer::Message` lacks it), so
/// the closest it can do is an empty payload with a key, which Pulsar's
/// compactor treats as a key delete. pulsar-client `-m ""` is tried as well.
async fn produce_tombstones(p: &Pulsar<TokioExecutor>, s: &Scratch, name: &str) -> Value {
    let topic = s.topic(name);
    let res = tokio::time::timeout(Duration::from_secs(60), async {
        // Non-batched originals k-0..k-3.
        let mut plain = p
            .producer()
            .with_topic(topic.clone())
            .build()
            .await
            .map_err(|e| format!("plain producer: {e}"))?;
        for i in 0..4 {
            plain
                .create_message()
                .with_content(format!("a{i}").into_bytes())
                .with_key(format!("k-{i}"))
                .send_non_blocking()
                .await
                .map_err(|e| e.to_string())?
                .await
                .map_err(|e| e.to_string())?;
        }
        let _ = plain.close().await;
        // One batch: k-0 tombstone, k-1 update, k-4, k-5, k-5 tombstone.
        let mut batched = p
            .producer()
            .with_topic(topic.clone())
            .with_options(ProducerOptions {
                batch_size: Some(10),
                ..Default::default()
            })
            .build()
            .await
            .map_err(|e| format!("batched producer: {e}"))?;
        let mut pending = Vec::new();
        for (k, v) in [("k-0", ""), ("k-1", "b1"), ("k-4", "b4"), ("k-5", "b5"), ("k-5", "")] {
            pending.push(
                batched
                    .create_message()
                    .with_content(v.as_bytes().to_vec())
                    .with_key(k)
                    .send_non_blocking()
                    .await
                    .map_err(|e| e.to_string())?,
            );
        }
        batched.send_batch().await.map_err(|e| e.to_string())?;
        for f in pending {
            f.await.map_err(|e| e.to_string())?;
        }
        let _ = batched.close().await;
        Ok::<_, String>(json!({ "vendored": "4 non-batched + 1 batch of 5 (2 empty-payload tombstones)" }))
    })
    .await
    .map_err(|_| "tombstone produce timed out".to_string())
    .and_then(|r| r);
    let cli = produce_cli(s, "bin/pulsar-client", name, &["-m", "", "-k", "k-2"]).await;
    json!({ "vendored": res.clone().unwrap_or_else(|e| json!({ "error": e })),
            "vendoredOk": res.is_ok(),
            "nullValueSettableInVendored": false,
            "nullValueReason": "vendored pulsar::producer::Message has no null_value field; only an empty payload can be sent",
            "cliEmptyValue": cli })
}

/// Triggers compaction and polls until it is no longer RUNNING (max 60 s).
async fn compact(s: &Scratch, name: &str) -> Result<Value, String> {
    let put = s.put(format!("{}/compaction", s.path(name)?)).await?;
    let mut polls = Vec::new();
    for _ in 0..120 {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let st = s.json(format!("{}/compaction", s.path(name)?)).await?;
        let status = st["status"].as_str().unwrap_or("").to_string();
        polls.push(status.clone());
        if status == "SUCCESS" || status == "ERROR" {
            return Ok(json!({ "putStatus": put, "final": st, "polls": polls.len() }));
        }
    }
    Ok(json!({ "putStatus": put, "final": "still RUNNING/NOT_RUN after 60s", "polls": polls }))
}

/// Attempts to read the compacted ledger through the same REST endpoint.
async fn read_compacted_ledger(s: &Scratch, name: &str) -> Result<Value, String> {
    let stats = s.json(format!("{}/internalStats", s.path(name)?)).await?;
    let cl = stats["compactedLedger"].clone();
    let (Some(lid), Some(n)) = (cl["ledgerId"].as_i64(), cl["entries"].as_i64()) else {
        return Ok(json!({ "compactedLedger": cl, "reads": [] }));
    };
    let mut reads = Vec::new();
    for e in 0..n.clamp(0, 10) {
        let g = s
            .raw(format!("{}/ledger/{lid}/entry/{e}", s.path(name)?))
            .await?;
        let num = g
            .headers
            .get("x-pulsar-num-batch-message")
            .and_then(|v| v.trim().parse::<u32>().ok());
        let frames = match (g.status, num) {
            (200, Some(n)) => walk_frames(&g.body, n)
                .map(|f| json!(f.iter().map(FrameMeta::to_json).collect::<Vec<_>>()))
                .unwrap_or_else(|e| json!({ "error": e })),
            _ => Value::Null,
        };
        reads.push(json!({ "entry": e, "status": g.status, "headers": g.headers,
            "bodyPreview": preview(&g.body), "frames": frames }));
    }
    Ok(json!({ "compactedLedger": cl, "reads": reads }))
}

/// Encrypted-batch case (R12 d): throwaway RSA key pair in a local temp dir,
/// public key copied to the container's /tmp, removed afterwards.
async fn produce_encrypted(s: &Scratch, name: &str) -> Value {
    let tag = format!("penguin-p0-rs-{}-{}", std::process::id(), chrono::Utc::now().timestamp_millis());
    let dir = std::env::temp_dir().join(&tag);
    let container_path = format!("/tmp/{tag}-pub.pem");
    let mut steps = Map::new();
    let run = |cmd: &str, args: Vec<String>| {
        let mut c = std::process::Command::new(cmd);
        c.env("DOCKER_HOST", docker_host()).args(&args);
        match c.output() {
            Ok(o) => json!({ "code": o.status.code(), "stderr": String::from_utf8_lossy(&o.stderr).chars().take(400).collect::<String>() }),
            Err(e) => json!({ "error": e.to_string() }),
        }
    };
    let ok = |v: &Value| v["code"] == json!(0);
    let mut produce = json!({ "skipped": "key setup failed" });
    if std::fs::create_dir_all(&dir).is_ok() {
        let priv_pem = dir.join("priv.pem").to_string_lossy().to_string();
        let pub_pem = dir.join("pub.pem").to_string_lossy().to_string();
        let g = run("openssl", vec!["genrsa".into(), "-out".into(), priv_pem.clone(), "2048".into()]);
        steps.insert("genrsa".into(), g.clone());
        if ok(&g) {
            let p = run("openssl", vec!["rsa".into(), "-in".into(), priv_pem.clone(), "-pubout".into(), "-out".into(), pub_pem.clone()]);
            steps.insert("pubout".into(), p.clone());
            if ok(&p) {
                let cp = run("docker", vec!["cp".into(), pub_pem.clone(), format!("{CONTAINER}:{container_path}")]);
                steps.insert("dockerCp".into(), cp.clone());
                if ok(&cp) {
                    produce = produce_cli(s, "bin/pulsar-perf", name,
                        &["-m", "20", "-s", "1000", "-bm", "10", "-k", "p0key", "-v", container_path.as_str()]).await;
                }
            }
        }
    }
    // `docker cp` keeps the host uid and /tmp is sticky, so the container's
    // `pulsar` user cannot delete the file: remove it as root, then verify.
    let rm_container = run("docker", vec!["exec".into(), "-u".into(), "0".into(), CONTAINER.into(), "rm".into(), "-f".into(), container_path.clone()]);
    let verify_container = run("docker", vec!["exec".into(), CONTAINER.into(), "test".into(), "!".into(), "-e".into(), container_path.clone()]);
    let rm_local = std::fs::remove_dir_all(&dir).map(|_| "ok".to_string()).unwrap_or_else(|e| e.to_string());
    steps.insert("keyFileRemovedFromContainer".into(), json!(ok(&rm_container) && ok(&verify_container)));
    steps.insert("rmContainerKey".into(), rm_container);
    steps.insert("verifyContainerKeyGone".into(), verify_container);
    steps.insert("rmLocalKeys".into(), json!(rm_local));
    json!({ "keySteps": steps, "perf": produce })
}

/// V12 (re-scoped by R11, extended by R12): the actual Phase 2 decode path.
/// Asserts only that the probe ran correctly and cleanup succeeded; the
/// verdict is decided from the evidence (Task 6).
#[tokio::test]
#[ignore]
async fn v12_admin_rest_decode_path() {
    with_scratch("v12", |s| Box::pin(v12_body(s))).await;
}

/// One V12 case.
enum Case {
    Vendored(ProducerOptions),
    Perf(&'static [&'static str], usize),
    Tombstone,
    Encrypted,
}

async fn v12_body(s: &Scratch) -> Result<(), String> {
    let p = client().await?;
    let mut codecs = Map::new();
    let mut summary = Map::new();
    let mut integrity: Vec<String> = Vec::new();

    // Codecs the vendored crate can emit as built. The enum variants for
    // LZ4/ZLIB/ZSTD/Snappy are `#[cfg(feature = ...)]`-gated and the app's
    // Cargo.toml builds pulsar with `default-features = false,
    // features = ["tokio-runtime"]`, so only `None` exists at compile time.
    for label in ["lz4", "zlib", "zstd", "snappy"] {
        let unsupported = json!({
            "source": "vendored",
            "supported": false,
            "reason": "pulsar::compression::Compression variant is cfg-gated behind the crate's `compression` feature, which src-tauri/Cargo.toml does not enable (default-features = false, features = [\"tokio-runtime\"]); variant does not exist at compile time",
        });
        codecs.insert(format!("vendored-{label}"), unsupported.clone());
        summary.insert(format!("vendored-{label}"), unsupported);
    }

    let cases: Vec<(&str, Case)> = vec![
        ("vendored-none", Case::Vendored(ProducerOptions { batch_size: Some(10), compression: Some(Compression::None), ..Default::default() })),
        ("vendored-nobatch", Case::Vendored(ProducerOptions { batch_size: None, ..Default::default() })),
        // perf-none first: its payload is the byte-equality reference.
        ("perf-none", Case::Perf(&["-m", "20", "-s", "1000", "-z", "NONE", "-bm", "10"], PERF_SIZE)),
        ("perf-lz4", Case::Perf(&["-m", "20", "-s", "1000", "-z", "LZ4", "-bm", "10"], PERF_SIZE)),
        ("perf-zlib", Case::Perf(&["-m", "20", "-s", "1000", "-z", "ZLIB", "-bm", "10"], PERF_SIZE)),
        ("perf-zstd", Case::Perf(&["-m", "20", "-s", "1000", "-z", "ZSTD", "-bm", "10"], PERF_SIZE)),
        ("perf-snappy", Case::Perf(&["-m", "20", "-s", "1000", "-z", "SNAPPY", "-bm", "10"], PERF_SIZE)),
        // R12 a: unbatched compressed.
        ("perf-lz4-unbatched", Case::Perf(&["-m", "20", "-s", "8000", "--disable-batching", "-z", "LZ4"], 8000)),
        // R12 b: keys inside a compressed batch.
        ("perf-zstd-keyed", Case::Perf(&["-m", "20", "-s", "1000", "-z", "ZSTD", "-bm", "10", "-mk", "autoIncrement"], PERF_SIZE)),
        // R12 c: tombstone / null value + compaction.
        ("tombstone-compaction", Case::Tombstone),
        // R12 d: encrypted batch.
        ("perf-encrypted", Case::Encrypted),
    ];

    let mut reference: Option<Vec<u8>> = None;
    for (label, case) in cases {
        let name = format!("v12-{label}");
        s.create_topic(&name).await?;
        let mut extra = Map::new();
        let (produce, expect, source) = match &case {
            Case::Vendored(o) => (
                produce_vendored(&p, s.topic(&name), o.clone())
                    .await
                    .unwrap_or_else(|e| json!({ "error": e })),
                Expect::Vendored(PRODUCED),
                "vendored",
            ),
            Case::Perf(flags, size) => (
                produce_cli(s, "bin/pulsar-perf", &name, flags).await,
                Expect::Perf {
                    size: *size,
                    reference: if *size == PERF_SIZE { reference.clone() } else { None },
                },
                "pulsar-perf",
            ),
            Case::Tombstone => {
                let v = produce_tombstones(&p, s, &name).await;
                let c = compact(s, &name).await.unwrap_or_else(|e| json!({ "error": e }));
                extra.insert("compaction".into(), c);
                (v, Expect::Free, "vendored+pulsar-client")
            }
            Case::Encrypted => (produce_encrypted(s, &name).await, Expect::Free, "pulsar-perf"),
        };
        let produce_ok_flag = match &case {
            Case::Tombstone => produce["vendoredOk"] == json!(true),
            Case::Encrypted => {
                if produce["keySteps"]["keyFileRemovedFromContainer"] != json!(true) {
                    integrity.push(format!("{label}: throwaway key file not removed from container"));
                }
                produce_ok(&produce["perf"])
            }
            _ => produce_ok(&produce),
        };
        let rb = read_back(s, &name, &expect).await;
        let (mut sum, detail) = match &rb {
            Ok(r) => (r.summary.clone(), r.detail.clone()),
            Err(e) => (json!({ "error": e }), Value::Null),
        };
        if let Case::Tombstone = case {
            extra.insert(
                "compactedLedgerRead".into(),
                read_compacted_ledger(s, &name).await.unwrap_or_else(|e| json!({ "error": e })),
            );
        }
        if let Value::Object(m) = &mut sum {
            m.insert("source".into(), json!(source));
            m.insert("produceOk".into(), json!(produce_ok_flag));
            for (k, v) in &extra {
                m.insert(k.clone(), v.clone());
            }
            if let Case::Encrypted = case {
                if let Ok(r) = &rb {
                    m.insert("parseBatchOnCiphertext".into(), json!({
                        "parseErrors": r.parse_errors, "walkErrors": r.walk_errors,
                        "recovered": r.recovered,
                        "outcome": if r.parse_errors > 0 { "fails cleanly (Err)" } else if r.recovered > 0 { "returns Ok (inspect payloads)" } else { "no batched entries" },
                    }));
                }
            }
        }

        // Probe-integrity checks (not verdict checks).
        if !produce_ok_flag {
            integrity.push(format!("{label}: produce failed"));
        }
        match &rb {
            Err(e) => integrity.push(format!("{label}: read-back failed: {e}")),
            Ok(r) => {
                if r.surviving_failures > 0 {
                    integrity.push(format!("{label}: {} entry reads failed after retry", r.surviving_failures));
                }
                if r.declared != r.msg_in {
                    integrity.push(format!("{label}: declared {} != msgInCounter {}", r.declared, r.msg_in));
                }
                let encrypted = matches!(case, Case::Encrypted);
                if !encrypted {
                    // Ciphertext parse/walk failure is the recorded datum there.
                    if r.parse_errors > 0 || r.walk_errors > 0 {
                        integrity.push(format!("{label}: {} parse / {} walk errors", r.parse_errors, r.walk_errors));
                    }
                    if r.recovered as u64 != r.msg_in {
                        integrity.push(format!("{label}: recovered {} != msgInCounter {}", r.recovered, r.msg_in));
                    }
                }
                if r.msg_in == 0 {
                    integrity.push(format!("{label}: no messages produced"));
                }
                if let Case::Perf(_, size) = &case {
                    if label == "perf-none" {
                        reference = r.first_payload.clone();
                        if reference.is_none() {
                            integrity.push("perf-none: no reference payload".into());
                        }
                    }
                    if let Some(pm) = sum.get("payloadsMatch") {
                        if pm["allIdentical"] != json!(true) || pm["allPlainAZOfSize"] != json!(true) {
                            integrity.push(format!("{label}: perf payloads not all identical {size}-byte A-Z"));
                        }
                        if *size == PERF_SIZE && pm["byteEqualToPerfNone"] == json!(false) {
                            integrity.push(format!("{label}: perf payloads differ from perf-none"));
                        }
                    }
                }
            }
        }
        codecs.insert(
            label.to_string(),
            json!({ "topic": s.topic(&name), "produce": produce, "summary": sum, "detail": detail }),
        );
        summary.insert(label.to_string(), sum);
    }
    drop(p);
    evidence(
        "V12",
        json!({ "produced": {
                    "count": PRODUCED, "batchSize": 10, "key": "k-<i>", "property": "p=v<i>",
                    "eventTime": "1700000000000+i", "payload": "{\"i\":<i>}" },
                "perf": { "requested": "-m 20 with -time cap (pulsar-perf may overshoot -m; actual count is msgInCounter)",
                          "size": PERF_SIZE, "batchMaxMessages": 10,
                          "payload": "one fixed A-Z payload reused for every message" },
                "codecs": codecs }),
    );
    evidence("V12-summary", Value::Object(summary));
    evidence("V12-integrity", json!({ "problems": integrity }));
    if !integrity.is_empty() {
        return Err(format!("V12 probe integrity: {integrity:?}"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// V10b (ruling R14): backlog-mode replacement for peek with a non-empty
// `individuallyDeletedMessages` and batch-index acks.
//
// Notes from the vendored crate (vendor/pulsar-6.9.0): `Consumer::ack` /
// `ack_with_id` send `CommandAck` with the `MessageIdData` as given and the
// crate never sets `ack_set`, so acking one message of a batch (batch_index
// set, no ack_set) acks the WHOLE entry on the broker. This probe builds the
// batch-index ack itself (Java BitSet semantics: set bit = index still
// unacked; the broker ANDs it into the cursor's batch-deleted indexes).
// Broker runtime config: acknowledgmentAtBatchIndexLevelEnabled=true.
// ---------------------------------------------------------------------------

const V10B_UNBATCHED: u32 = 30;
const V10B_BATCHED: u32 = 30;
const V10B_BATCH: u32 = 10;
/// Unbatched messages acked individually (0..9 move markDelete; the rest leave gaps).
const V10B_INDIVIDUAL: &[u32] = &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 12, 13, 15, 20, 21, 22, 23, 24];
/// Batched messages acked by batch index only (batch 40..49).
const V10B_PARTIAL: &[u32] = &[41, 44, 47];
/// A batched message whose whole entry (50..59) is acked.
const V10B_WHOLE_ENTRY_OF: u32 = 50;

#[tokio::test]
#[ignore]
async fn v10b_backlog_from_cursor_matches_ground_truth() {
    with_scratch("v10b", |s| Box::pin(v10b_body(s))).await;
}

fn payload_i(b: &[u8]) -> Option<u32> {
    serde_json::from_slice::<Value>(b).ok()?["i"]
        .as_u64()
        .map(|v| v as u32)
}

fn parse_pos(p: &str) -> Option<(u64, i64)> {
    let (l, e) = p.trim().split_once(':')?;
    Some((l.trim().parse().ok()?, e.trim().parse().ok()?))
}

type Pos = (u64, i64);

/// `[(5:11..5:13], (5:19..5:24]]`: open start, closed end. `[]` = none.
fn parse_deleted_ranges(s: &str) -> Result<Vec<(Pos, Pos)>, String> {
    let t = s.trim();
    if !(t.starts_with('[') && t.ends_with(']')) {
        return Err(format!("not a range list: {s:?}"));
    }
    let mut out = Vec::new();
    for part in t.split('(').skip(1) {
        let body = part
            .split(']')
            .next()
            .ok_or_else(|| format!("bad range {part:?}"))?;
        let (a, b) = body
            .split_once("..")
            .ok_or_else(|| format!("bad range {body:?}"))?;
        let a = parse_pos(a).ok_or_else(|| format!("bad pos {a:?}"))?;
        let b = parse_pos(b).ok_or_else(|| format!("bad pos {b:?}"))?;
        if a >= b {
            return Err(format!("empty/inverted range {body:?}"));
        }
        out.push((a, b));
    }
    Ok(out)
}

/// Entry-level prediction rule: an entry is in the backlog when it is after
/// markDeletePosition and not inside any `(a..b]` deleted range.
fn entry_unacked(pos: Pos, mark_delete: Pos, ranges: &[(Pos, Pos)]) -> bool {
    pos > mark_delete && !ranges.iter().any(|(a, b)| pos > *a && pos <= *b)
}

/// Decodes one REST entry body (ledger/entry or peek) into the `i` values it carries.
fn entry_values(h: &BTreeMap<String, String>, body: &[u8]) -> Result<Value, String> {
    let id = h.get("x-pulsar-message-id").cloned().unwrap_or_default();
    let (batched, is) = match h
        .get("x-pulsar-num-batch-message")
        .and_then(|v| v.parse::<u32>().ok())
    {
        Some(n) => {
            let frames = walk_frames(body, n).map_err(|e| format!("{id}: walk {e}"))?;
            (
                true,
                frames
                    .iter()
                    .map(|f| json!(payload_i(&f.payload)))
                    .collect::<Vec<_>>(),
            )
        }
        None => (false, vec![json!(payload_i(body))]),
    };
    Ok(json!({ "messageId": id, "batched": batched, "is": is, "headers": h }))
}

fn i_set(entries: &[Value]) -> BTreeSet<u32> {
    entries
        .iter()
        .flat_map(|e| e["is"].as_array().cloned().unwrap_or_default())
        .filter_map(|v| v.as_u64().map(|x| x as u32))
        .collect()
}

fn cursor_key(c: &Value) -> String {
    format!(
        "{}|{}|{}",
        c["markDeletePosition"], c["readPosition"], c["individuallyDeletedMessages"]
    )
}

/// Every key path in `v` whose name mentions "batch" (to record whether the
/// broker exposes batch-deleted indexes anywhere in a JSON response).
fn batch_keys(v: &Value, path: &str, out: &mut Vec<String>) {
    match v {
        Value::Object(m) => {
            for (k, x) in m {
                let p = format!("{path}.{k}");
                if k.to_ascii_lowercase().contains("batch") {
                    out.push(format!("{p}={x}"));
                }
                batch_keys(x, &p, out);
            }
        }
        Value::Array(a) => {
            for (i, x) in a.iter().enumerate() {
                batch_keys(x, &format!("{path}[{i}]"), out);
            }
        }
        _ => {}
    }
}

async fn v10b_cursor(s: &Scratch, name: &str) -> Result<Value, String> {
    Ok(s.json(format!("{}/internalStats", s.path(name)?)).await?["cursors"]["biz"].clone())
}

/// Polls internalStats until the `biz` cursor is identical on two reads.
async fn v10b_stable_cursor(s: &Scratch, name: &str) -> Result<Value, String> {
    let mut prev = v10b_cursor(s, name).await?;
    for _ in 0..15 {
        tokio::time::sleep(Duration::from_secs(1)).await;
        let cur = v10b_cursor(s, name).await?;
        if cursor_key(&cur) == cursor_key(&prev) {
            return Ok(cur);
        }
        prev = cur;
    }
    Err(format!("cursor never stabilised: {prev}"))
}

/// Broker-side message-level ground truth (V10b): the Java client in the
/// container honours the per-entry ack set the broker sends with a
/// partially acked batch, so it receives exactly the messages the broker
/// still considers unacked. Run only after every REST observation, because
/// it acks what it receives. Scratch-only: the topic URI is derived from the
/// scratch namespace and `timeout` caps the JVM inside the container.
async fn v10b_java_consume(s: &Scratch, name: &str) -> Value {
    let uri = s.topic(name);
    if s.path(name).is_err() || !uri.starts_with(&format!("persistent://{}/", s.ns)) {
        return json!({ "error": "scratch guard: topic" });
    }
    let args: Vec<&str> = vec![
        "exec", CONTAINER, "timeout", "40", "bin/pulsar-client", "consume", uri.as_str(),
        "-s", "biz", "-n", "0",
    ];
    let started = std::time::Instant::now();
    let out = tokio::time::timeout(
        PERF_WALL_CAP,
        tokio::process::Command::new("docker")
            .env("DOCKER_HOST", docker_host())
            .args(&args)
            .kill_on_drop(true)
            .output(),
    )
    .await;
    let secs = started.elapsed().as_secs_f64();
    match out {
        Ok(Ok(o)) => {
            let text = String::from_utf8_lossy(&o.stdout).to_string()
                + &String::from_utf8_lossy(&o.stderr);
            let mut received: Vec<u32> = Vec::new();
            for line in text.lines() {
                if let Some(c) = line.split("content:").nth(1) {
                    if let Some(i) = payload_i(c.trim().as_bytes()) {
                        received.push(i);
                    }
                }
            }
            let got = text.matches("----- got message -----").count();
            json!({ "args": args, "code": o.status.code(), "secs": secs,
                    "gotMessageMarkers": got, "received": received })
        }
        Ok(Err(e)) => json!({ "args": args, "error": e.to_string(), "secs": secs }),
        Err(_) => json!({ "args": args, "error": "wall-clock cap hit", "secs": secs }),
    }
}

async fn v10b_body(s: &Scratch) -> Result<(), String> {
    let name = "v10b";
    s.create_topic(name).await?;
    let st = s.put(format!("{}/subscription/biz", s.path(name)?)).await?;
    if st != 204 {
        return Err(format!("create biz: HTTP {st}"));
    }
    let p = client().await?;
    let mut integrity: Vec<String> = Vec::new();

    // 1. Produce 30 unbatched + 3 batches of 10.
    tokio::time::timeout(Duration::from_secs(60), async {
        let mut single = p
            .producer()
            .with_topic(s.topic(name))
            .build()
            .await
            .map_err(|e| format!("producer: {e}"))?;
        for i in 0..V10B_UNBATCHED {
            single
                .send_non_blocking(expected_payload(i).into_bytes())
                .await
                .map_err(|e| format!("send {i}: {e}"))?
                .await
                .map_err(|e| format!("receipt {i}: {e}"))?;
        }
        let _ = single.close().await;
        let mut batched = p
            .producer()
            .with_topic(s.topic(name))
            .with_options(ProducerOptions {
                batch_size: Some(V10B_BATCH),
                ..Default::default()
            })
            .build()
            .await
            .map_err(|e| format!("batched producer: {e}"))?;
        for b in 0..(V10B_BATCHED / V10B_BATCH) {
            let mut pending = Vec::new();
            for k in 0..V10B_BATCH {
                let i = V10B_UNBATCHED + b * V10B_BATCH + k;
                pending.push(
                    batched
                        .send_non_blocking(expected_payload(i).into_bytes())
                        .await
                        .map_err(|e| format!("send {i}: {e}"))?,
                );
            }
            batched
                .send_batch()
                .await
                .map_err(|e| format!("send_batch: {e}"))?;
            for f in pending {
                f.await.map_err(|e| format!("batched receipt: {e}"))?;
            }
        }
        let _ = batched.close().await;
        Ok::<(), String>(())
    })
    .await
    .map_err(|_| "produce timed out".to_string())??;

    // 2. Receive everything on the scratch durable subscription `biz`.
    let mut consumer: pulsar::Consumer<Vec<u8>, TokioExecutor> = p
        .consumer()
        .with_topic(s.topic(name))
        .with_subscription("biz")
        .with_consumer_name("penguin-p0-v10b")
        .with_options(ConsumerOptions::default().with_initial_position(InitialPosition::Earliest))
        .build()
        .await
        .map_err(|e| format!("consumer: {e}"))?;
    let total = V10B_UNBATCHED + V10B_BATCHED;
    let mut msgs: BTreeMap<u32, pulsar::consumer::Message<Vec<u8>>> = BTreeMap::new();
    while (msgs.len() as u32) < total {
        match tokio::time::timeout(Duration::from_secs(15), consumer.next()).await {
            Ok(Some(Ok(m))) => {
                let i = payload_i(&m.payload.data)
                    .ok_or_else(|| format!("undecodable {:?}", preview(&m.payload.data)))?;
                msgs.insert(i, m);
            }
            Ok(Some(Err(e))) => return Err(format!("consumer error after {}: {e}", msgs.len())),
            Ok(None) => return Err(format!("consumer ended after {}", msgs.len())),
            Err(_) => return Err(format!("consumer timed out after {}", msgs.len())),
        }
    }
    let ids: BTreeMap<u32, Value> = msgs
        .iter()
        .map(|(i, m)| {
            let id = m.message_id();
            (*i, json!({ "ledger": id.ledger_id, "entry": id.entry_id, "batchIndex": id.batch_index }))
        })
        .collect();
    // Layout check: each batched message must share its batch's entry.
    for b in 0..(V10B_BATCHED / V10B_BATCH) {
        let first = V10B_UNBATCHED + b * V10B_BATCH;
        let e0 = (msgs[&first].message_id().ledger_id, msgs[&first].message_id().entry_id);
        for k in 0..V10B_BATCH {
            let id = msgs[&(first + k)].message_id();
            if (id.ledger_id, id.entry_id) != e0 || id.batch_index != Some(k as i32) {
                integrity.push(format!("batch {b}: message {} not at {e0:?} index {k}: {id:?}", first + k));
            }
        }
    }

    // 3. Out-of-order acks.
    let topic_uri = s.topic(name);
    for i in V10B_INDIVIDUAL {
        consumer
            .ack(&msgs[i])
            .await
            .map_err(|e| format!("ack {i}: {e}"))?;
    }
    let full_mask: i64 = (1i64 << V10B_BATCH) - 1;
    let mut sent_ack_sets = Vec::new();
    for i in V10B_PARTIAL {
        let mut id = msgs[i].message_id().clone();
        let idx = id.batch_index.ok_or(format!("i={i} has no batch index"))?;
        // Each ack clears one bit; the broker ANDs successive ack sets.
        id.ack_set = vec![full_mask & !(1i64 << idx)];
        id.batch_size = Some(V10B_BATCH as i32);
        sent_ack_sets.push(json!({ "i": i, "batchIndex": idx, "ackSet": format!("{:#012b}", id.ack_set[0]) }));
        consumer
            .ack_with_id(&topic_uri, id)
            .await
            .map_err(|e| format!("batch-index ack {i}: {e}"))?;
    }
    let mut whole = msgs[&V10B_WHOLE_ENTRY_OF].message_id().clone();
    whole.batch_index = None;
    whole.ack_set = vec![];
    whole.batch_size = None;
    consumer
        .ack_with_id(&topic_uri, whole)
        .await
        .map_err(|e| format!("whole-entry ack: {e}"))?;
    tokio::time::sleep(Duration::from_secs(3)).await;
    let _ = consumer.close().await;
    drop(consumer);
    drop(msgs);
    drop(p);

    // Ack pattern ground truth (what this probe acked, at message level).
    let acked: BTreeSet<u32> = V10B_INDIVIDUAL
        .iter()
        .chain(V10B_PARTIAL)
        .copied()
        .chain(V10B_WHOLE_ENTRY_OF..V10B_WHOLE_ENTRY_OF + V10B_BATCH)
        .collect();
    let expected: BTreeSet<u32> = (0..total).filter(|i| !acked.contains(i)).collect();

    // 4. Prediction from Admin REST GETs only.
    let cursor = v10b_stable_cursor(s, name).await?;
    let stats = s.json(format!("{}/internalStats", s.path(name)?)).await?;
    let topic_stats = s.json(format!("{}/stats", s.path(name)?)).await?;
    let precise = s
        .json(format!("{}/stats?getPreciseBacklog=true", s.path(name)?))
        .await?;
    let with_meta = s
        .json(format!("{}/internalStats?metadata=true", s.path(name)?))
        .await?;
    let md_str = cursor["markDeletePosition"].as_str().unwrap_or("").to_string();
    let idm_str = cursor["individuallyDeletedMessages"].as_str().unwrap_or("").to_string();
    let mark_delete = parse_pos(&md_str).ok_or(format!("markDeletePosition {md_str:?}"))?;
    let ranges = parse_deleted_ranges(&idm_str)?;
    if ranges.is_empty() {
        integrity.push("individuallyDeletedMessages is empty: probe did not create gaps".into());
    }
    let mut exposed = Vec::new();
    batch_keys(&stats, "internalStats", &mut exposed);
    batch_keys(&topic_stats, "stats", &mut exposed);
    batch_keys(&precise, "statsPrecise", &mut exposed);
    batch_keys(&with_meta, "internalStatsMetadata", &mut exposed);
    let searched = ["internalStats", "stats", "stats?getPreciseBacklog=true", "internalStats?metadata=true"];
    let cursor_fields: Vec<String> = cursor
        .as_object()
        .map(|m| m.keys().cloned().collect())
        .unwrap_or_default();

    let ledgers = stats["ledgers"].as_array().cloned().unwrap_or_default();
    let current = stats["currentLedgerEntries"].as_u64().unwrap_or(0);
    let mut all_positions: Vec<Pos> = Vec::new();
    for (li, l) in ledgers.iter().enumerate() {
        let lid = l["ledgerId"].as_u64().ok_or("ledgerId missing")?;
        let mut n = l["entries"].as_u64().unwrap_or(0);
        if n == 0 && li == ledgers.len() - 1 {
            n = current;
        }
        for e in 0..n {
            all_positions.push((lid, e as i64));
        }
    }
    let mut predicted_entries = Vec::new();
    let mut skipped = Vec::new();
    for pos in &all_positions {
        if !entry_unacked(*pos, mark_delete, &ranges) {
            skipped.push(format!("{}:{}", pos.0, pos.1));
            continue;
        }
        let r = s
            .raw(format!("{}/ledger/{}/entry/{}", s.path(name)?, pos.0, pos.1))
            .await?;
        if r.status != 200 {
            integrity.push(format!("ledger/{}/entry/{}: HTTP {}", pos.0, pos.1, r.status));
            continue;
        }
        let mut v = entry_values(&r.headers, &r.body)?;
        v["position"] = json!(format!("{}:{}", pos.0, pos.1));
        predicted_entries.push(v);
    }
    let predicted = i_set(&predicted_entries);

    // 5. Ground truth: peek on the EXISTING subscription `biz`, cursor before/after.
    let subs_before = s.json(format!("{}/subscriptions", s.path(name)?)).await?;
    let before = v10b_cursor(s, name).await?;
    let mut peek_entries = Vec::new();
    let mut peek_end = Value::Null;
    for n in 1..=(all_positions.len() + 3) {
        let r = s
            .raw(format!("{}/subscription/biz/position/{n}", s.path(name)?))
            .await?;
        if r.status != 200 {
            peek_end = json!({ "position": n, "status": r.status, "body": preview(&r.body) });
            break;
        }
        let mut v = entry_values(&r.headers, &r.body)?;
        v["peekPosition"] = json!(n);
        peek_entries.push(v);
    }
    tokio::time::sleep(Duration::from_secs(1)).await;
    let after = v10b_cursor(s, name).await?;
    let subs_after = s.json(format!("{}/subscriptions", s.path(name)?)).await?;
    let cursor_unchanged = cursor_key(&before) == cursor_key(&after);
    if !cursor_unchanged {
        integrity.push("peek on existing biz moved the cursor".into());
    }
    if subs_before != subs_after {
        integrity.push(format!("subscriptions changed across peek: {subs_before} -> {subs_after}"));
    }
    let peek = i_set(&peek_entries);
    let peek_positions: Vec<String> = peek_entries
        .iter()
        .map(|e| e["messageId"].as_str().unwrap_or("").to_string())
        .collect();
    let predicted_positions: Vec<String> = predicted_entries
        .iter()
        .map(|e| e["messageId"].as_str().unwrap_or("").to_string())
        .collect();

    // 6. Broker-side message-level truth (mutates biz; after all REST reads).
    let java = v10b_java_consume(s, name).await;
    let java_set: BTreeSet<u32> = java["received"]
        .as_array()
        .map(|a| a.iter().filter_map(|v| v.as_u64().map(|x| x as u32)).collect())
        .unwrap_or_default();
    let java_count = java["received"].as_array().map(|a| a.len()).unwrap_or(0);
    let broker_tracks_batch_acks = java_set == expected && java_count == expected.len();
    if java.get("error").is_some() || java_count == 0 {
        integrity.push(format!("java consumer ground truth unavailable: {java}"));
    }
    let cursor_after_java = v10b_cursor(s, name).await.unwrap_or(Value::Null);

    // 7. Verdict.
    let partial: BTreeSet<u32> = V10B_PARTIAL.iter().copied().collect();
    let extra_pred: BTreeSet<u32> = predicted.difference(&expected).copied().collect();
    let missing_pred: BTreeSet<u32> = expected.difference(&predicted).copied().collect();
    let extra_peek: BTreeSet<u32> = peek.difference(&expected).copied().collect();
    let missing_peek: BTreeSet<u32> = expected.difference(&peek).copied().collect();
    let entry_level_match = predicted_positions == peek_positions;
    let verdict = if !missing_pred.is_empty() || !integrity.is_empty() {
        "blocked"
    } else if extra_pred.is_empty() {
        "confirmed"
    } else if extra_pred.is_subset(&partial) && entry_level_match && broker_tracks_batch_acks {
        "constrained"
    } else {
        "blocked"
    };
    evidence(
        "V10b",
        json!({
            "layout": { "unbatched": V10B_UNBATCHED, "batched": V10B_BATCHED, "batchSize": V10B_BATCH, "ids": ids },
            "acks": { "individual": V10B_INDIVIDUAL, "batchIndex": sent_ack_sets,
                      "wholeEntryOf": V10B_WHOLE_ENTRY_OF, "ackedMessages": acked },
            "cursor": cursor, "cursorFields": cursor_fields,
            "parsed": { "markDelete": md_str, "ranges": ranges.iter().map(|(a, b)| format!("({}:{}..{}:{}]", a.0, a.1, b.0, b.1)).collect::<Vec<_>>() },
            "batchKeysExposed": exposed, "batchKeysSearchedIn": searched,
            "internalStatsMetadataCursorBiz": with_meta["cursors"]["biz"].clone(),
            "statsBiz": topic_stats["subscriptions"]["biz"].clone(),
            "statsPreciseBiz": precise["subscriptions"]["biz"].clone(),
            "internalStatsLedgers": stats["ledgers"].clone(),
            "allPositions": all_positions.iter().map(|p| format!("{}:{}", p.0, p.1)).collect::<Vec<_>>(),
            "skippedByCursor": skipped,
            "predictedEntries": predicted_entries,
            "peekEntries": peek_entries, "peekEnd": peek_end,
            "peekCursorBefore": before, "peekCursorAfter": after, "peekCursorUnchanged": cursor_unchanged,
            "subsBefore": subs_before, "subsAfter": subs_after,
            "sets": {
                "expectedFromAckPattern": expected, "predictedFromCursor": predicted, "peek": peek,
                "predictedExtra": extra_pred, "predictedMissing": missing_pred,
                "peekExtra": extra_peek, "peekMissing": missing_peek,
                "predictedEntryIds": predicted_positions, "peekEntryIds": peek_positions,
                "entryLevelMatch": entry_level_match,
            },
            "javaConsumer": java, "javaReceivedSet": java_set,
            "brokerTracksBatchIndexAcks": broker_tracks_batch_acks,
            "cursorAfterJavaConsume": cursor_after_java,
            "verdict": verdict,
            "integrity": integrity,
        }),
    );
    if !integrity.is_empty() {
        return Err(format!("V10b probe integrity: {integrity:?}"));
    }
    // Review M7: the verdict itself must not be `blocked`, and the prediction must never miss.
    if !missing_pred.is_empty() {
        return Err(format!("V10b prediction missed unacked messages: {missing_pred:?}"));
    }
    if verdict == "blocked" {
        return Err("V10b verdict blocked".into());
    }
    Ok(())
}

/// Offline: the V10b range parser and entry rule, on the exact string shape
/// Pulsar 4.2.4 returned in the live run.
#[test]
fn v10b_range_parser_offline() {
    let r = parse_deleted_ranges(
        "[(6428:11..6428:13],(6428:14..6428:15],(6428:19..6428:24],(6428:31..6428:32]]",
    )
    .unwrap();
    assert_eq!(r.len(), 4);
    assert_eq!(r[0], ((6428, 11), (6428, 13)));
    assert!(parse_deleted_ranges("[]").unwrap().is_empty());
    assert!(parse_deleted_ranges("garbage").is_err());
    assert!(parse_deleted_ranges("[(1:5..1:5]]").is_err());
    let md = (6428, 9);
    let unacked: Vec<i64> = (0..33)
        .filter(|e| entry_unacked((6428, *e), md, &r))
        .collect();
    assert_eq!(unacked, vec![10, 11, 14, 16, 17, 18, 19, 25, 26, 27, 28, 29, 30, 31]);
    // Cross-ledger range: open start, closed end.
    let x = parse_deleted_ranges("[(7:9..8:2]]").unwrap();
    assert!(entry_unacked((7, 9), (7, 0), &x));
    assert!(!entry_unacked((8, 0), (7, 0), &x));
    assert!(!entry_unacked((8, 2), (7, 0), &x));
    assert!(entry_unacked((8, 3), (7, 0), &x));
    assert!(!entry_unacked((7, 0), (7, 0), &x));
}

/// Offline: the Rust scratch guard (final review M8). Mirrors the Node guard
/// tests in `tests/broker-console-p0-harness.test.mjs`.
#[test]
fn scratch_guard_offline() {
    let ns = "public/penguin-p0-rs-v11-1-2";
    let ok = [
        format!("{ADMIN}/admin/v2/namespaces/{ns}"),
        format!("{ADMIN}/admin/v2/namespaces/{ns}?force=true"),
        format!("{ADMIN}/admin/v2/persistent/{ns}"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/t/stats?getPreciseBacklog=false"),
        format!("{ADMIN}/admin/v2/non-persistent/{ns}/t"),
    ];
    for u in &ok {
        assert!(scratch_guard(ns, u).is_ok(), "should pass: {u}");
    }
    let bad = [
        // Segment boundary: a longer namespace that merely shares the prefix.
        format!("{ADMIN}/admin/v2/namespaces/{ns}3"),
        format!("{ADMIN}/admin/v2/persistent/{ns}3/t"),
        format!("{ADMIN}/admin/v2/persistent/{ns}-x/t"),
        // Business namespaces and other origins.
        format!("{ADMIN}/admin/v2/persistent/public/default/t/stats"),
        format!("{ADMIN}/admin/v2/namespaces/public"),
        format!("http://evil:8080/admin/v2/persistent/{ns}/t"),
        format!("{ADMIN}/admin/v3/persistent/{ns}/t"),
        format!("{ADMIN}/admin/v2/schemas/{ns}/t/schema"),
        // Dot segments, encoding, empty segments and special characters.
        format!("{ADMIN}/admin/v2/persistent/{ns}/../../default/t"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/./t"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/%2e%2e/t"),
        format!("{ADMIN}/admin/v2/persistent/{ns}//t"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/t#frag"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/t;x"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/t\\x"),
        format!("{ADMIN}/admin/v2/persistent/{ns}/t\nx"),
        String::new(),
    ];
    for u in &bad {
        assert!(scratch_guard(ns, u).is_err(), "should be refused: {u:?}");
    }
}

/// Offline: `DOCKER_HOST` comes from the environment when set, otherwise from
/// `$HOME` (final review M9).
#[test]
fn docker_host_offline() {
    assert_eq!(
        docker_host_from(Some("unix:///run/docker.sock".into()), Some("/home/a".into())),
        "unix:///run/docker.sock"
    );
    assert_eq!(
        docker_host_from(None, Some("/home/a".into())),
        "unix:///home/a/.colima/default/docker.sock"
    );
    assert_eq!(
        docker_host_from(Some(String::new()), Some("/home/b".into())),
        "unix:///home/b/.colima/default/docker.sock"
    );
}

/// The vendored client builds a Reader only with caps, on a client that cannot create a topic
/// (its PATCHES.md). Generous for evidence: frames up to 8 MiB.
const EVIDENCE_READER_FRAMES: pulsar::ConnectionLimits = pulsar::ConnectionLimits {
    max_partitions: 16,
    max_frame_bytes: 8 * 1024 * 1024,
};

fn capped_reader(options: pulsar::ConsumerOptions) -> pulsar::ConsumerOptions {
    const MIB: usize = 1024 * 1024;
    pulsar::ConsumerOptions {
        limits: Some(pulsar::consumer::ReceiveLimits {
            flow_credit: 16,
            max_ingress_bytes: 16 * 8 * MIB,
            max_queue_messages: 64,
            max_queue_bytes: 8 * MIB,
            max_batch_messages: 1000,
            max_decompressed_bytes: 8 * MIB,
            decoder: std::sync::Arc::new(
                penguin_lib::broker::adapters::pulsar::decompress::CappedDecoder,
            ),
            reconnect: pulsar::consumer::ReconnectPolicy {
                max_attempts: 0,
                min_backoff: std::time::Duration::ZERO,
                max_backoff: std::time::Duration::ZERO,
                stable_after: std::time::Duration::ZERO,
            },
        }),
        ..options
    }
}
