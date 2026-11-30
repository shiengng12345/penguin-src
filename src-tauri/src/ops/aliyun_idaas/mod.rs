//! 用公司 IDaaS 登录阿里云 (docs/upgrade/idaas-aliyun-login-plan-2026-11-30.md, its "Phase 0 结果" are the facts used
//! here): a device-code sign-in at the IDaaS instance, its refresh token kept, and Alibaba Cloud STS credentials per
//! role obtained from the developer API when SLS needs them. The first consumer is SLS (`sls_role`, `sts`, `drop_sts`).
//!
//! - Kept on disk (Penguin's credential store, service `penguin-aliyun-idaas`, plain-text SQLite as every credential):
//!   `config` = the IDaaS domain the owner set and the SLS auth mode; `session` = the refresh token, who signed in,
//!   the selected role. Never in a settings export or import (`settings_transfer` names its services one by one).
//! - Only in memory: the access token, the instance found at the domain, the role list, the STS per role.
//! - The refresh token ROTATES on every refresh: the new one replaces the stored row in one write, under one lock.
//! - The AI never signs in, picks a role or signs out (`commands`, owner only, not MCP tools). No secret is logged.
pub(crate) mod commands;
#[cfg(test)]
mod tests;

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio_util::sync::CancellationToken;
use url::Url;
use zeroize::Zeroizing;

use super::http;
use crate::ai_bridge::BridgeError;

pub(crate) const SERVICE: &str = "penguin-aliyun-idaas";
const CONFIG: &str = "config";
const SESSION: &str = "session";
/// The company's IDaaS instance: an editable default (owner-approved, like the built-in Lark app).
pub(crate) const DEFAULT_DOMAIN: &str = "0pqrdesg.cloud-idaas.com";
const CLIENT_ID: &str = "iap_cloud_idaas_cli";
const SCOPE: &str = "urn:cloud:idaas:pam|cloud_account_role:obtain_access_credential offline_access openid";
const DEVICE_GRANT: &str = "urn:ietf:params:oauth:grant-type:device_code";
/// STS is renewed when it has less than this left.
const RENEW_BEFORE: i64 = 20 * 60_000;
/// An access token is not used in its last minute.
const ACCESS_MARGIN: i64 = 60_000;
const MAX_ROLE_PAGES: usize = 50;
const MAX_POLLS: u32 = 600;
#[cfg(not(test))]
const SECOND: Duration = Duration::from_secs(1);
#[cfg(test)]
const SECOND: Duration = Duration::from_millis(5);

// --- what is kept --------------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "snake_case")]
pub(crate) enum AuthMode {
    AccessKey,
    /// The default (owner: 「默认 IDaaS」): an explicit stored choice is kept.
    #[default]
    Idaas,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
struct Config {
    #[serde(default)]
    domain: Option<String>,
    #[serde(default)]
    sls_auth_mode: AuthMode,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase")]
pub(crate) struct User {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub email: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Role {
    pub arn: String,
    pub account_name: String,
    pub account_id: String,
    pub template_name: String,
    pub role_name: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Session {
    /// Empty: IDaaS refused it (sign in again); who and the role are kept for the next sign-in.
    refresh_token: String,
    #[serde(default)]
    user: Option<User>,
    #[serde(default)]
    role: Option<Role>,
}

impl Drop for Session {
    fn drop(&mut self) {
        use zeroize::Zeroize;
        self.refresh_token.zeroize();
    }
}

fn store() -> &'static dyn crate::rest::keychain::KeychainAdapter {
    crate::rest::keychain::active_adapter()
}

fn read_row<T: for<'de> Deserialize<'de>>(account: &str) -> Option<T> {
    let raw = Zeroizing::new(store().get(SERVICE, account).ok().flatten()?);
    serde_json::from_str(&raw).ok()
}

fn write_row<T: Serialize>(account: &str, value: &T) -> Result<(), BridgeError> {
    let raw = Zeroizing::new(serde_json::to_string(value).map_err(|e| BridgeError::failed(e.to_string()))?);
    // One upsert: a rotated refresh token replaces the old one whole, or not at all.
    store().save(SERVICE, account, &raw).map_err(|e| BridgeError::new("KEYCHAIN", format!("凭据读写失败：{e}"), format!("Saving the credential failed: {e}"), true))
}

fn config() -> Config {
    read_row(CONFIG).unwrap_or_default()
}

fn session() -> Option<Session> {
    read_row(SESSION)
}

fn signed_in(s: &Session) -> bool {
    !s.refresh_token.is_empty()
}

pub(crate) fn domain() -> String {
    config().domain.unwrap_or_else(|| DEFAULT_DOMAIN.into())
}

pub(crate) fn sls_auth_mode() -> AuthMode {
    config().sls_auth_mode
}

// --- errors --------------------------------------------------------------------------------------

pub(crate) fn login_required() -> BridgeError {
    BridgeError::new("IDAAS_LOGIN_REQUIRED", "请在 Penguin 的 设置 › 连接与凭据 里重新登录 IDaaS", "Sign in to IDaaS again in Penguin's Settings › Connections and credentials", false)
}

pub(crate) fn role_required() -> BridgeError {
    BridgeError::new("IDAAS_ROLE_REQUIRED", "请在 Penguin 的 设置 › 连接与凭据 里为 SLS 选一个 IDaaS 角色", "Pick an IDaaS role for SLS in Penguin's Settings › Connections and credentials", false)
}

fn unreachable_error(what: &str) -> BridgeError {
    BridgeError::new("IDAAS_UNREACHABLE", format!("连不上 IDaaS（{what}）：请检查网络后重试"), format!("Cannot reach IDaaS ({what}): check the network and retry"), true)
}

fn bad_answer(what: &str) -> BridgeError {
    BridgeError::new("IDAAS_BAD_RESPONSE", format!("IDaaS 的回答看不懂（{what}）"), format!("IDaaS gave an answer Penguin cannot read ({what})"), true)
}

// --- in memory -----------------------------------------------------------------------------------

#[derive(Clone)]
struct Instance {
    domain: String,
    id: String,
    /// The developer API (`developer_api_endpoint.internet`), no trailing slash.
    api: String,
}

/// An STS credential for one role. Never serialized, never logged.
pub(crate) struct Sts {
    pub access_key_id: String,
    pub access_key_secret: Zeroizing<String>,
    pub security_token: Zeroizing<String>,
    /// Unix ms.
    pub expires_at: i64,
    /// Which obtain made it (counts up): a caller that waited takes one made after it started waiting.
    generation: u64,
}

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct LoginView {
    /// waiting, done, expired, denied, cancelled, error.
    pub state: &'static str,
    pub link: String,
    pub user_code: String,
    /// Unix seconds.
    pub expires_at: i64,
    pub browser_opened: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct Login {
    id: u64,
    view: LoginView,
    cancel: CancellationToken,
}

#[derive(Default)]
struct State {
    access: Option<(Zeroizing<String>, i64)>,
    instance: Option<Instance>,
    roles: Option<Vec<Role>>,
    sts: HashMap<String, Arc<Sts>>,
    role_locks: HashMap<String, Arc<tokio::sync::Mutex<()>>>,
    login: Option<Login>,
    logins: u64,
    /// Bumped on every sign-out or domain change: an answer that comes back after it is dropped.
    epoch: u64,
    sts_made: u64,
}

fn lock() -> std::sync::MutexGuard<'static, State> {
    static STATE: OnceLock<Mutex<State>> = OnceLock::new();
    STATE.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner())
}

fn refresh_lock() -> &'static tokio::sync::Mutex<()> {
    static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    L.get_or_init(Default::default)
}

fn now_ms() -> i64 {
    crate::lark_login::now_ms()
}

/// Forgets everything held in memory (not the stored rows).
fn forget_memory(s: &mut State) {
    s.access = None;
    s.instance = None;
    s.roles = None;
    s.sts.clear();
    s.epoch += 1;
}

// --- status and the window -----------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Status {
    pub domain: String,
    pub signed_in: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user: Option<User>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub selected_role: Option<Role>,
    pub roles_cached: bool,
    pub sls_auth_mode: AuthMode,
    /// The selected role's STS expiry, unix seconds, when one is held.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sts_expires_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub login: Option<LoginView>,
}

pub(crate) fn status() -> Status {
    let config = config();
    let session = session();
    let s = lock();
    let role = session.as_ref().and_then(|x| x.role.clone());
    Status {
        domain: config.domain.unwrap_or_else(|| DEFAULT_DOMAIN.into()),
        signed_in: session.as_ref().is_some_and(signed_in),
        user: session.as_ref().filter(|x| signed_in(x)).and_then(|x| x.user.clone()),
        sts_expires_at: role.as_ref().and_then(|r| s.sts.get(&r.arn)).map(|x| x.expires_at / 1000),
        selected_role: role,
        roles_cached: s.roles.is_some(),
        sls_auth_mode: config.sls_auth_mode,
        login: s.login.as_ref().map(|l| l.view.clone()),
    }
}

type Emitter = Box<dyn Fn(&Status) + Send + Sync>;

fn emitter() -> &'static RwLock<Option<Emitter>> {
    static E: OnceLock<RwLock<Option<Emitter>>> = OnceLock::new();
    E.get_or_init(|| RwLock::new(None))
}

/// The window hears `aliyun-idaas-changed` (the status) on every change.
pub(crate) fn start<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    use tauri::Emitter as _;
    *emitter().write().unwrap_or_else(|e| e.into_inner()) = Some(Box::new(move |status| {
        let _ = app.emit("aliyun-idaas-changed", status);
    }));
}

fn changed() -> Status {
    let status = status();
    if let Some(emit) = emitter().read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        emit(&status);
    }
    status
}

// --- addresses -----------------------------------------------------------------------------------

#[cfg(test)]
pub(super) static TEST_BASE: Mutex<Option<String>> = Mutex::new(None);

/// `https://<domain>` (tests: the fake IDaaS).
fn base(domain: &str) -> String {
    #[cfg(test)]
    if let Some(base) = TEST_BASE.lock().unwrap_or_else(|e| e.into_inner()).clone() {
        return base;
    }
    format!("https://{domain}")
}

/// A host the owner typed (`https://` and a trailing `/` may be typed): letters, digits, '-' and dots, no port or path.
pub(crate) fn check_domain(raw: &str) -> Result<String, String> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.contains("://") && !lower.starts_with("https://") {
        return Err("The IDaaS domain must use https".into());
    }
    let host = lower.trim_start_matches("https://").trim_end_matches('/');
    let labels_ok = host.split('.').count() >= 2 && host.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') && !l.starts_with('-') && !l.ends_with('-'));
    if host.len() <= 253 && labels_ok {
        Ok(host.to_owned())
    } else {
        Err("The IDaaS domain must be a host such as 0pqrdesg.cloud-idaas.com".into())
    }
}

/// The sign-in link must be on the configured IDaaS domain (the origin of `base`), with no user info.
pub(crate) fn link_ok(link: &str, domain: &str) -> bool {
    match (Url::parse(link), Url::parse(&base(domain))) {
        (Ok(link), Ok(home)) => link.origin() == home.origin() && link.username().is_empty() && link.password().is_none(),
        _ => false,
    }
}

/// The developer API the bearer token goes to: https on `*.aliyuncs.com` (tests: the fake on 127.0.0.1).
fn api_ok(api: &str) -> bool {
    let Ok(url) = Url::parse(api) else { return false };
    #[cfg(test)]
    if url.host_str() == Some("127.0.0.1") {
        return true;
    }
    url.scheme() == "https" && url.username().is_empty() && url.host_str().is_some_and(|h| h.ends_with(".aliyuncs.com"))
}

// --- HTTP ----------------------------------------------------------------------------------------

/// Status and JSON body (Null when not JSON). Logs the step and status only: never a body, header or query.
async fn send(step: &str, request: reqwest::RequestBuilder) -> Result<(u16, Value), BridgeError> {
    let response = http::send(request).await.map_err(|_| {
        eprintln!("aliyun-idaas {step}: no answer");
        unreachable_error(step)
    })?;
    let status = response.status().as_u16();
    let bytes = response.bytes().await.map_err(|_| unreachable_error(step))?;
    if status >= 400 {
        eprintln!("aliyun-idaas {step}: HTTP {status}");
    }
    let body = if bytes.len() <= 4 * 1024 * 1024 { serde_json::from_slice(&bytes).unwrap_or(Value::Null) } else { Value::Null };
    Ok((status, body))
}

fn text(v: &Value, key: &str) -> Option<String> {
    v.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_owned)
}

async fn post_form(step: &str, domain: &str, path: &str, pairs: &[(&str, &str)]) -> Result<(u16, Value), BridgeError> {
    let body = Zeroizing::new(url::form_urlencoded::Serializer::new(String::new()).extend_pairs(pairs).finish());
    let request = http::client().post(format!("{}{path}", base(domain))).header("Content-Type", "application/x-www-form-urlencoded").body(body.as_bytes().to_vec());
    send(step, request).await
}

const TOKEN_PATH: &str = "/api/v2/iauths_system/oauth2/token";
const DEVICE_PATH: &str = "/api/v2/iauths_system/oauth2/device/code";

struct Tokens {
    access: Zeroizing<String>,
    expires_in: i64,
    refresh: Option<Zeroizing<String>>,
    id_token: Option<String>,
}

fn tokens_of(v: &Value) -> Option<Tokens> {
    Some(Tokens {
        access: Zeroizing::new(text(v, "access_token")?),
        expires_in: v.get("expires_in").and_then(Value::as_i64).unwrap_or(3600),
        refresh: text(v, "refresh_token").map(Zeroizing::new),
        id_token: text(v, "id_token"),
    })
}

/// Who signed in, from the id_token's claims (display only: the token is not trusted for anything else).
fn user_of(id_token: Option<&str>) -> Option<User> {
    let payload = id_token?.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: Value = serde_json::from_slice(&bytes).ok()?;
    let name = text(&claims, "name").or_else(|| text(&claims, "preferred_username")).or_else(|| text(&claims, "username"));
    let email = text(&claims, "email");
    (name.is_some() || email.is_some()).then_some(User { name, email })
}

// --- the access token (refresh, single flight, rotation) ---------------------------------------

fn fresh_access() -> Option<Zeroizing<String>> {
    let s = lock();
    s.access.as_ref().filter(|(_, until)| now_ms() + ACCESS_MARGIN < *until).map(|(t, _)| t.clone())
}

/// A usable access token: the one held, else one refresh (one at a time; the rotated refresh token is stored first).
async fn access_token() -> Result<Zeroizing<String>, BridgeError> {
    if let Some(token) = fresh_access() {
        return Ok(token);
    }
    let _one = refresh_lock().lock().await;
    if let Some(token) = fresh_access() {
        return Ok(token);
    }
    let mut stored = session().filter(signed_in).ok_or_else(login_required)?;
    let epoch = lock().epoch;
    let domain = domain();
    let (status, body) = post_form("refresh", &domain, TOKEN_PATH, &[("grant_type", "refresh_token"), ("refresh_token", &stored.refresh_token), ("client_id", CLIENT_ID)]).await?;
    let tokens = tokens_of(&body).filter(|_| status < 400 && body.get("error").is_none());
    let Some(tokens) = tokens else {
        if matches!(text(&body, "error").as_deref(), Some("invalid_grant" | "invalid_client" | "unauthorized_client")) || matches!(status, 400 | 401) {
            // Refused: the stored token is dead. Who and the role stay for the next sign-in.
            if lock().epoch == epoch {
                stored.refresh_token.clear();
                let _ = write_row(SESSION, &stored);
                forget_memory(&mut lock());
                changed();
            }
            return Err(login_required());
        }
        return Err(if status >= 500 || status == 0 { unreachable_error("refresh") } else { bad_answer("refresh") });
    };
    if lock().epoch != epoch {
        return Err(login_required());
    }
    if let Some(next) = &tokens.refresh {
        // Rotation: the old token is spent now; the new one replaces it in one write.
        stored.refresh_token = next.to_string();
        write_row(SESSION, &stored)?;
    }
    let mut s = lock();
    s.access = Some((tokens.access.clone(), now_ms() + tokens.expires_in * 1000));
    Ok(tokens.access)
}

// --- the instance and the developer API ---------------------------------------------------------

async fn instance() -> Result<Instance, BridgeError> {
    let domain = domain();
    if let Some(i) = lock().instance.clone().filter(|i| i.domain == domain) {
        return Ok(i);
    }
    let (status, body) = send("discovery", http::client().get(format!("{}/.well-known/cloud-idaas-configuration", base(&domain)))).await?;
    if status >= 400 {
        return Err(unreachable_error("discovery"));
    }
    let id = text(&body, "instance_id").ok_or_else(|| bad_answer("instance_id"))?;
    let api = body.get("developer_api_endpoint").and_then(|e| text(e, "internet")).ok_or_else(|| bad_answer("developer_api_endpoint"))?;
    let api = if api.contains("://") { api } else { format!("https://{api}") }.trim_end_matches('/').to_owned();
    if !api_ok(&api) || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-') {
        return Err(bad_answer("developer_api_endpoint"));
    }
    let found = Instance { domain, id, api };
    lock().instance = Some(found.clone());
    Ok(found)
}

/// A GET on the developer API with the bearer token. A 401 drops the token and tries once more with a fresh one.
async fn developer_get(step: &str, path: &str, query: &[(&str, &str)]) -> Result<Value, BridgeError> {
    let instance = instance().await?;
    for attempt in 0..2 {
        let token = access_token().await?;
        let mut url = Url::parse(&format!("{}/v2/{}{path}", instance.api, instance.id)).map_err(|_| bad_answer(step))?;
        url.query_pairs_mut().extend_pairs(query);
        let bearer = Zeroizing::new(format!("Bearer {}", token.as_str()));
        let (status, body) = send(step, http::client().get(url).header("Authorization", bearer.as_str())).await?;
        match status {
            200..=299 => return Ok(body),
            401 if attempt == 0 => lock().access = None,
            401 => return Err(login_required()),
            403 => return Err(BridgeError::new("FORBIDDEN", format!("IDaaS 不让这个账号这么做（{step}）"), format!("IDaaS does not let this account do this ({step})"), false)),
            s if s >= 500 => return Err(unreachable_error(step)),
            _ => return Err(bad_answer(step)),
        }
    }
    Err(login_required())
}

/// Every role the signed-in person may assume (all pages), cached until sign-out.
pub(crate) async fn list_roles() -> Result<Vec<Role>, BridgeError> {
    let epoch = lock().epoch;
    let mut roles = Vec::new();
    let mut next: Option<String> = None;
    for _ in 0..MAX_ROLE_PAGES {
        let mut query = vec![("includePermissionTemplateRoles", "true"), ("maxResults", "100")];
        if let Some(token) = &next {
            query.push(("nextToken", token));
        }
        let body = developer_get("list_roles", "/cloudAccountRoles/_/actions/listAssumableCloudAccountRoles", &query).await?;
        for e in body.get("entities").and_then(Value::as_array).into_iter().flatten() {
            let Some(arn) = text(e, "cloudAccountRoleExternalId") else { continue };
            let field = |k: &str| text(e, k).unwrap_or_default();
            roles.push(Role { arn, account_name: field("cloudAccountName"), account_id: field("cloudAccountId"), template_name: field("cloudPermissionTemplateName"), role_name: field("cloudAccountRoleName") });
        }
        next = text(&body, "nextToken");
        if next.is_none() {
            break;
        }
    }
    let mut s = lock();
    if s.epoch == epoch {
        s.roles = Some(roles.clone());
    }
    Ok(roles)
}

// --- STS per role --------------------------------------------------------------------------------

/// Usable without renewing: more than 20 minutes left, or made after obtain number `since` and not about to end.
fn usable(sts: &Sts, now: i64, since: u64) -> bool {
    sts.expires_at - now > RENEW_BEFORE || (sts.generation > since && sts.expires_at - now > ACCESS_MARGIN)
}

/// The STS credential for `role` (an ARN): the one held, else one obtain per role at a time.
pub(crate) async fn sts(role: &str) -> Result<Arc<Sts>, BridgeError> {
    let since = lock().sts_made;
    let held = |since: u64| lock().sts.get(role).filter(|s| usable(s, now_ms(), since)).cloned();
    if let Some(s) = held(u64::MAX) {
        return Ok(s);
    }
    let gate = lock().role_locks.entry(role.to_owned()).or_default().clone();
    let _one = gate.lock().await;
    if let Some(s) = held(since) {
        return Ok(s);
    }
    let epoch = lock().epoch;
    let body = developer_get("obtain_sts", "/cloudAccountRoles/_/actions/obtainAccessCredential", &[("cloudAccountRoleExternalId", role)]).await?;
    let credential = body.get("cloudAccountRoleAccessCredential").ok_or_else(|| bad_answer("obtain_sts"))?;
    let token = credential.get("alibabaCloudStsToken").ok_or_else(|| bad_answer("obtain_sts"))?;
    let expires_at = credential
        .get("accessCredentialExpiresAt")
        .or_else(|| body.get("accessCredentialExpiresAt"))
        .and_then(Value::as_i64)
        .map(|s| s * 1000)
        .or_else(|| text(token, "expiration").and_then(|e| chrono::DateTime::parse_from_rfc3339(&e).ok()).map(|t| t.timestamp_millis()))
        .ok_or_else(|| bad_answer("obtain_sts expiry"))?;
    let (Some(id), Some(secret), Some(security)) = (text(token, "accessKeyId"), text(token, "accessKeySecret"), text(token, "securityToken")) else {
        return Err(bad_answer("obtain_sts"));
    };
    let mut s = lock();
    if s.epoch != epoch {
        return Err(login_required());
    }
    s.sts_made += 1;
    let fresh = Arc::new(Sts { access_key_id: id, access_key_secret: Zeroizing::new(secret), security_token: Zeroizing::new(security), expires_at, generation: s.sts_made });
    s.sts.insert(role.to_owned(), fresh.clone());
    Ok(fresh)
}

/// SLS refused `used` (expired or wrong): the next `sts` obtains a new one, unless another call already replaced it.
pub(crate) fn drop_sts(role: &str, used: &Arc<Sts>) {
    let mut s = lock();
    if s.sts.get(role).is_some_and(|held| Arc::ptr_eq(held, used)) {
        s.sts.remove(role);
    }
}

/// SLS in IDaaS mode: the selected role. None: SLS uses its AccessKey. Never switches on its own.
pub(crate) fn sls_role() -> Result<Option<String>, BridgeError> {
    if sls_auth_mode() != AuthMode::Idaas {
        return Ok(None);
    }
    let session = session().filter(signed_in).ok_or_else(login_required)?;
    session.role.as_ref().map(|r| Some(r.arn.clone())).ok_or_else(role_required)
}

// --- the sign-in ---------------------------------------------------------------------------------

type Opener = fn(&str) -> Result<(), String>;

/// How a checked sign-in link is opened (tests record it instead).
fn opener() -> &'static RwLock<Opener> {
    static O: OnceLock<RwLock<Opener>> = OnceLock::new();
    O.get_or_init(|| RwLock::new(open_in_browser))
}

fn open_in_browser(url: &str) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let status = std::process::Command::new("/usr/bin/open").arg(url).status().map_err(|e| e.to_string())?;
        if status.success() {
            return Ok(());
        }
        Err("the browser did not open".into())
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = url;
        Err("opening the browser from Penguin works on macOS only; copy the link".into())
    }
}

/// Ends the login `id` (if it is still the one running) in `state`.
fn end_login(id: u64, state: &'static str, error: Option<String>) {
    {
        let mut s = lock();
        let Some(login) = s.login.as_mut().filter(|l| l.id == id && l.view.state == "waiting") else { return };
        login.cancel.cancel();
        login.view.state = state;
        login.view.error = error;
    }
    changed();
}

/// 用浏览器登录 (`open_browser`) or 复制登录链接: a new device-code sign-in (any running one is cancelled), polled until
/// the owner confirms. The link and code come back either way.
pub(crate) async fn start_login(open_browser: bool) -> Result<LoginView, BridgeError> {
    cancel_login();
    let domain = domain();
    let (status, body) = post_form("device_code", &domain, DEVICE_PATH, &[("client_id", CLIENT_ID), ("scope", SCOPE)]).await?;
    let device_code = text(&body, "device_code").map(Zeroizing::new);
    let link = text(&body, "verification_uri_complete").or_else(|| text(&body, "verification_uri"));
    let (Some(device_code), Some(user_code), Some(link)) = (device_code, text(&body, "user_code"), link) else {
        return Err(if status >= 500 { unreachable_error("device_code") } else { bad_answer("device_code") });
    };
    if !link_ok(&link, &domain) {
        return Err(bad_link());
    }
    let number = |key: &str, default: i64| body.get(key).and_then(Value::as_i64).unwrap_or(default);
    let expires_at = now_ms() + number("expires_in", 600).clamp(30, 1800) * 1000;
    let interval = number("interval", 5).clamp(1, 60) as u64;
    let browser_opened = open_browser && {
        let open = *opener().read().unwrap_or_else(|e| e.into_inner());
        open(&link).map_err(|e| eprintln!("aliyun-idaas: {e}")).is_ok()
    };
    let cancel = CancellationToken::new();
    let view = LoginView { state: "waiting", link, user_code, expires_at: expires_at / 1000, browser_opened, error: None };
    let id = {
        let mut s = lock();
        s.logins += 1;
        let id = s.logins;
        s.login = Some(Login { id, view: view.clone(), cancel: cancel.clone() });
        id
    };
    changed();
    tauri::async_runtime::spawn(poll(id, domain, device_code, interval, expires_at, cancel));
    Ok(view)
}

/// 再打开一次: the waiting sign-in's link in the browser again, after the same host check.
pub(crate) fn open_login_link() -> Result<LoginView, BridgeError> {
    let (id, link) = lock().login.as_ref().filter(|l| l.view.state == "waiting").map(|l| (l.id, l.view.link.clone())).ok_or_else(|| BridgeError::invalid("no IDaaS sign-in is waiting"))?;
    if !link_ok(&link, &domain()) {
        return Err(bad_link());
    }
    let open = *opener().read().unwrap_or_else(|e| e.into_inner());
    let opened = open(&link).map_err(|e| eprintln!("aliyun-idaas: {e}")).is_ok();
    let view = {
        let mut s = lock();
        let login = s.login.as_mut().filter(|l| l.id == id).ok_or_else(|| BridgeError::invalid("no IDaaS sign-in is waiting"))?;
        login.view.browser_opened |= opened;
        login.view.clone()
    };
    changed();
    Ok(view)
}

fn bad_link() -> BridgeError {
    BridgeError::new("IDAAS_BAD_LINK", "IDaaS 给的登录链接不在设置的 IDaaS 域名上，已拒绝", "The sign-in link IDaaS gave is not on the configured IDaaS domain; refused", false)
}

pub(crate) fn cancel_login() -> Status {
    let id = lock().login.as_ref().map(|l| l.id);
    if let Some(id) = id {
        end_login(id, "cancelled", None);
    }
    status()
}

async fn poll(id: u64, domain: String, device_code: Zeroizing<String>, interval: u64, expires_at: i64, cancel: CancellationToken) {
    let mut interval = interval;
    for _ in 0..MAX_POLLS {
        tokio::select! {
            _ = cancel.cancelled() => return,
            _ = tokio::time::sleep(SECOND * interval as u32) => {}
        }
        if now_ms() >= expires_at {
            break;
        }
        let answer = post_form("poll", &domain, TOKEN_PATH, &[("grant_type", DEVICE_GRANT), ("device_code", &device_code), ("client_id", CLIENT_ID)]).await;
        let (status, body) = match answer {
            Ok(a) => a,
            Err(_) => {
                interval = (interval + 1).min(60);
                continue;
            }
        };
        match text(&body, "error").as_deref() {
            Some("authorization_pending") => continue,
            Some("slow_down") => {
                interval = (interval + 5).min(60);
                continue;
            }
            Some("expired_token") => return end_login(id, "expired", None),
            Some("access_denied") => return end_login(id, "denied", None),
            Some(other) => return end_login(id, "error", Some(other.chars().filter(|c| c.is_ascii_alphanumeric() || *c == '_').take(64).collect())),
            None => {}
        }
        if cancel.is_cancelled() {
            return;
        }
        let Some(tokens) = tokens_of(&body).filter(|_| status < 400) else {
            if status >= 500 {
                interval = (interval + 1).min(60);
                continue;
            }
            return end_login(id, "error", Some(format!("HTTP {status}")));
        };
        let result = finish(id, &domain, tokens);
        match result {
            Ok(()) => end_login(id, "done", None),
            Err(e) => end_login(id, "error", Some(e.message_en)),
        }
        return;
    }
    end_login(id, "expired", None);
}

/// Stores the new session (only if this login is still the one running and the domain is unchanged).
fn finish(id: u64, domain: &str, tokens: Tokens) -> Result<(), BridgeError> {
    let refresh = tokens.refresh.as_ref().ok_or_else(|| bad_answer("no refresh_token (offline_access)"))?;
    if !lock().login.as_ref().is_some_and(|l| l.id == id && l.view.state == "waiting") || self::domain() != domain {
        return Err(BridgeError::failed("the sign-in was replaced"));
    }
    let user = user_of(tokens.id_token.as_deref());
    // The role stays only when the same person signs in again.
    let role = session().filter(|old| old.user.is_some() && old.user == user).and_then(|old| old.role.clone());
    write_row(SESSION, &Session { refresh_token: refresh.to_string(), user, role })?;
    let mut s = lock();
    forget_memory(&mut s);
    s.access = Some((tokens.access.clone(), now_ms() + tokens.expires_in * 1000));
    Ok(())
}

// --- the owner's other changes -------------------------------------------------------------------

pub(crate) async fn select_role(arn: &str) -> Result<Status, BridgeError> {
    let mut stored = session().filter(signed_in).ok_or_else(login_required)?;
    let known = lock().roles.clone();
    let roles = match known {
        Some(roles) => roles,
        None => list_roles().await?,
    };
    let role = roles.into_iter().find(|r| r.arn == arn).ok_or_else(|| BridgeError::invalid("That role is not one this IDaaS account may assume"))?;
    stored.role = Some(role);
    write_row(SESSION, &stored)?;
    Ok(changed())
}

pub(crate) fn set_sls_auth_mode(mode: AuthMode) -> Result<Status, BridgeError> {
    let mut c = config();
    c.sls_auth_mode = mode;
    write_row(CONFIG, &c)?;
    Ok(changed())
}

/// A new domain is another instance: the session there ends (the refresh token belongs to the old one).
pub(crate) fn set_domain(raw: &str) -> Result<Status, BridgeError> {
    let domain = check_domain(raw).map_err(BridgeError::invalid)?;
    let mut c = config();
    if domain == self::domain() {
        return Ok(status());
    }
    c.domain = Some(domain);
    write_row(CONFIG, &c)?;
    Ok(sign_out())
}

/// 退出 IDaaS: the stored session and every cache. The domain and the SLS mode stay.
pub(crate) fn sign_out() -> Status {
    let id = lock().login.as_ref().map(|l| l.id);
    if let Some(id) = id {
        end_login(id, "cancelled", None);
    }
    let _ = store().delete(SERVICE, SESSION);
    {
        let mut s = lock();
        forget_memory(&mut s);
        s.login = None;
    }
    changed()
}
