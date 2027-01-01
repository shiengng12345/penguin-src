//! What Vault, Argo CD and Jenkins share: one HTTP client, address and path checks, and one way of
//! turning a failure into the bridge's error shape (`BridgeError`), so the UI and the AI read the same
//! sentence. Plain `http://` intranet addresses are the normal case (they sit behind the company SASE).
//! Nothing here ever puts a credential or a secret value into an error.
pub mod creds;
#[cfg(test)]
pub mod mock;
#[cfg(test)]
mod retry_tests;

use std::sync::{Mutex, OnceLock};
use std::time::{Duration, SystemTime};

use serde_json::Value;
use url::Url;

use crate::ai_bridge::BridgeError;

/// Answers bigger than this are refused (a list of every app, a long console chunk fit easily).
pub const MAX_BODY: usize = 16 * 1024 * 1024;

/// A kept-alive connection is not used again once its client has gone this long unused, by the wall clock.
pub const IDLE: Duration = Duration::from_secs(30);

/// How every Ops client is made (Grafana's adds the company CA).
pub fn builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(6))
        .timeout(Duration::from_secs(60))
        // A redirect could carry a credential header to another host: never follow one.
        .redirect(reqwest::redirect::Policy::none())
        // SASE is a VPN, not a proxy: an inherited proxy setting would only send the call elsewhere.
        .no_proxy()
        .pool_idle_timeout(IDLE)
}

/// The client Vault, Argo CD, Jenkins and SLS share: its kept-alive connections save a handshake a call.
pub fn client() -> reqwest::Client {
    static KEPT: Mutex<Option<((), reqwest::Client, SystemTime)>> = Mutex::new(None);
    kept(&KEPT, (), SystemTime::now(), || builder().build()).expect("ops http client")
}

/// What `slot` keeps for `key`, or a new one from `build` when the key changed or it was last handed out `IDLE` or
/// more ago by the wall clock. A new client starts with no kept-alive connection. The wall clock because the pool's
/// own idle timer runs on `Instant`, which stops while the Mac sleeps: after a night's sleep it still offers the
/// connections the sleep and the VPN reconnect killed. (A `now` behind the last use, two calls racing to the lock or the
/// clock set back, is no gap.)
pub fn kept<K: PartialEq, T: Clone, E>(slot: &Mutex<Option<(K, T, SystemTime)>>, key: K, now: SystemTime, build: impl FnOnce() -> Result<T, E>) -> Result<T, E> {
    let mut slot = slot.lock().unwrap_or_else(|e| e.into_inner());
    let value = match slot.take() {
        Some((k, value, used)) if k == key && now.duration_since(used).map_or(true, |gap| gap < IDLE) => value,
        _ => build()?,
    };
    *slot = Some((key, value.clone(), now));
    Ok(value)
}

/// Sends `request`. A GET or HEAD whose connection failed (a kept one the network dropped meanwhile, or one that could
/// not be made) goes once more, on a new connection. Nothing else is ever sent twice: a POST, PUT or DELETE may have
/// been carried out before its connection broke. A timeout is not a failed connection (the server may still be on it),
/// nor is an answer that is not HTTP (the server answered). A connection closed after the request with no answer at all
/// counts as failed: hyper cannot tell it from a kept one the server had already closed, so that GET may be seen twice.
pub async fn send(request: reqwest::RequestBuilder) -> Result<reqwest::Response, reqwest::Error> {
    send_paced(request, async {}).await
}

/// `send` whose one retry first waits for `turn`: a paced read takes a turn for every send (PLAN D16b).
pub async fn send_paced(request: reqwest::RequestBuilder, turn: impl std::future::Future<Output = ()>) -> Result<reqwest::Response, reqwest::Error> {
    static FRESH: OnceLock<reqwest::Client> = OnceLock::new();
    send_on(request, FRESH.get_or_init(|| builder().pool_max_idle_per_host(0).build().expect("ops http client")), turn).await
}

/// `send`, its one retry through `fresh` (a client made like the request's own that keeps no connection) after `turn`.
pub async fn send_on(request: reqwest::RequestBuilder, fresh: &reqwest::Client, turn: impl std::future::Future<Output = ()>) -> Result<reqwest::Response, reqwest::Error> {
    let (client, request) = request.build_split();
    let request = request?;
    let again = if matches!(*request.method(), reqwest::Method::GET | reqwest::Method::HEAD) { request.try_clone() } else { None };
    match (client.execute(request).await, again) {
        // What hyper reports while sending: no connection could be made, or it broke before any answer.
        (Err(error), Some(again)) if error.is_request() && !error.is_timeout() && !garbled(&error) => {
            turn.await;
            fresh.execute(again).await
        }
        (result, _) => result,
    }
}

/// An answer came, but not in HTTP: hyper could not read it.
// shortcut: hyper's parse error is known by its Debug text (hyper is no direct dependency), use hyper::Error::is_parse if it becomes one.
fn garbled(error: &reqwest::Error) -> bool {
    std::iter::successors(std::error::Error::source(error), |e| e.source()).any(|e| format!("{e:?}").starts_with("hyper::Error(Parse("))
}

/// A configured address, checked again here (it is used to send a credential).
pub fn base_url(what: &str, raw: &str) -> Result<Url, BridgeError> {
    let checked = crate::sites::validate_url(what, Some(raw)).map_err(BridgeError::invalid)?;
    let Some(checked) = checked else { return Err(not_configured(what, what)) };
    Url::parse(&checked).map_err(|_| BridgeError::invalid(format!("{what} is not a valid address")))
}

/// `base` + each segment, every segment percent-encoded (a `/` inside one stays inside it).
pub fn join(base: &Url, segments: &[&str]) -> Url {
    let mut url = base.clone();
    {
        let mut path = url.path_segments_mut().expect("http(s) addresses have a path");
        path.pop_if_empty();
        path.extend(segments);
    }
    url
}

/// A path the user or the AI typed: `a/b/c`, no empty, `.` or `..` part, no control character.
pub fn path_segments(what: &str, path: &str, allow_empty: bool) -> Result<Vec<String>, BridgeError> {
    let trimmed = path.trim().trim_matches('/');
    if trimmed.is_empty() {
        return if allow_empty { Ok(Vec::new()) } else { Err(BridgeError::invalid(format!("{what} is empty"))) };
    }
    if trimmed.len() > 1024 {
        return Err(BridgeError::invalid(format!("{what} is too long")));
    }
    let parts: Vec<String> = trimmed.split('/').map(str::to_owned).collect();
    for part in &parts {
        if part.is_empty() || part == "." || part == ".." || part.chars().any(char::is_control) {
            return Err(BridgeError::invalid(format!("{what} has an empty, '.' or '..' part, or a control character")));
        }
    }
    Ok(parts)
}

/// `what_zh` and `what_en` name the missing address, one for each language's sentence.
pub fn not_configured(what_zh: &str, what_en: &str) -> BridgeError {
    BridgeError::new(
        "NOT_CONFIGURED",
        format!("还没有填{what_zh}，请到 设置 › 连接与凭据 填写"),
        format!("{what_en} is not set; add it in Settings › Connections and credentials"),
        false,
    )
}

pub fn no_credentials(what: &str) -> BridgeError {
    BridgeError::new(
        "NO_CREDENTIALS",
        format!("还没有填{what}的凭据，请到 设置 › 连接与凭据 填写"),
        format!("No credentials for {what}; add them in Settings › Connections and credentials"),
        false,
    )
}

/// The request never got an answer: the network or the host (the app gate closed is said as such).
pub fn send_error(system: &str, url: &Url, error: &reqwest::Error) -> BridgeError {
    let host = url.host_str().unwrap_or("?");
    if !crate::sase_gate::is_open() {
        return BridgeError::gate_blocked();
    }
    if error.is_timeout() || error.is_connect() {
        return BridgeError::new(
            "UNREACHABLE",
            format!("连不上 {system}（{host}）：请确认连着公司网络（SASE、WireGuard 都行）后重试"),
            format!("Cannot reach {system} ({host}): check you are on the company network (SASE or WireGuard), then retry"),
            true,
        );
    }
    BridgeError::new(
        "UNREACHABLE",
        format!("{system}（{host}）没有正常应答，请稍后重试"),
        format!("{system} ({host}) did not answer properly; retry later"),
        true,
    )
}

/// A short, scrubbed piece of an error answer (servers put their reason there).
pub fn reason_of(body: &str) -> String {
    let from_json = serde_json::from_str::<Value>(body).ok().and_then(|v| {
        if let Some(errors) = v.get("errors").and_then(Value::as_array) {
            let joined: Vec<&str> = errors.iter().filter_map(Value::as_str).collect();
            if !joined.is_empty() {
                return Some(joined.join("; "));
            }
        }
        v.get("message").or_else(|| v.get("error")).and_then(Value::as_str).map(str::to_owned)
    });
    let text = from_json.unwrap_or_else(|| {
        // An HTML error page: its title is the reason.
        let lower = body.to_ascii_lowercase();
        match (lower.find("<title>"), lower.find("</title>")) {
            (Some(a), Some(b)) if b > a => body[a + 7..b].trim().to_owned(),
            _ => body.trim().to_owned(),
        }
    });
    let short: String = text.chars().take(300).collect();
    crate::ai_bridge::redact::scrub_text(&short)
}

/// An HTTP status other than success, in the bridge's words.
pub fn status_error(system: &str, status: u16, body: &str) -> BridgeError {
    let reason = reason_of(body);
    let detail = if reason.is_empty() { String::new() } else { format!("：{reason}") };
    let detail_en = if reason.is_empty() { String::new() } else { format!(": {reason}") };
    match status {
        401 => BridgeError::new(
            "CREDENTIALS_REJECTED",
            format!("{system} 拒绝了凭据（过期或填错），请到 设置 › 连接与凭据 重新填写{detail}"),
            format!("{system} rejected the credentials (expired or wrong); update them in Settings › Connections and credentials{detail_en}"),
            false,
        ),
        403 => BridgeError::new(
            "FORBIDDEN",
            format!("{system} 拒绝了这次操作：凭据没有这个权限，或已经失效{detail}"),
            format!("{system} refused this operation: the credentials lack this permission or are no longer valid{detail_en}"),
            false,
        ),
        404 => BridgeError::new("NOT_FOUND", format!("{system} 里没有这个对象{detail}"), format!("Not found in {system}{detail_en}"), false),
        409 => BridgeError::new("CONFLICT", format!("{system} 报告冲突{detail}"), format!("{system} reported a conflict{detail_en}"), false),
        500..=599 => BridgeError::new(
            "SERVER_ERROR",
            format!("{system} 出错了（HTTP {status}）{detail}"),
            format!("{system} failed (HTTP {status}){detail_en}"),
            true,
        ),
        _ => BridgeError::new(
            "FAILED",
            format!("{system} 返回 HTTP {status}{detail}"),
            format!("{system} answered HTTP {status}{detail_en}"),
            false,
        ),
    }
}

pub fn bad_response(system: &str, what: &str) -> BridgeError {
    BridgeError::new(
        "BAD_RESPONSE",
        format!("{system} 的回答看不懂（{what}）"),
        format!("{system} answered in an unexpected shape ({what})"),
        false,
    )
}

/// The word `sites::record_status` keeps for an address after a call.
pub fn status_word(result: &Result<(), &BridgeError>) -> &'static str {
    match result {
        Ok(()) => "ok",
        Err(e) => match e.code.as_str() {
            "CREDENTIALS_REJECTED" | "FORBIDDEN" | "NO_CREDENTIALS" | "PLATFORM_TOKEN_REJECTED" | "PLATFORM_TOKEN_EXPIRED" => "credentials_rejected",
            "UNREACHABLE" | "NETWORK_DOWN" => "unreachable",
            _ => "error",
        },
    }
}

/// The body as text, refused past `MAX_BODY`.
pub async fn body_text(system: &str, response: reqwest::Response) -> Result<String, BridgeError> {
    body_text_max(system, response, MAX_BODY).await
}

/// The body as text, refused past `max` bytes (read no further).
pub async fn body_text_max(system: &str, mut response: reqwest::Response, max: usize) -> Result<String, BridgeError> {
    let mut bytes: Vec<u8> = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                if bytes.len() + chunk.len() > max {
                    return Err(BridgeError::new("TOO_LARGE", format!("{system} 的回答太大"), format!("{system}'s answer is too large"), false));
                }
                bytes.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(_) => return Err(bad_response(system, "the answer was cut off")),
        }
    }
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// Success: the JSON body (empty body is `null`). Otherwise the status as an error.
pub async fn json_or_error(system: &str, response: reqwest::Response) -> Result<Value, BridgeError> {
    let status = response.status().as_u16();
    json_of(system, status, &body_text(system, response).await?)
}

/// `json_or_error` of an answer already read.
pub fn json_of(system: &str, status: u16, text: &str) -> Result<Value, BridgeError> {
    if !(200..300).contains(&status) {
        return Err(status_error(system, status, text));
    }
    if text.trim().is_empty() {
        return Ok(Value::Null);
    }
    serde_json::from_str(text).map_err(|_| bad_response(system, "not JSON"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn paths_refuse_traversal_and_control_characters() {
        assert_eq!(path_segments("path", "/auth/uat/", false).unwrap(), vec!["auth", "uat"]);
        assert!(path_segments("path", "auth/../x", false).is_err());
        assert!(path_segments("path", "auth//x", false).is_err());
        assert!(path_segments("path", "a\u{0}b", false).is_err());
        assert!(path_segments("path", "", false).is_err());
        assert!(path_segments("path", "", true).unwrap().is_empty());
    }

    #[test]
    fn join_encodes_each_segment_and_keeps_a_base_prefix() {
        let base = Url::parse("http://jenkins.example.invalid/ci").unwrap();
        assert_eq!(join(&base, &["job", "a b", "job", "x?y#z"]).as_str(), "http://jenkins.example.invalid/ci/job/a%20b/job/x%3Fy%23z");
        let root = Url::parse("http://vault.example.invalid").unwrap();
        assert_eq!(join(&root, &["v1", "kv", "data", "a"]).as_str(), "http://vault.example.invalid/v1/kv/data/a");
    }

    #[test]
    fn base_url_refuses_credentials_in_the_address_and_other_schemes() {
        assert!(base_url("Vault", "http://user:pw@vault.example.invalid").is_err());
        assert!(base_url("Vault", "file:///etc/passwd").is_err());
        assert_eq!(base_url("Vault", "").unwrap_err().code, "NOT_CONFIGURED");
        assert!(base_url("Vault", "http://vault.example.invalid/").is_ok());
    }

    #[test]
    fn error_reasons_are_short_and_scrubbed() {
        let body = r#"{"errors":["permission denied","token hvs.AAAAAAAAAAAAAAAAAAAAAAAA is bad"]}"#;
        let reason = reason_of(body);
        assert!(reason.contains("permission denied"));
        assert!(!reason.contains("hvs.AAAA"), "{reason}");
        assert_eq!(status_error("Vault", 401, body).code, "CREDENTIALS_REJECTED");
        assert_eq!(status_error("Vault", 503, "").code, "SERVER_ERROR");
        assert_eq!(reason_of("<html><title>Error 404 Not Found</title></html>"), "Error 404 Not Found");
    }

    #[test]
    fn status_words_match_the_sites_table() {
        for word in [
            status_word(&Ok(())),
            status_word(&Err(&BridgeError::new("CREDENTIALS_REJECTED", "", "", false))),
            status_word(&Err(&BridgeError::new("NETWORK_DOWN", "", "", false))),
            status_word(&Err(&BridgeError::new("UNREACHABLE", "", "", false))),
            status_word(&Err(&BridgeError::new("NOT_FOUND", "", "", false))),
        ] {
            assert!(crate::sites::STATUSES.contains(&word), "{word}");
        }
    }
}
