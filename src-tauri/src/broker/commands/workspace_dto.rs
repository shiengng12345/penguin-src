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

/// Golden wire shapes for the open and workspace answers (Plan 1b Task 8);
/// `tests/broker-console-workspace-contracts.test.mjs` parses the same files
/// with `@penguin/broker-contracts`.
#[cfg(test)]
mod golden {
    use super::*;
    use crate::broker::anomaly::AnomalyKind;
    use crate::broker::inactive_policy::InactivePolicySource;
    use crate::broker::observe::ObserveFreshness;
    use crate::broker::runtime_settings::InactiveTopicDeleteMode;
    use crate::broker::stats::{parse_topic_stats_with_scope, stats_scope_for};
    use crate::broker::wire_golden::assert_golden;

    const AT: &str = "2026-10-16T08:00:00+00:00";
    const STATS: &str = include_str!("../../../tests/fixtures/broker/topic-stats.json");
    const INTERNAL: &str = include_str!("../../../tests/fixtures/broker/topic-internal-stats.json");

    /// The Phase 0 V6b broker policy; Ruling F5: local Pulsar 4.2.4 reports
    /// `topicLevelPoliciesEnabled=true`, so a topic policy may differ.
    fn policy(deletes: bool, may_differ: bool) -> ObserveValue<EffectiveInactivePolicy> {
        ObserveValue::known(
            EffectiveInactivePolicy {
                deletes,
                mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
                max_inactive_seconds: Some(60),
                check_frequency_seconds: Some(60),
                source: InactivePolicySource::Broker,
                partitioned_metadata_deleted: Some(false),
                topic_policy_may_differ: may_differ,
            },
            ObserveFreshness::Live,
            AT,
        )
    }

    fn json<T: serde::Serialize>(value: T) -> serde_json::Value {
        serde_json::to_value(value).unwrap()
    }

    #[test]
    fn open_results_match_the_golden_file() {
        let cases = serde_json::json!({
            "confirmRequired": json(OpenTopicResultDto::ConfirmRequired {
                full_name: "persistent://public/p1/idle".into(),
                load_state: TopicLoadState::Idle,
                policy: policy(true, true),
                partitioned: false,
                partitions_listed: 0,
            }),
            // Ruling B16: a gap in the listed partition indices is partial.
            "confirmRequiredPartial": json(OpenTopicResultDto::ConfirmRequired {
                full_name: "persistent://public/p1/gapped".into(),
                load_state: TopicLoadState::Partial,
                policy: ObserveValue::forbidden("namespace inactive-topic policy: permission denied"),
                partitioned: true,
                partitions_listed: 2,
            }),
            "opened": json(OpenTopicResultDto::Opened {
                full_name: "persistent://public/p1/events".into(),
                load_state: TopicLoadState::Loaded,
                policy: policy(false, false),
                partitioned: true,
                partitions_listed: 3,
            }),
            "notFound": json(OpenTopicResultDto::NotFound {
                full_name: "persistent://public/p1/missing".into(),
            }),
        });
        assert_golden("open-topic-results.wire.json", &cases);
    }

    fn observed_plain() -> TopicWorkspaceDto {
        let raw: serde_json::Value = serde_json::from_str(STATS).unwrap();
        let internal_raw: serde_json::Value = serde_json::from_str(INTERNAL).unwrap();
        let stats =
            parse_topic_stats_with_scope(&raw, stats_scope_for(AgeScope::Measured)).unwrap();
        let age = |subscription: &str, age| SubscriptionAgeDto {
            subscription: subscription.into(),
            age,
        };
        TopicWorkspaceDto::Observed(Box::new(ObservedWorkspaceDto {
            full_name: "persistent://public/default/fpms_topup".into(),
            partitioned: false,
            age_scope: AgeScope::Measured,
            // The workspace replaces the topic-level age check with
            // per-subscription ones (`subscription_age_checks`).
            anomalies: vec![Anomaly {
                kind: AnomalyKind::BacklogOlderThanThreshold,
                topic: "fpms_topup".into(),
                subscription: Some("measured".into()),
                detail:
                    "Subscription \"measured\" has a backlog entry older than the 60s threshold."
                        .into(),
                observed_value: "oldest backlog entry is 86s old (threshold 60s)".into(),
            }],
            indeterminate: vec![IndeterminateCheck {
                kind: AnomalyKind::BacklogOlderThanThreshold,
                topic: "fpms_topup".into(),
                subscription: Some("skewed".into()),
                reason: "the broker's publish time is ahead of this host's clock".into(),
            }],
            stats,
            partition_count: None,
            partitions_listed: None,
            metrics_are_lower_bounds: false,
            subscription_ages: vec![
                age(
                    "measured",
                    SubscriptionBacklogAge::Measured {
                        age_ms: 86_305,
                        earliest_publish_ms: 1_792_160_213_695,
                    },
                ),
                age(
                    "skewed",
                    SubscriptionBacklogAge::ClockSkew {
                        earliest_publish_ms: 1_792_160_400_000,
                    },
                ),
                age("drained", SubscriptionBacklogAge::NoBacklog),
                age("unreported", SubscriptionBacklogAge::Unknown),
            ],
            internal: ObserveValue::known(
                crate::broker::internal_stats::parse_internal_stats(&internal_raw).unwrap(),
                ObserveFreshness::Live,
                AT,
            ),
            inactive_policy: policy(true, false),
            observe: TopicObserveDto::not_requested(),
            stats_elapsed_ms: 12,
            observed_at: AT.into(),
        }))
    }

    /// A partitioned topic with 2 of its 3 partitions listed: the aggregate
    /// covers part of the topic, so its metrics are lower bounds.
    fn observed_lower_bounds() -> TopicWorkspaceDto {
        let raw: serde_json::Value = serde_json::from_str(STATS).unwrap();
        let stats =
            parse_topic_stats_with_scope(&raw, stats_scope_for(AgeScope::NotMeasured)).unwrap();
        TopicWorkspaceDto::Observed(Box::new(ObservedWorkspaceDto {
            full_name: "persistent://public/p1/events".into(),
            partitioned: true,
            age_scope: AgeScope::NotMeasured,
            anomalies: Vec::new(),
            indeterminate: Vec::new(),
            stats,
            partition_count: Some(3),
            partitions_listed: Some(2),
            metrics_are_lower_bounds: true,
            subscription_ages: vec![SubscriptionAgeDto {
                subscription: "billing".into(),
                age: SubscriptionBacklogAge::NotMeasured,
            }],
            internal: ObserveValue::not_requested(
                "Ledger detail is not read for a partitioned topic in Phase 1.",
            ),
            inactive_policy: ObserveValue::not_requested(
                "The effective inactive-topic policy was not requested.",
            ),
            observe: TopicObserveDto::not_requested(),
            stats_elapsed_ms: 340,
            observed_at: AT.into(),
        }))
    }

    #[test]
    fn workspace_answers_match_the_golden_file() {
        let cases = serde_json::json!({
            "observed": json(observed_plain()),
            "observedLowerBounds": json(observed_lower_bounds()),
            "gone": json(TopicWorkspaceDto::Gone {
                full_name: "persistent://public/p1/orders".into(),
                deleted_by_inactive_policy: Some(true),
            }),
            // Ruling B18: a topic policy may differ and no applied policy was
            // observed in this open, so the verdict is unknown.
            "partitionsDeleted": json(TopicWorkspaceDto::PartitionsDeleted {
                full_name: "persistent://public/p1/ghost".into(),
                deleted_by_inactive_policy: None,
            }),
        });
        assert_golden("topic-workspace.wire.json", &cases);
    }
}
