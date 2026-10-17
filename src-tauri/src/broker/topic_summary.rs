//! Pure aggregation behind the Topics table, summary row and Subscriptions
//! page (spec §4.1, §4.5, §6.1). The only inputs are the namespace topic
//! lists and the namespace's slice of `broker-stats/topics` — the two
//! non-loading sources Invariant 9 allows. One row per *logical* topic:
//! physical partitions are summed per logical topic exactly once. A listed
//! topic absent from the snapshot is idle and has no metrics; with no usable
//! snapshot every row is names-only (`Unknown`). No value here is ever
//! inferred: a field any contributing snapshot entry omitted is `None` with a
//! reason in `unknown_reasons`.
//!
//! This file owns the DTOs and the namespace-level assembly; the per-row
//! join of listed physical names against the snapshot lives in
//! `topic_summary_join.rs` (split to keep both files under the size cap).

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::{observe_error_value, ObserveStatus, ObserveValue};
use crate::broker::stats::SubscriptionType;
use crate::broker::stats_snapshot::NamespaceSnapshot;
use crate::broker::topic_folding::fold_topics;
use serde::Serialize;
use std::collections::{BTreeMap, HashSet};

pub use crate::broker::topic_summary_join::classify_row;
use crate::broker::topic_summary_join::classify_row_with;

/// Absence from the snapshot is only known for this connection's broker: a
/// topic owned by another broker looks the same, so the sentence names the
/// broker rather than asserting the topic is idle cluster-wide.
pub const IDLE_REASON: &str = "Not loaded on this broker; opening it may load it.";
pub const PARTITIONS_DELETED_REASON: &str =
    "Partitions deleted by the broker; only the partitioned metadata remains.";
/// A gap in the listed partition indices (Ruling B16): some partitions were
/// deleted, so even fully loaded metrics cover only part of the topic.
pub const PARTITION_GAP_REASON: &str =
    "Some partitions are no longer listed; metrics are lower bounds.";
/// Every row's `metrics` reason when the caller skipped the snapshot read
/// (Ruling F1: a poller that hit 401/403 on it keeps refreshing names only).
pub const SNAPSHOT_NOT_REQUESTED_REASON: &str =
    "Broker stats snapshot not requested for this refresh.";
/// `maxBacklog` reason for a measured topic with zero subscriptions
/// (Ruling F3): there is no slowest subscription, which is not "unknown".
pub const NO_SUBSCRIPTIONS_REASON: &str = "No subscriptions";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum TopicLoadState {
    Loaded,
    /// A partitioned topic with some but not all partitions in the snapshot;
    /// its metrics are lower bounds (`metrics_are_lower_bounds`).
    Partial,
    Idle,
    Unknown,
    PartitionsDeleted,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummarySubscriptionDto {
    pub name: String,
    pub sub_type: SubscriptionType,
    pub msg_backlog: Option<u64>,
    pub msg_rate_out: Option<f64>,
    pub consumer_count: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MaxBacklogDto {
    pub subscription: String,
    pub msg_backlog: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummaryMetricsDto {
    pub msg_rate_in: Option<f64>,
    pub msg_rate_out: Option<f64>,
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub storage_size: Option<u64>,
    pub publisher_count: Option<u64>,
    pub consumer_count: Option<u64>,
    pub subscriptions: Option<Vec<SummarySubscriptionDto>>,
    pub max_backlog: Option<MaxBacklogDto>,
    pub partitions_loaded: u32,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummaryRowDto {
    pub full_name: String,
    pub short_name: String,
    pub tenant: String,
    pub namespace: String,
    pub persistent: bool,
    pub partitioned: bool,
    pub partitions_listed: u32,
    pub load_state: TopicLoadState,
    /// `true` exactly when `load_state` is `Partial`: every metric (totals,
    /// per-subscription values, the subscription list and `max_backlog`) is
    /// summed over the loaded partitions only, so it is a lower bound — the
    /// partitions missing from this broker's snapshot still hold storage and
    /// backlog. Fully loaded and unpartitioned rows are `false`.
    pub metrics_are_lower_bounds: bool,
    pub metrics: Option<TopicSummaryMetricsDto>,
    pub unknown_reasons: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryCoverageDto {
    pub total: u64,
    pub loaded: u64,
    pub partial: u64,
    pub idle: u64,
    pub unknown: u64,
    pub partitions_deleted: u64,
}

/// `broker-stats/topics` is per broker; only the connection's own Admin
/// endpoint is read. Topics owned by another broker look idle (the safe
/// direction for Invariant 9: an extra confirm, never a missed one).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SnapshotScope {
    ConnectionBroker,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SnapshotStatusDto {
    /// `observed_at` is when this app received the snapshot, not when the
    /// broker generated it (the broker does not expose that); the data can be
    /// up to one more `statsUpdateFrequencyInSecs` older.
    Available {
        #[serde(rename = "observedAt")]
        observed_at: String,
        scope: SnapshotScope,
    },
    /// The read failed. `code` is the machine code a poller acts on (spec
    /// §6.1, Ruling F1): `AUTHENTICATION_FAILED`/`FORBIDDEN` stop automatic
    /// refresh of the snapshot, `RATE_LIMITED` backs off. The envelope itself
    /// still succeeds, because the lists did.
    Unavailable {
        status: ObserveStatus,
        code: BrokerErrorCode,
        reason: String,
    },
    /// The caller asked for names only (`include_snapshot: false`); no
    /// snapshot read was issued.
    NotRequested { reason: String },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StatsFrequencyDto {
    pub seconds: u64,
    pub assumed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum NonPersistentListing {
    Listed,
    NotListed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TopicSummariesDto {
    pub tenant: String,
    pub namespace: String,
    pub rows: Vec<TopicSummaryRowDto>,
    pub coverage: SummaryCoverageDto,
    pub snapshot: SnapshotStatusDto,
    pub non_persistent: NonPersistentListing,
    pub stats_update_frequency: StatsFrequencyDto,
}

pub struct NamespaceLists<'a> {
    pub persistent: &'a [String],
    pub persistent_partitioned: &'a [String],
    pub non_persistent: Option<(&'a [String], &'a [String])>,
}

pub struct SummaryInput<'a> {
    pub tenant: &'a str,
    pub namespace: &'a str,
    pub lists: NamespaceLists<'a>,
    /// `None` when the snapshot was not requested (names only).
    pub snapshot: Option<Result<&'a NamespaceSnapshot, &'a BrokerError>>,
    pub snapshot_observed_at: &'a str,
    pub stats_update_frequency: StatsFrequencyDto,
}

/// Status and reason for an unusable snapshot. The status mapping is the
/// shared `observe_error_value` (401/403 distinct, everything else unknown
/// unless proven unsupported); the reason names the snapshot as the source.
pub(crate) fn snapshot_unavailable(error: &BrokerError) -> (ObserveStatus, String) {
    let observed: ObserveValue<()> = observe_error_value(error, false);
    let detail = observed
        .reason
        .unwrap_or_else(|| format!("{:?}", error.code));
    (
        observed.status,
        format!("Broker stats snapshot unavailable ({detail})."),
    )
}

pub fn summarize_namespace(input: &SummaryInput<'_>) -> TopicSummariesDto {
    let mut partitioned: HashSet<&str> = input
        .lists
        .persistent_partitioned
        .iter()
        .map(String::as_str)
        .collect();
    let mut folded = fold_topics(input.lists.persistent, input.lists.persistent_partitioned);
    if let Some((all, parents)) = input.lists.non_persistent {
        partitioned.extend(parents.iter().map(String::as_str));
        folded.extend(fold_topics(all, parents));
    }
    folded.sort_by(|a, b| a.full_name.cmp(&b.full_name));

    let mut coverage = SummaryCoverageDto::default();
    let rows = folded
        .into_iter()
        .map(|topic| {
            let is_partitioned = partitioned.contains(topic.full_name.as_str());
            let physical = if is_partitioned {
                topic.partition_names.clone()
            } else {
                vec![topic.full_name.clone()]
            };
            let (load_state, metrics, unknown_reasons) =
                classify_row_with(is_partitioned, &physical, input.snapshot);
            coverage.total += 1;
            match load_state {
                TopicLoadState::Loaded => coverage.loaded += 1,
                TopicLoadState::Partial => coverage.partial += 1,
                TopicLoadState::Idle => coverage.idle += 1,
                TopicLoadState::Unknown => coverage.unknown += 1,
                TopicLoadState::PartitionsDeleted => coverage.partitions_deleted += 1,
            }
            TopicSummaryRowDto {
                partitions_listed: if is_partitioned {
                    physical.len() as u32
                } else {
                    0
                },
                full_name: topic.full_name,
                short_name: topic.short_name,
                tenant: topic.tenant,
                namespace: topic.namespace,
                persistent: topic.persistent,
                partitioned: is_partitioned,
                metrics_are_lower_bounds: load_state == TopicLoadState::Partial,
                load_state,
                metrics,
                unknown_reasons,
            }
        })
        .collect();

    let snapshot = match input.snapshot {
        Some(Ok(_)) => SnapshotStatusDto::Available {
            observed_at: input.snapshot_observed_at.to_string(),
            scope: SnapshotScope::ConnectionBroker,
        },
        Some(Err(error)) => {
            let (status, reason) = snapshot_unavailable(error);
            SnapshotStatusDto::Unavailable {
                status,
                code: error.code,
                reason,
            }
        }
        None => SnapshotStatusDto::NotRequested {
            reason: SNAPSHOT_NOT_REQUESTED_REASON.to_string(),
        },
    };
    TopicSummariesDto {
        tenant: input.tenant.to_string(),
        namespace: input.namespace.to_string(),
        rows,
        coverage,
        snapshot,
        non_persistent: if input.lists.non_persistent.is_some() {
            NonPersistentListing::Listed
        } else {
            NonPersistentListing::NotListed
        },
        stats_update_frequency: input.stats_update_frequency,
    }
}

#[cfg(test)]
#[path = "topic_summary_tests.rs"]
mod tests;
