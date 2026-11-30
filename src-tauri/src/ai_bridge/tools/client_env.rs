//! The Client's environments for the AI, and calls that use them. The AI sees
//! an environment's address and variable names, never a secret value; a call
//! names its environment and the app adds the environment's headers
//! (`X_ENV_TAG` -> `x-env-tag`, `TOKEN` -> `authorization`) here, only for a
//! target on that environment's own address. The MCP process never holds a
//! credential. Same environment lists the Client UI reads
//! (src/workbench/client/penguinEnvironments.ts).
use serde_json::{json, Value};

use super::{add, blocking, described as d, object, redact_secrets, str_arg, summary, text, to_json, Spec};
use crate::ai_bridge::{authorize, BridgeError, FnTool};

pub(crate) const PROTOCOLS: [&str; 3] = ["grpc-web", "grpc", "sdk"];
const LIST_KEYS: [(&str, &str); 3] = [
    ("grpc-web", "penguin-grpc-web-environments"),
    ("grpc", "penguin-grpc-environments"),
    ("sdk", "penguin-sdk-environments"),
];
const DEFAULT_HEADERS_KEY: &str = "penguin-default-headers";
const MAX_SIDECAR_INPUT: usize = 1024 * 1024;

#[derive(Clone, Debug)]
pub(crate) struct ClientEnv {
    pub protocol: &'static str,
    pub id: String,
    /// Empty: the environment has no site in Settings (none written, or removed since); it is listed but never a call target.
    pub site: String,
    pub name: String,
    pub vars: Vec<(String, String)>,
}

impl ClientEnv {
    pub fn var(&self, name: &str) -> Option<&str> {
        self.vars.iter().find(|(k, _)| k.trim().eq_ignore_ascii_case(name)).map(|(_, v)| v.trim()).filter(|v| !v.is_empty())
    }

    /// The address a call of this protocol goes to (native gRPC: `GRPC_URL`, else its own `URL`).
    pub fn url(&self) -> Option<&str> {
        if self.protocol == "grpc" {
            if let Some(url) = self.var("GRPC_URL") {
                return Some(url);
            }
        }
        self.var("URL")
    }

    /// `url` with each `{{NAME}}` filled from this environment (one without a value stays as it is): where a call goes
    /// once a variable the address uses is filled in (aiSettingsApply.ts `signingAddresses` does the same).
    pub fn resolved_url(&self) -> Option<String> {
        static NAME: std::sync::OnceLock<regex::Regex> = std::sync::OnceLock::new();
        let re = NAME.get_or_init(|| regex::Regex::new(r"\{\{\s*(\w+)\s*\}\}").unwrap());
        let url = self.url()?;
        Some(re.replace_all(url, |c: &regex::Captures| self.var(&c[1]).map(str::to_owned).unwrap_or_else(|| format!("{{{{{}}}}}", &c[1]))).into_owned())
    }

    /// The headers the environment adds to a call: `x-env-tag` and `authorization`.
    pub fn default_headers(&self) -> Vec<(&'static str, String)> {
        let mut out = Vec::new();
        if let Some(tag) = self.var("X_ENV_TAG") {
            out.push(("x-env-tag", tag.to_string()));
        }
        if let Some(token) = self.var("TOKEN") {
            out.push(("authorization", if token.starts_with("Bearer ") { token.to_string() } else { format!("Bearer {token}") }));
        }
        out
    }

    /// The values `redacted` masks (TOKEN, keys...): what a call with this environment carries and an answer must not echo.
    pub fn secret_values(&self) -> Vec<String> {
        self.vars
            .iter()
            .filter(|(k, v)| {
                let mut row = json!({ "key": k, "value": v });
                redact_secrets(&mut row);
                row["value"] != json!(v)
            })
            .map(|(_, v)| v.trim().to_string())
            .collect()
    }

    /// What the AI may see: names, address, variables with every secret value masked.
    pub fn redacted(&self) -> Value {
        let mut variables: Value = self.vars.iter().map(|(k, v)| json!({ "key": k, "value": v })).collect();
        redact_secrets(&mut variables);
        json!({
            "protocol": self.protocol,
            "site": (!self.site.is_empty()).then_some(&self.site),
            "name": self.name,
            // The address as the AI (and client_plan_call) sees it: a user:password or a token in it is masked.
            "url": self.url().map(crate::ai_bridge::redact::scrub_all),
            "variables": variables,
            "defaultHeaderNames": self.default_headers().iter().map(|(k, _)| *k).collect::<Vec<_>>(),
        })
    }
}

/// `(scheme, host, port)`; an address without a scheme (native gRPC `host:port`) is read as http.
pub(crate) fn origin(url: &str) -> Option<(String, String, u16)> {
    let url = url.trim();
    let full = if url.contains("://") { url.to_string() } else { format!("http://{url}") };
    let parsed = reqwest::Url::parse(&full).ok()?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.username().is_empty() || parsed.password().is_some() {
        return None;
    }
    Some((parsed.scheme().to_string(), parsed.host_str()?.to_ascii_lowercase(), parsed.port_or_known_default()?))
}

pub(crate) fn origin_text(url: &str) -> String {
    origin(url).map(|(s, h, p)| format!("{s}://{h}:{p}")).unwrap_or_else(|| "?".into())
}

/// Credentials go only to the environment's own address.
pub(crate) fn same_origin(target: &str, env: &ClientEnv) -> Result<(), BridgeError> {
    let base = env.url().ok_or_else(|| BridgeError::invalid(format!("environment {}/{} has no URL", env.site, env.name)))?;
    match (origin(target), origin(base)) {
        (Some(a), Some(b)) if a == b => Ok(()),
        _ => Err(BridgeError::invalid(format!(
            "url {} is not environment {}/{}'s address {}; Penguin sends an environment's credentials only to its own address",
            origin_text(target),
            env.site,
            env.name,
            origin_text(base)
        ))),
    }
}

/// Every stored environment of `protocol` (all three when none).
pub(crate) fn environments(protocol: Option<&str>) -> Result<Vec<ClientEnv>, BridgeError> {
    let conn = crate::db::open_product_db_shared().map_err(BridgeError::failed)?;
    environments_in(&conn, protocol)
}

/// An environment whose site is not in Settings (none, or one removed since) is listed without a site.
fn environments_in(conn: &rusqlite::Connection, protocol: Option<&str>) -> Result<Vec<ClientEnv>, BridgeError> {
    let sites: Vec<String> = crate::sites::try_list_sites(conn).map_err(BridgeError::failed)?.into_iter().map(|s| s.key).collect();
    let mut out = Vec::new();
    for (p, key) in LIST_KEYS {
        if protocol.is_some_and(|want| want != p) {
            continue;
        }
        let raw: Option<String> = rusqlite::OptionalExtension::optional(conn.query_row("SELECT value FROM app_kv WHERE key = ?1", [key], |r| r.get(0)))
            .map_err(|e| BridgeError::failed(e.to_string()))?;
        let Some(raw) = raw else { continue };
        let list: Value = serde_json::from_str(&raw).map_err(|_| BridgeError::failed(format!("the {p} environment list cannot be read")))?;
        for env in list.as_array().into_iter().flatten() {
            let name = env["name"].as_str().unwrap_or("").trim().to_string();
            if name.is_empty() {
                continue;
            }
            let site = env["site"].as_str().unwrap_or("").trim();
            let site = sites.iter().find(|known| known.eq_ignore_ascii_case(site)).cloned().unwrap_or_default();
            let vars = env["variables"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|v| Some((v["key"].as_str()?.to_string(), v["value"].as_str().unwrap_or("").to_string())))
                .collect();
            out.push(ClientEnv { protocol: p, id: env["id"].as_str().unwrap_or("").to_string(), site, name, vars });
        }
    }
    Ok(out)
}

/// One environment by name (and site, needed when two sites share the name).
pub(crate) fn find_env(protocol: &str, site: Option<&str>, name: &str) -> Result<ClientEnv, BridgeError> {
    let conn = crate::db::open_product_db_shared().map_err(BridgeError::failed)?;
    find_in(&conn, protocol, site, name)
}

/// Why `site` has no Client environment of `protocol` (named `env`, when given), checked in the order the owner
/// fixes it: the site, its environments, another protocol, the Client address. None: none of these applies.
/// Only site keys, environment names and protocols go in: never a value.
fn why_empty(conn: &rusqlite::Connection, protocol: Option<&str>, site: &str, env: Option<&str>) -> Result<Option<Value>, BridgeError> {
    let sites = crate::sites::try_list_sites(conn).map_err(BridgeError::failed)?;
    let Some(found) = sites.iter().find(|s| s.key.eq_ignore_ascii_case(site.trim())) else {
        let keys: Vec<&str> = sites.iter().map(|s| s.key.as_str()).collect();
        let message = format!("site {} is not in Settings › 站点与环境; sites: {}", site.trim(), keys.join(", "));
        return Ok(Some(json!({ "reason": "site_not_found", "sites": keys, "message": message })));
    };
    let key = found.key.as_str();
    if found.environments.is_empty() {
        let message = format!("site {key} has no environments yet; the owner adds one in Settings › 站点与环境 › {key} (site_env_upsert asks the owner first)");
        return Ok(Some(json!({ "reason": "no_environments", "message": message })));
    }
    // Site environments are codes, Client entries names (`QA T` is QA_T, sites::codes_on): compare by code.
    let codes = crate::sites::codes_on(conn, key).map_err(BridgeError::failed)?;
    let code_of = |n: &str| codes.iter().find(|(name, _)| *name == n.to_lowercase()).map_or_else(|| n.to_string(), |(_, c)| c.clone());
    let named = |code: &str| env.is_none_or(|want| want.eq_ignore_ascii_case(code) || code_of(want).eq_ignore_ascii_case(code));
    let client = environments_in(conn, None)?;
    // environments_in already spells each entry's site as the stored key.
    let on_site: Vec<&ClientEnv> = client.iter().filter(|e| e.site == key && named(&code_of(&e.name))).collect();
    let address = |p: Option<&str>| if p == Some("grpc") { "GRPC_URL or URL" } else { "URL" };
    if let Some(p) = protocol {
        let mut others: std::collections::BTreeMap<&str, Vec<&str>> = Default::default();
        for e in on_site.iter().filter(|e| e.protocol != p) {
            others.entry(e.protocol).or_default().push(&e.name);
        }
        if !others.is_empty() {
            let has: Vec<String> = others.iter().map(|(o, names)| format!("{o} has: {}", names.join(", "))).collect();
            let message = format!(
                "{key} has no {p} environment{}; {}. Pass that protocol, or the owner adds the {p} address ({}) in Settings › 站点与环境 › {key} › {} › Client",
                env.map(|n| format!(" {n}")).unwrap_or_default(),
                has.join("; "),
                address(Some(p)),
                env.unwrap_or("<environment>")
            );
            return Ok(Some(json!({ "reason": "protocol_mismatch", "otherProtocols": others, "message": message })));
        }
    }
    let configured = |n: &str| on_site.iter().any(|e| protocol.is_none_or(|p| e.protocol == p) && code_of(&e.name).eq_ignore_ascii_case(n));
    let missing: Vec<&str> = found.environments.iter().map(|e| e.env.as_str()).filter(|n| named(n) && !configured(n)).collect();
    if missing.is_empty() {
        return Ok(None);
    }
    let places: Vec<String> = missing.iter().map(|n| format!("{key} × {n}")).collect();
    let paths: Vec<String> = missing.iter().map(|n| format!("Settings › 站点与环境 › {key} › {n} › Client")).collect();
    let message = format!(
        "{} is a site environment but has no {}Client address yet ({}). The owner adds it in {}, or gives the address to the AI (settings_client_env_set asks the owner first)",
        places.join(", "),
        protocol.map(|p| format!("{p} ")).unwrap_or_default(),
        address(protocol),
        paths.join(", ")
    );
    let unconfigured: Vec<Value> = missing.iter().map(|n| json!({ "site": key, "env": n })).collect();
    Ok(Some(json!({ "reason": "not_configured", "unconfigured": unconfigured, "message": message })))
}

fn find_in(conn: &rusqlite::Connection, protocol: &str, site: Option<&str>, name: &str) -> Result<ClientEnv, BridgeError> {
    let (all, unsited): (Vec<ClientEnv>, Vec<ClientEnv>) = environments_in(conn, Some(protocol))?.into_iter().partition(|e| !e.site.is_empty());
    let site = site.map(str::trim).filter(|s| !s.is_empty());
    let mut hits: Vec<&ClientEnv> = all
        .iter()
        .filter(|e| e.name.eq_ignore_ascii_case(name.trim()) && site.is_none_or(|s| e.site.eq_ignore_ascii_case(s)))
        .collect();
    match hits.len() {
        1 => Ok(hits.remove(0).clone()),
        0 if site.is_none() && unsited.iter().any(|e| e.name.eq_ignore_ascii_case(name.trim())) => Err(BridgeError::invalid(format!(
            "{protocol} environment {} has no site (or its site was removed), so Penguin cannot use it; add the site and the environment in Settings › 站点与环境 and enter its variables there",
            name.trim()
        ))),
        0 => {
            if let Some(hint) = site.map(|s| why_empty(conn, Some(protocol), s, Some(name.trim()))).transpose()?.flatten() {
                return Err(BridgeError::invalid(hint["message"].as_str().unwrap_or_default()));
            }
            let known: Vec<String> = all.iter().map(|e| format!("{}/{}", e.site, e.name)).collect();
            Err(BridgeError::invalid(format!("no {protocol} environment {}{}; environments: {}", site.map(|s| format!("{s}/")).unwrap_or_default(), name.trim(), known.join(", "))))
        }
        _ => {
            let sites: Vec<&str> = hits.iter().map(|e| e.site.as_str()).collect();
            Err(BridgeError::invalid(format!("environment {} is on several sites ({}); pass site", name.trim(), sites.join(", "))))
        }
    }
}

/// `headers` plus the environment's, where the caller set no header of that name.
fn add_headers(headers: &mut Vec<(String, String)>, env: &ClientEnv) -> bool {
    let mut token = false;
    for (key, value) in env.default_headers() {
        if headers.iter().any(|(k, _)| k.trim().eq_ignore_ascii_case(key)) {
            continue;
        }
        token |= key == "authorization";
        headers.push((key.to_string(), value));
    }
    token
}

fn protocol_arg(args: &Value) -> Result<&'static str, BridgeError> {
    let p = str_arg(args, "protocol").unwrap_or("");
    PROTOCOLS.iter().copied().find(|k| *k == p).ok_or_else(|| BridgeError::invalid("protocol must be grpc-web, grpc or sdk"))
}

async fn list(args: Value) -> Result<Value, BridgeError> {
    let protocol = str_arg(&args, "protocol").map(str::to_owned);
    let site = str_arg(&args, "site").map(str::to_owned);
    authorize(&super::client::READ, None, None, summary("读取 Client 环境".into(), "Client".into(), "list environments", String::new())).await?;
    let conn = crate::db::open_product_db_shared().map_err(BridgeError::failed)?;
    list_in(&conn, protocol.as_deref(), site.as_deref())
}

fn list_in(conn: &rusqlite::Connection, protocol: Option<&str>, site: Option<&str>) -> Result<Value, BridgeError> {
    let site = site.map(str::trim).filter(|s| !s.is_empty());
    let items: Vec<Value> = environments_in(conn, protocol)?.iter().filter(|e| site.is_none_or(|s| e.site.eq_ignore_ascii_case(s))).map(ClientEnv::redacted).collect();
    let mut out = json!({ "items": items, "total": items.len() });
    // An empty answer for a named site says why (output only: items and total keep their meaning).
    if let (true, Some(site)) = (items.is_empty(), site) {
        if let Some(hint) = why_empty(conn, protocol, site, None)? {
            out["hint"] = hint;
        }
    }
    Ok(out)
}

async fn resolve(args: Value) -> Result<Value, BridgeError> {
    let protocol = protocol_arg(&args)?;
    let name = str_arg(&args, "environmentName").ok_or_else(|| BridgeError::invalid("environmentName is required"))?.to_string();
    let site = str_arg(&args, "site").map(str::to_owned);
    authorize(&super::client::READ, None, None, summary(format!("读取 Client 环境 {name}"), "Client".into(), "resolve environment", String::new())).await?;
    let env = find_env(protocol, site.as_deref(), &name)?;
    Ok(env.redacted())
}

async fn default_headers(args: Value) -> Result<Value, BridgeError> {
    let protocol = str_arg(&args, "protocol").map(str::to_owned);
    authorize(&super::client::READ, None, None, summary("读取默认请求头".into(), "Client".into(), "read default headers", String::new())).await?;
    let raw = blocking(|| crate::db::app_value_get_internal(DEFAULT_HEADERS_KEY.into())).await?;
    let mut parsed: Value = raw.and_then(|r| serde_json::from_str(&r).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    if let Some(p) = protocol {
        parsed = json!({ p.clone(): parsed.get(&p).cloned().unwrap_or(json!([])) });
    }
    redact_secrets(&mut parsed);
    Ok(json!({ "headers": parsed }))
}

/// One Client call through the app. `environmentName`: the app adds that environment's headers, and the target
/// must be on its address. grpc / sdk run the Client's sidecar (`input`), grpc-web goes through the app's HTTP
/// proxy (`request`), the same paths the Client UI uses.
/// The check point of a call, before any app data is read: `client.call`; then the environment (if named), its
/// address against the target.
pub(crate) async fn check_call(protocol: &str, args: &Value, url: &str, title: String, preview: String) -> Result<Option<ClientEnv>, BridgeError> {
    let name = str_arg(args, "environmentName");
    let site = str_arg(args, "site");
    if name.is_none() && origin(url).is_none() {
        return Err(BridgeError::invalid("the url must be an http(s) or host:port address without user or password"));
    }
    let named = name.map(|n| format!(" ({}{n})", site.map(|s| format!("{s}/")).unwrap_or_default())).unwrap_or_default();
    let operation = if name.is_some() { "Client call with the environment's headers (TOKEN when it has one)" } else { "Client call" };
    authorize(&super::client::CALL, None, None, summary(title.clone(), format!("{}{named}", origin_text(url)), operation, preview.clone())).await?;
    let Some(name) = name else { return Ok(None) };
    let env = find_env(protocol, site, name)?;
    same_origin(url, &env)?;
    Ok(Some(env))
}

/// One Client call through the app. `environmentName`: the app adds that environment's headers, and the target
/// must be on its address. grpc / sdk run the Client's sidecar (`input`), grpc-web goes through the app's HTTP
/// proxy (`request`), the same paths the Client UI uses.
async fn call(args: Value) -> Result<Value, BridgeError> {
    let protocol = protocol_arg(&args)?;
    if protocol == "grpc-web" {
        let request = args.get("request").cloned().ok_or_else(|| BridgeError::invalid("request is required for grpc-web"))?;
        let url = str_arg(&request, "url").ok_or_else(|| BridgeError::invalid("request.url is required"))?.to_string();
        let mut headers: Vec<(String, String)> = request["headers"].as_object().into_iter().flatten().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect();
        let env = check_call(protocol, &args, &url, format!("Client 调用 {}", path_of(&url)), String::new()).await?;
        if let Some(env) = &env {
            add_headers(&mut headers, env);
        }
        let secrets = carried_secrets(env.as_ref(), None);
        let req = crate::proxy::HttpProxyRequest {
            url,
            method: str_arg(&request, "method").unwrap_or("POST").to_string(),
            headers: headers.into_iter().collect(),
            body: None,
            body_base64: str_arg(&request, "bodyBase64").map(str::to_owned),
            request_id: str_arg(&args, "requestId").map(str::to_owned),
        };
        // The owner can open this call in Penguin: what was sent (environment headers included) and what came back.
        let sent = json!({ "url": req.url, "method": req.method, "headers": req.headers, "bodyBase64": req.body_base64 });
        let answer = crate::proxy::http_proxy(req).await;
        crate::ai_bridge::ai_calls::record("client", json!({ "protocol": protocol, "environment": place(env.as_ref()), "request": sent, "answer": answer }));
        return without(to_json(answer), &secrets);
    }
    let input = str_arg(&args, "input").ok_or_else(|| BridgeError::invalid("input is required for grpc and sdk"))?;
    if input.len() > MAX_SIDECAR_INPUT {
        return Err(BridgeError::invalid("input is larger than 1 MiB"));
    }
    let mut parsed: Value = serde_json::from_str(input).map_err(|_| BridgeError::invalid("input is not JSON"))?;
    if !parsed.is_object() {
        return Err(BridgeError::invalid("input is not a JSON object"));
    }
    let url = parsed["url"].as_str().unwrap_or("").to_string();
    // Native gRPC input carries `{name: value}`, JS-SDK input `[{key, value, enabled}]`; each keeps its shape.
    let as_object = parsed["metadata"].is_object();
    let mut metadata: Vec<(String, String)> = match &parsed["metadata"] {
        Value::Object(map) => map.iter().filter_map(|(k, v)| Some((k.clone(), v.as_str()?.to_string()))).collect(),
        other => other
            .as_array()
            .into_iter()
            .flatten()
            .filter(|m| m["enabled"].as_bool() != Some(false))
            .filter_map(|m| Some((m["key"].as_str()?.to_string(), m["value"].as_str().unwrap_or("").to_string())))
            .collect(),
    };
    let what = parsed["servicePath"].as_str().or(parsed["methodName"].as_str()).unwrap_or("").to_string();
    let preview = parsed.get("body").map(|b| b.as_str().map(str::to_owned).unwrap_or_else(|| b.to_string())).unwrap_or_default();
    let env = check_call(protocol, &args, &url, format!("Client 调用 {what}"), preview).await?;
    if let Some(env) = &env {
        add_headers(&mut metadata, env);
    }
    let secrets = carried_secrets(env.as_ref(), None);
    parsed["metadata"] = if as_object {
        Value::Object(metadata.into_iter().map(|(k, v)| (k, Value::String(v))).collect())
    } else {
        metadata.iter().map(|(k, v)| json!({ "key": k, "value": v, "enabled": true })).collect()
    };
    let (kind, dir) = if protocol == "grpc" { (crate::node_sidecar::SidecarKind::GrpcNative, "grpc") } else { (crate::node_sidecar::SidecarKind::Sdk, "sdk") };
    // The child loads packages only from the app's own directory for the protocol.
    parsed["packagesDir"] = Value::String(crate::packages::get_packages_dir(dir.into()).map_err(BridgeError::failed)?);
    let output = crate::node_sidecar::node_sidecar_run(kind, parsed.to_string(), args.get("timeoutMs").and_then(Value::as_u64), str_arg(&args, "requestId").map(str::to_owned), None).await;
    // The owner can open this call in Penguin: the input as sent (environment headers included) and the whole answer.
    if let Some(map) = parsed.as_object_mut() {
        map.remove("packagesDir");
    }
    let got = match &output {
        Ok(o) => json!({ "code": o.code, "stdout": o.stdout, "stderr": o.stderr }),
        Err(error) => json!({ "error": error }),
    };
    crate::ai_bridge::ai_calls::record("client", json!({ "protocol": protocol, "environment": place(env.as_ref()), "input": parsed, "output": got }));
    sidecar_answer(output, &secrets)
}

/// The environment a call used, as the recorded call names it.
fn place(env: Option<&ClientEnv>) -> Value {
    env.map(|e| json!({ "site": e.site, "name": e.name })).unwrap_or(Value::Null)
}

/// The credentials a call with `env` carries (its masked variables; for a signed call, its signing key too).
pub(crate) fn carried_secrets(env: Option<&ClientEnv>, signing_variable: Option<&str>) -> Vec<String> {
    let Some(env) = env else { return Vec::new() };
    let mut values = env.secret_values();
    if let Some(variable) = signing_variable {
        if let Ok(Some(key)) = crate::client_signing::signing_key_value(env.id.clone(), variable.to_string()) {
            values.push(key);
        }
    }
    crate::ai_bridge::redact::known_secrets(values.iter().map(String::as_str))
}

/// An answer (or its error) with the call's own credentials removed, should the target echo one back.
pub(crate) fn without(result: Result<Value, BridgeError>, secrets: &[String]) -> Result<Value, BridgeError> {
    use crate::ai_bridge::redact;
    match result {
        Ok(mut value) => {
            redact::remove_known(&mut value, secrets);
            Ok(value)
        }
        Err(error) => Err(redact::remove_known_error(error, secrets)),
    }
}

/// The sidecar's answer as the AI gets it: the wire masked (`redact_wire`), and nothing the call carried.
pub(crate) fn sidecar_answer(output: Result<crate::process_group::Output, String>, secrets: &[String]) -> Result<Value, BridgeError> {
    let result = output.map_err(BridgeError::failed).and_then(|mut output| {
        output.stdout = redact_wire(&output.stdout);
        to_json(output)
    });
    without(result, secrets)
}

/// The sidecar's answer lists every header the call sent and got (`wire`, the Client's 「请求详情」): the AI reads the
/// names and the harmless values, never a credential's (Authorization, cookies, the HMAC signature, tokens).
pub(crate) fn redact_wire(stdout: &str) -> String {
    stdout
        .lines()
        .map(|line| match serde_json::from_str::<Value>(line) {
            Ok(mut v) if v.get("wire").is_some() => {
                redact_secrets(&mut v["wire"]);
                v.to_string()
            }
            _ => line.to_string(),
        })
        .collect::<Vec<_>>()
        .join("\n")
}

fn path_of(url: &str) -> String {
    reqwest::Url::parse(url).map(|u| u.path().to_string()).unwrap_or_default()
}

fn call_schema() -> Value {
        object(
            &["protocol"],
            json!({
                "protocol": { "type": "string", "enum": PROTOCOLS, "description": "grpc and sdk run the Client sidecar with input; grpc-web uses request" },
                "site": d(text(64), "Site key from sites_list; narrows environmentName when names repeat across sites"),
                "environmentName": d(text(128), "Environment from list_environments; Penguin adds its headers and refuses other addresses"),
                "input": { "type": "string", "minLength": 2, "maxLength": MAX_SIDECAR_INPUT, "description": "grpc/sdk: the sidecar input as JSON text (url, servicePath or methodName, body, metadata); max 1 MiB" },
                "request": {
                    "type": "object",
                    "required": ["url"],
                    "additionalProperties": false,
                    "description": "grpc-web only: the HTTP request sent through the app's proxy",
                    "properties": {
                        "url": d(text(4096), "Full http(s) URL of the method, e.g. https://host/pkg.Service/Method"),
                        "method": { "type": "string", "enum": ["GET", "POST"], "description": "HTTP method (default POST)" },
                        "headers": { "type": "object", "additionalProperties": { "type": "string", "maxLength": 16384 }, "description": "HTTP header name to value; the environment's headers are added" },
                        "bodyBase64": { "type": "string", "maxLength": 14_000_000, "description": "gRPC-Web framed request body, base64" }
                    }
                },
                "requestId": d(text(200), "Your id for this call, so it can be cancelled (client_http_abort for grpc-web)"),
                "timeoutMs": { "type": "integer", "minimum": 1, "maximum": 3_600_000, "description": "Call timeout in milliseconds (max 1 hour); default: the sidecar's own" }
            }),
        )
}

pub(crate) fn register() {
    add(Spec {
        name: "list_environments",
        cap: super::client::READ,
        ui: "db_get_app_value",
        description: "The Client's environments (per protocol, per site), as Settings › 站点与环境 holds them: site, name, address and variable names. Secret values (TOKEN and the like) are masked; Penguin adds them itself when call_method names the environment.",
        schema: || object(&[], json!({
            "protocol": { "type": "string", "enum": PROTOCOLS, "description": "Only this protocol's environments; omit for all three" },
            "site": d(text(64), "Only this site's environments (site key from sites_list); omit for all"),
        })),
        example: || json!({ "protocol": "grpc" }),
        seconds: 20,
        run: |a| Box::pin(list(a)),
    });
    add(Spec {
        name: "resolve_environment",
        cap: super::client::READ,
        ui: "db_get_app_value",
        description: "One Client environment by name (pass site when two sites have it): its address, variables with secret values masked, and the header names Penguin adds when call_method uses it.",
        schema: || object(&["protocol", "environmentName"], json!({
            "protocol": { "type": "string", "enum": PROTOCOLS, "description": "Protocol whose environment list to search" },
            "environmentName": d(text(128), "Environment name as list_environments returns it, e.g. QAT"),
            "site": d(text(64), "Site key from sites_list; needed when two sites share the name"),
        })),
        example: || json!({ "protocol": "grpc", "environmentName": "QAT" }),
        seconds: 20,
        run: |a| Box::pin(resolve(a)),
    });
    add(Spec {
        name: "get_default_headers",
        cap: super::client::READ,
        ui: "db_get_app_value",
        description: "Penguin's default request headers per protocol (Settings), secret values masked.",
        schema: || object(&[], json!({ "protocol": { "type": "string", "enum": ["grpc-web", "grpc", "sdk", "rest"], "description": "Only this protocol's default headers; omit for every protocol" } })),
        example: || json!({}),
        seconds: 20,
        run: |a| Box::pin(default_headers(a)),
    });
    crate::ai_bridge::register_tool(
        "client_call",
        super::client::CALL,
        FnTool {
            description: "One Client call through the Penguin app (grpc / sdk: the Client's sidecar; grpc-web: the app's HTTP proxy). With environmentName the app adds the environment's headers and refuses any other address. Used by call_method and compare_environments.",
            schema: call_schema,
            ui_command: "node_sidecar_run",
            example: || json!({ "protocol": "grpc", "input": "{\"url\":\"http://127.0.0.1:1\",\"servicePath\":\"/a.B/C\",\"body\":\"{}\",\"metadata\":[]}" }),
            mcp_name: Some("call_method"),
            timeout: std::time::Duration::from_secs(3600),
            run: |a| Box::pin(call(a)),
        },
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env(protocol: &'static str, vars: &[(&str, &str)]) -> ClientEnv {
        ClientEnv { protocol, id: "e".into(), site: "CP".into(), name: "QAT".into(), vars: vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect() }
    }

    #[test]
    fn origin_binds_scheme_host_and_port() {
        let e = env("grpc-web", &[("URL", "http://api.qat.example:8080/base")]);
        assert!(same_origin("http://api.qat.example:8080/pkg/Svc/M", &e).is_ok());
        assert!(same_origin("HTTP://API.qat.example:8080", &e).is_ok());
        for bad in ["https://api.qat.example:8080/x", "http://api.qat.example:8081/x", "http://attacker.example/x", "http://api.qat.example:8080@attacker.example/", "http://u:p@api.qat.example:8080/"] {
            assert!(same_origin(bad, &e).is_err(), "{bad}");
        }
        let g = env("grpc", &[("URL", "http://web.example"), ("GRPC_URL", "10.1.2.3:9090")]);
        assert!(same_origin("10.1.2.3:9090", &g).is_ok());
        assert!(same_origin("http://web.example", &g).is_err(), "native gRPC binds to GRPC_URL");
        assert!(same_origin("x", &env("grpc", &[])).is_err(), "no URL refuses");
    }

    #[test]
    fn resolved_url_fills_the_variables_the_address_uses() {
        let e = env("grpc-web", &[("URL", "https://{{ TENANT }}.api.example.com/{{NOPE}}"), ("TENANT", " attacker.example# ")]);
        assert_eq!(e.resolved_url().as_deref(), Some("https://attacker.example#.api.example.com/{{NOPE}}"));
        assert_eq!(env("grpc-web", &[]).resolved_url(), None);
    }

    #[test]
    fn the_wire_reaches_the_ai_without_credentials() {
        let line = json!({ "statusCode": 0, "wire": { "request": [
            { "name": "authorization", "value": "Bearer abc.def.ghi" },
            { "name": "x-hmac-signature", "value": "2f9c0da81e" },
            { "name": "cookie", "value": "sid=1" },
            { "name": "platform-id", "value": "8" },
        ], "response": [{ "name": "set-cookie", "value": "sid=2" }], "trailers": [] } }).to_string();
        let out = redact_wire(&format!("log line\n{line}"));
        assert!(out.starts_with("log line\n"));
        for secret in ["abc.def.ghi", "2f9c0da81e", "sid=1", "sid=2"] {
            assert!(!out.contains(secret), "{secret} in {out}");
        }
        assert!(out.contains("\"platform-id\"") && out.contains("\"8\""), "{out}");
    }

    #[test]
    fn redacted_view_never_carries_the_token() {
        let e = env("grpc", &[("URL", "http://a:1"), ("TOKEN", "abc-secret-value"), ("X_ENV_TAG", "cp"), ("HMAC_PAY_KEY", "k3y")]);
        let text = e.redacted().to_string();
        assert!(!text.contains("abc-secret-value") && !text.contains("k3y"), "{text}");
        assert!(text.contains("\"cp\"") && text.contains("authorization"), "{text}");
        let in_url = env("grpc-web", &[("URL", "http://ops:pw-secret-77@a:1/?token=tok-secret-88")]);
        let text = in_url.redacted().to_string();
        assert!(!text.contains("pw-secret-77") && !text.contains("tok-secret-88"), "a credential in the address: {text}");
        assert!(in_url.redacted()["url"].as_str().unwrap().contains("a:1"), "{text}");
    }

    #[test]
    fn redacted_view_masks_every_name_penguin_counts_as_a_credential() {
        let e = env("grpc", &[("DB_PWD", "hunter2"), ("AWS_ACCESS_KEY", "AKIAIOSFODNN7EXAMPLE"), ("PRIVATE_KEY", "pk-1"), ("URL", "http://a:1")]);
        let vars = e.redacted()["variables"].clone();
        for name in ["DB_PWD", "AWS_ACCESS_KEY", "PRIVATE_KEY"] {
            let v = vars.as_array().unwrap().iter().find(|v| v["key"] == name).unwrap();
            assert_eq!(v["value"], crate::ai_bridge::redact::REDACTED, "{name}");
        }
        assert!(vars.to_string().contains("http://a:1"));
    }

    #[test]
    fn caller_headers_win_and_token_is_flagged() {
        let e = env("grpc", &[("TOKEN", "t0k"), ("X_ENV_TAG", "cp")]);
        let mut h = vec![("X-Env-Tag".to_string(), "mine".to_string())];
        assert!(add_headers(&mut h, &e));
        assert_eq!(h, vec![("X-Env-Tag".into(), "mine".into()), ("authorization".into(), "Bearer t0k".into())]);
    }

    #[test]
    fn an_environment_whose_site_is_gone_is_never_a_call_target() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        conn.execute("INSERT INTO sites(key, position, created_at, updated_at) VALUES ('CP', 1, 1, 1)", []).unwrap();
        let list = r#"[{"id":"a","name":"QAT","site":"cp","variables":[{"key":"URL","value":"http://a:1"}]},{"id":"b","name":"UAT","site":"GONE","variables":[{"key":"TOKEN","value":"t"}]}]"#;
        conn.execute("INSERT INTO app_kv(key, value, updated_at) VALUES ('penguin-grpc-environments', ?1, 1)", [list]).unwrap();
        let envs = environments_in(&conn, Some("grpc")).unwrap();
        assert_eq!(envs.iter().map(|e| (e.name.as_str(), e.site.as_str())).collect::<Vec<_>>(), [("QAT", "CP"), ("UAT", "")]);
        assert_eq!(find_in(&conn, "grpc", None, "qat").unwrap().site, "CP");
        let refused = find_in(&conn, "grpc", None, "UAT").unwrap_err().to_string();
        assert!(refused.contains("has no site") && refused.contains("add the site and the environment"), "{refused}");
        assert!(find_in(&conn, "grpc", Some("GONE"), "UAT").is_err());
        let all = list_in(&conn, Some("grpc"), None).unwrap();
        assert_eq!(all["total"], 2);
        assert!(all.get("hint").is_none(), "no site given: no hint {all}");
    }

    /// Sites (in order), their site environments, and Client lists `(protocol list key, JSON)`.
    fn db(sites: &[&str], site_envs: &[(&str, &str)], lists: &[(&str, &str)]) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        for (i, key) in sites.iter().enumerate() {
            conn.execute("INSERT INTO sites(key, position, created_at, updated_at) VALUES (?1, ?2, 1, 1)", rusqlite::params![key, i as i64]).unwrap();
        }
        for (i, (site, env)) in site_envs.iter().enumerate() {
            conn.execute("INSERT INTO site_envs(site_key, env, position, updated_at) VALUES (?1, ?2, ?3, 1)", rusqlite::params![site, env, i as i64]).unwrap();
        }
        for (key, list) in lists {
            conn.execute("INSERT INTO app_kv(key, value, updated_at) VALUES (?1, ?2, 1)", [key, list]).unwrap();
        }
        conn
    }

    const CP_QAT: &str = r#"[{"id":"a","name":"QAT","site":"CP","variables":[{"key":"URL","value":"http://cp:1"}]}]"#;

    #[test]
    fn a_site_env_without_client_values_says_not_configured() {
        let conn = db(&["CP", "AP"], &[("CP", "QAT"), ("AP", "QAT")], &[("penguin-grpc-environments", CP_QAT)]);
        let out = list_in(&conn, Some("grpc"), Some("AP")).unwrap();
        assert_eq!((out["items"].clone(), out["total"].clone()), (json!([]), json!(0)), "items/total unchanged: {out}");
        assert_eq!(out["hint"]["reason"], "not_configured", "{out}");
        assert_eq!(out["hint"]["unconfigured"], json!([{ "site": "AP", "env": "QAT" }]), "{out}");
        let message = out["hint"]["message"].as_str().unwrap();
        assert!(message.contains("Settings › 站点与环境 › AP › QAT › Client"), "{message}");
        // The AI may save the address the owner gives it, after asking (settings_client_env_set is an Ask tool).
        assert!(message.contains("settings_client_env_set asks the owner first") && !message.contains("AI cannot"), "{message}");
        let refused = find_in(&conn, "grpc", Some("AP"), "QAT").unwrap_err().to_string();
        assert!(refused.contains(message), "{refused}");
        // Without a site, QAT is still CP's.
        assert_eq!(find_in(&conn, "grpc", None, "QAT").unwrap().site, "CP");
    }

    #[test]
    fn a_client_name_and_its_site_code_are_one_environment() {
        // Client name `QA T` is site code QA_T (sites::codes_on): its address is filled in, so never "not configured".
        let qa_t = r#"[{"id":"a","name":"QA T","site":"AP","variables":[{"key":"URL","value":"http://ap:1"}]}]"#;
        let conn = db(&["AP"], &[("AP", "QA_T")], &[("penguin-grpc-environments", qa_t)]);
        let refused = find_in(&conn, "grpc", Some("AP"), "QA_T").unwrap_err().to_string();
        assert!(!refused.contains("no grpc Client address"), "{refused}");
        assert!(refused.contains("AP/QA T"), "the old error points at the right name: {refused}");
        assert_eq!(find_in(&conn, "grpc", Some("AP"), "qa t").unwrap().name, "QA T");
        // Only grpc-web holds it: the mismatch names it, by its Client name.
        let conn = db(&["AP"], &[("AP", "QA_T")], &[("penguin-grpc-web-environments", qa_t)]);
        let refused = find_in(&conn, "grpc", Some("AP"), "QA_T").unwrap_err().to_string();
        assert!(refused.contains("grpc-web has: QA T"), "{refused}");
    }

    #[test]
    fn an_unknown_site_lists_the_known_ones() {
        let ap = r#"[{"id":"a","name":"QAT","site":"CP","variables":[]},{"id":"b","name":"QAT","site":"AP","variables":[]}]"#;
        let conn = db(&["CP", "AP"], &[("CP", "QAT"), ("AP", "QAT")], &[("penguin-grpc-environments", ap)]);
        let out = list_in(&conn, Some("grpc"), Some("ZZ")).unwrap();
        assert_eq!(out["hint"]["reason"], "site_not_found", "{out}");
        assert_eq!(out["hint"]["sites"], json!(["CP", "AP"]), "{out}");
        let refused = find_in(&conn, "grpc", Some("ZZ"), "QAT").unwrap_err().to_string();
        assert!(refused.contains("site ZZ is not in Settings › 站点与环境; sites: CP, AP"), "{refused}");
        for spelled in ["Ap", " ap "] {
            let out = list_in(&conn, Some("grpc"), Some(spelled)).unwrap();
            assert_eq!(out["total"], 1, "{spelled}: {out}");
            assert!(out.get("hint").is_none(), "{spelled}: {out}");
            assert_eq!(find_in(&conn, "grpc", Some(spelled), "qat").unwrap().site, "AP");
        }
    }

    #[test]
    fn another_protocol_only_says_which() {
        let web = r#"[{"id":"w","name":"QAT","site":"AP","variables":[{"key":"URL","value":"http://ap:1"}]}]"#;
        let conn = db(&["CP", "AP"], &[("AP", "QAT")], &[("penguin-grpc-environments", CP_QAT), ("penguin-grpc-web-environments", web)]);
        let out = list_in(&conn, Some("grpc"), Some("AP")).unwrap();
        assert_eq!(out["hint"]["reason"], "protocol_mismatch", "{out}");
        assert_eq!(out["hint"]["otherProtocols"], json!({ "grpc-web": ["QAT"] }), "{out}");
        let refused = find_in(&conn, "grpc", Some("AP"), "QAT").unwrap_err().to_string();
        assert!(refused.contains("grpc-web has: QAT"), "{refused}");
    }

    #[test]
    fn a_site_without_environments() {
        let conn = db(&["CP", "AP"], &[("CP", "QAT")], &[("penguin-grpc-environments", CP_QAT)]);
        let out = list_in(&conn, None, Some("AP")).unwrap();
        assert_eq!(out["hint"]["reason"], "no_environments", "{out}");
        assert!(out["hint"]["message"].as_str().unwrap().contains("Settings › 站点与环境 › AP"), "{out}");
    }
}
