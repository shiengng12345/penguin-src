//! Keeps secret values out of the audit log, errors and anything the AI gets
//! back about a refusal. Two tools: `shape` keeps a JSON payload's keys and
//! drops every value; `scrub_text` removes secret-looking runs from free text.
use std::sync::OnceLock;

use regex::Regex;
use serde_json::Value;

const MAX_SHAPE_BYTES: usize = 2048;
pub(crate) const REDACTED: &str = "[redacted]";

/// The payload's structure only: object keys and array lengths, never a value.
/// Text that is not JSON is reduced to its length.
pub(crate) fn shape(payload: &str) -> String {
    let trimmed = payload.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let out = match serde_json::from_str::<Value>(trimmed) {
        Ok(value) => serde_json::to_string(&strip(&value, 0)).unwrap_or_default(),
        Err(_) => format!("<text, {} characters>", trimmed.chars().count()),
    };
    truncate(&out, MAX_SHAPE_BYTES)
}

fn strip(value: &Value, depth: usize) -> Value {
    if depth > 8 {
        return Value::String("…".into());
    }
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .take(64)
                .map(|(k, v)| (scrub_text(k), strip(v, depth + 1)))
                .collect(),
        ),
        Value::Array(items) => {
            let mut out: Vec<Value> = items.iter().take(3).map(|v| strip(v, depth + 1)).collect();
            if items.len() > 3 {
                out.push(Value::String(format!("… {} items", items.len())));
            }
            Value::Array(out)
        }
        Value::Null => Value::Null,
        Value::Bool(_) => Value::String("<bool>".into()),
        Value::Number(_) => Value::String("<number>".into()),
        Value::String(_) => Value::String("<string>".into()),
    }
}

/// A tool call's arguments as the audit row keeps them. A read's arguments keep their values (scrubbed, at most
/// 200 characters each; a secret-sounding key's value never); a write's keep only their shape, because a write may
/// carry the secret it stores (a Vault value, a signing key, a token).
pub(crate) fn audit_args(args: &Value, read: bool) -> String {
    if !read {
        return shape(&args.to_string());
    }
    truncate(&serde_json::to_string(&scrub_values(args, 0)).unwrap_or_default(), MAX_SHAPE_BYTES)
}

/// Every string in `value` scrubbed and a secret-sounding key's value replaced (structure kept).
pub(crate) fn scrub_json(value: &Value) -> Value {
    scrub_values(value, 0)
}

pub(crate) fn secret_key(key: &str) -> bool {
    let key = key.to_ascii_lowercase().replace(['-', '_'], "");
    ["token", "secret", "password", "passwd", "pwd", "apikey", "privatekey", "credential", "cookie", "session", "authorization", "hmac", "signingkey"]
        .iter()
        .any(|w| key.contains(w))
}

fn scrub_values(value: &Value, depth: usize) -> Value {
    if depth > 8 {
        return Value::String("…".into());
    }
    match value {
        Value::Object(map) => Value::Object(
            map.iter()
                .take(64)
                .map(|(k, v)| {
                    let v = if secret_key(k) && !v.is_null() { Value::String(REDACTED.into()) } else { scrub_values(v, depth + 1) };
                    (scrub_text(k), v)
                })
                .collect(),
        ),
        Value::Array(items) => {
            let mut out: Vec<Value> = items.iter().take(10).map(|v| scrub_values(v, depth + 1)).collect();
            if items.len() > 10 {
                out.push(Value::String(format!("… {} items", items.len())));
            }
            Value::Array(out)
        }
        Value::String(text) => Value::String(crate::ai_bridge::clean_text(&scrub_all(text), 200, false)),
        other => other.clone(),
    }
}

fn patterns() -> &'static [Regex] {
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        [
            // Authorization schemes.
            r"(?i)\b(bearer|basic|token)\s+[A-Za-z0-9._~+/=\-]{8,}",
            // key=value / "key": "value" with a secret-sounding key.
            r#"(?i)("?[A-Za-z0-9_\-]*(token|secret|password|passwd|pwd|api[_-]?key|private[_-]?key|credential|cookie|session|authorization|hmac[_-]?key|signing[_-]?key)[A-Za-z0-9_\-]*"?\s*[:=]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)"#,
            // JWTs.
            r"\beyJ[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]{5,}\.[A-Za-z0-9_\-]*",
            // Vault tokens.
            r"\b(hvs|hvb|hvr|s)\.[A-Za-z0-9]{16,}",
            // Long hex or base64 runs (keys, digests of keys).
            r"\b[0-9a-fA-F]{32,}\b",
            r"\b[A-Za-z0-9+/]{40,}={0,2}",
            // user:password@ in URLs.
            r"(?i)(https?://)[^/\s:@]+:[^/\s@]+@",
            // Cloud access key IDs (Aliyun LTAI…, AWS AKIA… / ASIA…): too short for the runs above.
            r"\b(LTAI|AKIA|ASIA)[0-9A-Za-z]{12,40}\b",
        ]
        .iter()
        .map(|p| Regex::new(p).expect("redaction pattern"))
        .collect()
    })
}

/// A "key: value" match that is prose, not a credential: the bare word session, a colon and a space, then a plain
/// lowercase word ("Not opened in this session: open …", UAT 2026-11-29). A session id is never a lowercase word.
fn prose(c: &regex::Captures, text: &str) -> bool {
    let key = c[1].trim_end().trim_end_matches(':').trim().trim_matches('"');
    let word = &c[3];
    // A short word with the sentence going on after it (reviewer: a long lowercase id must stay hidden).
    let goes_on = text[c.get(0).map_or(text.len(), |m| m.end())..].starts_with(' ');
    key.eq_ignore_ascii_case("session") && c[1].ends_with(char::is_whitespace) && word.len() <= 8 && word.bytes().all(|b| b.is_ascii_lowercase()) && goes_on
}

/// `key: value` pairs with secret-sounding keys, prose left alone.
fn scrub_pairs(text: &str) -> String {
    patterns()[1].replace_all(text, |c: &regex::Captures| if prose(c, text) { c[0].to_owned() } else { format!("{}{REDACTED}", &c[1]) }).into_owned()
}

/// Whether `text` carries something that reads as a credential: an authorization scheme with its value, a
/// secret-sounding key with a value, a JWT, a Vault token, or user:password@ in an address. The long hex / base64
/// runs `scrub_all` also hides are left out: a trace id is not a secret, and an "open in Penguin" link keeps it.
pub(crate) fn secret_like(text: &str) -> bool {
    let p = patterns();
    p[1].captures_iter(text).any(|c| !prose(&c, text)) || [0, 2, 3, 6].iter().any(|&i| p[i].is_match(text))
}

/// Free text with secret-looking runs replaced, at most 4 KiB.
pub(crate) fn scrub_text(text: &str) -> String {
    truncate(&scrub_all(text), 4096)
}

/// Free text with credentials replaced (authorization schemes, secret-sounding keys, JWTs, Vault tokens,
/// user:password@, cloud key ids), any length. Long hex / base64 runs stay: a trace or request id is evidence.
pub(crate) fn scrub_credentials(text: &str) -> String {
    let p = patterns();
    let mut out = p[0].replace_all(text, |c: &regex::Captures| format!("{} {REDACTED}", &c[1])).into_owned();
    out = scrub_pairs(&out);
    for re in [&p[2], &p[3], &p[7]] {
        out = re.replace_all(&out, REDACTED).into_owned();
    }
    p[6].replace_all(&out, |c: &regex::Captures| format!("{}{REDACTED}@", &c[1])).into_owned()
}

/// Free text with secret-looking runs replaced, any length.
pub(crate) fn scrub_all(text: &str) -> String {
    let p = patterns();
    let mut out = p[0].replace_all(text, |c: &regex::Captures| format!("{} {REDACTED}", &c[1])).into_owned();
    out = scrub_pairs(&out);
    for re in [&p[2], &p[3], &p[4], &p[7]] {
        out = re.replace_all(&out, REDACTED).into_owned();
    }
    // A long base64 run only when it has a digit, `+` or `=`: a word path such as an rpc method
    // (payment.FrontendWithdrawalService/InitiateWithdrawal) is not a key. The regex crate has no lookahead.
    // shortcut: a random 40+ char key with none of them (about 0.03%) stays, upgrade if a real one is seen.
    // shortcut: a 40+ char path with a digit (FrontendWithdrawalServiceV2/InitiateWithdrawal, api/v1/...) is still
    // hidden, upgrade to keeping `/`-joined CamelCase or lowercase word runs if a mangled panel expr is reported.
    out = p[5]
        .replace_all(&out, |c: &regex::Captures| if c[0].bytes().any(|b| b.is_ascii_digit() || b == b'+' || b == b'=') { REDACTED.to_owned() } else { c[0].to_owned() })
        .into_owned();
    p[6].replace_all(&out, |c: &regex::Captures| format!("{}{REDACTED}@", &c[1])).into_owned()
}

/// The values Penguin itself put on a request (a stored secret, a cookie, an environment's token or key), as an
/// answer may echo them: each value, and for "Bearer x" / "Basic x" its credential part too. Short values (under 6
/// characters) are not secrets worth hiding and would mangle ordinary text.
pub(crate) fn known_secrets<'a>(values: impl IntoIterator<Item = &'a str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        let value = value.trim();
        let bare = value.split_once(' ').filter(|(scheme, _)| ["bearer", "basic", "token"].contains(&scheme.to_ascii_lowercase().as_str())).map(|(_, rest)| rest.trim());
        for v in std::iter::once(value).chain(bare) {
            if v.chars().count() >= 6 && !out.iter().any(|o| o == v) {
                out.push(v.to_string());
            }
        }
    }
    // Longest first: a value that contains another is replaced whole.
    out.sort_by_key(|v| std::cmp::Reverse(v.len()));
    out
}

/// Every string (object keys too) in `value` with each known secret replaced by the marker: an upstream that echoes
/// the credential Penguin sent (a debug endpoint, an error page) never hands it to the AI.
pub(crate) fn remove_known(value: &mut Value, secrets: &[String]) {
    if secrets.is_empty() {
        return;
    }
    let clean = |text: &str| remove_known_text(text, secrets);
    match value {
        Value::String(text) => {
            if secrets.iter().any(|s| text.contains(s.as_str())) {
                *text = clean(text);
            } else if let Some(cleaned) = clean_base64(text, secrets) {
                *text = cleaned;
            }
        }
        Value::Array(items) => items.iter_mut().for_each(|v| remove_known(v, secrets)),
        Value::Object(map) => {
            if map.keys().any(|k| secrets.iter().any(|s| k.contains(s.as_str()))) {
                *map = std::mem::take(map).into_iter().map(|(k, v)| (clean(&k), v)).collect();
            }
            map.values_mut().for_each(|v| remove_known(v, secrets));
        }
        _ => {}
    }
}

/// `text` with each known secret replaced by the marker.
pub(crate) fn remove_known_text(text: &str, secrets: &[String]) -> String {
    secrets.iter().fold(text.to_string(), |t, s| if t.contains(s.as_str()) { t.replace(s.as_str(), REDACTED) } else { t })
}

/// An error carrying the request it failed on (a URL with an injected query secret): its messages without them.
pub(crate) fn remove_known_error(mut error: crate::ai_bridge::BridgeError, secrets: &[String]) -> crate::ai_bridge::BridgeError {
    error.message_en = remove_known_text(&error.message_en, secrets);
    error.message_zh = remove_known_text(&error.message_zh, secrets);
    if let Some(details) = error.details.as_deref_mut() {
        remove_known(details, secrets);
    }
    error
}

/// A base64 body (a binary REST or gRPC-Web answer) whose bytes carry a known secret: the same body, re-encoded with
/// the secret's bytes replaced by the marker.
fn clean_base64(text: &str, secrets: &[String]) -> Option<String> {
    use base64::Engine;
    let engine = base64::engine::general_purpose::STANDARD;
    if text.len() < 8 || !text.len().is_multiple_of(4) || !text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'+' || b == b'/' || b == b'=') {
        return None;
    }
    let mut bytes = engine.decode(text).ok()?;
    let mut found = false;
    for secret in secrets {
        let needle = secret.as_bytes();
        while let Some(at) = bytes.windows(needle.len()).position(|w| w == needle) {
            bytes.splice(at..at + needle.len(), REDACTED.bytes());
            found = true;
        }
    }
    found.then(|| engine.encode(bytes))
}

fn truncate(text: &str, max: usize) -> String {
    if text.len() <= max {
        return text.to_string();
    }
    let mut end = max;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &text[..end])
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;
    use serde_json::json;

    #[test]
    fn echoed_known_secrets_are_removed_in_text_keys_and_base64_bodies() {
        let secrets = known_secrets(["Bearer echo-secret-0001", "abc", "cookie-value-77"]);
        assert_eq!(secrets, ["Bearer echo-secret-0001", "echo-secret-0001", "cookie-value-77"], "short values stay, the bare token is added");
        let body = base64::engine::general_purpose::STANDARD.encode(b"\x00\x00\x00\x00\x10you sent echo-secret-0001");
        let mut v = json!({ "headers": [{ "key": "x-echo", "value": "Bearer echo-secret-0001" }], "body": "token=echo-secret-0001;c=cookie-value-77", "raw": body, "echo-secret-0001": 1, "plain": "abc" });
        remove_known(&mut v, &secrets);
        let text = v.to_string();
        assert!(!text.contains("echo-secret-0001") && !text.contains("cookie-value-77"), "{text}");
        let decoded = base64::engine::general_purpose::STANDARD.decode(v["raw"].as_str().unwrap()).unwrap();
        assert!(String::from_utf8_lossy(&decoded).ends_with(&format!("you sent {REDACTED}")));
        assert_eq!(v["plain"], "abc");
        assert_eq!(v["headers"][0]["value"], REDACTED);
    }

    /// UAT 2026-11-29: "Not opened in this session: open persistent://…" came back "…session: [redacted] persistent://…".
    #[test]
    fn a_sentence_about_a_session_is_not_a_session_credential() {
        let text = "Not opened in this session: open persistent://public/default/orders first.";
        assert_eq!(scrub_all(text), text);
        assert_eq!(scrub_credentials(text), text);
        assert!(!secret_like(text));
        for secret in ["session: 9f2c7a1bq", "session=open", "sessionId: abcdef", "Session: \"open\"", "password: open", "session: abcdefghijklmnop rest", "session: open"] {
            assert!(scrub_all(secret).contains(REDACTED), "{secret}");
        }
    }

    #[test]
    fn cloud_access_key_ids_are_hidden_and_rpc_paths_are_not() {
        // Made-up IDs in the real shapes: Aliyun LTAI + 20, AWS AKIA / ASIA + 16.
        for id in ["LTAI5tQx9ZkWm3PbRf7Yc2Dn", "AKIAIOSFODNN7EXAMPLE", "ASIAY34FZKBOKMUTVV7A"] {
            let text = format!("{{\"httpCode\":401,\"errorCode\":\"Unauthorized\",\"errorMessage\":\"AccessKeyId not found: {id}\"}}");
            let out = scrub_all(&text);
            assert!(!out.contains(id) && out.contains("401") && out.contains("Unauthorized"), "{out}");
        }
        let rpc = "* | where rpc like '%/payment.FrontendWithdrawalService/InitiateWithdrawal%'";
        assert_eq!(scrub_all(rpc), rpc, "a long word path with no digit is not a key");
        let key = "Zm9vYmFyYmF6cXV4MTIzNDU2Nzg5MGFiY2RlZmdoaWprbG1ub3A=";
        assert!(!scrub_all(&format!("key {key}")).contains(key), "a base64 run with digits is still hidden");
    }
}
