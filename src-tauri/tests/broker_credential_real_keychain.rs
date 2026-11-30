//! P3: saving a Pulsar with a token, on the REAL macOS credential adapter (`SystemKeychain`, through the
//! Security framework) and a real on-disk SQLite file, the way the app runs: every command opens its own
//! connection to the database, and the adapter's legacy cleanup opens another one to the same file.
//! Before the fix a save opened its IMMEDIATE transaction first, so that second connection waited out the
//! 5 s busy timeout and every token save failed ("credential-store write failed").
//!
//! Never the login keychain: built with `packaged-e2e`, the adapter keeps secrets in a keychain FILE of
//! this run's own (`<fixture root>/packaged-e2e.keychain-db`, see `src/packaged_e2e_keychain.rs`), and the
//! database is the owned fixture database under a private `penguin-phase-e-*` directory in the OS temp dir.
//! Both are removed at the end, and the user's keychain search list is checked unchanged.
//!
//!   cargo test --features packaged-e2e --test broker_credential_real_keychain
//!
//! The live send (`#[ignore]`d) also needs the run-scoped TLS + JWT Pulsar on 127.0.0.1:8081 / 6651 and
//! `PENGUIN_DAY5_SECURE_DIR` (ca.cert.pem, admin.jwt, day5-reader.jwt, day5-sender.jwt); the driver
//! `e2e/packaged/p3-live-send.mjs` starts that broker, runs this test with `--ignored`, and removes it.
#![cfg(all(target_os = "macos", feature = "packaged-e2e"))]

use penguin_lib::broker::commands::{
    broker_send_execute, broker_send_prepare, broker_set_connection_token,
    broker_upsert_connection, ConnectionDto, TokenPurpose,
};
use penguin_lib::broker::send::{SendPrepareRequest, SendStatus};
use penguin_lib::broker::commands::SendExecuteRequest;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::Mutex;
use std::time::{Duration, Instant};

const ROOT_ENV: &str = "BROKER_PHASE_E_NATIVE_FIXTURE_ROOT";
/// Every save must finish well inside the 5 s busy timeout a lock wait would run into.
const NO_LOCK_WAIT: Duration = Duration::from_millis(2_500);

#[derive(Clone)]
struct Fixture {
    root: PathBuf,
    search_list_before: String,
}

impl Fixture {
    fn database(&self) -> PathBuf {
        self.root.join("penguin.sqlite3")
    }
    fn keychain_file(&self) -> PathBuf {
        self.root.join("packaged-e2e.keychain-db")
    }
    /// A second connection of the test's own, as the adapter's cleanup opens one.
    fn open(&self) -> rusqlite::Connection {
        let conn = rusqlite::Connection::open(self.database()).unwrap();
        conn.busy_timeout(Duration::from_secs(5)).unwrap();
        conn
    }
    /// The accounts (credential handles) the keychain file holds, read without any secret (no `-d`).
    fn accounts(&self) -> Vec<String> {
        let out = Command::new("security")
            .arg("dump-keychain")
            .arg(self.keychain_file())
            .output()
            .unwrap();
        assert!(out.status.success(), "dump-keychain: {}", String::from_utf8_lossy(&out.stderr));
        let mut accounts: Vec<String> = String::from_utf8_lossy(&out.stdout)
            .lines()
            .filter_map(|line| line.trim().strip_prefix("\"acct\"<blob>=\""))
            .map(|rest| rest.trim_end_matches('"').to_string())
            .collect();
        accounts.sort();
        accounts
    }
}

fn user_search_list() -> String {
    let out = Command::new("security").args(["list-keychains", "-d", "user"]).output().unwrap();
    String::from_utf8_lossy(&out.stdout).into_owned()
}

/// A fresh owned root per test. The env var is process-wide, so each test holds `LOCK` while it runs.
fn fixture() -> Fixture {
    use std::os::unix::fs::PermissionsExt;
    let temp = std::fs::canonicalize(std::env::temp_dir()).unwrap();
    let root = temp.join(format!("penguin-phase-e-p3-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir(&root).unwrap();
    std::fs::set_permissions(&root, std::fs::Permissions::from_mode(0o700)).unwrap();
    std::env::set_var(ROOT_ENV, &root);
    Fixture { root, search_list_before: user_search_list() }
}
static LOCK: Mutex<()> = Mutex::new(());

/// Removes the keychain file (taking it out of any list) and the root, then checks the user's list.
fn clean_up(fixture: &Fixture) {
    let _ = Command::new("security").arg("delete-keychain").arg(fixture.keychain_file()).output();
    let _ = std::fs::remove_dir_all(&fixture.root);
    assert_eq!(user_search_list(), fixture.search_list_before, "the user's keychain search list is unchanged");
}

fn draft(id: &str, ca: Option<&Path>) -> ConnectionDto {
    serde_json::from_value(serde_json::json!({
        "id": id, "kind": "pulsar", "environmentKind": "qat", "name": id, "color": "blue",
        "adminUrl": "http://127.0.0.1:8081", "brokerUrl": "pulsar+ssl://127.0.0.1:6651", "authType": "jwt",
        "secretHandleId": null, "defaultTenant": "public", "defaultNamespace": "penguin-day5-p3",
        "readOnly": false, "tlsVerify": true, "tlsCaPath": ca.map(|p| p.to_string_lossy().into_owned()),
        "timeoutMs": 10000, "lastStatus": "unknown", "lastCheckedAt": null, "brokerVersion": null,
        "capabilities": null, "createdAt": 0, "updatedAt": 0, "sendAnyTopic": true
    }))
    .unwrap()
}

fn handles(conn: &rusqlite::Connection, id: &str) -> (Option<String>, Option<String>, bool) {
    let (read, read_only): (Option<String>, i64) = conn
        .query_row("SELECT secret_handle_id, read_only FROM broker_connections WHERE id = ?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?))
        })
        .unwrap();
    let send: Option<String> = conn
        .query_row(
            "SELECT produce_secret_handle_id FROM broker_produce_policies WHERE connection_id = ?1",
            [id],
            |r| r.get(0),
        )
        .unwrap_or(None);
    (read, send, read_only != 0)
}

async fn timed<T>(what: &str, future: impl std::future::Future<Output = T>) -> T {
    let started = Instant::now();
    let out = future.await;
    let took = started.elapsed();
    assert!(took < NO_LOCK_WAIT, "{what} took {took:?}: it waited on a database lock");
    out
}

async fn saves_and_rollbacks(fixture: &Fixture) {
    // Add Pulsar with a read and a send token (the pages' broker_upsert_connection).
    let saved = timed(
        "add with tokens",
        broker_upsert_connection(draft("p3", None), Some("fixture-read-1".into()), Some("fixture-send-1".into())),
    )
    .await
    .expect("a save with tokens on the real adapter");
    let conn = fixture.open();
    let (read1, send1, read_only) = handles(&conn, "p3");
    let (read1, send1) = (read1.expect("read handle"), send1.expect("send handle"));
    assert_eq!(saved.secret_handle_id.as_deref(), Some(read1.as_str()));
    assert!(!read_only, "a send token makes the any-topic connection writable");
    assert_eq!(fixture.accounts(), sorted(vec![read1.clone(), send1.clone()]));

    // Set a new send token (the pages' broker_set_connection_token): the old handle goes after commit.
    timed("set send token", broker_set_connection_token("p3".into(), TokenPurpose::Send, "fixture-send-2".into()))
        .await
        .map_err(|e| format!("{e:?}"))
        .expect("set_token on the real adapter");
    let (read2, send2, _) = handles(&conn, "p3");
    let send2 = send2.unwrap();
    assert_eq!(read2.as_deref(), Some(read1.as_str()));
    assert_ne!(send2, send1);
    assert_eq!(fixture.accounts(), sorted(vec![read1.clone(), send2.clone()]));

    // And a read token.
    timed("set read token", broker_set_connection_token("p3".into(), TokenPurpose::Read, "fixture-read-2".into()))
        .await
        .map_err(|e| format!("{e:?}"))
        .expect("set read token on the real adapter");
    let (read3, _, _) = handles(&conn, "p3");
    let read3 = read3.unwrap();
    assert_ne!(read3, read1);
    assert_eq!(fixture.accounts(), sorted(vec![read3.clone(), send2.clone()]));

    // A display-only re-save through broker_upsert_connection keeps both handles and touches no credential.
    let mut renamed = saved.clone();
    renamed.name = "p3 renamed".into();
    renamed.secret_handle_id = Some(read3.clone());
    timed("rename", broker_upsert_connection(renamed, None, None)).await.expect("display save");
    assert_eq!(handles(&conn, "p3").0.as_deref(), Some(read3.as_str()));

    // Rollback: the transaction fails after both tokens were staged. Nothing changes in the database, and
    // the staged entries are removed from the keychain (the cleanup also opens the database again).
    conn.execute_batch(
        "CREATE TRIGGER p3_fail BEFORE UPDATE ON broker_produce_policies \
         BEGIN SELECT RAISE(ABORT, 'p3 forced policy failure'); END;",
    )
    .unwrap();
    let mut again = saved.clone();
    again.secret_handle_id = Some(read3.clone());
    let failed = timed(
        "failed save",
        broker_upsert_connection(again, Some("fixture-read-3".into()), Some("fixture-send-3".into())),
    )
    .await;
    assert!(failed.unwrap_err().contains("p3 forced policy failure"));
    let failed = timed(
        "failed set token",
        broker_set_connection_token("p3".into(), TokenPurpose::Send, "fixture-send-4".into()),
    )
    .await;
    assert!(failed.is_err());
    conn.execute_batch("DROP TRIGGER p3_fail;").unwrap();
    let (read4, send4, _) = handles(&conn, "p3");
    assert_eq!((read4.as_deref(), send4.as_deref()), (Some(read3.as_str()), Some(send2.as_str())));
    assert_eq!(fixture.accounts(), sorted(vec![read3, send2]), "the rollback removed every staged entry");
}

fn sorted(mut v: Vec<String>) -> Vec<String> {
    v.sort();
    v
}

#[test]
fn a_token_save_on_the_real_keychain_adapter_does_not_wait_on_its_own_database() {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let fixture = fixture();
    let runtime = tokio::runtime::Runtime::new().unwrap();
    let outcome = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        runtime.block_on(saves_and_rollbacks(&fixture))
    }));
    clean_up(&fixture);
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}

// ---- live: a real send through the TLS + JWT Pulsar, driven only from Rust commands ----

const ADMIN: &str = "http://127.0.0.1:8081";
const NAMESPACE: &str = "public/penguin-day5-p3";

fn secret(dir: &Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(name)).unwrap_or_else(|_| panic!("{name} missing")).trim().to_string()
}

async fn admin(token: &str, method: reqwest::Method, rest: &str, body: Option<&str>) -> (u16, String) {
    assert!(rest.starts_with(&format!("/namespaces/{NAMESPACE}")) || rest.starts_with(&format!("/persistent/{NAMESPACE}")));
    let mut request = reqwest::Client::new().request(method, format!("{ADMIN}/admin/v2{rest}")).bearer_auth(token);
    if let Some(body) = body {
        request = request.header("content-type", "application/json").body(body.to_string());
    }
    let answer = request.send().await.expect("admin reachable");
    (answer.status().as_u16(), answer.text().await.unwrap_or_default())
}

async fn messages_in(token: &str) -> u64 {
    let (status, body) = admin(token, reqwest::Method::GET, &format!("/persistent/{NAMESPACE}/orders/stats"), None).await;
    assert_eq!(status, 200, "stats: {body}");
    serde_json::from_str::<serde_json::Value>(&body).unwrap()["msgInCounter"].as_u64().unwrap()
}

async fn press(body: &str, key: &str) -> (Option<String>, Option<(SendStatus, Option<String>)>) {
    tokio::time::sleep(Duration::from_millis(300)).await;
    let request: SendPrepareRequest = serde_json::from_value(serde_json::json!({
        "connectionId": "p3-live",
        "topic": {"tenant": "public", "namespace": "penguin-day5-p3", "topic": "orders", "persistent": true},
        "payload": body, "payloadEncoding": "json", "key": null, "keyEncoding": "utf8", "properties": [],
        "eventTimeMs": null
    }))
    .unwrap();
    let prepared = broker_send_prepare(request, Some(key.into()), None).await.expect("prepare");
    let prepare_error = prepared.error.as_ref().map(|e| e.code.clone());
    let Some(token) = prepared.confirmation_token.clone() else {
        return (prepare_error, None);
    };
    let executed = broker_send_execute(SendExecuteRequest { request_id: prepared.request_id, confirmation_token: token })
        .await
        .expect("execute");
    (prepare_error, Some((executed.status, executed.error.map(|e| format!("{}: {}", e.code, e.message)))))
}

async fn live_send(fixture: &Fixture, dir: &Path) {
    let admin_token = secret(dir, "admin.jwt");
    let (status, body) = admin(&admin_token, reqwest::Method::PUT, &format!("/namespaces/{NAMESPACE}"), None).await;
    assert_eq!(status, 204, "namespace: {body}");
    let outcome = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(async {
        for (role, actions) in [("day5-reader", r#"["consume"]"#), ("day5-sender", r#"["produce"]"#)] {
            let (status, body) =
                admin(&admin_token, reqwest::Method::POST, &format!("/namespaces/{NAMESPACE}/permissions/{role}"), Some(actions)).await;
            assert_eq!(status, 204, "grant {role}: {body}");
        }
        let (status, body) = admin(&admin_token, reqwest::Method::PUT, &format!("/persistent/{NAMESPACE}/orders"), None).await;
        assert_eq!(status, 204, "topic: {body}");

        // Add Pulsar with its read token and its send token, in one save (real keychain file, on-disk DB).
        let mut made = draft("p3-live", Some(&dir.join("ca.cert.pem")));
        made.default_namespace = "penguin-day5-p3".into();
        timed(
            "add live pulsar",
            broker_upsert_connection(made, Some(secret(dir, "day5-reader.jwt")), Some(secret(dir, "day5-reader.jwt"))),
        )
        .await
        .expect("add with tokens");
        // The send token here is the reader's: the broker refuses it, nothing is published.
        let (_, executed) = press(r#"{"n":1}"#, "p3-live-key-1").await;
        let (status, error) = executed.expect("a confirmation was issued");
        assert_ne!(status, SendStatus::Accepted, "{error:?}");
        assert_eq!(messages_in(&admin_token).await, 0);

        // The real send token, set through broker_set_connection_token: sent, read back from the keychain file.
        timed(
            "set live send token",
            broker_set_connection_token("p3-live".into(), TokenPurpose::Send, secret(dir, "day5-sender.jwt")),
        )
        .await
        .map_err(|e| format!("{e:?}"))
        .expect("set send token");
        let (prepare_error, executed) = press(r#"{"n":2}"#, "p3-live-key-2").await;
        let (status, error) = executed.unwrap_or_else(|| panic!("no confirmation: {prepare_error:?}"));
        assert_eq!(status, SendStatus::Accepted, "{error:?}");
        assert_eq!(messages_in(&admin_token).await, 1);
        let conn = fixture.open();
        let state: String = conn
            .query_row("SELECT status FROM broker_send_records WHERE request_id = 'p3-live-key-2'", [], |r| r.get(0))
            .unwrap();
        assert_eq!(state, "accepted");
    }))
    .await;
    // Deleted whatever happened above: the topic, then the namespace.
    let (status, body) = admin(&admin_token, reqwest::Method::DELETE, &format!("/persistent/{NAMESPACE}/orders?force=true"), None).await;
    eprintln!("[p3-live] delete topic: {status} {body}");
    let (status, body) = admin(&admin_token, reqwest::Method::DELETE, &format!("/namespaces/{NAMESPACE}"), None).await;
    eprintln!("[p3-live] delete namespace: {status} {body}");
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
    assert_eq!(status, 204, "namespace delete");
}

#[test]
#[ignore = "needs the run-scoped TLS + JWT Pulsar (127.0.0.1:8081 / 6651) and PENGUIN_DAY5_SECURE_DIR"]
fn a_new_pulsar_sends_through_tls_and_a_token_kept_in_the_real_keychain_adapter() {
    let _held = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let dir = PathBuf::from(std::env::var("PENGUIN_DAY5_SECURE_DIR").expect("PENGUIN_DAY5_SECURE_DIR"));
    let fixture = fixture();
    let inner = fixture.clone();
    let outcome = std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(move || {
            tokio::runtime::Runtime::new().unwrap().block_on(live_send(&inner, &dir));
        })
        .unwrap()
        .join();
    clean_up(&fixture);
    if let Err(panic) = outcome {
        std::panic::resume_unwind(panic);
    }
}
