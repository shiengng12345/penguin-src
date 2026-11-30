//! The store on a private database in a temp folder (never ~/.penguin).
use std::path::PathBuf;

use rusqlite::Connection;
use serde_json::{json, Value};

use super::*;

struct Db {
    dir: PathBuf,
}

impl Db {
    fn new() -> Db {
        let dir = std::env::temp_dir().join(format!("penguin-rest-store-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection::open(dir.join("penguin.sqlite3")).unwrap();
        crate::db::apply_schema(&conn).unwrap();
        Db { dir }
    }
    fn raw(&self) -> Connection {
        Connection::open(self.dir.join("penguin.sqlite3")).unwrap()
    }
    fn open(&self) -> Connection {
        let mut conn = self.raw();
        conn.busy_timeout(std::time::Duration::from_secs(5)).unwrap();
        prepare(&mut conn).unwrap();
        conn
    }
    fn set(&self, key: &str, value: &str) {
        self.raw().execute("INSERT OR REPLACE INTO app_kv (key, value, updated_at) VALUES (?1, ?2, 1)", [key, value]).unwrap();
    }
    fn app_value(&self, key: &str) -> Option<String> {
        app_value(&self.raw(), key).unwrap()
    }
    fn backups(&self) -> Vec<PathBuf> {
        std::fs::read_dir(self.dir.join("backups")).map(|d| d.map(|e| e.unwrap().path()).collect()).unwrap_or_default()
    }
}

impl Drop for Db {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

/// What the page really stored (shapes from rest-types.ts / rest-history.ts / rest-storage.ts), with
/// the fields only some items carry: a sited environment, a secret variable, auth handles, bodies.
fn fixture() -> Vec<(&'static str, Value)> {
    vec![
        ("penguin-rest-projects", json!([
            { "id": "proj_1731000000000_a1b2c3", "name": "FPMS-NT API", "createdAt": 1731000000000_i64 },
            { "id": "proj_1731000000001_d4e5f6", "name": "Payment 支付", "createdAt": 1731000000001_i64 }
        ])),
        ("penguin-rest-environments", json!([
            { "id": "env_1", "projectId": "proj_1731000000000_a1b2c3", "name": "QAT" },
            { "id": "env_2", "projectId": "proj_1731000000000_a1b2c3", "name": "QAT", "site": "CP" }
        ])),
        ("penguin-rest-collections", json!([
            { "id": "col_1", "projectId": "proj_1731000000000_a1b2c3", "envId": "env_1", "parentId": null, "name": "auth", "createdAt": 1, "updatedAt": 2 },
            { "id": "col_2", "projectId": "proj_1731000000001_d4e5f6", "envId": null, "parentId": null, "name": "orders", "createdAt": 3, "updatedAt": 4 }
        ])),
        ("penguin-rest-requests", json!([
            {
                "id": "req_1", "collectionId": "col_1", "name": "Login", "method": "POST", "url": "{{BASE_URL}}/login",
                "headers": [{ "key": "Content-Type", "value": "application/json", "enabled": true }],
                "queryParams": [{ "key": "lang", "value": "zh", "enabled": false }],
                "body": { "mode": "key-value", "fields": [{ "id": "f1", "key": "user", "type": "string", "value": "ops", "enabled": true }] },
                "auth": { "kind": "bearer", "tokenHandleId": "col_1::rest:imported:1:auth:bearer" },
                "timeoutMs": 30000, "followRedirects": true, "createdAt": 5, "updatedAt": 6
            },
            {
                "id": "req_2", "collectionId": "col_2", "name": "Frame", "method": "POST", "url": "https://x.invalid/grpc",
                "headers": [], "queryParams": [], "body": { "mode": "binary", "content": "0000000000", "encoding": "hex" },
                "followRedirects": false, "createdAt": 7, "updatedAt": 8
            }
        ])),
        ("penguin-rest-env-vars", json!([
            { "id": "var_1", "scope": "env", "scopeId": "env_1", "key": "BASE_URL", "value": "http://qat", "isSecret": false, "secretHandleId": null, "updatedAt": 9 },
            { "id": "var_2", "scope": "env", "scopeId": "env_1", "key": "TOKEN", "value": null, "isSecret": true, "secretHandleId": "env_1::TOKEN", "updatedAt": 10 },
            { "id": "var_3", "scope": "collection", "scopeId": "col_1", "key": "x", "value": "1", "isSecret": false, "secretHandleId": null, "updatedAt": 11 }
        ])),
        ("penguin-rest-history", json!([
            { "id": "hist_2", "timestamp": 200, "status": 200, "elapsedMs": 12, "bodyBytes": 2, "requestName": "Login", "collectionId": "col_1",
              "snapshot": { "method": "POST", "url": "http://qat/login", "headers": [], "queryParams": [], "followRedirects": true } },
            { "id": "hist_1", "timestamp": 100, "status": 0, "elapsedMs": 0, "bodyBytes": 0, "requestName": "Frame", "collectionId": null,
              "snapshot": { "method": "GET", "url": "http://x", "headers": [], "queryParams": [], "followRedirects": true } }
        ])),
    ]
}

fn kind_of(key: &str) -> &'static str {
    KINDS.iter().find(|(_, k)| *k == key).unwrap().0
}

#[test]
fn migration_copies_every_item_exactly_and_backs_up_first() {
    let db = Db::new();
    for (key, value) in fixture() {
        db.set(key, &value.to_string());
    }
    let conn = db.open();
    let all = load_all(&conn).unwrap();
    for (key, value) in fixture() {
        assert_eq!(all[kind_of(key)], value, "{key}");
    }
    // The old rows are untouched, and the backup holds them byte for byte, owner-only.
    for (key, value) in fixture() {
        assert_eq!(db.app_value(key).unwrap(), value.to_string());
    }
    let backups = db.backups();
    assert_eq!(backups.len(), 1);
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&backups[0]).unwrap()).unwrap();
    for (key, value) in fixture() {
        assert_eq!(saved[key], value.to_string());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(std::fs::metadata(&backups[0]).unwrap().permissions().mode() & 0o777, 0o600);
    }
    let record: Value = serde_json::from_str(&db.app_value(MIGRATED_KEY).unwrap()).unwrap();
    assert_eq!(record["counts"], json!({ "projects": 2, "environments": 2, "collections": 2, "requests": 2, "variables": 3, "history": 2 }));
    assert_eq!(std::fs::canonicalize(record["backup"].as_str().unwrap()).unwrap(), std::fs::canonicalize(&backups[0]).unwrap());
}

#[test]
fn migration_runs_once_even_when_two_opens_race() {
    let db = Db::new();
    for (key, value) in fixture() {
        db.set(key, &value.to_string());
    }
    let dir = db.dir.clone();
    let threads: Vec<_> = (0..4)
        .map(|_| {
            let dir = dir.clone();
            std::thread::spawn(move || {
                let mut conn = Connection::open(dir.join("penguin.sqlite3")).unwrap();
                conn.busy_timeout(std::time::Duration::from_secs(10)).unwrap();
                prepare(&mut conn).unwrap();
            })
        })
        .collect();
    threads.into_iter().for_each(|t| t.join().unwrap());
    let conn = db.open();
    assert_eq!(list(&conn, "requests").unwrap().len(), 2);
    assert_eq!(db.backups().len(), 1);
    // A later change to the old key is not copied again.
    db.set("penguin-rest-projects", "[]");
    assert_eq!(list(&db.open(), "projects").unwrap().len(), 2);
}

#[test]
fn migration_keeps_odd_lists_without_losing_items() {
    let db = Db::new();
    db.set("penguin-rest-projects", r#"[{"id":"p","name":"A"},{"id":"p","name":"B"},{"name":"no id"},"not an object"]"#);
    db.set("penguin-rest-requests", "{not json");
    let conn = db.open();
    let projects = list(&conn, "projects").unwrap();
    assert_eq!(projects.iter().map(|p| p["name"].clone()).collect::<Vec<_>>(), vec![json!("A"), json!("B"), json!("no id")]);
    assert_eq!(projects[1]["id"], "p~1", "a duplicate id gets a suffix instead of overwriting");
    assert_eq!(projects[2]["id"], "legacy_projects_2");
    assert!(list(&conn, "requests").unwrap().is_empty());
    let saved: Value = serde_json::from_str(&std::fs::read_to_string(&db.backups()[0]).unwrap()).unwrap();
    assert_eq!(saved["penguin-rest-requests"], "{not json", "the unreadable list is in the backup");
}

#[test]
fn a_fresh_install_needs_no_backup() {
    let db = Db::new();
    let conn = db.open();
    assert_eq!(load_all(&conn).unwrap()["projects"], json!([]));
    assert!(db.backups().is_empty());
    assert!(db.app_value(MIGRATED_KEY).is_some());
}

#[test]
fn apply_keeps_order_and_place_and_refuses_bad_items() {
    let db = Db::new();
    let mut conn = db.open();
    let change = |kind: &str, upserts: Vec<Value>, deletes: Vec<&str>| Change { kind: kind.into(), upserts, deletes: deletes.into_iter().map(String::from).collect() };
    apply(&mut conn, &[change("projects", vec![json!({ "id": "a", "name": "A" }), json!({ "id": "b", "name": "B" })], vec![])]).unwrap();
    apply(&mut conn, &[change("projects", vec![json!({ "id": "a", "name": "A2", "extra": { "kept": true } })], vec![])]).unwrap();
    assert_eq!(list(&conn, "projects").unwrap(), vec![json!({ "id": "a", "name": "A2", "extra": { "kept": true } }), json!({ "id": "b", "name": "B" })]);
    apply(&mut conn, &[change("history", vec![json!({ "id": "h1", "timestamp": 1 }), json!({ "id": "h3", "timestamp": 3 }), json!({ "id": "h2", "timestamp": 2 })], vec![])]).unwrap();
    assert_eq!(list(&conn, "history").unwrap().iter().map(|h| h["id"].clone()).collect::<Vec<_>>(), vec![json!("h3"), json!("h2"), json!("h1")]);
    for bad in [
        change("nope", vec![], vec![]),
        change("projects", vec![json!({ "name": "no id" })], vec![]),
        change("projects", vec![json!({ "id": "x".repeat(201) })], vec![]),
        change("projects", vec![json!({ "id": "big", "b": "x".repeat(MAX_ITEM_BYTES) })], vec![]),
    ] {
        assert!(apply(&mut conn, &[change("projects", vec![json!({ "id": "c" })], vec![]), bad]).is_err());
    }
    assert!(get(&conn, "projects", "c").unwrap().is_none(), "a refused batch changes nothing");
}

#[test]
fn deletes_take_what_hangs_off_them_like_the_page() {
    let db = Db::new();
    for (key, value) in fixture() {
        db.set(key, &value.to_string());
    }
    let mut conn = db.open();
    conn.execute("INSERT INTO rest_cookies (id, collection_id, domain, name, value, updated_at) VALUES ('k', 'col_1', 'd', 'n', 'v', 1)", []).unwrap();
    // An environment: its variables go, its collections stay without it.
    delete_one(&mut conn, "environments", "env_1").unwrap();
    assert_eq!(get(&conn, "collections", "col_1").unwrap().unwrap()["envId"], Value::Null);
    assert_eq!(list(&conn, "variables").unwrap().iter().map(|v| v["id"].clone()).collect::<Vec<_>>(), vec![json!("var_3")]);
    // A project: its environments, collections, their requests, variables and cookies.
    delete_one(&mut conn, "projects", "proj_1731000000000_a1b2c3").unwrap();
    assert!(list(&conn, "environments").unwrap().is_empty());
    assert_eq!(list(&conn, "collections").unwrap().len(), 1);
    assert_eq!(list(&conn, "requests").unwrap().iter().map(|r| r["id"].clone()).collect::<Vec<_>>(), vec![json!("req_2")]);
    assert!(list(&conn, "variables").unwrap().is_empty());
    let cookies: i64 = conn.query_row("SELECT COUNT(*) FROM rest_cookies", [], |r| r.get(0)).unwrap();
    assert_eq!(cookies, 0);
    // A collection: its requests.
    delete_one(&mut conn, "collections", "col_2").unwrap();
    assert!(list(&conn, "requests").unwrap().is_empty());
    assert!(delete_one(&mut conn, "collections", "col_2").is_err(), "deleting what is not there says so");
}

#[test]
fn ai_builders_make_the_pages_shapes() {
    let db = Db::new();
    let mut conn = db.open();
    let project = create_project(&mut conn, "  Pay  ").unwrap();
    assert_eq!(project["name"], "Pay");
    assert!(project["id"].as_str().unwrap().starts_with("proj_"));
    assert!(create_project(&mut conn, "   ").is_err());
    let id = project["id"].as_str().unwrap();
    assert_eq!(rename_project(&mut conn, id, "Pay 2").unwrap()["name"], "Pay 2");
    let other = create_project(&mut conn, "Other").unwrap();
    apply(&mut conn, &[Change { kind: "environments".into(), upserts: vec![json!({ "id": "e1", "projectId": other["id"], "name": "QAT" })], deletes: vec![] }]).unwrap();
    assert!(create_collection(&mut conn, id, Some("e1"), "c").is_err(), "an environment of another project");
    assert!(create_collection(&mut conn, "nope", None, "c").is_err());
    let collection = create_collection(&mut conn, id, None, "API").unwrap();
    assert_eq!((collection["envId"].clone(), collection["parentId"].clone()), (Value::Null, Value::Null));
    let cid = collection["id"].as_str().unwrap();
    assert_eq!(update_collection(&mut conn, cid, Some("API v2"), None).unwrap()["name"], "API v2");
    let fields = json!({ "name": "List", "method": "post", "url": "https://x.invalid", "headers": [{ "key": "A", "value": "b" }] });
    let request = create_request(&mut conn, cid, fields.as_object().unwrap(), None).unwrap();
    assert_eq!((request["method"].clone(), request["followRedirects"].clone(), request["queryParams"].clone()), (json!("POST"), json!(true), json!([])));
    assert_eq!(request["headers"][0]["enabled"], true);
    let rid = request["id"].as_str().unwrap();
    assert!(update_request(&mut conn, rid, json!({ "auth": { "kind": "none" } }).as_object().unwrap()).is_err(), "auth is the page's");
    let (before, after) = update_request(&mut conn, rid, json!({ "url": "https://y.invalid", "timeoutMs": null }).as_object().unwrap()).unwrap();
    assert_eq!((before["url"].clone(), after["url"].clone()), (json!("https://x.invalid"), json!("https://y.invalid")));
    assert_eq!(get(&conn, "requests", rid).unwrap().unwrap(), after);
}

#[test]
fn a_new_request_is_named_by_its_path_and_can_be_starred() {
    let db = Db::new();
    let mut conn = db.open();
    let project = create_project(&mut conn, "Pay").unwrap();
    let collection = create_collection(&mut conn, project["id"].as_str().unwrap(), None, "API").unwrap();
    let cid = collection["id"].as_str().unwrap();
    let fields = json!({ "method": "POST", "url": "{{BASE_URL}}/v1/orders?x=1" });
    let request = create_request(&mut conn, cid, fields.as_object().unwrap(), None).unwrap();
    assert_eq!(request["name"], "/v1/orders");
    let bare = create_request(&mut conn, cid, &Map::new(), None).unwrap();
    assert_eq!(bare["name"], "New Request", "no URL yet: the old default, which the page shows as 未命名");
    assert_eq!(path_of("https://x.invalid:8443"), "/");
    assert_eq!(path_of("/health#top"), "/health");
    let rid = request["id"].as_str().unwrap();
    let (_, starred) = update_request(&mut conn, rid, json!({ "favorite": true }).as_object().unwrap()).unwrap();
    assert_eq!(starred["favorite"], true);
    assert!(update_request(&mut conn, rid, json!({ "favorite": null }).as_object().unwrap()).unwrap().1.get("favorite").is_none());
}

/// Gap 2026-11-29: an unsaved request (a pasted curl or URL) is kept as a draft, so it outlives a restart. Discarding
/// it (the owner, on the page) removes it and the secret its curl put in the store, unless a saved request in the same
/// collection uses that secret too; deleting its collection takes it too.
#[test]
fn a_draft_outlives_a_restart_and_its_discard_leaves_no_orphan_secret() {
    use crate::rest::keychain::{KeychainAdapter, MockKeychain};
    let service = crate::rest::commands::KEYCHAIN_SERVICE;
    let db = Db::new();
    let mut conn = db.open();
    let draft = |id: &str, handle: &str| json!({ "id": id, "collectionId": "col_1", "name": "/v1/pay", "method": "POST", "url": "https://pay.example.invalid/v1/pay",
        "auth": { "kind": "bearer", "tokenHandleId": handle } });
    apply(&mut conn, &[Change { kind: "drafts".into(), upserts: vec![draft("req_d1", "col_1::Authorization")], deletes: vec![] }]).unwrap();
    // A restart: a new connection reads it back.
    assert_eq!(load_all(&db.open()).unwrap()["drafts"], json!([draft("req_d1", "col_1::Authorization")]));
    let keychain = MockKeychain::new();
    keychain.save(service, "col_1::Authorization", "Bearer pasted-token").unwrap();
    keychain.save(service, "col_1::X-Shared", "shared-token").unwrap();
    assert_eq!(discard_draft(&mut conn, "req_d1", &keychain).unwrap(), vec!["col_1::Authorization".to_owned()]);
    assert_eq!(keychain.get(service, "col_1::Authorization").unwrap(), None, "no orphan secret");
    assert!(get(&conn, "drafts", "req_d1").unwrap().is_none());
    // A secret a saved request uses too stays.
    let saved = json!({ "id": "req_s1", "collectionId": "col_1", "name": "s", "auth": { "kind": "bearer", "tokenHandleId": "col_1::X-Shared" } });
    apply(&mut conn, &[Change { kind: "requests".into(), upserts: vec![saved], deletes: vec![] }, Change { kind: "drafts".into(), upserts: vec![draft("req_d2", "col_1::X-Shared")], deletes: vec![] }]).unwrap();
    assert_eq!(discard_draft(&mut conn, "req_d2", &keychain).unwrap(), Vec::<String>::new());
    assert_eq!(keychain.get(service, "col_1::X-Shared").unwrap().as_deref(), Some("shared-token"));
    // Discarding one that is gone is not an error.
    assert_eq!(discard_draft(&mut conn, "req_nope", &keychain).unwrap(), Vec::<String>::new());
    // A collection deleted takes its draft.
    let project = create_project(&mut conn, "Pay").unwrap();
    let collection = create_collection(&mut conn, project["id"].as_str().unwrap(), None, "API").unwrap();
    let cid = collection["id"].as_str().unwrap();
    apply(&mut conn, &[Change { kind: "drafts".into(), upserts: vec![json!({ "id": "req_d3", "collectionId": cid })], deletes: vec![] }]).unwrap();
    apply(&mut conn, &[Change { kind: "collections".into(), upserts: vec![], deletes: vec![cid.into()] }]).unwrap();
    assert!(get(&conn, "drafts", "req_d3").unwrap().is_none());
}

/// The page's open request tabs (2026-11-29): kept in their order, pinned or not, across a restart; never in `app_kv`.
#[test]
fn open_tabs_outlive_a_restart_in_their_order() {
    let db = Db::new();
    let mut conn = db.open();
    let tabs = json!([{ "id": "req_b", "pinned": true }, { "id": "req_a" }, { "id": "req_d1" }]);
    apply(&mut conn, &[Change { kind: "tabs".into(), upserts: tabs.as_array().unwrap().clone(), deletes: vec![] }]).unwrap();
    assert_eq!(load_all(&db.open()).unwrap()["tabs"], tabs);
    apply(&mut conn, &[Change { kind: "tabs".into(), upserts: vec![], deletes: vec!["req_a".into()] }]).unwrap();
    assert_eq!(load_all(&db.open()).unwrap()["tabs"], json!([{ "id": "req_b", "pinned": true }, { "id": "req_d1" }]));
    assert_eq!(db.app_value("penguin-rest-tabs"), None);
    // Reordered (drag, pin): the page deletes them all and writes them again in one apply; the new order sticks.
    let reordered = json!([{ "id": "req_d1", "pinned": true }, { "id": "req_b" }]);
    apply(&mut conn, &[
        Change { kind: "tabs".into(), upserts: vec![], deletes: vec!["req_b".into(), "req_d1".into()] },
        Change { kind: "tabs".into(), upserts: reordered.as_array().unwrap().clone(), deletes: vec![] },
    ]).unwrap();
    assert_eq!(load_all(&db.open()).unwrap()["tabs"], reordered);
}
