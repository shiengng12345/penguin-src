//! Run-scoped scratch namespace for the Phase 1 live tests, guarded like
//! `scratch_guard` in `tests/broker_console_p0.rs`: every Admin URL a test
//! sends itself must be `{ADMIN}/admin/v2/{persistent|non-persistent|namespaces}/{ns}`
//! followed by `/`, `?` or the end, with no dot segment, percent-encoding,
//! backslash, `#`, `;` or control character, and `{ns}` itself must be
//! exactly `public/penguin-p1-rs-<tag>-<pid>-<ms>`. Local Pulsar holds real
//! business topics; nothing here may touch them. Every request the scratch
//! sends is logged; cleanup is panic-safe and verified.
use futures::FutureExt;
use std::panic::AssertUnwindSafe;
use std::sync::Mutex;
use std::time::Duration;

pub const ADMIN: &str = "http://localhost:8080";
pub const BROKER: &str = "pulsar://localhost:6650";
const PREFIX: &str = "public/penguin-p1-rs-";

/// `public/penguin-p1-rs-<tag>-<pid>-<ms>`: an ASCII-alphanumeric tag and
/// two decimal numbers, nothing else (no further `-` or `/` segment).
pub fn is_scratch_namespace(ns: &str) -> bool {
    let Some(rest) = ns.strip_prefix(PREFIX) else {
        return false;
    };
    let parts: Vec<&str> = rest.split('-').collect();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    parts.len() == 3
        && !parts[0].is_empty()
        && parts[0].bytes().all(|b| b.is_ascii_alphanumeric())
        && digits(parts[1])
        && digits(parts[2])
}

pub fn scratch_guard(ns: &str, url: &str) -> Result<(), String> {
    if !is_scratch_namespace(ns) {
        return Err(format!(
            "scratch guard: {ns} is not a run-scoped scratch namespace"
        ));
    }
    if url
        .chars()
        .any(|c| c.is_control() || c == '\\' || c == '#' || c == ';')
    {
        return Err(format!("scratch guard: forbidden character in {url:?}"));
    }
    let scoped = ["persistent", "non-persistent", "namespaces"]
        .iter()
        .any(|kind| {
            let prefix = format!("{ADMIN}/admin/v2/{kind}/{ns}");
            url.strip_prefix(&prefix).is_some_and(|rest| {
                rest.is_empty() || rest.starts_with('/') || rest.starts_with('?')
            })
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
    if path.contains('%')
        || segments
            .iter()
            .any(|s| s.is_empty() || *s == "." || *s == "..")
    {
        return Err(format!("scratch guard: suspicious path {url}"));
    }
    Ok(())
}

fn valid_topic_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

pub struct Scratch {
    pub ns: String,
    http: reqwest::Client,
    log: Mutex<Vec<String>>,
}

impl Scratch {
    pub async fn new(tag: &str) -> Scratch {
        let ns = format!(
            "{PREFIX}{tag}-{}-{}",
            std::process::id(),
            chrono::Utc::now().timestamp_millis()
        );
        assert!(is_scratch_namespace(&ns), "bad scratch namespace {ns}");
        let http = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(30))
            .build()
            .expect("http client");
        let scratch = Scratch {
            ns,
            http,
            log: Mutex::new(Vec::new()),
        };
        let url = scratch.ns_url();
        scratch_guard(&scratch.ns, &url).expect("namespace URL");
        let status = scratch
            .http
            .put(&url)
            .send()
            .await
            .expect("create scratch namespace")
            .status()
            .as_u16();
        scratch.record("PUT", &url, status);
        // Nothing to clean up if this fails: the namespace was not created.
        assert_eq!(status, 204, "create scratch namespace {}", scratch.ns);
        scratch
    }
    pub fn tenant(&self) -> &str {
        "public"
    }
    pub fn namespace(&self) -> String {
        self.ns.trim_start_matches("public/").to_string()
    }
    fn ns_url(&self) -> String {
        format!("{ADMIN}/admin/v2/namespaces/{}", self.ns)
    }
    /// Binary-protocol URI of a scratch topic (producers only ever get this).
    pub fn topic_uri(&self, name: &str) -> String {
        assert!(
            valid_topic_name(name),
            "scratch guard: bad topic name {name:?}"
        );
        format!("persistent://{}/{name}", self.ns)
    }
    pub fn path(&self, name: &str) -> Result<String, String> {
        if !valid_topic_name(name) {
            return Err(format!("scratch guard: bad topic name {name:?}"));
        }
        Ok(format!("{ADMIN}/admin/v2/persistent/{}/{name}", self.ns))
    }
    fn record(&self, method: &str, url: &str, status: u16) {
        self.log
            .lock()
            .expect("log")
            .push(format!("{method} {url} -> {status}"));
    }
    /// Every request this scratch sent itself, as "METHOD url -> status".
    pub fn requests(&self) -> Vec<String> {
        self.log.lock().expect("log").clone()
    }
    async fn send(
        &self,
        method: reqwest::Method,
        url: String,
        body: Option<&str>,
    ) -> Result<u16, String> {
        scratch_guard(&self.ns, &url)?;
        let mut request = self.http.request(method.clone(), &url);
        if let Some(body) = body {
            request = request
                .header("Content-Type", "application/json")
                .body(body.to_string());
        }
        let status = request
            .send()
            .await
            .map_err(|e| format!("{method} {url}: {e}"))?
            .status()
            .as_u16();
        self.record(method.as_str(), &url, status);
        Ok(status)
    }
    /// A guarded GET the test sends itself (never through the product proxy).
    pub async fn get(&self, url: String) -> Result<u16, String> {
        self.send(reqwest::Method::GET, url, None).await
    }
    pub async fn put(&self, url: String) -> Result<u16, String> {
        self.send(reqwest::Method::PUT, url, None).await
    }
    pub async fn put_json(&self, url: String, body: &str) -> Result<u16, String> {
        self.send(reqwest::Method::PUT, url, Some(body)).await
    }
    async fn delete(&self, url: String) -> Result<u16, String> {
        self.send(reqwest::Method::DELETE, url, None).await
    }
    async fn list(&self, url: String) -> Result<Vec<String>, String> {
        scratch_guard(&self.ns, &url)?;
        let response = self
            .http
            .get(&url)
            .send()
            .await
            .map_err(|e| format!("GET {url}: {e}"))?;
        self.record("GET", &url, response.status().as_u16());
        let names: Vec<String> = response.json().await.map_err(|e| e.to_string())?;
        Ok(names
            .into_iter()
            .map(|n| n.rsplit('/').next().unwrap_or(&n).to_string())
            .collect())
    }
    /// The one read outside the namespace: `GET namespaces/public`.
    async fn listed(&self) -> Result<bool, String> {
        let namespaces: Vec<String> = self
            .http
            .get(format!("{ADMIN}/admin/v2/namespaces/public"))
            .send()
            .await
            .map_err(|e| e.to_string())?
            .json()
            .await
            .map_err(|e| e.to_string())?;
        Ok(namespaces.contains(&self.ns))
    }
    /// The broker has `forceDeleteNamespaceAllowed=false`: delete every topic
    /// (partitioned parents via `/partitions?force=true`), then the empty
    /// namespace without force, then verify it is no longer listed. Up to
    /// three passes; errors are collected, never returned early.
    pub async fn cleanup(&self) -> Result<(), String> {
        let mut errors = Vec::new();
        for attempt in 0..3 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_secs(2)).await;
            }
            for kind in ["persistent", "non-persistent"] {
                let base = format!("{ADMIN}/admin/v2/{kind}/{}", self.ns);
                let parents = match self.list(format!("{base}/partitioned")).await {
                    Ok(parents) => parents,
                    Err(e) => {
                        errors.push(format!("attempt {attempt}: {e}"));
                        Vec::new()
                    }
                };
                for parent in &parents {
                    match self
                        .delete(format!("{base}/{parent}/partitions?force=true"))
                        .await
                    {
                        Ok(204 | 404) => {}
                        Ok(status) => {
                            errors.push(format!("attempt {attempt}: {parent}: HTTP {status}"))
                        }
                        Err(e) => errors.push(format!("attempt {attempt}: {e}")),
                    }
                }
                let topics = match self.list(base.clone()).await {
                    Ok(topics) => topics,
                    Err(e) => {
                        errors.push(format!("attempt {attempt}: {e}"));
                        Vec::new()
                    }
                };
                for topic in topics {
                    let child = topic.rsplit_once("-partition-").is_some_and(|(p, d)| {
                        parents.iter().any(|x| x == p) && d.bytes().all(|b| b.is_ascii_digit())
                    });
                    if child {
                        continue;
                    }
                    match self.delete(format!("{base}/{topic}?force=true")).await {
                        Ok(204 | 404) => {}
                        Ok(status) => {
                            errors.push(format!("attempt {attempt}: {topic}: HTTP {status}"))
                        }
                        Err(e) => errors.push(format!("attempt {attempt}: {e}")),
                    }
                }
            }
            match self.delete(self.ns_url()).await {
                Ok(204 | 404) => {}
                Ok(status) => errors.push(format!("attempt {attempt}: namespace: HTTP {status}")),
                Err(e) => errors.push(format!("attempt {attempt}: {e}")),
            }
            match self.listed().await {
                Ok(false) => return Ok(()),
                Ok(true) => {}
                Err(e) => errors.push(format!("attempt {attempt}: verify: {e}")),
            }
        }
        Err(format!(
            "{} still listed after cleanup: {errors:?}",
            self.ns
        ))
    }
}

/// Runs `body` in a fresh scratch namespace: `catch_unwind` around the body,
/// then cleanup always, then the original panic or error resurfaces (a
/// cleanup failure is surfaced too). Prints the scratch's own request log.
pub async fn with_scratch<F>(tag: &str, body: F)
where
    F: for<'a> FnOnce(&'a Scratch) -> futures::future::BoxFuture<'a, Result<(), String>>,
{
    let scratch = Scratch::new(tag).await;
    let outcome = AssertUnwindSafe(body(&scratch)).catch_unwind().await;
    let cleanup = scratch.cleanup().await;
    println!(
        "P1-SCRATCH-REQUESTS {tag} {}",
        serde_json::json!(scratch.requests())
    );
    println!("P1-CLEANUP {tag} {} {cleanup:?}", scratch.ns);
    match outcome {
        Err(panic) => {
            eprintln!("{tag}: body panicked; cleanup: {cleanup:?}");
            std::panic::resume_unwind(panic)
        }
        Ok(Err(error)) => panic!("{tag}: {error}; cleanup: {cleanup:?}"),
        Ok(Ok(())) => cleanup.unwrap_or_else(|e| panic!("{tag} cleanup: {e}")),
    }
}

/// Whether a product request may reach the broker: any GET, or a write to a
/// topic inside the scratch namespace `ns` (which must itself be scratch).
pub fn request_stays_in(ns: &str, method: &str, target: &str) -> bool {
    if !is_scratch_namespace(ns) {
        return false;
    }
    if method == "GET" {
        return true;
    }
    let path = target.split('?').next().unwrap_or("");
    !path.contains('%')
        && !path.split('/').any(|s| s == "." || s == "..")
        && ["persistent", "non-persistent"]
            .iter()
            .any(|kind| path.starts_with(&format!("/admin/v2/{kind}/{ns}/")))
}

/// Business-safety audit over a recording proxy log: every non-GET request
/// the product code sent must target a topic in the scratch namespace. The
/// proxy already refuses any other write before forwarding (review m6); the
/// audit stays as the after-the-fact check.
pub fn assert_writes_stay_in(ns: &str, requests: &[String]) {
    assert!(is_scratch_namespace(ns), "{ns} is not a scratch namespace");
    for request in requests {
        let (method, target) = request.split_once(' ').expect("METHOD target");
        assert!(
            request_stays_in(ns, method, target),
            "write outside the scratch namespace: {request}"
        );
    }
}
