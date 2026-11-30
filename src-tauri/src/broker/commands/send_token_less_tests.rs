//! A Pulsar that needs no token (auth none, e.g. one on this computer), made by the Broker pages:
//! writable with no token at all, and every send still prepared and waiting for its confirmation.
//! Nothing here reaches a broker: the admin address is a local stand-in that answers the three
//! reads prepare makes (the topic lists and the schema); the service address is never dialled.
use super::*;
use crate::broker::commands::connection::{row_to_dto, save_connection_with_adapter, ConnectionDto};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// Answers each expected GET once, in order, and fails the test on any other request.
async fn admin_answering(answers: Vec<(&'static str, u16, &'static str)>) -> (String, tokio::task::JoinHandle<()>) {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let server = tokio::spawn(async move {
        for (path, status, body) in answers {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut request = Vec::new();
            let mut buffer = [0_u8; 1024];
            while !request.windows(4).any(|w| w == b"\r\n\r\n") {
                let read = stream.read(&mut buffer).await.unwrap();
                if read == 0 { break }
                request.extend_from_slice(&buffer[..read]);
            }
            let first = String::from_utf8_lossy(&request).lines().next().unwrap_or_default().to_string();
            assert_eq!(first, format!("GET {path} HTTP/1.1"));
            assert!(!String::from_utf8_lossy(&request).to_ascii_lowercase().contains("authorization:"), "no token is sent");
            let answer = format!("HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len());
            stream.write_all(answer.as_bytes()).await.unwrap();
        }
    });
    (url, server)
}

fn local(admin_url: String) -> ConnectionRow {
    ConnectionRow {
        id: "local".into(),
        kind: "pulsar".into(),
        environment_kind: "unknown".into(),
        config_version: 1,
        name: "Local".into(),
        color: "blue".into(),
        admin_url,
        // Never dialled: prepare produces nothing.
        broker_url: "pulsar://127.0.0.1:9".into(),
        auth_type: "none".into(),
        secret_handle_id: None,
        default_tenant: "public".into(),
        default_namespace: "default".into(),
        read_only: true,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 5_000,
        last_status: "unknown".into(),
        last_checked_at: None,
        broker_version: None,
        capabilities_json: None,
        created_at: 1,
        updated_at: 1,
    }
}

#[tokio::test]
async fn a_token_less_pulsar_passes_the_send_preflight_and_still_waits_for_confirmation() {
    let (admin_url, server) = admin_answering(vec![
        ("/admin/v2/persistent/public/default", 200, r#"["persistent://public/default/orders"]"#),
        ("/admin/v2/persistent/public/default/partitioned", 200, "[]"),
        ("/admin/v2/schemas/public/default/orders/schema", 404, r#"{"reason":"Not Found"}"#),
    ])
    .await;
    let mut conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    // What Add Pulsar saves for a Pulsar that needs no token: no token at all, and the draft's read-only ignored.
    let keychain = crate::rest::keychain::MockKeychain::new();
    let made = ConnectionDto { send_any_topic: true, ..row_to_dto(&local(admin_url), None) };
    save_connection_with_adapter(&mut conn, made, None, None, &keychain).unwrap();
    assert!(!store::get_connection(&conn, "local").unwrap().unwrap().read_only);

    let request = SendPrepareRequest {
        connection_id: "local".into(),
        topic: SendTopic { tenant: "public".into(), namespace: "default".into(), topic: "orders".into(), persistent: true },
        payload: r#"{"refund":1}"#.into(),
        payload_encoding: PayloadEncoding::Json,
        key: None,
        key_encoding: crate::broker::send::KeyEncoding::Utf8,
        properties: Vec::new(),
        event_time_ms: None,
    };
    let key = "019a0000-0000-7000-8000-0000000000aa";
    let prepared = send_prepare_in(&mut conn, request, Some(key.into()), super::super::now_ms()).await.unwrap();
    server.await.unwrap();
    // Through the preflight (no "no send token"), to the confirmation the owner still has to give.
    assert_eq!(prepared.error.as_ref().map(|e| e.code.as_str()), None, "{:?}", prepared.error);
    assert_eq!(prepared.status, SendStatus::AwaitingConfirmation);
    assert!(prepared.confirmation_token.is_some());
    assert_eq!(prepared.preview.as_ref().unwrap().allow_rule, crate::broker::send::ANY_TOPIC_RULE);
    let record = store::get_send_record(&conn, key).unwrap().unwrap();
    assert_eq!(record.status, "awaitingConfirmation");
    assert_eq!(record.started_at, None, "nothing was sent: prepare never produces");
}
