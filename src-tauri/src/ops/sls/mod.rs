//! Alibaba Cloud Log Service (SLS), READ ONLY: the owner browses logs ("原始日志") with a query and a time range.
//!
//! - One account for every site (Settings › 连接与凭据): an endpoint such as `ap-southeast-1.log.aliyuncs.com` (https
//!   only), and an AccessKey (ID + secret, optional STS token) kept by `creds` (`System::Sls`), bound to that endpoint.
//! - Every request is a signed GET (`get`, the only way out of this module): ListProject, ListLogStores, GetIndex,
//!   GetHistograms, GetLogs and GetContextLogs. Nothing here can write; queries with an analytic part must be a
//!   SELECT (`check_query`).
//! - Signature (SLS API 0.6.0): `Authorization: LOG <AccessKeyId>:<base64(hmac-sha1(secret, StringToSign))>`.
use std::borrow::Cow;

use reqwest::header::HeaderMap;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use url::Url;
use zeroize::Zeroizing;

use super::http;
use crate::ai_bridge::BridgeError;

const SYSTEM: &str = "SLS";
const VERB: &str = "GET";
pub const API_VERSION: &str = "0.6.0";
pub const MAX_LINES: u32 = 100;
pub const MAX_CONTEXT_LINES: u32 = 100;
pub const MAX_LIST: u32 = 500;
const MAX_QUERY: usize = 8 * 1024;
const MAX_FIELD_VALUES: u32 = 10;
/// Words that change data; refused outside quotes in a query's analytic part (SLS SQL only reads, this is belt and braces).
const WRITE_WORDS: &[&str] = &["insert", "update", "delete", "drop", "create", "alter", "truncate", "grant", "revoke", "call", "execute", "prepare", "merge"];

// --- settings ---------------------------------------------------------------------------------

/// Settings › SLS. `endpoint` is a host (`<region>.log.aliyuncs.com`); `region` derives it when it is left blank.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Settings {
    #[serde(default)]
    pub endpoint: String,
    #[serde(default)]
    pub region: Option<String>,
    #[serde(default)]
    pub default_project: Option<String>,
}

impl Settings {
    pub fn checked(self) -> Result<Settings, String> {
        let region = self.region.map(|r| r.trim().to_ascii_lowercase()).filter(|r| !r.is_empty());
        if let Some(r) = &region {
            check_region(r)?;
        }
        let endpoint = match (self.endpoint.trim(), &region) {
            ("", Some(r)) => format!("{r}.log.aliyuncs.com"),
            ("", None) => return Err("The SLS endpoint (or a region) is required".into()),
            (raw, _) => check_endpoint(raw)?,
        };
        let default_project = self.default_project.map(|p| p.trim().to_owned()).filter(|p| !p.is_empty());
        if let Some(p) = &default_project {
            check_name("project", p).map_err(|e| e.message_en)?;
        }
        Ok(Settings { endpoint, region, default_project })
    }

    /// The address the credential is bound to.
    pub fn address(&self) -> String {
        format!("https://{}", self.endpoint)
    }
}

pub(crate) fn check_region(region: &str) -> Result<(), String> {
    let ok = (2..=32).contains(&region.len()) && region.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') && !region.starts_with('-') && !region.ends_with('-');
    if ok {
        Ok(())
    } else {
        Err("The SLS region must look like ap-southeast-1".into())
    }
}

/// The endpoint host: `*.log.aliyuncs.com` or `*.sls.aliyuncs.com`, https only (`https://` may be typed), no path or port.
pub fn check_endpoint(raw: &str) -> Result<String, String> {
    let lower = raw.trim().to_ascii_lowercase();
    if lower.contains("://") && !lower.starts_with("https://") {
        return Err("The SLS endpoint must use https".into());
    }
    let host = lower.trim_start_matches("https://").trim_end_matches('/');
    let labels_ok = host.split('.').all(|l| !l.is_empty() && l.len() <= 63 && l.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') && !l.starts_with('-') && !l.ends_with('-'));
    let suffix_ok = [".log.aliyuncs.com", ".sls.aliyuncs.com"].iter().any(|s| host.ends_with(s) && host.len() > s.len());
    if host.len() <= 253 && labels_ok && suffix_ok {
        Ok(host.to_owned())
    } else {
        Err("The SLS endpoint must be a host such as ap-southeast-1.log.aliyuncs.com (*.log.aliyuncs.com or *.sls.aliyuncs.com)".into())
    }
}

/// A project (`a-z0-9-`) or logstore (`a-z0-9_-`) name, 2–63 characters, starting and ending with a letter or digit.
pub fn check_name(what: &str, name: &str) -> Result<(), BridgeError> {
    let extra = |c: char| c == '-' || (what == "logstore" && c == '_');
    let ok = (2..=63).contains(&name.len())
        && name.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || extra(c))
        && name.starts_with(|c: char| c.is_ascii_alphanumeric())
        && name.ends_with(|c: char| c.is_ascii_alphanumeric());
    if ok {
        Ok(())
    } else {
        Err(BridgeError::invalid(format!("{what} must be 2-63 lowercase letters, digits or '-'{}", if what == "logstore" { " / '_'" } else { "" })))
    }
}

// --- the target and signing -------------------------------------------------------------------

pub struct Target {
    /// `https://<endpoint>`; a project's calls go to `<project>.<endpoint>`.
    base: Url,
    access_key_id: String,
    secret: Zeroizing<String>,
    token: Option<Zeroizing<String>>,
    /// IDaaS mode: the role ARN whose STS signs each request (`aliyun_idaas::sts`); the fields above are then unused.
    role: Option<String>,
    pub default_project: Option<String>,
    /// The region the endpoint serves, when known (Settings' region, or a `<region>[-intranet].log.aliyuncs.com` endpoint).
    region: Option<String>,
    /// Tests: mock servers standing in for regions (`in_region`), and the regions `region_of` asks.
    #[cfg(test)]
    test_regions: Vec<(String, Url)>,
}

impl Target {
    pub fn new(settings: &Settings, access_key_id: String, secret: Zeroizing<String>, token: Option<Zeroizing<String>>) -> Result<Target, BridgeError> {
        let host = check_endpoint(&settings.endpoint).map_err(BridgeError::invalid)?;
        let base = Url::parse(&format!("https://{host}")).map_err(|_| BridgeError::invalid("The SLS endpoint is not a valid address"))?;
        let named = host.strip_suffix(".log.aliyuncs.com").map(|r| r.trim_end_matches("-intranet").trim_end_matches("-share"));
        let region = settings.region.clone().or_else(|| named.filter(|r| REGIONS.contains(r)).map(str::to_owned));
        Ok(Target {
            base,
            access_key_id,
            secret,
            token,
            role: None,
            default_project: settings.default_project.clone(),
            region,
            #[cfg(test)]
            test_regions: Vec::new(),
        })
    }

    /// IDaaS mode: every request is signed with `role`'s STS from `aliyun_idaas`, renewed there.
    pub fn idaas(settings: &Settings, role: String) -> Result<Target, BridgeError> {
        let mut t = Target::new(settings, String::new(), Zeroizing::new(String::new()), None)?;
        t.role = Some(role);
        Ok(t)
    }

    /// Tests: this target in IDaaS mode for `role`.
    #[cfg(test)]
    pub fn with_role(mut self, role: &str) -> Target {
        self.role = Some(role.to_owned());
        self
    }

    /// The same AccessKey at `region`'s SLS (`<region>.log.aliyuncs.com`). A mock server (an IP host, tests only:
    /// `check_endpoint` takes none) stands in for every region.
    fn in_region(&self, region: &str) -> Target {
        #[allow(unused_mut)]
        let mut base = if matches!(self.base.host(), Some(url::Host::Domain(_))) { Url::parse(&format!("https://{region}.log.aliyuncs.com")).unwrap_or_else(|_| self.base.clone()) } else { self.base.clone() };
        #[cfg(test)]
        if let Some((_, url)) = self.test_regions.iter().find(|(r, _)| r == region) {
            base = url.clone();
        }
        Target {
            base,
            access_key_id: self.access_key_id.clone(),
            secret: self.secret.clone(),
            token: self.token.clone(),
            role: self.role.clone(),
            default_project: self.default_project.clone(),
            region: Some(region.to_owned()),
            #[cfg(test)]
            test_regions: self.test_regions.clone(),
        }
    }

    /// A logstore kept in `region` (Settings › 站点与环境 stores its project's region, or `region_of` found it): this
    /// AccessKey at that region's SLS unless it is the region connected; None when it is, or when no region is given.
    /// A connected endpoint whose region is not known (a custom one) never stands in for another region.
    pub fn elsewhere(&self, region: Option<&str>) -> Option<Target> {
        let want = region?;
        (self.region.as_deref() != Some(want) && check_region(want).is_ok()).then(|| self.in_region(want))
    }

    /// The regions `region_of` asks: every SLS region (tests: their stand-ins).
    fn probe_regions(&self) -> Vec<String> {
        #[cfg(test)]
        if !self.test_regions.is_empty() {
            return self.test_regions.iter().map(|(r, _)| r.clone()).collect();
        }
        REGIONS.iter().map(|r| r.to_string()).collect()
    }

    /// Tests: mock servers standing in for SLS regions.
    #[cfg(test)]
    pub fn with_test_regions(mut self, regions: &[(&str, &str)]) -> Target {
        self.test_regions = regions.iter().map(|(r, url)| (r.to_string(), Url::parse(url).unwrap())).collect();
        self
    }

    /// A mock server stands in for SLS (an IP host: no project sub-domain).
    #[cfg(test)]
    pub fn at(url: &str, token: Option<&str>, default_project: Option<&str>) -> Target {
        Target {
            base: Url::parse(url).unwrap(),
            access_key_id: "test-key-id".into(),
            secret: Zeroizing::new("test-key-secret".into()),
            token: token.map(|t| Zeroizing::new(t.to_owned())),
            role: None,
            default_project: default_project.map(str::to_owned),
            region: None,
            test_regions: Vec::new(),
        }
    }

    /// What names this target for `ai_bridge::cache` (a digest: the credential never leaves it).
    pub fn cache_identity(&self) -> String {
        // IDaaS: the role and the address, not the STS (it rotates; the role's reach does not).
        if let Some(role) = &self.role {
            return crate::ai_bridge::cache::identity(&[self.base.as_str(), "idaas", role, self.default_project.as_deref().unwrap_or("")]);
        }
        let token = self.token.as_ref().map(|t| t.as_str()).unwrap_or("");
        crate::ai_bridge::cache::identity(&[self.base.as_str(), &self.access_key_id, &self.secret, token, self.default_project.as_deref().unwrap_or("")])
    }

    /// The project named, or the default one in Settings.
    pub fn project<'a>(&'a self, named: Option<&'a str>) -> Result<&'a str, BridgeError> {
        let project = named.map(str::trim).filter(|p| !p.is_empty()).or(self.default_project.as_deref()).ok_or_else(|| BridgeError::invalid("project is required (sls_projects lists them)"))?;
        check_name("project", project)?;
        Ok(project)
    }

    pub fn url(&self, project: Option<&str>, path: &str) -> Url {
        let mut url = self.base.clone();
        if let (Some(project), Some(url::Host::Domain(host))) = (project, self.base.host()) {
            let _ = url.set_host(Some(&format!("{project}.{host}")));
        }
        url.set_path(path);
        url
    }
}

/// StringToSign: VERB, Content-MD5, Content-Type, Date, the `x-log-*` / `x-acs-*` headers (lower-case names, sorted, one
/// `name:value` line each), then the resource: the path and, when there are any, the query parameters sorted by name as
/// `k=v` joined with `&` (raw values, not URL-encoded).
pub fn string_to_sign(verb: &str, content_md5: &str, content_type: &str, date: &str, headers: &[(&str, &str)], path: &str, query: &[(&str, &str)]) -> String {
    let mut log_headers: Vec<(String, &str)> = headers.iter().map(|(k, v)| (k.to_ascii_lowercase(), v.trim())).filter(|(k, _)| k.starts_with("x-log-") || k.starts_with("x-acs-")).collect();
    log_headers.sort();
    let mut out = format!("{verb}\n{content_md5}\n{content_type}\n{date}\n");
    for (k, v) in log_headers {
        out.push_str(&format!("{k}:{v}\n"));
    }
    out.push_str(path);
    if !query.is_empty() {
        let mut params: Vec<&(&str, &str)> = query.iter().collect();
        params.sort();
        out.push('?');
        out.push_str(&params.iter().map(|(k, v)| format!("{k}={v}")).collect::<Vec<_>>().join("&"));
    }
    out
}

pub fn signature(secret: &str, string_to_sign: &str) -> String {
    use base64::Engine;
    let key = ring::hmac::Key::new(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, secret.as_bytes());
    base64::engine::general_purpose::STANDARD.encode(ring::hmac::sign(&key, string_to_sign.as_bytes()).as_ref())
}

/// Every request this module sends: a signed GET. A project's request goes to the region that holds the project:
/// the one known for it (`region_of`'s), else the connected one, and when that one says the project is not there,
/// the region found to hold it (once; then known).
async fn get(t: &Target, project: Option<&str>, path: &str, query: &[(&str, String)]) -> Result<(HeaderMap, String), BridgeError> {
    let Some(name) = project else { return answered(send(t, None, path, query).await?) };
    let known = known_region(t, name);
    let away = t.elsewhere(known.as_deref());
    let first = away.as_ref().unwrap_or(t);
    let reply = send(first, project, path, query).await?;
    if !project_missing(&reply) {
        return answered(reply);
    }
    // Not in this region (or no longer in the one known): find the region that holds it and ask there.
    forget_region(t, name);
    let region = region_of(t, name).await?;
    // The region found may be the connected one itself (a stale region was asked first).
    let there = t.elsewhere(Some(&region));
    let there = there.as_ref().unwrap_or(t);
    if there.base == first.base {
        return answered(reply);
    }
    answered(send(there, project, path, query).await?)
}

/// A non-2xx answer in the owner's words.
fn answered((status, headers, text): (u16, HeaderMap, String)) -> Result<(HeaderMap, String), BridgeError> {
    if !(200..300).contains(&status) {
        return Err(with_where(sls_error(status, &text), &text, &headers));
    }
    Ok((headers, text))
}

/// The line and column SLS says a query went wrong at, and its request id, kept at the end of the error (the message
/// itself is cut at 300 characters): what to fix, and what to quote to Alibaba Cloud (CP UAT 2026-11-29 #18).
fn with_where(mut e: BridgeError, body: &str, headers: &HeaderMap) -> BridgeError {
    static AT: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| regex::Regex::new(r"(?i)\bline (\d{1,6}):(\d{1,6})").expect("pattern"));
    let message = serde_json::from_str::<Value>(body).ok().and_then(|v| v.get("errorMessage").and_then(Value::as_str).map(str::to_owned)).unwrap_or_default();
    let mut zh = Vec::new();
    let mut en = Vec::new();
    if let Some(c) = AT.captures(&message) {
        zh.push(format!("第 {} 行第 {} 列", &c[1], &c[2]));
        en.push(format!("line {}, column {}", &c[1], &c[2]));
    }
    let id = headers.get("x-log-requestid").and_then(|v| v.to_str().ok()).filter(|id| !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
    if let Some(id) = id {
        zh.push(format!("SLS 请求 ID：{id}"));
        en.push(format!("SLS request id {id}"));
    }
    if !zh.is_empty() {
        e.message_zh.push_str(&format!("（{}）", zh.join("；")));
        e.message_en.push_str(&format!(" ({})", en.join("; ")));
    }
    e
}

/// SLS answered that the project is not in the region asked.
fn project_missing((status, _, text): &(u16, HeaderMap, String)) -> bool {
    !(200..300).contains(status) && serde_json::from_str::<Value>(text).ok().and_then(|v| v.get("errorCode").and_then(Value::as_str).map(|c| c == "ProjectNotExist")).unwrap_or(false)
}

/// One signed GET to `t`, its status, headers and body as they came. In IDaaS mode an answer that the STS expired or
/// is wrong drops that role's STS, obtains a new one and sends once more.
async fn send(t: &Target, project: Option<&str>, path: &str, query: &[(&str, String)]) -> Result<(u16, HeaderMap, String), BridgeError> {
    let Some(role) = &t.role else { return send_once(t, None, project, path, query).await };
    // Boxed: the IDaaS steps would otherwise grow every SLS caller's future (deep investigations overflow the stack).
    Box::pin(async {
        let used = super::aliyun_idaas::sts(role).await?;
        let reply = send_once(t, Some(&used), project, path, query).await?;
        if !sts_rejected(&reply) {
            return Ok(reply);
        }
        super::aliyun_idaas::drop_sts(role, &used);
        let fresh = super::aliyun_idaas::sts(role).await?;
        send_once(t, Some(&fresh), project, path, query).await
    })
    .await
}

/// SLS says the security token expired or is not valid (or a 401 that names an expiry).
fn sts_rejected((status, _, text): &(u16, HeaderMap, String)) -> bool {
    let code = serde_json::from_str::<Value>(text).ok().and_then(|v| v.get("errorCode").and_then(Value::as_str).map(str::to_owned)).unwrap_or_default();
    matches!(code.as_str(), "SecurityTokenExpired" | "InvalidSecurityToken") || (*status == 401 && text.to_ascii_lowercase().contains("expire"))
}

/// One signed GET, with `sts` (IDaaS mode) or the target's own AccessKey.
async fn send_once(t: &Target, sts: Option<&super::aliyun_idaas::Sts>, project: Option<&str>, path: &str, query: &[(&str, String)]) -> Result<(u16, HeaderMap, String), BridgeError> {
    let (key_id, secret, token) = match sts {
        Some(s) => (s.access_key_id.as_str(), s.access_key_secret.as_str(), Some(s.security_token.as_str())),
        None => (t.access_key_id.as_str(), t.secret.as_str(), t.token.as_ref().map(|t| t.as_str())),
    };
    let mut url = t.url(project, path);
    if !query.is_empty() {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in query {
            pairs.append_pair(k, v);
        }
    }
    let date = httpdate::fmt_http_date(std::time::SystemTime::now());
    let mut headers: Vec<(&str, &str)> = vec![("x-log-apiversion", API_VERSION), ("x-log-signaturemethod", "hmac-sha1"), ("x-log-bodyrawsize", "0")];
    if let Some(token) = token {
        headers.push(("x-acs-security-token", token));
    }
    let raw_query: Vec<(&str, &str)> = query.iter().map(|(k, v)| (*k, v.as_str())).collect();
    let to_sign = Zeroizing::new(string_to_sign(VERB, "", "", &date, &headers, path, &raw_query));
    let authorization = Zeroizing::new(format!("LOG {key_id}:{}", signature(secret, &to_sign)));
    let mut request = http::client().get(url.clone()).header("Date", &date).header("Authorization", authorization.as_str());
    for (k, v) in &headers {
        request = request.header(*k, *v);
    }
    let response = http::send(request).await.map_err(|e| send_error(crate::sase_gate::is_open(), &url, &e))?;
    let status = response.status().as_u16();
    let response_headers = response.headers().clone();
    let text = http::body_text(SYSTEM, response).await?;
    Ok((status, response_headers, text))
}

fn json_of(text: &str) -> Result<Value, BridgeError> {
    serde_json::from_str(text).map_err(|_| http::bad_response(SYSTEM, "not JSON"))
}

/// A send that failed before any answer, in the owner's words. `gate_open`: the SASE gate (tests pass it).
pub(crate) fn send_error(gate_open: bool, url: &Url, error: &reqwest::Error) -> BridgeError {
    let host = url.host_str().unwrap_or("?");
    if !gate_open {
        return BridgeError::gate_blocked();
    }
    // A connection not made in time is the network, not the query: UNREACHABLE below.
    if error.is_timeout() && !error.is_connect() {
        return BridgeError::new("TIMEOUT", format!("SLS（{host}）没有及时应答：时间范围可能太大，缩短一点再试"), format!("SLS ({host}) did not answer in time: the time range may be too large; try a shorter one"), true);
    }
    BridgeError::new("UNREACHABLE", format!("连不上 SLS（{host}）：请检查网络和 endpoint 地址"), format!("Cannot reach SLS ({host}): check the network and the endpoint"), true)
}

/// SLS's `{"errorCode", "errorMessage"}` in the owner's words. The message is scrubbed and cut short.
pub fn sls_error(status: u16, body: &str) -> BridgeError {
    let parsed: Value = serde_json::from_str(body).unwrap_or(Value::Null);
    let code = parsed.get("errorCode").and_then(Value::as_str).unwrap_or("");
    let raw = parsed.get("errorMessage").and_then(Value::as_str).map(str::to_owned).unwrap_or_else(|| http::reason_of(body));
    let message = crate::ai_bridge::redact::scrub_text(&raw.chars().take(300).collect::<String>());
    let (zd, ed) = if message.is_empty() { (String::new(), String::new()) } else { (format!("：{message}"), format!(": {message}")) };
    let e = |c: &str, zh: String, en: String, retry: bool| BridgeError::new(c, zh, en, retry);
    match code {
        "SignatureNotMatch" | "InvalidAccessKeyId" | "InvalidAccessKeyId.NotFound" | "Unauthorized" => e(
            "CREDENTIALS_REJECTED",
            format!("SLS 拒绝了 AccessKey：AccessKey ID 或 Secret 不对、已停用，或没有读这里的权限，请到 设置 › 连接与凭据 检查（{code}）{zd}"),
            format!("SLS rejected the AccessKey: the ID or secret is wrong or disabled, or it may not read this; check Settings › Connections and credentials ({code}){ed}"),
            false,
        ),
        "SecurityTokenExpired" | "InvalidSecurityToken" => e("CREDENTIALS_REJECTED", format!("STS 安全令牌已过期或不对，请到 设置 › 连接与凭据 更新（{code}）"), format!("The STS security token expired or is wrong; update it in Settings › Connections and credentials ({code})"), false),
        "RequestTimeExpired" => e("CLOCK_SKEW", "这台电脑的时间和 SLS 相差太多，请校准系统时间后重试".into(), "This computer's clock is too far from SLS's; correct the system time and retry".into(), false),
        "ProjectNotExist" => e("NOT_FOUND", format!("SLS 里没有这个 project{zd}"), format!("No such SLS project{ed}"), false),
        "LogStoreNotExist" => e("NOT_FOUND", format!("这个 project 里没有这个 logstore{zd}"), format!("No such logstore in this project{ed}"), false),
        "IndexConfigNotExist" => e("NO_INDEX", "这个 logstore 没有开索引，查不了日志（需在阿里云控制台为它开启索引）".into(), "This logstore has no index, so its logs cannot be queried (enable an index in the Alibaba Cloud console)".into(), false),
        "QueryParseError" | "SQLError" | "SyntaxError" => e("QUERY_ERROR", format!("查询语句写错了{zd}"), format!("The query is not valid{ed}"), false),
        "ParameterInvalid" | "InvalidParameter" => e("QUERY_ERROR", format!("查询语句或参数写错了{zd}"), format!("The query or a parameter is not valid{ed}"), false),
        "ExceedQuota" | "ReadQuotaExceed" | "QuotaExceed" | "ProjectQpsExceed" | "RequestTooFrequent" => e("TOO_FREQUENT", format!("查得太频繁，SLS 暂时限流了，请稍等再试{zd}"), format!("Too many queries: SLS is throttling for now; wait a moment and retry{ed}"), true),
        _ if status >= 500 => e("SERVER_ERROR", format!("SLS 出错了（HTTP {status} {code}）{zd}"), format!("SLS failed (HTTP {status} {code}){ed}"), true),
        "" => http::status_error(SYSTEM, status, body),
        _ => e("FAILED", format!("SLS 返回 {code}{zd}"), format!("SLS answered {code}{ed}"), false),
    }
}

// --- arguments --------------------------------------------------------------------------------

/// `from` < `to`, unix seconds. Any length, as the SLS console (a long one may be slow; SLS then says it is incomplete).
pub fn check_range(from: i64, to: i64) -> Result<(), BridgeError> {
    if from < 0 || to <= from {
        return Err(BridgeError::invalid("from and to are unix seconds with from < to"));
    }
    Ok(())
}

/// The first `|` outside quotes splits the search from the analytic (SQL) part.
fn split_query(query: &str) -> (&str, Option<&str>) {
    let mut quote: Option<char> = None;
    for (i, c) in query.char_indices() {
        match (quote, c) {
            (Some(q), c) if c == q => quote = None,
            (None, '"' | '\'') => quote = Some(c),
            (None, '|') => return (&query[..i], Some(&query[i + 1..])),
            _ => {}
        }
    }
    (query, None)
}

/// `text` with everything inside quotes blanked out.
fn unquoted(text: &str) -> String {
    let mut quote: Option<char> = None;
    text.chars()
        .map(|c| match (quote, c) {
            (Some(q), c) if c == q => {
                quote = None;
                ' '
            }
            (Some(_), _) => ' ',
            (None, '"' | '\'') => {
                quote = Some(c);
                ' '
            }
            (None, c) => c,
        })
        .collect()
}

/// Everything wrong with a query under the read-only rules (empty: it may run): at most 8 KiB, no control
/// character; an analytic part must be one read-only SELECT.
pub fn query_problems(query: &str) -> Vec<&'static str> {
    let mut problems = Vec::new();
    if query.len() > MAX_QUERY || query.chars().any(|c| c.is_control() && c != '\t') {
        problems.push("the query is at most 8 KiB, on one line");
    }
    let (_, analytic) = split_query(query);
    let Some(sql) = analytic else { return problems };
    let bare = unquoted(sql).to_ascii_lowercase();
    let words: Vec<&str> = bare.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_')).filter(|w| !w.is_empty()).collect();
    if words.first() != Some(&"select") && words.first() != Some(&"with") {
        problems.push("the part after | must be a SELECT: Penguin only reads logs");
    }
    if bare.contains(';') || words.iter().any(|w| WRITE_WORDS.contains(w)) {
        problems.push("the query may only read: one SELECT, nothing that writes");
    }
    problems
}

/// `query_problems`' first problem as the refusal.
pub fn check_query(query: &str) -> Result<(), BridgeError> {
    match query_problems(query).first() {
        Some(problem) => Err(BridgeError::invalid(problem)),
        None => Ok(()),
    }
}

/// Whether a (checked) query has an analytic `|` part.
pub fn is_analytic(query: &str) -> bool {
    split_query(query).1.is_some()
}

fn query_or_all(query: Option<&str>) -> String {
    query.map(str::trim).filter(|q| !q.is_empty()).unwrap_or("*").to_owned()
}

fn check_topic(topic: Option<&str>) -> Result<(), BridgeError> {
    match topic {
        Some(t) if t.len() > 256 || t.chars().any(char::is_control) => Err(BridgeError::invalid("topic is at most 256 characters, on one line")),
        _ => Ok(()),
    }
}

/// The value distribution query of one field: the search part of `query`, then a read-only GROUP BY built here.
pub fn field_values_query(query: Option<&str>, field: &str) -> Result<String, BridgeError> {
    let field = field.trim();
    if field.is_empty() || field.len() > 256 || field.chars().any(char::is_control) {
        return Err(BridgeError::invalid("field is 1-256 characters, on one line"));
    }
    let base = query_or_all(query);
    check_query(&base)?;
    if split_query(&base).1.is_some() {
        return Err(BridgeError::invalid("the field distribution takes a search without a | part"));
    }
    let sql = format!("{base} | select \"{}\" as v, count(*) as n group by v order by n desc limit {MAX_FIELD_VALUES}", field.replace('"', "\"\""));
    check_query(&sql)?;
    Ok(sql)
}

/// ANSI colour and cursor escapes (`ESC [ … final`), and any other lone ESC, taken out of a log value.
pub fn strip_ansi(text: &str) -> Cow<'_, str> {
    if !text.contains('\u{1b}') {
        return Cow::Borrowed(text);
    }
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c != '\u{1b}' {
            out.push(c);
            continue;
        }
        if chars.peek() == Some(&'[') {
            chars.next();
            // Parameters and intermediates, then one final byte in @..~.
            for c in chars.by_ref() {
                if ('@'..='~').contains(&c) {
                    break;
                }
            }
        }
    }
    Cow::Owned(out)
}

// --- results ----------------------------------------------------------------------------------

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Project {
    pub name: String,
    pub description: String,
    pub region: String,
    pub status: String,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Projects {
    pub total: u64,
    pub projects: Vec<Project>,
    /// The owner's default project (Ops › 日志), which a call without a project reads.
    pub default_project: Option<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Logstores {
    pub total: u64,
    pub logstores: Vec<String>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Field {
    pub name: String,
    /// text, long, double or json.
    #[serde(rename = "type")]
    pub kind: String,
    pub alias: Option<String>,
    /// A json field's indexed sub-fields (`name` is `parent.child`).
    pub json_keys: Vec<Field>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Index {
    pub full_text: bool,
    pub fields: Vec<Field>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Bucket {
    pub from: i64,
    pub to: i64,
    pub count: u64,
    pub complete: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Histogram {
    pub buckets: Vec<Bucket>,
    /// The sum of the buckets: the number of logs the query matches over the range.
    pub total: u64,
    /// SLS read everything (`x-log-progress: Complete`, and every bucket complete); otherwise query again.
    pub complete: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Log {
    /// `__time__`, unix seconds.
    pub time: Option<i64>,
    pub source: Option<String>,
    pub topic: Option<String>,
    /// For `sls_context`: `__tag__:__pack_id__` and `__pack_meta__`, when SLS returns them.
    pub pack_id: Option<String>,
    pub pack_meta: Option<String>,
    /// The other `__tag__:<name>` values, by name.
    pub tags: Map<String, Value>,
    /// The log's fields, ANSI escapes taken out.
    pub fields: Map<String, Value>,
    /// GetContextLogs' `__index_number__`: negative before the chosen log, 0 for it, positive after.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub index: Option<i64>,
    /// AI answers only: each line of a pm2 batch a field holds, as its own application log (`applog::app_logs_json`).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_logs: Option<Vec<Value>>,
    /// AI answers only: the application logs left out of `app_logs` for the answer's size (the fields still hold them).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub app_logs_left_out: Option<usize>,
    /// AI answers only: each field whose strings held JSON or Node util.inspect text, read as JSON
    /// (`applog::unpacked_json`); the fields keep the original text.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unpacked: Option<Map<String, Value>>,
    /// AI answers only: `unpacked` was left out for the answer's size.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unpacked_left_out: Option<bool>,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Logs {
    pub logs: Vec<Log>,
    /// `x-log-count`: the lines in this page.
    pub count: u64,
    pub complete: bool,
    pub processed_rows: Option<u64>,
    pub elapsed_ms: Option<u64>,
    /// A next page exists: a full page of raw logs, or SQL rows past this page's LIMIT.
    #[serde(skip)]
    pub more: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldValue {
    pub value: Option<String>,
    pub count: u64,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct FieldValues {
    pub field: String,
    pub values: Vec<FieldValue>,
    pub complete: bool,
}

#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Context {
    pub logs: Vec<Log>,
    pub back_lines: u64,
    pub forward_lines: u64,
    pub complete: bool,
}

fn text(value: &Value) -> Option<String> {
    match value {
        Value::Null => None,
        Value::String(s) => Some(s.clone()),
        other => Some(other.to_string()),
    }
}

fn number(value: Option<&Value>) -> Option<i64> {
    match value? {
        Value::Number(n) => n.as_i64(),
        Value::String(s) => s.trim().parse().ok(),
        _ => None,
    }
}

fn header_u64(headers: &HeaderMap, name: &str) -> Option<u64> {
    headers.get(name)?.to_str().ok()?.trim().parse().ok()
}

fn complete(headers: &HeaderMap) -> bool {
    headers.get("x-log-progress").and_then(|v| v.to_str().ok()) == Some("Complete")
}

pub fn log_of(raw: &Value) -> Log {
    let mut log = Log { time: None, source: None, topic: None, pack_id: None, pack_meta: None, tags: Map::new(), fields: Map::new(), index: None, app_logs: None, app_logs_left_out: None, unpacked: None, unpacked_left_out: None };
    let Some(object) = raw.as_object() else { return log };
    for (key, value) in object {
        match key.as_str() {
            "__time__" => log.time = number(Some(value)),
            "__time_ns_part__" => {}
            "__source__" => log.source = text(value),
            "__topic__" => log.topic = text(value),
            "__tag__:__pack_id__" => log.pack_id = text(value),
            "__pack_meta__" | "__tag__:__pack_meta__" => log.pack_meta = text(value),
            "__index_number__" => log.index = number(Some(value)),
            k if k.starts_with("__tag__:") => {
                log.tags.insert(k.trim_start_matches("__tag__:").to_owned(), text(value).map(|v| json!(strip_ansi(&v))).unwrap_or(Value::Null));
            }
            k => {
                log.fields.insert(k.to_owned(), text(value).map(|v| json!(strip_ansi(&v))).unwrap_or(Value::Null));
            }
        }
    }
    log
}

// --- operations (all GET) ---------------------------------------------------------------------

fn list_bounds(offset: Option<u32>, size: Option<u32>) -> Result<(String, String), BridgeError> {
    let size = size.unwrap_or(100);
    if size == 0 || size > MAX_LIST {
        return Err(BridgeError::invalid(format!("size is 1-{MAX_LIST}")));
    }
    Ok((offset.unwrap_or(0).to_string(), size.to_string()))
}

fn name_filter(filter: Option<&str>) -> Result<String, BridgeError> {
    let filter = filter.map(str::trim).unwrap_or("");
    if filter.len() > 63 || filter.chars().any(|c| !(c.is_ascii_alphanumeric() || c == '-' || c == '_')) {
        return Err(BridgeError::invalid("the name filter is up to 63 letters, digits, '-' or '_'"));
    }
    Ok(filter.to_ascii_lowercase())
}

/// ListProject.
pub async fn projects(t: &Target, filter: Option<&str>, offset: Option<u32>, size: Option<u32>) -> Result<Projects, BridgeError> {
    let (offset, size) = list_bounds(offset, size)?;
    let mut query = vec![("offset", offset), ("size", size)];
    let filter = name_filter(filter)?;
    if !filter.is_empty() {
        query.push(("projectName", filter));
    }
    // Not `get`: no project to route, and `get` itself asks `region_of`, which lists projects.
    let (_, body) = answered(send(t, None, "/", &query).await?)?;
    let v = json_of(&body)?;
    let s = |p: &Value, k: &str| p.get(k).and_then(Value::as_str).unwrap_or("").to_owned();
    let projects = v.get("projects").and_then(Value::as_array).ok_or_else(|| http::bad_response(SYSTEM, "no projects"))?;
    Ok(Projects {
        total: v.get("total").and_then(Value::as_u64).unwrap_or(projects.len() as u64),
        projects: projects.iter().map(|p| Project { name: s(p, "projectName"), description: s(p, "description"), region: s(p, "region"), status: s(p, "status") }).collect(),
        default_project: t.default_project.clone(),
    })
}

/// ListLogStores.
pub async fn logstores(t: &Target, project: &str, filter: Option<&str>, offset: Option<u32>, size: Option<u32>) -> Result<Logstores, BridgeError> {
    check_name("project", project)?;
    let (offset, size) = list_bounds(offset, size)?;
    let mut query = vec![("offset", offset), ("size", size)];
    let filter = name_filter(filter)?;
    if !filter.is_empty() {
        query.push(("logstoreName", filter));
    }
    let (_, body) = get(t, Some(project), "/logstores", &query).await?;
    let v = json_of(&body)?;
    let names: Vec<String> = v.get("logstores").and_then(Value::as_array).ok_or_else(|| http::bad_response(SYSTEM, "no logstores"))?.iter().filter_map(Value::as_str).map(str::to_owned).collect();
    Ok(Logstores { total: v.get("total").and_then(Value::as_u64).unwrap_or(names.len() as u64), logstores: names })
}

fn fields_of(keys: Option<&Map<String, Value>>, prefix: &str) -> Vec<Field> {
    let mut fields: Vec<Field> = keys
        .into_iter()
        .flatten()
        .map(|(name, spec)| {
            let name = if prefix.is_empty() { name.clone() } else { format!("{prefix}.{name}") };
            Field {
                kind: spec.get("type").and_then(Value::as_str).unwrap_or("text").to_owned(),
                alias: spec.get("alias").and_then(Value::as_str).filter(|a| !a.is_empty()).map(str::to_owned),
                json_keys: fields_of(spec.get("json_keys").and_then(Value::as_object), &name),
                name,
            }
        })
        .collect();
    fields.sort_by(|a, b| a.name.cmp(&b.name));
    fields
}

/// GetIndex: the indexed fields (the left list) and whether full-text search is on.
pub async fn index(t: &Target, project: &str, logstore: &str) -> Result<Index, BridgeError> {
    Ok(index_of(&index_json(t, project, logstore).await?))
}

/// `index`, kept a short while in the AI bridge's cache (`ai_bridge::cache`, keyed by this target): a tool that reads
/// it on the way (sls_find, once per logstore per call) does not ask SLS again for every id.
pub async fn cached_index(t: &Target, project: &str, logstore: &str) -> Result<Index, BridgeError> {
    let args = json!({ "project": project, "logstore": logstore });
    let v = crate::ai_bridge::cache::through_inner("sls_index (inner)", &args, &t.cache_identity(), index_json(t, project, logstore)).await?;
    Ok(index_of(&v))
}

async fn index_json(t: &Target, project: &str, logstore: &str) -> Result<Value, BridgeError> {
    check_name("project", project)?;
    check_name("logstore", logstore)?;
    let (_, body) = get(t, Some(project), &format!("/logstores/{logstore}/index"), &[]).await?;
    json_of(&body)
}

fn index_of(v: &Value) -> Index {
    Index { full_text: v.get("line").is_some_and(|l| !l.is_null()), fields: fields_of(v.get("keys").and_then(Value::as_object), "") }
}

pub struct Search<'a> {
    pub project: &'a str,
    pub logstore: &'a str,
    pub from: i64,
    pub to: i64,
    pub query: Option<&'a str>,
    pub topic: Option<&'a str>,
}

impl Search<'_> {
    fn checked(&self) -> Result<String, BridgeError> {
        check_name("project", self.project)?;
        check_name("logstore", self.logstore)?;
        check_range(self.from, self.to)?;
        check_topic(self.topic)?;
        let query = query_or_all(self.query);
        check_query(&query)?;
        Ok(query)
    }

    fn params(&self, kind: &str, query: String) -> Vec<(&'static str, String)> {
        let mut params = vec![("type", kind.to_owned()), ("from", self.from.to_string()), ("to", self.to.to_string()), ("query", query)];
        if let Some(topic) = self.topic.filter(|t| !t.is_empty()) {
            params.push(("topic", topic.to_owned()));
        }
        params
    }
}

/// GetHistograms: the counts over the range (the bars above the logs) and their total.
pub async fn histogram(t: &Target, s: &Search<'_>) -> Result<Histogram, BridgeError> {
    let query = s.checked()?;
    let (headers, body) = get(t, Some(s.project), &format!("/logstores/{}", s.logstore), &s.params("histogram", query)).await?;
    let rows = json_of(&body)?;
    let rows = rows.as_array().ok_or_else(|| http::bad_response(SYSTEM, "histogram is not a list"))?;
    let buckets: Vec<Bucket> = rows
        .iter()
        .map(|b| Bucket {
            from: number(b.get("from")).unwrap_or(0),
            to: number(b.get("to")).unwrap_or(0),
            count: number(b.get("count")).unwrap_or(0).max(0) as u64,
            complete: b.get("progress").and_then(Value::as_str) == Some("Complete"),
        })
        .collect();
    Ok(Histogram { total: buckets.iter().map(|b| b.count).sum(), complete: complete(&headers) && buckets.iter().all(|b| b.complete), buckets })
}

/// One bucket's errors and warnings (`levels`), in the histogram's bucket order.
#[derive(Serialize, Debug, PartialEq)]
pub struct LevelCount {
    pub bad: u64,
    pub warn: u64,
}

/// The histogram split by level: `by` is how a level was told ("words": ERROR / WARN… in the text, full text on;
/// "level": a `level` field), `bad` / `warn` the totals. The rest of a bucket is its count minus both.
#[derive(Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Levels {
    pub by: &'static str,
    pub buckets: Vec<LevelCount>,
    pub bad: u64,
    pub warn: u64,
    pub complete: bool,
}

const BAD_WORDS: [&str; 4] = ["ERROR", "FATAL", "PANIC", "CRITICAL"];
const WARN_WORDS: [&str; 2] = ["WARN", "WARNING"];

/// `search` kept to logs naming one of `words` (and none of `not`), as bare words or as `level: <word>`.
fn level_query(search: &str, words: &[&str], not: &[&str], field: bool) -> String {
    let any = |ws: &[&str]| ws.iter().map(|w| if field { format!("level: {w}") } else { (*w).to_owned() }).collect::<Vec<_>>().join(" or ");
    let mut q = format!("({})", any(words));
    if !not.is_empty() {
        q = format!("{q} not ({})", any(not));
    }
    let search = search.trim();
    if search.is_empty() || search == "*" { q } else { format!("({search}) and {q}") }
}

/// The histogram's buckets split into errors and warnings (sls-colour B): four more GetHistograms over the same range,
/// all at once (errors, and warnings that are not errors, by a `level` field and by the words). The `level` field is
/// preferred when it finds any: a full-text search ignores case unless the index says otherwise, so by words a JSON
/// `"error":null` counts as an error. None when neither can be asked (refused, an analytic query): one colour.
pub async fn levels(t: &Target, s: &Search<'_>) -> Option<Levels> {
    let query = s.checked().ok()?;
    if is_analytic(&query) {
        return None;
    }
    let q = |words: &[&str], not: &[&str], field| level_query(&query, words, not, field);
    let (field_bad, field_warn, word_bad, word_warn) = (q(&BAD_WORDS, &[], true), q(&WARN_WORDS, &BAD_WORDS, true), q(&BAD_WORDS, &[], false), q(&WARN_WORDS, &BAD_WORDS, false));
    let one = |query| Search { query: Some(query), ..*s };
    let (fb, fw, wb, ww) = (one(&field_bad), one(&field_warn), one(&word_bad), one(&word_warn));
    let (fb, fw, wb, ww) = tokio::join!(histogram(t, &fb), histogram(t, &fw), histogram(t, &wb), histogram(t, &ww));
    let split = |by, bad: Result<Histogram, BridgeError>, warn: Result<Histogram, BridgeError>| -> Option<Levels> {
        let (bad, warn) = (bad.ok()?, warn.ok()?);
        (bad.buckets.len() == warn.buckets.len()).then(|| Levels {
            by,
            buckets: bad.buckets.iter().zip(&warn.buckets).map(|(b, w)| LevelCount { bad: b.count, warn: w.count }).collect(),
            bad: bad.total,
            warn: warn.total,
            complete: bad.complete && warn.complete,
        })
    };
    let (field, words) = (split("level", fb, fw), split("words", wb, ww));
    match field {
        Some(f) if f.bad + f.warn > 0 => Some(f),
        field => words.or(field),
    }
}

/// Whether `offset` pages this query: not for an analytic query with its own LIMIT (SLS answers it whole).
pub fn pages_by_offset(query: &str) -> bool {
    !(is_analytic(query) && split_query(query).1.is_some_and(|sql| sql.to_ascii_lowercase().split_whitespace().any(|w| w == "limit")))
}

/// `query` kept to one log topic, for a link (the page filters a topic in the query): `__topic__: "t" and (search) | sql`.
pub(crate) fn with_topic(query: &str, topic: &str) -> String {
    let (search, sql) = split_query(query);
    let topic = format!("__topic__: \"{}\"", topic.replace('\\', "\\\\").replace('"', "\\\""));
    let search = search.trim();
    let mut out = if search.is_empty() || search == "*" { topic } else { format!("{topic} and ({search})") };
    if let Some(sql) = sql {
        out.push_str(" |");
        out.push_str(sql);
    }
    out
}

/// A query's own trailing `LIMIT [offset,]n` (n ≥ 1), to tell the caller the next page's LIMIT. `None`: none, or
/// a form not read here (`LIMIT n OFFSET m`), when the caller is told the general form.
pub fn own_limit(query: &str) -> Option<(u64, u64)> {
    let sql = split_query(query).1?.to_ascii_lowercase();
    let (_, tail) = sql.rsplit_once("limit")?;
    let mut nums = tail.split(',').map(|n| n.trim().parse::<u64>());
    let (from, n) = match (nums.next()?, nums.next(), nums.next()) {
        (Ok(n), None, _) => (0, n),
        (Ok(from), Some(Ok(n)), None) => (from, n),
        _ => return None,
    };
    (n > 0).then_some((from, n))
}

/// GetLogs: one page (`line` ≤ 100 from `offset`), newest first when `reverse`.
pub async fn logs(t: &Target, s: &Search<'_>, line: Option<u32>, offset: Option<u32>, reverse: bool) -> Result<Logs, BridgeError> {
    let mut query = s.checked()?;
    let line = line.unwrap_or(MAX_LINES);
    if line == 0 || line > MAX_LINES {
        return Err(BridgeError::invalid(format!("line is 1-{MAX_LINES}")));
    }
    let offset = offset.unwrap_or(0);
    // SQL (analytic) pages with its own LIMIT offset,n: SLS ignores `line` for it and refuses an `offset` (CP UAT
    // 2026-11-29). One row past the page says whether another exists; a query with its own LIMIT answers whole.
    let analytic = is_analytic(&query);
    let own_limit = !pages_by_offset(&query);
    let params = if analytic {
        if !own_limit {
            query.push_str(&format!(" limit {offset},{}", line + 1));
        }
        let mut p = s.params("log", query);
        p.extend([("reverse", reverse.to_string()), ("powerSql", "false".to_owned())]);
        p
    } else {
        // A raw search asks SLS for each log's packId / packMeta (what sls_context needs); SLS adds them only so.
        query.push_str(" | with_pack_meta");
        let mut p = s.params("log", query);
        p.extend([("line", line.to_string()), ("offset", offset.to_string()), ("reverse", reverse.to_string()), ("powerSql", "false".to_owned())]);
        p
    };
    let (headers, body) = get(t, Some(s.project), &format!("/logstores/{}", s.logstore), &params).await?;
    let Value::Array(mut rows) = json_of(&body)? else { return Err(http::bad_response(SYSTEM, "logs are not a list")) };
    let more = if !analytic {
        rows.len() as u32 >= line
    } else if own_limit {
        false
    } else {
        let past = rows.len() as u32 > line;
        rows.truncate(line as usize);
        past
    };
    Ok(Logs {
        more,
        count: if analytic { rows.len() as u64 } else { header_u64(&headers, "x-log-count").unwrap_or(rows.len() as u64) },
        complete: complete(&headers),
        processed_rows: header_u64(&headers, "x-log-processed-rows"),
        elapsed_ms: header_u64(&headers, "x-log-elapsed-millisecond"),
        logs: rows.iter().map(log_of).collect(),
    })
}

/// The 10 most frequent values of `field` among the logs `s` matches.
pub async fn field_values(t: &Target, s: &Search<'_>, field: &str) -> Result<FieldValues, BridgeError> {
    let sql = field_values_query(s.query, field)?;
    let rows = sql_rows(t, &Search { query: Some(&sql), ..*s }).await?;
    Ok(FieldValues {
        field: field.trim().to_owned(),
        values: rows.rows.iter().map(|r| FieldValue { value: r.get("v").and_then(text).map(|v| strip_ansi(&v).into_owned()), count: number(r.get("n")).unwrap_or(0).max(0) as u64 }).collect(),
        complete: rows.complete,
    })
}

pub struct SqlRows {
    /// At most 100.
    pub rows: Vec<Value>,
    pub complete: bool,
    pub processed_rows: Option<u64>,
}

/// One analytic query (`search | select …`, checked read-only here): its first 100 rows.
pub async fn sql_rows(t: &Target, s: &Search<'_>) -> Result<SqlRows, BridgeError> {
    let query = s.checked()?;
    if !is_analytic(&query) {
        return Err(BridgeError::invalid("an analytic query has a | select part"));
    }
    let mut params = s.params("log", query);
    params.extend([("line", MAX_LINES.to_string()), ("offset", "0".to_owned()), ("reverse", "false".to_owned()), ("powerSql", "false".to_owned())]);
    let (headers, body) = get(t, Some(s.project), &format!("/logstores/{}", s.logstore), &params).await?;
    let rows = json_of(&body)?;
    let rows = rows.as_array().ok_or_else(|| http::bad_response(SYSTEM, "rows are not a list"))?;
    Ok(SqlRows { rows: rows.iter().take(MAX_LINES as usize).cloned().collect(), complete: complete(&headers), processed_rows: header_u64(&headers, "x-log-processed-rows") })
}

fn check_pack(what: &str, value: &str) -> Result<(), BridgeError> {
    if value.is_empty() || value.len() > 512 || !value.chars().all(|c| c.is_ascii_graphic()) {
        return Err(BridgeError::invalid(format!("{what} is the value a log of sls_logs carries (packId / packMeta)")));
    }
    Ok(())
}

/// GetContextLogs: up to 100 lines before (`back_lines`) and after (`forward_lines`) one log.
pub async fn context(t: &Target, project: &str, logstore: &str, pack_id: &str, pack_meta: &str, back_lines: u32, forward_lines: u32) -> Result<Context, BridgeError> {
    check_name("project", project)?;
    check_name("logstore", logstore)?;
    check_pack("packId", pack_id)?;
    check_pack("packMeta", pack_meta)?;
    if back_lines > MAX_CONTEXT_LINES || forward_lines > MAX_CONTEXT_LINES || back_lines + forward_lines == 0 {
        return Err(BridgeError::invalid(format!("backLines and forwardLines are 0-{MAX_CONTEXT_LINES}, not both 0")));
    }
    let params = [
        ("type", "context_log".to_owned()),
        ("pack_id", pack_id.to_owned()),
        ("pack_meta", pack_meta.to_owned()),
        ("back_lines", back_lines.to_string()),
        ("forward_lines", forward_lines.to_string()),
    ];
    let (_, body) = get(t, Some(project), &format!("/logstores/{logstore}"), &params).await?;
    let v = json_of(&body)?;
    let rows = v.get("logs").and_then(Value::as_array).ok_or_else(|| http::bad_response(SYSTEM, "no logs"))?;
    Ok(Context {
        logs: rows.iter().map(log_of).collect(),
        back_lines: number(v.get("back_lines")).unwrap_or(0).max(0) as u64,
        forward_lines: number(v.get("forward_lines")).unwrap_or(0).max(0) as u64,
        complete: v.get("progress").and_then(Value::as_str) == Some("Complete"),
    })
}

/// "测试连接": ListProject with size 1.
pub async fn check(t: &Target) -> Result<(), BridgeError> {
    projects(t, None, Some(0), Some(1)).await.map(|_| ())
}

// --- regions --------------------------------------------------------------------------------------

/// The regions SLS serves at `<region>.log.aliyuncs.com`, tried by `regions` so the owner never has to know theirs.
pub const REGIONS: &[&str] = &[
    "ap-southeast-1", "ap-southeast-3", "ap-southeast-5", "ap-southeast-6", "ap-southeast-7", "ap-northeast-1", "ap-northeast-2", "ap-south-1",
    "cn-hongkong", "cn-hangzhou", "cn-shanghai", "cn-qingdao", "cn-beijing", "cn-zhangjiakou", "cn-huhehaote", "cn-wulanchabu", "cn-shenzhen",
    "cn-heyuan", "cn-guangzhou", "cn-chengdu", "cn-nanjing", "cn-fuzhou", "us-east-1", "us-west-1", "eu-west-1", "eu-central-1", "me-east-1", "me-central-1",
];
const REGION_WAIT: std::time::Duration = std::time::Duration::from_secs(8);

#[derive(Serialize, Clone, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RegionFound {
    pub region: String,
    pub endpoint: String,
    pub projects: u64,
}

/// Every region where this AccessKey has projects, most projects first (ListProject, one line, in each region at once).
/// The key reaches only Alibaba Cloud's own `*.log.aliyuncs.com`. Nothing found: the key is refused everywhere (that
/// refusal), or no region answered (the first problem), or it simply has no project (empty).
pub async fn regions(t: &Target) -> Result<Vec<RegionFound>, BridgeError> {
    let probes = REGIONS.iter().map(|region| {
        (region.to_string(), format!("{region}.log.aliyuncs.com"), t.in_region(region))
    });
    regions_of(probes.collect()).await
}

async fn regions_of(probes: Vec<(String, String, Target)>) -> Result<Vec<RegionFound>, BridgeError> {
    let asked = probes.iter().map(|(region, endpoint, t)| async move {
        let answer = match tokio::time::timeout(REGION_WAIT, projects(t, None, Some(0), Some(1))).await {
            Ok(answer) => answer,
            Err(_) => Err(BridgeError::new("TIMEOUT", "SLS 没有及时应答", "SLS did not answer in time", true)),
        };
        (region.clone(), endpoint.clone(), answer)
    });
    let answers = futures::future::join_all(asked).await;
    let mut found: Vec<RegionFound> = answers.iter().filter_map(|(region, endpoint, answer)| answer.as_ref().ok().filter(|p| p.total > 0).map(|p| RegionFound { region: region.clone(), endpoint: endpoint.clone(), projects: p.total })).collect();
    if found.is_empty() {
        let errors: Vec<&BridgeError> = answers.iter().filter_map(|(_, _, answer)| answer.as_ref().err()).collect();
        let answered = answers.len() - errors.len();
        if answered == 0 {
            if let Some(refused) = errors.iter().find(|e| e.code == "CREDENTIALS_REJECTED").or(errors.first()) {
                return Err((*refused).clone());
            }
        }
    }
    found.sort_by(|a, b| b.projects.cmp(&a.projects).then_with(|| a.region.cmp(&b.region)));
    Ok(found)
}

// --- the region a project is kept in ----------------------------------------------------------------

/// Projects' regions found so far, by AccessKey and project (a project never moves region; one gone is looked up again).
static REGION_OF: std::sync::LazyLock<std::sync::Mutex<std::collections::HashMap<String, String>>> = std::sync::LazyLock::new(Default::default);

fn region_key(t: &Target, project: &str) -> String {
    format!("{}\n{project}", t.role.as_deref().unwrap_or(&t.access_key_id))
}

fn known_region(t: &Target, project: &str) -> Option<String> {
    REGION_OF.lock().unwrap_or_else(|e| e.into_inner()).get(&region_key(t, project)).cloned()
}

fn forget_region(t: &Target, project: &str) {
    REGION_OF.lock().unwrap_or_else(|e| e.into_inner()).remove(&region_key(t, project));
}

/// The region that holds `project`, as this AccessKey sees it: the one found before, else every region's project list
/// asked at once (ListProject by name; each within `REGION_WAIT`). None holds it: NOT_FOUND in plain words; nobody
/// answered: the first problem (the refusal first). Penguin finds it so nobody has to give or guess it.
pub async fn region_of(t: &Target, project: &str) -> Result<String, BridgeError> {
    check_name("project", project)?;
    if let Some(region) = known_region(t, project) {
        return Ok(region);
    }
    let asked = t.probe_regions().into_iter().map(|region| async move {
        let there = t.in_region(&region);
        let answer = tokio::time::timeout(REGION_WAIT, projects(&there, Some(project), Some(0), Some(100))).await.unwrap_or_else(|_| Err(BridgeError::new("TIMEOUT", "SLS 没有及时应答", "SLS did not answer in time", true)));
        (region, answer)
    });
    let answers = futures::future::join_all(asked).await;
    // ListProject's name filter is a fuzzy match: only the exact name counts; its own region field, else the one asked.
    let found = answers.iter().find_map(|(region, answer)| {
        let one = answer.as_ref().ok()?.projects.iter().find(|p| p.name == project)?;
        Some(if check_region(&one.region).is_ok() { one.region.clone() } else { region.clone() })
    });
    if let Some(region) = found {
        REGION_OF.lock().unwrap_or_else(|e| e.into_inner()).insert(region_key(t, project), region.clone());
        return Ok(region);
    }
    let errors: Vec<&BridgeError> = answers.iter().filter_map(|(_, answer)| answer.as_ref().err()).collect();
    if errors.len() == answers.len() {
        if let Some(first) = errors.iter().find(|e| e.code == "CREDENTIALS_REJECTED").or(errors.first()) {
            return Err((*first).clone());
        }
    }
    // A region that refused the key cannot see the project either; one that did not answer may hold it.
    let silent: Vec<(&str, &BridgeError)> = answers.iter().filter_map(|(region, answer)| answer.as_ref().err().filter(|e| e.code != "CREDENTIALS_REJECTED").map(|e| (region.as_str(), e))).collect();
    if let Some((_, first)) = silent.first() {
        let names = silent.iter().map(|(region, _)| *region).collect::<Vec<_>>().join(", ");
        return Err(BridgeError::new(
            "REGION_UNKNOWN",
            format!("暂时找不到 project {project} 在哪个 SLS 区域：这些区域没有应答（{names}），它可能就在其中，请稍后再试（{}）", first.message_zh),
            format!("Cannot tell yet which SLS region holds project {project}: these regions did not answer ({names}) and it may be in one of them; try again later ({})", first.message_en),
            true,
        ));
    }
    Err(BridgeError::new(
        "NOT_FOUND",
        format!("在所有 SLS 区域里都找不到 project {project}：名字可能写错了，或者这个 AccessKey 看不到它"),
        format!("No SLS region holds project {project} for this AccessKey: the name may be wrong, or the AccessKey cannot see it"),
        false,
    ))
}

/// Fills the logstores saved without a region (`region_of`, each project once); returns the ones it could not fill
/// (their index in `list`) and why. A stored region is kept.
pub async fn fill_regions(t: &Target, list: &mut [crate::sites::SiteSlsLogstore]) -> Vec<(usize, BridgeError)> {
    let mut projects: Vec<String> = list.iter().filter(|one| one.region.is_none()).map(|one| one.project.clone()).collect();
    projects.sort();
    projects.dedup();
    let found = futures::future::join_all(projects.iter().map(|p| region_of(t, p))).await;
    let by_project: Vec<(&String, Result<String, BridgeError>)> = projects.iter().zip(found).collect();
    let mut missing = Vec::new();
    for (i, one) in list.iter_mut().enumerate().filter(|(_, one)| one.region.is_none()) {
        match by_project.iter().find(|(p, _)| **p == one.project).map(|(_, r)| r) {
            Some(Ok(region)) => one.region = Some(region.clone()),
            Some(Err(e)) => missing.push((i, e.clone())),
            None => {}
        }
    }
    missing
}

// --- the key this computer's SLS tools already use ---------------------------------------------------

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct LocalKey {
    pub access_key_id: String,
    pub access_key_secret: String,
    /// Where it was found, for the owner (`~/.claude.json` …).
    pub from: String,
}

/// The AI tools whose MCP servers may hold an SLS AccessKey, in the order looked at: Claude Code, Codex (TOML),
/// Cursor, Gemini CLI, Windsurf.
pub const LOCAL_CONFIGS: &[&str] = &[".claude.json", ".codex/config.toml", ".cursor/mcp.json", ".gemini/settings.json", ".codeium/windsurf/mcp_config.json"];

/// The AccessKey this computer's other SLS tools are set up with: an `alibaba-sls` (or any) MCP server's
/// `ALIBABA_CLOUD_ACCESS_KEY_ID/SECRET` in one of `LOCAL_CONFIGS`, else the Alibaba Cloud CLI's current profile in
/// `~/.aliyun/config.json`. Read only when the owner presses the button; it goes to the owner's form only.
pub fn local_key(home: &std::path::Path) -> Option<LocalKey> {
    let read = |name: &str| std::fs::read_to_string(home.join(name)).ok().and_then(|text| serde_json::from_str::<Value>(&text).ok());
    for name in LOCAL_CONFIGS {
        let config = if name.ends_with(".toml") { std::fs::read_to_string(home.join(name)).ok().and_then(|text| codex_servers(&text)) } else { read(name) };
        if let Some(found) = config.as_ref().and_then(mcp_key) {
            return Some(LocalKey { from: format!("~/{name}"), ..found });
        }
    }
    let cli = read(".aliyun/config.json")?;
    let current = cli.get("current").and_then(Value::as_str).unwrap_or("default");
    let profiles = cli.get("profiles").and_then(Value::as_array)?;
    let profile = profiles.iter().find(|p| p.get("name").and_then(Value::as_str) == Some(current)).or(profiles.first())?;
    let field = |k: &str| profile.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned);
    Some(LocalKey { access_key_id: field("access_key_id")?, access_key_secret: field("access_key_secret")?, from: "~/.aliyun/config.json".into() })
}

/// Codex's `[mcp_servers.<name>.env]` tables as `{"mcpServers": {<name>: {"env": {...}}}}` (string values only).
fn codex_servers(text: &str) -> Option<Value> {
    let doc: toml_edit::DocumentMut = text.parse().ok()?;
    let servers = doc.get("mcp_servers")?.as_table_like()?;
    let mut out = Map::new();
    for (name, server) in servers.iter() {
        let Some(env) = server.as_table_like().and_then(|t| t.get("env")).and_then(|e| e.as_table_like()) else { continue };
        let env: Map<String, Value> = env.iter().filter_map(|(k, v)| v.as_str().map(|v| (k.to_owned(), Value::String(v.to_owned())))).collect();
        out.insert(name.to_owned(), json!({ "env": env }));
    }
    Some(json!({ "mcpServers": out }))
}

/// The first MCP server (`alibaba-sls` first) whose env holds an Alibaba Cloud AccessKey, at the top or in a project.
fn mcp_key(config: &Value) -> Option<LocalKey> {
    let projects = config.get("projects").and_then(Value::as_object).into_iter().flat_map(|p| p.values());
    let lists = std::iter::once(config.get("mcpServers")).chain(projects.map(|p| p.get("mcpServers")));
    let mut servers: Vec<(&String, &Value)> = lists.flat_map(|v| v.and_then(Value::as_object).into_iter().flatten()).collect();
    servers.sort_by_key(|(name, _)| name.as_str() != "alibaba-sls");
    servers.into_iter().find_map(|(_, server)| {
        let env = server.get("env")?;
        let field = |k: &str| env.get(k).and_then(Value::as_str).map(str::trim).filter(|v| !v.is_empty()).map(str::to_owned);
        Some(LocalKey { access_key_id: field("ALIBABA_CLOUD_ACCESS_KEY_ID")?, access_key_secret: field("ALIBABA_CLOUD_ACCESS_KEY_SECRET")?, from: String::new() })
    })
}

pub mod applog;
pub mod hint;
pub mod insight;
mod loose;

#[cfg(test)]
mod tests;
