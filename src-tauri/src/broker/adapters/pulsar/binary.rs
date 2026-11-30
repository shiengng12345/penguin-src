//! Pulsar binary protocol transport (port 6650/6651).
//!
//! Admin REST cannot produce (it answers 405), so every producer operation
//! goes through this module. This is deliberately the only shipped binary
//! boundary: the renderer never receives a Pulsar client, and the Observe
//! path never constructs a Producer, Reader or Consumer.
//!
//! Phase A closes the previously dangerous gap where this module ignored the
//! connection's auth/TLS settings and always built a bare client. The
//! adapter now validates the URL/auth combination, applies JWT, custom CA,
//! peer/hostname verification and bounded retry/operation settings before it
//! can dial the broker.

use super::producer_input;
pub use super::producer_input::{
    MAX_PRODUCE_KEY_BYTES, MAX_PRODUCE_PAYLOAD_BYTES, MAX_PRODUCE_PROPERTIES, MAX_PROPERTIES_BYTES,
    MAX_PROPERTY_KEY_BYTES, MAX_PROPERTY_VALUE_BYTES, MAX_TOPIC_BYTES,
};
use base64::Engine;
use pulsar::{
    error::{ConnectionError, Error as PulsarError, ProducerError},
    message::proto::ServerError,
    Authentication, ConnectTarget, ConnectionGuard, ConnectionLimits, ConnectionRetryOptions,
    GuardRefusal, OperationRetryOptions, ProducerOptions, Pulsar, RouteMemory, TokioExecutor,
};
use std::collections::HashMap;
use std::fmt;
use std::future::Future;
use std::ops::{Deref, DerefMut};
use std::sync::{Arc, OnceLock, PoisonError};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use url::Url;

/// Configuration owned by the trusted Rust side of a broker connection.
///
/// `token` is never serialized or formatted through `Debug`; callers obtain
/// it from the keychain immediately before invoking this adapter. The
/// frontend only carries the opaque keychain handle.
#[derive(Clone)]
pub struct BinaryClientConfig {
    pub broker_url: String,
    pub auth_type: String,
    pub token: Option<String>,
    pub tls_verify: bool,
    pub tls_ca_path: Option<String>,
    pub timeout_ms: u64,
}

impl fmt::Debug for BinaryClientConfig {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("BinaryClientConfig")
            .field("broker_url", &"<redacted>")
            .field("auth_type", &self.auth_type)
            .field("token", &self.token.as_ref().map(|_| "<redacted>"))
            .field("tls_verify", &self.tls_verify)
            .field(
                "tls_ca_path",
                &self.tls_ca_path.as_ref().map(|_| "<redacted>"),
            )
            .field("timeout_ms", &self.timeout_ms)
            .finish()
    }
}

impl BinaryClientConfig {
    pub fn validate(&self) -> Result<(), BinaryError> {
        let url = Url::parse(&self.broker_url)
            .map_err(|_| BinaryError::Configuration("broker URL is invalid"))?;

        if !matches!(url.scheme(), "pulsar" | "pulsar+ssl") {
            return Err(BinaryError::Configuration(
                "broker URL scheme is unsupported",
            ));
        }
        if url.host_str().is_none() {
            return Err(BinaryError::Configuration("broker URL host is missing"));
        }
        if !url.username().is_empty() || url.password().is_some() {
            return Err(BinaryError::Configuration(
                "broker URL must not contain credentials",
            ));
        }
        if self.timeout_ms == 0 {
            return Err(BinaryError::Configuration(
                "binary timeout must be greater than zero",
            ));
        }
        if self.tls_ca_path.is_some() && url.scheme() != "pulsar+ssl" {
            return Err(BinaryError::Configuration(
                "custom CA requires a TLS broker URL",
            ));
        }

        match self.auth_type.as_str() {
            "none" => {}
            "jwt" => {
                if url.scheme() != "pulsar+ssl" {
                    return Err(BinaryError::Configuration(
                        "JWT authentication requires a TLS broker URL",
                    ));
                }
                if !self.tls_verify {
                    return Err(BinaryError::Configuration(
                        "JWT authentication requires TLS certificate and hostname verification",
                    ));
                }
                if self.token.as_deref().is_none_or(str::is_empty) {
                    return Err(BinaryError::Configuration(
                        "JWT authentication requires a stored token",
                    ));
                }
            }
            "oauth2" | "tls" => {
                return Err(BinaryError::Unsupported(
                    "binary authentication type is unsupported",
                ))
            }
            other => {
                let _ = other;
                return Err(BinaryError::Unsupported(
                    "binary authentication type is unsupported",
                ));
            }
        }

        Ok(())
    }

    fn is_tls(&self) -> bool {
        self.broker_url
            .split_once("://")
            .is_some_and(|(scheme, _)| scheme.eq_ignore_ascii_case("pulsar+ssl"))
    }

    fn timeout(&self) -> Duration {
        Duration::from_millis(self.timeout_ms.max(1))
    }
}

/// Asked by the client before every connection it opens: the configured URL, lookup
/// redirects, advertised brokers and every reconnect, before any socket exists. A token is
/// only ever sent over TLS (`validate`); this holds that for every address a broker hands
/// the client, too, whatever the lookup did.
pub(crate) struct PenguinGuard;

impl ConnectionGuard for PenguinGuard {
    fn check(&self, target: &ConnectTarget<'_>) -> Result<(), GuardRefusal> {
        if target.authenticated && target.url.scheme() != "pulsar+ssl" {
            return Err(GuardRefusal {
                reason: "a token is only sent over an encrypted broker address".to_string(),
                untrusted_host: None,
            });
        }
        Ok(())
    }
}

/// How long a route learned through the service address is remembered, from when it was first learned: a later route
/// win does not renew it, so a path that changed (a VPN, another network) gets the full head start again.
const ROUTE_MEMORY_TTL: Duration = Duration::from_secs(10 * 60);
/// Brokers remembered per path, and paths remembered at all.
const ROUTE_MEMORY_MAX: usize = 64;

/// The vendored client's route memory (PATCHES.md, "A broker reached through the service address") for one network
/// path, shared by every client Penguin builds for it (sends, Readers, probes; UI and MCP alike). A press builds a new
/// client, which otherwise starts with no memory and pays the head start again. Per broker: whether it was last reached
/// through the route, and since when. In memory only: a new launch learns again.
#[derive(Default)]
pub(crate) struct PathRoutes {
    brokers: std::sync::Mutex<HashMap<String, (bool, Instant)>>,
}

fn fresh(learned: Instant, now: Instant) -> bool {
    now.saturating_duration_since(learned) < ROUTE_MEMORY_TTL
}

impl PathRoutes {
    fn brokers(&self) -> std::sync::MutexGuard<'_, HashMap<String, (bool, Instant)>> {
        self.brokers.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// The broker's own answer; for a broker without one, the latest answer of any broker of the path (the vendored
    /// client's "last broker" rule, across clients); else no.
    pub(crate) fn needed_at(&self, broker: &str, now: Instant) -> bool {
        let brokers = self.brokers();
        match brokers.get(broker).filter(|(_, at)| fresh(*at, now)) {
            Some((needed, _)) => *needed,
            None => brokers
                .values()
                .filter(|(_, at)| fresh(*at, now))
                .max_by_key(|(_, at)| *at)
                .is_some_and(|(needed, _)| *needed),
        }
    }

    /// A broker reached directly says no from now on. One reached through the route says yes from when that was first
    /// learned: a later route win does not renew it.
    pub(crate) fn record_at(&self, broker: &str, via_route: bool, now: Instant) {
        let mut brokers = self.brokers();
        brokers.retain(|_, (_, at)| fresh(*at, now));
        if via_route && brokers.get(broker).is_some_and(|(needed, _)| *needed) {
            return;
        }
        if brokers.len() >= ROUTE_MEMORY_MAX && !brokers.contains_key(broker) {
            let oldest = brokers.iter().min_by_key(|(_, (_, at))| *at).map(|(name, _)| name.clone());
            brokers.remove(&oldest.unwrap_or_default());
        }
        brokers.insert(broker.to_string(), (via_route, now));
    }

    fn remembers_a_route(&self, now: Instant) -> bool {
        self.brokers().values().any(|(needed, at)| *needed && fresh(*at, now))
    }
}

impl RouteMemory for PathRoutes {
    fn needed(&self, broker: &str) -> bool {
        self.needed_at(broker, Instant::now())
    }

    fn record(&self, broker: &str, via_route: bool) {
        self.record_at(broker, via_route, Instant::now())
    }
}

/// `scheme://host:port`, the host lowercased and a default port filled in (Pulsar's, http's, https's): two addresses
/// with the same network path. None for anything but a URL with a host.
pub(crate) fn network_path(url: &str) -> Option<String> {
    let url = Url::parse(url).ok()?;
    let port = url
        .port_or_known_default()
        .unwrap_or(if url.scheme() == "pulsar+ssl" { 6651 } else { 6650 });
    Some(format!("{}://{}:{port}", url.scheme(), url.host_str()?.to_ascii_lowercase()))
}

/// What the route memory is kept by: the network path and how TLS is checked on it. Never a credential.
fn route_key(config: &BinaryClientConfig) -> String {
    format!(
        "{}|verify={}|ca={}",
        network_path(&config.broker_url).unwrap_or_else(|| config.broker_url.clone()),
        config.tls_verify,
        config.tls_ca_path.as_deref().unwrap_or("-")
    )
}

/// The memory every client of `config`'s network path shares. A path no client holds and that remembers no route
/// answers as a new one would, so at 64 paths those make room; if none can, this client keeps a memory of its own.
pub(crate) fn route_memory(config: &BinaryClientConfig) -> Arc<PathRoutes> {
    static PATHS: OnceLock<std::sync::Mutex<HashMap<String, Arc<PathRoutes>>>> = OnceLock::new();
    let key = route_key(config);
    let mut paths = PATHS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(PoisonError::into_inner);
    if paths.len() >= ROUTE_MEMORY_MAX && !paths.contains_key(&key) {
        let now = Instant::now();
        paths.retain(|_, routes| Arc::strong_count(routes) > 1 || routes.remembers_a_route(now));
        if paths.len() >= ROUTE_MEMORY_MAX {
            return Arc::default();
        }
    }
    Arc::clone(paths.entry(key).or_default())
}

/// Behind a service address that does not route by TLS name, a route win can reach another broker, which refuses the
/// topic (`ServiceNotReady`; PATCHES.md's known limit). The path's memory is dropped then, so a shared memory costs at
/// most one such failure per route learned. Called where an operation on a client of the path fails.
pub(crate) fn forget_route_after(config: &BinaryClientConfig, error: &PulsarError) {
    use pulsar::error::{ConsumerError, ServiceDiscoveryError};
    let not_ready = match error {
        PulsarError::Connection(error)
        | PulsarError::Producer(ProducerError::Connection(error))
        | PulsarError::Consumer(ConsumerError::Connection(error))
        | PulsarError::ServiceDiscovery(ServiceDiscoveryError::Connection(error)) => {
            matches!(error, ConnectionError::PulsarError(Some(ServerError::ServiceNotReady), _))
        }
        PulsarError::ServiceDiscovery(ServiceDiscoveryError::Query(kind, _)) => {
            *kind == Some(ServerError::ServiceNotReady)
        }
        _ => false,
    };
    if not_ready {
        route_memory(config).brokers().clear();
    }
}

/// What a broker may make a sending or probing client hold: its replies are small, so the
/// frame cap only has to stop a broker declaring gigabytes.
const SEND_LIMITS: ConnectionLimits = ConnectionLimits {
    max_partitions: 1024,
    max_frame_bytes: 8 * 1024 * 1024,
};

#[derive(Debug, thiserror::Error)]
pub enum BinaryError {
    #[error("binary client configuration invalid: {0}")]
    Configuration(&'static str),
    #[error("binary authentication type is unsupported: {0}")]
    Unsupported(&'static str),
    #[error("TLS setup failed: {0}")]
    Tls(&'static str),
    #[error("binary authentication failed: {0}")]
    Authentication(&'static str),
    #[error("binary authorization rejected: {0}")]
    Authorization(&'static str),
    #[error("binary connection failed: {0}")]
    Connect(&'static str),
    #[error("binary operation timed out: {0}")]
    Timeout(&'static str),
    #[error("read failed: {0}")]
    Read(&'static str),
    #[error("produce failed: {0}")]
    Produce(&'static str),
    #[error("produce outcome is unknown: {0}")]
    UnknownOutcome(&'static str),
}

impl BinaryError {
    /// Stable machine-facing classification for IPC diagnostics. The inner
    /// detail is also allowlisted and static; no third-party error is kept.
    pub fn classification(&self) -> &'static str {
        match self {
            Self::Configuration(_) => "Configuration",
            Self::Unsupported(_) => "Unsupported",
            Self::Tls(_) => "TLS",
            Self::Authentication(_) => "Auth",
            Self::Authorization(_) => "Authorization",
            Self::Connect(_) => "Connect",
            Self::Timeout(_) => "Timeout",
            Self::Read(_) => "Read",
            Self::Produce(_) => "Produce",
            Self::UnknownOutcome(_) => "UnknownOutcome",
        }
    }
}

/// A receipt plus the fact that the producer close handshake completed.
/// `produce_one` keeps the old string-shaped helper for existing callers;
/// Phase A tests use this richer form so close is not merely a source-code
/// claim.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProduceReceipt {
    pub message_id: String,
    /// Partition from the broker receipt, when the target is partitioned.
    /// `None` represents Pulsar's unpartitioned sentinel (`-1`).
    pub partition: Option<i32>,
    /// The sequence id the broker's receipt names (the producer's first message here).
    pub sequence_id: u64,
    pub producer_closed: bool,
}

/// One explicit application send attempt. Batching is not a caller option in
/// this type: Phase C always uses a single-message Shared Producer and binds
/// the producer name to the audit record.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ProduceOptions {
    pub producer_name: String,
    pub key: Option<Vec<u8>>,
    pub event_time_ms: Option<u64>,
}

impl ProduceOptions {
    pub fn legacy(key: Option<Vec<u8>>) -> Self {
        Self {
            producer_name: format!("penguin-panel-legacy-{}", uuid::Uuid::new_v4()),
            key,
            event_time_ms: None,
        }
    }
}

fn retry_options(config: &BinaryClientConfig) -> (ConnectionRetryOptions, OperationRetryOptions) {
    let timeout = config.timeout();
    (
        ConnectionRetryOptions {
            min_backoff: Duration::from_millis(50),
            max_backoff: Duration::from_millis(500),
            max_retries: 3,
            connection_timeout: timeout,
            keep_alive: Duration::from_secs(60),
            connection_max_idle: Duration::from_secs(120),
        },
        // A receipt-stage send may be retried only by an explicit higher-level
        // policy. Pulsar 6.9 may reconnect when a data command fails before
        // it is accepted by the connection queue, but once the command is
        // queued a missing/late receipt is surfaced as UnknownOutcome below;
        // this adapter never calls send a second time.
        OperationRetryOptions {
            operation_timeout: timeout,
            retry_delay: Duration::from_millis(100),
            max_retries: Some(0),
        },
    )
}

fn load_ca(config: &BinaryClientConfig) -> Result<Option<Vec<u8>>, BinaryError> {
    config
        .tls_ca_path
        .as_deref()
        .map(|path| {
            std::fs::read(path).map_err(|_| BinaryError::Tls("configured CA could not be loaded"))
        })
        .transpose()
}

fn validate_message_input(
    topic: &str,
    payload: &[u8],
    props: &[(String, String)],
    key: Option<&[u8]>,
) -> Result<(), BinaryError> {
    // This wrapper is the single adapter entry to the shared production
    // validator. Phase C commands must call the public producer functions (or
    // this same validator through a reviewed command boundary), never create
    // an SDK producer directly and bypass these limits.
    producer_input::validate_message_input(topic, payload, props, key)
        .map_err(BinaryError::Configuration)
}

/// A small TLS-only preflight is used only after the Pulsar SDK returns its
/// intentionally generic fatal handshake error. Pulsar 6.9 logs the real
/// native-tls cause but collapses it before returning, so this preflight lets
/// the trusted layer distinguish certificate/hostname failure from a JWT
/// rejection without logging or exposing the token. It never creates a
/// Pulsar producer or topic. Add Pulsar's check also uses it on its own to
/// prove the handshake without logging in.
pub(crate) async fn tls_preflight(
    config: &BinaryClientConfig,
    ca_pem: Option<&[u8]>,
) -> Result<(), BinaryError> {
    let url = Url::parse(&config.broker_url)
        .map_err(|_| BinaryError::Configuration("broker URL is invalid"))?;
    // The host as the client dials and names it: an IPv6 literal without the URL's brackets.
    let host = pulsar::tls_server_name(&url)
        .ok_or(BinaryError::Configuration("broker URL host is missing"))?;
    let port = url.port().unwrap_or(6651);
    let timeout = config.timeout();

    let stream = tokio::time::timeout(
        timeout,
        tokio::net::TcpStream::connect((host.as_str(), port)),
    )
    .await
    .map_err(|_| BinaryError::Timeout("TLS TCP connection timed out"))?
    .map_err(|_| BinaryError::Connect("TLS endpoint is unreachable"))?;

    let mut builder = native_tls::TlsConnector::builder();
    if let Some(pem) = ca_pem {
        let certificate = native_tls::Certificate::from_pem(pem)
            .map_err(|_| BinaryError::Tls("configured CA is not valid PEM"))?;
        builder.add_root_certificate(certificate);
    }
    builder.danger_accept_invalid_certs(!config.tls_verify);
    builder.danger_accept_invalid_hostnames(!config.tls_verify);
    let connector = builder
        .build()
        .map_err(|_| BinaryError::Tls("TLS connector could not be built"))?;

    tokio::time::timeout(
        timeout,
        tokio_native_tls::TlsConnector::from(connector).connect(&host, stream),
    )
    .await
    .map_err(|_| BinaryError::Timeout("TLS handshake timed out"))?
    .map(|_| ())
    .map_err(|_| BinaryError::Tls("TLS certificate or hostname verification failed"))
}

pub(crate) async fn client(
    config: &BinaryClientConfig,
) -> Result<Pulsar<TokioExecutor>, BinaryError> {
    client_with(config, SEND_LIMITS, true).await
}

/// A Reader's own client: frames capped at `limits`, one socket per attempt (the Reader's
/// reconnect policy is the one retry), and no way to make a topic exist, which the vendored
/// client requires before it builds a Reader.
pub(crate) async fn reader_client(
    config: &BinaryClientConfig,
    limits: ConnectionLimits,
) -> Result<Pulsar<TokioExecutor>, BinaryError> {
    client_with(config, limits, false).await
}

async fn client_with(
    config: &BinaryClientConfig,
    limits: ConnectionLimits,
    may_create_topics: bool,
) -> Result<Pulsar<TokioExecutor>, BinaryError> {
    config.validate()?;
    let ca_pem = load_ca(config)?;
    let (mut connection_retry, operation_retry) = retry_options(config);
    if !may_create_topics {
        connection_retry.max_retries = 0;
    }

    let mut builder = Pulsar::builder(config.broker_url.clone(), TokioExecutor)
        .with_connection_retry_options(connection_retry)
        .with_operation_retry_options(operation_retry)
        .with_connection_guard(Arc::new(PenguinGuard))
        .with_limits(limits)
        .with_route_memory(route_memory(config));
    if !may_create_topics {
        builder = builder.never_create_topics();
    }

    if let Some(ca_pem) = ca_pem.as_ref() {
        builder = builder.with_certificate_chain(ca_pem.clone());
    }
    if config.is_tls() {
        builder = builder
            .with_allow_insecure_connection(!config.tls_verify)
            .with_tls_hostname_verification_enabled(config.tls_verify);
    }
    if config.auth_type == "jwt" {
        // validate() has already established that this is Some/non-empty.
        builder = builder.with_auth(Authentication {
            name: "token".to_string(),
            data: config
                .token
                .as_deref()
                .unwrap_or_default()
                .as_bytes()
                .to_vec(),
        });
    }

    let build = tokio::time::timeout(config.timeout(), builder.build()).await;
    match build {
        Ok(Ok(pulsar)) => Ok(pulsar),
        Err(_) => {
            // A hostname mismatch can make the Pulsar SDK retry until the
            // outer timeout instead of returning its generic TLS error. Run
            // the bounded TLS-only preflight here as well, so certificate or
            // SAN failures remain diagnosable rather than becoming a false
            // network-timeout report.
            if config.is_tls() {
                tls_preflight(config, ca_pem.as_deref()).await?;
            }
            Err(BinaryError::Timeout(
                "Pulsar connection handshake timed out",
            ))
        }
        Ok(Err(error)) => {
            let classified = classify_client_error(error);
            if config.is_tls() && should_refine_with_tls(&classified) {
                tls_preflight(config, ca_pem.as_deref()).await?;
                if let Some(error) = classify_definitive_local_jwt_failure(config) {
                    return Err(error);
                }
            }

            // The SDK preserves the server error kind inside ConnectionError;
            // classify that evidence directly. In particular, a successful
            // TLS preflight plus an arbitrary JWT failure is not enough to
            // infer Authentication: a valid JWT can still be rejected for
            // authorization, topic policy, or a protocol/transport fault.
            Err(classified)
        }
    }
}

/// Connects and performs no topic operation. This is the only probe used by
/// Observe/capability discovery; it cannot auto-create a topic.
pub async fn probe(config: &BinaryClientConfig) -> Result<(), BinaryError> {
    let _client = client(config).await?;
    Ok(())
}

/// Add Pulsar's check: the broker that serves `topic`, reached by the path a send or a live
/// view takes. The topic is looked up through the service address, and the broker the lookup
/// names is connected to: directly, and through the service address by the broker's own name
/// when that fails or is slow (PATCHES.md, "A broker reached through the service address").
/// Then the client is dropped. Like a Reader's, its client cannot make a topic exist; nothing is
/// sent, subscribed or written. At most the config's timeout, and the route's head start more to
/// tell how the broker was reached.
///
/// Ok: the host:port the lookup named, and how: `proxy` (the service address is a Pulsar proxy,
/// which every connection to a broker goes through), `direct`, or `serviceAddress` (its own
/// address did not complete a TLS handshake within the route's head start, so the route reached
/// it). That handshake carries no token and no Pulsar command. Err: the host:port of the broker
/// last dialled (None when no broker was named), and why: `lookup` (none named), `dns`,
/// `refused`, `timeout`, `tls`, `rejected` (a broker answered, refusing) or `unreachable`. When
/// neither path connects, the reason is the direct attempt's, as the vendored client gives it.
pub(crate) async fn reach_topic_broker(
    config: &BinaryClientConfig,
    topic: &str,
) -> Result<(String, &'static str), (Option<String>, &'static str)> {
    /// Penguin's guard, noting the last broker other than the service address it is asked
    /// about: the error of a connection that failed does not say which broker it was for.
    struct Noted {
        service: Option<Url>,
        broker: std::sync::Mutex<Option<String>>,
    }
    impl ConnectionGuard for Noted {
        fn check(&self, target: &ConnectTarget<'_>) -> Result<(), GuardRefusal> {
            let tls = target.url.scheme() == "pulsar+ssl";
            let port = target.url.port().unwrap_or(if tls { 6651 } else { 6650 });
            let host = target.url.host_str().unwrap_or_default();
            let broker = match target.proxy_to_broker_url {
                Some(behind_proxy) => Some(behind_proxy.to_string()),
                None if Some(target.url) == self.service.as_ref() => None,
                None => Some(format!("{host}:{port}")),
            };
            if broker.is_some() {
                *self
                    .broker
                    .lock()
                    .unwrap_or_else(|poisoned| poisoned.into_inner()) = broker;
            }
            PenguinGuard.check(target)
        }
    }
    let noted = Arc::new(Noted {
        service: Url::parse(&config.broker_url).ok(),
        broker: std::sync::Mutex::new(None),
    });
    let last = || {
        noted
            .broker
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    };
    let attempt = async {
        config.validate().map_err(|_| "lookup")?;
        let (mut connection_retry, operation_retry) = retry_options(config);
        connection_retry.max_retries = 0;
        let mut builder = Pulsar::builder(config.broker_url.clone(), TokioExecutor)
            .with_connection_retry_options(connection_retry)
            .with_operation_retry_options(operation_retry)
            .with_connection_guard(noted.clone())
            .with_limits(SEND_LIMITS)
            .never_create_topics();
        if let Some(ca_pem) = load_ca(config).map_err(|_| "tls")? {
            builder = builder.with_certificate_chain(ca_pem);
        }
        if config.is_tls() {
            builder = builder
                .with_allow_insecure_connection(!config.tls_verify)
                .with_tls_hostname_verification_enabled(config.tls_verify);
        }
        if config.auth_type == "jwt" {
            builder = builder.with_auth(Authentication {
                name: "token".to_string(),
                data: config.token.clone().unwrap_or_default().into_bytes(),
            });
        }
        let pulsar = builder.build().await.map_err(|_| "lookup")?;
        let error = match pulsar.lookup_topic(topic).await {
            Ok(address) => return Ok(address),
            Err(PulsarError::ServiceDiscovery(
                pulsar::error::ServiceDiscoveryError::Connection(error),
            )) => error,
            Err(_) => return Err("lookup"),
        };
        Err(match &error {
            ConnectionError::NotFound => "dns",
            ConnectionError::Io(io) if io.kind() == std::io::ErrorKind::ConnectionRefused => {
                "refused"
            }
            ConnectionError::Io(io) if io.kind() == std::io::ErrorKind::TimedOut => "timeout",
            ConnectionError::Tls(_) => "tls",
            ConnectionError::Authentication(_) | ConnectionError::PulsarError(..) => "rejected",
            _ => "unreachable",
        })
    };
    let address = match tokio::time::timeout(config.timeout(), attempt).await {
        Ok(Ok(address)) => address,
        Ok(Err(code)) => return Err((last(), code)),
        Err(_) => return Err((last(), "timeout")),
    };
    let via = if address.proxy {
        "proxy"
    } else if pulsar::sni_route_candidate(&address.url, None, noted.service.as_ref()).is_none() {
        // The vendored client's own rule: no route to take, so a broker reached was reached directly.
        "direct"
    } else {
        // The vendored client's head start (`SNI_ROUTE_HEAD_START`, private there) before it
        // dials the route beside the direct attempt.
        let head_start = Duration::from_secs(2).min(config.timeout() / 4);
        let own = BinaryClientConfig {
            broker_url: address.url.to_string(),
            auth_type: "none".to_string(),
            token: None,
            ..config.clone()
        };
        let ca_pem = load_ca(config).ok().flatten();
        match tokio::time::timeout(head_start, tls_preflight(&own, ca_pem.as_deref())).await {
            Ok(Ok(())) => "direct",
            _ => "serviceAddress",
        }
    };
    Ok((address.broker_url, via))
}

fn classify_connection_error(error: ConnectionError, ambiguous: bool) -> BinaryError {
    match error {
        ConnectionError::Authentication(_) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        ConnectionError::PulsarError(Some(ServerError::AuthenticationError), _) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        ConnectionError::PulsarError(Some(ServerError::AuthorizationError), _) => {
            BinaryError::Authorization("binary authorization rejected")
        }
        ConnectionError::PulsarError(Some(ServerError::TopicNotFound), _) => {
            BinaryError::Produce("topic was not found")
        }
        ConnectionError::PulsarError(kind, message) => {
            classify_pulsar_server_text(kind, message.as_deref(), ambiguous)
        }
        ConnectionError::Tls(_) => BinaryError::Tls("TLS handshake failed"),
        ConnectionError::SlowDown => BinaryError::Timeout("broker throttled the connection"),
        // Refused before any socket opened, so nothing was sent on it.
        ConnectionError::GuardRefused(_) => {
            BinaryError::Connect("a token is only sent over an encrypted broker address")
        }
        ConnectionError::CannotPreventTopicCreation => {
            BinaryError::Connect("this broker cannot look a topic up without creating it")
        }
        ConnectionError::FrameTooLarge { .. }
        | ConnectionError::IngressOverrun
        | ConnectionError::Io(_)
        | ConnectionError::Disconnected
        | ConnectionError::Unexpected(_)
        | ConnectionError::Decoding(_)
        | ConnectionError::Encoding(_)
        | ConnectionError::SocketAddr(_)
        | ConnectionError::UnexpectedResponse(_)
        | ConnectionError::NotFound
        | ConnectionError::Canceled
        | ConnectionError::Shutdown => {
            if ambiguous {
                BinaryError::UnknownOutcome("binary send transport failed; delivery is unknown")
            } else {
                BinaryError::Connect("Pulsar connection handshake failed")
            }
        }
    }
}

/// The Pulsar broker closes the TLS socket for some authentication failures
/// instead of returning a protocol `ServerError`; pulsar-rs then exposes only
/// `ConnectionError::Io`. After the TLS preflight has succeeded, classify only
/// JWT failures that are locally definitive (malformed compact JWT or an
/// already-expired `exp`). A well-formed, unexpired JWT still remains a
/// generic connection failure because its signature/permissions require the
/// broker's decision.
fn classify_definitive_local_jwt_failure(config: &BinaryClientConfig) -> Option<BinaryError> {
    if config.auth_type != "jwt" {
        return None;
    }

    let token = config.token.as_deref()?;
    let mut segments = token.split('.');
    let header = segments.next();
    let payload = segments.next();
    let signature = segments.next();
    if segments.next().is_some()
        || header.is_none()
        || payload.is_none()
        || signature.is_none()
        || header == Some("")
        || payload == Some("")
        || signature == Some("")
    {
        return Some(BinaryError::Authentication(
            "binary authentication rejected",
        ));
    }

    let payload = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload.expect("payload was checked above"))
        .ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&payload).ok()?;
    let exp = claims.get("exp").and_then(|value| {
        value
            .as_u64()
            .or_else(|| value.as_i64().and_then(|number| u64::try_from(number).ok()))
    })?;
    let now = SystemTime::now().duration_since(UNIX_EPOCH).ok()?.as_secs();
    (exp <= now).then_some(BinaryError::Authentication(
        "binary authentication rejected",
    ))
}

fn classify_pulsar_server_text(
    kind: Option<ServerError>,
    message: Option<&str>,
    ambiguous: bool,
) -> BinaryError {
    let lower = message.unwrap_or_default().to_ascii_lowercase();
    if lower.contains("authorization")
        || lower.contains("not authorized")
        || lower.contains("permission denied")
    {
        return BinaryError::Authorization("binary authorization rejected");
    }
    if lower.contains("authentication")
        || lower.contains("invalid token")
        || lower.contains("expired token")
        || lower.contains("jwt")
    {
        return BinaryError::Authentication("binary authentication rejected");
    }
    if matches!(kind, Some(ServerError::AuthenticationError)) {
        return BinaryError::Authentication("binary authentication rejected");
    }
    if matches!(kind, Some(ServerError::AuthorizationError)) {
        return BinaryError::Authorization("binary authorization rejected");
    }
    if matches!(
        kind,
        Some(ServerError::ProducerBusy | ServerError::ProducerFenced)
    ) {
        return BinaryError::Produce("producer conflict");
    }
    if ambiguous {
        BinaryError::UnknownOutcome("binary send transport failed; delivery is unknown")
    } else {
        BinaryError::Connect("Pulsar connection handshake failed")
    }
}

fn should_refine_with_tls(error: &BinaryError) -> bool {
    matches!(error, BinaryError::Connect(_))
}

fn classify_service_discovery_error(
    error: pulsar::error::ServiceDiscoveryError,
    ambiguous: bool,
) -> BinaryError {
    match error {
        pulsar::error::ServiceDiscoveryError::Query(Some(ServerError::AuthenticationError), _) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        pulsar::error::ServiceDiscoveryError::Query(Some(ServerError::AuthorizationError), _) => {
            BinaryError::Authorization("binary authorization rejected")
        }
        pulsar::error::ServiceDiscoveryError::Query(Some(ServerError::TopicNotFound), _) => {
            BinaryError::Produce("topic was not found")
        }
        pulsar::error::ServiceDiscoveryError::Connection(error) => {
            classify_connection_error(error, ambiguous)
        }
        pulsar::error::ServiceDiscoveryError::NotFound => {
            BinaryError::Produce("topic was not found")
        }
        pulsar::error::ServiceDiscoveryError::DnsLookupError => {
            if ambiguous {
                BinaryError::UnknownOutcome("binary send transport failed; delivery is unknown")
            } else {
                BinaryError::Connect("binary broker lookup failed")
            }
        }
        pulsar::error::ServiceDiscoveryError::Canceled
        | pulsar::error::ServiceDiscoveryError::Shutdown => {
            if ambiguous {
                BinaryError::UnknownOutcome("binary send transport failed; delivery is unknown")
            } else {
                BinaryError::Timeout("binary broker lookup timed out")
            }
        }
        pulsar::error::ServiceDiscoveryError::Query(kind, message) => {
            let classified = classify_pulsar_server_text(kind, message.as_deref(), ambiguous);
            if !ambiguous && matches!(classified, BinaryError::Connect(_)) {
                BinaryError::Produce("binary broker lookup was rejected")
            } else {
                classified
            }
        }
        pulsar::error::ServiceDiscoveryError::TooManyPartitions { .. } => {
            BinaryError::Produce("the topic has more partitions than this app reads or sends to")
        }
        pulsar::error::ServiceDiscoveryError::Dummy => {
            if ambiguous {
                BinaryError::UnknownOutcome("binary send transport failed; delivery is unknown")
            } else {
                BinaryError::Produce("binary broker lookup was rejected")
            }
        }
    }
}

fn classify_client_error(error: PulsarError) -> BinaryError {
    match error {
        PulsarError::Authentication(_) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        PulsarError::Connection(error) => classify_connection_error(error, false),
        PulsarError::ServiceDiscovery(error) => classify_service_discovery_error(error, false),
        _ => BinaryError::Connect("Pulsar connection handshake failed"),
    }
}

fn classify_submission_error(error: PulsarError) -> BinaryError {
    match error {
        PulsarError::Authentication(_) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        PulsarError::Producer(ProducerError::Fenced) => BinaryError::Produce("producer was fenced"),
        PulsarError::Producer(ProducerError::Connection(error))
        | PulsarError::Connection(error) => classify_connection_error(error, true),
        PulsarError::ServiceDiscovery(error) => classify_service_discovery_error(error, true),
        PulsarError::Producer(ProducerError::Io(_))
        | PulsarError::Producer(ProducerError::PartialSend(_))
        | PulsarError::Producer(ProducerError::Batch(_))
        | PulsarError::Producer(ProducerError::Closed)
        | PulsarError::Producer(ProducerError::Custom(_)) => {
            BinaryError::UnknownOutcome("binary send transport failed; delivery is unknown")
        }
        _ => BinaryError::Produce("Pulsar producer operation failed"),
    }
}

fn classify_setup_error(error: PulsarError) -> BinaryError {
    match error {
        PulsarError::Authentication(_) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        PulsarError::Producer(ProducerError::Fenced) => BinaryError::Produce("producer was fenced"),
        PulsarError::Producer(ProducerError::Connection(error))
        | PulsarError::Connection(error) => classify_connection_error(error, false),
        PulsarError::ServiceDiscovery(error) => classify_service_discovery_error(error, false),
        PulsarError::Producer(ProducerError::Io(_))
        | PulsarError::Producer(ProducerError::Closed) => {
            BinaryError::Connect("binary producer setup failed before the send was queued")
        }
        _ => BinaryError::Produce("Pulsar producer setup failed"),
    }
}

fn producer_options() -> ProducerOptions {
    ProducerOptions {
        // Pulsar's documented access-mode values use 0 for Shared. Set it
        // explicitly rather than relying on a crate default that could drift.
        access_mode: Some(0),
        // Phase C is one UI request -> one broker message. Batching would make
        // the receipt/message-id relationship ambiguous and can delay a send
        // past the product deadline.
        batch_size: None,
        batch_byte_size: None,
        batch_timeout: None,
        block_queue_if_full: true,
        ..Default::default()
    }
}

#[cfg(test)]
async fn open_shared_producer(
    config: &BinaryClientConfig,
    topic: &str,
) -> Result<ProducerGuard, BinaryError> {
    open_shared_producer_named(config, topic, None).await
}

async fn open_shared_producer_named(
    config: &BinaryClientConfig,
    topic: &str,
    producer_name: Option<&str>,
) -> Result<ProducerGuard, BinaryError> {
    let pulsar = client(config).await?;
    let mut builder = pulsar.producer().with_topic(topic);
    if let Some(producer_name) = producer_name.filter(|name| !name.trim().is_empty()) {
        builder = builder.with_name(producer_name);
    }
    let producer = tokio::time::timeout(
        config.timeout(),
        builder.with_options(producer_options()).build(),
    )
    .await
    .map_err(|_| BinaryError::Timeout("binary producer setup timed out"))?
    .map_err(|error| {
        forget_route_after(config, &error);
        classify_setup_error(error)
    })?;
    Ok(ProducerGuard::new(producer, config.timeout()))
}

/// Owns the one-shot producer and makes cancellation observable. Normal paths
/// consume the guard through `close`; if the caller drops the future during a
/// send, Drop schedules the same bounded close operation instead of relying on
/// the SDK's fire-and-forget Drop implementation alone.
struct ProducerGuard {
    producer: Option<pulsar::Producer<TokioExecutor>>,
    close_timeout: Duration,
}

impl ProducerGuard {
    fn new(producer: pulsar::Producer<TokioExecutor>, close_timeout: Duration) -> Self {
        Self {
            producer: Some(producer),
            close_timeout,
        }
    }

    async fn close(mut self) -> ProducerCloseStatus {
        let Some(mut producer) = self.producer.take() else {
            return ProducerCloseStatus::Closed;
        };
        match tokio::time::timeout(self.close_timeout, producer.close()).await {
            Ok(Ok(())) => ProducerCloseStatus::Closed,
            Ok(Err(_)) => ProducerCloseStatus::Failed,
            Err(_) => ProducerCloseStatus::TimedOut,
        }
    }
}

impl Deref for ProducerGuard {
    type Target = pulsar::Producer<TokioExecutor>;

    fn deref(&self) -> &Self::Target {
        self.producer
            .as_ref()
            .expect("producer guard must own a producer")
    }
}

impl DerefMut for ProducerGuard {
    fn deref_mut(&mut self) -> &mut Self::Target {
        self.producer
            .as_mut()
            .expect("producer guard must own a producer")
    }
}

impl Drop for ProducerGuard {
    fn drop(&mut self) {
        let Some(mut producer) = self.producer.take() else {
            return;
        };
        let timeout = self.close_timeout;
        let Ok(handle) = tokio::runtime::Handle::try_current() else {
            return;
        };
        handle.spawn(async move {
            let result = tokio::time::timeout(timeout, producer.close()).await;
            if result.is_err() || matches!(result, Ok(Err(_))) {
                eprintln!(
                    "broker/pulsar/binary: producer close after cancellation was not confirmed"
                );
            }
        });
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProducerCloseStatus {
    Closed,
    Failed,
    TimedOut,
}

fn remaining(deadline: Instant) -> Duration {
    deadline
        .checked_duration_since(Instant::now())
        .unwrap_or(Duration::from_millis(1))
}

fn classify_receipt_error(error: PulsarError) -> BinaryError {
    match error {
        PulsarError::Authentication(_) => {
            BinaryError::Authentication("binary authentication rejected")
        }
        PulsarError::Producer(ProducerError::Fenced) => BinaryError::Produce("producer was fenced"),
        PulsarError::Producer(ProducerError::Connection(error))
        | PulsarError::Connection(error) => classify_connection_error(error, true),
        PulsarError::ServiceDiscovery(error) => classify_service_discovery_error(error, true),
        PulsarError::Producer(ProducerError::Io(_))
        | PulsarError::Producer(ProducerError::PartialSend(_))
        | PulsarError::Producer(ProducerError::Batch(_))
        | PulsarError::Producer(ProducerError::Closed)
        | PulsarError::Producer(ProducerError::Custom(_)) => {
            BinaryError::UnknownOutcome("binary receipt transport failed; delivery is unknown")
        }
        _ => BinaryError::UnknownOutcome("Pulsar receipt failed; delivery is unknown"),
    }
}

/// Produces one message through a Shared Producer and returns the broker's
/// receipt id. It never creates a Consumer/Reader and it does not retry the
/// application send after an ambiguous receipt.
pub async fn produce_one(
    config: &BinaryClientConfig,
    topic: &str,
    payload: Vec<u8>,
    props: Vec<(String, String)>,
) -> Result<String, BinaryError> {
    Ok(
        produce_one_with_key_receipt(config, topic, payload, props, None)
            .await?
            .message_id,
    )
}

pub async fn produce_one_with_key(
    config: &BinaryClientConfig,
    topic: &str,
    payload: Vec<u8>,
    props: Vec<(String, String)>,
    key: Option<Vec<u8>>,
) -> Result<String, BinaryError> {
    Ok(
        produce_one_with_key_receipt(config, topic, payload, props, key)
            .await?
            .message_id,
    )
}

pub async fn produce_one_with_key_receipt(
    config: &BinaryClientConfig,
    topic: &str,
    payload: Vec<u8>,
    props: Vec<(String, String)>,
    key: Option<Vec<u8>>,
) -> Result<ProduceReceipt, BinaryError> {
    produce_one_with_options_receipt(config, topic, payload, props, ProduceOptions::legacy(key))
        .await
}

/// Produces one message with the explicit Phase C metadata. The returned
/// receipt is the only success evidence; any missing/late receipt is mapped to
/// `UnknownOutcome` and this function never invokes a second send.
pub async fn produce_one_with_options_receipt(
    config: &BinaryClientConfig,
    topic: &str,
    payload: Vec<u8>,
    props: Vec<(String, String)>,
    options: ProduceOptions,
) -> Result<ProduceReceipt, BinaryError> {
    produce_one_with_options_receipt_inner(
        config,
        topic,
        payload,
        props,
        options,
        std::future::ready(()),
        std::future::ready(()),
    )
    .await
}

#[cfg(test)]
async fn produce_one_with_key_receipt_inner<FSend, FReceipt>(
    config: &BinaryClientConfig,
    topic: &str,
    payload: Vec<u8>,
    props: Vec<(String, String)>,
    key: Option<Vec<u8>>,
    before_send: FSend,
    before_receipt: FReceipt,
) -> Result<ProduceReceipt, BinaryError>
where
    FSend: Future<Output = ()> + Send,
    FReceipt: Future<Output = ()> + Send,
{
    produce_one_with_options_receipt_inner(
        config,
        topic,
        payload,
        props,
        ProduceOptions::legacy(key),
        before_send,
        before_receipt,
    )
    .await
}

async fn produce_one_with_options_receipt_inner<FSend, FReceipt>(
    config: &BinaryClientConfig,
    topic: &str,
    payload: Vec<u8>,
    props: Vec<(String, String)>,
    options: ProduceOptions,
    before_send: FSend,
    before_receipt: FReceipt,
) -> Result<ProduceReceipt, BinaryError>
where
    FSend: Future<Output = ()> + Send,
    FReceipt: Future<Output = ()> + Send,
{
    validate_message_input(topic, &payload, &props, options.key.as_deref())?;
    let deadline = Instant::now() + config.timeout();
    let mut producer = tokio::time::timeout(
        remaining(deadline),
        open_shared_producer_named(config, topic, Some(&options.producer_name)),
    )
    .await
    .map_err(|_| BinaryError::Timeout("binary producer lifecycle timed out"))??;

    let mut builder = producer.create_message().with_content(payload);
    if let Some(key) = options.key {
        builder = builder.with_key_bytes(key);
    }
    if let Some(event_time_ms) = options.event_time_ms {
        builder = builder.event_time(event_time_ms);
    }
    for (key, value) in props {
        builder = builder.with_property(key, value);
    }

    tokio::time::timeout(remaining(deadline), before_send)
        .await
        .map_err(|_| BinaryError::Timeout("binary send preparation timed out"))?;
    let operation_result = async {
        let (send_future, selected_partition) = tokio::time::timeout(
            remaining(deadline),
            builder.send_non_blocking_with_partition(),
        )
        .await
        .map_err(|_| {
            BinaryError::UnknownOutcome("binary send submission timed out; delivery is unknown")
        })?
        .map_err(classify_submission_error)?;
        tokio::time::timeout(remaining(deadline), before_receipt)
            .await
            .map_err(|_| BinaryError::UnknownOutcome("receipt wait preparation timed out"))?;
        let receipt = tokio::time::timeout(remaining(deadline), send_future)
            .await
            .map_err(|_| {
                BinaryError::UnknownOutcome("broker receipt timed out; delivery is unknown")
            })?
            .map_err(classify_receipt_error)?;

        let sequence_id = receipt.sequence_id;
        receipt
            .message_id
            .map(|message| {
                (
                    format_message_id(&message),
                    selected_partition
                        .or_else(|| message.partition.filter(|partition| *partition >= 0)),
                    sequence_id,
                )
            })
            .ok_or(BinaryError::UnknownOutcome(
                "broker receipt omitted a message id",
            ))
    }
    .await;

    // Explicit, awaited close on every non-cancelled path. A close failure
    // cannot undo an accepted receipt, but it must remain visible as a
    // separate diagnostic and must never turn an unknown send into success.
    let close_status = producer.close().await;
    if !matches!(close_status, ProducerCloseStatus::Closed) {
        eprintln!(
            "broker/pulsar/binary: producer close after send was not confirmed ({close_status:?})"
        );
    }

    match operation_result {
        Ok((message_id, partition, sequence_id)) => Ok(ProduceReceipt {
            message_id,
            partition,
            sequence_id,
            producer_closed: matches!(close_status, ProducerCloseStatus::Closed),
        }),
        Err(error) => Err(error),
    }
}

fn format_message_id(message: &pulsar::message::proto::MessageIdData) -> String {
    let first_chunk = message
        .first_chunk_message_id
        .as_deref()
        .map(format_message_id)
        .unwrap_or_default();
    format!(
        "ledger={};entry={};partition={};batchIndex={};batchSize={};ackSet={};firstChunk={}",
        message.ledger_id,
        message.entry_id,
        message.partition.unwrap_or(-1),
        message.batch_index.unwrap_or(-1),
        message.batch_size.unwrap_or(-1),
        message
            .ack_set
            .iter()
            .map(ToString::to_string)
            .collect::<Vec<_>>()
            .join(","),
        first_chunk,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::StreamExt;
    use pulsar::error::{ConnectionError, ServiceDiscoveryError};
    use pulsar::message::proto::ServerError;
    use std::process::Stdio;
    use std::time::Instant;
    use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
    use tokio::net::{TcpListener, TcpStream};
    use tokio::sync::oneshot;

    const SECURE_ADMIN: &str = "http://127.0.0.1:8081";
    const OPEN_ADMIN: &str = "http://127.0.0.1:8080";
    const OPEN_CONTAINER: &str = "broker-pulsar-local";
    const SECURE_CONTAINER: &str = "broker-pulsar-secure";
    const SECURE_CA: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../infra/broker/secure/ca.cert.pem"
    );
    const SECURE_ADMIN_JWT: &str = concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../infra/broker/secure/admin.jwt"
    );
    const SECURE_BROKER_URL: &str = "pulsar+ssl://127.0.0.1:6651";

    fn config(auth_type: &str, token: Option<&str>) -> BinaryClientConfig {
        BinaryClientConfig {
            broker_url: "pulsar+ssl://localhost:6651".into(),
            auth_type: auth_type.into(),
            token: token.map(str::to_string),
            tls_verify: true,
            tls_ca_path: Some("/tmp/ca.pem".into()),
            timeout_ms: 1_000,
        }
    }

    #[test]
    fn producer_options_are_shared_single_message_and_named() {
        let options = producer_options();
        assert_eq!(options.access_mode, Some(0));
        assert_eq!(options.batch_size, None);
        assert_eq!(options.batch_byte_size, None);
        assert_eq!(options.batch_timeout, None);
        assert!(options.block_queue_if_full);
    }

    #[test]
    fn opaque_message_id_keeps_partition_batch_and_ack_fields() {
        let message = pulsar::message::proto::MessageIdData {
            ledger_id: 7,
            entry_id: 8,
            partition: Some(2),
            batch_index: Some(3),
            ack_set: vec![11, 12],
            batch_size: Some(4),
            first_chunk_message_id: None,
        };
        let rendered = format_message_id(&message);
        assert!(rendered.contains("ledger=7"));
        assert!(rendered.contains("entry=8"));
        assert!(rendered.contains("partition=2"));
        assert!(rendered.contains("batchIndex=3"));
        assert!(rendered.contains("batchSize=4"));
        assert!(rendered.contains("ackSet=11,12"));
    }

    fn secure_runtime_config() -> BinaryClientConfig {
        BinaryClientConfig {
            broker_url: SECURE_BROKER_URL.to_string(),
            auth_type: "jwt".to_string(),
            token: Some(
                std::fs::read_to_string(SECURE_ADMIN_JWT)
                    .expect("secure admin JWT must exist")
                    .trim()
                    .to_string(),
            ),
            tls_verify: true,
            tls_ca_path: Some(SECURE_CA.to_string()),
            timeout_ms: 2_000,
        }
    }

    fn real_fixture_topic(label: &str) -> String {
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .expect("system clock must be after the Unix epoch")
            .as_nanos();
        format!(
            "persistent://public/default/broker-phase-a-real-{label}-{}-{nanos}",
            std::process::id()
        )
    }

    fn short_fixture_topic(topic: &str) -> Result<&str, String> {
        topic
            .strip_prefix("persistent://public/default/")
            .filter(|name| !name.is_empty() && !name.contains('/'))
            .ok_or_else(|| format!("unexpected run-scoped topic: {topic}"))
    }

    async fn wait_for_secure_admin() -> Result<(), String> {
        let client = reqwest::Client::new();
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if let Ok(response) = client
                .get(format!("{SECURE_ADMIN}/admin/v2/brokers/version"))
                .send()
                .await
            {
                if response.status().is_success() || response.status().as_u16() == 401 {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err("secure broker did not become Admin-ready within 60s".to_string());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    async fn wait_for_open_admin() -> Result<(), String> {
        let client = reqwest::Client::new();
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            if let Ok(response) = client
                .get(format!("{OPEN_ADMIN}/admin/v2/brokers/version"))
                .send()
                .await
            {
                if response.status().is_success() {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err("open broker did not become Admin-ready within 60s".to_string());
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
    }

    fn docker_command(args: &[&str]) -> Result<(), String> {
        let output = std::process::Command::new("docker")
            .args(args)
            .output()
            .map_err(|error| format!("docker {:?} could not start: {error}", args))?;
        if output.status.success() {
            Ok(())
        } else {
            Err(format!("docker {:?} returned {}", args, output.status))
        }
    }

    fn container_running(name: &str) -> Result<bool, String> {
        let output = std::process::Command::new("docker")
            .args(["inspect", "--format", "{{.State.Running}}", name])
            .output()
            .map_err(|error| format!("docker inspect could not start: {error}"))?;
        if !output.status.success() {
            return Ok(false);
        }
        Ok(String::from_utf8_lossy(&output.stdout).trim() == "true")
    }

    async fn ensure_secure_only() -> Result<(), String> {
        if container_running(OPEN_CONTAINER)? {
            docker_command(&["stop", OPEN_CONTAINER])?;
        }
        if container_running(OPEN_CONTAINER)? {
            return Err("open broker remained running before secure fixture start".to_string());
        }
        if !container_running(SECURE_CONTAINER)? {
            docker_command(&["start", SECURE_CONTAINER])?;
        }
        wait_for_secure_admin().await
    }

    async fn ensure_open_only() -> Result<(), String> {
        if container_running(SECURE_CONTAINER)? {
            docker_command(&["stop", SECURE_CONTAINER])?;
        }
        if container_running(SECURE_CONTAINER)? {
            return Err("secure broker remained running before open fixture restore".to_string());
        }
        if !container_running(OPEN_CONTAINER)? {
            docker_command(&["start", OPEN_CONTAINER])?;
        }
        wait_for_open_admin().await
    }

    async fn create_real_topic(topic: &str, token: &str) -> Result<(), String> {
        let short_name = short_fixture_topic(topic)?;
        let response = reqwest::Client::new()
            .put(format!(
                "{SECURE_ADMIN}/admin/v2/persistent/public/default/{short_name}"
            ))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|error| format!("create real topic request failed: {error}"))?;
        if response.status().is_success() {
            Ok(())
        } else {
            Err(format!("create real topic returned {}", response.status()))
        }
    }

    async fn real_topic_exists(topic: &str, token: &str) -> Result<bool, String> {
        let response = reqwest::Client::new()
            .get(format!("{SECURE_ADMIN}/admin/v2/persistent/public/default"))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|error| format!("list real topics request failed: {error}"))?;
        let names: Vec<String> = response
            .error_for_status()
            .map_err(|error| format!("list real topics returned an error: {error}"))?
            .json()
            .await
            .map_err(|error| format!("real topic list was not JSON: {error}"))?;
        Ok(names.iter().any(|name| name == topic))
    }

    async fn delete_real_topic(topic: &str, token: &str) -> Result<(), String> {
        let short_name = short_fixture_topic(topic)?;
        let client = reqwest::Client::new();
        let url = format!("{SECURE_ADMIN}/admin/v2/persistent/public/default/{short_name}");
        let mut last_status = None;
        for attempt in 0..10 {
            if attempt > 0 {
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            let response = client
                .delete(&url)
                .bearer_auth(token)
                .send()
                .await
                .map_err(|error| format!("delete real topic request failed: {error}"))?;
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
            "delete real topic returned {} after bounded retry",
            last_status.expect("topic cleanup must record its final HTTP status")
        ))
    }

    async fn delete_real_subscription(
        topic: &str,
        subscription: &str,
        token: &str,
    ) -> Result<(), String> {
        if !subscription
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || matches!(character, '_' | '-'))
        {
            return Err(
                "durable reader subscription contains an unexpected path character".to_string(),
            );
        }
        let short_name = short_fixture_topic(topic)?;
        let client = reqwest::Client::new();
        let url = format!(
            "{SECURE_ADMIN}/admin/v2/persistent/public/default/{short_name}/subscription/{subscription}"
        );
        let mut last_status = None;
        for attempt in 0..10 {
            tokio::time::sleep(Duration::from_millis(if attempt == 0 { 150 } else { 100 })).await;
            let response = client
                .delete(&url)
                .bearer_auth(token)
                .send()
                .await
                .map_err(|error| {
                    format!("delete durable reader subscription request failed: {error}")
                })?;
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
            "delete durable reader subscription returned {} after bounded retry",
            last_status.expect("subscription cleanup must record its final HTTP status")
        ))
    }

    async fn real_topic_durable_message_count(topic: &str, token: &str) -> Result<u64, String> {
        let _ = short_fixture_topic(topic)?;
        let ca =
            std::fs::read(SECURE_CA).map_err(|error| format!("read secure CA failed: {error}"))?;
        let pulsar = pulsar::Pulsar::builder(SECURE_BROKER_URL, TokioExecutor)
            .with_certificate_chain(ca)
            .with_tls_hostname_verification_enabled(true)
            .with_auth(pulsar::Authentication {
                name: "token".into(),
                data: token.as_bytes().to_vec(),
            })
            // The vendored client builds a Reader only with caps, on a client that cannot
            // create a topic (PATCHES.md); generous caps for evidence.
            .never_create_topics()
            .with_limits(SEND_LIMITS)
            .build()
            .await
            .map_err(|error| format!("open durable reader client failed: {error}"))?;
        let mut reader = pulsar
            .reader()
            .with_topic(topic)
            .with_options(pulsar::ConsumerOptions {
                initial_position: pulsar::consumer::InitialPosition::Earliest,
                limits: Some(pulsar::consumer::ReceiveLimits {
                    flow_credit: 16,
                    max_ingress_bytes: 16 * SEND_LIMITS.max_frame_bytes as usize,
                    max_queue_messages: 64,
                    max_queue_bytes: 8 * 1024 * 1024,
                    max_batch_messages: 1000,
                    max_decompressed_bytes: 8 * 1024 * 1024,
                    decoder: Arc::new(super::super::decompress::CappedDecoder),
                    reconnect: pulsar::consumer::ReconnectPolicy {
                        max_attempts: 0,
                        min_backoff: Duration::ZERO,
                        max_backoff: Duration::ZERO,
                        stable_after: Duration::ZERO,
                    },
                }),
                ..Default::default()
            })
            .into_reader::<Vec<u8>>()
            .await
            .map_err(|error| format!("open durable reader failed: {error}"))?;

        let deadline = Instant::now() + Duration::from_secs(2);
        let mut count = 0_u64;
        while count <= 1 && Instant::now() < deadline {
            let remaining = deadline.saturating_duration_since(Instant::now());
            match tokio::time::timeout(remaining.min(Duration::from_millis(500)), reader.next())
                .await
            {
                Ok(Some(Ok(_message))) => count += 1,
                Ok(Some(Err(error))) => {
                    return Err(format!("read durable message failed: {error}"))
                }
                Ok(None) | Err(_) => break,
            }
        }
        let subscription = reader.subscription().to_string();
        drop(reader);
        delete_real_subscription(topic, &subscription, token).await?;
        Ok(count)
    }

    async fn real_topic_publisher_count(topic: &str, token: &str) -> Result<usize, String> {
        let short_name = short_fixture_topic(topic)?;
        let value: serde_json::Value = reqwest::Client::new()
            .get(format!(
                "{SECURE_ADMIN}/admin/v2/persistent/public/default/{short_name}/stats"
            ))
            .bearer_auth(token)
            .send()
            .await
            .map_err(|error| format!("read publisher stats request failed: {error}"))?
            .error_for_status()
            .map_err(|error| format!("read publisher stats returned an error: {error}"))?
            .json()
            .await
            .map_err(|error| format!("publisher stats was not JSON: {error}"))?;
        value
            .get("publishers")
            .and_then(serde_json::Value::as_array)
            .map(Vec::len)
            .ok_or_else(|| "real topic stats omitted publishers array".to_string())
    }

    async fn wait_for_publisher_count(
        topic: &str,
        token: &str,
        expected: usize,
    ) -> Result<(), String> {
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            if let Ok(count) = real_topic_publisher_count(topic, token).await {
                if count == expected {
                    return Ok(());
                }
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "topic did not expose {expected} publisher(s) within 10s"
                ));
            }
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
    }

    #[test]
    fn debug_never_prints_the_jwt() {
        let config = config("jwt", Some("super-secret-jwt"));
        let debug = format!("{config:?}");
        assert!(!debug.contains("super-secret-jwt"));
        assert!(!debug.contains("localhost"));
        assert!(!debug.contains("/tmp/ca.pem"));
        assert!(debug.contains("redacted"));
    }

    #[test]
    fn unsupported_auth_is_explicit() {
        let err = config("oauth2", Some("token")).validate().unwrap_err();
        assert!(matches!(err, BinaryError::Unsupported(_)));
    }

    #[test]
    fn credentials_in_the_broker_url_are_rejected() {
        let mut config = config("none", None);
        config.broker_url = "pulsar://user:password@localhost:6650".into();
        let err = config.validate().unwrap_err();
        assert!(matches!(err, BinaryError::Configuration(_)));
    }

    #[test]
    fn jwt_over_plaintext_is_rejected_before_dialing() {
        let mut config = config("jwt", Some("token"));
        config.broker_url = "pulsar://localhost:6650".into();
        config.tls_ca_path = None;

        let err = config.validate().unwrap_err();

        assert!(matches!(err, BinaryError::Configuration(_)));
        assert_eq!(
            err.to_string(),
            "binary client configuration invalid: JWT authentication requires a TLS broker URL"
        );
    }

    #[test]
    fn jwt_requires_certificate_and_hostname_verification() {
        let mut config = config("jwt", Some("token"));
        config.tls_verify = false;

        let err = config.validate().unwrap_err();

        assert!(matches!(err, BinaryError::Configuration(_)));
        assert_eq!(
            err.to_string(),
            "binary client configuration invalid: JWT authentication requires TLS certificate and hostname verification"
        );
    }

    #[test]
    fn producer_accepts_the_declared_payload_boundary_but_rejects_larger_input() {
        let payload = vec![0_u8; MAX_PRODUCE_PAYLOAD_BYTES];
        assert!(
            validate_message_input("persistent://public/default/orders", &payload, &[], None,)
                .is_ok()
        );

        let oversized = vec![0_u8; MAX_PRODUCE_PAYLOAD_BYTES + 1];
        let error =
            validate_message_input("persistent://public/default/orders", &oversized, &[], None)
                .expect_err("payloads over the trusted limit must fail before dialing");
        assert_eq!(error.classification(), "Configuration");
        assert!(error.to_string().contains("16 MiB"));
    }

    #[tokio::test]
    async fn oversized_public_send_is_rejected_before_network_setup() {
        let config = BinaryClientConfig {
            broker_url: "pulsar://127.0.0.1:1".to_string(),
            auth_type: "none".to_string(),
            token: None,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 100,
        };
        let error = produce_one(
            &config,
            "persistent://public/default/orders",
            vec![0_u8; MAX_PRODUCE_PAYLOAD_BYTES + 1],
            vec![],
        )
        .await
        .expect_err("oversized input must fail before dialing an unreachable broker");
        assert!(matches!(error, BinaryError::Configuration(_)));
        assert!(error.to_string().contains("16 MiB"));
    }

    #[test]
    fn producer_rejects_unbounded_keys_and_malformed_topics() {
        let exact_key = vec![0_u8; MAX_PRODUCE_KEY_BYTES];
        assert!(validate_message_input(
            "persistent://public/default/orders",
            b"payload",
            &[],
            Some(&exact_key),
        )
        .is_ok());

        let oversized_key = vec![0_u8; MAX_PRODUCE_KEY_BYTES + 1];
        let key_error = validate_message_input(
            "persistent://public/default/orders",
            b"payload",
            &[],
            Some(&oversized_key),
        )
        .expect_err("message keys need their own allocation bound");
        assert!(key_error.to_string().contains("64 KiB"));

        for topic in [
            "",
            "orders",
            "persistent://public/default",
            "persistent://public/default/orders/extra",
            "persistent://public//orders",
            "persistent://public/default/..",
            "persistent://public/default/orders?redirect=1",
            "orders\nforged-log-line",
            &"t".repeat(MAX_TOPIC_BYTES + 1),
        ] {
            let error = validate_message_input(topic, b"payload", &[], None)
                .expect_err("malformed topic input must be rejected before a producer is opened");
            assert_eq!(error.classification(), "Configuration");
        }
    }

    #[test]
    fn producer_rejects_duplicate_invalid_and_oversized_properties() {
        let duplicate = vec![
            ("request-id".to_string(), "one".to_string()),
            ("request-id".to_string(), "two".to_string()),
        ];
        let duplicate_error = validate_message_input(
            "persistent://public/default/orders",
            b"payload",
            &duplicate,
            None,
        )
        .expect_err("duplicate property keys make metadata semantics ambiguous");
        assert!(duplicate_error.to_string().contains("duplicate"));

        for invalid in [
            vec![("bad\nkey".to_string(), "value".to_string())],
            vec![("bad\tkey".to_string(), "value".to_string())],
            vec![("key".to_string(), "bad\u{2028}value".to_string())],
            vec![(String::new(), "value".to_string())],
        ] {
            assert!(validate_message_input(
                "persistent://public/default/orders",
                b"payload",
                &invalid,
                None,
            )
            .is_err());
        }

        let too_many = (0..=MAX_PRODUCE_PROPERTIES)
            .map(|index| (format!("key-{index}"), "value".to_string()))
            .collect::<Vec<_>>();
        assert!(validate_message_input(
            "persistent://public/default/orders",
            b"payload",
            &too_many,
            None,
        )
        .is_err());

        let oversized = vec![("key".to_string(), "v".repeat(MAX_PROPERTY_VALUE_BYTES + 1))];
        let error = validate_message_input(
            "persistent://public/default/orders",
            b"payload",
            &oversized,
            None,
        )
        .expect_err("property values must stay within the metadata budget");
        assert!(error.to_string().contains("too long"));

        let aggregate_overflow = (0..MAX_PRODUCE_PROPERTIES)
            .map(|index| {
                (
                    format!("key-{index}"),
                    "v".repeat(MAX_PROPERTIES_BYTES / MAX_PRODUCE_PROPERTIES + 1),
                )
            })
            .collect::<Vec<_>>();
        let error = validate_message_input(
            "persistent://public/default/orders",
            b"payload",
            &aggregate_overflow,
            None,
        )
        .expect_err("aggregate metadata must stay within the 1 MiB budget");
        assert!(error.to_string().contains("1 MiB"));
    }

    #[test]
    fn transport_failure_after_send_is_unknown_and_not_automatically_retryable() {
        let err = classify_submission_error(PulsarError::Connection(ConnectionError::Disconnected));
        assert!(matches!(&err, BinaryError::UnknownOutcome(_)));
        assert_eq!(err.classification(), "UnknownOutcome");
        assert_eq!(
            err.to_string(),
            "produce outcome is unknown: binary send transport failed; delivery is unknown"
        );
    }

    #[test]
    fn server_authorization_failure_is_rejected_not_unknown() {
        let err = classify_setup_error(PulsarError::Connection(ConnectionError::PulsarError(
            Some(ServerError::AuthorizationError),
            Some("not allowed".to_string()),
        )));

        assert!(matches!(err, BinaryError::Authorization(_)));
        assert_eq!(err.classification(), "Authorization");
    }

    #[test]
    fn server_producer_busy_is_classified_as_a_conflict() {
        let err = classify_setup_error(PulsarError::Connection(ConnectionError::PulsarError(
            Some(ServerError::ProducerBusy),
            None,
        )));
        assert!(matches!(err, BinaryError::Produce("producer conflict")));
    }

    #[test]
    fn service_discovery_authorization_failure_is_rejected_not_produce() {
        let err =
            classify_setup_error(PulsarError::ServiceDiscovery(ServiceDiscoveryError::Query(
                Some(ServerError::AuthorizationError),
                Some("not allowed to lookup this topic".to_string()),
            )));

        assert!(matches!(err, BinaryError::Authorization(_)));
        assert_eq!(err.classification(), "Authorization");
    }

    #[test]
    fn server_message_authentication_shapes_are_classified_without_logging_details() {
        let err = classify_connection_error(
            ConnectionError::PulsarError(None, Some("JWT token is expired".to_string())),
            false,
        );
        assert!(matches!(err, BinaryError::Authentication(_)));

        let err = classify_connection_error(
            ConnectionError::PulsarError(None, Some("permission denied".to_string())),
            false,
        );
        assert!(matches!(err, BinaryError::Authorization(_)));
    }

    #[test]
    fn non_authentication_connection_failure_is_not_inferred_as_auth() {
        let err = classify_client_error(PulsarError::Connection(ConnectionError::Unexpected(
            "broker closed the handshake".to_string(),
        )));

        assert!(matches!(err, BinaryError::Connect(_)));
        assert_ne!(err.classification(), "Auth");
    }

    #[test]
    fn tls_preflight_only_refines_generic_connect_failures() {
        assert!(should_refine_with_tls(&BinaryError::Connect("generic")));
        assert!(!should_refine_with_tls(&BinaryError::Authentication(
            "rejected"
        )));
        assert!(!should_refine_with_tls(&BinaryError::Authorization(
            "denied"
        )));
        assert!(!should_refine_with_tls(&BinaryError::Tls(
            "bad certificate"
        )));
    }

    #[test]
    fn locally_definitive_jwt_failures_are_classified_without_guessing_signature_errors() {
        let malformed = config("jwt", Some("not-a-compact-jwt"));
        assert!(matches!(
            classify_definitive_local_jwt_failure(&malformed),
            Some(BinaryError::Authentication(_))
        ));

        let header = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"alg":"none"}"#);
        let expired_claims =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"exp":1}"#);
        let expired = config("jwt", Some(&format!("{header}.{expired_claims}.signature")));
        assert!(matches!(
            classify_definitive_local_jwt_failure(&expired),
            Some(BinaryError::Authentication(_))
        ));

        let future_claims =
            base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(br#"{"exp":4102444800}"#);
        let well_formed = config("jwt", Some(&format!("{header}.{future_claims}.signature")));
        assert!(classify_definitive_local_jwt_failure(&well_formed).is_none());
    }

    #[test]
    fn producer_setup_connection_failure_is_not_reported_as_unknown_send() {
        let err = classify_setup_error(PulsarError::Connection(ConnectionError::Disconnected));
        assert!(matches!(err, BinaryError::Connect(_)));
        assert!(!err.to_string().contains("UnknownOutcome"));
    }

    #[test]
    fn disconnected_send_future_is_unknown_and_not_a_plain_produce_failure() {
        let err = classify_receipt_error(PulsarError::Producer(ProducerError::Custom(
            "producer unexpectedly disconnected".into(),
        )));
        assert!(matches!(err, BinaryError::UnknownOutcome(_)));
        assert_eq!(err.classification(), "UnknownOutcome");
    }

    #[test]
    fn third_party_error_details_are_replaced_by_static_classifications() {
        let error = classify_submission_error(PulsarError::Authentication(
            pulsar::error::AuthenticationError::Custom(
                "token=super-secret-jwt broker=pulsar+ssl://private.example".into(),
            ),
        ));

        assert!(matches!(error, BinaryError::Authentication(_)));
        assert_eq!(
            error.to_string(),
            "binary authentication failed: binary authentication rejected"
        );
        assert!(!format!("{error:?}").contains("super-secret-jwt"));
        assert!(!format!("{error:?}").contains("private.example"));
    }

    #[test]
    fn operation_retry_is_disabled_while_connection_reconnect_is_bounded() {
        let (connection, operation) = retry_options(&config("none", None));
        assert_eq!(connection.max_retries, 3);
        assert_eq!(operation.max_retries, Some(0));
    }

    #[tokio::test]
    #[ignore = "requires broker-pulsar-secure; validates a live Shared producer holder"]
    async fn real_shared_producer_stays_usable_while_a_second_producer_joins() {
        if let Err(error) = ensure_secure_only().await {
            let restore = ensure_open_only().await;
            panic!(
                "secure broker must be ready before the Shared holder gate: {error}; open restore: {restore:?}"
            );
        }
        let config = secure_runtime_config();
        let token = config
            .token
            .clone()
            .expect("secure runtime config must contain the admin token");
        let topic = real_fixture_topic("shared-holder");

        let result: Result<(), String> = async {
            create_real_topic(&topic, &token).await?;
            let mut first = open_shared_producer(&config, &topic)
                .await
                .map_err(|error| format!("first Shared producer failed: {error}"))?;
            wait_for_publisher_count(&topic, &token, 1).await?;

            let second = open_shared_producer(&config, &topic)
                .await
                .map_err(|error| format!("second Shared producer was fenced: {error}"))?;
            wait_for_publisher_count(&topic, &token, 2).await?;

            let first_receipt = first
                .create_message()
                .with_content(b"first-holder-send".to_vec())
                .send_non_blocking()
                .await
                .map_err(|error| format!("first holder send submission failed: {error}"))?
                .await
                .map_err(|error| format!("first holder receipt failed: {error}"))?;
            if first_receipt.message_id.is_none() {
                return Err("first holder send omitted its broker receipt id".to_string());
            }

            if !matches!(second.close().await, ProducerCloseStatus::Closed) {
                return Err("second Shared producer close was not confirmed".to_string());
            }
            wait_for_publisher_count(&topic, &token, 1).await?;

            let second_receipt = first
                .create_message()
                .with_content(b"first-holder-send-after-second-close".to_vec())
                .send_non_blocking()
                .await
                .map_err(|error| format!("first holder follow-up submission failed: {error}"))?
                .await
                .map_err(|error| format!("first holder follow-up receipt failed: {error}"))?;
            if second_receipt.message_id.is_none() {
                return Err("first holder follow-up omitted its broker receipt id".to_string());
            }

            if !matches!(first.close().await, ProducerCloseStatus::Closed) {
                return Err("first Shared producer close was not confirmed".to_string());
            }
            wait_for_publisher_count(&topic, &token, 0).await?;
            Ok(())
        }
        .await;

        let restore_secure = ensure_secure_only().await;
        let publisher_cleanup = if restore_secure.is_ok() {
            wait_for_publisher_count(&topic, &token, 0).await
        } else {
            Err("secure broker was not restored before Shared cleanup".to_string())
        };
        let cleanup = if publisher_cleanup.is_ok() {
            delete_real_topic(&topic, &token).await
        } else {
            publisher_cleanup
        };
        let residue = real_topic_exists(&topic, &token).await;
        let restore_open = ensure_open_only().await;

        assert!(
            restore_secure.is_ok(),
            "secure broker restore failed: {restore_secure:?}"
        );
        assert!(
            cleanup.is_ok(),
            "Shared fixture cleanup failed: {cleanup:?}"
        );
        assert_eq!(
            residue,
            Ok(false),
            "Shared fixture topic residue: {residue:?}"
        );
        assert!(
            restore_open.is_ok(),
            "open broker restore failed: {restore_open:?}"
        );
        result.expect("live Shared producer holder gate failed");
    }

    async fn produce_one_with_receipt_gate(
        config: BinaryClientConfig,
        topic: String,
        ready: oneshot::Sender<()>,
        release: oneshot::Receiver<()>,
    ) -> Result<ProduceReceipt, BinaryError> {
        produce_one_with_key_receipt_inner(
            &config,
            &topic,
            b"restart-in-flight".to_vec(),
            Vec::new(),
            None,
            async move {
                let _ = ready.send(());
                let _ = release.await;
            },
            std::future::ready(()),
        )
        .await
    }

    #[tokio::test]
    #[ignore = "requires broker-pulsar-secure; validates a real existing producer during hard restart"]
    async fn real_existing_producer_restart_has_no_implicit_resend() {
        if let Err(error) = ensure_secure_only().await {
            let restore = ensure_open_only().await;
            panic!(
                "secure broker must be ready before the in-flight gate: {error}; open restore: {restore:?}"
            );
        }
        let config = secure_runtime_config();
        let token = config
            .token
            .clone()
            .expect("secure runtime config must contain the admin token");
        let topic = real_fixture_topic("in-flight-restart");

        let result: Result<(), String> = async {
            create_real_topic(&topic, &token).await?;
            let (ready_tx, ready_rx) = oneshot::channel();
            let (release_tx, release_rx) = oneshot::channel();
            let send_task = tokio::spawn(produce_one_with_receipt_gate(
                config.clone(),
                topic.clone(),
                ready_tx,
                release_rx,
            ));
            tokio::time::timeout(Duration::from_secs(10), ready_rx)
                .await
                .map_err(|_| "production adapter did not queue the send within 10s".to_string())?
                .map_err(|_| "production adapter send gate was dropped before readiness".to_string())?;

            docker_command(&["pause", "broker-pulsar-secure"])?;
            let _ = release_tx.send(());
            tokio::time::sleep(Duration::from_millis(100)).await;
            docker_command(&["kill", "--signal=SIGKILL", "broker-pulsar-secure"])?;
            let outcome = tokio::time::timeout(Duration::from_secs(5), send_task)
                .await
                .map_err(|_| "production adapter did not resolve after broker restart".to_string())?
                .map_err(|error| format!("production adapter task failed: {error}"))?;

            ensure_secure_only()
                .await
                .map_err(|error| format!("secure broker did not recover after restart: {error}"))?;

            let message_count = real_topic_durable_message_count(&topic, &token).await?;
            let outcome_classification = outcome
                .as_ref()
                .err()
                .map_or("Accepted", BinaryError::classification);
            eprintln!(
                "phase-a real in-flight restart outcome={outcome_classification} durableMessageCount={message_count}"
            );
            if !matches!(&outcome, Err(BinaryError::UnknownOutcome(_))) {
                return Err(
                    "the controlled restart did not produce the required UnknownOutcome"
                        .to_string(),
                );
            }
            if message_count > 1 {
                return Err(format!(
                    "the ambiguous send left {message_count} durable messages; adapter retried implicitly"
                ));
            }
            wait_for_publisher_count(&topic, &token, 0).await?;
            Ok(())
        }
        .await;

        let restore_secure = ensure_secure_only().await;
        let publisher_cleanup = if restore_secure.is_ok() {
            wait_for_publisher_count(&topic, &token, 0).await
        } else {
            Err("secure broker was not restored before publisher cleanup".to_string())
        };
        let cleanup = if publisher_cleanup.is_ok() {
            delete_real_topic(&topic, &token).await
        } else {
            publisher_cleanup
        };
        let residue = real_topic_exists(&topic, &token).await;
        let restore_open = ensure_open_only().await;

        assert!(
            restore_secure.is_ok(),
            "secure broker restore failed: {restore_secure:?}"
        );
        assert!(cleanup.is_ok(), "real fixture cleanup failed: {cleanup:?}");
        assert_eq!(
            residue,
            Ok(false),
            "real fixture topic residue: {residue:?}"
        );
        assert!(
            restore_open.is_ok(),
            "open broker restore failed: {restore_open:?}"
        );
        result.expect("real in-flight restart gate failed");
    }

    #[tokio::test]
    #[ignore = "requires broker-pulsar-secure; validates holder SIGKILL residue"]
    async fn real_holder_process_is_clean_after_sigkill() {
        if let Some(control_addr) = std::env::var_os("PENGUIN_PHASE_A_HOLDER_ADDR") {
            let topic = std::env::var("PENGUIN_PHASE_A_HOLDER_TOPIC")
                .expect("holder topic must be provided");
            let config = secure_runtime_config();
            let _producer = open_shared_producer(&config, &topic)
                .await
                .expect("holder must establish the shipped Shared producer");
            let mut control = TcpStream::connect(control_addr.to_string_lossy().as_ref())
                .await
                .expect("holder must connect to the parent control socket");
            control
                .write_all(b"READY\n")
                .await
                .expect("holder must publish readiness");
            let mut byte = [0_u8; 1];
            let _ = control.read(&mut byte).await;
            return;
        }

        if let Err(error) = ensure_secure_only().await {
            let restore = ensure_open_only().await;
            panic!(
                "secure broker must be ready before the SIGKILL gate: {error}; open restore: {restore:?}"
            );
        }
        let config = secure_runtime_config();
        let token = config
            .token
            .clone()
            .expect("secure runtime config must contain the admin token");
        let topic = real_fixture_topic("holder-sigkill");
        let result: Result<(), String> = async {
            create_real_topic(&topic, &token).await?;
            let listener = TcpListener::bind("127.0.0.1:0")
                .await
                .map_err(|error| format!("holder control listener failed: {error}"))?;
            let address = listener
                .local_addr()
                .map_err(|error| format!("holder control address failed: {error}"))?;
            let executable = std::env::current_exe()
                .map_err(|error| format!("test executable path failed: {error}"))?;
            let mut child = tokio::process::Command::new(executable)
                .args([
                    "--ignored",
                    "--nocapture",
                    "--test-threads=1",
                    "real_holder_process_is_clean_after_sigkill",
                ])
                .env("PENGUIN_PHASE_A_HOLDER_ADDR", address.to_string())
                .env("PENGUIN_PHASE_A_HOLDER_TOPIC", &topic)
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|error| format!("holder process failed to spawn: {error}"))?;

            let gate_result: Result<(), String> = async {
                let (stream, _) = tokio::time::timeout(Duration::from_secs(15), listener.accept())
                    .await
                    .map_err(|_| "holder process did not connect within 15s".to_string())?
                    .map_err(|error| format!("holder control accept failed: {error}"))?;
                let mut reader = BufReader::new(stream);
                let mut line = String::new();
                reader
                    .read_line(&mut line)
                    .await
                    .map_err(|error| format!("holder readiness read failed: {error}"))?;
                if line.trim() != "READY" {
                    return Err(format!("unexpected holder readiness: {line:?}"));
                }

                wait_for_publisher_count(&topic, &token, 1).await?;
                child
                    .kill()
                    .await
                    .map_err(|error| format!("holder SIGKILL failed: {error}"))?;
                let status = child
                    .wait()
                    .await
                    .map_err(|error| format!("holder wait failed: {error}"))?;
                if status.success() {
                    return Err("holder process unexpectedly exited successfully".to_string());
                }

                let deadline = Instant::now() + Duration::from_secs(10);
                loop {
                    match real_topic_publisher_count(&topic, &token).await {
                        Ok(0) => break,
                        Ok(_) if Instant::now() < deadline => {
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        Ok(count) => {
                            return Err(format!(
                                "publisher residue remained after holder SIGKILL: {count}"
                            ));
                        }
                        Err(error) if Instant::now() < deadline => {
                            let _ = error;
                            tokio::time::sleep(Duration::from_millis(200)).await;
                        }
                        Err(error) => {
                            return Err(format!(
                                "publisher residue check failed after holder SIGKILL: {error}"
                            ));
                        }
                    }
                }

                let message_count = real_topic_durable_message_count(&topic, &token).await?;
                if message_count != 0 {
                    return Err(format!(
                        "holder process left {message_count} message(s) in the fixture topic"
                    ));
                }
                eprintln!(
                    "phase-a holder SIGKILL publishers=0 durableMessageCount={message_count}"
                );
                Ok(())
            }
            .await;

            if child
                .try_wait()
                .map_err(|error| error.to_string())?
                .is_none()
            {
                let _ = child.kill().await;
                let _ = child.wait().await;
            }
            gate_result
        }
        .await;

        let restore_secure = ensure_secure_only().await;
        let publisher_cleanup = if restore_secure.is_ok() {
            wait_for_publisher_count(&topic, &token, 0).await
        } else {
            Err("secure broker was not restored before publisher cleanup".to_string())
        };
        let cleanup = if publisher_cleanup.is_ok() {
            delete_real_topic(&topic, &token).await
        } else {
            publisher_cleanup
        };
        let residue = real_topic_exists(&topic, &token).await;
        let restore_open = ensure_open_only().await;

        assert!(
            restore_secure.is_ok(),
            "secure broker restore failed: {restore_secure:?}"
        );
        assert!(cleanup.is_ok(), "real fixture cleanup failed: {cleanup:?}");
        assert_eq!(
            residue,
            Ok(false),
            "real fixture topic residue: {residue:?}"
        );
        assert!(
            restore_open.is_ok(),
            "open broker restore failed: {restore_open:?}"
        );
        result.expect("real holder SIGKILL gate failed");
    }
}

/// The vendored client's patches as every sending or probing client meets them (PATCHES.md).
/// The Reader's are in `broker::live::reader`'s tests.
#[cfg(test)]
#[path = "connection_path_tests.rs"]
mod connection_path_tests;

#[cfg(test)]
mod vendor_patch_tests {
    use super::*;
    use pulsar::proto::{self, base_command::Type, BaseCommand};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    const TOKEN: &str = "fake-token-value-0123456789";

    /// Every promise above rests on the patched client: a guard before every socket, frame and partition caps,
    /// no credential in any Debug, one send attempt, and a Reader that never acks and caps what it holds. An
    /// edit, a `cargo fmt` or an upgrade in `vendor/pulsar-6.9.0` fails here and sends you to its PATCHES.md.
    #[test]
    fn the_vendored_files_are_the_audited_ones() {
        use sha2::{Digest, Sha256};
        macro_rules! pinned {
            ($($path:literal => $sha:literal),+ $(,)?) => {
                [$(($path, &include_bytes!(concat!("../../../../../vendor/pulsar-6.9.0/", $path))[..], $sha)),+]
            };
        }
        for (path, source, sha) in pinned![
            "PulsarApi.proto" => "23666173c107f2e5445e4d34c9a301e9341dcc49e622acc78a165dc7154e9d40",
            "build.rs" => "648e438bac426f064c8f0a1ba5c296c663256cea8e5da7064b6230a4dab2177b",
            "src/authentication/basic.rs" => "be4a8b3c71a8bc4ba3163e9727a272370ca5d9e004a2f65261a6270238f9d31d",
            "src/client.rs" => "5bfa6799a79b7647066153f94a5ea6c6c38b98ff9667de483c56f867c7974db2",
            "src/connection.rs" => "75bb9afd2c6b1fb1fdb476410ca43916718b9f2acfc6666fef8edee0da57faab",
            "src/connection_manager.rs" => "38b686373bdc6bafd83a44eaf98bb0e45f3a499c6f7e3191f4f49d02c9a1f951",
            "src/error.rs" => "91dc82c955d10dc031813b2f83d672d6bff6e7f372755a5f798f0101f3ea793b",
            "src/lib.rs" => "55956dcf9ed1e6e76d44c82d0641bbe10672ee308dc0c46f30220fad31be99f9",
            "src/message.rs" => "cec53590d7c5ea85984189f91be3b61788babcd0b4263b8854c23a3e3b4e8346",
            "src/service_discovery.rs" => "66fa42b1b3541a0f3bfea10cdb2b19aa35fdaf2c0fef781c7c91ced79709b503",
            "src/producer.rs" => "2213eef8d4fd39bb752203305d25a626f56cdae619514767e5dceacc34785ee4",
            "src/reader.rs" => "4acf297e1ad64e04786f61aa54c013e7500ea54f4d553d00798674232795b25b",
            "src/retry_op.rs" => "4231076ceba5431f6b68d424ed47123f86d100c2e2fa8fb47ac84559f209eea8",
            "src/consumer/builder.rs" => "42b041ff9b23bfef36436fadbb0134d0b4f71869a21086201b19c759f1ccf74e",
            "src/consumer/data.rs" => "61f91c1de55128e980fc7fb0a9280f228e2ca3c2fc2d01f449dfcd538ec63ed5",
            "src/consumer/engine.rs" => "c801f2ebc9c4b71d69619c0a77e3134c06e2b30fb0df1bf80240c5e2b8fef381",
            "src/consumer/message.rs" => "0c0859f40280534bc5a41fd27e50c279d316ef4a784e47b34e281abaa7d12148",
            "src/consumer/limits.rs" => "80ee07605a08add2c25cd1b7ddedd7f5ed5d2e42ec638924fbed48a4fa240b01",
            "src/consumer/mod.rs" => "33247269d903294ee0d2abe92afc31b2424e4c12a1ccc75e69f29c2c642d674e",
            "src/consumer/options.rs" => "df5bfbe15e97de2935c98fd58a29eae33bbe83c3b819e2498b2ffbdafa68bc18",
            "src/consumer/topic.rs" => "a6b217304c009be5d07a55b0e571a594f0d14b4c5bf11ad4ffbca5b0ec75ec59",
        ] {
            let hex: String = Sha256::digest(source).iter().map(|b| format!("{b:02x}")).collect();
            assert_eq!(hex, sha, "{path} changed: re-audit it against PATCHES.md");
        }
    }

    /// The name is bracketed in the URL, and a TLS stack refuses it that way, so
    /// `pulsar+ssl://[v6]:6651` could never connect.
    #[test]
    fn an_ipv6_host_gives_tls_a_name_without_brackets() {
        let name = |raw: &str| pulsar::tls_server_name(&Url::parse(raw).unwrap()).unwrap();
        assert_eq!(
            name("pulsar+ssl://[2606:4700::1111]:6651"),
            "2606:4700::1111"
        );
        assert_eq!(name("pulsar+ssl://broker.example:6651"), "broker.example");
        assert_eq!(name("pulsar+ssl://203.0.113.9:6651"), "203.0.113.9");
    }

    /// A broker a lookup named may be dialled through the service address only over TLS, never
    /// for the service address itself and never through a proxy; and only a failure that came
    /// before any broker answered gives way to that route.
    #[test]
    fn only_an_unreached_tls_broker_is_tried_through_the_service_address() {
        use pulsar::error::ConnectionError as E;
        let url = |raw: &str| Url::parse(raw).unwrap();
        let service = url("pulsar+ssl://pc-1.example.invalid:6651");
        let broker = url("pulsar+ssl://pb1-pc-1.example.invalid:6651");
        let plain = url("pulsar://pc-1.example.invalid:6650");
        let candidate = |to: &Url, proxy: Option<&str>, route: Option<&Url>| {
            pulsar::sni_route_candidate(to, proxy, route).is_some()
        };
        assert!(candidate(&broker, None, Some(&service)));
        assert!(!candidate(&service, None, Some(&service)), "the service address itself");
        assert!(
            !candidate(&broker, Some("pulsar+ssl://pb1:6651"), Some(&service)),
            "through a proxy"
        );
        assert!(
            !candidate(&url("pulsar://pb1-pc-1.example.invalid:6650"), None, Some(&plain)),
            "plaintext"
        );
        assert!(
            !candidate(&url("pulsar://pb1-pc-1.example.invalid:6650"), None, Some(&service)),
            "a plaintext broker"
        );
        assert!(!candidate(&broker, None, Some(&plain)), "a plaintext service address");
        assert!(!candidate(&broker, None, None), "no service address");

        // Nobody answered: the handshake was cut, the name did not resolve, the address refused
        // or timed out, the connection dropped.
        let cut = E::Tls(
            native_tls::Certificate::from_pem(b"not a certificate")
                .err()
                .expect("not a certificate"),
        );
        for error in [
            cut,
            E::NotFound,
            E::Io(std::io::ErrorKind::ConnectionRefused.into()),
            E::Io(std::io::ErrorKind::TimedOut.into()),
            E::Disconnected,
        ] {
            assert!(pulsar::unreachable_before_broker(&error), "{error:?}");
        }
        // A broker answered, or Penguin refused: that answer stands.
        for error in [
            E::PulsarError(Some(proto::ServerError::AuthenticationError), None),
            E::GuardRefused(pulsar::GuardRefusal {
                reason: "refused".to_string(),
                untrusted_host: None,
            }),
            E::FrameTooLarge { limit: 1 },
            E::UnexpectedResponse("no".to_string()),
        ] {
            assert!(!pulsar::unreachable_before_broker(&error), "{error:?}");
        }
    }

    /// The client logs messages at trace level; no credential or body may print.
    #[test]
    fn no_message_debug_shows_a_credential_or_a_body() {
        let secret = TOKEN.to_string();
        let auth = proto::AuthData {
            auth_method_name: Some("token".to_string()),
            auth_data: Some(secret.clone().into_bytes()),
        };
        let connect = proto::CommandConnect {
            auth_data: Some(secret.clone().into_bytes()),
            original_auth_data: Some(secret.clone()),
            ..Default::default()
        };
        let lookup = proto::CommandLookupTopic {
            original_auth_data: Some(secret.clone()),
            ..Default::default()
        };
        let metadata = proto::CommandPartitionedTopicMetadata {
            original_auth_data: Some(secret.clone()),
            ..Default::default()
        };
        let response = proto::CommandAuthResponse {
            response: Some(auth.clone()),
            ..Default::default()
        };
        let challenge = proto::CommandAuthChallenge {
            challenge: Some(auth.clone()),
            ..Default::default()
        };
        let message = pulsar::message::Message {
            command: BaseCommand {
                connect: Some(connect.clone()),
                auth_response: Some(response.clone()),
                auth_challenge: Some(challenge.clone()),
                lookup_topic: Some(lookup.clone()),
                partition_metadata: Some(metadata.clone()),
                ..Default::default()
            },
            payload: Some(pulsar::message::Payload {
                metadata: proto::MessageMetadata {
                    properties: vec![proto::KeyValue {
                        key: "k".to_string(),
                        value: secret.clone(),
                    }],
                    ..Default::default()
                },
                data: secret.clone().into_bytes(),
            }),
        };
        // Raw bytes print as a decimal list, so look for those as well as the text.
        let as_bytes = format!("{:?}", secret.as_bytes());
        let inner = &as_bytes[1..as_bytes.len() - 1];
        for text in [
            format!("{connect:?}"),
            format!("{auth:?}"),
            format!("{lookup:?}"),
            format!("{metadata:?}"),
            format!("{response:?}"),
            format!("{challenge:?}"),
            format!("{:?}", message.command),
            format!("{message:?}"),
            format!("{message:#?}"),
        ] {
            assert!(!text.contains(&secret), "{text}");
            assert!(!text.contains(inner), "{text}");
        }
        assert!(format!("{connect:?}").contains("<redacted>"));
        assert!(
            format!("{connect:?}").contains("client_version"),
            "the rest stays readable"
        );
        let basic = pulsar::authentication::basic::BasicAuthentication::new("ann", "hunter2");
        assert!(!format!("{basic:?}").contains("hunter2"));
    }

    fn frame(command: &BaseCommand) -> Vec<u8> {
        use prost::Message as _;
        let body = command.encode_to_vec();
        let mut out = ((body.len() + 4) as u32).to_be_bytes().to_vec();
        out.extend_from_slice(&(body.len() as u32).to_be_bytes());
        out.extend_from_slice(&body);
        out
    }

    /// A broker that answers the handshake with `answer`, once.
    async fn broker_answering(answer: Vec<u8>) -> (String, tokio::task::JoinHandle<()>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("pulsar://{}", listener.local_addr().unwrap());
        let served = tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let answer = answer.clone();
                tokio::spawn(async move {
                    let mut size = [0u8; 4];
                    if stream.read_exact(&mut size).await.is_err() {
                        return;
                    }
                    let mut connect = vec![0; u32::from_be_bytes(size) as usize];
                    let _ = stream.read_exact(&mut connect).await;
                    let _ = stream.write_all(&answer).await;
                    // Held open: only the client may end it.
                    let _ = stream.read_to_end(&mut Vec::new()).await;
                });
            }
        });
        (url, served)
    }

    fn config(url: String) -> BinaryClientConfig {
        BinaryClientConfig {
            broker_url: url,
            auth_type: "none".to_string(),
            token: None,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 3_000,
        }
    }

    /// Without the cap the client would buffer whatever length a frame declared, up to 4 GiB,
    /// before a byte of it arrived.
    #[tokio::test]
    async fn a_huge_frame_in_the_handshake_is_refused_on_its_length_alone() {
        let (url, _broker) = broker_answering(u32::MAX.to_be_bytes().to_vec()).await;
        let refused = client(&config(url.clone())).await.err().expect("refused");
        assert!(matches!(refused, BinaryError::Connect(_)), "{refused:?}");
        // The reason underneath is the cap, not a lost socket.
        let raw = Pulsar::builder(url, TokioExecutor)
            .with_limits(SEND_LIMITS)
            .build()
            .await
            .err()
            .expect("refused");
        assert!(format!("{raw:?}").contains("FrameTooLarge"), "{raw:?}");
    }

    /// The partition count is the broker's number: above the cap, no name is built.
    #[tokio::test]
    async fn a_partition_count_above_the_cap_is_refused() {
        let connected = BaseCommand {
            r#type: Type::Connected as i32,
            connected: Some(proto::CommandConnected {
                server_version: "fake".to_string(),
                protocol_version: Some(12),
                ..Default::default()
            }),
            ..Default::default()
        };
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("pulsar://{}", listener.local_addr().unwrap());
        tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            loop {
                let Ok(size) = stream.read_u32().await else {
                    return;
                };
                let mut buffer = vec![0; size as usize];
                if stream.read_exact(&mut buffer).await.is_err() {
                    return;
                }
                let length = u32::from_be_bytes(buffer[..4].try_into().unwrap()) as usize;
                let command =
                    <BaseCommand as prost::Message>::decode(&buffer[4..4 + length]).unwrap();
                let reply = if command.connect.is_some() {
                    connected.clone()
                } else if let Some(asked) = command.partition_metadata {
                    BaseCommand {
                        r#type: Type::PartitionedMetadataResponse as i32,
                        partition_metadata_response: Some(proto::CommandPartitionedTopicMetadataResponse {
                            partitions: Some(SEND_LIMITS.max_partitions + 1),
                            request_id: asked.request_id,
                            response: Some(
                                proto::command_partitioned_topic_metadata_response::LookupType::Success
                                    as i32,
                            ),
                            ..Default::default()
                        }),
                        ..Default::default()
                    }
                } else {
                    continue;
                };
                if stream.write_all(&frame(&reply)).await.is_err() {
                    return;
                }
            }
        });
        let pulsar = client(&config(url)).await.unwrap();
        let refused = pulsar
            .lookup_partitioned_topic("persistent://t/ns/orders")
            .await
            .unwrap_err();
        assert!(
            matches!(
                refused,
                PulsarError::ServiceDiscovery(pulsar::error::ServiceDiscoveryError::TooManyPartitions {
                    limit
                }) if limit == SEND_LIMITS.max_partitions
            ),
            "{refused:?}"
        );
        assert!(matches!(
            classify_service_discovery_error(
                pulsar::error::ServiceDiscoveryError::TooManyPartitions { limit: 1024 },
                false
            ),
            BinaryError::Produce(_)
        ));
    }

    /// A topic with one partition is sent to through its only partition (`…-partition-0`), and the broker's receipt
    /// names partition -1 there. The send must still record partition 0: without it nothing can be matched to the
    /// partition's cursors or to a dead-letter copy (PATCHES.md, "The partition of a one-partition topic").
    #[tokio::test]
    async fn a_single_partition_topic_records_partition_zero() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("pulsar://{}", listener.local_addr().unwrap());
        let served = url.clone();
        tokio::spawn(async move {
            while let Ok((mut stream, _)) = listener.accept().await {
                let served = served.clone();
                tokio::spawn(async move {
                    loop {
                        let Ok(size) = stream.read_u32().await else { return };
                        let mut buffer = vec![0; size as usize];
                        if stream.read_exact(&mut buffer).await.is_err() {
                            return;
                        }
                        let length = u32::from_be_bytes(buffer[..4].try_into().unwrap()) as usize;
                        let command = <BaseCommand as prost::Message>::decode(&buffer[4..4 + length]).unwrap();
                        let reply = if command.connect.is_some() {
                            BaseCommand {
                                r#type: Type::Connected as i32,
                                connected: Some(proto::CommandConnected {
                                    server_version: "fake".to_string(),
                                    protocol_version: Some(12),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            }
                        } else if let Some(asked) = command.partition_metadata {
                            BaseCommand {
                                r#type: Type::PartitionedMetadataResponse as i32,
                                partition_metadata_response: Some(proto::CommandPartitionedTopicMetadataResponse {
                                    partitions: Some(1),
                                    request_id: asked.request_id,
                                    response: Some(proto::command_partitioned_topic_metadata_response::LookupType::Success as i32),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            }
                        } else if let Some(asked) = command.lookup_topic {
                            BaseCommand {
                                r#type: Type::LookupResponse as i32,
                                lookup_topic_response: Some(proto::CommandLookupTopicResponse {
                                    broker_service_url: Some(served.clone()),
                                    response: Some(proto::command_lookup_topic_response::LookupType::Connect as i32),
                                    request_id: asked.request_id,
                                    authoritative: Some(true),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            }
                        } else if let Some(asked) = command.producer {
                            BaseCommand {
                                r#type: Type::ProducerSuccess as i32,
                                producer_success: Some(proto::CommandProducerSuccess {
                                    request_id: asked.request_id,
                                    producer_name: asked.producer_name.unwrap_or_default(),
                                    producer_ready: Some(true),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            }
                        } else if let Some(sent) = command.send {
                            BaseCommand {
                                r#type: Type::SendReceipt as i32,
                                send_receipt: Some(proto::CommandSendReceipt {
                                    producer_id: sent.producer_id,
                                    sequence_id: sent.sequence_id,
                                    // What a partition's own receipt says: not partitioned, as far as it knows.
                                    message_id: Some(proto::MessageIdData {
                                        ledger_id: 9,
                                        entry_id: 4,
                                        partition: Some(-1),
                                        ..Default::default()
                                    }),
                                    ..Default::default()
                                }),
                                ..Default::default()
                            }
                        } else if let Some(closing) = command.close_producer {
                            BaseCommand {
                                r#type: Type::Success as i32,
                                success: Some(proto::CommandSuccess { request_id: closing.request_id, ..Default::default() }),
                                ..Default::default()
                            }
                        } else {
                            continue;
                        };
                        if stream.write_all(&frame(&reply)).await.is_err() {
                            return;
                        }
                    }
                });
            }
        });
        let receipt = produce_one_with_key_receipt(&config(url), "persistent://t/ns/orders", b"{}".to_vec(), Vec::new(), None)
            .await
            .unwrap();
        assert!(receipt.message_id.starts_with("ledger=9;entry=4;"), "{}", receipt.message_id);
        assert_eq!(receipt.partition, Some(0), "the one partition is partition 0");
    }

    /// Refused before any socket opened: nothing was sent, whatever the stage.
    #[test]
    fn a_guard_refusal_is_never_an_unknown_outcome() {
        let refused = || {
            ConnectionError::GuardRefused(GuardRefusal {
                reason: "a token is only sent over an encrypted broker address".into(),
                untrusted_host: None,
            })
        };
        assert!(matches!(
            classify_connection_error(refused(), true),
            BinaryError::Connect(_)
        ));
        assert!(matches!(
            classify_connection_error(refused(), false),
            BinaryError::Connect(_)
        ));
        // A frame above the cap after a send was queued may have followed its receipt.
        assert!(matches!(
            classify_connection_error(ConnectionError::FrameTooLarge { limit: 9 }, true),
            BinaryError::UnknownOutcome(_)
        ));
        assert!(matches!(
            classify_connection_error(ConnectionError::FrameTooLarge { limit: 9 }, false),
            BinaryError::Connect(_)
        ));
    }
}
