//! Per-subscription backlog age for an opened topic (spec §6.1, Phase 0
//! V4b). `earliestMsgPublishTimeInBacklog` is the publish time (epoch ms) of
//! the oldest unacknowledged entry; `-1` means no backlog; `0` means the
//! scope did not request it. The age subtracts a broker/producer-stamped
//! time from this host's clock, so a negative result is clock skew and is
//! never clamped to zero (Invariant 6). The topic-level
//! `oldestBacklogMessageAgeSeconds` is not used (V1, V4b).

use crate::broker::anomaly::{Anomaly, AnomalyKind, IndeterminateCheck};
use crate::broker::ports::AgeScope;
use crate::broker::stats::TopicStats;
use serde::Serialize;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum SubscriptionBacklogAge {
    Measured {
        #[serde(rename = "ageMs")]
        age_ms: u64,
        #[serde(rename = "earliestPublishMs")]
        earliest_publish_ms: i64,
    },
    NoBacklog,
    NotMeasured,
    ClockSkew {
        #[serde(rename = "earliestPublishMs")]
        earliest_publish_ms: i64,
    },
    Unknown,
}

pub fn backlog_age_from(
    raw: Option<i64>,
    scope: AgeScope,
    observed_at_ms: i64,
) -> SubscriptionBacklogAge {
    match (scope, raw) {
        (AgeScope::NotMeasured, _) => SubscriptionBacklogAge::NotMeasured,
        (_, None) => SubscriptionBacklogAge::Unknown,
        (_, Some(-1)) => SubscriptionBacklogAge::NoBacklog,
        (_, Some(0)) => SubscriptionBacklogAge::NotMeasured,
        (_, Some(value)) if value > 0 => {
            let age = observed_at_ms - value;
            if age < 0 {
                SubscriptionBacklogAge::ClockSkew {
                    earliest_publish_ms: value,
                }
            } else {
                SubscriptionBacklogAge::Measured {
                    age_ms: age as u64,
                    earliest_publish_ms: value,
                }
            }
        }
        (_, Some(_)) => SubscriptionBacklogAge::Unknown,
    }
}

pub fn subscription_backlog_ages(
    raw: &Value,
    scope: AgeScope,
    observed_at_ms: i64,
) -> BTreeMap<String, SubscriptionBacklogAge> {
    raw.get("subscriptions")
        .and_then(Value::as_object)
        .map(|subscriptions| {
            subscriptions
                .iter()
                .map(|(name, sub)| {
                    let earliest = sub
                        .get("earliestMsgPublishTimeInBacklog")
                        .and_then(Value::as_i64);
                    let backlog = sub.get("msgBacklog").and_then(Value::as_u64);
                    let age = match backlog_age_from(earliest, scope, observed_at_ms) {
                        // `-1` ("no backlog") next to a reported backlog is
                        // contradictory evidence, never a measured "clear"
                        // (Invariant 6, task 1 review minor 2).
                        SubscriptionBacklogAge::NoBacklog if backlog.is_some_and(|n| n > 0) => {
                            SubscriptionBacklogAge::Unknown
                        }
                        age => age,
                    };
                    (name.clone(), age)
                })
                .collect()
        })
        .unwrap_or_default()
}

/// `BacklogOlderThanThreshold` per subscription (review C1): the only age
/// source an opened topic trusts. A reported backlog of `0` needs no age; any
/// other subscription whose age is not measured is indeterminate with the
/// reason, never "clear" (Invariant 6). A `NoBacklog` age on a subscription
/// that reports a backlog is contradictory and indeterminate too.
pub fn subscription_age_checks(
    topic: &str,
    stats: &TopicStats,
    ages: &BTreeMap<String, SubscriptionBacklogAge>,
    threshold_secs: i64,
) -> (Vec<Anomaly>, Vec<IndeterminateCheck>) {
    let mut anomalies = Vec::new();
    let mut indeterminate = Vec::new();
    let threshold_ms = u64::try_from(threshold_secs)
        .unwrap_or(0)
        .saturating_mul(1_000);
    for sub in &stats.subscriptions {
        if sub.msg_backlog == Some(0) {
            continue;
        }
        let age = ages
            .get(&sub.name)
            .copied()
            .unwrap_or(SubscriptionBacklogAge::Unknown);
        let reason = match age {
            SubscriptionBacklogAge::Measured { age_ms, .. } => {
                if age_ms >= threshold_ms {
                    anomalies.push(Anomaly {
                        kind: AnomalyKind::BacklogOlderThanThreshold,
                        topic: topic.to_string(),
                        subscription: Some(sub.name.clone()),
                        detail: format!("Subscription \"{}\" has a backlog entry older than the {threshold_secs}s threshold.", sub.name),
                        observed_value: format!("oldest backlog entry is {}s old (threshold {threshold_secs}s)", age_ms / 1_000),
                    });
                }
                continue;
            }
            SubscriptionBacklogAge::NoBacklog => match sub.msg_backlog {
                Some(backlog) if backlog > 0 => {
                    "the broker reported no backlog age although this subscription has a backlog"
                }
                _ => continue,
            },
            SubscriptionBacklogAge::NotMeasured => "the backlog age was not measured for this read",
            SubscriptionBacklogAge::ClockSkew { .. } => {
                "the broker's publish time is ahead of this host's clock"
            }
            SubscriptionBacklogAge::Unknown => {
                "the broker did not report a usable backlog age for this subscription"
            }
        };
        indeterminate.push(IndeterminateCheck {
            kind: AnomalyKind::BacklogOlderThanThreshold,
            topic: topic.to_string(),
            subscription: Some(sub.name.clone()),
            reason: reason.to_string(),
        });
    }
    (anomalies, indeterminate)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const NOW: i64 = 1_792_160_300_000;

    #[test]
    fn a_positive_publish_time_is_an_age_measured_from_observed_at() {
        assert_eq!(
            backlog_age_from(Some(1_792_160_213_695), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::Measured {
                age_ms: 86_305,
                earliest_publish_ms: 1_792_160_213_695
            }
        );
    }

    #[test]
    fn minus_one_means_no_backlog_and_zero_means_not_measured() {
        assert_eq!(
            backlog_age_from(Some(-1), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::NoBacklog
        );
        assert_eq!(
            backlog_age_from(Some(0), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::NotMeasured
        );
        assert_eq!(
            backlog_age_from(Some(5), AgeScope::NotMeasured, NOW),
            SubscriptionBacklogAge::NotMeasured
        );
        assert_eq!(
            backlog_age_from(None, AgeScope::Measured, NOW),
            SubscriptionBacklogAge::Unknown
        );
        assert_eq!(
            backlog_age_from(Some(-7), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::Unknown
        );
    }

    #[test]
    fn a_future_publish_time_is_clock_skew_never_zero() {
        let future = NOW + 2_000;
        assert_eq!(
            backlog_age_from(Some(future), AgeScope::Measured, NOW),
            SubscriptionBacklogAge::ClockSkew {
                earliest_publish_ms: future
            }
        );
        assert_eq!(
            serde_json::to_value(SubscriptionBacklogAge::ClockSkew {
                earliest_publish_ms: future
            })
            .unwrap(),
            json!({"state": "clockSkew", "earliestPublishMs": future})
        );
    }

    #[test]
    fn ages_are_read_per_subscription_from_the_raw_stats() {
        let raw = json!({"subscriptions": {
            "backlogged": {"earliestMsgPublishTimeInBacklog": NOW - 1_000},
            "caught-up": {"earliestMsgPublishTimeInBacklog": -1},
            "withheld": {}
        }});
        let ages = subscription_backlog_ages(&raw, AgeScope::Measured, NOW);
        assert_eq!(
            ages["backlogged"],
            SubscriptionBacklogAge::Measured {
                age_ms: 1_000,
                earliest_publish_ms: NOW - 1_000
            }
        );
        assert_eq!(ages["caught-up"], SubscriptionBacklogAge::NoBacklog);
        assert_eq!(ages["withheld"], SubscriptionBacklogAge::Unknown);
        assert_eq!(
            serde_json::to_value(ages["backlogged"]).unwrap(),
            json!({"state": "measured", "ageMs": 1_000, "earliestPublishMs": NOW - 1_000})
        );
    }

    fn stats_with(subscriptions: serde_json::Value) -> crate::broker::stats::TopicStats {
        let raw = json!({"oldestBacklogMessageAgeSeconds": -1, "subscriptions": subscriptions});
        crate::broker::stats::parse_topic_stats_with_scope(
            &raw,
            crate::broker::stats::TOPIC_STATS_REQUEST_SCOPE,
        )
        .unwrap()
    }

    #[test]
    fn thresholds_use_per_subscription_ages_never_the_topic_level_field() {
        use crate::broker::anomaly::AnomalyKind;
        let stats = stats_with(json!({
            "late": {"msgBacklog": 5, "consumers": [], "earliestMsgPublishTimeInBacklog": NOW - 7_200_000},
            "fresh": {"msgBacklog": 2, "consumers": [], "earliestMsgPublishTimeInBacklog": NOW - 10_000},
            "skewed": {"msgBacklog": 3, "consumers": [], "earliestMsgPublishTimeInBacklog": NOW + 5_000},
            "empty": {"msgBacklog": 0, "consumers": [], "earliestMsgPublishTimeInBacklog": 0},
            "clean": {"msgBacklog": 0, "consumers": [], "earliestMsgPublishTimeInBacklog": -1}
        }));
        // The topic-level -1 must not read as a measured "no backlog".
        assert_eq!(
            stats.oldest_backlog_message_age,
            crate::broker::stats::BacklogAge::Unknown
        );
        let raw = json!({"subscriptions": {
            "late": {"earliestMsgPublishTimeInBacklog": NOW - 7_200_000},
            "fresh": {"earliestMsgPublishTimeInBacklog": NOW - 10_000},
            "skewed": {"earliestMsgPublishTimeInBacklog": NOW + 5_000},
            "empty": {"earliestMsgPublishTimeInBacklog": 0},
            "clean": {"earliestMsgPublishTimeInBacklog": -1}
        }});
        let ages = subscription_backlog_ages(&raw, AgeScope::Measured, NOW);
        let (anomalies, indeterminate) = subscription_age_checks("orders", &stats, &ages, 3_600);
        assert_eq!(anomalies.len(), 1, "{anomalies:?}");
        assert_eq!(anomalies[0].kind, AnomalyKind::BacklogOlderThanThreshold);
        assert_eq!(anomalies[0].subscription.as_deref(), Some("late"));
        assert_eq!(
            anomalies[0].observed_value,
            "oldest backlog entry is 7200s old (threshold 3600s)"
        );
        assert_eq!(indeterminate.len(), 1, "{indeterminate:?}");
        assert_eq!(indeterminate[0].subscription.as_deref(), Some("skewed"));
        assert!(
            indeterminate[0].reason.contains("clock"),
            "{}",
            indeterminate[0].reason
        );
        let (_, not_measured) = subscription_age_checks(
            "orders",
            &stats,
            &subscription_backlog_ages(&raw, AgeScope::NotMeasured, NOW),
            3_600,
        );
        let named: Vec<_> = not_measured
            .iter()
            .map(|c| c.subscription.clone().unwrap())
            .collect();
        assert_eq!(
            named,
            ["fresh", "late", "skewed"],
            "a reported backlog of 0 needs no age"
        );
    }

    /// Review minor 2 (Invariant 6): `-1` says "no backlog" while the same
    /// subscription reports a backlog. Contradictory evidence is never
    /// "clear": the age is `Unknown` and the threshold check says why.
    #[test]
    fn a_no_backlog_age_on_a_subscription_with_a_backlog_is_never_clear() {
        let stats = stats_with(json!({
            "stuck": {"msgBacklog": 4, "consumers": [], "earliestMsgPublishTimeInBacklog": -1}
        }));
        let raw = json!({"subscriptions": {
            "stuck": {"msgBacklog": 4, "earliestMsgPublishTimeInBacklog": -1},
            "idle": {"msgBacklog": 0, "earliestMsgPublishTimeInBacklog": -1}
        }});
        let ages = subscription_backlog_ages(&raw, AgeScope::Measured, NOW);
        assert_eq!(ages["stuck"], SubscriptionBacklogAge::Unknown);
        assert_eq!(ages["idle"], SubscriptionBacklogAge::NoBacklog);

        // Also when the caller's age map still says `NoBacklog`.
        let direct = BTreeMap::from([("stuck".to_string(), SubscriptionBacklogAge::NoBacklog)]);
        for (ages, reason) in [
            (
                ages,
                "the broker did not report a usable backlog age for this subscription",
            ),
            (
                direct,
                "the broker reported no backlog age although this subscription has a backlog",
            ),
        ] {
            let (anomalies, indeterminate) =
                subscription_age_checks("orders", &stats, &ages, 3_600);
            assert!(anomalies.is_empty(), "{anomalies:?}");
            assert_eq!(indeterminate.len(), 1, "{indeterminate:?}");
            assert_eq!(indeterminate[0].subscription.as_deref(), Some("stuck"));
            assert_eq!(indeterminate[0].reason, reason);
        }
    }

    /// Review minor 4: a subscription with a backlog that has no entry in
    /// the age map is indeterminate with the "not reported" reason.
    #[test]
    fn a_subscription_missing_from_the_age_map_is_indeterminate() {
        let stats = stats_with(json!({
            "orphan": {"msgBacklog": 3, "consumers": []}
        }));
        let (anomalies, indeterminate) =
            subscription_age_checks("orders", &stats, &BTreeMap::new(), 3_600);
        assert!(anomalies.is_empty(), "{anomalies:?}");
        assert_eq!(indeterminate.len(), 1, "{indeterminate:?}");
        assert_eq!(indeterminate[0].subscription.as_deref(), Some("orphan"));
        assert_eq!(
            indeterminate[0].reason,
            "the broker did not report a usable backlog age for this subscription"
        );
    }
}
