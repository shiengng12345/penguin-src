//! Lark's side of the sign-in: the device flow, refresh, "who is this", the profile, revoke, and how each answer is
//! read (design §2.8, §6.2, §6.3). No state here. Every request that needs the app id or secret builds its bytes inside
//! `app::with_app`, into buffers wiped after use; reqwest's own copies are not wiped (the named limit, design §4.1).
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::OnceLock;
use std::time::Duration;

use base64::Engine;
use reqwest::header::{HeaderValue, AUTHORIZATION, CONTENT_TYPE};
use serde_json::Value;
use zeroize::Zeroizing;

use super::app;

/// What Penguin asks Lark for: renewal plus the person's own card, read only. One list for the request, the guard
/// and the tests (owner 2026-11-28: no Base scopes, Base is dropped).
pub(crate) const REQUESTED_SCOPES: [&str; 8] = [
    "offline_access",
    "contact:contact.base:readonly",
    "contact:user.base:readonly",
    "contact:user.email:readonly",
    "contact:user.phone:readonly",
    "contact:user.employee:readonly",
    "contact:user.department:readonly",
    "contact:user.department_path:readonly",
];
/// Lark adds this one unasked to every sign-in and refresh (Phase 0, P0-3): accepted, never requested.
pub(crate) const ADDED_BY_LARK: &str = "auth:user.id:read";

const CONTACT_BASE: &str = "contact:contact.base:readonly";
const USER_BASE: &str = "contact:user.base:readonly";
const FORM: &str = "application/x-www-form-urlencoded";
const JSON: &str = "application/json; charset=utf-8";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
const TIMEOUT: Duration = Duration::from_secs(10);
const MAX_TEXT: usize = 200;
const AVATAR_MAX: usize = 64 * 1024;

#[derive(Clone, Debug)]
pub(super) struct Hosts {
    pub accounts: String,
    pub open: String,
}

#[cfg(test)]
pub(super) static TEST_BASE: std::sync::Mutex<Option<String>> = std::sync::Mutex::new(None);

impl Hosts {
    pub(super) fn lark() -> Hosts {
        #[cfg(test)]
        if let Some(base) = TEST_BASE.lock().unwrap_or_else(|e| e.into_inner()).clone() {
            return Hosts { accounts: base.clone(), open: base };
        }
        Hosts { accounts: "https://accounts.larksuite.com".into(), open: "https://open.larksuite.com".into() }
    }
}

/// Why a call did not give what was asked.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Fail {
    /// No answer, or Lark busy / failing / an unknown code: bounded by the 24 h grace (design §2.6).
    Transient(Option<i64>),
    /// A definitive answer: the reason the gate shows, and Lark's code.
    Refused(&'static str, Option<i64>),
}

/// Lark's codes that end a sign-in or a session (design §2.8). Anything else is transient.
pub(super) fn refused_by_code(code: i64) -> Option<&'static str> {
    Some(match code {
        20010 => "not_allowed",
        20009 => "not_published",
        20002 | 10014 | 99991543 => "secret_changed",
        20074 => "renewal_off",
        // The caller tells a copied token from an expired one by the stored expiries (§6.3 step 3).
        20064 | 20073 => "token_rejected",
        20026 | 20037 | 20024 => "session_expired",
        20021 | 20022 | 20023 | 20008 => "account_gone",
        20027 => "scopes_not_enabled",
        21000 => "policy_challenge",
        21001 => "policy_refused",
        _ => return None,
    })
}

struct Answer {
    status: u16,
    body: Value,
}

fn code_of(body: &Value) -> Option<i64> {
    body.get("code").and_then(Value::as_i64).filter(|code| *code != 0)
}

fn classify(answer: &Answer) -> Fail {
    if let Some(code) = code_of(&answer.body) {
        return refused_by_code(code).map_or(Fail::Transient(Some(code)), |reason| Fail::Refused(reason, Some(code)));
    }
    match answer.body.get("error").and_then(Value::as_str) {
        Some("invalid_client") => Fail::Refused("secret_changed", None),
        Some("access_denied") => Fail::Refused("denied", None),
        Some("expired_token") => Fail::Refused("link_expired", None),
        Some("invalid_grant") => Fail::Refused("token_rejected", None),
        _ => Fail::Transient(None),
    }
}

fn client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        crate::ops::http::builder()
            .timeout(TIMEOUT)
            .user_agent(concat!("Penguin/", env!("CARGO_PKG_VERSION")))
            .build()
            .expect("lark login http client")
    })
}

/// The one log line a call leaves: the step, HTTP status, Lark's code and its trace id. Never a body, header or query.
pub(super) fn log_line(step: &str, status: u16, code: Option<i64>, logid: &str) -> String {
    let logid: String = logid.chars().filter(|c| c.is_ascii_alphanumeric()).take(64).collect();
    format!("lark-login {step} HTTP {status} code={} logid={logid}", code.unwrap_or(0))
}

async fn send(step: &str, request: reqwest::Request) -> Result<Answer, Fail> {
    let response = match client().execute(request).await {
        Ok(response) => response,
        Err(error) => {
            eprintln!("{}", log_line(step, 0, None, if error.is_timeout() { "timeout" } else { "network" }));
            return Err(Fail::Transient(None));
        }
    };
    let status = response.status().as_u16();
    let logid = response.headers().get("x-tt-logid").and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
    let bytes = response.bytes().await.map_err(|_| Fail::Transient(None))?;
    let body: Value = if bytes.len() <= 1024 * 1024 { serde_json::from_slice(&bytes).unwrap_or(Value::Null) } else { Value::Null };
    eprintln!("{}", log_line(step, status, code_of(&body), &logid));
    Ok(Answer { status, body })
}

fn unavailable() -> Fail {
    Fail::Refused("app_unavailable", None)
}

/// `name=value&…`, in a buffer wiped on drop.
fn form(pairs: &[(&str, &str)]) -> Zeroizing<String> {
    let mut out = url::form_urlencoded::Serializer::new(String::new());
    for (name, value) in pairs {
        out.append_pair(name, value);
    }
    Zeroizing::new(out.finish())
}

/// `{"name":"value",…}`, in a buffer wiped on drop.
fn json(pairs: &[(&str, &str)]) -> Zeroizing<String> {
    let map: std::collections::BTreeMap<&str, &str> = pairs.iter().copied().collect();
    Zeroizing::new(serde_json::to_string(&map).unwrap_or_default())
}

fn text(body: &Value, key: &str) -> Option<String> {
    body.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

// --- the device flow ------------------------------------------------------------------------

pub(super) struct Device {
    pub device_code: Zeroizing<String>,
    pub user_code: String,
    pub url: String,
    pub expires_in: u64,
    pub interval: u64,
}

/// The sign-in link must be on this brand's accounts host (https in a product build); nothing else is shown or opened.
pub(super) fn link_ok(link: &str, hosts: &Hosts) -> bool {
    match (url::Url::parse(link), url::Url::parse(&hosts.accounts)) {
        (Ok(link), Ok(accounts)) => link.origin() == accounts.origin() && link.username().is_empty() && link.password().is_none(),
        _ => false,
    }
}

pub(super) async fn device_authorization(hosts: &Hosts) -> Result<Device, Fail> {
    let scope = REQUESTED_SCOPES.join(" ");
    let request = app::with_app(|id, secret| {
        let pair = Zeroizing::new(format!("{id}:{secret}"));
        let basic = Zeroizing::new(format!("Basic {}", Zeroizing::new(base64::engine::general_purpose::STANDARD.encode(pair.as_bytes())).as_str()));
        let mut header = HeaderValue::from_str(&basic).ok()?;
        header.set_sensitive(true);
        let body = form(&[("client_id", id), ("scope", &scope)]);
        client()
            .post(format!("{}/oauth/v1/device_authorization", hosts.accounts))
            .header(AUTHORIZATION, header)
            .header(CONTENT_TYPE, FORM)
            .body(body.as_bytes().to_vec())
            .build()
            .ok()
    })
    .map_err(|_| unavailable())?
    .ok_or(Fail::Transient(None))?;
    let answer = send("device_authorization", request).await?;
    let body = &answer.body;
    let device_code = text(body, "device_code");
    let user_code = text(body, "user_code");
    let url = text(body, "verification_uri_complete").or_else(|| text(body, "verification_uri"));
    match (device_code, user_code, url) {
        (Some(device_code), Some(user_code), Some(url)) if answer.status < 400 && code_of(body).is_none() => {
            if !link_ok(&url, hosts) {
                return Err(Fail::Refused("bad_link", None));
            }
            let number = |key: &str, default: u64| body.get(key).and_then(Value::as_u64).unwrap_or(default);
            Ok(Device { device_code: Zeroizing::new(device_code), user_code, url, expires_in: number("expires_in", 240).min(1800), interval: number("interval", 5).clamp(1, 60) })
        }
        _ => Err(classify(&answer)),
    }
}

pub(super) struct Tokens {
    pub access: Zeroizing<String>,
    pub access_expires_in: i64,
    pub refresh: Option<Zeroizing<String>>,
    pub refresh_expires_in: i64,
    pub scope: Option<String>,
    /// Lark's optional note on the grant (scopes awaiting approval, refused by the admin); shown scrubbed, decides nothing.
    pub status_message: Option<String>,
}

fn tokens_of(body: &Value) -> Option<Tokens> {
    let access = text(body, "access_token")?;
    Some(Tokens {
        access: Zeroizing::new(access),
        access_expires_in: body.get("expires_in").and_then(Value::as_i64).unwrap_or(7200),
        refresh: text(body, "refresh_token").map(Zeroizing::new),
        refresh_expires_in: body.get("refresh_token_expires_in").and_then(Value::as_i64).unwrap_or(604_800),
        scope: body.get("scope").and_then(Value::as_str).map(str::to_owned),
        status_message: text(body, "status_message"),
    })
}

/// The token endpoint answered "not here" once: the v2 path is used until Penguin quits (design §6.2).
static USE_V2: AtomicBool = AtomicBool::new(false);

/// One call to the token endpoint: v3 (`form` there for the device grant, JSON for a refresh), and v2 (JSON) only when
/// v3 answers 404 / 405. The secret goes in the body only; no Authorization header (Lark answers 20070 to both).
async fn token_call(step: &str, hosts: &Hosts, v3_form: bool, fields: impl Fn(&str, &str) -> Vec<(&'static str, Zeroizing<String>)>) -> Result<Answer, Fail> {
    for v2 in [USE_V2.load(Ordering::Relaxed), true] {
        let request = app::with_app(|id, secret| {
            let owned = fields(id, secret);
            let pairs: Vec<(&str, &str)> = owned.iter().map(|(k, v)| (*k, v.as_str())).collect();
            let (url, kind, body) = if v2 {
                (format!("{}/open-apis/authen/v2/oauth/token", hosts.open), JSON, json(&pairs))
            } else {
                (format!("{}/oauth/v3/token", hosts.accounts), if v3_form { FORM } else { JSON }, if v3_form { form(&pairs) } else { json(&pairs) })
            };
            client().post(url).header(CONTENT_TYPE, kind).body(body.as_bytes().to_vec()).build().ok()
        })
        .map_err(|_| unavailable())?
        .ok_or(Fail::Transient(None))?;
        let answer = send(step, request).await?;
        if !v2 && matches!(answer.status, 404 | 405) {
            USE_V2.store(true, Ordering::Relaxed);
            continue;
        }
        return Ok(answer);
    }
    Err(Fail::Transient(None))
}

pub(super) enum Poll {
    Pending,
    SlowDown,
    Done(Tokens),
}

pub(super) async fn poll(hosts: &Hosts, device_code: &str) -> Result<Poll, Fail> {
    let answer = token_call("poll", hosts, true, |id, secret| {
        vec![("grant_type", Zeroizing::new(DEVICE_GRANT.into())), ("device_code", Zeroizing::new(device_code.into())), ("client_id", Zeroizing::new(id.into())), ("client_secret", Zeroizing::new(secret.into()))]
    })
    .await?;
    match answer.body.get("error").and_then(Value::as_str) {
        Some("authorization_pending") => return Ok(Poll::Pending),
        Some("slow_down") => return Ok(Poll::SlowDown),
        // While signing in, a refused device code is an expired link.
        Some("invalid_grant") if code_of(&answer.body).is_none() => return Err(Fail::Refused("link_expired", None)),
        _ => {}
    }
    match tokens_of(&answer.body) {
        Some(tokens) if answer.status < 400 && code_of(&answer.body).is_none() => Ok(Poll::Done(tokens)),
        _ => Err(classify(&answer)),
    }
}

/// The poll interval after an answer: `slow_down` adds 5 s, a failed request 1 s, both capped at 60 s.
pub(super) fn next_interval(interval: u64, slow_down: bool, failed: bool) -> u64 {
    (interval + if slow_down { 5 } else if failed { 1 } else { 0 }).min(60)
}

pub(super) async fn refresh(hosts: &Hosts, token: &str) -> Result<Tokens, Fail> {
    let answer = token_call("refresh", hosts, false, |id, secret| {
        vec![("grant_type", Zeroizing::new("refresh_token".into())), ("refresh_token", Zeroizing::new(token.into())), ("client_id", Zeroizing::new(id.into())), ("client_secret", Zeroizing::new(secret.into()))]
    })
    .await?;
    match tokens_of(&answer.body) {
        Some(tokens) if answer.status < 400 && code_of(&answer.body).is_none() && answer.body.get("error").is_none() => Ok(tokens),
        _ => Err(classify(&answer)),
    }
}

/// Best effort, at most 3 s: Lark may or may not end other copies (P0-6 not run). The answer is ignored.
pub(super) async fn revoke(hosts: &Hosts, token: &str) {
    let Ok(Some(request)) = app::with_app(|id, secret| {
        let body = form(&[("client_id", id), ("client_secret", secret), ("token", token), ("token_type_hint", "refresh_token")]);
        client().post(format!("{}/oauth/v1/revoke", hosts.accounts)).header(CONTENT_TYPE, FORM).body(body.as_bytes().to_vec()).build().ok()
    }) else {
        return;
    };
    let _ = tokio::time::timeout(Duration::from_secs(3), send("revoke", request)).await;
}

// --- who is this, and the card ---------------------------------------------------------------

/// What "who is this" says; each card field only when its scope was granted.
#[derive(Clone, Debug, Default)]
pub(super) struct Who {
    pub open_id: String,
    pub union_id: Option<String>,
    pub tenant_key: String,
    pub name: Option<String>,
    pub en_name: Option<String>,
    pub avatar_url: Option<String>,
    pub email: Option<String>,
    pub enterprise_email: Option<String>,
    pub employee_no: Option<String>,
    pub mobile: Option<String>,
}

async fn get(step: &str, url: String, access: &str) -> Result<Answer, Fail> {
    let bearer = Zeroizing::new(format!("Bearer {access}"));
    let mut header = HeaderValue::from_str(&bearer).map_err(|_| Fail::Transient(None))?;
    header.set_sensitive(true);
    let request = client().get(url).header(AUTHORIZATION, header).build().map_err(|_| Fail::Transient(None))?;
    send(step, request).await
}

pub(super) async fn user_info(hosts: &Hosts, access: &str) -> Result<Who, Fail> {
    let answer = get("user_info", format!("{}/open-apis/authen/v1/user_info", hosts.open), access).await?;
    if answer.status >= 400 || code_of(&answer.body).is_some() {
        return Err(classify(&answer));
    }
    let data = answer.body.get("data").cloned().unwrap_or(Value::Null);
    let (Some(open_id), Some(tenant_key)) = (text(&data, "open_id"), text(&data, "tenant_key")) else {
        return Err(Fail::Refused("unknown_identity", None));
    };
    Ok(Who {
        open_id,
        tenant_key,
        union_id: text(&data, "union_id"),
        name: text(&data, "name"),
        en_name: text(&data, "en_name"),
        avatar_url: text(&data, "avatar_thumb").or_else(|| text(&data, "avatar_url")),
        email: text(&data, "email"),
        enterprise_email: text(&data, "enterprise_email"),
        employee_no: text(&data, "employee_no"),
        mobile: text(&data, "mobile"),
    })
}

/// Why a profile read gave nothing: never transient for the gate (design §6.3 4b).
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum ProfileFail {
    /// 41050: outside this app's contact range.
    Hidden,
    /// A permission code: the scope counts as missing.
    ScopeMissing,
    /// Network, 5xx or an unknown code: the stored part is kept.
    Other(Option<i64>),
}

fn profile_fail(error: Fail, answer_code: Option<i64>) -> ProfileFail {
    match answer_code {
        Some(41050) => ProfileFail::Hidden,
        Some(99991672 | 99991676 | 99991679) => ProfileFail::ScopeMissing,
        code => ProfileFail::Other(code.or(match error { Fail::Transient(code) | Fail::Refused(_, code) => code })),
    }
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(super) struct Contact {
    pub department_ids: Vec<String>,
    /// From `department_path` only (P0-15: `departments/:id` gives no name to a user token). None: Lark gave no name.
    pub department: Option<String>,
    pub job_title: Option<String>,
    pub leader: Option<String>,
}

async fn contact_user(step: &str, hosts: &Hosts, access: &str, open_id: &str) -> Result<Value, ProfileFail> {
    let url = format!("{}/open-apis/contact/v3/users/{}?user_id_type=open_id&department_id_type=department_id", hosts.open, urlencoding(open_id));
    let answer = get(step, url, access).await.map_err(|e| profile_fail(e, None))?;
    let code = code_of(&answer.body);
    if answer.status >= 400 || code.is_some() {
        return Err(profile_fail(classify(&answer), code));
    }
    Ok(answer.body.pointer("/data/user").cloned().unwrap_or(Value::Null))
}

fn urlencoding(part: &str) -> String {
    url::form_urlencoded::byte_serialize(part.as_bytes()).collect()
}

/// The person's own contact record: departments, title, manager. Only call with `contact.base` granted.
pub(super) async fn contact(hosts: &Hosts, access: &str, open_id: &str) -> Result<Contact, ProfileFail> {
    let user = contact_user("users_me", hosts, access, open_id).await?;
    let path = user.get("department_path").and_then(Value::as_array).and_then(|all| all.first()).cloned().unwrap_or(Value::Null);
    let name = |at: &str| path.pointer(at).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned);
    Ok(Contact {
        department_ids: user.get("department_ids").and_then(Value::as_array).map(|ids| ids.iter().filter_map(Value::as_str).map(str::to_owned).collect()).unwrap_or_default(),
        department: name("/department_path/department_path_name/name").or_else(|| name("/department_name/name")),
        job_title: text(&user, "job_title"),
        leader: text(&user, "leader_user_id"),
    })
}

/// A colleague's name (the manager): only with `contact.base` and `user.base` granted.
pub(super) async fn name_of(hosts: &Hosts, access: &str, open_id: &str) -> Result<Option<String>, ProfileFail> {
    Ok(text(&contact_user("manager", hosts, access, open_id).await?, "name"))
}

/// Which calls a scope set allows (design §2.9): users/me needs `contact.base`; the manager's name also `user.base`.
pub(super) fn can_read_contact(missing: &[String]) -> bool {
    !missing.iter().any(|s| s == CONTACT_BASE)
}

pub(super) fn can_read_names(missing: &[String]) -> bool {
    can_read_contact(missing) && !missing.iter().any(|s| s == USER_BASE)
}

/// The scope a profile field needs.
pub(super) fn field_scope(field: &str) -> &'static str {
    match field {
        "email" => "contact:user.email:readonly",
        "mobile" => "contact:user.phone:readonly",
        "enterpriseEmail" | "employeeNo" | "jobTitle" => "contact:user.employee:readonly",
        "department" => "contact:user.department_path:readonly",
        "manager" => "contact:user.department:readonly",
        _ => CONTACT_BASE,
    }
}

// --- the scope guard -----------------------------------------------------------------------

/// Lark's granted scopes against Penguin's lists: Err(the extra ones) when any is outside, else Ok(the missing ones).
pub(super) fn scope_check(scope: &str) -> Result<Vec<String>, Vec<String>> {
    let given: Vec<&str> = scope.split_whitespace().collect();
    let extra: Vec<String> = given.iter().filter(|s| !REQUESTED_SCOPES.contains(s) && **s != ADDED_BY_LARK).map(|s| (*s).to_owned()).collect();
    if !extra.is_empty() {
        return Err(extra);
    }
    Ok(REQUESTED_SCOPES.iter().filter(|s| !given.contains(s)).map(|s| (*s).to_owned()).collect())
}

// --- text from Lark, the avatar ---------------------------------------------------------------

/// Lark's text (an error description, `status_message`) as it may be shown or logged: the app secret and every
/// `known` value (tokens, the device code, the person's own card) removed, generic secrets scrubbed, 200 characters.
pub(super) fn scrub(text: &str, known: &[&str]) -> String {
    // Every copy here (the app secret, tokens, the card) is wiped on drop, the sorted list too.
    let mut values = Zeroizing::new(known.iter().filter(|v| !v.is_empty()).map(|v| (*v).to_owned()).collect::<Vec<String>>());
    let _ = app::with_app(|id, secret| values.extend([id.to_owned(), secret.to_owned()]));
    let mut secrets = Zeroizing::new(crate::ai_bridge::redact::known_secrets(values.iter().map(String::as_str)));
    // Short card values (a 5-digit employee number) are removed too: known_secrets keeps 6 characters and up.
    for v in values.iter() {
        if !v.is_empty() && !secrets.contains(v) {
            secrets.push(v.clone());
        }
    }
    secrets.sort_by_key(|v| std::cmp::Reverse(v.len()));
    let cleaned = crate::ai_bridge::redact::scrub_text(&crate::ai_bridge::redact::remove_known_text(text, &secrets));
    cleaned.chars().filter(|c| !c.is_control()).take(MAX_TEXT).collect()
}

/// Only Lark's own image hosts (P0-4: `s16-imfile-sg.feishucdn.com`), https, never all of `feishucdn.com`.
pub(super) fn avatar_host_ok(link: &str) -> bool {
    static HOST: OnceLock<regex::Regex> = OnceLock::new();
    let host = HOST.get_or_init(|| regex::Regex::new(r"^s[0-9]{1,3}-imfile-sg\.feishucdn\.com$").expect("avatar host pattern"));
    url::Url::parse(link).is_ok_and(|u| u.scheme() == "https" && u.port().is_none() && u.host_str().is_some_and(|h| host.is_match(h)))
}

/// The avatar as a data URL (≤ 64 KB, an image, 5 s, no redirects); None falls back to initials.
pub(super) async fn avatar(link: &str) -> Option<String> {
    if !avatar_host_ok(link) {
        if let Some(host) = url::Url::parse(link).ok().and_then(|u| u.host_str().map(str::to_owned)) {
            eprintln!("lark-login avatar host not on the list: {host}");
        }
        return None;
    }
    let response = tokio::time::timeout(Duration::from_secs(5), client().get(link).send()).await.ok()?.ok()?;
    let kind = response.headers().get(CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_owned();
    if !response.status().is_success() || !kind.starts_with("image/") || response.content_length().is_some_and(|n| n as usize > AVATAR_MAX) {
        return None;
    }
    let bytes = tokio::time::timeout(Duration::from_secs(5), response.bytes()).await.ok()?.ok()?;
    if bytes.len() > AVATAR_MAX {
        return None;
    }
    let kind: String = kind.split(';').next().unwrap_or("image/png").trim().chars().filter(|c| c.is_ascii_alphanumeric() || "/+.-".contains(*c)).collect();
    Some(format!("data:{kind};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes)))
}
