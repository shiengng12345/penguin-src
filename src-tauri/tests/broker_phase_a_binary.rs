//! Phase A production-adapter tests.
//!
//! These tests deliberately call `broker::adapters::pulsar::binary`, not the
//! `pulsar` crate directly.  The direct crate tests in `broker_secure_tls.rs`
//! are D0 infrastructure evidence; they do not prove that the shipped
//! adapter applies the connection's auth/TLS configuration.
//!
//! Start the isolated secure fixture before running the ignored suite:
//! `docker compose -f infra/broker/docker-compose.secure.yml up -d`
//!
//! The fixture outputs are gitignored and must exist under
//! `infra/broker/secure/`; no token content is printed by this test.

use futures::{SinkExt, StreamExt};
use penguin_lib::broker::adapters::pulsar::binary::{self, BinaryClientConfig, BinaryError};
use pulsar::{
    consumer::InitialPosition,
    message::{proto, BaseCommand, Codec, Message as PulsarMessage},
    Authentication, ConsumerOptions, Pulsar, TokioExecutor,
};
use std::sync::atomic::{AtomicU64, AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tokio::net::TcpListener;

const TLS_URL: &str = "pulsar+ssl://127.0.0.1:6651";
const CORRECT_CA: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/ca.cert.pem"
);
const WRONG_CA: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/wrong-ca.cert.pem"
);
const ADMIN_JWT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/admin.jwt"
);
const NOBODY_JWT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/nobody.jwt"
);
const EXPIRED_JWT: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/expired.jwt"
);

fn admin_token() -> String {
    std::fs::read_to_string(ADMIN_JWT)
        .expect("admin.jwt must exist — run infra/broker/secure/generate-keys.sh")
        .trim()
        .to_string()
}

fn nobody_token() -> String {
    std::fs::read_to_string(NOBODY_JWT)
        .expect("nobody.jwt must exist — run infra/broker/secure/generate-keys.sh")
        .trim()
        .to_string()
}

fn secure_config(ca_path: &str, token: Option<String>) -> BinaryClientConfig {
    BinaryClientConfig {
        broker_url: TLS_URL.to_string(),
        auth_type: "jwt".to_string(),
        token,
        tls_verify: true,
        tls_ca_path: Some(ca_path.to_string()),
        timeout_ms: 10_000,
    }
}

async fn wait_for_secure_fixture() {
    let client = reqwest::Client::new();
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let admin_ready = client
            .get("http://127.0.0.1:8081/admin/v2/brokers/version")
            .send()
            .await
            .is_ok();
        let binary_ready = tokio::net::TcpStream::connect("127.0.0.1:6651")
            .await
            .is_ok();
        if admin_ready && binary_ready {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "secure Pulsar fixture did not become ready within 60s"
        );
        tokio::time::sleep(Duration::from_millis(250)).await;
    }
}

#[derive(Debug)]
struct RawMessage {
    payload: Vec<u8>,
    properties: Vec<(String, String)>,
    key: Option<Vec<u8>>,
    partition: Option<i32>,
    subscription: String,
}

async fn read_one(config: &BinaryClientConfig, topic: &str) -> Result<RawMessage, String> {
    let ca = std::fs::read(config.tls_ca_path.as_deref().ok_or("CA path missing")?)
        .map_err(|e| e.to_string())?;
    let pulsar = Pulsar::builder(config.broker_url.clone(), TokioExecutor)
        .with_certificate_chain(ca)
        .with_tls_hostname_verification_enabled(config.tls_verify)
        .with_auth(Authentication {
            name: "token".into(),
            data: config.token.clone().ok_or("token missing")?.into_bytes(),
        })
        .never_create_topics()
        .with_limits(EVIDENCE_READER_FRAMES)
        .build()
        .await
        .map_err(|e| e.to_string())?;
    let mut reader = pulsar
        .reader()
        .with_topic(topic)
        .with_options(capped_reader(ConsumerOptions {
            initial_position: InitialPosition::Earliest,
            ..Default::default()
        }))
        .into_reader::<Vec<u8>>()
        .await
        .map_err(|e| e.to_string())?;
    let subscription = reader.subscription().to_string();
    let message = tokio::time::timeout(
        std::time::Duration::from_millis(config.timeout_ms),
        reader.next(),
    )
    .await
    .map_err(|_| "reader timed out".to_string())?
    .ok_or_else(|| "reader ended without a message".to_string())?
    .map_err(|e| e.to_string())?;
    let payload = message.payload.data.clone();
    let properties = message
        .payload
        .metadata
        .properties
        .iter()
        .map(|property| (property.key.clone(), property.value.clone()))
        .collect();
    let key = message.key_bytes().map_err(|e| e.to_string())?;
    let partition = message
        .message_id()
        .partition
        .filter(|partition| *partition >= 0);
    drop(reader);
    Ok(RawMessage {
        payload,
        properties,
        key,
        partition,
        subscription,
    })
}

async fn read_one_from_partitioned_topic(
    config: &BinaryClientConfig,
    topic: &str,
) -> Result<(i32, RawMessage), String> {
    let ca = std::fs::read(config.tls_ca_path.as_deref().ok_or("CA path missing")?)
        .map_err(|e| e.to_string())?;
    let pulsar = Pulsar::builder(config.broker_url.clone(), TokioExecutor)
        .with_certificate_chain(ca)
        .with_tls_hostname_verification_enabled(config.tls_verify)
        .with_auth(Authentication {
            name: "token".into(),
            data: config.token.clone().ok_or("token missing")?.into_bytes(),
        })
        .build()
        .await
        .map_err(|e| e.to_string())?;
    let topics: Vec<String> = (0..2)
        .map(|partition| format!("{topic}-partition-{partition}"))
        .collect();
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_err(|error| error.to_string())?
        .as_nanos();
    let subscription = format!(
        "phase_a_partitioned_reader_{}_{}",
        std::process::id(),
        nonce
    );
    let mut consumer = pulsar
        .consumer()
        .with_topics(&topics)
        .with_subscription(&subscription)
        .with_options(ConsumerOptions {
            initial_position: InitialPosition::Earliest,
            ..Default::default()
        })
        .build::<Vec<u8>>()
        .await
        .map_err(|e| e.to_string())?;
    let message = tokio::time::timeout(Duration::from_millis(config.timeout_ms), consumer.next())
        .await
        .map_err(|_| "partitioned consumer timed out".to_string())?
        .ok_or_else(|| "partitioned consumer ended without a message".to_string())?
        .map_err(|e| e.to_string())?;
    let partition = topics
        .iter()
        .position(|candidate| candidate == &message.topic)
        .ok_or_else(|| format!("consumer returned unexpected topic {}", message.topic))?
        as i32;
    let payload = message.payload.data.clone();
    let properties = message
        .payload
        .metadata
        .properties
        .iter()
        .map(|property| (property.key.clone(), property.value.clone()))
        .collect();
    let key = message.key_bytes().map_err(|e| e.to_string())?;
    drop(consumer);
    Ok((
        partition,
        RawMessage {
            payload,
            properties,
            key,
            partition: Some(partition),
            subscription,
        },
    ))
}

fn run_topic(label: &str) -> String {
    static SEQUENCE: AtomicU64 = AtomicU64::new(0);
    let nonce = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .expect("system clock must be after the Unix epoch")
        .as_nanos();
    let sequence = SEQUENCE.fetch_add(1, Ordering::Relaxed);
    format!(
        "persistent://public/default/broker-phase-a-{label}-{}-{nonce}-{sequence}",
        std::process::id()
    )
}

fn short_topic_name(topic: &str) -> Result<&str, String> {
    let short_name = topic
        .strip_prefix("persistent://public/default/")
        .ok_or_else(|| format!("unexpected test topic name: {topic}"))?;
    if short_name.is_empty() || short_name.contains('/') {
        return Err(format!("unexpected test topic path: {topic}"));
    }
    Ok(short_name)
}

async fn create_topic(topic: &str, token: &str) -> Result<(), String> {
    if topic_exists(topic, token).await {
        return Err(format!("run-scoped topic collision before create: {topic}"));
    }
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .put(format!(
            "http://127.0.0.1:8081/admin/v2/persistent/public/default/{short_name}"
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("create topic request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!("create topic returned {}", response.status()));
    }
    if !topic_exists(topic, token).await {
        let cleanup = delete_topic(topic, token).await;
        return Err(format!(
            "created topic was not visible in the topic list; cleanup: {cleanup:?}"
        ));
    }
    Ok(())
}

async fn register_string_schema(topic: &str, token: &str) -> Result<(), String> {
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .post(format!(
            "http://127.0.0.1:8081/admin/v2/schemas/public/default/{short_name}/schema"
        ))
        .bearer_auth(token)
        .json(&serde_json::json!({
            "type": "STRING",
            "schema": "",
            "properties": {"phase": "A"}
        }))
        .send()
        .await
        .map_err(|error| format!("register schema request failed: {error}"))?;
    if response.status().is_success() {
        Ok(())
    } else {
        Err(format!("register schema returned {}", response.status()))
    }
}

async fn read_schema(topic: &str, token: &str) -> Result<serde_json::Value, String> {
    let short_name = short_topic_name(topic)?;
    reqwest::Client::new()
        .get(format!(
            "http://127.0.0.1:8081/admin/v2/schemas/public/default/{short_name}/schema"
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("read schema request failed: {error}"))?
        .error_for_status()
        .map_err(|error| format!("read schema returned an error: {error}"))?
        .json()
        .await
        .map_err(|error| format!("schema response was not JSON: {error}"))
}

async fn delete_schema(topic: &str, token: &str) -> Result<(), String> {
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .delete(format!(
            "http://127.0.0.1:8081/admin/v2/schemas/public/default/{short_name}/schema"
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("delete schema request failed: {error}"))?;
    if response.status().is_success() || response.status().as_u16() == 404 {
        Ok(())
    } else {
        Err(format!("delete schema returned {}", response.status()))
    }
}

async fn delete_topic(topic: &str, token: &str) -> Result<(), String> {
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .delete(format!(
            "http://127.0.0.1:8081/admin/v2/persistent/public/default/{short_name}"
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("delete topic request failed: {error}"))?;
    if response.status().is_success() || response.status().as_u16() == 404 {
        Ok(())
    } else {
        Err(format!("delete topic returned {}", response.status()))
    }
}

async fn delete_subscription(topic: &str, subscription: &str, token: &str) -> Result<(), String> {
    if !subscription
        .chars()
        .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
    {
        return Err("reader subscription contains an unexpected path character".to_string());
    }
    let short_name = short_topic_name(topic)?;
    // Reader::drop sends unsubscribe asynchronously. Give the broker a short
    // window to remove the non-durable cursor before deleting the topic. A
    // bounded retry handles the broker's transient 412 while preserving the
    // no-force-delete ownership rule.
    let client = reqwest::Client::new();
    let url = format!(
        "http://127.0.0.1:8081/admin/v2/persistent/public/default/{short_name}/subscription/{subscription}"
    );
    let mut last_status = None;
    for attempt in 0..5 {
        tokio::time::sleep(Duration::from_millis(if attempt == 0 { 150 } else { 100 })).await;
        let response = client
            .delete(&url)
            .bearer_auth(token)
            .send()
            .await
            .map_err(|error| format!("delete reader subscription request failed: {error}"))?;
        let status = response.status();
        if status.is_success() || status.as_u16() == 404 {
            return Ok(());
        }
        last_status = Some(status);
        if !matches!(status.as_u16(), 409 | 412 | 429 | 500..=599) {
            break;
        }
    }
    Err(format!(
        "delete reader subscription returned {} after bounded retry",
        last_status.expect("subscription cleanup must record its final HTTP status")
    ))
}

async fn topic_exists(topic: &str, token: &str) -> bool {
    let response = reqwest::Client::new()
        .get("http://127.0.0.1:8081/admin/v2/persistent/public/default")
        .bearer_auth(token)
        .send()
        .await
        .expect("secure Admin REST must be reachable");
    let names: Vec<String> = response.json().await.expect("topic list must be JSON");
    names.iter().any(|name| name == topic)
}

async fn partitioned_topic_exists(topic: &str, token: &str) -> Result<bool, String> {
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .get(format!(
            "http://127.0.0.1:8081/admin/v2/persistent/public/default/{short_name}/partitions"
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("partition metadata request failed: {error}"))?;
    match response.status().as_u16() {
        200 => Ok(true),
        404 => Ok(false),
        status => Err(format!("partition metadata returned HTTP {status}")),
    }
}

async fn create_partitioned_topic(topic: &str, token: &str) -> Result<(), String> {
    if partitioned_topic_exists(topic, token).await? {
        return Err(format!("run-scoped partitioned topic collision: {topic}"));
    }
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .put(format!(
            "http://127.0.0.1:8081/admin/v2/persistent/public/default/{short_name}/partitions"
        ))
        .bearer_auth(token)
        .header("Content-Type", "application/json")
        .body("2")
        .send()
        .await
        .map_err(|error| format!("create partitioned topic request failed: {error}"))?;
    if !response.status().is_success() {
        return Err(format!(
            "create partitioned topic returned {}",
            response.status()
        ));
    }
    if !partitioned_topic_exists(topic, token).await? {
        let cleanup = delete_partitioned_topic(topic, token).await;
        return Err(format!(
            "created partitioned topic was not visible in Admin REST; cleanup: {cleanup:?}"
        ));
    }
    Ok(())
}

async fn delete_partitioned_topic(topic: &str, token: &str) -> Result<(), String> {
    let short_name = short_topic_name(topic)?;
    let response = reqwest::Client::new()
        .delete(format!(
            "http://127.0.0.1:8081/admin/v2/persistent/public/default/{short_name}/partitions"
        ))
        .bearer_auth(token)
        .send()
        .await
        .map_err(|error| format!("delete partitioned topic request failed: {error}"))?;
    if response.status().is_success() || response.status().as_u16() == 404 {
        Ok(())
    } else {
        Err(format!(
            "delete partitioned topic returned {}",
            response.status()
        ))
    }
}

#[test]
fn jwt_configuration_requires_a_secret_without_exposing_one() {
    let config = secure_config(CORRECT_CA, None);
    let err = config
        .validate()
        .expect_err("JWT without a token must be rejected before dialing");
    assert!(matches!(err, BinaryError::Configuration(_)));
    assert!(!err.to_string().contains("admin.jwt"));
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_probe_accepts_valid_jwt_and_ca() {
    wait_for_secure_fixture().await;
    binary::probe(&secure_config(CORRECT_CA, Some(admin_token())))
        .await
        .expect("the production binary adapter must apply JWT + CA + hostname verification");
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_probe_reports_wrong_ca_as_tls() {
    wait_for_secure_fixture().await;
    let err = binary::probe(&secure_config(WRONG_CA, Some(admin_token())))
        .await
        .expect_err("an unrelated CA must fail the production adapter");
    assert!(
        matches!(err, BinaryError::Tls(_)),
        "wrong CA was classified as {err:?}"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_probe_reports_hostname_mismatch_as_tls() {
    wait_for_secure_fixture().await;
    let mut config = secure_config(CORRECT_CA, Some(admin_token()));
    // The fixture certificate includes only the 127.0.0.1 IP SAN, not the
    // localhost DNS name. TCP still reaches the broker; only hostname
    // validation should reject the connection.
    config.broker_url = "pulsar+ssl://localhost:6651".to_string();
    let err = binary::probe(&config)
        .await
        .expect_err("a host outside the certificate SAN must fail the adapter");
    assert!(
        matches!(err, BinaryError::Tls(_)),
        "hostname mismatch was classified as {err:?}"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_probe_reports_invalid_jwt_as_authentication() {
    wait_for_secure_fixture().await;
    let err = binary::probe(&secure_config(CORRECT_CA, Some("not-a-jwt".to_string())))
        .await
        .expect_err("the secure broker must reject an invalid JWT");
    assert!(
        matches!(err, BinaryError::Authentication(_)),
        "invalid token was classified as {err:?}"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_probe_reports_an_expired_jwt_as_authentication() {
    wait_for_secure_fixture().await;
    let expired = std::fs::read_to_string(EXPIRED_JWT)
        .expect("expired.jwt must exist — run infra/broker/secure/generate-keys.sh")
        .trim()
        .to_string();
    let err = binary::probe(&secure_config(CORRECT_CA, Some(expired)))
        .await
        .expect_err("the secure broker must reject an expired JWT");
    assert!(
        matches!(err, BinaryError::Authentication(_)),
        "expired token was classified as {err:?}"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_producer_reports_authorization_denied_as_rejected() {
    wait_for_secure_fixture().await;
    let admin = admin_token();
    let topic = run_topic("authorization-denied");
    create_topic(&topic, &admin)
        .await
        .expect("admin must create the owned topic before the no-permission send");
    let denied_config = secure_config(CORRECT_CA, Some(nobody_token()));

    let result =
        binary::produce_one(&denied_config, &topic, b"must-be-rejected".to_vec(), vec![]).await;

    delete_topic(&topic, &admin)
        .await
        .expect("owned authorization fixture cleanup must succeed");
    assert!(
        !topic_exists(&topic, &admin).await,
        "authorization fixture topic survived cleanup"
    );
    assert!(
        matches!(result, Err(BinaryError::Authorization(_))),
        "authorization denial must be Rejected/Authorization, not an unknown transport error: {result:?}"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_producer_preserves_raw_payload_key_properties_and_receipt() {
    wait_for_secure_fixture().await;
    let config = secure_config(CORRECT_CA, Some(admin_token()));
    let token = config.token.clone().expect("test token");
    let topic = run_topic("roundtrip");
    create_topic(&topic, &token)
        .await
        .expect("run-scoped round-trip topic must be created explicitly");
    let receipt = binary::produce_one_with_key_receipt(
        &config,
        &topic,
        vec![0, 1, 2, 255],
        vec![
            ("phase".into(), "A".into()),
            ("run_topic".into(), topic.clone()),
        ],
        Some(vec![0, 255, 16]),
    )
    .await;
    let message = if receipt.is_ok() {
        Some(read_one(&config, &topic).await)
    } else {
        None
    };

    if let Some(Ok(message)) = &message {
        delete_subscription(&topic, &message.subscription, &token)
            .await
            .expect("owned reader subscription cleanup must succeed");
    }
    delete_topic(&topic, &token)
        .await
        .expect("owned round-trip topic cleanup must succeed");
    let receipt =
        receipt.expect("producer must return a broker receipt for the isolated fixture topic");
    assert!(!receipt.message_id.is_empty());
    assert!(
        receipt.producer_closed,
        "the producer close handshake must complete after receipt"
    );
    let message = message
        .expect("reader should have been attempted after a successful send")
        .expect("test-only reader must observe the isolated message");
    assert_eq!(message.payload, vec![0, 1, 2, 255]);
    assert_eq!(message.key, Some(vec![0, 255, 16]));
    let mut properties = message.properties;
    properties.sort();
    let mut expected_properties = vec![
        ("phase".into(), "A".into()),
        ("run_topic".into(), topic.clone()),
    ];
    expected_properties.sort();
    assert_eq!(properties, expected_properties);
    assert!(
        !topic_exists(&topic, &token).await,
        "round-trip fixture topic survived cleanup"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn raw_send_does_not_register_or_update_an_existing_schema() {
    wait_for_secure_fixture().await;
    let config = secure_config(CORRECT_CA, Some(admin_token()));
    let token = config.token.clone().expect("test token");
    let topic = run_topic("schema");
    create_topic(&topic, &token)
        .await
        .expect("run-scoped schema topic must be created explicitly");
    register_string_schema(&topic, &token)
        .await
        .expect("secure Admin REST must register the owned schema fixture");
    let schema_before = read_schema(&topic, &token)
        .await
        .expect("registered schema must be readable before the raw send");

    let send_result = binary::produce_one(
        &config,
        &topic,
        b"phase-a-raw-payload".to_vec(),
        vec![("run_topic".into(), topic.clone())],
    )
    .await;
    let schema_after = read_schema(&topic, &token)
        .await
        .expect("schema must remain readable after the raw send attempt");

    delete_schema(&topic, &token)
        .await
        .expect("owned schema cleanup must succeed");
    delete_topic(&topic, &token)
        .await
        .expect("owned schema topic cleanup must succeed");

    assert_eq!(
        schema_after, schema_before,
        "raw send changed the registered schema"
    );
    assert!(
        send_result.is_ok() || matches!(&send_result, Err(BinaryError::Produce(_))),
        "raw send must either be accepted or explicitly rejected by schema/producer policy: {send_result:?}"
    );
    assert!(
        !topic_exists(&topic, &token).await,
        "schema fixture topic survived cleanup"
    );
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn two_shared_producers_do_not_fence_each_other() {
    wait_for_secure_fixture().await;
    let config = secure_config(CORRECT_CA, Some(admin_token()));
    let token = config.token.clone().expect("test token");
    let topic = run_topic("shared");
    create_topic(&topic, &token)
        .await
        .expect("run-scoped shared topic must be created explicitly");
    let first = binary::produce_one(
        &config,
        &topic,
        format!("shared-1-{topic}").into_bytes(),
        vec![("run_topic".into(), topic.clone())],
    );
    let second = binary::produce_one(
        &config,
        &topic,
        format!("shared-2-{topic}").into_bytes(),
        vec![("run_topic".into(), topic.clone())],
    );
    let (first, second) = tokio::join!(first, second);
    let third = binary::produce_one(
        &config,
        &topic,
        format!("shared-3-after-concurrency-{topic}").into_bytes(),
        vec![("run_topic".into(), topic.clone())],
    )
    .await;
    delete_topic(&topic, &token)
        .await
        .expect("owned shared topic cleanup must succeed");
    assert!(first.is_ok(), "first shared producer failed: {first:?}");
    assert!(second.is_ok(), "second shared producer failed: {second:?}");
    assert!(
        third.is_ok(),
        "existing Shared producer path did not remain usable: {third:?}"
    );
    assert!(
        !topic_exists(&topic, &token).await,
        "shared fixture topic survived cleanup"
    );
}

#[tokio::test]
async fn shared_publishers_are_alive_at_the_same_time_before_receipts() {
    let (broker_url, mut both_producers_ready, server) = simultaneous_shared_peer().await;
    let config = BinaryClientConfig {
        broker_url,
        auth_type: "none".into(),
        token: None,
        tls_verify: false,
        tls_ca_path: None,
        timeout_ms: 1_000,
    };
    let topic = run_topic("fake-shared");

    let first_config = config.clone();
    let first_topic = topic.clone();
    let first = tokio::spawn(async move {
        binary::produce_one(
            &first_config,
            &first_topic,
            b"shared-first".to_vec(),
            vec![],
        )
        .await
    });
    let second_config = config.clone();
    let second_topic = topic.clone();
    let second = tokio::spawn(async move {
        binary::produce_one(
            &second_config,
            &second_topic,
            b"shared-second".to_vec(),
            vec![],
        )
        .await
    });

    tokio::time::timeout(Duration::from_secs(2), both_producers_ready.recv())
        .await
        .expect("two producers did not reach the fake broker together")
        .expect("shared peer readiness signal");

    let first = first.await.expect("first producer task");
    let second = second.await.expect("second producer task");
    assert!(
        first.is_ok(),
        "first simultaneous Shared producer failed: {first:?}"
    );
    assert!(
        second.is_ok(),
        "second simultaneous Shared producer failed: {second:?}"
    );
    server.await.expect("simultaneous Shared peer must finish");
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn producer_does_not_auto_create_a_missing_topic() {
    wait_for_secure_fixture().await;
    let config = secure_config(CORRECT_CA, Some(admin_token()));
    let token = config.token.clone().expect("test token");
    let topic = run_topic("must-not-auto-create");
    assert!(
        !topic_exists(&topic, &token).await,
        "run-scoped topic unexpectedly exists"
    );

    let result = binary::produce_one(&config, &topic, b"must-not-create".to_vec(), vec![]).await;

    assert!(
        matches!(result, Err(BinaryError::Produce(_))),
        "a missing topic must be a typed producer rejection, not an ambiguous transport result: {result:?}"
    );
    let residue = topic_exists(&topic, &token).await;
    if residue {
        delete_topic(&topic, &token)
            .await
            .expect("unexpected auto-created topic must still be cleaned up");
    }
    assert!(!residue, "producer auto-created a missing topic");
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn shipped_binary_producer_handles_an_existing_partitioned_topic() {
    wait_for_secure_fixture().await;
    let config = secure_config(CORRECT_CA, Some(admin_token()));
    let token = config.token.clone().expect("test token");
    let topic = run_topic("partitioned");
    create_partitioned_topic(&topic, &token)
        .await
        .expect("run-scoped partitioned topic must be created explicitly");

    let result = binary::produce_one_with_key_receipt(
        &config,
        &topic,
        format!("partitioned-phase-a-{topic}").into_bytes(),
        vec![
            ("phase".into(), "A-partitioned".into()),
            ("run_topic".into(), topic.clone()),
        ],
        None,
    )
    .await;

    let message = if result.is_ok() {
        Some(read_one_from_partitioned_topic(&config, &topic).await)
    } else {
        None
    };
    if let Some(Ok((_partition, message))) = &message {
        for partition in 0..2 {
            delete_subscription(
                &format!("{topic}-partition-{partition}"),
                &message.subscription,
                &token,
            )
            .await
            .expect("partitioned reader subscription cleanup must succeed");
        }
    }

    delete_partitioned_topic(&topic, &token)
        .await
        .expect("owned partitioned topic cleanup must succeed");
    assert!(
        !partitioned_topic_exists(&topic, &token)
            .await
            .expect("partitioned topic cleanup check must succeed"),
        "partitioned fixture topic survived cleanup"
    );
    let receipt = result.expect("producer must lookup and send to an existing partitioned topic");
    let (reader_partition, message) = message
        .expect("partitioned reader should have been attempted after a successful send")
        .expect("partitioned reader must observe the isolated message");
    eprintln!("phase-a partition receipt={receipt:?} readerPartition={reader_partition}");
    assert!(
        receipt.partition == Some(reader_partition),
        "partitioned receipt must preserve the selected partition: receipt={receipt:?} reader={reader_partition}"
    );
    assert_eq!(
        message.partition, receipt.partition,
        "receipt and durable message partition must match"
    );
}

async fn silent_tls_peer() -> (
    String,
    tokio::task::JoinHandle<()>,
    tokio::sync::oneshot::Receiver<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind a local silent TLS peer");
    let address = listener.local_addr().expect("local peer address");
    let (accepted_tx, accepted_rx) = tokio::sync::oneshot::channel();
    let task = tokio::spawn(async move {
        let (socket, _) = listener.accept().await.expect("accept TLS probe");
        let _ = accepted_tx.send(());
        tokio::time::sleep(Duration::from_secs(30)).await;
        drop(socket);
    });
    (format!("pulsar+ssl://{address}"), task, accepted_rx)
}

#[tokio::test]
#[ignore = "controlled local fault injection; run the Phase A fault suite explicitly"]
async fn shipped_binary_probe_times_out_against_a_silent_tls_peer() {
    let (broker_url, peer, accepted) = silent_tls_peer().await;
    let config = BinaryClientConfig {
        broker_url,
        auth_type: "none".into(),
        token: None,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 150,
    };
    let started = Instant::now();
    let probe = tokio::spawn(async move { binary::probe(&config).await });
    // This is only a harness synchronization guard. Keep the product's
    // configured timeout assertion below strict; allow a busy/restarting
    // developer machine a little more time to schedule the local peer.
    tokio::time::timeout(Duration::from_secs(3), accepted)
        .await
        .expect("probe must reach the silent peer")
        .expect("silent peer accept signal");
    let result = probe.await.expect("probe task must finish");
    assert!(
        matches!(result, Err(BinaryError::Timeout(_))),
        "a silent TLS peer must be classified as a bounded timeout: {result:?}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "probe exceeded its configured timeout: {:?}",
        started.elapsed()
    );
    peer.abort();
}

#[tokio::test]
#[ignore = "controlled local cancellation; run the Phase A fault suite explicitly"]
async fn shipped_binary_probe_can_be_cancelled_during_tls_handshake() {
    let (broker_url, peer, accepted) = silent_tls_peer().await;
    let config = BinaryClientConfig {
        broker_url,
        auth_type: "none".into(),
        token: None,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 10_000,
    };
    let started = Instant::now();
    let task = tokio::spawn(async move { binary::probe(&config).await });
    tokio::time::timeout(Duration::from_secs(3), accepted)
        .await
        .expect("probe must reach the silent peer")
        .expect("silent peer accept signal");
    tokio::time::sleep(Duration::from_millis(50)).await;
    task.abort();
    let joined = task.await.expect_err("probe task must be cancelled");
    assert!(joined.is_cancelled(), "unexpected join error: {joined}");
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "cancellation did not return promptly: {:?}",
        started.elapsed()
    );
    peer.abort();
}

#[derive(Clone, Copy)]
enum FakePeerMode {
    DropReceipt,
    ReceiptDropClose,
    HoldReceipt,
}

async fn protocol_peer(
    mode: FakePeerMode,
) -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind a local Pulsar protocol peer");
    let address = listener.local_addr().expect("local peer address");
    let broker_url = format!("pulsar://{address}");
    let (send_count_tx, send_count_rx) = tokio::sync::mpsc::unbounded_channel();
    let (connection_count_tx, connection_count_rx) = tokio::sync::mpsc::unbounded_channel();
    let server_url = broker_url.clone();
    let server = tokio::spawn(async move {
        let mut send_count = 0usize;
        let mut connection_count = 0usize;

        // Keep the listener alive after a response-loss connection is dropped.
        // A buggy client that reconnects and resends therefore gets a real
        // second connection and a real second send frame to be counted.
        loop {
            let (socket, _) = listener.accept().await.expect("accept Pulsar client");
            connection_count += 1;
            let _ = connection_count_tx.send(connection_count);
            let mut framed = tokio_util::codec::Framed::new(socket, Codec);

            while let Some(result) = framed.next().await {
                let message = result.expect("fake Pulsar peer must decode client frames");
                let command = message.command;

                if command.connect.is_some() {
                    framed
                        .send(PulsarMessage {
                            command: BaseCommand {
                                connected: Some(proto::CommandConnected {
                                    server_version: "phase-a-fake".into(),
                                    protocol_version: Some(21),
                                    max_message_size: Some(5 * 1024 * 1024),
                                    feature_flags: None,
                                }),
                                ..Default::default()
                            },
                            payload: None,
                        })
                        .await
                        .expect("send connected response");
                } else if let Some(request) = command.partition_metadata {
                    framed
                    .send(PulsarMessage {
                        command: BaseCommand {
                            partition_metadata_response: Some(
                                proto::CommandPartitionedTopicMetadataResponse {
                                    partitions: Some(0),
                                    request_id: request.request_id,
                                    response: Some(
                                        proto::command_partitioned_topic_metadata_response::LookupType::Success
                                            as i32,
                                    ),
                                    ..Default::default()
                                },
                            ),
                            ..Default::default()
                        },
                        payload: None,
                    })
                    .await
                    .expect("send partition metadata response");
                } else if let Some(request) = command.lookup_topic {
                    framed
                        .send(PulsarMessage {
                            command: BaseCommand {
                                lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                                    broker_service_url: Some(server_url.clone()),
                                    response: Some(
                                        proto::command_lookup_topic_response::LookupType::Connect
                                            as i32,
                                    ),
                                    request_id: request.request_id,
                                    ..Default::default()
                                }),
                                ..Default::default()
                            },
                            payload: None,
                        })
                        .await
                        .expect("send topic lookup response");
                } else if let Some(request) = command.producer {
                    framed
                        .send(PulsarMessage {
                            command: BaseCommand {
                                producer_success: Some(proto::CommandProducerSuccess {
                                    request_id: request.request_id,
                                    producer_name: "phase-a-fake-producer".into(),
                                    producer_ready: Some(true),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            },
                            payload: None,
                        })
                        .await
                        .expect("send producer success response");
                } else if let Some(request) = command.send {
                    send_count += 1;
                    let _ = send_count_tx.send(send_count);
                    if matches!(mode, FakePeerMode::ReceiptDropClose) {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    send_receipt: Some(proto::CommandSendReceipt {
                                        producer_id: request.producer_id,
                                        sequence_id: request.sequence_id,
                                        message_id: Some(proto::MessageIdData {
                                            ledger_id: 1,
                                            entry_id: 2,
                                            partition: Some(-1),
                                            batch_index: Some(-1),
                                            ..Default::default()
                                        }),
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send receipt response");
                    } else if matches!(mode, FakePeerMode::DropReceipt) {
                        // Exercise the real disconnect path, not merely a peer
                        // that remains open while the client-side receipt timer
                        // expires.
                        break;
                    }
                } else if let Some(request) = command.close_producer {
                    if matches!(mode, FakePeerMode::DropReceipt | FakePeerMode::HoldReceipt) {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    success: Some(proto::CommandSuccess {
                                        request_id: request.request_id,
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send close producer response");
                    }
                }
            }
        }
    });

    (broker_url, send_count_rx, connection_count_rx, server)
}

async fn simultaneous_shared_peer() -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<()>,
    tokio::task::JoinHandle<()>,
) {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind simultaneous Shared peer");
    let address = listener.local_addr().expect("simultaneous peer address");
    let broker_url = format!("pulsar://{address}");
    let server_url = broker_url.clone();
    let (ready_tx, ready_rx) = tokio::sync::mpsc::unbounded_channel();
    let producer_count = Arc::new(AtomicUsize::new(0));
    let producer_barrier = Arc::new(tokio::sync::Barrier::new(2));

    let server = tokio::spawn(async move {
        let mut handlers = Vec::new();
        for _ in 0..2 {
            let (socket, _) = listener.accept().await.expect("accept Shared producer");
            let server_url = server_url.clone();
            let ready_tx = ready_tx.clone();
            let producer_count = Arc::clone(&producer_count);
            let producer_barrier = Arc::clone(&producer_barrier);
            handlers.push(tokio::spawn(async move {
                let mut framed = tokio_util::codec::Framed::new(socket, Codec);
                while let Some(result) = framed.next().await {
                    let message = result.expect("decode simultaneous Shared frame");
                    let command = message.command;
                    if command.connect.is_some() {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    connected: Some(proto::CommandConnected {
                                        server_version: "phase-a-shared".into(),
                                        protocol_version: Some(21),
                                        max_message_size: Some(5 * 1024 * 1024),
                                        feature_flags: None,
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send Shared connected response");
                    } else if let Some(request) = command.partition_metadata {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    partition_metadata_response: Some(
                                        proto::CommandPartitionedTopicMetadataResponse {
                                            partitions: Some(0),
                                            request_id: request.request_id,
                                            response: Some(
                                                proto::command_partitioned_topic_metadata_response::LookupType::Success
                                                    as i32,
                                            ),
                                            ..Default::default()
                                        },
                                    ),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send Shared partition response");
                    } else if let Some(request) = command.lookup_topic {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                                        broker_service_url: Some(server_url.clone()),
                                        response: Some(
                                            proto::command_lookup_topic_response::LookupType::Connect
                                                as i32,
                                        ),
                                        request_id: request.request_id,
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send Shared lookup response");
                    } else if let Some(request) = command.producer {
                        assert_eq!(
                            request.producer_access_mode,
                            Some(0),
                            "adapter must request Shared access mode"
                        );
                        if producer_count.fetch_add(1, Ordering::SeqCst) + 1 == 2 {
                            let _ = ready_tx.send(());
                        }
                        producer_barrier.wait().await;
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    producer_success: Some(proto::CommandProducerSuccess {
                                        request_id: request.request_id,
                                        producer_name: "phase-a-shared-producer".into(),
                                        producer_ready: Some(true),
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send Shared producer response");
                    } else if let Some(request) = command.send {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    send_receipt: Some(proto::CommandSendReceipt {
                                        producer_id: request.producer_id,
                                        sequence_id: request.sequence_id,
                                        message_id: Some(proto::MessageIdData {
                                            ledger_id: 11,
                                            entry_id: 12,
                                            partition: Some(-1),
                                            batch_index: Some(-1),
                                            ..Default::default()
                                        }),
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send Shared receipt");
                    } else if let Some(request) = command.close_producer {
                        framed
                            .send(PulsarMessage {
                                command: BaseCommand {
                                    success: Some(proto::CommandSuccess {
                                        request_id: request.request_id,
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                },
                                payload: None,
                            })
                            .await
                            .expect("send Shared close response");
                        break;
                    }
                }
            }));
        }
        for handler in handlers {
            handler.await.expect("Shared peer handler");
        }
    });

    (broker_url, ready_rx, server)
}

async fn response_loss_peer() -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::task::JoinHandle<()>,
) {
    protocol_peer(FakePeerMode::DropReceipt).await
}

async fn close_failure_peer() -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::task::JoinHandle<()>,
) {
    protocol_peer(FakePeerMode::ReceiptDropClose).await
}

async fn hold_receipt_peer() -> (
    String,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::sync::mpsc::UnboundedReceiver<usize>,
    tokio::task::JoinHandle<()>,
) {
    protocol_peer(FakePeerMode::HoldReceipt).await
}

#[tokio::test]
#[ignore = "controlled Pulsar response-loss fault injection; run the Phase A fault suite explicitly"]
async fn shipped_binary_producer_reports_unknown_without_a_second_send_when_receipt_is_lost() {
    let (broker_url, mut send_counts, mut connection_counts, server) = response_loss_peer().await;
    let config = BinaryClientConfig {
        broker_url,
        auth_type: "none".into(),
        token: None,
        tls_verify: false,
        tls_ca_path: None,
        timeout_ms: 150,
    };

    let started = Instant::now();
    let result = binary::produce_one(
        &config,
        "persistent://public/default/phase-a-response-loss",
        b"one-send-only".to_vec(),
        vec![("fault".into(), "response-loss".into())],
    )
    .await;
    assert!(
        matches!(result, Err(BinaryError::UnknownOutcome(_))),
        "lost receipt must be UnknownOutcome, not a false rejection: {result:?}"
    );
    assert!(
        started.elapsed() < Duration::from_secs(2),
        "receipt timeout exceeded its configured bound: {:?}",
        started.elapsed()
    );

    let first_connection = tokio::time::timeout(Duration::from_secs(1), connection_counts.recv())
        .await
        .expect("fake peer did not accept the first connection")
        .expect("fake peer closed before recording the first connection");
    assert_eq!(first_connection, 1);
    let first_send = tokio::time::timeout(Duration::from_secs(1), send_counts.recv())
        .await
        .expect("fake peer did not observe the send")
        .expect("fake peer closed before recording the send");
    assert_eq!(first_send, 1);
    let second_send = tokio::time::timeout(Duration::from_millis(250), send_counts.recv()).await;
    assert!(
        !matches!(second_send, Ok(Some(_))),
        "adapter issued a second send after the receipt became unknown: {second_send:?}"
    );
    let second_connection =
        tokio::time::timeout(Duration::from_millis(250), connection_counts.recv()).await;
    assert!(
        !matches!(second_connection, Ok(Some(_))),
        "adapter unexpectedly reconnected after an ambiguous send: {second_connection:?}"
    );

    server.abort();
}

#[tokio::test]
#[ignore = "controlled Pulsar close-failure fault injection; run the Phase A fault suite explicitly"]
async fn shipped_binary_producer_keeps_receipt_when_close_handshake_fails() {
    let (broker_url, mut send_counts, mut connection_counts, server) = close_failure_peer().await;
    let config = BinaryClientConfig {
        broker_url,
        auth_type: "none".into(),
        token: None,
        tls_verify: false,
        tls_ca_path: None,
        timeout_ms: 150,
    };

    let receipt = binary::produce_one_with_key_receipt(
        &config,
        "persistent://public/default/phase-a-close-failure",
        b"receipt-before-close".to_vec(),
        vec![("fault".into(), "close-failure".into())],
        None,
    )
    .await
    .expect("a broker receipt must remain accepted even when close fails");
    // The mock broker uses ledger 1, entry 2 and no partition or batch.
    // Close failure must preserve its complete opaque MessageId.
    assert_eq!(
        receipt.message_id,
        "ledger=1;entry=2;partition=-1;batchIndex=-1;batchSize=-1;ackSet=;firstChunk="
    );
    assert!(
        !receipt.producer_closed,
        "close failure must be visible separately from the accepted receipt"
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), send_counts.recv())
            .await
            .expect("fake peer did not observe the send")
            .expect("fake peer closed before recording the send"),
        1
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), connection_counts.recv())
            .await
            .expect("fake peer did not report its connection")
            .expect("fake peer closed before reporting its connection"),
        1
    );

    server.abort();
}

#[tokio::test]
#[ignore = "controlled Pulsar producer cancellation; run the Phase A fault suite explicitly"]
async fn shipped_binary_producer_cancellation_does_not_resend_after_send() {
    let (broker_url, mut send_counts, mut connection_counts, server) = hold_receipt_peer().await;
    let config = BinaryClientConfig {
        broker_url,
        auth_type: "none".into(),
        token: None,
        tls_verify: false,
        tls_ca_path: None,
        timeout_ms: 10_000,
    };

    let task_config = config.clone();
    let task = tokio::spawn(async move {
        binary::produce_one(
            &task_config,
            "persistent://public/default/phase-a-cancel-send",
            b"cancel-after-send".to_vec(),
            vec![("fault".into(), "cancellation".into())],
        )
        .await
    });
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), connection_counts.recv())
            .await
            .expect("fake peer did not accept the producer connection")
            .expect("fake peer closed before recording the producer connection"),
        1
    );
    assert_eq!(
        tokio::time::timeout(Duration::from_secs(1), send_counts.recv())
            .await
            .expect("fake peer did not observe the send")
            .expect("fake peer closed before recording the send"),
        1
    );

    task.abort();
    let joined = task.await.expect_err("producer task must be cancelled");
    assert!(
        joined.is_cancelled(),
        "unexpected producer join error: {joined}"
    );
    let second_send = tokio::time::timeout(Duration::from_millis(250), send_counts.recv()).await;
    assert!(
        !matches!(second_send, Ok(Some(_))),
        "cancelling an in-flight send must not issue a second data-plane send: {second_send:?}"
    );
    let second_connection =
        tokio::time::timeout(Duration::from_millis(250), connection_counts.recv()).await;
    assert!(
        !matches!(second_connection, Ok(Some(_))),
        "cancelling an in-flight send must not reconnect and resend: {second_connection:?}"
    );

    server.abort();
}

/// The vendored client builds a Reader only with caps, on a client that cannot create a topic
/// (its PATCHES.md). Generous for evidence: frames up to 8 MiB.
const EVIDENCE_READER_FRAMES: pulsar::ConnectionLimits = pulsar::ConnectionLimits {
    max_partitions: 16,
    max_frame_bytes: 8 * 1024 * 1024,
};

fn capped_reader(options: pulsar::ConsumerOptions) -> pulsar::ConsumerOptions {
    const MIB: usize = 1024 * 1024;
    pulsar::ConsumerOptions {
        limits: Some(pulsar::consumer::ReceiveLimits {
            flow_credit: 16,
            max_ingress_bytes: 16 * 8 * MIB,
            max_queue_messages: 64,
            max_queue_bytes: 8 * MIB,
            max_batch_messages: 1000,
            max_decompressed_bytes: 8 * MIB,
            decoder: std::sync::Arc::new(
                penguin_lib::broker::adapters::pulsar::decompress::CappedDecoder,
            ),
            reconnect: pulsar::consumer::ReconnectPolicy {
                max_attempts: 0,
                min_backoff: std::time::Duration::ZERO,
                max_backoff: std::time::Duration::ZERO,
                stable_after: std::time::Duration::ZERO,
            },
        }),
        ..options
    }
}
