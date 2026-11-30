//! Pulsar Admin REST transport. Handles topology, stats and schema reads.
//!
//! It deliberately does NOT produce — Admin REST answers a produce request
//! with 405 (spec V-E5) — and its peek cannot serve as an event stream
//! either. Both of those live on the binary transport in `binary.rs`.
//!
//! `BrokerAdmin` is a read-only trait, so this adapter never touches
//! `WriteGuard`/`WritePermit` (see `security.rs`) — there is nothing here to
//! authorize.

use crate::broker::envelope::{
    is_success, map_http_error, map_reqwest_error, BrokerError, BrokerErrorCode,
};
use crate::broker::observe::{
    effective_admin_timeout_ms, AdminHttpMethod, AdminRequest, ADMIN_RESPONSE_BODY_LIMIT_BYTES,
};
#[cfg(test)]
use crate::broker::ports::encode_rest_path_segment;
use crate::broker::ports::{BrokerAdmin, EntryResponse, PartitionedStatsMode, TopicRef};
use crate::broker::security::{redact, EndpointGuard};
#[cfg(test)]
use crate::broker::stats::TOPIC_STATS_REQUEST_SCOPE;

pub struct PulsarAdminRest {
    client: reqwest::Client,
    /// The same client with no connection reuse: each request a new TCP connection, so a load balancer in front
    /// of several brokers spreads them (the merged `broker-stats/topics` read).
    fresh: reqwest::Client,
    base: String,
    token: Option<String>,
    guard: EndpointGuard,
    response_body_limit_bytes: u64,
    pool: Option<std::sync::Arc<tokio::sync::Semaphore>>,
}

/// Generous upper bound on an Admin REST response body. Pulsar's admin
/// endpoints return topology lists and per-topic stats JSON; even a large
/// production cluster's `/stats` payload or a tenant/namespace/topic listing
/// stays in the low megabytes. 16 MiB leaves comfortable headroom above any
/// real response while still bounding how much memory a misbehaving or
/// compromised broker — or an enormous `/stats` call — can force this
/// process to buffer.
// Kept as a private alias for the existing adapter test fixture. The runtime
// budget is owned by the B0 operation registry and read from each request's
// registered spec.
#[cfg(test)]
const MAX_RESPONSE_BYTES: u64 = ADMIN_RESPONSE_BODY_LIMIT_BYTES;

/// Manual `Debug`: the derived form would print `token` verbatim. Bearer
/// tokens must never appear in a `Debug` dump, a log line, or an error
/// message — this is the one place a `derive` would have silently defeated
/// that.
impl std::fmt::Debug for PulsarAdminRest {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("PulsarAdminRest")
            .field("base", &self.base)
            .field("token", &self.token.as_ref().map(|_| "***"))
            .field("guard", &self.guard)
            .finish()
    }
}

impl PulsarAdminRest {
    /// `tls_verify: false` maps to `danger_accept_invalid_certs(true)`. There
    /// is no `Default` for this type and no fallback value for the
    /// parameter, so a caller can only reach the insecure path by passing
    /// `false` explicitly — never by omission.
    pub fn new(
        admin_url: String,
        timeout_ms: u64,
        tls_verify: bool,
        token: Option<String>,
    ) -> Result<Self, BrokerError> {
        Self::new_with_ca(admin_url, timeout_ms, tls_verify, token, None)
    }

    /// Same client as `new`, with an optional PEM CA bundle for private
    /// Admin HTTPS endpoints. The path is trusted configuration; the PEM
    /// bytes never cross IPC and are never included in an error.
    pub fn new_with_ca(
        admin_url: String,
        timeout_ms: u64,
        tls_verify: bool,
        token: Option<String>,
        tls_ca_path: Option<&str>,
    ) -> Result<Self, BrokerError> {
        let parsed_base = url::Url::parse(&admin_url).map_err(|_| BrokerError {
            code: BrokerErrorCode::ReadOnlyBlocked,
            message: "Admin URL must be an absolute http(s) origin".to_string(),
            retryable: false,
        })?;
        if !matches!(parsed_base.scheme(), "http" | "https") || parsed_base.host_str().is_none() {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: "Admin URL must be an absolute http(s) origin".to_string(),
                retryable: false,
            });
        }
        if !parsed_base.path().is_empty() && parsed_base.path() != "/"
            || parsed_base.query().is_some()
            || parsed_base.fragment().is_some()
        {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: "Admin URL must not contain a path, query, or fragment".to_string(),
                retryable: false,
            });
        }
        let pem = match tls_ca_path {
            Some(path) => Some(std::fs::read(path).map_err(|_| BrokerError {
                code: BrokerErrorCode::TlsError,
                message: "configured CA could not be loaded".to_string(),
                retryable: false,
            })?),
            None => None,
        };
        let build = |reuse: bool| -> Result<reqwest::Client, BrokerError> {
        let mut builder = reqwest::Client::builder()
            .timeout(std::time::Duration::from_millis(
                effective_admin_timeout_ms(timeout_ms),
            ))
            .danger_accept_invalid_certs(!tls_verify)
            // Redirects are refused, never followed. `admin_url` is whatever
            // a user typed into a connection form — untrusted input — and
            // `EndpointGuard::check` only ever validates the URL this
            // adapter itself built. A `Location` header points somewhere the
            // guard never saw, which is exactly the SSRF shape the guard
            // exists to prevent. Do not re-enable redirects without giving
            // the guard a way to see and approve the target first.
            .redirect(reqwest::redirect::Policy::none());
        if let Some(pem) = &pem {
            let certificate = reqwest::Certificate::from_pem(pem).map_err(|_| BrokerError {
                code: BrokerErrorCode::TlsError,
                message: "configured CA is not valid PEM".to_string(),
                retryable: false,
            })?;
            builder = builder.add_root_certificate(certificate);
        }
        if !reuse {
            builder = builder.pool_max_idle_per_host(0);
        }
        builder.build().map_err(|e| map_reqwest_error(&e))
        };
        let client = build(true)?;
        let fresh = build(false)?;
        let guard = EndpointGuard::new(&admin_url)?;
        Ok(Self {
            client,
            fresh,
            base: admin_url.trim_end_matches('/').to_string(),
            token,
            guard,
            response_body_limit_bytes: ADMIN_RESPONSE_BODY_LIMIT_BYTES,
            pool: None,
        })
    }

    /// Shares the connection's Admin budget (`broker::admin_pool`). Every
    /// request holds one permit from before it is sent until its body has
    /// been read, so at most `ADMIN_MAX_IN_FLIGHT_PER_CONNECTION` requests
    /// for one connection are ever in flight.
    pub fn with_pool(mut self, pool: std::sync::Arc<tokio::sync::Semaphore>) -> Self {
        self.pool = Some(pool);
        self
    }

    pub(crate) async fn acquire_admin_permit(
        &self,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>, BrokerError> {
        self.acquire_admin_permit_within(std::time::Duration::from_millis(
            crate::broker::observe::ADMIN_OPERATION_TIMEOUT_MS,
        ))
        .await
    }

    pub(crate) async fn acquire_admin_permit_within(
        &self,
        wait: std::time::Duration,
    ) -> Result<Option<tokio::sync::OwnedSemaphorePermit>, BrokerError> {
        match &self.pool {
            None => Ok(None),
            Some(pool) => match tokio::time::timeout(wait, pool.clone().acquire_owned()).await {
                Ok(Ok(permit)) => Ok(Some(permit)),
                Ok(Err(_)) => Err(BrokerError {
                    code: BrokerErrorCode::SourceUnavailable,
                    message: "Admin request pool is closed".to_string(),
                    retryable: true,
                }),
                Err(_) => Err(BrokerError {
                    code: BrokerErrorCode::Timeout,
                    message: format!(
                        "No Admin request slot freed within {} ms (4 requests already in flight for this connection)",
                        wait.as_millis()
                    ),
                    retryable: true,
                }),
            },
        }
    }

    /// Read-only access for the sibling `admin_write` module, which owns the
    /// single PUT so this file keeps its "no write call" source-scan rule.
    pub(super) fn write_parts(&self) -> (&reqwest::Client, &str, Option<&str>, &EndpointGuard) {
        (&self.client, &self.base, self.token.as_deref(), &self.guard)
    }

    /// Whether the broker checks permissions at all (`authorizationEnabled`).
    /// Only that one key is kept; the rest of the runtime configuration,
    /// secrets among it, is dropped here. Superuser-only on a secured broker.
    pub(crate) async fn authorization_enabled(&self) -> Result<Option<bool>, BrokerError> {
        let raw: serde_json::Value = self
            .get_json(AdminRequest::broker_runtime_configuration()?)
            .await?;
        Ok(match raw.get("authorizationEnabled") {
            Some(serde_json::Value::Bool(value)) => Some(*value),
            Some(serde_json::Value::String(text)) => text.trim().parse().ok(),
            _ => None,
        })
    }

    /// A namespace's grants: role -> actions ("produce", "consume", ...).
    pub(crate) async fn namespace_permissions(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<std::collections::HashMap<String, Vec<String>>, BrokerError> {
        self.get_json(AdminRequest::namespace_permissions(tenant, namespace)?)
            .await
    }

    #[cfg(test)]
    fn with_test_response_body_limit(mut self, limit: u64) -> Self {
        self.response_body_limit_bytes = limit;
        self
    }

    /// Best-effort extraction of Pulsar's `{"reason": "..."}` error body
    /// shape. Used identically on every endpoint's error path, including
    /// `broker_version`'s — a non-JSON success body does not mean the error
    /// body is non-JSON too, so that endpoint gets no less scrutiny than the
    /// rest. The response is broker-controlled and untrusted, so redact any
    /// credential-shaped material before it reaches the public error envelope.
    fn extract_reason(body: &str) -> Option<String> {
        serde_json::from_str::<serde_json::Value>(body)
            .ok()
            .and_then(|v| v.get("reason").and_then(|r| r.as_str()).map(redact))
    }

    /// Sends a validated, registered GET under `base`, checking the endpoint guard
    /// against the fully-built URL before the request ever goes out, and
    /// returns the raw response body on success. Every `BrokerAdmin` method
    /// on this adapter routes through here (or `get_json`, which wraps it),
    /// so there is exactly one place that builds a URL and exactly one place
    /// that decides whether it may be sent.
    async fn get_raw(&self, request: &AdminRequest) -> Result<String, BrokerError> {
        self.get_raw_on(&self.client, request).await
    }

    /// `get_raw` through `client` (`fresh` for a request that must not reuse a connection).
    async fn get_raw_on(&self, client: &reqwest::Client, request: &AdminRequest) -> Result<String, BrokerError> {
        // The registry also holds the create-topic PUT, which only
        // `admin_write` may send; never downgrade it to a GET here.
        if request.spec().method != AdminHttpMethod::Get {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: "only registered GET operations use the read path".to_string(),
                retryable: false,
            });
        }
        let _permit = self.acquire_admin_permit().await?;
        let path = request.path_and_query();
        let url = format!("{}{}", self.base, path);
        self.guard.check(&url)?;

        let mut req = client.get(&url);
        if let Some(token) = &self.token {
            req = req.bearer_auth(token);
        }

        let mut res = req.send().await.map_err(|e| map_reqwest_error(&e))?;
        let status = res.status().as_u16();

        // Belt-and-suspenders alongside `redirect::Policy::none()` on the
        // client (see `new`): a 3xx reaches us as an ordinary response
        // rather than being silently followed, so refuse it explicitly here
        // too rather than letting it fall through the generic non-2xx path
        // below as if it were an ordinary failure. The guard never saw the
        // `Location` this would point to.
        if (300..400).contains(&status) {
            let response_kind = if status == 304 {
                "not-modified"
            } else {
                "redirect"
            };
            let policy_message = if status == 304 {
                "this module does not use cached responses"
            } else {
                "this module does not follow redirects because the endpoint guard cannot validate a target it never sees"
            };
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: format!(
                    "endpoint refused: server responded with {response_kind} status ({status}) for {path}; {policy_message}"
                ),
                retryable: false,
            });
        }

        // Reject up front when the server is honest about an oversized body.
        let registered_response_bytes = request.spec().max_response_bytes;
        if registered_response_bytes != ADMIN_RESPONSE_BODY_LIMIT_BYTES {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: "Admin operation body budget is not registered".to_string(),
                retryable: false,
            });
        }
        // The adapter's production limit is fixed by the operation registry.
        // The private test-only override exists only to exercise a streaming
        // close-delimited response without making the test spend seconds
        // transferring 16 MiB on a contended CI/desktop loopback.
        let max_response_bytes = self.response_body_limit_bytes;
        if let Some(len) = res.content_length() {
            if len > max_response_bytes {
                if !is_success(status) {
                    return Err(map_http_error(status, None, &path));
                }
                return Err(BrokerError {
                    code: BrokerErrorCode::MalformedResponse,
                    message: format!(
                        "response exceeded {max_response_bytes} bytes (Content-Length: {len}) for {path}"
                    ),
                    retryable: false,
                });
            }
        }

        // Enforce the bound on the actual bytes read regardless: chunked
        // responses carry no Content-Length at all, and a lying or
        // compromised server could under-declare it, so the header check
        // above is an optimization, not the real guarantee.
        let mut body = Vec::new();
        while let Some(chunk) = res.chunk().await.map_err(|e| map_reqwest_error(&e))? {
            let remaining = (max_response_bytes as usize).saturating_sub(body.len());
            if chunk.len() > remaining {
                if !is_success(status) {
                    return Err(map_http_error(status, None, &path));
                }
                return Err(BrokerError {
                    code: BrokerErrorCode::MalformedResponse,
                    message: format!("response exceeded {max_response_bytes} bytes for {path}"),
                    retryable: false,
                });
            }
            body.extend_from_slice(&chunk);
        }

        // Validate UTF-8 explicitly instead of `Response::text()`'s lossy
        // decode. Lossy decoding would turn a garbled body into a
        // plausible-looking string with replacement characters — harmless
        // for the JSON paths (the parse just fails with MalformedResponse),
        // but `broker_version` only trims its body and returns it as fact.
        // A corrupted version string presented as the broker's real version
        // is exactly the "inference presented as fact" this project's spec
        // forbids, so an invalid body must become an error, not a string.
        let body = match String::from_utf8(body) {
            Ok(body) => body,
            Err(_) if !is_success(status) => {
                // Preserve the authoritative HTTP classification even when a
                // hostile or broken error body is not UTF-8. Otherwise a
                // 401/403/429/503 could be misreported as MalformedResponse
                // solely because the broker's diagnostic body was malformed.
                return Err(map_http_error(status, None, &path));
            }
            Err(_) => {
                return Err(BrokerError {
                    code: BrokerErrorCode::MalformedResponse,
                    message: format!("response body for {path} was not valid UTF-8"),
                    retryable: false,
                });
            }
        };

        if !is_success(status) {
            let reason = Self::extract_reason(&body);
            return Err(map_http_error(status, reason.as_deref(), &path));
        }

        Ok(body)
    }

    /// A message entry read (examinemessage, ledger entry): the same guard,
    /// permit and refusal of redirects as `get_raw`, but the body is bytes and
    /// the statuses that answer "no such message" or "not here" (204, 404,
    /// 405, 412) come back as they are, for the caller to word. Any other
    /// failure, a 500 included, is the usual mapped error: a broker failure is
    /// never shown as an empty result. A body past the registered limit is cut there and
    /// marked `capped`, never buffered whole.
    pub(crate) async fn get_entry(
        &self,
        request: &AdminRequest,
    ) -> Result<EntryResponse, BrokerError> {
        if request.spec().method != AdminHttpMethod::Get {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: "only registered GET operations use the read path".to_string(),
                retryable: false,
            });
        }
        let _permit = self.acquire_admin_permit().await?;
        let path = request.path_and_query();
        let url = format!("{}{}", self.base, path);
        self.guard.check(&url)?;
        let mut req = self.client.get(&url);
        if let Some(token) = &self.token {
            req = req.bearer_auth(token);
        }
        let mut res = req.send().await.map_err(|e| map_reqwest_error(&e))?;
        let status = res.status().as_u16();
        if (300..400).contains(&status) {
            return Err(BrokerError {
                code: BrokerErrorCode::ReadOnlyBlocked,
                message: format!(
                    "endpoint refused: server responded with status {status} for {path}; this module does not follow redirects"
                ),
                retryable: false,
            });
        }
        let answered = is_success(status) || matches!(status, 404 | 405 | 412);
        let headers = res
            .headers()
            .iter()
            .filter(|(name, _)| name.as_str().starts_with("x-pulsar-"))
            .filter_map(|(name, value)| {
                value
                    .to_str()
                    .ok()
                    .map(|value| (name.as_str().to_string(), value.to_string()))
            })
            .collect();
        let limit = self.response_body_limit_bytes as usize;
        let mut body = Vec::new();
        let mut capped = None;
        while let Some(chunk) = res.chunk().await.map_err(|e| map_reqwest_error(&e))? {
            let room = limit.saturating_sub(body.len());
            if chunk.len() > room {
                body.extend_from_slice(&chunk[..room]);
                capped = Some(limit as u64);
                break;
            }
            body.extend_from_slice(&chunk);
        }
        if !answered {
            let reason = String::from_utf8(body)
                .ok()
                .and_then(|text| Self::extract_reason(&text));
            return Err(map_http_error(status, reason.as_deref(), &path));
        }
        Ok(EntryResponse {
            status,
            headers,
            body,
            capped,
        })
    }

    /// Like `get_json`, but a 2xx with an empty (or whitespace) body is an
    /// explicit "unset" (`None`), as Pulsar's policy endpoints answer.
    async fn get_optional_json(
        &self,
        request: AdminRequest,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        let body = self.get_raw(&request).await?;
        if body.trim().is_empty() {
            return Ok(None);
        }
        serde_json::from_str(&body)
            .map(Some)
            .map_err(|e| BrokerError {
                code: BrokerErrorCode::MalformedResponse,
                message: e.to_string(),
                retryable: false,
            })
    }

    async fn get_json<T: serde::de::DeserializeOwned>(
        &self,
        request: AdminRequest,
    ) -> Result<T, BrokerError> {
        let body = self.get_raw(&request).await?;
        serde_json::from_str(&body).map_err(|e| BrokerError {
            code: BrokerErrorCode::MalformedResponse,
            message: e.to_string(),
            retryable: false,
        })
    }

    /// The path + query string `get_topic_stats` requests. Pulled out as its
    /// own function (Task 1, spec §12.3) so the exact query parameters can
    /// be pinned by a test without a live HTTP call: Pulsar v4.0.0's REST
    /// `/stats` endpoint answers `subscriptionBacklogSize` with real Ledger
    /// locks on a busy topic — its own source comments warn about
    /// high-traffic topics — and the REST default for these flags is not
    /// the same as the Pulsar CLI's default. Sending no query parameters at
    /// all (the original, pre-Task-1 behaviour) meant this module silently
    /// inherited whichever default the broker happened to ship, on every
    /// call, forever.
    ///
    /// Fix round 1: spec §12.3 actually lists five parameters, not the
    /// three Task 1 originally sent — `excludePublishers`/
    /// `excludeConsumers` were missing from the task brief's paraphrase.
    /// Both default (per spec) to a lightweight view when `true`; this
    /// codebase needs full instance detail, so both are sent `false`
    /// explicitly for the same reason the other three are: an unfamiliar
    /// broker version's REST default is not something to inherit silently.
    ///
    /// All five come from the same [`TOPIC_STATS_REQUEST_SCOPE`] constant
    /// `broker::stats::parse_topic_stats` stamps onto every `TopicStats` it
    /// produces — one source of truth, so the URL actually sent and the
    /// scope the UI (and `broker::anomaly`) are told to trust can never
    /// drift apart (see that constant's own doc, and `StatsRequestScope`'s,
    /// for why this exists at all instead of a `quality` tag per field).
    #[cfg(test)]
    fn stats_request_path(topic: &TopicRef) -> String {
        AdminRequest::topic_stats(topic)
            .expect("topic stats is a statically registered operation")
            .path_and_query()
    }
}

#[async_trait::async_trait]
impl BrokerAdmin for PulsarAdminRest {
    async fn examine_message(
        &self,
        topic: &TopicRef,
        latest: bool,
        position: u32,
    ) -> Result<EntryResponse, BrokerError> {
        self.get_entry(&AdminRequest::topic_examine_message(
            topic, latest, position,
        )?)
        .await
    }

    async fn get_ledger_entry(
        &self,
        topic: &TopicRef,
        ledger_id: u64,
        entry_id: u64,
    ) -> Result<EntryResponse, BrokerError> {
        self.get_entry(&AdminRequest::topic_ledger_entry(
            topic, ledger_id, entry_id,
        )?)
        .await
    }

    async fn get_last_message_id(
        &self,
        topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_last_message_id(topic)?)
            .await
    }

    async fn get_message_id_by_timestamp(
        &self,
        topic: &TopicRef,
        timestamp_ms: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_message_id_by_timestamp(
            topic,
            timestamp_ms,
        )?)
        .await
    }

    async fn broker_version(&self) -> Result<String, BrokerError> {
        // This endpoint returns a bare string on success, not JSON — but its
        // error path is handled by the same `get_raw` every other endpoint
        // uses, so a non-2xx here is just as carefully mapped as anywhere
        // else.
        let body = self.get_raw(&AdminRequest::broker_version()?).await?;
        Ok(body.trim().to_string())
    }

    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_clusters()?).await
    }

    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_tenants()?).await
    }

    async fn list_namespaces(&self, tenant: &str) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_namespaces(tenant)?).await
    }

    async fn list_topics(&self, tenant: &str, namespace: &str) -> Result<Vec<String>, BrokerError> {
        // Returns expanded partitions (V-A6). Callers fold with list_partitioned_topics.
        self.get_json(AdminRequest::list_persistent_topics(tenant, namespace)?)
            .await
    }

    async fn list_partitioned_topics(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_persistent_partitioned_topics(
            tenant, namespace,
        )?)
        .await
    }

    async fn list_non_persistent_topics(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_non_persistent_topics(tenant, namespace)?)
            .await
    }

    async fn list_non_persistent_partitioned_topics(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        self.get_json(AdminRequest::list_non_persistent_partitioned_topics(
            tenant, namespace,
        )?)
        .await
    }

    async fn get_topic_stats(&self, topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_stats(topic)?).await
    }

    async fn get_topic_stats_scoped(
        &self,
        topic: &TopicRef,
        scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_stats_scoped(topic, scope)?)
            .await
    }

    async fn get_partitioned_stats_aggregate_scoped(
        &self,
        topic: &TopicRef,
        scope: crate::broker::ports::AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_partitioned_stats_aggregate_scoped(
            topic, scope,
        )?)
        .await
    }

    async fn get_topic_internal_stats(
        &self,
        topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_internal_stats(topic)?)
            .await
    }

    async fn get_topic_partitioned_internal_stats(
        &self,
        topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_partitioned_internal_stats(topic)?)
            .await
    }

    async fn get_topic_partition_metadata(
        &self,
        topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_partitions(topic)?).await
    }

    async fn get_topic_partitioned_stats(
        &self,
        topic: &TopicRef,
        mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::topic_partitioned_stats(topic, mode)?)
            .await
    }

    async fn get_latest_schema(&self, topic: &TopicRef) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::latest_schema(topic)?).await
    }

    async fn get_schema_version(
        &self,
        topic: &TopicRef,
        version: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::schema_version(topic, version)?)
            .await
    }

    async fn get_namespace_inactive_topic_policies(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        self.get_optional_json(AdminRequest::namespace_inactive_topic_policies(
            tenant, namespace,
        )?)
        .await
    }

    async fn get_topic_inactive_topic_policies_applied(
        &self,
        topic: &TopicRef,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        self.get_optional_json(AdminRequest::topic_inactive_topic_policies_applied(topic)?)
            .await
    }

    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        // How many brokers there are, read beside the first answer; unknown (several clusters, or the list
        // unreadable): one answer, as before.
        let brokers = async {
            match self.list_clusters().await {
                Ok(clusters) if clusters.len() == 1 => match self.get_json::<Vec<String>>(AdminRequest::active_brokers(&clusters[0])?).await {
                    Ok(brokers) => Ok(brokers.len()),
                    Err(_) => Ok(1),
                },
                _ => Ok::<usize, BrokerError>(1),
            }
        };
        let (first, active) = tokio::join!(self.get_json::<serde_json::Value>(AdminRequest::broker_stats_topics()?), brokers);
        let (first, active) = (first?, active?);
        if active <= 1 {
            return Ok(first);
        }
        let mut merged = BrokerStatsMerge::default();
        merged.add(first);
        // Each new connection may reach another broker; at most 3 tries per broker, within 10 s, one for each broker
        // not yet seen at a time. A failed extra read ends the merge: what was read is kept, marked partial (never an
        // error where one answer was had).
        let deadline = tokio::time::Instant::now() + std::time::Duration::from_secs(10);
        let mut tries = 0;
        while merged.seen() < active && tries < active * 3 {
            let round = (active - merged.seen()).min(active * 3 - tries);
            tries += round;
            let request = AdminRequest::broker_stats_topics()?;
            let answers = futures::future::join_all(
                (0..round).map(|_| tokio::time::timeout_at(deadline, self.get_raw_on(&self.fresh, &request))),
            )
            .await;
            let mut failed = false;
            for answer in answers {
                match answer.ok().and_then(Result::ok).and_then(|body| serde_json::from_str(&body).ok()) {
                    Some(raw) => merged.add(raw),
                    None => failed = true,
                }
            }
            if failed {
                break;
            }
        }
        Ok(merged.finish(active))
    }

    async fn get_broker_runtime_settings(
        &self,
    ) -> Result<crate::broker::runtime_settings::BrokerRuntimeSettings, BrokerError> {
        let raw: serde_json::Value = self
            .get_json(AdminRequest::broker_runtime_configuration()?)
            .await?;
        crate::broker::runtime_settings::reduce_runtime_configuration(&raw)
    }

    async fn get_namespace_retention(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        // Empty body: not set on the namespace (the broker default applies), not a malformed answer.
        Ok(self
            .get_optional_json(AdminRequest::namespace_retention(tenant, namespace)?)
            .await?
            .unwrap_or(serde_json::Value::Null))
    }

    async fn get_namespace_message_ttl(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        // Empty body: not set on the namespace (the broker default applies), not a malformed answer.
        Ok(self
            .get_optional_json(AdminRequest::namespace_message_ttl(tenant, namespace)?)
            .await?
            .unwrap_or(serde_json::Value::Null))
    }

    async fn get_namespace_backlog_quota_map(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<serde_json::Value, BrokerError> {
        self.get_json(AdminRequest::namespace_backlog_quota_map(
            tenant, namespace,
        )?)
        .await
    }
}

/// Several brokers' `broker-stats/topics` answers as one: each broker owns its own bundles, so an answer is told
/// apart by the bundles it lists; a topic already listed in another bundle (a bundle that moved between two
/// snapshots) is kept once.
#[derive(Default)]
struct BrokerStatsMerge {
    root: serde_json::Map<String, serde_json::Value>,
    /// One bundle set per broker seen: answers whose bundles overlap are the same broker (a broker that loaded or
    /// unloaded a bundle between two answers is not a second one).
    brokers: Vec<std::collections::BTreeSet<String>>,
    /// A broker owning no bundle at all (counted once: empty answers cannot be told apart).
    bare: bool,
}

impl BrokerStatsMerge {
    fn add(&mut self, raw: serde_json::Value) {
        let serde_json::Value::Object(answer) = raw else { return };
        let bundles: std::collections::BTreeSet<String> = answer.iter().flat_map(|(ns, b)| b.as_object().into_iter().flat_map(|b| b.keys()).map(move |k| format!("{ns}/{k}"))).collect();
        if bundles.is_empty() {
            self.bare = true;
        } else {
            let (mut same, other): (Vec<_>, Vec<_>) = std::mem::take(&mut self.brokers).into_iter().partition(|b| !b.is_disjoint(&bundles));
            let mut one = bundles;
            for b in same.drain(..) {
                one.extend(b);
            }
            self.brokers = other;
            self.brokers.push(one);
        }
        for (ns, bundles) in answer {
            let serde_json::Value::Object(bundles) = bundles else { continue };
            let listed: std::collections::BTreeSet<String> = self.root.get(&ns).and_then(|b| b.as_object()).into_iter().flatten().flat_map(|(_, d)| d.as_object().into_iter().flatten().flat_map(|(_, t)| t.as_object().into_iter().flatten().map(|(name, _)| name.clone()))).collect();
            let target = self.root.entry(ns).or_insert_with(|| serde_json::json!({}));
            for (bundle, domains) in bundles {
                let serde_json::Value::Object(domains) = domains else { continue };
                for (domain, topics) in domains {
                    let serde_json::Value::Object(topics) = topics else { continue };
                    for (name, stats) in topics {
                        if listed.contains(&name) {
                            continue;
                        }
                        target[&bundle][&domain][&name] = stats;
                    }
                }
            }
        }
    }

    fn seen(&self) -> usize {
        self.brokers.len() + usize::from(self.bare)
    }

    fn finish(mut self, active: usize) -> serde_json::Value {
        let seen = self.seen().min(active);
        if seen < active {
            self.root.insert(crate::broker::stats_snapshot::BROKERS_SEEN_KEY.into(), serde_json::json!({ "seen": seen, "active": active }));
        }
        serde_json::Value::Object(self.root)
    }
}

#[cfg(test)]
#[path = "admin_rest_tests.rs"]
mod tests;
