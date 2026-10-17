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

    /// The workspace's clock for the observed cases: `AT` in epoch ms (ages
    /// and publish times below are relative to it).
    const NOW_MS: i64 = 1_792_137_600_000;

    /// (name, msgBacklog, earliestMsgPublishTimeInBacklog or absent, type,
    /// one connected consumer with 2 unacked at 1.5 msg/s).
    type Sub<'a> = (&'a str, u64, Option<i64>, &'a str, bool);

    /// A real Pulsar 4.2.4 `/stats` body (`topic-stats.json`) with one
    /// publisher and `subscriptions` replaced by `subscriptions`, each built
    /// from that body's own subscription entry (Ruling G1, review I3).
    fn stats_body(subscriptions: &[Sub]) -> serde_json::Value {
        let mut raw: serde_json::Value = serde_json::from_str(STATS).unwrap();
        let template = raw["subscriptions"]
            .as_object()
            .unwrap()
            .values()
            .next()
            .unwrap()
            .clone();
        let mut subs = serde_json::Map::new();
        for &(name, backlog, earliest, sub_type, consumer) in subscriptions {
            let mut sub = template.clone();
            sub["msgBacklog"] = backlog.into();
            sub["type"] = sub_type.into();
            if consumer {
                sub["unackedMessages"] = 2.into();
                sub["msgRateOut"] = 1.5.into();
            }
            match earliest {
                Some(ms) => sub["earliestMsgPublishTimeInBacklog"] = ms.into(),
                None => {
                    sub.as_object_mut()
                        .unwrap()
                        .remove("earliestMsgPublishTimeInBacklog");
                }
            }
            if consumer {
                sub["consumers"] = serde_json::json!([{
                    "msgRateOut": 1.5, "msgThroughputOut": 150.0, "bytesOutCounter": 1000, "msgOutCounter": 10,
                    "msgRateRedeliver": 0.0, "availablePermits": 1000, "unackedMessages": 2,
                    "blockedConsumerOnUnackedMsgs": false, "consumerName": "c-1",
                    "address": "/10.0.0.5:5555", "connectedSince": "2026-10-16T07:00:00Z",
                    "clientVersion": "Pulsar-Java-v4.2.4", "metadata": {}
                }]);
            }
            subs.insert(name.into(), sub);
        }
        raw["subscriptions"] = subs.into();
        raw["msgRateIn"] = 2.5.into();
        // The topic's dispatch rate is the sum of its subscriptions' rates.
        let consumed = subscriptions.iter().filter(|sub| sub.4).count();
        raw["msgRateOut"] = (1.5 * consumed as f64).into();
        raw["publishers"] = serde_json::json!([{
            "accessMode": "Shared", "msgRateIn": 2.5, "msgThroughputIn": 250.0, "averageMsgSize": 100.0,
            "producerId": 0, "producerName": "p-1", "address": "/127.0.0.1:50000",
            "connectedSince": "2026-10-16T07:00:00Z", "clientVersion": "Pulsar-Java-v4.2.4", "metadata": {}
        }]);
        raw
    }

    /// Every field the workspace derives from `raw` goes through the
    /// production steps (`subscription_backlog_ages`, `workspace_checks`,
    /// `partition_coverage`), so the golden is a state the backend produces.
    fn observed(
        full_name: &str,
        raw: &serde_json::Value,
        scope: AgeScope,
        listed: Option<&[String]>,
    ) -> ObservedWorkspaceDto {
        use super::super::{partition_coverage, workspace_checks};
        use crate::broker::backlog_age::subscription_backlog_ages;
        let stats = parse_topic_stats_with_scope(raw, stats_scope_for(scope)).unwrap();
        let ages = subscription_backlog_ages(raw, scope, NOW_MS);
        let short_name = full_name.rsplit('/').next().unwrap();
        let (anomalies, indeterminate) = workspace_checks(short_name, &stats, &ages);
        let (partition_count, partitions_listed, metrics_are_lower_bounds) =
            partition_coverage(raw, listed);
        ObservedWorkspaceDto {
            full_name: full_name.into(),
            partitioned: listed.is_some(),
            age_scope: scope,
            stats,
            partition_count,
            partitions_listed,
            metrics_are_lower_bounds,
            subscription_ages: ages
                .into_iter()
                .map(|(subscription, age)| SubscriptionAgeDto { subscription, age })
                .collect(),
            internal: ObserveValue::not_requested("Ledger detail was not requested."),
            inactive_policy: ObserveValue::not_requested(
                "The effective inactive-topic policy was not requested.",
            ),
            anomalies,
            indeterminate,
            observe: TopicObserveDto::not_requested(),
            stats_elapsed_ms: 12,
            observed_at: AT.into(),
        }
    }

    /// A plain topic, measured scope: `billing` (no consumers) 2 min old
    /// (anomaly), `audit` stamped ahead of this host's clock (indeterminate),
    /// `drained` with no backlog (no check), `unreported` without the age
    /// field (indeterminate). Plan 1e's `BUSY` is `billing` + `audit`.
    fn observed_plain() -> TopicWorkspaceDto {
        let raw = stats_body(&[
            ("billing", 14, Some(NOW_MS - 120_000), "Shared", false),
            ("audit", 3, Some(NOW_MS + 100_000), "Failover", true),
            ("drained", 0, Some(-1), "Exclusive", true),
            ("unreported", 5, None, "Shared", false),
        ]);
        let internal_raw: serde_json::Value = serde_json::from_str(INTERNAL).unwrap();
        let mut dto = observed(
            "persistent://public/p1/orders",
            &raw,
            AgeScope::Measured,
            None,
        );
        dto.internal = ObserveValue::known(
            crate::broker::internal_stats::parse_internal_stats(&internal_raw).unwrap(),
            ObserveFreshness::Live,
            AT,
        );
        dto.inactive_policy = policy(true, false);
        TopicWorkspaceDto::Observed(Box::new(dto))
    }

    /// A partitioned topic whose aggregate (`partitioned-stats`, V2 shape)
    /// reports 3 partitions while 2 are listed: lower bounds, no-age scope.
    fn observed_lower_bounds() -> TopicWorkspaceDto {
        let mut raw = stats_body(&[("billing", 7, Some(0), "Failover", true)]);
        raw["metadata"] = serde_json::json!({"partitions": 3, "deleted": false});
        raw["partitions"] = serde_json::json!({});
        let listed: Vec<String> = (0..2)
            .map(|i| format!("persistent://public/p1/events-partition-{i}"))
            .collect();
        let mut dto = observed(
            "persistent://public/p1/events",
            &raw,
            AgeScope::NotMeasured,
            Some(&listed),
        );
        dto.internal = ObserveValue::not_requested(
            "Ledger detail is not read for a partitioned topic in Phase 1.",
        );
        dto.stats_elapsed_ms = 340;
        TopicWorkspaceDto::Observed(Box::new(dto))
    }

    #[test]
    fn workspace_answers_match_the_golden_file() {
        let at_ms = chrono::DateTime::parse_from_rfc3339(AT)
            .unwrap()
            .timestamp_millis();
        assert_eq!(at_ms, NOW_MS, "the golden clock is AT");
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
