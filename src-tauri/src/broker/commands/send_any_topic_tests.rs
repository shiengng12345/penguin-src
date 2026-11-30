//! A Pulsar made the way the Broker pages make it (`sendAnyTopic`), sending for real: read-only
//! until it holds a send token, then any of its topics, and reading and sending each on its own
//! credential. Against the local-secure profile (`infra/broker/docker-compose.secure.yml`:
//! TLS on 6651, JWT, authorization on), `#[ignore]`d, only in `public/penguin-day5-s1`, which the
//! test creates and deletes.
//!
//! Its credentials are throwaway local ones, read from files and never printed:
//! `PENGUIN_DAY5_SECURE_DIR` holds `ca.cert.pem`, `admin.jwt` (sets the namespace up and tears it
//! down), `day5-reader.jwt` (granted `consume` only) and `day5-sender.jwt` (granted `produce` only).
//!
//! Run alone, so the in-memory credential store below is the process's one:
//! `PENGUIN_DAY5_SECURE_DIR=… cargo test --lib broker::commands::send::any_topic -- --ignored --exact broker::commands::send::any_topic::a_pulsar_made_by_the_pages_sends_to_any_topic_once_it_has_a_send_token`
use super::*;
use crate::broker::commands::connection::{row_to_dto, save_connection_with_adapter};
use crate::broker::commands::lifecycle::{set_token, TokenPurpose};

const ADMIN: &str = "http://127.0.0.1:8081";
const BROKER: &str = "pulsar+ssl://127.0.0.1:6651";
const NAMESPACE: &str = "public/penguin-day5-s1";

fn secret(dir: &std::path::Path, name: &str) -> String {
    std::fs::read_to_string(dir.join(name))
        .unwrap_or_else(|_| panic!("{name} is missing from PENGUIN_DAY5_SECURE_DIR"))
        .trim()
        .to_string()
}

struct Admin {
    http: reqwest::Client,
    token: String,
}

impl Admin {
    /// Every Admin URL this test sends is inside its own namespace.
    fn url(&self, kind: &str, rest: &str) -> String {
        assert!(matches!(kind, "namespaces" | "persistent"));
        format!("{ADMIN}/admin/v2/{kind}/{NAMESPACE}{rest}")
    }

    async fn call(
        &self,
        method: reqwest::Method,
        url: String,
        body: Option<&str>,
    ) -> (u16, String) {
        let mut request = self.http.request(method, &url).bearer_auth(&self.token);
        if let Some(body) = body {
            request = request
                .header("content-type", "application/json")
                .body(body.to_string());
        }
        let answer = request.send().await.expect("admin reachable");
        let status = answer.status().as_u16();
        (status, answer.text().await.unwrap_or_default())
    }

    async fn set_up(&self) {
        let (status, body) = self
            .call(reqwest::Method::PUT, self.url("namespaces", ""), None)
            .await;
        assert_eq!(status, 204, "namespace: {body}");
        for (role, actions) in [
            ("day5-reader", r#"["consume"]"#),
            ("day5-sender", r#"["produce"]"#),
        ] {
            let (status, body) = self
                .call(
                    reqwest::Method::POST,
                    self.url("namespaces", &format!("/permissions/{role}")),
                    Some(actions),
                )
                .await;
            assert_eq!(status, 204, "grant {role}: {body}");
        }
        let (status, body) = self
            .call(
                reqwest::Method::PUT,
                self.url("persistent", "/orders"),
                None,
            )
            .await;
        assert_eq!(status, 204, "topic: {body}");
    }

    async fn tear_down(&self) {
        let (status, body) = self
            .call(
                reqwest::Method::GET,
                self.url("namespaces", "/topics"),
                None,
            )
            .await;
        assert_eq!(status, 200, "topics: {body}");
        let prefix = format!("persistent://{NAMESPACE}/");
        for name in serde_json::from_str::<Vec<String>>(&body).unwrap() {
            let topic = name
                .strip_prefix(&prefix)
                .expect("a topic of this namespace");
            assert!(!topic.contains('/'));
            let (status, body) = self
                .call(
                    reqwest::Method::DELETE,
                    self.url("persistent", &format!("/{topic}?force=true")),
                    None,
                )
                .await;
            assert_eq!(status, 204, "topic delete: {body}");
        }
        let (status, body) = self
            .call(reqwest::Method::DELETE, self.url("namespaces", ""), None)
            .await;
        assert_eq!(status, 204, "namespace delete: {body}");
    }

    async fn messages_in(&self, topic: &str) -> u64 {
        let (status, body) = self
            .call(
                reqwest::Method::GET,
                self.url("persistent", &format!("/{topic}/stats")),
                None,
            )
            .await;
        assert_eq!(status, 200, "stats: {body}");
        serde_json::from_str::<serde_json::Value>(&body).unwrap()["msgInCounter"]
            .as_u64()
            .unwrap()
    }
}

fn draft(body: &str) -> SendPrepareRequest {
    SendPrepareRequest {
        connection_id: "day5".into(),
        topic: SendTopic {
            tenant: "public".into(),
            namespace: "penguin-day5-s1".into(),
            topic: "orders".into(),
            persistent: true,
        },
        payload: body.into(),
        payload_encoding: PayloadEncoding::Json,
        key: None,
        key_encoding: crate::broker::send::KeyEncoding::Utf8,
        properties: Vec::new(),
        event_time_ms: None,
    }
}

/// One press of Send: prepare, then execute with the confirmation it gave.
async fn press(
    conn: &mut rusqlite::Connection,
    body: &str,
    key: &str,
) -> (SendPrepareResponse, Option<SendExecuteResponse>) {
    tokio::time::sleep(Duration::from_millis(MIN_SEND_INTERVAL_MS as u64 + 50)).await;
    let prepared = send_prepare_in(conn, draft(body), Some(key.into()), super::super::now_ms())
        .await
        .unwrap();
    let Some(token) = prepared.confirmation_token.clone() else {
        return (prepared, None);
    };
    let executed = send_execute_in(
        conn,
        SendExecuteRequest {
            request_id: prepared.request_id.clone(),
            confirmation_token: token,
        },
        super::super::now_ms(),
    )
    .await
    .unwrap();
    (prepared, Some(executed))
}

async fn live_body(dir: &std::path::Path, admin: &Admin) {
    let keychain = crate::rest::keychain::active_adapter();
    let mut conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    // What Add Pulsar saves: the connection, a read token of its own, no send token yet.
    let row = ConnectionRow {
        id: "day5".into(),
        kind: "pulsar".into(),
        environment_kind: "qat".into(),
        config_version: 1,
        name: "day5".into(),
        color: "blue".into(),
        admin_url: ADMIN.into(),
        broker_url: BROKER.into(),
        auth_type: "jwt".into(),
        secret_handle_id: None,
        default_tenant: "public".into(),
        default_namespace: "penguin-day5-s1".into(),
        read_only: false,
        tls_verify: true,
        tls_ca_path: Some(dir.join("ca.cert.pem").to_string_lossy().into_owned()),
        timeout_ms: 10_000,
        last_status: "unknown".into(),
        last_checked_at: None,
        broker_version: None,
        capabilities_json: None,
        created_at: 1,
        updated_at: 1,
    };
    let made = super::super::connection::ConnectionDto {
        send_any_topic: true,
        ..row_to_dto(&row, None)
    };
    save_connection_with_adapter(
        &mut conn,
        made,
        Some(secret(dir, "day5-reader.jwt")),
        None,
        keychain,
    )
    .unwrap();
    assert!(
        store::get_connection(&conn, "day5")
            .unwrap()
            .unwrap()
            .read_only
    );

    // Without a send token: refused before anything reaches the broker, saying why.
    let (refused, executed) = press(&mut conn, r#"{"n":1}"#, "day5-key-1").await;
    assert!(executed.is_none());
    assert_eq!(refused.error.unwrap().code, "produceCredentialMissing");
    assert_eq!(admin.messages_in("orders").await, 0);

    // A send token the broker does not let write (the read token's role): refused, nothing sent.
    set_token(
        &mut conn,
        keychain,
        "day5",
        TokenPurpose::Send,
        secret(dir, "day5-reader.jwt"),
        2,
    )
    .unwrap();
    assert!(
        !store::get_connection(&conn, "day5")
            .unwrap()
            .unwrap()
            .read_only
    );
    let (prepared, executed) = press(&mut conn, r#"{"n":2}"#, "day5-key-2").await;
    let outcome = executed.expect("a confirmation was issued");
    assert_ne!(
        outcome.status,
        SendStatus::Accepted,
        "{:?} {:?}",
        prepared.error,
        outcome.error
    );
    assert!(
        !outcome.error.as_ref().unwrap().may_have_published,
        "{:?}",
        outcome.error
    );
    assert_eq!(admin.messages_in("orders").await, 0);

    // The send token: sent, to a topic no list names, on the sender's role alone.
    set_token(
        &mut conn,
        keychain,
        "day5",
        TokenPurpose::Send,
        secret(dir, "day5-sender.jwt"),
        3,
    )
    .unwrap();
    let (prepared, executed) = press(&mut conn, r#"{"n":3}"#, "day5-key-3").await;
    let outcome = executed.expect("a confirmation was issued");
    assert_eq!(
        outcome.status,
        SendStatus::Accepted,
        "{:?} {:?}",
        prepared.error,
        outcome.error
    );
    assert_eq!(admin.messages_in("orders").await, 1);
    let ledger = send_ledger::get_row(&conn, "day5-key-3", super::super::now_ms())
        .unwrap()
        .unwrap();
    assert_eq!(ledger.state, "ACKED");
    let record = store::get_send_record(&conn, "day5-key-3")
        .unwrap()
        .unwrap();
    assert_eq!(
        record.allow_rule.as_deref(),
        Some(crate::broker::send::ANY_TOPIC_RULE)
    );
    // Reading and sending stayed apart: two handles, two values.
    let policy = store::get_produce_policy(&conn, "day5").unwrap().unwrap();
    let read_handle = store::get_connection(&conn, "day5")
        .unwrap()
        .unwrap()
        .secret_handle_id
        .unwrap();
    assert_ne!(
        Some(read_handle.as_str()),
        policy.produce_secret_handle_id.as_deref()
    );
}

#[test]
#[ignore = "needs the local-secure Pulsar (127.0.0.1:8081 / 6651) and PENGUIN_DAY5_SECURE_DIR"]
fn a_pulsar_made_by_the_pages_sends_to_any_topic_once_it_has_a_send_token() {
    // Before anything reads the credential store: this process's is in memory, never the login one.
    crate::rest::keychain::set_adapter_for_tests(Box::new(
        crate::rest::keychain::MockKeychain::new(),
    ));
    let dir = std::path::PathBuf::from(
        std::env::var("PENGUIN_DAY5_SECURE_DIR").expect("PENGUIN_DAY5_SECURE_DIR"),
    );
    std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(move || {
            let runtime = tokio::runtime::Runtime::new().unwrap();
            runtime.block_on(async {
                let admin = Admin {
                    http: reqwest::Client::new(),
                    token: secret(&dir, "admin.jwt"),
                };
                admin.set_up().await;
                let outcome = futures::FutureExt::catch_unwind(std::panic::AssertUnwindSafe(
                    live_body(&dir, &admin),
                ))
                .await;
                // Deleted whatever happened above.
                admin.tear_down().await;
                if let Err(panic) = outcome {
                    std::panic::resume_unwind(panic);
                }
            })
        })
        .unwrap()
        .join()
        .unwrap();
}
