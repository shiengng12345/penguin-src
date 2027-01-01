//! The Tauri commands over `crate::sites`. The UI and the MCP tools (`tools.rs`) call the same functions; every
//! write answers with the whole list, so the page shows what is stored now.

use super::{Site, SiteEnvInput};
use rusqlite::Connection;

fn open() -> Result<Connection, String> {
    crate::db::open_product_db_shared()
}

fn listed(conn: &Connection) -> Result<Vec<Site>, String> {
    super::try_list_sites(conn)
}

#[tauri::command]
pub async fn sites_list() -> Result<Vec<Site>, String> {
    listed(&open()?)
}

/// Checks stale addresses again (`recheck`), then answers the list as it is stored now, also when this call checked
/// nothing: a status may have turned ok by a path that never tells the window (an AI call, another caller's batch).
#[tauri::command]
pub async fn sites_recheck() -> Result<Vec<Site>, String> {
    super::recheck::recheck_stale().await?;
    listed(&open()?)
}

/// Adds a site, or renames `previous_key` to `key`.
#[tauri::command]
pub async fn sites_upsert(key: String, previous_key: Option<String>) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::upsert_site(&mut conn, &key, previous_key.as_deref())?;
    listed(&conn)
}

/// A new order for the sites (dragged in Settings): every key once.
#[tauri::command]
pub async fn sites_reorder(keys: Vec<String>) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::reorder_sites(&mut conn, &keys)?;
    listed(&conn)
}

/// A new order for one site's environments: every one of them once.
#[tauri::command]
pub async fn site_envs_reorder(site: String, envs: Vec<String>) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::reorder_site_envs(&mut conn, &site, &envs)?;
    listed(&conn)
}

#[tauri::command]
pub async fn sites_delete(key: String) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::delete_site(&mut conn, &key)?;
    // Its Vault / Argo CD credentials went with it: no import backup may bring them back (not in `delete_site`,
    // which an import's own apply calls).
    crate::settings_transfer::credentials_changed();
    listed(&conn)
}

/// `confirmed`: the systems whose address field the owner saved (as it is) to confirm it; its credential follows it.
#[tauri::command]
pub async fn site_env_upsert(input: SiteEnvInput, confirmed: Option<Vec<crate::ops::http::creds::System>>) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    // Only an address the owner changed or confirmed here takes the credential along (never one the AI set earlier).
    super::owner_upsert_site_env(&mut conn, &input, confirmed.as_deref().unwrap_or_default())?;
    listed(&conn)
}

/// An environment the Client lists lands on its site: added if missing, never changed (siteLists.ts `land`).
#[tauri::command]
pub async fn site_env_land(site: String, env: String) -> Result<Vec<Site>, String> {
    let conn = open()?;
    super::land_site_env(&conn, &site, &env)?;
    listed(&conn)
}

#[tauri::command]
pub async fn site_env_delete(site: String, env: String) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::delete_site_env(&mut conn, &site, &env)?;
    crate::settings_transfer::credentials_changed();
    listed(&conn)
}

/// Binds a Pulsar connection to a site × environment; both None unbinds it.
#[tauri::command]
pub async fn sites_pulsar_bind(connection_id: String, site: Option<String>, env: Option<String>) -> Result<Vec<Site>, String> {
    let conn = open()?;
    let place = match (site.as_deref(), env.as_deref()) {
        (Some(site), Some(env)) => Some((site, env)),
        (None, None) => None,
        _ => return Err("A Pulsar is bound to a site and an environment together".to_string()),
    };
    super::bind_pulsar(&conn, &connection_id, place)?;
    listed(&conn)
}

/// The Vault mount the Vault page opens on at a site × environment; null clears it (the page's own button: the AI
/// tool of the same name only sets one).
#[tauri::command]
pub async fn vault_default_mount_set(site: String, env: String, mount: Option<String>) -> Result<Vec<Site>, String> {
    let conn = open()?;
    super::set_vault_mount(&conn, &site, &env, mount.as_deref())?;
    listed(&conn)
}

/// SLS 日志: adds logstores to a site × environment (the page's 添加 logstore; the AI tool of the same name).
#[tauri::command]
pub async fn site_env_sls_add(site: String, env: String, logstores: Vec<super::SiteSlsLogstore>) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::add_sls_logstores(&mut conn, &site, &env, &logstores)?;
    listed(&conn)
}

/// SLS 日志: the owner's whole list for a site × environment (the page's ↑ ↓ and 移除). No AI tool: the AI only adds.
#[tauri::command]
pub async fn site_env_sls_set(site: String, env: String, logstores: Vec<super::SiteSlsLogstore>) -> Result<Vec<Site>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    let mut conn = open()?;
    super::set_sls_logstores(&mut conn, &site, &env, &logstores)?;
    listed(&conn)
}

/// Grafana: adds labels to a site × environment (the AI tool of the same name; the page saves the whole list).
#[tauri::command]
pub async fn site_env_grafana_add(site: String, env: String, labels: Vec<super::grafana_labels::GrafanaLabel>) -> Result<Vec<Site>, String> {
    let mut conn = open()?;
    super::grafana_labels::add_grafana_labels(&mut conn, &site, &env, &labels)?;
    listed(&conn)
}

/// Grafana: the owner's whole list of labels for a site × environment (the card's 保存; empty clears). The AI only adds
/// (`site_env_grafana_add`).
#[tauri::command]
pub async fn site_env_grafana_set(site: String, env: String, labels: Vec<super::grafana_labels::GrafanaLabel>) -> Result<Vec<Site>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    let mut conn = open()?;
    super::grafana_labels::set_grafana_labels(&mut conn, &site, &env, &labels)?;
    listed(&conn)
}

/// Jenkins' clock in minutes from UTC, as image tags write a build's start (UTC+8 until set).
#[tauri::command]
pub async fn jenkins_tag_offset_get() -> Result<i32, String> {
    Ok(super::jenkins_tag_offset(&open()?))
}

/// None goes back to UTC+8.
#[tauri::command]
pub async fn jenkins_tag_offset_set(minutes: Option<i32>) -> Result<i32, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    super::set_jenkins_tag_offset(&open()?, minutes)
}

/// The SLS default project (set in Ops › 日志 › 切换); null clears it (the page's own button: the AI tool of the same name
/// only sets one). Answers with the SLS settings as saved, for the page.
#[tauri::command]
pub async fn sls_default_project_set(project: Option<String>) -> Result<crate::ops::sls::Settings, String> {
    super::set_sls_default_project(&open()?, project.as_deref())
}

#[tauri::command]
pub async fn sites_merge(sites: Vec<Site>) -> Result<super::MergeReport, String> {
    let mut conn = open()?;
    super::merge_sites(&mut conn, &sites)
}

#[tauri::command]
pub async fn jenkins_url_get() -> Result<Option<String>, String> {
    Ok(super::jenkins_url(&open()?))
}

#[tauri::command]
pub async fn jenkins_url_set(url: Option<String>) -> Result<Option<String>, String> {
    let saved = super::set_jenkins_url(&open()?, url.as_deref())?;
    // The owner saved it in Settings: the Jenkins credential follows (the AI tool does not do this); a keychain
    // failure is a warning, since the address is saved.
    super::rebind_credentials(None, None, &[(crate::ops::http::creds::System::Jenkins, saved.as_deref())]);
    Ok(saved)
}

#[tauri::command]
pub async fn grafana_url_get() -> Result<Option<String>, String> {
    Ok(super::grafana_url(&open()?))
}

/// The owner saves the Grafana address in Settings: the Grafana credential follows it (as `jenkins_url_set`).
#[tauri::command]
pub async fn grafana_url_set(url: Option<String>) -> Result<Option<String>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    let saved = super::set_grafana_url(&open()?, url.as_deref())?;
    super::rebind_credentials(None, None, &[(crate::ops::http::creds::System::Grafana, saved.as_deref())]);
    Ok(saved)
}

/// Settings › 连接与凭据 › 平台: the saved platform address. Owner only, as is the AI's view of it (`platform_status`
/// gives the host alone).
#[tauri::command]
pub async fn platform_url_get() -> Result<Option<String>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    Ok(super::platform_url(&open()?))
}

/// The owner saves the platform address: the 平台令牌 follows it (as `grafana_url_set`). Owner only: the AI never moves
/// where the token goes.
#[tauri::command]
pub async fn platform_url_set(url: Option<String>) -> Result<Option<String>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    let saved = crate::ops::platform::set_address(&open()?, url.as_deref())?;
    crate::ops::platform::watch::announce(&crate::ops::AppPlaces, chrono::Utc::now());
    Ok(saved)
}

/// Settings › 站点与环境: links `site` × `env` to a 平台环境 the kept `/me` lists (null unlinks it) and sets 直连 or 经过平台
/// for its Vault and Argo CD (`ops::platform::set_route`). Owner only here: the AI's tool of the same name asks every
/// time and never unlinks.
#[tauri::command]
pub async fn platform_route_set(site: String, env: String, link: Option<crate::ops::platform::Link>, vault_route: crate::ops::platform::Way, argo_route: crate::ops::platform::Way) -> Result<Vec<Site>, crate::ai_bridge::BridgeError> {
    crate::ops::commands::owner_only()?;
    let conn = open().map_err(crate::ai_bridge::BridgeError::failed)?;
    crate::ops::platform::set_route(&conn, &site, &env, link.as_ref(), vault_route, argo_route)?;
    // Whether anything goes through the platform is part of what a stopped token's strip says.
    crate::ops::platform::watch::announce(&crate::ops::AppPlaces, chrono::Utc::now());
    listed(&conn).map_err(crate::ai_bridge::BridgeError::failed)
}

/// The AI's `platform_status`, as the Settings page could ask it: what Penguin keeps about the platform connection,
/// with no network call, the token and the address never in it.
#[tauri::command]
pub async fn platform_status() -> Result<serde_json::Value, String> {
    crate::ops::platform::status_for_ai(&open()?, chrono::Utc::now()).map_err(|e| e.message_en)
}

/// The company root CA Penguin trusts for Grafana: each certificate's name and fingerprint (and PEM).
#[tauri::command]
pub async fn grafana_ca_get() -> Result<Option<Vec<crate::ops::grafana::ca::CertInfo>>, String> {
    super::grafana_ca_pem(&open()?).map(|pem| crate::ops::grafana::ca::parse(&pem)).transpose()
}

/// Sets (PEM text: pasted, from a file, or a `grafana_ca_read` certificate's `pem`) or clears (null) that CA.
#[tauri::command]
pub async fn grafana_ca_set(pem: Option<String>) -> Result<Option<Vec<crate::ops::grafana::ca::CertInfo>>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    let saved = super::set_grafana_ca_pem(&open()?, pem.as_deref())?;
    saved.map(|pem| crate::ops::grafana::ca::parse(&pem)).transpose()
}

#[tauri::command]
pub async fn grafana_argo_link_get() -> Result<Option<super::GrafanaArgoLink>, String> {
    Ok(super::grafana_argo_link(&open()?))
}

/// Which dashboard a log's 「在 Grafana 打开」 opens (Ops › 日志), and its namespace / name variables; null clears it.
#[tauri::command]
pub async fn grafana_argo_link_set(link: Option<super::GrafanaArgoLink>) -> Result<Option<super::GrafanaArgoLink>, String> {
    crate::ops::commands::owner_only().map_err(|e| e.message_en)?;
    let conn = open()?;
    super::set_grafana_argo_link(&conn, link.as_ref())?;
    Ok(super::grafana_argo_link(&conn))
}
