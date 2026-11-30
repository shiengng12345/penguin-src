//! Transport-agnostic ports. Only the Pulsar adapter implements them today;
//! the trait exists so a second broker kind does not require reshaping callers.
//! Phase 0 implements BrokerAdmin only — B0 supplies the shared Observe
//! contract and Admin operation registry, and B1 keeps every Observe method
//! behind that same read-only port.

use crate::broker::envelope::BrokerError;
use serde::{Deserialize, Serialize};

/// Encodes one Pulsar tenant/namespace/topic value as exactly one URL path
/// segment. Callers pass raw broker names from broker responses or IPC input;
/// they must not pre-encode them. Inserting raw values into an Admin REST path
/// verbatim would let `/`, `?`, `#`, or `%` alter the request structure, while
/// pre-encoded values must remain data rather than being decoded once by us.
/// This deliberately does not use a URL path builder:
/// URL builders are allowed to normalize literal `.`/`..` path segments while
/// they construct the URL, which would change a broker name before the HTTP
/// client ever sees it. Every byte outside the unreserved set (and every
/// literal dot) is encoded directly, so the result remains one opaque segment
/// even for `..`, `../../admin`, already-encoded `%2F`, or non-ASCII names.
pub fn encode_rest_path_segment(segment: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    // `url::Url` (which reqwest uses internally) normalizes `%2E%2E` while
    // parsing the complete request URL, removing the preceding segment just
    // as it would for a literal `..`. Double-escape only the two reserved
    // dot-segment spellings so the URL parser keeps the structural segment in
    // place. A broker may reject such a reserved name, but it can never turn
    // it into path traversal; ordinary names such as `orders.v1` remain
    // single-escaped and readable by the broker.
    if matches!(segment, "." | "..") {
        return segment.bytes().map(|_| "%252E").collect::<String>();
    }
    let mut encoded = String::with_capacity(segment.len());
    for byte in segment.bytes() {
        // RFC 3986 unreserved bytes, intentionally excluding `.` so a URL
        // parser cannot reinterpret a broker name as a dot segment.
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0F) as usize] as char);
        }
    }
    encoded
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicRef {
    pub tenant: String,
    pub namespace: String,
    pub topic: String,
    pub persistent: bool,
}

impl TopicRef {
    /// Path segment used by Admin REST: `persistent/public/default/orders`.
    pub fn rest_path(&self) -> String {
        let domain = if self.persistent {
            "persistent"
        } else {
            "non-persistent"
        };
        format!(
            "{domain}/{}/{}/{}",
            encode_rest_path_segment(&self.tenant),
            encode_rest_path_segment(&self.namespace),
            encode_rest_path_segment(&self.topic)
        )
    }
}

/// Query mode for the registered `partitioned-stats` Admin operation.
///
/// This is intentionally a closed enum rather than a boolean at call sites:
/// the request must say whether the Broker should return aggregate data or
/// per-partition data. Neither mode creates a Consumer, Reader, Producer, or
/// Subscription.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum PartitionedStatsMode {
    Aggregate,
    PerPartition,
}

/// Whether a topic-stats read asks for `earliestMsgPublishTimeInBacklog`
/// (spec §6.1). `Measured` is the shipped workspace scope; `NotMeasured`
/// is the per-topic fallback when one workspace read took longer than its
/// refresh interval.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum AgeScope {
    Measured,
    NotMeasured,
}

/// Fail-closed default for port methods an adapter (or a test double) does
/// not implement. It is never a silent empty success.
pub fn port_not_implemented(operation: &str) -> BrokerError {
    BrokerError {
        code: crate::broker::envelope::BrokerErrorCode::NotSupportedHere,
        message: format!("{operation} is not implemented by this Broker adapter"),
        retryable: false,
    }
}

/// One stored message entry as Admin REST answered it: the status, the
/// `X-Pulsar-*` headers and the body bytes, cut at `capped` bytes when the
/// body was larger. Bodies stay in memory: no `Debug` shows them.
pub struct EntryResponse {
    pub status: u16,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
    /// The cap the body reached, when it did (the rest was not read).
    pub capped: Option<u64>,
}

impl std::fmt::Debug for EntryResponse {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("EntryResponse")
            .field("status", &self.status)
            .field("headers", &self.headers.len())
            .field("body_bytes", &self.body.len())
            .field("capped", &self.capped)
            .finish()
    }
}

#[async_trait::async_trait]
pub trait BrokerAdmin: Send + Sync {
    /// Loading read (V6c): the message at a position from one end of a
    /// persistent topic opened in this session. Consumes nothing.
    async fn examine_message(
        &self,
        _topic: &TopicRef,
        _latest: bool,
        _position: u32,
    ) -> Result<EntryResponse, BrokerError> {
        Err(port_not_implemented("topicExamineMessage"))
    }
    /// Loading read (V6c): one stored entry by its ledger and entry id.
    async fn get_ledger_entry(
        &self,
        _topic: &TopicRef,
        _ledger_id: u64,
        _entry_id: u64,
    ) -> Result<EntryResponse, BrokerError> {
        Err(port_not_implemented("topicLedgerEntry"))
    }
    /// Loading read: `lastMessageId` of a plain topic or one partition
    /// (`{ledgerId, entryId}`, entry -1 when it is empty).
    async fn get_last_message_id(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicLastMessageId"))
    }
    /// Loading read: the first message id published at or after `timestamp_ms`
    /// (`messageid/{time}`). Past the end it names a place not written yet.
    async fn get_message_id_by_timestamp(
        &self,
        _topic: &TopicRef,
        _timestamp_ms: u64,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicMessageIdByTimestamp"))
    }
    /// Reduced to the seven Phase 1 keys before it returns; the full runtime
    /// configuration never leaves the adapter.
    async fn get_broker_runtime_settings(
        &self,
    ) -> Result<crate::broker::runtime_settings::BrokerRuntimeSettings, BrokerError> {
        Err(port_not_implemented("brokerRuntimeConfiguration"))
    }
    /// Non-loading per-broker snapshot (Phase 0 V3/V6c); the raw response
    /// for the whole broker, parsed per namespace by `stats_snapshot`.
    async fn get_broker_stats_topics(&self) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("brokerStatsTopics"))
    }
    async fn broker_version(&self) -> Result<String, BrokerError>;
    async fn list_clusters(&self) -> Result<Vec<String>, BrokerError>;
    async fn list_tenants(&self) -> Result<Vec<String>, BrokerError>;
    async fn list_namespaces(&self, tenant: &str) -> Result<Vec<String>, BrokerError>;
    /// Returns the raw expanded list. Folding into logical topics is the caller's job.
    async fn list_topics(&self, tenant: &str, namespace: &str) -> Result<Vec<String>, BrokerError>;
    async fn list_partitioned_topics(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Vec<String>, BrokerError>;
    async fn list_non_persistent_topics(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<Vec<String>, BrokerError>;
    /// Logical non-persistent partitioned topics; the non-persistent
    /// counterpart of `list_partitioned_topics` (non-loading list).
    async fn list_non_persistent_partitioned_topics(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Vec<String>, BrokerError> {
        Err(port_not_implemented("listNonPersistentPartitionedTopics"))
    }
    async fn get_topic_stats(&self, topic: &TopicRef) -> Result<serde_json::Value, BrokerError>;
    /// Loading read (V6c): only for a topic opened in this session.
    async fn get_topic_stats_scoped(
        &self,
        _topic: &TopicRef,
        _scope: AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicStats"))
    }
    /// Loading read (V6c): `partitioned-stats?perPartition=false` on the
    /// parent; the aggregate topic stats are the response's top level.
    async fn get_partitioned_stats_aggregate_scoped(
        &self,
        _topic: &TopicRef,
        _scope: AgeScope,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicPartitionedStats"))
    }
    async fn get_topic_internal_stats(
        &self,
        topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError>;
    /// Loading read: every partition's `internalStats` in one request (the
    /// queue view's cursor proof). Only for a topic opened in this session.
    async fn get_topic_partitioned_internal_stats(
        &self,
        _topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError> {
        Err(port_not_implemented("topicPartitionedInternalStats"))
    }
    async fn get_topic_partition_metadata(
        &self,
        topic: &TopicRef,
    ) -> Result<serde_json::Value, BrokerError>;
    async fn get_topic_partitioned_stats(
        &self,
        topic: &TopicRef,
        mode: PartitionedStatsMode,
    ) -> Result<serde_json::Value, BrokerError>;
    async fn get_latest_schema(&self, topic: &TopicRef) -> Result<serde_json::Value, BrokerError>;
    async fn get_schema_version(
        &self,
        topic: &TopicRef,
        version: u64,
    ) -> Result<serde_json::Value, BrokerError>;
    async fn get_namespace_retention(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<serde_json::Value, BrokerError>;
    async fn get_namespace_message_ttl(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<serde_json::Value, BrokerError>;
    async fn get_namespace_backlog_quota_map(
        &self,
        tenant: &str,
        namespace: &str,
    ) -> Result<serde_json::Value, BrokerError>;
    /// `Ok(None)` when the broker answers 200 with an empty body (unset).
    async fn get_namespace_inactive_topic_policies(
        &self,
        _tenant: &str,
        _namespace: &str,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        Err(port_not_implemented("namespaceInactiveTopicPolicies"))
    }
    /// Loading read (spec §6.1): only for a topic opened in this session.
    async fn get_topic_inactive_topic_policies_applied(
        &self,
        _topic: &TopicRef,
    ) -> Result<Option<serde_json::Value>, BrokerError> {
        Err(port_not_implemented("topicInactiveTopicPoliciesApplied"))
    }
}

/// Outcome of the one write the allowlist registers (spec §6.2): 204 →
/// `Created`; 409 → `AlreadyExists` (duplicate plain or partitioned, either
/// kind over the other, or over partitioned metadata left by GC — Phase 0
/// V6/V6b); 412 → `InvalidName` (`-partition-N`); a request that may have
/// reached the broker without a definite answer → `Unconfirmed` (Ruling
/// B20). An `Err` from the creator is always definite: nothing was created.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CreateTopicOutcome {
    Created,
    AlreadyExists { reason: String },
    InvalidName { reason: String },
    Unconfirmed { cause: UnconfirmedCreate },
}

/// Why a create's outcome is unknown. Either way the broker may have
/// created the topic, so the PUT is never sent again.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnconfirmedCreate {
    /// Sent (or possibly sent) and no status came back: a timeout, or the
    /// connection dropped after the request went out.
    NoStatus,
    /// The broker or a proxy in front of it answered 5xx; the upstream may
    /// still be creating it.
    ServerError { status: u16 },
}

/// The create-topic write. Requires a `WritePermit`, which only
/// `WriteGuard::authorize` can mint, so a read-only connection cannot reach
/// this method (Invariant 1, enforced in Rust).
#[async_trait::async_trait]
pub trait BrokerTopicCreator: Send + Sync {
    async fn create_topic(
        &self,
        permit: &crate::broker::security::WritePermit,
        topic: &TopicRef,
        partitions: u32,
    ) -> Result<CreateTopicOutcome, BrokerError>;
}
