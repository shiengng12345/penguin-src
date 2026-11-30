//! Request signing (HMAC, SPEC v1) for the Client's native gRPC unary calls.
//!
//! A signing identity is two values of an environment: `HMAC_<ALIAS>_SERVICE`
//! (the service name, a plain value) and `HMAC_<ALIAS>_KEY`. The key itself
//! lives only in the OS keychain, service `penguin.client-signing`, account
//! `<environment id>/<variable name lowercased>`; the environment row keeps
//! `KEY_SET_MARKER` in its place. The key crosses IPC once, WebView to Rust, in
//! `signing_write_identity` (the one exception, like the broker connection
//! upsert); nothing ever returns it to the WebView. A key an AI tool sets (`settings_signing_set`, or
//! `vault_copy_to_keychain`, which reads it from Vault in Rust) is handed to the window once, to be written by
//! this same command; it is never read back from the keychain for it. At send, Rust reads it and
//! hands it to the node child on stdin only; the child signs the exact
//! serialized protobuf bytes and sets the three `x-…` headers.
use std::collections::BTreeSet;
use std::sync::Mutex;

use rusqlite::{params, Connection, OptionalExtension};
use zeroize::Zeroizing;

use crate::node_sidecar::SidecarKind;
use crate::rest::keychain::KeychainAdapter;

pub(crate) const KEYCHAIN_SERVICE: &str = "penguin.client-signing";

/// What an environment holds where a key kept in the keychain is. The same
/// text is `SIGNING_KEY_SET` in src/workbench/client/requestSigning.ts (a test
/// checks). It can never pass as a key: it is not 64 hex characters.
pub(crate) const KEY_SET_MARKER: &str = "(set: in this machine's keychain)";

/// Penguin's per-protocol environment lists in app_kv (src/lib/persistence-keys.ts).
pub(crate) const ENVIRONMENT_LISTS: [&str; 3] = [
    "penguin-grpc-web-environments",
    "penguin-grpc-environments",
    "penguin-sdk-environments",
];

/// The keychain accounts this app wrote (no secrets), so a key whose
/// environment row is gone can be removed from the keychain at start.
const ACCOUNTS_INDEX: &str = "client-signing:accounts";
/// Set in the same transaction that scrubs plaintext keys; cleared after VACUUM.
const VACUUM_PENDING: &str = "client-signing:vacuum-pending";

// --- rules (the form's rules in requestSigningForm.ts, and the SPEC's) ------------------

/// SPEC §9 as the Go client checks it: 64 lowercase hex, used as the text itself.
pub(crate) fn valid_signing_key(key: &str) -> bool {
    key.len() == 64 && key.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// A requester id as it travels in a gRPC header: visible ASCII, 1..=128.
pub(crate) fn valid_signing_name(name: &str) -> bool {
    (1..=128).contains(&name.len()) && name.bytes().all(|b| (b'!'..=b'~').contains(&b))
}

/// A service name a new identity may be saved under (validService in the form):
/// a requester id, not a placeholder, with a letter or digit to make an alias of.
pub(crate) fn valid_service(name: &str) -> bool {
    valid_signing_name(name) && !name.contains("{{") && name.bytes().any(|b| b.is_ascii_alphanumeric())
}

/// `HMAC_<ALIAS>_KEY`, or an older setup's `<PREFIX>_HMAC_KEY` (case-insensitive).
pub(crate) fn is_key_variable(name: &str) -> bool {
    if name.is_empty() || name.len() > 128 || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_') {
        return false;
    }
    let lower = name.to_ascii_lowercase();
    let alias = lower.strip_prefix("hmac_").and_then(|rest| rest.strip_suffix("_key"));
    let prefix = lower.strip_suffix("_hmac_key");
    alias.is_some_and(|alias| !alias.is_empty()) || prefix.is_some_and(|prefix| !prefix.is_empty())
}

fn valid_env_id(id: &str) -> bool {
    (1..=128).contains(&id.len()) && id.bytes().all(|b| (b'!'..=b'~').contains(&b) && b != b'/')
}

/// `<environment id>/<variable lowercased>`.
pub(crate) fn account(env_id: &str, variable: &str) -> Result<String, String> {
    if !valid_env_id(env_id) {
        return Err("signing key: the environment id is not valid".into());
    }
    if !is_key_variable(variable) {
        return Err(format!("signing key: {variable} is not a signing key variable (HMAC_<NAME>_KEY)"));
    }
    Ok(format!("{env_id}/{}", variable.to_ascii_lowercase()))
}

// --- the key store ----------------------------------------------------------------------

/// Writes, then reads back and compares: a key is only "saved" once the store returns it.
fn save_verified(keychain: &dyn KeychainAdapter, account: &str, key: &str) -> Result<(), String> {
    keychain.save(KEYCHAIN_SERVICE, account, key)?;
    let stored = keychain.get(KEYCHAIN_SERVICE, account)?.map(Zeroizing::new);
    if stored.as_deref().map(String::as_str) != Some(key) {
        return Err("the keychain did not return the key just written; nothing was saved".into());
    }
    Ok(())
}

fn index_lock() -> std::sync::MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn read_index(conn: &Connection) -> Result<BTreeSet<String>, String> {
    let raw: Option<String> = conn
        .query_row("SELECT value FROM app_kv WHERE key = ?1", params![ACCOUNTS_INDEX], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    Ok(raw.and_then(|raw| serde_json::from_str(&raw).ok()).unwrap_or_default())
}

fn write_index(conn: &Connection, index: &BTreeSet<String>) -> Result<(), String> {
    let raw = serde_json::to_string(index).map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO app_kv (key, value, updated_at) VALUES (?1, ?2, 0) \
         ON CONFLICT(key) DO UPDATE SET value = excluded.value",
        params![ACCOUNTS_INDEX, raw],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

fn change_index(conn: &Connection, add: &[String], remove: &[String]) -> Result<(), String> {
    let _guard = index_lock();
    let mut index = read_index(conn)?;
    index.extend(add.iter().cloned());
    for account in remove {
        index.remove(account);
    }
    write_index(conn, &index)
}

/// One key to keep: its variable, `HMAC_<ALIAS>_KEY`, and the key. Wiped when dropped.
#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct KeyEntry {
    pub variable: String,
    pub key: String,
}

impl Drop for KeyEntry {
    fn drop(&mut self) {
        zeroize::Zeroize::zeroize(&mut self.key);
    }
}

// Never derive Debug: it would print the key.
impl std::fmt::Debug for KeyEntry {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("KeyEntry").field("variable", &self.variable).field("key", &"[REDACTED]").finish()
    }
}

/// The identity write: one or more keys, each kept for every environment given.
#[derive(serde::Deserialize, Debug)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct WriteIdentity {
    /// Every stored environment (one per protocol list) that holds this environment.
    pub env_ids: Vec<String>,
    /// The service name, checked here; the WebView keeps it as a plain value.
    pub service: Option<String>,
    pub keys: Vec<KeyEntry>,
}

/// Writes every key for every environment, or none: what the keychain held before is read first, and a write
/// that fails puts every account it already touched back as it was (a new one is removed again). The accounts
/// are indexed before anything is written, so a key this leaves behind (a crash, a restore that failed) is
/// still found and swept at the next start when no environment refers to it.
pub(crate) fn write_identity(conn: &Connection, keychain: &dyn KeychainAdapter, request: WriteIdentity) -> Result<(), String> {
    let WriteIdentity { env_ids, service, keys } = request;
    if env_ids.is_empty() {
        return Err("signing key: no environment to keep it for".into());
    }
    if keys.is_empty() {
        return Err("signing key: no key to keep".into());
    }
    if let Some(service) = &service {
        if !valid_service(service) {
            return Err("the service name must be the name in the receiver's Vault: visible ASCII, no spaces before, after or inside".into());
        }
    }
    if keys.iter().any(|entry| !valid_signing_key(&entry.key)) {
        return Err("the signing key must be 64 lowercase hex characters".into());
    }
    let mut writes: Vec<(String, &str)> = Vec::new();
    for entry in &keys {
        for id in &env_ids {
            writes.push((account(id, &entry.variable)?, entry.key.as_str()));
        }
    }
    let previous = writes
        .iter()
        .map(|(account, _)| keychain.get(KEYCHAIN_SERVICE, account).map(|value| value.map(Zeroizing::new)))
        .collect::<Result<Vec<_>, _>>()?;
    let accounts: Vec<String> = writes.iter().map(|(account, _)| account.clone()).collect();
    change_index(conn, &accounts, &[])?;
    for (done, (account, key)) in writes.iter().enumerate() {
        if let Err(error) = save_verified(keychain, account, key) {
            let mut removed = Vec::new();
            let mut not_restored = 0;
            for ((account, _), before) in writes[..=done].iter().zip(&previous) {
                let restored = match before {
                    Some(value) => keychain.save(KEYCHAIN_SERVICE, account, value),
                    None => keychain.delete(KEYCHAIN_SERVICE, account).map(|()| removed.push(account.clone())),
                };
                not_restored += usize::from(restored.is_err());
            }
            // Accounts that held nothing before and were removed again leave the index too.
            let _ = change_index(conn, &[], &removed);
            return Err(if not_restored == 0 {
                error
            } else {
                format!("{error}; {not_restored} key(s) already written could not be put back as they were")
            });
        }
    }
    Ok(())
}

/// 导入全部设置 replaces the signing keys: each indexed account but `keep` leaves the keychain and the index.
pub(crate) fn forget_keys_except(conn: &Connection, keychain: &dyn KeychainAdapter, keep: &BTreeSet<String>) -> Result<(), String> {
    let accounts: Vec<String> = read_index(conn)?.into_iter().filter(|account| !keep.contains(account)).collect();
    for account in &accounts {
        keychain.delete(KEYCHAIN_SERVICE, account)?;
    }
    change_index(conn, &[], &accounts)
}

pub(crate) fn key_status(keychain: &dyn KeychainAdapter, env_id: &str, variable: &str) -> Result<bool, String> {
    let account = account(env_id, variable)?;
    Ok(keychain.get(KEYCHAIN_SERVICE, &account)?.map(Zeroizing::new).is_some())
}

pub(crate) fn delete_key(conn: &Connection, keychain: &dyn KeychainAdapter, env_id: &str, variable: &str) -> Result<(), String> {
    let account = account(env_id, variable)?;
    keychain.delete(KEYCHAIN_SERVICE, &account)?;
    change_index(conn, &[], &[account])
}

#[tauri::command]
pub(crate) fn signing_write_identity(request: WriteIdentity) -> Result<(), String> {
    let conn = crate::db::open_product_db_shared()?;
    write_identity(&conn, crate::rest::keychain::active_adapter(), request)?;
    crate::settings_transfer::credentials_changed();
    Ok(())
}

#[tauri::command]
pub(crate) fn signing_key_status(env_id: String, variable: String) -> Result<bool, String> {
    key_status(crate::rest::keychain::active_adapter(), &env_id, &variable)
}

/// The stored key itself, for the pages that show it (the owner's decision of 2026-11-24). UI only: no AI
/// tool reads a key back.
#[tauri::command]
pub(crate) fn signing_key_value(env_id: String, variable: String) -> Result<Option<String>, String> {
    let account = account(&env_id, &variable)?;
    crate::rest::keychain::active_adapter().get(KEYCHAIN_SERVICE, &account)
}

#[tauri::command]
pub(crate) fn signing_delete(env_id: String, variable: String) -> Result<(), String> {
    let conn = crate::db::open_product_db_shared()?;
    delete_key(&conn, crate::rest::keychain::active_adapter(), &env_id, &variable)?;
    crate::settings_transfer::credentials_changed();
    Ok(())
}

// --- signing at send --------------------------------------------------------------------

/// What the WebView sends with a signed native gRPC call: names only, never the key.
#[derive(serde::Deserialize, Debug, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct SigningRef {
    /// The service name, resolved in the selected environment.
    pub service: String,
    /// The stored environment whose value of `variable` is the keychain marker; none when no environment defines it.
    pub env_id: Option<String>,
    /// The key's variable; none when the request names no variable.
    pub variable: Option<String>,
}

const NOT_GRPC: &str = "request signing works with native gRPC only: turn HMAC off or change the protocol; nothing was sent";

/// The sidecar's input: unchanged without signing, with `signing: {requesterId, key}`
/// put in for a signed call. Every refusal says why and that nothing was sent.
pub(crate) fn sidecar_input(
    kind: SidecarKind,
    input: String,
    signing: Option<&SigningRef>,
    keychain: &dyn KeychainAdapter,
) -> Result<String, String> {
    let parsed: serde_json::Value =
        serde_json::from_str(&input).map_err(|error| format!("node sidecar input is not JSON: {error}"))?;
    // A key only ever comes from the keychain, never from the WebView.
    if parsed.get("signing").is_some() {
        return Err("a signing key cannot be sent with the request; it is read from this machine's keychain; nothing was sent".into());
    }
    let Some(signing) = signing else {
        return Ok(input);
    };
    if kind != SidecarKind::GrpcNative {
        return Err(NOT_GRPC.into());
    }
    if !parsed.is_object() {
        return Err("node sidecar input is not a JSON object".into());
    }
    let service = signing.service.as_str();
    if service.trim().is_empty() {
        return Err("HMAC is on: enter the service name; nothing was sent".into());
    }
    if service.contains("{{") {
        return Err("HMAC is on but this environment does not define the service name's variable; nothing was sent".into());
    }
    if !valid_signing_name(service) {
        return Err("the service name must be the name in the receiver's Vault: visible ASCII, no spaces before, after or inside; nothing was sent".into());
    }
    let Some(variable) = signing.variable.as_deref() else {
        return Err("HMAC is on: choose the signing key's variable; nothing was sent".into());
    };
    let Some(env_id) = signing.env_id.as_deref() else {
        return Err("HMAC is on but this environment does not define the signing key's variable; nothing was sent".into());
    };
    let account = account(env_id, variable)?;
    let key = match keychain.get(KEYCHAIN_SERVICE, &account) {
        Ok(Some(key)) => Zeroizing::new(key),
        Ok(None) => {
            return Err("HMAC is on but this machine's keychain holds no signing key for this environment: set the key again in the HMAC form; nothing was sent".into())
        }
        Err(error) => return Err(format!("the signing key could not be read from this machine's keychain ({error}); nothing was sent")),
    };
    if !valid_signing_key(&key) {
        return Err("the signing key must be 64 lowercase hex characters; nothing was sent".into());
    }
    // The address, headers and body are sent and kept: the key must not be among them.
    if input.contains(key.as_str()) || service.contains(key.as_str()) {
        return Err("the signing key's value is also in this request's address, headers or body: take it out; nothing was sent".into());
    }
    let requester = serde_json::to_string(service).map_err(|e| e.to_string())?;
    // Spliced as text, so the key is not copied into serde values. The key is
    // lowercase hex (checked above), so it needs no escaping.
    let rest = input.trim_start().strip_prefix('{').ok_or("node sidecar input is not a JSON object")?;
    let separator = if rest.trim_start().starts_with('}') { "" } else { "," };
    Ok(format!("{{\"signing\":{{\"requesterId\":{requester},\"key\":\"{}\"}}{separator}{rest}", key.as_str()))
}

// --- migration of plaintext keys --------------------------------------------------------

#[derive(Debug, Default, PartialEq, Eq)]
pub(crate) struct MigrationReport {
    /// Keys moved into the keychain this run.
    pub moved: usize,
    /// Keychain entries removed because no environment row refers to them any more.
    pub swept: usize,
    pub vacuumed: bool,
}

struct Found {
    list: &'static str,
    raw: String,
    rewritten: String,
    accounts: Vec<String>,
}

fn text<'a>(value: &'a serde_json::Value, field: &str) -> Option<&'a str> {
    value.get(field).and_then(serde_json::Value::as_str)
}

fn read_list(conn: &Connection, list: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM app_kv WHERE key = ?1", params![list], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

/// Every plaintext key of one list into the keychain (indexed, written and read
/// back), and the list as it reads with markers in their place. The first key
/// that cannot be moved fails the whole list: it is not rewritten this run.
/// An environment with no id has no account to keep its key under: its key
/// stays where it is and is named in `skipped` (list and variable, never a value).
fn move_list(conn: &Connection, keychain: &dyn KeychainAdapter, list: &'static str, skipped: &mut Vec<String>) -> Result<Option<Found>, String> {
    let Some(raw) = read_list(conn, list)? else { return Ok(None) };
    let Ok(mut environments) = serde_json::from_str::<serde_json::Value>(&raw) else { return Ok(None) };
    let mut accounts = Vec::new();
    for environment in environments.as_array_mut().into_iter().flatten() {
        let env_id = text(environment, "id").map(str::to_owned);
        let Some(variables) = environment.get_mut("variables").and_then(serde_json::Value::as_array_mut) else { continue };
        for variable in variables {
            let (Some(name), Some(value)) = (text(variable, "key"), text(variable, "value")) else { continue };
            if !is_key_variable(name) || value.is_empty() || value == KEY_SET_MARKER {
                continue;
            }
            let Some(env_id) = env_id.as_deref() else {
                skipped.push(format!("{list}: an environment with no id holds {name} as plain text; it was left where it is"));
                continue;
            };
            let account = account(env_id, name).map_err(|error| format!("{list}: {error}; plaintext kept"))?;
            // Indexed before it is written: a key left behind by a failure here is swept once nothing refers to it.
            change_index(conn, std::slice::from_ref(&account), &[]).map_err(|error| format!("{list}: {error}; plaintext kept"))?;
            save_verified(keychain, &account, value).map_err(|error| format!("{list}: {error}; plaintext kept"))?;
            variable["value"] = serde_json::Value::String(KEY_SET_MARKER.into());
            accounts.push(account);
        }
    }
    if accounts.is_empty() {
        return Ok(None);
    }
    let rewritten = serde_json::to_string(&environments).map_err(|e| e.to_string())?;
    Ok(Some(Found { list, raw, rewritten, accounts }))
}

/// The accounts that environment rows still refer to (a marker under that id and name).
fn referenced_accounts(conn: &Connection) -> Result<Option<BTreeSet<String>>, String> {
    let mut referenced = BTreeSet::new();
    for list in ENVIRONMENT_LISTS {
        let Some(raw) = read_list(conn, list)? else { continue };
        // An unreadable list could hold markers: sweep nothing rather than guess.
        let Ok(environments) = serde_json::from_str::<serde_json::Value>(&raw) else { return Ok(None) };
        for environment in environments.as_array().into_iter().flatten() {
            let Some(env_id) = text(environment, "id") else { continue };
            for variable in environment.get("variables").and_then(serde_json::Value::as_array).into_iter().flatten() {
                if let (Some(name), Some(KEY_SET_MARKER)) = (text(variable, "key"), text(variable, "value")) {
                    if let Ok(account) = account(env_id, name) {
                        referenced.insert(account);
                    }
                }
            }
        }
    }
    Ok(Some(referenced))
}

/// Moves every plaintext `HMAC_*_KEY` value of the environment lists into the
/// keychain. Order per list: write each key, read it back, and only then
/// replace the plaintext with the marker, in one transaction with
/// `secure_delete` on; then VACUUM so no freed page keeps the old text.
/// Idempotent, and safe to interrupt anywhere: a rerun rewrites the same
/// keychain entries, scrubs what is still there, and finishes a pending VACUUM.
/// A list that changed while its keys were being written is left for the next run.
/// Each list stands alone: one that cannot be moved keeps its plaintext, while
/// the others are still scrubbed, the sweep and a pending VACUUM still run, and
/// every problem is returned together at the end (names only, never a value).
pub(crate) fn migrate_plaintext_keys(conn: &Connection, keychain: &dyn KeychainAdapter) -> Result<MigrationReport, String> {
    let mut report = MigrationReport::default();
    let mut problems = Vec::new();
    let mut found = Vec::new();
    for list in ENVIRONMENT_LISTS {
        match move_list(conn, keychain, list, &mut problems) {
            Ok(Some(list_found)) => found.push(list_found),
            Ok(None) => {}
            Err(error) => problems.push(error),
        }
    }
    if !found.is_empty() {
        conn.execute_batch("PRAGMA secure_delete = ON;").map_err(|e| e.to_string())?;
        let _guard = index_lock();
        conn.execute_batch("BEGIN IMMEDIATE;").map_err(|e| e.to_string())?;
        let scrub = (|| -> Result<usize, String> {
            let mut index = read_index(conn)?;
            let mut moved = 0;
            for list in &found {
                if read_list(conn, list.list)?.as_deref() != Some(list.raw.as_str()) {
                    continue;
                }
                conn.execute("UPDATE app_kv SET value = ?2 WHERE key = ?1", params![list.list, list.rewritten])
                    .map_err(|e| e.to_string())?;
                index.extend(list.accounts.iter().cloned());
                moved += list.accounts.len();
            }
            write_index(conn, &index)?;
            conn.execute(
                "INSERT INTO app_kv (key, value, updated_at) VALUES (?1, '1', 0) ON CONFLICT(key) DO UPDATE SET value = '1'",
                params![VACUUM_PENDING],
            )
            .map_err(|e| e.to_string())?;
            Ok(moved)
        })();
        match scrub {
            Ok(moved) => {
                conn.execute_batch("COMMIT;").map_err(|e| e.to_string())?;
                report.moved = moved;
            }
            Err(error) => {
                let _ = conn.execute_batch("ROLLBACK;");
                problems.push(error);
            }
        }
    }
    report.swept = sweep_unreferenced(conn, keychain)?;
    let pending: Option<String> = conn
        .query_row("SELECT value FROM app_kv WHERE key = ?1", params![VACUUM_PENDING], |row| row.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if pending.is_some() {
        conn.execute_batch("VACUUM;").map_err(|e| e.to_string())?;
        let _: i64 = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |row| row.get(0)).map_err(|e| e.to_string())?;
        conn.execute("DELETE FROM app_kv WHERE key = ?1", params![VACUUM_PENDING]).map_err(|e| e.to_string())?;
        report.vacuumed = true;
    }
    if problems.is_empty() {
        Ok(report)
    } else {
        Err(problems.join("; "))
    }
}

/// Removes keychain entries this app wrote whose environment row no longer refers to them
/// (the environment or the variable was deleted, also from Penguin's own environment manager).
fn sweep_unreferenced(conn: &Connection, keychain: &dyn KeychainAdapter) -> Result<usize, String> {
    let _guard = index_lock();
    let Some(referenced) = referenced_accounts(conn)? else { return Ok(0) };
    let index = read_index(conn)?;
    let mut kept = BTreeSet::new();
    let mut swept = 0;
    for account in index {
        if referenced.contains(&account) {
            kept.insert(account);
        } else if keychain.delete(KEYCHAIN_SERVICE, &account).is_ok() {
            swept += 1;
        } else {
            kept.insert(account);
        }
    }
    write_index(conn, &kept)?;
    Ok(swept)
}

/// At app start, before the WebView reads any environment: a failure keeps
/// the plaintext and is retried at the next start.
pub(crate) fn migrate_at_start() {
    let result = crate::startup::task("client_signing_migration", || {
        let conn = crate::db::open_product_db_shared()?;
        migrate_plaintext_keys(&conn, crate::rest::keychain::active_adapter())
    });
    // The messages name lists, environment ids and variables, never a value.
    if let Err(error) = result {
        crate::db::record_be_error_log("error", "client-signing", "Signing keys could not be moved into the keychain; they stay where they were and are retried at the next start.", Some(&error));
    }
}

#[cfg(test)]
#[path = "client_signing_tests.rs"]
mod tests;
