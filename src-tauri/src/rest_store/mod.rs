//! The REST page's projects, environments, collections, saved requests, variables and history, in the
//! product SQLite (`rest_store_items`). The page (the Tauri commands below) and the AI tools
//! (`ai_bridge::tools::rest`) read and write the same rows. Cookies stay in `rest_cookies`
//! (`rest::cookie_store`) and secrets in the keychain; an item only ever holds a keychain handle id.
//!
//! Each item is kept as the JSON the page wrote, so no field the page adds (a REST environment's
//! `site`, say) is ever dropped. Before this store the page kept six JSON lists in `app_kv`; the
//! first open copies them here once (`migrate`), after a backup file, and leaves `app_kv` untouched.
use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::Deserialize;
use serde_json::{json, Map, Value};

pub(crate) mod curl;
#[cfg(test)]
mod tests;

/// Each kind and the `app_kv` key the page kept it under before (src/components/rest/rest-storage.ts, rest-history.ts).
/// `drafts` (unsaved requests: a pasted curl or URL) and `tabs` (the open request tabs, `{ id, pinned? }` in their
/// order) are newer than `app_kv`: their keys are never there.
pub(crate) const KINDS: [(&str, &str); 8] = [
    ("projects", "penguin-rest-projects"),
    ("environments", "penguin-rest-environments"),
    ("collections", "penguin-rest-collections"),
    ("requests", "penguin-rest-requests"),
    ("variables", "penguin-rest-env-vars"),
    ("history", "penguin-rest-history"),
    ("drafts", "penguin-rest-drafts"),
    ("tabs", "penguin-rest-tabs"),
];
/// Set (in `app_kv`) once the lists above are copied in: when, how many of each, and the backup file.
pub(crate) const MIGRATED_KEY: &str = "penguin-rest-store-migrated";
const MAX_ID: usize = 200;
/// A saved request's body can be a large binary payload; anything past this is not a REST request.
const MAX_ITEM_BYTES: usize = 10 * 1024 * 1024;
const MAX_CHANGE_ITEMS: usize = 20_000;
pub(crate) const CHANGED_EVENT: &str = "rest-store-changed";

const SCHEMA: &str = r#"
    CREATE TABLE IF NOT EXISTS rest_store_items (
        kind TEXT NOT NULL,
        id TEXT NOT NULL,
        position INTEGER NOT NULL,
        data_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (kind, id)
    );
"#;

fn err(e: impl ToString) -> String {
    e.to_string()
}

pub(crate) fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as i64
}

/// An id shaped like the page's own (`proj_<ms>_<6 chars>`).
pub(crate) fn new_id(prefix: &str) -> String {
    format!("{prefix}_{}_{}", now_ms(), &uuid::Uuid::new_v4().simple().to_string()[..6])
}

/// The product database, with this store's table and the one-time copy done.
pub(crate) fn open() -> Result<Connection, String> {
    let mut conn = crate::db::open_product_db_shared()?;
    prepare(&mut conn)?;
    Ok(conn)
}

pub(crate) fn prepare(conn: &mut Connection) -> Result<(), String> {
    conn.execute_batch(SCHEMA).map_err(err)?;
    migrate(conn)
}

fn app_value(conn: &Connection, key: &str) -> Result<Option<String>, String> {
    conn.query_row("SELECT value FROM app_kv WHERE key = ?1", [key], |row| row.get(0)).optional().map_err(err)
}

/// Copies the page's `app_kv` lists in, once. A backup file of the raw lists is written first (no
/// backup, no copy); the `app_kv` rows are never changed. An unreadable list (the page showed it as
/// empty) is in the backup only. Runs under the write lock, so two first opens copy once.
fn migrate(conn: &mut Connection) -> Result<(), String> {
    if app_value(conn, MIGRATED_KEY)?.is_some() {
        return Ok(());
    }
    let path = conn.path().map(PathBuf::from);
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
    if app_value(&tx, MIGRATED_KEY)?.is_some() {
        return Ok(());
    }
    let mut legacy = Map::new();
    for (_, key) in KINDS {
        if let Some(raw) = app_value(&tx, key)? {
            legacy.insert(key.into(), Value::String(raw));
        }
    }
    let backup = match (&path, legacy.is_empty()) {
        (_, true) => None,
        (Some(db), false) => Some(write_backup(db, &legacy)?),
        (None, false) => return Err("REST store: no database file to back up next to".into()),
    };
    let mut counts = Map::new();
    for (kind, key) in KINDS {
        let Some(raw) = legacy.get(key).and_then(Value::as_str) else { continue };
        let items = serde_json::from_str::<Vec<Value>>(raw).unwrap_or_default();
        let mut copied = 0;
        for (index, mut item) in items.into_iter().enumerate() {
            let Some(map) = item.as_object_mut() else { continue };
            let id = match map.get("id").and_then(Value::as_str).filter(|id| valid_id(id)) {
                Some(id) => id.to_owned(),
                None => {
                    let id = format!("legacy_{kind}_{index}");
                    map.insert("id".into(), Value::String(id.clone()));
                    id
                }
            };
            insert_new(&tx, kind, &id, &mut item)?;
            copied += 1;
        }
        counts.insert(kind.into(), json!(copied));
    }
    let record = json!({ "at": now_ms(), "backup": backup, "counts": counts });
    tx.execute(
        "INSERT INTO app_kv (key, value, updated_at) VALUES (?1, ?2, ?3)",
        params![MIGRATED_KEY, record.to_string(), now_ms()],
    )
    .map_err(err)?;
    tx.commit().map_err(err)
}

/// `<database folder>/backups/rest-storage-<ms>.json`, readable by the owner only.
fn write_backup(db: &Path, legacy: &Map<String, Value>) -> Result<String, String> {
    use std::io::Write;
    let dir = db.parent().ok_or("REST store: database has no folder")?.join("backups");
    std::fs::create_dir_all(&dir).map_err(err)?;
    let file = dir.join(format!("rest-storage-{}-{}.json", now_ms(), &uuid::Uuid::new_v4().simple().to_string()[..6]));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut out = options.open(&file).map_err(err)?;
    out.write_all(Value::Object(legacy.clone()).to_string().as_bytes()).map_err(err)?;
    out.sync_all().map_err(err)?;
    Ok(file.to_string_lossy().into_owned())
}

fn valid_id(id: &str) -> bool {
    !id.trim().is_empty() && id.len() <= MAX_ID
}

/// Adds an item at the end of its kind. An id already taken (a duplicate in an old list) gets a suffix
/// rather than overwrite the other one.
fn insert_new(conn: &Connection, kind: &str, id: &str, item: &mut Value) -> Result<String, String> {
    let mut id = id.to_owned();
    for attempt in 0.. {
        if attempt > 0 {
            id = format!("{}~{attempt}", item["id"].as_str().unwrap_or("item"));
            item["id"] = Value::String(id.clone());
        }
        let added = conn
            .execute(
                "INSERT OR IGNORE INTO rest_store_items (kind, id, position, data_json, updated_at)
                 VALUES (?1, ?2, COALESCE((SELECT MAX(position) FROM rest_store_items WHERE kind = ?1), -1) + 1, ?3, ?4)",
                params![kind, id, item.to_string(), now_ms()],
            )
            .map_err(err)?;
        if added == 1 {
            break;
        }
    }
    Ok(id)
}

fn known_kind(kind: &str) -> Result<(), String> {
    if KINDS.iter().any(|(k, _)| *k == kind) {
        Ok(())
    } else {
        Err(format!("unknown REST store kind {kind}"))
    }
}

/// Every kind's items, in the page's order (history newest first).
pub(crate) fn load_all(conn: &Connection) -> Result<Value, String> {
    let mut out = Map::new();
    for (kind, _) in KINDS {
        out.insert(kind.into(), Value::Array(list(conn, kind)?));
    }
    Ok(Value::Object(out))
}

pub(crate) fn list(conn: &Connection, kind: &str) -> Result<Vec<Value>, String> {
    known_kind(kind)?;
    let order = if kind == "history" { "json_extract(data_json, '$.timestamp') DESC, position DESC" } else { "position" };
    let mut stmt = conn.prepare(&format!("SELECT data_json FROM rest_store_items WHERE kind = ?1 ORDER BY {order}")).map_err(err)?;
    let rows = stmt.query_map([kind], |row| row.get::<_, String>(0)).map_err(err)?;
    rows.map(|raw| raw.map_err(err).and_then(|raw| serde_json::from_str(&raw).map_err(err))).collect()
}

pub(crate) fn get(conn: &Connection, kind: &str, id: &str) -> Result<Option<Value>, String> {
    let raw: Option<String> = conn
        .query_row("SELECT data_json FROM rest_store_items WHERE kind = ?1 AND id = ?2", params![kind, id], |row| row.get(0))
        .optional()
        .map_err(err)?;
    raw.map(|raw| serde_json::from_str(&raw).map_err(err)).transpose()
}

/// One kind's writes: whole items to add or replace (by `id`, keeping their place) and ids to delete.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(crate) struct Change {
    pub kind: String,
    #[serde(default)]
    pub upserts: Vec<Value>,
    #[serde(default)]
    pub deletes: Vec<String>,
}

/// Applies the changes in one transaction. Deleting a project, environment or collection takes what
/// hangs off it exactly as the page's own delete does: a project its environments and collections,
/// an environment its variables (its collections stay, detached), a collection its requests,
/// variables and cookies.
pub(crate) fn apply(conn: &mut Connection, changes: &[Change]) -> Result<(), String> {
    for change in changes {
        known_kind(&change.kind)?;
        if change.upserts.len() + change.deletes.len() > MAX_CHANGE_ITEMS {
            return Err(format!("too many REST {} changes at once", change.kind));
        }
    }
    // History never holds a handle: only other writes can drop a secret or (with a collection) its cookies.
    let watched = changes.iter().any(|c| c.kind != "history" && !(c.upserts.is_empty() && c.deletes.is_empty()));
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
    let before = if watched { Some((referenced_handles(&tx)?, cookie_count(&tx)?)) } else { None };
    for change in changes {
        for item in &change.upserts {
            upsert(&tx, &change.kind, item)?;
        }
        for id in &change.deletes {
            delete(&tx, &change.kind, id)?;
        }
    }
    let dropped = match before {
        Some((handles, cookies)) => !handles.is_subset(&referenced_handles(&tx)?) || cookie_count(&tx)? < cookies,
        None => false,
    };
    tx.commit().map_err(err)?;
    if dropped {
        // A secret no item refers to any more, or a deleted collection's cookies: the import backups must not keep them.
        crate::settings_transfer::credentials_changed();
    }
    Ok(())
}

/// `*HandleId` fields anywhere in an item: the keychain handles it refers to.
pub(crate) fn handles_in(value: &Value, out: &mut BTreeSet<String>) {
    match value {
        Value::Object(map) => {
            for (key, inner) in map {
                match inner.as_str() {
                    Some(handle) if key.ends_with("HandleId") && !handle.is_empty() => {
                        out.insert(handle.to_owned());
                    }
                    _ => handles_in(inner, out),
                }
            }
        }
        Value::Array(items) => items.iter().for_each(|item| handles_in(item, out)),
        _ => {}
    }
}

/// Every keychain handle the items (not history) refer to.
pub(crate) fn referenced_handles(conn: &Connection) -> Result<BTreeSet<String>, String> {
    let mut stmt = conn.prepare("SELECT data_json FROM rest_store_items WHERE kind <> 'history' AND data_json LIKE '%HandleId%'").map_err(err)?;
    let rows = stmt.query_map([], |row| row.get::<_, String>(0)).map_err(err)?;
    let mut out = BTreeSet::new();
    for raw in rows {
        handles_in(&serde_json::from_str(&raw.map_err(err)?).map_err(err)?, &mut out);
    }
    Ok(out)
}

fn cookie_count(conn: &Connection) -> Result<i64, String> {
    conn.query_row("SELECT COUNT(*) FROM rest_cookies", [], |row| row.get(0)).map_err(err)
}

fn upsert(conn: &Connection, kind: &str, item: &Value) -> Result<(), String> {
    let id = item.get("id").and_then(Value::as_str).filter(|id| valid_id(id)).ok_or_else(|| format!("a REST {kind} item needs an id"))?;
    if !item.is_object() {
        return Err(format!("a REST {kind} item must be an object"));
    }
    let data = item.to_string();
    if data.len() > MAX_ITEM_BYTES {
        return Err(format!("REST {kind} item {id} is over {MAX_ITEM_BYTES} bytes"));
    }
    conn.execute(
        "INSERT INTO rest_store_items (kind, id, position, data_json, updated_at)
         VALUES (?1, ?2, COALESCE((SELECT MAX(position) FROM rest_store_items WHERE kind = ?1), -1) + 1, ?3, ?4)
         ON CONFLICT(kind, id) DO UPDATE SET data_json = excluded.data_json, updated_at = excluded.updated_at",
        params![kind, id, data, now_ms()],
    )
    .map_err(err)?;
    Ok(())
}

fn ids_where(conn: &Connection, kind: &str, field: &str, value: &str) -> Result<Vec<String>, String> {
    let mut stmt = conn
        .prepare(&format!("SELECT id FROM rest_store_items WHERE kind = ?1 AND json_extract(data_json, '$.{field}') = ?2"))
        .map_err(err)?;
    let rows = stmt.query_map(params![kind, value], |row| row.get::<_, String>(0)).map_err(err)?;
    rows.collect::<rusqlite::Result<_>>().map_err(err)
}

pub(crate) fn delete(conn: &Connection, kind: &str, id: &str) -> Result<(), String> {
    conn.execute("DELETE FROM rest_store_items WHERE kind = ?1 AND id = ?2", params![kind, id]).map_err(err)?;
    let drop_vars = |scope_id: &str| conn.execute("DELETE FROM rest_store_items WHERE kind = 'variables' AND json_extract(data_json, '$.scopeId') = ?1", [scope_id]).map_err(err);
    match kind {
        "projects" => {
            for env in ids_where(conn, "environments", "projectId", id)? {
                conn.execute("DELETE FROM rest_store_items WHERE kind = 'environments' AND id = ?1", [&env]).map_err(err)?;
                drop_vars(&env)?;
            }
            for collection in ids_where(conn, "collections", "projectId", id)? {
                delete(conn, "collections", &collection)?;
            }
        }
        "environments" => {
            conn.execute(
                "UPDATE rest_store_items SET data_json = json_set(data_json, '$.envId', json('null')), updated_at = ?2
                 WHERE kind = 'collections' AND json_extract(data_json, '$.envId') = ?1",
                params![id, now_ms()],
            )
            .map_err(err)?;
            drop_vars(id)?;
        }
        "collections" => {
            conn.execute("DELETE FROM rest_store_items WHERE kind IN ('requests', 'drafts') AND json_extract(data_json, '$.collectionId') = ?1", [id]).map_err(err)?;
            drop_vars(id)?;
            conn.execute("DELETE FROM rest_cookies WHERE collection_id = ?1", [id]).map_err(err)?;
        }
        _ => {}
    }
    Ok(())
}

/// Discards an unsaved request (the owner, on the page; no AI tool does this): the draft goes, and so do the secrets
/// only it referred to (a pasted curl's credential), so none is left behind. A secret another item still uses stays.
/// Returns the handles removed.
pub(crate) fn discard_draft(conn: &mut Connection, id: &str, keychain: &dyn crate::rest::keychain::KeychainAdapter) -> Result<Vec<String>, String> {
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(err)?;
    let Some(draft) = get(&tx, "drafts", id)? else { return Ok(Vec::new()) };
    let mut held = BTreeSet::new();
    handles_in(&draft, &mut held);
    delete(&tx, "drafts", id)?;
    let still = referenced_handles(&tx)?;
    let gone: Vec<String> = held.difference(&still).cloned().collect();
    // The secrets first: one that cannot be removed keeps the draft, so 放弃 can be tried again (no orphan secret).
    for handle in &gone {
        keychain.delete(crate::rest::commands::KEYCHAIN_SERVICE, handle)?;
    }
    tx.commit().map_err(err)?;
    if !gone.is_empty() {
        crate::settings_transfer::credentials_changed();
    }
    Ok(gone)
}

/// The page's 「放弃」 of an unsaved request.
#[tauri::command]
pub(crate) async fn rest_draft_discard(id: String) -> Result<Vec<String>, String> {
    blocking(move || discard_draft(&mut open()?, &id, crate::rest::keychain::active_adapter())).await
}

/// The app handle, kept from the page's first load, so a change made by the AI reaches the page.
static APP: OnceLock<tauri::AppHandle> = OnceLock::new();

/// Tells the page to read the store again (after the AI changed it).
pub(crate) fn notify_changed() {
    use tauri::Emitter;
    if let Some(app) = APP.get() {
        let _ = app.emit(CHANGED_EVENT, ());
    }
}

async fn blocking<T: Send + 'static>(f: impl FnOnce() -> Result<T, String> + Send + 'static) -> Result<T, String> {
    tauri::async_runtime::spawn_blocking(f).await.map_err(err)?
}

/// Everything the REST page shows: `{projects, environments, collections, requests, variables, history}`.
#[tauri::command]
pub(crate) async fn rest_store_load(app: tauri::AppHandle) -> Result<Value, String> {
    let _ = APP.set(app);
    blocking(|| load_all(&open()?)).await
}

/// The page's writes.
#[tauri::command]
pub(crate) async fn rest_store_apply(changes: Vec<Change>) -> Result<(), String> {
    blocking(move || apply(&mut open()?, &changes)).await
}

// ---- What the AI tools change: built here so the page and the AI end with the same item shapes. ----

pub(crate) fn clean_name(name: &str) -> Result<String, String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 200 {
        return Err("name must be 1 to 200 characters".into());
    }
    Ok(name.to_owned())
}

fn must_get(conn: &Connection, kind: &str, id: &str) -> Result<Value, String> {
    get(conn, kind, id)?.ok_or_else(|| format!("no REST {} with id {id}", kind.trim_end_matches('s')))
}

fn save_one(conn: &mut Connection, kind: &str, item: &Value) -> Result<(), String> {
    apply(conn, &[Change { kind: kind.into(), upserts: vec![item.clone()], deletes: vec![] }])
}

// Only the tests remove one item this way: the AI never deletes (2026-11-26) and the page goes through `apply`.
#[cfg(test)]
pub(crate) fn delete_one(conn: &mut Connection, kind: &str, id: &str) -> Result<Value, String> {
    let item = must_get(conn, kind, id)?;
    apply(conn, &[Change { kind: kind.into(), upserts: vec![], deletes: vec![id.into()] }])?;
    Ok(item)
}

pub(crate) fn create_project(conn: &mut Connection, name: &str) -> Result<Value, String> {
    let item = json!({ "id": new_id("proj"), "name": clean_name(name)?, "createdAt": now_ms() });
    save_one(conn, "projects", &item)?;
    Ok(item)
}

pub(crate) fn rename_project(conn: &mut Connection, id: &str, name: &str) -> Result<Value, String> {
    let mut item = must_get(conn, "projects", id)?;
    item["name"] = json!(clean_name(name)?);
    save_one(conn, "projects", &item)?;
    Ok(item)
}

/// `env_id`: `None` leaves it, `Some(None)` takes the collection out of any environment.
fn check_env(conn: &Connection, project_id: &str, env_id: Option<&str>) -> Result<(), String> {
    if let Some(env) = env_id {
        let env = must_get(conn, "environments", env)?;
        if env["projectId"] != project_id {
            return Err("that environment belongs to another project".into());
        }
    }
    Ok(())
}

pub(crate) fn create_collection(conn: &mut Connection, project_id: &str, env_id: Option<&str>, name: &str) -> Result<Value, String> {
    must_get(conn, "projects", project_id)?;
    check_env(conn, project_id, env_id)?;
    let now = now_ms();
    let item = json!({ "id": new_id("col"), "projectId": project_id, "envId": env_id, "parentId": null, "name": clean_name(name)?, "createdAt": now, "updatedAt": now });
    save_one(conn, "collections", &item)?;
    Ok(item)
}

pub(crate) fn update_collection(conn: &mut Connection, id: &str, name: Option<&str>, env_id: Option<Option<&str>>) -> Result<Value, String> {
    let mut item = must_get(conn, "collections", id)?;
    if let Some(name) = name {
        item["name"] = json!(clean_name(name)?);
    }
    if let Some(env_id) = env_id {
        let project = item["projectId"].as_str().unwrap_or_default().to_owned();
        check_env(conn, &project, env_id)?;
        item["envId"] = json!(env_id);
    }
    item["updatedAt"] = json!(now_ms());
    save_one(conn, "collections", &item)?;
    Ok(item)
}

/// The saved-request fields the AI may set. `auth` is not one: it only ever points at the owner's
/// keychain entries, which the page sets.
pub(crate) const REQUEST_FIELDS: [&str; 7] = ["name", "method", "url", "headers", "queryParams", "body", "timeoutMs"];
pub(crate) const REQUEST_FLAGS: [&str; 2] = ["followRedirects", "favorite"];

/// The URL's path, as the page names a request it shows (src/components/rest/rest-home.ts `pathOf`): no leading
/// `{{variable}}` or scheme and host, no query or fragment.
pub(crate) fn path_of(url: &str) -> String {
    let text = url.trim();
    if text.is_empty() {
        return String::new();
    }
    let rest = match text.find("://") {
        _ if text.starts_with("{{") => text.find("}}").map_or(text, |end| &text[end + 2..]),
        Some(at) if text[..at].chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c)) => {
            let host = &text[at + 3..];
            &host[host.find(['/', '?', '#']).unwrap_or(host.len())..]
        }
        _ => text,
    };
    let path = &rest[..rest.find(['?', '#']).unwrap_or(rest.len())];
    if path.is_empty() { "/".into() } else { path.to_owned() }
}

fn set_request_fields(item: &mut Value, fields: &Map<String, Value>) -> Result<(), String> {
    for (key, value) in fields {
        if !REQUEST_FIELDS.contains(&key.as_str()) && !REQUEST_FLAGS.contains(&key.as_str()) {
            return Err(format!("{key} cannot be set on a saved REST request"));
        }
        let value = match key.as_str() {
            "name" => json!(clean_name(value.as_str().unwrap_or_default())?),
            "method" => json!(value.as_str().unwrap_or_default().to_ascii_uppercase()),
            // A row the AI sends without `enabled` is on, as a row the page adds.
            "headers" | "queryParams" => {
                let mut rows = value.clone();
                for row in rows.as_array_mut().into_iter().flatten().filter_map(Value::as_object_mut) {
                    row.entry("enabled").or_insert(json!(true));
                }
                rows
            }
            _ => value.clone(),
        };
        if value.is_null() {
            item.as_object_mut().map(|map| map.remove(key));
        } else {
            item[key.as_str()] = value;
        }
    }
    Ok(())
}

/// `auth`: only from a cURL import, whose credential the app has just put in the keychain.
pub(crate) fn create_request(conn: &mut Connection, collection_id: &str, fields: &Map<String, Value>, auth: Option<Value>) -> Result<Value, String> {
    must_get(conn, "collections", collection_id)?;
    let now = now_ms();
    let mut item = json!({
        "id": new_id("req"), "collectionId": collection_id, "name": "New Request", "method": "GET", "url": "",
        "headers": [], "queryParams": [], "followRedirects": true, "createdAt": now, "updatedAt": now
    });
    // A request named by its path, as the page names one (the owner, 2026-11-29); "New Request" only while it has no URL.
    let path = path_of(fields.get("url").and_then(Value::as_str).unwrap_or_default());
    if !path.is_empty() {
        item["name"] = json!(path.chars().take(200).collect::<String>());
    }
    set_request_fields(&mut item, fields)?;
    if let Some(auth) = auth {
        item["auth"] = auth;
    }
    save_one(conn, "requests", &item)?;
    Ok(item)
}

pub(crate) fn update_request(conn: &mut Connection, id: &str, fields: &Map<String, Value>) -> Result<(Value, Value), String> {
    let before = must_get(conn, "requests", id)?;
    let mut item = before.clone();
    set_request_fields(&mut item, fields)?;
    item["updatedAt"] = json!(now_ms());
    save_one(conn, "requests", &item)?;
    Ok((before, item))
}

