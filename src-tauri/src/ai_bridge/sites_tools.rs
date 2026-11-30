//! The Sites module's tools (`crate::sites::tools::TOOLS`) on the bridge. The
//! handler is the Sites module's own `tools::call`, which calls the same
//! functions as its Tauri commands; this file adds the schemas and the check.
use std::time::Duration;

use serde_json::{json, Value};

use super::{authorize, BridgeError, Capability, ConfirmSummary, Perm, ToolFuture, ToolHandler};
use crate::sites::tools::{DefaultPerm, ToolSpec, MODULE, TOOLS};

const CODE: &str = "^[A-Za-z0-9_-]{1,32}$";

/// The arguments each Sites tool takes; `None` for a tool added to `TOOLS` without one here (a test fails then).
fn known_schema(name: &str) -> Option<Value> {
    let code = |d: &str| json!({ "type": "string", "pattern": CODE, "description": d });
    let url = |d: &str| json!({ "type": ["string", "null"], "maxLength": 2048, "description": d });
    let object = |required: &[&str], props: Value| json!({ "type": "object", "required": required, "properties": props, "additionalProperties": false });
    Some(match name {
        "sites_list" | "jenkins_url_get" => object(&[], json!({})),
        "sites_upsert" => object(
            &["key"],
            json!({
                "key": code("Site key to add, or the new key on a rename (1-32 letters, digits, _ or -)"),
                "previous_key": code("Existing site key from sites_list to rename to key; omit to add a site"),
            }),
        ),
        "site_env_upsert" => object(
            &["site", "env"],
            json!({
                "site": code("Site key from sites_list"),
                "env": code("Environment name to add, or the new name on a rename (e.g. QAT)"),
                "previous_env": code("Existing environment name of this site to rename to env; omit to add or edit"),
                "vault_url": url("Vault address (http/https URL); omitted keeps the stored one, null clears it"),
                "argo_url": url("Argo CD address (http/https URL); omitted keeps the stored one, null clears it"),
            }),
        ),
        "sites_pulsar_bind" => object(
            &["connection_id"],
            json!({
                "connection_id": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Pulsar connection id from broker_list_connections" },
                "site": code("Site key from sites_list; omit together with env to unbind"),
                "env": code("Environment name of that site; omit together with site to unbind"),
            }),
        ),
        "vault_default_mount_set" => object(
            &["site", "env", "mount"],
            json!({
                "site": code("Site key from sites_list"),
                "env": code("Environment name of that site, as sites_list lists it"),
                "mount": { "type": "string", "minLength": 1, "maxLength": 128, "description": "KV mount the Vault page opens on there, as vault_mounts lists it" },
            }),
        ),
        "site_env_sls_add" => object(
            &["site", "env", "logstores"],
            json!({
                "site": code("Site key from sites_list"),
                "env": code("Environment name of that site, as sites_list lists it"),
                "logstores": {
                    "type": "array",
                    "maxItems": 50,
                    "description": "Logstores to add (at least one), in this order, after the ones already there",
                    "items": {
                        "type": "object",
                        "required": ["project", "logstore"],
                        "additionalProperties": false,
                        "properties": {
                            "project": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$", "description": "SLS project name, as sls_projects lists it" },
                            "logstore": { "type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,61}[a-z0-9]$", "description": "SLS logstore of that project, as sls_logstores lists it" },
                            "region": { "type": ["string", "null"], "maxLength": 32, "description": "The project's region, as sls_projects lists it (e.g. ap-southeast-1); omit it and Penguin finds it" },
                        }
                    }
                },
            }),
        ),
        "site_env_grafana_add" => object(
            &["site", "env", "labels"],
            json!({
                "site": code("Site key from sites_list"),
                "env": code("Environment name of that site, as sites_list lists it"),
                "labels": {
                    "type": "array",
                    "maxItems": 10,
                    "description": "Grafana labels to add (at least one): name = exact value, all of which together mean this place",
                    "items": {
                        "type": "object",
                        "required": ["name", "value"],
                        "additionalProperties": false,
                        "properties": {
                            "name": { "type": "string", "pattern": "^[A-Za-z_][A-Za-z0-9_]{0,127}$", "description": "Grafana / Prometheus label name, e.g. Env" },
                            "value": { "type": "string", "maxLength": 256, "description": "Its exact value for this place, e.g. PROD" },
                        }
                    }
                },
            }),
        ),
        "sls_default_project_set" => object(
            &["project"],
            json!({ "project": { "type": "string", "minLength": 1, "maxLength": 63, "description": "SLS project name, as sls_projects lists it" } }),
        ),
        "jenkins_url_set" => object(&["url"], json!({ "url": url("Shared Jenkins address (http/https URL), or null to clear it") })),
        "sites_merge" => object(
            &["sites"],
            json!({ "sites": {
                "type": "array",
                "maxItems": 500,
                "description": "Sites to add (same shape as sites_list returns); existing sites and set addresses are kept",
                "items": {
                    "type": "object",
                    "required": ["key", "environments"],
                    "properties": {
                        "key": { "type": "string", "description": "Site key (1-32 letters, digits, _ or -)" },
                        "environments": {
                            "type": "array",
                            "description": "Environments of the site to add when missing",
                            "items": {
                                "type": "object",
                                "required": ["env"],
                                "properties": {
                                    "env": { "type": "string", "description": "Environment name (1-32 letters, digits, _ or -)" },
                                    "vaultUrl": { "type": ["string", "null"], "description": "Vault address; used only where none is set yet" },
                                    "argoUrl": { "type": ["string", "null"], "description": "Argo CD address; used only where none is set yet" },
                                    "slsLogstores": {
                                        "type": "array",
                                        "maxItems": 50,
                                        "description": "SLS logstores to add after the ones there (one already there is not added twice; none is removed)",
                                        "items": {
                                            "type": "object",
                                            "required": ["project", "logstore"],
                                            "additionalProperties": false,
                                            "properties": {
                                                "project": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{0,61}[a-z0-9]$", "description": "SLS project name, as sls_projects lists it" },
                                                "logstore": { "type": "string", "pattern": "^[a-z0-9][a-z0-9_-]{0,61}[a-z0-9]$", "description": "SLS logstore of that project, as sls_logstores lists it" },
                                                "region": { "type": ["string", "null"], "maxLength": 32, "description": "The project's region; omit it and Penguin finds it" },
                                            }
                                        }
                                    },
                                }
                            }
                        }
                    }
                }
            } }),
        ),
        _ => return None,
    })
}

/// Unknown here: the Sites module's own argument check (serde, unknown fields refused) still applies.
fn schema(name: &str) -> Value {
    known_schema(name).unwrap_or_else(|| json!({ "type": "object" }))
}

fn example(name: &str) -> Value {
    match name {
        "sites_upsert" => json!({ "key": "CP" }),
        "site_env_upsert" => json!({ "site": "CP", "env": "QAT", "vault_url": "http://vault.example.invalid" }),
        "sites_pulsar_bind" => json!({ "connection_id": "c-1", "site": "CP", "env": "QAT" }),
        "vault_default_mount_set" => json!({ "site": "CP", "env": "UAT", "mount": "secret" }),
        "site_env_sls_add" => json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "demo-project", "logstore": "app-log", "region": "ap-southeast-1" }] }),
        "site_env_grafana_add" => json!({ "site": "CP", "env": "QAT", "labels": [{ "name": "Env", "value": "QAT" }] }),
        "sls_default_project_set" => json!({ "project": "demo-project" }),
        "jenkins_url_set" => json!({ "url": "http://jenkins.example.invalid" }),
        "sites_merge" => json!({ "sites": [] }),
        _ => json!({}),
    }
}

fn capability(spec: &ToolSpec) -> Capability {
    Capability {
        module: MODULE,
        op: spec.op,
        default: match spec.default {
            DefaultPerm::Deny => Perm::Deny,
            DefaultPerm::Ask => Perm::Ask,
            DefaultPerm::Allow => Perm::Allow,
        },
        needs_site: spec.per_site,
    }
}

/// The site or environment a call renames, as `{from, to}` (siteCascade.ts moves the Client tabs the same way).
fn renamed_place(tool: &str, args: &Value) -> Option<Value> {
    let text = |name: &str| args.get(name).and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty());
    match tool {
        "sites_upsert" => {
            let (from, to) = (text("previous_key")?, text("key")?);
            (from != to).then(|| json!({ "from": { "site": from }, "to": { "site": to } }))
        }
        "site_env_upsert" => {
            let (site, from, to) = (text("site")?, text("previous_env")?, text("env")?);
            (from != to).then(|| json!({ "from": { "site": site, "env": from }, "to": { "site": site, "env": to } }))
        }
        _ => None,
    }
}

struct SitesTool(&'static ToolSpec);

impl ToolHandler for SitesTool {
    fn call(&self, args: Value) -> ToolFuture {
        let spec = self.0;
        Box::pin(async move {
            let (site, env) = crate::sites::tools::target(&args);
            // Only the address tools show a before/after; a denied call of any other tool must not open the database.
            let diff = if matches!(spec.name, "jenkins_url_set" | "site_env_upsert") {
                crate::db::open_product_db_shared().ok().and_then(|conn| address_diff(&conn, spec.name, &args))
            } else {
                None
            };
            let summary = ConfirmSummary {
                title: format!("站点设置：{}", spec.name),
                target: match (&site, &env) {
                    (Some(s), Some(e)) => format!("{s} × {e}"),
                    (Some(s), None) => s.clone(),
                    _ => "Settings › Sites".into(),
                },
                operation: if diff.as_ref().is_some_and(|(now, next)| now != next) {
                    format!("{} Credentials stay bound to the old address until the owner saves the new one in Settings.", spec.description)
                } else {
                    spec.description.into()
                },
                payload_preview: args.to_string(),
                diff,
                ai_reason: None,
                never_remember: false,
            };
            // The real site × environment, so the owner's per-site rows apply (a shared operation has none).
            let (site, env) = if spec.per_site { (site, env) } else { (None, None) };
            authorize(&capability(spec), site.as_deref(), env.as_deref(), summary).await?;
            let name = spec.name;
            let renamed = renamed_place(name, &args);
            if spec.op != "list" {
                super::tools::settings::sites_prepare().await?;
            }
            let args = with_regions(name, args).await?;
            let unfound = if name == "sites_list" { find_missing_regions().await } else { Vec::new() };
            let mut result = tokio::task::spawn_blocking(move || {
                let mut conn = crate::db::open_product_db_shared()?;
                crate::sites::tools::call(&mut conn, name, args)
            })
            .await
            .map_err(|e| BridgeError::internal(e.to_string()))?
            .map_err(BridgeError::failed)?;
            mark_unfound(&mut result, &unfound);
            if spec.op != "list" {
                super::tools::settings::sites_changed(renamed);
            }
            Ok(result)
        })
    }
    fn description(&self) -> &'static str {
        self.0.description
    }
    fn input_schema(&self) -> Value {
        schema(self.0.name)
    }
    fn ui_command(&self) -> &'static str {
        self.0.name
    }
    fn example_args(&self) -> Value {
        example(self.0.name)
    }
    fn timeout(&self) -> Duration {
        Duration::from_secs(20)
    }
}

/// The SLS lists an add or a merge carries, as JSON in `args`.
fn sls_lists<'a>(tool: &str, args: &'a mut Value) -> Vec<&'a mut Value> {
    match tool {
        "site_env_sls_add" => args.get_mut("logstores").into_iter().collect(),
        "sites_merge" => args
            .get_mut("sites")
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
            .filter_map(|site| site.get_mut("environments").and_then(Value::as_array_mut))
            .flatten()
            .filter_map(|env| env.get_mut("slsLogstores"))
            .collect(),
        _ => Vec::new(),
    }
}

/// An add or a merge saves each logstore with its project's region: one left out is found first (`ops::sls::fill_regions`;
/// after the owner's confirm, so a refused call never reaches SLS). site_env_sls_add refuses a project no SLS region
/// holds, with why; anything else not found now (SLS not set up, a region that did not answer, or AI SLS reads turned
/// off by the owner) is saved without one and found when it is first listed (`find_missing_regions`).
async fn with_regions(tool: &str, mut args: Value) -> Result<Value, BridgeError> {
    if sls_lists(tool, &mut args).is_empty() || sls_reads_off() {
        return Ok(args);
    }
    let Ok(t) = crate::ops::app_places().sls() else { return Ok(args) };
    for list in sls_lists(tool, &mut args) {
        // One the Sites module would refuse anyway is left for it to say why.
        let Ok(mut stores) = serde_json::from_value::<Vec<crate::sites::SiteSlsLogstore>>(list.clone()) else { continue };
        let missing = crate::ops::sls::fill_regions(&t, &mut stores).await;
        if tool == "site_env_sls_add" {
            if let Some((_, refused)) = missing.into_iter().find(|(_, e)| e.code == "NOT_FOUND") {
                return Err(refused);
            }
        }
        *list = serde_json::to_value(stores).map_err(|e| BridgeError::internal(e.to_string()))?;
    }
    Ok(args)
}

/// sites_list, first use: the projects listed without a region get theirs (found once, then kept in Settings); those
/// still not found come back as (project, why).
async fn find_missing_regions() -> Vec<(String, String)> {
    let Ok(missing) = crate::db::open_product_db_shared().map_err(|e| e.to_string()).and_then(|conn| crate::sites::missing_sls_regions(&conn)) else { return Vec::new() };
    if missing.is_empty() {
        return Vec::new();
    }
    if sls_reads_off() {
        return missing.into_iter().map(|p| (p, "SLS reading is turned off for AI in AI permissions (sls.read), so Penguin did not look its region up".to_string())).collect();
    }
    let t = match crate::ops::app_places().sls() {
        Ok(t) => t,
        Err(e) => return missing.into_iter().map(|p| (p, e.message_en.clone())).collect(),
    };
    let found = futures::future::join_all(missing.iter().map(|p| crate::ops::sls::region_of(&t, p))).await;
    let mut unfound = Vec::new();
    let conn = crate::db::open_product_db_shared().ok();
    for (project, answer) in missing.into_iter().zip(found) {
        match answer {
            Ok(region) => {
                if let Some(conn) = &conn {
                    let _ = crate::sites::fill_sls_region(conn, &project, &region);
                }
            }
            Err(e) => unfound.push((project, e.message_en)),
        }
    }
    unfound
}

/// The owner's own AI permission for SLS reads (sls.read) refuses: looking a region up is an SLS read, so none is made.
fn sls_reads_off() -> bool {
    super::refuses(&crate::ops::tools::SLS_READ, None, None)
}

/// Each listed logstore still without a region says why (`regionError`), so nothing is quietly left out.
fn mark_unfound(sites: &mut Value, unfound: &[(String, String)]) {
    if unfound.is_empty() {
        return;
    }
    let stores = sites.as_array_mut().into_iter().flatten().filter_map(|site| site.get_mut("environments").and_then(Value::as_array_mut)).flatten();
    for one in stores.filter_map(|env| env.get_mut("slsLogstores").and_then(Value::as_array_mut)).flatten() {
        if one["region"].is_null() {
            if let Some((_, why)) = unfound.iter().find(|(p, _)| one["project"].as_str() == Some(p.as_str())) {
                one["regionError"] = json!(why);
            }
        }
    }
}

/// Current and proposed addresses, side by side in the confirm dialog (as `tools::call` will store them).
fn address_diff(conn: &rusqlite::Connection, tool: &str, args: &Value) -> Option<(String, String)> {
    match tool {
        "jenkins_url_set" => Some((
            crate::sites::jenkins_url(conn).unwrap_or_default(),
            args.get("url").and_then(Value::as_str).unwrap_or("").to_string(),
        )),
        "site_env_upsert" => {
            let [vault, argo] = crate::sites::tools::env_upsert_addresses(conn, args);
            let show = |v: Option<String>, a: Option<String>| format!("Vault: {}\nArgo CD: {}", v.unwrap_or_default(), a.unwrap_or_default());
            Some((show(vault.0, argo.0), show(vault.1, argo.1)))
        }
        _ => None,
    }
}

pub(crate) fn register() {
    for spec in TOOLS {
        super::register_tool(spec.name, capability(spec), SitesTool(spec));
    }
}

/// The addresses the owner configured, for the SASE gate's probe list.
pub(crate) fn gate_targets() -> Vec<String> {
    let Ok(conn) = crate::db::open_product_db_shared() else { return Vec::new() };
    let mut out: Vec<String> = crate::sites::list_sites(&conn)
        .into_iter()
        .flat_map(|site| site.environments)
        .flat_map(|env| [env.vault_url, env.argo_url])
        .flatten()
        .collect();
    out.extend(crate::sites::jenkins_url(&conn));
    out.extend(crate::sites::grafana_url(&conn));
    out
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    #[test]
    fn a_rename_names_the_old_and_new_place_for_the_client_tabs() {
        assert_eq!(super::renamed_place("sites_upsert", &json!({ "key": "cp", "previous_key": "CP" })), Some(json!({ "from": { "site": "CP" }, "to": { "site": "cp" } })));
        assert_eq!(
            super::renamed_place("site_env_upsert", &json!({ "site": "CP", "env": "SIT", "previous_env": "QAT" })),
            Some(json!({ "from": { "site": "CP", "env": "QAT" }, "to": { "site": "CP", "env": "SIT" } }))
        );
        assert_eq!(super::renamed_place("sites_upsert", &json!({ "key": "CP" })), None);
        assert_eq!(super::renamed_place("site_env_upsert", &json!({ "site": "CP", "env": "QAT", "previous_env": "QAT" })), None);
    }

    #[test]
    fn the_address_diff_shows_what_site_env_upsert_will_store() {
        let mut conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        crate::sites::upsert_site(&mut conn, "CP", None).unwrap();
        let qat = crate::sites::SiteEnvInput { site: "CP".into(), env: "QAT".into(), vault_url: Some("http://v.example".into()), argo_url: Some("http://a.example".into()), ..Default::default() };
        crate::sites::upsert_site_env(&mut conn, &qat).unwrap();
        let both = "Vault: http://v.example\nArgo CD: http://a.example".to_string();
        let diff = |args| super::address_diff(&conn, "site_env_upsert", &args).unwrap();
        // A rename with no address: both addresses move with it.
        assert_eq!(diff(json!({ "site": "CP", "env": "SIT", "previous_env": "QAT" })), (both.clone(), both.clone()));
        // One address: the other is kept; null clears one.
        assert_eq!(diff(json!({ "site": "CP", "env": "QAT", "argo_url": "http://new.example" })), (both.clone(), "Vault: http://v.example\nArgo CD: http://new.example".into()));
        assert_eq!(diff(json!({ "site": "CP", "env": "QAT", "vault_url": null })), (both, "Vault: \nArgo CD: http://a.example".into()));
    }

    #[test]
    fn renaming_tells_the_owner_the_credentials_go_with_it() {
        for name in ["sites_upsert", "site_env_upsert"] {
            let spec = crate::sites::tools::TOOLS.iter().find(|t| t.name == name).unwrap();
            assert!(spec.description.contains("credentials"), "{name}: its confirm text must say what happens to the credentials");
        }
    }

    #[test]
    fn every_sites_tool_has_its_argument_schema() {
        for spec in crate::sites::tools::TOOLS {
            assert!(super::known_schema(spec.name).is_some(), "{}: add its schema in ai_bridge/sites_tools.rs", spec.name);
        }
    }
}
