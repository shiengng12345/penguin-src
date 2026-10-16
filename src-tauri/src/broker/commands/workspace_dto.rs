//! Wire DTOs for the session/open/workspace commands (split from
//! `workspace.rs` for the 400-line convention).

use crate::broker::inactive_policy::EffectiveInactivePolicy;
use crate::broker::observe::ObserveValue;
use crate::broker::topic_summary::TopicLoadState;
use serde::Serialize;

/// The §4.2 open rule's answer. `ConfirmRequired` carries the effective
/// policy (incl. `topicPolicyMayDiffer`, Ruling F5) the webview generates the
/// confirm sentence from; the topic is not opened until the user confirms.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum OpenTopicResultDto {
    Opened {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "loadState")]
        load_state: TopicLoadState,
        policy: ObserveValue<EffectiveInactivePolicy>,
        partitioned: bool,
        #[serde(rename = "partitionsListed")]
        partitions_listed: u32,
    },
    ConfirmRequired {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "loadState")]
        load_state: TopicLoadState,
        policy: ObserveValue<EffectiveInactivePolicy>,
        partitioned: bool,
        #[serde(rename = "partitionsListed")]
        partitions_listed: u32,
    },
    NotFound {
        #[serde(rename = "fullName")]
        full_name: String,
    },
}

use super::{TopicObserveDto, TopicObserveRequestDto};
use crate::broker::anomaly::{Anomaly, IndeterminateCheck};
use crate::broker::backlog_age::SubscriptionBacklogAge;
use crate::broker::internal_stats::InternalStats;
use crate::broker::ports::AgeScope;
use crate::broker::stats::TopicStats;
use serde::Deserialize;

/// What one workspace refresh reads (spec §6.1). `age_scope` is
/// `notMeasured` only for the per-topic fallback after a slow read.
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceRequestDto {
    pub age_scope: AgeScope,
    #[serde(default)]
    pub internal_stats: bool,
    #[serde(default)]
    pub inactive_policy: bool,
    #[serde(default)]
    pub observe: TopicObserveRequestDto,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionAgeDto {
    pub subscription: String,
    pub age: SubscriptionBacklogAge,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ObservedWorkspaceDto {
    pub full_name: String,
    pub partitioned: bool,
    pub age_scope: AgeScope,
    pub stats: TopicStats,
    pub partition_count: Option<u32>,
    /// Partitions in the namespace list when this refresh read it; `None`
    /// for a non-partitioned topic.
    pub partitions_listed: Option<u32>,
    /// The aggregate covers only part of the topic's partitions (spec §4.2;
    /// same meaning as the table row's `metricsAreLowerBounds`).
    pub metrics_are_lower_bounds: bool,
    pub subscription_ages: Vec<SubscriptionAgeDto>,
    pub internal: ObserveValue<InternalStats>,
    pub inactive_policy: ObserveValue<EffectiveInactivePolicy>,
    pub anomalies: Vec<Anomaly>,
    pub indeterminate: Vec<IndeterminateCheck>,
    pub observe: TopicObserveDto,
    pub stats_elapsed_ms: u64,
    pub observed_at: String,
}

/// The workspace read's answer. `Gone` and `PartitionsDeleted` are reported
/// only when the non-loading topic lists confirm them.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum TopicWorkspaceDto {
    Observed(Box<ObservedWorkspaceDto>),
    Gone {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "deletedByInactivePolicy")]
        deleted_by_inactive_policy: Option<bool>,
    },
    PartitionsDeleted {
        #[serde(rename = "fullName")]
        full_name: String,
        #[serde(rename = "deletedByInactivePolicy")]
        deleted_by_inactive_policy: Option<bool>,
    },
}
