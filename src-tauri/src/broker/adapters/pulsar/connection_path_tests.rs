//! The vendored client's send-side connection patches (PATCHES.md), against a fake broker on
//! loopback: the unmatched-frame limit, a blocked write released by a decode failure or by the
//! client going away, a broker's refusal surviving a second address, no token in any log line
//! at trace level, and the guard asked before a socket to an advertised or redirected broker.
//! Where Penguin has a product path (its sending client and `produce_one`), the tests use it.

use super::*;
use crate::broker::live::reader_client_tests::{capture_logs, LOGS};
use prost::Message as _;
use pulsar::proto::{self, base_command::Type, command_lookup_topic_response::LookupType, BaseCommand};
use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Mutex;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

const TOKEN: &str = "fake-token-value-0123456789";
const TOPIC: &str = "persistent://t/ns/orders";
/// The vendored client's `MAX_UNMATCHED_FRAMES`.
const UNMATCHED_LIMIT: usize = 64;

fn frame(command: &BaseCommand) -> Vec<u8> {
    let body = command.encode_to_vec();
    let mut out = ((body.len() + 4) as u32).to_be_bytes().to_vec();
    out.extend_from_slice(&(body.len() as u32).to_be_bytes());
    out.extend_from_slice(&body);
    out
}

#[derive(Clone, Copy, PartialEq, Debug)]
enum Stage {
    Connect,
    Producer,
    Send,
}

#[derive(Clone, Copy, PartialEq)]
enum Stall {
    /// Once the send has started, declare a huge frame: the client fails to decode.
    ThenHugeFrame,
    /// Do nothing more: only the client going away can end it.
    Silently,
}

#[derive(Clone, Default)]
struct Script {
    lookup: Option<(LookupType, String)>,
    /// After this stage's reply, this many frames matching no request.
    flood: Option<(Stage, usize)>,
    /// After the producer is created, stop reading for good, so a large send blocks in the client's write.
    stall: Option<Stall>,
    /// The handshake is answered with this error instead of `Connected`.
    refuse_connect: Option<proto::ServerError>,
}

#[derive(Clone)]
struct FakeBroker {
    port: u16,
    accepts: Arc<AtomicUsize>,
    closed: Arc<AtomicUsize>,
    sends: Arc<AtomicUsize>,
    flooded: Arc<AtomicUsize>,
    flood_refused: Arc<AtomicUsize>,
    auth_seen: Arc<Mutex<Vec<Option<Vec<u8>>>>>,
}

impl FakeBroker {
    async fn start(script: Script) -> Self {
        Self::on(TcpListener::bind("127.0.0.1:0").await.unwrap(), script)
    }

    fn on(listener: TcpListener, script: Script) -> Self {
        let broker = Self {
            port: listener.local_addr().unwrap().port(),
            accepts: Arc::default(),
            closed: Arc::default(),
            sends: Arc::default(),
            flooded: Arc::default(),
            flood_refused: Arc::default(),
            auth_seen: Arc::default(),
        };
        let shared = broker.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                shared.accepts.fetch_add(1, Ordering::SeqCst);
                let (script, shared) = (script.clone(), shared.clone());
                tokio::spawn(async move {
                    serve(stream, &script, &shared).await;
                    shared.closed.fetch_add(1, Ordering::SeqCst);
                });
            }
        });
        broker
    }

    fn url(&self) -> String {
        format!("pulsar://127.0.0.1:{}", self.port)
    }

    /// Lets a connection that should not exist reach the accept loop first.
    async fn accepted(&self) -> usize {
        tokio::time::sleep(Duration::from_millis(50)).await;
        self.accepts.load(Ordering::SeqCst)
    }

    async fn closed(&self) -> usize {
        tokio::time::sleep(Duration::from_millis(100)).await;
        self.closed.load(Ordering::SeqCst)
    }

    async fn until_closed(&self) {
        tokio::time::timeout(Duration::from_secs(10), async {
            while self.closed.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(5)).await;
            }
        })
        .await
        .expect("the socket closes");
    }
}

/// Returns when the client closes the socket.
async fn serve(mut stream: TcpStream, script: &Script, broker: &FakeBroker) {
    while let Ok(size) = stream.read_u32().await {
        let mut buffer = vec![0; size as usize];
        if stream.read_exact(&mut buffer).await.is_err() {
            return;
        }
        let command_size = u32::from_be_bytes(buffer[..4].try_into().unwrap()) as usize;
        let command = BaseCommand::decode(&buffer[4..4 + command_size]).unwrap();
        let stage = if command.connect.is_some() {
            Some(Stage::Connect)
        } else if command.producer.is_some() {
            Some(Stage::Producer)
        } else if command.send.is_some() {
            broker.sends.fetch_add(1, Ordering::SeqCst);
            Some(Stage::Send)
        } else {
            None
        };
        if let Some(connect) = &command.connect {
            broker.auth_seen.lock().unwrap().push(connect.auth_data.clone());
        }
        if let Some(reply) = reply_to(&command, script) {
            if stream.write_all(&frame(&reply)).await.is_err() {
                return;
            }
        }
        if let Some((_, count)) = script.flood.filter(|(on, _)| Some(*on) == stage) {
            flood(&mut stream, count, broker).await;
        }
        if let Some(stall) = script.stall.filter(|_| stage == Some(Stage::Producer)) {
            stall_until_closed(&mut stream, stall).await;
            return;
        }
    }
}

/// Small frames answering nothing, a few at a time, so a client that closes is noticed by a failed write.
async fn flood(stream: &mut TcpStream, count: usize, broker: &FakeBroker) {
    for id in 0..count {
        let unmatched = BaseCommand {
            r#type: Type::Success as i32,
            success: Some(proto::CommandSuccess {
                request_id: 1_000_000 + id as u64,
                ..Default::default()
            }),
            ..Default::default()
        };
        if stream.write_all(&frame(&unmatched)).await.is_err() {
            broker.flood_refused.fetch_add(1, Ordering::SeqCst);
            return;
        }
        broker.flooded.fetch_add(1, Ordering::SeqCst);
        if id % 100 == 99 {
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }
}

/// Never reads again, so the client's write stays blocked. Peeks to know the send has started,
/// then writes small valid frames until a write fails: a socket the client closed.
async fn stall_until_closed(stream: &mut TcpStream, stall: Stall) {
    let mut first = [0; 1];
    if stream.peek(&mut first).await.is_err() {
        return;
    }
    // Long enough for the writer to fill the socket's buffers and block.
    tokio::time::sleep(Duration::from_millis(100)).await;
    if stall == Stall::ThenHugeFrame && stream.write_all(&u32::MAX.to_be_bytes()).await.is_err() {
        return;
    }
    let probe = frame(&BaseCommand {
        r#type: Type::Pong as i32,
        pong: Some(proto::CommandPong {}),
        ..Default::default()
    });
    while stream.write_all(&probe).await.is_ok() {
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

fn reply_to(command: &BaseCommand, script: &Script) -> Option<BaseCommand> {
    if command.connect.is_some() {
        if let Some(error) = script.refuse_connect {
            return Some(BaseCommand {
                r#type: Type::Error as i32,
                error: Some(proto::CommandError {
                    request_id: 0,
                    error: error as i32,
                    message: "refused by the fake broker".to_string(),
                }),
                ..Default::default()
            });
        }
        return Some(BaseCommand {
            r#type: Type::Connected as i32,
            connected: Some(proto::CommandConnected {
                server_version: "fake".to_string(),
                protocol_version: Some(12),
                ..Default::default()
            }),
            ..Default::default()
        });
    }
    if let Some(asked) = &command.partition_metadata {
        return Some(BaseCommand {
            r#type: Type::PartitionedMetadataResponse as i32,
            partition_metadata_response: Some(proto::CommandPartitionedTopicMetadataResponse {
                partitions: Some(0),
                request_id: asked.request_id,
                response: Some(proto::command_partitioned_topic_metadata_response::LookupType::Success as i32),
                ..Default::default()
            }),
            ..Default::default()
        });
    }
    if let (Some(asked), Some((kind, url))) = (&command.lookup_topic, &script.lookup) {
        return Some(BaseCommand {
            r#type: Type::LookupResponse as i32,
            lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                broker_service_url: Some(url.clone()),
                response: Some(*kind as i32),
                request_id: asked.request_id,
                authoritative: Some(true),
                ..Default::default()
            }),
            ..Default::default()
        });
    }
    let asked = command.producer.as_ref()?;
    Some(BaseCommand {
        r#type: Type::ProducerSuccess as i32,
        producer_success: Some(proto::CommandProducerSuccess {
            request_id: asked.request_id,
            producer_name: asked.producer_name.clone().unwrap_or_default(),
            ..Default::default()
        }),
        ..Default::default()
    })
}

fn config(url: String, timeout_ms: u64) -> BinaryClientConfig {
    BinaryClientConfig {
        broker_url: url,
        auth_type: "none".to_string(),
        token: None,
        tls_verify: true,
        tls_ca_path: None,
        timeout_ms,
    }
}

#[derive(Debug, Clone, PartialEq)]
struct Seen {
    url: String,
    addresses: Vec<SocketAddr>,
    authenticated: bool,
}

/// Refuses one port and records everything it is asked.
#[derive(Default, Clone)]
struct RecordingGuard {
    refuse_port: Option<u16>,
    seen: Arc<Mutex<Vec<Seen>>>,
}

impl ConnectionGuard for RecordingGuard {
    fn check(&self, target: &ConnectTarget<'_>) -> Result<(), GuardRefusal> {
        self.seen.lock().unwrap().push(Seen {
            url: target.url.to_string(),
            addresses: target.addresses.to_vec(),
            authenticated: target.authenticated,
        });
        if target.url.port() == self.refuse_port {
            return Err(GuardRefusal {
                reason: "refused by the test".to_string(),
                untrusted_host: None,
            });
        }
        Ok(())
    }
}

/// The vendored client on its own, with a token: the guard is the test's, so a token may go to
/// loopback in the clear here (Penguin's own guard never lets it; see `PenguinGuard`).
async fn token_client(url: &str, guard: RecordingGuard) -> Pulsar<TokioExecutor> {
    Pulsar::builder(url, TokioExecutor)
        .with_connection_guard(Arc::new(guard))
        .with_connection_retry_options(ConnectionRetryOptions {
            max_retries: 0,
            connection_timeout: Duration::from_secs(5),
            ..Default::default()
        })
        .with_auth(Authentication {
            name: "token".to_string(),
            data: TOKEN.as_bytes().to_vec(),
        })
        .build()
        .await
        .unwrap_or_else(|_| panic!("the first broker connects"))
}

fn is_guard_refusal(error: &PulsarError) -> bool {
    matches!(
        error,
        PulsarError::Connection(ConnectionError::GuardRefused(_))
            | PulsarError::ServiceDiscovery(pulsar::error::ServiceDiscoveryError::Connection(
                ConnectionError::GuardRefused(_)
            ))
    )
}

/// At the limit, Penguin's sending client keeps the connection and a real reply still gets
/// through on it; one frame more and the client closes it.
#[tokio::test]
async fn unmatched_frames_are_kept_up_to_the_limit_and_one_more_closes_the_connection() {
    let script = |count| Script {
        flood: Some((Stage::Connect, count)),
        ..Default::default()
    };
    let at_limit = FakeBroker::start(script(UNMATCHED_LIMIT)).await;
    let pulsar = client(&config(at_limit.url(), 3_000)).await.unwrap();
    assert_eq!(at_limit.closed().await, 0);
    assert_eq!(
        pulsar.lookup_partitioned_topic_number(TOPIC).await.unwrap(),
        0,
        "a real reply still gets through"
    );
    assert_eq!(at_limit.accepted().await, 1, "on the same connection");

    let over = FakeBroker::start(script(UNMATCHED_LIMIT + 1)).await;
    let _alive = client(&config(over.url(), 3_000)).await.unwrap();
    assert_eq!(over.closed().await, 1, "the client is alive, so it closed the connection");
}

/// The broker stops at 20000 frames. A client that kept them all would read every one; this one
/// closes after the limit, and the broker's writes start failing.
#[tokio::test]
async fn a_flood_of_unmatched_frames_closes_the_connection_and_holds_nothing() {
    const FRAMES: usize = 20_000;
    let broker = FakeBroker::start(Script {
        flood: Some((Stage::Connect, FRAMES)),
        ..Default::default()
    })
    .await;
    let _alive = client(&config(broker.url(), 3_000)).await.unwrap();
    broker.until_closed().await;
    assert_eq!(broker.flood_refused.load(Ordering::SeqCst), 1, "the client stopped reading");
    assert!(broker.flooded.load(Ordering::SeqCst) < FRAMES);
}

/// A send waiting for its receipt when unmatched frames close the connection may be stored:
/// `produce_one` says unknown, after exactly one attempt.
#[tokio::test]
async fn a_send_pending_when_unmatched_frames_close_the_connection_is_unknown() {
    let next = FakeBroker::start(Script {
        flood: Some((Stage::Send, UNMATCHED_LIMIT + 1)),
        ..Default::default()
    })
    .await;
    let first = FakeBroker::start(Script {
        lookup: Some((LookupType::Connect, next.url())),
        ..Default::default()
    })
    .await;
    let result = produce_one(&config(first.url(), 5_000), TOPIC, b"{}".to_vec(), Vec::new()).await;
    assert!(matches!(result, Err(BinaryError::UnknownOutcome(_))), "{result:?}");
    assert_eq!(next.sends.load(Ordering::SeqCst), 1, "exactly one attempt");
    next.until_closed().await;
}

/// The largest payload Penguin sends, far more than a loopback socket buffers, so the write blocks.
fn payload_that_blocks_the_writer() -> Vec<u8> {
    vec![b'x'; MAX_PRODUCE_PAYLOAD_BYTES]
}

/// The broker stops reading, then declares a huge frame. The writer is stuck in a socket write
/// when the decode fails; the send must end on that failure, not on its deadline, and the socket
/// must be let go.
#[tokio::test]
async fn a_decode_failure_interrupts_a_write_blocked_on_a_broker_that_stopped_reading() {
    let next = FakeBroker::start(Script {
        stall: Some(Stall::ThenHugeFrame),
        ..Default::default()
    })
    .await;
    let first = FakeBroker::start(Script {
        lookup: Some((LookupType::Connect, next.url())),
        ..Default::default()
    })
    .await;
    let timeout_ms = 20_000;
    let started = Instant::now();
    let result = produce_one(&config(first.url(), timeout_ms), TOPIC, payload_that_blocks_the_writer(), Vec::new()).await;
    assert!(matches!(result, Err(BinaryError::UnknownOutcome(_))), "{result:?}");
    assert!(
        started.elapsed() < Duration::from_millis(timeout_ms / 2),
        "ended by the decode failure, not the deadline ({:?})",
        started.elapsed()
    );
    next.until_closed().await;
}

/// No decode failure: the send runs out of time with its write still blocked, and the client
/// going away (`produce_one` drops it) is what releases the socket.
#[tokio::test]
async fn the_client_going_away_interrupts_a_write_blocked_on_a_broker_that_stopped_reading() {
    let next = FakeBroker::start(Script {
        stall: Some(Stall::Silently),
        ..Default::default()
    })
    .await;
    let first = FakeBroker::start(Script {
        lookup: Some((LookupType::Connect, next.url())),
        ..Default::default()
    })
    .await;
    let result = produce_one(&config(first.url(), 1_000), TOPIC, payload_that_blocks_the_writer(), Vec::new()).await;
    assert!(matches!(result, Err(BinaryError::UnknownOutcome(_))), "{result:?}");
    next.until_closed().await;
}

/// `localhost` is two addresses here. The broker listens on one and refuses the handshake; the
/// other refuses the connection. The broker's answer is what comes back, not "connection refused".
#[tokio::test]
async fn a_brokers_refusal_survives_a_refused_second_address() {
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let port = listener.local_addr().unwrap().port();
    let addresses: Vec<SocketAddr> = tokio::net::lookup_host(("localhost", port)).await.unwrap().collect();
    assert!(
        addresses.iter().any(SocketAddr::is_ipv4) && addresses.iter().any(SocketAddr::is_ipv6),
        "this test needs localhost to resolve to both families: {addresses:?}"
    );
    let broker = FakeBroker::on(
        listener,
        Script {
            refuse_connect: Some(proto::ServerError::AuthenticationError),
            ..Default::default()
        },
    );
    let refused = client(&config(format!("pulsar://localhost:{port}"), 3_000)).await.err().expect("refused");
    assert!(matches!(refused, BinaryError::Authentication(_)), "{refused:?}");
    assert_eq!(broker.accepted().await, 1, "the broker was reached and answered");
}

/// Every line the client logs during a real authenticated handshake and lookup, at trace level.
/// The broker saw the token, so it really was in play.
#[tokio::test]
async fn no_token_reaches_any_log_line_at_trace_level() {
    capture_logs();
    let broker = FakeBroker::start(Script {
        lookup: Some((LookupType::Connect, "pulsar://127.0.0.1:1".to_string())),
        ..Default::default()
    })
    .await;
    let pulsar = token_client(
        &broker.url(),
        RecordingGuard {
            refuse_port: Some(1),
            ..Default::default()
        },
    )
    .await;
    assert!(pulsar.lookup_topic(TOPIC).await.is_err());
    assert_eq!(broker.auth_seen.lock().unwrap()[0].as_deref(), Some(TOKEN.as_bytes()));

    // A clone: a failed assert must not poison the lock other tests log through.
    let logs = LOGS.lock().unwrap().clone();
    assert!(logs.contains("sending message"), "the trace lines were captured");
    assert!(!logs.contains(TOKEN), "token in the logs");
}

/// A redirect or an advertised broker is put to the guard, with the addresses it would dial,
/// before any socket: refused, the next broker never sees a connection or the token.
#[tokio::test]
async fn a_refused_lookup_redirect_or_advertised_broker_opens_no_socket() {
    for kind in [LookupType::Redirect, LookupType::Connect] {
        let next = FakeBroker::start(Script::default()).await;
        let first = FakeBroker::start(Script {
            lookup: Some((kind, next.url())),
            ..Default::default()
        })
        .await;
        let guard = RecordingGuard {
            refuse_port: Some(next.port),
            ..Default::default()
        };
        let pulsar = token_client(&first.url(), guard.clone()).await;
        let error = pulsar.lookup_topic(TOPIC).await.err().unwrap();
        assert!(is_guard_refusal(&error), "{kind:?}: {error:?}");
        assert_eq!(next.accepted().await, 0, "{kind:?}");
        assert!(next.auth_seen.lock().unwrap().is_empty(), "{kind:?}: no token left");
        assert_eq!(first.accepts.load(Ordering::SeqCst), 1, "{kind:?}");

        let seen = guard.seen.lock().unwrap();
        let asked = seen.last().unwrap();
        assert_eq!(asked.addresses, [SocketAddr::from(([127, 0, 0, 1], next.port))]);
        assert!(asked.authenticated);
    }
}

/// The TLS test leaf of `ops/grafana/testdata`, shared rather than copied.
const TEST_LEAF: &str = include_str!("../../../ops/grafana/testdata/test-leaf.pem");
const TEST_LEAF_KEY: &str = include_str!("../../../ops/grafana/testdata/test-leaf.key");
/// A broker's name this machine cannot resolve (`.invalid` never does), as a cloud broker's
/// private name cannot be reached from outside its network.
const PRIVATE_BROKER: &str = "pb1.penguin.invalid";

/// The lookup answer naming `PRIVATE_BROKER`.
fn private_broker() -> String {
    format!("pulsar+ssl://{PRIVATE_BROKER}:6651")
}

/// The tests naming `PRIVATE_BROKER` need a resolver that does not answer `.invalid` names
/// (RFC 6761), as the usual ones do not.
async fn assert_private_broker_does_not_resolve() {
    assert!(
        tokio::net::lookup_host((PRIVATE_BROKER, 6651)).await.is_err(),
        "this test needs a resolver that does not answer {PRIVATE_BROKER}"
    );
}

/// A path that takes the socket and never answers, as a VPN with no route behind it does: every
/// socket it accepts is held open for as long as the test runs. Its broker URL.
fn black_hole() -> String {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    std::thread::spawn(move || {
        let mut held = Vec::new();
        for socket in listener.incoming().flatten() {
            held.push(socket);
        }
    });
    format!("pulsar+ssl://127.0.0.1:{port}")
}

/// What a `TlsEntry` does.
#[derive(Clone, Default)]
struct EntryScript {
    /// Lookup answers, one per lookup in turn; the last one repeats.
    brokers: Vec<String>,
    /// A connection asking for this name is dropped before any certificate, as the path to a
    /// private broker drops it. An IP address is sent as no name: "".
    cut: Option<&'static str>,
    /// A connection asking for this name is refused at CONNECT, as a broker refuses a token.
    refuse: Option<&'static str>,
    /// A PRODUCER on a connection asking for this name is refused as a broker that does not serve the topic refuses
    /// it (`ServiceNotReady`): a route that reached the wrong broker.
    not_ready: Option<&'static str>,
    /// Waits this long before taking up a handshake: a slow but working path.
    stall: Duration,
    /// The certificate and key it presents (PEM); the shared test leaf when unset.
    identity: Option<(String, String)>,
}

fn routing(brokers: Vec<String>) -> EntryScript {
    EntryScript {
        brokers,
        ..Default::default()
    }
}

/// A TLS listener on loopback that records the name each connection asks for (SNI) and the
/// credential its CONNECT carries, and answers as a broker. As the service address it plays the
/// entry a cloud Pulsar puts in front of its brokers, which routes by that name.
#[derive(Clone)]
struct TlsEntry {
    port: u16,
    names: Arc<Mutex<Vec<String>>>,
    /// (name, credential) of every CONNECT.
    auth_seen: Arc<Mutex<Vec<NamedCredential>>>,
}

type NamedCredential = (String, Option<Vec<u8>>);

impl TlsEntry {
    fn start(script: EntryScript) -> Self {
        use rustls::pki_types::{pem::PemObject, CertificateDer, PrivateKeyDer};
        let (leaf, key) = script
            .identity
            .clone()
            .unwrap_or_else(|| (TEST_LEAF.to_string(), TEST_LEAF_KEY.to_string()));
        let chain = vec![CertificateDer::from_pem_slice(leaf.as_bytes()).unwrap()];
        let key = PrivateKeyDer::from_pem_slice(key.as_bytes()).unwrap();
        let config = Arc::new(
            rustls::ServerConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
                .with_safe_default_protocol_versions()
                .unwrap()
                .with_no_client_auth()
                .with_single_cert(chain, key)
                .unwrap(),
        );
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let entry = Self {
            port: listener.local_addr().unwrap().port(),
            names: Arc::default(),
            auth_seen: Arc::default(),
        };
        let (served, lookups) = (entry.clone(), Arc::new(AtomicUsize::new(0)));
        std::thread::spawn(move || {
            for socket in listener.incoming().flatten() {
                let (config, served, script, lookups) =
                    (Arc::clone(&config), served.clone(), script.clone(), Arc::clone(&lookups));
                std::thread::spawn(move || serve_tls(socket, config, &served, &script, &lookups));
            }
        });
        entry
    }

    fn url(&self) -> String {
        format!("pulsar+ssl://localhost:{}", self.port)
    }

    /// As a broker a lookup names: by IP address, so the connection asks for no name.
    fn broker_url(&self) -> String {
        format!("pulsar+ssl://127.0.0.1:{}", self.port)
    }

    fn names(&self) -> Vec<String> {
        self.names.lock().unwrap().clone()
    }
}

/// Returns when the client closes the connection, or at a cut.
fn serve_tls(
    mut socket: std::net::TcpStream,
    config: Arc<rustls::ServerConfig>,
    entry: &TlsEntry,
    script: &EntryScript,
    lookups: &AtomicUsize,
) -> Option<()> {
    use std::io::{Read as _, Write as _};
    std::thread::sleep(script.stall);
    let mut acceptor = rustls::server::Acceptor::default();
    let accepted = loop {
        if acceptor.read_tls(&mut socket).ok()? == 0 {
            return None;
        }
        if let Some(accepted) = acceptor.accept().ok()? {
            break accepted;
        }
    };
    let name = accepted.client_hello().server_name().unwrap_or_default().to_string();
    entry.names.lock().unwrap().push(name.clone());
    if Some(name.as_str()) == script.cut {
        return None;
    }
    let mut tls = rustls::StreamOwned::new(accepted.into_connection(config).ok()?, socket);
    loop {
        let mut size = [0; 4];
        tls.read_exact(&mut size).ok()?;
        let mut buffer = vec![0; u32::from_be_bytes(size) as usize];
        tls.read_exact(&mut buffer).ok()?;
        let command_size = u32::from_be_bytes(buffer[..4].try_into().unwrap()) as usize;
        let command = BaseCommand::decode(&buffer[4..4 + command_size]).unwrap();
        if let Some(connect) = &command.connect {
            entry.auth_seen.lock().unwrap().push((name.clone(), connect.auth_data.clone()));
        }
        let reply = if command.connect.is_some() && Some(name.as_str()) == script.refuse {
            reply_to(
                &command,
                &Script {
                    refuse_connect: Some(proto::ServerError::AuthenticationError),
                    ..Default::default()
                },
            )
        } else if let Some(asked) = command.producer.as_ref().filter(|_| Some(name.as_str()) == script.not_ready) {
            Some(BaseCommand {
                r#type: Type::Error as i32,
                error: Some(proto::CommandError {
                    request_id: asked.request_id,
                    error: proto::ServerError::ServiceNotReady as i32,
                    message: "the topic is not served by this broker".to_string(),
                }),
                ..Default::default()
            })
        } else if let Some(asked) = &command.lookup_topic {
            let turn = lookups.fetch_add(1, Ordering::SeqCst);
            script.brokers.get(turn).or(script.brokers.last()).map(|broker| BaseCommand {
                r#type: Type::LookupResponse as i32,
                lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                    broker_service_url_tls: Some(broker.clone()),
                    response: Some(LookupType::Connect as i32),
                    request_id: asked.request_id,
                    authoritative: Some(true),
                    ..Default::default()
                }),
                ..Default::default()
            })
        } else if let Some(sent) = &command.send {
            Some(BaseCommand {
                r#type: Type::SendReceipt as i32,
                send_receipt: Some(proto::CommandSendReceipt {
                    producer_id: sent.producer_id,
                    sequence_id: sent.sequence_id,
                    message_id: Some(proto::MessageIdData {
                        ledger_id: 7,
                        entry_id: 3,
                        ..Default::default()
                    }),
                    ..Default::default()
                }),
                ..Default::default()
            })
        } else if let Some(closing) = &command.close_producer {
            Some(BaseCommand {
                r#type: Type::Success as i32,
                success: Some(proto::CommandSuccess {
                    request_id: closing.request_id,
                    ..Default::default()
                }),
                ..Default::default()
            })
        } else {
            reply_to(&command, &Script::default())
        };
        if let Some(reply) = reply {
            tls.write_all(&frame(&reply)).ok()?;
            tls.flush().ok()?;
        }
    }
}

/// macOS refuses the shared test leaf under verification (it is valid for longer than 825 days),
/// so these run with verification off. The vendored client hands TLS the broker's host as the
/// one name it both sends (SNI) and verifies, so the name the entry records is the name the
/// certificate would be checked against.
fn entry_config(entry: &TlsEntry) -> BinaryClientConfig {
    BinaryClientConfig {
        tls_verify: false,
        ..config(entry.url(), 10_000)
    }
}

/// How long a direct dial runs alone at the 10 s timeout above: the vendored client's head start.
const HEAD_START: Duration = Duration::from_secs(2);

/// The cloud case: the lookup names a broker by a name only its own network reaches. Penguin's
/// sending client reaches it through the service address by the broker's own name, and the
/// message is stored: a receipt comes back.
#[tokio::test]
async fn a_broker_out_of_reach_is_reached_through_the_service_address_by_its_own_name() {
    assert_private_broker_does_not_resolve().await;
    let entry = TlsEntry::start(routing(vec![private_broker()]));
    let message_id = produce_one(&entry_config(&entry), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    assert_eq!(entry.names(), ["localhost", PRIVATE_BROKER]);
}

/// The usual case: the broker a lookup names answers directly. It is used at once, and the
/// service address is never asked for it.
#[tokio::test]
async fn a_broker_that_answers_directly_is_used_without_the_route() {
    let broker = TlsEntry::start(EntryScript::default());
    let entry = TlsEntry::start(routing(vec![broker.broker_url()]));
    let started = Instant::now();
    let message_id = produce_one(&entry_config(&entry), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    assert!(started.elapsed() < HEAD_START, "{:?}", started.elapsed());
    assert_eq!(entry.names(), ["localhost"], "the route was never dialled");
    assert_eq!(broker.names(), [""], "the broker served the send");
}

/// The path to the broker takes the socket and never answers the handshake, as a VPN with no
/// route behind it does: waiting out the connection timeout on every address would outlast the
/// send. After the head start the route is dialled alongside, and the send is stored well
/// within the 10 s the direct attempt alone would take.
#[tokio::test]
async fn a_broker_path_that_never_answers_gives_way_to_the_route_after_a_head_start() {
    let entry = TlsEntry::start(routing(vec![black_hole()]));
    let started = Instant::now();
    let message_id = produce_one(&entry_config(&entry), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap();
    let took = started.elapsed();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    assert!(took >= HEAD_START, "the direct attempt had its head start: {took:?}");
    assert!(took < HEAD_START * 3, "{took:?}");
    assert_eq!(entry.names(), ["localhost", ""]);
}

/// Once a client needed the route for one broker, the next broker is dialled through it at once:
/// a live view opens its partitions, broker after broker, under one deadline.
#[tokio::test]
async fn once_the_route_was_needed_the_next_broker_is_dialled_through_it_at_once() {
    let entry = TlsEntry::start(routing(vec![black_hole(), black_hole()]));
    let pulsar = client(&entry_config(&entry)).await.unwrap();
    let started = Instant::now();
    pulsar.lookup_topic(TOPIC).await.unwrap();
    assert!(started.elapsed() >= HEAD_START, "{:?}", started.elapsed());
    let started = Instant::now();
    pulsar.lookup_topic("persistent://t/ns/payments").await.unwrap();
    assert!(started.elapsed() < HEAD_START / 2, "{:?}", started.elapsed());
    assert_eq!(entry.names(), ["localhost", "", ""]);
}

/// The broker answers through the route with a refusal of the credential: that answer is what
/// Penguin reports, not the direct attempt's failure to reach it.
#[tokio::test]
async fn a_brokers_refusal_through_the_route_is_what_comes_back() {
    assert_private_broker_does_not_resolve().await;
    let entry = TlsEntry::start(EntryScript {
        refuse: Some(PRIVATE_BROKER),
        ..routing(vec![private_broker()])
    });
    let error = produce_one(&entry_config(&entry), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap_err();
    assert!(matches!(error, BinaryError::Authentication(_)), "{error:?}");
    assert_eq!(entry.names(), ["localhost", PRIVATE_BROKER]);
}

/// The routed attempt is put to the guard like any other, with the addresses it dials, and the
/// token goes only to the service address, which already holds it.
#[tokio::test]
async fn the_routed_attempt_is_put_to_the_guard_and_the_token_goes_only_to_the_service_address() {
    assert_private_broker_does_not_resolve().await;
    let entry = TlsEntry::start(routing(vec![private_broker()]));
    let guard = RecordingGuard::default();
    let pulsar = Pulsar::builder(entry.url(), TokioExecutor)
        .with_connection_guard(Arc::new(guard.clone()))
        .with_connection_retry_options(ConnectionRetryOptions {
            max_retries: 0,
            connection_timeout: Duration::from_secs(10),
            ..Default::default()
        })
        .with_allow_insecure_connection(true)
        .with_tls_hostname_verification_enabled(false)
        .with_auth(Authentication {
            name: "token".to_string(),
            data: TOKEN.as_bytes().to_vec(),
        })
        .build()
        .await
        .unwrap();
    pulsar.lookup_topic(TOPIC).await.unwrap();

    let seen = guard.seen.lock().unwrap().clone();
    let routed = seen.last().unwrap();
    assert_eq!(routed.url, private_broker());
    assert!(routed.authenticated);
    assert!(
        !routed.addresses.is_empty()
            && routed.addresses.iter().all(|address| address.ip().is_loopback() && address.port() == entry.port),
        "{routed:?}"
    );
    let token = Some(TOKEN.as_bytes().to_vec());
    assert_eq!(
        *entry.auth_seen.lock().unwrap(),
        [("localhost".to_string(), token.clone()), (PRIVATE_BROKER.to_string(), token)]
    );
}

/// The entry does not route that name either: what comes back is the direct attempt's failure,
/// as before the route existed, after one try through the entry.
#[tokio::test]
async fn when_the_entry_does_not_route_the_name_the_direct_failure_comes_back() {
    assert_private_broker_does_not_resolve().await;
    let entry = TlsEntry::start(EntryScript {
        cut: Some(PRIVATE_BROKER),
        ..routing(vec![private_broker()])
    });
    let pulsar = client(&entry_config(&entry)).await.unwrap();
    let error = pulsar.lookup_topic(TOPIC).await.err().unwrap();
    assert!(
        matches!(
            error,
            PulsarError::ServiceDiscovery(pulsar::error::ServiceDiscoveryError::Connection(ConnectionError::NotFound))
        ),
        "{error:?}"
    );
    assert_eq!(entry.names(), ["localhost", PRIVATE_BROKER]);
}

/// The route fails first (the entry does not route that name) while a slow but working direct
/// attempt is still on its way: the direct attempt is waited for, and wins.
#[tokio::test]
async fn when_the_route_fails_first_a_slower_direct_attempt_still_wins() {
    let stall = HEAD_START + Duration::from_secs(1);
    let slow = TlsEntry::start(EntryScript {
        stall,
        ..Default::default()
    });
    let entry = TlsEntry::start(EntryScript {
        cut: Some(""),
        ..routing(vec![slow.broker_url()])
    });
    let started = Instant::now();
    let message_id = produce_one(&entry_config(&entry), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    assert!(started.elapsed() >= stall, "{:?}", started.elapsed());
    assert_eq!(entry.names(), ["localhost", ""], "one routed try, cut");
    assert_eq!(slow.names(), [""], "the slow broker served the send");
}

/// The direct path never answers and the broker refuses the credential through the route: the
/// refusal comes back at once, not after the direct attempt's 10 s.
#[tokio::test]
async fn a_refusal_through_the_route_does_not_wait_for_a_silent_direct_path() {
    let entry = TlsEntry::start(EntryScript {
        refuse: Some(""),
        ..routing(vec![black_hole()])
    });
    let started = Instant::now();
    let error = produce_one(&entry_config(&entry), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap_err();
    assert!(matches!(error, BinaryError::Authentication(_)), "{error:?}");
    assert!(started.elapsed() < HEAD_START * 3, "{:?}", started.elapsed());
    assert_eq!(entry.names(), ["localhost", ""]);
}

/// A connection saved with a short timeout (2 s, the whole budget of the send) still leaves the
/// route time to work: the head start is a quarter of it.
#[tokio::test]
async fn a_short_timeout_still_leaves_time_for_the_route() {
    let entry = TlsEntry::start(routing(vec![black_hole()]));
    let short = BinaryClientConfig {
        timeout_ms: 2_000,
        ..entry_config(&entry)
    };
    let message_id = produce_one(&short, TOPIC, b"{}".to_vec(), Vec::new()).await.unwrap();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    assert_eq!(entry.names(), ["localhost", ""]);
}

/// A test CA and a leaf it signs for `names`, valid from yesterday for 30 days (macOS refuses a
/// leaf valid for more than 825 days): (CA, leaf, leaf key), as PEM.
fn short_lived_leaf(names: &[&str]) -> (String, String, String) {
    use chrono::{Datelike, Days, Utc};
    let today = Utc::now().date_naive();
    let window = |params: &mut rcgen::CertificateParams| {
        let at = |date: chrono::NaiveDate| rcgen::date_time_ymd(date.year(), date.month() as u8, date.day() as u8);
        params.not_before = at(today - Days::new(1));
        params.not_after = at(today + Days::new(30));
    };
    let mut ca_params = rcgen::CertificateParams::new(Vec::<String>::new()).unwrap();
    ca_params.is_ca = rcgen::IsCa::Ca(rcgen::BasicConstraints::Unconstrained);
    ca_params.key_usages = vec![rcgen::KeyUsagePurpose::KeyCertSign, rcgen::KeyUsagePurpose::CrlSign];
    ca_params.distinguished_name.push(rcgen::DnType::CommonName, "Penguin test CA");
    window(&mut ca_params);
    let ca = rcgen::CertifiedIssuer::self_signed(ca_params, rcgen::KeyPair::generate().unwrap()).unwrap();
    let names: Vec<String> = names.iter().map(|name| name.to_string()).collect();
    let mut leaf_params = rcgen::CertificateParams::new(names.clone()).unwrap();
    leaf_params.extended_key_usages = vec![rcgen::ExtendedKeyUsagePurpose::ServerAuth];
    leaf_params.distinguished_name.push(rcgen::DnType::CommonName, names[0].clone());
    window(&mut leaf_params);
    let leaf_key = rcgen::KeyPair::generate().unwrap();
    let leaf = leaf_params.signed_by(&leaf_key, &ca).unwrap();
    (ca.pem(), leaf.pem(), leaf_key.serialize_pem())
}

/// A file in the system's temporary directory, removed when dropped.
struct TempFile(std::path::PathBuf);

impl TempFile {
    fn new(contents: &str) -> Self {
        static NEXT: AtomicUsize = AtomicUsize::new(0);
        let path = std::env::temp_dir().join(format!(
            "penguin-route-test-{}-{}.pem",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        std::fs::write(&path, contents).unwrap();
        Self(path)
    }
}

impl Drop for TempFile {
    fn drop(&mut self) {
        let _ = std::fs::remove_file(&self.0);
    }
}

/// As a saved connection with a token, its own CA file and verification on.
fn verified_config(entry: &TlsEntry, ca: &TempFile) -> BinaryClientConfig {
    BinaryClientConfig {
        auth_type: "jwt".to_string(),
        token: Some(TOKEN.to_string()),
        tls_verify: true,
        tls_ca_path: Some(ca.0.to_string_lossy().into_owned()),
        ..config(entry.url(), 10_000)
    }
}

/// With verification on, the route trusts a certificate valid for the broker's own name: the send
/// goes through it, token and all.
#[tokio::test]
async fn with_verification_on_the_route_trusts_a_certificate_for_the_brokers_name() {
    assert_private_broker_does_not_resolve().await;
    let (ca, leaf, key) = short_lived_leaf(&["localhost", PRIVATE_BROKER]);
    let entry = TlsEntry::start(EntryScript {
        identity: Some((leaf, key)),
        ..routing(vec![private_broker()])
    });
    let ca = TempFile::new(&ca);
    let message_id = produce_one(&verified_config(&entry, &ca), TOPIC, b"{}".to_vec(), Vec::new())
        .await
        .unwrap();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    let token = Some(TOKEN.as_bytes().to_vec());
    assert_eq!(
        *entry.auth_seen.lock().unwrap(),
        [("localhost".to_string(), token.clone()), (PRIVATE_BROKER.to_string(), token)]
    );
}

/// With verification on, a certificate that is not valid for the broker's name is refused on the
/// route, even though the service address's own name checks out: nothing goes out under the
/// broker's name, and the send fails as it did before the route existed.
#[tokio::test]
async fn with_verification_on_the_route_refuses_a_certificate_not_for_the_brokers_name() {
    assert_private_broker_does_not_resolve().await;
    let (ca, leaf, key) = short_lived_leaf(&["localhost"]);
    let entry = TlsEntry::start(EntryScript {
        identity: Some((leaf, key)),
        ..routing(vec![private_broker()])
    });
    let ca = TempFile::new(&ca);
    let result = produce_one(&verified_config(&entry, &ca), TOPIC, b"{}".to_vec(), Vec::new()).await;
    assert!(result.is_err(), "{result:?}");
    assert_eq!(entry.names(), ["localhost", PRIVATE_BROKER], "the route was tried");
    assert_eq!(
        *entry.auth_seen.lock().unwrap(),
        [("localhost".to_string(), Some(TOKEN.as_bytes().to_vec()))],
        "no CONNECT, and so no token, under the broker's name"
    );
}

/// With the route remembered, a broker is still dialled directly beside it: here the entry does
/// not route that broker's name, so only the direct attempt can connect, and it does.
#[tokio::test]
async fn with_the_route_remembered_a_broker_is_still_dialled_directly_beside_it() {
    assert_private_broker_does_not_resolve().await;
    let direct = TlsEntry::start(EntryScript::default());
    let entry = TlsEntry::start(EntryScript {
        cut: Some(""),
        ..routing(vec![private_broker(), direct.broker_url()])
    });
    let pulsar = client(&entry_config(&entry)).await.unwrap();
    pulsar.lookup_topic(TOPIC).await.unwrap();
    pulsar.lookup_topic("persistent://t/ns/payments").await.unwrap();
    assert_eq!(direct.names(), [""], "reached directly");
    assert_eq!(entry.names()[..2], ["localhost", PRIVATE_BROKER]);
}

/// A broker reached directly ends the memory: the next broker whose path never answers gets the
/// head start again, as a client that never needed the route would.
#[tokio::test]
async fn a_broker_reached_directly_ends_the_remembered_route() {
    assert_private_broker_does_not_resolve().await;
    let direct = TlsEntry::start(EntryScript::default());
    // `localhost.` resolves here but is another name than the service address's `localhost`.
    let silent = black_hole().replace("127.0.0.1", "localhost.");
    let entry = TlsEntry::start(EntryScript {
        cut: Some(""),
        ..routing(vec![private_broker(), direct.broker_url(), silent])
    });
    let pulsar = client(&entry_config(&entry)).await.unwrap();
    pulsar.lookup_topic(TOPIC).await.unwrap();
    pulsar.lookup_topic("persistent://t/ns/payments").await.unwrap();
    let started = Instant::now();
    pulsar.lookup_topic("persistent://t/ns/refunds").await.unwrap();
    assert!(started.elapsed() >= HEAD_START, "{:?}", started.elapsed());
}

// Route memory (spec WS6): one memory per network path, shared by every client Penguin makes for it, so a press, which
// makes a new client, does not pay the head start again.

/// The vendored client's `SNI_ROUTE_REMEMBERED_HEAD_START`: the direct dial's head start while the route is remembered.
const REMEMBERED_HEAD_START: Duration = Duration::from_millis(250);

/// One product send through a new client, as every press makes one: stored, and how long it took.
async fn timed_send(config: &BinaryClientConfig) -> Duration {
    let started = Instant::now();
    let message_id = produce_one(config, TOPIC, b"{}".to_vec(), Vec::new()).await.unwrap();
    assert!(message_id.starts_with("ledger=7;entry=3;"), "{message_id}");
    started.elapsed()
}

/// One lookup through a new client: how long it took.
async fn timed_lookup(config: &BinaryClientConfig, topic: &str) -> Duration {
    let pulsar = client(config).await.unwrap();
    let started = Instant::now();
    pulsar.lookup_topic(topic).await.unwrap();
    started.elapsed()
}

/// The host:port a lookup names for a broker URL, as the memory keeps a broker.
fn broker_of(url: &str) -> String {
    url.trim_start_matches("pulsar+ssl://").to_string()
}

/// N1. What the memory is for: the broker's own path never answers, so the first send waits out the head start. The
/// second send, from a new client, gives the direct path only the remembered head start.
#[tokio::test]
async fn the_second_send_through_a_silent_broker_path_does_not_wait_again() {
    let entry = TlsEntry::start(routing(vec![black_hole()]));
    let first = timed_send(&entry_config(&entry)).await;
    let second = timed_send(&entry_config(&entry)).await;
    println!("N1 the binary part of a send: first {first:?}, second {second:?}");
    assert!(first >= HEAD_START, "{first:?}");
    assert!(second >= REMEMBERED_HEAD_START, "the direct path still had its head start: {second:?}");
    assert!(second < HEAD_START / 2, "{second:?}");
    assert_eq!(entry.names(), ["localhost", "", "localhost", ""]);
}

/// N2. A Reader's client (the live view, search) is a client of the same path: after a send learned the route, its
/// first broker pays only the remembered head start too.
#[tokio::test]
async fn a_reader_after_a_send_reuses_the_route_memory() {
    let entry = TlsEntry::start(routing(vec![black_hole()]));
    assert!(timed_send(&entry_config(&entry)).await >= HEAD_START);
    let reader = reader_client(&entry_config(&entry), SEND_LIMITS).await.unwrap();
    let started = Instant::now();
    reader.lookup_topic(TOPIC).await.unwrap();
    assert!(started.elapsed() < HEAD_START / 2, "{:?}", started.elapsed());
}

/// N3. A broker reached directly ends the memory for every client of the path. Three clients, one after another: the
/// first needs the route; the second's broker answers directly (the entry would not route it); the third's path never
/// answers, and it pays the full head start again.
#[tokio::test]
async fn a_broker_reached_directly_ends_the_memory_for_every_client() {
    let direct = TlsEntry::start(EntryScript::default());
    // `localhost.` resolves here but is another name than the service address's `localhost`, so the route takes it.
    let [silent, also_silent] = [black_hole(), black_hole()].map(|url| url.replace("127.0.0.1", "localhost."));
    let entry = TlsEntry::start(EntryScript {
        cut: Some(""),
        ..routing(vec![silent, direct.broker_url(), also_silent])
    });
    let config = entry_config(&entry);
    assert!(timed_lookup(&config, TOPIC).await >= HEAD_START);
    let memory = route_memory(&config);
    let next = broker_of(&direct.broker_url());
    assert!(memory.needed_at(&next, Instant::now()), "the next broker is dialled with the memory set");
    timed_lookup(&config, "persistent://t/ns/payments").await;
    assert_eq!(direct.names(), [""], "reached directly");
    assert!(!memory.needed_at(&next, Instant::now()));
    let third = timed_lookup(&config, "persistent://t/ns/refunds").await;
    assert!(third >= HEAD_START, "{third:?}");
}

/// N4. Two service addresses never share a memory, on the same host too: the route one learned is not the other's.
#[tokio::test]
async fn two_service_addresses_never_share_a_memory() {
    let silent = black_hole();
    let one = TlsEntry::start(routing(vec![silent.clone()]));
    let other = TlsEntry::start(routing(vec![silent]));
    assert!(timed_send(&entry_config(&one)).await >= HEAD_START);
    let took = timed_send(&entry_config(&other)).await;
    assert!(took >= HEAD_START, "{took:?}");
}

/// N5. With the memory set by another client, a broker is still dialled directly: here the entry does not route its
/// name, so only the direct attempt can connect, and it does.
#[tokio::test]
async fn the_direct_attempt_is_still_dialled_with_the_memory_set() {
    let direct = TlsEntry::start(EntryScript::default());
    let silent = black_hole().replace("127.0.0.1", "localhost.");
    let entry = TlsEntry::start(EntryScript {
        cut: Some(""),
        ..routing(vec![silent, direct.broker_url()])
    });
    let config = entry_config(&entry);
    timed_lookup(&config, TOPIC).await;
    let next = broker_of(&direct.broker_url());
    assert!(route_memory(&config).needed_at(&next, Instant::now()), "the memory is set");
    timed_lookup(&config, "persistent://t/ns/payments").await;
    assert_eq!(direct.names(), [""], "reached directly");
}

/// N6. The memory changes when the route is dialled, never what is trusted. A client with verification off learns the
/// route; a client with verification on, to the same service address, is another path, and its route still refuses a
/// certificate that is not for the broker's name: no token goes under that name.
#[tokio::test]
async fn a_memory_learned_without_verification_never_relaxes_verification() {
    assert_private_broker_does_not_resolve().await;
    let (ca, leaf, key) = short_lived_leaf(&["localhost"]);
    let entry = TlsEntry::start(EntryScript {
        identity: Some((leaf, key)),
        ..routing(vec![private_broker()])
    });
    let ca = TempFile::new(&ca);
    timed_send(&entry_config(&entry)).await;
    let result = produce_one(&verified_config(&entry, &ca), TOPIC, b"{}".to_vec(), Vec::new()).await;
    assert!(result.is_err(), "{result:?}");
    let token = Some(TOKEN.as_bytes().to_vec());
    assert!(
        !entry.auth_seen.lock().unwrap().contains(&(PRIVATE_BROKER.to_string(), token)),
        "no token under the broker's name"
    );
}

/// N7. The memory is an option Penguin sets on its own clients. A client built without it keeps the vendored client's
/// own memory, and pays the head start though Penguin's clients of the same path learned the route.
#[tokio::test]
async fn a_bare_client_keeps_its_own_memory() {
    let entry = TlsEntry::start(routing(vec![black_hole()]));
    assert!(timed_send(&entry_config(&entry)).await >= HEAD_START);
    let bare = Pulsar::builder(entry.url(), TokioExecutor)
        .with_connection_retry_options(ConnectionRetryOptions {
            max_retries: 0,
            connection_timeout: Duration::from_secs(10),
            ..Default::default()
        })
        .with_allow_insecure_connection(true)
        .with_tls_hostname_verification_enabled(false)
        .build()
        .await
        .unwrap();
    let started = Instant::now();
    bare.lookup_topic(TOPIC).await.unwrap();
    assert!(started.elapsed() >= HEAD_START, "{:?}", started.elapsed());
}

/// N8. The memory is kept per network path: where the service address is and how TLS is checked there. The host's case
/// and a default port written out are the same path; another port, host, scheme, verification or CA is not; no
/// credential is part of the key.
#[test]
fn route_memory_keys_by_path_not_by_credentials() {
    let at = |url: &str| BinaryClientConfig {
        tls_verify: false,
        ..config(url.to_string(), 1_000)
    };
    let path = at("pulsar+ssl://Route-Key.Example.invalid:6651");
    let memory = route_memory(&path);
    let shared = |other: BinaryClientConfig| Arc::ptr_eq(&memory, &route_memory(&other));
    assert!(shared(at("pulsar+ssl://route-key.example.invalid")), "the host's case, the default port");
    assert!(
        shared(BinaryClientConfig {
            auth_type: "jwt".into(),
            token: Some(TOKEN.into()),
            timeout_ms: 9_000,
            ..path.clone()
        }),
        "a credential or a timeout"
    );
    assert!(!shared(at("pulsar+ssl://route-key.example.invalid:6652")), "another port");
    assert!(!shared(at("pulsar+ssl://other.route-key.example.invalid:6651")), "another host");
    assert!(!shared(at("pulsar://route-key.example.invalid:6651")), "another scheme");
    assert!(!shared(BinaryClientConfig { tls_verify: true, ..path.clone() }), "verification");
    assert!(
        !shared(BinaryClientConfig {
            tls_ca_path: Some("/nowhere/penguin-test-ca.pem".into()),
            ..path.clone()
        }),
        "a CA"
    );
    assert!(!route_key(&BinaryClientConfig { token: Some(TOKEN.into()), ..path }).contains(TOKEN));
    assert_eq!(network_path("pulsar://Plain.Example.invalid"), network_path("pulsar://plain.example.invalid:6650"));
    assert_eq!(network_path("https://Admin.Example.invalid"), network_path("https://admin.example.invalid:443"));
    assert_ne!(network_path("pulsar://plain.example.invalid"), None);
}

/// N9. A remembered route lasts 10 minutes from when it was first learned: a later route win does not renew it. A
/// broker's own answer decides for it; a broker the path has no answer for takes the latest one; at most 64 brokers.
#[test]
fn the_memory_forgets_after_its_ttl_and_decides_per_broker() {
    let t0 = Instant::now();
    let at = |seconds: u64| t0 + Duration::from_secs(seconds);
    let routes = PathRoutes::default();
    routes.record_at("pb1:6651", true, t0);
    assert!(routes.needed_at("pb1:6651", at(9 * 60)));
    assert!(routes.needed_at("pb2:6651", at(9 * 60)), "a broker it has no answer for: the latest one's");
    routes.record_at("pb1:6651", true, at(9 * 60));
    assert!(routes.needed_at("pb1:6651", at(10 * 60 - 1)));
    assert!(!routes.needed_at("pb1:6651", at(10 * 60)), "10 minutes after it was first learned, though it won since");
    assert!(!routes.needed_at("pb2:6651", at(10 * 60)));

    let routes = PathRoutes::default();
    routes.record_at("pb2:6651", false, t0);
    routes.record_at("pb1:6651", true, at(1));
    assert!(!routes.needed_at("pb2:6651", at(2)), "its own answer: reached directly");
    assert!(routes.needed_at("pb3:6651", at(2)), "no answer of its own: the latest one's");
    routes.record_at("pb1:6651", false, at(3));
    assert!(!routes.needed_at("pb1:6651", at(4)) && !routes.needed_at("pb3:6651", at(4)), "reached directly ends it");

    for broker in 0..100 {
        routes.record_at(&format!("pb{broker}:6651"), true, at(5));
    }
    assert!(routes.brokers.lock().unwrap().len() <= 64);
}

/// N10. Behind an entry that does not route by the broker's name, a route win can land on another broker, which refuses
/// the topic: `ServiceNotReady`, in whatever error carries it, clears the path's memory. Nothing else does.
#[test]
fn service_not_ready_clears_the_path_memory() {
    use pulsar::error::{ConsumerError, ServiceDiscoveryError};
    let config = BinaryClientConfig {
        tls_verify: false,
        ..config("pulsar+ssl://forget.route-key.example.invalid:6651".into(), 1_000)
    };
    let not_ready = || ConnectionError::PulsarError(Some(ServerError::ServiceNotReady), Some("not served here".into()));
    let learned = || {
        route_memory(&config).record_at("pb1:6651", true, Instant::now());
        route_memory(&config).needed_at("pb1:6651", Instant::now())
    };
    for other in [
        PulsarError::Connection(ConnectionError::PulsarError(Some(ServerError::AuthorizationError), None)),
        PulsarError::Connection(ConnectionError::Disconnected),
        PulsarError::Producer(ProducerError::Fenced),
        PulsarError::ServiceDiscovery(ServiceDiscoveryError::Query(Some(ServerError::MetadataError), None)),
    ] {
        assert!(learned());
        forget_route_after(&config, &other);
        assert!(route_memory(&config).needed_at("pb1:6651", Instant::now()), "{other:?}");
    }
    for refused in [
        PulsarError::Connection(not_ready()),
        PulsarError::Producer(ProducerError::Connection(not_ready())),
        PulsarError::Consumer(ConsumerError::Connection(not_ready())),
        PulsarError::ServiceDiscovery(ServiceDiscoveryError::Connection(not_ready())),
        PulsarError::ServiceDiscovery(ServiceDiscoveryError::Query(Some(ServerError::ServiceNotReady), None)),
    ] {
        assert!(learned());
        forget_route_after(&config, &refused);
        assert!(!route_memory(&config).needed_at("pb1:6651", Instant::now()), "{refused:?}");
    }
}

/// The known limit, end to end: the route reaches a broker that does not serve the topic, and it refuses the producer.
/// The send fails, and the memory it learned goes with it: the next send gives the direct path its full head start.
#[tokio::test]
async fn a_route_that_reached_the_wrong_broker_clears_the_memory() {
    let entry = TlsEntry::start(EntryScript {
        not_ready: Some(""),
        ..routing(vec![black_hole()])
    });
    let config = entry_config(&entry);
    let first = produce_one(&config, TOPIC, b"{}".to_vec(), Vec::new()).await;
    assert!(first.is_err(), "{first:?}");
    let started = Instant::now();
    let second = produce_one(&config, TOPIC, b"{}".to_vec(), Vec::new()).await;
    assert!(second.is_err(), "{second:?}");
    assert!(started.elapsed() >= HEAD_START, "the memory was cleared: {:?}", started.elapsed());
    assert_eq!(entry.names(), ["localhost", "", "localhost", ""]);
}

/// An Admin REST stand-in for N11. It answers the reads prepare and execute make (the topic lists, and the schema, not
/// found, so the body goes as raw bytes) after `ADMIN_LATENCY` each, keeps every connection open as a real server does,
/// so one connection is one admin client, and notes when it last answered.
#[derive(Clone)]
struct SlowAdmin {
    url: String,
    connections: Arc<AtomicUsize>,
    last_answer: Arc<Mutex<Option<Instant>>>,
}

/// What one admin read costs in N11, as a remote Admin REST does.
const ADMIN_LATENCY: Duration = Duration::from_millis(200);

impl SlowAdmin {
    async fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let admin = Self {
            url: format!("http://{}", listener.local_addr().unwrap()),
            connections: Arc::default(),
            last_answer: Arc::default(),
        };
        let shared = admin.clone();
        tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                shared.connections.fetch_add(1, Ordering::SeqCst);
                tokio::spawn(answer_reads(stream, Arc::clone(&shared.last_answer)));
            }
        });
        admin
    }
}

/// Answers GET after GET on one connection, until the client closes it.
async fn answer_reads(mut stream: TcpStream, last_answer: Arc<Mutex<Option<Instant>>>) {
    let (mut request, mut buffer) = (Vec::new(), [0_u8; 1024]);
    loop {
        let Some(end) = request.windows(4).position(|window| window == b"\r\n\r\n") else {
            match stream.read(&mut buffer).await {
                Ok(0) | Err(_) => return,
                Ok(read) => request.extend_from_slice(&buffer[..read]),
            }
            continue;
        };
        let head = String::from_utf8_lossy(&request[..end]).into_owned();
        request.drain(..end + 4);
        let (status, body) = match head.split(' ').nth(1).unwrap_or_default() {
            "/admin/v2/persistent/t/ns" => (200, r#"["persistent://t/ns/orders"]"#),
            "/admin/v2/persistent/t/ns/partitioned" => (200, "[]"),
            _ => (404, r#"{"reason":"Not Found"}"#),
        };
        tokio::time::sleep(ADMIN_LATENCY).await;
        let answer = format!(
            "HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        );
        if stream.write_all(answer.as_bytes()).await.is_err() {
            return;
        }
        *last_answer.lock().unwrap() = Some(Instant::now());
    }
}

const PRESS_CONNECTION: &str = "route-memory-press";

/// A saved connection whose service address is `entry` and whose admin API is `admin`; sends to `t/ns` allowed.
fn press_db(entry: &TlsEntry, admin: &SlowAdmin) -> rusqlite::Connection {
    use crate::broker::store::{self, ConnectionRow, ProducePolicyRow};
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    crate::db::apply_schema(&conn).unwrap();
    let row = ConnectionRow {
        id: PRESS_CONNECTION.into(),
        kind: "pulsar".into(),
        environment_kind: "qat".into(),
        config_version: 1,
        name: "route press".into(),
        color: "blue".into(),
        admin_url: admin.url.clone(),
        broker_url: entry.url(),
        auth_type: "none".into(),
        secret_handle_id: None,
        default_tenant: "t".into(),
        default_namespace: "ns".into(),
        read_only: false,
        tls_verify: false,
        tls_ca_path: None,
        timeout_ms: 10_000,
        last_status: "unknown".into(),
        last_checked_at: None,
        broker_version: None,
        capabilities_json: None,
        created_at: 1,
        updated_at: 1,
    };
    store::upsert_connection(&conn, &row).unwrap();
    let policy = ProducePolicyRow {
        connection_id: PRESS_CONNECTION.into(),
        namespace_allowlist_json: r#"["t/ns"]"#.into(),
        topic_allowlist_json: "[]".into(),
        ..Default::default()
    };
    store::upsert_produce_policy(&conn, &policy).unwrap();
    conn
}

/// One press as the composer makes it: prepare, then execute with the confirmation it gave. Its admin time (prepare is
/// admin reads only; execute's admin part ends at the admin's last answer) and its binary time (the rest of execute:
/// the client, the broker, the send and its receipt).
async fn press(conn: &mut rusqlite::Connection, admin: &SlowAdmin) -> (Duration, Duration) {
    use crate::broker::commands::{send_execute_in, send_prepare_in, SendExecuteRequest};
    use crate::broker::send::{KeyEncoding, PayloadEncoding, SendPrepareRequest, SendTopic};
    let now_ms = || std::time::SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64;
    let request = SendPrepareRequest {
        connection_id: PRESS_CONNECTION.into(),
        topic: SendTopic {
            tenant: "t".into(),
            namespace: "ns".into(),
            topic: "orders".into(),
            persistent: true,
        },
        payload: r#"{"id":7}"#.into(),
        payload_encoding: PayloadEncoding::Json,
        key: None,
        key_encoding: KeyEncoding::Utf8,
        properties: Vec::new(),
        event_time_ms: None,
    };
    let started = Instant::now();
    let prepared = send_prepare_in(conn, request, None, now_ms()).await.unwrap();
    let prepare = started.elapsed();
    assert!(prepared.error.is_none(), "{:?}", prepared.error);
    let executing = Instant::now();
    let execute = SendExecuteRequest {
        request_id: prepared.request_id,
        confirmation_token: prepared.confirmation_token.unwrap(),
    };
    let executed = send_execute_in(conn, execute, now_ms()).await.unwrap();
    let ended = Instant::now();
    assert!(
        executed.message_id.as_deref().is_some_and(|id| id.starts_with("ledger=7;entry=3;")),
        "{executed:?}"
    );
    let admin_done = admin.last_answer.lock().unwrap().expect("the admin answered");
    (prepare + admin_done.duration_since(executing), ended.duration_since(admin_done))
}

/// N11. A whole press, as the owner makes it in the composer, through a broker whose own path never answers and an admin
/// API that takes 200 ms a read: admin and binary time for two presses. The second press's client is a new one, and
/// pays only the remembered head start. One admin client per prepare and per execute (`commands/send.rs`): 2 admin
/// clients a press. Counted as clients built, not TCP accepts: under load hyper's pool may race a spare connection
/// against the idle one being returned (hyper-util `connection_for`), which is not a second client.
#[test]
fn a_press_reports_admin_and_binary_time() {
    // The whole send path in a debug build is deeper than a test thread's stack: its own thread and runtime.
    std::thread::Builder::new()
        .stack_size(64 * 1024 * 1024)
        .spawn(|| tokio::runtime::Runtime::new().unwrap().block_on(two_presses()))
        .unwrap()
        .join()
        .unwrap();
}

async fn two_presses() {
    let entry = TlsEntry::start(routing(vec![black_hole()]));
    let admin = SlowAdmin::start().await;
    let mut conn = press_db(&entry, &admin);
    let clients = || crate::broker::commands::ADMIN_CLIENTS_BUILT.lock().unwrap().iter().filter(|url| **url == admin.url).count();
    let (first_admin, first_binary) = press(&mut conn, &admin).await;
    let (first_connections, first_clients) = (admin.connections.load(Ordering::SeqCst), clients());
    let (second_admin, second_binary) = press(&mut conn, &admin).await;
    let second_connections = admin.connections.load(Ordering::SeqCst) - first_connections;
    let second_clients = clients() - first_clients;
    println!("N11 press 1: admin {first_admin:?}, binary {first_binary:?}, admin connections {first_connections}");
    println!("N11 press 2: admin {second_admin:?}, binary {second_binary:?}, admin connections {second_connections}");
    assert_eq!((first_clients, second_clients), (2, 2), "one admin client per prepare and per execute");
    assert!(first_binary >= HEAD_START, "{first_binary:?}");
    assert!(second_binary < HEAD_START / 2, "{second_binary:?}");
}
