//! Settings for the AI, one permission row per group: appearance and language, requests and history, a site ×
//! environment's Client variables (request signing identities included), the Broker's connection defaults, how the
//! log viewer (日志) shows logs, the 结构对比 page (Vault › 结构对比: layout, base site, site aliases; its 不用补 marks are
//! read only), and prevent sleep (防止休眠: switched by the same Rust function as the menu and the
//! shortcut, `runtime::commands::switch`; the AI never changes the shortcut).
//! The network check (网络检查) is read here too (`network_status`, which may run a round now); its addresses never change here.
//! Read: allow. Change: ask. Never: AI permissions, the network check's addresses, the confirm dialog, or a credential, except a
//! request signing key, which has its own rows (`settings_signing_set`, `vault_copy_to_keychain`) and is write-only.
//!
//! A read comes from the app storage the UI writes (`db_get_app_value`). A change is made by the UI itself: the
//! running window applies it with the same store functions Settings calls (src/workbench/settings/aiSettingsApply.ts),
//! which write through `db_set_app_value`, so the page the owner sees and the database never disagree. No window: no
//! change.
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock, RwLock};
use std::time::Duration;

use serde_json::{json, Map, Value};
use tokio::sync::oneshot;

use super::{add, blocking, object, redact_secrets, str_arg, Spec};
use crate::ai_bridge::readable::{self, row, t, Level, Readable};
use crate::ai_bridge::{authorize, refuses, BridgeError, Capability, ConfirmSummary};

pub(crate) const APPEARANCE_READ: Capability = crate::capability!(settings, appearance_read, Allow);
pub(crate) const APPEARANCE_EDIT: Capability = crate::capability!(settings, appearance_edit, Ask);
pub(crate) const REQUESTS_READ: Capability = crate::capability!(settings, requests_read, Allow);
pub(crate) const REQUESTS_EDIT: Capability = crate::capability!(settings, requests_edit, Ask);
pub(crate) const CLIENT_ENV_EDIT: Capability = crate::capability!(settings, client_env_edit, Ask, site);
pub(crate) const SIGNING_READ: Capability = crate::capability!(settings, signing_read, Allow);
pub(crate) const SIGNING_EDIT: Capability = crate::capability!(settings, signing_edit, Ask, site);
pub(crate) const VAULT_TO_KEYCHAIN: Capability = crate::capability!(vault, copy_to_keychain, Ask, site);
pub(crate) const BROKER_DEFAULTS_READ: Capability = crate::capability!(settings, broker_defaults_read, Allow);
pub(crate) const BROKER_DEFAULTS_EDIT: Capability = crate::capability!(settings, broker_defaults_edit, Ask);
pub(crate) const SLS_DISPLAY_READ: Capability = crate::capability!(settings, sls_display_read, Allow);
pub(crate) const SLS_DISPLAY_EDIT: Capability = crate::capability!(settings, sls_display_edit, Ask);
pub(crate) const STRUCTURE_READ: Capability = crate::capability!(settings, structure_report_read, Allow);
pub(crate) const STRUCTURE_EDIT: Capability = crate::capability!(settings, structure_report_edit, Ask);
pub(crate) const PREVENT_SLEEP_READ: Capability = crate::capability!(settings, prevent_sleep_read, Allow);
pub(crate) const PREVENT_SLEEP_EDIT: Capability = crate::capability!(settings, prevent_sleep_edit, Ask);
pub(crate) const NETWORK_READ: Capability = crate::capability!(settings, network_read, Allow);

// The app storage keys (src/lib/persistence-keys.ts and their modules); scripts/check-ai-capabilities.mjs maps each.
const THEME_KEY: &str = "penguin-theme";
const LAYOUT_KEY: &str = "penguin-layout";
const USERNAME_KEY: &str = "penguin-username";
const LANGUAGE_KEY: &str = "penguin.workbench.language";
const TRANSPORT_KEY: &str = "penguin-default-web-transport";
const CLIENT_HISTORY_KEY: &str = "penguin-max-history";
const REST_HISTORY_KEY: &str = "penguin-rest-history-max";
const HEADERS_KEY: &str = "penguin-default-headers";
const BROKER_DEFAULTS_KEY: &str = "penguin.broker.connectionDefaults";
/// The Ops pages' own store (src/workbench/vault/opsLocal.ts); only its `sls.display` and `structure` are read here.
const OPS_LOCAL_KEY: &str = "penguin.ops.local.v1";
/// The prevent-sleep shortcut Settings › 键盘快捷键 keeps (src/workbench/shell/preventSleep.ts): none kept is the
/// default, "" is cleared.
const SLEEP_SHORTCUT_KEY: &str = "penguin.shortcuts.preventSleep";

const THEMES: [&str; 3] = ["dark", "light", "penguin"];
/// 设置 → 外观 → 布局: tako (icon rail + site column, the default) or avren (one wide sidebar).
const LAYOUTS: [&str; 2] = ["tako", "avren"];
const HISTORY_SIZES: [u64; 4] = [100, 200, 500, 1000];
const HEADER_PROTOCOLS: [&str; 3] = ["grpc-web", "grpc", "sdk"];
const TIME_FORMATS: [&str; 3] = ["short", "full", "iso"];
const JSON_VIEWS: [&str; 2] = ["object", "raw"];
const APP_LOG_VIEWS: [&str; 3] = ["table", "timeline", "cards"];
const MAX_HIDDEN_TAGS: usize = 200;
/// 结构对比's 样子: 卷册 / 交接单 / 对账单 / 文档.
const STRUCTURE_LOOKS: [&str; 4] = ["volume", "handoff", "ledger", "doc"];
const MAX_ALIASES: usize = 100;
/// The value a Client environment keeps for a signing key held in the keychain (src/workbench/client/requestSigning.ts).
const SIGNING_KEY_SET: &str = "(set: in Penguin on this machine)";
const CODE: &str = "^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$";
const NAME: &str = "^[A-Za-z_][A-Za-z0-9_.-]{0,63}$";
const MAX_CHANGES: usize = 50;
/// SPEC §9: a signing key is 64 lowercase hex characters (`valid_signing_key`).
const SIGNING_KEY: &str = "^[0-9a-f]{64}$";
/// What the preview (and so the audit's shape) shows in place of a key; the dialog's readable view shows the key.
const MASK: &str = "••••";
const APPLY_TIMEOUT: Duration = Duration::from_secs(15);
const APPLY_EVENT: &str = "settings-ai-apply";

/// A name that holds a credential: the same rule as the settings export (src/workbench/settings/settingsTransfer.ts).
/// The AI never sets, renames or removes one; only the owner types credentials. `pass` and `auth` count as whole words
/// only (DB_PASS, X-Auth-Key, BASIC_AUTH; never PASSPORT or AUTHOR).
pub(crate) fn credential_name(name: &str) -> bool {
    static RE: OnceLock<regex::Regex> = OnceLock::new();
    RE.get_or_init(|| {
        regex::Regex::new(r"(?i)authorization|cookie|token|secret|passw(or)?d|pwd|api[-_]?key|access[-_]?key|private[-_]?key|credential|session|signature|jwt|bearer|(^|[-_.])(pass|auth)($|[-_.])|^hmac_.+_key$|_hmac_key$").unwrap()
    })
    .is_match(name.trim())
}

// --- reads --------------------------------------------------------------------------------------

fn stored(key: &str) -> Result<Option<String>, String> {
    crate::db::app_value_get_internal(key.into())
}

fn appearance() -> Result<Value, String> {
    let theme = stored(THEME_KEY)?.filter(|t| THEMES.contains(&t.as_str())).unwrap_or_else(|| "penguin".into());
    let layout = stored(LAYOUT_KEY)?.filter(|l| LAYOUTS.contains(&l.as_str())).unwrap_or_else(|| "tako".into());
    let language = if stored(LANGUAGE_KEY)?.as_deref() == Some("en") { "en" } else { "zh" };
    Ok(json!({ "theme": theme, "layout": layout, "userName": stored(USERNAME_KEY)?.unwrap_or_default(), "language": language }))
}

fn requests() -> Result<Value, String> {
    let mut shown = requests_unredacted()?;
    redact_secrets(&mut shown["defaultHeaders"]);
    Ok(shown)
}

/// The same, values as stored: for the owner's confirm dialog only (its diff never reaches the AI or the audit).
fn requests_unredacted() -> Result<Value, String> {
    let transport = if stored(TRANSPORT_KEY)?.as_deref() == Some("connect") { "connect" } else { "grpc-web" };
    let client = stored(CLIENT_HISTORY_KEY)?.and_then(|n| n.trim().parse::<u64>().ok()).filter(|n| *n > 0).unwrap_or(500);
    let rest = stored(REST_HISTORY_KEY)?.and_then(|n| n.trim().parse::<u64>().ok()).filter(|n| HISTORY_SIZES.contains(n)).unwrap_or(200);
    let headers: Value = stored(HEADERS_KEY)?.and_then(|raw| serde_json::from_str(&raw).ok()).filter(Value::is_object).unwrap_or_else(|| json!({}));
    Ok(json!({ "defaultWebTransport": transport, "clientHistorySize": client, "restHistorySize": rest, "defaultHeaders": headers }))
}

fn broker_defaults() -> Result<Value, String> {
    let built_in = json!({ "tenant": "public", "namespace": "default", "timeoutMs": 10_000, "tlsVerify": true });
    let parsed = stored(BROKER_DEFAULTS_KEY)?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok());
    Ok(parsed.filter(|v| valid_broker_defaults(v).is_ok()).unwrap_or(built_in))
}

/// The log viewer's display settings as the page reads them (opsLocal.ts `slsDisplay`): each field kept, or its default.
fn sls_display() -> Result<Value, String> {
    let kept = stored(OPS_LOCAL_KEY)?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).map(|v| v["sls"]["display"].clone()).unwrap_or_default();
    let one_of = |name: &str, options: &[&str]| kept[name].as_str().filter(|v| options.contains(v)).unwrap_or(options[0]).to_owned();
    let hidden: Vec<&str> = kept["hiddenTags"].as_array().into_iter().flatten().filter_map(Value::as_str).collect();
    Ok(json!({ "wrap": kept["wrap"].as_bool().unwrap_or(true), "timeFormat": one_of("timeFormat", &TIME_FORMATS), "json": one_of("json", &JSON_VIEWS), "colour": kept["colour"].as_bool().unwrap_or(true), "appLogs": one_of("appLogs", &APP_LOG_VIEWS), "hiddenTags": hidden }))
}

/// The 结构对比 page's settings as it reads them (opsLocal.ts `structureSettings`): each field kept, or its default
/// (no base, no aliases, no marks: nothing is preset).
fn structure_report() -> Result<Value, String> {
    let kept = stored(OPS_LOCAL_KEY)?.and_then(|raw| serde_json::from_str::<Value>(&raw).ok()).map(|v| v["structure"].clone()).unwrap_or_default();
    let layout = kept["layout"].as_str().filter(|v| STRUCTURE_LOOKS.contains(v)).unwrap_or(STRUCTURE_LOOKS[0]);
    let base = kept["base"].as_str().filter(|b| !b.is_empty());
    let aliases: Map<String, Value> = kept["aliases"].as_object().into_iter().flatten().filter(|(_, site)| site.is_string()).map(|(k, v)| (k.clone(), v.clone())).collect();
    let name = |v: &Value| v.as_str().is_some_and(|s| !s.is_empty());
    let ignored: Vec<Value> = kept["ignored"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|m| {
            name(&m["service"])
                && (m.get("site").is_none_or(name))
                && m.get("path").is_none_or(|p| p.as_array().is_some_and(|keys| keys.iter().all(name)))
        })
        .map(|m| {
            let mut out = json!({ "service": m["service"] });
            for field in ["site", "path"] {
                if let Some(v) = m.get(field) {
                    out[field] = v.clone();
                }
            }
            out
        })
        .collect();
    Ok(json!({ "layout": layout, "base": base, "aliases": aliases, "ignored": ignored }))
}

fn pulsar_name(value: &Value) -> bool {
    value.as_str().is_some_and(|s| (1..=64).contains(&s.len()) && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'-')))
}

/// The UI's own rule (src/workbench/broker/connectionFormDefaults.ts `validDefaults`).
fn valid_broker_defaults(v: &Value) -> Result<(), String> {
    if !pulsar_name(&v["tenant"]) || !pulsar_name(&v["namespace"]) {
        return Err("tenant and namespace are 1-64 letters, digits, '_', '.' or '-'".into());
    }
    if !v["timeoutMs"].as_u64().is_some_and(|ms| (1000..=120_000).contains(&ms)) {
        return Err("timeoutMs is a whole number from 1000 to 120000".into());
    }
    if !v["tlsVerify"].is_boolean() {
        return Err("tlsVerify is true or false".into());
    }
    Ok(())
}

/// Every site × environment's signing identities (`HMAC_<ALIAS>_SERVICE` and whether `HMAC_<ALIAS>_KEY` is kept in
/// the keychain), as Settings › 请求签名 lists them. The key itself never leaves the keychain.
/// `env` is the environment's code on its site (`QA T` is QA_T), the value settings_signing_set and
/// vault_copy_to_keychain take back; `envName` is the name the Client shows.
fn signing(site: Option<&str>) -> Result<Value, BridgeError> {
    let service = service_variable();
    let conn = crate::db::open_product_db_shared().map_err(BridgeError::failed)?;
    let mut codes: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut seen = std::collections::HashSet::new();
    let mut items = Vec::new();
    for env in super::client_env::environments(None)? {
        if env.site.is_empty() || site.is_some_and(|s| !env.site.eq_ignore_ascii_case(s)) {
            continue;
        }
        let on_site = match codes.entry(env.site.to_ascii_uppercase()) {
            std::collections::hash_map::Entry::Occupied(found) => found.into_mut(),
            std::collections::hash_map::Entry::Vacant(slot) => slot.insert(crate::sites::codes_on(&conn, &env.site).map_err(BridgeError::failed)?),
        };
        let Some(code) = on_site.iter().find(|(name, _)| *name == env.name.to_lowercase()).map(|(_, code)| code.clone()) else { continue };
        for (key, value) in &env.vars {
            let Some(alias) = service.captures(key.trim()).map(|c| c[1].to_ascii_uppercase()) else { continue };
            if !seen.insert((env.site.to_ascii_uppercase(), code.to_ascii_uppercase(), alias.clone())) {
                continue;
            }
            let key_variable = format!("HMAC_{alias}_KEY");
            let key_saved = env.vars.iter().any(|(k, v)| k.trim().eq_ignore_ascii_case(&key_variable) && v == SIGNING_KEY_SET);
            items.push(json!({ "site": env.site, "env": code, "envName": env.name, "alias": alias, "service": value.trim(), "keyVariable": key_variable, "keySaved": key_saved }));
        }
    }
    Ok(json!({ "items": items, "total": items.len() }))
}

fn service_variable() -> &'static regex::Regex {
    static SERVICE: OnceLock<regex::Regex> = OnceLock::new();
    SERVICE.get_or_init(|| regex::Regex::new(r"(?i)^HMAC_([A-Za-z0-9_]+)_SERVICE$").unwrap())
}

// --- changes: the window applies them -------------------------------------------------------------

type Sink = Arc<dyn Fn(&Value) -> bool + Send + Sync>;
type Answer = oneshot::Sender<Result<Value, String>>;

fn sink_slot() -> &'static RwLock<Option<Sink>> {
    static SLOT: OnceLock<RwLock<Option<Sink>>> = OnceLock::new();
    SLOT.get_or_init(|| RwLock::new(None))
}

fn pending() -> &'static Mutex<HashMap<String, Answer>> {
    static MAP: OnceLock<Mutex<HashMap<String, Answer>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}

/// Where change requests go: the window (`settings_ai_ready`), or a fake in tests.
pub(crate) fn set_sink(sink: Option<Sink>) {
    *sink_slot().write().unwrap_or_else(|e| e.into_inner()) = sink;
}

fn sink() -> Option<Sink> {
    sink_slot().read().unwrap_or_else(|e| e.into_inner()).clone()
}

/// The window applies one change with Settings' own functions and answers with `settings_ai_applied`.
async fn apply(op: &'static str, args: Value) -> Result<Value, BridgeError> {
    // Just after a start in the background the page may still be mounting its listener.
    crate::ai_bridge::wait_for_window(|| sink().is_some()).await;
    let Some(sink) = sink() else {
        return Err(BridgeError::failed("Penguin's window is not ready to apply the change; nothing was changed"));
    };
    let id = uuid::Uuid::new_v4().to_string();
    let (tx, rx) = oneshot::channel();
    pending().lock().unwrap_or_else(|e| e.into_inner()).insert(id.clone(), tx);
    crate::ai_bridge::committing();
    if !sink(&json!({ "id": id, "op": op, "args": args })) {
        pending().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
        return Err(BridgeError::failed("Penguin's window could not be reached; nothing was changed"));
    }
    let answer = tokio::time::timeout(APPLY_TIMEOUT, rx).await;
    pending().lock().unwrap_or_else(|e| e.into_inner()).remove(&id);
    match answer {
        Ok(Ok(Ok(mut value))) => {
            redact_secrets(&mut value);
            Ok(value)
        }
        Ok(Ok(Err(message))) => Err(BridgeError::failed(message)),
        _ => Err(BridgeError::failed("Penguin's window did not confirm the change in time; check Settings before trying again")),
    }
}

/// Before an AI site change commits: the window's queued Client list and REST writes land first, so Rust's move
/// (`sites::follow`) sees them, and none lands after it to bring back an environment it removed or renamed
/// (siteCascade.ts does the same for the owner's changes). No window: nothing is queued.
pub(crate) async fn sites_prepare() -> Result<(), BridgeError> {
    if sink().is_none() {
        return Ok(());
    }
    apply("sites_prepare", json!({})).await.map(|_| ())
}

/// A site was changed by an AI tool: every open page reads the list again (no answer awaited). `renamed`
/// (`{from: {site, env?}, to: {site, env?}}`): the Client tabs on the old name move to the new one.
pub(crate) fn sites_changed(renamed: Option<Value>) {
    if let Some(sink) = sink() {
        sink(&json!({ "op": "sites", "args": { "renamed": renamed } }));
    }
}

/// The window can apply settings changes (called once its listener is mounted). UI plumbing, never a tool.
#[tauri::command]
pub(crate) fn settings_ai_ready<R: tauri::Runtime>(app: tauri::AppHandle<R>) {
    use tauri::Emitter;
    set_sink(Some(Arc::new(move |request: &Value| app.emit(APPLY_EVENT, request).is_ok())));
}

/// The window's answer to one change request: `error` when it refused or failed.
#[tauri::command]
pub(crate) fn settings_ai_applied(id: String, result: Option<Value>, error: Option<String>) -> bool {
    let Some(answer) = pending().lock().unwrap_or_else(|e| e.into_inner()).remove(&id) else { return false };
    answer.send(match error { Some(message) => Err(message), None => Ok(result.unwrap_or(Value::Null)) }).is_ok()
}

// --- argument checks the schema cannot express ------------------------------------------------------

fn some_change(args: &Value) -> Result<(), BridgeError> {
    if args.as_object().is_none_or(Map::is_empty) {
        return Err(BridgeError::invalid("nothing to change"));
    }
    Ok(())
}

/// `{set: {name: value}, remove: [name]}`: a bounded change of plain names, never a credential.
fn checked_names(change: &Value, what: &str) -> Result<(), BridgeError> {
    let set = change["set"].as_object().map(|m| m.keys().cloned().collect::<Vec<_>>()).unwrap_or_default();
    let remove: Vec<String> = change["remove"].as_array().into_iter().flatten().filter_map(Value::as_str).map(str::to_owned).collect();
    if set.is_empty() && remove.is_empty() {
        return Err(BridgeError::invalid(format!("{what}: nothing to set or remove")));
    }
    if set.len() + remove.len() > MAX_CHANGES {
        return Err(BridgeError::invalid(format!("{what}: at most {MAX_CHANGES} changes at a time")));
    }
    let plain = regex::Regex::new(NAME).unwrap();
    for name in set.iter().chain(&remove) {
        if !plain.is_match(name) {
            return Err(BridgeError::invalid(format!("{what}: {name:?} is not a plain name")));
        }
        if credential_name(name) {
            return Err(BridgeError::invalid(format!("{what}: {name} holds a credential; only the owner sets it, in Settings")));
        }
    }
    Ok(())
}

/// `{set, remove}` of named values; `what` names them for the AI ("header", "variable").
fn change_schema(what: &str) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "properties": {
            "set": { "type": "object", "additionalProperties": { "type": "string", "maxLength": 4096 }, "description": format!("{what} name to new value; credential names are refused") },
            "remove": { "type": "array", "maxItems": MAX_CHANGES, "items": { "type": "string", "minLength": 1, "maxLength": 64 }, "description": format!("{what} names to remove (max {MAX_CHANGES}); credential names are refused") }
        }
    })
}

fn confirm(title: &str, target: String, operation: &str, args: &Value, diff: Option<(String, String)>) -> ConfirmSummary {
    ConfirmSummary { title: title.into(), target, operation: operation.into(), payload_preview: args.to_string(), diff, ai_reason: None, never_remember: false, readable: None, facts: None }
}

/// The summary with its plain-language view: only the settings that change (from the diff), or the arguments.
fn worded(summary: ConfirmSummary, en: &str, args: &Value) -> ConfirmSummary {
    let readable = readable::settings(t(summary.title.clone(), en), args, summary.diff.as_ref());
    ConfirmSummary { readable: Some(readable), ..summary }
}

/// The group now, with the change laid over it, for the confirm dialog (only when the call can go ahead at all).
fn diff_of(cap: &Capability, now: impl FnOnce() -> Result<Value, String>, args: &Value) -> Option<(String, String)> {
    if refuses(None, cap, None, None) {
        return None;
    }
    let now = now().ok()?;
    let mut next = now.clone();
    for (key, value) in args.as_object()? {
        match value {
            // A `{protocol?, set, remove}` change (default headers, aliases) laid over its group, so every name it
            // touches shows in the diff.
            Value::Object(change) if change.contains_key("set") || change.contains_key("remove") => {
                let group = match change.get("protocol").and_then(Value::as_str) {
                    Some(protocol) => &mut next[key][protocol],
                    None => &mut next[key],
                };
                if !group.is_object() {
                    *group = json!({});
                }
                for (name, v) in change.get("set").and_then(Value::as_object).into_iter().flatten() {
                    group[name] = v.clone();
                }
                for name in change.get("remove").and_then(Value::as_array).into_iter().flatten().filter_map(Value::as_str) {
                    if let Some(group) = group.as_object_mut() {
                        group.remove(name);
                    }
                }
            }
            Value::Object(_) => {}
            _ => next[key] = value.clone(),
        }
    }
    let pretty = |v: &Value| serde_json::to_string_pretty(v).unwrap_or_default();
    Some((pretty(&now), pretty(&next)))
}

// --- handlers -----------------------------------------------------------------------------------

async fn read(cap: &'static Capability, title: &'static str, what: fn() -> Result<Value, String>) -> Result<Value, BridgeError> {
    authorize(cap, None, None, confirm(title, "Settings".into(), "read settings", &json!({}), None)).await?;
    blocking(what).await
}

async fn set_appearance(args: Value) -> Result<Value, BridgeError> {
    some_change(&args)?;
    if args.get("userName").and_then(Value::as_str).is_some_and(|n| n.trim().is_empty()) {
        return Err(BridgeError::invalid("userName is empty"));
    }
    let diff = diff_of(&APPEARANCE_EDIT, appearance, &args);
    authorize(&APPEARANCE_EDIT, None, None, worded(confirm("修改外观与语言", "Settings › 外观".into(), "change appearance / language", &args, diff), "Change appearance and language", &args)).await?;
    apply("appearance", args).await
}

async fn set_requests(args: Value) -> Result<Value, BridgeError> {
    some_change(&args)?;
    if let Some(change) = args.get("defaultHeaders") {
        checked_names(change, "defaultHeaders")?;
    }
    let diff = diff_of(&REQUESTS_EDIT, requests_unredacted, &args);
    authorize(&REQUESTS_EDIT, None, None, worded(confirm("修改请求与历史设置", "Settings › 请求与历史".into(), "change request / history settings", &args, diff), "Change request and history settings", &args)).await?;
    apply("requests", args).await
}

async fn set_client_env(args: Value) -> Result<Value, BridgeError> {
    let site = str_arg(&args, "site").unwrap_or_default().to_string();
    let env = str_arg(&args, "env").unwrap_or_default().to_string();
    checked_names(&args, "variables")?;
    let summary = confirm(
        "修改 Client 环境变量",
        format!("{site} × {env}"),
        "set / remove Client variables of this site × environment (credentials untouched; an address of an environment that holds a credential is changed by the owner only)",
        &args,
        None,
    );
    let words = Readable::new(t(format!("修改 {site} {env} 的 Client 环境变量"), format!("Change Client variables of {site} {env}")))
        .at(Some(&site), Some(&env), None)
        .section(t("要改什么", "What changes"), readable::set_remove_rows(&args, ""))
        .warn(Level::Info, t("凭据类变量不会被改", "Credential variables are not touched"));
    let summary = ConfirmSummary { readable: Some(words), ..summary };
    authorize(&CLIENT_ENV_EDIT, Some(&site), Some(&env), summary).await?;
    apply("client_env", args).await
}

async fn set_broker_defaults(args: Value) -> Result<Value, BridgeError> {
    // Each field's rule is in the schema; the window checks the whole set again (`validDefaults`) before saving.
    some_change(&args)?;
    let diff = diff_of(&BROKER_DEFAULTS_EDIT, broker_defaults, &args);
    authorize(&BROKER_DEFAULTS_EDIT, None, None, worded(confirm("修改 Broker 连接默认值", "Settings › Broker › 连接默认值".into(), "change what a new Pulsar connection starts with", &args, diff), "Change Broker connection defaults", &args)).await?;
    apply("broker_defaults", args).await
}

async fn set_sls_display(mut args: Value) -> Result<Value, BridgeError> {
    // Each field's rule is in the schema; the window checks them again (opsLocal.ts `writeSlsDisplay`) and lays them
    // over what is kept, so every open log page follows at once.
    some_change(&args)?;
    let mut was = None;
    if let Some(given) = args.get("hiddenTags").and_then(Value::as_array) {
        // The popover labels the chips __source__, __topic__ and __tag__:<key>; the page hides them by source, topic and
        // <key>. Mapped and made unique here, so the owner approves exactly the list that is kept.
        let mut ids: Vec<&str> = Vec::new();
        for tag in given.iter().filter_map(Value::as_str) {
            let id = match tag {
                "__source__" => "source",
                "__topic__" => "topic",
                _ => tag.strip_prefix("__tag__:").unwrap_or(tag),
            };
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        args["hiddenTags"] = json!(ids);
        was = Some(sls_display().map_err(BridgeError::failed)?["hiddenTags"].clone());
    }
    let diff = diff_of(&SLS_DISPLAY_EDIT, sls_display, &args);
    authorize(&SLS_DISPLAY_EDIT, None, None, worded(confirm("修改日志显示设置", "日志 › 显示设置".into(), "change how the log viewer shows logs", &args, diff), "Change log display settings", &args)).await?;
    if let Some(was) = was {
        // The list the owner was shown: the window refuses the change if the page changed it while they were asked.
        args["hiddenTagsWas"] = was;
    }
    apply("sls_display", args).await
}

async fn set_structure_report(args: Value) -> Result<Value, BridgeError> {
    // layout and base are checked by the schema; the window checks them again (opsLocal.ts `writeStructureSettings`).
    some_change(&args)?;
    if let Some(change) = args.get("aliases") {
        let set = change["set"].as_object().filter(|m| !m.is_empty()).ok_or_else(|| BridgeError::invalid("aliases: set at least one folder → site"))?;
        if set.len() > MAX_ALIASES {
            return Err(BridgeError::invalid(format!("aliases: at most {MAX_ALIASES} at a time")));
        }
        for (folder, site) in set {
            for name in [folder.as_str(), site.as_str().unwrap_or_default()] {
                if !(1..=200).contains(&name.chars().count()) || name.contains(['/', '\\']) || name.starts_with('.') {
                    return Err(BridgeError::invalid(format!("aliases: {name:?} is not a folder or site name (1-200 characters, no / or \\, not starting with .)")));
                }
            }
        }
    }
    let diff = diff_of(&STRUCTURE_EDIT, structure_report, &args).map(|(before, _)| {
        // Aliases are merged over the kept ones (never removed), so the owner sees the whole list after the change.
        let mut next: Value = serde_json::from_str(&before).unwrap_or_default();
        for (key, value) in args.as_object().into_iter().flatten() {
            match key.as_str() {
                "aliases" => {
                    for (folder, site) in value["set"].as_object().into_iter().flatten() {
                        next["aliases"][folder] = site.clone();
                    }
                }
                _ => next[key] = value.clone(),
            }
        }
        (before, serde_json::to_string_pretty(&next).unwrap_or_default())
    });
    authorize(&STRUCTURE_EDIT, None, None, worded(confirm("修改结构对比设置", "Vault › 结构对比".into(), "change the 结构对比 page's layout / base site / site aliases", &args, diff), "Change structure report settings", &args)).await?;
    apply("structure_report", args).await
}

/// A signing identity's service name: what the receiver's Vault calls it (`client_signing::valid_service`).
fn checked_service(args: &Value, name: &str) -> Result<Option<String>, BridgeError> {
    let Some(service) = args.get(name).and_then(Value::as_str) else { return Ok(None) };
    if !crate::client_signing::valid_service(service) {
        return Err(BridgeError::invalid(format!("{name}: a service name is 1-128 visible ASCII characters with a letter or digit, no spaces")));
    }
    Ok(Some(service.to_owned()))
}

/// Where a signing key saved for this site × environment is sent: every address its Client lists hold, for the confirm
/// dialog, so the owner sees the destination even when an AI changed the address before saving the key. Also the
/// addresses themselves (`expectAddresses`): the window saves the key only while they are still these, so an address
/// changed after the owner approved cannot receive it (aiSettingsApply.ts `signing`).
async fn signed_requests_go_to(site: &str, env: &str) -> Result<(String, Vec<String>), BridgeError> {
    let envs = place_environments(site, env).await?;
    let mut addresses: Vec<String> = envs.iter().filter_map(|e| e.resolved_url()).collect();
    addresses.sort();
    addresses.dedup();
    let mut origins: Vec<String> = addresses.iter().map(|url| super::client_env::origin_text(url)).collect();
    origins.sort();
    origins.dedup();
    let text = if origins.is_empty() { "（签名请求将发往：这个环境还没有地址）".into() } else { format!("（签名请求将发往 {}）", origins.join("、")) };
    Ok((text, addresses))
}

/// The Client environments listed on `site` as `env`, the code the Client lists (`QA T` is QA_T, a second `QA.T`
/// QA_T_2): matched by code, not by raw name.
async fn place_environments(site: &str, env: &str) -> Result<Vec<super::client_env::ClientEnv>, BridgeError> {
    let (site, env) = (site.to_owned(), env.to_owned());
    tokio::task::spawn_blocking(move || -> Result<_, BridgeError> {
        let envs = super::client_env::environments(None)?;
        let conn = crate::db::open_product_db_shared().map_err(BridgeError::failed)?;
        let names: Vec<String> = crate::sites::codes_on(&conn, &site).map_err(BridgeError::failed)?.into_iter().filter(|(_, code)| code.eq_ignore_ascii_case(&env)).map(|(name, _)| name).collect();
        Ok(envs.into_iter().filter(|e| e.site.eq_ignore_ascii_case(&site) && names.contains(&e.name.to_lowercase())).collect())
    })
    .await
    .map_err(|e| BridgeError::internal(e.to_string()))?
}

/// Whether `site` × `env` already keeps a signing key for the identity whose service is `service`: its key's mark in
/// the values, or its key in Penguin on this machine. Saving another key replaces it, and the old one is gone for good.
async fn key_already_saved(site: &str, env: &str, service: &str) -> Result<bool, BridgeError> {
    let envs = place_environments(site, env).await?;
    let service = service.to_owned();
    tokio::task::spawn_blocking(move || -> Result<bool, BridgeError> {
        let keychain = crate::rest::keychain::active_adapter();
        for env in &envs {
            let aliases = env.vars.iter().filter(|(_, value)| value.trim() == service).filter_map(|(key, _)| service_variable().captures(key.trim()).map(|c| c[1].to_owned()));
            for alias in aliases.collect::<Vec<_>>() {
                let key_variable = format!("HMAC_{alias}_KEY");
                let marked = env.vars.iter().any(|(k, v)| k.trim().eq_ignore_ascii_case(&key_variable) && v == SIGNING_KEY_SET);
                if marked || crate::client_signing::key_status(keychain, &env.id, &key_variable).map_err(BridgeError::failed)? {
                    return Ok(true);
                }
            }
        }
        Ok(false)
    })
    .await
    .map_err(|e| BridgeError::internal(e.to_string()))?
}

/// What the dialog says when the key it saves replaces one already saved: the old key cannot be recovered.
const REPLACE_TITLE: &str = "替换已保存的签名密钥（旧密钥将无法找回）";
const REPLACE_DIFF: (&str, &str) = ("签名密钥：已保存", "签名密钥：替换为新密钥（旧密钥无法找回）");

/// A replacing call always asks: an approval remembered for the same target was for saving a key, not for
/// overwriting one (the key itself is not in the target).
fn replaces(summary: ConfirmSummary) -> ConfirmSummary {
    ConfirmSummary { never_remember: true, ..summary }
}

/// Request signing of a site × environment: the window writes it with the Client signing dialog's own function
/// (`clientApi.saveSigningIdentity`): the key into this machine's keychain, the service name into the values.
/// The key is write-only: only the dialog's readable view shows it (in full); the preview shows ••••, and neither
/// the answer nor the audit holds it.
async fn set_signing(mut args: Value) -> Result<Value, BridgeError> {
    let site = str_arg(&args, "site").unwrap_or_default().to_string();
    let env = str_arg(&args, "env").unwrap_or_default().to_string();
    let service = checked_service(&args, "service")?.unwrap_or_default();
    let rename = checked_service(&args, "renameFrom")?;
    let key_given = args.get("key").is_some();
    let mut shown = args.clone();
    if key_given {
        shown["key"] = json!(MASK);
    }
    let operation = match (&rename, key_given) {
        (Some(from), true) => format!("rename signing identity {from} to {service} and save its key in Penguin on this machine"),
        (Some(from), false) => format!("rename signing identity {from} to {service} (its key stays)"),
        (None, true) => format!("save signing identity {service} and its key in Penguin on this machine"),
        (None, false) => format!("save signing identity {service} (its key stays)"),
    };
    let (destination, addresses) = if key_given { signed_requests_go_to(&site, &env).await? } else { (String::new(), Vec::new()) };
    let replacing = key_given && key_already_saved(&site, &env, rename.as_deref().unwrap_or(&service)).await?;
    let summary = if replacing {
        // First: a long operation is cut short in the dialog.
        let operation = format!("REPLACES the signing key already saved for {service}; the old key cannot be recovered. Then: {operation}");
        replaces(confirm(REPLACE_TITLE, format!("{site} × {env} · {service}{destination}"), &operation, &shown, Some((REPLACE_DIFF.0.into(), REPLACE_DIFF.1.into()))))
    } else {
        confirm("修改请求签名（含密钥）", format!("{site} × {env} · {service}{destination}"), &operation, &shown, None)
    };
    let summary = ConfirmSummary { readable: Some(signing_words(&args, &site, &env, &addresses, replacing)), ..summary };
    authorize(&SIGNING_EDIT, Some(&site), Some(&env), summary).await?;
    if key_given {
        // Not AI arguments (the schema refuses them): the addresses the owner was just shown, and whether the dialog
        // said a saved key is replaced (the window refuses to overwrite one otherwise).
        args["expectAddresses"] = json!(addresses);
        args["replaceKey"] = json!(replacing);
    }
    apply("signing", args).await?;
    Ok(json!({ "saved": true, "site": site, "env": env, "service": service, "keySaved": key_given }))
}

/// set_signing in words: the identity, the key in full (the owner's rule for this human-only dialog; the preview, the
/// audit and the answer keep it out, tested by `a_signing_key_is_write_only_from_the_dialog_to_the_answer`), where
/// signed requests go, and whether a saved key is replaced.
fn signing_words(args: &Value, site: &str, env: &str, addresses: &[String], replacing: bool) -> Readable {
    let service = str_arg(args, "service").unwrap_or_default();
    let mut rows = vec![row(t("签名身份（服务）", "Signing identity (service)"), Some("service"), readable::text(service))];
    if let Some(from) = str_arg(args, "renameFrom") {
        rows.push(row(t("原来的服务名", "Previous service name"), Some("renameFrom"), readable::text(from)));
    }
    if let Some(key) = args.get("key") {
        rows.push(row(t("签名密钥", "Signing key"), Some("key"), readable::code(readable::plain(key))));
        rows.push(row(t("签名请求会发到", "Signed requests go to"), None, readable::list(addresses.iter().cloned())).penguin());
    }
    let mut words = Readable::new(t(format!("修改 {site} {env} 的请求签名 {service}"), format!("Change request signing {service} of {site} {env}")))
        .at(Some(site), Some(env), None)
        .section(t("签名", "Signing"), rows);
    if replacing {
        words = words.warn(Level::Danger, t(format!("会替换 {service} 已保存的签名密钥，旧密钥找不回"), format!("Replaces the signing key saved for {service}; the old key cannot be recovered")));
    }
    words
}

/// Copies one Vault value into Penguin's own store: Penguin reads it the way Vault is read at that site × environment
/// (direct, or through the platform) and saves it as a Client signing key, so the value never passes through the AI.
async fn copy_from_vault(args: Value) -> Result<Value, BridgeError> {
    copy_from_vault_in(args, crate::ops::app_places().as_ref()).await
}

pub(crate) async fn copy_from_vault_in(args: Value, places: &dyn crate::ops::Places) -> Result<Value, BridgeError> {
    let s = |value: &Value, name: &str| str_arg(value, name).unwrap_or_default().to_string();
    let (site, env, mount, path, field) = (s(&args, "site"), s(&args, "env"), s(&args, "mount"), s(&args, "path"), s(&args, "field"));
    let target = args.get("target").cloned().unwrap_or_default();
    let target_site = str_arg(&target, "site").unwrap_or(&site).to_string();
    let target_env = str_arg(&target, "env").unwrap_or(&env).to_string();
    let service = checked_service(&target, "service")?.unwrap_or_default();
    // A read that goes through the platform says so right after its place, as the Vault tools' own targets do.
    let way = crate::ops::platform::route::via_of("vault_read", &json!({ "site": site, "env": env }), places);
    let source = format!("{site} × {env}{} · Vault · {mount}/{path} · {field}", crate::ops::platform::route::said(way.as_ref()));
    // Request signing turned off for the target stops a key arriving there by this route too, before Vault is read.
    if crate::sase_gate::is_open() && crate::ai_bridge::refuses(None, &SIGNING_EDIT, Some(&target_site), Some(&target_env)) {
        return Err(BridgeError::denied(&SIGNING_EDIT));
    }
    // The source's Vault: listing refused, or reading values set to Deny by the owner there, stops the copy too.
    // (The built-in read Deny is what this dialog exists to pass: the value goes to the keychain, never the AI.)
    if crate::ai_bridge::refuses(Some("vault_copy_to_keychain"), &crate::ops::tools::VAULT_LIST, Some(&site), Some(&env)) {
        return Err(BridgeError::denied(&crate::ops::tools::VAULT_LIST));
    }
    if crate::ai_bridge::owner_denies(&crate::ops::tools::VAULT_READ, Some(&site), Some(&env)) {
        return Err(BridgeError::denied(&crate::ops::tools::VAULT_READ));
    }
    // A read that can go neither way now (the platform token expired or was refused, no direct connection) is said
    // before the owner is asked to approve a copy that cannot happen.
    if let Some(crate::ops::platform::capability::Via::None(why)) = &way {
        return Err(why.clone());
    }
    let (destination, addresses) = signed_requests_go_to(&target_site, &target_env).await?;
    let replacing = key_already_saved(&target_site, &target_env, &service).await?;
    let into = format!("Penguin · Client 请求签名 · {target_site} × {target_env} · {service}{destination}");
    // Under the 200 characters the dialog and the record keep of an operation, so it is shown whole.
    let operation = "Penguin reads this one Vault value itself, the way Vault is read at that site × environment, and saves it as the signing key in Penguin on this machine; the value is never shown to the AI";
    let summary = if replacing {
        replaces(confirm(
            &format!("从 Vault 复制密钥到 Penguin · {REPLACE_TITLE}"),
            format!("{source} → {into}"),
            &format!("REPLACES the signing key already saved for {service}; the old key cannot be recovered. {operation}"),
            &args,
            Some((REPLACE_DIFF.0.into(), REPLACE_DIFF.1.into())),
        ))
    } else {
        confirm("从 Vault 复制密钥到 Penguin", format!("{source} → {into}"), operation, &args, None)
    };
    let summary = ConfirmSummary { readable: Some(readable::vault_copy(&args, &target_site, &target_env, &service, &addresses, replacing)), ..summary };
    authorize(&VAULT_TO_KEYCHAIN, Some(&site), Some(&env), summary.clone()).await?;
    if !target_site.eq_ignore_ascii_case(&site) || !target_env.eq_ignore_ascii_case(&env) {
        // Both places are touched: both must be allowed.
        authorize(&VAULT_TO_KEYCHAIN, Some(&target_site), Some(&target_env), summary).await?;
    }
    let (site, env) = crate::ops::check_place(&site, &env)?;
    // Read the way a read goes at that place (direct, or through the platform): the Vault page's own `run`.
    let mut secret = crate::ops::tools::run("vault_read", json!({ "site": site, "env": env, "mount": mount, "path": path }), places).await?;
    // The platform's view-only answer has `*******` in place of every value: none of them is the key.
    if secret["masked"] == true {
        return Err(BridgeError::new(
            "PLATFORM_MASKED",
            "平台只给看：这里的密钥值显示为 *******，不是真正的值，没有保存",
            "The platform only lets this be viewed: the secret values here are masked, not the real ones; nothing was saved",
            false,
        ));
    }
    let data = match secret.get_mut("data").map(Value::take) {
        Some(Value::Object(data)) => data,
        _ => return Err(BridgeError::failed(format!("{mount}/{path} has no current version in Vault; nothing was saved"))),
    };
    // One answer for a missing field, a non-text value and a value that is not a key: the AI learns nothing of the
    // secret's layout (a field that is not a path at all is the AI's own argument, and says so).
    let not_a_key = || BridgeError::failed("nothing was saved: that field is not a signing key");
    let key = crate::ops::vault::text_at(&data, &field).map_err(|e| if e.code == "INVALID_ARGS" { e } else { not_a_key() })?;
    drop(data);
    if !crate::client_signing::valid_signing_key(&key) {
        return Err(not_a_key());
    }
    apply("signing", json!({ "site": target_site, "env": target_env, "service": service, "key": key.as_str(), "expectAddresses": addresses, "replaceKey": replacing })).await?;
    Ok(json!({ "saved": true, "target": { "kind": "client_signing", "site": target_site, "env": target_env, "service": service } }))
}

async fn list_signing(args: Value) -> Result<Value, BridgeError> {
    let site = str_arg(&args, "site").map(str::to_owned);
    authorize(&SIGNING_READ, None, None, confirm("读取请求签名设置", "Settings › 请求签名".into(), "list signing identities (never a key)", &args, None)).await?;
    tokio::task::spawn_blocking(move || signing(site.as_deref())).await.map_err(|e| BridgeError::internal(e.to_string()))?
}

async fn prevent_sleep_get(_: Value) -> Result<Value, BridgeError> {
    authorize(&PREVENT_SLEEP_READ, None, None, confirm("读取防止休眠状态", "防止休眠".into(), "read prevent sleep", &json!({}), None)).await?;
    let on = match crate::runtime::commands::installed() {
        Some(manager) => manager.is_prevent_sleep_enabled().await,
        None => false,
    };
    let kept = blocking(|| stored(SLEEP_SHORTCUT_KEY)).await?;
    // Same default as the page's (preventSleep.ts DEFAULT_*).
    let default = if cfg!(target_os = "macos") { "ctrl+alt+meta+S" } else { "ctrl+alt+S" };
    let shortcut = match kept.as_deref() {
        None => Value::from(default),
        Some("") => Value::Null,
        Some(keys) => Value::from(keys),
    };
    Ok(json!({ "on": on, "supported": crate::runtime::controller::platform_supported(), "shortcut": shortcut }))
}

async fn network_status(args: Value) -> Result<Value, BridgeError> {
    let recheck = args.get("recheck").and_then(Value::as_bool).unwrap_or(false);
    let operation = if recheck { "check every intranet address now and read the result" } else { "read the network check" };
    authorize(&NETWORK_READ, None, None, confirm("查看网络检查", "网络检查".into(), operation, &args, None)).await?;
    let status = if recheck { crate::sase_gate::run_round().await } else { crate::sase_gate::status() };
    Ok(crate::sase_gate::tool_view(&status, recheck))
}

async fn prevent_sleep_set(args: Value) -> Result<Value, BridgeError> {
    let on = args.get("on").and_then(Value::as_bool).ok_or_else(|| BridgeError::invalid("on is true or false"))?;
    let (title, operation) = if on {
        ("开启防止休眠", "keep this computer awake while Penguin runs, until turned off; remembered for the next launch")
    } else {
        ("关闭防止休眠", "let this computer sleep again; remembered for the next launch")
    };
    let words = Readable::new(t(title, if on { "Turn prevent sleep on" } else { "Turn prevent sleep off" }))
        .section(t("要改什么", "What changes"), vec![row(t("防止休眠", "Prevent sleep"), Some("on"), readable::ReadableValue::Bool { value: on })])
        .warn(Level::Info, t("下次打开 Penguin 时也照这个设置", "Kept for the next launch"));
    authorize(&PREVENT_SLEEP_EDIT, None, None, ConfirmSummary { readable: Some(words), ..confirm(title, "防止休眠".into(), operation, &args, None) }).await?;
    let Some(manager) = crate::runtime::commands::installed() else {
        return Err(BridgeError::failed("Penguin's prevent-sleep service is not running; nothing was changed"));
    };
    match crate::runtime::commands::switch(&manager, on).await {
        Ok(now) => Ok(json!({ "on": now })),
        Err(code) if code == crate::runtime::commands::UNSUPPORTED => Err(BridgeError::new("FAILED", "无法防止休眠：这台电脑的系统不支持。", "Penguin could not keep this computer awake: this system does not support it.", false)),
        Err(_) => Err(BridgeError::new("FAILED", "无法防止休眠，Penguin 照常运行，开关没有改变。", "Penguin could not keep this computer awake; it keeps running normally and nothing was changed.", false)),
    }
}

fn empty() -> Value {
    object(&[], json!({}))
}

pub(crate) fn register() {
    add(Spec {
        name: "settings_appearance_get",
        cap: APPEARANCE_READ,
        ui: "db_get_app_value",
        description: "Settings › 外观: Penguin's theme, layout (tako: icon rail + site column, the default; avren: one wide sidebar), the owner's display name and the workbench language (zh / en).",
        schema: empty,
        example: || json!({}),
        seconds: 10,
        run: |_| Box::pin(read(&APPEARANCE_READ, "读取外观设置", appearance)),
    });
    add(Spec {
        name: "settings_appearance_set",
        cap: APPEARANCE_EDIT,
        ui: "db_set_app_value",
        description: "Change Settings › 外观: theme, layout, display name and/or language. Penguin's window applies it as Settings does (a layout change shows at once).",
        schema: || {
            object(
                &[],
                json!({
                    "theme": { "type": "string", "enum": THEMES, "description": "Penguin color theme; omit to keep" },
                    "layout": { "type": "string", "enum": LAYOUTS, "description": "Left-side layout: tako (icon rail + site column, default) or avren (one wide sidebar); omit to keep" },
                    "userName": { "type": "string", "minLength": 1, "maxLength": 80, "description": "Owner's display name; omit to keep" },
                    "language": { "type": "string", "enum": ["zh", "en"], "description": "Workbench language: zh (Chinese) or en; omit to keep" },
                }),
            )
        },
        example: || json!({ "language": "zh" }),
        seconds: 20,
        run: |a| Box::pin(set_appearance(a)),
    });
    add(Spec {
        name: "settings_requests_get",
        cap: REQUESTS_READ,
        ui: "db_get_app_value",
        description: "Settings › 请求与历史: the default gRPC-Web transport, how many calls the Client and REST keep in history, and the default request headers (secret values masked).",
        schema: empty,
        example: || json!({}),
        seconds: 10,
        run: |_| Box::pin(read(&REQUESTS_READ, "读取请求与历史设置", requests)),
    });
    add(Spec {
        name: "settings_requests_set",
        cap: REQUESTS_EDIT,
        ui: "db_set_app_value",
        description: "Change Settings › 请求与历史: defaultWebTransport (grpc-web / connect), clientHistorySize and restHistorySize (100, 200, 500, 1000), and default headers of one protocol (set / remove by name). A credential header (Authorization, a token, a cookie...) is never set or removed by the AI.",
        schema: || {
            let size = |d: &str| json!({ "type": "integer", "enum": HISTORY_SIZES, "description": d });
            let mut headers = change_schema("Header");
            headers["required"] = json!(["protocol"]);
            headers["description"] = json!("Change one protocol's default request headers");
            headers["properties"]["protocol"] = json!({ "type": "string", "enum": HEADER_PROTOCOLS, "description": "Protocol whose default headers to change" });
            object(
                &[],
                json!({
                    "defaultWebTransport": { "type": "string", "enum": ["grpc-web", "connect"], "description": "Wire format new gRPC-Web tabs use; omit to keep" },
                    "clientHistorySize": size("Calls the Client keeps in history; omit to keep"),
                    "restHistorySize": size("Requests the REST page keeps in history; omit to keep"),
                    "defaultHeaders": headers,
                }),
            )
        },
        example: || json!({ "clientHistorySize": 200 }),
        seconds: 20,
        run: |a| Box::pin(set_requests(a)),
    });
    add(Spec {
        name: "settings_client_env_set",
        cap: CLIENT_ENV_EDIT,
        ui: "db_set_app_value",
        description: "Set or remove Client variables of one site × environment (Settings › 站点与环境 › Client), e.g. URL, GRPC_URL, X_ENV_TAG or a signing identity's HMAC_<ALIAS>_SERVICE. The site × environment must exist (site_env_upsert). Credentials (TOKEN, HMAC_<ALIAS>_KEY...) are never set or removed by the AI, and an environment that holds one keeps its address. Read the variables with list_environments.",
        schema: || {
            let mut schema = change_schema("Variable");
            schema["required"] = json!(["site", "env"]);
            schema["properties"]["site"] = json!({ "type": "string", "pattern": CODE, "description": "Site key from sites_list" });
            schema["properties"]["env"] = json!({ "type": "string", "pattern": CODE, "description": "Environment code of that site, as sites_list shows it" });
            schema
        },
        example: || json!({ "site": "CP", "env": "QAT", "set": { "X_ENV_TAG": "qat" } }),
        seconds: 20,
        run: |a| Box::pin(set_client_env(a)),
    });
    add(Spec {
        name: "settings_signing_list",
        cap: SIGNING_READ,
        ui: "db_get_app_value",
        description: "Settings › 请求签名: every site × environment's HMAC signing identity (alias, service, key variable) and whether its key is saved in Penguin on this machine. env is the environment code that settings_signing_set and vault_copy_to_keychain take (envName: the name the Client shows). Never the key.",
        schema: || object(&[], json!({ "site": { "type": "string", "pattern": CODE, "description": "Only this site's identities (site key from sites_list); omit for all" } })),
        example: || json!({}),
        seconds: 10,
        run: |a| Box::pin(list_signing(a)),
    });
    add(Spec {
        name: "settings_signing_set",
        cap: SIGNING_EDIT,
        ui: "signing_write_identity",
        description: "Add or change Client request signing (HMAC) for one site × environment (Settings › 请求签名): the signing identity's service name (e.g. the requester id in the receiver's Vault) and, optionally, its key (64 lowercase hex), which Penguin saves in Penguin on this machine. renameFrom renames an existing identity's service. The key is write-only: no tool ever returns it. A new identity needs its key. Use vault_copy_to_keychain to take the key from Vault instead of passing it.",
        schema: || {
            let service = |d: &str| json!({ "type": "string", "minLength": 1, "maxLength": 128, "description": d });
            object(
                &["site", "env", "service"],
                json!({
                    "site": { "type": "string", "pattern": CODE, "description": "Site key from sites_list" },
                    "env": { "type": "string", "pattern": CODE, "description": "Environment code, as settings_signing_list returns env" },
                    "service": service("Signing identity's service (requester id the receiver's Vault knows)"),
                    "renameFrom": service("Existing identity's service to rename to service; omit otherwise"),
                    "key": { "type": "string", "pattern": SIGNING_KEY, "description": "Signing key, 64 lowercase hex; write-only. Omit to keep the saved key" },
                }),
            )
        },
        example: || json!({ "site": "CP", "env": "QAT", "service": "payment" }),
        seconds: 20,
        run: |a| Box::pin(set_signing(a)),
    });
    add(Spec {
        name: "vault_copy_to_keychain",
        cap: VAULT_TO_KEYCHAIN,
        ui: "signing_write_identity",
        description: "Copy one value from Vault into Penguin's own store without it passing through the AI: Penguin reads mount/path itself, the way Vault is read at that site × environment (direct or through the platform), takes `field` (a dot path with [index], e.g. REQUEST_SIGNING.verify.requesters.payment.keys[0]), and saves it as the target. Target kind client_signing: the Client request signing key of a signing identity (service) for target site × env (the source's when omitted). Returns only saved, or the reason it failed.",
        schema: || {
            let place = |d: &str| json!({ "type": "string", "pattern": CODE, "description": d });
            let mut target = object(
                &["kind", "service"],
                json!({
                    "kind": { "type": "string", "enum": ["client_signing"], "description": "What to save: client_signing, a Client request signing key" },
                    "site": place("Target site key; default: the source site"),
                    "env": place("Target environment code; default: the source env"),
                    "service": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Signing identity's service the key belongs to" },
                }),
            );
            target["description"] = json!("Where Penguin saves the value");
            object(
                &["site", "env", "mount", "path", "field", "target"],
                json!({
                    "site": place("Source site key from sites_list (its Vault is read)"),
                    "env": place("Source environment code of that site"),
                    "mount": { "type": "string", "minLength": 1, "maxLength": 128, "description": "Vault KV mount, as vault_mounts lists it" },
                    "path": { "type": "string", "minLength": 1, "maxLength": 1024, "description": "Secret path inside the mount, as vault_list shows it" },
                    "field": { "type": "string", "minLength": 1, "maxLength": 512, "description": "Dot path with [index] to the value, e.g. A.b.keys[0]" },
                    "target": target,
                }),
            )
        },
        example: || json!({ "site": "CP", "env": "QAT", "mount": "secret", "path": "payment/qat", "field": "REQUEST_SIGNING.verify.requesters.payment.keys[0]", "target": { "kind": "client_signing", "service": "payment" } }),
        seconds: 45,
        run: |a| Box::pin(copy_from_vault(a)),
    });
    add(Spec {
        name: "settings_broker_defaults_get",
        cap: BROKER_DEFAULTS_READ,
        ui: "db_get_app_value",
        description: "Settings › Broker › 连接默认值: the tenant, namespace, timeout and TLS verification a new Pulsar connection starts with.",
        schema: empty,
        example: || json!({}),
        seconds: 10,
        run: |_| Box::pin(read(&BROKER_DEFAULTS_READ, "读取 Broker 连接默认值", broker_defaults)),
    });
    add(Spec {
        name: "settings_broker_defaults_set",
        cap: BROKER_DEFAULTS_EDIT,
        ui: "db_set_app_value",
        description: "Change Settings › Broker › 连接默认值 (tenant, namespace, timeoutMs 1000-120000, tlsVerify). Existing connections keep their own settings.",
        schema: || {
            let name = |d: &str| json!({ "type": "string", "minLength": 1, "maxLength": 64, "pattern": "^[A-Za-z0-9_.-]{1,64}$", "description": d });
            object(
                &[],
                json!({
                    "tenant": name("Default Pulsar tenant for new connections (built-in: public)"),
                    "namespace": name("Default Pulsar namespace for new connections (built-in: default)"),
                    "timeoutMs": { "type": "integer", "minimum": 1000, "maximum": 120_000, "description": "Default request timeout, milliseconds (built-in 10000)" },
                    "tlsVerify": { "type": "boolean", "description": "Verify TLS certificates by default (built-in true)" },
                }),
            )
        },
        example: || json!({ "namespace": "default" }),
        seconds: 20,
        run: |a| Box::pin(set_broker_defaults(a)),
    });
    add(Spec {
        name: "settings_sls_display_get",
        cap: SLS_DISPLAY_READ,
        ui: "db_get_app_value",
        description: "日志 › 显示设置: how the log viewer shows logs: wrap (long lines wrap), timeFormat (short: 11月26日 00:30:01, full: 2026-11-26 00:30:01, iso: ISO 8601), json (a JSON value first shown as object or raw text), colour (true: 彩色, levels / HTTP statuses / value kinds coloured, error rows marked red, the histogram split by level; false: 黑白), appLogs (several application logs in one SLS log, e.g. pm2 JSON mode: table, timeline or cards) and hiddenTags (the tags not shown above each log).",
        schema: empty,
        example: || json!({}),
        seconds: 10,
        run: |_| Box::pin(read(&SLS_DISPLAY_READ, "读取日志显示设置", sls_display)),
    });
    add(Spec {
        name: "settings_sls_display_set",
        cap: SLS_DISPLAY_EDIT,
        ui: "db_set_app_value",
        description: "Change 日志 › 显示设置; only the fields given change, and an open log page follows at once. hiddenTags replaces the whole list (read it with settings_sls_display_get first): the source chip is `source`, the topic chip is `topic`, any other is the tag's key such as `__hostname__` (the popover shows them as __source__, __topic__ and __tag__:<key>; those names are taken too).",
        schema: || {
            object(
                &[],
                json!({
                    "wrap": { "type": "boolean", "description": "Wrap long lines; omit to keep" },
                    "timeFormat": { "type": "string", "enum": TIME_FORMATS, "description": "Log time: short (11月26日 00:30:01), full (2026-11-26 00:30:01) or iso (ISO 8601); omit to keep" },
                    "json": { "type": "string", "enum": JSON_VIEWS, "description": "How a value holding JSON is first shown: object (a tree) or raw (its text); omit to keep" },
                    "colour": { "type": "boolean", "description": "true: 彩色 (log levels, HTTP statuses and value kinds coloured, error rows marked, histogram split by level); false: 黑白; omit to keep" },
                    "appLogs": { "type": "string", "enum": APP_LOG_VIEWS, "description": "How several application logs in one SLS log are shown: table (one line each), timeline or cards; omit to keep" },
                    "hiddenTags": {
                        "type": "array",
                        "maxItems": MAX_HIDDEN_TAGS,
                        "items": { "type": "string", "minLength": 1, "maxLength": 128, "description": "A tag not shown: source, topic or a tag key" },
                        "description": "Every tag not shown above each log (replaces the list; [] shows all); omit to keep",
                    },
                }),
            )
        },
        example: || json!({ "timeFormat": "full" }),
        seconds: 20,
        run: |a| Box::pin(set_sls_display(a)),
    });
    add(Spec {
        name: "settings_structure_report_get",
        cap: STRUCTURE_READ,
        ui: "db_get_app_value",
        description: "Vault › 结构对比 (补齐清单): the page's settings: layout (样子: volume 卷册, handoff 交接单, ledger 对账单, doc 文档), base (主站, the site every other site is compared against; null until the owner picks one), aliases (export folder → site, e.g. {\"A\": \"AP\"}) and ignored (不用补 marks {site, service, path?}: keys or whole services the owner said need not be added; read only). Pass base, aliases and ignored to config_structure_report to get the report the owner sees.",
        schema: empty,
        example: || json!({}),
        seconds: 10,
        run: |_| Box::pin(read(&STRUCTURE_READ, "读取结构对比设置", structure_report)),
    });
    add(Spec {
        name: "settings_structure_report_set",
        cap: STRUCTURE_EDIT,
        ui: "db_set_app_value",
        description: "Change Vault › 结构对比's settings; only the fields given change, and an open page follows at once: layout (样子), base (主站, a site of the export) and aliases.set (add or change export folder → site; never removes one). 不用补 marks are the owner's own: never changed here.",
        schema: || {
            let name = |d: &str| json!({ "type": "string", "minLength": 1, "maxLength": 200, "description": d });
            object(
                &[],
                json!({
                    "layout": { "type": "string", "enum": STRUCTURE_LOOKS, "description": "样子: volume (卷册), handoff (交接单), ledger (对账单) or doc (文档); omit to keep" },
                    "base": name("主站: the site every other site is compared against; omit to keep"),
                    "aliases": {
                        "type": "object",
                        "additionalProperties": false,
                        "properties": { "set": { "type": "object", "maxProperties": MAX_ALIASES, "additionalProperties": name("the site this export folder is"), "description": "export folder name → site" } },
                        "description": "add or change folder→site; never removes",
                    },
                }),
            )
        },
        example: || json!({ "layout": "ledger" }),
        seconds: 20,
        run: |a| Box::pin(set_structure_report(a)),
    });
    add(Spec {
        name: "prevent_sleep_get",
        cap: PREVENT_SLEEP_READ,
        ui: "runtime_get_status",
        description: "防止休眠 (prevent sleep): whether Penguin keeps this computer awake now (on), whether this system supports it (supported, macOS only) and the owner's shortcut (shortcut, e.g. ctrl+alt+meta+S for ⌃⌥⌘S; null when cleared).",
        schema: empty,
        example: || json!({}),
        seconds: 10,
        run: |a| Box::pin(prevent_sleep_get(a)),
    });
    add(Spec {
        name: "prevent_sleep_set",
        cap: PREVENT_SLEEP_EDIT,
        ui: "runtime_set_prevent_sleep",
        description: "Turn 防止休眠 (prevent sleep) on or off, as the menu row and the shortcut do: on keeps this computer awake while Penguin runs. The choice is remembered for the next launch and the open page shows it. The shortcut is the owner's (Settings › 键盘快捷键), never changed here.",
        schema: || object(&["on"], json!({ "on": { "type": "boolean", "description": "true keeps this computer awake; false lets it sleep again" } })),
        example: || json!({ "on": false }),
        seconds: 20,
        run: |a| Box::pin(prevent_sleep_set(a)),
    });
    add(Spec {
        name: "network_status",
        cap: NETWORK_READ,
        ui: "sase_gate_status",
        description: "网络检查 (network check): which intranet services Penguin can reach now — each Vault and Argo CD address per site × environment, Jenkins, Grafana, the platform (平台, module platform) and the owner's extra addresses — up, down or checking, why (DNS, timeout, refused) and how fast. A service is down only after 3 failed checks in a row (every 5 s). A Vault / Argo CD / Jenkins / Grafana tool is refused with NETWORK_DOWN only while its own service (the platform, at a site × environment whose Vault / Argo CD goes through it) is down and the user has not pressed 仍然打开 in Penguin for that outage (openedAnyway: true); every other tool works. SLS logs and Pulsar are not checked here. recheck: true makes Penguin check now.",
        schema: || object(&[], json!({ "recheck": { "type": "boolean", "description": "true: Penguin checks every address now (takes up to about 5 s) and answers with that round; omit or false: the latest automatic round (every 5 s)" } })),
        // Never probes in tests.
        example: || json!({}),
        seconds: 20,
        run: |a| Box::pin(network_status(a)),
    });
}

#[cfg(test)]
#[path = "settings_tests.rs"]
mod tests;
