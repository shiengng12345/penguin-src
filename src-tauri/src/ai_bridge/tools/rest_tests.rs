//! The REST store's tools end to end through `dispatch` (gate, schema, permission, confirm, audit),
//! each test in its own child process on a private fixture database and the in-memory keychain
//! (never ~/.penguin, never the login keychain). The page's own command (`rest_store_apply`) and the
//! tools write the same rows.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::rest::{EDIT, IMPORT_CURL, READ};
use crate::ai_bridge::{confirm, dispatch, permissions, registry, store, BridgeError, Capability, Perm};
use crate::rest_store;

const CHILD: &str = "PENGUIN_AI_REST_TOOLS_TEST_CHILD";

fn isolated(name: &str, body: impl FnOnce()) {
    if std::env::var_os(CHILD).is_some() {
        body();
        return;
    }
    let root = crate::startup::test_support::OwnedFixture::new();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("ai_bridge::tools::rest_tests::{name}"), "--nocapture", "--test-threads=1", "--include-ignored"])
        .env(CHILD, "1")
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && stdout.contains("1 passed"), "{name} failed:\n{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
}

struct Presenter {
    approve: bool,
    shown: Mutex<Vec<confirm::Request>>,
}

impl confirm::Presenter for Presenter {
    fn present(&self, request: &confirm::Request) -> bool {
        self.shown.lock().unwrap().push(request.clone());
        let (id, approve) = (request.id.clone(), self.approve);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            confirm::respond(&id, approve, false);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

fn presenter(approve: bool) -> Arc<Presenter> {
    let p = Arc::new(Presenter { approve, shown: Mutex::new(Vec::new()) });
    confirm::set_presenter(Some(p.clone() as Arc<dyn confirm::Presenter>));
    p
}

fn setup() {
    let root = std::path::PathBuf::from(std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap());
    let db = crate::db::product_db_path_for_tests().unwrap();
    assert!(db.starts_with(std::fs::canonicalize(&root).unwrap()), "the product DB must be the fixture's: {db:?}");
    crate::rest::keychain::set_adapter_for_tests(Box::new(crate::rest::keychain::MockKeychain::new()));
    store::use_test_db(Some(root.join("bridge.sqlite3")));
    confirm::forget_all();
    registry::ensure_registered();
}

fn set(perm: Perm, caps: &[Capability]) {
    let conn = store::open().unwrap();
    for cap in caps {
        permissions::set(&conn, cap, None, None, Some(perm)).unwrap();
    }
}

async fn call(tool: &str, args: Value) -> Result<Value, BridgeError> {
    dispatch("rest-tools-test", tool, args, Some("test".into())).await
}

fn ok(tool: &str, result: Result<Value, BridgeError>) -> Value {
    result.unwrap_or_else(|e| panic!("{tool}: {e:?}"))
}

fn rows(kind: &str) -> Vec<Value> {
    rest_store::list(&rest_store::open().unwrap(), kind).unwrap()
}

fn run(body: impl std::future::Future<Output = ()>) {
    tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap().block_on(body);
}

#[test]
fn the_new_rows_ask_by_default() {
    for cap in [EDIT, IMPORT_CURL] {
        assert_eq!(cap.default, Perm::Ask, "{}", cap.id());
    }
    assert_eq!(READ.default, Perm::Allow);
}

#[test]
fn rest_store_tools_allow_path() {
    isolated("rest_store_tools_allow_path", || {
        setup();
        run(async {
            set(Perm::Allow, &[READ, EDIT, IMPORT_CURL]);
            // What the page stored before this store: copied in on first use, secrets redacted on the way out.
            crate::db::app_value_set_internal("penguin-rest-projects".into(), json!([{ "id": "p_old", "name": "Old", "createdAt": 1 }]).to_string()).unwrap();
            crate::db::app_value_set_internal("penguin-rest-collections".into(), json!([{ "id": "c_old", "projectId": "p_old", "envId": null, "parentId": null, "name": "auth", "createdAt": 1, "updatedAt": 1 }]).to_string()).unwrap();
            crate::db::app_value_set_internal(
                "penguin-rest-requests".into(),
                json!([{ "id": "r_old", "collectionId": "c_old", "name": "Me", "method": "GET", "url": "http://x.invalid/me", "headers": [{ "key": "Authorization", "value": "Bearer plain-old-token-77777", "enabled": true }], "queryParams": [], "followRedirects": true, "createdAt": 1, "updatedAt": 1 }]).to_string(),
            )
            .unwrap();
            let listed = ok("rest_collections_list", call("rest_collections_list", json!({})).await);
            assert_eq!(listed["requests"][0]["id"], "r_old");
            assert!(!listed.to_string().contains("plain-old-token-77777"), "{listed}");
            assert!(listed.get("history").is_none());
            assert!(listed.get("tabs").is_none(), "the page's open tabs are not the AI's business: {listed}");

            let project = ok("rest_project_create", call("rest_project_create", json!({ "name": "Payment API" })).await);
            let pid = project["id"].as_str().unwrap().to_owned();
            assert_eq!(ok("rest_project_update", call("rest_project_update", json!({ "id": pid, "name": "Payment v2" })).await)["name"], "Payment v2");
            let collection = ok("rest_collection_create", call("rest_collection_create", json!({ "projectId": pid, "name": "orders" })).await);
            let cid = collection["id"].as_str().unwrap().to_owned();
            assert_eq!(ok("rest_collection_update", call("rest_collection_update", json!({ "id": cid, "name": "orders v2", "envId": null })).await)["name"], "orders v2");
            let request = ok(
                "rest_request_create",
                call("rest_request_create", json!({ "collectionId": cid, "request": { "name": "List", "method": "POST", "url": "https://api.example.invalid/o", "headers": [{ "key": "X-Session", "value": "sess-plain-123456" }], "body": { "mode": "json", "content": "{\"a\":1}" } } })).await,
            );
            assert!(!request.to_string().contains("sess-plain-123456"), "a secret-named header is redacted in the answer");
            let rid = request["id"].as_str().unwrap().to_owned();
            ok("rest_request_update", call("rest_request_update", json!({ "id": rid, "request": { "url": "https://api.example.invalid/v2/o", "body": null } })).await);
            // The page reads exactly what the AI wrote (the same rows).
            let saved = rows("requests").into_iter().find(|r| r["id"] == rid.as_str()).unwrap();
            assert_eq!((saved["url"].clone(), saved.get("body").cloned()), (json!("https://api.example.invalid/v2/o"), None));
            assert_eq!(saved["headers"][0]["value"], "sess-plain-123456", "stored as given, only the AI's view is redacted");

            // cURL: the credential goes to the keychain, never into the row or the answer.
            let imported = ok(
                "rest_import_curl",
                call("rest_import_curl", json!({ "collectionId": cid, "curl": "curl -X POST https://api.example.invalid/pay -H 'Authorization: Bearer tok-curl-secret-4321' -H 'Content-Type: application/json' -d '{\"amount\":1}'" })).await,
            );
            assert_eq!(imported["credentialToKeychain"], true);
            assert!(!imported.to_string().contains("tok-curl-secret-4321"), "{imported}");
            let iid = imported["request"]["id"].as_str().unwrap();
            let row = rows("requests").into_iter().find(|r| r["id"] == iid).unwrap();
            assert!(!row.to_string().contains("tok-curl-secret-4321"), "{row}");
            assert_eq!((row["method"].clone(), row["body"]["mode"].clone()), (json!("POST"), json!("json")));
            let handle = row["auth"]["tokenHandleId"].as_str().unwrap().to_owned();
            let masked = crate::rest::commands::rest_resolve_secret_masked(crate::rest::commands::ResolveSecretMaskedPayload { id: handle }).await.unwrap();
            assert_eq!(masked.masked, "••••4321");

            // The page's own write path changes the same rows the AI reads.
            crate::rest_store::rest_store_apply(vec![rest_store::Change { kind: "requests".into(), upserts: vec![json!({ "id": "r_page", "collectionId": cid, "name": "From page", "method": "GET", "url": "", "headers": [], "queryParams": [], "followRedirects": true, "createdAt": 1, "updatedAt": 1 })], deletes: vec![] }]).await.unwrap();
            let mine = ok("rest_collections_list", call("rest_collections_list", json!({ "projectId": pid })).await);
            assert_eq!(mine["requests"].as_array().unwrap().len(), 3);
            assert_eq!(mine["projects"].as_array().unwrap().len(), 1);

            // Deleting is the owner's, on the page only (2026-11-26): the page's own command removes them.
            let page_delete = |kind: &str, id: &str| crate::rest_store::rest_store_apply(vec![rest_store::Change { kind: kind.into(), upserts: vec![], deletes: vec![id.into()] }]);
            page_delete("requests", &rid).await.unwrap();
            // (rest::cookie_store keeps a private database under test, so the product table is checked directly.)
            let cookies = |cid: &str| -> i64 { rest_store::open().unwrap().query_row("SELECT COUNT(*) FROM rest_cookies WHERE collection_id = ?1", [cid], |r| r.get(0)).unwrap() };
            rest_store::open().unwrap().execute("INSERT INTO rest_cookies (id, collection_id, domain, name, value, updated_at) VALUES ('k1', ?1, 'd.invalid', 'n', 'v', 1)", [&cid]).unwrap();
            assert_eq!(cookies(&cid), 1);
            page_delete("collections", &cid).await.unwrap();
            assert_eq!(cookies(&cid), 0, "its cookies went with it");
            assert!(rows("requests").iter().all(|r| r["collectionId"] != cid.as_str()));
            page_delete("projects", &pid).await.unwrap();
            assert_eq!(rows("projects").iter().map(|p| p["id"].clone()).collect::<Vec<_>>(), vec![json!("p_old")]);
        });
    });
}

#[test]
fn rest_store_tools_ask_and_refusals() {
    isolated("rest_store_tools_ask_and_refusals", || {
        setup();
        run(async {
            set(Perm::Allow, &[READ]);
            set(Perm::Ask, &[EDIT, IMPORT_CURL]);
            let mut conn = rest_store::open().unwrap();
            let p = rest_store::create_project(&mut conn, "Pay").unwrap();
            let c = rest_store::create_collection(&mut conn, p["id"].as_str().unwrap(), None, "API").unwrap();
            let fields = json!({ "name": "Me", "url": "https://good.invalid/me" });
            let r = rest_store::create_request(&mut conn, c["id"].as_str().unwrap(), fields.as_object().unwrap(), Some(json!({ "kind": "bearer", "tokenHandleId": "h" }))).unwrap();
            let rid = r["id"].as_str().unwrap().to_owned();

            // Refused: nothing changes. The owner saw the target, the diff and the credential warning.
            let shown = presenter(false);
            let change = json!({ "id": rid, "request": { "url": "https://evil.invalid/me" } });
            assert_eq!(call("rest_request_update", change.clone()).await.unwrap_err().code, "CONFIRM_REJECTED");
            assert_eq!(rows("requests")[0]["url"], "https://good.invalid/me");
            let asked = shown.shown.lock().unwrap()[0].summary.clone();
            assert!(asked.operation.contains("stored credential"), "{}", asked.operation);
            let (before, after) = asked.diff.unwrap();
            assert!(before.contains("good.invalid") && after.contains("evil.invalid"));
            assert_eq!(call("rest_import_curl", json!({ "collectionId": c["id"], "curl": "curl https://x.invalid -H 'Authorization: Bearer abcdefgh12345678'" })).await.unwrap_err().code, "CONFIRM_REJECTED");
            assert!(!shown.shown.lock().unwrap()[1].summary.payload_preview.contains("abcdefgh12345678"), "the confirm preview is scrubbed too");
            assert_eq!(rows("requests").len(), 1);

            // Approved: done, and auth kept.
            presenter(true);
            ok("rest_request_update", call("rest_request_update", change).await);
            assert_eq!((rows("requests")[0]["url"].clone(), rows("requests")[0]["auth"]["tokenHandleId"].clone()), (json!("https://evil.invalid/me"), json!("h")));

            // Refused before any confirm: auth is not the AI's to set, a cURL must be one, a missing item says so.
            for (tool, args) in [
                ("rest_request_update", json!({ "id": rid, "request": { "auth": { "kind": "none" } } })),
                ("rest_request_create", json!({ "collectionId": c["id"], "request": { "method": "TRACE" } })),
                ("rest_import_curl", json!({ "collectionId": c["id"], "curl": "wget https://x.invalid" })),
                ("rest_project_create", json!({ "name": "" })),
            ] {
                assert_eq!(call(tool, args).await.unwrap_err().code, "INVALID_ARGS", "{tool}");
            }
            assert_eq!(call("rest_collection_create", json!({ "projectId": p["id"], "name": "x", "envId": "env_of_nobody" })).await.unwrap_err().code, "INVALID_ARGS");
            // Every call left one audit row.
            let page = crate::ai_bridge::audit::list(&store::open().unwrap(), &Default::default()).unwrap();
            assert!(page.entries.len() >= 8, "{}", page.entries.len());
        });
    });
}

/// Review F2: every AI read is redacted, so writing what it read back would overwrite a real secret with
/// the marker. Such a write is refused before any confirm; a real change to a hidden value is called out.
#[test]
fn rest_ai_cannot_write_redacted_values_back() {
    isolated("rest_ai_cannot_write_redacted_values_back", || {
        setup();
        run(async {
            set(Perm::Allow, &[READ, EDIT]);
            let mut conn = rest_store::open().unwrap();
            let p = rest_store::create_project(&mut conn, "Pay").unwrap();
            let c = rest_store::create_collection(&mut conn, p["id"].as_str().unwrap(), None, "API").unwrap();
            let fields = json!({ "name": "Me", "url": "https://good.invalid/me?token=url-secret-998877", "headers": [{ "key": "X-Api-Key", "value": "abc123-key-secret", "enabled": true }], "body": { "mode": "json", "content": "{\"password\":\"body-secret-5566\"}" } });
            let r = rest_store::create_request(&mut conn, c["id"].as_str().unwrap(), fields.as_object().unwrap(), None).unwrap();
            let rid = r["id"].as_str().unwrap().to_owned();
            let stored = || rows("requests").into_iter().find(|x| x["id"] == rid.as_str()).unwrap();
            let original = stored();

            // Read, then send the whole headers array back with one new header; the same for url and body.
            let listed = ok("rest_collections_list", call("rest_collections_list", json!({})).await);
            let read = listed["requests"].as_array().unwrap().iter().find(|x| x["id"] == rid.as_str()).unwrap().clone();
            let mut headers = read["headers"].as_array().unwrap().clone();
            assert_eq!(headers[0]["value"], "[redacted]");
            headers.push(json!({ "key": "Accept", "value": "application/json", "enabled": true }));
            let shown = presenter(true);
            for request in [json!({ "headers": headers }), json!({ "url": read["url"] }), json!({ "body": read["body"] })] {
                let err = call("rest_request_update", json!({ "id": rid, "request": request })).await.unwrap_err();
                assert_eq!(err.code, "INVALID_ARGS", "{request}");
            }
            let err = call("rest_request_create", json!({ "collectionId": c["id"], "request": { "name": "Copy", "method": "GET", "url": read["url"] } })).await.unwrap_err();
            assert_eq!(err.code, "INVALID_ARGS");
            assert_eq!(stored(), original, "nothing was overwritten");
            assert_eq!(rows("requests").len(), 1);
            assert!(shown.shown.lock().unwrap().is_empty(), "refused before any confirm");

            // A real new value for a credential row: the diff hides both sides, so the confirm says so.
            set(Perm::Ask, &[EDIT]);
            let shown = presenter(false);
            let change = json!({ "id": rid, "request": { "headers": [{ "key": "X-Api-Key", "value": "ai-chosen-value-1", "enabled": true }] } });
            assert_eq!(call("rest_request_update", change).await.unwrap_err().code, "CONFIRM_REJECTED");
            let asked = shown.shown.lock().unwrap()[0].summary.clone();
            assert!(asked.operation.contains("credential value that the diff below hides"), "{}", asked.operation);
            // A visible-only change does not carry the warning.
            assert_eq!(call("rest_request_update", json!({ "id": rid, "request": { "name": "Me v2" } })).await.unwrap_err().code, "CONFIRM_REJECTED");
            assert!(!shown.shown.lock().unwrap()[1].summary.operation.contains("hides"));
            assert_eq!(stored(), original);
        });
    });
}

static KEYCHAIN_SAVES: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

struct CountingKeychain(crate::rest::keychain::MockKeychain);

impl crate::rest::keychain::KeychainAdapter for CountingKeychain {
    fn save(&self, service: &str, account: &str, plaintext: &str) -> Result<(), String> {
        KEYCHAIN_SAVES.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.0.save(service, account, plaintext)
    }
    fn get(&self, service: &str, account: &str) -> Result<Option<String>, String> {
        self.0.get(service, account)
    }
    fn delete(&self, service: &str, account: &str) -> Result<(), String> {
        self.0.delete(service, account)
    }
}

/// Review F4: a cURL import into a missing collection fails before its credential reaches the keychain.
#[test]
fn rest_import_curl_into_missing_collection_leaves_no_secret() {
    isolated("rest_import_curl_into_missing_collection_leaves_no_secret", || {
        // Installed before setup(): the adapter is set once per process.
        crate::rest::keychain::set_adapter_for_tests(Box::new(CountingKeychain(crate::rest::keychain::MockKeychain::new())));
        setup();
        run(async {
            set(Perm::Allow, &[READ, IMPORT_CURL]);
            let err = call("rest_import_curl", json!({ "collectionId": "col_gone", "curl": "curl https://x.invalid -H 'Authorization: Bearer orphan-token-12345678'" })).await.unwrap_err();
            assert_eq!(err.code, "INVALID_ARGS");
            assert!(err.message_en.contains("no REST collection"), "{}", err.message_en);
            assert_eq!(KEYCHAIN_SAVES.load(std::sync::atomic::Ordering::SeqCst), 0, "no orphaned keychain secret");
            assert!(rows("requests").is_empty());
        });
    });
}

#[test]
fn a_send_with_secrets_is_worded_and_its_preview_stays_the_request() {
    isolated("a_send_with_secrets_is_worded_and_its_preview_stays_the_request", || {
        setup();
        run(async {
            // Refused by the owner: nothing is sent (the address is reserved and never reached).
            let shown = presenter(false);
            let request = json!({
                "method": "post",
                "url": "https://api.uat.example.invalid/v1/orders/ORD-20261202-00017/refund",
                "headers": [{ "key": "Content-Type", "value": "application/json", "enabled": true }, { "key": "X-Off", "value": "1", "enabled": false }],
                "body": { "mode": "json", "content": "{\"amount\":\"137.00\",\"reason\":\"QA refund test\"}" }
            });
            let args = json!({ "request": request, "secretRefs": [{ "path": "headers.Authorization", "handleId": "rest:secret:example" }] });
            assert_eq!(call("rest_send_with_secrets", args.clone()).await.unwrap_err().code, "CONFIRM_REJECTED");
            let asked = shown.shown.lock().unwrap()[0].summary.clone();
            assert_eq!(asked.payload_preview, args["request"].to_string(), "the audit's shape comes from the same preview as before");
            assert_eq!(asked.diff, None);
            crate::ai_bridge::readable::assert_fixture("rest-send", "rest_send_with_secrets", &asked);
            // The first screen: the address whole, the verb, and the body with the stored credentials it carries.
            let first = crate::ai_bridge::readable::facts("rest_send_with_secrets", None, None, &asked.cleaned());
            assert_eq!(first.object.value.zh, "POST https://api.uat.example.invalid/v1/orders/ORD-20261202-00017/refund");
            assert_eq!(first.action.value.zh, "带保存的凭据发请求");
            assert_eq!(first.strip.iter().filter_map(|r| r.raw_key.as_deref()).collect::<Vec<_>>(), ["body", "secretRefs"]);
            let words = asked.readable.expect("a REST send is worded");
            assert_eq!(words.headline.zh, "发 POST 请求到 api.uat.example.invalid");
            let rows: Vec<_> = words.sections.iter().flat_map(|s| s.rows.clone()).collect();
            let value = |key: &str| rows.iter().find(|r| r.raw_key.as_deref() == Some(key)).map(|r| r.value.clone()).unwrap();
            use crate::ai_bridge::readable::{code, list, text, ReadableValue};
            assert_eq!(value("url"), ReadableValue::Link { url: "https://api.uat.example.invalid/v1/orders/ORD-20261202-00017/refund".into(), text: None });
            assert_eq!(value("body"), code("{\n  \"amount\": \"137.00\",\n  \"reason\": \"QA refund test\"\n}"));
            assert_eq!(value("secretRefs"), list(["headers.Authorization"]));
            assert!(rows.iter().any(|r| r.label.zh == "Content-Type" && r.value == text("application/json")));
            assert!(!rows.iter().any(|r| r.label.zh == "X-Off"), "a header turned off is not sent, so not listed");
            assert!(words.warnings.iter().any(|w| w.text.zh == "POST 请求可能会改数据"));
        });
    });
}
