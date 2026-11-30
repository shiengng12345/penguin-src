//! Phase B0 Observe contracts and the fail-closed Admin REST registry.
//!
//! Observe availability and freshness are deliberately separate dimensions:
//! `ObserveStatus::Known` can carry `Live`, `Stale`, or `Skewed` freshness, and
//! partition coverage is represented by `ObserveCoverage` rather than by
//! inventing a second availability status. Existing sentinel types in
//! `broker::stats` remain domain-specific and are not folded into this model.
//!
//! The Admin request type is the only path an Admin adapter may pass to its
//! transport. There is no raw-path request constructor for adapters. Every
//! request is built from an operation ID, a fixed template, encoded segments,
//! and one of the registered query profiles; validation rejects unknown paths,
//! query parameters, non-GET methods, and dot-segment traversal.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::ports::{encode_rest_path_segment, AgeScope, PartitionedStatsMode, TopicRef};
use serde::{de::DeserializeOwned, Deserialize, Serialize};

/// Availability of an observation. `partial` is intentionally not a member:
/// a known value with `coverage` is still known, while the coverage tells the
/// UI exactly how much of the requested resource was observed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObserveStatus {
    Known,
    Unknown,
    NotRequested,
    Unsupported,
    Forbidden,
    Unauthorized,
}

/// Freshness is independent from availability. A stale known value is still
/// a known value; it must carry the observation timestamp, age, and reason.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum ObserveFreshness {
    Live,
    Stale,
    Skewed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ObserveCoverage {
    pub covered: u64,
    pub total: u64,
    pub failed: Vec<String>,
}

/// The stable wire contract for an observed field or section.
///
/// Optional fields are validated by `from_wire`/`validate`; using `Option` at
/// the Rust representation level lets serde distinguish an omitted value from
/// a real `0` while the validator rejects impossible combinations.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct ObserveValue<T> {
    pub status: ObserveStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub value: Option<T>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub freshness: Option<ObserveFreshness>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub observed_at: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub age_ms: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub coverage: Option<ObserveCoverage>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub broker_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sdk_version: Option<String>,
}

impl<T> ObserveValue<T> {
    pub fn known(value: T, freshness: ObserveFreshness, observed_at: impl Into<String>) -> Self {
        Self {
            status: ObserveStatus::Known,
            value: Some(value),
            freshness: Some(freshness),
            observed_at: Some(observed_at.into()),
            age_ms: None,
            reason: None,
            coverage: None,
            broker_version: None,
            sdk_version: None,
        }
    }

    pub fn partial(
        value: T,
        coverage: ObserveCoverage,
        freshness: ObserveFreshness,
        observed_at: impl Into<String>,
    ) -> Self {
        let mut result = Self::known(value, freshness, observed_at);
        result.coverage = Some(coverage);
        result
    }

    pub fn stale(
        value: T,
        observed_at: impl Into<String>,
        age_ms: u64,
        reason: impl Into<String>,
    ) -> Self {
        let mut result = Self::known(value, ObserveFreshness::Stale, observed_at);
        result.age_ms = Some(age_ms);
        result.reason = Some(reason.into());
        result
    }

    pub fn skewed(value: T, observed_at: impl Into<String>, reason: impl Into<String>) -> Self {
        let mut result = Self::known(value, ObserveFreshness::Skewed, observed_at);
        result.reason = Some(reason.into());
        result
    }

    pub fn unknown(reason: impl Into<String>) -> Self {
        Self::unavailable(ObserveStatus::Unknown, reason)
    }

    pub fn not_requested(reason: impl Into<String>) -> Self {
        Self::unavailable(ObserveStatus::NotRequested, reason)
    }

    pub fn forbidden(reason: impl Into<String>) -> Self {
        Self::unavailable(ObserveStatus::Forbidden, reason)
    }

    pub fn unauthorized(reason: impl Into<String>) -> Self {
        Self::unavailable(ObserveStatus::Unauthorized, reason)
    }

    pub fn unsupported(
        reason: impl Into<String>,
        broker_version: Option<String>,
        sdk_version: Option<String>,
    ) -> Self {
        Self {
            status: ObserveStatus::Unsupported,
            value: None,
            freshness: None,
            observed_at: None,
            age_ms: None,
            reason: Some(reason.into()),
            coverage: None,
            broker_version,
            sdk_version,
        }
    }

    fn unavailable(status: ObserveStatus, reason: impl Into<String>) -> Self {
        Self {
            status,
            value: None,
            freshness: None,
            observed_at: None,
            age_ms: None,
            reason: Some(reason.into()),
            coverage: None,
            broker_version: None,
            sdk_version: None,
        }
    }

    /// Validates the cross-field invariants before a value crosses IPC.
    pub fn validate(&self) -> Result<(), String> {
        match self.status {
            ObserveStatus::Known => {
                if self.value.is_none() {
                    return Err("known observation requires value".to_string());
                }
                let freshness = self
                    .freshness
                    .ok_or_else(|| "known observation requires freshness".to_string())?;
                if self.observed_at.as_deref().is_none_or(str::is_empty) {
                    return Err("known observation requires observedAt".to_string());
                }
                match freshness {
                    ObserveFreshness::Stale => {
                        if self.age_ms.is_none() {
                            return Err("stale observation requires ageMs".to_string());
                        }
                        if self.reason.as_deref().is_none_or(str::is_empty) {
                            return Err("stale observation requires reason".to_string());
                        }
                    }
                    ObserveFreshness::Skewed => {
                        if self.age_ms.is_some() {
                            return Err(
                                "ageMs cannot be computed for skewed observations".to_string()
                            );
                        }
                        if self.reason.as_deref().is_none_or(str::is_empty) {
                            return Err("skewed observation requires reason".to_string());
                        }
                    }
                    ObserveFreshness::Live => {
                        if self.age_ms.is_some() || self.reason.is_some() {
                            return Err(
                                "ageMs/reason are only valid for stale or skewed observations"
                                    .to_string(),
                            );
                        }
                    }
                }
                if let Some(coverage) = &self.coverage {
                    if coverage.covered > coverage.total {
                        return Err("coverage covered cannot exceed total".to_string());
                    }
                    if coverage.failed.len() as u64 != coverage.total - coverage.covered {
                        return Err(
                            "coverage failed must contain one entry for each uncovered target"
                                .to_string(),
                        );
                    }
                    let mut failed_targets = std::collections::HashSet::new();
                    for target in &coverage.failed {
                        if target.is_empty() || !failed_targets.insert(target) {
                            return Err(
                                "coverage failed targets must be non-empty and unique".to_string()
                            );
                        }
                    }
                }
                if self.broker_version.is_some() || self.sdk_version.is_some() {
                    return Err(
                        "version evidence is only valid for unsupported observations".to_string(),
                    );
                }
            }
            ObserveStatus::Unknown
            | ObserveStatus::NotRequested
            | ObserveStatus::Forbidden
            | ObserveStatus::Unauthorized => {
                self.validate_unavailable(false)?;
            }
            ObserveStatus::Unsupported => {
                self.validate_unavailable(true)?;
            }
        }
        Ok(())
    }

    fn validate_unavailable(&self, allow_version_evidence: bool) -> Result<(), String> {
        if self.value.is_some()
            || self.freshness.is_some()
            || self.observed_at.is_some()
            || self.age_ms.is_some()
            || self.coverage.is_some()
        {
            return Err("unavailable observation cannot carry a value or freshness".to_string());
        }
        if self.reason.as_deref().is_none_or(str::is_empty) {
            return Err("unavailable observation requires reason".to_string());
        }
        if !allow_version_evidence && (self.broker_version.is_some() || self.sdk_version.is_some())
        {
            return Err("version evidence is only valid for unsupported observations".to_string());
        }
        if allow_version_evidence
            && (self.broker_version.as_deref().is_some_and(str::is_empty)
                || self.sdk_version.as_deref().is_some_and(str::is_empty))
        {
            return Err("version evidence must be a non-empty string".to_string());
        }
        Ok(())
    }
}

impl<T: DeserializeOwned> ObserveValue<T> {
    pub fn from_wire(value: serde_json::Value) -> Result<Self, String> {
        if let Some(object) = value.as_object() {
            for field in [
                "value",
                "freshness",
                "observedAt",
                "ageMs",
                "reason",
                "coverage",
                "brokerVersion",
                "sdkVersion",
            ] {
                if object.get(field).is_some_and(serde_json::Value::is_null) {
                    return Err(format!(
                        "observation field {field} must not be explicit null"
                    ));
                }
            }
        }
        let decoded: Self = serde_json::from_value(value).map_err(|error| error.to_string())?;
        decoded.validate()?;
        Ok(decoded)
    }
}

pub fn observe_status_for_error(
    error: &BrokerError,
    capability_known_unsupported: bool,
) -> ObserveStatus {
    match error.code {
        BrokerErrorCode::AuthenticationFailed => ObserveStatus::Unauthorized,
        BrokerErrorCode::Forbidden => ObserveStatus::Forbidden,
        BrokerErrorCode::NotSupportedHere => ObserveStatus::Unsupported,
        BrokerErrorCode::NotFound if capability_known_unsupported => ObserveStatus::Unsupported,
        BrokerErrorCode::NotFound => ObserveStatus::Unknown,
        BrokerErrorCode::ReadOnlyBlocked => ObserveStatus::Unknown,
        _ => ObserveStatus::Unknown,
    }
}

/// The single mapping from a broker error to a non-known observation. 401 and
/// 403 stay distinct; every other failure is unknown unless it is a proven
/// unsupported capability.
pub fn observe_error_value<T>(
    error: &BrokerError,
    capability_known_unsupported: bool,
) -> ObserveValue<T> {
    let reason = format!("{:?}: {}", error.code, error.message);
    match observe_status_for_error(error, capability_known_unsupported) {
        ObserveStatus::Unauthorized => ObserveValue::unauthorized(reason),
        ObserveStatus::Forbidden => ObserveValue::forbidden(reason),
        ObserveStatus::Unsupported => ObserveValue::unsupported(reason, None, None),
        ObserveStatus::NotRequested => ObserveValue::not_requested(reason),
        ObserveStatus::Known | ObserveStatus::Unknown => ObserveValue::unknown(reason),
    }
}

pub const ADMIN_OPERATION_TIMEOUT_MS: u64 = 10_000;
pub const ADMIN_RESPONSE_BODY_LIMIT_BYTES: u64 = 16 * 1024 * 1024;

pub(crate) fn effective_admin_timeout_ms(configured_timeout_ms: u64) -> u64 {
    // A zero-duration reqwest timeout is an immediate-failure configuration,
    // not a useful "no timeout" value. Keep the operation bounded while
    // ensuring malformed/legacy connection rows cannot turn every Observe
    // request into an instant timeout.
    configured_timeout_ms.clamp(1, ADMIN_OPERATION_TIMEOUT_MS)
}

const NO_QUERY: &[&str] = &[];
const TOPIC_STATS_QUERY: &[&str] = &[
    "getPreciseBacklog",
    "subscriptionBacklogSize",
    "getEarliestTimeInBacklog",
    "excludePublishers",
    "excludeConsumers",
];
const PARTITION_METADATA_QUERY: &[&str] = &["checkAllowAutoCreation"];
const PARTITIONED_STATS_QUERY: &[&str] = &[
    "perPartition",
    "getPreciseBacklog",
    "subscriptionBacklogSize",
    "getEarliestTimeInBacklog",
    "excludePublishers",
    "excludeConsumers",
];
const INACTIVE_POLICIES_APPLIED_QUERY: &[&str] = &["applied"];
const EXAMINE_MESSAGE_QUERY: &[&str] = &["initialPosition", "messagePosition"];
/// The furthest position the messages view examines from either end.
pub const EXAMINE_MAX_POSITION: u32 = 100_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdminHttpMethod {
    Get,
    Post,
    Put,
    Patch,
    Delete,
}

impl AdminHttpMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Get => "GET",
            Self::Post => "POST",
            Self::Put => "PUT",
            Self::Patch => "PATCH",
            Self::Delete => "DELETE",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdminResourceScope {
    Broker,
    Topology,
    Topic,
    Schema,
    NamespacePolicy,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdminOperationSafety {
    ObserveAdminReadOnlyNoReceive,
    /// The create-topic family: the only write the allowlist registers (spec §6.2, §7, Invariant 7).
    TopicCreateWrite,
}

/// Phase 0 V6c split every topic read into two classes. A *non-loading*
/// read leaves the broker's set of loaded topics unchanged (topic lists,
/// `broker-stats/topics`, broker- and namespace-level reads); a *loading*
/// read can load an idle topic and expose a subscription-less one to
/// inactive-topic GC. A per-topic read V6c did not prove non-loading is
/// loading (spec §6.1). `Write` is the create-topic family (Plan 1b).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TopicLoadClass {
    NonLoading,
    Loading,
    Write,
}

impl TopicLoadClass {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NonLoading => "nonLoading",
            Self::Loading => "loading",
            Self::Write => "write",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdminQueryProfile {
    None,
    TopicStatsSafe,
    PartitionMetadataSafe,
    PartitionedStatsAggregate,
    PartitionedStatsPerPartition,
    InactivePoliciesApplied,
    TopicStatsNoAge,
    PartitionedStatsAggregateWithAge,
    PartitionedStatsAggregateNoAge,
    /// examinemessage's two parameters; its query is built per request.
    ExamineMessage,
}

impl AdminQueryProfile {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::TopicStatsSafe => "topic-stats-safe",
            Self::PartitionMetadataSafe => "partition-metadata-safe",
            Self::PartitionedStatsAggregate => "partitioned-stats-aggregate",
            Self::PartitionedStatsPerPartition => "partitioned-stats-per-partition",
            Self::InactivePoliciesApplied => "inactive-policies-applied",
            Self::TopicStatsNoAge => "topic-stats-no-age",
            Self::PartitionedStatsAggregateWithAge => "partitioned-stats-aggregate-with-age",
            Self::PartitionedStatsAggregateNoAge => "partitioned-stats-aggregate-no-age",
            Self::ExamineMessage => "examine-message",
        }
    }

    fn query_string(self) -> &'static str {
        match self {
            Self::None => "",
            Self::TopicStatsSafe => {
                "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionMetadataSafe => "checkAllowAutoCreation=false",
            // Every flag asked, never Pulsar's REST default: that computes each subscription's backlog size (spec §12.3).
            Self::PartitionedStatsAggregate => {
                "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionedStatsPerPartition => {
                "perPartition=true&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            Self::InactivePoliciesApplied => "applied=true",
            Self::TopicStatsNoAge => {
                "getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionedStatsAggregateWithAge => {
                "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=true&excludePublishers=false&excludeConsumers=false"
            }
            Self::PartitionedStatsAggregateNoAge => {
                "perPartition=false&getPreciseBacklog=false&subscriptionBacklogSize=false&getEarliestTimeInBacklog=false&excludePublishers=false&excludeConsumers=false"
            }
            // Parameterised: `AdminRequest::topic_examine_message` writes it.
            Self::ExamineMessage => "",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AdminOperationId {
    BrokerVersion,
    ListClusters,
    ListTenants,
    ListNamespaces,
    ListPersistentTopics,
    ListPersistentPartitionedTopics,
    ListNonPersistentTopics,
    ListNonPersistentPartitionedTopics,
    TopicStats,
    TopicInternalStats,
    /// Every partition's `internalStats` (ledgers and subscription cursors)
    /// in one read, for the Broker queue view's "has this subscription read
    /// my message" proof. Loading: only for a topic opened in this session.
    TopicPartitionedInternalStats,
    TopicPartitions,
    TopicPartitionedStats,
    LatestSchema,
    SchemaVersion,
    NamespaceRetention,
    NamespaceMessageTtl,
    NamespaceBacklogQuotaMap,
    BrokerStatsTopics,
    /// The cluster's active brokers: how many `broker-stats/topics` slices a load-balanced admin address hides
    /// (CP UAT 2026-11-29: each answer was one broker's, active topics flapped to idle).
    ActiveBrokers,
    BrokerRuntimeConfiguration,
    NamespaceInactiveTopicPolicies,
    /// Which roles may produce / consume in a namespace (the Add Pulsar
    /// check's send-permission evidence; tenant admins only).
    NamespacePermissions,
    TopicInactiveTopicPoliciesApplied,
    /// One message by its position from the start or the end (Broker
    /// messages view). Loading: only for a topic opened in this session.
    TopicExamineMessage,
    /// One stored entry by its ledger and entry id (the messages view's
    /// ledger read, and the subscription-free backlog walk). Loading.
    TopicLedgerEntry,
    /// The last message id of a partition or plain topic (a search's end
    /// watermark). Loading: only for a topic opened in this session.
    TopicLastMessageId,
    /// The first message id published at or after a time (a search's
    /// window). Loading: only for a topic opened in this session.
    TopicMessageIdByTimestamp,
    CreateNonPartitionedTopic,
    CreatePartitionedTopic,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AdminOperationSpec {
    pub id: &'static str,
    pub method: AdminHttpMethod,
    pub path_template: &'static str,
    pub allowed_query: &'static [&'static str],
    pub timeout_ms: u64,
    pub max_response_bytes: u64,
    pub resource_scope: AdminResourceScope,
    pub safety: AdminOperationSafety,
}

impl AdminOperationId {
    pub const fn all() -> &'static [Self] {
        &[
            Self::BrokerVersion,
            Self::ListClusters,
            Self::ListTenants,
            Self::ListNamespaces,
            Self::ListPersistentTopics,
            Self::ListPersistentPartitionedTopics,
            Self::ListNonPersistentTopics,
            Self::ListNonPersistentPartitionedTopics,
            Self::TopicStats,
            Self::TopicInternalStats,
            Self::TopicPartitionedInternalStats,
            Self::TopicPartitions,
            Self::TopicPartitionedStats,
            Self::LatestSchema,
            Self::SchemaVersion,
            Self::NamespaceRetention,
            Self::NamespaceMessageTtl,
            Self::NamespaceBacklogQuotaMap,
            Self::BrokerStatsTopics,
            Self::ActiveBrokers,
            Self::BrokerRuntimeConfiguration,
            Self::NamespaceInactiveTopicPolicies,
            Self::NamespacePermissions,
            Self::TopicInactiveTopicPoliciesApplied,
            Self::TopicExamineMessage,
            Self::TopicLedgerEntry,
            Self::TopicLastMessageId,
            Self::TopicMessageIdByTimestamp,
            Self::CreateNonPartitionedTopic,
            Self::CreatePartitionedTopic,
        ]
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::BrokerVersion => "brokerVersion",
            Self::ListClusters => "listClusters",
            Self::ListTenants => "listTenants",
            Self::ListNamespaces => "listNamespaces",
            Self::ListPersistentTopics => "listPersistentTopics",
            Self::ListPersistentPartitionedTopics => "listPersistentPartitionedTopics",
            Self::ListNonPersistentTopics => "listNonPersistentTopics",
            Self::ListNonPersistentPartitionedTopics => "listNonPersistentPartitionedTopics",
            Self::TopicStats => "topicStats",
            Self::TopicInternalStats => "topicInternalStats",
            Self::TopicPartitionedInternalStats => "topicPartitionedInternalStats",
            Self::TopicPartitions => "topicPartitions",
            Self::TopicPartitionedStats => "topicPartitionedStats",
            Self::LatestSchema => "latestSchema",
            Self::SchemaVersion => "schemaVersion",
            Self::NamespaceRetention => "namespaceRetention",
            Self::NamespaceMessageTtl => "namespaceMessageTtl",
            Self::NamespaceBacklogQuotaMap => "namespaceBacklogQuotaMap",
            Self::BrokerStatsTopics => "brokerStatsTopics",
            Self::ActiveBrokers => "activeBrokers",
            Self::BrokerRuntimeConfiguration => "brokerRuntimeConfiguration",
            Self::NamespaceInactiveTopicPolicies => "namespaceInactiveTopicPolicies",
            Self::NamespacePermissions => "namespacePermissions",
            Self::TopicInactiveTopicPoliciesApplied => "topicInactiveTopicPoliciesApplied",
            Self::TopicExamineMessage => "topicExamineMessage",
            Self::TopicLedgerEntry => "topicLedgerEntry",
            Self::TopicLastMessageId => "topicLastMessageId",
            Self::TopicMessageIdByTimestamp => "topicMessageIdByTimestamp",
            Self::CreateNonPartitionedTopic => "createNonPartitionedTopic",
            Self::CreatePartitionedTopic => "createPartitionedTopic",
        }
    }

    pub const fn spec(self) -> AdminOperationSpec {
        let (path_template, allowed_query, resource_scope) = match self {
            Self::BrokerVersion => (
                "/admin/v2/brokers/version",
                NO_QUERY,
                AdminResourceScope::Broker,
            ),
            Self::ListClusters => ("/admin/v2/clusters", NO_QUERY, AdminResourceScope::Topology),
            Self::ListTenants => ("/admin/v2/tenants", NO_QUERY, AdminResourceScope::Topology),
            Self::ListNamespaces => (
                "/admin/v2/namespaces/{tenant}",
                NO_QUERY,
                AdminResourceScope::Topology,
            ),
            Self::ListPersistentTopics => (
                "/admin/v2/persistent/{tenant}/{namespace}",
                NO_QUERY,
                AdminResourceScope::Topology,
            ),
            Self::ListPersistentPartitionedTopics => (
                "/admin/v2/persistent/{tenant}/{namespace}/partitioned",
                NO_QUERY,
                AdminResourceScope::Topology,
            ),
            Self::ListNonPersistentTopics => (
                "/admin/v2/non-persistent/{tenant}/{namespace}",
                NO_QUERY,
                AdminResourceScope::Topology,
            ),
            Self::ListNonPersistentPartitionedTopics => (
                "/admin/v2/non-persistent/{tenant}/{namespace}/partitioned",
                NO_QUERY,
                AdminResourceScope::Topology,
            ),
            Self::TopicStats => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/stats",
                TOPIC_STATS_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicInternalStats => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/internalStats",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicPartitionedInternalStats => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-internalStats",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicPartitions => (
                "/admin/v2/persistent/{tenant}/{namespace}/{topic}/partitions",
                PARTITION_METADATA_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicPartitionedStats => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitioned-stats",
                PARTITIONED_STATS_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::LatestSchema => (
                "/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema",
                NO_QUERY,
                AdminResourceScope::Schema,
            ),
            Self::SchemaVersion => (
                "/admin/v2/schemas/{tenant}/{namespace}/{topic}/schema/{version}",
                NO_QUERY,
                AdminResourceScope::Schema,
            ),
            Self::NamespaceRetention => (
                "/admin/v2/namespaces/{tenant}/{namespace}/retention",
                NO_QUERY,
                AdminResourceScope::NamespacePolicy,
            ),
            Self::NamespaceMessageTtl => (
                "/admin/v2/namespaces/{tenant}/{namespace}/messageTTL",
                NO_QUERY,
                AdminResourceScope::NamespacePolicy,
            ),
            Self::NamespaceBacklogQuotaMap => (
                "/admin/v2/namespaces/{tenant}/{namespace}/backlogQuotaMap",
                NO_QUERY,
                AdminResourceScope::NamespacePolicy,
            ),
            Self::BrokerStatsTopics => (
                "/admin/v2/broker-stats/topics",
                NO_QUERY,
                AdminResourceScope::Broker,
            ),
            Self::ActiveBrokers => (
                "/admin/v2/brokers/{cluster}",
                NO_QUERY,
                AdminResourceScope::Broker,
            ),
            Self::BrokerRuntimeConfiguration => (
                "/admin/v2/brokers/configuration/runtime",
                NO_QUERY,
                AdminResourceScope::Broker,
            ),
            Self::NamespaceInactiveTopicPolicies => (
                "/admin/v2/namespaces/{tenant}/{namespace}/inactiveTopicPolicies",
                NO_QUERY,
                AdminResourceScope::NamespacePolicy,
            ),
            Self::NamespacePermissions => (
                "/admin/v2/namespaces/{tenant}/{namespace}/permissions",
                NO_QUERY,
                AdminResourceScope::NamespacePolicy,
            ),
            Self::TopicInactiveTopicPoliciesApplied => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/inactiveTopicPolicies",
                INACTIVE_POLICIES_APPLIED_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicExamineMessage => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/examinemessage",
                EXAMINE_MESSAGE_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicLedgerEntry => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/ledger/{ledger}/entry/{entry}",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicLastMessageId => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/lastMessageId",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::TopicMessageIdByTimestamp => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/messageid/{timestamp}",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::CreateNonPartitionedTopic => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
            Self::CreatePartitionedTopic => (
                "/admin/v2/{domain}/{tenant}/{namespace}/{topic}/partitions",
                NO_QUERY,
                AdminResourceScope::Topic,
            ),
        };
        let (method, safety) = match self {
            Self::CreateNonPartitionedTopic | Self::CreatePartitionedTopic => {
                (AdminHttpMethod::Put, AdminOperationSafety::TopicCreateWrite)
            }
            _ => (
                AdminHttpMethod::Get,
                AdminOperationSafety::ObserveAdminReadOnlyNoReceive,
            ),
        };
        AdminOperationSpec {
            id: self.as_str(),
            method,
            path_template,
            allowed_query,
            timeout_ms: ADMIN_OPERATION_TIMEOUT_MS,
            max_response_bytes: ADMIN_RESPONSE_BODY_LIMIT_BYTES,
            resource_scope,
            safety,
        }
    }

    pub const fn load_class(self) -> TopicLoadClass {
        match self {
            Self::BrokerVersion
            | Self::ListClusters
            | Self::ListTenants
            | Self::ListNamespaces
            | Self::ListPersistentTopics
            | Self::ListPersistentPartitionedTopics
            | Self::ListNonPersistentTopics
            | Self::ListNonPersistentPartitionedTopics
            | Self::NamespaceRetention
            | Self::NamespaceMessageTtl
            | Self::NamespaceBacklogQuotaMap
            | Self::BrokerStatsTopics
            | Self::ActiveBrokers
            | Self::BrokerRuntimeConfiguration
            | Self::NamespaceInactiveTopicPolicies
            | Self::NamespacePermissions => TopicLoadClass::NonLoading,
            Self::TopicStats
            | Self::TopicInternalStats
            | Self::TopicPartitionedInternalStats
            | Self::TopicPartitions
            | Self::TopicPartitionedStats
            | Self::LatestSchema
            | Self::SchemaVersion
            | Self::TopicInactiveTopicPoliciesApplied
            | Self::TopicExamineMessage
            | Self::TopicLedgerEntry
            | Self::TopicLastMessageId
            | Self::TopicMessageIdByTimestamp => TopicLoadClass::Loading,
            Self::CreateNonPartitionedTopic | Self::CreatePartitionedTopic => TopicLoadClass::Write,
        }
    }
}

/// A validated request. It is crate-visible so the Admin adapter can use it,
/// but it cannot be constructed from a raw path outside this module; callers
/// use the typed builders below.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct AdminRequest {
    operation: AdminOperationId,
    method: AdminHttpMethod,
    path: String,
    query_profile: AdminQueryProfile,
    /// The query sent: the profile's fixed text, or for examinemessage the
    /// one parameterised query its validator accepts.
    query: String,
}

impl AdminRequest {
    fn build(
        operation: AdminOperationId,
        path: String,
        query_profile: AdminQueryProfile,
    ) -> Result<Self, BrokerError> {
        Self::build_with_query(
            operation,
            path,
            query_profile,
            query_profile.query_string().to_string(),
        )
    }

    fn build_with_query(
        operation: AdminOperationId,
        path: String,
        query_profile: AdminQueryProfile,
        query: String,
    ) -> Result<Self, BrokerError> {
        let request = Self {
            operation,
            method: operation.spec().method,
            path,
            query_profile,
            query,
        };
        validate_registered_request(operation, request.method, &request.path, &request.query)?;
        Ok(request)
    }

    /// `examinemessage?initialPosition=earliest|latest&messagePosition=N`:
    /// N counts from 1 at that end.
    pub(crate) fn topic_examine_message(
        topic: &TopicRef,
        latest: bool,
        position: u32,
    ) -> Result<Self, BrokerError> {
        if !topic.persistent {
            return Err(request_rejected(
                "messages are only stored on persistent topics",
            ));
        }
        let from = if latest { "latest" } else { "earliest" };
        Self::build_with_query(
            AdminOperationId::TopicExamineMessage,
            format!("/admin/v2/{}/examinemessage", topic.rest_path()),
            AdminQueryProfile::ExamineMessage,
            format!("initialPosition={from}&messagePosition={position}"),
        )
    }

    pub(crate) fn topic_ledger_entry(
        topic: &TopicRef,
        ledger_id: u64,
        entry_id: u64,
    ) -> Result<Self, BrokerError> {
        if !topic.persistent {
            return Err(request_rejected(
                "messages are only stored on persistent topics",
            ));
        }
        Self::build(
            AdminOperationId::TopicLedgerEntry,
            format!(
                "/admin/v2/{}/ledger/{ledger_id}/entry/{entry_id}",
                topic.rest_path()
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_last_message_id(topic: &TopicRef) -> Result<Self, BrokerError> {
        if !topic.persistent {
            return Err(request_rejected(
                "messages are only stored on persistent topics",
            ));
        }
        Self::build(
            AdminOperationId::TopicLastMessageId,
            format!("/admin/v2/{}/lastMessageId", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_message_id_by_timestamp(
        topic: &TopicRef,
        timestamp_ms: u64,
    ) -> Result<Self, BrokerError> {
        if !topic.persistent {
            return Err(request_rejected(
                "messages are only stored on persistent topics",
            ));
        }
        Self::build(
            AdminOperationId::TopicMessageIdByTimestamp,
            format!("/admin/v2/{}/messageid/{timestamp_ms}", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn broker_version() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::BrokerVersion,
            "/admin/v2/brokers/version".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_clusters() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListClusters,
            "/admin/v2/clusters".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_tenants() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListTenants,
            "/admin/v2/tenants".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_namespaces(tenant: &str) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListNamespaces,
            format!("/admin/v2/namespaces/{}", encode_rest_path_segment(tenant)),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_persistent_topics(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListPersistentTopics,
            format!(
                "/admin/v2/persistent/{}/{}",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_persistent_partitioned_topics(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListPersistentPartitionedTopics,
            format!(
                "/admin/v2/persistent/{}/{}/partitioned",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_non_persistent_topics(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListNonPersistentTopics,
            format!(
                "/admin/v2/non-persistent/{}/{}",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn list_non_persistent_partitioned_topics(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ListNonPersistentPartitionedTopics,
            format!(
                "/admin/v2/non-persistent/{}/{}/partitioned",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_stats(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicStats,
            format!("/admin/v2/{}/stats", topic.rest_path()),
            AdminQueryProfile::TopicStatsSafe,
        )
    }

    pub(crate) fn topic_stats_scoped(
        topic: &TopicRef,
        scope: AgeScope,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicStats,
            format!("/admin/v2/{}/stats", topic.rest_path()),
            match scope {
                AgeScope::Measured => AdminQueryProfile::TopicStatsSafe,
                AgeScope::NotMeasured => AdminQueryProfile::TopicStatsNoAge,
            },
        )
    }

    pub(crate) fn topic_internal_stats(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicInternalStats,
            format!("/admin/v2/{}/internalStats", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_partitioned_internal_stats(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicPartitionedInternalStats,
            format!("/admin/v2/{}/partitioned-internalStats", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_partitions(topic: &TopicRef) -> Result<Self, BrokerError> {
        if !topic.persistent {
            return Err(request_rejected(
                "partition metadata is only registered for persistent topics",
            ));
        }
        Self::build(
            AdminOperationId::TopicPartitions,
            format!("/admin/v2/{}/partitions", topic.rest_path()),
            AdminQueryProfile::PartitionMetadataSafe,
        )
    }

    pub(crate) fn topic_partitioned_stats(
        topic: &TopicRef,
        mode: PartitionedStatsMode,
    ) -> Result<Self, BrokerError> {
        if !topic.persistent {
            return Err(request_rejected(
                "partitioned stats are only registered for persistent topics",
            ));
        }
        let query_profile = match mode {
            PartitionedStatsMode::Aggregate => AdminQueryProfile::PartitionedStatsAggregate,
            PartitionedStatsMode::PerPartition => AdminQueryProfile::PartitionedStatsPerPartition,
        };
        Self::build(
            AdminOperationId::TopicPartitionedStats,
            format!("/admin/v2/{}/partitioned-stats", topic.rest_path()),
            query_profile,
        )
    }

    /// Both domains: Pulsar serves `partitioned-stats` for persistent and
    /// non-persistent partitioned topics alike (spec §4.6/§6.2 create both).
    pub(crate) fn topic_partitioned_stats_aggregate_scoped(
        topic: &TopicRef,
        scope: AgeScope,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicPartitionedStats,
            format!("/admin/v2/{}/partitioned-stats", topic.rest_path()),
            match scope {
                AgeScope::Measured => AdminQueryProfile::PartitionedStatsAggregateWithAge,
                AgeScope::NotMeasured => AdminQueryProfile::PartitionedStatsAggregateNoAge,
            },
        )
    }

    pub(crate) fn latest_schema(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::LatestSchema,
            format!(
                "/admin/v2/schemas/{}/{}/{}/schema",
                encode_rest_path_segment(&topic.tenant),
                encode_rest_path_segment(&topic.namespace),
                encode_rest_path_segment(&topic.topic)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn schema_version(topic: &TopicRef, version: u64) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::SchemaVersion,
            format!(
                "/admin/v2/schemas/{}/{}/{}/schema/{}",
                encode_rest_path_segment(&topic.tenant),
                encode_rest_path_segment(&topic.namespace),
                encode_rest_path_segment(&topic.topic),
                version
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn namespace_retention(tenant: &str, namespace: &str) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::NamespaceRetention,
            format!(
                "/admin/v2/namespaces/{}/{}/retention",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn namespace_message_ttl(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::NamespaceMessageTtl,
            format!(
                "/admin/v2/namespaces/{}/{}/messageTTL",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn namespace_backlog_quota_map(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::NamespaceBacklogQuotaMap,
            format!(
                "/admin/v2/namespaces/{}/{}/backlogQuotaMap",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn broker_stats_topics() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::BrokerStatsTopics,
            "/admin/v2/broker-stats/topics".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn active_brokers(cluster: &str) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::ActiveBrokers,
            format!("/admin/v2/brokers/{}", encode_rest_path_segment(cluster)),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn broker_runtime_configuration() -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::BrokerRuntimeConfiguration,
            "/admin/v2/brokers/configuration/runtime".to_string(),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn namespace_inactive_topic_policies(
        tenant: &str,
        namespace: &str,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::NamespaceInactiveTopicPolicies,
            format!(
                "/admin/v2/namespaces/{}/{}/inactiveTopicPolicies",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn namespace_permissions(tenant: &str, namespace: &str) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::NamespacePermissions,
            format!(
                "/admin/v2/namespaces/{}/{}/permissions",
                encode_rest_path_segment(tenant),
                encode_rest_path_segment(namespace)
            ),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn topic_inactive_topic_policies_applied(
        topic: &TopicRef,
    ) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::TopicInactiveTopicPoliciesApplied,
            format!("/admin/v2/{}/inactiveTopicPolicies", topic.rest_path()),
            AdminQueryProfile::InactivePoliciesApplied,
        )
    }

    pub(crate) fn create_non_partitioned_topic(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::CreateNonPartitionedTopic,
            format!("/admin/v2/{}", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    pub(crate) fn create_partitioned_topic(topic: &TopicRef) -> Result<Self, BrokerError> {
        Self::build(
            AdminOperationId::CreatePartitionedTopic,
            format!("/admin/v2/{}/partitions", topic.rest_path()),
            AdminQueryProfile::None,
        )
    }

    #[cfg(test)]
    pub(crate) fn operation(&self) -> AdminOperationId {
        self.operation
    }

    #[cfg(test)]
    pub(crate) fn method(&self) -> AdminHttpMethod {
        self.method
    }

    #[cfg(test)]
    pub(crate) fn path(&self) -> &str {
        &self.path
    }

    pub(crate) fn path_and_query(&self) -> String {
        if self.query.is_empty() {
            self.path.clone()
        } else {
            format!("{}?{}", self.path, self.query)
        }
    }

    #[cfg(test)]
    pub(crate) fn query_profile(&self) -> AdminQueryProfile {
        self.query_profile
    }

    pub(crate) fn spec(&self) -> AdminOperationSpec {
        self.operation.spec()
    }

    #[cfg(test)]
    pub(crate) fn with_path_for_test(mut self, path: String) -> Self {
        self.path = path;
        self
    }
}

fn request_rejected(reason: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: format!("Admin request rejected by the read-only allowlist: {reason}"),
        retryable: false,
    }
}

/// Validates the complete request tuple. This is `pub(crate)` for focused
/// negative tests and for typed builders; no adapter receives a raw-path API.
pub(crate) fn validate_registered_request(
    operation: AdminOperationId,
    method: AdminHttpMethod,
    path: &str,
    query: &str,
) -> Result<(), BrokerError> {
    let spec = operation.spec();
    if method != spec.method {
        return Err(request_rejected(
            "method does not match the registered operation",
        ));
    }
    if path.contains('?') || path.contains('#') || path.contains('\\') || path.contains("//") {
        return Err(request_rejected("path contains an unregistered delimiter"));
    }
    if !path_matches_template(spec.path_template, path) {
        return Err(request_rejected(
            "path does not match the registered operation template",
        ));
    }
    if !query_matches_registered_profile(operation, query) {
        return Err(request_rejected(
            "query does not match the registered query profile",
        ));
    }
    if query_has_duplicate_or_invalid_keys(query, spec.allowed_query) {
        return Err(request_rejected(
            "query contains an unregistered or duplicate key",
        ));
    }
    Ok(())
}

/// Maps an HTTP method + request target (path and optional query) back to
/// the registered operation it is, or `None` when it is not a registered
/// request. Used by recording-transport tests to prove which load class every
/// request a command issued belongs to.
pub fn classify_request_target(method: &str, target: &str) -> Option<AdminOperationId> {
    let method = match method {
        "GET" => AdminHttpMethod::Get,
        "PUT" => AdminHttpMethod::Put,
        "POST" => AdminHttpMethod::Post,
        "PATCH" => AdminHttpMethod::Patch,
        "DELETE" => AdminHttpMethod::Delete,
        _ => return None,
    };
    let (path, query) = target.split_once('?').unwrap_or((target, ""));
    AdminOperationId::all()
        .iter()
        .copied()
        .find(|operation| validate_registered_request(*operation, method, path, query).is_ok())
}

fn expected_query_profile(operation: AdminOperationId) -> &'static str {
    match operation {
        AdminOperationId::TopicStats => AdminQueryProfile::TopicStatsSafe.query_string(),
        AdminOperationId::TopicPartitions => {
            AdminQueryProfile::PartitionMetadataSafe.query_string()
        }
        AdminOperationId::TopicInactiveTopicPoliciesApplied => {
            AdminQueryProfile::InactivePoliciesApplied.query_string()
        }
        _ => AdminQueryProfile::None.query_string(),
    }
}

fn query_matches_registered_profile(operation: AdminOperationId, query: &str) -> bool {
    match operation {
        AdminOperationId::TopicStats => {
            query == AdminQueryProfile::TopicStatsSafe.query_string()
                || query == AdminQueryProfile::TopicStatsNoAge.query_string()
        }
        AdminOperationId::TopicPartitionedStats => [
            AdminQueryProfile::PartitionedStatsAggregate,
            AdminQueryProfile::PartitionedStatsPerPartition,
            AdminQueryProfile::PartitionedStatsAggregateWithAge,
            AdminQueryProfile::PartitionedStatsAggregateNoAge,
        ]
        .iter()
        .any(|profile| query == profile.query_string()),
        AdminOperationId::TopicExamineMessage => examine_query_is_valid(query),
        _ => query == expected_query_profile(operation),
    }
}

/// Exactly `initialPosition=earliest|latest&messagePosition=N`, N a plain
/// whole number from 1 to `EXAMINE_MAX_POSITION`.
fn examine_query_is_valid(query: &str) -> bool {
    let Some((from, position)) = query.split_once('&') else {
        return false;
    };
    let from_ok = matches!(from, "initialPosition=earliest" | "initialPosition=latest");
    let Some(number) = position.strip_prefix("messagePosition=") else {
        return false;
    };
    let canonical = !number.is_empty()
        && number.bytes().all(|byte| byte.is_ascii_digit())
        && !number.starts_with('0');
    from_ok
        && canonical
        && number
            .parse::<u32>()
            .is_ok_and(|value| (1..=EXAMINE_MAX_POSITION).contains(&value))
}

fn path_matches_template(template: &str, path: &str) -> bool {
    if !path.starts_with('/') {
        return false;
    }
    let expected: Vec<&str> = template.trim_start_matches('/').split('/').collect();
    let actual: Vec<&str> = path.trim_start_matches('/').split('/').collect();
    if expected.len() != actual.len() {
        return false;
    }
    expected
        .iter()
        .zip(actual)
        .all(|(template_segment, actual_segment)| {
            if let Some(name) = template_segment
                .strip_prefix('{')
                .and_then(|value| value.strip_suffix('}'))
            {
                if actual_segment.is_empty()
                    || unsafe_path_segment(actual_segment)
                    || !canonical_path_segment(actual_segment)
                {
                    return false;
                }
                if name == "domain" && !matches!(actual_segment, "persistent" | "non-persistent") {
                    return false;
                }
                if matches!(name, "version" | "ledger" | "entry" | "timestamp")
                    && !actual_segment.bytes().all(|byte| byte.is_ascii_digit())
                {
                    return false;
                }
                true
            } else {
                *template_segment == actual_segment
            }
        })
}

fn unsafe_path_segment(segment: &str) -> bool {
    if matches!(segment, "." | "..") {
        return true;
    }
    let Some(decoded) = decode_path_segment(segment) else {
        return true;
    };
    matches!(std::str::from_utf8(&decoded), Ok("." | ".."))
}

fn canonical_path_segment(segment: &str) -> bool {
    let Some(decoded) = decode_path_segment(segment) else {
        return false;
    };
    let Ok(decoded) = std::str::from_utf8(&decoded) else {
        return false;
    };
    encode_rest_path_segment(decoded) == segment
}

fn decode_path_segment(segment: &str) -> Option<Vec<u8>> {
    let mut decoded = Vec::with_capacity(segment.len());
    let bytes = segment.as_bytes();
    let mut index = 0;
    while index < bytes.len() {
        if bytes[index] == b'%' {
            if index + 2 >= bytes.len() {
                return None;
            }
            let high = hex_value(bytes[index + 1]);
            let low = hex_value(bytes[index + 2]);
            let (Some(high), Some(low)) = (high, low) else {
                return None;
            };
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(bytes[index]);
            index += 1;
        }
    }
    Some(decoded)
}

fn hex_value(value: u8) -> Option<u8> {
    match value {
        b'0'..=b'9' => Some(value - b'0'),
        b'a'..=b'f' => Some(value - b'a' + 10),
        b'A'..=b'F' => Some(value - b'A' + 10),
        _ => None,
    }
}

fn query_has_duplicate_or_invalid_keys(query: &str, allowed: &[&str]) -> bool {
    if query.is_empty() {
        return false;
    }
    let mut seen = Vec::new();
    for item in query.split('&') {
        let Some((key, value)) = item.split_once('=') else {
            return true;
        };
        if key.is_empty()
            || value.is_empty()
            || !allowed.contains(&key)
            || seen.contains(&key)
            || key.contains(['?', '#', '&'])
            || value.contains(['?', '#', '&'])
        {
            return true;
        }
        seen.push(key);
    }
    false
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ObserveDomain {
    Persistent,
    NonPersistent,
    Namespace,
    Broker,
}

impl ObserveDomain {
    fn as_str(self) -> &'static str {
        match self {
            Self::Persistent => "persistent",
            Self::NonPersistent => "non-persistent",
            Self::Namespace => "namespace",
            Self::Broker => "broker",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ObserveCacheIdentity {
    connection_id: String,
    environment_fingerprint: String,
    tenant: String,
    namespace: String,
    topic: Option<String>,
    domain: ObserveDomain,
    operation: AdminOperationId,
    query_profile: String,
    request_path: String,
}

impl ObserveCacheIdentity {
    #[cfg(test)]
    pub(crate) fn for_request(
        connection_id: impl Into<String>,
        environment_fingerprint: impl Into<String>,
        tenant: impl Into<String>,
        namespace: impl Into<String>,
        topic: Option<&str>,
        domain: ObserveDomain,
        request: &AdminRequest,
    ) -> Result<Self, BrokerError> {
        let connection_id = connection_id.into();
        let environment_fingerprint = environment_fingerprint.into();
        let tenant = tenant.into();
        let namespace = namespace.into();
        if connection_id.is_empty() || environment_fingerprint.is_empty() {
            return Err(request_rejected(
                "cache identity requires connection and environment fingerprints",
            ));
        }
        if !request_matches_cache_identity(request, &tenant, &namespace, topic, domain) {
            return Err(request_rejected(
                "cache identity dimensions do not match the registered request",
            ));
        }
        Ok(Self {
            connection_id,
            environment_fingerprint,
            tenant,
            namespace,
            topic: topic.map(str::to_string),
            domain,
            operation: request.operation(),
            query_profile: canonical_registered_query_profile(request.query_profile()),
            request_path: request.path().to_string(),
        })
    }

    pub fn canonical_key(&self) -> String {
        [
            ("connection", self.connection_id.as_str()),
            ("environment", self.environment_fingerprint.as_str()),
            ("tenant", self.tenant.as_str()),
            ("namespace", self.namespace.as_str()),
            ("topic", self.topic.as_deref().unwrap_or("<none>")),
            ("domain", self.domain.as_str()),
            ("operation", self.operation.as_str()),
            ("query", self.query_profile.as_str()),
            ("path", self.request_path.as_str()),
        ]
        .into_iter()
        .map(|(key, value)| format!("{key}={}", encode_identity_part(value)))
        .collect::<Vec<_>>()
        .join("|")
    }
}

#[cfg(test)]
fn request_matches_cache_identity(
    request: &AdminRequest,
    tenant: &str,
    namespace: &str,
    topic: Option<&str>,
    domain: ObserveDomain,
) -> bool {
    let Some(segments) = request
        .path
        .strip_prefix("/admin/v2/")
        .map(|path| path.split('/').collect::<Vec<_>>())
    else {
        return false;
    };
    let encoded = |raw: &str, actual: Option<&&str>| {
        actual.is_some_and(|actual| encode_rest_path_segment(raw) == **actual)
    };
    let topic_matches = |actual: Option<&&str>| {
        let Some(topic) = topic else { return false };
        encoded(topic, actual)
    };
    match request.operation() {
        AdminOperationId::BrokerVersion => {
            segments == ["brokers", "version"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::BrokerStatsTopics => {
            segments == ["broker-stats", "topics"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::ActiveBrokers => {
            segments.len() == 2
                && segments[0] == "brokers"
                && !["version", "configuration"].contains(&segments[1])
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::BrokerRuntimeConfiguration => {
            segments == ["brokers", "configuration", "runtime"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::ListClusters => {
            segments == ["clusters"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::ListTenants => {
            segments == ["tenants"]
                && tenant.is_empty()
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Broker
        }
        AdminOperationId::ListNamespaces => {
            segments.len() == 2
                && segments[0] == "namespaces"
                && encoded(tenant, segments.get(1))
                && namespace.is_empty()
                && topic.is_none()
                && domain == ObserveDomain::Namespace
        }
        AdminOperationId::ListPersistentTopics
        | AdminOperationId::ListPersistentPartitionedTopics => {
            let partitioned_suffix =
                request.operation() == AdminOperationId::ListPersistentPartitionedTopics;
            let expected_len = if partitioned_suffix { 4 } else { 3 };
            segments.len() == expected_len
                && segments[0] == "persistent"
                && encoded(tenant, segments.get(1))
                && encoded(namespace, segments.get(2))
                && (!partitioned_suffix || segments.get(3) == Some(&"partitioned"))
                && topic.is_none()
                && domain == ObserveDomain::Persistent
        }
        AdminOperationId::ListNonPersistentTopics
        | AdminOperationId::ListNonPersistentPartitionedTopics => {
            let partitioned_suffix =
                request.operation() == AdminOperationId::ListNonPersistentPartitionedTopics;
            let expected_len = if partitioned_suffix { 4 } else { 3 };
            segments.len() == expected_len
                && segments[0] == "non-persistent"
                && encoded(tenant, segments.get(1))
                && encoded(namespace, segments.get(2))
                && (!partitioned_suffix || segments.get(3) == Some(&"partitioned"))
                && topic.is_none()
                && domain == ObserveDomain::NonPersistent
        }
        AdminOperationId::TopicStats
        | AdminOperationId::TopicInternalStats
        | AdminOperationId::TopicPartitionedInternalStats
        | AdminOperationId::TopicPartitions
        | AdminOperationId::TopicPartitionedStats
        | AdminOperationId::TopicInactiveTopicPoliciesApplied => {
            let expected_domain = match segments.first().copied() {
                Some("persistent") => ObserveDomain::Persistent,
                Some("non-persistent") => ObserveDomain::NonPersistent,
                _ => return false,
            };
            let expected_suffix = match request.operation() {
                AdminOperationId::TopicStats => "stats",
                AdminOperationId::TopicInternalStats => "internalStats",
                AdminOperationId::TopicPartitionedInternalStats => "partitioned-internalStats",
                AdminOperationId::TopicPartitions => "partitions",
                AdminOperationId::TopicPartitionedStats => "partitioned-stats",
                AdminOperationId::TopicInactiveTopicPoliciesApplied => "inactiveTopicPolicies",
                _ => return false,
            };
            segments.len() == 5
                && encoded(tenant, segments.get(1))
                && encoded(namespace, segments.get(2))
                && topic_matches(segments.get(3))
                && segments.get(4) == Some(&expected_suffix)
                && domain == expected_domain
        }
        AdminOperationId::LatestSchema => {
            segments.len() == 5
                && segments[0] == "schemas"
                && encoded(tenant, segments.get(1))
                && encoded(namespace, segments.get(2))
                && topic_matches(segments.get(3))
                && segments[4] == "schema"
                && domain == ObserveDomain::Persistent
        }
        AdminOperationId::SchemaVersion => {
            segments.len() == 6
                && segments[0] == "schemas"
                && encoded(tenant, segments.get(1))
                && encoded(namespace, segments.get(2))
                && topic_matches(segments.get(3))
                && segments[4] == "schema"
                && segments[5].bytes().all(|byte| byte.is_ascii_digit())
                && domain == ObserveDomain::Persistent
        }
        AdminOperationId::NamespaceRetention
        | AdminOperationId::NamespaceMessageTtl
        | AdminOperationId::NamespaceBacklogQuotaMap
        | AdminOperationId::NamespaceInactiveTopicPolicies
        | AdminOperationId::NamespacePermissions => {
            segments.len() == 4
                && segments[0] == "namespaces"
                && encoded(tenant, segments.get(1))
                && encoded(namespace, segments.get(2))
                && topic.is_none()
                && domain == ObserveDomain::Namespace
        }
        // Writes and message reads are never cached: a message read stays in
        // the page that asked for it.
        AdminOperationId::CreateNonPartitionedTopic
        | AdminOperationId::CreatePartitionedTopic
        | AdminOperationId::TopicExamineMessage
        | AdminOperationId::TopicLedgerEntry
        | AdminOperationId::TopicLastMessageId
        | AdminOperationId::TopicMessageIdByTimestamp => false,
    }
}

#[cfg(test)]
fn canonical_registered_query_profile(profile: AdminQueryProfile) -> String {
    let pairs: Vec<(&str, &str)> = profile
        .query_string()
        .split('&')
        .filter_map(|item| item.split_once('='))
        .collect();
    canonical_query_profile(&pairs)
}

pub fn canonical_query_profile(pairs: &[(&str, &str)]) -> String {
    let mut normalized: Vec<(&str, &str)> = pairs.to_vec();
    normalized.sort_unstable();
    normalized
        .into_iter()
        .map(|(key, value)| {
            format!(
                "{}={}",
                encode_identity_part(key),
                encode_identity_part(value)
            )
        })
        .collect::<Vec<_>>()
        .join("&")
}

fn encode_identity_part(value: &str) -> String {
    const HEX: &[u8; 16] = b"0123456789ABCDEF";
    let mut encoded = String::with_capacity(value.len());
    for byte in value.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b'~') {
            encoded.push(byte as char);
        } else {
            encoded.push('%');
            encoded.push(HEX[(byte >> 4) as usize] as char);
            encoded.push(HEX[(byte & 0x0F) as usize] as char);
        }
    }
    encoded
}
