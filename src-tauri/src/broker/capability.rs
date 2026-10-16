//! Capability discovery — measures what a broker actually allows.
//!
//! Most fields here are observed per-connection, never configured — in
//! particular `can_write` would be what the server permits; `read_only` (on the
//! connection) is what the user permits, and collapsing the two removes the
//! only real write guard we have. In D0, `can_write` is deliberately not
//! measured because discovery never performs a real write probe. Five fields
//! are the exception: `can_peek`,
//! `peek_requires_subscription`, `peek_on_partitioned_allowed`,
//! `web_socket_enabled`, and `batch_frame_seen` are currently constants,
//! measured once against local Pulsar 4.2.4 and baked in rather than probed
//! per connection (see the note at each assignment below, and the mirrored
//! doc comment on `CapabilitySnapshot` in
//! `packages/broker-contracts/src/capability.ts`). That's fine for now —
//! nothing renders them yet — but Phase B must probe them per-connection
//! before treating them as measurements; don't read the struct's presence
//! as proof they already are.
//!
//! Producer permission is intentionally unmeasured in D0. A successful
//! binary handshake only proves transport reachability; it does not prove
//! authorization to create a Producer or send. Therefore `can_produce` and
//! `can_produce_probed` both remain false, with an explicit warning.
//!
//! ## Write capability: not measured in D0 (Stage 0 Task 2)
//!
//! Earlier revisions of this module (Task 14's `probe_write`) learned
//! `can_write` by PUTting a `broker-probe-write-<pid>-<ts>` topic into
//! existence and DELETEing it back out — a real write against the broker,
//! unconditionally, including on a `read_only` connection. Against local
//! Pulsar (unauthenticated, accepts every write — spec V-E8) that "worked"
//! and nothing ever flagged it; against a super-admin-scoped credential
//! pointed at someone's QAT cluster, it would genuinely create and delete a
//! topic there. The product spec forbids this three separate ways: B-07 (no
//! topic create/delete), §11.9 (auto-creation strictly forbidden), and
//! §14.3 (`connections.testObserve` must not create a Producer or Consumer,
//! let alone a topic).
//!
//! `probe_write` and its PUT/DELETE calls are gone — there are no write
//! verbs left in this file, under any `read_only` setting. The read-only admin
//! call `discover` already
//! makes (`list_clusters`). Regardless of whether that read succeeds or
//! returns `401`/`403`, it is not a write probe: a read denial does not
//! establish the broker's Producer/topic-write policy. D0 therefore always
//! reports `can_write: false`, `can_write_probed: false`, plus an explicit
//! warning. The UI must read this as "not measured", never as "cannot write".
//!
//! `WriteGuard`/`WritePermit` (`security.rs`) are kept even though this
//! removes their only call site — see the note at the top of `security.rs`
//! for why that is deliberate rather than silent dead code.
//!
//! Divergence from the brief's binary-reachability check: the brief probed
//! `:6650` with `binary::read_without_ack` against a scratch topic name.
//! Pulsar standalone defaults to `allowAutoTopicCreation=true`, so opening a
//! `Reader` on a topic that doesn't exist yet silently creates it — a broker
//! write, with no way to delete it back out (`Reader` has no admin handle).
//! That has the same defect as `probe_write` (a "read" that mutates the
//! broker even when `read_only` is set) plus a permanent scratch-topic leak.
//! Instead this measures reachability with a bare `Pulsar::builder(...).build()`
//! — the client's own connection handshake, which touches no topic at all —
//! giving the same V-C3 signal with zero side effects.

use crate::broker::adapters::pulsar::binary::{self, BinaryClientConfig};
use crate::broker::envelope::{map_reqwest_error, BrokerError, BrokerErrorCode, BrokerSource};
use crate::broker::ports::BrokerAdmin;
use crate::broker::security::EndpointGuard;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;

/// One probed endpoint. Mirrors `EndpointProbe` in @penguin/broker-contracts —
/// the connection detail drawer renders these rows.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct EndpointProbe {
    pub path: String,
    pub method: String,
    pub status: Option<u16>,
    pub ok: bool,
    pub latency_ms: Option<u64>,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum DiscoveryStatus {
    Unknown,
    Healthy,
    AdminOnly,
    BinaryOnly,
    BothFailed,
}

impl Default for DiscoveryStatus {
    fn default() -> Self {
        Self::Unknown
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CapabilitySnapshot {
    pub probed_at: i64,
    pub broker_version: Option<String>,
    pub clusters: Vec<String>,
    /// Keyed by logical operation name ("broker_version", "list_clusters", …).
    pub endpoints: HashMap<String, EndpointProbe>,
    /// Explicitly records whether the snapshot is complete or degraded. A
    /// snapshot with both transports failed is diagnostic evidence, not a
    /// fresh healthy/empty capability result.
    #[serde(default)]
    pub discovery_status: DiscoveryStatus,
    pub can_peek: bool,
    pub peek_requires_subscription: bool,
    pub peek_on_partitioned_allowed: bool,
    pub batch_frame_seen: bool,
    pub binary_protocol_reachable: bool,
    pub web_socket_enabled: bool,
    /// Producer authorization is a separate fact from binary handshake
    /// reachability. D0 never creates a Producer or sends a message, so this
    /// remains false and unmeasured even when the handshake succeeds.
    pub can_produce: bool,
    #[serde(default)]
    pub can_produce_probed: bool,
    pub can_write: bool,
    /// Always false in D0 because this stage never attempts an actual write.
    /// A `list_clusters` success or `401`/`403` is not a Producer/topic-write
    /// measurement.
    /// Mirrored in `packages/broker-contracts/src/capability.ts`.
    pub can_write_probed: bool,
    pub has_metrics: bool,
    pub warnings: Vec<String>,
    /// The seven runtime keys Phase 1 needs (spec §6.1), read with this probe
    /// and on reconnect, never per refresh. `None` on snapshots written
    /// before Phase 1.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub broker_settings: Option<
        crate::broker::observe::ObserveValue<
            crate::broker::runtime_settings::BrokerRuntimeSettings,
        >,
    >,
    pub source: BrokerSource,
}

/// Infers `can_write`/`can_write_probed` from the read-only admin call
/// `discover` already made (`list_clusters`), instead of attempting an
/// actual write. Pure and synchronous on purpose — unit-testable without a
/// live broker. See the module doc for why this replaced Task 14's
/// `probe_write`.
fn unmeasured_write_capability(
    _clusters_result: &Result<Vec<String>, BrokerError>,
) -> (bool, bool, Option<String>) {
    (
        false,
        false,
        Some("can_write was not measured: D0 never performs a real write probe.".to_string()),
    )
}

fn broker_error_classification(error: &BrokerError) -> &'static str {
    match error.code {
        BrokerErrorCode::AuthenticationFailed => "Auth",
        BrokerErrorCode::Forbidden => "Forbidden",
        BrokerErrorCode::NotFound => "NotFound",
        BrokerErrorCode::NotSupportedHere => "NotSupported",
        BrokerErrorCode::Conflict => "Conflict",
        BrokerErrorCode::RateLimited => "RateLimited",
        BrokerErrorCode::SchemaIncompatible => "SchemaIncompatible",
        BrokerErrorCode::SourceUnavailable => "SourceUnavailable",
        BrokerErrorCode::Timeout => "Timeout",
        BrokerErrorCode::TlsError => "TLS",
        BrokerErrorCode::MalformedResponse => "MalformedResponse",
        BrokerErrorCode::ReadOnlyBlocked => "ReadOnlyBlocked",
    }
}

fn discovery_status(endpoints: &HashMap<String, EndpointProbe>) -> DiscoveryStatus {
    let admin_ok = ["broker_version", "list_clusters"]
        .into_iter()
        .all(|name| endpoints.get(name).is_some_and(|endpoint| endpoint.ok));
    let binary_ok = endpoints
        .get("binary_protocol")
        .is_some_and(|endpoint| endpoint.ok);
    match (admin_ok, binary_ok) {
        (true, true) => DiscoveryStatus::Healthy,
        (true, false) => DiscoveryStatus::AdminOnly,
        (false, true) => DiscoveryStatus::BinaryOnly,
        (false, false) => DiscoveryStatus::BothFailed,
    }
}

fn validate_admin_auth_transport(admin_url: &str, auth_type: &str) -> Result<(), BrokerError> {
    if auth_type != "jwt" {
        return Ok(());
    }
    let url = url::Url::parse(admin_url).map_err(|_| BrokerError {
        code: BrokerErrorCode::TlsError,
        message: "Admin URL is invalid for JWT authentication".to_string(),
        retryable: false,
    })?;
    if url.scheme() == "https" {
        return Ok(());
    }
    // The plaintext exception is deliberately literal-IP-only. Do not let a
    // hostname such as `localhost` or a wildcard bind silently widen the
    // exception through resolver configuration.
    // `url::Url` normalizes `127.0.0.1.` to an IPv4 host, so inspect the raw
    // authority as well. A DNS-style trailing dot must not enter the literal
    // loopback exception merely because the parser canonicalized it.
    let has_trailing_dot = raw_authority_host_has_trailing_dot(admin_url);
    let loopback = !has_trailing_dot
        && url.host().is_some_and(|host| match host {
            url::Host::Ipv4(ip) => ip.is_loopback(),
            url::Host::Ipv6(ip) => ip.is_loopback(),
            url::Host::Domain(_) => false,
        });
    if url.scheme() == "http" && loopback {
        return Ok(());
    }
    Err(BrokerError {
        code: BrokerErrorCode::TlsError,
        message: "JWT authentication requires HTTPS Admin REST outside loopback".to_string(),
        retryable: false,
    })
}

fn raw_authority_host_has_trailing_dot(raw_url: &str) -> bool {
    let Some((_, after_scheme)) = raw_url.split_once("://") else {
        return false;
    };
    let authority = after_scheme
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default();
    let host_port = authority
        .rsplit_once('@')
        .map_or(authority, |(_, value)| value);
    if host_port.starts_with('[') {
        return false;
    }
    let host = host_port
        .rsplit_once(':')
        .map_or(host_port, |(value, port)| {
            if port.chars().all(|character| character.is_ascii_digit()) {
                value
            } else {
                host_port
            }
        });
    host.ends_with('.')
}

fn admin_token_for_auth(auth_type: &str, token: Option<String>) -> Option<String> {
    (auth_type == "jwt").then_some(token).flatten()
}

pub async fn discover(
    admin_url: &str,
    broker_url: &str,
    timeout_ms: u64,
    tls_verify: bool,
    token: Option<String>,
    // Retained for signature stability and because it remains a meaningful
    // property of the connection (Stage C's send path still reads it via
    // `WriteGuard`). No longer read here: `discover` performs no write under
    // any value of this flag, so there is nothing left for it to gate. See
    // the module doc.
    _read_only: bool,
) -> Result<CapabilitySnapshot, BrokerError> {
    discover_with_config(
        admin_url, broker_url, timeout_ms, tls_verify, "none", token, None, _read_only,
    )
    .await
}

/// Unpooled discovery for callers without a stored connection (tests).
/// Stored connections use the pooled variant.
#[allow(clippy::too_many_arguments)]
pub async fn discover_with_config(
    admin_url: &str,
    broker_url: &str,
    timeout_ms: u64,
    tls_verify: bool,
    auth_type: &str,
    token: Option<String>,
    tls_ca_path: Option<&str>,
    _read_only: bool,
) -> Result<CapabilitySnapshot, BrokerError> {
    discover_with_config_pooled(
        None,
        admin_url,
        broker_url,
        timeout_ms,
        tls_verify,
        auth_type,
        token,
        tls_ca_path,
        _read_only,
    )
    .await
}

/// Full connection-aware capability discovery. Admin REST and binary
/// protocol are measured independently: a successful Admin read never
/// implies that Producer auth/TLS is configured or reachable.
#[allow(clippy::too_many_arguments)]
pub async fn discover_with_config_pooled(
    pool: Option<std::sync::Arc<tokio::sync::Semaphore>>,
    admin_url: &str,
    broker_url: &str,
    timeout_ms: u64,
    tls_verify: bool,
    auth_type: &str,
    token: Option<String>,
    tls_ca_path: Option<&str>,
    // Retained because it remains a meaningful connection property for the
    // future Send guard. Discovery itself never writes under either value.
    _read_only: bool,
) -> Result<CapabilitySnapshot, BrokerError> {
    validate_admin_auth_transport(admin_url, auth_type)?;
    let mut warnings = Vec::new();
    let mut endpoints: HashMap<String, EndpointProbe> = HashMap::new();
    let mut broker_version = None;
    let mut clusters = Vec::new();
    let mut broker_settings = None;
    let mut clusters_result: Result<Vec<String>, BrokerError> = Err(BrokerError {
        code: BrokerErrorCode::SourceUnavailable,
        message: "Admin REST was not measured".to_string(),
        retryable: true,
    });

    // Admin REST and binary are independent observations. A version failure
    // must be recorded as an endpoint result, not returned before the binary
    // handshake is attempted; an environment can expose one path while the
    // other is unavailable (and that distinction is the whole point of the
    // capability panel).
    match crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest::new_with_ca(
        admin_url.to_string(),
        timeout_ms,
        tls_verify,
        admin_token_for_auth(auth_type, token.clone()),
        tls_ca_path,
    )
    .map(|admin| match &pool {
        Some(pool) => admin.with_pool(pool.clone()),
        None => admin,
    }) {
        Err(error) => {
            let reason = broker_error_classification(&error).to_string();
            warnings.push(format!("Admin REST client unavailable: {reason}"));
            for (name, path) in [
                ("broker_version", "/admin/v2/brokers/version"),
                ("list_clusters", "/admin/v2/clusters"),
            ] {
                endpoints.insert(
                    name.to_string(),
                    EndpointProbe {
                        path: path.to_string(),
                        method: "GET".to_string(),
                        status: None,
                        ok: false,
                        latency_ms: None,
                        reason: Some(reason.clone()),
                    },
                );
            }
        }
        Ok(admin) => {
            let version_started = std::time::Instant::now();
            match admin.broker_version().await {
                Ok(version) => {
                    broker_version = Some(version);
                    endpoints.insert(
                        "broker_version".to_string(),
                        EndpointProbe {
                            path: "/admin/v2/brokers/version".to_string(),
                            method: "GET".to_string(),
                            status: Some(200),
                            ok: true,
                            latency_ms: Some(version_started.elapsed().as_millis() as u64),
                            reason: None,
                        },
                    );
                }
                Err(error) => {
                    let reason = broker_error_classification(&error).to_string();
                    warnings.push(format!("broker_version failed: {reason}"));
                    endpoints.insert(
                        "broker_version".to_string(),
                        EndpointProbe {
                            path: "/admin/v2/brokers/version".to_string(),
                            method: "GET".to_string(),
                            status: None,
                            ok: false,
                            latency_ms: Some(version_started.elapsed().as_millis() as u64),
                            reason: Some(reason),
                        },
                    );
                }
            }

            let clusters_started = std::time::Instant::now();
            clusters_result = admin.list_clusters().await;
            let clusters_latency = clusters_started.elapsed().as_millis() as u64;
            if let Ok(found) = &clusters_result {
                clusters = found.clone();
            } else if let Err(error) = &clusters_result {
                let reason = broker_error_classification(error).to_string();
                warnings.push(format!("list_clusters failed: {reason}"));
            }
            endpoints.insert(
                "list_clusters".to_string(),
                EndpointProbe {
                    path: "/admin/v2/clusters".to_string(),
                    method: "GET".to_string(),
                    status: clusters_result.as_ref().ok().map(|_| 200),
                    ok: clusters_result.is_ok(),
                    latency_ms: Some(clusters_latency),
                    reason: clusters_result
                        .as_ref()
                        .err()
                        .map(|e| broker_error_classification(e).to_string()),
                },
            );
            broker_settings = Some(crate::broker::runtime_settings::settings_observation(
                admin.get_broker_runtime_settings().await,
            ));
        }
    }

    // Reachability of the binary protocol uses the same configured client as
    // the future Producer path. It is a connection handshake only: no topic,
    // Producer, Reader or Consumer is constructed by this probe.
    let binary_config = BinaryClientConfig {
        broker_url: broker_url.to_string(),
        auth_type: auth_type.to_string(),
        token: if auth_type == "jwt" {
            token.clone()
        } else {
            None
        },
        tls_verify,
        tls_ca_path: tls_ca_path.map(str::to_string),
        timeout_ms,
    };
    let binary_started = std::time::Instant::now();
    let binary_result = binary::probe(&binary_config).await;
    let binary_protocol_reachable = binary_result.is_ok();
    endpoints.insert(
        "binary_protocol".to_string(),
        EndpointProbe {
            path: "pulsar-binary".to_string(),
            method: "CONNECT".to_string(),
            status: None,
            ok: binary_protocol_reachable,
            latency_ms: Some(binary_started.elapsed().as_millis() as u64),
            reason: binary_result
                .as_ref()
                .err()
                .map(|error| error.classification().to_string()),
        },
    );
    if let Err(error) = &binary_result {
        warnings.push(format!(
            "binary protocol probe failed ({}); Producer operations are unavailable",
            error.classification()
        ));
    }
    warnings.push(
        "Producer permission was not measured; binary handshake reachability is not Producer authorization."
            .to_string(),
    );

    // No write is ever attempted here (Stage 0 Task 2 — see module doc).
    // `can_write` remains unmeasured because `list_clusters` is read-only.
    let (can_write, can_write_probed, write_warning) =
        unmeasured_write_capability(&clusters_result);
    if let Some(w) = write_warning {
        warnings.push(w);
    }

    let metrics_url = format!("{}/metrics/", admin_url.trim_end_matches('/'));
    let metrics_started = std::time::Instant::now();
    let metrics_probe = match build_client(timeout_ms, tls_verify, tls_ca_path) {
        Ok(client) => match EndpointGuard::new(admin_url).and_then(|g| g.check(&metrics_url)) {
            Ok(()) => match client.get(&metrics_url).send().await {
                Ok(response) => {
                    let status = response.status();
                    (
                        status.is_success(),
                        Some(status.as_u16()),
                        (!status.is_success()).then(|| format!("HTTP {status}")),
                    )
                }
                Err(error) => (false, None, Some(error.to_string())),
            },
            Err(error) => (false, None, Some(error.message)),
        },
        Err(error) => (false, None, Some(error.message)),
    };
    let has_metrics = metrics_probe.0;
    endpoints.insert(
        "metrics".to_string(),
        EndpointProbe {
            path: metrics_url,
            method: "GET".to_string(),
            status: metrics_probe.1,
            ok: metrics_probe.0,
            latency_ms: Some(metrics_started.elapsed().as_millis() as u64),
            reason: metrics_probe.2,
        },
    );

    let discovery_status = discovery_status(&endpoints);
    Ok(CapabilitySnapshot {
        probed_at: now_ms(),
        broker_version,
        clusters,
        endpoints,
        discovery_status,
        can_peek: true, // V-B1 — constant: measured once against local Pulsar 4.2.4, not probed per connection
        peek_requires_subscription: true, // V-B3 — constant for Pulsar's Admin REST; measured once against 4.2.4, not probed per connection
        peek_on_partitioned_allowed: false, // V-B4 — 405 on 4.2.4; constant, measured once, not probed per connection
        batch_frame_seen: false, // V-B5 — constant until Phase B actually probes for a batch frame; not yet measured per connection
        binary_protocol_reachable,
        web_socket_enabled: false, // V-C1 — informational; not a code path; constant, measured once against 4.2.4, not probed per connection
        can_produce: false, // V-E5 — no Producer is created in D0, so authorization is not measured
        can_produce_probed: false,
        can_write,
        can_write_probed,
        has_metrics,
        warnings,
        broker_settings,
        source: BrokerSource::AdminRest,
    })
}

fn build_client(
    timeout_ms: u64,
    tls_verify: bool,
    tls_ca_path: Option<&str>,
) -> Result<reqwest::Client, BrokerError> {
    let mut builder = reqwest::Client::builder()
        .timeout(std::time::Duration::from_millis(timeout_ms))
        .danger_accept_invalid_certs(!tls_verify)
        // Same reasoning as `PulsarAdminRest::new`: never follow a redirect
        // the endpoint guard never saw.
        .redirect(reqwest::redirect::Policy::none());
    if let Some(path) = tls_ca_path {
        let pem = std::fs::read(path).map_err(|_| BrokerError {
            code: BrokerErrorCode::TlsError,
            message: "configured CA could not be loaded".to_string(),
            retryable: false,
        })?;
        let certificate = reqwest::Certificate::from_pem(&pem).map_err(|_| BrokerError {
            code: BrokerErrorCode::TlsError,
            message: "configured CA is not valid PEM".to_string(),
            retryable: false,
        })?;
        builder = builder.add_root_certificate(certificate);
    }
    builder.build().map_err(|e| map_reqwest_error(&e))
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn err(code: BrokerErrorCode) -> BrokerError {
        BrokerError {
            code,
            message: "boom".to_string(),
            retryable: false,
        }
    }

    #[test]
    fn a_401_on_the_read_probe_is_not_a_write_measurement() {
        let (can_write, probed, warning) =
            unmeasured_write_capability(&Err(err(BrokerErrorCode::AuthenticationFailed)));
        assert!(!can_write);
        assert!(!probed, "D0 does not perform a real write probe");
        assert!(warning.is_some(), "401 must remain explicitly unmeasured");
    }

    #[test]
    fn a_403_on_the_read_probe_is_not_a_write_measurement() {
        let (can_write, probed, warning) =
            unmeasured_write_capability(&Err(err(BrokerErrorCode::Forbidden)));
        assert!(!can_write);
        assert!(!probed, "D0 does not perform a real write probe");
        assert!(warning.is_some(), "403 must remain explicitly unmeasured");
    }

    #[test]
    fn a_successful_read_is_not_evidence_of_write_capability() {
        let (can_write, probed, warning) =
            unmeasured_write_capability(&Ok(vec!["standalone".to_string()]));
        assert!(
            !can_write,
            "can_write must default to false absent an actual write attempt"
        );
        assert!(
            !probed,
            "a successful read must NOT be reported as a write measurement"
        );
        let warning = warning.expect("the UI must be told this is unmeasured, not silently false");
        assert!(
            warning.to_lowercase().contains("not probed")
                || warning.to_lowercase().contains("not measured")
        );
    }

    #[test]
    fn a_read_failure_for_an_unrelated_reason_is_also_not_measured() {
        let (can_write, probed, warning) =
            unmeasured_write_capability(&Err(err(BrokerErrorCode::Timeout)));
        assert!(!can_write);
        assert!(!probed, "D0 never performs a real write probe");
        // The machine-readable guarantee is `probed == false`, asserted above.
        // This only checks a warning accompanies it, deliberately WITHOUT
        // matching on the wording.
        //
        // A substring assertion was tried here and rejected: the warning ends
        // with `so this is "not measured", not "measured as unwritable"`, so
        // a check for `contains("not measured")` passes even when the opening
        // claim is mutated to the opposite meaning. That is the same defect
        // this module exists to prevent — a test that looks like a guard and
        // matches something incidental. The flag is the contract; the prose
        // is for a human, and pinning prose here would give false confidence.
        //
        // `discover` adds a separate static classification warning for the
        // failed list_clusters call; raw server detail is intentionally not
        // carried into the capability DTO.
        assert!(warning.is_some(), "an inconclusive probe must warn");
    }

    #[test]
    fn remote_plaintext_admin_is_rejected_for_jwt_but_loopback_fixture_is_allowed() {
        let error = validate_admin_auth_transport("http://broker.example:8080", "jwt")
            .expect_err("a JWT must not be sent to a remote plaintext Admin endpoint");
        assert_eq!(error.code, BrokerErrorCode::TlsError);
        assert!(validate_admin_auth_transport("http://127.0.0.1:8081", "jwt").is_ok());
        assert!(validate_admin_auth_transport("http://[::1]:8081", "jwt").is_ok());
        assert!(validate_admin_auth_transport("https://broker.example:8443", "jwt").is_ok());
        assert!(validate_admin_auth_transport("http://localhost:8081", "jwt").is_err());
        assert!(validate_admin_auth_transport("http://localhost.:8081", "jwt").is_err());
        assert!(validate_admin_auth_transport("http://127.0.0.1.:8081", "jwt").is_err());
        assert!(validate_admin_auth_transport("http://[::ffff:127.0.0.1]:8081", "jwt").is_err());
    }

    #[test]
    fn non_jwt_discovery_never_forwards_a_stale_token_to_admin() {
        assert_eq!(
            admin_token_for_auth("none", Some("stale".to_string())),
            None
        );
        assert_eq!(
            admin_token_for_auth("jwt", Some("current".to_string())),
            Some("current".to_string())
        );
    }

    // The B-07/§11.9/§14.3 compile-level guard ("no HTTP PUT or DELETE call
    // left in this file, under a reqwest-style builder") is intentionally
    // NOT a Rust test embedded here: writing the checked-for call syntax as
    // a string literal would make this file match its own grep, defeating
    // the point. It is instead a plain shell check, run as part of
    // verification and pasted into the task report — see the report for the
    // exact command and its output, which must be zero.
}
