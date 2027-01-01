//! Sites: Penguin's one list of business instances (a site key such as CP, each with its own environments such as
//! QAT and UAT). Every module reads it: the Client and REST keep their variables per site × environment, the Broker
//! binds Pulsars to one, and Vault / Argo CD read their addresses from here (`endpoint`). Jenkins is one instance for
//! every site (`jenkins_url`). Sites are what the person configured: nothing is seeded. An environment belongs to the
//! site written in its own `site` field; one without it belongs to no site.
//!
//! No credential is ever stored here: addresses only, and they are refused when they carry a user or password.

pub mod commands;
pub mod grafana_labels;
pub mod recheck;
pub mod tools;
#[cfg(test)]
mod grafana_labels_tests;
#[cfg(test)]
mod tests;

use crate::ops::platform::{Link, Route, Way};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::time::{SystemTime, UNIX_EPOCH};

const JENKINS_URL_KEY: &str = "sites.jenkins_url";
const GRAFANA_URL_KEY: &str = "sites.grafana_url";
const PLATFORM_URL_KEY: &str = "sites.platform_url";
const JENKINS_TAG_OFFSET_KEY: &str = "sites.jenkins_tag_offset_minutes";
const GRAFANA_CA_KEY: &str = "sites.grafana_ca_pem";
const GRAFANA_ARGO_LINK_KEY: &str = "sites.grafana_argo_link";
const SLS_KEY: &str = "sites.sls";
const MAX_URL_LEN: usize = 2048;

pub(crate) const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS sites (
        key        TEXT PRIMARY KEY NOT NULL COLLATE NOCASE,
        position   INTEGER NOT NULL,
        -- Only read by `retire_default` (the old built-in default site); never set any more.
        is_default INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
    );
    -- Plus vault_mount TEXT (the Vault page's default mount), which apply_schema adds.
    CREATE TABLE IF NOT EXISTS site_envs (
        site_key   TEXT NOT NULL COLLATE NOCASE,
        env        TEXT NOT NULL COLLATE NOCASE,
        position   INTEGER NOT NULL,
        vault_url  TEXT,
        argo_url   TEXT,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (site_key, env)
    );
    -- A Pulsar connection bound to one site x environment (at most one).
    CREATE TABLE IF NOT EXISTS site_pulsars (
        connection_id TEXT PRIMARY KEY NOT NULL,
        site_key      TEXT NOT NULL COLLATE NOCASE,
        env           TEXT NOT NULL COLLATE NOCASE
    );
    -- SLS 日志: the logstores of one site x environment, in the owner's order (position), across projects. The same
    -- logstore may be in several environments. Follows an environment's rename and removal, as site_pulsars does.
    CREATE TABLE IF NOT EXISTS site_env_sls (
        site_key TEXT NOT NULL COLLATE NOCASE,
        env      TEXT NOT NULL COLLATE NOCASE,
        position INTEGER NOT NULL,
        project  TEXT NOT NULL,
        logstore TEXT NOT NULL,
        -- The project's own region (the card marks one that differs from the region SLS is connected to).
        region   TEXT,
        PRIMARY KEY (site_key, env, project, logstore)
    );
    -- Grafana: the label = value pairs that mean one site x environment in Grafana's data (all must hold), in the
    -- owner's order. Follows an environment's rename and removal, as site_env_sls does.
    CREATE TABLE IF NOT EXISTS site_env_grafana (
        site_key TEXT NOT NULL COLLATE NOCASE,
        env      TEXT NOT NULL COLLATE NOCASE,
        position INTEGER NOT NULL,
        label    TEXT NOT NULL,
        value    TEXT NOT NULL,
        PRIMARY KEY (site_key, env, label)
    );
    -- The last check of an address (written by whoever checks it: Vault, Argo CD).
    CREATE TABLE IF NOT EXISTS site_endpoint_status (
        site_key   TEXT NOT NULL COLLATE NOCASE,
        env        TEXT NOT NULL COLLATE NOCASE,
        kind       TEXT NOT NULL,
        status     TEXT NOT NULL,
        checked_at INTEGER NOT NULL,
        PRIMARY KEY (site_key, env, kind)
    );
"#;

/// Columns `site_envs` gained after it was first made, each added to every table once: the Vault page's default mount
/// (`set_vault_mount`), then the link to a 平台环境 and the way Vault and Argo CD go (`set_platform_route`).
const ADDED_COLUMNS: [(&str, &str); 6] = [
    ("vault_mount", "TEXT"),
    ("platform_site", "TEXT"),
    ("platform_project", "TEXT"),
    ("platform_env", "TEXT"),
    ("vault_route", "TEXT NOT NULL DEFAULT 'direct'"),
    ("argo_route", "TEXT NOT NULL DEFAULT 'direct'"),
];

/// Creates the sites tables (idempotent); `db::apply_schema` runs it on every open.
pub fn apply_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(|e| e.to_string())?;
    for (column, kind) in ADDED_COLUMNS {
        let has: bool = conn
            .query_row("SELECT EXISTS(SELECT 1 FROM pragma_table_info('site_envs') WHERE name = ?1)", [column], |r| r.get(0))
            .map_err(sql)?;
        if has {
            continue;
        }
        match conn.execute(&format!("ALTER TABLE site_envs ADD COLUMN {column} {kind}"), []) {
            // Two openers racing: the loser's duplicate column is the migration done.
            Err(e) if !e.to_string().contains("duplicate column name") => return Err(sql(e)),
            _ => {}
        }
    }
    Ok(())
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Endpoint {
    Vault,
    ArgoCd,
}

impl Endpoint {
    fn column(self) -> &'static str {
        match self {
            Endpoint::Vault => "vault_url",
            Endpoint::ArgoCd => "argo_url",
        }
    }
    fn kind(self) -> &'static str {
        match self {
            Endpoint::Vault => "vault",
            Endpoint::ArgoCd => "argo_cd",
        }
    }
}

/// What the last check of an address found. Only these words are stored. ("sase_off": rows saved by older builds
/// still load; nothing writes it any more.)
pub const STATUSES: [&str; 5] = ["ok", "credentials_rejected", "unreachable", "sase_off", "error"];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointStatus {
    pub status: String,
    pub checked_at: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteEnv {
    pub env: String,
    pub vault_url: Option<String>,
    pub argo_url: Option<String>,
    /// Pulsar connection ids bound here.
    #[serde(default)]
    pub pulsars: Vec<String>,
    #[serde(default)]
    pub vault_status: Option<EndpointStatus>,
    #[serde(default)]
    pub argo_status: Option<EndpointStatus>,
    /// The Vault mount the Vault page opens on here, the owner's choice (`set_vault_mount`); None: nothing chosen.
    #[serde(default)]
    pub vault_mount: Option<String>,
    /// SLS 日志: this place's logstores, in the owner's order (`add_sls_logstores`, `set_sls_logstores`).
    #[serde(default)]
    pub sls_logstores: Vec<SiteSlsLogstore>,
    /// Grafana: the labels that mean this place in Grafana's data (`grafana_labels::set_grafana_labels`).
    #[serde(default)]
    pub grafana_labels: Vec<grafana_labels::GrafanaLabel>,
    /// The 平台环境 this place is linked to (none: not linked), and the way its Vault and Argo CD go. Only the owner's
    /// `platform_route_set` (and an import) changes them: never read from a list given in (`sites_merge`).
    #[serde(default, skip_deserializing)]
    pub platform: Option<Link>,
    #[serde(default, skip_deserializing)]
    pub vault_route: Way,
    #[serde(default, skip_deserializing)]
    pub argo_route: Way,
}

/// One logstore of a site × environment: its project, its name, and the project's region (None: not known).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SiteSlsLogstore {
    pub project: String,
    pub logstore: String,
    #[serde(default)]
    pub region: Option<String>,
}

/// The logstores one environment holds, at most.
pub const MAX_SLS_LOGSTORES: usize = 50;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Site {
    pub key: String,
    pub environments: Vec<SiteEnv>,
}

fn now_ms() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn sql(error: rusqlite::Error) -> String {
    error.to_string()
}

/// A site key or an environment name: one plain word (letters, digits, `_`, `-`), 1..=32 characters.
pub fn validate_code(what: &str, value: &str) -> Result<String, String> {
    let trimmed = value.trim();
    let ok = !trimmed.is_empty()
        && trimmed.len() <= 32
        && trimmed.chars().next().is_some_and(|c| c.is_ascii_alphanumeric())
        && trimmed.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-');
    if ok {
        Ok(trimmed.to_string())
    } else {
        Err(format!("{what} must be 1-32 letters, digits, '_' or '-', starting with a letter or digit"))
    }
}

/// An address: http(s) with a host, no user or password, no query or fragment. Empty means "not set".
pub fn validate_url(what: &str, value: Option<&str>) -> Result<Option<String>, String> {
    let Some(raw) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Ok(None);
    };
    if raw.len() > MAX_URL_LEN {
        return Err(format!("{what} is too long"));
    }
    let parsed = url::Url::parse(raw).map_err(|_| format!("{what} is not a valid address"))?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err(format!("{what} must start with http:// or https://"));
    }
    if parsed.host_str().is_none_or(str::is_empty) {
        return Err(format!("{what} needs a host"));
    }
    // A credential in an address would end up in lists, logs and exports.
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(format!("{what} must not contain a user name or password"));
    }
    if parsed.query().is_some() || parsed.fragment().is_some() {
        return Err(format!("{what} must not contain '?' or '#'"));
    }
    Ok(Some(raw.trim_end_matches('/').to_string()))
}

/// The Client's environment lists (`app_kv`, src/workbench/client/penguinEnvironments.ts), one per protocol.
const CLIENT_LISTS: [&str; 3] = ["penguin-grpc-web-environments", "penguin-grpc-environments", "penguin-sdk-environments"];
/// REST's environment list in `app_kv`, read until `rest_store::migrate` copied it into its store.
const REST_LIST: &str = "penguin-rest-environments";
const REST_MIGRATED: &str = "penguin-rest-store-migrated";

fn text_of<'a>(entry: &'a Value, field: &str) -> &'a str {
    entry[field].as_str().unwrap_or("").trim()
}

fn unsited(entry: &Value) -> bool {
    entry.is_object() && text_of(entry, "site").is_empty()
}

fn app_value(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM app_kv WHERE key = ?1", [key], |r| r.get::<_, String>(0)).optional().map_err(sql)
}

fn set_app_value(conn: &Connection, key: &str, items: Vec<Value>) -> Result<(), String> {
    conn.execute("UPDATE app_kv SET value = ?1, updated_at = ?2 WHERE key = ?3", params![Value::Array(items).to_string(), now_ms(), key])
        .map(|_| ())
        .map_err(sql)
}

fn table_exists(conn: &Connection, name: &str) -> Result<bool, String> {
    conn.query_row("SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?1)", [name], |r| r.get(0)).map_err(sql)
}

/// An environment's code as the Client makes it from its name (penguinEnvironments.ts `environmentCode`): always one
/// `validate_code` takes, so every environment a list holds can land on its site (测试 is `env__`), cut to fit 32
/// characters with `suffix`.
fn environment_code(name: &str, suffix: &str) -> String {
    // One `_` per UTF-16 unit, as the JS regex replaces them.
    let plain: String = name
        .trim()
        .chars()
        .flat_map(|c| if c.is_ascii_alphanumeric() || c == '_' || c == '-' { vec![c] } else { vec!['_'; c.len_utf16()] })
        .collect();
    let code = if plain.starts_with(|c: char| c.is_ascii_alphanumeric()) { plain } else { format!("env{plain}") };
    // ASCII only by now: bytes are characters.
    let keep = 32usize.saturating_sub(suffix.len()).min(code.len());
    format!("{}{suffix}", &code[..keep])
}

/// A code an entry keeps (`code`, written when a change of the lists would have moved it), if it is one a site takes.
fn stored_code(entry: &Value) -> Option<String> {
    let code = text_of(entry, "code");
    validate_code("Environment", code).ok()
}

/// Every name (lowercased) the Client lists on `site`, with the environment code it gets there, coded as
/// penguinEnvironments.ts `listedEnvironments` codes them: a name keeps the code stored on its entries (`code`, the
/// first one in list order; a code another name claimed first is ignored); every other name gets its code from its
/// name, in list order (gRPC-Web's list, then JS-SDK's, then gRPC's, first name first), and a name whose code is
/// already taken on the site gets `_2`, `_3`… So `QA T` and `QA.T` are QA_T and QA_T_2, each its own.
pub(crate) fn codes_on(conn: &Connection, site: &str) -> Result<Vec<(String, String)>, String> {
    // (lowercased name, its name as written, its stored code) in first-seen order.
    let mut seen: Vec<(String, String, Option<String>)> = Vec::new();
    for list in [CLIENT_LISTS[0], CLIENT_LISTS[2], CLIENT_LISTS[1]] {
        let Some(raw) = app_value(conn, list)? else { continue };
        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) else { continue };
        for entry in items.iter().filter(|e| e.is_object() && text_of(e, "site").eq_ignore_ascii_case(site.trim())) {
            let name = text_of(entry, "name").to_lowercase();
            if name.is_empty() {
                continue;
            }
            match seen.iter_mut().find(|(n, _, _)| *n == name) {
                Some((_, _, stored)) => {
                    if stored.is_none() {
                        *stored = stored_code(entry);
                    }
                }
                None => seen.push((name, text_of(entry, "name").to_string(), stored_code(entry))),
            }
        }
    }
    let mut chosen: Vec<Option<String>> = vec![None; seen.len()];
    let mut taken: Vec<String> = Vec::new();
    for (at, (_, _, stored)) in seen.iter().enumerate() {
        if let Some(code) = stored.as_ref().filter(|c| !taken.iter().any(|t| t.eq_ignore_ascii_case(c))) {
            taken.push(code.clone());
            chosen[at] = Some(code.clone());
        }
    }
    let mut coded = Vec::with_capacity(seen.len());
    for ((name, written, _), chosen) in seen.into_iter().zip(chosen) {
        let code = match chosen {
            Some(code) => code,
            None => {
                let mut next = environment_code(&written, "");
                for n in 2.. {
                    if !taken.iter().any(|t| t.eq_ignore_ascii_case(&next)) {
                        break;
                    }
                    next = environment_code(&written, &format!("_{n}"));
                }
                taken.push(next.clone());
                next
            }
        };
        coded.push((name, code));
    }
    Ok(coded)
}

/// After a change of the Client lists: each name `before` listed on `site` that the change would move to another code
/// keeps its old one, stored on its entries (`code`), so it stays the same environment (its values, addresses,
/// credentials, Pulsar binding and AI overrides stay on that code). A stale stored code of another name that is in
/// the way goes. Returns whether a list was written.
pub(crate) fn keep_codes(conn: &Connection, site: &str, before: &[(String, String)]) -> Result<bool, String> {
    let on_site = |entry: &Value| entry.is_object() && text_of(entry, "site").eq_ignore_ascii_case(site.trim());
    let mut wrote = false;
    // Each round fixes at least one more name for good, so it ends.
    for _ in 0..=before.len() {
        let after = codes_on(conn, site)?;
        let moved: Vec<&(String, String)> = before.iter().filter(|(name, code)| after.iter().any(|(n, c)| n == name && !c.eq_ignore_ascii_case(code))).collect();
        if moved.is_empty() {
            break;
        }
        for list in CLIENT_LISTS {
            let Some(raw) = app_value(conn, list)? else { continue };
            let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(&raw) else { continue };
            let mut changed = false;
            for entry in items.iter_mut().filter(|e| on_site(e)) {
                let name = text_of(entry, "name").to_lowercase();
                if let Some((_, code)) = moved.iter().find(|(n, _)| *n == name) {
                    if text_of(entry, "code") != code {
                        entry["code"] = Value::String(code.clone());
                        changed = true;
                    }
                } else if !before.iter().any(|(n, _)| *n == name) && stored_code(entry).is_some_and(|own| moved.iter().any(|(_, c)| c.eq_ignore_ascii_case(&own))) {
                    if let Some(fields) = entry.as_object_mut() {
                        fields.remove("code");
                    }
                    changed = true;
                }
            }
            if changed {
                set_app_value(conn, list, items)?;
                wrote = true;
            }
        }
    }
    Ok(wrote)
}

/// Rewrites the `field` of every Client entry on `site` that `hit` matches to `to`, or removes it (`to` None).
fn rewrite_client_lists(tx: &Connection, field: &str, to: Option<&str>, hit: impl Fn(&Value) -> bool) -> Result<(), String> {
    for list in CLIENT_LISTS {
        let Some(raw) = app_value(tx, list)? else { continue };
        let Ok(Value::Array(items)) = serde_json::from_str::<Value>(&raw) else { continue };
        if !items.iter().any(&hit) {
            continue;
        }
        let items = match to {
            None => items.into_iter().filter(|entry| !hit(entry)).collect(),
            Some(to) => items
                .into_iter()
                .map(|mut entry| {
                    if hit(&entry) {
                        entry[field] = Value::String(to.to_string());
                    }
                    entry
                })
                .collect(),
        };
        set_app_value(tx, list, items)?;
    }
    Ok(())
}

/// What follows a site (or one environment of it, `env`) renamed to `to`, or removed (`to` None): the Client's
/// environment lists, REST's environments and the AI permission overrides. In the caller's transaction, for the
/// Settings page and the AI alike, so no variable or credential is left on a key that is gone.
fn follow(tx: &Connection, site: &str, env: Option<&str>, to: Option<&str>) -> Result<(), String> {
    let on_site = |entry: &Value| entry.is_object() && text_of(entry, "site").eq_ignore_ascii_case(site.trim());
    match env {
        None => rewrite_client_lists(tx, "site", to, on_site)?,
        Some(env) => {
            let before = codes_on(tx, site)?;
            let names: std::collections::HashSet<String> =
                before.iter().filter(|(_, c)| c.eq_ignore_ascii_case(env.trim())).map(|(n, _)| n.clone()).collect();
            rewrite_client_lists(tx, "name", to, |entry| on_site(entry) && names.contains(&text_of(entry, "name").to_lowercase()))?;
            // A `_2` code depends on its sibling: every other name keeps the code it had (stored on it, its name as
            // the owner wrote it), and the renamed one takes its new code.
            let mut kept: Vec<(String, String)> = before.into_iter().filter(|(n, _)| !names.contains(n)).collect();
            if let Some(to) = to {
                kept.push((to.trim().to_lowercase(), to.trim().to_string()));
            }
            keep_codes(tx, site, &kept)?;
        }
    }
    let field = if env.is_some() { "name" } else { "site" };
    if table_exists(tx, "rest_store_items")? {
        let ids: Vec<String> = tx
            .prepare(
                "SELECT id FROM rest_store_items WHERE kind = 'environments' \
                 AND TRIM(COALESCE(json_extract(data_json, '$.site'), '')) = ?1 COLLATE NOCASE \
                 AND (?2 IS NULL OR TRIM(COALESCE(json_extract(data_json, '$.name'), '')) = ?2 COLLATE NOCASE)",
            )
            .map_err(sql)?
            .query_map(params![site.trim(), env.map(str::trim)], |r| r.get(0))
            .map_err(sql)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql)?;
        for id in ids {
            match to {
                // As the REST page's own delete: its variables go, its collections stay, detached.
                None => crate::rest_store::delete(tx, "environments", &id)?,
                Some(to) => {
                    tx.execute(
                        &format!("UPDATE rest_store_items SET data_json = json_set(data_json, '$.{field}', ?1), updated_at = ?2 WHERE kind = 'environments' AND id = ?3"),
                        params![to, now_ms(), id],
                    )
                    .map_err(sql)?;
                }
            }
        }
    }
    crate::ai_bridge::permissions::follow_site(tx, site, env, to)
}

/// A site × environment.
type Place = (String, String);

/// What is kept per site × environment besides `site_envs` itself: it follows a rename and goes with a removal.
const ENV_TABLES: [&str; 4] = ["site_pulsars", "site_endpoint_status", "site_env_sls", "site_env_grafana"];
/// Every table keyed by site.
const SITE_TABLES: [&str; 5] = ["site_envs", "site_pulsars", "site_endpoint_status", "site_env_sls", "site_env_grafana"];

/// The Vault and Argo CD credentials of each place `(site, env)` follow it to its new place, or leave the keychain
/// (`to` None). Run after the commit: the keychain is outside the transaction, so a keychain failure never fails the
/// committed change. Every credential is tried; each one that failed is warned about.
fn follow_credentials(moves: &[(Place, Option<Place>)]) {
    use crate::ops::http::creds::{clear, move_to};
    for warning in follow_each(moves, |system, (site, env), to| match to {
        Some((to_site, to_env)) => move_to(system, (site, env), (to_site, to_env)),
        None => clear(system, Some(site), Some(env)),
    }) {
        eprintln!("[sites] {warning}");
    }
}

/// Runs `step` for every place × system and returns one warning per failure.
fn follow_each(
    moves: &[(Place, Option<Place>)],
    step: impl Fn(crate::ops::http::creds::System, (&str, &str), Option<(&str, &str)>) -> Result<(), String>,
) -> Vec<String> {
    use crate::ops::http::creds::System;
    let mut warnings = Vec::new();
    for ((site, env), to) in moves {
        for system in [System::Vault, System::Argocd] {
            if let Err(e) = step(system, (site, env), to.as_ref().map(|(s, e)| (s.as_str(), e.as_str()))) {
                warnings.push(format!("Saved, but the {} credential of {site} {env} could not be moved or removed ({e}); enter it again in Settings › 站点与环境", system.label()));
            }
        }
    }
    warnings
}

/// The owner saved these addresses in Settings: each credential follows its address (`creds::rebind`). Run after the
/// commit, so a keychain failure never fails the saved change: every credential is tried, each failure is warned about.
pub(crate) fn rebind_credentials(site: Option<&str>, env: Option<&str>, addresses: &[(crate::ops::http::creds::System, Option<&str>)]) {
    for warning in rebind_each(site, env, addresses, |system, url| crate::ops::http::creds::rebind(system, site, env, url)) {
        eprintln!("[sites] {warning}");
    }
}

/// The owner saved this environment in Settings. A Vault / Argo CD credential follows only an address the owner set
/// in this save: one this save changed, or one the owner confirmed (`confirmed`, the address field they saved). An
/// address the AI set earlier and the owner left as it was (the form posts both addresses) keeps its credential
/// unbound, so a secret is never sent to an address the owner did not see and save.
pub fn owner_upsert_site_env(conn: &mut Connection, input: &SiteEnvInput, confirmed: &[crate::ops::http::creds::System]) -> Result<(), String> {
    use crate::ops::http::creds::System;
    let (site, env) = (input.site.trim(), input.env.trim());
    let was = input.previous_env.as_deref().map(str::trim).filter(|p| !p.is_empty()).unwrap_or(env);
    let systems = [(System::Vault, Endpoint::Vault), (System::Argocd, Endpoint::ArgoCd)];
    let before = systems.map(|(_, kind)| endpoint(conn, site, was, kind));
    upsert_site_env(conn, input)?;
    let after = systems.map(|(_, kind)| endpoint(conn, site, env, kind));
    let rebound: Vec<_> = systems
        .iter()
        .zip(before.iter().zip(after.iter()))
        .filter(|((system, _), (before, after))| before != after || confirmed.contains(system))
        .map(|((system, _), (_, after))| (*system, after.as_deref()))
        .collect();
    // The change is committed: a keychain failure is only warned about, never this save's error.
    rebind_credentials(Some(&input.site), Some(&input.env), &rebound);
    Ok(())
}

/// Runs `step` for every system × address and returns one warning per failure.
fn rebind_each<'a>(
    site: Option<&str>,
    env: Option<&str>,
    addresses: &[(crate::ops::http::creds::System, Option<&'a str>)],
    step: impl Fn(crate::ops::http::creds::System, Option<&'a str>) -> Result<(), String>,
) -> Vec<String> {
    let place = [site, env].into_iter().flatten().collect::<Vec<_>>().join(" ");
    let of = if place.is_empty() { String::new() } else { format!(" of {place}") };
    addresses
        .iter()
        .filter_map(|&(system, url)| step(system, url).err().map(|e| {
            format!("Saved, but the {} credential{of} could not be re-bound to the new address ({e}); enter it again in Settings", system.label())
        }))
        .collect()
}

fn envs_of(conn: &Connection, site: &str) -> Result<Vec<String>, String> {
    conn.prepare("SELECT env FROM site_envs WHERE site_key = ?1")
        .map_err(sql)?
        .query_map([site], |r| r.get(0))
        .map_err(sql)?
        .collect::<rusqlite::Result<_>>()
        .map_err(sql)
}

/// Retires the old built-in default site once (`db::apply_schema` runs it; with no default row it is one SELECT).
/// Unused, it is removed. Used, it becomes an ordinary site and every Client environment without a site, and every
/// REST environment the old Settings showed under it, is written onto it, so nothing the person had disappears.
pub fn retire_default(conn: &Connection) -> Result<(), String> {
    let pending: bool = conn.query_row("SELECT EXISTS(SELECT 1 FROM sites WHERE is_default = 1)", [], |r| r.get(0)).map_err(sql)?;
    if !pending {
        return Ok(());
    }
    // Several commands open the database at start: the write lock first, then the row again, so it runs once.
    let tx = rusqlite::Transaction::new_unchecked(conn, rusqlite::TransactionBehavior::Immediate).map_err(sql)?;
    let Some(key) = tx.query_row("SELECT key FROM sites WHERE is_default = 1", [], |r| r.get::<_, String>(0)).optional().map_err(sql)? else {
        return Ok(());
    };
    let carries = |entry: &Value| entry.is_object() && text_of(entry, "site").eq_ignore_ascii_case(&key);
    // The old Settings showed a REST environment under the default only when the default had an environment of
    // that name; any other REST environment without a site is the REST page's own and stays as it is.
    let shown = envs_of(&tx, &key)?;
    let rest_shown = |entry: &Value| unsited(entry) && shown.iter().any(|env| env.eq_ignore_ascii_case(text_of(entry, "name")));
    let mut lists: Vec<(&str, bool)> = CLIENT_LISTS.iter().map(|list| (*list, true)).collect();
    if app_value(&tx, REST_MIGRATED)?.is_none() {
        lists.push((REST_LIST, false));
    }
    let mut used = false;
    let mut rewrites = Vec::new();
    for (list, client) in lists {
        let Some(raw) = app_value(&tx, list)? else { continue };
        let Ok(Value::Array(mut items)) = serde_json::from_str::<Value>(&raw) else { continue };
        used |= items.iter().any(carries);
        let mut changed = false;
        for item in items.iter_mut().filter(|i| if client { unsited(i) } else { rest_shown(i) }) {
            item["site"] = Value::String(key.clone());
            changed = true;
        }
        if changed {
            rewrites.push((list, items));
        }
    }
    used |= !rewrites.is_empty();
    let rest_table = table_exists(&tx, "rest_store_items")?;
    const REST_UNSITED_SHOWN: &str = "kind = 'environments' AND TRIM(COALESCE(json_extract(data_json, '$.site'), '')) = '' \
        AND EXISTS(SELECT 1 FROM site_envs WHERE site_key = ?1 AND env = TRIM(COALESCE(json_extract(data_json, '$.name'), '')))";
    if rest_table {
        used |= tx
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM rest_store_items WHERE kind = 'environments' AND TRIM(json_extract(data_json, '$.site')) = ?1 COLLATE NOCASE)",
                [&key],
                |r| r.get::<_, bool>(0),
            )
            .map_err(sql)?;
    }
    for table in SITE_TABLES {
        used |= tx
            .query_row(&format!("SELECT EXISTS(SELECT 1 FROM {table} WHERE site_key = ?1)"), [&key], |r| r.get::<_, bool>(0))
            .map_err(sql)?;
    }
    if !used {
        // Nothing carries its key, so only AI permission overrides of it can be left: they go with it.
        follow(&tx, &key, None, None)?;
        tx.execute("DELETE FROM sites WHERE key = ?1", [&key]).map_err(sql)?;
        return tx.commit().map_err(sql);
    }
    for (list, items) in rewrites {
        set_app_value(&tx, list, items)?;
    }
    if rest_table {
        tx.execute(
            &format!("UPDATE rest_store_items SET data_json = json_set(data_json, '$.site', ?1), updated_at = ?2 WHERE {REST_UNSITED_SHOWN}"),
            params![key, now_ms()],
        )
        .map_err(sql)?;
    }
    tx.execute("UPDATE sites SET is_default = 0", []).map_err(sql)?;
    tx.commit().map_err(sql)
}

fn status_of(conn: &Connection, site: &str, env: &str, kind: Endpoint) -> Result<Option<EndpointStatus>, String> {
    conn.query_row(
        "SELECT status, checked_at FROM site_endpoint_status WHERE site_key = ?1 AND env = ?2 AND kind = ?3",
        params![site, env, kind.kind()],
        |r| Ok(EndpointStatus { status: r.get(0)?, checked_at: r.get(1)? }),
    )
    .optional()
    .map_err(sql)
}

/// Every site, in the order they were added; each with its environments.
pub fn list_sites(conn: &Connection) -> Vec<Site> {
    try_list_sites(conn).unwrap_or_default()
}

pub fn try_list_sites(conn: &Connection) -> Result<Vec<Site>, String> {
    let mut stmt = conn
        .prepare("SELECT key FROM sites ORDER BY position, created_at, key")
        .map_err(sql)?;
    let rows: Vec<String> = stmt
        .query_map([], |r| r.get(0))
        .map_err(sql)?
        .collect::<rusqlite::Result<_>>()
        .map_err(sql)?;
    let mut env_stmt = conn
        .prepare(
            "SELECT env, vault_url, argo_url, vault_mount, platform_site, platform_project, platform_env, vault_route, argo_route \
             FROM site_envs WHERE site_key = ?1 ORDER BY position, env",
        )
        .map_err(sql)?;
    // Bindings of connections that were deleted since are not shown.
    let mut pulsar_stmt = conn
        .prepare(
            "SELECT p.connection_id FROM site_pulsars p JOIN broker_connections c ON c.id = p.connection_id \
             WHERE p.site_key = ?1 AND p.env = ?2 ORDER BY c.name",
        )
        .map_err(sql)?;
    let mut sls_stmt = conn
        .prepare("SELECT project, logstore, region FROM site_env_sls WHERE site_key = ?1 AND env = ?2 ORDER BY position")
        .map_err(sql)?;
    /// env, Vault address, Argo address, Vault default mount, 平台环境, Vault way, Argo way.
    type EnvRow = (String, Option<String>, Option<String>, Option<String>, Option<Link>, Way, Way);
    let mut sites = Vec::with_capacity(rows.len());
    for key in rows {
        let envs: Vec<EnvRow> = env_stmt
            .query_map([&key], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, link_at(r, 4)?, Way::of(&r.get::<_, String>(7)?), Way::of(&r.get::<_, String>(8)?))))
            .map_err(sql)?
            .collect::<rusqlite::Result<_>>()
            .map_err(sql)?;
        let mut environments = Vec::with_capacity(envs.len());
        for (env, vault_url, argo_url, vault_mount, platform, vault_route, argo_route) in envs {
            let pulsars = pulsar_stmt
                .query_map(params![key, env], |r| r.get(0))
                .map_err(sql)?
                .collect::<rusqlite::Result<_>>()
                .map_err(sql)?;
            let sls_logstores = sls_stmt
                .query_map(params![key, env], |r| Ok(SiteSlsLogstore { project: r.get(0)?, logstore: r.get(1)?, region: r.get(2)? }))
                .map_err(sql)?
                .collect::<rusqlite::Result<_>>()
                .map_err(sql)?;
            let grafana_labels = grafana_labels::grafana_labels(conn, &key, &env)?;
            environments.push(SiteEnv {
                vault_status: status_of(conn, &key, &env, Endpoint::Vault)?,
                argo_status: status_of(conn, &key, &env, Endpoint::ArgoCd)?,
                env,
                vault_url,
                argo_url,
                pulsars,
                vault_mount,
                sls_logstores,
                grafana_labels,
                platform,
                vault_route,
                argo_route,
            });
        }
        sites.push(Site { key, environments });
    }
    Ok(sites)
}

/// The site's stored key (its own spelling), if there is one with this key in any case.
fn stored_key(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT key FROM sites WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(sql)
}

fn stored_env(conn: &Connection, site: &str, env: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT env FROM site_envs WHERE site_key = ?1 AND env = ?2", [site, env], |r| r.get(0))
        .optional()
        .map_err(sql)
}

/// The owner's order for the sites: `keys` names every site once (in any case). Nothing else changes.
pub fn reorder_sites(conn: &mut Connection, keys: &[String]) -> Result<(), String> {
    let tx = conn.transaction().map_err(sql)?;
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM sites", [], |r| r.get(0)).map_err(sql)?;
    let mut seen = std::collections::HashSet::new();
    let mut stored = Vec::new();
    for key in keys {
        let Some(found) = stored_key(&tx, key.trim())? else { return Err(format!("no site {key}")) };
        if !seen.insert(found.clone()) {
            return Err(format!("{key} is listed twice"));
        }
        stored.push(found);
    }
    if stored.len() as i64 != count {
        return Err("the new order must list every site".to_owned());
    }
    for (i, key) in stored.iter().enumerate() {
        tx.execute("UPDATE sites SET position = ?1 WHERE key = ?2", params![i as i64 + 1, key]).map_err(sql)?;
    }
    tx.commit().map_err(sql)
}

/// The owner's order for one site's environments: `envs` names each of them once (in any case).
pub fn reorder_site_envs(conn: &mut Connection, site: &str, envs: &[String]) -> Result<(), String> {
    let tx = conn.transaction().map_err(sql)?;
    let Some(site) = stored_key(&tx, site.trim())? else { return Err(format!("no site {site}")) };
    let count: i64 = tx.query_row("SELECT COUNT(*) FROM site_envs WHERE site_key = ?1", [&site], |r| r.get(0)).map_err(sql)?;
    let mut seen = std::collections::HashSet::new();
    let mut stored = Vec::new();
    for env in envs {
        let Some(found) = stored_env(&tx, &site, env.trim())? else { return Err(format!("{site} has no environment {env}")) };
        if !seen.insert(found.clone()) {
            return Err(format!("{env} is listed twice"));
        }
        stored.push(found);
    }
    if stored.len() as i64 != count {
        return Err(format!("the new order must list every environment of {site}"));
    }
    for (i, env) in stored.iter().enumerate() {
        tx.execute("UPDATE site_envs SET position = ?1 WHERE site_key = ?2 AND env = ?3", params![i as i64 + 1, site, env]).map_err(sql)?;
    }
    tx.commit().map_err(sql)
}

/// The 平台环境 in the three columns from `at` on (any of them unset: not linked).
fn link_at(row: &rusqlite::Row, at: usize) -> rusqlite::Result<Option<Link>> {
    Ok(match (row.get(at)?, row.get(at + 1)?, row.get(at + 2)?) {
        (Some(site), Some(project), Some(env)) => Some(Link { site, project, env }),
        _ => None,
    })
}

/// The 平台环境 a stored place is linked to.
pub(crate) fn platform_link(conn: &Connection, site: &str, env: &str) -> Result<Option<Link>, String> {
    conn.query_row("SELECT platform_site, platform_project, platform_env FROM site_envs WHERE site_key = ?1 AND env = ?2", [site, env], |r| link_at(r, 0))
        .optional()
        .map(Option::flatten)
        .map_err(sql)
}

/// Stores a place's link and both ways as given (`ops::platform::set_route` checks them first).
pub(crate) fn set_platform_route(conn: &Connection, site: &str, env: &str, link: Option<&Link>, vault: Way, argo: Way) -> Result<(), String> {
    conn.execute(
        "UPDATE site_envs SET platform_site = ?1, platform_project = ?2, platform_env = ?3, vault_route = ?4, argo_route = ?5, updated_at = ?6 \
         WHERE site_key = ?7 AND env = ?8",
        params![link.map(|l| &l.site), link.map(|l| &l.project), link.map(|l| &l.env), vault.word(), argo.word(), now_ms(), site, env],
    )
    .map_err(sql)?;
    Ok(())
}

/// Where a place's `kind` calls go: through the platform when that way is chosen (and the place is linked: a way stored
/// without a link is an error, never direct).
pub fn route(conn: &Connection, site: &str, env: &str, kind: Endpoint) -> Result<Route, crate::ai_bridge::BridgeError> {
    let way = match kind {
        Endpoint::Vault => "vault_route",
        Endpoint::ArgoCd => "argo_route",
    };
    let query = format!("SELECT {way}, platform_site, platform_project, platform_env FROM site_envs WHERE site_key = ?1 AND env = ?2");
    let found = conn
        .query_row(&query, [site, env], |r| Ok((Way::of(&r.get::<_, String>(0)?), link_at(r, 1)?)))
        .optional()
        .map_err(|e| crate::ai_bridge::BridgeError::internal(sql(e)))?;
    match found {
        Some((Way::Platform, Some(link))) => Ok(Route::Platform(link)),
        // Never silently direct: only a file written past `set_route` and the import can hold it.
        Some((Way::Platform, None)) => Err(crate::ai_bridge::BridgeError::new(
            "INTERNAL",
            format!("{site} × {env} 设为经过平台，但没有关联平台环境：请关联一个平台环境，或改回直连"),
            format!("{site} × {env} is set to go through the platform but is linked to no platform environment: link one, or set it back to direct"),
            false,
        )),
        _ => Ok(Route::Direct),
    }
}

/// Every place unlinked and back to 直连, in one statement (the platform connection was removed).
pub(crate) fn unlink_platform(conn: &Connection) -> Result<(), String> {
    conn.execute(
        "UPDATE site_envs SET platform_site = NULL, platform_project = NULL, platform_env = NULL, vault_route = 'direct', argo_route = 'direct' \
         WHERE platform_site IS NOT NULL OR platform_project IS NOT NULL OR platform_env IS NOT NULL OR vault_route <> 'direct' OR argo_route <> 'direct'",
        [],
    )
    .map_err(sql)?;
    Ok(())
}

/// Whether any place sends its Vault or its Argo CD through the platform.
pub(crate) fn any_platform_route(conn: &Connection) -> Result<bool, String> {
    conn.query_row("SELECT EXISTS (SELECT 1 FROM site_envs WHERE vault_route = 'platform' OR argo_route = 'platform')", [], |r| r.get(0)).map_err(sql)
}

/// Whether `site` × `env` is a site environment now (in any case).
pub fn has_place(conn: &Connection, site: &str, env: &str) -> Result<bool, String> {
    Ok(stored_env(conn, site.trim(), env.trim())?.is_some())
}

/// Sets (or, None, clears) the Vault mount the Vault page opens on at a site × environment: the owner's default,
/// checked as every Vault call checks a mount. Vault is not asked: a mount it does not list is simply passed over.
pub fn set_vault_mount(conn: &Connection, site: &str, env: &str, mount: Option<&str>) -> Result<(), String> {
    let mount = mount.map(crate::ops::vault::check_mount).transpose().map_err(|e| e.message_en)?;
    let Some(site) = stored_key(conn, site.trim())? else {
        return Err(format!("Site {} does not exist", site.trim()));
    };
    let Some(env) = stored_env(conn, &site, env.trim())? else {
        return Err(format!("{site} has no environment {}", env.trim()));
    };
    conn.execute("UPDATE site_envs SET vault_mount = ?1, updated_at = ?2 WHERE site_key = ?3 AND env = ?4", params![mount, now_ms(), site, env])
        .map_err(sql)?;
    Ok(())
}

/// The address of one system for a site × environment, if it is set.
pub fn endpoint(conn: &Connection, site: &str, env: &str, kind: Endpoint) -> Option<String> {
    let query = format!("SELECT {} FROM site_envs WHERE site_key = ?1 AND env = ?2", kind.column());
    conn.query_row(&query, [site, env], |r| r.get::<_, Option<String>>(0)).optional().ok().flatten().flatten()
}

pub(crate) fn kv_text(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM app_kv WHERE key = ?1", [key], |r| r.get::<_, String>(0))
        .optional()
        .ok()
        .flatten()
        .filter(|v| !v.is_empty())
}

/// None deletes the key.
pub(crate) fn set_kv_text(conn: &Connection, key: &str, value: Option<&str>) -> Result<(), String> {
    match value {
        Some(value) => conn
            .execute(
                "INSERT INTO app_kv(key, value, updated_at) VALUES (?1, ?2, ?3) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                params![key, value, now_ms()],
            )
            .map_err(sql)?,
        None => conn.execute("DELETE FROM app_kv WHERE key = ?1", [key]).map_err(sql)?,
    };
    Ok(())
}

/// Jenkins: one instance for every site.
pub fn jenkins_url(conn: &Connection) -> Option<String> {
    kv_text(conn, JENKINS_URL_KEY)
}

pub fn set_jenkins_url(conn: &Connection, url: Option<&str>) -> Result<Option<String>, String> {
    let url = validate_url("Jenkins address", url)?;
    set_kv_text(conn, JENKINS_URL_KEY, url.as_deref())?;
    Ok(url)
}

/// Jenkins' clock, in minutes from UTC, as image tags write a build's start (`ops::pod_origin`): UTC+8 until the owner
/// sets another in Settings.
pub fn jenkins_tag_offset(conn: &Connection) -> i32 {
    kv_text(conn, JENKINS_TAG_OFFSET_KEY).and_then(|v| v.parse().ok()).unwrap_or(crate::ops::pod_origin::DEFAULT_OFFSET_MINUTES)
}

pub fn check_jenkins_tag_offset(minutes: i32) -> Result<(), String> {
    if !(-720..=840).contains(&minutes) || minutes % 15 != 0 {
        return Err("Jenkins time zone: whole quarter hours from UTC-12:00 to UTC+14:00".into());
    }
    Ok(())
}

/// None goes back to UTC+8. Whole quarter hours from UTC-12 to UTC+14.
pub fn set_jenkins_tag_offset(conn: &Connection, minutes: Option<i32>) -> Result<i32, String> {
    if let Some(m) = minutes {
        check_jenkins_tag_offset(m)?;
    }
    set_kv_text(conn, JENKINS_TAG_OFFSET_KEY, minutes.map(|m| m.to_string()).as_deref())?;
    Ok(jenkins_tag_offset(conn))
}

/// Grafana: one instance for every site, like Jenkins.
pub fn grafana_url(conn: &Connection) -> Option<String> {
    kv_text(conn, GRAFANA_URL_KEY)
}

pub fn set_grafana_url(conn: &Connection, url: Option<&str>) -> Result<Option<String>, String> {
    let url = validate_url("Grafana address", url)?;
    set_kv_text(conn, GRAFANA_URL_KEY, url.as_deref())?;
    Ok(url)
}

/// The platform (平台): one address for every site, set by the owner only (`platform_url_set`; no AI tool moves it).
pub fn platform_url(conn: &Connection) -> Option<String> {
    kv_text(conn, PLATFORM_URL_KEY)
}

/// A pasted API address (`…/api/v1`) is saved as the platform's own: Penguin adds `/api/v1` to every call itself.
/// Cut from the path only: in `https://api/v1` the host is `api`.
pub fn set_platform_url(conn: &Connection, url: Option<&str>) -> Result<Option<String>, String> {
    const API: &str = "/api/v1";
    let on_path = |u: &str| url::Url::parse(u).is_ok_and(|p| p.path().ends_with(API));
    let url = validate_url("Platform address", url)?.map(|u| u.strip_suffix(API).filter(|_| on_path(&u)).map_or(u.clone(), str::to_owned));
    set_kv_text(conn, PLATFORM_URL_KEY, url.as_deref())?;
    Ok(url)
}

/// The company root CA (PEM) Penguin trusts for the Grafana address only (`ops::grafana::client_for`).
pub fn grafana_ca_pem(conn: &Connection) -> Option<String> {
    kv_text(conn, GRAFANA_CA_KEY)
}

/// Checked (`ops::grafana::ca::parse`) and kept as its certificates alone (a private key pasted with them is
/// dropped); blank or None clears it.
pub fn set_grafana_ca_pem(conn: &Connection, pem: Option<&str>) -> Result<Option<String>, String> {
    let pem = match pem.map(str::trim).filter(|p| !p.is_empty()) {
        Some(text) => Some(crate::ops::grafana::ca::parse(text)?.into_iter().map(|c| c.pem).collect::<String>()),
        None => None,
    };
    set_kv_text(conn, GRAFANA_CA_KEY, pem.as_deref())?;
    Ok(pem)
}

/// Which Grafana dashboard a log's 「在 Grafana 打开」 opens (Ops › 日志), and the dashboard variables an app's namespace and name
/// fill. Nothing is preset: unset until the owner picks one.
#[derive(Serialize, Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GrafanaArgoLink {
    pub dashboard_uid: String,
    pub namespace_var: String,
    pub name_var: String,
}

impl GrafanaArgoLink {
    pub fn validate(&self) -> Result<(), String> {
        crate::ops::grafana::check_uid("dashboardUid", &self.dashboard_uid).map_err(|e| e.message_en)?;
        for (what, var) in [("namespaceVar", &self.namespace_var), ("nameVar", &self.name_var)] {
            let ok = !var.is_empty() && var.len() <= 64 && var.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') && !var.starts_with(|c: char| c.is_ascii_digit());
            if !ok {
                return Err(format!("{what} must be a dashboard variable name: letters, digits and '_', not starting with a digit"));
            }
        }
        Ok(())
    }
}

pub fn grafana_argo_link(conn: &Connection) -> Option<GrafanaArgoLink> {
    kv_text(conn, GRAFANA_ARGO_LINK_KEY).and_then(|raw| serde_json::from_str(&raw).ok())
}

pub fn set_grafana_argo_link(conn: &Connection, link: Option<&GrafanaArgoLink>) -> Result<(), String> {
    let text = link.map(|l| l.validate().and_then(|()| serde_json::to_string(l).map_err(|e| e.to_string()))).transpose()?;
    set_kv_text(conn, GRAFANA_ARGO_LINK_KEY, text.as_deref())
}

/// Alibaba Cloud Log Service (SLS): one account for every site, like Grafana. Nothing is preset.
pub fn sls_settings(conn: &Connection) -> Option<crate::ops::sls::Settings> {
    kv_text(conn, SLS_KEY).and_then(|raw| serde_json::from_str(&raw).ok())
}

/// Checked (`Settings::checked`: the endpoint derived from the region when blank) and saved; None clears it.
pub fn set_sls_settings(conn: &Connection, settings: Option<crate::ops::sls::Settings>) -> Result<Option<crate::ops::sls::Settings>, String> {
    let settings = settings.map(crate::ops::sls::Settings::checked).transpose()?;
    let text = settings.as_ref().map(serde_json::to_string).transpose().map_err(|e| e.to_string())?;
    set_kv_text(conn, SLS_KEY, text.as_deref())?;
    Ok(settings)
}

/// The owner saves the SLS endpoint and region (None clears SLS). The default project stays as stored: it is set on its
/// own (`set_sls_default_project`), so a page that read the settings before never undoes it.
pub fn save_sls_endpoint(conn: &Connection, settings: Option<crate::ops::sls::Settings>) -> Result<Option<crate::ops::sls::Settings>, String> {
    let kept = sls_settings(conn).and_then(|now| now.default_project);
    set_sls_settings(conn, settings.map(|s| crate::ops::sls::Settings { default_project: kept, ..s }))
}

/// Sets (or, None, clears) the SLS default project: the one an `sls_*` call without a project reads, and Ops › 日志 shows
/// when no other was opened or browsed. The endpoint and region stay, so no credential moves. A blank name is refused,
/// never taken as clearing it.
pub fn set_sls_default_project(conn: &Connection, project: Option<&str>) -> Result<crate::ops::sls::Settings, String> {
    let Some(settings) = sls_settings(conn) else {
        return Err("SLS is not set up yet: save its endpoint first".into());
    };
    if project.is_some_and(|p| p.trim().is_empty()) {
        return Err("A project name is required".into());
    }
    let saved = set_sls_settings(conn, Some(crate::ops::sls::Settings { default_project: project.map(str::to_owned), ..settings }))?;
    saved.ok_or_else(|| "SLS settings were not saved".to_owned())
}

/// Adds a site, or renames `previous` to `key` (its environments, Pulsar bindings and statuses follow).
pub fn upsert_site(conn: &mut Connection, key: &str, previous: Option<&str>) -> Result<String, String> {
    let key = validate_code("Site key", key)?;
    let tx = conn.transaction().map_err(sql)?;
    let now = now_ms();
    let existing = stored_key(&tx, &key)?;
    let mut moves = Vec::new();
    match previous.map(str::trim).filter(|p| !p.is_empty()) {
        None => {
            if existing.is_some() {
                return Err(format!("Site {key} already exists"));
            }
            let position: i64 =
                tx.query_row("SELECT COALESCE(MAX(position), 0) + 1 FROM sites", [], |r| r.get(0)).map_err(sql)?;
            tx.execute(
                "INSERT INTO sites(key, position, created_at, updated_at) VALUES (?1, ?2, ?3, ?3)",
                params![key, position, now],
            )
            .map_err(sql)?;
        }
        Some(previous) => {
            let Some(old) = stored_key(&tx, previous)? else {
                return Err(format!("Site {previous} does not exist"));
            };
            // Another site already has this key (a change of case alone is a rename of the same site).
            if existing.as_deref().is_some_and(|e| !e.eq_ignore_ascii_case(&old)) {
                return Err(format!("Site {key} already exists"));
            }
            moves = envs_of(&tx, &old)?.into_iter().map(|env| ((old.clone(), env.clone()), Some((key.clone(), env)))).collect();
            tx.execute("UPDATE sites SET key = ?1, updated_at = ?2 WHERE key = ?3", params![key, now, old]).map_err(sql)?;
            for table in SITE_TABLES {
                tx.execute(&format!("UPDATE {table} SET site_key = ?1 WHERE site_key = ?2"), params![key, old])
                    .map_err(sql)?;
            }
            follow(&tx, &old, None, Some(&key))?;
        }
    }
    tx.commit().map_err(sql)?;
    follow_credentials(&moves);
    Ok(key)
}

/// Removes a site and everything bound to it: its environments, Pulsar bindings, the Client's and REST's
/// environments and variables on it, its Vault / Argo CD credentials and the AI permission overrides of it.
pub fn delete_site(conn: &mut Connection, key: &str) -> Result<(), String> {
    let tx = conn.transaction().map_err(sql)?;
    let Some(key) = stored_key(&tx, key)? else {
        return Err(format!("Site {key} does not exist"));
    };
    let moves: Vec<_> = envs_of(&tx, &key)?.into_iter().map(|env| ((key.clone(), env), None)).collect();
    follow(&tx, &key, None, None)?;
    for table in SITE_TABLES {
        tx.execute(&format!("DELETE FROM {table} WHERE site_key = ?1"), [&key]).map_err(sql)?;
    }
    tx.execute("DELETE FROM sites WHERE key = ?1", [&key]).map_err(sql)?;
    tx.commit().map_err(sql)?;
    follow_credentials(&moves);
    Ok(())
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SiteEnvInput {
    pub site: String,
    pub env: String,
    /// Renames this environment of the site (its bindings and statuses follow).
    #[serde(default)]
    pub previous_env: Option<String>,
    #[serde(default)]
    pub vault_url: Option<String>,
    #[serde(default)]
    pub argo_url: Option<String>,
}

/// Adds or changes one environment of a site. Addresses are replaced as given (empty clears one).
pub fn upsert_site_env(conn: &mut Connection, input: &SiteEnvInput) -> Result<(), String> {
    let env = validate_code("Environment", &input.env)?;
    let vault = validate_url("Vault address", input.vault_url.as_deref())?;
    let argo = validate_url("Argo CD address", input.argo_url.as_deref())?;
    let tx = conn.transaction().map_err(sql)?;
    let Some(site) = stored_key(&tx, input.site.trim())? else {
        return Err(format!("Site {} does not exist", input.site.trim()));
    };
    let now = now_ms();
    let existing = stored_env(&tx, &site, &env)?;
    let previous = input.previous_env.as_deref().map(str::trim).filter(|p| !p.is_empty());
    let mut moves = Vec::new();
    match previous {
        Some(previous) if previous != env => {
            let Some(old) = stored_env(&tx, &site, previous)? else {
                return Err(format!("{site} has no environment {previous}"));
            };
            if existing.as_deref().is_some_and(|e| !e.eq_ignore_ascii_case(&old)) {
                return Err(format!("{site} already has {env}"));
            }
            forget_changed_checks(&tx, &site, &old, &vault, &argo)?;
            tx.execute(
                "UPDATE site_envs SET env = ?1, vault_url = ?2, argo_url = ?3, updated_at = ?4 WHERE site_key = ?5 AND env = ?6",
                params![env, vault, argo, now, site, old],
            )
            .map_err(sql)?;
            for table in ENV_TABLES {
                tx.execute(&format!("UPDATE {table} SET env = ?1 WHERE site_key = ?2 AND env = ?3"), params![env, site, old])
                    .map_err(sql)?;
            }
            follow(&tx, &site, Some(&old), Some(&env))?;
            moves.push(((site.clone(), old), Some((site.clone(), env.clone()))));
        }
        _ if existing.is_some() => {
            forget_changed_checks(&tx, &site, &env, &vault, &argo)?;
            tx.execute(
                "UPDATE site_envs SET vault_url = ?1, argo_url = ?2, updated_at = ?3 WHERE site_key = ?4 AND env = ?5",
                params![vault, argo, now, site, env],
            )
            .map_err(sql)?;
        }
        _ => {
            let position: i64 = tx
                .query_row("SELECT COALESCE(MAX(position), 0) + 1 FROM site_envs WHERE site_key = ?1", [&site], |r| r.get(0))
                .map_err(sql)?;
            tx.execute(
                "INSERT INTO site_envs(site_key, env, position, vault_url, argo_url, updated_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                params![site, env, position, vault, argo, now],
            )
            .map_err(sql)?;
        }
    }
    tx.commit().map_err(sql)?;
    follow_credentials(&moves);
    Ok(())
}

/// An address that changes drops its last check: it was about the old address.
fn forget_changed_checks(tx: &Connection, site: &str, env: &str, vault: &Option<String>, argo: &Option<String>) -> Result<(), String> {
    for (kind, new) in [(Endpoint::Vault, vault), (Endpoint::ArgoCd, argo)] {
        if endpoint(tx, site, env, kind) != *new {
            tx.execute("DELETE FROM site_endpoint_status WHERE site_key = ?1 AND env = ?2 AND kind = ?3", params![site, env, kind.kind()])
                .map_err(sql)?;
        }
    }
    Ok(())
}

/// Lands an environment the Client lists on a site the site does not have yet. Adds only: an environment that is
/// already there is left exactly as it is (an old copy of the sites list can never clear its addresses).
pub fn land_site_env(conn: &Connection, site: &str, env: &str) -> Result<(), String> {
    let env = validate_code("Environment", env)?;
    let Some(site) = stored_key(conn, site.trim())? else {
        return Err(format!("Site {} does not exist", site.trim()));
    };
    conn.execute(
        "INSERT INTO site_envs(site_key, env, position, vault_url, argo_url, updated_at) \
         SELECT ?1, ?2, COALESCE(MAX(position), 0) + 1, NULL, NULL, ?3 FROM site_envs WHERE site_key = ?1 \
         ON CONFLICT(site_key, env) DO NOTHING",
        params![site, env, now_ms()],
    )
    .map_err(sql)?;
    Ok(())
}

pub fn delete_site_env(conn: &mut Connection, site: &str, env: &str) -> Result<(), String> {
    let tx = conn.transaction().map_err(sql)?;
    let removed = tx.execute("DELETE FROM site_envs WHERE site_key = ?1 AND env = ?2", [site, env]).map_err(sql)?;
    if removed == 0 {
        return Err(format!("{site} has no environment {env}"));
    }
    for table in ENV_TABLES {
        tx.execute(&format!("DELETE FROM {table} WHERE site_key = ?1 AND env = ?2"), [site, env]).map_err(sql)?;
    }
    follow(&tx, site, Some(env), None)?;
    tx.commit().map_err(sql)?;
    follow_credentials(&[((site.to_string(), env.to_string()), None)]);
    Ok(())
}

/// Binds a Pulsar connection to one site × environment, or unbinds it (`place` None).
pub fn bind_pulsar(conn: &Connection, connection_id: &str, place: Option<(&str, &str)>) -> Result<(), String> {
    let id = connection_id.trim();
    if id.is_empty() || id.len() > 128 {
        return Err("A connection id is required".to_string());
    }
    let Some((site, env)) = place else {
        conn.execute("DELETE FROM site_pulsars WHERE connection_id = ?1", [id]).map_err(sql)?;
        return Ok(());
    };
    let known: bool = conn
        .query_row("SELECT EXISTS(SELECT 1 FROM broker_connections WHERE id = ?1)", [id], |r| r.get(0))
        .map_err(sql)?;
    if !known {
        return Err("That Pulsar connection does not exist".to_string());
    }
    let Some(site) = stored_key(conn, site.trim())? else {
        return Err(format!("Site {} does not exist", site.trim()));
    };
    let Some(env) = stored_env(conn, &site, env.trim())? else {
        return Err(format!("{site} has no environment {}", env.trim()));
    };
    conn.execute(
        "INSERT INTO site_pulsars(connection_id, site_key, env) VALUES (?1, ?2, ?3) \
         ON CONFLICT(connection_id) DO UPDATE SET site_key = excluded.site_key, env = excluded.env",
        params![id, site, env],
    )
    .map_err(sql)?;
    Ok(())
}

/// Where a Pulsar connection is bound, if anywhere.
pub fn pulsar_place(conn: &Connection, connection_id: &str) -> Option<(String, String)> {
    conn.query_row("SELECT site_key, env FROM site_pulsars WHERE connection_id = ?1", [connection_id], |r| {
        Ok((r.get(0)?, r.get(1)?))
    })
    .optional()
    .ok()
    .flatten()
}

/// A site × environment's SLS logstores, in the owner's order (an unknown place has none).
pub fn sls_logstores(conn: &Connection, site: &str, env: &str) -> Result<Vec<SiteSlsLogstore>, String> {
    conn.prepare("SELECT project, logstore, region FROM site_env_sls WHERE site_key = ?1 AND env = ?2 ORDER BY position")
        .map_err(sql)?
        .query_map([site.trim(), env.trim()], |r| Ok(SiteSlsLogstore { project: r.get(0)?, logstore: r.get(1)?, region: r.get(2)? }))
        .map_err(sql)?
        .collect::<rusqlite::Result<_>>()
        .map_err(sql)
}

/// A place as stored (site, environment) and its SLS 日志 in the owner's order.
pub type SlsPlace = (String, String, Vec<SiteSlsLogstore>);

/// `sls_logstores` of a place named in any case (exactly: "qa" is not QAT), with its stored spelling. An unknown place
/// is NOT_FOUND naming what is missing and listing what exists: the sites, or that site's environments.
pub fn sls_place(conn: &Connection, site: &str, env: &str) -> Result<SlsPlace, crate::ai_bridge::BridgeError> {
    use crate::ai_bridge::BridgeError;
    let missing = |zh: String, en: String| BridgeError::new("NOT_FOUND", zh, en, false);
    let (site_in, env_in) = (site.trim().to_uppercase(), env.trim().to_uppercase());
    let Some(site) = stored_key(conn, site.trim()).map_err(BridgeError::internal)? else {
        let keys: Vec<String> = list_sites(conn).into_iter().map(|s| s.key).collect();
        return Err(if keys.is_empty() {
            missing(format!("没有站点 {site_in}。还没有任何站点：去 设置 › 站点与环境 添加"), format!("There is no site {site_in}. No site is set yet: add one in Settings › 站点与环境"))
                .with_details(Vec::new(), "No site is set yet: the owner adds one in Settings › 站点与环境 (sites_upsert asks the owner first)")
        } else {
            let candidates = keys.iter().map(|k| serde_json::json!({ "site": k, "set": { "site": k } })).collect();
            missing(format!("没有站点 {site_in}。现有站点：{}", keys.join("、")), format!("There is no site {site_in}. Sites: {}", keys.join(", ")))
                .with_details(candidates, "Retry with one of these sites (each candidate's retry has it), or ask the owner which site is meant")
        });
    };
    let Some(env) = stored_env(conn, &site, env.trim()).map_err(BridgeError::internal)? else {
        let envs: Vec<String> = list_sites(conn).into_iter().find(|s| s.key == site).map(|s| s.environments.into_iter().map(|e| e.env).collect()).unwrap_or_default();
        let (zh, en) = if envs.is_empty() { ("还没有环境".to_owned(), "none yet".to_owned()) } else { (envs.join("、"), envs.join(", ")) };
        let candidates = envs.iter().map(|e| serde_json::json!({ "site": site, "env": e, "set": { "site": site, "env": e } })).collect();
        return Err(missing(
            format!("{site} 没有 {env_in} 环境。{site} 现有：{zh}。去 设置 › 站点与环境 添加"),
            format!("{site} has no environment {env_in}. {site} has: {en}. Add it in Settings › 站点与环境"),
        )
        .with_details(candidates, format!("Retry with one of {site}'s environments (each candidate's retry has it), or the owner adds {env_in} in Settings › 站点与环境")));
    };
    let list = sls_logstores(conn, &site, &env).map_err(BridgeError::internal)?;
    Ok((site, env, list))
}

/// A logstore as stored: names SLS takes (`ops::sls::check_name`), a region that looks like one.
fn checked_logstore(one: &SiteSlsLogstore) -> Result<SiteSlsLogstore, String> {
    let (project, logstore) = (one.project.trim(), one.logstore.trim());
    crate::ops::sls::check_name("project", project).map_err(|e| e.message_en)?;
    crate::ops::sls::check_name("logstore", logstore).map_err(|e| e.message_en)?;
    let region = one.region.as_deref().map(str::trim).filter(|r| !r.is_empty()).map(str::to_ascii_lowercase);
    if let Some(r) = &region {
        crate::ops::sls::check_region(r)?;
    }
    Ok(SiteSlsLogstore { project: project.to_owned(), logstore: logstore.to_owned(), region })
}

/// A whole list as stored: each logstore checked, none twice, at most `MAX_SLS_LOGSTORES`.
pub fn checked_sls_list(items: &[SiteSlsLogstore]) -> Result<Vec<SiteSlsLogstore>, String> {
    let items = items.iter().map(checked_logstore).collect::<Result<Vec<_>, _>>()?;
    for (i, one) in items.iter().enumerate() {
        if items[..i].iter().any(|other| other.project == one.project && other.logstore == one.logstore) {
            return Err(format!("{}/{} is listed twice", one.project, one.logstore));
        }
    }
    if items.len() > MAX_SLS_LOGSTORES {
        return Err(format!("An environment holds at most {MAX_SLS_LOGSTORES} SLS logstores"));
    }
    Ok(items)
}

/// The stored site and environment of a place, or why there is none.
pub(crate) fn stored_place(conn: &Connection, site: &str, env: &str) -> Result<(String, String), String> {
    let Some(site) = stored_key(conn, site.trim())? else {
        return Err(format!("Site {} does not exist", site.trim()));
    };
    let Some(env) = stored_env(conn, &site, env.trim())? else {
        return Err(format!("{site} has no environment {}", env.trim()));
    };
    Ok((site, env))
}

pub(crate) fn write_sls(tx: &Connection, site: &str, env: &str, list: &[SiteSlsLogstore]) -> Result<(), String> {
    if list.len() > MAX_SLS_LOGSTORES {
        return Err(format!("An environment holds at most {MAX_SLS_LOGSTORES} SLS logstores"));
    }
    tx.execute("DELETE FROM site_env_sls WHERE site_key = ?1 AND env = ?2", [site, env]).map_err(sql)?;
    for (i, one) in list.iter().enumerate() {
        tx.execute(
            "INSERT INTO site_env_sls(site_key, env, position, project, logstore, region) VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
            params![site, env, i as i64 + 1, one.project, one.logstore, one.region],
        )
        .map_err(sql)?;
    }
    Ok(())
}

/// Adds logstores to the end of a site × environment's SLS 日志 (the page's 添加 and the AI's `site_env_sls_add`):
/// one already there is not added again. Returns how many were added.
pub fn add_sls_logstores(conn: &mut Connection, site: &str, env: &str, items: &[SiteSlsLogstore]) -> Result<usize, String> {
    if items.is_empty() {
        return Err("Name at least one logstore to add".into());
    }
    let items = items.iter().map(checked_logstore).collect::<Result<Vec<_>, _>>()?;
    let tx = conn.transaction().map_err(sql)?;
    let (site, env) = stored_place(&tx, site, env)?;
    let mut list = sls_logstores(&tx, &site, &env)?;
    let before = list.len();
    for one in items {
        if !list.iter().any(|have| have.project == one.project && have.logstore == one.logstore) {
            list.push(one);
        }
    }
    let added = list.len() - before;
    write_sls(&tx, &site, &env, &list)?;
    tx.commit().map_err(sql)?;
    Ok(added)
}

/// The owner's whole list for a site × environment (the page's ↑ ↓ and 移除): replaces what is there. Not an AI tool.
pub fn set_sls_logstores(conn: &mut Connection, site: &str, env: &str, items: &[SiteSlsLogstore]) -> Result<(), String> {
    let items = checked_sls_list(items)?;
    let tx = conn.transaction().map_err(sql)?;
    let (site, env) = stored_place(&tx, site, env)?;
    write_sls(&tx, &site, &env, &items)?;
    tx.commit().map_err(sql)
}

/// Records what the last check of a site × environment's address found (Vault / Argo CD call this). `url` is the
/// address that was called: if the owner changed it meanwhile, the result is about an old address and is dropped.
pub fn record_status(conn: &Connection, site: &str, env: &str, kind: Endpoint, url: &str, status: &str) -> Result<(), String> {
    if !STATUSES.contains(&status) {
        return Err(format!("Unknown status {status}"));
    }
    let Some(site) = stored_key(conn, site)? else { return Ok(()) };
    let Some(env) = stored_env(conn, &site, env)? else { return Ok(()) };
    let query = format!(
        "INSERT INTO site_endpoint_status(site_key, env, kind, status, checked_at) SELECT ?1, ?2, ?3, ?4, ?5 \
         WHERE EXISTS(SELECT 1 FROM site_envs WHERE site_key = ?1 AND env = ?2 AND {} = ?6) \
         ON CONFLICT(site_key, env, kind) DO UPDATE SET status = excluded.status, checked_at = excluded.checked_at",
        kind.column()
    );
    conn.execute(&query, params![site, env, kind.kind(), status, now_ms(), url]).map_err(sql)?;
    Ok(())
}

/// A credential that changes drops the place's last check: "connected" was said of the old credential.
pub fn forget_status(conn: &Connection, site: &str, env: &str, kind: Endpoint) -> Result<(), String> {
    let Some(site) = stored_key(conn, site)? else { return Ok(()) };
    let Some(env) = stored_env(conn, &site, env)? else { return Ok(()) };
    conn.execute("DELETE FROM site_endpoint_status WHERE site_key = ?1 AND env = ?2 AND kind = ?3", params![site, env, kind.kind()])
        .map_err(sql)?;
    Ok(())
}

#[derive(Debug, Default, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MergeReport {
    pub added_sites: Vec<String>,
    pub added_environments: Vec<String>,
    /// `SITE/ENV kind`: an address that differs from the one here (the one here was kept).
    pub conflicts: Vec<String>,
    /// `SITE/ENV project/logstore`: SLS 日志 added (after the ones there; none is ever removed).
    pub added_sls_logstores: Vec<String>,
}

/// Brings sites in from an import or a shared config: adds what is missing, fills addresses not set here, and never
/// overwrites one (a different one is reported). SLS 日志 are added as `add_sls_logstores` adds them: after the ones
/// there, never twice, none removed.
pub fn merge_sites(conn: &mut Connection, incoming: &[Site]) -> Result<MergeReport, String> {
    // Everything is checked before anything is written: one bad entry refuses the whole import. A place named twice
    // (any case: keys and names are stored NOCASE) is checked as one list.
    let mut planned: std::collections::HashMap<(String, String), Vec<SiteSlsLogstore>> = std::collections::HashMap::new();
    for site in incoming {
        let key = validate_code("Site key", &site.key)?;
        for env in &site.environments {
            let name = validate_code("Environment", &env.env)?;
            validate_url("Vault address", env.vault_url.as_deref())?;
            validate_url("Argo CD address", env.argo_url.as_deref())?;
            let adding = env.sls_logstores.iter().map(checked_logstore).collect::<Result<Vec<_>, _>>()?;
            let place = (key.to_ascii_lowercase(), name.to_ascii_lowercase());
            if !planned.contains_key(&place) {
                let stored = match stored_key(conn, &key)?.map(|k| stored_env(conn, &k, &name).map(|e| e.map(|e| (k, e)))).transpose()?.flatten() {
                    Some((k, e)) => sls_logstores(conn, &k, &e)?,
                    None => Vec::new(),
                };
                planned.insert(place.clone(), stored);
            }
            let list = planned.get_mut(&place).expect("inserted above");
            for one in adding {
                if !list.iter().any(|have| have.project == one.project && have.logstore == one.logstore) {
                    list.push(one);
                }
            }
            if list.len() > MAX_SLS_LOGSTORES {
                return Err(format!("{key}/{name}: an environment holds at most {MAX_SLS_LOGSTORES} SLS logstores"));
            }
        }
    }
    let mut report = MergeReport::default();
    for site in incoming {
        let key = validate_code("Site key", &site.key)?;
        let key = match stored_key(conn, &key)? {
            Some(stored) => stored,
            None => {
                let added = upsert_site(conn, &key, None)?;
                report.added_sites.push(added.clone());
                added
            }
        };
        for env in &site.environments {
            let name = validate_code("Environment", &env.env)?;
            let vault = validate_url("Vault address", env.vault_url.as_deref())?;
            let argo = validate_url("Argo CD address", env.argo_url.as_deref())?;
            let Some(stored) = stored_env(conn, &key, &name)? else {
                upsert_site_env(conn, &SiteEnvInput { site: key.clone(), env: name.clone(), previous_env: None, vault_url: vault, argo_url: argo })?;
                report.added_environments.push(format!("{key}/{name}"));
                merge_sls(conn, &key, &name, &env.sls_logstores, &mut report)?;
                continue;
            };
            let mut next_vault = endpoint(conn, &key, &stored, Endpoint::Vault);
            let mut next_argo = endpoint(conn, &key, &stored, Endpoint::ArgoCd);
            for (here, there, label) in [(&mut next_vault, vault, "Vault"), (&mut next_argo, argo, "Argo CD")] {
                match (here.as_ref(), there) {
                    (None, Some(value)) => *here = Some(value),
                    (Some(a), Some(b)) if *a != b => report.conflicts.push(format!("{key}/{stored} {label}")),
                    _ => {}
                }
            }
            upsert_site_env(conn, &SiteEnvInput { site: key.clone(), env: stored.clone(), previous_env: None, vault_url: next_vault, argo_url: next_argo })?;
            merge_sls(conn, &key, &stored, &env.sls_logstores, &mut report)?;
        }
    }
    Ok(report)
}

/// A merge's SLS 日志 for one place (stored names): `add_sls_logstores`, each one added named in the report.
fn merge_sls(conn: &mut Connection, site: &str, env: &str, items: &[SiteSlsLogstore], report: &mut MergeReport) -> Result<(), String> {
    if items.is_empty() {
        return Ok(());
    }
    let before = sls_logstores(conn, site, env)?.len();
    add_sls_logstores(conn, site, env, items)?;
    let added = sls_logstores(conn, site, env)?.into_iter().skip(before);
    report.added_sls_logstores.extend(added.map(|one| format!("{site}/{env} {}/{}", one.project, one.logstore)));
    Ok(())
}

/// The projects listed somewhere without a region (to be found: `ops::sls::region_of`), each once.
pub fn missing_sls_regions(conn: &Connection) -> Result<Vec<String>, String> {
    conn.prepare("SELECT DISTINCT project FROM site_env_sls WHERE region IS NULL ORDER BY project")
        .map_err(sql)?
        .query_map([], |r| r.get(0))
        .map_err(sql)?
        .collect::<rusqlite::Result<_>>()
        .map_err(sql)
}

/// Keeps a project's region, once found, for every logstore of it saved without one (a stored region stays). Returns
/// how many were filled.
pub fn fill_sls_region(conn: &Connection, project: &str, region: &str) -> Result<usize, String> {
    let region = region.trim().to_ascii_lowercase();
    crate::ops::sls::check_region(&region)?;
    conn.execute("UPDATE site_env_sls SET region = ?1 WHERE project = ?2 AND region IS NULL", params![region, project.trim()]).map_err(sql)
}
