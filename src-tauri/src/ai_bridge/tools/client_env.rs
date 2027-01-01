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
    /// What an AI names this entry by (`environmentId`): stable, derived from what is saved (`assign_ids`).
    pub env_id: String,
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

    /// The headers that change where a call is routed (`x-env-tag`): every default header but the credential.
    pub fn routing_headers(&self) -> Vec<(&'static str, String)> {
        self.default_headers().into_iter().filter(|(k, _)| *k != "authorization").collect()
    }

    /// A variable's value as `redacted` shows it (a secret masked); null when the entry has no such variable.
    fn shown(&self, key: &str) -> Value {
        let Some((k, v)) = self.vars.iter().find(|(k, _)| k.trim().eq_ignore_ascii_case(key)) else { return Value::Null };
        let mut row = json!([{ "key": k, "value": v }]);
        redact_secrets(&mut row);
        row[0]["value"].clone()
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
            "environmentId": self.env_id,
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
        let start = out.len();
        for (position, env) in list.as_array().into_iter().flatten().enumerate() {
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
            out.push(ClientEnv { protocol: p, id: env["id"].as_str().unwrap_or("").to_string(), site, name, vars, env_id: (position + 1).to_string() });
        }
        assign_ids(p, &mut out[start..]);
    }
    Ok(out)
}

/// Each entry of one protocol's list gets its `environmentId` from what is saved: `<protocol>:<saved id>` when the
/// saved id is plain and no other entry of the list has it, else `<protocol>:<site>/<name>#<position in the list>`
/// (`env_id` holds the position on the way in). Never a preset: an id is only ever read off the saved list.
fn assign_ids(protocol: &str, list: &mut [ClientEnv]) {
    let plain = |id: &str| !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || "-_.".contains(c));
    let ids: Vec<String> = list.iter().map(|e| e.id.clone()).collect();
    for env in list.iter_mut() {
        env.env_id = if plain(&env.id) && ids.iter().filter(|id| **id == env.id).count() == 1 {
            format!("{protocol}:{}", env.id)
        } else {
            format!("{protocol}:{}/{}#{}", if env.site.is_empty() { "-" } else { &env.site }, env.name, env.env_id)
        };
    }
}

/// What a call names its environment by: `environmentId`, else `environmentName` (and `site`).
#[derive(Clone, Copy, Default)]
pub(crate) struct Want<'a> {
    pub site: Option<&'a str>,
    pub name: Option<&'a str>,
    pub id: Option<&'a str>,
}

impl<'a> Want<'a> {
    pub fn of(args: &'a Value) -> Self {
        Self { site: str_arg(args, "site"), name: str_arg(args, "environmentName"), id: str_arg(args, "environmentId") }
    }
    pub fn named(&self) -> bool {
        self.name.is_some() || self.id.is_some()
    }
    /// ` (CP/UAT)`, ` (grpc:abc)`: how a confirm summary names it.
    fn label(&self) -> String {
        match (self.id, self.name) {
            (Some(id), _) => format!(" ({id})"),
            (None, Some(n)) => format!(" ({}{n})", self.site.map(|s| format!("{s}/")).unwrap_or_default()),
            _ => String::new(),
        }
    }
}

/// The environment a call names (`environmentId`, or `environmentName` and `site`), and `picked` when rule A chose it
/// among several entries of that name (`pick_in`).
pub(crate) fn find_env(protocol: &str, want: Want<'_>) -> Result<(ClientEnv, Option<Value>), BridgeError> {
    let conn = crate::db::open_product_db_shared().map_err(BridgeError::failed)?;
    pick_in(&conn, protocol, want)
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

/// Which entry a call means. By `environmentId`: that entry. By name (and site): the one entry of that name; when
/// several have it on one site, at one address, and exactly one of them adds no routing header (`x-env-tag`), that
/// one, with `picked` saying why and naming the others (owner rule A, 2026-12-01); otherwise AMBIGUOUS_ENVIRONMENT
/// listing each candidate's id, what tells them apart (secret values masked) and the arguments that pick it.
pub(crate) fn pick_in(conn: &rusqlite::Connection, protocol: &str, want: Want<'_>) -> Result<(ClientEnv, Option<Value>), BridgeError> {
    let site = want.site.map(str::trim).filter(|s| !s.is_empty());
    if let Some(id) = want.id {
        return by_id(conn, protocol, id, want.name, site).map(|env| (env, None));
    }
    let name = want.name.map(str::trim).filter(|n| !n.is_empty()).ok_or_else(|| BridgeError::invalid("environmentName or environmentId is required"))?;
    let (all, unsited): (Vec<ClientEnv>, Vec<ClientEnv>) = environments_in(conn, Some(protocol))?.into_iter().partition(|e| !e.site.is_empty());
    let mut hits: Vec<&ClientEnv> = all.iter().filter(|e| e.name.eq_ignore_ascii_case(name) && site.is_none_or(|s| e.site.eq_ignore_ascii_case(s))).collect();
    match hits.len() {
        1 => Ok((hits.remove(0).clone(), None)),
        0 if site.is_none() && unsited.iter().any(|e| e.name.eq_ignore_ascii_case(name)) => Err(BridgeError::invalid(format!(
            "{protocol} environment {name} has no site (or its site was removed), so Penguin cannot use it; add the site and the environment in Settings › 站点与环境 and enter its variables there"
        ))),
        0 => {
            if let Some(hint) = site.map(|s| why_empty(conn, Some(protocol), s, Some(name))).transpose()?.flatten() {
                let mut error = BridgeError::invalid(hint["message"].as_str().unwrap_or_default());
                if hint["reason"] == "site_not_found" {
                    let candidates = hint["sites"].as_array().into_iter().flatten().map(|s| json!({ "site": s, "set": { "site": s } })).collect();
                    error = error.with_details(candidates, "Retry with one of these sites (each candidate's retry has it), or ask the owner which site is meant");
                }
                return Err(error);
            }
            let known: Vec<String> = all.iter().map(|e| format!("{}/{}", e.site, e.name)).collect();
            let candidates = all.iter().take(MAX_CANDIDATES).map(|e| json!({ "environmentId": e.env_id, "site": e.site, "name": e.name, "set": { "environmentId": e.env_id } })).collect();
            Err(BridgeError::invalid(format!("no {protocol} environment {}{name}; environments: {}", site.map(|s| format!("{s}/")).unwrap_or_default(), known.join(", ")))
                .with_details(candidates, "Retry with the environmentId of the environment you mean (each candidate's retry has it)"))
        }
        _ => one_of(protocol, name, &hits),
    }
}

/// Candidates listed in an error, at most.
const MAX_CANDIDATES: usize = 20;

fn by_id(conn: &rusqlite::Connection, protocol: &str, id: &str, name: Option<&str>, site: Option<&str>) -> Result<ClientEnv, BridgeError> {
    let all = environments_in(conn, None)?;
    let Some(env) = all.iter().find(|e| e.env_id == id) else {
        let candidates = all.iter().filter(|e| e.protocol == protocol).take(MAX_CANDIDATES).map(|e| json!({ "environmentId": e.env_id, "site": e.site, "name": e.name, "set": { "environmentId": e.env_id } })).collect();
        return Err(BridgeError::invalid(format!("no environment has environmentId {id}; list_environments gives each one's"))
            .with_details(candidates, "Retry with an environmentId from list_environments (the candidates are this protocol's)"));
    };
    if env.protocol != protocol {
        return Err(BridgeError::invalid(format!("environmentId {id} is a {} environment, not {protocol}", env.protocol))
            .with_details(vec![json!({ "environmentId": id, "set": { "protocol": env.protocol } })], format!("Retry with protocol {}", env.protocol)));
    }
    if env.site.is_empty() {
        return Err(BridgeError::invalid(format!(
            "{protocol} environment {} has no site (or its site was removed), so Penguin cannot use it; add the site and the environment in Settings › 站点与环境 and enter its variables there",
            env.name
        )));
    }
    if name.is_some_and(|n| !n.trim().eq_ignore_ascii_case(&env.name)) || site.is_some_and(|s| !s.eq_ignore_ascii_case(&env.site)) {
        return Err(BridgeError::invalid(format!("environmentId {id} is {}/{}, not {}{}", env.site, env.name, site.map(|s| format!("{s}/")).unwrap_or_default(), name.unwrap_or("").trim()))
            .with_details(vec![json!({ "environmentId": id, "site": env.site, "name": env.name, "set": { "environmentName": env.name, "site": env.site } })], "Retry with environmentId alone, or with the name and site it has"));
    }
    Ok(env.clone())
}

/// Several entries of one name: rule A's pick, or AMBIGUOUS_ENVIRONMENT.
fn one_of(protocol: &str, name: &str, hits: &[&ClientEnv]) -> Result<(ClientEnv, Option<Value>), BridgeError> {
    let first = hits[0];
    let one_site = hits.iter().all(|e| e.site.eq_ignore_ascii_case(&first.site));
    let address = |e: &ClientEnv| e.url().and_then(origin);
    let one_address = address(first).is_some() && hits.iter().all(|e| address(e) == address(first));
    let plain: Vec<&ClientEnv> = hits.iter().copied().filter(|e| e.routing_headers().is_empty()).collect();
    // The variables whose values are not the same in every entry: what tells them apart.
    let mut keys: Vec<String> = Vec::new();
    for (k, _) in hits.iter().flat_map(|e| e.vars.iter()) {
        let k = k.trim().to_string();
        if !keys.iter().any(|known| known.eq_ignore_ascii_case(&k)) && hits.iter().any(|e| e.var(&k) != first.var(&k)) {
            keys.push(k);
        }
    }
    let distinct = |e: &ClientEnv| Value::Object(keys.iter().map(|k| (k.clone(), e.shown(k))).collect());
    let routing = |e: &ClientEnv| Value::Object(e.routing_headers().into_iter().map(|(k, v)| (k.to_string(), json!(v))).collect());
    let place = format!("{}/{name}", first.site);
    if one_site && one_address && plain.len() == 1 {
        let chosen = plain[0].clone();
        let others: Vec<Value> = hits
            .iter()
            .filter(|e| e.env_id != chosen.env_id)
            .map(|e| json!({ "environmentId": e.env_id, "routingHeaders": routing(e), "distinct": distinct(e) }))
            .collect();
        let tags: Vec<String> = hits.iter().flat_map(|e| e.routing_headers()).map(|(k, v)| format!("{k}: {v}")).collect();
        let why = format!(
            "{} {protocol} entries are {place} at {}; only this one adds no routing header (the others add {}), so Penguin used it (owner rule A). To call another, pass its environmentId from others.",
            hits.len(),
            origin_text(first.url().unwrap_or_default()),
            tags.join(", ")
        );
        let picked = json!({ "environmentId": chosen.env_id, "why": why, "distinct": distinct(&chosen), "others": others });
        return Ok((chosen, Some(picked)));
    }
    let candidates: Vec<Value> = hits
        .iter()
        .take(MAX_CANDIDATES)
        .map(|e| json!({
            "environmentId": e.env_id,
            "site": e.site,
            "name": e.name,
            "url": e.url().map(crate::ai_bridge::redact::scrub_all),
            "routingHeaders": routing(e),
            "distinct": distinct(e),
            "set": { "environmentId": e.env_id },
        }))
        .collect();
    if !one_site {
        let sites: Vec<&str> = hits.iter().map(|e| e.site.as_str()).collect();
        return Err(BridgeError::new(
            "AMBIGUOUS_ENVIRONMENT",
            format!("{name} 环境在多个站点上（{}）：传 site 或 environmentId", sites.join("、")),
            format!("environment {name} is on several sites ({}); pass site or environmentId", sites.join(", ")),
            false,
        )
        .with_details(candidates, "Retry with the site (or environmentId) of the one you mean; each candidate's retry has it"));
    }
    let reason = if !one_address {
        "they are at different addresses"
    } else if plain.is_empty() {
        "every one adds a routing header"
    } else {
        "more than one adds no routing header"
    };
    Err(BridgeError::new(
        "AMBIGUOUS_ENVIRONMENT",
        format!("{place} 有 {} 条 {protocol} 环境，无法按规则自动选（{reason}）：传 environmentId", hits.len()),
        format!("{place} has {} {protocol} entries and no rule picks one ({reason}); pass environmentId", hits.len()),
        false,
    )
    .with_details(candidates, "Retry with the environmentId of the entry you mean (each candidate's retry has it); distinct shows how they differ"))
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
    resolved(protocol, Want::of(&args)).await.map(|(_, shown)| shown)
}

/// resolve_environment's check and answer: `client.read`, then the entry (with `picked` when rule A chose it).
async fn resolved(protocol: &str, want: Want<'_>) -> Result<(ClientEnv, Value), BridgeError> {
    if !want.named() {
        return Err(BridgeError::invalid("environmentName or environmentId is required"));
    }
    authorize(&super::client::READ, None, None, summary(format!("读取 Client 环境{}", want.label()), "Client".into(), "resolve environment", String::new())).await?;
    let (env, picked) = find_env(protocol, want)?;
    let mut out = env.redacted();
    if let Some(picked) = picked {
        out["picked"] = picked;
    }
    Ok((env, out))
}

// The headers an environment adds and the variable each comes from (`default_headers`).
const ENV_HEADERS: [(&str, &str); 2] = [("TOKEN", "authorization"), ("X_ENV_TAG", "x-env-tag")];

/// call_method with trace: a header the environment declares (its variable exists) but adds nothing for (the
/// variable is empty), and the caller did not give with a value, is refused before anything is sent.
pub(crate) fn refuse_empty_headers(args: &Value, env: Option<&ClientEnv>, given: &[(String, String)]) -> Result<(), BridgeError> {
    let Some(env) = env.filter(|_| args.get("refuseEmptyHeaders").and_then(Value::as_bool) == Some(true)) else { return Ok(()) };
    let problems: Vec<Value> = ENV_HEADERS
        .iter()
        .filter(|(variable, header)| {
            let declared = env.vars.iter().any(|(k, _)| k.trim().eq_ignore_ascii_case(variable));
            let overridden = given.iter().any(|(k, v)| k.trim().eq_ignore_ascii_case(header) && !v.trim().is_empty());
            declared && env.var(variable).is_none() && !overridden
        })
        .map(|(variable, header)| json!({ "header": header, "why": format!("the environment {}/{} has {variable} but it is empty", env.site, env.name) }))
        .collect();
    if problems.is_empty() {
        return Ok(());
    }
    let list = problems.iter().map(|p| format!("{} ({})", p["header"].as_str().unwrap_or(""), p["why"].as_str().unwrap_or(""))).collect::<Vec<_>>().join("; ");
    Err(BridgeError::new("EMPTY_HEADER", format!("没有发送：这些请求头是空的：{list}"), format!("Nothing was sent: these request headers would be empty: {list}"), false).with_details(
        problems,
        "Fill the variable in Penguin › Client environments (the owner does it), or pass the header with a value in headers. call_method without trace sends as it is.",
    ))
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

/// What the owner reads first for a Client call: the sentence in both languages, the site and environment it names
/// (the AI's words before anything is read; `found`: the entry Penguin found once resolved, its own word) and the body.
/// The permission check itself stays without a place.
pub(crate) fn call_card(headline: (String, String), site: Option<&str>, env: Option<&str>, found: bool, body: &str) -> crate::ai_bridge::readable::Readable {
    use crate::ai_bridge::readable as rd;
    let pretty = serde_json::from_str::<Value>(body).ok().and_then(|v| serde_json::to_string_pretty(&v).ok()).unwrap_or_else(|| body.to_owned());
    let rows = if body.trim().is_empty() { Vec::new() } else { vec![rd::row(rd::t("请求体", "Body"), Some("body"), rd::code(pretty))] };
    let card = rd::Readable::new(rd::t(headline.0, headline.1)).at(site, env, None).section(rd::t("请求", "Request"), rows);
    if found { card.found() } else { card }
}

/// One Client call through the app. `environmentName`: the app adds that environment's headers, and the target
/// must be on its address. grpc / sdk run the Client's sidecar (`input`), grpc-web goes through the app's HTTP
/// proxy (`request`), the same paths the Client UI uses.
/// The check point of a call, before any app data is read: `client.call`; then the environment (if named), its
/// address against the target.
pub(crate) async fn check_call(protocol: &str, args: &Value, url: &str, what: &str, preview: String) -> Result<Option<ClientEnv>, BridgeError> {
    let want = Want::of(args);
    if !want.named() && origin(url).is_none() {
        return Err(BridgeError::invalid("the url must be an http(s) or host:port address without user or password"));
    }
    let operation = if want.named() { "Client call with the environment's headers (TOKEN when it has one)" } else { "Client call" };
    let mut ask = summary(format!("Client 调用 {what}"), format!("{}{}", origin_text(url), want.label()), operation, preview);
    // A call that names no environment does not use `site` (RECHECK-KP K9): the cell says what the call goes by.
    let site = if want.named() { want.site } else { None };
    ask.readable = Some(call_card((ask.title.clone(), format!("Client call {what}")), site, want.name, false, &ask.payload_preview));
    authorize(&super::client::CALL, None, None, ask).await?;
    if !want.named() {
        return Ok(None);
    }
    let (env, _) = find_env(protocol, want)?;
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
        let env = check_call(protocol, &args, &url, &path_of(&url), String::new()).await?;
        refuse_empty_headers(&args, env.as_ref(), &headers)?;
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
    let want = Want::of(&args);
    let mut shown = None;
    let env = if want.named() && parsed["url"].as_str().is_none_or(|u| u.trim().is_empty()) {
        // call_method in one round trip: no address in the input, so the call goes to the named environment's own
        // address, resolved here as resolve_environment does (client.read too); the answer says which entry. Resolved
        // before client.call is asked, so the owner never approves a call that is then refused, and sees its address.
        let (env, out) = resolved(protocol, want).await?;
        let url = env.url().ok_or_else(|| BridgeError::new("NOT_FOUND", format!("环境 {} 没有 URL 变量", env.name), format!("Environment {} has no URL variable", env.name), false))?;
        // As before: an address carrying a user or password is refused, never sent on.
        same_origin(url, &env)?;
        let mut ask = summary(format!("Client 调用 {what}"), format!("{}{}", origin_text(url), want.label()), "Client call with the environment's headers (TOKEN when it has one)", preview);
        ask.readable = Some(call_card((ask.title.clone(), format!("Client call {what}")), Some(env.site.as_str()), Some(env.name.as_str()), true, &ask.payload_preview));
        authorize(&super::client::CALL, None, None, ask).await?;
        parsed["url"] = json!(url);
        shown = Some(out);
        Some(env)
    } else {
        let url = parsed["url"].as_str().unwrap_or("").to_string();
        check_call(protocol, &args, &url, &what, preview).await?
    };
    refuse_empty_headers(&args, env.as_ref(), &metadata)?;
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
    let mut record = json!({ "protocol": protocol, "environment": place(env.as_ref()), "input": parsed, "output": got });
    // call_method's view of the call comes with it (no second round trip to add it).
    if let Some(mut view) = crate::ai_bridge::ai_calls::view_of(&args) {
        if let Some(env) = &env {
            view["environmentName"] = json!(env.name);
            view["site"] = json!(env.site);
        }
        record["view"] = view;
    }
    crate::ai_bridge::ai_calls::record("client", record);
    let mut answer = sidecar_answer(output, &secrets)?;
    if let Some(shown) = shown {
        answer["environment"] = shown;
    }
    Ok(answer)
}

/// The environment a call used, as the recorded call names it.
fn place(env: Option<&ClientEnv>) -> Value {
    env.map(|e| json!({ "environmentId": e.env_id, "site": e.site, "name": e.name })).unwrap_or(Value::Null)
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
                "environmentId": d(text(200), "The environment's environmentId from list_environments / resolve_environment (wins over environmentName and site)"),
                "input": { "type": "string", "minLength": 2, "maxLength": MAX_SIDECAR_INPUT, "description": "grpc/sdk: the sidecar input as JSON text (url, servicePath or methodName, body, metadata); max 1 MiB. An empty url with an environment named: the app uses that environment's address and the answer carries it as environment" },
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
                "refuseEmptyHeaders": { "type": "boolean", "description": "Refuse, before sending, a header the environment declares but whose variable is empty (call_method with trace)" },
                "view": crate::ai_bridge::ai_calls::view_schema(),
                "timeoutMs": { "type": "integer", "minimum": 1, "maximum": 3_600_000, "description": "Call timeout in milliseconds (max 1 hour); default: the sidecar's own" }
            }),
        )
}

pub(crate) fn register() {
    add(Spec {
        name: "list_environments",
        cap: super::client::READ,
        ui: "db_get_app_value",
        description: "The Client's environments (per protocol, per site), as Settings › 站点与环境 holds them: environmentId (stable; pass it to call_method and the other Client tools to name exactly this entry), site, name, address and variable names. Secret values (TOKEN and the like) are masked; Penguin adds them itself when call_method names the environment.",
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
        description: "One Client environment by environmentId, or by name (pass site when two sites have it): its environmentId, address, variables with secret values masked, and the header names Penguin adds when call_method uses it. Several entries of that name on one site at one address, exactly one without a routing header (x-env-tag): that one, with picked { environmentId, why, others: each other entry's environmentId and what differs }. Any other ambiguity is AMBIGUOUS_ENVIRONMENT with error.details { candidates (environmentId, what differs, retry), fix }.",
        schema: || object(&["protocol"], json!({
            "protocol": { "type": "string", "enum": PROTOCOLS, "description": "Protocol whose environment list to search" },
            "environmentName": d(text(128), "Environment name as list_environments returns it, e.g. QAT (this or environmentId)"),
            "environmentId": d(text(200), "The environmentId list_environments gives (wins over environmentName and site)"),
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
        ClientEnv { protocol, id: "e".into(), site: "CP".into(), name: "QAT".into(), vars: vars.iter().map(|(k, v)| (k.to_string(), v.to_string())).collect(), env_id: format!("{protocol}:e") }
    }

    fn find_in(conn: &rusqlite::Connection, protocol: &str, site: Option<&str>, name: &str) -> Result<ClientEnv, BridgeError> {
        pick_in(conn, protocol, Want { site, name: Some(name), id: None }).map(|(env, _)| env)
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
    fn a_declared_but_empty_header_is_refused_only_when_asked_and_not_given() {
        let e = env("grpc", &[("TOKEN", " "), ("X_ENV_TAG", ""), ("URL", "http://a:1")]);
        let on = json!({ "refuseEmptyHeaders": true });
        let refused = refuse_empty_headers(&on, Some(&e), &[]).unwrap_err();
        let headers: Vec<Value> = refused.details.unwrap()["candidates"].as_array().unwrap().iter().map(|c| c["header"].clone()).collect();
        assert_eq!((refused.code.as_str(), headers), ("EMPTY_HEADER", vec![json!("authorization"), json!("x-env-tag")]));
        let given = [("Authorization".to_string(), "Bearer mine".to_string()), ("x-env-tag".to_string(), "t".to_string())];
        assert!(refuse_empty_headers(&on, Some(&e), &given).is_ok(), "a header given with a value wins");
        assert!(refuse_empty_headers(&json!({}), Some(&e), &[]).is_ok(), "only with refuseEmptyHeaders");
        assert!(refuse_empty_headers(&on, Some(&env("grpc", &[("URL", "http://a:1")])), &[]).is_ok(), "undeclared: nothing to refuse");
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

    const TWO_UAT: &str = r#"[
        {"id":"uat-plain","name":"UAT","site":"CP","variables":[{"key":"URL","value":"uat.cp.example.test:443"},{"key":"TOKEN","value":"tok-a-not-real"}]},
        {"id":"uat-blue","name":"UAT","site":"CP","variables":[{"key":"URL","value":"uat.cp.example.test:443"},{"key":"TOKEN","value":"tok-b-not-real"},{"key":"X_ENV_TAG","value":"uat-blue"}]}
    ]"#;

    fn pick(conn: &rusqlite::Connection, site: Option<&str>, name: Option<&str>, id: Option<&str>) -> Result<(ClientEnv, Option<Value>), BridgeError> {
        pick_in(conn, "grpc", Want { site, name, id })
    }

    /// Owner decision A (2026-12-01): two CP/UAT entries at one address, one adding x-env-tag: the plain one is used and
    /// the answer says so, naming the other by id and what differs (the token masked). Site given or not, same pick.
    #[test]
    fn same_site_same_name_picks_the_entry_without_a_routing_header() {
        let conn = db(&["CP"], &[("CP", "UAT")], &[("penguin-grpc-environments", TWO_UAT)]);
        for site in [Some("CP"), Some(" cp "), None] {
            let (env, picked) = pick(&conn, site, Some("uat"), None).unwrap();
            assert_eq!(env.env_id, "grpc:uat-plain", "{site:?}");
            let picked = picked.expect("rule A says it picked");
            assert_eq!(picked["environmentId"], "grpc:uat-plain");
            assert!(picked["why"].as_str().unwrap().contains("x-env-tag: uat-blue"), "{picked}");
            assert_eq!(picked["others"][0]["environmentId"], "grpc:uat-blue");
            assert_eq!(picked["others"][0]["routingHeaders"], json!({ "x-env-tag": "uat-blue" }));
            assert_eq!(picked["others"][0]["distinct"]["X_ENV_TAG"], "uat-blue");
            let text = picked.to_string();
            assert!(!text.contains("tok-a-not-real") && !text.contains("tok-b-not-real"), "secrets masked: {text}");
            assert_eq!(picked["distinct"]["TOKEN"], crate::ai_bridge::redact::REDACTED, "a differing secret is named, never shown");
        }
        // The other one is reachable by its id, and an id names exactly that entry.
        let (blue, none) = pick(&conn, None, None, Some("grpc:uat-blue")).unwrap();
        assert_eq!((blue.var("X_ENV_TAG"), none), (Some("uat-blue"), None));
        // list_environments / resolve_environment carry the id.
        let listed = list_in(&conn, Some("grpc"), Some("CP")).unwrap();
        let ids: Vec<&str> = listed["items"].as_array().unwrap().iter().map(|e| e["environmentId"].as_str().unwrap()).collect();
        assert_eq!(ids, ["grpc:uat-plain", "grpc:uat-blue"]);
    }

    #[test]
    fn several_entries_no_rule_picks_answer_candidates_never_pass_site() {
        let tagged = TWO_UAT.replace(r#"{"key":"TOKEN","value":"tok-a-not-real"}"#, r#"{"key":"TOKEN","value":"tok-a-not-real"},{"key":"X_ENV_TAG","value":"uat-green"}"#);
        let elsewhere = TWO_UAT.replace(r#""uat.cp.example.test:443"},{"key":"TOKEN","value":"tok-a"#, r#""uat2.cp.example.test:443"},{"key":"TOKEN","value":"tok-a"#);
        for (list, why) in [(tagged.as_str(), "every one adds a routing header"), (elsewhere.as_str(), "different addresses")] {
            let conn = db(&["CP"], &[("CP", "UAT")], &[("penguin-grpc-environments", list)]);
            let mut refused = pick(&conn, Some("CP"), Some("UAT"), None).unwrap_err();
            assert_eq!(refused.code, "AMBIGUOUS_ENVIRONMENT", "{refused:?}");
            assert!(refused.message_en.contains(why) && refused.message_en.contains("pass environmentId") && !refused.message_en.contains("pass site"), "{refused:?}");
            refused.fill_retry(&json!({ "protocol": "grpc", "environmentName": "UAT", "site": "CP" }));
            let details = refused.details.clone().unwrap();
            let ids: Vec<&str> = details["candidates"].as_array().unwrap().iter().map(|c| c["environmentId"].as_str().unwrap()).collect();
            assert_eq!(ids, ["grpc:uat-plain", "grpc:uat-blue"]);
            assert_eq!(details["candidates"][1]["retry"], json!({ "protocol": "grpc", "environmentName": "UAT", "site": "CP", "environmentId": "grpc:uat-blue" }));
            assert!(details.get("retry").is_none(), "two candidates: no single retry is guessed");
            assert!(details["fix"].as_str().unwrap().contains("environmentId"));
            assert!(!details.to_string().contains("tok-"), "{details}");
        }
        // Two sites: site or environmentId.
        let two = r#"[{"id":"a","name":"QAT","site":"CP","variables":[{"key":"URL","value":"http://cp:1"}]},{"id":"b","name":"QAT","site":"AP","variables":[{"key":"URL","value":"http://ap:1"}]}]"#;
        let conn = db(&["CP", "AP"], &[("CP", "QAT"), ("AP", "QAT")], &[("penguin-grpc-environments", two)]);
        let refused = pick(&conn, None, Some("QAT"), None).unwrap_err();
        assert!(refused.message_en.contains("several sites (CP, AP); pass site or environmentId"), "{refused:?}");
        assert_eq!(pick(&conn, Some("AP"), Some("QAT"), None).unwrap().0.env_id, "grpc:b");
    }

    #[test]
    fn environment_ids_come_from_what_is_saved() {
        // A saved id twice (or not plain) falls back to site/name#position: still one id per entry, stable.
        let dup = r#"[{"id":"x","name":"QAT","site":"CP","variables":[]},{"id":"x","name":"UAT","site":"CP","variables":[]},{"id":"has space","name":"DEV","site":"","variables":[]},{"name":"PRE","site":"CP","variables":[]}]"#;
        let conn = db(&["CP"], &[], &[("penguin-grpc-environments", dup), ("penguin-sdk-environments", CP_QAT)]);
        let ids: Vec<String> = environments_in(&conn, None).unwrap().into_iter().map(|e| e.env_id).collect();
        assert_eq!(ids, ["grpc:CP/QAT#1", "grpc:CP/UAT#2", "grpc:-/DEV#3", "grpc:CP/PRE#4", "sdk:a"]);
        // Wrong protocol, unknown id, id against another name: each says what to send instead.
        let mut other = pick_in(&conn, "grpc", Want { id: Some("sdk:a"), ..Want::default() }).unwrap_err();
        other.fill_retry(&json!({ "protocol": "grpc", "environmentId": "sdk:a" }));
        assert_eq!(other.details.unwrap()["retry"], json!({ "protocol": "sdk", "environmentId": "sdk:a" }));
        let unknown = pick_in(&conn, "grpc", Want { id: Some("grpc:nope"), ..Want::default() }).unwrap_err();
        assert!(unknown.message_en.contains("no environment has environmentId grpc:nope"), "{unknown:?}");
        assert_eq!(unknown.details.unwrap()["candidates"].as_array().unwrap().len(), 4);
        let mismatch = pick_in(&conn, "grpc", Want { id: Some("grpc:CP/QAT#1"), name: Some("UAT"), site: None }).unwrap_err();
        assert!(mismatch.message_en.contains("is CP/QAT, not UAT"), "{mismatch:?}");
        assert!(pick_in(&conn, "grpc", Want { id: Some("grpc:-/DEV#3"), ..Want::default() }).unwrap_err().message_en.contains("has no site"));
        assert!(pick_in(&conn, "grpc", Want::default()).unwrap_err().message_en.contains("environmentName or environmentId is required"));
    }

    #[test]
    fn an_unknown_site_names_each_site_with_its_retry() {
        let conn = db(&["CP", "AP"], &[("CP", "QAT"), ("AP", "QAT")], &[("penguin-grpc-environments", CP_QAT)]);
        let mut refused = pick(&conn, Some("ZZ"), Some("QAT"), None).unwrap_err();
        refused.fill_retry(&json!({ "protocol": "grpc", "environmentName": "QAT", "site": "ZZ" }));
        let details = refused.details.unwrap();
        assert_eq!(details["candidates"][1]["retry"], json!({ "protocol": "grpc", "environmentName": "QAT", "site": "AP" }));
    }
}
