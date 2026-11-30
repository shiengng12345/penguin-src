//! The Add Pulsar page's two checks of a Pulsar that is not saved yet.
//!
//! - `broker_check_draft`: the five gates (find the host, TLS handshake, log in
//!   with the token, read tenants and permissions, may it send and read) for
//!   the addresses and token the owner typed, with the timeout and certificate
//!   check the saved connection will use; then, beside gate 5, whether the
//!   broker serving a topic in use is reached as every send and live view
//!   reaches it (`BrokerReach`). Nothing is stored, nothing is written to the
//!   broker and no topic is loaded: no Producer, Reader or topic is made. Whether a
//!   token may send or read is read from what the broker says about that very
//!   token (authorization off, superuser, or a namespace grant for its role):
//!   the send token for sending, the reading token for reading. What cannot be
//!   read is "not verified", never guessed. UI only: the token is the owner's
//!   and never reaches the AI (the AI tests a saved Pulsar with
//!   `broker_test_connection`).
//! - `broker_find_local`: only when asked, whether a Pulsar answers on this
//!   computer's 6650 / 8080. No token involved: also an AI read tool.
use std::collections::HashMap;
use std::time::Duration;

use base64::Engine;
use serde::{Deserialize, Serialize};

use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use crate::broker::adapters::pulsar::binary::{self, BinaryClientConfig, BinaryError};
use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::ports::BrokerAdmin;
use crate::broker::stats_snapshot::{parse_namespace_snapshot, SnapshotTopic};

/// When the page sends none; the page sends the timeout the saved connection will use (Settings › Broker).
const CHECK_TIMEOUT_MS: u64 = 10_000;
const LOCAL_TIMEOUT_MS: u64 = 2_000;
/// Tenants whose namespaces are counted; namespaces whose grants are read.
const MAX_TENANTS: usize = 24;
const MAX_GRANT_READS: usize = 12;

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftCheckInput {
    pub service_url: String,
    pub admin_url: String,
    /// `admin_url` is the page's guess: the other guesses, tried in order when it does not answer as a Pulsar admin
    /// API. Empty for an address the owner typed: that one alone is tested.
    #[serde(default)]
    pub admin_fallbacks: Vec<String>,
    #[serde(default)]
    pub token: Option<String>,
    #[serde(default)]
    pub read_token: Option<String>,
    /// The saved connection's own timeout (1-120 s) and certificate check. A token is only ever sent with the
    /// certificate checked, as the save requires.
    #[serde(default)]
    pub timeout_ms: Option<u64>,
    #[serde(default)]
    pub tls_verify: Option<bool>,
}

/// One gate. `state`: ok | warn | skip | bad. `code` says what happened; the page words it.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DraftStage {
    pub key: &'static str,
    pub state: &'static str,
    pub code: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DraftTenant {
    pub name: String,
    /// None: its namespaces could not be listed.
    pub namespaces: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftCheck {
    /// Up to five, in order; a check stops at the first bad gate.
    pub stages: Vec<DraftStage>,
    /// ok | readOnly | readOnlyUnverified | unverified | limited | expired | rejected | unreachable | tls | admin | invalid
    pub outcome: &'static str,
    pub host: String,
    pub port: u16,
    /// The token's `sub` (or `role`) claim, read without trusting it.
    pub subject: Option<String>,
    pub tenants: Vec<DraftTenant>,
    /// The admin address gates 4 and 5 used: the first one tried that answered as a Pulsar admin API, else the
    /// address given. The page fills in a guess that answered.
    pub admin_url: String,
    /// The admin address answered as a Pulsar admin API (its version, or a refusal of the token): a guess is
    /// confirmed. Any other web page there is not.
    pub admin_answered: bool,
    pub broker_version: Option<String>,
    /// Gate 5, each side by its own token: None when the broker's word on it could not be read.
    pub can_send: Option<bool>,
    pub can_read: Option<bool>,
    /// How long each step waited at most.
    pub timeout_ms: u64,
    /// Part of gate 5's question (may it send and read), answered beside the gates: never a gate, never the outcome.
    pub broker_reach: BrokerReach,
}

/// The broker that serves one topic a producer or consumer is using, reached as every send and live view reaches it:
/// the lookup through the service address, then a connection to the broker it names (through the service address by
/// that broker's name when the broker is out of reach directly). The service address answering (gates 1-3) does not
/// show this: a cloud Pulsar's lookup can name a broker this computer cannot reach.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct BrokerReach {
    /// ok | bad | skip
    pub state: &'static str,
    /// ok: reached. bad: lookup (no broker named) | dns | refused | timeout | tls | rejected (the broker answered,
    /// refusing) | unreachable. skip: notChecked (an earlier gate stopped the check) | tenantsHidden (the tenant
    /// list was refused: not a superuser, so the list of loaded topics is refused too) | statsHidden (the broker's
    /// list of the topics it has loaded failed or was refused) | noTopicInUse (no producer or consumer on any of them).
    pub code: &'static str,
    /// The topic looked up.
    pub topic: Option<String>,
    /// The host:port the lookup named.
    pub broker: Option<String>,
    /// ok only, how: direct | serviceAddress (its own address did not answer within the route's head start, 2 s or a
    /// quarter of the timeout, so by its name through the service address) | proxy (the service address is a Pulsar
    /// proxy, which every connection to a broker goes through).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub via: Option<&'static str>,
    /// The admin API's own words when its list was refused, for the page's tooltip only.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LocalPulsar {
    pub service_url: Option<String>,
    pub admin_url: Option<String>,
    pub broker_version: Option<String>,
    /// What was tried, so a not-found answer can say where it looked.
    pub tried: Vec<String>,
}

// --- small pure pieces ---------------------------------------------------------------------------

/// `pulsar[+ssl]://host[:port][/]` -> (tls, host, port). One host only: the client takes no list.
pub(crate) fn service_address(url: &str) -> Option<(bool, String, u16)> {
    let url = url.trim();
    let lower = url.to_ascii_lowercase();
    let (tls, rest) = if lower.starts_with("pulsar+ssl://") {
        (true, &url["pulsar+ssl://".len()..])
    } else if lower.starts_with("pulsar://") {
        (false, &url["pulsar://".len()..])
    } else {
        return None;
    };
    if rest.contains(',') {
        return None;
    }
    let first = rest.split('/').next().unwrap_or_default();
    let (host, port) = match first.strip_prefix('[') {
        Some(bracketed) => {
            let (host, after) = bracketed.split_once(']')?;
            (host, after.strip_prefix(':'))
        }
        None => match first.rsplit_once(':') {
            Some((host, port)) => (host, Some(port)),
            None => (first, None),
        },
    };
    let port = match port {
        Some(port) => port.parse::<u16>().ok().filter(|port| *port > 0)?,
        None => if tls { 6651 } else { 6650 },
    };
    (!host.is_empty() && !host.contains(['@', ' '])).then(|| (tls, host.to_string(), port))
}

/// The claims a JWT says about itself (unverified: only to word the answer).
pub(crate) fn jwt_claims(token: &str) -> Option<(Option<String>, Option<i64>)> {
    let mut parts = token.trim().split('.');
    let (_, payload, _) = (parts.next()?, parts.next()?, parts.next()?);
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD.decode(payload.trim_end_matches('=')).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let subject = ["sub", "role"].iter().find_map(|key| claims.get(*key).and_then(|v| v.as_str()).map(str::to_string));
    Some((subject, claims.get("exp").and_then(serde_json::Value::as_i64)))
}

fn expired(token: &str) -> bool {
    let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    matches!(jwt_claims(token), Some((_, Some(exp))) if exp <= now)
}

fn role_of(token: &Option<String>) -> Option<String> {
    token.as_deref().and_then(jwt_claims).and_then(|(subject, _)| subject).filter(|role| !role.is_empty())
}

/// A version as Pulsar's `/brokers/version` answers it ("4.2.4", "3.0.0-SNAPSHOT"), not some other web page.
fn is_pulsar_version(answer: &str) -> bool {
    let answer = answer.trim();
    answer.len() <= 64
        && answer.starts_with(|c: char| c.is_ascii_digit())
        && answer.contains('.')
        && answer.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | '_' | '+'))
}

fn stage(key: &'static str, state: &'static str, code: &'static str, detail: Option<String>) -> DraftStage {
    DraftStage { key, state, code, detail }
}

/// What the grants say a role may do: (send, read), each None when unknown.
pub(crate) fn grants_for(role: &str, grants: &[HashMap<String, Vec<String>>]) -> (Option<bool>, Option<bool>) {
    let mut actions: Option<Vec<&str>> = None;
    for map in grants {
        for (name, list) in map {
            if name == role || name == "*" {
                actions.get_or_insert_with(Vec::new).extend(list.iter().map(String::as_str));
            }
        }
    }
    match actions {
        None => (None, None),
        Some(list) => (Some(list.contains(&"produce")), Some(list.contains(&"consume"))),
    }
}

/// The broker's own message, kept for the page's tooltip only (never in the step's words).
fn admin_error_detail(error: &BrokerError) -> Option<String> {
    (!error.message.is_empty()).then(|| error.message.chars().take(240).collect())
}

fn token_of(value: &Option<String>) -> Option<String> {
    value.as_deref().map(str::trim).filter(|token| !token.is_empty()).map(str::to_string)
}

fn binary_config(url: &str, token: Option<&str>, timeout_ms: u64, tls_verify: bool) -> BinaryClientConfig {
    BinaryClientConfig {
        broker_url: url.trim().to_string(),
        auth_type: if token.is_some() { "jwt" } else { "none" }.to_string(),
        token: token.map(str::to_string),
        tls_verify: tls_verify || token.is_some(),
        tls_ca_path: None,
        timeout_ms,
    }
}

// --- the check ------------------------------------------------------------------------------------

/// Gate 1: does the name resolve, and does the port take a connection on any address it resolves to (in order,
/// as the client tries them: a dead IPv6 route does not hide a working IPv4 one).
async fn reach(host: &str, port: u16, timeout_ms: u64) -> DraftStage {
    // As a URL writes it: an IPv6 literal (the only host with a ':') in brackets.
    let at = Some(if host.contains(':') { format!("[{host}]:{port}") } else { format!("{host}:{port}") });
    let lookup = tokio::time::timeout(Duration::from_millis(timeout_ms.min(5_000)), tokio::net::lookup_host((host, port))).await;
    let addresses: Vec<std::net::SocketAddr> = match lookup {
        Err(_) => return stage("host", "bad", "dnsTimeout", at),
        Ok(Err(_)) => return stage("host", "bad", "dns", at),
        Ok(Ok(addresses)) => addresses.collect(),
    };
    if addresses.is_empty() {
        return stage("host", "bad", "dns", at);
    }
    let deadline = tokio::time::Instant::now() + Duration::from_millis(timeout_ms);
    let mut last = "unreachable";
    for address in addresses {
        match tokio::time::timeout_at(deadline, tokio::net::TcpStream::connect(address)).await {
            Err(_) => return stage("host", "bad", "timeout", at),
            Ok(Ok(_)) => return stage("host", "ok", "reached", at),
            Ok(Err(error)) => last = if error.kind() == std::io::ErrorKind::ConnectionRefused { "refused" } else { "unreachable" },
        }
    }
    stage("host", "bad", last, at)
}

fn binary_failure(key: &'static str, error: &BinaryError) -> (DraftStage, &'static str) {
    match error {
        BinaryError::Tls(_) => (stage(key, "bad", "tlsFailed", None), "tls"),
        BinaryError::Timeout(_) => (stage(key, "bad", "binaryTimeout", None), "unreachable"),
        BinaryError::Configuration(_) => (stage(key, "bad", "badUrl", None), "invalid"),
        BinaryError::Connect(reason) if reason.contains("encrypted") => (stage(key, "bad", "tokenNeedsTls", None), "invalid"),
        _ => (stage(key, "bad", "binaryFailed", None), "unreachable"),
    }
}

pub async fn check_draft(input: DraftCheckInput) -> DraftCheck {
    let timeout_ms = input.timeout_ms.unwrap_or(CHECK_TIMEOUT_MS).clamp(1_000, 120_000);
    let token = token_of(&input.token);
    let read_token = token_of(&input.read_token);
    let any_token = token.is_some() || read_token.is_some();
    let tls_verify = input.tls_verify.unwrap_or(true) || any_token;
    let subject = role_of(&token).or_else(|| role_of(&read_token));
    let mut check = DraftCheck {
        stages: Vec::new(), outcome: "invalid", host: String::new(), port: 0, subject, tenants: Vec::new(),
        admin_url: input.admin_url.trim().to_string(), admin_answered: false, broker_version: None, can_send: None, can_read: None, timeout_ms,
        broker_reach: skipped("notChecked", None),
    };
    let Some((tls, host, port)) = service_address(&input.service_url) else {
        check.stages.push(stage("host", "bad", "badUrl", None));
        return check;
    };
    (check.host, check.port) = (host.clone(), port);

    // 1. host
    let reached = reach(&host, port, timeout_ms).await;
    let ok = reached.state == "ok";
    check.stages.push(reached);
    if !ok {
        check.outcome = "unreachable";
        return check;
    }

    // 2. TLS. A token only travels encrypted (the same rule the save applies), to every admin address tried.
    let plain_admin = std::iter::once(&input.admin_url).chain(&input.admin_fallbacks)
        .any(|url| crate::broker::capability::validate_admin_auth_transport(url.trim(), "jwt").is_err());
    if any_token && (!tls || plain_admin) {
        check.stages.push(stage("tls", "bad", "tokenNeedsTls", None));
        return check;
    }
    if tls {
        // The handshake alone, without logging in: a broker that hangs up on a login cannot pass for a bad certificate.
        match binary::tls_preflight(&binary_config(&input.service_url, None, timeout_ms, tls_verify), None).await {
            // Settings › Broker may turn the certificate check off (never with a token): then it is not called valid.
            Ok(()) => check.stages.push(stage("tls", "ok", if tls_verify { "secured" } else { "securedUnchecked" }, None)),
            Err(error) => {
                let (bad, outcome) = binary_failure("tls", &error);
                check.stages.push(bad);
                check.outcome = outcome;
                return check;
            }
        }
    } else {
        check.stages.push(stage("tls", "skip", "plain", None));
    }

    // 3. log in, with each token given (none: does this Pulsar need one).
    let logins: Vec<Option<&String>> = match (&token, &read_token) {
        (None, None) => vec![None],
        (send, read) => [send.as_ref(), read.as_ref()].into_iter().flatten().map(Some).collect(),
    };
    for login in logins {
        if let Err(error) = binary::probe(&binary_config(&input.service_url, login.map(String::as_str), timeout_ms, tls_verify)).await {
            let reading = login.is_some() && login == read_token.as_ref() && token.is_some();
            let failed = match (&error, login) {
                (BinaryError::Authentication(_) | BinaryError::Authorization(_), None) => (stage("login", "bad", "tokenRequired", None), "rejected"),
                (BinaryError::Authentication(_) | BinaryError::Authorization(_), Some(value)) if expired(value) => (stage("login", "bad", if reading { "readExpired" } else { "expired" }, None), "expired"),
                (BinaryError::Authentication(_) | BinaryError::Authorization(_), Some(_)) => (stage("login", "bad", if reading { "readRejected" } else { "rejected" }, None), "rejected"),
                // The host took the connection (and its TLS held) but the broker hung up on the login: it wants a
                // token, refuses this one, or the port is not a Pulsar's. Not a network fault, so never "unreachable".
                (BinaryError::Connect(reason), _) if !reason.contains("encrypted") => (stage("login", "bad", "hungUp", None), "rejected"),
                (other, _) => binary_failure("login", other),
            };
            check.stages.push(failed.0);
            check.outcome = failed.1;
            return check;
        }
    }
    check.stages.push(if any_token { stage("login", "ok", "accepted", check.subject.clone()) } else { stage("login", "skip", "noTokenNeeded", None) });

    admin_gates(&mut check, input.admin_url.trim(), &input.admin_fallbacks, &token, &read_token, timeout_ms, tls_verify).await;
    let reader = read_token.as_deref().or(token.as_deref());
    check.broker_reach = broker_reach(&check, &input.service_url, reader, timeout_ms, tls_verify).await;
    check
}

/// What a token may do by the broker's own word on it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Rights {
    /// The broker checks no permission: anyone who may connect may send and read.
    Off,
    /// Readable runtime configuration with authorization on: only a superuser may read it.
    Superuser,
    /// Neither could be read: the namespace grants decide, if they can be read.
    Grants,
}

async fn rights(admin: &PulsarAdminRest, with_token: bool) -> Rights {
    match admin.authorization_enabled().await {
        Ok(Some(false)) => Rights::Off,
        Ok(Some(true)) if with_token => Rights::Superuser,
        _ => Rights::Grants,
    }
}

/// Up to MAX_GRANT_READS namespaces' grants, through `admin`; stops at the first refusal.
async fn read_grants(admin: &PulsarAdminRest, tenants: &[DraftTenant]) -> Vec<HashMap<String, Vec<String>>> {
    let mut grants = Vec::new();
    'read: for tenant in tenants {
        for namespace in admin.list_namespaces(&tenant.name).await.unwrap_or_default() {
            if grants.len() >= MAX_GRANT_READS {
                break 'read;
            }
            let short = namespace.rsplit('/').next().unwrap_or(&namespace).to_string();
            match admin.namespace_permissions(&tenant.name, &short).await {
                Ok(map) => grants.push(map),
                Err(_) => break 'read,
            }
        }
    }
    grants
}

/// What `/brokers/version` says of an address: a Pulsar admin API answers its version, or refuses the token (the token
/// then decides). Nothing, a timeout, a failed handshake or some other web page is not one.
fn answers(version: &Result<String, BrokerError>) -> bool {
    match version {
        Ok(answer) => is_pulsar_version(answer),
        Err(error) => matches!(error.code, BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden),
    }
}

/// Gates 4 and 5, through the admin address: what the reading token sees, then what each token may do. `fallbacks`:
/// the page's other guesses, tried in order while the address before does not answer as a Pulsar admin API.
async fn admin_gates(check: &mut DraftCheck, admin_url: &str, fallbacks: &[String], token: &Option<String>, read_token: &Option<String>, timeout_ms: u64, tls_verify: bool) {
    // Reading uses the read token when one is given, else the one token; sending only ever the send token.
    let reader = read_token.clone().or_else(|| token.clone());

    // 4. tenants and permissions, through the first address that answers. None answering: the first, as it answered.
    let mut tried = Vec::new();
    for url in std::iter::once(admin_url).chain(fallbacks.iter().map(|url| url.trim())) {
        let admin = match PulsarAdminRest::new(url.to_string(), timeout_ms, tls_verify, reader.clone()) {
            Ok(admin) => admin,
            // A later guess that is no address is passed over: the first one's failure is the one to say.
            Err(_) if !tried.is_empty() => continue,
            Err(error) => {
                check.stages.push(stage("tenants", "bad", "adminInvalid", admin_error_detail(&error)));
                check.outcome = "admin";
                return;
            }
        };
        let version = admin.broker_version().await;
        let answered = answers(&version);
        tried.push((url, admin, version));
        if answered {
            break;
        }
    }
    let pick = if tried.last().is_some_and(|(_, _, version)| answers(version)) { tried.len() - 1 } else { 0 };
    let (url, admin, version) = tried.swap_remove(pick);
    check.admin_url = url.to_string();
    // `/brokers/version` only asks who you are, never for admin rights: refused there, the token is not this Pulsar's.
    let refused_token = matches!(&version, Err(e) if matches!(e.code, BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden));
    check.broker_version = version.ok().filter(|answer| is_pulsar_version(answer)).map(|answer| answer.trim().to_string());
    let (tenants_stage, stop) = match admin.list_tenants().await {
        Ok(mut names) => {
            names.sort();
            for name in names {
                let namespaces = if check.tenants.len() < MAX_TENANTS { admin.list_namespaces(&name).await.ok() } else { None };
                check.tenants.push(DraftTenant { name, namespaces: namespaces.map(|list| list.len()) });
            }
            (stage("tenants", "ok", "listed", None), None)
        }
        Err(error) => {
            let refused = matches!(error.code, BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden);
            let (state, code, stop) = match error.code {
                _ if refused && reader.as_deref().is_some_and(expired) => ("bad", "adminExpired", Some("expired")),
                _ if refused && refused_token => ("bad", if reader.is_some() { "adminRejected" } else { "adminNeedsToken" }, Some("rejected")),
                // Logged in at gate 3, and only the tenant list is refused (Pulsar answers 401 or 403 to a valid token
                // without admin rights): sending and reading do not need those rights.
                _ if refused => ("warn", "notAllowed", None),
                BrokerErrorCode::TlsError => ("bad", "adminTls", Some("tls")),
                BrokerErrorCode::SourceUnavailable | BrokerErrorCode::Timeout => ("bad", "adminUnreachable", Some("admin")),
                _ => ("bad", "adminFailed", Some("admin")),
            };
            (stage("tenants", state, code, admin_error_detail(&error)), stop)
        }
    };
    check.admin_answered = (check.broker_version.is_some() || refused_token) && tenants_stage.code != "adminFailed";
    let readable = tenants_stage.state == "ok";
    check.stages.push(tenants_stage);
    if let Some(outcome) = stop {
        check.outcome = outcome;
        return;
    }

    // 5. may each token do its part, by the broker's word on that token, never by sending.
    let read_rights = rights(&admin, reader.is_some()).await;
    let send_rights = match (token, &reader) {
        // A read token alone never sends.
        (None, Some(_)) => None,
        (Some(send), Some(read)) if send != read => Some(match PulsarAdminRest::new(check.admin_url.clone(), timeout_ms, tls_verify, Some(send.clone())) {
            Ok(sender) if read_rights != Rights::Off => rights(&sender, true).await,
            Ok(_) => Rights::Off,
            Err(_) => Rights::Grants,
        }),
        _ => Some(read_rights),
    };
    let (send_role, read_role) = (role_of(token), role_of(&reader));
    let needs_grants = (read_rights == Rights::Grants && read_role.is_some()) || (send_rights == Some(Rights::Grants) && send_role.is_some());
    let grants = if needs_grants { read_grants(&admin, &check.tenants).await } else { Vec::new() };
    let can_send = match send_rights {
        None => Some(false),
        Some(Rights::Off | Rights::Superuser) => Some(true),
        Some(Rights::Grants) => send_role.and_then(|role| grants_for(&role, &grants).0),
    };
    let can_read = match read_rights {
        Rights::Off | Rights::Superuser => Some(true),
        // The tenant list needs admin rights (or no permission checks), and those may read.
        Rights::Grants => read_role.and_then(|role| grants_for(&role, &grants).1).or(readable.then_some(true)),
    };
    let code = match (can_send, can_read) {
        _ if send_rights.is_none() => "noSendToken",
        (Some(true), Some(true)) if read_rights == Rights::Off => if reader.is_some() { "noAuthorization" } else { "noTokenBoth" },
        (Some(true), Some(true)) if read_rights == Rights::Superuser && send_rights == Some(Rights::Superuser) => "superuser",
        (Some(true), Some(true)) => "bothGranted",
        // Any other mix: the page words each side from canSend / canRead.
        _ => "rights",
    };
    check.outcome = match (can_send, can_read) {
        (Some(true), Some(true)) => "ok",
        (Some(false), Some(true)) => "readOnly",
        // A read token alone never sends by the owner's rule (nothing refused it): read-only, its reading not shown.
        (_, None) if send_rights.is_none() => "readOnlyUnverified",
        (Some(false), _) | (_, Some(false)) => "limited",
        _ => "unverified",
    };
    check.stages.push(stage("access", if check.outcome == "ok" { "ok" } else { "warn" }, code, None));
    (check.can_send, check.can_read) = (can_send, can_read);
}

fn skipped(code: &'static str, detail: Option<String>) -> BrokerReach {
    BrokerReach { state: "skip", code, topic: None, broker: None, via: None, detail }
}

/// One topic a producer or consumer is using on the broker that answers `admin`, by that broker's `broker-stats/topics`
/// (which loads nothing, Phase 0 V6c); system topics (`__…`) passed over. A lookup of a topic in a bundle no broker owns
/// makes a broker take the bundle and load every topic in it (Invariant 9); a client on the topic normally keeps its
/// bundle owned, so looking it up normally loads nothing. The snapshot can be up to 60 s old: if the topic's clients
/// left and its bundle was unloaded inside that window, the lookup could load that bundle. Ok(None): no topic in use.
async fn topic_in_use(admin: &PulsarAdminRest) -> Result<Option<String>, BrokerError> {
    let raw = admin.get_broker_stats_topics().await?;
    let in_use = |topic: &SnapshotTopic| {
        topic.publisher_count.unwrap_or(0) > 0
            || topic.subscriptions.as_ref().is_some_and(|subscriptions| subscriptions.values().any(|sub| sub.consumer_count.unwrap_or(0) > 0))
    };
    for namespace in raw.as_object().into_iter().flat_map(|namespaces| namespaces.keys()) {
        let Some((tenant, short)) = namespace.split_once('/') else { continue };
        let Ok(snapshot) = parse_namespace_snapshot(&raw, tenant, short) else { continue };
        let found = snapshot.topics.into_iter().find(|(name, topic)| in_use(topic) && !name.rsplit('/').next().unwrap_or_default().starts_with("__"));
        if let Some((name, _)) = found {
            return Ok(Some(name));
        }
    }
    Ok(None)
}

/// After gate 5, with the token gate 4 listed with: one topic in use, looked up and its broker reached (`BrokerReach`).
/// Only when gate 4 listed the tenants (a superuser, or no permission checks); it changes no gate and not the outcome.
async fn broker_reach(check: &DraftCheck, service_url: &str, reader: Option<&str>, timeout_ms: u64, tls_verify: bool) -> BrokerReach {
    match check.stages.iter().find(|stage| stage.key == "tenants").map(|stage| stage.state) {
        Some("ok") => {}
        Some("warn") => return skipped("tenantsHidden", None),
        _ => return skipped("notChecked", None),
    }
    let found = match PulsarAdminRest::new(check.admin_url.clone(), timeout_ms, tls_verify, reader.map(str::to_string)) {
        Ok(admin) => topic_in_use(&admin).await,
        Err(error) => Err(error),
    };
    let topic = match found {
        Ok(Some(topic)) => topic,
        Ok(None) => return skipped("noTopicInUse", None),
        Err(error) => return skipped("statsHidden", admin_error_detail(&error)),
    };
    let (state, code, broker, via) = match binary::reach_topic_broker(&binary_config(service_url, reader, timeout_ms, tls_verify), &topic).await {
        Ok((broker, via)) => ("ok", "reached", Some(broker), Some(via)),
        Err((broker, code)) => ("bad", code, broker, None),
    };
    BrokerReach { state, code, topic: Some(topic), broker, via, detail: None }
}

// --- this computer ------------------------------------------------------------------------------

/// Asks `service` (a Pulsar handshake, no token) and `admin_url` (its admin API, no token).
pub async fn find_local(service: &str, admin_url: &str, timeout_ms: u64) -> LocalPulsar {
    let tried = [service, admin_url].iter().map(|url| url.split_once("://").map_or(*url, |(_, at)| at).to_string()).collect();
    let mut found = LocalPulsar { tried, ..LocalPulsar::default() };
    // A broker that asks for a token still answered as a Pulsar.
    if matches!(binary::probe(&binary_config(service, None, timeout_ms, true)).await, Ok(()) | Err(BinaryError::Authentication(_)) | Err(BinaryError::Authorization(_))) {
        found.service_url = Some(service.into());
    }
    if let Ok(admin) = PulsarAdminRest::new(admin_url.into(), timeout_ms, true, None) {
        match admin.broker_version().await {
            Ok(version) if is_pulsar_version(&version) => (found.admin_url, found.broker_version) = (Some(admin_url.into()), Some(version.trim().to_string())),
            Err(e) if matches!(e.code, BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden) => found.admin_url = Some(admin_url.into()),
            _ => {}
        }
    }
    found
}

/// Where tests send the look: never this computer's real Pulsar. A port nothing listens on, unless a test points
/// it at its own listeners (the AI contract test, so a look made before the permission check is counted).
#[cfg(test)]
static LOCAL_FOR_TESTS: std::sync::Mutex<Option<(String, String)>> = std::sync::Mutex::new(None);

#[cfg(test)]
pub fn local_targets_for_tests(service: &str, admin_url: &str) {
    *LOCAL_FOR_TESTS.lock().unwrap_or_else(|e| e.into_inner()) = Some((service.into(), admin_url.into()));
}

fn local_targets() -> (String, String) {
    #[cfg(test)]
    return LOCAL_FOR_TESTS.lock().unwrap_or_else(|e| e.into_inner()).clone().unwrap_or_else(|| ("pulsar://127.0.0.1:9".into(), "http://127.0.0.1:9".into()));
    #[cfg(not(test))]
    ("pulsar://127.0.0.1:6650".into(), "http://127.0.0.1:8080".into())
}

#[tauri::command]
pub async fn broker_check_draft(input: DraftCheckInput) -> Result<DraftCheck, String> {
    Ok(check_draft(input).await)
}

#[tauri::command]
pub async fn broker_find_local() -> Result<LocalPulsar, String> {
    let (service, admin_url) = local_targets();
    Ok(find_local(&service, &admin_url, LOCAL_TIMEOUT_MS).await)
}

#[cfg(test)]
#[path = "draft_check_tests.rs"]
mod tests;
