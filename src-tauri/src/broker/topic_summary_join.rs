//! The per-row join behind `topic_summary`: a logical topic's listed
//! physical names are looked up in the namespace snapshot by *exact* full
//! name (no decoding, no pattern-guessing) and the entries found are summed
//! once. Absence from the snapshot means idle; a field any contributing
//! entry omitted stays `None` with a reason — never a partial sum shown as
//! complete (Invariant 6).

use crate::broker::envelope::BrokerError;
use crate::broker::stats::SubscriptionType;
use crate::broker::stats_snapshot::{NamespaceSnapshot, SnapshotTopic};
use crate::broker::topic_folding::partition_suffix;
use crate::broker::topic_summary::{
    snapshot_unavailable, MaxBacklogDto, SummarySubscriptionDto, TopicLoadState,
    TopicSummaryMetricsDto, IDLE_REASON, NO_SUBSCRIPTIONS_REASON, PARTITIONS_DELETED_REASON,
    PARTITION_GAP_REASON, SNAPSHOT_NOT_REQUESTED_REASON,
};
use std::collections::BTreeMap;

type Reasons = BTreeMap<String, String>;

/// Classifies one logical topic from its listed physical names. Reused by
/// the Plan 1b open rule, so it depends only on the lists and the snapshot.
pub fn classify_row(
    is_partitioned: bool,
    physical: &[String],
    snapshot: Result<&NamespaceSnapshot, &BrokerError>,
) -> (TopicLoadState, Option<TopicSummaryMetricsDto>, Reasons) {
    classify_row_with(is_partitioned, physical, Some(snapshot))
}

/// `classify_row` for a summary whose snapshot may not have been requested
/// (`None`): every row is then names only, like an unavailable snapshot.
pub(crate) fn classify_row_with(
    is_partitioned: bool,
    physical: &[String],
    snapshot: Option<Result<&NamespaceSnapshot, &BrokerError>>,
) -> (TopicLoadState, Option<TopicSummaryMetricsDto>, Reasons) {
    let mut reasons = Reasons::new();
    if is_partitioned && physical.is_empty() {
        reasons.insert("metrics".to_string(), PARTITIONS_DELETED_REASON.to_string());
        return (TopicLoadState::PartitionsDeleted, None, reasons);
    }
    let snapshot = match snapshot {
        Some(Ok(snapshot)) => snapshot,
        Some(Err(error)) => {
            reasons.insert("metrics".to_string(), snapshot_unavailable(error).1);
            return (TopicLoadState::Unknown, None, reasons);
        }
        None => {
            reasons.insert(
                "metrics".to_string(),
                SNAPSHOT_NOT_REQUESTED_REASON.to_string(),
            );
            return (TopicLoadState::Unknown, None, reasons);
        }
    };
    let entries: Vec<(&str, &SnapshotTopic)> = physical
        .iter()
        .filter_map(|name| {
            snapshot
                .topics
                .get(name)
                .map(|topic| (name.as_str(), topic))
        })
        .collect();
    // Some brokers were not reached: what this snapshot does not list may be loaded there (CP UAT 2026-11-29).
    if let (Some((seen, active)), true) = (snapshot.unseen_brokers, entries.len() < physical.len()) {
        reasons.insert("metrics".to_string(), format!("Only {seen} of {active} brokers' snapshots were read; this topic may be loaded on another broker"));
        return (TopicLoadState::Unknown, None, reasons);
    }
    if entries.is_empty() {
        reasons.insert("metrics".to_string(), IDLE_REASON.to_string());
        return (TopicLoadState::Idle, None, reasons);
    }
    let state = if entries.len() == physical.len() {
        // Ruling B16: the metadata's partition count is a loading read, so a
        // gap in the listed indices is the only evidence before open that
        // partitions were deleted; every listed one loaded is then partial.
        if is_partitioned && !listed_indices_are_contiguous(physical) {
            reasons.insert("partitions".to_string(), PARTITION_GAP_REASON.to_string());
            TopicLoadState::Partial
        } else {
            TopicLoadState::Loaded
        }
    } else {
        reasons.insert(
            "partitions".to_string(),
            format!(
                "{} of {} partitions are in this broker's stats snapshot; metrics are lower bounds, since the others still hold storage and backlog it does not report.",
                entries.len(),
                physical.len()
            ),
        );
        TopicLoadState::Partial
    };
    let metrics = merge_entries(is_partitioned, &entries, &mut reasons);
    (state, Some(metrics), reasons)
}

/// Whether the listed partitions (sorted by index) are exactly `0..n`.
pub(crate) fn listed_indices_are_contiguous(partitions: &[String]) -> bool {
    partitions.iter().enumerate().all(|(position, name)| {
        partition_suffix(name).map(|(_, index)| index) == Some(position as u64)
    })
}

/// Sum that is unknown as soon as any contribution is unknown.
fn sum_f64(values: impl Iterator<Item = Option<f64>>) -> Option<f64> {
    let mut total = 0.0;
    for value in values {
        total += value?;
    }
    Some(total)
}

/// Sum that is unknown as soon as any contribution is unknown (or overflows).
fn sum_u64(values: impl Iterator<Item = Option<u64>>) -> Option<u64> {
    let mut total = 0_u64;
    for value in values {
        total = total.checked_add(value?)?;
    }
    Some(total)
}

fn note_missing(
    reasons: &mut Reasons,
    key: &str,
    field: &str,
    entries: &[(&str, &SnapshotTopic)],
    present: impl Fn(&SnapshotTopic) -> bool,
) {
    if let Some((name, _)) = entries.iter().find(|(_, topic)| !present(topic)) {
        reasons.insert(
            key.to_string(),
            format!("The snapshot entry for {name} omits {field}."),
        );
    }
}

fn merge_entries(
    is_partitioned: bool,
    entries: &[(&str, &SnapshotTopic)],
    reasons: &mut Reasons,
) -> TopicSummaryMetricsDto {
    let msg_rate_in = sum_f64(entries.iter().map(|(_, t)| t.msg_rate_in));
    note_missing(reasons, "msgRateIn", "msgRateIn", entries, |t| {
        t.msg_rate_in.is_some()
    });
    let msg_rate_out = sum_f64(entries.iter().map(|(_, t)| t.msg_rate_out));
    note_missing(reasons, "msgRateOut", "msgRateOut", entries, |t| {
        t.msg_rate_out.is_some()
    });
    let storage_size = sum_u64(entries.iter().map(|(_, t)| t.storage_size));
    note_missing(reasons, "storageSize", "storageSize", entries, |t| {
        t.storage_size.is_some()
    });
    let publisher_count = sum_u64(entries.iter().map(|(_, t)| t.publisher_count));
    note_missing(reasons, "publisherCount", "publishers", entries, |t| {
        t.publisher_count.is_some()
    });

    let subscriptions =
        if let Some((name, _)) = entries.iter().find(|(_, t)| t.subscriptions.is_none()) {
            // Consumer count and slowest subscription derive from the list, so
            // they are unknown for the same reason; key it under each field.
            let reason = format!("The snapshot entry for {name} omits subscriptions.");
            for key in ["subscriptions", "consumerCount", "maxBacklog"] {
                reasons.insert(key.to_string(), reason.clone());
            }
            None
        } else {
            Some(merge_subscriptions(entries))
        };

    let consumer_count = subscriptions
        .as_ref()
        .and_then(|subs| sum_u64(subs.iter().map(|s| s.consumer_count)));
    if subscriptions.is_some() && consumer_count.is_none() {
        reasons.insert("consumerCount".to_string(), consumer_count_reason(entries));
    }
    let max_backlog = subscriptions
        .as_ref()
        .and_then(|subs| slowest_subscription(subs, reasons));

    TopicSummaryMetricsDto {
        msg_rate_in,
        msg_rate_out,
        storage_size,
        publisher_count,
        consumer_count,
        subscriptions,
        max_backlog,
        partitions_loaded: if is_partitioned {
            entries.len() as u32
        } else {
            0
        },
    }
}

/// Why a measured-looking consumer sum is unknown: an entry omitted a
/// subscription's `consumers`, or (otherwise) the 64-bit sum overflowed.
fn consumer_count_reason(entries: &[(&str, &SnapshotTopic)]) -> String {
    entries
        .iter()
        .flat_map(|(topic, t)| {
            t.subscriptions
                .iter()
                .flatten()
                .map(move |(name, sub)| (*topic, name, sub))
        })
        .find(|(_, _, sub)| sub.consumer_count.is_none())
        .map(|(topic, name, _)| {
            format!("The snapshot entry for {topic} omits consumers of subscription {name}.")
        })
        .unwrap_or_else(|| "The consumer count overflows a 64-bit sum.".to_string())
}

/// One subscription spread over partitions is one logical subscription: its
/// per-partition values are summed once; any unknown part makes the sum
/// unknown, and differing dispatcher types make the type unknown.
fn merge_subscriptions(entries: &[(&str, &SnapshotTopic)]) -> Vec<SummarySubscriptionDto> {
    let mut merged: BTreeMap<String, SummarySubscriptionDto> = BTreeMap::new();
    for (_, topic) in entries {
        for (name, sub) in topic.subscriptions.iter().flatten() {
            match merged.get_mut(name) {
                None => {
                    merged.insert(
                        name.clone(),
                        SummarySubscriptionDto {
                            name: name.clone(),
                            sub_type: sub.sub_type.clone(),
                            msg_backlog: sub.msg_backlog,
                            msg_rate_out: sub.msg_rate_out,
                            consumer_count: sub.consumer_count,
                        },
                    );
                }
                Some(existing) => {
                    existing.msg_backlog = existing
                        .msg_backlog
                        .zip(sub.msg_backlog)
                        .and_then(|(a, b)| a.checked_add(b));
                    existing.msg_rate_out = existing
                        .msg_rate_out
                        .zip(sub.msg_rate_out)
                        .map(|(a, b)| a + b);
                    existing.consumer_count = existing
                        .consumer_count
                        .zip(sub.consumer_count)
                        .and_then(|(a, b)| a.checked_add(b));
                    if existing.sub_type != sub.sub_type {
                        existing.sub_type = SubscriptionType::Unknown;
                    }
                }
            }
        }
    }
    merged.into_values().collect()
}

/// The slowest subscription is the one with the largest backlog — the
/// maximum, never the sum. Measured values only: if any subscription's
/// backlog is unknown the maximum is unknown (`None` plus a reason). With no
/// subscriptions there is no slowest one (`subscriptions` is `Some([])`); the
/// `maxBacklog` reason then says so (Ruling F3), so the UI renders "No
/// subscriptions" instead of an unknown backlog.
fn slowest_subscription(
    subs: &[SummarySubscriptionDto],
    reasons: &mut Reasons,
) -> Option<MaxBacklogDto> {
    if subs.is_empty() {
        reasons.insert(
            "maxBacklog".to_string(),
            NO_SUBSCRIPTIONS_REASON.to_string(),
        );
        return None;
    }
    let measured: Option<Vec<(&str, u64)>> = subs
        .iter()
        .map(|s| s.msg_backlog.map(|backlog| (s.name.as_str(), backlog)))
        .collect();
    let Some(measured) = measured else {
        if let Some(unknown) = subs.iter().find(|s| s.msg_backlog.is_none()) {
            reasons.insert(
                "maxBacklog".to_string(),
                format!("Backlog unknown for subscription {}.", unknown.name),
            );
        }
        return None;
    };
    measured
        .into_iter()
        .max_by(|a, b| a.1.cmp(&b.1).then_with(|| b.0.cmp(a.0)))
        .map(|(name, backlog)| MaxBacklogDto {
            subscription: name.to_string(),
            msg_backlog: backlog,
        })
}
