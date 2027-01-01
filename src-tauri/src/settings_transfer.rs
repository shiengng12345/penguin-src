//! 导出全部设置 / 导入全部设置 (Settings › 数据与缓存): everything Penguin owns that the owner set up, in one file.
//!
//! - The file holds secrets in plain text (the owner's decision): Vault / Argo CD / Jenkins / Grafana / SLS credentials and the 平台令牌, each with the
//!   address each is bound to, Pulsar tokens, REST secrets, Client signing keys. Rust writes it with mode 0600.
//! - Import REPLACES: each section in the file replaces that area here; a field missing from a section leaves it
//!   as it is (an old v2 file carries only some), and `null` clears it. A v2 file was made without credentials, so
//!   its Client environments and headers are merged over these and every local credential stays. Before anything
//!   is written the current state is backed up (`VACUUM INTO` plus a full v3 export, both 0600, in
//!   `<db folder>/backups`), and a failed import puts that export back. `settings_import_undo` puts it back on
//!   request, after backing up in turn. Only the newest backup is kept: older plaintext copies are deleted.
//! - Signed rows are never copied: AI permissions go through `permissions::set` and the network check config through
//!   `sase_gate_config_set`, which sign them with this machine's key. Secrets go through each module's own save,
//!   so keychain handles are made fresh.
//! - Settings only: what a colleague needs to work the same way. Personal and runtime things (user name, theme,
//!   language, update checks, history and its sizes, REST cookies, the Vault page's favourites and recent jobs, logs,
//!   caches, tabs, bridge tokens, packages) are never written, and an import never touches them: an older file that
//!   has them is read and those parts ignored.
//! - The owner can leave areas and credentials out of an export (`CHOICES`); what a file leaves out, an import
//!   leaves as it is (a credential area: only that system's credentials, `sites.credentialSystems`).
//! - The AI can never reach any of this: no bridge tool, and every command refuses inside an AI call.
use std::collections::{BTreeMap, BTreeSet};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;

use rusqlite::{params, Connection};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

use crate::ai_bridge::{permissions, registry, store as ai_store, Perm};
use crate::broker::commands::ConnectionDto;
use crate::ops::http::creds::{self, System};
use crate::ops::platform::{Link, Way};

pub(crate) const KIND: &str = "penguin-settings";
pub(crate) const VERSION: u64 = 3;
const MAX_FILE_BYTES: u64 = 256 * 1024 * 1024;

/// The app_kv settings Penguin owns, by section and field: (section, field, key, kept as JSON text). Personal ones
/// (theme, user name, language, update checks, history sizes, the Vault page's favourites) are not here on purpose.
const KV: &[(&str, &str, &str, bool)] = &[
    ("client", "grpcWebEnvironments", "penguin-grpc-web-environments", true),
    ("client", "grpcEnvironments", "penguin-grpc-environments", true),
    ("client", "sdkEnvironments", "penguin-sdk-environments", true),
    ("client", "defaultHeaders", "penguin-default-headers", true),
    ("client", "defaultWebTransport", "penguin-default-web-transport", false),
    ("broker", "defaults", "penguin.broker.connectionDefaults", true),
];
const ENVIRONMENT_FIELDS: [&str; 3] = ["grpcWebEnvironments", "grpcEnvironments", "sdkEnvironments"];
/// The removed bots module's AI permissions (`bot.*`): kept in the table, never exported, compared or imported.
const BOT_MODULE: &str = "bot";
const SECTIONS: [&str; 6] = ["sites", "client", "rest", "broker", "ai", "sase"];
const CREDENTIAL_SYSTEMS: [System; 6] = [System::Vault, System::Argocd, System::Jenkins, System::Grafana, System::Sls, System::Platform];

/// What the owner can leave out of an export (Settings › 数据与缓存's checklist): the six areas, then the
/// credentials by system. A credential of an area left out goes with it (Vault / Argo CD: with the sites).
/// `clientSecrets`: the credential values in Client environments and default headers (TOKEN, PASSWORD, API_KEY,
/// Authorization, Cookie…, `credential_name`), signing keys aside (`signingKeys`).
pub(crate) const CHOICES: [&str; 16] = ["sites", "client", "rest", "broker", "ai", "sase", "vault", "argocd", "jenkins", "grafana", "sls", "platform", "pulsarTokens", "restSecrets", "signingKeys", "clientSecrets"];

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SiteIn {
    key: String,
    #[serde(default)]
    environments: Vec<SiteEnvIn>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
struct SiteEnvIn {
    env: String,
    #[serde(default)]
    vault_url: Option<String>,
    #[serde(default)]
    argo_url: Option<String>,
    /// The Vault page's default mount here (`crate::sites::set_vault_mount`); a file from before it has none.
    #[serde(default)]
    vault_mount: Option<String>,
    /// SLS 日志 here, in the owner's order (`crate::sites::set_sls_logstores`); a file from before it has none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    sls_logstores: Vec<crate::sites::SiteSlsLogstore>,
    /// Grafana labels here (`crate::sites::grafana_labels::set_grafana_labels`); a file from before them has none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    grafana_labels: Vec<crate::sites::grafana_labels::GrafanaLabel>,
    /// The 平台环境 linked here and the way Vault and Argo CD go (`crate::ops::platform::set_route`); a file from before
    /// them has none (not linked, both 直连).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    platform: Option<Link>,
    #[serde(default, skip_serializing_if = "Way::is_direct")]
    vault_route: Way,
    #[serde(default, skip_serializing_if = "Way::is_direct")]
    argo_route: Way,
}

/// An environment of the sites list as the file holds it.
fn env_in(e: &crate::sites::SiteEnv) -> SiteEnvIn {
    SiteEnvIn {
        env: e.env.clone(),
        vault_url: e.vault_url.clone(),
        argo_url: e.argo_url.clone(),
        vault_mount: e.vault_mount.clone(),
        sls_logstores: e.sls_logstores.clone(),
        grafana_labels: e.grafana_labels.clone(),
        platform: e.platform.clone(),
        vault_route: e.vault_route,
        argo_route: e.argo_route,
    }
}

/// A file's 平台环境 link of an environment, checked: plain values, and 经过平台 only with a link. English and naming the
/// file's fields, as the other refusals here (the page shows its own sentence in the UI's language above it).
fn platform_in(env: &SiteEnvIn) -> Result<(), String> {
    if let Some(link) = &env.platform {
        link.checked().map_err(|e| format!("platform link of {}: {e}", env.env))?;
    } else if !(env.vault_route.is_direct() && env.argo_route.is_direct()) {
        return Err(format!("platform link of {}: vaultRoute or argoRoute \"platform\" needs a platform link (platform)", env.env));
    }
    Ok(())
}

/// A file's SLS 日志 of an environment, checked as the page's own list is.
fn sls_logstores_in(env: &SiteEnvIn) -> Result<Vec<crate::sites::SiteSlsLogstore>, String> {
    crate::sites::checked_sls_list(&env.sls_logstores).map_err(|e| format!("SLS logstores of {}: {e}", env.env))
}

/// A file's Grafana labels of an environment, checked as the card's own list is.
fn grafana_labels_in(env: &SiteEnvIn) -> Result<Vec<crate::sites::grafana_labels::GrafanaLabel>, String> {
    crate::sites::grafana_labels::checked_grafana_labels(&env.grafana_labels).map_err(|e| format!("Grafana labels of {}: {e}", env.env))
}

/// A file's Vault default mount, checked as every Vault call checks a mount.
fn vault_mount_in(env: &SiteEnvIn) -> Result<Option<String>, String> {
    env.vault_mount.as_deref().map(crate::ops::vault::check_mount).transpose().map_err(|e| format!("Vault default mount of {}: {}", env.env, e.message_en))
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Binding {
    connection_id: String,
    site: String,
    env: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct SigningKey {
    env_id: String,
    variable: String,
    key: String,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Secret {
    handle: String,
    value: String,
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Extras {
    stopped_at: Option<i64>,
    archived_at: Option<i64>,
    mask_rules: Vec<crate::broker::connection_extras::MaskRule>,
    read_token_sets: i64,
    send_token_sets: i64,
    send_any_topic: bool,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct BrokerIn {
    connection: ConnectionDto,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    produce_token: Option<String>,
    #[serde(default)]
    extras: Extras,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct AiRow {
    module: String,
    op: String,
    #[serde(default)]
    site: String,
    #[serde(default)]
    env: String,
    perm: Perm,
}

/// What an import writes, checked before anything is. `None`: that area stays as it is.
#[derive(Default)]
struct Plan {
    kv: Vec<(&'static str, Option<String>)>,
    sites: Option<Vec<SiteIn>>,
    jenkins: Option<Option<String>>,
    jenkins_offset: Option<i32>,
    grafana: Option<Option<String>>,
    /// The platform's address (`sites.platformUrl`); its token is among `credentials`.
    platform: Option<Option<String>>,
    grafana_ca: Option<Option<String>>,
    grafana_link: Option<Option<crate::sites::GrafanaArgoLink>>,
    /// SLS's endpoint, region and default project (`sites.slsSettings`).
    sls: Option<Option<crate::ops::sls::Settings>>,
    bindings: Option<Vec<Binding>>,
    credentials: Option<Vec<creds::Transfer>>,
    /// The systems whose credentials `credentials` replaces (`sites.credentialSystems`; a file without it: all).
    credential_systems: Vec<System>,
    saved_requests: Option<Vec<Value>>,
    signing_keys: Option<Vec<SigningKey>>,
    rest_items: Option<Vec<(&'static str, Vec<Value>)>>,
    rest_secrets: Option<Vec<Secret>>,
    broker: Option<Vec<BrokerIn>>,
    ai: Option<Vec<AiRow>>,
    sase: Option<Option<crate::sase_gate::Config>>,
    /// The file holds bots (`holds_bots`: its `bots` section, its bot.* AI permissions): the module is gone, so they
    /// are never read, and the import says once that they were skipped (`Warning::BotsIgnored`).
    bots_ignored: bool,
    /// How many Client environments the file's lists hold (None: it replaces no list).
    client_environments: Option<usize>,
    /// From a v2 file: its Client environments and headers merge over these (`merge_v2`).
    merge_client: bool,
    /// The file was exported with Client credentials (`client.secretsLeftOut`) or signing keys
    /// (`client.signingKeysLeftOut`) left out: those here stay where the file leaves the place as it is (`keep_left_out`).
    client_secrets_left_out: bool,
    signing_keys_left_out: bool,
    /// The file was exported with Pulsar tokens left out (`broker.tokensLeftOut`): a null token keeps the one here
    /// (at the same address). Without it a null token means "no token", so an undo removes one an import added.
    pulsar_tokens_left_out: bool,
}

pub(crate) type Counts = BTreeMap<&'static str, usize>;

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Preview {
    pub version: u64,
    pub exported_at: Option<i64>,
    pub app_version: Option<String>,
    pub counts: Counts,
    /// This machine's count of each area the file has (`counts`' keys), counted the same way: what the import
    /// replaces, so the page can say an area the file has none of is emptied here.
    pub local: Counts,
    /// What the AI runs without asking after the import and does not now (`ai_changes`): the page names each in
    /// the owner's words.
    pub ai_allows: Vec<AiAllow>,
    /// Every other loosening of the AI's limits (`ai_changes`): an operation that will ask where it is now refused,
    /// or an owner's Deny the file drops while the built-in default still refuses (vault.read_value: then
    /// `vault_copy_to_keychain`, which follows only the owner's Deny, works again there).
    pub ai_loosened: Vec<AiLoosened>,
    /// How the file changes the network check's extra addresses (None: it leaves them as they are).
    pub sase: Option<SaseChange>,
    /// The file holds bots (`holds_bots`), which the import skips (`Warning::BotsIgnored`).
    pub bots_ignored: bool,
    /// SHA-256 of the file's bytes: the import applies the file only while it still is what this preview showed.
    pub digest: String,
    /// Each thing of the file next to the same thing here (`compare`), for the owner to pick a side; none for a v2
    /// file, which merges instead.
    pub items: Vec<compare::Item>,
}

/// What an import changes in the network check: extra addresses added or removed (old files' SASE ranges are read
/// and ignored).
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SaseChange {
    pub targets_added: Vec<String>,
    pub targets_removed: Vec<String>,
}

/// `file` replacing `here` (None: Penguin's default config).
fn sase_change(file: Option<&crate::sase_gate::Config>, here: Option<crate::sase_gate::Config>) -> Option<SaseChange> {
    let (file, here) = (file.cloned().unwrap_or_default(), here.unwrap_or_default());
    let less = |a: &[String], b: &[String]| a.iter().filter(|x| !b.iter().any(|y| y.trim().eq_ignore_ascii_case(x.trim()))).cloned().collect::<Vec<_>>();
    let change = SaseChange { targets_added: less(&file.extra_targets, &here.extra_targets), targets_removed: less(&here.extra_targets, &file.extra_targets) };
    (!change.targets_added.is_empty() || !change.targets_removed.is_empty()).then_some(change)
}

/// One operation the AI may run without asking at a place (`site` / `env` empty: everywhere, or on every environment).
#[derive(Serialize, Debug, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiAllow {
    pub module: String,
    pub op: String,
    pub site: String,
    pub env: String,
}

/// An operation at a place whose AI limit the import loosens without letting it run unasked (that is `AiAllow`):
/// `now` and `after` as the table resolves them; `deny_dropped`: the owner's own Deny goes (`ai_bridge::owner_denies`).
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct AiLoosened {
    pub module: String,
    pub op: String,
    pub site: String,
    pub env: String,
    pub now: Perm,
    pub after: Perm,
    pub deny_dropped: bool,
}

/// Something an import left out, for the page to say in the owner's language.
#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub(crate) enum Warning {
    AiUnknownOp { module: String, op: String },
    /// The file's bots (`holds_bots`: bots, alert push rules, commands, bot.* AI permissions) were skipped; the ones
    /// saved here stay as they are.
    BotsIgnored,
    AiRejected { module: String, op: String, site: String, env: String },
    BindingFailed { connection: String, site: String, env: String },
    /// A plaintext signing key in the imported environments stayed where it was (retried at the next start).
    SigningKeysNotMoved,
    /// A v2 file named another Vault / Argo CD / Client (`system`: vault, argocd, client) address for an environment
    /// that has one here (a Client one: that holds a credential here): this one stays.
    AddressKept { system: String, site: String, env: String },
    /// A v2 file's SLS 日志 added to an environment's here went past `crate::sites::MAX_SLS_LOGSTORES`: `left` of
    /// them were not added (the ones here stay).
    SlsLogstoresLeft { site: String, env: String, left: usize },
}

#[derive(Serialize, Debug)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Applied {
    pub counts: Counts,
    pub warnings: Vec<Warning>,
    /// The backup taken before (`settings_import_undo` puts it back); none for an undo itself.
    pub backup_id: Option<String>,
}

#[derive(Serialize, Debug, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Backup {
    pub id: String,
    pub at: i64,
}

fn err(e: impl ToString) -> String {
    e.to_string()
}

fn now_ms() -> i64 {
    crate::ai_bridge::store::now_ms()
}

// --- export ------------------------------------------------------------------------------

fn app_value(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    use rusqlite::OptionalExtension;
    conn.query_row("SELECT value FROM app_kv WHERE key = ?1", [key], |r| r.get(0)).optional().map_err(err)
}

fn section<'a>(sections: &'a mut Map<String, Value>, name: &str) -> &'a mut Map<String, Value> {
    sections.entry(name).or_insert_with(|| Value::Object(Map::new())).as_object_mut().expect("sections are objects")
}

/// Reads every credential the app knows of, as an export does, and keeps nothing. `secret_store` brings
/// credentials over from where an earlier build kept them by reading them.
pub(crate) fn read_every_secret() -> Result<(), String> {
    let mut conn = crate::db::open_product_db_shared()?;
    export_sections(&mut conn).map(drop)
}

const REST_KINDS: [&str; 5] = ["projects", "environments", "collections", "requests", "variables"];

/// Every section, as of now. Secrets included.
fn export_sections(conn: &mut Connection) -> Result<Map<String, Value>, String> {
    let keychain = crate::rest::keychain::active_adapter();
    let mut sections = Map::new();
    for name in SECTIONS {
        section(&mut sections, name);
    }
    for (name, field, key, is_json) in KV {
        let value = match app_value(conn, key)? {
            None => Value::Null,
            Some(raw) if *is_json => serde_json::from_str(&raw).unwrap_or(Value::Null),
            Some(raw) => Value::String(raw),
        };
        section(&mut sections, name).insert((*field).into(), value);
    }

    let sites = crate::sites::try_list_sites(conn)?;
    let mut credentials = Vec::new();
    let mut bindings = Vec::new();
    for site in &sites {
        for env in &site.environments {
            for system in [System::Vault, System::Argocd] {
                credentials.extend(creds::export(system, Some(&site.key), Some(&env.env))?);
            }
            bindings.extend(env.pulsars.iter().map(|id| Binding { connection_id: id.clone(), site: site.key.clone(), env: env.env.clone() }));
        }
    }
    credentials.extend(creds::export(System::Jenkins, None, None)?);
    credentials.extend(creds::export(System::Grafana, None, None)?);
    credentials.extend(creds::export(System::Sls, None, None)?);
    credentials.extend(creds::export(System::Platform, None, None)?);
    let site_list: Vec<SiteIn> = sites
        .iter()
        .map(|site| SiteIn {
            key: site.key.clone(),
            environments: site.environments.iter().map(env_in).collect(),
        })
        .collect();
    let out = section(&mut sections, "sites");
    out.insert("sites".into(), json!(site_list));
    out.insert("jenkinsUrl".into(), json!(crate::sites::jenkins_url(conn)));
    out.insert("jenkinsTagOffsetMinutes".into(), json!(crate::sites::jenkins_tag_offset(conn)));
    out.insert("grafanaUrl".into(), json!(crate::sites::grafana_url(conn)));
    out.insert("grafanaCaPem".into(), json!(crate::sites::grafana_ca_pem(conn)));
    out.insert("grafanaArgoLink".into(), json!(crate::sites::grafana_argo_link(conn)));
    out.insert("slsSettings".into(), json!(crate::sites::sls_settings(conn)));
    out.insert("platformUrl".into(), json!(crate::sites::platform_url(conn)));
    out.insert("pulsarBindings".into(), json!(bindings));
    out.insert("credentials".into(), json!(credentials));

    let saved: Vec<Value> = {
        let mut stmt = conn.prepare("SELECT entry_json FROM saved_requests ORDER BY saved_at DESC").map_err(err)?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(err)?;
        rows.filter_map(|raw| raw.ok().and_then(|raw| serde_json::from_str(&raw).ok())).collect()
    };
    let mut signing = Vec::new();
    for field in ENVIRONMENT_FIELDS {
        let list = section(&mut sections, "client").get(field).and_then(Value::as_array).cloned().unwrap_or_default();
        for env in list {
            let Some(env_id) = env.get("id").and_then(Value::as_str) else { continue };
            for variable in env.get("variables").and_then(Value::as_array).into_iter().flatten() {
                let (Some(name), Some(value)) = (variable.get("key").and_then(Value::as_str), variable.get("value").and_then(Value::as_str)) else { continue };
                if value != crate::client_signing::KEY_SET_MARKER || !crate::client_signing::is_key_variable(name) {
                    continue;
                }
                let account = crate::client_signing::account(env_id, name)?;
                if let Some(key) = keychain.get(crate::client_signing::KEYCHAIN_SERVICE, &account)? {
                    signing.push(SigningKey { env_id: env_id.into(), variable: name.into(), key });
                }
            }
        }
    }
    let client = section(&mut sections, "client");
    client.insert("savedRequests".into(), Value::Array(saved));
    client.insert("signingKeys".into(), json!(signing));

    crate::rest_store::prepare(conn)?;
    let mut items = Map::new();
    for kind in REST_KINDS {
        items.insert(kind.into(), Value::Array(crate::rest_store::list(conn, kind)?));
    }
    // Only the exported items' secrets: an unsaved request (a draft) stays on this machine, and so does a secret only it uses.
    let mut exported = BTreeSet::new();
    items.values().for_each(|list| crate::rest_store::handles_in(list, &mut exported));
    let mut secrets = Vec::new();
    for handle in exported {
        if let Some(value) = keychain.get(crate::rest::commands::KEYCHAIN_SERVICE, &handle)? {
            secrets.push(Secret { handle, value });
        }
    }
    let rest = section(&mut sections, "rest");
    rest.insert("items".into(), Value::Object(items));
    rest.insert("secrets".into(), json!(secrets));

    let mut connections = Vec::new();
    for row in crate::broker::store::list_connections(conn).map_err(|e| e.message)? {
        let policy = crate::broker::store::get_produce_policy(conn, &row.id).map_err(|e| e.message)?;
        let read = |handle: Option<&str>| -> Result<Option<String>, String> {
            match handle {
                Some(handle) => keychain.get(crate::broker::commands::KEYCHAIN_SERVICE, handle),
                None => Ok(None),
            }
        };
        let token = read(row.secret_handle_id.as_deref())?;
        let produce_token = read(policy.as_ref().and_then(|p| p.produce_secret_handle_id.as_deref()))?;
        let extras = crate::broker::connection_extras::get(conn, &row.id).map_err(|e| e.message)?;
        let mut dto = crate::broker::commands::row_to_dto(&row, policy.as_ref());
        // What this machine found or holds, not what the owner set.
        dto.secret_handle_id = None;
        dto.produce_secret_handle_id = None;
        dto.environment_fingerprint = String::new();
        dto.last_status = "unknown".into();
        dto.last_checked_at = None;
        dto.broker_version = None;
        dto.capabilities = None;
        connections.push(BrokerIn {
            connection: dto,
            token,
            produce_token,
            extras: Extras {
                stopped_at: extras.stopped_at,
                archived_at: extras.archived_at,
                mask_rules: extras.mask_rules,
                read_token_sets: extras.read_token_sets,
                send_token_sets: extras.send_token_sets,
                send_any_topic: extras.send_any_topic,
            },
        });
    }
    section(&mut sections, "broker").insert("connections".into(), json!(connections));

    let rows = permissions::signed_rows(&ai_store::open()?)?;
    // A stored bot.* row stays in the table (the bots module is gone) but no longer travels.
    let rows: Vec<Value> = rows.into_iter().filter(|(module, ..)| module != BOT_MODULE).map(|(module, op, site, env, perm)| json!({ "module": module, "op": op, "site": site, "env": env, "perm": perm })).collect();
    section(&mut sections, "ai").insert("permissions".into(), Value::Array(rows));
    section(&mut sections, "sase").insert("config".into(), json!(crate::sase_gate::stored_config()));
    Ok(sections)
}

/// A credential system's name in `CHOICES` (and in the file).
fn choice_of(system: System) -> &'static str {
    match system {
        System::Vault => "vault",
        System::Argocd => "argocd",
        System::Jenkins => "jenkins",
        System::Grafana => "grafana",
        System::Sls => "sls",
        System::Platform => "platform",
    }
}

/// Takes out of `sections` what the owner left out (`CHOICES`; an unknown name is refused). A file that leaves only
/// some credential systems out says which it has (`sites.credentialSystems`), so an import replaces only those.
fn leave_out(sections: &mut Map<String, Value>, left_out: &[String]) -> Result<(), String> {
    if let Some(unknown) = left_out.iter().find(|name| !CHOICES.contains(&name.as_str())) {
        return Err(format!("unknown export choice: {unknown}"));
    }
    let out = |name: &str| left_out.iter().any(|n| n == name);
    for name in SECTIONS.iter().filter(|name| out(name) && **name != "sites") {
        sections.remove(*name);
    }
    if let Some(sites) = sections.get_mut("sites").and_then(Value::as_object_mut) {
        if out("sites") {
            for field in ["sites", "jenkinsUrl", "jenkinsTagOffsetMinutes", "pulsarBindings", "grafanaUrl", "grafanaCaPem", "grafanaArgoLink", "slsSettings", "platformUrl"] {
                sites.remove(field);
            }
        }
        // A binding names a connection of the Broker: it goes out with it, or an import would rebind (and so first
        // unbind) connections the file leaves as they are.
        if out("broker") {
            sites.remove("pulsarBindings");
        }
        // A Vault / Argo CD credential is kept by its site × environment, a Jenkins, Grafana or platform one is bound to
        // that address (`jenkinsUrl`, `grafanaUrl`, `platformUrl`, in this section): each goes out with the sites, never
        // apart from its address.
        let kept: Vec<System> = CREDENTIAL_SYSTEMS.into_iter().filter(|system| !out(choice_of(*system)) && !out("sites")).collect();
        if kept.is_empty() {
            sites.remove("credentials");
        } else if kept.len() < CREDENTIAL_SYSTEMS.len() {
            if let Some(Value::Array(items)) = sites.get_mut("credentials") {
                items.retain(|item| serde_json::from_value::<creds::Transfer>(item.clone()).is_ok_and(|item| kept.contains(&item.system)));
            }
            sites.insert("credentialSystems".into(), json!(kept));
        }
        if sites.is_empty() {
            sections.remove("sites");
        }
    }
    if let Some(client) = sections.get_mut("client").and_then(Value::as_object_mut).filter(|_| out("signingKeys")) {
        client.remove("signingKeys");
        // So an import keeps the keys here rather than reading the gap as "no keys" (`keep_left_out`).
        client.insert("signingKeysLeftOut".into(), json!(true));
        // The lists say no key is saved: a file without keys must not say one is.
        for field in ENVIRONMENT_FIELDS {
            for variable in client.get_mut(field).and_then(Value::as_array_mut).into_iter().flatten().filter_map(|env| env.get_mut("variables")).filter_map(Value::as_array_mut).flatten() {
                let name = variable.get("key").and_then(Value::as_str).unwrap_or_default();
                if crate::client_signing::is_key_variable(name) && variable.get("value").and_then(Value::as_str) == Some(crate::client_signing::KEY_SET_MARKER) {
                    variable["value"] = json!("");
                }
            }
        }
    }
    if let Some(client) = sections.get_mut("client").and_then(Value::as_object_mut).filter(|_| out("clientSecrets")) {
        // The entry stays (the owner fills it in), its value does not.
        let secret = |entry: &Value| {
            let name = entry.get("key").and_then(Value::as_str).map(str::trim).unwrap_or_default();
            crate::ai_bridge::tools::settings::credential_name(name) && !crate::client_signing::is_key_variable(name)
        };
        let mut lists: Vec<&mut Value> = Vec::new();
        for (field, value) in client.iter_mut() {
            match field.as_str() {
                f if ENVIRONMENT_FIELDS.contains(&f) => lists.extend(value.as_array_mut().into_iter().flatten().filter_map(|env| env.get_mut("variables"))),
                "defaultHeaders" => lists.extend(value.as_object_mut().into_iter().flat_map(|by_protocol| by_protocol.values_mut())),
                _ => {}
            }
        }
        for entry in lists.into_iter().filter_map(Value::as_array_mut).flatten().filter(|entry| secret(entry)) {
            entry["value"] = json!("");
        }
        // So an import keeps the values here rather than writing the blanks over them (`keep_left_out`).
        client.insert("secretsLeftOut".into(), json!(true));
    }
    if let Some(rest) = sections.get_mut("rest").and_then(Value::as_object_mut).filter(|_| out("restSecrets")) {
        rest.remove("secrets");
    }
    if out("pulsarTokens") {
        // So an import keeps the tokens here rather than reading the nulls as "no token".
        if let Some(broker) = sections.get_mut("broker").and_then(Value::as_object_mut) {
            broker.insert("tokensLeftOut".into(), json!(true));
        }
        for item in sections.get_mut("broker").and_then(|b| b.get_mut("connections")).and_then(Value::as_array_mut).into_iter().flatten() {
            item["token"] = Value::Null;
            item["produceToken"] = Value::Null;
        }
    }
    Ok(())
}

fn document(sections: Map<String, Value>) -> Value {
    json!({ "kind": KIND, "version": VERSION, "exportedAt": now_ms(), "appVersion": env!("CARGO_PKG_VERSION"), "sections": sections })
}

/// Readable and writable by the owner only, whatever the file was before.
fn write_private(path: &Path, bytes: &[u8], create_new: bool) -> Result<(), String> {
    let mut options = std::fs::OpenOptions::new();
    options.write(true);
    if create_new {
        options.create_new(true);
    } else {
        options.create(true).truncate(true);
    }
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path).map_err(err)?;
    #[cfg(unix)]
    file.set_permissions(std::os::unix::fs::PermissionsExt::from_mode(0o600)).map_err(err)?;
    file.write_all(bytes).map_err(err)?;
    file.sync_all().map_err(err)
}

/// The name the save dialog suggests: a bare `.json` file name from the page, else a plain one (never a path).
fn suggested_name(name: &str) -> String {
    let bare = Path::new(name.trim()).file_name().and_then(|n| n.to_str()).filter(|n| *n == name.trim() && n.ends_with(".json"));
    bare.map_or_else(|| "penguin-settings.json".to_owned(), str::to_owned)
}

/// What the owner last gave the import: the file they chose in Rust's own dialog, or the text they pasted. Preview
/// and apply read only it, so the WebView never names a path to read or write.
#[derive(Clone)]
pub(crate) enum Source {
    File(PathBuf),
    Pasted(Vec<u8>),
}

static PICKED: std::sync::Mutex<Option<Source>> = std::sync::Mutex::new(None);

fn picked() -> Result<Source, String> {
    PICKED.lock().map_err(err)?.clone().ok_or_else(|| "NOT_SETTINGS_FILE: choose the file again".to_string())
}

/// The settings document as the export writes it (`left_out`: what the owner unticked, `CHOICES`).
pub(crate) fn export_text(conn: &mut Connection, left_out: &[String]) -> Result<(Counts, String), String> {
    let mut sections = export_sections(conn)?;
    leave_out(&mut sections, left_out)?;
    let counts = plan(&sections, false)?.counts();
    let text = serde_json::to_string_pretty(&document(sections)).map_err(err)?;
    Ok((counts, text))
}

pub(crate) fn export_to(conn: &mut Connection, path: &Path, left_out: &[String]) -> Result<Counts, String> {
    let (counts, text) = export_text(conn, left_out)?;
    write_private(path, text.as_bytes(), false)?;
    Ok(counts)
}

// --- reading a file ----------------------------------------------------------------------

/// The parsed file and the SHA-256 (hex) of the very bytes parsed.
fn read_document(path: &Path) -> Result<(Value, String), String> {
    let meta = std::fs::metadata(path).map_err(err)?;
    if !meta.is_file() {
        return Err("NOT_SETTINGS_FILE: not a file".into());
    }
    if meta.len() > MAX_FILE_BYTES {
        return Err("NOT_SETTINGS_FILE: the file is too large".into());
    }
    document_of(&std::fs::read(path).map_err(err)?)
}

/// Pasted text or a file's bytes, parsed, with the SHA-256 (hex) of those very bytes.
fn document_of(bytes: &[u8]) -> Result<(Value, String), String> {
    use sha2::{Digest, Sha256};
    if bytes.len() as u64 > MAX_FILE_BYTES {
        return Err("NOT_SETTINGS_FILE: the text is too large".into());
    }
    let digest = format!("{:x}", Sha256::digest(bytes));
    let document = serde_json::from_slice(bytes).map_err(|_| "NOT_SETTINGS_FILE: not JSON".to_string())?;
    Ok((document, digest))
}

fn read_source(source: &Source) -> Result<(Value, String), String> {
    match source {
        Source::File(path) => read_document(path),
        Source::Pasted(bytes) => document_of(bytes),
    }
}

/// The file's version and its sections (a v2 file mapped onto them).
fn sections_of(document: &Value) -> Result<(u64, Map<String, Value>), String> {
    let data = document.as_object().filter(|d| d.get("kind").and_then(Value::as_str) == Some(KIND)).ok_or("NOT_SETTINGS_FILE: this is not a Penguin settings file")?;
    match data.get("version").and_then(Value::as_u64) {
        Some(2) => Ok((2, from_v2(data)?)),
        Some(VERSION) => Ok((VERSION, data.get("sections").and_then(Value::as_object).cloned().ok_or("NOT_SETTINGS_FILE: the file has no sections")?)),
        Some(newer) if newer > VERSION => Err(format!("NEWER_VERSION: this file is format v{newer}, from a newer Penguin; update Penguin, then import it again")),
        _ => Err("NOT_SETTINGS_FILE: unknown format version".into()),
    }
}

fn slug(text: &str) -> String {
    let lower = text.trim().to_lowercase();
    let mut out = String::new();
    for c in lower.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() {
            out.push(c);
        } else if !out.ends_with('-') {
            out.push('-');
        }
    }
    let out = out.trim_matches('-').to_string();
    if out.is_empty() { "environment".into() } else { out }
}

/// `base`, or `base-2`, `base-3`… when an environment in `taken` already has it.
fn unique_id(base: &str, taken: &[Value]) -> String {
    let used = |id: &str| taken.iter().any(|e| e.get("id").and_then(Value::as_str).is_some_and(|t| t.trim().eq_ignore_ascii_case(id)));
    (1..).map(|n| if n == 1 { base.to_owned() } else { format!("{base}-{n}") }).find(|id| !used(id)).unwrap_or_default()
}

/// A v2 environment (`{name, color, variables: {K: V}, site}`) as the page stores it (`configEnvToEnvironment`).
/// `file_has_sites`: false for a file without "sites", whose environments `apply` checks against the sites here.
fn v2_environment(env: &Value, protocol: &str, sites: &[SiteIn], file_has_sites: bool) -> Result<Value, String> {
    let name = env.get("name").and_then(Value::as_str).map(str::trim).filter(|n| !n.is_empty()).ok_or("an environment in the file has no name")?;
    let site = match env.get("site").and_then(Value::as_str).map(str::trim).filter(|s| !s.is_empty()) {
        Some(site) => site.to_owned(),
        // An older Penguin left out the site of environments on its one site.
        None if sites.len() == 1 => sites[0].key.clone(),
        None => return Err(format!("environment {name} has no site and the file has {} sites: add \"site\" to it in the file", sites.len())),
    };
    if file_has_sites && !sites.iter().any(|s| s.key.eq_ignore_ascii_case(&site)) {
        return Err(format!("environment {name} is on site {site}, which is not in the file"));
    }
    let variables: Vec<Value> = env
        .get("variables")
        .and_then(Value::as_object)
        .into_iter()
        .flatten()
        .filter(|(key, _)| !crate::client_signing::is_key_variable(key.trim()))
        .filter_map(|(key, value)| value.as_str().map(|value| json!({ "key": key, "value": value })))
        .collect();
    Ok(json!({
        "id": format!("remote-{protocol}-{}-{}", slug(&site), slug(name)),
        "name": name,
        "color": env.get("color").and_then(Value::as_str).unwrap_or("green"),
        "variables": variables,
        "site": site,
    }))
}

/// An old export (sites, Client environments and headers, preferences) as v3 sections: only what it has.
fn from_v2(data: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    let text = |key: &str| data.get(key).and_then(Value::as_str).map(str::to_owned);
    // Its theme, user name and history sizes are personal: never read.
    let mut out = Map::new();
    // A file without "sites" leaves the sites here; an empty list checks its environments against no site.
    let sites: Vec<SiteIn> = serde_json::from_value(data.get("sites").cloned().unwrap_or(json!([]))).map_err(|e| format!("sites: {e}"))?;
    let mut sites_section = Map::new();
    if data.contains_key("sites") {
        sites_section.insert("sites".into(), json!(sites));
    }
    if let Some(url) = text("jenkinsUrl") {
        sites_section.insert("jenkinsUrl".into(), json!(url));
    }
    out.insert("sites".into(), Value::Object(sites_section));
    let mut client = Map::new();
    if let Some(environments) = data.get("environments").and_then(Value::as_object) {
        for (protocol, field) in [("grpc-web", "grpcWebEnvironments"), ("grpc", "grpcEnvironments"), ("sdk", "sdkEnvironments")] {
            let Some(list) = environments.get(protocol).and_then(Value::as_array) else { continue };
            let mut converted: Vec<Value> = Vec::new();
            for env in list {
                let mut env = v2_environment(env, protocol, &sites, data.contains_key("sites"))?;
                // `slug` keeps ASCII only: 测试 and 预发 (or `QA T` and `QA.T`) would otherwise share one id.
                env["id"] = json!(unique_id(env["id"].as_str().unwrap_or_default(), &converted));
                converted.push(env);
            }
            client.insert(field.into(), Value::Array(converted));
        }
    }
    if let Some(headers) = data.get("defaultHeaders").filter(|h| h.is_object()) {
        client.insert("defaultHeaders".into(), headers.clone());
    }
    if let Some(transport) = text("defaultWebTransport") {
        client.insert("defaultWebTransport".into(), json!(transport));
    }
    out.insert("client".into(), Value::Object(client));
    if let Some(defaults) = data.get("brokerDefaults").filter(|d| d.is_object()) {
        out.insert("broker".into(), json!({ "defaults": defaults }));
    }
    Ok(out)
}

// --- planning (every check before anything is written) ------------------------------------

/// A section's field: absent (None: leave it), null (Some(None): clear it), or its value.
fn field<T: DeserializeOwned>(section: &Map<String, Value>, name: &str) -> Result<Option<Option<T>>, String> {
    match section.get(name) {
        None => Ok(None),
        Some(Value::Null) => Ok(Some(None)),
        Some(value) => serde_json::from_value(value.clone()).map(|v| Some(Some(v))).map_err(|e| format!("{name}: {e}")),
    }
}

/// A list field: null is an empty list.
fn list<T: DeserializeOwned>(section: &Map<String, Value>, name: &str) -> Result<Option<Vec<T>>, String> {
    Ok(field::<Vec<T>>(section, name)?.map(Option::unwrap_or_default))
}

/// A Vault / Argo CD credential is kept by its site × env: one for a place `has` does not know would stay in the
/// keychain where nothing lists, exports or clears it, and a site added later under that key would inherit it.
fn check_credential_places(credentials: &[creds::Transfer], has: impl Fn(&str, &str) -> bool) -> Result<(), String> {
    for item in credentials.iter().filter(|c| c.system.per_place()) {
        let (site, env) = (item.site.as_deref().unwrap_or_default(), item.env.as_deref().unwrap_or_default());
        if !has(site, env) {
            return Err(format!("sites.credentials: a {} credential is for {site}/{env}, which is not one of the sites", item.system.label()));
        }
    }
    Ok(())
}

/// A REST secret is found by the handle an item names: one no item names would stay in the keychain where nothing
/// lists, exports or clears it, and a request made later with that handle would pick it up.
fn check_rest_secrets(secrets: &[Secret], referenced: &BTreeSet<String>) -> Result<(), String> {
    match secrets.iter().find(|secret| !referenced.contains(&secret.handle)) {
        Some(secret) => Err(format!("NOT_SETTINGS_FILE: rest.secrets: no REST item uses the secret {}", secret.handle)),
        None => Ok(()),
    }
}

/// A file with REST secrets but no REST items: its secrets are for the items here.
fn check_rest_secrets_here(conn: &mut Connection, plan: &Plan) -> Result<(), String> {
    let (None, Some(secrets)) = (&plan.rest_items, &plan.rest_secrets) else { return Ok(()) };
    crate::rest_store::prepare(conn)?;
    check_rest_secrets(secrets, &crate::rest_store::referenced_handles(conn)?)
}

fn site_list_has(sites: &[SiteIn], site: &str, env: &str) -> bool {
    sites.iter().any(|s| s.key.eq_ignore_ascii_case(site) && s.environments.iter().any(|e| e.env.eq_ignore_ascii_case(env)))
}

/// One Client environment as the page stores it (src/lib/store-types.ts `Environment`): only checked, the JSON is
/// stored as the file has it.
#[derive(Deserialize)]
#[allow(dead_code)]
struct EnvironmentIn {
    id: String,
    name: String,
    #[serde(default)]
    color: Option<String>,
    variables: Vec<VariableIn>,
    #[serde(default)]
    site: Option<String>,
}

#[derive(Deserialize)]
#[allow(dead_code)]
struct VariableIn {
    key: String,
    value: String,
}

/// A Client environment list the page and Rust can both read (null: an empty list), or the whole file is refused:
/// a list of another shape would be stored as it is and break every Client read after the import. Its length.
fn environment_list(field_name: &str, value: Option<&Value>) -> Result<usize, String> {
    let Some(value) = value else { return Ok(0) };
    let list: Vec<EnvironmentIn> = serde_json::from_value(value.clone())
        .map_err(|e| format!("NOT_SETTINGS_FILE: client.{field_name} is not a list of environments, each with an id, a name and a list of variables ({e})"))?;
    if list.iter().any(|env| env.name.trim().is_empty()) {
        return Err(format!("NOT_SETTINGS_FILE: client.{field_name}: an environment has no name"));
    }
    Ok(list.len())
}

/// `merge_client`: from a v2 file, whose Client environments merge over these (see `Plan::merge_client`).
fn plan(sections: &Map<String, Value>, merge_client: bool) -> Result<Plan, String> {
    let get = |name: &str| -> Result<Option<&Map<String, Value>>, String> {
        match sections.get(name) {
            None | Some(Value::Null) => Ok(None),
            Some(Value::Object(map)) => Ok(Some(map)),
            Some(_) => Err(format!("section {name} is not an object")),
        }
    };
    let mut plan = Plan { merge_client, credential_systems: CREDENTIAL_SYSTEMS.to_vec(), ..Plan::default() };
    for (name, field_name, key, is_json) in KV {
        let Some(section) = get(name)? else { continue };
        let Some(value) = field::<Value>(section, field_name)? else { continue };
        if *name == "client" && ENVIRONMENT_FIELDS.contains(field_name) {
            let count = environment_list(field_name, value.as_ref())?;
            plan.client_environments = Some(plan.client_environments.unwrap_or(0) + count);
        }
        let text = match value {
            None => None,
            Some(value) if *is_json => Some(value.to_string()),
            Some(Value::String(text)) => Some(text),
            Some(_) => return Err(format!("{name}.{field_name} must be text")),
        };
        plan.kv.push((key, text));
    }

    if let Some(sites) = get("sites")? {
        plan.sites = list::<SiteIn>(sites, "sites")?;
        for site in plan.sites.iter().flatten() {
            crate::sites::validate_code("Site key", &site.key)?;
            for env in &site.environments {
                crate::sites::validate_code("Environment", &env.env)?;
                crate::sites::validate_url("Vault address", env.vault_url.as_deref())?;
                crate::sites::validate_url("Argo CD address", env.argo_url.as_deref())?;
                vault_mount_in(env)?;
                sls_logstores_in(env)?;
                grafana_labels_in(env)?;
                platform_in(env)?;
            }
        }
        plan.jenkins = field::<String>(sites, "jenkinsUrl")?;
        plan.jenkins_offset = field::<i32>(sites, "jenkinsTagOffsetMinutes")?.flatten();
        if let Some(m) = plan.jenkins_offset {
            crate::sites::check_jenkins_tag_offset(m).map_err(|e| format!("sites.jenkinsTagOffsetMinutes: {e}"))?;
        }
        if let Some(Some(url)) = &plan.jenkins {
            crate::sites::validate_url("Jenkins address", Some(url))?;
        }
        plan.grafana = field::<String>(sites, "grafanaUrl")?;
        if let Some(Some(url)) = &plan.grafana {
            crate::sites::validate_url("Grafana address", Some(url))?;
        }
        plan.platform = field::<String>(sites, "platformUrl")?;
        if let Some(Some(url)) = &plan.platform {
            crate::sites::validate_url("Platform address", Some(url))?;
        }
        plan.grafana_ca = field::<String>(sites, "grafanaCaPem")?;
        if let Some(Some(pem)) = &plan.grafana_ca {
            crate::ops::grafana::ca::parse(pem).map_err(|e| format!("sites.grafanaCaPem: {e}"))?;
        }
        plan.grafana_link = field(sites, "grafanaArgoLink")?;
        if let Some(Some(link)) = &plan.grafana_link {
            link.validate().map_err(|e| format!("sites.grafanaArgoLink: {e}"))?;
        }
        plan.sls = field::<crate::ops::sls::Settings>(sites, "slsSettings")?;
        if let Some(Some(settings)) = &plan.sls {
            settings.clone().checked().map_err(|e| format!("sites.slsSettings: {e}"))?;
        }
        plan.bindings = list(sites, "pulsarBindings")?;
        plan.credentials = list(sites, "credentials")?;
        if let Some(systems) = list::<System>(sites, "credentialSystems")? {
            plan.credential_systems = CREDENTIAL_SYSTEMS.into_iter().filter(|system| systems.contains(system)).collect();
        }
        // A file without the Grafana address (one from before Grafana) leaves the Grafana token here as it is.
        if !sites.contains_key("grafanaUrl") && !plan.credentials.iter().flatten().any(|item| item.system == System::Grafana) {
            plan.credential_systems.retain(|system| *system != System::Grafana);
        }
        // Likewise a file from before SLS (no slsSettings) leaves the SLS AccessKey here as it is.
        if !sites.contains_key("slsSettings") && !plan.credentials.iter().flatten().any(|item| item.system == System::Sls) {
            plan.credential_systems.retain(|system| *system != System::Sls);
        }
        // And a file from before the platform (no platformUrl) leaves the 平台令牌 here as it is.
        if !sites.contains_key("platformUrl") && !plan.credentials.iter().flatten().any(|item| item.system == System::Platform) {
            plan.credential_systems.retain(|system| *system != System::Platform);
        }
        if let Some(item) = plan.credentials.iter().flatten().find(|item| !plan.credential_systems.contains(&item.system)) {
            return Err(format!("NOT_SETTINGS_FILE: sites.credentials has a {} credential, which sites.credentialSystems leaves out", item.system.label()));
        }
        // A Jenkins credential is bound to the Jenkins address: it comes with that address or not at all, or it would
        // replace the one here and be refused at the address here (or have none to go to).
        if plan.jenkins.is_none() && plan.credentials.iter().flatten().any(|item| item.system == System::Jenkins) {
            return Err("NOT_SETTINGS_FILE: sites.credentials has a Jenkins credential but the file has no Jenkins address (sites.jenkinsUrl)".into());
        }
        // Likewise Grafana's.
        if plan.grafana.is_none() && plan.credentials.iter().flatten().any(|item| item.system == System::Grafana) {
            return Err("NOT_SETTINGS_FILE: sites.credentials has a Grafana credential but the file has no Grafana address (sites.grafanaUrl)".into());
        }
        // And SLS's AccessKey, bound to its endpoint.
        if plan.sls.is_none() && plan.credentials.iter().flatten().any(|item| item.system == System::Sls) {
            return Err("NOT_SETTINGS_FILE: sites.credentials has an SLS credential but the file has no SLS settings (sites.slsSettings)".into());
        }
        // The 平台令牌 likewise, bound to the platform's address.
        if plan.platform.is_none() && plan.credentials.iter().flatten().any(|item| item.system == System::Platform) {
            return Err("NOT_SETTINGS_FILE: sites.credentials has a platform token but the file has no platform address (sites.platformUrl)".into());
        }
        // What `creds::import` would refuse once every credential here is cleared.
        for item in plan.credentials.iter().flatten() {
            creds::check(item).map_err(|e| format!("sites.credentials: a {} credential: {e}", item.system.label()))?;
        }
        // Checked against the sites here by `apply` when the file replaces none (or merges them).
        if let (Some(credentials), Some(file_sites)) = (&plan.credentials, plan.sites.as_ref().filter(|_| !merge_client)) {
            check_credential_places(credentials, |site, env| site_list_has(file_sites, site, env))?;
        }
    }
    if let Some(client) = get("client")? {
        plan.saved_requests = list(client, "savedRequests")?;
        if plan.saved_requests.iter().flatten().any(|entry| entry.get("id").and_then(Value::as_str).is_none_or(|id| id.trim().is_empty())) {
            return Err("client.savedRequests: every saved request needs an id".into());
        }
        plan.signing_keys = list(client, "signingKeys")?;
        plan.client_secrets_left_out = client.get("secretsLeftOut") == Some(&Value::Bool(true));
        plan.signing_keys_left_out = plan.signing_keys.is_none() && client.get("signingKeysLeftOut") == Some(&Value::Bool(true));
        for key in plan.signing_keys.iter().flatten() {
            crate::client_signing::account(&key.env_id, &key.variable)?;
            if !crate::client_signing::valid_signing_key(&key.key) {
                return Err(format!("client.signingKeys: the key of {} is not 64 lowercase hex characters", key.variable));
            }
        }
    }
    if let Some(rest) = get("rest")? {
        if let Some(items) = field::<Map<String, Value>>(rest, "items")? {
            let items = items.unwrap_or_default();
            let mut kinds = Vec::new();
            for kind in REST_KINDS {
                kinds.push((kind, list::<Value>(&items, kind)?.unwrap_or_default()));
            }
            plan.rest_items = Some(kinds);
        }
        plan.rest_secrets = list(rest, "secrets")?;
        // Checked against the items here by `apply` when the file replaces none.
        if let (Some(kinds), Some(secrets)) = (&plan.rest_items, &plan.rest_secrets) {
            let mut referenced = BTreeSet::new();
            kinds.iter().flat_map(|(_, items)| items).for_each(|item| crate::rest_store::handles_in(item, &mut referenced));
            check_rest_secrets(secrets, &referenced)?;
        }
        // Requests replaced without their secrets must not pick up this machine's (a file could name a local handle
        // on a new host): none kept.
        if plan.rest_items.is_some() && plan.rest_secrets.is_none() {
            plan.rest_secrets = Some(Vec::new());
        }
    }
    if let Some(broker) = get("broker")? {
        plan.broker = list::<BrokerIn>(broker, "connections")?;
        plan.pulsar_tokens_left_out = broker.get("tokensLeftOut") == Some(&Value::Bool(true));
        // What `apply` would refuse after every connection here is removed: the save's checks and the masking rules.
        // A second item with an id refuses too: it would land over the first (or be refused if that one is archived).
        let mut ids = BTreeSet::new();
        for item in plan.broker.iter().flatten() {
            if item.connection.id.trim().is_empty() {
                return Err("broker.connections: a connection has no id".into());
            }
            if !ids.insert(item.connection.id.as_str()) {
                return Err(format!("broker.connections: two connections have the id {}", item.connection.id));
            }
            crate::broker::commands::token_transport(&item.connection)?;
            crate::broker::connection_extras::checked_rules(item.extras.mask_rules.clone()).map_err(|e| format!("broker.connections: {}: {}", item.connection.id, e.message))?;
        }
    }
    // Likewise environments replaced without their signing keys keep none of this machine's (keyed by environment
    // id, which a file can reuse on a new address). A v2 file merges instead, and keeps them.
    if !merge_client && plan.signing_keys.is_none() && plan.kv.iter().any(|(key, _)| crate::client_signing::ENVIRONMENT_LISTS.contains(key)) {
        plan.signing_keys = Some(Vec::new());
    }
    if let Some(ai) = get("ai")? {
        // An old file's bot.* rows: the module is gone, so they are neither counted nor written (`holds_bots`).
        plan.ai = list::<AiRow>(ai, "permissions")?.map(|rows| rows.into_iter().filter(|row| row.module != BOT_MODULE).collect());
    }
    if let Some(sase) = get("sase")? {
        plan.sase = field::<crate::sase_gate::Config>(sase, "config")?;
        if let Some(Some(config)) = &plan.sase {
            config.validate()?;
        }
    }
    plan.bots_ignored = holds_bots(sections);
    Ok(plan)
}

/// Whether an old file holds anything of the removed bots: a `bots` section with something in it (the old export
/// always wrote one, mostly as empty lists) or a bot.* AI permission. Read off the JSON, not through `get`: an odd old
/// value must not refuse the whole file.
fn holds_bots(sections: &Map<String, Value>) -> bool {
    fn something(v: &Value) -> bool {
        match v {
            Value::Null => false,
            Value::Array(items) => !items.is_empty(),
            Value::Object(fields) => fields.values().any(something),
            _ => true,
        }
    }
    let permissions = sections.get("ai").and_then(|ai| ai.get("permissions")).and_then(Value::as_array);
    permissions.into_iter().flatten().any(|row| row.get("module").and_then(Value::as_str) == Some(BOT_MODULE)) || sections.get("bots").is_some_and(something)
}

impl Plan {
    /// How many of each thing the import replaces (only the areas it touches).
    fn counts(&self) -> Counts {
        let mut counts = Counts::new();
        // The environment lists are counted as clientEnvironments.
        let settings = self.kv.iter().filter(|(key, value)| value.is_some() && !crate::client_signing::ENVIRONMENT_LISTS.contains(key)).count();
        if !self.kv.is_empty() {
            counts.insert("settings", settings);
        }
        if let Some(environments) = self.client_environments {
            counts.insert("clientEnvironments", environments);
        }
        let mut put = |name: &'static str, n: Option<usize>| {
            if let Some(n) = n {
                counts.insert(name, n);
            }
        };
        put("sites", self.sites.as_ref().map(Vec::len));
        put("siteEnvironments", self.sites.as_ref().map(|s| s.iter().map(|site| site.environments.len()).sum()));
        put("credentials", self.credentials.as_ref().map(Vec::len));
        put("pulsarBindings", self.bindings.as_ref().map(Vec::len));
        put("savedRequests", self.saved_requests.as_ref().map(Vec::len));
        // Left out of the file: the keys here stay where their environment does (`keep_left_out`), so the file does
        // not say how many there will be (a preview counts them here).
        put("signingKeys", self.signing_keys.as_ref().filter(|_| !self.signing_keys_left_out).map(Vec::len));
        put("restItems", self.rest_items.as_ref().map(|k| k.iter().map(|(_, items)| items.len()).sum()));
        put("restSecrets", self.rest_secrets.as_ref().map(Vec::len));
        put("brokerConnections", self.broker.as_ref().map(Vec::len));
        put("aiPermissions", self.ai.as_ref().map(Vec::len));
        put("saseConfig", self.sase.as_ref().map(|c| usize::from(c.is_some())));
        counts
    }
}

// --- applying ----------------------------------------------------------------------------

/// Whether changing variable `name` from `old` to `new` can move where an environment's requests go: an address name,
/// a host-like value, a value with a character that ends or rewrites a host (`attacker.example#` in
/// `https://{{TENANT}}.api.example.com`), or a variable an address of the environment uses (`referenced`). The rule
/// of the AI path (src/workbench/settings/aiSettingsApply.ts `isAddress`).
fn address_name(name: &str) -> bool {
    static NAME: OnceLock<regex::Regex> = OnceLock::new();
    NAME.get_or_init(|| regex::Regex::new(r"(?i)URL|URI|HOST|ENDPOINT|DOMAIN|ADDR|ORIGIN|BASE").unwrap()).is_match(name.trim())
}

fn address_change(name: &str, old: Option<&str>, new: Option<&str>, referenced: &[String]) -> bool {
    static VALUE: OnceLock<regex::Regex> = OnceLock::new();
    let value_re = VALUE.get_or_init(|| regex::Regex::new(r"(?i)://|^[\w-]+(\.[\w-]+)+(:\d+)?(/\S*)?$|^[\w-]+:\d+$|[#?@/\\:]").unwrap());
    let name = name.trim();
    let uses = |text: &String| {
        text.match_indices("{{").any(|(at, _)| text[at + 2..].split("}}").next().is_some_and(|inner| inner.trim().eq_ignore_ascii_case(name)))
    };
    address_name(name) || [old, new].into_iter().flatten().any(|v| value_re.is_match(v.trim())) || referenced.iter().any(uses)
}

/// The values of an environment's address variables (`address_change`'s `referenced`).
fn address_texts<'a>(lists: impl IntoIterator<Item = &'a Value>) -> Vec<String> {
    lists
        .into_iter()
        .flat_map(|list| list.as_array().into_iter().flatten())
        .filter(|v| address_name(v.get("key").and_then(Value::as_str).unwrap_or_default()))
        .filter_map(|v| v.get("value").and_then(Value::as_str).map(str::to_owned))
        .collect()
}

/// A v2 file was made with every credential left out (TOKEN, passwords, signing keys, Authorization…): what it has
/// is merged over what is here. Each environment it has replaces the one with its site and name, keeping
/// that one's id (signing keys and the active environment refer to it) and its credential variables; every other
/// environment stays. Default headers likewise, per protocol. An environment that holds a credential here (a TOKEN,
/// a signing key's mark…) keeps its address: those credentials go with it, so a variable the file changes that can
/// move it (`address_change`) keeps its value here, and is said (`Warning::AddressKept`), as `merge_sites` does for
/// Vault and Argo CD.
fn merge_v2(key: &str, local: Option<String>, incoming: &str, warnings: &mut Vec<Warning>) -> String {
    let parse = |raw: &str| serde_json::from_str::<Value>(raw).unwrap_or(Value::Null);
    let incoming = parse(incoming);
    let local = local.as_deref().map(parse).unwrap_or(Value::Null);
    let name = |entry: &Value| entry.get("key").and_then(Value::as_str).map(str::trim).unwrap_or("").to_owned();
    let secret = |entry: &Value| {
        let name = name(entry);
        crate::ai_bridge::tools::settings::credential_name(&name) || crate::client_signing::is_key_variable(&name)
    };
    // The incoming entries, plus the local credentials they do not name.
    let with_local_secrets = |incoming: &Value, local: Option<&Value>| -> Value {
        let mut out = incoming.as_array().cloned().unwrap_or_default();
        for entry in local.and_then(Value::as_array).into_iter().flatten().filter(|e| secret(e)) {
            if !out.iter().any(|e| name(e).eq_ignore_ascii_case(&name(entry))) {
                out.push(entry.clone());
            }
        }
        Value::Array(out)
    };
    if key == "penguin-default-headers" {
        let (Some(mut merged), Some(incoming)) = (local.as_object().cloned(), incoming.as_object()) else { return incoming.to_string() };
        for (protocol, list) in incoming {
            let kept = with_local_secrets(list, merged.get(protocol));
            merged.insert(protocol.clone(), kept);
        }
        return Value::Object(merged).to_string();
    }
    let (Some(mut merged), Some(incoming)) = (local.as_array().cloned(), incoming.as_array()) else { return incoming.to_string() };
    let text = |entry: &Value, field: &str| entry.get(field).and_then(Value::as_str).map(str::trim).unwrap_or("").to_lowercase();
    for env in incoming {
        // By site and name only, as the page's own sync matches (config-sync.ts): the id a v2 file gets is made up
        // from them here, so it never names an environment of this machine.
        let same = |here: &Value| text(here, "site") == text(env, "site") && text(here, "name") == text(env, "name");
        match merged.iter_mut().find(|here| same(here)) {
            Some(here) => {
                let local_vars = here.get("variables").and_then(Value::as_array).cloned().unwrap_or_default();
                let filled = |v: &Value| v.get("value").and_then(Value::as_str).is_some_and(|x| !x.trim().is_empty());
                let mut incoming_vars = env["variables"].as_array().cloned().unwrap_or_default();
                if local_vars.iter().any(|v| secret(v) && filled(v)) {
                    let referenced = address_texts([&here["variables"], &env["variables"]]);
                    let value = |v: &Value| v.get("value").and_then(Value::as_str).map(str::to_owned);
                    let mut kept = false;
                    incoming_vars = incoming_vars
                        .into_iter()
                        .filter_map(|v| {
                            let local_one = local_vars.iter().find(|l| name(l).eq_ignore_ascii_case(&name(&v)));
                            let (old, new) = (local_one.and_then(value), value(&v));
                            if old == new || !address_change(&name(&v), old.as_deref(), new.as_deref(), &referenced) {
                                return Some(v);
                            }
                            kept = true;
                            // The value here; one the file adds stays out.
                            local_one.cloned()
                        })
                        .collect();
                    if kept {
                        let raw = |field: &str| here.get(field).and_then(Value::as_str).unwrap_or_default().to_owned();
                        warnings.push(Warning::AddressKept { system: "client".into(), site: raw("site"), env: raw("name") });
                    }
                }
                let variables = with_local_secrets(&Value::Array(incoming_vars), here.get("variables"));
                for (field, value) in env.as_object().into_iter().flatten().filter(|(field, _)| *field != "id") {
                    here[field] = value.clone();
                }
                here["variables"] = variables;
            }
            None => {
                let mut env = env.clone();
                env["id"] = json!(unique_id(env["id"].as_str().unwrap_or_default(), &merged));
                merged.push(env);
            }
        }
    }
    Value::Array(merged).to_string()
}

/// Whether a v2 file adds a Client environment or changes a value of one here: any value can end up in a request's
/// address, so a request in it may go somewhere new.
fn v2_moves_environments(conn: &Connection, kv: &[(&'static str, Option<String>)]) -> Result<bool, String> {
    let text = |entry: &Value, field: &str| entry.get(field).and_then(Value::as_str).map(str::trim).unwrap_or("").to_lowercase();
    for (key, value) in kv {
        let Some(incoming) = value.as_deref().filter(|_| crate::client_signing::ENVIRONMENT_LISTS.contains(key)) else { continue };
        let incoming: Vec<Value> = serde_json::from_str(incoming).unwrap_or_default();
        let here: Vec<Value> = app_value(conn, key)?.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
        for env in &incoming {
            let same = |h: &&Value| text(h, "site") == text(env, "site") && text(h, "name") == text(env, "name");
            let Some(local) = here.iter().find(same) else { return Ok(true) };
            let local_value = |name: &str| local["variables"].as_array().into_iter().flatten().find(|v| text(v, "key") == name).and_then(|v| v.get("value").cloned());
            if env["variables"].as_array().into_iter().flatten().any(|v| local_value(&text(v, "key")) != v.get("value").cloned()) {
                return Ok(true);
            }
        }
    }
    Ok(false)
}

/// Whether a file's environment `file` goes where the one here with its id (`here`) goes: the same site, and no
/// variable the file changes can move it (`address_change`). Credentials are not compared: a file made without them
/// has them blank.
fn same_place(here: &Value, file: &Value) -> bool {
    let text = |entry: &Value, field: &str| entry.get(field).and_then(Value::as_str).map(str::trim).unwrap_or("").to_lowercase();
    if text(here, "site") != text(file, "site") {
        return false;
    }
    let name = |entry: &Value| entry.get("key").and_then(Value::as_str).map(str::trim).unwrap_or("").to_owned();
    let vars = |env: &Value| env.get("variables").and_then(Value::as_array).cloned().unwrap_or_default();
    let (old, new) = (vars(here), vars(file));
    let referenced = address_texts([&here["variables"], &file["variables"]]);
    let get = |list: &[Value], wanted: &str| list.iter().find(|v| name(v).eq_ignore_ascii_case(wanted)).and_then(|v| v.get("value").and_then(Value::as_str)).map(str::to_owned);
    old.iter()
        .chain(&new)
        .map(name)
        .filter(|n| !crate::ai_bridge::tools::settings::credential_name(n) && !crate::client_signing::is_key_variable(n))
        .all(|n| {
            let (a, b) = (get(&old, &n), get(&new, &n));
            a == b || !address_change(&n, a.as_deref(), b.as_deref(), &referenced)
        })
}

/// A v3 file made with Client credentials or signing keys left out has them blank: each stays as it is here, as a
/// Pulsar token the file leaves out does, for the environment with the same id that the file leaves in the same place
/// (`same_place`), so a credential never follows an environment to a new address. A credential default header goes
/// with every request of its protocol: it stays only while no environment of the file is new or moves. Rewrites the
/// file's lists in `plan.kv`; returns the signing key accounts kept.
fn keep_left_out(conn: &Connection, plan: &mut Plan) -> Result<BTreeSet<String>, String> {
    let mut kept_keys = BTreeSet::new();
    let (secrets, keys) = (plan.client_secrets_left_out, plan.signing_keys_left_out);
    if plan.merge_client || !(secrets || keys) {
        return Ok(kept_keys);
    }
    let name = |entry: &Value| entry.get("key").and_then(Value::as_str).map(str::trim).unwrap_or("").to_owned();
    let blank = |entry: &Value| entry.get("value").and_then(Value::as_str) == Some("");
    let credential = |n: &str| crate::ai_bridge::tools::settings::credential_name(n) && !crate::client_signing::is_key_variable(n);
    let mut moved = false;
    for (key, value) in plan.kv.iter_mut() {
        let Some(raw) = value.as_mut().filter(|_| crate::client_signing::ENVIRONMENT_LISTS.contains(&*key)) else { continue };
        let mut incoming: Vec<Value> = serde_json::from_str(raw).map_err(|e| format!("{key}: {e}"))?;
        let here: Vec<Value> = app_value(conn, key)?.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
        for env in &mut incoming {
            let id = env.get("id").and_then(Value::as_str).map(str::to_owned);
            let Some(local) = here.iter().find(|h| id.is_some() && h.get("id").and_then(Value::as_str) == id.as_deref()).filter(|local| same_place(local, env)) else {
                moved = true;
                continue;
            };
            let local_vars = local.get("variables").and_then(Value::as_array).cloned().unwrap_or_default();
            for variable in env.get_mut("variables").and_then(Value::as_array_mut).into_iter().flatten().filter(|v| blank(v)) {
                let n = name(variable);
                let Some(mine) = local_vars.iter().find(|l| name(l).eq_ignore_ascii_case(&n)) else { continue };
                if secrets && credential(&n) {
                    variable["value"] = mine.get("value").cloned().unwrap_or_else(|| json!(""));
                } else if keys && crate::client_signing::is_key_variable(&n) && mine.get("value").and_then(Value::as_str) == Some(crate::client_signing::KEY_SET_MARKER) {
                    if let Ok(account) = crate::client_signing::account(id.as_deref().unwrap_or_default(), &n) {
                        variable["value"] = json!(crate::client_signing::KEY_SET_MARKER);
                        kept_keys.insert(account);
                    }
                }
            }
        }
        *raw = Value::Array(incoming).to_string();
    }
    if secrets && !moved {
        for (key, value) in plan.kv.iter_mut() {
            let Some(raw) = value.as_mut().filter(|_| *key == "penguin-default-headers") else { continue };
            let Ok(mut incoming) = serde_json::from_str::<Map<String, Value>>(raw) else { continue };
            let here: Map<String, Value> = app_value(conn, key)?.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default();
            for (protocol, list) in incoming.iter_mut() {
                let local = here.get(protocol).and_then(Value::as_array).cloned().unwrap_or_default();
                for header in list.as_array_mut().into_iter().flatten().filter(|h| blank(h) && credential(&name(h))) {
                    if let Some(mine) = local.iter().find(|l| name(l).eq_ignore_ascii_case(&name(header))) {
                        header["value"] = mine.get("value").cloned().unwrap_or_else(|| json!(""));
                    }
                }
            }
            *raw = Value::Object(incoming).to_string();
        }
    }
    Ok(kept_keys)
}

/// The credential default headers here (Authorization, Cookie, tokens…), every protocol: default headers go with
/// every request of a protocol, so they must not follow it to an address a v2 file brought.
fn drop_secret_headers(conn: &Connection, now: i64) -> Result<(), String> {
    let key = "penguin-default-headers";
    let Some(mut headers) = app_value(conn, key)?.and_then(|raw| serde_json::from_str::<Map<String, Value>>(&raw).ok()) else { return Ok(()) };
    for list in headers.values_mut().filter_map(Value::as_array_mut) {
        list.retain(|h| !crate::ai_bridge::tools::settings::credential_name(h.get("key").and_then(Value::as_str).map(str::trim).unwrap_or("")));
    }
    conn.execute("UPDATE app_kv SET value = ?2, updated_at = ?3 WHERE key = ?1", params![key, Value::Object(headers).to_string(), now]).map_err(err)?;
    Ok(())
}

/// The sites here with a v2 file's sites over them: each site and environment it has is added, and an address missing
/// here is filled in. An address here is never cleared or replaced (the credential saved for it stays bound to it):
/// a different one in the file is reported instead, as `crate::sites::merge_sites` does.
fn merge_sites(here: &[crate::sites::Site], file: &[SiteIn], warnings: &mut Vec<Warning>) -> Vec<SiteIn> {
    let mut out: Vec<SiteIn> = here
        .iter()
        .map(|site| SiteIn {
            key: site.key.clone(),
            environments: site.environments.iter().map(env_in).collect(),
        })
        .collect();
    for site in file {
        let Some(at) = out.iter().position(|s| s.key.eq_ignore_ascii_case(&site.key)) else {
            out.push(site.clone());
            continue;
        };
        for env in &site.environments {
            let envs = &mut out[at].environments;
            match envs.iter_mut().find(|e| e.env.eq_ignore_ascii_case(&env.env)) {
                Some(here) => {
                    let site_key = site.key.clone();
                    for (system, local, incoming) in [("vault", &mut here.vault_url, &env.vault_url), ("argocd", &mut here.argo_url, &env.argo_url)] {
                        match (local.as_deref(), incoming.as_deref()) {
                            (None, Some(_)) => *local = incoming.clone(),
                            (Some(a), Some(b)) if a.trim_end_matches('/') != b.trim_end_matches('/') => {
                                warnings.push(Warning::AddressKept { system: system.into(), site: site_key.clone(), env: here.env.clone() });
                            }
                            _ => {}
                        }
                    }
                    merge_sls(here, env, &site_key, warnings);
                    // Labels here are kept; the file's are taken only where this environment has none (they hold together).
                    if here.grafana_labels.is_empty() {
                        here.grafana_labels = env.grafana_labels.clone();
                    }
                }
                None => envs.push(env.clone()),
            }
        }
    }
    out
}

/// A v2 file's SLS 日志 merged over an environment here: the file's logstores missing here go after the ones here, up to
/// `crate::sites::MAX_SLS_LOGSTORES` (the rest are reported, never the whole import refused).
fn merge_sls(here: &mut SiteEnvIn, file: &SiteEnvIn, site: &str, warnings: &mut Vec<Warning>) {
    let mut left = 0;
    for one in &file.sls_logstores {
        if !here.sls_logstores.iter().any(|have| have.project == one.project && have.logstore == one.logstore) {
            if here.sls_logstores.len() < crate::sites::MAX_SLS_LOGSTORES {
                here.sls_logstores.push(one.clone());
            } else {
                left += 1;
            }
        }
    }
    if left > 0 {
        warnings.push(Warning::SlsLogstoresLeft { site: site.to_owned(), env: here.env.clone(), left });
    }
}

fn apply(conn: &mut Connection, mut plan: Plan) -> Result<Vec<Warning>, String> {
    let keychain = crate::rest::keychain::active_adapter();
    let mut warnings = Vec::new();
    let now = now_ms();
    let current_sites = crate::sites::try_list_sites(conn)?;
    if plan.merge_client && plan.sites.is_none() {
        // A v2 file without "sites" puts its environments on the sites here: refuse an unknown one before any write.
        for (key, value) in plan.kv.iter().filter(|(key, _)| crate::client_signing::ENVIRONMENT_LISTS.contains(key)) {
            for env in serde_json::from_str::<Vec<Value>>(value.as_deref().unwrap_or("[]")).map_err(|e| format!("{key}: {e}"))? {
                let site = env.get("site").and_then(Value::as_str).unwrap_or_default();
                if !current_sites.iter().any(|s| s.key.eq_ignore_ascii_case(site)) {
                    let name = env.get("name").and_then(Value::as_str).unwrap_or_default();
                    return Err(format!("environment {name} is on site {site}, which is neither in the file nor here: add the site first"));
                }
            }
        }
    }

    // Before any write.
    check_rest_secrets_here(conn, &plan)?;
    if let Some(credentials) = &plan.credentials {
        // Before any write: against the sites as they will be.
        let here = |site: &str, env: &str| current_sites.iter().any(|s| s.key.eq_ignore_ascii_case(site) && s.environments.iter().any(|e| e.env.eq_ignore_ascii_case(env)));
        match &plan.sites {
            Some(file) if !plan.merge_client => check_credential_places(credentials, |site, env| site_list_has(file, site, env))?,
            Some(file) => check_credential_places(credentials, |site, env| site_list_has(file, site, env) || here(site, env))?,
            None => check_credential_places(credentials, here)?,
        }
        // Only the systems the file has: one the owner left out of it stays as it is here.
        for system in plan.credential_systems.iter().copied() {
            if !system.per_place() {
                creds::clear(system, None, None)?;
                continue;
            }
            for site in &current_sites {
                for env in &site.environments {
                    creds::clear(system, Some(&site.key), Some(&env.env))?;
                }
            }
        }
    }
    // A v2 file merges its sites over these: what it has is added or updated, nothing here is removed (its
    // preview says the environments and passwords here stay).
    let merged_sites = plan.sites.as_ref().filter(|_| plan.merge_client).map(|file| merge_sites(&current_sites, file, &mut warnings));
    if let Some(sites) = merged_sites.as_ref().or(plan.sites.as_ref()) {
        // A site or environment the list leaves out goes the way Settings removes one, so nothing of it is left
        // for a site added later under the same key to inherit: its Client and REST environments, Pulsar bindings,
        // Vault / Argo CD credentials and AI overrides. The AI store is the product DB in the app (`delete_site`
        // has done it already) and its own file in tests.
        let ai = ai_store::open()?;
        for site in &current_sites {
            match sites.iter().find(|kept| kept.key.eq_ignore_ascii_case(&site.key)) {
                None => {
                    crate::sites::delete_site(conn, &site.key)?;
                    permissions::follow_site(&ai, &site.key, None, None)?;
                }
                Some(kept) => {
                    for env in site.environments.iter().filter(|env| !kept.environments.iter().any(|e| e.env.eq_ignore_ascii_case(&env.env))) {
                        crate::sites::delete_site_env(conn, &site.key, &env.env)?;
                        permissions::follow_site(&ai, &site.key, Some(&env.env), None)?;
                    }
                }
            }
        }
        conn.execute_batch("DELETE FROM site_envs; DELETE FROM site_endpoint_status; DELETE FROM site_env_sls; DELETE FROM site_env_grafana; DELETE FROM sites;").map_err(err)?;
        for (position, site) in sites.iter().enumerate() {
            let key = crate::sites::validate_code("Site key", &site.key)?;
            conn.execute("INSERT INTO sites (key, position, is_default, created_at, updated_at) VALUES (?1, ?2, 0, ?3, ?3)", params![key, position as i64, now]).map_err(err)?;
            for (env_position, env) in site.environments.iter().enumerate() {
                conn.execute(
                    "INSERT INTO site_envs (site_key, env, position, vault_url, argo_url, updated_at, vault_mount, platform_site, platform_project, platform_env, vault_route, argo_route) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12)",
                    params![
                        key,
                        crate::sites::validate_code("Environment", &env.env)?,
                        env_position as i64,
                        crate::sites::validate_url("Vault address", env.vault_url.as_deref())?,
                        crate::sites::validate_url("Argo CD address", env.argo_url.as_deref())?,
                        now,
                        vault_mount_in(env)?,
                        env.platform.as_ref().map(|l| &l.site),
                        env.platform.as_ref().map(|l| &l.project),
                        env.platform.as_ref().map(|l| &l.env),
                        env.vault_route.word(),
                        env.argo_route.word()
                    ],
                )
                .map_err(err)?;
                crate::sites::write_sls(conn, &key, &env.env, &sls_logstores_in(env)?)?;
                crate::sites::grafana_labels::write_grafana(conn, &key, &env.env, &grafana_labels_in(env)?)?;
            }
        }
        // Where Vault and Argo CD calls go may have changed: what the owner said yes to before is asked again.
        crate::ai_bridge::confirm::forget_all();
    }
    if let Some(url) = &plan.jenkins {
        crate::sites::set_jenkins_url(conn, url.as_deref())?;
    }
    if let Some(minutes) = plan.jenkins_offset {
        crate::sites::set_jenkins_tag_offset(conn, Some(minutes))?;
    }
    if let Some(url) = &plan.grafana {
        crate::sites::set_grafana_url(conn, url.as_deref())?;
    }
    if let Some(pem) = &plan.grafana_ca {
        crate::sites::set_grafana_ca_pem(conn, pem.as_deref())?;
    }
    if let Some(link) = &plan.grafana_link {
        crate::sites::set_grafana_argo_link(conn, link.as_ref())?;
    }
    if let Some(url) = &plan.platform {
        crate::sites::set_platform_url(conn, url.as_deref())?;
    }
    // Saved only: an import never calls SLS.
    if let Some(settings) = &plan.sls {
        crate::sites::set_sls_settings(conn, settings.clone())?;
    }
    for item in plan.credentials.iter().flatten() {
        creds::import(item)?;
    }

    let replaces_broker = plan.broker.is_some();
    if let Some(connections) = plan.broker.take() {
        // A token the file leaves out (pulsarTokens unticked, `tokensLeftOut`) stays as it is here, as an area left out
        // does: kept for the connection with that id only while its addresses are the same, so it never goes to a new
        // one. Any other file's null token is "no token" (an undo puts back a connection that had none).
        let tokens_left_out = plan.pulsar_tokens_left_out;
        let same = |a: &str, b: &str| a.trim().trim_end_matches('/') == b.trim().trim_end_matches('/');
        let mut kept: BTreeMap<String, (Option<String>, Option<String>)> = BTreeMap::new();
        // A file without bindings (sites left out) leaves each connection it brings back where it is bound here; a
        // removed connection's binding goes with it (`store::delete_connection`).
        let mut places = Vec::new();
        for row in crate::broker::store::list_connections(conn).map_err(|e| e.message)? {
            if plan.bindings.is_none() && connections.iter().any(|item| item.connection.id == row.id) {
                places.extend(crate::sites::pulsar_place(conn, &row.id).map(|place| (row.id.clone(), place)));
            }
            let incoming = connections.iter().find(|item| tokens_left_out && item.connection.id == row.id && same(&item.connection.broker_url, &row.broker_url) && same(&item.connection.admin_url, &row.admin_url));
            if let Some(item) = incoming {
                let read = |handle: Option<&str>| handle.map(|h| keychain.get(crate::broker::commands::KEYCHAIN_SERVICE, h)).transpose().map(Option::flatten);
                let policy = crate::broker::store::get_produce_policy(conn, &row.id).map_err(|e| e.message)?;
                let token = if item.token.is_none() { read(row.secret_handle_id.as_deref())? } else { None };
                let produce = if item.produce_token.is_none() { read(policy.as_ref().and_then(|p| p.produce_secret_handle_id.as_deref()))? } else { None };
                kept.insert(row.id.clone(), (token, produce));
            }
            crate::broker::commands::remove_connection(conn, &row.id)?;
        }
        for BrokerIn { mut connection, token, produce_token, extras } in connections {
            let id = connection.id.clone();
            let (kept_token, kept_produce) = kept.remove(&id).unwrap_or_default();
            let (token, produce_token) = (token.or(kept_token), produce_token.or(kept_produce));
            connection.send_any_topic = extras.send_any_topic;
            crate::broker::commands::import_connection(conn, connection, token, produce_token)?;
            let rules = crate::broker::connection_extras::checked_rules(extras.mask_rules).map_err(|e| e.message)?;
            crate::broker::connection_extras::update(conn, &id, now, |stored| {
                stored.stopped_at = extras.stopped_at;
                stored.archived_at = extras.archived_at;
                stored.mask_rules = rules;
                stored.read_token_sets = extras.read_token_sets;
                stored.send_token_sets = extras.send_token_sets;
                stored.send_any_topic = extras.send_any_topic;
                Ok(())
            })
            .map_err(|e| e.message)?;
        }
        for (id, (site, env)) in places {
            if let Err(e) = crate::sites::bind_pulsar(conn, &id, Some((&site, &env))) {
                eprintln!("[settings import] Pulsar binding {id}: {e}");
                warnings.push(Warning::BindingFailed { connection: id, site, env });
            }
        }
    }
    if let Some(bindings) = &plan.bindings {
        if replaces_broker {
            conn.execute("DELETE FROM site_pulsars", []).map_err(err)?;
        }
        // A file without the Broker leaves the connections here, and so the bindings of each it does not name.
        for binding in bindings {
            if let Err(e) = crate::sites::bind_pulsar(conn, &binding.connection_id, Some((&binding.site, &binding.env))) {
                eprintln!("[settings import] Pulsar binding {}: {e}", binding.connection_id);
                warnings.push(Warning::BindingFailed { connection: binding.connection_id.clone(), site: binding.site.clone(), env: binding.env.clone() });
            }
        }
    }

    if plan.merge_client && v2_moves_environments(conn, &plan.kv)? {
        drop_secret_headers(conn, now)?;
    }
    // A v2 file's environment goes after the ones here, in a list read before a sibling's: each environment here keeps
    // the code it had (`crate::sites::keep_codes`), so a new one never takes over its values, addresses and credentials.
    let codes_before: Vec<(String, Vec<(String, String)>)> = if plan.merge_client {
        crate::sites::try_list_sites(conn)?.into_iter().map(|site| crate::sites::codes_on(conn, &site.key).map(|codes| (site.key, codes))).collect::<Result<_, _>>()?
    } else {
        Vec::new()
    };
    let kept_keys = keep_left_out(conn, &mut plan)?;
    for (key, value) in &plan.kv {
        let merged = match value {
            Some(value) if plan.merge_client && (crate::client_signing::ENVIRONMENT_LISTS.contains(key) || *key == "penguin-default-headers") => Some(merge_v2(key, app_value(conn, key)?, value, &mut warnings)),
            _ => value.clone(),
        };
        match &merged {
            Some(value) => conn
                .execute(
                    "INSERT INTO app_kv (key, value, updated_at) VALUES (?1, ?2, ?3) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
                    params![key, value, now],
                )
                .map_err(err)?,
            None => conn.execute("DELETE FROM app_kv WHERE key = ?1", [key]).map_err(err)?,
        };
    }
    for (site, codes) in &codes_before {
        crate::sites::keep_codes(conn, site, codes)?;
    }
    if let Some(saved) = &plan.saved_requests {
        conn.execute("DELETE FROM saved_requests", []).map_err(err)?;
        for entry in saved {
            crate::db::upsert_saved_request_on(conn, entry)?;
        }
    }
    if let Some(keys) = plan.signing_keys {
        crate::client_signing::forget_keys_except(conn, keychain, &kept_keys)?;
        for SigningKey { env_id, variable, key } in keys {
            let request = crate::client_signing::WriteIdentity { env_ids: vec![env_id], service: None, keys: vec![crate::client_signing::KeyEntry { variable, key }] };
            crate::client_signing::write_identity(conn, keychain, request)?;
        }
    }
    if plan.kv.iter().any(|(key, _)| crate::client_signing::ENVIRONMENT_LISTS.contains(key)) {
        // A key written as plain text in the file goes into the keychain now, not at the next start. A failure
        // keeps the plaintext for that start to retry (as it does for any other), and is said.
        if let Err(e) = crate::client_signing::migrate_plaintext_keys(conn, keychain) {
            eprintln!("[settings import] signing keys: {e}");
            warnings.push(Warning::SigningKeysNotMoved);
        }
    }

    crate::rest_store::prepare(conn)?;
    if plan.rest_secrets.is_some() {
        for handle in crate::rest_store::referenced_handles(conn)? {
            keychain.delete(crate::rest::commands::KEYCHAIN_SERVICE, &handle)?;
        }
    }
    if let Some(kinds) = plan.rest_items {
        conn.execute("DELETE FROM rest_store_items WHERE kind <> 'history'", []).map_err(err)?;
        let changes: Vec<crate::rest_store::Change> = kinds.into_iter().map(|(kind, upserts)| crate::rest_store::Change { kind: kind.into(), upserts, deletes: Vec::new() }).collect();
        crate::rest_store::apply(conn, &changes)?;
    }
    for secret in plan.rest_secrets.iter().flatten() {
        keychain.save(crate::rest::commands::KEYCHAIN_SERVICE, &secret.handle, &secret.value)?;
    }

    if let Some(rows) = &plan.ai {
        registry::ensure_registered();
        let ai = ai_store::open()?;
        // Stored bot.* rows stay as they are; plan() left a file's out (said once, as `BotsIgnored`).
        ai.execute("DELETE FROM ai_permissions WHERE module <> ?1", [BOT_MODULE]).map_err(err)?;
        for row in rows {
            let Some(cap) = registry::capability(&row.module, &row.op) else {
                warnings.push(Warning::AiUnknownOp { module: row.module.clone(), op: row.op.clone() });
                continue;
            };
            // Signed again with this machine's key; a MAC in the file is never read.
            if let Err(e) = permissions::set(&ai, &cap, Some(&row.site), Some(&row.env), Some(row.perm)) {
                eprintln!("[settings import] AI permission {}.{}: {e}", row.module, row.op);
                warnings.push(Warning::AiRejected { module: row.module.clone(), op: row.op.clone(), site: row.site.clone(), env: row.env.clone() });
            }
        }
        crate::ai_bridge::permissions_changed();
    }
    if plan.bots_ignored {
        warnings.push(Warning::BotsIgnored);
    }
    match plan.sase {
        Some(Some(config)) => {
            crate::sase_gate::sase_gate_config_set(config)?;
        }
        Some(None) => crate::sase_gate::clear_config()?,
        None => {}
    }
    crate::rest_store::notify_changed();
    Ok(warnings)
}

// --- backups -----------------------------------------------------------------------------

fn backups_dir() -> Result<PathBuf, String> {
    let db = crate::db::product_db_path()?;
    Ok(db.parent().ok_or("the database has no folder")?.join("backups"))
}

/// What a backup is taken before: an import (`pre-import-*`, the one 撤销导入 offers) or an undo (`pre-undo-*`,
/// kept on disk only, so an undo is never the last word but is not offered again).
const BACKUP_KINDS: [&str; 2] = ["pre-import", "pre-undo"];

/// A backup's export is plain JSON any process of this user can write: 撤销导入 puts back only one Penguin wrote,
/// so a file put there cannot have its AI allows and network check config signed as the owner's (ai_bridge/integrity.rs).
const BACKUP_MAC_DOMAIN: &str = "settings-backup";

/// What a backup's MAC covers: its name (`pre-import-<id>`) and the SHA-256 of its export's bytes.
fn backup_mac_parts(name: &str, text: &[u8]) -> [String; 2] {
    use sha2::{Digest, Sha256};
    [name.to_owned(), format!("{:x}", Sha256::digest(text))]
}

fn backup_mac(name: &str, text: &[u8]) -> Result<String, String> {
    let [name, digest] = backup_mac_parts(name, text);
    crate::ai_bridge::integrity::sign(BACKUP_MAC_DOMAIN, &[&name, &digest])
}

/// `VACUUM INTO` and a full v3 export (secrets included), both 0600, and the export's MAC (`.mac`). Returns the
/// backup id and the export.
fn back_up(conn: &mut Connection, kind: &str) -> Result<(String, Value), String> {
    let dir = backups_dir()?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    let id = now_ms().to_string();
    let copy = dir.join(format!("{kind}-{id}.sqlite3"));
    // Made empty and private first: VACUUM INTO fills an empty file and keeps its mode.
    write_private(&copy, b"", true)?;
    conn.execute("VACUUM INTO ?1", [copy.to_string_lossy()]).map_err(|e| format!("database backup failed: {e}"))?;
    let document = document(export_sections(conn)?);
    let text = serde_json::to_string_pretty(&document).map_err(err)?;
    let name = format!("{kind}-{id}");
    write_private(&dir.join(format!("{name}.mac")), backup_mac(&name, text.as_bytes())?.as_bytes(), true)?;
    write_private(&dir.join(format!("{name}.json")), text.as_bytes(), true)?;
    Ok((id, document))
}

/// Deletes every backup file but those of `keep` (None: every one): each holds every secret in plain text, so a
/// token deleted or changed in Penguin must not live on in an old one.
fn remove_backups(keep: Option<&str>) -> Result<(), String> {
    let Ok(entries) = std::fs::read_dir(backups_dir()?) else { return Ok(()) };
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = BACKUP_KINDS.iter().find_map(|kind| name.strip_prefix(kind).and_then(|r| r.strip_prefix('-'))) else { continue };
        let id = rest.split('.').next().unwrap_or_default();
        if Some(id) != keep {
            std::fs::remove_file(entry.path()).map_err(err)?;
        }
    }
    Ok(())
}

/// How long an import's backup (every secret in plain text) is kept, and 撤销导入 offered.
const BACKUP_LIFETIME_MS: i64 = 7 * 24 * 60 * 60 * 1000;

/// Deletes the backups older than `BACKUP_LIFETIME_MS` (at start, and before one is offered).
pub(crate) fn prune_old_backups() -> Result<(), String> {
    let Ok(entries) = std::fs::read_dir(backups_dir()?) else { return Ok(()) };
    let oldest = now_ms() - BACKUP_LIFETIME_MS;
    for entry in entries.filter_map(Result::ok) {
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(rest) = BACKUP_KINDS.iter().find_map(|kind| name.strip_prefix(kind).and_then(|r| r.strip_prefix('-'))) else { continue };
        if rest.split('.').next().and_then(|id| id.parse::<i64>().ok()).is_some_and(|at| at < oldest) {
            std::fs::remove_file(entry.path()).map_err(err)?;
        }
    }
    Ok(())
}

/// A credential was set, changed or deleted in Penguin: no backup may keep the old one (撤销导入 is offered no more).
/// Best-effort: the change itself has been made.
pub(crate) fn credentials_changed() {
    if let Err(e) = remove_backups(None) {
        eprintln!("[settings import] deleting the backups after a credential change: {e}");
    }
}

/// The app_kv keys whose entries can hold credentials in plain text: the Client environment lists (TOKEN,
/// passwords…) and the default headers (Authorization, Cookie…).
pub(crate) fn holds_credentials(key: &str) -> bool {
    crate::client_signing::ENVIRONMENT_LISTS.contains(&key) || key == "penguin-default-headers"
}

/// (environment id or protocol, name, value) of each credential entry (`credential_name`) in such a value.
fn credential_entries(key: &str, raw: Option<&str>) -> BTreeSet<(String, String, String)> {
    let value = raw.and_then(|raw| serde_json::from_str::<Value>(raw).ok()).unwrap_or(Value::Null);
    let mut out = BTreeSet::new();
    let mut take = |owner: &str, entries: &Value| {
        for entry in entries.as_array().into_iter().flatten() {
            let name = entry.get("key").and_then(Value::as_str).map(str::trim).unwrap_or_default();
            if crate::ai_bridge::tools::settings::credential_name(name) {
                out.insert((owner.to_owned(), name.to_ascii_lowercase(), entry.get("value").map(Value::to_string).unwrap_or_default()));
            }
        }
    };
    if key == "penguin-default-headers" {
        value.as_object().into_iter().flatten().for_each(|(protocol, list)| take(protocol, list));
    } else {
        value.as_array().into_iter().flatten().for_each(|env| take(env.get("id").and_then(Value::as_str).unwrap_or_default(), &env["variables"]));
    }
    out
}

/// A `holds_credentials` key was written (None: deleted): a credential in it that changed counts as `credentials_changed`.
pub(crate) fn app_value_written(key: &str, before: Option<&str>, after: Option<&str>) {
    if credential_entries(key, before) != credential_entries(key, after) {
        credentials_changed();
    }
}

/// Backs up (`kind`), then applies. Success keeps only this backup; a failure part-way puts it back.
/// Held for writing while an import or undo replaces the settings, from its backup to its last write. Every AI call
/// the owner or the permission table allowed holds it for reading until the call ends (`ai_bridge::authorize`), so no
/// AI change lands inside an import (between its backup and its writes, or half over its lists), and an import waits
/// for the AI changes already under way. Fair: while an import waits, a new AI call is refused rather than let in.
fn replacing() -> &'static tokio::sync::RwLock<()> {
    static GATE: std::sync::OnceLock<tokio::sync::RwLock<()>> = std::sync::OnceLock::new();
    GATE.get_or_init(|| tokio::sync::RwLock::new(()))
}

/// For an AI call allowed to run: holds off any import until it is dropped. None: an import or undo is under way (or
/// waiting for its turn), and the call must not run.
pub(crate) fn hold_off_import() -> Option<tokio::sync::RwLockReadGuard<'static, ()>> {
    replacing().try_read().ok()
}

fn backed_up_apply(conn: &mut Connection, plan: Plan, kind: &str) -> Result<(Vec<Warning>, String), String> {
    // Off the async runtime (a blocking task, or a test): waits for the AI calls under way, refuses new ones.
    let _replacing = replacing().blocking_write();
    let (backup_id, backup) = back_up(conn, kind)?;
    match apply(conn, plan) {
        Ok(warnings) => {
            // Best-effort: the settings are replaced already, so a stale file left behind must not report a failure.
            if let Err(e) = remove_backups(Some(&backup_id)) {
                eprintln!("[settings import] removing older backups: {e}");
            }
            Ok((warnings, backup_id))
        }
        Err(error) => {
            let restored = sections_of(&backup).and_then(|(_, sections)| plan_and_apply(conn, &sections));
            Err(match restored {
                Ok(_) => {
                    // Nothing changed: the copy just taken holds nothing the older one does not.
                    let dir = backups_dir()?;
                    for ext in ["sqlite3", "json", "mac"] {
                        let _ = std::fs::remove_file(dir.join(format!("{kind}-{backup_id}.{ext}")));
                    }
                    format!("IMPORT_FAILED_RESTORED: {error}")
                }
                Err(again) => format!("IMPORT_FAILED: {error}; putting the backup back failed too ({again}); backup {kind}-{backup_id} is in {}", backups_dir().map(|d| d.display().to_string()).unwrap_or_default()),
            })
        }
    }
}

/// The newest import backup Penguin wrote (`backup_document` reads it): one without a valid MAC is never offered.
pub(crate) fn latest_backup() -> Result<Option<Backup>, String> {
    prune_old_backups()?;
    let Ok(entries) = std::fs::read_dir(backups_dir()?) else { return Ok(None) };
    let mut found: Vec<Backup> = entries
        .filter_map(Result::ok)
        .filter_map(|entry| {
            let name = entry.file_name().into_string().ok()?;
            let id = name.strip_prefix("pre-import-")?.strip_suffix(".json")?.to_owned();
            let at = id.parse::<i64>().ok()?;
            Some(Backup { id, at })
        })
        .collect();
    found.sort_by_key(|backup| std::cmp::Reverse(backup.at));
    Ok(found.into_iter().find(|backup| backup_document(&backup.id).is_ok()))
}

fn backup_document(id: &str) -> Result<Value, String> {
    if id.is_empty() || id.len() > 20 || !id.bytes().all(|b| b.is_ascii_digit()) {
        return Err("unknown backup".into());
    }
    let name = format!("pre-import-{id}");
    let dir = backups_dir()?;
    let path = dir.join(format!("{name}.json"));
    // Deleted after a credential change, or past `BACKUP_LIFETIME_MS`, or not written by Penguin (no MAC, or one
    // that does not match): the page says so and stops offering it.
    let gone = || "UNDO_GONE: that backup is no longer there".to_string();
    if std::fs::metadata(&path).map_err(|_| gone())?.len() > MAX_FILE_BYTES {
        return Err(gone());
    }
    let (Ok(text), Ok(mac)) = (std::fs::read(&path), std::fs::read_to_string(dir.join(format!("{name}.mac")))) else { return Err(gone()) };
    let [signed_name, digest] = backup_mac_parts(&name, &text);
    if !crate::ai_bridge::integrity::verify(BACKUP_MAC_DOMAIN, &[&signed_name, &digest], mac.trim()) {
        eprintln!("[settings import] backup {name} was not written by Penguin: not offered");
        return Err(gone());
    }
    serde_json::from_slice(&text).map_err(|_| gone())
}

// --- the operations ----------------------------------------------------------------------

/// How much an operation lets the AI do: Deny < Ask < Allow (`Perm` itself is not ordered).
fn looseness(perm: Perm) -> u8 {
    match perm {
        Perm::Deny => 0,
        Perm::Ask => 1,
        Perm::Allow => 2,
    }
}

/// How `rows` replacing the permissions here loosen the AI's limits. First, everything the AI may run without asking
/// then and may not now: the file's allows, and the defaults an override here (deny, ask) stood in front of. Then
/// every other loosening (`AiLoosened`): refused now and asked then, or an owner's Deny dropped.
fn ai_changes(rows: &[AiRow]) -> Result<(Vec<AiAllow>, Vec<AiLoosened>), String> {
    registry::ensure_registered();
    let ai = ai_store::open()?;
    let here = permissions::list(&ai)?;
    let up = |text: &str| text.trim().to_ascii_uppercase();
    let (mut out, mut loosened) = (Vec::new(), Vec::new());
    for cap in registry::capabilities() {
        // As `owner_denies` reads the table: only a written Deny refuses.
        let written = crate::ai_bridge::Capability { default: Perm::Allow, ..cap };
        let file: Vec<(String, String, Perm)> = rows.iter().filter(|r| r.module == cap.module && r.op == cap.op).map(|r| (up(&r.site), up(&r.env), r.perm)).collect();
        // Everywhere, plus each place the file or this machine sets on its own.
        let mut places = BTreeSet::from([(String::new(), String::new())]);
        if cap.needs_site {
            places.extend(file.iter().filter(|(site, _, _)| !site.is_empty()).map(|(site, env, _)| (site.clone(), env.clone())));
            let overrides = here.iter().filter(|c| c.module == cap.module && c.op == cap.op).flat_map(|c| c.overrides.iter());
            places.extend(overrides.map(|o| (up(&o.site), o.env.as_deref().map(up).unwrap_or_default())));
        }
        for (site, env) in places {
            // As `permissions::resolve` will read the imported rows: site × env, site, everywhere, the default.
            let candidates = [(site.clone(), env.clone()), (site.clone(), String::new()), (String::new(), String::new())];
            let after_row = candidates
                .iter()
                .filter(|(s, e)| (s.is_empty() || cap.needs_site) && !(s.is_empty() && !e.is_empty()))
                .find_map(|(s, e)| file.iter().find(|(fs, fe, _)| fs == s && fe == e).map(|(_, _, perm)| *perm));
            // As the bridge decides: an operation that always asks does, whatever a row says.
            let after = permissions::effective(&cap, after_row.unwrap_or(cap.default));
            let now = permissions::effective(&cap, permissions::resolve(&ai, &cap, Some(&site), Some(&env)).unwrap_or(Perm::Deny));
            // Unreadable here: counted as the owner's Deny, so its loss is said rather than hidden.
            let deny_dropped = permissions::resolve(&ai, &written, Some(&site), Some(&env)).unwrap_or(Perm::Deny) == Perm::Deny && after_row != Some(Perm::Deny);
            // Everywhere has no environment of its own.
            let env = if site.is_empty() { String::new() } else { env };
            if after == Perm::Allow && now != Perm::Allow {
                out.push(AiAllow { module: cap.module.to_owned(), op: cap.op.to_owned(), site, env });
            } else if looseness(after) > looseness(now) || deny_dropped {
                loosened.push(AiLoosened { module: cap.module.to_owned(), op: cap.op.to_owned(), site, env, now, after, deny_dropped });
            }
        }
    }
    Ok((out, loosened))
}

/// What this machine has of each area in `file`, counted as an import counts a file: an export of it, planned.
/// `systems`: the credential systems the file replaces (one it leaves out is not counted here either).
fn local_counts(conn: &mut Connection, file: &Counts, systems: &[System]) -> Result<Counts, String> {
    let mut sections = export_sections(conn)?;
    let left_out: Vec<String> = CREDENTIAL_SYSTEMS.into_iter().filter(|system| !systems.contains(system)).map(|system| choice_of(system).to_owned()).collect();
    leave_out(&mut sections, &left_out)?;
    let here = plan(&sections, false)?.counts();
    Ok(file.keys().map(|key| (*key, here.get(key).copied().unwrap_or(0))).collect())
}

pub(crate) fn preview(path: &Path) -> Result<Preview, String> {
    preview_source(&Source::File(path.to_owned()))
}

pub(crate) fn preview_source(source: &Source) -> Result<Preview, String> {
    let (document, digest) = read_source(source)?;
    let (version, sections) = sections_of(&document)?;
    let mut plan = plan(&sections, version == 2)?;
    let (ai_allows, ai_loosened) = match &plan.ai {
        Some(rows) => ai_changes(rows)?,
        None => (Vec::new(), Vec::new()),
    };
    let mut counts = plan.counts();
    let mut conn = crate::db::open_product_db_shared()?;
    check_rest_secrets_here(&mut conn, &plan)?;
    if plan.signing_keys_left_out && plan.signing_keys.is_some() {
        // A file without its signing keys leaves here those of the environments it keeps in place (`keep_left_out`):
        // what there will be, so the page warns only when every key here goes.
        let keychain = crate::rest::keychain::active_adapter();
        let kept = keep_left_out(&conn, &mut plan)?;
        counts.insert("signingKeys", kept.iter().filter(|account| keychain.get(crate::client_signing::KEYCHAIN_SERVICE, account).ok().flatten().is_some()).count());
    }
    let local = local_counts(&mut conn, &counts, &plan.credential_systems)?;
    Ok(Preview {
        version,
        exported_at: document.get("exportedAt").and_then(Value::as_i64),
        app_version: document.get("appVersion").and_then(Value::as_str).map(str::to_owned),
        counts,
        local,
        ai_allows,
        ai_loosened,
        sase: plan.sase.as_ref().and_then(|file| sase_change(file.as_ref(), crate::sase_gate::stored_config())),
        bots_ignored: plan.bots_ignored,
        digest,
        items: if version == 2 { Vec::new() } else { compare::compare(&here_like(&mut conn, &sections)?, &sections) },
    })
}

/// What the file left out (`CHOICES`), read off its sections: an area it lacks, the credential systems it lacks, and
/// the secrets it marks as left out.
fn left_out_of(file: &Map<String, Value>) -> Vec<String> {
    let mut out: Vec<String> = SECTIONS.iter().filter(|name| !file.contains_key(**name)).map(|name| (*name).to_owned()).collect();
    if let Some(sites) = file.get("sites").and_then(Value::as_object) {
        let systems: Vec<System> = match sites.get("credentialSystems") {
            _ if !sites.contains_key("credentials") => Vec::new(),
            Some(list) => serde_json::from_value(list.clone()).unwrap_or_default(),
            None => CREDENTIAL_SYSTEMS.to_vec(),
        };
        out.extend(CREDENTIAL_SYSTEMS.into_iter().filter(|s| !systems.contains(s) || (*s == System::Grafana && !sites.contains_key("grafanaUrl")) || (*s == System::Sls && !sites.contains_key("slsSettings")) || (*s == System::Platform && !sites.contains_key("platformUrl"))).map(|s| choice_of(s).to_owned()));
    }
    let flag = |section: &str, name: &str| file.get(section).and_then(|s| s.get(name)) == Some(&Value::Bool(true));
    if flag("client", "signingKeysLeftOut") {
        out.push("signingKeys".into());
    }
    if flag("client", "secretsLeftOut") {
        out.push("clientSecrets".into());
    }
    if flag("broker", "tokensLeftOut") {
        out.push("pulsarTokens".into());
    }
    if file.get("rest").is_some_and(|r| r.get("secrets").is_none()) {
        out.push("restSecrets".into());
    }
    out
}

/// This machine's settings shaped like the file: left out the same way, and only the fields the file has, so the
/// two compare thing by thing.
fn here_like(conn: &mut Connection, file: &Map<String, Value>) -> Result<Map<String, Value>, String> {
    let mut here = export_sections(conn)?;
    leave_out(&mut here, &left_out_of(file))?;
    for (name, section) in here.iter_mut() {
        let (Some(section), Some(theirs)) = (section.as_object_mut(), file.get(name).and_then(Value::as_object)) else { continue };
        section.retain(|field, _| theirs.contains_key(field));
    }
    Ok(here)
}

/// Backs up, then replaces. A failure part-way puts the backup back. `digest`: the preview's; a file changed since
/// the owner saw that preview (its counts and AI allows) is refused, nothing written. Tests' shorthand for a file.
#[cfg(test)]
pub(crate) fn import(conn: &mut Connection, path: &Path, digest: &str) -> Result<Applied, String> {
    import_source(conn, &Source::File(path.to_owned()), digest)
}

/// The whole file, no picks: tests' shorthand.
#[cfg(test)]
pub(crate) fn import_source(conn: &mut Connection, source: &Source, digest: &str) -> Result<Applied, String> {
    import_picked(conn, source, digest, None)
}

/// `picks`: the side of each compared item the owner chose (`compare::merge`); None replaces with the whole file.
pub(crate) fn import_picked(conn: &mut Connection, source: &Source, digest: &str, picks: Option<&BTreeMap<String, compare::Side>>) -> Result<Applied, String> {
    let (document, now) = read_source(source)?;
    if !now.eq_ignore_ascii_case(digest.trim()) {
        return Err("NOT_SETTINGS_FILE: the file changed after it was previewed; choose it again".into());
    }
    let (version, sections) = sections_of(&document)?;
    let merged = match picks.filter(|_| version != 2) {
        Some(picks) => Some(compare::merge(&here_like(conn, &sections)?, &sections, picks)),
        None => None,
    };
    let mut plan = plan(merged.as_ref().unwrap_or(&sections), version == 2)?;
    // The merge leaves an old file's bot.* permissions out (nothing to pick): the note follows the file, as the preview's.
    plan.bots_ignored = holds_bots(&sections);
    let counts = plan.counts();
    let (warnings, backup_id) = backed_up_apply(conn, plan, "pre-import")?;
    Ok(Applied { counts, warnings, backup_id: Some(backup_id) })
}

fn plan_and_apply(conn: &mut Connection, sections: &Map<String, Value>) -> Result<(Counts, Vec<Warning>), String> {
    let plan = plan(sections, false)?;
    let counts = plan.counts();
    Ok((counts, apply(conn, plan)?))
}

/// Puts an import's backup back, after backing up what is here now (`pre-undo-*`, which the next import or undo
/// deletes); the backup it used is then gone, so 撤销导入 is offered no more.
pub(crate) fn undo(conn: &mut Connection, id: &str) -> Result<Applied, String> {
    prune_old_backups()?;
    let (_, sections) = sections_of(&backup_document(id)?)?;
    let mut plan = plan(&sections, false)?;
    // A backup an older build made can hold bots: an undo puts back Penguin's own copy, so there is no file to note.
    plan.bots_ignored = false;
    let counts = plan.counts();
    let (warnings, _) = backed_up_apply(conn, plan, "pre-undo")?;
    Ok(Applied { counts, warnings, backup_id: None })
}

// --- Tauri commands (the owner's UI only: no bridge tool reaches them) --------------------

/// Refuses inside an AI call, as `ai_permission_set` does.
fn owner_only() -> Result<(), String> {
    if crate::ai_bridge::CALL.try_with(|_| ()).is_ok() {
        return Err("settings export and import cannot run from an AI call".into());
    }
    Ok(())
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)?
}

/// A native dialog Rust opens itself: the path comes from the owner's choice, never from the WebView. None: closed.
async fn chosen_path(app: &tauri::AppHandle, save_as: Option<String>) -> Result<Option<PathBuf>, String> {
    use tauri_plugin_dialog::DialogExt;
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let dialog = app.dialog().file().add_filter("JSON", &["json"]);
    match save_as {
        Some(name) => dialog.set_file_name(name).save_file(move |path| { let _ = sender.send(path); }),
        None => dialog.pick_file(move |path| { let _ = sender.send(path); }),
    }
    let Some(path) = receiver.await.map_err(|_| "the file dialog closed unexpectedly".to_string())? else { return Ok(None) };
    path.into_path().map(Some).map_err(|e| format!("not a local file: {e}"))
}

type Chosen = Result<Option<PathBuf>, String>;

/// Writes the settings the owner kept ticked where they chose (`choose`: the dialog, opened only after the owner
/// check). None: closed.
async fn export_chosen(choose: impl std::future::Future<Output = Chosen>, left_out: Vec<String>) -> Result<Option<Counts>, String> {
    owner_only()?;
    let Some(path) = choose.await? else { return Ok(None) };
    blocking(move || export_to(&mut crate::db::open_product_db_shared()?, &path, &left_out)).await.map(Some)
}

/// Previews the file the owner chose and keeps it for `settings_import_apply`. None: closed.
async fn preview_chosen(choose: impl std::future::Future<Output = Chosen>) -> Result<Option<Preview>, String> {
    owner_only()?;
    let Some(path) = choose.await? else { return Ok(None) };
    *PICKED.lock().map_err(err)? = Some(Source::File(path.clone()));
    blocking(move || preview(&path)).await.map(Some)
}

/// Asks where to save (Rust's dialog, `default_name` suggested), then writes the settings there, without what the
/// owner unticked (`left_out`, `CHOICES`: refused before the dialog opens when one is unknown). None: closed.
#[tauri::command]
pub(crate) async fn settings_export_all(app: tauri::AppHandle, default_name: String, left_out: Option<Vec<String>>) -> Result<Option<Counts>, String> {
    let left_out = left_out.unwrap_or_default();
    leave_out(&mut Map::new(), &left_out)?;
    export_chosen(chosen_path(&app, Some(suggested_name(&default_name))), left_out).await
}

/// Asks for a file (Rust's dialog) and previews it; `settings_import_apply` imports that file. None: closed.
#[tauri::command]
pub(crate) async fn settings_import_preview(app: tauri::AppHandle) -> Result<Option<Preview>, String> {
    preview_chosen(chosen_path(&app, None)).await
}

#[derive(Serialize)]
pub(crate) struct ExportText {
    counts: Counts,
    text: String,
}

/// The settings document as text, for the owner to copy (the same content the file would hold, plaintext secrets
/// included): owner only, never written anywhere by Penguin.
#[tauri::command]
pub(crate) async fn settings_export_text(left_out: Option<Vec<String>>) -> Result<ExportText, String> {
    owner_only()?;
    let left_out = left_out.unwrap_or_default();
    leave_out(&mut Map::new(), &left_out)?;
    blocking(move || export_text(&mut crate::db::open_product_db_shared()?, &left_out).map(|(counts, text)| ExportText { counts, text })).await
}

/// Previews pasted settings text and keeps it for `settings_import_apply` (in place of a chosen file).
#[tauri::command]
pub(crate) async fn settings_import_preview_text(text: String) -> Result<Preview, String> {
    owner_only()?;
    let source = Source::Pasted(text.trim().as_bytes().to_vec());
    *PICKED.lock().map_err(err)? = Some(source.clone());
    blocking(move || preview_source(&source)).await
}

#[tauri::command]
pub(crate) async fn settings_import_apply(digest: String, picks: Option<BTreeMap<String, compare::Side>>) -> Result<Applied, String> {
    owner_only()?;
    let source = picked()?;
    blocking(move || import_picked(&mut crate::db::open_product_db_shared()?, &source, &digest, picks.as_ref())).await
}

#[tauri::command]
pub(crate) async fn settings_import_undo(backup_id: String) -> Result<Applied, String> {
    owner_only()?;
    blocking(move || undo(&mut crate::db::open_product_db_shared()?, &backup_id)).await
}

#[tauri::command]
pub(crate) async fn settings_import_backup_latest() -> Result<Option<Backup>, String> {
    owner_only()?;
    blocking(latest_backup).await
}

#[cfg(test)]
#[path = "settings_transfer_tests.rs"]
mod tests;

#[path = "settings_compare.rs"]
pub(crate) mod compare;
