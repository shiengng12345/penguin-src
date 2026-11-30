//! Live test. Requires: docker compose -f infra/broker/docker-compose.local.yml up -d
use futures::{SinkExt, StreamExt};
use penguin_lib::broker::capability;
use pulsar::message::{proto, BaseCommand, Codec, Message as PulsarMessage};
use std::time::{Duration, Instant};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;

mod pulsar_ns;
use pulsar_ns::live_ns;

const ADMIN: &str = "http://localhost:8080";
const BROKER: &str = "pulsar://localhost:6650";
const SECURE_ADMIN: &str = "http://127.0.0.1:8081";
const SECURE_BROKER: &str = "pulsar+ssl://127.0.0.1:6651";
const SECURE_CA: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/ca.cert.pem"
);
const SECURE_TOKEN: &str = concat!(
    env!("CARGO_MANIFEST_DIR"),
    "/../infra/broker/secure/admin.jwt"
);

async fn wait_for_secure_fixture() {
    // This is a bounded startup-liveness gate, not auth/version evidence:
    // secure Admin may correctly answer 401 before the test supplies JWT.
    let client = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(1))
        .timeout(Duration::from_secs(2))
        .build()
        .expect("build bounded readiness client");
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let admin_ready = client
            .get(format!("{SECURE_ADMIN}/admin/v2/brokers/version"))
            .send()
            .await
            .is_ok();
        let binary_ready = tokio::time::timeout(
            Duration::from_secs(1),
            tokio::net::TcpStream::connect("127.0.0.1:6651"),
        )
        .await
        .map(|result| result.is_ok())
        .unwrap_or(false);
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

/// Raw response body for the tenant/namespace's topic list, fetched fresh
/// each call. Compared byte-for-byte (not just parsed and re-sorted) so a
/// stray create-then-delete would still show up as a diff even if it
/// happened to leave the set of names unchanged (e.g. same count, different
/// transient ordering from a broker-side cache invalidation).
async fn topics_text() -> String {
    reqwest::get(format!("{ADMIN}/admin/v2/persistent/{}", live_ns().full()))
        .await
        .expect("admin REST reachable")
        .text()
        .await
        .expect("topic list response body")
}

#[tokio::test]
async fn discovery_reports_measured_facts_not_configured_ones() {
    let snap = capability::discover(ADMIN, BROKER, 10_000, true, None, false)
        .await
        .expect("discovery against the local broker");

    assert_eq!(snap.broker_version.as_deref(), Some("4.2.4"));
    assert!(snap.clusters.contains(&"standalone".to_string()));

    // These are the findings that shape Phases B, C and E. If any flips, the
    // affected phase's design is stale.
    assert!(
        !snap.peek_on_partitioned_allowed,
        "V-B4: peek is rejected on partitioned topics"
    );
    assert!(
        snap.binary_protocol_reachable,
        "V-C3: :6650 must be reachable"
    );
    assert!(
        !snap.can_produce,
        "a successful binary handshake is not Producer authorization"
    );
    assert!(
        !snap.can_produce_probed,
        "D0 never probes Producer permission"
    );
    assert!(
        snap.warnings
            .iter()
            .any(|warning| warning.contains("Producer permission was not measured")),
        "the snapshot must explain that Producer permission is unmeasured: {:?}",
        snap.warnings
    );
    assert!(snap.has_metrics);

    // Local Pulsar is unauthenticated, so `list_clusters` succeeds — and a
    // successful read is NOT evidence of write access (Stage 0 Task 2:
    // `probe_write` is gone, nothing here ever attempts an actual write).
    assert!(
        !snap.can_write,
        "this stage never attempts a write; can_write must default to false"
    );
    assert!(
        !snap.can_write_probed,
        "a successful read must not be reported as a write measurement"
    );
    assert!(
        snap.warnings.iter().any(|w| {
            let w = w.to_lowercase();
            w.contains("not measured") || w.contains("not probed")
        }),
        "the UI must be told can_write is unmeasured, not silently false: {:?}",
        snap.warnings
    );
}

#[tokio::test]
async fn discovery_on_an_unreachable_broker_returns_diagnostic_snapshot_without_panicking() {
    let snapshot = capability::discover(
        "http://localhost:1",
        "pulsar://localhost:1",
        2_000,
        true,
        None,
        false,
    )
    .await
    .expect("an unreachable broker must produce endpoint evidence, not panic");
    assert!(
        !snapshot
            .endpoints
            .get("broker_version")
            .expect("Admin version evidence")
            .ok
    );
    assert!(
        !snapshot
            .endpoints
            .get("binary_protocol")
            .expect("binary evidence")
            .ok
    );
    assert_eq!(
        snapshot.discovery_status,
        capability::DiscoveryStatus::BothFailed
    );
}

#[tokio::test]
async fn discovery_preserves_both_admin_and_binary_failures_for_diagnosis() {
    let snapshot = capability::discover_with_config(
        "http://127.0.0.1:1",
        "pulsar://127.0.0.1:1",
        250,
        true,
        "none",
        None,
        None,
        true,
    )
    .await
    .expect("a diagnostic snapshot must survive when both transports fail");

    assert!(!snapshot.binary_protocol_reachable);
    assert!(
        !snapshot
            .endpoints
            .get("broker_version")
            .expect("Admin version evidence")
            .ok
    );
    assert!(
        !snapshot
            .endpoints
            .get("binary_protocol")
            .expect("binary evidence")
            .ok
    );
}

/// CONTROLLER RULING on the Task 2 brief (Stage 0): Task 14's `probe_write`
/// created and deleted a real scratch topic to measure `can_write`,
/// unconditionally — including when `read_only` was set. `read_only` only
/// ever gated *whether the probe ran*, never whether a write path existed at
/// all; on a super-admin-scoped credential pointed at a real cluster, that
/// PUT/DELETE would genuinely execute. `probe_write` is now deleted outright
/// (grep -c -E '\.put\(|\.delete\(' over capability.rs is 0), so this
/// asserts the thing that actually matters: no write happens, under EITHER
/// value of `read_only` — not just the one the old code happened to guard.
#[tokio::test]
async fn discovery_never_writes_regardless_of_read_only_flag() {
    for read_only in [true, false] {
        let before = topics_text().await;

        let snap = capability::discover(ADMIN, BROKER, 10_000, true, None, read_only)
            .await
            .expect("discovery against the local broker");

        let after = topics_text().await;

        assert_eq!(
            before, after,
            "discover() must never create or delete a topic (read_only={read_only})"
        );
        assert!(
            !snap.can_write,
            "no write is ever attempted (read_only={read_only})"
        );
        assert!(
            !snap.can_write_probed,
            "a successful read is not a write measurement (read_only={read_only})"
        );
    }
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn configured_discovery_uses_the_production_binary_auth_and_tls_path() {
    wait_for_secure_fixture().await;
    let token = std::fs::read_to_string(SECURE_TOKEN)
        .expect("admin.jwt must exist")
        .trim()
        .to_string();
    let snapshot = capability::discover_with_config(
        SECURE_ADMIN,
        SECURE_BROKER,
        10_000,
        true,
        "jwt",
        Some(token),
        Some(SECURE_CA),
        true,
    )
    .await
    .expect("Admin discovery should succeed against the secure fixture");

    assert!(snapshot.binary_protocol_reachable);
    assert_eq!(
        snapshot.discovery_status,
        capability::DiscoveryStatus::Healthy
    );
    assert!(!snapshot.can_produce);
    assert!(!snapshot.can_produce_probed);
    assert!(
        snapshot
            .warnings
            .iter()
            .any(|warning| warning.contains("Producer permission was not measured")),
        "the snapshot must not present handshake reachability as Producer permission: {:?}",
        snapshot.warnings
    );
    let binary = snapshot
        .endpoints
        .get("binary_protocol")
        .expect("binary endpoint probe");
    assert!(binary.ok);
    assert_eq!(binary.method, "CONNECT");
}

#[tokio::test]
#[ignore = "requires broker-pulsar-secure on 6651; run the Phase A ignored suite explicitly"]
async fn configured_discovery_keeps_admin_success_separate_from_binary_tls_failure() {
    wait_for_secure_fixture().await;
    let token = std::fs::read_to_string(SECURE_TOKEN)
        .expect("admin.jwt must exist")
        .trim()
        .to_string();
    let snapshot = capability::discover_with_config(
        SECURE_ADMIN,
        SECURE_BROKER,
        10_000,
        true,
        "jwt",
        Some(token),
        Some(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../infra/broker/secure/wrong-ca.cert.pem"
        )),
        true,
    )
    .await
    .expect("Admin REST remains a valid observation even when binary TLS fails");

    assert_eq!(snapshot.broker_version.as_deref(), Some("4.2.4"));
    assert!(!snapshot.binary_protocol_reachable);
    assert!(!snapshot.can_produce);
    assert!(!snapshot.can_produce_probed);
    let binary = snapshot
        .endpoints
        .get("binary_protocol")
        .expect("binary endpoint probe");
    assert!(!binary.ok);
    assert!(binary
        .reason
        .as_deref()
        .unwrap_or_default()
        .to_lowercase()
        .contains("tls"));
}

/// The test that would have caught the original defect directly: run the
/// discovery path once against the real local broker and assert the topic
/// list is byte-identical before and after, not merely "no `broker-probe-`
/// name survived" (which a create-then-successfully-delete would also
/// satisfy).
#[tokio::test]
async fn topic_list_is_byte_identical_before_and_after_discovery() {
    let before = topics_text().await;

    let _snap = capability::discover(ADMIN, BROKER, 10_000, true, None, false)
        .await
        .expect("discovery against the local broker");

    let after = topics_text().await;

    assert_eq!(
        before, after,
        "discover() must not create or delete any topic — this is the check that would have \
         caught probe_write's PUT/DELETE in the first place"
    );
}

#[tokio::test]
async fn admin_version_failure_does_not_hide_a_reachable_binary_endpoint() {
    let admin_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind failing admin fixture");
    let admin_address = admin_listener.local_addr().expect("admin fixture address");
    let admin_task = tokio::spawn(async move {
        loop {
            let (mut socket, _) = admin_listener.accept().await.expect("accept admin request");
            let mut request = [0_u8; 4096];
            let _ = socket.read(&mut request).await;
            let body = r#"{"reason":"admin fixture unavailable"}"#;
            let response = format!(
                "HTTP/1.1 503 Service Unavailable\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            socket
                .write_all(response.as_bytes())
                .await
                .expect("write admin failure");
        }
    });

    let binary_listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind binary fixture");
    let binary_address = binary_listener
        .local_addr()
        .expect("binary fixture address");
    let binary_task = tokio::spawn(async move {
        let (socket, _) = binary_listener
            .accept()
            .await
            .expect("accept binary handshake");
        let mut framed = tokio_util::codec::Framed::new(socket, Codec);
        while let Some(message) = framed.next().await {
            let message = message.expect("decode binary handshake");
            if message.command.connect.is_some() {
                framed
                    .send(PulsarMessage {
                        command: BaseCommand {
                            connected: Some(proto::CommandConnected {
                                server_version: "phase-a-admin-failure".into(),
                                protocol_version: Some(21),
                                max_message_size: Some(5 * 1024 * 1024),
                                feature_flags: None,
                            }),
                            ..Default::default()
                        },
                        payload: None,
                    })
                    .await
                    .expect("write binary handshake response");
                break;
            }
        }
    });

    let snapshot = capability::discover_with_config(
        &format!("http://{admin_address}"),
        &format!("pulsar://{binary_address}"),
        1_000,
        true,
        "none",
        None,
        None,
        true,
    )
    .await
    .expect("binary reachability must remain observable when Admin version fails");

    let version = snapshot
        .endpoints
        .get("broker_version")
        .expect("version endpoint evidence");
    assert!(!version.ok);
    assert_eq!(version.reason.as_deref(), Some("SourceUnavailable"));
    let binary = snapshot
        .endpoints
        .get("binary_protocol")
        .expect("binary endpoint evidence");
    assert!(
        binary.ok,
        "binary endpoint was hidden by Admin failure: {binary:?}"
    );
    assert!(snapshot.binary_protocol_reachable);
    assert_eq!(
        snapshot.discovery_status,
        capability::DiscoveryStatus::BinaryOnly
    );

    admin_task.abort();
    binary_task.abort();
}

/// Admin fixture that answers version and clusters with 200 and the runtime
/// configuration route with the given status and body.
async fn runtime_config_admin(runtime_status: &'static str, runtime_body: &'static str) -> String {
    let listener = TcpListener::bind("127.0.0.1:0").await.expect("bind admin");
    let address = listener.local_addr().expect("admin address");
    tokio::spawn(async move {
        loop {
            let Ok((mut socket, _)) = listener.accept().await else {
                return;
            };
            let mut buffer = [0_u8; 4096];
            let read = socket.read(&mut buffer).await.unwrap_or(0);
            let head = String::from_utf8_lossy(&buffer[..read]).into_owned();
            let line = head.lines().next().unwrap_or_default().to_string();
            let (status, body) = if line.contains("/admin/v2/brokers/configuration/runtime") {
                (runtime_status, runtime_body)
            } else if line.contains("/admin/v2/brokers/version") {
                ("200 OK", "4.2.4")
            } else if line.contains("/admin/v2/clusters") {
                ("200 OK", r#"["standalone"]"#)
            } else {
                ("404 Not Found", "{}")
            };
            let response = format!(
                "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",
                body.len()
            );
            let _ = socket.write_all(response.as_bytes()).await;
        }
    });
    format!("http://{address}")
}

async fn discover_against(admin_url: &str) -> capability::CapabilitySnapshot {
    capability::discover_with_config_pooled(
        None,
        admin_url,
        "pulsar://127.0.0.1:1",
        1_000,
        true,
        "none",
        None,
        None,
        true,
    )
    .await
    .expect("diagnostic snapshot")
}

#[tokio::test]
async fn discovery_populates_broker_settings_and_a_403_leaves_discovery_status_unchanged() {
    use penguin_lib::broker::observe::ObserveStatus;

    let allowed = runtime_config_admin(
        "200 OK",
        r#"{"statsUpdateFrequencyInSecs":"60","tokenSecretKey":"data:SECRET"}"#,
    )
    .await;
    let denied = runtime_config_admin("403 Forbidden", r#"{"reason":"superuser required"}"#).await;

    let with_settings = discover_against(&allowed).await;
    let observed = with_settings
        .broker_settings
        .clone()
        .expect("probe reads the settings");
    assert_eq!(observed.status, ObserveStatus::Known);
    assert_eq!(
        observed.value.expect("value").stats_update_frequency_secs,
        Some(60)
    );

    let without_settings = discover_against(&denied).await;
    let refused = without_settings
        .broker_settings
        .clone()
        .expect("403 is still an observation");
    assert_eq!(refused.status, ObserveStatus::Forbidden);
    assert!(refused.value.is_none());

    // The runtime-config outcome is not an endpoint: Admin stays healthy.
    assert_eq!(
        without_settings.discovery_status,
        with_settings.discovery_status
    );
    assert!(without_settings
        .endpoints
        .get("broker_version")
        .is_some_and(|e| e.ok));
    assert!(without_settings
        .endpoints
        .get("list_clusters")
        .is_some_and(|e| e.ok));
    assert!(!format!("{with_settings:?}{without_settings:?}").contains("SECRET"));
}
