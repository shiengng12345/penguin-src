//! The sites capabilities as MCP tools: each handler takes the tool's JSON arguments and calls the same function the
//! Tauri command calls (`commands.rs`). `TOOLS` is the permission table's rows for this module; the AI bridge
//! (`crate::ai_bridge::register_tool`) registers them. A site never holds a credential, so nothing here can leak one.

use super::{Site, SiteEnvInput, SiteSlsLogstore};
use crate::ops::platform::{Link, Way};
use rusqlite::Connection;
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DefaultPerm {
    Deny,
    Ask,
    Allow,
}

/// One MCP tool: its name, the permission row (`sites.<op>`) and the default.
pub struct ToolSpec {
    pub name: &'static str,
    pub op: &'static str,
    pub default: DefaultPerm,
    /// The tool acts on one site (`target`): the site and site × environment rows of AI permissions apply to it.
    pub per_site: bool,
    pub description: &'static str,
}

pub const MODULE: &str = "sites";

pub const TOOLS: &[ToolSpec] = &[
    ToolSpec { name: "sites_list", op: "list", default: DefaultPerm::Allow, per_site: false, description: "List Penguin's sites, each with its environments, Vault / Argo CD addresses, Vault default mount (vaultMount), bound Pulsar ids and SLS logstores (slsLogstores: project, logstore, region, in the owner's order; sls_find / sls_error_summary read them when given site and env without a logstore, each in its own region). A region not stored yet is found by Penguin as it lists them (regionError says why when it cannot be). No credentials." },
    ToolSpec { name: "jenkins_url_get", op: "list", default: DefaultPerm::Allow, per_site: false, description: "The shared Jenkins address." },
    ToolSpec { name: "platform_status", op: "list", default: DefaultPerm::Allow, per_site: false, description: "The platform (平台) connection as Penguin keeps it; no call is made. Whether an address and a 平台令牌 are saved, the address's host, the token's state now (token: none, unread, valid, expiring = 7 days or less, expired, or rejected by the platform) with says: what it means and what to tell the user (expired or rejected: nothing goes through the platform until the user replaces the token in Penguin, 换令牌), and the last /me read (checkedAt): token name, expiry (state, daysLeft, hoursLeft), whether it may change things (canWrite), what it may view or change per system, and each 平台环境 (site, project, env) with its features and whether it is usable. Never the token or the address. Adding, testing or replacing the token is the owner's, in Settings › 连接与凭据 › 平台." },
    ToolSpec { name: "sites_upsert", op: "edit", default: DefaultPerm::Ask, per_site: true, description: "Add a site, or rename one (previous_key): its environments, bindings, Client and REST variables and Vault / Argo CD credentials follow." },
    ToolSpec { name: "site_env_upsert", op: "edit", default: DefaultPerm::Ask, per_site: true, description: "Add or change a site environment and its Vault / Argo CD addresses; previous_env renames it, and the Client and REST environments, AI overrides and Vault / Argo CD credentials on it follow. An address left out is kept; null clears it." },
    ToolSpec { name: "vault_default_mount_set", op: "edit", default: DefaultPerm::Ask, per_site: true, description: "Set the Vault mount the Vault page opens on at a site and environment (its default; sites_list shows it as vaultMount). Only where the page starts: every Vault tool still takes mount explicitly. Clearing it is the owner's, on the page." },
    ToolSpec { name: "site_env_sls_add", op: "edit", default: DefaultPerm::Ask, per_site: true, description: "Add SLS logstores (each a project and logstore, as sls_projects / sls_logstores list them) to the end of a site and environment's SLS 日志 (sites_list shows them as slsLogstores). Penguin finds each project's region itself when none is given (a project no SLS region holds is refused, with why). One already there is not added twice. Only adds: reordering and removing are the owner's, on the page." },
    ToolSpec { name: "site_env_grafana_add", op: "edit", default: DefaultPerm::Ask, per_site: true, description: "Add Grafana labels (name = value, exact) to a site and environment: the labels that mean this place in Grafana's data, all of which must hold (sites_list shows them as grafanaLabels; grafana_coverage and grafana_dashboard_read use them to tell an empty panel's data source does not cover the place from truly no data). The same pair again is nothing; a name already there with another value is refused. Only adds: changing and removing are the owner's, on the page." },
    ToolSpec { name: "platform_route_set", op: "platform_edit", default: DefaultPerm::Ask, per_site: true, description: "Link a site environment to a 平台环境 and set 直连 or 经过平台 for its Vault and Argo CD. The 平台环境 must be one platform_status lists; 经过平台 needs it. What the platform does not do still goes direct. Always asks; unlinking is the owner's, in Settings." },
    ToolSpec { name: "sites_pulsar_bind", op: "edit_shared", default: DefaultPerm::Ask, per_site: false, description: "Bind a Pulsar connection to a site and environment (connection_id, site, env), or unbind it (site and env omitted)." },
    ToolSpec { name: "sls_default_project_set", op: "edit_shared", default: DefaultPerm::Ask, per_site: false, description: "Set the SLS default project: the one every sls_* call without a project reads, and Ops › 日志 shows when no other was opened or browsed (sls_projects shows it as defaultProject). Clearing it is the owner's, on the page." },
    ToolSpec { name: "jenkins_url_set", op: "edit_shared", default: DefaultPerm::Ask, per_site: false, description: "Set the shared Jenkins address (url), or clear it (null)." },
    ToolSpec { name: "sites_merge", op: "edit_shared", default: DefaultPerm::Ask, per_site: false, description: "Add missing sites and environments from a list; an address already set is never overwritten. SLS logstores (slsLogstores) are added after the ones there, never twice; none is removed or reordered." },
];

fn args<T: for<'de> Deserialize<'de>>(value: Value) -> Result<T, String> {
    serde_json::from_value(value).map_err(|e| format!("Invalid arguments: {e}"))
}

fn sites_json(conn: &Connection) -> Result<Value, String> {
    let sites: Vec<Site> = super::try_list_sites(conn)?;
    serde_json::to_value(sites).map_err(|e| e.to_string())
}

/// platform_route_set: the AI always names a 平台环境 (unlinking is the owner's).
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RouteArgs {
    site: String,
    env: String,
    platform_site: String,
    platform_project: String,
    platform_env: String,
    vault_route: Way,
    argo_route: Way,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SiteArgs {
    key: String,
    #[serde(default)]
    previous_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SiteEnvArgs {
    site: String,
    env: String,
    #[serde(default)]
    previous_env: Option<String>,
    // Only type-checked here: the values written come from `env_upsert_addresses` (left out and null differ).
    #[serde(default)]
    #[allow(dead_code)]
    vault_url: Option<String>,
    #[serde(default)]
    #[allow(dead_code)]
    argo_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct BindArgs {
    connection_id: String,
    #[serde(default)]
    site: Option<String>,
    #[serde(default)]
    env: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MountArgs {
    site: String,
    env: String,
    // Required: the AI sets or replaces a default, never clears one.
    mount: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SlsAddArgs {
    site: String,
    env: String,
    // Required and never empty: the AI adds, never clears.
    logstores: Vec<SiteSlsLogstore>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct GrafanaAddArgs {
    site: String,
    env: String,
    // Required and never empty: the AI adds, never clears.
    labels: Vec<super::grafana_labels::GrafanaLabel>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct ProjectArgs {
    // Required: the AI sets or replaces it, never clears it.
    project: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct UrlArgs {
    url: Option<String>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct MergeArgs {
    sites: Vec<Site>,
}

/// `site_env_upsert`'s Vault and Argo CD addresses, each as (stored now, stored after the call). "Now" is the
/// environment it changes or renames (`previous_env`); an address left out is kept, null clears it. The handler
/// and the owner's confirm dialog both read this, so what the owner approves is what is written.
pub fn env_upsert_addresses(conn: &Connection, input: &Value) -> [(Option<String>, Option<String>); 2] {
    let text = |key: &str| input.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    let site = text("site").unwrap_or("");
    let from = text("previous_env").or_else(|| text("env")).unwrap_or("");
    [("vault_url", super::Endpoint::Vault), ("argo_url", super::Endpoint::ArgoCd)].map(|(field, kind)| {
        let now = super::endpoint(conn, site, from, kind);
        let next = match input.get(field) {
            None => now.clone(),
            Some(value) => value.as_str().map(str::to_string),
        };
        (now, next)
    })
}

/// Runs one tool by name against an open product database.
pub fn call(conn: &mut Connection, name: &str, input: Value) -> Result<Value, String> {
    let input = if input.is_null() { json!({}) } else { input };
    match name {
        "sites_list" => sites_json(conn),
        "jenkins_url_get" => Ok(json!({ "url": super::jenkins_url(conn) })),
        "platform_status" => crate::ops::platform::status_for_ai(conn, chrono::Utc::now()).map_err(|e| e.message_en),
        "sites_upsert" => {
            let a: SiteArgs = args(input)?;
            super::upsert_site(conn, &a.key, a.previous_key.as_deref())?;
            sites_json(conn)
        }
        "site_env_upsert" => {
            let [(_, vault_url), (_, argo_url)] = env_upsert_addresses(conn, &input);
            let a: SiteEnvArgs = args(input)?;
            super::upsert_site_env(conn, &SiteEnvInput { site: a.site, env: a.env, previous_env: a.previous_env, vault_url, argo_url })?;
            sites_json(conn)
        }
        "sites_pulsar_bind" => {
            let a: BindArgs = args(input)?;
            let place = match (a.site.as_deref(), a.env.as_deref()) {
                (Some(site), Some(env)) => Some((site, env)),
                (None, None) => None,
                _ => return Err("A Pulsar is bound to a site and an environment together".to_string()),
            };
            super::bind_pulsar(conn, &a.connection_id, place)?;
            sites_json(conn)
        }
        "vault_default_mount_set" => {
            let a: MountArgs = args(input)?;
            super::set_vault_mount(conn, &a.site, &a.env, Some(&a.mount))?;
            sites_json(conn)
        }
        "site_env_sls_add" => {
            let a: SlsAddArgs = args(input)?;
            super::add_sls_logstores(conn, &a.site, &a.env, &a.logstores)?;
            sites_json(conn)
        }
        "site_env_grafana_add" => {
            let a: GrafanaAddArgs = args(input)?;
            super::grafana_labels::add_grafana_labels(conn, &a.site, &a.env, &a.labels)?;
            sites_json(conn)
        }
        "sls_default_project_set" => {
            let a: ProjectArgs = args(input)?;
            // The project alone: the SLS endpoint stays the owner's (sls_settings_get is not a tool).
            Ok(json!({ "defaultProject": super::set_sls_default_project(conn, Some(&a.project))?.default_project }))
        }
        "jenkins_url_set" => {
            let a: UrlArgs = args(input)?;
            Ok(json!({ "url": super::set_jenkins_url(conn, a.url.as_deref())? }))
        }
        "platform_route_set" => {
            let a: RouteArgs = args(input)?;
            let link = Link { site: a.platform_site, project: a.platform_project, env: a.platform_env };
            crate::ops::platform::set_route(conn, &a.site, &a.env, Some(&link), a.vault_route, a.argo_route).map_err(|e| e.message_en)?;
            sites_json(conn)
        }
        "sites_merge" => {
            let a: MergeArgs = args(input)?;
            serde_json::to_value(super::merge_sites(conn, &a.sites)?).map_err(|e| e.to_string())
        }
        other => Err(format!("Unknown sites tool {other}")),
    }
}

/// The site × environment a tool call is about, for a per-site permission override. A rename acts on the site or
/// environment it renames (`previous_key` / `previous_env`), so a site the owner closed cannot be renamed away.
pub fn target(input: &Value) -> (Option<String>, Option<String>) {
    let text = |key: &str| input.get(key).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()).map(str::to_string);
    (text("previous_key").or_else(|| text("site")).or_else(|| text("key")), text("previous_env").or_else(|| text("env")))
}
