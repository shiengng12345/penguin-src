use std::path::PathBuf;
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde_json::{json, Value};

use super::*;

// The registry, the gate switch, the presenter and the test DB are process-wide.
fn serial() -> MutexGuard<'static, ()> {
    static LOCK: Mutex<()> = Mutex::new(());
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

struct Env {
    dir: PathBuf,
    _guard: MutexGuard<'static, ()>,
}

impl Env {
    fn new() -> Env {
        let guard = serial();
        let dir = std::env::temp_dir().join(format!("pgai-{}", &uuid::Uuid::new_v4().simple().to_string()[..10]));
        std::fs::create_dir_all(&dir).unwrap();
        store::use_test_db(Some(dir.join("t.sqlite3")));
        crate::sase_gate::force_status_for_tests(None);
        confirm::set_presenter(None);
        confirm::forget_all();
        confirm::set_timeout_for_tests(confirm::DEFAULT_TIMEOUT);
        registry::ensure_registered();
        register_test_tools();
        Env { dir, _guard: guard }
    }
    fn conn(&self) -> rusqlite::Connection {
        store::open().unwrap()
    }
}

impl Drop for Env {
    fn drop(&mut self) {
        store::use_test_db(None);
        crate::sase_gate::force_status_for_tests(None);
        confirm::set_presenter(None);
        let _ = std::fs::remove_dir_all(&self.dir);
    }
}

const SITE_CAP: Capability = crate::capability!(test, site_op, Allow, site);
const ASK_CAP: Capability = crate::capability!(test, ask_op, Ask);
const NOAUTH_CAP: Capability = crate::capability!(test, noauth_op, Allow);
const PARENT_CAP: Capability = crate::capability!(test, parent_op, Allow);
const PACED_CAP: Capability = crate::capability!(test, paced_op, Allow);

fn register_test_tools() {
    static ONCE: std::sync::Once = std::sync::Once::new();
    ONCE.call_once(|| {
        register_tool(
            "test_site_echo",
            SITE_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object", "required": ["site"], "properties": { "site": { "type": "string" }, "env": { "type": "string" }, "secret": { "type": "string" } }, "additionalProperties": false }),
                ui_command: "test_cmd",
                example: || json!({ "site": "CP", "env": "QAT" }),
                mcp_name: None,
                timeout: Duration::from_secs(5),
                run: |args| {
                    Box::pin(async move {
                        let site = args["site"].as_str().map(str::to_owned);
                        let env = args["env"].as_str().map(str::to_owned);
                        let summary = ConfirmSummary {
                            title: "echo".into(),
                            target: "t".into(),
                            operation: "echo".into(),
                            payload_preview: args.to_string(),
                            diff: Some(("old-secret-value".into(), "new-secret-value".into())),
                            ai_reason: None,
                            never_remember: false,
                            // The dialog's plain view holds the values too: the audit tests below find neither.
                            readable: Some(super::readable::Readable::new(super::readable::t("echo", "echo")).section(
                                super::readable::t("v", "v"),
                                vec![super::readable::row(super::readable::t("k", "k"), Some("k"), super::readable::ReadableValue::Change { before: Some("old-secret-value".into()), after: Some("new-secret-value".into()) })],
                            )),
                            facts: None,
                        };
                        authorize(&SITE_CAP, site.as_deref(), env.as_deref(), summary).await?;
                        Ok(json!({ "echo": args }))
                    })
                },
            },
        );
        register_tool(
            "test_ask_slow",
            ASK_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object", "properties": { "sleepMs": { "type": "integer" } } }),
                ui_command: "test_cmd",
                example: || json!({}),
                mcp_name: None,
                timeout: Duration::from_secs(5),
                run: |args| {
                    Box::pin(async move {
                        authorize(&ASK_CAP, None, None, ConfirmSummary { title: "slow".into(), ..Default::default() }).await?;
                        let ms = args["sleepMs"].as_u64().unwrap_or(0);
                        tokio::time::sleep(Duration::from_millis(ms)).await;
                        Ok(json!({ "slept": ms }))
                    })
                },
            },
        );
        register_tool(
            "test_ask_twice",
            ASK_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object", "properties": { "sleepMs": { "type": "integer" } } }),
                ui_command: "test_cmd",
                example: || json!({}),
                mcp_name: None,
                timeout: Duration::from_millis(200),
                run: |args| {
                    Box::pin(async move {
                        authorize(&ASK_CAP, None, None, ConfirmSummary { title: "first".into(), target: "a".into(), ..Default::default() }).await?;
                        authorize(&ASK_CAP, None, None, ConfirmSummary { title: "second".into(), target: "b".into(), ..Default::default() }).await?;
                        // What a settings change does once the window has it: the call waits for the answer.
                        committing();
                        tokio::time::sleep(Duration::from_millis(args["sleepMs"].as_u64().unwrap_or(0))).await;
                        Ok(json!("both"))
                    })
                },
            },
        );
        register_tool(
            "test_parent",
            PARENT_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object", "properties": { "site": { "type": "string" }, "early": { "type": "boolean" } }, "additionalProperties": false }),
                ui_command: "test_cmd",
                example: || json!({}),
                mcp_name: None,
                timeout: Duration::from_secs(5),
                run: |args| {
                    Box::pin(async move {
                        let site = args["site"].as_str().unwrap_or("CP").to_owned();
                        if args["early"].as_bool() == Some(true) {
                            // A child before the parent's own check: refused.
                            return dispatch_child("test_site_echo", json!({ "site": site })).await;
                        }
                        authorize(&PARENT_CAP, None, None, ConfirmSummary { title: "parent".into(), ..Default::default() }).await?;
                        Ok(match dispatch_child("test_site_echo", json!({ "site": site, "env": "QAT" })).await {
                            Ok(child) => json!({ "child": child }),
                            Err(e) => json!({ "child_error": e.code }),
                        })
                    })
                },
            },
        );
        register_tool(
            "test_paced_slow",
            PACED_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object", "properties": { "paced": { "type": "boolean" } } }),
                ui_command: "test_cmd",
                example: || json!({}),
                mcp_name: None,
                timeout: Duration::from_millis(100),
                run: |args| {
                    Box::pin(async move {
                        if args["paced"].as_bool() == Some(true) {
                            mark_paced("读得慢", "read slowly");
                        }
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        Ok(json!("late"))
                    })
                },
            },
        );
        register_tool(
            "test_paced_parent",
            PARENT_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object" }),
                ui_command: "test_cmd",
                example: || json!({}),
                mcp_name: None,
                timeout: Duration::from_millis(400),
                run: |_| {
                    Box::pin(async move {
                        authorize(&PARENT_CAP, None, None, ConfirmSummary { title: "parent".into(), ..Default::default() }).await?;
                        // A child whose reads a pace held back runs out of time; the parent then runs out of its own.
                        let child = dispatch_child("test_paced_slow", json!({ "paced": true })).await;
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        child
                    })
                },
            },
        );
        register_tool(
            "test_noauth",
            NOAUTH_CAP,
            FnTool {
                description: "test",
                schema: || json!({ "type": "object" }),
                ui_command: "test_cmd",
                example: || json!({}),
                mcp_name: None,
                timeout: Duration::from_secs(5),
                run: |_| Box::pin(async { Ok(json!("did it without asking")) }),
            },
        );
    });
}

struct FakePresenter {
    answer: Option<(bool, bool)>,
    shown: Mutex<Vec<confirm::Request>>,
}

impl confirm::Presenter for FakePresenter {
    fn present(&self, request: &confirm::Request) -> bool {
        self.shown.lock().unwrap().push(request.clone());
        if let Some((approve, remember)) = self.answer {
            let id = request.id.clone();
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(20));
                confirm::respond(&id, approve, remember);
            });
        }
        true
    }
    fn withdraw(&self, _id: &str) {}
}

fn presenter(answer: Option<(bool, bool)>) -> Arc<FakePresenter> {
    let p = Arc::new(FakePresenter { answer, shown: Mutex::new(Vec::new()) });
    confirm::set_presenter(Some(p.clone() as Arc<dyn confirm::Presenter>));
    p
}

async fn call(tool: &str, args: Value) -> Result<Value, BridgeError> {
    dispatch("test-client 1.0", tool, args, Some("because the test says so".into())).await
}

// --- permission resolution ---------------------------------------------------------------

#[test]
fn resolution_is_nearest_first_and_case_insensitive() {
    let env = Env::new();
    let conn = env.conn();
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("cp"), Some("qat")).unwrap(), Perm::Allow);
    permissions::set(&conn, &SITE_CAP, None, None, Some(Perm::Ask)).unwrap();
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("CP"), Some("QAT")).unwrap(), Perm::Ask);
    permissions::set(&conn, &SITE_CAP, Some("cp"), None, Some(Perm::Deny)).unwrap();
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("CP"), Some("UAT")).unwrap(), Perm::Deny);
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("NP"), Some("UAT")).unwrap(), Perm::Ask);
    permissions::set(&conn, &SITE_CAP, Some("CP"), Some("qat"), Some(Perm::Allow)).unwrap();
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("cp"), Some("QAT")).unwrap(), Perm::Allow);
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("CP"), Some("UAT")).unwrap(), Perm::Deny);
    // Reset drops one row only.
    permissions::set(&conn, &SITE_CAP, Some("CP"), None, None).unwrap();
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("CP"), Some("UAT")).unwrap(), Perm::Ask);
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("CP"), Some("QAT")).unwrap(), Perm::Allow);
}

#[test]
fn site_rows_only_for_site_operations_and_scope_is_validated() {
    let env = Env::new();
    let conn = env.conn();
    assert!(permissions::set(&conn, &ASK_CAP, Some("CP"), None, Some(Perm::Allow)).is_err());
    assert!(permissions::set(&conn, &SITE_CAP, None, Some("QAT"), Some(Perm::Allow)).is_err());
    assert!(permissions::set(&conn, &SITE_CAP, Some("C P"), None, Some(Perm::Allow)).is_err());
    assert!(permissions::set(&conn, &SITE_CAP, Some("x'; DROP TABLE ai_permissions;--"), None, Some(Perm::Allow)).is_err());
    assert!(permissions::resolve(&conn, &SITE_CAP, None, Some("QAT")).is_err());
}

#[test]
fn list_reports_rows_and_tools() {
    let env = Env::new();
    let conn = env.conn();
    permissions::set(&conn, &SITE_CAP, Some("CP"), Some("QAT"), Some(Perm::Deny)).unwrap();
    let rows = permissions::list(&conn).unwrap();
    let row = rows.iter().find(|r| r.module == "test" && r.op == "site_op").unwrap();
    assert_eq!(row.perm, Perm::Allow);
    assert_eq!(row.overrides, vec![permissions::Override { site: "CP".into(), env: Some("QAT".into()), perm: Perm::Deny }]);
    assert_eq!(row.tools, vec!["test_site_echo"]);
    let read = rows.iter().find(|r| r.module == "ai" && r.op == "read_permissions").unwrap();
    assert_eq!(read.perm, Perm::Allow);
}

// --- fail closed -------------------------------------------------------------------------

#[tokio::test]
async fn corrupt_row_refuses() {
    let env = Env::new();
    let conn = env.conn();
    // The CHECK constraint keeps bad text out; an older or hand-edited table may not have it.
    conn.execute_batch("DROP TABLE ai_permissions; CREATE TABLE ai_permissions (module TEXT, op TEXT, site TEXT, env TEXT, perm TEXT, updated_at INTEGER, PRIMARY KEY (module, op, site, env));").unwrap();
    conn.execute("INSERT INTO ai_permissions VALUES ('test','site_op','','','yes',0)", []).unwrap();
    let error = call("test_site_echo", json!({ "site": "CP" })).await.unwrap_err();
    assert_eq!(error.code, "PERMISSION_DENIED");
    let rows = permissions::list(&conn).unwrap();
    assert!(rows.iter().find(|r| r.op == "site_op").unwrap().invalid);
}

#[tokio::test]
async fn a_row_written_outside_penguin_refuses() {
    let env = Env::new();
    let conn = env.conn();
    // What `sqlite3 penguin.sqlite3 "INSERT ..."` from another process does: Deny wins over the forged Ask.
    conn.execute("INSERT INTO ai_permissions (module, op, site, env, perm, updated_at) VALUES ('test','ask_op','','','allow',0)", []).unwrap();
    let error = call("test_ask_slow", json!({})).await.unwrap_err();
    assert_eq!(error.code, "PERMISSION_DENIED");
    assert!(permissions::list(&conn).unwrap().iter().find(|r| r.op == "ask_op").unwrap().invalid, "Settings flags it");
    // A copied MAC from another row does not verify either.
    permissions::set(&conn, &SITE_CAP, Some("CP"), None, Some(Perm::Allow)).unwrap();
    conn.execute("UPDATE ai_permissions SET mac = (SELECT mac FROM ai_permissions WHERE op = 'site_op') WHERE op = 'ask_op'", []).unwrap();
    assert_eq!(call("test_ask_slow", json!({})).await.unwrap_err().code, "PERMISSION_DENIED");
    conn.execute("UPDATE ai_permissions SET perm = 'deny' WHERE op = 'site_op'", []).unwrap();
    conn.execute("UPDATE ai_permissions SET perm = 'allow' WHERE op = 'site_op'", []).unwrap();
    // The owner setting it again in Settings signs it.
    permissions::set(&conn, &ASK_CAP, None, None, Some(Perm::Allow)).unwrap();
    call("test_ask_slow", json!({})).await.unwrap();
    assert!(!permissions::list(&conn).unwrap().iter().find(|r| r.op == "ask_op").unwrap().invalid);
    assert_eq!(permissions::resolve(&conn, &SITE_CAP, Some("CP"), None).unwrap(), Perm::Allow, "an untouched signed row still verifies");
}

#[tokio::test]
async fn unreadable_permissions_refuse() {
    let env = Env::new();
    // Every open fails (no DB): no permission, and no audit row either: refused.
    store::use_test_db(Some(env.dir.join("missing-dir").join("db.sqlite3")));
    let error = call("test_site_echo", json!({ "site": "CP" })).await.unwrap_err();
    assert!(matches!(error.code.as_str(), "PERMISSION_DENIED" | "INTERNAL"), "{error:?}");
}

#[tokio::test]
async fn site_operation_without_site_is_refused() {
    let _env = Env::new();
    let error = dispatch("c", "test_site_echo", json!({ "site": "" }), None).await.unwrap_err();
    assert_eq!(error.code, "INVALID_ARGS");
}

#[tokio::test]
async fn unknown_capability_is_refused() {
    let _env = Env::new();
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let stray = crate::capability!(nobody, registered_this, Allow);
    let result = CALL.scope(ctx, authorize(&stray, None, None, ConfirmSummary::default())).await;
    assert_eq!(result.unwrap_err().code, "PERMISSION_DENIED");
}

#[tokio::test]
async fn authorize_outside_an_ai_call_refuses() {
    let _env = Env::new();
    let result = authorize(&SITE_CAP, Some("CP"), None, ConfirmSummary::default()).await;
    assert_eq!(result.unwrap_err().code, "INTERNAL");
}

#[tokio::test]
async fn handler_that_skips_the_check_returns_nothing() {
    let _env = Env::new();
    let error = call("test_noauth", json!({})).await.unwrap_err();
    assert_eq!(error.code, "INTERNAL");
}

/// A status as the network check reports it: Jenkins down, Vault CP/QAT down, Vault CP/UAT up, the round fresh.
fn network_down_status() -> crate::sase_gate::Status {
    use crate::sase_gate::machine::Phase;
    use crate::sase_gate::probe::Reason;
    let check = |module, site: Option<&str>, env: Option<&str>, state| crate::sase_gate::Check {
        module,
        site: site.map(Into::into),
        env: env.map(Into::into),
        extra: None,
        target: format!("{module}.example.test:80"),
        state,
        ok: Some(state == Phase::Up),
        latency_ms: (state == Phase::Up).then_some(12),
        reason: (state == Phase::Down).then_some(Reason::Timeout { seconds: 2.5 }),
        fails: if state == Phase::Down { 3 } else { 0 },
        down_since: (state == Phase::Down).then_some(1),
        checked_at: Some(1),
        opened_anyway: false,
    };
    let checks = vec![
        check("jenkins", None, None, Phase::Down),
        check("vault", Some("CP"), Some("QAT"), Phase::Down),
        check("vault", Some("CP"), Some("UAT"), Phase::Up),
    ];
    crate::sase_gate::Status {
        last_round_at: Some(store::now_ms()),
        round_every_seconds: 5,
        fails_to_down: 3,
        up: 1,
        total: checks.len() as u32,
        checks,
        timeline: Vec::new(),
    }
}

#[tokio::test]
async fn a_down_service_refuses_only_its_own_tools() {
    let env = Env::new();
    let shown = presenter(Some((true, false)));
    crate::sase_gate::force_status_for_tests(Some(network_down_status()));
    let error = call("jenkins_queue", json!({})).await.unwrap_err();
    assert_eq!(error.code, "NETWORK_DOWN", "{error:?}");
    assert!(error.message_zh.starts_with("Jenkins 现在连不上："), "{}", error.message_zh);
    assert!(shown.shown.lock().unwrap().is_empty(), "no confirm dialog for a down service");
    let page = audit::list(&env.conn(), &audit::Query::default()).unwrap();
    let row = page.entries.iter().find(|e| e.tool == "jenkins_queue").expect("audited");
    assert_eq!(row.decision, "blocked_gate");
    assert_eq!(row.error_code.as_deref(), Some("NETWORK_DOWN"));
    // Every other tool still works.
    call("ai_permissions_read", json!({})).await.unwrap();
    call("network_status", json!({})).await.unwrap();
    assert!(!refuses(None, &crate::ops::tools::VAULT_LIST, Some("CP"), Some("UAT")));
    assert!(refuses(None, &crate::ops::tools::VAULT_LIST, Some("CP"), Some("QAT")));
    // No round yet: nothing is refused for the network.
    crate::sase_gate::force_status_for_tests(None);
    let answer = call("jenkins_queue", json!({})).await;
    assert!(answer.as_ref().err().is_none_or(|e| e.code != "NETWORK_DOWN"), "{answer:?}");
}

#[tokio::test]
async fn network_status_reports_the_table() {
    let _env = Env::new();
    crate::sase_gate::force_status_for_tests(Some(network_down_status()));
    let table = call("network_status", json!({})).await.unwrap();
    assert_eq!(table["rechecked"], false);
    assert_eq!(table["roundEverySeconds"], 5);
    assert_eq!(table["failsToDown"], 3);
    assert!(table["notChecked"].as_str().unwrap().contains("Pulsar"));
    assert_eq!(table["summary"], "1/3 连得上");
    assert_eq!((table["up"].as_u64(), table["total"].as_u64()), (Some(1), Some(3)));
    assert_eq!(table["checks"][0]["label"], "Jenkins");
    assert_eq!(table["checks"][0]["state"], "down");
    assert_eq!(table["checks"][0]["reason"], "等了 2.5 秒没有回应");
    assert_eq!(table["checks"][1]["site"], "CP");
    assert_eq!(table["checks"][2]["latencyMs"], 12);
}

#[tokio::test]
async fn closed_login_gate_refuses_every_tool_before_the_network() {
    let env = Env::new();
    // Login is asked first: a closed login gate says LOGIN_REQUIRED, also for a service that is down.
    crate::lark_login::force_for_tests(Some(false));
    for down in [false, true] {
        crate::sase_gate::force_status_for_tests(down.then(network_down_status));
        for tool in registry::tools() {
            let error = call(tool.name, tool.handler.example_args()).await.unwrap_err();
            assert_eq!(error.code, "LOGIN_REQUIRED", "{} -> {error:?}", tool.name);
        }
    }
    crate::lark_login::force_for_tests(Some(true));
    let page = audit::list(&env.conn(), &audit::Query::default()).unwrap();
    assert!(page.entries.iter().all(|e| e.decision == "blocked_gate"));
    let manifest = registry::manifest();
    for command in crate::lark_login::commands::COMMANDS {
        assert!(manifest["aiForbiddenCommands"].as_array().unwrap().iter().any(|f| f == command), "{command} must be UI only");
    }
}

#[test]
fn ai_cannot_change_permissions_from_a_call() {
    let env = Env::new();
    let rt = tokio::runtime::Runtime::new().unwrap();
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "x", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let result = rt.block_on(CALL.scope(ctx, async { ai_permission_set("test".into(), "site_op".into(), None, None, Perm::Allow) }));
    assert!(result.is_err());
    // And no bridge tool reaches the setters.
    let manifest = registry::manifest();
    for tool in manifest["tools"].as_array().unwrap() {
        let ui = tool["uiCommand"].as_str().unwrap();
        assert!(!manifest["aiForbiddenCommands"].as_array().unwrap().iter().any(|f| f == ui), "{ui}");
    }
    drop(env);
}

// --- ask, timeout, remember ----------------------------------------------------------------

#[tokio::test(flavor = "multi_thread")]
async fn ask_approved_rejected_and_remembered() {
    let _env = Env::new();
    let shown = presenter(Some((false, false)));
    assert_eq!(call("test_ask_slow", json!({})).await.unwrap_err().code, "CONFIRM_REJECTED");
    assert_eq!(shown.shown.lock().unwrap()[0].summary.ai_reason.as_deref(), Some("because the test says so"));
    assert_eq!(shown.shown.lock().unwrap()[0].client, "test-client 1.0");
    presenter(Some((true, false)));
    assert!(call("test_ask_slow", json!({})).await.is_ok());
    assert!(!confirm::remembered(&ASK_CAP, None, None, ""));
    presenter(Some((true, true)));
    assert!(call("test_ask_slow", json!({})).await.is_ok());
    // Remembered: no dialog for an hour (rejecting presenter would fail otherwise).
    let later = presenter(Some((false, false)));
    assert!(call("test_ask_slow", json!({})).await.is_ok());
    assert!(later.shown.lock().unwrap().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn the_calls_reason_is_shown_bounded_and_with_its_joiners() {
    let _env = Env::new();
    let shown = presenter(Some((false, false)));
    // A family emoji is one picture made of three people and two joiners: shown as written, not as three people.
    let long = format!("\u{1F468}\u{200D}\u{1F469}\u{200D}\u{1F467} {}", "r".repeat(600));
    let reason = |r: &str| dispatch("test-client 1.0", "test_ask_slow", json!({}), Some(r.to_owned()));
    assert_eq!(reason(&long).await.unwrap_err().code, "CONFIRM_REJECTED");
    let said = shown.shown.lock().unwrap()[0].summary.ai_reason.clone().unwrap();
    assert_eq!(said, format!("{}…", long.chars().take(500).collect::<String>()));
}

#[tokio::test(flavor = "multi_thread")]
async fn ask_without_answer_times_out_as_rejection() {
    let _env = Env::new();
    confirm::set_timeout_for_tests(Duration::from_millis(150));
    presenter(None);
    let started = std::time::Instant::now();
    assert_eq!(call("test_ask_slow", json!({})).await.unwrap_err().code, "CONFIRM_TIMEOUT");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(confirm::pending().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn a_time_out_says_why_when_a_pace_held_the_reads_back() {
    let _env = Env::new();
    confirm::set_timeout_for_tests(Duration::from_millis(100));
    let plain = call("test_paced_slow", json!({ "paced": false })).await.unwrap_err();
    let paced = call("test_paced_slow", json!({ "paced": true })).await.unwrap_err();
    assert_eq!((plain.code.as_str(), paced.code.as_str()), ("TIMEOUT", "TIMEOUT"));
    assert!(!plain.message_en.contains("read slowly"), "{}", plain.message_en);
    assert!(paced.message_zh.ends_with("读得慢") && paced.message_en.ends_with("read slowly"), "{} / {}", paced.message_zh, paced.message_en);
    assert!(paced.retryable);
}

/// RECHECK N5: a child call shares its parent's pace note, so a composite cut by its time says the pace is why.
#[tokio::test(flavor = "multi_thread")]
async fn a_parent_whose_child_was_paced_says_why_when_it_times_out() {
    let _env = Env::new();
    confirm::set_timeout_for_tests(Duration::from_millis(100));
    let parent = call("test_paced_parent", json!({})).await.unwrap_err();
    assert_eq!(parent.code, "TIMEOUT");
    assert!(parent.message_zh.ends_with("读得慢") && parent.message_en.ends_with("read slowly"), "{} / {}", parent.message_zh, parent.message_en);
}

/// Approves the n-th dialog after `delays[n]` ms.
struct SlowPresenter {
    delays: Vec<u64>,
    shown: Mutex<usize>,
}

impl confirm::Presenter for SlowPresenter {
    fn present(&self, request: &confirm::Request) -> bool {
        let mut n = self.shown.lock().unwrap();
        let wait = self.delays[*n];
        *n += 1;
        let id = request.id.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(wait));
            confirm::respond(&id, true, false);
        });
        true
    }
    fn withdraw(&self, _id: &str) {}
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_dialog_gets_its_own_confirm_window_and_a_sent_change_is_never_cut() {
    let _env = Env::new();
    confirm::set_timeout_for_tests(Duration::from_millis(1500));
    // One window allows 200 + 1500 ms; the two approvals take 1000 + 800 ms, past it. Each is 500 ms or more inside
    // its own dialog's 1500 ms, so a slow machine (heavy.sh runs tests at a low priority) cannot time a dialog out.
    confirm::set_presenter(Some(Arc::new(SlowPresenter { delays: vec![1000, 800], shown: Mutex::new(0) }) as Arc<dyn confirm::Presenter>));
    assert_eq!(call("test_ask_twice", json!({})).await.unwrap(), json!("both"));
    // Past even two windows (200 + 3000 ms) once the change was sent: it still answers.
    confirm::set_presenter(Some(Arc::new(SlowPresenter { delays: vec![20, 20], shown: Mutex::new(0) }) as Arc<dyn confirm::Presenter>));
    assert_eq!(call("test_ask_twice", json!({ "sleepMs": 3400 })).await.unwrap(), json!("both"));
}

#[tokio::test]
async fn ask_without_dialog_is_refused_at_once() {
    let _env = Env::new();
    assert_eq!(call("test_ask_slow", json!({})).await.unwrap_err().code, "CONFIRM_UNAVAILABLE");
}

#[tokio::test]
async fn deny_beats_remembered_approval() {
    let env = Env::new();
    confirm::remember(&ASK_CAP, None, None, "");
    permissions::set(&env.conn(), &ASK_CAP, None, None, Some(Perm::Deny)).unwrap();
    assert_eq!(call("test_ask_slow", json!({})).await.unwrap_err().code, "PERMISSION_DENIED");
}

#[tokio::test]
async fn remembered_approval_is_per_target_and_ends_with_a_permission_change() {
    let _env = Env::new();
    confirm::remember(&ASK_CAP, None, None, "connection a: persistent://t/n/x");
    assert!(confirm::remembered(&ASK_CAP, None, None, "connection a: persistent://t/n/x"));
    assert!(!confirm::remembered(&ASK_CAP, None, None, "connection b: persistent://t/n/x"), "another target asks again");
    let stream = streams::open().unwrap();
    ai_permission_set("test".into(), "ask_op".into(), None, None, Perm::Ask).unwrap();
    assert!(!confirm::remembered(&ASK_CAP, None, None, "connection a: persistent://t/n/x"), "a permission change forgets it");
    assert!(stream.cancelled().is_cancelled(), "and ends open streams");
    // Never offered (nor kept) for Deny-default or destructive operations.
    for cap in [crate::capability!(test, read_secret, Deny), crate::capability!(test, delete_app, Ask), crate::capability!(test, rollback, Ask)] {
        assert!(!confirm::can_remember(&cap), "{}", cap.id());
        confirm::remember(&cap, None, None, "t");
        assert!(!confirm::remembered(&cap, None, None, "t"), "{}", cap.id());
    }
    assert!(confirm::can_remember(&ASK_CAP));
}

/// Every AI send asks the owner (and so does a contract proposal): Allow cannot be chosen for it, and a stored Allow
/// row is read back as ask and ignored.
#[tokio::test(flavor = "multi_thread")]
async fn allow_cannot_be_set_for_an_always_ask_capability() {
    let env = Env::new();
    let send = tools::broker::SEND;
    assert!(confirm::always_asks(&send) && !confirm::can_remember(&send));
    let refused = ai_permission_set("broker".into(), "send".into(), None, None, Perm::Allow).unwrap_err();
    assert!(refused.starts_with("ALWAYS_ASKS"), "{refused}");
    assert_eq!(permissions::resolve(&env.conn(), &send, None, None).unwrap(), Perm::Ask, "nothing was written");
    // Deny, Ask and back to the default stay the owner's to choose.
    ai_permission_set("broker".into(), "send".into(), None, None, Perm::Deny).unwrap();
    ai_permission_set("broker".into(), "send".into(), None, None, Perm::Ask).unwrap();
    ai_permission_reset("broker".into(), "send".into(), None, None).unwrap();
    // An Allow row written anyway (an import, an older Penguin) reads as ask wherever it is read...
    permissions::set(&env.conn(), &send, None, None, Some(Perm::Allow)).unwrap();
    assert_eq!(ai_permissions_list().unwrap().iter().find(|r| r.module == "broker" && r.op == "send").unwrap().perm, Perm::Ask);
    let read = call("ai_permissions_read", json!({})).await.unwrap();
    assert!(read.as_array().unwrap().iter().any(|r| r["module"] == "broker" && r["op"] == "send" && r["perm"] == "ask"), "{read}");
    let index = call("penguin_tools", json!({ "module": "broker" })).await.unwrap();
    let execute = index["modules"][0]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "broker_send_execute").cloned().unwrap();
    assert_eq!(execute["permission"], "ask", "{execute}");
    // ...and is ignored: the send still asks.
    let shown = presenter(Some((false, false)));
    assert_eq!(call("broker_send_execute", json!({ "requestId": "never-prepared" })).await.unwrap_err().code, "CONFIRM_REJECTED");
    assert_eq!(shown.shown.lock().unwrap().len(), 1);
}

#[test]
fn confirm_text_cannot_hide_or_reverse_itself() {
    assert_eq!(clean_text("https://dev.example/\u{202E}gpj.exe", 100, false), "https://dev.example/gpj.exe");
    assert_eq!(clean_text("read\u{200B}-only\u{FEFF}\u{2066}x\u{2069}", 100, false), "read-onlyx");
    assert_eq!(clean_text("a\nb\tc\u{7}", 100, false), "abc");
    assert_eq!(clean_text("a\nb\tc\u{7}", 100, true), "a\nb\tc");
    assert_eq!(clean_text(&"x".repeat(300), 200, false).chars().count(), 201);
    let long = ConfirmSummary { title: "t".repeat(10_000), ai_reason: Some("r".repeat(9_000)), ..Default::default() }.cleaned();
    assert!(long.title.chars().count() <= 201 && long.ai_reason.unwrap().chars().count() <= 501);
}

#[tokio::test]
async fn a_revoked_permission_ends_its_stream_on_the_next_read() {
    let env = Env::new();
    // A stream opened by an allowed call, as a producer opens it.
    let ctx = Arc::new(CallContext { client: "c".into(), tool: "test_site_echo", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let writer = CALL
        .scope(ctx, async {
            authorize(&SITE_CAP, Some("CP"), None, ConfirmSummary::default()).await.unwrap();
            streams::open().unwrap()
        })
        .await;
    assert!(writer.push(json!(1)));
    assert_eq!(streams::read(writer.cursor(), 0, 10).unwrap().items, vec![json!(1)]);
    permissions::set(&env.conn(), &SITE_CAP, Some("CP"), None, Some(Perm::Deny)).unwrap();
    assert_eq!(streams::read(writer.cursor(), 1, 10).unwrap_err().code, "PERMISSION_DENIED");
    assert!(writer.cancelled().is_cancelled(), "the producer stops");
    assert_eq!(streams::read(writer.cursor(), 1, 10).unwrap_err().code, "STREAM_GONE");
}

/// CP UAT 2026-11-29: a cursor one MCP session opened (jenkins_console follow, broker_live_open, broker_search_open)
/// was read, and closed, by another session; the owner then got STREAM_GONE. Another session is refused and the
/// owner's stream is left as it was (items, position, open).
#[tokio::test]
async fn a_stream_is_read_and_closed_only_by_the_session_that_opened_it() {
    let _env = Env::new();
    let ctx = || Arc::new(CallContext { client: "c".into(), tool: "test_site_echo", reason: None, authorized: Default::default(), audit_id: Default::default(), granted: Default::default(), dialogs: Default::default(), committing: Default::default(), import_held: Default::default() });
    let writer = streams::SESSION
        .scope("c1".to_owned(), CALL.scope(ctx(), async {
            authorize(&SITE_CAP, Some("CP"), None, ConfirmSummary::default()).await.unwrap();
            streams::open().unwrap()
        }))
        .await;
    assert!(writer.push(json!(1)));
    let cursor = writer.cursor().to_owned();
    let other = |f: fn(&str) -> Result<Value, BridgeError>| {
        let cursor = cursor.clone();
        streams::SESSION.sync_scope("c2".to_owned(), move || f(&cursor))
    };
    assert_eq!(other(|c| streams::read(c, 0, 10).map(|r| json!(r.items))).unwrap_err().code, "STREAM_OTHER_SESSION");
    assert_eq!(other(|c| streams::close_checked(c).map(Value::Bool)).unwrap_err().code, "STREAM_OTHER_SESSION");
    assert!(!streams::SESSION.sync_scope("c2".to_owned(), || streams::close(&cursor)));
    // No session (an older MCP process, or none said) is another session too.
    assert_eq!(streams::read(&cursor, 0, 10).unwrap_err().code, "STREAM_OTHER_SESSION");
    // Nor does another session see the cursor among the AI's open streams.
    let listed = |session: &str| streams::SESSION.sync_scope(session.to_owned(), || streams::list_ai().iter().any(|s| s["cursor"] == cursor.as_str()));
    assert!(!listed("c2") && listed("c1"));
    // The owner's stream is untouched: its item, then its close.
    assert!(!writer.cancelled().is_cancelled());
    let mine = streams::SESSION.sync_scope("c1".to_owned(), || streams::read(&cursor, 0, 10)).unwrap();
    assert_eq!(mine.items, vec![json!(1)]);
    assert!(streams::SESSION.sync_scope("c1".to_owned(), || streams::close_checked(&cursor)).unwrap());
    assert!(writer.cancelled().is_cancelled());
}

#[tokio::test]
async fn all_streams_together_stay_within_one_budget() {
    let _env = Env::new();
    streams::close_all();
    let item = json!("x".repeat(64 * 1024));
    let writers: Vec<_> = (0..12).map(|_| streams::open().unwrap()).collect();
    for writer in &writers {
        for _ in 0..48 {
            assert!(writer.push(item.clone()));
        }
    }
    // 12 x 3 MiB pushed; at most 16 MiB (plus the item being pushed) is kept.
    assert!(streams::total_bytes() <= 16 * 1024 * 1024 + 70 * 1024, "{}", streams::total_bytes());
    let last = streams::read(writers[11].cursor(), 0, 500).unwrap();
    assert!(last.items.len() >= 16, "the newest stream keeps its share: {}", last.items.len());
    assert!(streams::read(writers[0].cursor(), 0, 500).unwrap().dropped > 0, "the largest gave way");
    for writer in &writers {
        streams::close(writer.cursor());
    }
    assert_eq!(streams::total_bytes(), 0);
}

// --- audit redaction -----------------------------------------------------------------------

#[tokio::test]
async fn audit_keeps_no_secret_values() {
    let env = Env::new();
    let secret = "hvs.CAESIJr8sXq2bTmV0aLq7sJjYw1bD9Z";
    call("test_site_echo", json!({ "site": "CP", "env": "QAT", "secret": secret })).await.unwrap();
    let reason = format!("rotate password={secret} now");
    dispatch("c", "test_site_echo", json!({ "site": "CP", "secret": "plain-value-123" }), Some(reason)).await.unwrap();
    let conn = env.conn();
    let dump: String = conn
        .query_row("SELECT group_concat(client||title||target||operation||payload_shape||coalesce(ai_reason,'')||decision, '|') FROM ai_audit_log", [], |r| r.get(0))
        .unwrap();
    assert!(!dump.contains(secret), "{dump}");
    assert!(!dump.contains("plain-value-123"), "{dump}");
    assert!(!dump.contains("old-secret-value") && !dump.contains("new-secret-value"), "{dump}");
    assert!(dump.contains("\"secret\""), "keys are kept: {dump}");
    let page = audit::list(&conn, &audit::Query { limit: Some(10), ..Default::default() }).unwrap();
    assert_eq!(page.total, 2);
    assert_eq!(page.entries[0].outcome.as_deref(), Some("ok"));
    assert_eq!(page.entries[0].site.as_deref(), Some("CP"));
    assert!(page.entries[0].ai_reason.as_deref().unwrap().contains(redact::REDACTED));
}

#[test]
fn scrub_removes_secret_shapes() {
    let text = "Authorization: Bearer abcdefghijklmnop token=s3cr3t-v@lue key: 0123456789abcdef0123456789abcdef http://user:pw@host/x eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig";
    let out = redact::scrub_text(text);
    for leaked in ["abcdefghijklmnop", "s3cr3t-v@lue", "0123456789abcdef0123456789abcdef", "user:pw", "eyJhbGciOiJIUzI1NiJ9"] {
        assert!(!out.contains(leaked), "{leaked} in {out}");
    }
    assert_eq!(redact::shape("{\"a\":{\"b\":[1,2]},\"c\":\"x\"}"), "{\"a\":{\"b\":[\"<number>\",\"<number>\"]},\"c\":\"<string>\"}");
    assert_eq!(redact::shape("not json secret"), "<text, 15 characters>");
}

#[tokio::test]
async fn audit_filters_and_pages() {
    let env = Env::new();
    for _ in 0..3 {
        call("test_site_echo", json!({ "site": "CP" })).await.unwrap();
    }
    permissions::set(&env.conn(), &SITE_CAP, None, None, Some(Perm::Deny)).unwrap();
    call("test_site_echo", json!({ "site": "CP" })).await.unwrap_err();
    let conn = env.conn();
    let problems = audit::list(&conn, &audit::Query { problems_only: Some(true), ..Default::default() }).unwrap();
    assert_eq!(problems.total, 1);
    assert_eq!(problems.entries[0].decision, "denied");
    let page = audit::list(&conn, &audit::Query { limit: Some(2), offset: Some(2), ..Default::default() }).unwrap();
    assert_eq!((page.total, page.entries.len()), (4, 2));
    let text = audit::list(&conn, &audit::Query { text: Some("%".into()), ..Default::default() }).unwrap();
    assert_eq!(text.total, 0);
    // The page's two filters: stopped before it ran, or ran and failed. An unknown one is refused, not ignored.
    let refused = audit::list(&conn, &audit::Query { kind: Some("refused".into()), ..Default::default() }).unwrap();
    assert_eq!((refused.total, refused.entries[0].decision.as_str()), (1, "denied"));
    assert_eq!(audit::list(&conn, &audit::Query { kind: Some("failed".into()), ..Default::default() }).unwrap().total, 0);
    assert!(audit::list(&conn, &audit::Query { kind: Some("everything".into()), ..Default::default() }).is_err());
}

#[test]
fn the_day_is_summed_by_what_became_of_each_call_and_by_hour() {
    let env = Env::new();
    let conn = env.conn();
    const HOUR: i64 = 3_600_000;
    let since = 1_800_000_000_000_i64;
    let add = |at: i64, decision: &str, outcome: Option<&str>| {
        conn.execute(
            "INSERT INTO ai_audit_log (at, client, tool, capability, title, target, operation, payload_shape, decision, outcome, duration_ms) VALUES (?1, 'c', 't', 'test.echo', '', '', '', '', ?2, ?3, 0)",
            rusqlite::params![at, decision, outcome],
        )
        .unwrap();
    };
    add(since - 1, "allowed", Some("ok")); // yesterday's last call: not today's
    add(since, "allowed", Some("ok"));
    add(since + 10, "owner", Some("ok"));
    add(since + 9 * HOUR + 5, "approved", Some("ok"));
    add(since + 9 * HOUR + 6, "approved", Some("error"));
    // A call stopped before it ran ends with the outcome `error` too: it is refused, not failed.
    add(since + 9 * HOUR + 7, "rejected", Some("error"));
    add(since + 14 * HOUR, "denied", Some("error"));
    add(since + 14 * HOUR + 1, "blocked_gate", None);
    add(since + 14 * HOUR + 2, "invalid", Some("error"));
    add(since + 23 * HOUR + HOUR - 1, "pending", None); // still waiting for an answer: counted, in no group yet
    add(since + 24 * HOUR, "allowed", Some("ok")); // tomorrow
    let day = audit::summary(&conn, since).unwrap();
    assert_eq!((day.total, day.done, day.rejected, day.blocked, day.failed), (9, 3, 1, 2, 2));
    assert_eq!(day.hours.len(), 24);
    let counted: Vec<(usize, i64, i64)> = day.hours.iter().enumerate().filter(|(_, h)| h.total > 0).map(|(at, h)| (at, h.total, h.problems)).collect();
    assert_eq!(counted, vec![(0, 2, 0), (9, 3, 2), (14, 3, 3), (23, 1, 0)]);
    // A day with nothing in it is 24 empty hours, not an error.
    let empty = audit::summary(&conn, since + 10 * 24 * HOUR).unwrap();
    assert_eq!((empty.total, empty.hours.iter().map(|h| h.total).sum::<i64>()), (0, 0));
}

// --- every registered tool ---------------------------------------------------------------------

#[tokio::test]
async fn every_tool_refuses_under_deny_and_checks_arguments() {
    let env = Env::new();
    let conn = env.conn();
    for tool in registry::tools().iter().filter(|t| t.cap.module != "test") {
        permissions::set(&conn, &tool.cap, None, None, Some(Perm::Deny)).unwrap();
        let denied = call(tool.name, tool.handler.example_args()).await.unwrap_err();
        assert_eq!(denied.code, "PERMISSION_DENIED", "{}: {denied:?}", tool.name);
        // Not an object, and an unknown argument: refused before the handler runs.
        assert_eq!(call(tool.name, json!("x")).await.unwrap_err().code, "INVALID_ARGS", "{}", tool.name);
        let mut extra = tool.handler.example_args();
        extra["unexpected_argument"] = json!(1);
        assert_eq!(call(tool.name, extra).await.unwrap_err().code, "INVALID_ARGS", "{}", tool.name);
        for required in tool.handler.input_schema()["required"].as_array().into_iter().flatten() {
            let mut missing = tool.handler.example_args();
            missing.as_object_mut().unwrap().remove(required.as_str().unwrap());
            assert_eq!(call(tool.name, missing).await.unwrap_err().code, "INVALID_ARGS", "{} without {required}", tool.name);
        }
        assert!(schema::validate(&tool.handler.input_schema(), &tool.handler.example_args()).is_ok(), "{}", tool.name);
    }
}

#[test]
fn manifest_is_current() {
    let _env = Env::new();
    let mut manifest = registry::manifest();
    for key in ["capabilities", "tools"] {
        let items = manifest[key].as_array_mut().unwrap();
        items.retain(|item| {
            let id = item.get("capability").or(item.get("id")).and_then(Value::as_str).unwrap_or("");
            !id.starts_with("test.")
        });
    }
    let text = format!("{}\n", serde_json::to_string_pretty(&manifest).unwrap());
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../packages/mcp/src/bridge-manifest.json");
    if std::env::var_os("UPDATE_BRIDGE_MANIFEST").is_some() {
        std::fs::write(&path, &text).unwrap();
    }
    let on_disk = std::fs::read_to_string(&path).unwrap_or_default();
    assert_eq!(on_disk, text, "packages/mcp/src/bridge-manifest.json is stale: run UPDATE_BRIDGE_MANIFEST=1 cargo test --lib ai_bridge::tests::manifest_is_current");
}

/// Owner's decision (2026-11-26): deleting, clearing and uninstalling stay the owner's, in the app; the AI has no tool
/// for any of them (their Tauri commands remain, for the UI).
#[test]
fn the_ai_has_no_delete_clear_or_uninstall_tool() {
    let _env = Env::new();
    registry::ensure_registered();
    let removed = [
        "sites_delete", "site_env_delete", "client_saved_request_delete", "client_history_clear", "rest_project_delete", "rest_collection_delete",
        "rest_request_delete", "rest_cookie_delete", "rest_cookies_clear", "broker_delete_connection", "uninstall_package",
    ];
    for name in removed {
        assert!(registry::tool(name).is_none(), "{name} is an AI tool again");
    }
    for tool in registry::tools() {
        let names = [tool.name, tool.handler.mcp_name().unwrap_or(tool.name)];
        for name in names {
            assert!(!["delete", "clear", "uninstall"].iter().any(|word| name.contains(word)), "{name}: the AI never deletes, clears or uninstalls");
        }
    }
}

#[tokio::test]
async fn read_permissions_tool_is_read_only() {
    let _env = Env::new();
    let rows = call("ai_permissions_read", json!({})).await.unwrap();
    assert!(rows.as_array().unwrap().iter().any(|r| r["module"] == "client" && r["op"] == "manage_packages" && r["perm"] == "ask"));
    assert!(registry::tools().iter().all(|t| t.handler.ui_command() != "ai_permission_set"));
}

#[tokio::test]
async fn penguin_tools_lists_every_tool_once_with_its_current_permission() {
    let env = Env::new();
    permissions::set(&env.conn(), &SITE_CAP, Some("CP"), Some("QAT"), Some(Perm::Deny)).unwrap();
    permissions::set(&env.conn(), &ASK_CAP, None, None, Some(Perm::Deny)).unwrap();
    let out = call("penguin_tools", json!({})).await.unwrap();
    let modules = out["modules"].as_array().unwrap();
    let listed: Vec<&str> = modules.iter().flat_map(|m| m["tools"].as_array().unwrap()).map(|t| t["name"].as_str().unwrap()).collect();
    // Every tool an AI calls by its own name, once; client_call* are reached through call_method (the MCP lists it).
    let own: Vec<_> = registry::tools().into_iter().filter(|t| t.handler.mcp_name().is_none_or(|m| m == t.name)).collect();
    for tool in &own {
        assert_eq!(listed.iter().filter(|n| **n == tool.name).count(), 1, "{} listed once", tool.name);
    }
    assert_eq!(listed.len(), own.len());
    let tool = |name: &str| modules.iter().flat_map(|m| m["tools"].as_array().unwrap()).find(|t| t["name"] == name).unwrap().clone();
    let site = tool("test_site_echo");
    assert_eq!(site["permission"], "allow");
    assert_eq!(site["overrides"], json!([{ "site": "CP", "env": "QAT", "perm": "deny" }]));
    assert_eq!(site["needsSite"], true);
    assert_eq!(tool("test_ask_slow")["permission"], "deny", "a global override shows");
    assert_eq!(tool("test_ask_slow")["defaultPermission"], "ask");
    let index = tool("penguin_tools");
    assert_eq!((index["access"].as_str(), index["tier"].as_u64(), index["permissionId"].as_str()), (Some("read"), Some(0), Some("ai.read_permissions")));
    assert!(!listed.contains(&"client_call"));
    assert_eq!(tool("vault_write")["access"], "write");
    assert_eq!(tool("vault_patch")["access"], "write");
    assert_eq!(tool("vault_read_values")["access"], "write");
    let sls = modules.iter().find(|m| m["module"] == "sls").unwrap();
    assert_eq!(sls["environment"], "remote (read only)");
    for m in modules.iter() {
        assert!(!m.to_string().to_ascii_lowercase().contains("production"), "no module is described by a production concept: {m}");
    }
    assert!(sls["entryTools"].as_array().unwrap().contains(&json!("sls_error_summary")));
    // No secret-looking value anywhere: the redactor finds nothing to remove.
    // Every value (prose aside) passes the redactor unchanged: no token, key, JWT or user:password URL.
    // A stored-secret handle ("rest:secret:<id>") names a secret, never its value.
    fn no_secrets(value: &Value, at: &str) {
        match value {
            Value::String(text) if !text.starts_with("rest:secret:") => assert_eq!(&redact::scrub_text(text), text, "{at} looks like a secret"),
            Value::Array(items) => items.iter().enumerate().for_each(|(i, v)| no_secrets(v, &format!("{at}[{i}]"))),
            Value::Object(map) => map.iter().filter(|(k, _)| !["summary", "purpose", "note"].contains(&k.as_str())).for_each(|(k, v)| no_secrets(v, &format!("{at}.{k}"))),
            _ => {}
        }
    }
    no_secrets(&out, "penguin_tools");
    // Filters.
    let only = call("penguin_tools", json!({ "module": "sls" })).await.unwrap();
    assert_eq!(only["modules"].as_array().unwrap().len(), 1);
    let found = call("penguin_tools", json!({ "query": "ROLLBACK argo" })).await.unwrap();
    let names: Vec<&str> = found["modules"].as_array().unwrap().iter().flat_map(|m| m["tools"].as_array().unwrap()).map(|t| t["name"].as_str().unwrap()).collect();
    assert!(names.contains(&"argocd_rollback") && names.iter().all(|n| n.starts_with("argocd_") || *n == "ops_env_changes"), "{names:?}");
    // Read only, under the same switch as ai_permissions_read.
    permissions::set(&env.conn(), &builtin::READ_PERMISSIONS, None, None, Some(Perm::Deny)).unwrap();
    assert_eq!(call("penguin_tools", json!({})).await.unwrap_err().code, "PERMISSION_DENIED");
}

#[test]
fn catalog_is_complete() {
    let _env = Env::new();
    let caps: Vec<Capability> = registry::capabilities().into_iter().filter(|c| c.module != "test").collect();
    for cap in &caps {
        let id = cap.id();
        let read = catalog::READ_CAPABILITIES.contains(&id.as_str());
        let write = catalog::WRITE_CAPABILITIES.contains(&id.as_str());
        assert!(read != write, "{id}: list it in exactly one of catalog::READ_CAPABILITIES / WRITE_CAPABILITIES");
        assert!(catalog::module(cap.module).is_some(), "{}: describe the module in catalog::MODULES", cap.module);
    }
    for id in catalog::READ_CAPABILITIES.iter().chain(catalog::WRITE_CAPABILITIES) {
        assert!(caps.iter().any(|c| c.id() == *id), "catalog names {id}, which is not a capability");
    }
    let local = ["stream_read", "call_method"];
    let known = |name: &str| registry::tool(name).is_some() || local.contains(&name);
    for name in catalog::ENTRY_TOOLS {
        let tool = registry::tool(name).unwrap_or_else(|| panic!("entry tool {name} is not registered"));
        assert_eq!(catalog::access(&tool.cap), "read", "entry tool {name} must only read");
    }
    for (name, next) in catalog::NEXT {
        assert!(known(name), "catalog::NEXT names {name}");
        for n in *next {
            assert!(known(n), "catalog::NEXT: {name} -> {n}");
        }
    }
}

/// The popup's 动作 cell: every tool that changes something (and so can ask the owner) has its own short verb in
/// `readable::VERBS`, and the table names no tool that does not exist.
#[test]
fn every_tool_that_asks_has_a_verb() {
    let _env = Env::new();
    registry::ensure_registered();
    let writes: Vec<&'static str> = registry::tools().iter().filter(|t| t.cap.module != "test" && catalog::access(&t.cap) == "write").map(|t| t.name).collect();
    assert!(writes.len() >= 50, "{writes:?}");
    let missing: Vec<&&str> = writes.iter().filter(|name| readable::verb(name).is_none()).collect();
    assert!(missing.is_empty(), "add a verb to readable::VERBS for {missing:?}");
    for (tool, ..) in readable::VERBS {
        // Two forms of jenkins_trigger (from_build; a used idempotency key) have their own verbs.
        assert!(matches!(*tool, "jenkins_rerun" | "jenkins_receipt") || registry::tool(tool).is_some(), "readable::VERBS names {tool}, which is not a tool");
    }
}

#[test]
fn package_specs_match_the_core_rules() {
    use client_tools::{valid_package_name, valid_package_spec};
    for ok in ["@snsoft/auth-grpc-web@1.2.3", "@snsoft/a_b-grpc@2026.11.23T1-x", "@snsoft/js-sdk@1.0.0"] {
        assert!(valid_package_spec(ok), "{ok}");
    }
    for bad in ["@snsoft/auth-grpc-web", "lodash@1.0.0", "@snsoft/auth@1.0.0", "@snsoft/x-grpc@1.0.0; rm -rf /", "@snsoft/x-grpc@$(id)", "@other/x-grpc@1", "@snsoft/x-grpc@latest", "@snsoft/x-grpc@next"] {
        assert!(!valid_package_spec(bad), "{bad}");
    }
    assert!(valid_package_name("@snsoft/auth-grpc-web"));
    assert!(!valid_package_name("@snsoft/auth-grpc-web@1.0.0"));
    assert!(!valid_package_name("../../x"));
}

// --- transport -----------------------------------------------------------------------------------

#[cfg(unix)]
mod transport {
    use super::*;
    use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
    use tokio::net::UnixStream;

    struct Conn {
        reader: BufReader<tokio::net::unix::OwnedReadHalf>,
        writer: tokio::net::unix::OwnedWriteHalf,
    }

    impl Conn {
        async fn open(sock: &std::path::Path) -> Conn {
            let (r, w) = UnixStream::connect(sock).await.unwrap().into_split();
            Conn { reader: BufReader::new(r), writer: w }
        }
        async fn send(&mut self, v: Value) {
            self.writer.write_all(format!("{v}\n").as_bytes()).await.unwrap();
        }
        async fn recv(&mut self) -> Option<Value> {
            let mut line = String::new();
            let n = tokio::time::timeout(Duration::from_secs(10), self.reader.read_line(&mut line)).await.unwrap().unwrap();
            (n > 0).then(|| serde_json::from_str(&line).unwrap())
        }
    }

    async fn serve(env: &Env, uid: u32) -> (PathBuf, String) {
        let sock = env.dir.join("b.sock");
        let token_path = env.dir.join("b.token");
        let bound = server::bind(&sock, &token_path).unwrap();
        tokio::spawn(server::run(bound, uid));
        let token = std::fs::read_to_string(&token_path).unwrap();
        (sock, token)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn files_are_private_and_token_is_32_bytes() {
        use std::os::unix::fs::PermissionsExt;
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid()).await;
        assert_eq!(std::fs::metadata(&sock).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(std::fs::metadata(env.dir.join("b.token")).unwrap().permissions().mode() & 0o777, 0o600);
        assert_eq!(token.len(), 64);
        assert!(token.bytes().all(|b| b.is_ascii_hexdigit()));
        // A second app refuses to steal a live socket.
        assert!(server::bind(&sock, &env.dir.join("b2.token")).is_err());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wrong_token_is_refused() {
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid()).await;
        let mut c = Conn::open(&sock).await;
        let wrong: String = token.chars().rev().collect();
        c.send(json!({ "t": "hello", "token": wrong, "client": "x" })).await;
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "UNAUTHORIZED");
        assert!(c.recv().await.is_none(), "closed after refusal");
        let mut c = Conn::open(&sock).await;
        c.send(json!({ "t": "call", "id": "1", "tool": "ai_permissions_read" })).await;
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "UNAUTHORIZED");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn wrong_uid_is_refused() {
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid().wrapping_add(1)).await;
        let mut c = Conn::open(&sock).await;
        // The server refuses on connect, before reading: it may already have closed when the hello goes out, so a
        // broken pipe on this write is the refusal racing it, not a failure.
        let _ = c.writer.write_all(format!("{}\n", json!({ "t": "hello", "token": token, "client": "x" })).as_bytes()).await;
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "UNAUTHORIZED");
        assert!(c.recv().await.is_none());
    }

    async fn hello(sock: &std::path::Path, token: &str) -> Conn {
        let mut c = Conn::open(sock).await;
        c.send(json!({ "t": "hello", "token": token, "client": "test-client 1.0" })).await;
        let ok = c.recv().await.unwrap();
        assert_eq!(ok["t"], "hello_ok");
        assert_eq!(ok["protocol"], 1);
        c
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn calls_echo_errors_and_caps() {
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid()).await;
        let mut c = hello(&sock, &token).await;
        c.send(json!({ "t": "echo", "id": "e1", "data": { "x": 1 } })).await;
        assert_eq!(c.recv().await.unwrap(), json!({ "t": "echo", "id": "e1", "data": { "x": 1 } }));
        c.send(json!({ "t": "call", "id": "c1", "tool": "test_site_echo", "args": { "site": "CP" }, "reason": "r" })).await;
        let r = c.recv().await.unwrap();
        assert_eq!((r["id"].clone(), r["ok"].clone()), (json!("c1"), json!(true)));
        c.send(json!({ "t": "call", "id": "c2", "tool": "no_such_tool" })).await;
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "UNKNOWN_TOOL");
        c.send(json!({ "t": "call", "id": "c3", "tool": "test_site_echo", "args": { "nope": 1 } })).await;
        let r = c.recv().await.unwrap();
        assert_eq!(r["error"]["code"], "INVALID_ARGS");
        assert!(r["error"]["message_zh"].is_string() && r["error"]["message_en"].is_string() && r["error"]["retryable"] == false);
        c.writer.write_all(b"this is not json\n").await.unwrap();
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "INVALID_ARGS");
        // Larger than 1 MiB: refused and closed.
        let big = "x".repeat(server::MAX_LINE + 10);
        c.writer.write_all(format!("{{\"t\":\"echo\",\"id\":\"b\",\"data\":\"{big}\"}}\n").as_bytes()).await.unwrap();
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "REQUEST_TOO_LARGE");
        assert!(c.recv().await.is_none());
    }

    /// Agent 任务's second line: a connection whose hello carries a run id may call only the read-only list, its
    /// calls are tagged with the run in the audit, and what Penguin saw of each call is noted for the run.
    #[tokio::test(flavor = "multi_thread")]
    async fn an_agent_run_connection_is_read_only_and_tagged() {
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid()).await;
        let run = "run-0123456789abcdef";
        crate::agent_tasks::open_notes(run);
        let mut c = Conn::open(&sock).await;
        c.send(json!({ "t": "hello", "token": token, "client": "claude-code 9", "run": run })).await;
        assert_eq!(c.recv().await.unwrap()["t"], "hello_ok");
        // Not on the list (an Allow tool, so only the run's rule refuses it).
        c.send(json!({ "t": "call", "id": "w1", "tool": "test_site_echo", "args": { "site": "CP" } })).await;
        let r = c.recv().await.unwrap();
        assert_eq!(r["error"]["code"], "AGENT_READ_ONLY", "{r}");
        // On the list: it runs (whatever its own answer).
        c.send(json!({ "t": "call", "id": "r1", "tool": "sites_list", "args": {} })).await;
        let r = c.recv().await.unwrap();
        assert_ne!(r["error"]["code"], "AGENT_READ_ONLY", "{r}");
        tokio::time::sleep(Duration::from_millis(100)).await;
        let page = audit::list(&env.conn(), &audit::Query::default()).unwrap();
        assert!(page.entries.iter().any(|e| e.client.contains(run)), "audit rows carry the run id");
        assert_eq!(crate::agent_tasks::take_notes(run).refused, 1);
        // A bad run id is no hello.
        let mut c = Conn::open(&sock).await;
        c.send(json!({ "t": "hello", "token": token, "client": "x", "run": "bad id;" })).await;
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "UNAUTHORIZED");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn cancel_ends_a_running_call() {
        let env = Env::new();
        permissions::set(&env.conn(), &ASK_CAP, None, None, Some(Perm::Allow)).unwrap();
        let (sock, token) = serve(&env, server::current_uid()).await;
        let mut c = hello(&sock, &token).await;
        c.send(json!({ "t": "call", "id": "slow", "tool": "test_ask_slow", "args": { "sleepMs": 4000 } })).await;
        tokio::time::sleep(Duration::from_millis(150)).await;
        let started = std::time::Instant::now();
        c.send(json!({ "t": "cancel", "id": "slow" })).await;
        let r = c.recv().await.unwrap();
        assert_eq!((r["id"].clone(), r["error"]["code"].clone()), (json!("slow"), json!("CANCELLED")));
        assert!(started.elapsed() < Duration::from_secs(1));
        tokio::time::sleep(Duration::from_millis(100)).await;
        let page = audit::list(&env.conn(), &audit::Query::default()).unwrap();
        assert_eq!(page.entries[0].outcome.as_deref(), Some("cancelled"));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn streams_are_read_by_cursor() {
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid()).await;
        let writer = streams::open().unwrap();
        for i in 0..5 {
            assert!(writer.push(json!(i)));
        }
        let mut c = hello(&sock, &token).await;
        c.send(json!({ "t": "read", "id": "r1", "cursor": writer.cursor(), "from": 0, "max": 3 })).await;
        let r = c.recv().await.unwrap();
        assert_eq!(r["data"]["items"], json!([0, 1, 2]));
        assert_eq!(r["data"]["done"], false);
        writer.finish(None);
        c.send(json!({ "t": "read", "id": "r2", "cursor": writer.cursor(), "from": r["data"]["next"], "max": 100 })).await;
        let r = c.recv().await.unwrap();
        assert_eq!((r["data"]["items"].clone(), r["data"]["done"].clone()), (json!([3, 4]), json!(true)));
        c.send(json!({ "t": "read", "id": "r3", "cursor": writer.cursor(), "from": 5 })).await;
        assert_eq!(c.recv().await.unwrap()["error"]["code"], "STREAM_GONE");
        let other = streams::open().unwrap();
        c.send(json!({ "t": "close_stream", "id": "r4", "cursor": other.cursor() })).await;
        assert_eq!(c.recv().await.unwrap()["data"]["closed"], true);
        assert!(other.cancelled().is_cancelled());
        assert!(!other.push(json!(1)));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn answers_carry_meta_and_a_status_while_the_owner_decides() {
        let env = Env::new();
        let shown = presenter(Some((true, false)));
        let (sock, token) = serve(&env, server::current_uid()).await;
        // An MCP process that asked for status lines.
        let mut c = Conn::open(&sock).await;
        c.send(json!({ "t": "hello", "token": token, "client": "test-client 1.0", "features": ["status"] })).await;
        assert_eq!(c.recv().await.unwrap()["t"], "hello_ok");
        c.send(json!({ "t": "call", "id": "a1", "tool": "test_ask_slow", "args": {} })).await;
        let first = c.recv().await.unwrap();
        assert_eq!((first["t"].clone(), first["id"].clone(), first["waiting"].clone()), (json!("status"), json!("a1"), json!("owner")));
        let second = c.recv().await.unwrap();
        assert_eq!((second["t"].clone(), second["waiting"].clone()), (json!("status"), Value::Null));
        let r = c.recv().await.unwrap();
        assert_eq!((r["t"].clone(), r["ok"].clone()), (json!("result"), json!(true)));
        assert_eq!(r["data"], json!({ "slept": 0 }), "the data is where it was");
        assert_eq!(r["meta"]["tool"], "test_ask_slow");
        assert_eq!(r["meta"]["requestId"], "a1");
        assert_eq!(r["meta"]["truncated"], false);
        assert!(r["meta"]["bytes"].as_u64().unwrap() > 0);
        assert_eq!(shown.shown.lock().unwrap().len(), 1);
        // One that did not ask gets no status line: the answer comes first.
        let mut old = hello(&sock, &token).await;
        old.send(json!({ "t": "call", "id": "a2", "tool": "test_ask_slow", "args": {} })).await;
        assert_eq!(old.recv().await.unwrap()["t"], "result");
    }

    /// Bridge echo round trip over the socket (target p50 <= 5 ms, p95 <= 15 ms).
    #[tokio::test(flavor = "multi_thread")]
    async fn echo_latency_budget() {
        let env = Env::new();
        let (sock, token) = serve(&env, server::current_uid()).await;
        let mut c = hello(&sock, &token).await;
        let mut samples = Vec::new();
        for i in 0..400 {
            let started = std::time::Instant::now();
            c.send(json!({ "t": "echo", "id": format!("e{i}"), "data": { "n": i } })).await;
            c.recv().await.unwrap();
            if i >= 50 {
                samples.push(started.elapsed());
            }
        }
        samples.sort();
        let p50 = samples[samples.len() / 2];
        let p95 = samples[samples.len() * 95 / 100];
        eprintln!("bridge echo (persistent connection): p50 {p50:?}, p95 {p95:?}");
        assert!(p50 <= Duration::from_millis(5) && p95 <= Duration::from_millis(15), "p50 {p50:?} p95 {p95:?}");
    }
}

// Parsers fed by any MCP client: whatever arrives, they answer without panicking, and the
// scrubber never lets a bearer token through.
mod fuzzed {
    use super::*;
    use proptest::prelude::*;

    fn json_value() -> impl Strategy<Value = Value> {
        let leaf = prop_oneof![Just(Value::Null), any::<bool>().prop_map(Value::from), any::<i64>().prop_map(Value::from), ".{0,40}".prop_map(Value::from)];
        leaf.prop_recursive(4, 64, 8, |inner| {
            prop_oneof![
                proptest::collection::vec(inner.clone(), 0..8).prop_map(Value::from),
                proptest::collection::btree_map("[a-z]{0,6}", inner, 0..8).prop_map(|m| Value::Object(m.into_iter().collect())),
            ]
        })
    }

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(256))]
        #[test]
        fn every_tool_schema_answers_any_arguments(args in json_value()) {
            registry::ensure_registered();
            for tool in registry::tools() {
                let _ = schema::validate(&tool.handler.input_schema(), &args);
            }
        }

        #[test]
        fn the_scrubber_and_the_dialog_cleaner_take_any_text(text in "\\PC{0,400}", token in "[A-Za-z0-9]{12,40}") {
            let _ = redact::scrub_all(&text);
            let cleaned = clean_text(&text, 100, true);
            prop_assert!(cleaned.chars().count() <= 101);
            let leaked = format!("{text} Authorization: Bearer {token}");
            prop_assert!(!redact::scrub_all(&leaked).contains(&token));
        }
    }
}

/// `ops_investigate`'s way of calling the other tools: each child is a call of its own, checked on its own row and
/// audited in its own line under the parent's client.
#[tokio::test]
async fn a_child_call_is_checked_and_audited_on_its_own() {
    let env = Env::new();
    let conn = env.conn();
    let rows = |conn: &rusqlite::Connection| -> Vec<(String, String, String, String, String)> {
        let mut stmt = conn.prepare("SELECT tool, client, capability, decision, COALESCE(outcome, '') FROM ai_audit_log ORDER BY id").unwrap();
        stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).unwrap().map(Result::unwrap).collect()
    };
    let out = call("test_parent", json!({})).await.unwrap();
    assert_eq!(out["child"]["echo"], json!({ "site": "CP", "env": "QAT" }));
    let row = |t: &str, c: &str, cap: &str, d: &str, o: &str| (t.to_owned(), c.to_owned(), cap.to_owned(), d.to_owned(), o.to_owned());
    assert_eq!(rows(&conn), vec![
        row("test_parent", "test-client 1.0", "test.parent_op", "allowed", "ok"),
        row("test_site_echo", "test-client 1.0 › test_parent", "test.site_op", "allowed", "ok"),
    ]);
    // The owner's Deny on the child's own row stops the child, not the parent.
    permissions::set(&conn, &SITE_CAP, Some("CP"), None, Some(Perm::Deny)).unwrap();
    let out = call("test_parent", json!({})).await.unwrap();
    assert_eq!(out["child_error"], json!("PERMISSION_DENIED"));
    let last = rows(&conn).pop().unwrap();
    assert_eq!((last.0.as_str(), last.3.as_str()), ("test_site_echo", "denied"));
    // A child asked for before the parent passed its own check is refused.
    assert_eq!(call("test_parent", json!({ "early": true })).await.unwrap_err().code, "INTERNAL");
}

// --- ai_audit_read ------------------------------------------------------------------------------

#[tokio::test]
async fn ai_audit_read_returns_the_ai_calls_without_secrets_and_pages() {
    let env = Env::new();
    let secret = "Bearer abcdefghijklmnopqrstuvwxyz0123456789";
    for i in 0..3 {
        call("test_site_echo", json!({ "site": "CP", "env": "QAT", "secret": format!("{secret}-{i}") })).await.unwrap();
    }
    permissions::set(&env.conn(), &SITE_CAP, Some("CP"), None, Some(Perm::Deny)).unwrap();
    assert!(call("test_site_echo", json!({ "site": "CP" })).await.is_err());
    let page = call("ai_audit_read", json!({ "tool": "test_site_echo", "limit": 2 })).await.unwrap();
    let text = page.to_string();
    assert!(!text.contains("abcdefghijklmnop"), "no secret value: {text}");
    assert!(!text.contains("old-secret-value") && !text.contains("new-secret-value"), "never the diff");
    let entries = page["entries"].as_array().unwrap();
    assert_eq!(entries.len(), 2);
    assert_eq!(entries[0]["decision"], "denied");
    assert_eq!(entries[1]["outcome"], "ok");
    // A write capability's arguments: names only.
    assert_eq!(entries[1]["args"], json!({ "env": "<string>", "secret": "[redacted]", "site": "<string>" }));
    assert!(entries[1]["durationMs"].is_i64() && entries[1]["client"] == "test-client 1.0");
    let next = page["nextCursor"].as_str().unwrap();
    let older = call("ai_audit_read", json!({ "tool": "test_site_echo", "cursor": next })).await.unwrap();
    assert_eq!(older["entries"].as_array().unwrap().len(), 2);
    assert!(older["nextCursor"].is_null());
    // A read's arguments keep their values.
    let own = call("ai_audit_read", json!({ "tool": "ai_audit_read" })).await.unwrap();
    assert_eq!(own["entries"][2]["args"], json!({ "limit": 2, "tool": "test_site_echo" }));
    let refused = call("ai_audit_read", json!({ "outcome": "refused" })).await.unwrap();
    assert!(refused["entries"].as_array().unwrap().iter().all(|e| e["decision"] == "denied"));
    assert!(call("ai_audit_read", json!({ "since": store::now_ms() + 60_000 })).await.unwrap()["entries"].as_array().unwrap().is_empty());
    // Its own switch: a Deny refuses.
    permissions::set(&env.conn(), &builtin::READ_AUDIT, None, None, Some(Perm::Deny)).unwrap();
    assert_eq!(call("ai_audit_read", json!({})).await.unwrap_err().code, "PERMISSION_DENIED");
}

#[test]
fn a_write_keeps_only_its_argument_names() {
    let kept = redact::audit_args(&json!({ "path": "a/b", "data": { "DB_PASSWORD": "hunter2-very-secret" } }), false);
    assert!(!kept.contains("hunter2"), "{kept}");
    assert!(kept.contains("DB_PASSWORD"));
    let read = redact::audit_args(&json!({ "query": "token=abcdefghijklmnop level:ERROR", "apiKey": "zzz" }), true);
    assert!(!read.contains("abcdefghijklmnop") && !read.contains("zzz"), "{read}");
    assert!(read.contains("level:ERROR"));
}

/// UAT 1.16.0: one vault_compare_keys call (it asks for both sides) wrote two audit rows, one never finished; and an
/// error's requestId could not be found in the log. One call is one row, and the row keeps the call's request id.
#[tokio::test]
async fn one_call_is_one_audit_row_with_its_request_id() {
    let env = Env::new();
    confirm::set_presenter(Some(Arc::new(SlowPresenter { delays: vec![0, 0], shown: Mutex::new(0) }) as Arc<dyn confirm::Presenter>));
    let answer = REQUEST_ID.scope("m42-7".to_owned(), dispatch("test-client 1.0", "test_ask_twice", json!({}), None)).await;
    assert_eq!(answer.unwrap(), json!("both"));
    let page = audit::list(&env.conn(), &audit::Query::default()).unwrap();
    assert_eq!(page.total, 1, "{:?}", page.entries);
    assert_eq!(page.entries[0].outcome.as_deref(), Some("ok"));
    assert!(page.entries[0].target.contains('a') && page.entries[0].target.contains('b'), "both asks are on the row: {}", page.entries[0].target);
    let found = audit::read_for_ai(&env.conn(), &audit::AiQuery { request_id: Some("m42-7".into()), ..Default::default() }).unwrap();
    assert_eq!(found["entries"].as_array().unwrap().len(), 1, "{found}");
    assert_eq!(found["entries"][0]["requestId"], "m42-7");
    let other = audit::read_for_ai(&env.conn(), &audit::AiQuery { request_id: Some("m42-8".into()), ..Default::default() }).unwrap();
    assert!(other["entries"].as_array().unwrap().is_empty());
}

/// UAT 1.16.0: client_call, client_call_record and client_call_signed (reached through call_method, never listed)
/// showed in penguin_tools, ai_permissions_read and next hints. Every name an AI is shown is one it can call.
#[tokio::test]
async fn internal_tools_are_never_shown_by_their_own_name() {
    let env = Env::new();
    let internal: Vec<&str> = registry::tools().iter().filter(|t| t.handler.mcp_name().is_some_and(|m| m != t.name)).map(|t| t.name).collect();
    assert!(internal.contains(&"client_call"), "{internal:?}");
    let rows = permissions::list(&env.conn()).unwrap();
    let index = catalog::index(&rows, None, None).to_string();
    let shown: Vec<&str> = rows.iter().flat_map(|r| r.tools.iter().copied()).collect();
    for name in &internal {
        assert!(!index.contains(&format!("\"name\":\"{name}\"")), "{name} listed in penguin_tools");
        assert!(!shown.contains(name), "{name} in ai_permissions_read");
        assert!(catalog::NEXT.iter().all(|(_, next)| !next.contains(name)), "{name} in a next hint");
    }
    assert!(rows.iter().any(|r| r.module == "client" && r.op == "call" && r.tools.contains(&"call_method")), "the call permission names call_method");
}

#[tokio::test]
async fn terms_not_accepted_refuse_every_tool_after_login_before_the_network() {
    let _env = Env::new();
    // 使用须知: TERMS_REQUIRED once signed in, whatever the network check says; a closed sign-in is said first.
    crate::terms::force_for_tests(Some(false));
    for down in [false, true] {
        crate::sase_gate::force_status_for_tests(down.then(network_down_status));
        for tool in registry::tools() {
            let error = call(tool.name, tool.handler.example_args()).await.unwrap_err();
            assert_eq!(error.code, "TERMS_REQUIRED", "{} -> {error:?}", tool.name);
            assert_eq!(error.message_zh, "请先在 Penguin 窗口里阅读并同意使用须知（点菜单栏的 Penguin 图标 › 打开 Penguin 窗口）");
        }
    }
    crate::lark_login::force_for_tests(Some(false));
    let first = registry::tools()[0].clone();
    assert_eq!(call(first.name, first.handler.example_args()).await.unwrap_err().code, "LOGIN_REQUIRED");
    // A required update is said before both.
    crate::app_update::force_for_tests(Some(true));
    assert_eq!(call(first.name, first.handler.example_args()).await.unwrap_err().code, "UPDATE_REQUIRED");
    crate::app_update::force_for_tests(None);
    crate::lark_login::force_for_tests(Some(true));
    crate::terms::force_for_tests(Some(true));
    crate::sase_gate::force_status_for_tests(None);
    let manifest = registry::manifest();
    let forbidden = manifest["aiForbiddenCommands"].as_array().unwrap();
    for command in ["terms_status", "terms_accept"] {
        assert!(forbidden.iter().any(|f| f == command), "{command} must be UI only");
    }
}

#[tokio::test]
async fn a_required_update_refuses_every_tool_before_login_and_the_network() {
    let env = Env::new();
    // 强制更新 is asked first: UPDATE_REQUIRED whatever the sign-in and the network check say.
    crate::app_update::force_for_tests(Some(true));
    for (login, down) in [(true, false), (false, true)] {
        crate::lark_login::force_for_tests(Some(login));
        crate::sase_gate::force_status_for_tests(down.then(network_down_status));
        for tool in registry::tools() {
            let error = call(tool.name, tool.handler.example_args()).await.unwrap_err();
            assert_eq!(error.code, "UPDATE_REQUIRED", "{} -> {error:?}", tool.name);
        }
    }
    crate::app_update::force_for_tests(None);
    crate::lark_login::force_for_tests(Some(true));
    let page = audit::list(&env.conn(), &audit::Query::default()).unwrap();
    assert!(page.entries.iter().all(|e| e.decision == "blocked_gate"));
    // The AI can never reach the update gate's commands (no download, install or restart).
    let manifest = registry::manifest();
    let forbidden = manifest["aiForbiddenCommands"].as_array().unwrap();
    for command in ["app_update_state", "app_update_record_check", "app_update_set_phase", "app_update_busy", "app_update_stop_busy"] {
        assert!(forbidden.iter().any(|f| f == command), "{command} must be UI only");
    }
}
