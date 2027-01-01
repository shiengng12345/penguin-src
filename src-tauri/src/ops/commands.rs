//! The UI's Tauri commands. Each operation command runs the same `tools::run` the AI tools run (after
//! the app gate (sign-in, terms), as every Penguin command does); the credential commands are the owner's alone and are
//! never AI tools. A credential is kept by `secret_store` and shown in full on the owner's own pages (their decision
//! of 2026-11-24); no AI tool returns one.
use serde::Serialize;
use serde_json::Value;

use super::http::creds::{self, CredentialStatus, SecretKind, System};
use super::{argocd, grafana, jenkins, sls, tools, vault, AppPlaces, Places};
use crate::ai_bridge::BridgeError;
use crate::sites::Endpoint;
use zeroize::Zeroizing;

async fn gate() -> Result<(), BridgeError> {
    crate::sase_gate::ensure_open().await.map_err(|_| BridgeError::gate_blocked())
}

async fn ui(name: &str, args: Value) -> Result<Value, BridgeError> {
    gate().await?;
    tools::run(name, args, &AppPlaces).await
}

// One command per operation; each runs `tools::run` by its own name (the AI tool of the same name runs it too).
#[tauri::command]
pub async fn vault_mounts(args: Value) -> Result<Value, BridgeError> {
    ui("vault_mounts", args).await
}

#[tauri::command]
pub async fn vault_list(args: Value) -> Result<Value, BridgeError> {
    ui("vault_list", args).await
}

#[tauri::command]
pub async fn vault_read(args: Value) -> Result<Value, BridgeError> {
    ui("vault_read", args).await
}

#[tauri::command]
pub async fn vault_versions(args: Value) -> Result<Value, BridgeError> {
    ui("vault_versions", args).await
}

#[tauri::command]
pub async fn vault_write(args: Value) -> Result<Value, BridgeError> {
    ui("vault_write", args).await
}

#[tauri::command]
pub async fn vault_patch(args: Value) -> Result<Value, BridgeError> {
    ui("vault_patch", args).await
}

/// The Vault page's 「按字段修改」 preview: reads and merges, writes nothing; values in full (owner only, never a tool).
#[tauri::command]
pub async fn vault_patch_preview(args: Value) -> Result<Value, BridgeError> {
    gate().await?;
    vault::patch::ui::preview(args, &AppPlaces).await
}

/// Writes a previewed plan once (`{ planId }`); a used or expired id writes nothing.
#[tauri::command]
pub async fn vault_patch_apply(args: Value) -> Result<Value, BridgeError> {
    gate().await?;
    let id = args.get("planId").and_then(Value::as_str).ok_or_else(|| BridgeError::invalid("planId is required"))?;
    vault::patch::ui::apply(id, &AppPlaces).await
}

#[tauri::command]
pub async fn vault_delete(args: Value) -> Result<Value, BridgeError> {
    ui("vault_delete", args).await
}

#[tauri::command]
pub async fn vault_undelete(args: Value) -> Result<Value, BridgeError> {
    ui("vault_undelete", args).await
}

#[tauri::command]
pub async fn vault_destroy(args: Value) -> Result<Value, BridgeError> {
    ui("vault_destroy", args).await
}

#[tauri::command]
pub async fn vault_compare_keys(args: Value) -> Result<Value, BridgeError> {
    ui("vault_compare_keys", args).await
}

/// 「看日志（SLS）」 of an Argo CD pod (`pod_logs::resolve`).
#[tauri::command]
pub async fn sls_pod_logs(args: Value) -> Result<Value, BridgeError> {
    ui("sls_pod_logs", args).await
}

#[tauri::command]
pub async fn argocd_list_apps(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_list_apps", args).await
}

#[tauri::command]
pub async fn argocd_app(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_app", args).await
}

#[tauri::command]
pub async fn argocd_diff(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_diff", args).await
}

#[tauri::command]
pub async fn argocd_history(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_history", args).await
}

#[tauri::command]
pub async fn argocd_pod(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_pod", args).await
}

#[tauri::command]
pub async fn argocd_events(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_events", args).await
}

#[tauri::command]
pub async fn argocd_workload(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_workload", args).await
}

#[tauri::command]
pub async fn jenkins_image_origin(args: Value) -> Result<Value, BridgeError> {
    ui("jenkins_image_origin", args).await
}

#[tauri::command]
pub async fn grafana_coverage(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_coverage", args).await
}

/// A resource's live manifest for the owner's screen. Not an AI tool: a manifest can hold secret values.
#[tauri::command]
pub async fn argocd_manifest(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_manifest", args).await
}

/// A resource's deep links (Argo CD's LINKS row), for the resource popup. Takes the manifest's arguments.
#[tauri::command]
pub async fn argocd_links(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_links", args).await
}

#[tauri::command]
pub async fn argocd_logs(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_logs", args).await
}

#[tauri::command]
pub async fn argocd_sync(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_sync", args).await
}

#[tauri::command]
pub async fn argocd_sync_resource(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_sync_resource", args).await
}

#[tauri::command]
pub async fn argocd_restart(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_restart", args).await
}

#[tauri::command]
pub async fn argocd_restart_pod(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_restart_pod", args).await
}

#[tauri::command]
pub async fn argocd_rollback(args: Value) -> Result<Value, BridgeError> {
    ui("argocd_rollback", args).await
}

#[tauri::command]
pub async fn jenkins_list_jobs(args: Value) -> Result<Value, BridgeError> {
    ui("jenkins_list_jobs", args).await
}

#[tauri::command]
pub async fn jenkins_builds(args: Value) -> Result<Value, BridgeError> {
    // Penguin's own form: hidden values come with it (it sends them); every AI path goes through `tools::run`.
    gate().await?;
    tools::jenkins_builds(args, &AppPlaces, true).await
}

#[tauri::command]
pub async fn jenkins_console(args: Value) -> Result<Value, BridgeError> {
    ui("jenkins_console", args).await
}

#[tauri::command]
pub async fn jenkins_queue(args: Value) -> Result<Value, BridgeError> {
    ui("jenkins_queue", args).await
}

#[tauri::command]
pub async fn jenkins_trigger(args: Value) -> Result<Value, BridgeError> {
    ui("jenkins_trigger", args).await
}

#[tauri::command]
pub async fn jenkins_abort(args: Value) -> Result<Value, BridgeError> {
    ui("jenkins_abort", args).await
}

#[tauri::command]
pub async fn sls_projects(args: Value) -> Result<Value, BridgeError> {
    ui("sls_projects", args).await
}

#[tauri::command]
pub async fn sls_logstores(args: Value) -> Result<Value, BridgeError> {
    ui("sls_logstores", args).await
}

#[tauri::command]
pub async fn sls_index(args: Value) -> Result<Value, BridgeError> {
    ui("sls_index", args).await
}

#[tauri::command]
pub async fn sls_histogram(args: Value) -> Result<Value, BridgeError> {
    ui("sls_histogram", args).await
}

#[tauri::command]
pub async fn sls_logs(args: Value) -> Result<Value, BridgeError> {
    ui("sls_logs", args).await
}

#[tauri::command]
pub async fn sls_field_values(args: Value) -> Result<Value, BridgeError> {
    ui("sls_field_values", args).await
}

#[tauri::command]
pub async fn sls_context(args: Value) -> Result<Value, BridgeError> {
    ui("sls_context", args).await
}

#[tauri::command]
pub async fn ops_investigate(args: Value) -> Result<Value, BridgeError> {
    ui("ops_investigate", args).await
}

#[tauri::command]
pub async fn ops_pod_triage(args: Value) -> Result<Value, BridgeError> {
    ui("ops_pod_triage", args).await
}

#[tauri::command]
pub async fn ops_env_changes(args: Value) -> Result<Value, BridgeError> {
    ui("ops_env_changes", args).await
}

#[tauri::command]
pub async fn sls_find(args: Value) -> Result<Value, BridgeError> {
    ui("sls_find", args).await
}

#[tauri::command]
pub async fn grafana_panels(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_panels", args).await
}

#[tauri::command]
pub async fn grafana_annotations(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_annotations", args).await
}

#[tauri::command]
pub async fn sls_validate_query(args: Value) -> Result<Value, BridgeError> {
    ui("sls_validate_query", args).await
}

#[tauri::command]
pub async fn sls_error_summary(args: Value) -> Result<Value, BridgeError> {
    ui("sls_error_summary", args).await
}

#[tauri::command]
pub async fn sls_patterns(args: Value) -> Result<Value, BridgeError> {
    ui("sls_patterns", args).await
}

#[tauri::command]
pub async fn sls_compare(args: Value) -> Result<Value, BridgeError> {
    ui("sls_compare", args).await
}

#[tauri::command]
pub async fn grafana_health(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_health", args).await
}

#[tauri::command]
pub async fn grafana_alerts(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_alerts", args).await
}

#[tauri::command]
pub async fn grafana_search(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_search", args).await
}

#[tauri::command]
pub async fn grafana_dashboard(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_dashboard", args).await
}

#[tauri::command]
pub async fn grafana_datasources(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_datasources", args).await
}

#[tauri::command]
pub async fn grafana_label_values(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_label_values", args).await
}

#[tauri::command]
pub async fn grafana_pod_termination(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_pod_termination", args).await
}

#[tauri::command]
pub async fn grafana_query(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_query", args).await
}

#[tauri::command]
pub async fn grafana_dashboard_read(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_dashboard_read", args).await
}

#[tauri::command]
pub async fn grafana_compare(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_compare", args).await
}

#[tauri::command]
pub async fn grafana_alert_summary(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_alert_summary", args).await
}

#[tauri::command]
pub async fn grafana_find_panels(args: Value) -> Result<Value, BridgeError> {
    ui("grafana_find_panels", args).await
}

/// Refuses inside an AI call: what follows is the owner's alone (no AI tool reaches it either).
pub(crate) fn owner_only() -> Result<(), BridgeError> {
    if crate::ai_bridge::CALL.try_with(|_| ()).is_ok() {
        return Err(BridgeError::new("OWNER_ONLY", "只有你本人能在设置里做这件事", "Only the owner can do this, in Settings", false));
    }
    Ok(())
}

/// Settings › Grafana: the certificates Grafana presents at `url` (the saved address when none), leaf first, for
/// the owner to confirm the root's name and fingerprint. Nothing is trusted or sent past the TLS hello.
#[tauri::command]
pub async fn grafana_ca_read(url: Option<String>) -> Result<Vec<grafana::ca::CertInfo>, BridgeError> {
    owner_only()?;
    gate().await?;
    let url = match url.filter(|u| !u.trim().is_empty()) {
        Some(url) => url,
        None => crate::sites::grafana_url(&crate::db::open_product_db_shared().map_err(BridgeError::failed)?).ok_or_else(|| super::http::not_configured(" Grafana 地址", "The Grafana address"))?,
    };
    tauri::async_runtime::spawn_blocking(move || grafana::ca::read_chain(&url)).await.map_err(|e| BridgeError::internal(e.to_string()))?
}

/// Settings › 连接与凭据: the stored credential as the page shows it, the secret included. Owner only, as are setting
/// and clearing one: no tool reaches these, and none could inside an AI call either.
// Off the main thread: a slow disk must not hold up the window.
#[tauri::command(async)]
pub fn ops_credential_status(system: System, site: Option<String>, env: Option<String>) -> Result<CredentialStatus, String> {
    owner_only().map_err(|e| e.message_en)?;
    creds::status(system, site.as_deref(), env.as_deref())
}

/// A Vault or Argo CD credential is kept only for a site environment that exists now. One saved for a place deleted
/// or renamed while the form was open would be listed nowhere, never exported or cleared, and would be bound to the
/// address of an environment added later under that name.
pub(crate) fn credential_place(conn: &rusqlite::Connection, system: System, site: Option<&str>, env: Option<&str>) -> Result<(), BridgeError> {
    if !system.per_place() {
        return Ok(());
    }
    let (Some(site), Some(env)) = (site, env) else { return Err(BridgeError::invalid("site and env are required")) };
    if crate::sites::has_place(conn, site, env).map_err(BridgeError::failed)? {
        Ok(())
    } else {
        Err(BridgeError::new(
            "PLACE_GONE",
            format!("{site} × {env} 已经不在了（刚被删除或改了名），凭据没有保存。"),
            format!("{site} × {env} no longer exists (it was just deleted or renamed); the credential was not saved."),
            false,
        ))
    }
}

/// A credential is bound to the address the owner saw when they typed it (`shown`, the form's row; none or blank: no
/// address shown). One changed since (the AI may move a Vault or Argo CD address while the form is open) is refused,
/// so a secret is never sent to an address the owner did not see, as `sites::owner_upsert_site_env` keeps.
pub(crate) fn address_seen(current: Option<&str>, shown: Option<&str>) -> Result<(), BridgeError> {
    let origin = |url: Option<&str>| url.map(str::trim).filter(|u| !u.is_empty()).map(|u| creds::origin_of(u).unwrap_or_else(|| u.to_owned()));
    if origin(current) == origin(shown) {
        return Ok(());
    }
    Err(BridgeError::new(
        "ADDRESS_CHANGED",
        "地址刚刚变了，凭据没有保存。请看一下现在的地址，再保存一次。",
        "The address just changed; the credential was not saved. Check the address and save again.",
        false,
    ))
}

/// A credential set or cleared: the place's last check ("connected") was about the old one, so it goes.
fn forget_check(system: System, site: Option<&str>, env: Option<&str>) {
    let kind = match system {
        System::Vault => Endpoint::Vault,
        System::Argocd => Endpoint::ArgoCd,
        // Its last check is the cached /me: what it said was about the old token.
        System::Platform => {
            if let Ok(conn) = crate::db::open_product_db_shared() {
                if let Err(e) = super::platform::forget(&conn) {
                    eprintln!("ops: could not drop the platform's last /me: {}", crate::ai_bridge::redact::scrub_text(&e));
                }
            }
            // A new token (or none): the windows hear it now, not at the watch's next look.
            super::platform::watch::announce(&super::AppPlaces, chrono::Utc::now());
            return;
        }
        System::Jenkins | System::Grafana | System::Sls => return,
    };
    if let (Some(site), Some(env), Ok(conn)) = (site, env, crate::db::open_product_db_shared()) {
        if let Err(e) = crate::sites::forget_status(&conn, site, env, kind) {
            eprintln!("ops: could not drop the last check: {}", crate::ai_bridge::redact::scrub_text(&e));
        }
    }
}

/// The owner types a credential: it is stored bound to the address they saw (`expected_address`).
#[tauri::command]
pub fn ops_credential_set(system: System, site: Option<String>, env: Option<String>, username: Option<String>, secret: String, kind: Option<SecretKind>, expected_address: Option<String>) -> Result<CredentialStatus, BridgeError> {
    owner_only()?;
    credential_place(&crate::db::open_product_db_shared().map_err(BridgeError::failed)?, system, site.as_deref(), env.as_deref())?;
    let address = super::current_address(system, site.as_deref(), env.as_deref());
    address_seen(address.as_deref(), expected_address.as_deref())?;
    let status = creds::set(system, site.as_deref(), env.as_deref(), username, secret, kind.unwrap_or_default(), address.as_deref()).map_err(BridgeError::failed)?;
    forget_check(system, site.as_deref(), env.as_deref());
    crate::settings_transfer::credentials_changed();
    Ok(status)
}

#[tauri::command]
pub fn ops_credential_clear(system: System, site: Option<String>, env: Option<String>) -> Result<(), String> {
    owner_only().map_err(|e| e.message_en)?;
    // The platform connection goes: first every place stops going through it (a failure leaves the token, and so
    // every link and way, as they were).
    if system == System::Platform {
        super::platform::unlink_all(&crate::db::open_product_db_shared()?)?;
    }
    creds::clear(system, site.as_deref(), env.as_deref())?;
    forget_check(system, site.as_deref(), env.as_deref());
    crate::settings_transfer::credentials_changed();
    Ok(())
}

/// Settings › SLS: endpoint, region and default project (none until the owner saves them). Owner only.
// Off the main thread: a slow disk must not hold up the window.
#[tauri::command(async)]
pub fn sls_settings_get() -> Result<Option<sls::Settings>, BridgeError> {
    owner_only()?;
    Ok(crate::sites::sls_settings(&crate::db::open_product_db_shared().map_err(BridgeError::failed)?))
}

/// The owner saves the SLS endpoint (or a region it is derived from); null clears SLS. The default project stays as
/// stored (`sls_default_project_set` sets it). The SLS AccessKey follows the endpoint saved here (as `grafana_url_set`).
/// Owner only: the AI may not move where it goes.
#[tauri::command]
pub fn sls_settings_set(settings: Option<sls::Settings>) -> Result<Option<sls::Settings>, BridgeError> {
    owner_only()?;
    let saved = crate::sites::save_sls_endpoint(&crate::db::open_product_db_shared().map_err(BridgeError::failed)?, settings).map_err(BridgeError::invalid)?;
    let address = saved.as_ref().map(sls::Settings::address);
    crate::sites::rebind_credentials(None, None, &[(System::Sls, address.as_deref())]);
    Ok(saved)
}

/// The owner types the SLS AccessKey (ID and secret) and, for temporary credentials, an STS token. It is bound to the
/// endpoint they saw (`expected_endpoint`, a host or https address). Status, clear and the connection test are
/// `ops_credential_status` / `ops_credential_clear` / `ops_check` with system `sls`.
#[tauri::command]
pub fn sls_credential_set(access_key_id: String, access_key_secret: String, security_token: Option<String>, expected_endpoint: Option<String>) -> Result<CredentialStatus, BridgeError> {
    owner_only()?;
    let address = super::current_address(System::Sls, None, None);
    let shown = expected_endpoint.map(|e| e.trim().to_owned()).filter(|e| !e.is_empty()).map(|e| if e.contains("://") { e } else { format!("https://{e}") });
    address_seen(address.as_deref(), shown.as_deref())?;
    // Checked before the AccessKey is replaced, so a bad token leaves the stored credential as it was.
    if security_token.as_ref().is_some_and(|t| t.len() > 8 * 1024 || t.chars().any(char::is_control)) {
        return Err(BridgeError::invalid("The security token must be one line of at most 8 KiB"));
    }
    creds::set(System::Sls, None, None, Some(access_key_id), access_key_secret, SecretKind::Token, address.as_deref()).map_err(BridgeError::invalid)?;
    let status = creds::set_token(System::Sls, security_token).map_err(BridgeError::invalid)?;
    crate::settings_transfer::credentials_changed();
    Ok(status)
}

/// Where an SLS AccessKey has projects. With a secret, the key typed in the owner's form (not saved yet; owner only);
/// without, the saved one, as the AI's `sls_regions` tool reads it. The owner never has to know their region.
#[tauri::command]
pub async fn sls_regions(access_key_id: Option<String>, access_key_secret: Option<String>, security_token: Option<String>) -> Result<Value, BridgeError> {
    let Some(secret) = access_key_secret.filter(|s| !s.trim().is_empty()) else {
        return ui("sls_regions", serde_json::json!({})).await;
    };
    owner_only()?;
    gate().await?;
    let token = security_token.map(|t| t.trim().to_owned()).filter(|t| !t.is_empty()).map(Zeroizing::new);
    let any = sls::Settings { endpoint: format!("{}.log.aliyuncs.com", sls::REGIONS[0]), ..Default::default() };
    let t = sls::Target::new(&any, access_key_id.unwrap_or_default().trim().to_owned(), Zeroizing::new(secret.trim().to_owned()), token)?;
    serde_json::to_value(sls::regions(&t).await?).map_err(|e| BridgeError::failed(e.to_string()))
}

/// The AccessKey this computer's other SLS tools use (an `alibaba-sls` MCP server, the Alibaba Cloud CLI), for the
/// owner's form when they press 「用本机 SLS 的设置」. Owner only, never an AI tool; null when there is none.
#[tauri::command]
pub fn sls_local_key() -> Result<Option<sls::LocalKey>, BridgeError> {
    owner_only()?;
    Ok(crate::app_paths::home_dir().and_then(|home| sls::local_key(&home)))
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CheckResult {
    /// One of `sites::STATUSES`, or `not_configured` / `no_credentials`.
    pub status: &'static str,
    pub error: Option<BridgeError>,
}

fn check_result(result: Result<(), BridgeError>) -> CheckResult {
    match result {
        Ok(()) => CheckResult { status: "ok", error: None },
        Err(e) => {
            let status = match e.code.as_str() {
                "NOT_CONFIGURED" => "not_configured",
                "NO_CREDENTIALS" => "no_credentials",
                _ => super::http::status_word(&Err(&e)),
            };
            CheckResult { status, error: Some(e) }
        }
    }
}

/// "测试连接": logs in to one system and records what it found for the site × environment.
#[tauri::command]
pub async fn ops_check(system: System, site: Option<String>, env: Option<String>) -> Result<CheckResult, String> {
    if let Err(e) = gate().await {
        return Ok(check_result(Err(e)));
    }
    Ok(check_at(&AppPlaces, system, site, env).await)
}

/// `ops_check` past the app gate, at `places`: the re-check of stale addresses runs it too (`sites::recheck`).
pub(crate) async fn check_at(places: &dyn Places, system: System, site: Option<String>, env: Option<String>) -> CheckResult {
    let place = match (&site, &env) {
        (Some(s), Some(e)) => super::check_place(s, e).map(Some),
        _ => Ok(None),
    };
    let place = match place {
        Ok(p) => p,
        Err(e) => return check_result(Err(e)),
    };
    let kind = if system == System::Vault { Endpoint::Vault } else { Endpoint::ArgoCd };
    // Read before the call: its result is kept only while this is still the address (see `record_status`).
    let called = place.as_ref().filter(|_| system.per_place()).and_then(|(s, e)| places.address(s, e, kind));
    let result = match (system, &place) {
        (System::Jenkins, _) => match places.jenkins() {
            Ok(t) => jenkins::check(&t).await,
            Err(e) => Err(e),
        },
        (System::Grafana, _) => match places.grafana() {
            Ok(t) => grafana::check(&t).await,
            Err(e) => Err(e),
        },
        (System::Sls, _) => match places.sls() {
            Ok(t) => sls::check(&t).await,
            Err(e) => Err(e),
        },
        (System::Platform, _) => super::platform::check(places).await,
        (System::Vault, Some((s, e))) => match places.vault(s, e) {
            Ok(t) => vault::check(&t).await,
            Err(err) => Err(err),
        },
        (System::Argocd, Some((s, e))) => match places.argocd(s, e) {
            Ok(t) => argocd::check(&t).await,
            Err(err) => Err(err),
        },
        _ => Err(BridgeError::invalid("site and env are required")),
    };
    let checked = check_result(result);
    if let (Some((s, e)), Some(url), true) = (&place, &called, crate::sites::STATUSES.contains(&checked.status)) {
        places.record(s, e, kind, url, checked.status);
    }
    checked
}
