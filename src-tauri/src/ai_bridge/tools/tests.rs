//! Client, REST and Broker tools end to end. Each test runs in its own child
//! process with a private fixture database (never ~/.penguin), the in-memory
//! keychain (never the login keychain) and the bridge's own test database, so
//! the process-wide bridge state cannot race the other bridge tests.
//! The generic `ai_bridge::tests::every_tool_refuses_under_deny_and_checks_arguments`
//! covers Deny and argument checks for every tool here as well.
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde_json::{json, Value};

use crate::ai_bridge::{confirm, dispatch, permissions, registry, store, BridgeError, Perm};
use crate::broker::commands as cmd;

const CHILD: &str = "PENGUIN_AI_TOOLS_TEST_CHILD";

fn isolated(name: &str, body: impl FnOnce()) {
    isolated_at(&format!("ai_bridge::tools::tests::{name}"), body)
}

/// Runs `body` in a child process of this test binary (the test at `path`) with a fixture product database.
pub(crate) fn isolated_at(path: &str, body: impl FnOnce()) {
    let name = path.rsplit("::").next().unwrap_or(path);
    if std::env::var_os(CHILD).is_some() {
        body();
        return;
    }
    let root = crate::startup::test_support::OwnedFixture::new();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .args(["--exact", path, "--nocapture", "--test-threads=1", "--include-ignored"])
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

/// Child-side setup: fixture product DB (checked), bridge test DB, mock keychain.
pub(crate) fn setup() {
    let root = std::path::PathBuf::from(std::env::var_os("BROKER_PHASE_E_NATIVE_FIXTURE_ROOT").unwrap());
    let db = crate::db::product_db_path_for_tests().unwrap();
    assert!(db.starts_with(std::fs::canonicalize(&root).unwrap()), "the product DB must be the fixture's: {db:?}");
    crate::rest::keychain::set_adapter_for_tests(Box::new(crate::rest::keychain::MockKeychain::new()));
    store::use_test_db(Some(root.join("bridge.sqlite3")));
    confirm::forget_all();
    registry::ensure_registered();
}

fn ours() -> Vec<Arc<registry::RegisteredTool>> {
    registry::tools().into_iter().filter(|t| matches!(t.cap.module, "client" | "rest" | "broker")).collect()
}

fn set_all(perm: Perm) {
    let conn = store::open().unwrap();
    for tool in ours() {
        permissions::set(&conn, &tool.cap, None, None, Some(perm)).unwrap();
    }
}

async fn call(tool: &str, args: Value) -> Result<Value, BridgeError> {
    dispatch("tools-test", tool, args, Some("test".into())).await
}

/// Passed the check point and reached the module's command (which may still fail on its own terms).
fn reached(tool: &str, result: &Result<Value, BridgeError>) {
    if let Err(e) = result {
        assert!(
            !matches!(e.code.as_str(), "PERMISSION_DENIED" | "CONFIRM_REJECTED" | "CONFIRM_TIMEOUT" | "CONFIRM_UNAVAILABLE" | "INVALID_ARGS" | "INTERNAL" | "UNKNOWN_TOOL") && e.code != "NETWORK_DOWN",
            "{tool}: {e:?}"
        );
    }
}

fn ok(tool: &str, result: Result<Value, BridgeError>) -> Value {
    result.unwrap_or_else(|e| panic!("{tool}: {e:?}"))
}

/// One HTTP/1.1 server answering 200 "ok" to every request; keeps each raw request.
async fn http_server() -> (String, Arc<Mutex<Vec<String>>>) {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen: Arc<Mutex<Vec<String>>> = Arc::default();
    let keep = seen.clone();
    tokio::spawn(async move {
        while let Ok((mut socket, _)) = listener.accept().await {
            let keep = keep.clone();
            tokio::spawn(async move {
                let mut buf = vec![0u8; 65536];
                let n = socket.read(&mut buf).await.unwrap_or(0);
                keep.lock().unwrap().push(String::from_utf8_lossy(&buf[..n]).into_owned());
                let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok").await;
            });
        }
    });
    (url, seen)
}

/// A target that hands back everything it was sent: every header in its JSON body, the Authorization and Cookie
/// headers again as response headers, and the same as a base64 body when asked (`?b64`).
async fn echo_server() -> crate::ops::http::mock::Mock {
    use crate::ops::http::mock::{serve, Resp};
    use base64::Engine;
    serve(|req| {
        let echoed = json!({ "path": req.path, "headers": req.headers });
        let auth = req.header("authorization").unwrap_or("").to_owned();
        let cookie = req.header("cookie").unwrap_or("").to_owned();
        let resp = if req.path.contains("b64") {
            Resp { status: 200, headers: vec![("Content-Type".into(), "application/octet-stream".into())], body: base64::engine::general_purpose::STANDARD.encode(echoed.to_string()), hold: None }
        } else {
            Resp::json(200, echoed)
        };
        resp.with("x-echo-auth", &auth).with("x-echo-cookie", &cookie)
    })
    .await
}

#[test]
fn ask_rejected_refuses_every_tool_and_changes_nothing() {
    isolated("ask_rejected_refuses_every_tool_and_changes_nothing", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Ask);
            let shown = presenter(false);
            let tools = ours();
            assert!(tools.len() >= 55, "{} tools", tools.len());
            for tool in &tools {
                let error = call(tool.name, tool.handler.example_args()).await.unwrap_err();
                assert_eq!(error.code, "CONFIRM_REJECTED", "{}: {error:?}", tool.name);
            }
            assert_eq!(shown.shown.lock().unwrap().len(), tools.len());
            // Nothing reached a command: no saved request, no connection, no cookie.
            assert!(crate::db::db_list_saved_requests().unwrap().is_empty());
            assert!(crate::broker::commands::broker_list_connections().await.unwrap().is_empty());
            let page = crate::ai_bridge::audit::list(&store::open().unwrap(), &Default::default()).unwrap();
            assert!(page.entries.iter().all(|e| e.decision == "rejected"), "{:?}", page.entries.iter().map(|e| &e.decision).collect::<Vec<_>>());
        });
    });
}

#[test]
fn client_tools_allow_path() {
    isolated("client_tools_allow_path", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Allow);
            let entry = json!({ "id": "r1", "name": "Login", "protocol": "grpc-web", "methodFullName": "auth.Auth/Login", "url": "http://h", "metadata": [{ "key": "Authorization", "value": "Bearer abcdefghijklmnop" }] });
            ok("client_saved_request_save", call("client_saved_request_save", json!({ "entry": entry })).await);
            let list = ok("client_saved_requests_list", call("client_saved_requests_list", json!({ "query": "login" })).await);
            assert_eq!(list["total"], 1);
            assert_eq!(list["items"][0]["metadata"][0]["value"], crate::ai_bridge::redact::REDACTED, "secret header value redacted");
            ok("client_saved_request_rename", call("client_saved_request_rename", json!({ "id": "r1", "name": "Sign in" })).await);
            assert_eq!(crate::db::db_list_saved_requests().unwrap()[0]["name"], "Sign in", "same table as the UI");
            // Deleting is the owner's, in the UI only (2026-11-26): no AI tool for it.
            crate::db::db_delete_saved_request("r1".into()).unwrap();
            assert!(crate::db::db_list_saved_requests().unwrap().is_empty());

            // History written by the UI's own command, read by the tools (only the owner clears it).
            crate::db::db_put_history_entry(json!({ "id": "h1", "timestamp": 1, "protocol": "grpc-web", "methodFullName": "a.B/C", "url": "http://h", "metadata": [{ "key": "x-token", "value": "plain-secret-1" }] }), 100).unwrap();
            let history = ok("client_history_list", call("client_history_list", json!({ "query": "a.B" })).await);
            assert_eq!((history["total"].clone(), history["items"].as_array().unwrap().len()), (json!(1), 1));
            // total counts what the filter matches, not the whole history (UAT 1.16.0: items=[] with total=500).
            crate::db::db_put_history_entry(json!({ "id": "h2", "timestamp": 2, "protocol": "grpc-web", "methodFullName": "x.Y/Z", "url": "http://other" }), 100).unwrap();
            let none = ok("client_history_list", call("client_history_list", json!({ "query": "matches-nothing" })).await);
            assert_eq!((none["total"].clone(), none["items"].as_array().unwrap().len()), (json!(0), 0), "{none}");
            assert_eq!(ok("client_history_list", call("client_history_list", json!({ "query": "a.B" })).await)["total"], 1);
            assert_eq!(ok("client_history_list", call("client_history_list", json!({})).await)["total"], 2);
            assert!(!history.to_string().contains("plain-secret-1"));
            assert_eq!(ok("client_history_count", call("client_history_count", json!({})).await)["total"], 2);
            crate::db::db_clear_history().unwrap();
            assert_eq!(crate::db::db_count_history().unwrap(), 0);

            let (url, seen) = http_server().await;
            let answer = ok("client_http_call", call("client_http_call", json!({ "url": format!("{url}/a.B/C"), "method": "POST", "headers": { "content-type": "application/grpc-web+proto" }, "body": "hi", "requestId": "c1" })).await);
            assert_eq!(answer["status"], 200);
            assert!(seen.lock().unwrap()[0].starts_with("POST /a.B/C"));
            ok("client_http_abort", call("client_http_abort", json!({ "requestId": "c1" })).await);
            // No registry configured in the fixture: the shared command answers, not the bridge.
            let versions = call("client_package_versions", json!({ "name": "@snsoft/demo-grpc-web" })).await;
            reached("client_package_versions", &versions);
            let packages = call("client_packages_search", json!({})).await;
            reached("client_packages_search", &packages);

            // Invalid parameters are refused before anything runs.
            for (tool, args) in [
                ("client_http_call", json!({ "url": "file:///etc/passwd", "method": "GET" })),
                ("client_http_call", json!({ "url": "http://u:p@127.0.0.1/", "method": "GET" })),
                ("client_package_versions", json!({ "name": "../../etc" })),
                ("client_packages_search", json!({ "query": "x" })),
                ("client_saved_request_save", json!({ "entry": { "id": "", "name": "x" } })),
            ] {
                assert_eq!(call(tool, args).await.unwrap_err().code, "INVALID_ARGS", "{tool}");
            }
        });
    });
}

#[test]
fn client_environment_tools_keep_tokens_in_the_app() {
    isolated("client_environment_tools_keep_tokens_in_the_app", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Allow);
            let (url, seen) = http_server().await;
            let token = "tok-0123456789-secret";
            // The Client's own gRPC-Web list, as the UI stores it: QAT and PROD on site CP, DEV written before sites existed (no site).
            let list = json!([
                { "id": "w1", "name": "QAT", "site": "CP", "color": "green", "variables": [{ "key": "URL", "value": url }, { "key": "TOKEN", "value": token }, { "key": "X_ENV_TAG", "value": "cp-qat" }] },
                { "id": "w2", "name": "PROD", "site": "CP", "color": "red", "variables": [{ "key": "URL", "value": url }, { "key": "TOKEN", "value": token }] },
                { "id": "w3", "name": "DEV", "color": "blue", "variables": [{ "key": "URL", "value": url }] }
            ]);
            crate::db::app_value_set_internal("penguin-grpc-web-environments".into(), list.to_string()).unwrap();
            crate::sites::upsert_site(&mut crate::db::open_product_db_shared().unwrap(), "CP", None).unwrap();

            let listed = ok("list_environments", call("list_environments", json!({ "protocol": "grpc-web" })).await);
            assert_eq!(listed["total"], 3);
            assert!(!listed.to_string().contains(token), "{listed}");
            // An environment without a site is listed with no site and is never a call target.
            assert_eq!(listed["items"][2]["site"], Value::Null);
            let unsited = call("resolve_environment", json!({ "protocol": "grpc-web", "environmentName": "DEV" })).await.unwrap_err();
            assert!(unsited.message_en.contains("has no site"), "{}", unsited.message_en);
            let one = ok("resolve_environment", call("resolve_environment", json!({ "protocol": "grpc-web", "environmentName": "qat" })).await);
            assert_eq!((one["site"].clone(), one["url"].clone()), (json!("CP"), json!(url)));
            assert!(one.get("production").is_none(), "no production flag: {one}");
            assert!(!one.to_string().contains(token));
            crate::db::app_value_set_internal("penguin-default-headers".into(), json!({ "grpc": [{ "key": "Authorization", "value": "Bearer abcdefghijklmnop" }] }).to_string()).unwrap();
            let headers = ok("get_default_headers", call("get_default_headers", json!({ "protocol": "grpc" })).await);
            assert!(!headers.to_string().contains("abcdefghijklmnop"), "{headers}");

            // The app adds the environment's headers, on its own address only.
            let request = |target: String| json!({ "protocol": "grpc-web", "environmentName": "QAT", "site": "CP", "request": { "url": target, "method": "POST", "headers": { "x-penguin-id": "penguin-1" }, "bodyBase64": "AAAAAAA=" } });
            let answer = ok("client_call", call("client_call", request(format!("{url}/pkg/Svc/M"))).await);
            assert_eq!(answer["status"], 200);
            let raw = seen.lock().unwrap()[0].to_ascii_lowercase();
            assert!(raw.contains(&format!("authorization: bearer {token}")) && raw.contains("x-env-tag: cp-qat") && raw.contains("x-penguin-id: penguin-1"), "{raw}");
            // A target that echoes the environment's TOKEN back (body and headers): the AI never sees it.
            let echo = echo_server().await;
            crate::db::app_value_set_internal("penguin-grpc-web-environments".into(), json!([{ "id": "w9", "name": "ECHO", "site": "CP", "variables": [{ "key": "URL", "value": echo.url }, { "key": "TOKEN", "value": token }] }]).to_string()).unwrap();
            for path in ["/pkg/Svc/M", "/pkg/Svc/b64"] {
                let echoed = ok("client_call", call("client_call", json!({ "protocol": "grpc-web", "environmentName": "ECHO", "site": "CP", "request": { "url": format!("{}{path}", echo.url), "method": "POST", "bodyBase64": "AAAAAAA=" } })).await);
                assert!(echo.requests().last().unwrap().header("authorization").unwrap().contains(token), "the target got it");
                assert!(!echoed.to_string().contains(token), "{path}: {echoed}");
                // The proxy also hands the body over base64-encoded: no copy of the token in there either.
                use base64::Engine;
                for field in ["bodyBase64", "body_base64", "body"] {
                    let decoded = base64::engine::general_purpose::STANDARD.decode(echoed[field].as_str().unwrap_or("")).unwrap_or_default();
                    assert!(!String::from_utf8_lossy(&decoded).contains(token), "{field}: {echoed}");
                }
            }
            crate::db::app_value_set_internal("penguin-grpc-web-environments".into(), list.to_string()).unwrap();
            for elsewhere in ["http://127.0.0.1:9/pkg/Svc/M".to_string(), url.replace("http://", "https://")] {
                assert_eq!(call("client_call", request(elsewhere)).await.unwrap_err().code, "INVALID_ARGS", "credentials never leave for another address");
            }
            assert_eq!(seen.lock().unwrap().len(), 1, "nothing else was sent");
            assert_eq!(call("client_call", json!({ "protocol": "grpc-web", "environmentName": "UAT", "request": { "url": url } })).await.unwrap_err().code, "INVALID_ARGS");

            // An environment named PROD is called like QAT: client.call alone decides (allowed: it runs, nothing extra asked).
            let shown = presenter(false);
            let prod = json!({ "protocol": "grpc-web", "environmentName": "PROD", "request": { "url": format!("{url}/pkg/Svc/M") } });
            assert_eq!(ok("client_call", call("client_call", prod.clone()).await)["status"], 200);
            assert!(shown.shown.lock().unwrap().is_empty(), "nothing extra is asked for PROD");
            assert_eq!(seen.lock().unwrap().len(), 2);
            // client.call on Ask: PROD asks on that same row, once, like QAT (a rejection sends nothing).
            let conn = store::open().unwrap();
            permissions::set(&conn, &super::client::CALL, None, None, Some(Perm::Ask)).unwrap();
            assert_eq!(call("client_call", prod).await.unwrap_err().code, "CONFIRM_REJECTED");
            assert_eq!(shown.shown.lock().unwrap().iter().map(|s| s.capability.clone()).collect::<Vec<_>>(), ["client.call"]);
            // The 环境 cell says the environment the call names, as the target does, never 「看不出」 (RECHECK-A A4).
            let place = |at: usize| shown.shown.lock().unwrap()[at].summary.facts.clone().unwrap().place;
            assert_eq!((place(0).value.zh, place(0).value.en, place(0).source), ("PROD".to_owned(), "PROD".to_owned(), crate::ai_bridge::readable::Source::Ai));
            assert_eq!(seen.lock().unwrap().len(), 2);
            permissions::set(&conn, &super::client::CALL, None, None, Some(Perm::Allow)).unwrap();
            // The signed call is bound to its environment's address too.
            let signed = json!({ "input": json!({ "url": "http://127.0.0.1:9", "servicePath": "/a.B/C", "body": "{}", "metadata": {} }).to_string(), "environmentName": "QAT", "variable": "HMAC_DEMO_KEY", "service": "demo" });
            crate::db::app_value_set_internal("penguin-grpc-environments".into(), json!([{ "id": "g1", "name": "QAT", "site": "CP", "variables": [{ "key": "URL", "value": "10.9.9.9:9090" }] }]).to_string()).unwrap();
            assert_eq!(call("client_call_signed", signed.clone()).await.unwrap_err().code, "INVALID_ARGS");
            // Asked: 环境 is the site and environment its target names ("(CP/QAT)"), the AI's words.
            permissions::set(&conn, &crate::ai_bridge::client_tools::CALL_SIGNED, None, None, Some(Perm::Ask)).unwrap();
            shown.shown.lock().unwrap().clear();
            let mut at_cp = signed;
            at_cp["site"] = json!("CP");
            assert_eq!(call("client_call_signed", at_cp).await.unwrap_err().code, "CONFIRM_REJECTED");
            let asked = shown.shown.lock().unwrap()[0].summary.clone();
            let facts = asked.facts.unwrap();
            assert_eq!((asked.target.as_str(), facts.place.value.zh.as_str(), facts.place.source), ("http://127.0.0.1:9 (CP/QAT)", "CP QAT", crate::ai_bridge::readable::Source::Ai));
            assert_eq!((facts.sentence.zh.as_str(), facts.sentence.en.as_str()), ("HMAC 签名调用 /a.B/C", "Signed call /a.B/C"));
            assert_eq!(facts.strip.iter().map(|r| r.raw_key.as_deref()).collect::<Vec<_>>(), [Some("body")]);
            permissions::set(&conn, &crate::ai_bridge::client_tools::CALL_SIGNED, None, None, Some(Perm::Allow)).unwrap();
            // call_method in one round trip: an input without an address names its environment; the app resolves it and
            // refuses before anything runs when it has no address, or (refuseEmptyHeaders) a declared header is empty.
            crate::db::app_value_set_internal("penguin-grpc-environments".into(), json!([
                { "id": "g2", "name": "UAT", "site": "CP", "variables": [{ "key": "URL", "value": "10.9.9.9:9090" }, { "key": "TOKEN", "value": "" }] },
                { "id": "g3", "name": "NOURL", "site": "CP", "variables": [] }
            ]).to_string()).unwrap();
            let input = json!({ "url": "", "servicePath": "/a.B/C", "body": "{}", "metadata": { "x-penguin-id": "penguin-2" } }).to_string();
            let one = |name: &str, refuse: bool| json!({ "protocol": "grpc", "environmentName": name, "site": "CP", "input": input, "refuseEmptyHeaders": refuse });
            let empty = call("client_call", one("uat", true)).await.unwrap_err();
            assert_eq!(empty.code, "EMPTY_HEADER", "{empty:?}");
            assert!(empty.message_en.contains("authorization (the environment CP/UAT has TOKEN but it is empty)"), "{empty:?}");
            assert_eq!(empty.details.unwrap()["candidates"][0]["header"], "authorization");
            assert_eq!(call("client_call", one("NOURL", false)).await.unwrap_err().code, "NOT_FOUND");
            assert_eq!(call("client_call", one("NOPE", false)).await.unwrap_err().code, "INVALID_ARGS");
            // client.call on Ask: an environment that is refused is refused before the owner is asked, and the one
            // asked names the address the call goes to.
            permissions::set(&conn, &super::client::CALL, None, None, Some(Perm::Ask)).unwrap();
            shown.shown.lock().unwrap().clear();
            assert_eq!(call("client_call", one("NOURL", false)).await.unwrap_err().code, "NOT_FOUND");
            assert!(shown.shown.lock().unwrap().is_empty(), "never asked for a call that is then refused");
            assert_eq!(call("client_call", one("uat", false)).await.unwrap_err().code, "CONFIRM_REJECTED");
            let target = shown.shown.lock().unwrap().iter().map(|s| s.summary.target.clone()).collect::<Vec<_>>();
            assert!(matches!(target.as_slice(), [t] if t.contains("10.9.9.9:9090") && t.contains("CP/uat")), "{target:?}");
            // Resolved before the ask: the entry Penguin found (its own spelling), in both languages, and Penguin's word
            // (RECHECK-KP K8: it said 「AI 给的」).
            assert_eq!((place(0).value.zh, place(0).value.en, place(0).source), ("CP UAT".to_owned(), "CP UAT".to_owned(), crate::ai_bridge::readable::Source::Penguin));
            // A call that names no environment does not use `site`: 环境 does not show one (RECHECK-KP K9).
            shown.shown.lock().unwrap().clear();
            let unnamed = json!({ "protocol": "grpc-web", "site": "CP", "request": { "url": format!("{url}/pkg/Svc/M") } });
            assert_eq!(call("client_call", unnamed).await.unwrap_err().code, "CONFIRM_REJECTED");
            let asked = shown.shown.lock().unwrap()[0].summary.facts.clone().unwrap();
            // ... and, nothing recognised, carries no one's tag (RECHECK-KP2 N5: it said 「AI 给的」).
            assert_eq!((asked.chips.len(), asked.place.value.zh.as_str(), asked.place.source), (0, "看不出", crate::ai_bridge::readable::Source::Nobody));
            permissions::set(&conn, &super::client::CALL, None, None, Some(Perm::Allow)).unwrap();
            assert_eq!(seen.lock().unwrap().len(), 2, "nothing else was sent");
        });
    });
}

#[test]
fn rest_tools_allow_path_and_secrets_stay_in_the_app() {
    isolated("rest_tools_allow_path_and_secrets_stay_in_the_app", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Allow);
            let (url, seen) = http_server().await;
            let sent = ok("rest_send", call("rest_send", json!({ "request": { "method": "GET", "url": format!("{url}/health"), "headers": [{ "key": "x-a", "value": "1", "enabled": true }] } })).await);
            assert_eq!(sent["status"], 200);
            assert!(seen.lock().unwrap()[0].starts_with("GET /health"));

            // A stored secret is injected by Rust and never comes back.
            crate::rest::keychain::active_adapter().save("penguin-rest", "rest:secret:t1", "Bearer s3cr3t-value-123").unwrap();
            let refs = json!([{ "path": "headers.Authorization", "handleId": "rest:secret:t1" }]);
            let plain = call("rest_send", json!({ "request": { "method": "GET", "url": format!("{url}/me") }, "secretRefs": refs })).await;
            assert_eq!(plain.unwrap_err().code, "INVALID_ARGS", "secrets go through rest_send_with_secrets");
            let with = ok("rest_send_with_secrets", call("rest_send_with_secrets", json!({ "request": { "method": "GET", "url": format!("{url}/me"), "headers": [{ "key": "Authorization", "value": "", "enabled": true }] }, "secretRefs": refs })).await);
            assert_eq!(with["status"], 200);
            assert!(seen.lock().unwrap()[1].contains("s3cr3t-value-123"), "the target got the secret");
            assert!(!with.to_string().contains("s3cr3t-value-123"), "the AI did not");
            // Each send is recorded for the owner to open in Penguin: the AI gets only its link (meta.openInPenguin),
            // the record keeps the request as given and the whole answer, and no tool reads a record back.
            let (answer, extra) = crate::ai_bridge::dispatch_traced("tools-test", "rest_send_with_secrets", json!({ "request": { "method": "GET", "url": format!("{url}/me"), "headers": [{ "key": "Authorization", "value": "", "enabled": true }] }, "secretRefs": refs }), None, None).await;
            let link = extra.open.expect("a recorded send carries its link");
            let id = link.strip_prefix("penguin://open/rest?call=").expect(&link).to_owned();
            assert!(!answer.unwrap().to_string().contains(&id), "the answer itself does not carry the record");
            let record = crate::ai_bridge::ai_calls::ai_call_get(id.clone()).unwrap().expect("recorded");
            assert_eq!((record.kind.as_str(), record.client.as_str()), ("rest", "tools-test"));
            assert_eq!(record.record["request"]["url"], format!("{url}/me"));
            assert_eq!(record.record["secretRefs"][0]["handleId"], "rest:secret:t1");
            assert_eq!(record.record["response"]["status"], 200);
            let inside = crate::ai_bridge::CALL.scope(Arc::new(crate::ai_bridge::CallContext {
                client: "x".into(), tool: "rest_send", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(),
                dialogs: Default::default(), committing: Default::default(), import_held: Default::default(),
            }), async { crate::ai_bridge::ai_calls::ai_call_get(id.clone()) }).await;
            assert!(inside.is_err(), "a record is read in the app's own UI only");
            let opened = ok("penguin_open", call("penguin_open", json!({ "module": "rest", "call": id })).await);
            assert_eq!(opened["link"], link);
            assert_eq!(opened["opened"], false, "no window in a test: queued, not shown");
            assert_eq!(call("penguin_open", json!({ "module": "sls", "logstore": "a", "query": "password=hunter2hunter2" })).await.unwrap_err().code, "INVALID_ARGS");
            // A target that echoes what it got (body, response headers, query) never hands the injected secret to the AI.
            let echo = echo_server().await;
            for path in ["/me", "/me?b64"] {
                let echoed = ok("rest_send_with_secrets", call("rest_send_with_secrets", json!({ "request": { "method": "GET", "url": format!("{}{path}", echo.url), "headers": [{ "key": "Authorization", "value": "", "enabled": true }] }, "secretRefs": refs })).await);
                assert!(echo.requests().last().unwrap().header("authorization").unwrap().contains("s3cr3t-value-123"), "the target got it");
                assert!(!echoed.to_string().contains("s3cr3t-value-123"), "{path}: {echoed}");
                assert!(echoed.to_string().contains(crate::ai_bridge::redact::REDACTED) || path.contains("b64"), "{echoed}");
            }
            crate::rest::keychain::active_adapter().save("penguin-rest", "rest:secret:q1", "query-secret-777").unwrap();
            let query_ref = json!([{ "path": "query.api_key", "handleId": "rest:secret:q1" }]);
            let echoed = call("rest_send_with_secrets", json!({ "request": { "method": "GET", "url": format!("{}/q", echo.url), "queryParams": [{ "key": "api_key", "value": "", "enabled": true }] }, "secretRefs": query_ref })).await;
            assert!(echo.requests().last().unwrap().path.contains("query-secret-777"));
            assert!(!format!("{echoed:?}").contains("query-secret-777"), "{echoed:?}");
            let failed = call("rest_send_with_secrets", json!({ "request": { "method": "GET", "url": "http://127.0.0.1:9/q", "queryParams": [{ "key": "api_key", "value": "", "enabled": true }], "timeoutMs": 2000 }, "secretRefs": query_ref })).await;
            assert!(!format!("{failed:?}").contains("query-secret-777"), "an error names the URL without the secret: {failed:?}");
            let status = ok("rest_secret_status", call("rest_secret_status", json!({ "id": "rest:secret:t1" })).await);
            assert_eq!(status["masked"], "••••-123");
            assert_eq!(status["exists"], true);
            let absent = ok("rest_secret_status", call("rest_secret_status", json!({ "id": "rest:secret:absent" })).await);
            assert_eq!(absent["exists"], false, "{absent}");
            assert!(!status.to_string().contains("s3cr3t"));

            // Cookies: values masked on the way out.
            ok("rest_cookie_save", call("rest_cookie_save", json!({ "collectionId": "col1", "cookie": { "domain": "example.invalid", "name": "sid", "value": "session-value-9876" } })).await);
            // A send with the collection's stored cookies is a credential use: only through rest_send_with_secrets.
            let with_cookies = json!({ "request": { "method": "GET", "url": "http://example.invalid/me" }, "collectionId": "col1" });
            assert_eq!(call("rest_send", with_cookies.clone()).await.unwrap_err().code, "INVALID_ARGS");
            let asked = call("rest_send_with_secrets", with_cookies).await;
            reached("rest_send_with_secrets", &asked);
            let cookies = ok("rest_cookies_list", call("rest_cookies_list", json!({ "collectionId": "col1" })).await);
            assert_eq!(cookies[0]["name"], "sid");
            assert_eq!(cookies[0]["value"], "••••9876");
            // Removing cookies is the owner's (the REST page), never the AI's.
            crate::rest::commands::rest_clear_cookies(crate::rest::commands::CookiesScopePayload { collection_id: "col1".into() }).await.unwrap();
            assert!(crate::rest::cookie_store::list_cookies("col1").unwrap().is_empty());

            // The REST page's stored projects and history (the same app values the page reads).
            crate::db::app_value_set_internal("penguin-rest-projects".into(), json!([{ "id": "p1", "name": "Pay" }, { "id": "p2", "name": "Other" }]).to_string()).unwrap();
            crate::db::app_value_set_internal("penguin-rest-collections".into(), json!([{ "id": "c1", "projectId": "p1", "name": "API" }]).to_string()).unwrap();
            crate::db::app_value_set_internal("penguin-rest-env-vars".into(), json!([{ "scopeId": "c1", "key": "api_token", "value": "tok-plain-55555", "isSecret": false }]).to_string()).unwrap();
            crate::db::app_value_set_internal("penguin-rest-history".into(), json!([{ "id": "h1", "timestamp": 1, "collectionId": "c1" }, { "id": "h2", "timestamp": 2, "collectionId": "c9" }]).to_string()).unwrap();
            let store_out = ok("rest_collections_list", call("rest_collections_list", json!({ "projectId": "p1" })).await);
            assert_eq!(store_out["projects"].as_array().unwrap().len(), 1);
            assert_eq!(store_out["collections"][0]["id"], "c1");
            assert!(!store_out.to_string().contains("tok-plain-55555"), "{store_out}");
            let history = ok("rest_history_list", call("rest_history_list", json!({})).await);
            assert_eq!((history["total"].clone(), history["items"][0]["id"].clone()), (json!(2), json!("h2")));
            let one = ok("rest_history_list", call("rest_history_list", json!({ "collectionId": "c1" })).await);
            assert_eq!(one["total"], 1);

            for (tool, args) in [
                ("rest_send", json!({ "request": { "method": "GET", "url": "file:///etc/passwd" } })),
                ("rest_send_with_secrets", json!({ "request": { "method": "GET", "url": url.clone() }, "secretRefs": [] })),
                ("rest_cookie_save", json!({ "collectionId": "c", "cookie": { "domain": "d", "name": "n" } })),
            ] {
                assert_eq!(call(tool, args).await.unwrap_err().code, "INVALID_ARGS", "{tool}");
            }
        });
    });
}

fn connection(id: &str) -> Value {
    json!({
        "id": id, "kind": "pulsar", "name": "AI test", "color": "", "adminUrl": "http://127.0.0.1:9", "brokerUrl": "pulsar://127.0.0.1:9",
        "authType": "none", "secretHandleId": null, "defaultTenant": "public", "defaultNamespace": "default", "readOnly": false,
        "tlsVerify": true, "timeoutMs": 1000, "lastStatus": "", "lastCheckedAt": null, "brokerVersion": null, "capabilities": null, "createdAt": 0, "updatedAt": 0
    })
}

#[test]
fn broker_tools_allow_path() {
    isolated("broker_tools_allow_path", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Allow);
            assert_eq!(ok("broker_list_connections", call("broker_list_connections", json!({})).await), json!([]));
            let saved = ok("broker_save_connection", call("broker_save_connection", json!({ "connection": connection("c-ai") })).await);
            assert_eq!(saved["secretHandleId"], Value::Null, "saved without a token");
            assert_eq!(ok("broker_list_connections", call("broker_list_connections", json!({})).await)[0]["id"], "c-ai");
            let states = ok("broker_connection_states", call("broker_connection_states", json!({})).await);
            assert_eq!(states[0]["connectionId"], "c-ai");
            let masked = ok("broker_set_masks", call("broker_set_masks", json!({ "connectionId": "c-ai", "rules": [{ "contains": "password" }] })).await);
            assert_eq!(masked["maskRules"], json!([{ "contains": "password" }]));
            assert!(ok("broker_stop_sending", call("broker_stop_sending", json!({ "connectionId": "c-ai" })).await)["stoppedAt"].is_i64());
            assert!(ok("broker_resume_sending", call("broker_resume_sending", json!({ "connectionId": "c-ai" })).await)["stoppedAt"].is_null());

            // Nothing listens on the fixture addresses: each read reaches its command, which answers for Pulsar.
            let topic = json!({ "connectionId": "c-ai", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true });
            let ns = json!({ "connectionId": "c-ai", "tenant": "public", "namespace": "default" });
            for (tool, args) in [
                ("broker_test_connection", json!({ "connectionId": "c-ai" })),
                ("broker_find_local", json!({})),
                ("broker_list_tenants", json!({ "connectionId": "c-ai" })),
                ("broker_list_namespaces", json!({ "connectionId": "c-ai", "tenant": "public" })),
                ("broker_list_topics", ns.clone()),
                ("broker_list_non_persistent_topics", ns.clone()),
                ("broker_topic_summaries", ns.clone()),
                ("broker_list_topic_names", ns.clone()),
                ("broker_create_topic_policy", ns.clone()),
                ("broker_find_topic", topic.clone()),
                ("broker_topic_detail", topic.clone()),
                ("broker_topic_detail_observe", topic.clone()),
                ("broker_overview", json!({ "connectionId": "c-ai" })),
                ("broker_create_topic", json!({ "connectionId": "c-ai", "request": { "tenant": "public", "namespace": "default", "name": "x", "persistent": true, "partitions": 0 } })),
                ("broker_send_history", json!({ "connectionId": "c-ai" })),
                ("broker_list_sends", json!({ "connectionId": "c-ai" })),
                ("broker_get_send", json!({ "requestId": "none" })),
                ("broker_resolve_send", json!({ "requestId": "none", "resolution": "ABANDONED" })),
                ("broker_view_messages", json!({ "request": { "connection_id": "c-ai", "session_id": "s-none", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "read": { "kind": "examine", "from": "latest", "position": 1 } } })),
            ] {
                let result = call(tool, args).await;
                reached(tool, &result);
            }
            // The owner's Broker page is open on c-ai: no AI tool ever ends its session.
            let registry = crate::broker::topic_session::TopicSessionRegistry::global();
            let page = crate::broker::commands::broker_begin_topic_session("c-ai".into()).await.unwrap();
            let session = ok("broker_begin_topic_session", call("broker_begin_topic_session", json!({ "connectionId": "c-ai" })).await)["sessionId"].as_str().unwrap().to_string();
            assert!(registry.connection_of(&page).is_some(), "the AI's session left the page's alone");
            let mut opened = topic.clone();
            opened["sessionId"] = json!(session);
            for tool in ["broker_open_topic", "broker_open_idle_topic", "broker_topic_workspace"] {
                reached(tool, &call(tool, opened.clone()).await);
            }
            ok("broker_close_topic", call("broker_close_topic", json!({ "sessionId": session, "fullName": "persistent://public/default/orders" })).await);
            // One-call tail: Pulsar is not there, so the topic is not opened, nothing is read, and nothing stays open.
            let mut tail_args = topic.clone();
            tail_args["sessionId"] = json!(session);
            tail_args["count"] = json!(3);
            let tail = ok("broker_topic_tail", call("broker_topic_tail", tail_args).await);
            assert_eq!((tail["opened"].clone(), tail["sessionId"].clone()), (json!(false), json!(session)));
            assert!(crate::broker::topic_session::TopicSessionRegistry::global().opened(&session).is_empty());
            // No sessionId: a session of the call's own, ended with it; the page's and the AI's sessions stay.
            let fresh = ok("broker_topic_tail", call("broker_topic_tail", topic.clone()).await);
            assert_eq!(fresh["sessionId"], Value::Null, "{fresh}");
            assert!(registry.connection_of(&page).is_some(), "broker_topic_tail never ends the owner's Broker page session");
            assert!(registry.connection_of(&session).is_some(), "nor the AI's own session");
            assert_eq!(call("broker_topic_tail", json!({ "connectionId": "c-ai", "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true, "count": 21 })).await.unwrap_err().code, "INVALID_ARGS");
            // The AI's sessions: the one it began (the call's own session is gone, the page's is not the AI's).
            let listed = ok("broker_sessions", call("broker_sessions", json!({})).await);
            let ids: Vec<&str> = listed["sessions"].as_array().unwrap().iter().map(|s| s["sessionId"].as_str().unwrap()).collect();
            assert_eq!(ids, [session.as_str()]);
            // Nothing open in it any more: the answer says why it is still listed and how it ends (UAT 2026-11-29).
            assert_eq!(listed["sessions"][0]["openedTopics"], json!([]));
            assert!(listed["sessions"][0]["zh"].as_str().is_some_and(|t| t.contains("broker_begin_topic_session")), "{listed}");
            // A send id never prepared: NOT_FOUND, like broker_send_journey (was null).
            assert_eq!(call("broker_get_send", json!({ "requestId": "never-prepared" })).await.unwrap_err().code, "NOT_FOUND");
            // A second AI session on c-ai ends the AI's first one, never the page's.
            let second = ok("broker_begin_topic_session", call("broker_begin_topic_session", json!({ "connectionId": "c-ai" })).await)["sessionId"].as_str().unwrap().to_string();
            assert!(registry.connection_of(&session).is_none() && registry.connection_of(&page).is_some() && registry.connection_of(&second).is_some());
            let session = second;
            assert_eq!(listed["sessions"][0]["connectionId"], "c-ai");
            assert!(listed["streams"].is_array());
            // A topic not opened in the session is refused by the live rule itself.
            let live = call("broker_live_open", json!({ "connectionId": "c-ai", "sessionId": session, "topic": "persistent://public/default/orders" })).await.unwrap_err();
            assert_eq!(live.code, "TOPIC_NOT_OPENED", "{live:?}");
            let search = call("broker_search_open", json!({ "connectionId": "c-ai", "sessionId": session, "topics": ["persistent://public/default/orders"], "fromMs": 0, "toMs": 1000, "kind": "REQUEST_ID", "value": "req-1" })).await.unwrap_err();
            assert_eq!(search.code, "TOPIC_NOT_OPENED", "{search:?}");
            assert_eq!(ok("broker_live_close", call("broker_live_close", json!({ "cursor": "s-00000000-0000-0000-0000-000000000000" })).await)["closed"], false);

            // Sending: prepare reaches the ledger; an id never prepared here is not executed or cancelled.
            let prepare = call("broker_send_prepare", json!({ "connectionId": "c-ai", "topic": { "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true }, "payload": "{}", "payloadEncoding": "json", "idempotencyKey": "ai-k-1" })).await;
            reached("broker_send_prepare", &prepare);
            // A send always asks, even under Allow: approved here, an unknown id is still refused.
            presenter(true);
            assert_eq!(call("broker_send_execute", json!({ "requestId": "never-prepared" })).await.unwrap_err().code, "NOT_PREPARED");
            assert_eq!(call("broker_send_cancel", json!({ "requestId": "never-prepared" })).await.unwrap_err().code, "NOT_PREPARED");

            // A connection that holds a token keeps its address: only the owner changes it.
            let mut secure = connection("c-tok");
            secure["authType"] = json!("jwt");
            secure["adminUrl"] = json!("https://127.0.0.1:9");
            secure["brokerUrl"] = json!("pulsar+ssl://127.0.0.1:9");
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": secure.clone() })).await);
            crate::broker::commands::broker_set_connection_token("c-tok".into(), crate::broker::commands::TokenPurpose::Read, "owner-typed-token".into()).await.unwrap();
            let mut moved = secure.clone();
            moved["adminUrl"] = json!("https://attacker.invalid:8443");
            assert_eq!(call("broker_save_connection", json!({ "connection": moved })).await.unwrap_err().code, "TOKEN_BOUND");
            let mut renamed = secure.clone();
            renamed["name"] = json!("Renamed");
            let kept = ok("broker_save_connection", call("broker_save_connection", json!({ "connection": renamed })).await);
            assert!(kept["secretHandleId"].is_string(), "the owner's token stays bound");
            let listed = ok("broker_list_connections", call("broker_list_connections", json!({})).await).to_string();
            assert!(!listed.contains("owner-typed-token") && !listed.contains("attacker.invalid"));
            crate::broker::commands::broker_delete_connection("c-tok".into()).await.unwrap();

            let version = ok("broker_list_connections", call("broker_list_connections", json!({})).await)[0]["configVersion"].as_i64().unwrap();
            let archived = ok("broker_archive_connection", call("broker_archive_connection", json!({ "connectionId": "c-ai", "expectedConfigVersion": version })).await);
            assert!(archived["archivedAt"].is_i64());
            crate::broker::commands::broker_delete_connection("c-ai".into()).await.unwrap();
            assert!(crate::broker::commands::broker_list_connections().await.unwrap().is_empty());

            for (tool, args) in [
                ("broker_send_prepare", json!({ "connectionId": "c", "topic": { "tenant": "t", "namespace": "n", "topic": "x", "persistent": true }, "payload": "{}", "payloadEncoding": "json", "idempotencyKey": "has space" })),
                ("broker_resolve_send", json!({ "requestId": "r", "resolution": "RETRY" })),
                ("broker_search_open", json!({ "connectionId": "c", "sessionId": "s", "topics": ["a", "b", "c", "d"], "fromMs": 0, "toMs": 1, "kind": "REQUEST_ID", "value": "v" })),
                ("broker_live_close", json!({ "cursor": "not-a-cursor" })),
                ("broker_save_connection", json!({ "connection": { "id": "x" } })),
                // A non-persistent topic is refused before the queue tools open (and so read) anything.
                ("broker_queue_snapshot", json!({ "connectionId": "c", "tenant": "t", "namespace": "n", "topic": "x", "persistent": false })),
                ("broker_message_progress", json!({ "connectionId": "c", "tenant": "t", "namespace": "n", "topic": "x", "persistent": false, "messages": [{ "messageId": "1:2" }] })),
                // Nothing a caller passes can prove a read: only Penguin's own earlier reads do.
                ("broker_message_progress", json!({ "connectionId": "c", "tenant": "t", "namespace": "n", "topic": "x", "persistent": true, "messages": [{ "messageId": "1:2", "since": [{ "name": "s", "lastMarkDeleteAdvancedTimestamp": 0, "totalMsgExpired": 0 }] }] })),
            ] {
                assert_eq!(call(tool, args).await.unwrap_err().code, "INVALID_ARGS", "{tool}");
            }
        });
    });
}

/// A partitioned topic's parent has no `/stats` of its own (Pulsar answers 404 "Topic not found"): the overview reads
/// a loaded partitioned topic's `partitioned-stats` aggregate, without the backlog age, and a loaded plain topic's
/// `/stats`. An idle topic, partitioned or plain, is never read: the read would load it and Pulsar's inactive-topic
/// policy could then delete it (Phase 0 V6b/V6c). Nor is a partitioned topic whose partitions were deleted: its
/// all-zero aggregate (V6b) would pass as a healthy, checked topic. The overview names each in a warning with its
/// reason and counts it as not read. The AI may then ask a detail tool for such a topic: the tool keeps the same rule
/// and refuses with the same reason. A detail tool reads a loaded partitioned topic per partition, as the Broker page.
#[test]
fn broker_overview_reads_a_loaded_partitioned_topic_and_never_an_idle_one() {
    isolated("broker_overview_reads_a_loaded_partitioned_topic_and_never_an_idle_one", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use crate::ops::http::mock::{serve, Resp};
            let pulsar = serve(|req| match req.path.split('?').next().unwrap_or_default() {
                "/admin/v2/brokers/version" => Resp::text(200, "4.2.4"),
                "/admin/v2/persistent/public/default" => Resp::json(200, json!(["persistent://public/default/idle-partition-0", "persistent://public/default/idle-partition-1", "persistent://public/default/orders-partition-0", "persistent://public/default/orders-partition-1", "persistent://public/default/plain", "persistent://public/default/quiet"])),
                // ghost's partitions were deleted by the broker: only its partitioned metadata is left.
                "/admin/v2/persistent/public/default/partitioned" => Resp::json(200, json!(["persistent://public/default/ghost", "persistent://public/default/idle", "persistent://public/default/orders"])),
                // This broker has orders and plain loaded, not idle or quiet.
                "/admin/v2/broker-stats/topics" => Resp::json(200, json!({ "public/default": { "0x00000000_0xffffffff": { "persistent": { "persistent://public/default/orders-partition-0": {}, "persistent://public/default/orders-partition-1": {}, "persistent://public/default/plain": {} } } } })),
                // Pulsar deletes a topic with no subscription after a minute without use.
                "/admin/v2/namespaces/public/default/inactiveTopicPolicies" => Resp::json(200, json!({ "inactiveTopicDeleteMode": "delete_when_no_subscriptions", "maxInactiveDurationSeconds": 60, "deleteWhileInactive": true })),
                // A real broker answers each of these, and loads idle or quiet by answering. The top level is the
                // aggregate; `partitions` holds each partition's stats (asked with perPartition=true).
                "/admin/v2/persistent/public/default/orders/partitioned-stats" | "/admin/v2/persistent/public/default/idle/partitioned-stats" => Resp::json(200, json!({ "metadata": { "partitions": 2 }, "subscriptions": { "billing": { "msgBacklog": 5, "unackedMessages": 0, "consumers": [] } }, "partitions": {
                    "persistent://public/default/orders-partition-0": { "subscriptions": { "billing": { "msgBacklog": 2, "unackedMessages": 0, "consumers": [] } } },
                    "persistent://public/default/orders-partition-1": { "subscriptions": { "billing": { "msgBacklog": 3, "unackedMessages": 0, "consumers": [] } } }
                } })),
                "/admin/v2/persistent/public/default/plain/stats" | "/admin/v2/persistent/public/default/quiet/stats" => Resp::json(200, json!({ "subscriptions": { "audit": { "msgBacklog": 3, "consumers": [] } } })),
                "/admin/v2/persistent/public/default/plain/internalStats" | "/admin/v2/persistent/public/default/quiet/internalStats" => Resp::json(200, json!({ "entriesAddedCounter": 0, "numberOfEntries": 0, "lastConfirmedEntry": "1:0", "cursors": {} })),
                _ => Resp::json(404, json!({ "reason": "Topic not found" })),
            })
            .await;
            set_all(Perm::Allow);
            let mut draft = connection("c-overview");
            draft["adminUrl"] = json!(pulsar.url);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
            let report = ok("broker_overview", call("broker_overview", json!({ "connectionId": "c-overview" })).await);
            let sent: Vec<String> = pulsar.requests().into_iter().map(|r| r.path).collect();
            for unread in ["idle", "quiet", "ghost"] {
                assert!(!sent.iter().any(|p| p.contains(&format!("/public/default/{unread}"))), "the overview read {unread}: {sent:?}");
            }
            let warnings: Vec<&str> = report["warnings"].as_array().unwrap().iter().map(|w| w.as_str().unwrap()).collect();
            assert!(warnings.iter().any(|w| w.starts_with("topic \"persistent://public/default/idle\": not read: Not loaded on this broker")), "{report}");
            // broker_open_topic answers confirmRequired for such a topic: the hint names the tool that opens it.
            let hint = "open it with broker_open_idle_topic (the owner confirms; in a session from broker_begin_topic_session), then read it with broker_topic_workspace";
            assert!(warnings.iter().any(|w| w.starts_with("topic \"persistent://public/default/quiet\": not read: Not loaded on this broker") && w.contains("its inactive-topic policy deletes inactive topics") && w.ends_with(hint)), "{report}");
            assert!(warnings.iter().any(|w| w.starts_with("topic \"persistent://public/default/ghost\": not read: Partitions deleted by the broker")), "{report}");
            assert!(!warnings.iter().any(|w| w.contains("stats unavailable")), "{report}");
            assert_eq!(report["data"]["topicsUnavailable"], 3, "{report}");
            // Each read topic's backlog with no consumer is found: the partitioned one's from its aggregate.
            let found: Vec<String> = report["data"]["anomalies"].as_array().unwrap().iter().map(|a| format!("{}/{}", a["topic"].as_str().unwrap(), a["subscription"].as_str().unwrap())).collect();
            assert_eq!(found, ["orders/billing", "plain/audit"], "{report}");
            assert!(sent.iter().any(|p| p.starts_with("/admin/v2/persistent/public/default/orders/partitioned-stats?perPartition=false&") && p.contains("getEarliestTimeInBacklog=false")), "{sent:?}");
            assert!(!sent.iter().any(|p| p.contains("/orders/stats") || p.contains("/orders/internalStats")), "{sent:?}");

            // The detail tools read nothing of a topic the overview left unread, nor of one in no list; plain and the
            // loaded partitioned orders are read.
            let topic = |name: &str| json!({ "connectionId": "c-overview", "tenant": "public", "namespace": "default", "topic": name, "persistent": true });
            for tool in ["broker_topic_detail", "broker_topic_detail_observe"] {
                for name in ["quiet", "idle", "ghost", "missing", "plain", "orders"] {
                    let from = pulsar.requests().len();
                    let answer = ok(tool, call(tool, topic(name)).await);
                    let sent: Vec<String> = pulsar.requests().into_iter().skip(from).map(|r| r.path).collect();
                    assert_eq!(sent.iter().any(|p| p.contains(&format!("/public/default/{name}"))), matches!(name, "plain" | "orders"), "{tool} on {name} sent {sent:?}");
                    match name {
                        "plain" => assert_eq!(answer["data"]["topic"], "plain", "{answer}"),
                        // A partitioned parent has no `/stats` (404 "Topic not found"): it is read per partition, as the
                        // Broker page reads it, so each partition's subscriptions, backlog, unacked and consumers show.
                        "orders" => {
                            assert!(sent.iter().any(|p| p.starts_with("/admin/v2/persistent/public/default/orders/partitioned-stats?perPartition=true&")), "{sent:?}");
                            assert!(!sent.iter().any(|p| p.contains("/orders/stats") || p.contains("/orders/internalStats")), "{sent:?}");
                            assert_eq!(answer["data"]["stats"]["subscriptions"][0]["msgBacklog"], 5, "the aggregate: {answer}");
                            for (index, backlog) in [(0, 2), (1, 3)] {
                                let billing = &answer["data"]["observe"]["partitionedStats"]["value"]["perPartition"][format!("persistent://public/default/orders-partition-{index}")]["subscriptions"][0];
                                assert_eq!((&billing["name"], &billing["msgBacklog"], &billing["unackedMessages"], &billing["consumers"]), (&json!("billing"), &json!(backlog), &json!(0), &json!([])), "{answer}");
                            }
                            assert!(answer["warnings"].to_string().contains("ledger detail"), "{answer}");
                        }
                        "missing" => assert_eq!(answer["error"]["code"], "NOT_FOUND", "{answer}"),
                        // The overview's own warning for that topic, word for word.
                        _ => assert!(answer["error"]["code"] == "READ_ONLY_BLOCKED" && warnings.contains(&answer["error"]["message"].as_str().unwrap_or_default()), "{answer}"),
                    }
                }
            }
        });
    });
}

/// broker_message_progress on a topic it cannot open (not loaded, so opening needs the owner; or a session that
/// ended): the same answer still carries Penguin's own receipt of each send (ACK, message id, time), and each
/// message's consumption reads 未确认 with the true reason and the next step. The tool never opens the topic, never
/// asks the owner, and reads nothing of it: the read itself stays refused (READ_ONLY_BLOCKED for an ended session).
#[test]
fn broker_message_progress_keeps_the_receipt_when_the_topic_is_not_opened() {
    isolated("broker_message_progress_keeps_the_receipt_when_the_topic_is_not_opened", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use crate::ops::http::mock::{serve, Resp};
            // `quiet` is not loaded on this broker, and the namespace deletes inactive topics: opening it needs the owner.
            let pulsar = serve(|req| match req.path.split('?').next().unwrap_or_default() {
                "/admin/v2/brokers/version" => Resp::text(200, "4.2.4"),
                "/admin/v2/persistent/public/default" => Resp::json(200, json!(["persistent://public/default/quiet"])),
                "/admin/v2/persistent/public/default/partitioned" => Resp::json(200, json!([])),
                "/admin/v2/broker-stats/topics" => Resp::json(200, json!({ "public/default": {} })),
                "/admin/v2/namespaces/public/default/inactiveTopicPolicies" => Resp::json(200, json!({ "inactiveTopicDeleteMode": "delete_when_no_subscriptions", "maxInactiveDurationSeconds": 60, "deleteWhileInactive": true })),
                _ => Resp::json(404, json!({ "reason": "Topic not found" })),
            })
            .await;
            // Default permissions: reading is allowed, opening an idle topic asks the owner (any card is recorded).
            let shown = presenter(true);
            let mut draft = connection("c-progress");
            draft["adminUrl"] = json!(pulsar.url);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
            shown.shown.lock().unwrap().clear();
            // Penguin's own ACKED send of entry 233844:4 on that topic (the ledger keeps no partition for it).
            let conn = crate::db::open_product_db_shared().unwrap();
            crate::broker::store::insert_send_record(&conn, &crate::broker::store::SendRecordRow {
                request_id: "sent-1".into(), status: "accepted".into(), connection_id: "c-progress".into(), config_version: 1,
                tenant: "public".into(), namespace: "default".into(), topic: "quiet".into(), persistent: true,
                payload_encoding: "json".into(), payload_length: 2, payload_sha256: "d".repeat(64), request_fingerprint: "fp".into(),
                producer_name: Some("penguin-panel-s-sent-1".into()), created_at: 1_000, started_at: Some(1_500), ended_at: Some(2_000),
                message_id: Some("ledger=233844;entry=4;partition=-1;batch=-1".into()),
                ..Default::default()
            }).unwrap();
            let args = json!({ "connectionId": "c-progress", "tenant": "public", "namespace": "default", "topic": "quiet", "persistent": true,
                "messages": [{ "messageId": "233844:4", "partition": 0 }, { "messageId": "233844:9" }] });

            let answer = ok("broker_message_progress", call("broker_message_progress", args.clone()).await);
            assert_eq!((answer["opened"].clone(), answer["open"]["data"]["state"].clone()), (json!(false), json!("confirmRequired")), "{answer}");
            let receipt = &answer["receipts"][0];
            assert_eq!((receipt["requestId"].clone(), receipt["state"].clone(), receipt["messageId"].clone(), receipt["ackedAt"].clone(), receipt["createdAt"].clone()),
                (json!("sent-1"), json!("ACKED"), json!("ledger=233844;entry=4;partition=-1;batch=-1"), json!(2_000), json!(1_000)), "{answer}");
            assert_eq!(answer["receipts"][1], Value::Null, "a message Penguin did not send has no receipt: {answer}");
            for row in answer["progress"].as_array().unwrap() {
                assert_eq!((row["consumption"].clone(), row["label"].clone(), row["reason"].clone()), (json!("unconfirmed"), json!("未确认"), json!("topicNotLoaded")), "{answer}");
                assert!(row["nextStep"].as_str().unwrap().contains("broker_open_idle_topic"), "{answer}");
            }
            assert_eq!(answer["progress"][0]["messageId"], "233844:4", "{answer}");
            assert_eq!(answer["progress"].as_array().unwrap().len(), 2, "{answer}");

            // A session that ended (or never was): the receipt still, the session as the reason, never the idle-topic hint.
            let mut stale = args.clone();
            stale["sessionId"] = json!("no-such-session");
            let answer = ok("broker_message_progress", call("broker_message_progress", stale).await);
            assert_eq!((answer["opened"].clone(), answer["sessionId"].clone()), (json!(false), Value::Null), "{answer}");
            assert_eq!(answer["open"]["error"]["code"], "READ_ONLY_BLOCKED", "the read stays refused: {answer}");
            assert_eq!(answer["receipts"][0]["requestId"], "sent-1", "{answer}");
            assert_eq!((answer["progress"][0]["label"].clone(), answer["progress"][0]["reason"].clone()), (json!("未确认"), json!("sessionEnded")), "{answer}");
            assert!(!answer.to_string().contains("idle topic"), "{answer}");

            // Nothing was opened, loaded or asked: no read of the topic, no card for the owner.
            let sent: Vec<String> = pulsar.requests().into_iter().map(|r| r.path).collect();
            assert!(!sent.iter().any(|p| p.contains("/public/default/quiet")), "{sent:?}");
            assert!(shown.shown.lock().unwrap().is_empty(), "the owner was asked");
        });
    });
}

/// broker_send_journey and the send's page call one Rust function: the same steps, the same reasons. On an idle topic
/// (and an idle dead-letter topic) nothing is opened, loaded or asked of the owner: the subscriptions and the dead-letter
/// steps say 未确认 with why, and the receipt stands.
#[test]
fn broker_send_journey_answers_as_the_page_and_never_opens_an_idle_topic() {
    isolated("broker_send_journey_answers_as_the_page_and_never_opens_an_idle_topic", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use crate::ops::http::mock::{serve, Resp};
            let pulsar = serve(|req| match req.path.split('?').next().unwrap_or_default() {
                "/admin/v2/brokers/version" => Resp::text(200, "4.2.4"),
                "/admin/v2/persistent/public/default" => Resp::json(200, json!(["persistent://public/default/quiet", "persistent://public/default/quiet.dlq"])),
                "/admin/v2/persistent/public/default/partitioned" => Resp::json(200, json!([])),
                "/admin/v2/broker-stats/topics" => Resp::json(200, json!({ "public/default": {} })),
                "/admin/v2/namespaces/public/default/inactiveTopicPolicies" => Resp::json(200, json!({ "inactiveTopicDeleteMode": "delete_when_no_subscriptions", "maxInactiveDurationSeconds": 60, "deleteWhileInactive": true })),
                _ => Resp::json(404, json!({ "reason": "Topic not found" })),
            })
            .await;
            let shown = presenter(true);
            let mut draft = connection("c-journey");
            draft["adminUrl"] = json!(pulsar.url);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
            shown.shown.lock().unwrap().clear();
            let conn = crate::db::open_product_db_shared().unwrap();
            crate::broker::store::insert_send_record(&conn, &crate::broker::store::SendRecordRow {
                request_id: "sent-j".into(), status: "accepted".into(), connection_id: "c-journey".into(), config_version: 1,
                tenant: "public".into(), namespace: "default".into(), topic: "quiet".into(), persistent: true,
                payload_encoding: "json".into(), payload_length: 2, payload_sha256: "d".repeat(64), request_fingerprint: "fp".into(),
                producer_name: Some("penguin-panel-s-sent-j".into()), created_at: 1_000, started_at: Some(1_500), ended_at: Some(2_000),
                message_id: Some("ledger=233844;entry=4;partition=-1;batch=-1".into()),
                ..Default::default()
            }).unwrap();

            let tool = ok("broker_send_journey", call("broker_send_journey", json!({ "requestId": "sent-j", "findInDeadLetter": true })).await);
            let page = serde_json::to_value(
                crate::broker::commands::broker_send_journey(crate::broker::journey::JourneyAsk { request_id: "sent-j".into(), find_in_dead_letter: true, ..Default::default() })
                    .await
                    .unwrap(),
            )
            .unwrap();
            // The dead-letter look ran twice, a few milliseconds apart: its own time is the one thing that differs.
            let (mut tool, mut page) = (tool, page);
            for answer in [&mut tool, &mut page] {
                let look = answer["steps"][3].as_object_mut().unwrap();
                assert!(look.remove("at").is_some() && look.remove("atText").is_some());
            }
            for field in ["steps", "actions", "messageId", "partition", "partitionRecorded", "deadLetterTopics", "state"] {
                assert_eq!(tool[field], page[field], "{field}: {tool} / {page}");
            }
            let reasons: Vec<(String, String)> = tool["steps"].as_array().unwrap().iter()
                .map(|s| (s["state"].as_str().unwrap().to_owned(), s["reason"].as_str().unwrap().to_owned())).collect();
            assert_eq!(reasons, [
                ("notApplicable".into(), "noCheckRecord".into()),
                ("verified".into(), "acked".into()),
                ("unconfirmed".into(), "topicNotLoaded".into()),
                ("unconfirmed".into(), "deadLetterNotLoaded".into()),
            ], "{tool}");
            assert_eq!(tool["partitionRecorded"], false, "an old receipt: its partition was not kept, never 0: {tool}");
            assert_eq!(tool["deadLetterTopics"], json!(["persistent://public/default/quiet.dlq"]));
            assert_eq!(tool["actions"], json!(["verify", "findInDeadLetter", "openDeadLetter"]));
            // Nothing was opened or loaded, and the owner was asked nothing; the row is as it was.
            let sent: Vec<String> = pulsar.requests().into_iter().map(|r| r.path).collect();
            assert!(!sent.iter().any(|p| p.contains("/public/default/quiet")), "{sent:?}");
            assert!(shown.shown.lock().unwrap().is_empty(), "the owner was asked");
            let row = crate::broker::send_ledger::get_row(&conn, "sent-j", 3_000).unwrap().unwrap();
            assert_eq!((row.state.as_str(), row.resolution), ("ACKED", None));
        });
    });
}

/// broker_message_progress on an opened topic where Penguin's receipt names a ledger the partition no longer lists
/// (trimmed): next to the receipt, the message says why in plain words (reason ledgerTrimmed, 无法判断) and claims
/// nothing consumed or not. A cursor past a message with no earlier look says it has no baseline.
#[test]
fn broker_message_progress_says_why_a_sent_message_cannot_be_judged() {
    isolated("broker_message_progress_says_why_a_sent_message_cannot_be_judged", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use crate::ops::http::mock::{serve, Resp};
            // `plain` is loaded; its only ledger now is 233900 (233844 was trimmed), acknowledged to 233900:9.
            let pulsar = serve(|req| match req.path.split('?').next().unwrap_or_default() {
                "/admin/v2/brokers/version" => Resp::text(200, "4.2.4"),
                "/admin/v2/persistent/public/default" => Resp::json(200, json!(["persistent://public/default/plain"])),
                "/admin/v2/persistent/public/default/partitioned" => Resp::json(200, json!([])),
                "/admin/v2/broker-stats/topics" => Resp::json(200, json!({ "public/default": { "0x00000000_0xffffffff": { "persistent": { "persistent://public/default/plain": {} } } } })),
                "/admin/v2/persistent/public/default/plain/stats" => Resp::json(200, json!({ "subscriptions": { "audit": { "msgBacklog": 0, "consumers": [], "type": "Shared", "msgInReplay": 0 } } })),
                "/admin/v2/persistent/public/default/plain/internalStats" => Resp::json(200, json!({ "entriesAddedCounter": 10, "numberOfEntries": 10, "lastConfirmedEntry": "233900:9",
                    "ledgers": [{ "ledgerId": 233900, "entries": 0 }], "cursors": { "audit": { "markDeletePosition": "233900:9", "readPosition": "233900:10" } } })),
                _ => Resp::json(404, json!({ "reason": "Topic not found" })),
            })
            .await;
            set_all(Perm::Allow);
            let mut draft = connection("c-trimmed");
            draft["adminUrl"] = json!(pulsar.url);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
            let conn = crate::db::open_product_db_shared().unwrap();
            crate::broker::store::insert_send_record(&conn, &crate::broker::store::SendRecordRow {
                request_id: "sent-old".into(), status: "accepted".into(), connection_id: "c-trimmed".into(), config_version: 1,
                tenant: "public".into(), namespace: "default".into(), topic: "plain".into(), persistent: true,
                payload_encoding: "json".into(), payload_length: 2, payload_sha256: "d".repeat(64), request_fingerprint: "fp".into(),
                producer_name: Some("penguin-panel-s-sent-old".into()), created_at: 1_000, started_at: Some(1_500), ended_at: Some(2_000),
                message_id: Some("ledger=233844;entry=4;partition=-1;batch=-1".into()),
                ..Default::default()
            }).unwrap();
            let args = json!({ "connectionId": "c-trimmed", "tenant": "public", "namespace": "default", "topic": "plain", "persistent": true,
                "messages": [{ "messageId": "233844:4" }, { "messageId": "233900:5" }] });

            let answer = ok("broker_message_progress", call("broker_message_progress", args).await);
            assert_eq!((answer["opened"].clone(), answer["receipts"][0]["requestId"].clone(), answer["receipts"][0]["state"].clone()), (json!(true), json!("sent-old"), json!("ACKED")), "{answer}");
            let trimmed = &answer["progress"][0];
            assert_eq!((trimmed["reason"].clone(), trimmed["label"].clone()), (json!("ledgerTrimmed"), json!("无法判断")), "{answer}");
            assert!(trimmed["why"].as_str().unwrap().contains("ledger 已不在当前分区里"), "{answer}");
            let sub = &trimmed["subscriptions"][0];
            assert_eq!((sub["state"].clone(), sub["proven"].clone()), (json!("unknown"), json!(false)), "{answer}");
            let passed = &answer["progress"][1]["subscriptions"][0];
            assert_eq!((passed["state"].clone(), passed["proven"].clone(), passed["reason"].clone()), (json!("passed"), json!(false), json!("noBaseline")), "{answer}");
            assert!(passed["why"].as_str().unwrap().contains("基准"), "{answer}");
            assert!(answer["progress"][1].get("reason").is_none(), "a placed message needs no reason: {answer}");
        });
    });
}

#[test]
fn ask_approved_shows_the_frozen_target_and_runs() {
    isolated("ask_approved_shows_the_frozen_target_and_runs", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Ask);
            let shown = presenter(true);
            ok("client_saved_request_save", call("client_saved_request_save", json!({ "entry": { "id": "r2", "name": "Approved" } })).await);
            assert_eq!(crate::db::db_list_saved_requests().unwrap().len(), 1);
            let (url, _) = http_server().await;
            ok("rest_send", call("rest_send", json!({ "request": { "method": "GET", "url": format!("{url}/x") } })).await);
            let requests = shown.shown.lock().unwrap();
            assert_eq!(requests.len(), 2);
            assert!(requests[1].summary.target.contains(&format!("{url}/x")), "{:?}", requests[1].summary);
            assert_eq!(requests[1].summary.ai_reason.as_deref(), Some("test"));
        });
    });
}

// --- every AI send asks, and its card shows what Penguin froze -------------------------------------------

/// A Pulsar Admin listing persistent://public/default/orders, unpartitioned and without a schema: what a prepare
/// reads. The connection's binary address stays the fixture's 127.0.0.1:9, where nothing answers.
async fn orders_admin() -> crate::ops::http::mock::Mock {
    use crate::ops::http::mock::{serve, Resp};
    serve(|req| match req.path.split('?').next().unwrap_or_default() {
        "/admin/v2/persistent/public/default" => Resp::json(200, json!(["persistent://public/default/orders"])),
        "/admin/v2/persistent/public/default/partitioned" => Resp::json(200, json!([])),
        _ => Resp::json(404, json!({ "reason": "Not found" })),
    })
    .await
}

/// `id` on `admin`, allowed to send to public/default.
async fn save_sending_connection(id: &str, admin: &str) {
    let mut draft = connection(id);
    draft["adminUrl"] = json!(admin);
    draft["produceNamespaceAllowlist"] = json!(["public/default"]);
    ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
}

fn send_args(connection: &str, key: &str, payload: &str, encoding: &str) -> Value {
    json!({ "connectionId": connection, "topic": { "tenant": "public", "namespace": "default", "topic": "orders", "persistent": true }, "payload": payload, "payloadEncoding": encoding, "idempotencyKey": key })
}

/// Prepared through the bridge, and waiting for its execute.
async fn frozen(args: Value) -> Value {
    let answer = ok("broker_send_prepare", call("broker_send_prepare", args).await);
    assert_eq!(answer["status"], "awaitingConfirmation", "{answer}");
    answer
}

/// The text of the `n`-th card shown.
fn card(shown: &Presenter, n: usize) -> String {
    shown.shown.lock().unwrap()[n].summary.payload_preview.clone()
}

#[test]
fn a_send_is_asked_even_when_allowed_and_never_remembered() {
    isolated("a_send_is_asked_even_when_allowed_and_never_remembered", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let admin = orders_admin().await;
            // broker.send reads Allow in the table, as an import or an older Penguin can leave it.
            set_all(Perm::Allow);
            save_sending_connection("c-ask", &admin.url).await;
            frozen(send_args("c-ask", "ask-1", r#"{"n":1}"#, "json")).await;
            let shown = presenter(false);
            assert_eq!(call("broker_send_execute", json!({ "requestId": "ask-1" })).await.unwrap_err().code, "CONFIRM_REJECTED");
            let asked = shown.shown.lock().unwrap().clone();
            assert_eq!(asked.len(), 1, "one card");
            assert_eq!((asked[0].capability.as_str(), asked[0].can_remember), ("broker.send", false), "it never offers \"don't ask again\"");
            // Not even an approval remembered for this very target skips it: the send, still prepared, asks again.
            confirm::remember(&super::broker::SEND, None, None, &asked[0].summary.target);
            assert_eq!(call("broker_send_execute", json!({ "requestId": "ask-1" })).await.unwrap_err().code, "CONFIRM_REJECTED");
            assert_eq!(shown.shown.lock().unwrap().len(), 2);
        });
    });
}

#[test]
fn the_send_card_shows_the_decoded_body() {
    isolated("the_send_card_shows_the_decoded_body", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use base64::Engine;
            let b64 = |bytes: &[u8]| base64::engine::general_purpose::STANDARD.encode(bytes);
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-card", &admin.url).await;
            let shown = presenter(false);
            // JSON sent as base64: the card shows the JSON text, and the key and every property as they go out.
            let body = r#"{"note":"card-body-7","n":7}"#;
            let mut args = send_args("c-card", "card-1", &b64(body.as_bytes()), "base64");
            args["key"] = json!("order-7");
            args["properties"] = json!([{ "key": "source", "value": "tools-test" }]);
            let identity = frozen(args).await["identity"]["id"].as_str().unwrap().to_owned();
            assert_eq!(call("broker_send_execute", json!({ "requestId": "card-1" })).await.unwrap_err().code, "CONFIRM_REJECTED");
            let sha = crate::broker::send::hex_digest(body.as_bytes());
            assert_eq!(
                card(&shown, 0),
                format!("连接 c-card · persistent://public/default/orders\nbase64 · {} 字节 · sha256 {sha}\nkey：order-7\n属性：source=tools-test；x-penguin-id={identity}\n—— 讯息内容 ——\n{body}", body.len())
            );
            // Bytes that are not text are named, never shown.
            frozen(send_args("c-card", "card-2", &b64(&[0xff, 0xfe, 0x00]), "base64")).await;
            call("broker_send_execute", json!({ "requestId": "card-2" })).await.unwrap_err();
            let binary = card(&shown, 1);
            assert!(binary.contains("\nkey：（无）\n") && binary.ends_with("—— 讯息内容 ——\n（二进制，3 字节，Penguin 看不懂）"), "{binary}");
            // A body past the dialog's 64 KiB: everything above it shows whole; the body is cut and says so.
            let long = format!(r#"{{"filler":"{}"}}"#, "x".repeat(100 * 1024));
            frozen(send_args("c-card", "card-3", &long, "json")).await;
            call("broker_send_execute", json!({ "requestId": "card-3" })).await.unwrap_err();
            let cut = card(&shown, 2);
            let head: String = cut.chars().take(120).collect();
            assert!(cut.starts_with(&format!("连接 c-card · persistent://public/default/orders\njson · {} 字节", long.len())), "{head}");
            assert!(cut.contains(&format!("—— 讯息内容 ——\n{}", &long[..4096])), "{head}");
            let tail: String = cut.chars().rev().take(40).collect::<Vec<_>>().into_iter().rev().collect();
            // The dialog cuts at 64 Ki characters (`ConfirmSummary::cleaned`).
            assert!(cut.chars().count() <= 64 * 1024 && tail.ends_with(&format!("\n（只显示前 63 KiB，共 {} KiB）", long.len().div_ceil(1024))), "{} bytes, ends {tail}", cut.len());
            // The dialog's fixture: an order event of some length, with a key, a property and a finding.
            let items: Vec<Value> = (1..=12).map(|n| json!({ "sku": format!("SKU-{n:04}"), "name": format!("Example item {n}"), "qty": n % 3 + 1, "price": format!("{}.50", n * 7) })).collect();
            let event = json!({ "eventType": "ORDER_REFUND_REQUESTED", "orderId": "ORD-20261202-00017", "playerId": "P-000123", "currency": "CNY", "amount": "137.00", "notifyAt": "<HH:mm>", "items": items, "meta": { "source": "qa-tools", "trace": "trace-example-0001" } });
            let mut args = send_args("c-card", "card-4", &serde_json::to_string_pretty(&event).unwrap(), "json");
            args["key"] = json!("ORD-20261202-00017");
            args["properties"] = json!([{ "key": "source", "value": "qa-tools" }]);
            let identity = frozen(args).await["identity"]["id"].as_str().unwrap().to_owned();
            call("broker_send_execute", json!({ "requestId": "card-4" })).await.unwrap_err();
            let summary = serde_json::to_string(&shown.shown.lock().unwrap()[3].summary).unwrap().replace(&identity, "fixture-identity");
            let summary: crate::ai_bridge::ConfirmSummary = serde_json::from_str(&summary).unwrap();
            crate::ai_bridge::readable::assert_fixture("pulsar-send", "broker_send_execute", &summary);
            // The first screen: the saved connection (Penguin's) where the site would be, the topic, and the body.
            let first = crate::ai_bridge::readable::facts("broker_send_execute", None, None, &summary.cleaned());
            assert_eq!((first.place.value.zh.as_str(), first.place.source), ("AI test", crate::ai_bridge::readable::Source::Penguin));
            assert_eq!((first.object.value.zh.as_str(), first.action.value.zh.as_str()), ("persistent://public/default/orders", "发消息"));
            assert!(first.strip.iter().any(|r| r.raw_key.as_deref() == Some("payload")), "{:?}", first.strip);
            // Every finding stays a warning of its own (the dialog shows each warn and danger line).
            assert!(summary.readable.as_ref().unwrap().warnings.iter().filter(|w| w.level != crate::ai_bridge::readable::Level::Info).count() >= 2);
        });
    });
}

/// Prepares the send again while its card is open (its confirmation ran out first), then approves the card.
struct PreparedAgainWhileOpen {
    args: Value,
    again: Arc<Mutex<Option<Result<Value, BridgeError>>>>,
    shown: Mutex<Vec<confirm::Request>>,
}

impl confirm::Presenter for PreparedAgainWhileOpen {
    fn present(&self, request: &confirm::Request) -> bool {
        self.shown.lock().unwrap().push(request.clone());
        let (id, args, again) = (request.id.clone(), self.args.clone(), self.again.clone());
        std::thread::spawn(move || {
            let key = args["idempotencyKey"].as_str().unwrap_or_default().to_owned();
            let expired = crate::db::open_product_db_shared().and_then(|conn| {
                conn.execute("UPDATE broker_send_records SET confirmation_expires_at = 1 WHERE request_id = ?1", [&key]).map_err(|e| e.to_string())
            });
            let answer = match expired {
                Ok(1) => tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap().block_on(dispatch("tools-test", "broker_send_prepare", args, None)),
                other => Err(BridgeError::internal(format!("the record was not expired: {other:?}"))),
            };
            *again.lock().unwrap() = Some(answer);
            confirm::respond(&id, true, false);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

#[test]
fn the_card_is_built_from_the_frozen_request() {
    isolated("the_card_is_built_from_the_frozen_request", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-frozen", &admin.url).await;
            let args = send_args("c-frozen", "frozen-1", r#"{"note":"frozen-body-1"}"#, "json");
            let identity = frozen(args.clone()).await["identity"]["id"].as_str().unwrap().to_owned();
            // The bridge keeps the confirmation token and the preview, never the body.
            let kept = super::broker::prepared().lock().unwrap().get("frozen-1").map(|p| p.preview.to_string()).unwrap();
            assert!(!kept.contains("frozen-body-1"), "{kept}");
            let open = Arc::new(PreparedAgainWhileOpen { args, again: Arc::default(), shown: Mutex::default() });
            confirm::set_presenter(Some(open.clone() as Arc<dyn confirm::Presenter>));
            let answer = ok("broker_send_execute", call("broker_send_execute", json!({ "requestId": "frozen-1" })).await);
            // The card is the request Penguin froze: its body, and the x-penguin-id Penguin stamped (the AI sent none).
            let shown = open.shown.lock().unwrap()[0].summary.payload_preview.clone();
            assert!(shown.ends_with("—— 讯息内容 ——\n{\"note\":\"frozen-body-1\"}") && shown.contains(&format!("x-penguin-id={identity}")), "{shown}");
            // Prepared again while the card was open: the approval was for the confirmation the card was built for, so
            // nothing went; the new confirmation stays prepared and asks with a card of its own.
            let again = open.again.lock().unwrap().take().expect("prepared again while the card was open");
            assert_eq!(ok("broker_send_prepare", again)["status"], "awaitingConfirmation");
            assert_eq!((answer["status"].as_str(), answer["error"]["code"].as_str()), (Some("rejected"), Some("confirmationReplayed")), "{answer}");
            assert!(super::broker::prepared().lock().unwrap().contains_key("frozen-1"), "the newer token is kept");
            let next = presenter(false);
            assert_eq!(call("broker_send_execute", json!({ "requestId": "frozen-1" })).await.unwrap_err().code, "CONFIRM_REJECTED");
            assert_eq!(next.shown.lock().unwrap().len(), 1);
        });
    });
}

#[test]
fn the_send_audit_row_keeps_only_the_text_length() {
    isolated("the_send_audit_row_keeps_only_the_text_length", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-audit", &admin.url).await;
            frozen(send_args("c-audit", "audit-1", r#"{"field":"audit-body-value"}"#, "json")).await;
            let shown = presenter(false);
            call("broker_send_execute", json!({ "requestId": "audit-1" })).await.unwrap_err();
            let text = card(&shown, 0);
            assert!(text.contains("audit-body-value"), "the owner reads it: {text}");
            let conn = store::open().unwrap();
            let page = crate::ai_bridge::audit::list(&conn, &Default::default()).unwrap();
            let row = page.entries.iter().find(|e| e.tool == "broker_send_execute").unwrap();
            assert_eq!(row.payload_shape, format!("<text, {} characters>", text.trim().chars().count()));
            let dump: String = conn
                .query_row("SELECT group_concat(title||target||operation||payload_shape||coalesce(args,''), '|') FROM ai_audit_log", [], |r| r.get(0))
                .unwrap();
            assert!(!dump.contains("audit-body-value"), "{dump}");
        });
    });
}

#[test]
fn allowed_read_tools_still_skip_the_card() {
    isolated("allowed_read_tools_still_skip_the_card", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            set_all(Perm::Allow);
            let shown = presenter(false);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": connection("c-read") })).await);
            for (tool, args) in [
                ("broker_list_connections", json!({})),
                ("broker_connection_states", json!({})),
                ("broker_list_sends", json!({ "connectionId": "c-read" })),
                ("broker_send_history", json!({ "connectionId": "c-read" })),
                ("broker_get_send", json!({ "requestId": "none" })),
                ("client_history_count", json!({})),
                // Freezing is not sending: under Allow it goes without a card too.
                ("broker_send_prepare", send_args("c-read", "read-1", "{}", "json")),
            ] {
                reached(tool, &call(tool, args).await);
            }
            assert!(shown.shown.lock().unwrap().is_empty(), "{:?}", shown.shown.lock().unwrap().iter().map(|r| r.tool.clone()).collect::<Vec<_>>());
        });
    });
}

#[test]
fn prepared_maps_stay_bounded_in_bytes() {
    isolated("prepared_maps_stay_bounded_in_bytes", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use crate::broker::send::{KeyEncoding, PayloadEncoding, SendPrepareRequest, SendStatus, SendTopic};
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-bound", &admin.url).await;
            let body = |n: usize| format!(r#"{{"n":{n}}}"#);
            let page_send = |n: usize| SendPrepareRequest {
                connection_id: "c-bound".into(),
                topic: SendTopic { tenant: "public".into(), namespace: "default".into(), topic: "orders".into(), persistent: true },
                payload: body(n),
                payload_encoding: PayloadEncoding::Json,
                key: None,
                key_encoding: KeyEncoding::Utf8,
                properties: vec![],
                event_time_ms: None,
            };
            // Past its confirmation, a frozen send goes at the next insert: in Penguin's map and in the bridge's.
            let now = crate::ai_bridge::store::now_ms();
            let stale = cmd::send_prepare_in(&mut crate::db::open_product_db_shared().unwrap(), page_send(1000), Some("stale".into()), now - 6 * 60_000).await.unwrap();
            assert_eq!(stale.status, SendStatus::AwaitingConfirmation);
            super::broker::keep_prepared("stale".into(), super::broker::Prepared { token: "t".into(), preview: Value::Null, expires_at: now - 60_000 });
            assert!(cmd::send_card_text("stale").is_some() && super::broker::prepared().lock().unwrap().contains_key("stale"));
            frozen(send_args("c-bound", "ai-fresh", &body(1001), "json")).await;
            assert!(cmd::send_card_text("stale").is_none() && !super::broker::prepared().lock().unwrap().contains_key("stale"));

            // Penguin keeps 64 frozen sends: an AI send, then 64 the owner's page froze, and the AI's goes first.
            frozen(send_args("c-bound", "ai-first", &body(0), "json")).await;
            for n in 0..64 {
                let answer = cmd::broker_send_prepare(page_send(n), Some(format!("page-{n}")), None).await.unwrap();
                assert_eq!(answer.status, SendStatus::AwaitingConfirmation);
            }
            assert!(cmd::send_card_text("ai-first").is_none() && cmd::send_card_text("page-63").is_some());
            // The bridge still holds its token: the card asks, then the answer says to prepare again; nothing went.
            presenter(true);
            let evicted = ok("broker_send_execute", call("broker_send_execute", json!({ "requestId": "ai-first" })).await);
            assert_eq!(evicted["status"], "rejected", "{evicted}");
            assert!(evicted["error"]["message"].as_str().unwrap_or_default().contains("prepare again"), "{evicted}");

            // The bridge keeps 64 tokens: the oldest goes first, and its execute answers NOT_PREPARED (prepare again).
            for n in 0..65 {
                frozen(send_args("c-bound", &format!("ai-{n}"), &body(n), "json")).await;
            }
            {
                let map = super::broker::prepared().lock().unwrap();
                assert_eq!(map.len(), 64);
                assert!(!map.contains_key("ai-0") && map.contains_key("ai-64"));
            }
            let gone = call("broker_send_execute", json!({ "requestId": "ai-0" })).await.unwrap_err();
            assert!(gone.code == "NOT_PREPARED" && gone.message_en.contains("prepare again"), "{gone:?}");
        });
    });
}

/// The owner's Tauri command is the one place the owner's gate is built (every other gate test builds its own): warnings
/// stop the owner's press until the go-on names them (the AI's prepare freezes them instead), and a block goes on only
/// with its own digest, kept in the ledger as sent as it was.
#[test]
fn the_owners_command_builds_the_owners_gate() {
    isolated("the_owners_command_builds_the_owners_gate", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            use crate::broker::send::{KeyEncoding, PayloadEncoding, SendPrepareRequest, SendStatus, SendTopic};
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-owner", &admin.url).await;
            let press = |payload: &str, key: &str, ack: Option<String>| {
                let request = SendPrepareRequest {
                    connection_id: "c-owner".into(),
                    topic: SendTopic { tenant: "public".into(), namespace: "default".into(), topic: "orders".into(), persistent: true },
                    payload: payload.into(),
                    payload_encoding: PayloadEncoding::Json,
                    key: None,
                    key_encoding: KeyEncoding::Utf8,
                    properties: vec![],
                    event_time_ms: None,
                };
                cmd::broker_send_prepare(request, Some(key.into()), ack)
            };
            let code = |answer: &cmd::SendPrepareResponse| answer.error.as_ref().map(|error| error.code.clone());
            let warned = press(r#"{"at":"<HH:mm>"}"#, "owner-warn", None).await.unwrap();
            assert_eq!((warned.status, code(&warned).as_deref()), (SendStatus::Rejected, Some("SEND_CHECK_WARNINGS")), "{warned:?}");
            let went = press(r#"{"at":"<HH:mm>"}"#, "owner-warn", warned.check.unwrap().ack_digest).await.unwrap();
            assert_eq!(went.status, SendStatus::AwaitingConfirmation, "{:?}", went.error);
            let blocked = press(r#"{"id":"<新 UUID>"}"#, "owner-block", None).await.unwrap();
            assert_eq!(code(&blocked).as_deref(), Some("SEND_CHECK_BLOCKED"), "{blocked:?}");
            let admitted = press(r#"{"id":"<新 UUID>"}"#, "owner-block", blocked.check.unwrap().ack_digest).await.unwrap();
            assert_eq!(admitted.status, SendStatus::AwaitingConfirmation, "{:?}", admitted.error);
            let conn = crate::db::open_product_db_shared().unwrap();
            let row = crate::broker::send_ledger::get_row(&conn, "owner-block", crate::ai_bridge::store::now_ms()).unwrap().unwrap();
            assert!(row.check.as_ref().is_some_and(|check| check.as_is), "{row:?}");
        });
    });
}

// --- Penguin's check, as the AI gets it ------------------------------------------------------------

#[test]
fn broker_prepare_answers_the_check_to_the_ai() {
    isolated("broker_prepare_answers_the_check_to_the_ai", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-check", &admin.url).await;
            let reads = admin.requests().len();
            // The incident's message, with neutral field names.
            let body = r#"{"id":"<新 UUID>","time":"<当前 UTC 时间，ISO 8601>","ref":"r-<当前毫秒时间戳>","amount":12}"#;
            let answer = ok("broker_send_prepare", call("broker_send_prepare", send_args("c-check", "check-1", body, "json")).await);
            assert_eq!((answer["status"].as_str(), answer["error"]["code"].as_str()), (Some("rejected"), Some("SEND_CHECK_BLOCKED")), "{answer}");
            let places: Vec<&str> = answer["check"]["blocking"].as_array().unwrap().iter().map(|f| f["at"]["pointer"].as_str().unwrap()).collect();
            assert_eq!(places, ["/id", "/ref", "/time"], "{answer}");
            assert_eq!(answer["check"]["blocking"][0], json!({ "rule": "placeholder.wholeAngle", "at": { "in": "body", "pointer": "/id" }, "found": "<新 UUID>" }));
            assert_eq!(answer["check"]["notes"], json!(["noContract"]));
            assert_eq!(answer["next"], "Nothing was frozen. Fix the fields in check.blocking and prepare again; Penguin never fills a placeholder. Only the owner can send it as it is.");
            // The owner's go-on digest is of no use to the AI, and is not in its answer.
            assert!(!answer.to_string().contains("ackDigest"), "{answer}");
            // Nothing kept, nothing read: no token, no frozen bytes, no Admin request.
            assert!(!super::broker::prepared().lock().unwrap().contains_key("check-1"));
            assert!(cmd::send_card_text("check-1").is_none());
            assert_eq!(admin.requests().len(), reads, "refused before any Admin read");
            // Nor can the AI hand Penguin a go-on: the tool takes no such argument.
            let mut args = send_args("c-check", "check-2", body, "json");
            args["ownerAck"] = json!("0".repeat(64));
            assert_eq!(call("broker_send_prepare", args).await.unwrap_err().code, "INVALID_ARGS");
        });
    });
}

#[test]
fn the_card_lists_findings_above_the_body() {
    isolated("the_card_lists_findings_above_the_body", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let admin = orders_admin().await;
            set_all(Perm::Allow);
            save_sending_connection("c-warn", &admin.url).await;
            // A warning on a field far past the dialog's 64 KiB.
            let body = format!(r#"{{"filler":"{}","later":"<HH:mm>"}}"#, "x".repeat(100 * 1024));
            let answer = frozen(send_args("c-warn", "warn-1", &body, "json")).await;
            assert_eq!(answer["check"]["warnings"][0]["at"]["pointer"], "/later", "{answer}");
            assert_eq!(answer["next"], "Frozen; the owner sees these warnings on the confirm card. To fix them, cancel this one (broker_send_cancel) and prepare the fixed message under a new idempotencyKey; otherwise call broker_send_execute.");
            assert!(!answer.to_string().contains("ackDigest"), "{answer}");
            let shown = presenter(false);
            assert_eq!(call("broker_send_execute", json!({ "requestId": "warn-1" })).await.unwrap_err().code, "CONFIRM_REJECTED");
            let text = card(&shown, 0);
            // The warning shows above the body; the body is cut before the field it names.
            let (above, below) = text.split_once("—— 讯息内容 ——\n").unwrap();
            assert!(above.ends_with("\n—— Penguin 的提醒 ——\n像一个尖括号占位字 · /later · <HH:mm>\n"), "{above}");
            let tail: String = below.chars().skip(below.chars().count().saturating_sub(40)).collect();
            assert!(!below.contains("later") && below.ends_with(&format!("（只显示前 63 KiB，共 {} KiB）", body.len().div_ceil(1024))), "{tail}");
            // The card is the preview exactly as before (the audit's shape); the plain view sits beside it.
            let card_now = crate::ai_bridge::ConfirmSummary { payload_preview: cmd::send_card_text("warn-1").unwrap(), ..Default::default() }.cleaned().payload_preview;
            assert_eq!(text, card_now);
            let words = shown.shown.lock().unwrap()[0].summary.readable.clone().expect("a Pulsar send is worded");
            assert!(words.headline.zh.starts_with("往 Pulsar topic ") && words.headline.zh.ends_with(" 发 1 条消息"), "{:?}", words.headline);
            assert!(words.warnings.iter().any(|w| w.level == crate::ai_bridge::readable::Level::Warn && w.text.zh == "像一个尖括号占位字：消息内容里的 later，现在是「<HH:mm>」" && w.text.en == "Looks like an angle-bracket placeholder: later in the body, now “<HH:mm>”"), "{:?}", words.warnings);
            // Every send is red: once sent it cannot be taken back.
            assert!(words.warnings.iter().any(|w| w.level == crate::ai_bridge::readable::Level::Danger && w.text.zh.starts_with("发出去撤不回")));
            let rows: Vec<_> = words.sections.iter().flat_map(|s| s.rows.clone()).collect();
            assert!(rows.iter().any(|r| r.raw_key.as_deref() == Some("connectionId") && r.value == crate::ai_bridge::readable::text("c-warn")));
            // The saved connection's name, as Penguin keeps it (no lookup).
            assert!(rows.iter().any(|r| r.source == crate::ai_bridge::readable::Source::Penguin && r.value == crate::ai_bridge::readable::text("AI test")));
            let shown_body = rows.iter().find(|r| r.raw_key.as_deref() == Some("payload")).unwrap();
            assert!(matches!(&shown_body.value, crate::ai_bridge::readable::ReadableValue::Code { text } if text.starts_with("{\"filler\":\"xxx")));
        });
    });
}

// --- against the local Pulsar ------------------------------------------------------------------

const LIVE_ADMIN: &str = "http://localhost:8080/admin/v2";
const LIVE_NAMESPACE: &str = "public/penguin-final-mcptools";

/// Removes the test namespace (and its topics) however the test ends.
struct LiveNamespace;

impl Drop for LiveNamespace {
    fn drop(&mut self) {
        let _ = std::process::Command::new("curl")
            .args(["-s", "-X", "DELETE", &format!("{LIVE_ADMIN}/persistent/{LIVE_NAMESPACE}/orders?force=true")])
            .output();
        let _ = std::process::Command::new("curl").args(["-s", "-X", "DELETE", &format!("{LIVE_ADMIN}/namespaces/{LIVE_NAMESPACE}")]).output();
    }
}

async fn read_until(cursor: &str, marker: &str) -> Vec<Value> {
    let mut seen = Vec::new();
    let mut from = 0;
    for _ in 0..100 {
        let page = crate::ai_bridge::streams::read(cursor, from, 100).unwrap();
        from = page.next;
        let found = page.items.iter().any(|f| f["event"] == "message" && f.to_string().contains(marker));
        seen.extend(page.items);
        if found {
            return seen;
        }
        tokio::time::sleep(Duration::from_millis(200)).await;
    }
    panic!("no message frame with {marker}: {seen:?}");
}

#[test]
#[ignore = "needs the local Pulsar; creates and deletes public/penguin-final-mcptools"]
fn broker_tools_against_local_pulsar() {
    isolated("broker_tools_against_local_pulsar", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let _cleanup = LiveNamespace;
            let http = reqwest::Client::new();
            let created = http.put(format!("{LIVE_ADMIN}/namespaces/{LIVE_NAMESPACE}")).send().await.unwrap();
            assert!(created.status().is_success() || created.status().as_u16() == 409, "{}", created.status());
            set_all(Perm::Allow);
            let conn = permissions_conn();
            permissions::set(&conn, &super::broker::SEND, None, None, Some(Perm::Ask)).unwrap();
            let shown = presenter(true);

            let mut draft = connection("c-live");
            draft["adminUrl"] = json!("http://localhost:8080");
            draft["brokerUrl"] = json!("pulsar://localhost:6650");
            draft["timeoutMs"] = json!(10000);
            draft["produceNamespaceAllowlist"] = json!([LIVE_NAMESPACE]);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
            let created = ok("broker_create_topic", call("broker_create_topic", json!({ "connectionId": "c-live", "request": { "tenant": "public", "namespace": "penguin-final-mcptools", "name": "orders", "persistent": true, "partitions": 0 } })).await);
            assert!(created["error"].is_null(), "{created}");
            let names = ok("broker_list_topic_names", call("broker_list_topic_names", json!({ "connectionId": "c-live", "tenant": "public", "namespace": "penguin-final-mcptools" })).await);
            assert!(names.to_string().contains("orders"), "{names}");

            let session = ok("broker_begin_topic_session", call("broker_begin_topic_session", json!({ "connectionId": "c-live" })).await)["sessionId"].as_str().unwrap().to_string();
            let open = json!({ "connectionId": "c-live", "sessionId": session, "tenant": "public", "namespace": "penguin-final-mcptools", "topic": "orders", "persistent": true });
            let mut opened = ok("broker_open_topic", call("broker_open_topic", open.clone()).await);
            if opened["data"]["state"] == "confirmRequired" {
                opened = ok("broker_open_idle_topic", call("broker_open_idle_topic", open.clone()).await);
            }
            assert_eq!(opened["data"]["state"], "opened", "{opened}");

            let topic = format!("persistent://{LIVE_NAMESPACE}/orders");
            let live = ok("broker_live_open", call("broker_live_open", json!({ "connectionId": "c-live", "sessionId": session, "topic": topic })).await);
            let cursor = live["cursor"].as_str().unwrap().to_string();

            let send = json!({ "connectionId": "c-live", "topic": { "tenant": "public", "namespace": "penguin-final-mcptools", "topic": "orders", "persistent": true }, "payload": "{\"marker\":\"mcp-tools-live-1\"}", "payloadEncoding": "json", "idempotencyKey": "mcp-tools-live-k1" });
            let prepared = ok("broker_send_prepare", call("broker_send_prepare", send.clone()).await);
            assert_eq!(prepared["status"], "awaitingConfirmation", "{prepared}");
            assert!(prepared["confirmationToken"].is_null(), "the token stays in the app");
            let sent = ok("broker_send_execute", call("broker_send_execute", json!({ "requestId": "mcp-tools-live-k1" })).await);
            assert_eq!(sent["status"], "accepted", "{sent}");
            let asked = shown.shown.lock().unwrap().last().cloned().unwrap();
            assert!(asked.summary.target.contains(&topic) && asked.capability == "broker.send", "{asked:?}");

            let frames = read_until(&cursor, "mcp-tools-live-1").await;
            assert_eq!(frames[0]["event"], "opened", "{frames:?}");

            // The owner's Broker page is open on the same connection; a one-call tail reads the message and ends
            // neither the page's session nor the AI's (whose live view keeps running).
            let registry = crate::broker::topic_session::TopicSessionRegistry::global();
            let page = crate::broker::commands::broker_begin_topic_session("c-live".into()).await.unwrap();
            let tail = ok("broker_topic_tail", call("broker_topic_tail", json!({ "connectionId": "c-live", "tenant": "public", "namespace": "penguin-final-mcptools", "topic": "orders", "persistent": true, "count": 1 })).await);
            assert_eq!((tail["opened"].clone(), tail["sessionId"].clone()), (json!(true), Value::Null), "{tail}");
            assert!(tail["entries"].to_string().contains("mcp-tools-live-1"), "{tail}");
            assert!(registry.connection_of(&page).is_some() && registry.connection_of(&session).is_some(), "no session of the owner or the AI ended");
            assert_eq!(registry.opened(&session), std::slice::from_ref(&topic), "the AI's opened topic is still open");

            // The same idempotency key answers the same send: nothing new to execute.
            let again = ok("broker_send_prepare", call("broker_send_prepare", send).await);
            assert!(!again["replay"].is_null(), "{again}");
            assert_eq!(call("broker_send_execute", json!({ "requestId": "mcp-tools-live-k1" })).await.unwrap_err().code, "NOT_PREPARED");
            assert_eq!(ok("broker_get_send", call("broker_get_send", json!({ "requestId": "mcp-tools-live-k1" })).await)["state"], "ACKED");

            assert_eq!(ok("broker_live_close", call("broker_live_close", json!({ "cursor": cursor })).await)["closed"], true);
            // The live reader leaves no subscription behind.
            let mut subs = Value::Null;
            for _ in 0..50 {
                tokio::time::sleep(Duration::from_millis(200)).await;
                let stats: Value = http.get(format!("{LIVE_ADMIN}/persistent/{LIVE_NAMESPACE}/orders/stats")).send().await.unwrap().json().await.unwrap();
                subs = stats["subscriptions"].clone();
                if subs.as_object().is_some_and(|s| s.is_empty()) {
                    break;
                }
            }
            assert_eq!(subs, json!({}), "no subscription after close");
            crate::broker::commands::broker_delete_connection("c-live".into()).await.unwrap();
        });
    });
}

const QUEUE_NAMESPACE: &str = "public/penguin-final-queuetools";

/// Removes the queue test's namespace however the test ends.
struct QueueNamespace;

impl Drop for QueueNamespace {
    fn drop(&mut self) {
        let _ = std::process::Command::new("curl")
            .args(["-s", "-X", "DELETE", &format!("{LIVE_ADMIN}/persistent/{QUEUE_NAMESPACE}/orders/partitions?force=true")])
            .output();
        let _ = std::process::Command::new("curl").args(["-s", "-X", "DELETE", &format!("{LIVE_ADMIN}/namespaces/{QUEUE_NAMESPACE}")]).output();
    }
}

#[test]
#[ignore = "needs the local Pulsar; creates and deletes public/penguin-final-queuetools"]
fn broker_queue_tools_against_local_pulsar() {
    isolated("broker_queue_tools_against_local_pulsar", || {
        setup();
        let rt = tokio::runtime::Builder::new_multi_thread().enable_all().build().unwrap();
        rt.block_on(async {
            let _cleanup = QueueNamespace;
            let http = reqwest::Client::new();
            let made = http.put(format!("{LIVE_ADMIN}/namespaces/{QUEUE_NAMESPACE}")).send().await.unwrap().status();
            assert!(made.is_success() || made.as_u16() == 409, "{made}");
            let created = http.put(format!("{LIVE_ADMIN}/persistent/{QUEUE_NAMESPACE}/orders/partitions")).header("Content-Type", "application/json").body("3").send().await.unwrap();
            assert!(created.status().is_success(), "{}", created.status());
            // A subscription that reads nothing until the test moves its cursor (admin skip_all, scratch namespace only).
            assert!(http.put(format!("{LIVE_ADMIN}/persistent/{QUEUE_NAMESPACE}/orders/subscription/audit-sink")).send().await.unwrap().status().is_success());
            set_all(Perm::Allow);
            // Every send asks, Allow or not.
            presenter(true);
            let mut draft = connection("c-queue");
            draft["adminUrl"] = json!("http://localhost:8080");
            draft["brokerUrl"] = json!("pulsar://localhost:6650");
            draft["timeoutMs"] = json!(10000);
            draft["produceNamespaceAllowlist"] = json!([QUEUE_NAMESPACE]);
            ok("broker_save_connection", call("broker_save_connection", json!({ "connection": draft })).await);
            let topic = json!({ "connectionId": "c-queue", "tenant": "public", "namespace": "penguin-final-queuetools", "topic": "orders", "persistent": true });

            // A partitioned topic nobody loaded may ask before opening; the tool says so and reads nothing.
            let first = ok("broker_queue_snapshot", call("broker_queue_snapshot", topic.clone()).await);
            let session = if first["opened"] == false {
                let session = ok("broker_begin_topic_session", call("broker_begin_topic_session", json!({ "connectionId": "c-queue" })).await)["sessionId"].as_str().unwrap().to_string();
                let mut open = topic.clone();
                open["sessionId"] = json!(session);
                assert_eq!(ok("broker_open_idle_topic", call("broker_open_idle_topic", open).await)["data"]["state"], "opened");
                Some(session)
            } else {
                None
            };
            let mut args = topic.clone();
            if let Some(session) = &session {
                args["sessionId"] = json!(session);
            }

            let send = json!({ "connectionId": "c-queue", "topic": { "tenant": "public", "namespace": "penguin-final-queuetools", "topic": "orders", "persistent": true }, "payload": "{\"marker\":\"queue-1\"}", "payloadEncoding": "json", "idempotencyKey": "queue-tools-k1" });
            assert_eq!(ok("broker_send_prepare", call("broker_send_prepare", send).await)["status"], "awaitingConfirmation");
            let sent = ok("broker_send_execute", call("broker_send_execute", json!({ "requestId": "queue-tools-k1" })).await);
            assert_eq!(sent["status"], "accepted", "{sent}");
            let message_id = sent["messageId"].as_str().unwrap().to_string();
            let partition = sent["partition"].as_u64().unwrap();

            let mut snap_args = args.clone();
            snap_args["cursors"] = json!(true);
            let snap = ok("broker_queue_snapshot", call("broker_queue_snapshot", snap_args).await);
            let data = &snap["snapshot"]["data"];
            assert_eq!(data["partitions"].as_array().unwrap().len(), 3, "{snap}");
            assert_eq!(data["cursors"], "read", "{snap}");
            let lane = &data["partitions"][partition as usize];
            assert_eq!(lane["subscriptions"][0]["msgBacklog"], 1, "{snap}");
            assert!(!snap["note"].is_null());

            let mut progress_args = args.clone();
            progress_args["messages"] = json!([{ "messageId": message_id, "partition": partition }]);
            let waiting = ok("broker_message_progress", call("broker_message_progress", progress_args.clone()).await);
            let sub = &waiting["progress"][0]["subscriptions"][0];
            assert_eq!((sub["subscription"].clone(), sub["state"].clone(), sub["proven"].clone()), (json!("audit-sink"), json!("waiting"), json!(false)), "{waiting}");
            // The opened answer carries Penguin's own receipt of the send as well.
            assert_eq!((waiting["opened"].clone(), waiting["receipts"][0]["requestId"].clone(), waiting["receipts"][0]["state"].clone()), (json!(true), json!("queue-tools-k1"), json!("ACKED")), "{waiting}");
            assert_eq!(waiting["receipts"][0]["messageId"], json!(message_id), "{waiting}");

            let skipped = http.post(format!("{LIVE_ADMIN}/persistent/{QUEUE_NAMESPACE}/orders-partition-{partition}/subscription/audit-sink/skip_all")).send().await.unwrap();
            assert!(skipped.status().is_success(), "{}", skipped.status());
            // A skip moves the acknowledged cursor past the message with no acknowledgement: passed, never a proven read,
            // although Penguin's read above saw the cursor still behind it.
            let passed = ok("broker_message_progress", call("broker_message_progress", progress_args).await);
            let sub = &passed["progress"][0]["subscriptions"][0];
            assert_eq!((sub["state"].clone(), sub["proven"].clone()), (json!("passed"), json!(false)), "{passed}");
            crate::broker::commands::broker_delete_connection("c-queue".into()).await.unwrap();
        });
    });
}

fn permissions_conn() -> rusqlite::Connection {
    store::open().unwrap()
}
