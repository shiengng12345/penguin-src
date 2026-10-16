//! Spec §4.2: opening a topic starts loading reads. When the topic's load
//! state is idle, partial (including a partitioned topic with a gap in its
//! listed partitions, Ruling B16) or unknown (no snapshot access; the open
//! command reads the snapshot live, so it is never older than one
//! `statsUpdateFrequencyInSecs` here) and its effective inactive-topic
//! policy deletes topics or cannot be read — or does not delete but a
//! topic-level policy the app cannot read before open may override it
//! (`topic_policy_may_differ`, Ruling F5) — the user confirms first; no read
//! of the topic is issued before that choice. A loaded topic, or a
//! partitioned topic whose partitions are already deleted (opening it cannot
//! recreate them, Phase 0 V6b), opens directly.

use crate::broker::inactive_policy::EffectiveInactivePolicy;
use crate::broker::observe::{ObserveStatus, ObserveValue};
use crate::broker::topic_summary::TopicLoadState;

pub fn confirm_required(
    load: TopicLoadState,
    policy: &ObserveValue<EffectiveInactivePolicy>,
) -> bool {
    if !matches!(
        load,
        TopicLoadState::Idle | TopicLoadState::Partial | TopicLoadState::Unknown
    ) {
        return false;
    }
    match (policy.status, policy.value.as_ref()) {
        (ObserveStatus::Known, Some(policy)) => policy.deletes || policy.topic_policy_may_differ,
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::inactive_policy::{EffectiveInactivePolicy, InactivePolicySource};
    use crate::broker::observe::{ObserveFreshness, ObserveValue};
    use crate::broker::runtime_settings::InactiveTopicDeleteMode;
    use crate::broker::topic_summary::TopicLoadState::*;

    fn policy(deletes: bool) -> ObserveValue<EffectiveInactivePolicy> {
        ObserveValue::known(
            EffectiveInactivePolicy {
                deletes,
                mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
                max_inactive_seconds: Some(60),
                check_frequency_seconds: Some(60),
                source: InactivePolicySource::Broker,
                partitioned_metadata_deleted: Some(false),
                topic_policy_may_differ: false,
            },
            ObserveFreshness::Live,
            "2026-10-16T08:00:00Z",
        )
    }

    /// A non-deleting namespace/broker policy on a broker whose topics may
    /// carry their own policy (`topicLevelPoliciesEnabled` true or unknown).
    fn non_deleting_but_topic_may_differ() -> ObserveValue<EffectiveInactivePolicy> {
        let mut value = policy(false);
        value.value.as_mut().unwrap().topic_policy_may_differ = true;
        value
    }

    #[test]
    fn idle_partial_and_unknown_need_a_confirm_under_a_deleting_or_unknown_policy() {
        for load in [Idle, Partial, Unknown] {
            assert!(confirm_required(load, &policy(true)), "{load:?} + deleting");
            assert!(
                confirm_required(load, &ObserveValue::unknown("unreadable")),
                "{load:?} + unknown"
            );
            assert!(
                confirm_required(load, &ObserveValue::forbidden("denied")),
                "{load:?} + forbidden"
            );
            assert!(
                !confirm_required(load, &policy(false)),
                "{load:?} + non-deleting, no topic policies"
            );
        }
    }

    #[test]
    fn a_topic_level_policy_that_may_differ_still_needs_a_confirm() {
        // Ruling F5: the topic's own policy is unread before open.
        for load in [Idle, Partial, Unknown] {
            assert!(
                confirm_required(load, &non_deleting_but_topic_may_differ()),
                "{load:?}"
            );
        }
    }

    #[test]
    fn a_loaded_or_partitions_deleted_topic_opens_directly() {
        for load in [Loaded, PartitionsDeleted] {
            assert!(!confirm_required(load, &policy(true)), "{load:?}");
            assert!(
                !confirm_required(load, &ObserveValue::unknown("unreadable")),
                "{load:?}"
            );
            assert!(
                !confirm_required(load, &non_deleting_but_topic_may_differ()),
                "{load:?}"
            );
        }
    }
}
