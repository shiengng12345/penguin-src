//! Live integration test. Requires the local-open Pulsar profile (container
//! `pulsar`, ports 8080/6650):
//!   docker compose -f infra/broker/docker-compose.local.yml up -d
//!
//! Self-cleaning, following the pattern in `broker_topic_list.rs`: each test
//! produces into its own `broker-spike-` prefixed topic, wraps its
//! assertions in a `Result`-returning inner block, deletes that topic via
//! Admin REST (`?force=true`, since messages were produced into it)
//! unconditionally afterwards — on the failure path as well as the success
//! path — and only then surfaces the original assertion failure. It also
//! re-verifies the topic is actually gone rather than assuming the delete
//! call worked.
//!
//! `read_without_ack` below is test-only plumbing (Stage 0, task 4): it used
//! to live in `penguin_lib::broker::adapters::pulsar::binary` alongside
//! `produce_one`, but B-01/B-03 require the *shipped app* to never construct
//! a Consumer, Reader or TableView (spec §1.3: a Reader is itself a Consumer
//! with a non-durable subscription). "No Tauri command calls it" was judged
//! too weak — the function still compiled into the library. It now exists
//! only in this test binary, which is never linked into the app; only
//! `produce_one` remains in the lib, since Stage C's Send Message needs it.
use futures::StreamExt;
use penguin_lib::broker::adapters::pulsar::binary::{self, BinaryClientConfig, BinaryError};
use pulsar::{consumer::InitialPosition, ConsumerOptions, Pulsar, TokioExecutor};

const BROKER: &str = "pulsar://localhost:6650";
const ADMIN: &str = "http://localhost:8080";

mod pulsar_ns;
use pulsar_ns::{live_ns, LiveNs};

fn open_config() -> BinaryClientConfig {
    BinaryClientConfig {
        broker_url: BROKER.to_string(),
        auth_type: "none".into(),
        token: None,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms: 10_000,
    }
}

#[derive(Debug, Clone)]
struct RawMessage {
    payload: Vec<u8>,
    properties: Vec<(String, String)>,
}

/// Reads up to `max` messages from the earliest position without acking.
///
/// Uses a `Reader`, not a `Consumer`: the `pulsar` crate's `Reader` type has
/// no `ack` method at all, so this transport is structurally incapable of
/// consuming a message off the topic. Each call opens a fresh reader
/// (constructed from `InitialPosition::Earliest`) so repeated reads are
/// independent of each other and of any real subscription's cursor.
///
/// Deliberately test-only — see the module doc comment above.
async fn read_without_ack(
    broker_url: &str,
    topic: &str,
    max: usize,
) -> Result<Vec<RawMessage>, BinaryError> {
    let pulsar = Pulsar::builder(broker_url, TokioExecutor)
        .never_create_topics()
        .with_limits(EVIDENCE_READER_FRAMES)
        .build()
        .await
        .map_err(|_| BinaryError::Connect("test reader connection failed"))?;
    let mut reader = pulsar
        .reader()
        .with_topic(topic)
        .with_options(capped_reader(ConsumerOptions {
            initial_position: InitialPosition::Earliest,
            ..Default::default()
        }))
        .into_reader::<Vec<u8>>()
        .await
        .map_err(|_| BinaryError::Read("test reader setup failed"))?;

    let mut out = Vec::with_capacity(max.min(4096));
    while out.len() < max {
        match reader.next().await {
            Some(Ok(msg)) => {
                let meta = &msg.payload.metadata;
                out.push(RawMessage {
                    payload: msg.payload.data.clone(),
                    properties: meta
                        .properties
                        .iter()
                        .map(|kv| (kv.key.clone(), kv.value.clone()))
                        .collect(),
                });
            }
            Some(Err(_)) => return Err(BinaryError::Read("test reader read failed")),
            None => break,
        }
    }
    Ok(out)
}

/// DELETE .../{topic}?force=true — these topics have produced messages, so
/// a plain delete (no force) would be refused. Best-effort: called from a
/// cleanup path that must run even if an earlier assertion already failed.
async fn delete_topic(ns: &LiveNs, short_name: &str) {
    let http = reqwest::Client::new();
    let _ = http
        .delete(format!(
            "{ADMIN}/admin/v2/persistent/{}/{short_name}?force=true",
            ns.full()
        ))
        .send()
        .await;
}

/// True if `full_name` still appears in the namespace's topic list — used
/// to confirm cleanup actually took effect rather than assuming the delete
/// call worked.
async fn topic_exists(ns: &LiveNs, full_name: &str) -> bool {
    let http = reqwest::Client::new();
    let res = http
        .get(format!("{ADMIN}/admin/v2/persistent/{}", ns.full()))
        .send()
        .await
        .expect("list topics: request failed");
    let names: Vec<String> = res
        .json()
        .await
        .expect("list topics: failed to parse response");
    names.iter().any(|n| n == full_name)
}

#[tokio::test]
async fn produces_then_reads_back_without_acking() {
    let ns = live_ns();
    let short_name = "broker-spike-binary";
    let topic = &format!("persistent://{}/{short_name}", ns.full());

    let result: Result<(), String> = async {
        let config = open_config();
        let id = binary::produce_one(
            &config,
            topic,
            b"spike-payload".to_vec(),
            vec![("correlationId".into(), "spike-corr".into())],
        )
        .await
        .map_err(|e| format!("produce must succeed over the binary protocol: {e}"))?;
        if id.is_empty() {
            return Err("produce returns a message id".to_string());
        }

        let msgs = read_without_ack(BROKER, topic, 1).await.map_err(|e| {
            format!("reader must read without a subscription and without acking: {e}")
        })?;

        if msgs.len() != 1 {
            return Err(format!("expected 1 message, got {}", msgs.len()));
        }
        if msgs[0].payload != b"spike-payload" {
            return Err(format!(
                "expected payload b\"spike-payload\", got {:?}",
                msgs[0].payload
            ));
        }
        let corr = msgs[0]
            .properties
            .iter()
            .find(|(k, _)| k == "correlationId")
            .map(|(_, v)| v.as_str());
        if corr != Some("spike-corr") {
            return Err(format!(
                "correlation keys must survive the round trip, got {corr:?}"
            ));
        }
        Ok(())
    }
    .await;

    // Cleanup, unconditionally — runs whether the assertions above passed
    // or failed.
    delete_topic(&ns, short_name).await;

    result.expect("assertion failed (see message) — topic has already been cleaned up");

    assert!(
        !topic_exists(&ns, topic).await,
        "topic survived cleanup: {topic}"
    );
}

#[tokio::test]
async fn reading_twice_yields_the_same_messages() {
    // A Reader must not consume. If the second read comes back empty, the
    // transport is acking behind our back and Phase C's design is wrong.
    //
    // Self-contained: this test produces its own message into its own
    // topic (distinct from `broker-spike-binary`, used by the other test)
    // so it passes whether run alone or alongside the other test, and in
    // either order. Each `read_without_ack` call below opens its own fresh
    // `Pulsar` client and its own fresh `Reader` end to end — nothing is
    // cached across the two calls — so this is a genuine repeat read, not
    // a re-use of one open stream.
    let ns = live_ns();
    let short_name = "broker-spike-binary-readtwice";
    let topic = &format!("persistent://{}/{short_name}", ns.full());

    let result: Result<(), String> = async {
        let config = open_config();
        binary::produce_one(
            &config,
            topic,
            b"readtwice-payload".to_vec(),
            vec![("correlationId".into(), "readtwice-corr".into())],
        )
        .await
        .map_err(|e| format!("seed produce must succeed: {e}"))?;

        let first = read_without_ack(BROKER, topic, 1)
            .await
            .map_err(|e| format!("first read: {e}"))?;
        if first.is_empty() {
            return Err("first read must return the seeded message, not nothing".to_string());
        }

        let second = read_without_ack(BROKER, topic, 1)
            .await
            .map_err(|e| format!("second read: {e}"))?;
        if second.is_empty() {
            return Err(
                "second read came back empty: the Reader acked and consumed the message on the \
                 first read, so the non-acking design assumption behind Phase C is false"
                    .to_string(),
            );
        }

        if first.len() != second.len() {
            return Err(format!(
                "reads must be repeatable: first.len()={} second.len()={}",
                first.len(),
                second.len()
            ));
        }
        if first[0].payload != b"readtwice-payload" {
            return Err(format!(
                "first read must return the content actually produced, got {:?}",
                first[0].payload
            ));
        }
        if second[0].payload != first[0].payload {
            return Err(format!(
                "second read must return the same content as the first: first={:?} second={:?}",
                first[0].payload, second[0].payload
            ));
        }

        Ok(())
    }
    .await;

    // Cleanup, unconditionally — runs whether the assertions above passed
    // or failed.
    delete_topic(&ns, short_name).await;

    result.expect("assertion failed (see message) — topic has already been cleaned up");

    assert!(
        !topic_exists(&ns, topic).await,
        "topic survived cleanup: {topic}"
    );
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
