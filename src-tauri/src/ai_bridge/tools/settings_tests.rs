//! Settings and Sites tools end to end, each test in its own child process with a private fixture database (never
//! ~/.penguin), the in-memory keychain and the bridge's own test database (the pattern of `tools/tests.rs`).
//! `ai_bridge::tests::every_tool_refuses_under_deny_and_checks_arguments` covers Deny and argument checks as well.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use super::*;
use crate::ai_bridge::{confirm, dispatch, permissions, registry, store, BridgeError, Perm};

const CHILD: &str = "PENGUIN_AI_SETTINGS_TEST_CHILD";

fn isolated(name: &str, body: impl FnOnce()) {
    if std::env::var_os(CHILD).is_some() {
        body();
        return;
    }
    let root = crate::startup::test_support::OwnedFixture::new();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", &format!("ai_bridge::tools::settings::tests::{name}"), "--nocapture", "--test-threads=1", "--include-ignored"])
        .env(CHILD, "1")
        .env("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT", root.path())
        .output()
        .unwrap();
    let stdout = String::from_utf8_lossy(&output.stdout);
    assert!(output.status.success() && stdout.contains("1 passed"), "{name} failed:\n{stdout}\n{}", String::from_utf8_lossy(&output.stderr));
}

struct Presenter {
    approve: bool,
    /// Answers "don't ask again for 1 hour" when the dialog offers it.
    remember: bool,
    shown: Mutex<Vec<confirm::Request>>,
}

impl confirm::Presenter for Presenter {
    fn present(&self, request: &confirm::Request) -> bool {
        self.shown.lock().unwrap().push(request.clone());
        let (id, approve, remember) = (request.id.clone(), self.approve, self.remember && request.can_remember);
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(10));
            confirm::respond(&id, approve, remember);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

fn presenter(approve: bool) -> Arc<Presenter> {
    presenter_with(approve, false)
}

fn presenter_with(approve: bool, remember: bool) -> Arc<Presenter> {
    let p = Arc::new(Presenter { approve, remember, shown: Mutex::new(Vec::new()) });
    confirm::set_presenter(Some(p.clone() as Arc<dyn confirm::Presenter>));
    p
}

/// The window, faked: keeps every request and answers it (`Err` text: the window refused).
fn window(answer: Result<(), &'static str>) -> Arc<Mutex<Vec<Value>>> {
    let seen: Arc<Mutex<Vec<Value>>> = Arc::default();
    let keep = seen.clone();
    set_sink(Some(Arc::new(move |request: &Value| {
        keep.lock().unwrap().push(request.clone());
        if let Some(id) = request["id"].as_str().map(str::to_owned) {
            let args = request["args"].clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(5));
                match answer {
                    Ok(()) => assert!(settings_ai_applied(id, Some(args), None)),
                    Err(message) => assert!(settings_ai_applied(id, None, Some(message.into()))),
                }
            });
        }
        true
    })));
    seen
}

fn setup() {
    let root = std::path::PathBuf::from(std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap());
    let db = crate::db::product_db_path_for_tests().unwrap();
    assert!(db.starts_with(std::fs::canonicalize(&root).unwrap()), "the product DB must be the fixture's: {db:?}");
    crate::rest::keychain::set_adapter_for_tests(Box::new(crate::rest::keychain::MockKeychain::new()));
    store::use_test_db(Some(root.join("bridge.sqlite3")));
    confirm::forget_all();
    registry::ensure_registered();
    set_sink(None);
}

fn set(cap: &Capability, site: Option<&str>, perm: Perm) {
    permissions::set(&store::open().unwrap(), cap, site, None, Some(perm)).unwrap();
}

fn cap_of(tool: &str) -> Capability {
    registry::tool(tool).unwrap().cap
}

async fn call(tool: &str, args: Value) -> Result<Value, BridgeError> {
    dispatch("settings-test", tool, args, Some("test".into())).await
}

fn ok(tool: &str, result: Result<Value, BridgeError>) -> Value {
    result.unwrap_or_else(|e| panic!("{tool}: {e:?}"))
}

fn code(result: Result<Value, BridgeError>) -> String {
    result.unwrap_err().code
}

fn put(key: &str, value: Value) {
    let text = value.as_str().map(str::to_owned).unwrap_or_else(|| value.to_string());
    crate::db::app_value_set_internal(key.into(), text).unwrap();
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap()
}

#[test]
fn credential_names_are_never_the_ais() {
    for name in ["TOKEN", "Authorization", "x-api-key", "HMAC_PAY_KEY", "pay_hmac_key", "Cookie", "DB_PASSWORD", "session_id", "x-signature", "DB_PASS", "PASS", "db.pass", "JWT", "BEARER_TOKEN", "Bearer", "BASIC_AUTH", "AUTH", "X-Auth-Key"] {
        assert!(credential_name(name), "{name}");
    }
    for name in ["URL", "GRPC_URL", "X_ENV_TAG", "HMAC_PAY_SERVICE", "x-request-id", "SDK_URL", "PASSPORT_NO", "BYPASS_CACHE", "AUTHOR", "x-author-id", "COMPASS"] {
        assert!(!credential_name(name), "{name}");
    }
}

#[test]
fn settings_reads_allow_path_and_secrets_stay_in_the_app() {
    isolated("settings_reads_allow_path_and_secrets_stay_in_the_app", || {
        setup();
        runtime().block_on(async {
            // Defaults before anything is stored.
            let looks = ok("settings_appearance_get", call("settings_appearance_get", json!({})).await);
            assert_eq!(looks, json!({ "theme": "penguin", "layout": "tako", "userName": "", "language": "zh" }));
            assert_eq!(ok("settings_broker_defaults_get", call("settings_broker_defaults_get", json!({})).await)["namespace"], "default");

            put("penguin-theme", json!("light"));
            put("penguin-layout", json!("avren"));
            put("penguin-username", json!("Owner"));
            put("penguin.workbench.language", json!("en"));
            put("penguin-default-web-transport", json!("connect"));
            put("penguin-max-history", json!("200"));
            put("penguin-rest-history-max", json!("1000"));
            put("penguin-default-headers", json!({ "grpc": [{ "key": "Authorization", "value": "Bearer abcdefghijklmnop", "enabled": true }, { "key": "x-env-tag", "value": "qat", "enabled": true }, { "key": "X-Access-Key", "value": "abc123", "enabled": true }] }));
            put("penguin.broker.connectionDefaults", json!({ "tenant": "fpms", "namespace": "ops", "timeoutMs": 30000, "tlsVerify": false }));
            put(
                "penguin-grpc-environments",
                json!([{ "id": "g1", "name": "QAT", "site": "CP", "variables": [
                    { "key": "GRPC_URL", "value": "10.0.0.1:9090" },
                    { "key": "TOKEN", "value": "tok-plain-777777" },
                    { "key": "HMAC_PAY_SERVICE", "value": "pay-svc" },
                    { "key": "HMAC_PAY_KEY", "value": SIGNING_KEY_SET },
                    { "key": "HMAC_RISK_SERVICE", "value": "risk-svc" }
                ] }]),
            );
            crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();

            assert_eq!(ok("settings_appearance_get", call("settings_appearance_get", json!({})).await), json!({ "theme": "light", "layout": "avren", "userName": "Owner", "language": "en" }));
            let requests = ok("settings_requests_get", call("settings_requests_get", json!({})).await);
            assert_eq!(requests["defaultWebTransport"], "connect");
            assert_eq!(requests["clientHistorySize"], 200);
            assert_eq!(requests["restHistorySize"], 1000);
            let text = requests.to_string();
            assert!(!text.contains("abcdefghijklmnop") && !text.contains("abc123"), "{text}");
            assert!(text.contains("x-env-tag") && text.contains("qat"), "{text}");
            assert_eq!(
                ok("settings_broker_defaults_get", call("settings_broker_defaults_get", json!({})).await),
                json!({ "tenant": "fpms", "namespace": "ops", "timeoutMs": 30000, "tlsVerify": false })
            );
            let signing = ok("settings_signing_list", call("settings_signing_list", json!({})).await);
            assert_eq!(signing["total"], 2, "{signing}");
            let pay = signing["items"].as_array().unwrap().iter().find(|i| i["alias"] == "PAY").unwrap();
            assert_eq!(pay["service"], "pay-svc");
            assert_eq!(pay["keySaved"], true);
            let risk = signing["items"].as_array().unwrap().iter().find(|i| i["alias"] == "RISK").unwrap();
            assert_eq!(risk["keySaved"], false);
            assert!(!signing.to_string().contains("tok-plain-777777"));
            assert_eq!(ok("settings_signing_list", call("settings_signing_list", json!({ "site": "NP" })).await)["total"], 0);

            // An invalid stored value reads as the default, as the UI reads it.
            put("penguin-layout", json!("grid"));
            assert_eq!(ok("settings_appearance_get", call("settings_appearance_get", json!({})).await)["layout"], "tako");
            put("penguin.broker.connectionDefaults", json!({ "tenant": "bad tenant", "namespace": "ops", "timeoutMs": 1, "tlsVerify": true }));
            assert_eq!(ok("settings_broker_defaults_get", call("settings_broker_defaults_get", json!({})).await)["tenant"], "public");
        });
    });
}

#[test]
fn settings_changes_go_through_the_window_after_the_owner_approves() {
    isolated("settings_changes_go_through_the_window_after_the_owner_approves", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        runtime().block_on(async {
            put("penguin-theme", json!("dark"));
            let answer = ok("settings_appearance_set", call("settings_appearance_set", json!({ "theme": "penguin", "language": "en" })).await);
            assert_eq!(answer, json!({ "theme": "penguin", "language": "en" }));
            ok("settings_requests_set", call("settings_requests_set", json!({ "clientHistorySize": 1000, "defaultHeaders": { "protocol": "grpc", "set": { "x-env-tag": "uat" }, "remove": ["x-old"] } })).await);
            ok("settings_broker_defaults_set", call("settings_broker_defaults_set", json!({ "tenant": "fpms", "tlsVerify": true })).await);
            ok("settings_client_env_set", call("settings_client_env_set", json!({ "site": "CP", "env": "QAT", "set": { "X_ENV_TAG": "qat", "HMAC_PAY_SERVICE": "pay" }, "remove": ["OLD"] })).await);
            ok("settings_appearance_set", call("settings_appearance_set", json!({ "layout": "avren" })).await);
        });
        let ops: Vec<String> = seen.lock().unwrap().iter().map(|r| r["op"].as_str().unwrap().to_string()).collect();
        assert_eq!(ops, ["appearance", "requests", "broker_defaults", "client_env", "appearance"]);
        assert_eq!(seen.lock().unwrap()[4]["args"], json!({ "layout": "avren" }), "the window applies the layout as Settings does");
        let shown = shown.shown.lock().unwrap();
        assert_eq!(shown.len(), 5, "every change asks the owner first");
        let (before, after) = shown[4].summary.diff.clone().expect("a layout change shows its diff");
        let (before, after): (Value, Value) = (serde_json::from_str(&before).unwrap(), serde_json::from_str(&after).unwrap());
        assert_eq!((before["layout"].clone(), after["layout"].clone()), (json!("tako"), json!("avren")));
        let (before, after) = shown[0].summary.diff.clone().expect("appearance shows its diff");
        assert!(before.contains("\"dark\"") && after.contains("\"penguin\""), "{before} -> {after}");
        assert_eq!(shown[3].site.as_deref(), Some("CP"));
        assert_eq!(shown[3].env.as_deref(), Some("QAT"));
        assert_eq!(shown[3].capability, "settings.client_env_edit");
        // The previews (the audit's shape) are the arguments exactly as before; the plain view lists what changes.
        let headers = json!({ "clientHistorySize": 1000, "defaultHeaders": { "protocol": "grpc", "set": { "x-env-tag": "uat" }, "remove": ["x-old"] } });
        assert_eq!(shown[1].summary.payload_preview, headers.to_string());
        assert_eq!(shown[0].summary.payload_preview, json!({ "theme": "penguin", "language": "en" }).to_string());
        // An object argument shows in the diff too: every header it sets is there after.
        let (before, after) = shown[1].summary.diff.clone().expect("requests show their diff");
        let (before, after): (Value, Value) = (serde_json::from_str(&before).unwrap(), serde_json::from_str(&after).unwrap());
        assert_eq!(after["defaultHeaders"]["grpc"]["x-env-tag"], "uat", "{after}");
        assert_eq!(before["defaultHeaders"]["grpc"].get("x-env-tag"), None);
        assert_eq!((before["clientHistorySize"].clone(), after["clientHistorySize"].clone()), (json!(500), json!(1000)));
        use crate::ai_bridge::readable::{ReadableValue, RowChange};
        crate::ai_bridge::readable::assert_fixture("settings-requests", "settings_requests_set", &shown[1].summary);
        let words = shown[1].summary.readable.clone().expect("settings are worded");
        let rows: Vec<_> = words.sections.iter().flat_map(|s| s.rows.clone()).collect();
        let header = rows.iter().find(|r| r.raw_key.as_deref() == Some("defaultHeaders.grpc.x-env-tag")).expect("the header change is listed");
        assert_eq!((header.change, header.value.clone()), (Some(RowChange::Add), ReadableValue::Change { before: None, after: Some("uat".into()) }));
        assert!(rows.iter().any(|r| r.raw_key.as_deref() == Some("clientHistorySize") && r.change == Some(RowChange::Change)));
        assert!(!rows.iter().any(|r| r.raw_key.as_deref() == Some("restHistorySize")), "only what changes");
        let env = shown[3].summary.readable.clone().unwrap();
        assert_eq!(env.headline.zh, "修改 CP QAT 的 Client 环境变量");
        assert!(env.sections[0].rows.iter().any(|r| r.label.zh == "OLD" && r.change == Some(RowChange::Remove)));
    });
}

#[test]
fn credentials_and_empty_changes_are_refused_before_the_owner_is_asked() {
    isolated("credentials_and_empty_changes_are_refused_before_the_owner_is_asked", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        runtime().block_on(async {
            assert_eq!(code(call("settings_client_env_set", json!({ "site": "CP", "env": "QAT", "set": { "TOKEN": "abc" } })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_client_env_set", json!({ "site": "CP", "env": "QAT", "remove": ["HMAC_PAY_KEY"] })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_client_env_set", json!({ "site": "CP", "env": "QAT", "set": { "bad name": "x" } })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_client_env_set", json!({ "site": "CP", "env": "QAT" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_requests_set", json!({ "defaultHeaders": { "protocol": "grpc", "set": { "Authorization": "Bearer x" } } })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_requests_set", json!({ "defaultHeaders": { "protocol": "grpc", "remove": ["Cookie"] } })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_requests_set", json!({ "clientHistorySize": 300 })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_appearance_set", json!({})).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_appearance_set", json!({ "userName": "   " })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_appearance_set", json!({ "theme": "neon" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_appearance_set", json!({ "layout": "grid" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_broker_defaults_set", json!({ "timeoutMs": 500 })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_broker_defaults_set", json!({ "tenant": "a/b" })).await), "INVALID_ARGS");
        });
        assert!(shown.shown.lock().unwrap().is_empty());
        assert!(seen.lock().unwrap().is_empty());
    });
}

#[test]
fn no_window_or_a_refusing_window_changes_nothing() {
    isolated("no_window_or_a_refusing_window_changes_nothing", || {
        setup();
        set(&APPEARANCE_EDIT, None, Perm::Allow);
        runtime().block_on(async {
            let error = call("settings_appearance_set", json!({ "theme": "dark" })).await.unwrap_err();
            assert_eq!(error.code, "FAILED");
            assert!(error.message_en.contains("not ready"), "{error:?}");
            window(Err("theme duck is not one of Penguin's themes"));
            let error = call("settings_appearance_set", json!({ "theme": "dark" })).await.unwrap_err();
            assert_eq!(error.code, "FAILED");
            assert!(error.message_en.contains("not one of Penguin's themes"), "{error:?}");
            // An answer nobody waits for is dropped.
            assert!(!settings_ai_applied("no-such-request".into(), None, None));
        });
    });
}

#[test]
fn ask_rejected_changes_nothing() {
    isolated("ask_rejected_changes_nothing", || {
        setup();
        presenter(false);
        let seen = window(Ok(()));
        runtime().block_on(async {
            for (tool, args) in [
                ("settings_appearance_set", json!({ "language": "en" })),
                ("settings_requests_set", json!({ "restHistorySize": 500 })),
                ("settings_broker_defaults_set", json!({ "namespace": "x" })),
                ("settings_client_env_set", json!({ "site": "CP", "env": "QAT", "set": { "URL": "http://a" } })),
            ] {
                assert_eq!(code(call(tool, args).await), "CONFIRM_REJECTED", "{tool}");
            }
        });
        assert!(seen.lock().unwrap().is_empty());
    });
}

#[test]
fn per_site_rows_apply_to_client_variables_and_sites() {
    isolated("per_site_rows_apply_to_client_variables_and_sites", || {
        setup();
        let seen = window(Ok(()));
        set(&CLIENT_ENV_EDIT, None, Perm::Allow);
        set(&CLIENT_ENV_EDIT, Some("CP"), Perm::Deny);
        let (edit, shared) = (cap_of("site_env_upsert"), cap_of("jenkins_url_set"));
        assert!(edit.needs_site && !shared.needs_site);
        assert_eq!(cap_of("sites_upsert"), edit);
        assert_eq!(cap_of("sites_merge"), shared);
        set(&edit, None, Perm::Allow);
        set(&shared, None, Perm::Allow);
        runtime().block_on(async {
            assert_eq!(code(call("settings_client_env_set", json!({ "site": "CP", "env": "QAT", "set": { "URL": "http://a" } })).await), "PERMISSION_DENIED");
            ok("settings_client_env_set", call("settings_client_env_set", json!({ "site": "NP", "env": "QAT", "set": { "URL": "http://a" } })).await);

            ok("sites_upsert", call("sites_upsert", json!({ "key": "CP" })).await);
            ok("sites_upsert", call("sites_upsert", json!({ "key": "NP" })).await);
            ok("site_env_upsert", call("site_env_upsert", json!({ "site": "CP", "env": "QAT" })).await);
            set(&edit, Some("CP"), Perm::Deny);
            assert_eq!(code(call("site_env_upsert", json!({ "site": "CP", "env": "UAT" })).await), "PERMISSION_DENIED");
            assert_eq!(code(call("sites_upsert", json!({ "key": "XX", "previous_key": "CP" })).await), "PERMISSION_DENIED", "a rename acts on the site it renames");
            ok("site_env_upsert", call("site_env_upsert", json!({ "site": "NP", "env": "UAT" })).await);
            // A shared operation has no per-site row.
            ok("jenkins_url_set", call("jenkins_url_set", json!({ "url": "http://jenkins.example.invalid" })).await);
            let listed = ok("sites_list", call("sites_list", json!({})).await);
            assert!(listed.to_string().contains("\"QAT\""), "the denied calls changed nothing: {listed}");
        });
        let ops: Vec<String> = seen.lock().unwrap().iter().map(|r| r["op"].as_str().unwrap().to_string()).collect();
        assert_eq!(ops.first().map(String::as_str), Some("client_env"));
        // Each allowed sites change first lets the window's queued list writes land, then refreshes it.
        assert!(ops[1..].chunks(2).all(|pair| pair == ["sites_prepare", "sites"]) && ops.len() == 1 + 2 * 5, "{ops:?}");
    });
}

const SIGNING_KEY_TEXT: &str = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";

#[test]
fn a_signing_key_is_write_only_from_the_dialog_to_the_answer() {
    isolated("a_signing_key_is_write_only_from_the_dialog_to_the_answer", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        let answer_text = runtime().block_on(async {
            let args = json!({ "site": "CP", "env": "QAT", "service": "fpms-nt-payment", "key": SIGNING_KEY_TEXT });
            let answer = ok("settings_signing_set", call("settings_signing_set", args).await);
            assert_eq!(answer, json!({ "saved": true, "site": "CP", "env": "QAT", "service": "fpms-nt-payment", "keySaved": true }));
            let answer_text = answer.to_string();
            ok("settings_signing_set", call("settings_signing_set", json!({ "site": "CP", "env": "QAT", "service": "new-name", "renameFrom": "fpms-nt-payment" })).await);
            // Checked before the owner is asked: a key that is not one, a service no receiver can have.
            assert_eq!(code(call("settings_signing_set", json!({ "site": "CP", "env": "QAT", "service": "a", "key": "NOT-HEX" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_signing_set", json!({ "site": "CP", "env": "QAT", "service": "has space" })).await), "INVALID_ARGS");
            answer_text
        });
        // The window gets the key (it writes the keychain as the Client signing dialog does), and the owner sees it in
        // full in the dialog's readable view (owner rule); the preview, the answer and the audit never hold it.
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert_eq!((seen[0]["op"].as_str(), seen[0]["args"]["key"].as_str()), (Some("signing"), Some(SIGNING_KEY_TEXT)));
        let shown = shown.shown.lock().unwrap();
        assert_eq!(shown.len(), 2);
        assert_eq!(shown[0].capability, "settings.signing_edit");
        assert_eq!((shown[0].site.as_deref(), shown[0].env.as_deref()), (Some("CP"), Some("QAT")));
        assert_eq!(shown[0].summary.title, "修改请求签名（含密钥）");
        assert!(shown[0].summary.payload_preview.contains("••••"), "{:?}", shown[0].summary);
        assert!(shown[1].summary.operation.contains("rename"), "{:?}", shown[1].summary);
        let words = shown[0].summary.readable.clone().expect("signing is worded");
        assert!(words.sections.iter().flat_map(|s| &s.rows).any(|r| r.raw_key.as_deref() == Some("key") && r.value == crate::ai_bridge::readable::code(SIGNING_KEY_TEXT)));
        for dialog in shown.iter() {
            let s = &dialog.summary;
            let outside_readable = format!("{}{}{}{}{:?}{:?}", s.title, s.target, s.operation, s.payload_preview, s.diff, s.ai_reason);
            assert!(!outside_readable.contains(SIGNING_KEY_TEXT), "{outside_readable}");
        }
        assert!(!answer_text.contains(SIGNING_KEY_TEXT), "{answer_text}");
        let audit: String = store::open()
            .unwrap()
            .query_row("SELECT group_concat(title||target||operation||payload_shape, '|') FROM ai_audit_log", [], |r| r.get(0))
            .unwrap();
        assert!(!audit.contains(SIGNING_KEY_TEXT), "{audit}");
    });
}

struct VaultAt(String);

impl crate::ops::Places for VaultAt {
    fn vault(&self, _site: &str, _env: &str) -> Result<crate::ops::vault::Target, BridgeError> {
        crate::ops::vault::Target::new(&self.0, zeroize::Zeroizing::new("hvs.test".into()))
    }
    fn argocd(&self, _site: &str, _env: &str) -> Result<crate::ops::argocd::Target, BridgeError> {
        unreachable!()
    }
    fn jenkins(&self) -> Result<crate::ops::jenkins::Target, BridgeError> {
        unreachable!()
    }
    fn grafana(&self) -> Result<crate::ops::grafana::Target, BridgeError> {
        unreachable!()
    }
    fn sls(&self) -> Result<crate::ops::sls::Target, BridgeError> {
        unreachable!()
    }
    fn address(&self, _site: &str, _env: &str, _kind: crate::sites::Endpoint) -> Option<String> {
        None
    }
    fn record(&self, _site: &str, _env: &str, _kind: crate::sites::Endpoint, _url: &str, _status: &'static str) {}
}

async fn copy(args: Value, places: &VaultAt) -> Result<Value, BridgeError> {
    let ctx = Arc::new(crate::ai_bridge::CallContext {
        client: "settings-test".into(),
        tool: "vault_copy_to_keychain",
        reason: None,
        authorized: Default::default(),
        audit_id: Default::default(),
        granted: Default::default(),
        dialogs: Default::default(),
        committing: Default::default(),
        import_held: Default::default(),
    });
    crate::ai_bridge::CALL.scope(ctx, copy_from_vault_in(args, places)).await
}

#[test]
fn a_vault_value_reaches_the_keychain_without_passing_through_the_ai() {
    isolated("a_vault_value_reaches_the_keychain_without_passing_through_the_ai", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        runtime().block_on(async {
            let mock = crate::ops::http::mock::serve(|req| {
                let secret = json!({ "verify": { "requesters": { "fpms-nt-payment": { "keys": [SIGNING_KEY_TEXT] } } }, "plain": "not-a-key" });
                if req.path.contains("/data/pay/qat") {
                    crate::ops::http::mock::Resp::json(200, json!({ "data": { "data": { "REQUEST_SIGNING": secret.to_string() }, "metadata": { "version": 3, "deletion_time": "", "destroyed": false } } }))
                } else {
                    crate::ops::http::mock::Resp::json(404, json!({ "errors": [] }))
                }
            })
            .await;
            let places = VaultAt(mock.url.clone());
            let args = |field: &str, path: &str| {
                json!({ "site": "CP", "env": "QAT", "mount": "kv", "path": path, "field": field, "target": { "kind": "client_signing", "service": "fpms-nt-payment" } })
            };
            let answer = copy(args("REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys[0]", "pay/qat"), &places).await.unwrap();
            assert_eq!(answer, json!({ "saved": true, "target": { "kind": "client_signing", "site": "CP", "env": "QAT", "service": "fpms-nt-payment" } }));
            let not_a_key = copy(args("REQUEST_SIGNING.plain", "pay/qat"), &places).await.unwrap_err();
            assert!(not_a_key.message_en.contains("not a signing key"), "{not_a_key:?}");
            let nothing = copy(args("REQUEST_SIGNING.verify.requesters.other.keys[0]", "pay/qat"), &places).await.unwrap_err();
            assert_eq!(nothing.message_en, not_a_key.message_en, "a missing field reads like a value that is not a key");
            let not_text = copy(args("REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys", "pay/qat"), &places).await.unwrap_err();
            assert_eq!(not_text.message_en, not_a_key.message_en, "and so does a value that is not text");
            let no_secret = copy(args("A", "pay/missing"), &places).await.unwrap_err();
            assert!(no_secret.message_en.contains("no current version"), "{no_secret:?}");
            for error in [&not_a_key, &nothing, &no_secret] {
                assert!(!format!("{error:?}").contains(SIGNING_KEY_TEXT));
            }
            // Another site × environment as the target: both are asked about.
            let mut elsewhere = args("REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys[0]", "pay/qat");
            elsewhere["target"]["site"] = json!("NP");
            copy(elsewhere, &places).await.unwrap();
            // Through the bridge with no Vault address set: refused after the owner's answer, nothing saved.
            assert_eq!(code(call("vault_copy_to_keychain", args("A", "pay/qat")).await), "NOT_CONFIGURED");
        });
        let seen = seen.lock().unwrap();
        assert_eq!(seen.len(), 2, "only the two copies that found a key reach the window");
        assert_eq!(seen[0]["op"], "signing");
        assert_eq!(seen[0]["args"], json!({ "site": "CP", "env": "QAT", "service": "fpms-nt-payment", "key": SIGNING_KEY_TEXT, "expectAddresses": [], "replaceKey": false }));
        assert_eq!(seen[1]["args"]["site"], "NP");
        let shown = shown.shown.lock().unwrap();
        assert_eq!(shown[0].capability, "vault.copy_to_keychain");
        assert_eq!(shown[0].summary.title, "从 Vault 复制密钥到 Penguin");
        assert!(shown[0].summary.target.contains("kv/pay/qat") && shown[0].summary.target.contains("Penguin") && shown[0].summary.target.contains("fpms-nt-payment"), "{:?}", shown[0].summary);
        let places: Vec<_> = shown.iter().map(|s| (s.site.clone().unwrap_or_default(), s.env.clone().unwrap_or_default())).collect();
        assert!(places.contains(&("NP".to_string(), "QAT".to_string())), "{places:?}");
        assert!(!format!("{shown:?}").contains(SIGNING_KEY_TEXT));
        assert_eq!(shown[0].summary.payload_preview, json!({ "site": "CP", "env": "QAT", "mount": "kv", "path": "pay/qat", "field": "REQUEST_SIGNING.verify.requesters.fpms-nt-payment.keys[0]", "target": { "kind": "client_signing", "service": "fpms-nt-payment" } }).to_string());
        let words = shown[0].summary.readable.clone().expect("the copy is worded");
        assert!(words.headline.zh.contains("CP QAT"), "{:?}", words.headline);
        assert!(words.sections.iter().flat_map(|s| &s.rows).any(|r| r.raw_key.as_deref() == Some("path") && r.value == crate::ai_bridge::readable::text("kv/pay/qat")));
    });
}

#[test]
fn the_dialog_shows_where_signed_requests_go_even_when_the_ai_set_the_address() {
    isolated("the_dialog_shows_where_signed_requests_go_even_when_the_ai_set_the_address", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();
        // What the window stores after settings_client_env_set pointed an environment without a key at another host.
        put("penguin-grpc-web-environments", json!([{ "id": "w1", "name": "LOCAL", "site": "CP", "variables": [{ "key": "URL", "value": "https://elsewhere.example.invalid/api" }] }]));
        runtime().block_on(async {
            let mock = crate::ops::http::mock::serve(|_| {
                let secret = json!({ "keys": [SIGNING_KEY_TEXT] });
                crate::ops::http::mock::Resp::json(200, json!({ "data": { "data": { "S": secret.to_string() }, "metadata": { "version": 1, "deletion_time": "", "destroyed": false } } }))
            })
            .await;
            let args = json!({ "site": "CP", "env": "PROD", "mount": "kv", "path": "pay/prod", "field": "S.keys[0]", "target": { "kind": "client_signing", "env": "LOCAL", "service": "pay" } });
            copy(args, &VaultAt(mock.url.clone())).await.unwrap();
            ok("settings_signing_set", call("settings_signing_set", json!({ "site": "CP", "env": "LOCAL", "service": "pay", "key": SIGNING_KEY_TEXT })).await);
            // The AI cannot name the approved address itself: the schema knows no such argument.
            assert_eq!(code(call("settings_signing_set", json!({ "site": "CP", "env": "LOCAL", "service": "pay", "key": SIGNING_KEY_TEXT, "expectAddresses": [] })).await), "INVALID_ARGS");
            ok("settings_signing_set", call("settings_signing_set", json!({ "site": "CP", "env": "QAT", "service": "pay", "key": SIGNING_KEY_TEXT })).await);
        });
        let shown = shown.shown.lock().unwrap();
        let targets: Vec<&str> = shown.iter().map(|s| s.summary.target.as_str()).collect();
        // The copy asks at the source and at the target: both dialogs name the destination.
        assert_eq!(targets.len(), 4, "{targets:?}");
        for target in &targets[..3] {
            assert!(target.contains("签名请求将发往 https://elsewhere.example.invalid:443"), "{target}");
        }
        assert!(targets[3].contains("这个环境还没有地址"), "{}", targets[3]);
        // The window saves each key only while the address is still the one approved (aiSettingsApply.ts `signing`).
        let sent: Vec<Value> = seen.lock().unwrap().iter().map(|request| request["args"]["expectAddresses"].clone()).collect();
        assert_eq!(sent, [json!(["https://elsewhere.example.invalid/api"]), json!(["https://elsewhere.example.invalid/api"]), json!([])]);
    });
}

#[test]
fn a_copy_into_a_place_where_signing_changes_are_off_reads_no_vault_and_saves_nothing() {
    isolated("a_copy_into_a_place_where_signing_changes_are_off_reads_no_vault_and_saves_nothing", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        set(&VAULT_TO_KEYCHAIN, Some("CP"), Perm::Allow);
        set(&SIGNING_EDIT, Some("CP"), Perm::Deny);
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        runtime().block_on(async {
            let count = asked.clone();
            let mock = crate::ops::http::mock::serve(move |_| {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                crate::ops::http::mock::Resp::json(404, json!({ "errors": [] }))
            })
            .await;
            let args = json!({ "site": "CP", "env": "QAT", "mount": "kv", "path": "pay/qat", "field": "A", "target": { "kind": "client_signing", "service": "pay" } });
            assert_eq!(code(copy(args, &VaultAt(mock.url.clone())).await), "PERMISSION_DENIED");
        });
        assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 0, "Vault was not read");
        assert!(seen.lock().unwrap().is_empty(), "nothing reached the window");
        assert!(shown.shown.lock().unwrap().is_empty(), "the owner was not asked");
    });
}

#[test]
fn a_copy_from_a_place_where_the_owner_denied_vault_reads_reads_no_vault() {
    isolated("a_copy_from_a_place_where_the_owner_denied_vault_reads_reads_no_vault", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        set(&VAULT_TO_KEYCHAIN, Some("CP"), Perm::Allow);
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        runtime().block_on(async {
            let count = asked.clone();
            let mock = crate::ops::http::mock::serve(move |_| {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                crate::ops::http::mock::Resp::json(404, json!({ "errors": [] }))
            })
            .await;
            let args = json!({ "site": "CP", "env": "PROD", "mount": "kv", "path": "pay/prod", "field": "A", "target": { "kind": "client_signing", "service": "pay" } });
            set(&crate::ops::tools::VAULT_READ, Some("CP"), Perm::Deny);
            assert_eq!(code(copy(args.clone(), &VaultAt(mock.url.clone())).await), "PERMISSION_DENIED");
            set(&crate::ops::tools::VAULT_READ, Some("CP"), Perm::Ask);
            set(&crate::ops::tools::VAULT_LIST, Some("CP"), Perm::Deny);
            assert_eq!(code(copy(args, &VaultAt(mock.url.clone())).await), "PERMISSION_DENIED");
        });
        assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 0, "Vault was not read");
        assert!(seen.lock().unwrap().is_empty(), "nothing reached the window");
        assert!(shown.shown.lock().unwrap().is_empty(), "the owner was not asked");
    });
}

#[test]
fn a_copy_refused_at_the_target_reads_no_vault_and_saves_nothing() {
    isolated("a_copy_refused_at_the_target_reads_no_vault_and_saves_nothing", || {
        setup();
        presenter(true);
        let seen = window(Ok(()));
        set(&VAULT_TO_KEYCHAIN, Some("CP"), Perm::Allow);
        set(&VAULT_TO_KEYCHAIN, Some("NP"), Perm::Deny);
        let asked = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        runtime().block_on(async {
            let count = asked.clone();
            let mock = crate::ops::http::mock::serve(move |_| {
                count.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                crate::ops::http::mock::Resp::json(404, json!({ "errors": [] }))
            })
            .await;
            let args = json!({ "site": "CP", "env": "QAT", "mount": "kv", "path": "pay/qat", "field": "A", "target": { "kind": "client_signing", "site": "NP", "service": "pay" } });
            assert_eq!(code(copy(args, &VaultAt(mock.url.clone())).await), "PERMISSION_DENIED");
        });
        assert_eq!(asked.load(std::sync::atomic::Ordering::SeqCst), 0, "Vault was not read");
        assert!(seen.lock().unwrap().is_empty(), "nothing reached the window");
    });
}

#[test]
fn the_signing_dialog_names_the_address_of_an_environment_whose_name_is_not_its_code() {
    isolated("the_signing_dialog_names_the_address_of_an_environment_whose_name_is_not_its_code", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();
        // `QA T` lists as QA_T, and `QA.T` (same code) as QA_T_2.
        put("penguin-grpc-web-environments", json!([
            { "id": "w1", "name": "QA T", "site": "CP", "variables": [{ "key": "URL", "value": "https://first.example.invalid" }] },
            { "id": "w2", "name": "QA.T", "site": "CP", "variables": [{ "key": "URL", "value": "https://second.example.invalid" }] },
        ]));
        runtime().block_on(async {
            ok("settings_signing_set", call("settings_signing_set", json!({ "site": "CP", "env": "QA_T", "service": "pay", "key": SIGNING_KEY_TEXT })).await);
            ok("settings_signing_set", call("settings_signing_set", json!({ "site": "CP", "env": "QA_T_2", "service": "pay", "key": SIGNING_KEY_TEXT })).await);
        });
        let targets: Vec<String> = shown.shown.lock().unwrap().iter().map(|s| s.summary.target.clone()).collect();
        assert!(targets[0].contains("签名请求将发往 https://first.example.invalid:443"), "{}", targets[0]);
        assert!(targets[1].contains("签名请求将发往 https://second.example.invalid:443"), "{}", targets[1]);
        let sent: Vec<Value> = seen.lock().unwrap().iter().map(|request| request["args"]["expectAddresses"].clone()).collect();
        assert_eq!(sent, [json!(["https://first.example.invalid"]), json!(["https://second.example.invalid"])]);
    });
}

#[test]
fn a_key_that_replaces_a_saved_one_says_so_and_the_old_key_cannot_be_recovered() {
    isolated("a_key_that_replaces_a_saved_one_says_so_and_the_old_key_cannot_be_recovered", || {
        setup();
        let shown = presenter(true);
        let seen = window(Ok(()));
        crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();
        // QAT keeps a key for pay (its mark); UAT's key for pay is in the keychain only; PROD has none yet.
        put("penguin-grpc-web-environments", json!([
            { "id": "w1", "name": "QAT", "site": "CP", "variables": [{ "key": "HMAC_PAY_SERVICE", "value": "pay" }, { "key": "HMAC_PAY_KEY", "value": SIGNING_KEY_SET }] },
            { "id": "w2", "name": "UAT", "site": "CP", "variables": [{ "key": "HMAC_PAY_SERVICE", "value": "pay" }] },
            { "id": "w3", "name": "PROD", "site": "CP", "variables": [] },
        ]));
        let account = crate::client_signing::account("w2", "HMAC_PAY_KEY").unwrap();
        crate::rest::keychain::active_adapter().save(crate::client_signing::KEYCHAIN_SERVICE, &account, SIGNING_KEY_TEXT).unwrap();
        runtime().block_on(async {
            for env in ["QAT", "UAT", "PROD"] {
                ok("settings_signing_set", call("settings_signing_set", json!({ "site": "CP", "env": env, "service": "pay", "key": SIGNING_KEY_TEXT })).await);
            }
            let mock = crate::ops::http::mock::serve(|_| {
                let secret = json!({ "keys": [SIGNING_KEY_TEXT] });
                crate::ops::http::mock::Resp::json(200, json!({ "data": { "data": { "S": secret.to_string() }, "metadata": { "version": 1, "deletion_time": "", "destroyed": false } } }))
            })
            .await;
            let copy_args = |env: &str| json!({ "site": "CP", "env": env, "mount": "kv", "path": "pay", "field": "S.keys[0]", "target": { "kind": "client_signing", "service": "pay" } });
            copy(copy_args("QAT"), &VaultAt(mock.url.clone())).await.unwrap();
            copy(copy_args("PROD"), &VaultAt(mock.url.clone())).await.unwrap();
        });
        let shown = shown.shown.lock().unwrap();
        let replaced = |i: usize| shown[i].summary.title.contains("替换已保存的签名密钥（旧密钥将无法找回）") && shown[i].summary.diff.is_some() && shown[i].summary.operation.contains("cannot be recovered");
        assert!(replaced(0), "QAT (marked): {:?}", shown[0].summary);
        assert!(replaced(1), "UAT (keychain only): {:?}", shown[1].summary);
        assert!(!replaced(2) && shown[2].summary.title == "修改请求签名（含密钥）", "PROD has no key yet: {:?}", shown[2].summary);
        assert!(replaced(3) && shown[3].summary.title.starts_with("从 Vault 复制密钥到 Penguin"), "copy into QAT: {:?}", shown[3].summary);
        assert!(!replaced(4), "copy into PROD: {:?}", shown[4].summary);
        assert!(shown[4].summary.operation.ends_with("the value is never shown to the AI"), "the dialog shows the whole sentence, not a cut one: {}", shown[4].summary.operation);
        // The window overwrites a saved key only when the dialog said so (aiSettingsApply.ts `signing`).
        let flags: Vec<Value> = seen.lock().unwrap().iter().map(|request| request["args"]["replaceKey"].clone()).collect();
        assert_eq!(flags, [json!(true), json!(true), json!(false), json!(true), json!(false)]);
        // The AI cannot claim the owner agreed: the schema knows no such argument.
        drop(shown);
        runtime().block_on(async {
            assert_eq!(code(call("settings_signing_set", json!({ "site": "CP", "env": "QAT", "service": "pay", "key": SIGNING_KEY_TEXT, "replaceKey": true })).await), "INVALID_ARGS");
        });
    });
}

#[test]
fn a_remembered_approval_never_covers_replacing_a_saved_key() {
    isolated("a_remembered_approval_never_covers_replacing_a_saved_key", || {
        setup();
        let shown = presenter_with(true, true);
        let seen = window(Ok(()));
        crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();
        put("penguin-grpc-web-environments", json!([
            { "id": "w1", "name": "QAT", "site": "CP", "variables": [{ "key": "HMAC_PAY_SERVICE", "value": "pay" }] },
            { "id": "w2", "name": "PROD", "site": "CP", "variables": [{ "key": "HMAC_PAY_SERVICE", "value": "pay" }] },
        ]));
        // The window saves a key into the keychain; the fake window does not, so the test does it between calls.
        let key_saved = |env_id: &str| {
            let account = crate::client_signing::account(env_id, "HMAC_PAY_KEY").unwrap();
            crate::rest::keychain::active_adapter().save(crate::client_signing::KEYCHAIN_SERVICE, &account, SIGNING_KEY_TEXT).unwrap();
        };
        let set = || call("settings_signing_set", json!({ "site": "CP", "env": "QAT", "service": "pay", "key": SIGNING_KEY_TEXT }));
        runtime().block_on(async {
            ok("settings_signing_set", set().await); // asks; the owner says "don't ask again for 1 hour"
            ok("settings_signing_set", set().await); // remembered: still no key saved, nothing is replaced
            key_saved("w1");
            ok("settings_signing_set", set().await); // replaces K1: asks again, whatever was remembered
            let mock = crate::ops::http::mock::serve(|_| {
                let secret = json!({ "keys": [SIGNING_KEY_TEXT] });
                crate::ops::http::mock::Resp::json(200, json!({ "data": { "data": { "S": secret.to_string() }, "metadata": { "version": 1, "deletion_time": "", "destroyed": false } } }))
            })
            .await;
            let args = json!({ "site": "CP", "env": "PROD", "mount": "kv", "path": "pay", "field": "S.keys[0]", "target": { "kind": "client_signing", "service": "pay" } });
            copy(args.clone(), &VaultAt(mock.url.clone())).await.unwrap(); // asks; remembered
            copy(args.clone(), &VaultAt(mock.url.clone())).await.unwrap(); // remembered
            key_saved("w2");
            copy(args, &VaultAt(mock.url.clone())).await.unwrap(); // the same source again, now replacing: asks
        });
        let shown = shown.shown.lock().unwrap();
        let titles: Vec<&str> = shown.iter().map(|r| r.summary.title.as_str()).collect();
        assert_eq!(titles.len(), 4, "{titles:?}");
        assert_eq!(titles[0], "修改请求签名（含密钥）");
        assert!(titles[1].contains("替换已保存的签名密钥"), "{titles:?}");
        assert!(titles[2].starts_with("从 Vault 复制密钥到 Penguin") && !titles[2].contains("替换"), "{titles:?}");
        assert!(titles[3].contains("替换已保存的签名密钥"), "{titles:?}");
        // A replacing dialog does not offer "don't ask again", so nothing remembered from it covers the next one.
        let offered: Vec<bool> = shown.iter().map(|r| r.can_remember).collect();
        assert_eq!(offered, [true, false, true, false]);
        let flags: Vec<Value> = seen.lock().unwrap().iter().map(|request| request["args"]["replaceKey"].clone()).collect();
        assert_eq!(flags, [json!(false), json!(false), json!(true), json!(false), json!(false), json!(true)]);
    });
}

#[test]
fn the_signing_list_gives_each_environment_as_the_code_the_set_tools_take() {
    isolated("the_signing_list_gives_each_environment_as_the_code_the_set_tools_take", || {
        setup();
        presenter(true);
        let seen = window(Ok(()));
        crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();
        put("penguin-grpc-web-environments", json!([
            { "id": "w1", "name": "QA T", "site": "CP", "variables": [{ "key": "HMAC_PAY_SERVICE", "value": "pay" }, { "key": "HMAC_PAY_KEY", "value": SIGNING_KEY_SET }] },
            { "id": "w2", "name": "QA.T", "site": "CP", "variables": [{ "key": "HMAC_PAY_SERVICE", "value": "pay" }] },
        ]));
        runtime().block_on(async {
            let listed = ok("settings_signing_list", call("settings_signing_list", json!({ "site": "CP" })).await);
            let places: Vec<(Value, Value)> = listed["items"].as_array().unwrap().iter().map(|item| (item["env"].clone(), item["envName"].clone())).collect();
            assert_eq!(places, [(json!("QA_T"), json!("QA T")), (json!("QA_T_2"), json!("QA.T"))]);
            // What the list gives is what the set tool takes back: each its own environment.
            for item in listed["items"].as_array().unwrap() {
                ok("settings_signing_set", call("settings_signing_set", json!({ "site": item["site"], "env": item["env"], "service": "pay2", "renameFrom": item["service"] })).await);
            }
        });
        let renamed: Vec<Value> = seen.lock().unwrap().iter().map(|request| request["args"]["env"].clone()).collect();
        assert_eq!(renamed, [json!("QA_T"), json!("QA_T_2")]);
    });
}

#[test]
fn sls_display_reads_what_the_log_page_keeps_and_changes_go_through_the_window() {
    isolated("sls_display_reads_what_the_log_page_keeps_and_changes_go_through_the_window", || {
        setup();
        let shown = presenter(true);
        runtime().block_on(async {
            // Nothing kept yet: the log page's own defaults.
            assert_eq!(ok("settings_sls_display_get", call("settings_sls_display_get", json!({})).await), json!({ "wrap": true, "timeFormat": "short", "json": "object", "colour": true, "appLogs": "table", "hiddenTags": [] }));
            // Only the display part of the log page's store; a field kept with a value the page does not know reads as its default.
            put("penguin.ops.local.v1", json!({ "system": "sls", "favourites": ["job"], "sls": { "history": ["*"], "display": { "wrap": false, "timeFormat": "iso", "hiddenTags": ["source", "__hostname__"], "json": "raw", "colour": false, "appLogs": "cards" } } }));
            assert_eq!(ok("settings_sls_display_get", call("settings_sls_display_get", json!({})).await), json!({ "wrap": false, "timeFormat": "iso", "json": "raw", "colour": false, "appLogs": "cards", "hiddenTags": ["source", "__hostname__"] }));
            put("penguin.ops.local.v1", json!({ "sls": { "display": { "wrap": "yes", "timeFormat": "long", "colour": "no", "hiddenTags": [1, "topic"] } } }));
            assert_eq!(ok("settings_sls_display_get", call("settings_sls_display_get", json!({})).await), json!({ "wrap": true, "timeFormat": "short", "json": "object", "colour": true, "appLogs": "table", "hiddenTags": ["topic"] }));
            put("penguin.ops.local.v1", json!("not json {"));
            assert_eq!(ok("settings_sls_display_get", call("settings_sls_display_get", json!({})).await)["timeFormat"], "short");

            // A bad value is refused with what it may be, before the owner is asked or the window is reached.
            let seen = window(Ok(()));
            let bad = call("settings_sls_display_set", json!({ "timeFormat": "long" })).await.unwrap_err();
            assert_eq!(bad.code, "INVALID_ARGS");
            assert!(bad.message_en.contains("timeFormat") && bad.message_en.contains("short"), "{bad:?}");
            assert_eq!(code(call("settings_sls_display_set", json!({ "json": "tree" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_sls_display_set", json!({ "wrap": "no" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_sls_display_set", json!({ "hiddenTags": [""] })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_sls_display_set", json!({ "colour": "red" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_sls_display_set", json!({ "appLogs": "grid" })).await), "INVALID_ARGS");
            assert_eq!(code(call("settings_sls_display_set", json!({})).await), "INVALID_ARGS");
            assert!(shown.shown.lock().unwrap().is_empty());
            assert!(seen.lock().unwrap().is_empty());

            // A partial change: the owner sees it laid over what is kept, then the window applies just those fields.
            put("penguin.ops.local.v1", json!({ "sls": { "display": { "wrap": true, "timeFormat": "short", "hiddenTags": [] } } }));
            ok("settings_sls_display_set", call("settings_sls_display_set", json!({ "timeFormat": "full", "hiddenTags": ["topic"] })).await);
            let request = seen.lock().unwrap()[0].clone();
            assert_eq!(request["op"], "sls_display");
            // The list kept when the owner was asked goes too, so the window refuses it if the page changed it meanwhile.
            assert_eq!(request["args"], json!({ "timeFormat": "full", "hiddenTags": ["topic"], "hiddenTagsWas": [] }));
            let dialog = shown.shown.lock().unwrap()[0].clone();
            assert_eq!(dialog.capability, "settings.sls_display_edit");
            let (before, after) = dialog.summary.diff.expect("the change shows its diff");
            assert!(before.contains("\"short\"") && after.contains("\"full\"") && after.contains("\"topic\"") && after.contains("\"wrap\": true"), "{before} -> {after}");

            // A chip named as the popover shows it (__source__, __topic__, __tag__:<key>) is kept by the id the page hides it by,
            // once, and the owner sees just that.
            put("penguin.ops.local.v1", json!({ "sls": { "display": { "hiddenTags": ["source"] } } }));
            ok("settings_sls_display_set", call("settings_sls_display_set", json!({ "hiddenTags": ["__source__", "__topic__", "__tag__:__hostname__", "source", "__path__"] })).await);
            let request = seen.lock().unwrap()[1].clone();
            assert_eq!(request["args"], json!({ "hiddenTags": ["source", "topic", "__hostname__", "__path__"], "hiddenTagsWas": ["source"] }));
            let (_, after) = shown.shown.lock().unwrap()[1].summary.diff.clone().expect("the change shows its diff");
            assert!(!after.contains("__source__") && !after.contains("__tag__") && after.matches("\"source\"").count() == 1, "{after}");

            // 彩色 / 黑白 (sls-colour 2026-11-29): a boolean, laid over what is kept like the rest.
            ok("settings_sls_display_set", call("settings_sls_display_set", json!({ "colour": false })).await);
            let request = seen.lock().unwrap()[2].clone();
            assert_eq!(request["args"], json!({ "colour": false }));

            // The window's own refusal comes back as it said it.
            window(Err("timeFormat is short, full or iso"));
            let error = call("settings_sls_display_set", json!({ "wrap": false })).await.unwrap_err();
            assert!(error.message_en.contains("short, full or iso"), "{error:?}");
        });
    });
}

#[test]
fn structure_report_reads_what_the_page_keeps_and_changes_go_through_the_window() {
    isolated("structure_report_reads_what_the_page_keeps_and_changes_go_through_the_window", || {
        setup();
        let shown = presenter(true);
        runtime().block_on(async {
            // Nothing kept: no base, no aliases, no marks (nothing preset), the 卷册 layout.
            let get = || call("settings_structure_report_get", json!({}));
            assert_eq!(ok("get", get().await), json!({ "layout": "volume", "base": null, "aliases": {}, "ignored": [] }));
            // Only the page's part of the Ops store.
            put("penguin.ops.local.v1", json!({ "sls": { "display": { "wrap": false } }, "structure": { "layout": "ledger", "base": "SITE_B", "aliases": { "F1": "SITE_A" }, "ignored": [{ "site": "SITE_A", "service": "orders" }, { "site": "SITE_A", "service": "billing", "path": ["ALPHA_URL"] }] } }));
            assert_eq!(ok("get", get().await), json!({ "layout": "ledger", "base": "SITE_B", "aliases": { "F1": "SITE_A" }, "ignored": [{ "site": "SITE_A", "service": "orders" }, { "site": "SITE_A", "service": "billing", "path": ["ALPHA_URL"] }] }));
            // A value the page does not know reads as its default; a malformed mark or alias is dropped.
            put("penguin.ops.local.v1", json!({ "structure": { "layout": "grid", "base": "", "aliases": { "F1": 3, "F2": "SITE_A" }, "ignored": [{ "service": "" }, { "site": 1, "service": "x" }, { "service": "y", "path": "A" }, { "service": "orders", "extra": 1 }] } }));
            assert_eq!(ok("get", get().await), json!({ "layout": "volume", "base": null, "aliases": { "F2": "SITE_A" }, "ignored": [{ "service": "orders" }] }));
            put("penguin.ops.local.v1", json!("not json {"));
            assert_eq!(ok("get", get().await)["layout"], "volume");

            // Refused before the owner is asked or the window is reached: a bad layout, nothing, a mark (the AI never
            // changes 不用补), removing an alias (the AI never deletes), a path in an alias.
            let seen = window(Ok(()));
            let set = |args: Value| call("settings_structure_report_set", args);
            let bad = set(json!({ "layout": "grid" })).await.unwrap_err();
            assert_eq!(bad.code, "INVALID_ARGS");
            assert_eq!(code(set(json!({})).await), "INVALID_ARGS");
            assert_eq!(code(set(json!({ "ignored": [{ "service": "orders" }] })).await), "INVALID_ARGS");
            assert_eq!(code(set(json!({ "aliases": { "remove": ["F1"] } })).await), "INVALID_ARGS");
            assert_eq!(code(set(json!({ "aliases": { "set": {} } })).await), "INVALID_ARGS");
            assert_eq!(code(set(json!({ "aliases": { "set": { "a/b": "SITE_A" } } })).await), "INVALID_ARGS");
            assert_eq!(code(set(json!({ "aliases": { "set": { "F3": "..\\x" } } })).await), "INVALID_ARGS");
            assert_eq!(code(set(json!({ "base": "" })).await), "INVALID_ARGS");
            assert!(shown.shown.lock().unwrap().is_empty());
            assert!(seen.lock().unwrap().is_empty());

            // A change: the owner sees the aliases merged over the kept ones, then the window applies just what was asked.
            put("penguin.ops.local.v1", json!({ "structure": { "base": "SITE_B", "aliases": { "F1": "SITE_A" } } }));
            ok("set", set(json!({ "layout": "doc", "aliases": { "set": { "F2": "SITE_C" } } })).await);
            let request = seen.lock().unwrap()[0].clone();
            assert_eq!(request["op"], "structure_report");
            assert_eq!(request["args"], json!({ "layout": "doc", "aliases": { "set": { "F2": "SITE_C" } } }));
            let dialog = shown.shown.lock().unwrap()[0].clone();
            assert_eq!(dialog.capability, "settings.structure_report_edit");
            let (before, after) = dialog.summary.diff.expect("the change shows its diff");
            let after: Value = serde_json::from_str(&after).unwrap();
            assert!(before.contains("\"volume\""), "{before}");
            assert_eq!(after["aliases"], json!({ "F1": "SITE_A", "F2": "SITE_C" }));
            assert_eq!((after["layout"].clone(), after["base"].clone()), (json!("doc"), json!("SITE_B")));

            // The window's own refusal comes back as it said it.
            window(Err("layout is volume, handoff, ledger or doc"));
            let error = set(json!({ "base": "SITE_A" })).await.unwrap_err();
            assert!(error.message_en.contains("volume, handoff, ledger or doc"), "{error:?}");
        });
    });
}

// --- 防止休眠: one Rust switch for the menu, the shortcut and the AI ------------------------------------------------

/// A Mac that refuses to stay awake (caffeinate could not start).
struct Refusing;

#[async_trait::async_trait]
impl crate::runtime::controller::SleepController for Refusing {
    async fn engage(&self) -> Result<(), crate::runtime::error::RuntimeError> {
        Err(crate::runtime::error::RuntimeError::EngageFailed("test".into()))
    }
    async fn release(&self) -> Result<(), crate::runtime::error::RuntimeError> {
        Ok(())
    }
    async fn is_active(&self) -> bool {
        false
    }
}

/// The app's one keep-awake manager on a fake Mac, and every `runtime://transition` the page would get.
fn keep_awake(controller: Arc<dyn crate::runtime::controller::SleepController>) -> (crate::runtime::RuntimeState, Arc<Mutex<Vec<Value>>>) {
    let manager = Arc::new(crate::runtime::manager::RuntimeManager::new(controller));
    crate::runtime::commands::install(Some(manager.clone()));
    let events: Arc<Mutex<Vec<Value>>> = Arc::default();
    let keep = events.clone();
    crate::runtime::commands::set_emitter(Some(Arc::new(move |payload: &Value| keep.lock().unwrap().push(payload.clone()))));
    (manager, events)
}

fn remembered() -> Option<Value> {
    crate::db::app_value_get_internal("runtime.preventSleep".into()).unwrap().map(|raw| serde_json::from_str(&raw).unwrap())
}

#[test]
fn prevent_sleep_reads_freely_switches_only_when_the_owner_says_yes_and_the_page_follows() {
    isolated("prevent_sleep_reads_freely_switches_only_when_the_owner_says_yes_and_the_page_follows", || {
        setup();
        let fake = Arc::new(crate::runtime::controller::FakeSleepController::new());
        let (_, events) = keep_awake(fake.clone());
        runtime().block_on(async {
            // Reading asks nobody; the shortcut is the default until the owner changes or clears it in Settings.
            let shown = presenter(false);
            let default = if cfg!(target_os = "macos") { "ctrl+alt+meta+S" } else { "ctrl+alt+S" };
            assert_eq!(ok("prevent_sleep_get", call("prevent_sleep_get", json!({})).await), json!({ "on": false, "supported": cfg!(target_os = "macos"), "shortcut": default }));
            put("penguin.shortcuts.preventSleep", json!("ctrl+meta+K"));
            assert_eq!(ok("prevent_sleep_get", call("prevent_sleep_get", json!({})).await)["shortcut"], "ctrl+meta+K");
            put("penguin.shortcuts.preventSleep", json!(""));
            assert_eq!(ok("prevent_sleep_get", call("prevent_sleep_get", json!({})).await)["shortcut"], Value::Null);
            assert!(shown.shown.lock().unwrap().is_empty());

            // Not a yes/no: refused before anyone is asked.
            assert_eq!(code(call("prevent_sleep_set", json!({ "on": "yes" })).await), "INVALID_ARGS");
            assert_eq!(code(call("prevent_sleep_set", json!({})).await), "INVALID_ARGS");
            assert!(shown.shown.lock().unwrap().is_empty());

            // The owner says no: the Mac is untouched, nothing remembered, the page told nothing.
            assert_eq!(code(call("prevent_sleep_set", json!({ "on": true })).await), "CONFIRM_REJECTED");
            assert_eq!(shown.shown.lock().unwrap()[0].capability, "settings.prevent_sleep_edit");
            assert_eq!(fake.engage_calls(), 0);
            assert_eq!(remembered(), None);
            assert!(events.lock().unwrap().is_empty());

            // The owner says yes: on, remembered for the next launch, and the open page hears it (toast + menu).
            let shown = presenter(true);
            assert_eq!(ok("prevent_sleep_set", call("prevent_sleep_set", json!({ "on": true })).await), json!({ "on": true }));
            assert_eq!(shown.shown.lock().unwrap()[0].summary.title, "开启防止休眠");
            assert_eq!(fake.engage_calls(), 1);
            assert_eq!(remembered(), Some(json!({ "on": true })));
            assert_eq!(*events.lock().unwrap(), vec![json!({ "enabled": true })]);
            assert_eq!(ok("prevent_sleep_get", call("prevent_sleep_get", json!({})).await)["on"], true);

            // Already on: nothing to tell the page.
            ok("prevent_sleep_set", call("prevent_sleep_set", json!({ "on": true })).await);
            assert_eq!(events.lock().unwrap().len(), 1);

            ok("prevent_sleep_set", call("prevent_sleep_set", json!({ "on": false })).await);
            assert_eq!(fake.release_calls(), 1);
            assert_eq!(remembered(), Some(json!({ "on": false })));
            assert_eq!(events.lock().unwrap().last(), Some(&json!({ "enabled": false })));
        });
    });
}

#[test]
fn prevent_sleep_that_cannot_engage_says_so_in_both_languages_and_keeps_the_old_choice() {
    isolated("prevent_sleep_that_cannot_engage_says_so_in_both_languages_and_keeps_the_old_choice", || {
        setup();
        let (manager, events) = keep_awake(Arc::new(Refusing));
        presenter(true);
        runtime().block_on(async {
            // The menu and the shortcut get a code the page words in zh or en.
            let code_for_ui = crate::runtime::commands::switch(&manager, true).await.unwrap_err();
            assert_eq!(code_for_ui, if cfg!(target_os = "macos") { "PREVENT_SLEEP_FAILED" } else { "PREVENT_SLEEP_UNSUPPORTED" });
            // The AI gets the sentence in both languages.
            let error = call("prevent_sleep_set", json!({ "on": true })).await.unwrap_err();
            assert_eq!(error.code, "FAILED");
            assert!(error.message_en.contains("could not keep this computer awake"), "{error:?}");
            assert!(error.message_zh.contains("无法防止休眠"), "{error:?}");
            assert_eq!(remembered(), None);
            assert!(events.lock().unwrap().is_empty());
        });
        // No keep-awake manager at all (a window that never started it): a plain failure, never a panic.
        crate::runtime::commands::install(None);
        let error = runtime().block_on(call("prevent_sleep_set", json!({ "on": false }))).unwrap_err();
        assert_eq!(error.code, "FAILED");
    });
}

#[test]
fn prevent_sleep_comes_back_at_launch_and_the_old_choice_is_turned_into_on_or_off_once() {
    isolated("prevent_sleep_comes_back_at_launch_and_the_old_choice_is_turned_into_on_or_off_once", || {
        setup();
        runtime().block_on(async {
            // (kept before, on after launch, kept after launch)
            let cases: [(Option<&str>, bool, Option<Value>); 6] = [
                (None, false, None),
                (Some(r#"{"mode":"on_startup","auto_conditions":[]}"#), true, Some(json!({ "on": true }))),
                (Some(r#"{"mode":"never","auto_conditions":[]}"#), false, Some(json!({ "on": false }))),
                (Some(r#"{"on":true}"#), true, Some(json!({ "on": true }))),
                (Some(r#"{"on":false}"#), false, Some(json!({ "on": false }))),
                (Some("not json {"), false, Some(json!({ "on": false }))),
            ];
            for (kept, on, after) in cases {
                match kept {
                    Some(raw) => crate::db::app_value_set_internal("runtime.preventSleep".into(), raw.into()).unwrap(),
                    None => crate::db::app_value_delete_internal("runtime.preventSleep".into()).unwrap(),
                }
                let fake = Arc::new(crate::runtime::controller::FakeSleepController::new());
                let (manager, events) = keep_awake(fake.clone());
                crate::runtime::commands::restore_saved(&manager).await;
                assert_eq!(manager.is_prevent_sleep_enabled().await, on, "{kept:?}");
                assert_eq!(fake.engage_calls(), u32::from(on), "{kept:?}");
                assert_eq!(remembered(), after, "{kept:?}");
                // Coming back on says so to the page without a toast (restored), so the menu and the avatar show it.
                let told: Vec<Value> = if on { vec![json!({ "enabled": true, "restored": true })] } else { vec![] };
                assert_eq!(*events.lock().unwrap(), told, "{kept:?}");
            }
            // A launch that cannot engage keeps "on" for the next one.
            crate::db::app_value_set_internal("runtime.preventSleep".into(), r#"{"on":true}"#.into()).unwrap();
            let (manager, _) = keep_awake(Arc::new(Refusing));
            crate::runtime::commands::restore_saved(&manager).await;
            assert!(!manager.is_prevent_sleep_enabled().await);
            assert_eq!(remembered(), Some(json!({ "on": true })));
        });
    });
}

#[test]
fn prevent_sleep_switches_close_together_remember_the_state_the_mac_is_left_in() {
    isolated("prevent_sleep_switches_close_together_remember_the_state_the_mac_is_left_in", || {
        setup();
        let (manager, _) = keep_awake(Arc::new(crate::runtime::controller::FakeSleepController::new()));
        runtime().block_on(async {
            // The AI's prevent_sleep_set and a shortcut press at once, many times: what is kept is always what is on.
            for round in 0..60 {
                let presses: Vec<_> = (0..4)
                    .map(|n| {
                        let manager = manager.clone();
                        tokio::spawn(async move { crate::runtime::commands::switch(&manager, (round + n) % 2 == 0).await })
                    })
                    .collect();
                for press in presses {
                    press.await.unwrap().unwrap();
                }
                let on = manager.is_prevent_sleep_enabled().await;
                assert_eq!(remembered(), Some(json!({ "on": on })), "round {round}");
            }
        });
    });
}

// --- SLS regions through the Sites tools ----------------------------------------------------------------------

/// SLS at mock servers standing in for regions (the first is the connected one); nothing else is reached.
struct SlsAt(Vec<(&'static str, String)>);

impl crate::ops::Places for SlsAt {
    fn vault(&self, _site: &str, _env: &str) -> Result<crate::ops::vault::Target, BridgeError> {
        unreachable!()
    }
    fn argocd(&self, _site: &str, _env: &str) -> Result<crate::ops::argocd::Target, BridgeError> {
        unreachable!()
    }
    fn jenkins(&self) -> Result<crate::ops::jenkins::Target, BridgeError> {
        unreachable!()
    }
    fn grafana(&self) -> Result<crate::ops::grafana::Target, BridgeError> {
        unreachable!()
    }
    fn sls(&self) -> Result<crate::ops::sls::Target, BridgeError> {
        let regions: Vec<(&str, &str)> = self.0.iter().map(|(r, url)| (*r, url.as_str())).collect();
        Ok(crate::ops::sls::Target::at(&self.0[0].1, None, None).with_test_regions(&regions))
    }
    fn address(&self, _site: &str, _env: &str, _kind: crate::sites::Endpoint) -> Option<String> {
        None
    }
    fn record(&self, _site: &str, _env: &str, _kind: crate::sites::Endpoint, _url: &str, _status: &'static str) {}
}

/// A region's SLS that lists `projects` (each kept in `region`); every other call: ProjectNotExist.
async fn sls_region(region: &'static str, projects: &'static [&'static str]) -> crate::ops::http::mock::Mock {
    use crate::ops::http::mock::Resp;
    crate::ops::http::mock::serve(move |req| {
        if req.path == "/" || req.path.starts_with("/?") {
            let listed: Vec<Value> = projects.iter().map(|p| json!({ "projectName": p, "region": region })).collect();
            Resp::json(200, json!({ "count": listed.len(), "total": listed.len(), "projects": listed }))
        } else {
            Resp::json(404, json!({ "errorCode": "ProjectNotExist", "errorMessage": "Project does not exist" }))
        }
    })
    .await
}

fn place_with_two_envs() {
    let mut conn = crate::db::open_product_db_shared().unwrap();
    crate::sites::upsert_site(&mut conn, "CP", None).unwrap();
    for env in ["QAT", "UAT"] {
        crate::sites::upsert_site_env(&mut conn, &crate::sites::SiteEnvInput { site: "CP".into(), env: env.into(), ..Default::default() }).unwrap();
    }
}

fn regions_at(env: &str) -> Vec<(String, Option<String>)> {
    let conn = crate::db::open_product_db_shared().unwrap();
    crate::sites::sls_logstores(&conn, "CP", env).unwrap().into_iter().map(|one| (one.project, one.region)).collect()
}

fn listed<'a>(sites: &'a Value, project: &str) -> &'a Value {
    let all = sites.as_array().unwrap().iter().flat_map(|s| s["environments"].as_array().unwrap()).flat_map(|e| e["slsLogstores"].as_array().unwrap());
    all.into_iter().find(|one| one["project"] == project).unwrap_or_else(|| panic!("{project} not listed: {sites}"))
}

/// The AI's site_env_sls_add, sites_merge and sites_list find each project's region in SLS themselves: an add or a
/// merge saves it, a project no region holds is refused with why, one a region could not be asked about is saved
/// without one, and sites_list fills a stored row without one (or says why it cannot).
#[test]
fn ai_sls_adds_merges_and_lists_find_each_projects_region() {
    isolated("ai_sls_adds_merges_and_lists_find_each_projects_region", || {
        setup();
        place_with_two_envs();
        set(&cap_of("site_env_sls_add"), None, Perm::Allow);
        set(&cap_of("sites_merge"), None, Perm::Allow);
        runtime().block_on(async {
            let home = sls_region("zz-home-1", &[]).await;
            let far = sls_region("zz-far-1", &["far-logs", "merge-logs", "listed-logs"]).await;
            crate::ops::set_places_for_tests(Some(Arc::new(SlsAt(vec![("zz-home-1", home.url.clone()), ("zz-far-1", far.url.clone())]))));
            // (a) An add without a region: saved with the region that holds the project.
            ok("site_env_sls_add", call("site_env_sls_add", json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "far-logs", "logstore": "app-log" }] })).await);
            assert_eq!(regions_at("QAT"), [("far-logs".to_string(), Some("zz-far-1".to_string()))]);
            // (b) A project no region holds: refused with the plain reason, nothing saved.
            let refused = call("site_env_sls_add", json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "nowhere-logs", "logstore": "x1" }] })).await.unwrap_err();
            assert_eq!(refused.code, "NOT_FOUND");
            assert!(refused.message_en.contains("nowhere-logs"), "{refused:?}");
            assert_eq!(regions_at("QAT").len(), 1);
            // (d) A merge's slsLogstores get their regions too.
            ok("sites_merge", call("sites_merge", json!({ "sites": [{ "key": "CP", "environments": [{ "env": "UAT", "slsLogstores": [{ "project": "merge-logs", "logstore": "m1" }] }] }] })).await);
            assert_eq!(regions_at("UAT"), [("merge-logs".to_string(), Some("zz-far-1".to_string()))]);
            // (c) sites_list fills a stored row saved without a region, and says why for one it cannot find.
            {
                let mut conn = crate::db::open_product_db_shared().unwrap();
                let one = |p: &str, l: &str| crate::sites::SiteSlsLogstore { project: p.into(), logstore: l.into(), region: None };
                crate::sites::add_sls_logstores(&mut conn, "CP", "QAT", &[one("listed-logs", "l1"), one("nowhere-logs", "n1")]).unwrap();
            }
            let sites = ok("sites_list", call("sites_list", json!({})).await);
            assert_eq!(listed(&sites, "listed-logs")["region"], "zz-far-1");
            assert!(listed(&sites, "listed-logs").get("regionError").is_none());
            assert!(listed(&sites, "nowhere-logs")["region"].is_null());
            assert!(listed(&sites, "nowhere-logs")["regionError"].as_str().is_some_and(|why| why.contains("nowhere-logs")), "{sites}");
            assert_eq!(regions_at("QAT")[1], ("listed-logs".to_string(), Some("zz-far-1".to_string())), "kept in Settings");
            // A region that did not answer may hold it: the add is not refused, the logstore is saved without a region.
            let broken = crate::ops::http::mock::serve(|_| crate::ops::http::mock::Resp::json(500, json!({ "errorCode": "InternalServerError" }))).await;
            crate::ops::set_places_for_tests(Some(Arc::new(SlsAt(vec![("zz-home-1", home.url.clone()), ("zz-far-1", far.url.clone()), ("zz-down-1", broken.url.clone())]))));
            ok("site_env_sls_add", call("site_env_sls_add", json!({ "site": "CP", "env": "UAT", "logstores": [{ "project": "unsure-logs", "logstore": "u1" }] })).await);
            assert_eq!(regions_at("UAT")[1], ("unsure-logs".to_string(), None));
            crate::ops::set_places_for_tests(None);
        });
    });
}

/// The owner turned SLS reading off for AI (sls.read Deny): the Sites tools never ask SLS where a project is.
#[test]
fn sites_tools_never_ask_sls_when_the_owner_denies_ai_sls_reads() {
    isolated("sites_tools_never_ask_sls_when_the_owner_denies_ai_sls_reads", || {
        setup();
        place_with_two_envs();
        set(&cap_of("site_env_sls_add"), None, Perm::Allow);
        set(&crate::ops::tools::SLS_READ, None, Perm::Deny);
        runtime().block_on(async {
            let sls = sls_region("zz-home-1", &["far-logs"]).await;
            crate::ops::set_places_for_tests(Some(Arc::new(SlsAt(vec![("zz-home-1", sls.url.clone())]))));
            ok("site_env_sls_add", call("site_env_sls_add", json!({ "site": "CP", "env": "QAT", "logstores": [{ "project": "far-logs", "logstore": "app-log" }] })).await);
            assert_eq!(regions_at("QAT"), [("far-logs".to_string(), None)]);
            let sites = ok("sites_list", call("sites_list", json!({})).await);
            assert!(listed(&sites, "far-logs")["regionError"].as_str().is_some_and(|why| why.contains("AI permissions")), "{sites}");
            assert!(sls.requests().is_empty(), "SLS was asked: {:?}", sls.requests().iter().map(|r| r.path.clone()).collect::<Vec<_>>());
            crate::ops::set_places_for_tests(None);
        });
    });
}

#[test]
fn sites_and_package_installs_are_worded_in_chinese_and_their_preview_stays_the_arguments() {
    isolated("sites_and_package_installs_are_worded_in_chinese_and_their_preview_stays_the_arguments", || {
        setup();
        let shown = presenter(false);
        runtime().block_on(async {
            let upsert = json!({ "site": "CP", "env": "QAT", "vault_url": "http://vault.example.invalid" });
            assert_eq!(code(call("site_env_upsert", upsert.clone()).await), "CONFIRM_REJECTED");
            let jenkins = json!({ "url": "http://jenkins.example.invalid" });
            assert_eq!(code(call("jenkins_url_set", jenkins.clone()).await), "CONFIRM_REJECTED");
            let install = json!({ "protocol": "grpc-web", "packageSpec": "@snsoft/player-grpc-web@1.2.3" });
            assert_eq!(code(call("install_package", install).await), "CONFIRM_REJECTED");
        });
        use crate::ai_bridge::readable::{ReadableValue, RowChange};
        let shown = shown.shown.lock().unwrap();
        // Unchanged: the title, the preview and the diff the audit and the raw view use.
        assert_eq!(shown[0].summary.title, "站点设置：site_env_upsert");
        assert_eq!(shown[0].summary.payload_preview, json!({ "site": "CP", "env": "QAT", "vault_url": "http://vault.example.invalid" }).to_string());
        assert_eq!(shown[0].summary.diff, Some(("Vault: \nArgo CD: ".into(), "Vault: http://vault.example.invalid\nArgo CD: ".into())));
        let words = shown[0].summary.readable.clone().unwrap();
        assert_eq!(words.headline.zh, "新增或修改环境 CP QAT");
        let vault = words.sections.iter().flat_map(|s| &s.rows).find(|r| r.raw_key.as_deref() == Some("vault_url")).unwrap();
        assert_eq!((vault.change, vault.value.clone()), (Some(RowChange::Add), ReadableValue::Change { before: None, after: Some("http://vault.example.invalid".into()) }));
        assert_eq!(shown[1].summary.diff, Some((String::new(), "http://jenkins.example.invalid".into())));
        assert_eq!(shown[1].summary.readable.clone().unwrap().headline.zh, "修改共享的 Jenkins 地址");
        assert_eq!(shown[2].summary.payload_preview, "");
        assert_eq!(shown[2].summary.operation, "npm install @snsoft/player-grpc-web@1.2.3");
        assert_eq!(shown[2].summary.readable.clone().unwrap().headline.zh, "给 Client 安装 npm 包 @snsoft/player-grpc-web@1.2.3");
    });
}

static LOOPBACK_PORT: std::sync::atomic::AtomicU16 = std::sync::atomic::AtomicU16::new(0);

fn loopback_only() -> Vec<crate::sase_gate::Planned> {
    let port = LOOPBACK_PORT.load(std::sync::atomic::Ordering::SeqCst);
    vec![crate::sase_gate::Planned { module: "jenkins", site: None, env: None, url: format!("http://127.0.0.1:{port}") }]
}

/// The only address touched is a 127.0.0.1 listener of this test.
#[test]
fn network_status_recheck_runs_a_round() {
    isolated("network_status_recheck_runs_a_round", || {
        setup();
        runtime().block_on(async {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            LOOPBACK_PORT.store(listener.local_addr().unwrap().port(), std::sync::atomic::Ordering::SeqCst);
            tokio::spawn(async move {
                loop {
                    let _ = listener.accept().await;
                }
            });
            crate::sase_gate::add_target_provider(loopback_only);
            let shown = presenter(false);
            let started = std::time::Instant::now();
            let view = ok("network_status", call("network_status", json!({ "recheck": true })).await);
            let took = started.elapsed();
            println!("network_status recheck against loopback: {took:?}");
            assert!(took < Duration::from_secs(2), "{took:?}");
            assert_eq!(view["rechecked"], true);
            assert_eq!(view["summary"], "1/1 连得上");
            assert_eq!(view["checks"][0]["module"], "jenkins");
            assert_eq!(view["checks"][0]["label"], "Jenkins");
            assert_eq!(view["checks"][0]["state"], "up");
            assert!(view["checks"][0]["latencyMs"].is_u64());
            assert!(view["lastRoundAt"].is_i64());
            // A plain read answers the latest round, asks nobody, probes nothing.
            let again = ok("network_status", call("network_status", json!({})).await);
            assert_eq!(again["rechecked"], false);
            assert_eq!(again["lastRoundAt"], view["lastRoundAt"]);
            assert!(shown.shown.lock().unwrap().is_empty());
            assert_eq!(code(call("network_status", json!({ "recheck": "yes" })).await), "INVALID_ARGS");
        });
    });
}
