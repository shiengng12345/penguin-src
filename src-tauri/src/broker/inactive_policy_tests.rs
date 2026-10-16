//! Tests for `inactive_policy`.

use super::inactive_policy::*;
use crate::broker::envelope::BrokerError;
use crate::broker::envelope::BrokerErrorCode;
use crate::broker::observe::{ObserveFreshness, ObserveStatus, ObserveValue};
use crate::broker::runtime_settings::{
    settings_observation, BrokerRuntimeSettings, InactiveTopicDeleteMode,
};
use serde_json::json;

fn v6b_settings() -> ObserveValue<BrokerRuntimeSettings> {
    ObserveValue::known(
        BrokerRuntimeSettings {
            stats_update_frequency_secs: Some(60),
            delete_inactive_topics_enabled: Some(true),
            delete_inactive_topics_mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
            delete_inactive_topics_frequency_secs: Some(60),
            delete_inactive_topics_max_inactive_duration_secs: Some(60),
            delete_inactive_partitioned_topic_metadata_enabled: Some(false),
        },
        ObserveFreshness::Live,
        "2026-10-16T08:00:00Z",
    )
}
fn denied(code: BrokerErrorCode) -> BrokerError {
    BrokerError {
        code,
        message: "denied".into(),
        retryable: false,
    }
}

#[test]
fn an_empty_or_null_policy_body_means_unset() {
    assert_eq!(parse_inactive_topic_policies(None).unwrap(), None);
    assert_eq!(
        parse_inactive_topic_policies(Some(&json!(null))).unwrap(),
        None
    );
    assert_eq!(
        parse_inactive_topic_policies(Some(&json!({}))).unwrap(),
        None
    );
}

#[test]
fn a_policy_body_parses_every_field_and_rejects_unknown_modes() {
    let parsed = parse_inactive_topic_policies(Some(&json!({
        "inactiveTopicDeleteMode": "delete_when_subscriptions_caught_up",
        "maxInactiveDurationSeconds": 300,
        "deleteWhileInactive": true
    })))
    .unwrap()
    .unwrap();
    assert_eq!(
        parsed.mode,
        Some(InactiveTopicDeleteMode::DeleteWhenSubscriptionsCaughtUp)
    );
    assert_eq!(parsed.max_inactive_seconds, Some(300));
    assert_eq!(parsed.delete_while_inactive, Some(true));
    let bad = parse_inactive_topic_policies(Some(&json!({"inactiveTopicDeleteMode": "sometimes"})));
    assert_eq!(bad.unwrap_err().code, BrokerErrorCode::MalformedResponse);
}

#[test]
fn the_v6b_broker_default_deletes_subscriptionless_topics() {
    let policy = resolve_before_open(&Ok(None), Some(&v6b_settings()));
    assert_eq!(policy.status, ObserveStatus::Known);
    let value = policy.value.unwrap();
    assert!(value.deletes);
    assert_eq!(
        value.mode,
        Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions)
    );
    assert_eq!(value.max_inactive_seconds, Some(60));
    assert_eq!(value.check_frequency_seconds, Some(60));
    assert_eq!(value.source, InactivePolicySource::Broker);
    assert_eq!(value.partitioned_metadata_deleted, Some(false));
}

#[test]
fn a_namespace_policy_overrides_the_broker_keys() {
    let namespace = Ok(Some(InactiveTopicPolicies {
        mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
        max_inactive_seconds: Some(60),
        delete_while_inactive: Some(false),
    }));
    let value = resolve_before_open(&namespace, Some(&v6b_settings()))
        .value
        .unwrap();
    assert!(!value.deletes);
    assert_eq!(value.source, InactivePolicySource::Namespace);
}

#[test]
fn a_disabled_broker_policy_does_not_delete() {
    let mut settings = v6b_settings();
    settings
        .value
        .as_mut()
        .unwrap()
        .delete_inactive_topics_enabled = Some(false);
    let value = resolve_before_open(&Ok(None), Some(&settings))
        .value
        .unwrap();
    assert!(!value.deletes);
}

#[test]
fn denied_runtime_settings_make_the_policy_unknown() {
    let forbidden = settings_observation(Err(denied(BrokerErrorCode::Forbidden)));
    let policy = resolve_before_open(&Ok(None), Some(&forbidden));
    assert_eq!(policy.status, ObserveStatus::Unknown);
    assert!(policy.reason.as_deref().unwrap().contains("Forbidden"));
    let never_probed = resolve_before_open(&Ok(None), None);
    assert_eq!(never_probed.status, ObserveStatus::Unknown);
}

#[test]
fn an_unreadable_namespace_policy_is_reported_not_guessed() {
    let policy = resolve_before_open(
        &Err(denied(BrokerErrorCode::Forbidden)),
        Some(&v6b_settings()),
    );
    assert_eq!(policy.status, ObserveStatus::Forbidden);
}

#[test]
fn applied_policies_are_attributed_to_the_level_they_came_from() {
    let broker_default = InactiveTopicPolicies {
        mode: Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions),
        max_inactive_seconds: Some(60),
        delete_while_inactive: Some(true),
    };
    let pinned = InactiveTopicPolicies {
        delete_while_inactive: Some(false),
        ..broker_default.clone()
    };
    let settings = v6b_settings();
    let source = |applied: &InactiveTopicPolicies,
                  namespace: Result<Option<InactiveTopicPolicies>, BrokerError>| {
        resolve_applied(&Ok(Some(applied.clone())), &namespace, Some(&settings))
            .value
            .unwrap()
            .source
    };
    assert_eq!(
        source(&broker_default, Ok(None)),
        InactivePolicySource::Broker
    );
    assert_eq!(source(&pinned, Ok(None)), InactivePolicySource::Topic);
    assert_eq!(
        source(&pinned, Ok(Some(pinned.clone()))),
        InactivePolicySource::Namespace
    );
    assert_eq!(
        source(&pinned, Err(denied(BrokerErrorCode::Forbidden))),
        InactivePolicySource::Undetermined
    );
    let unknown_broker = resolve_applied(&Ok(Some(pinned.clone())), &Ok(None), None)
        .value
        .unwrap();
    assert_eq!(unknown_broker.source, InactivePolicySource::Undetermined);
    assert!(!unknown_broker.deletes);
}

#[test]
fn a_partial_namespace_policy_is_resolved_field_by_field() {
    let namespace = Ok(Some(InactiveTopicPolicies {
        mode: Some(InactiveTopicDeleteMode::DeleteWhenSubscriptionsCaughtUp),
        max_inactive_seconds: Some(900),
        delete_while_inactive: None,
    }));
    let value = resolve_before_open(&namespace, Some(&v6b_settings()))
        .value
        .unwrap();
    assert!(value.deletes, "the flag comes from the broker");
    assert_eq!(
        value.mode,
        Some(InactiveTopicDeleteMode::DeleteWhenSubscriptionsCaughtUp)
    );
    assert_eq!(value.max_inactive_seconds, Some(900));
    assert_eq!(value.source, InactivePolicySource::Mixed);
    let only_flag = Ok(Some(InactiveTopicPolicies {
        mode: None,
        max_inactive_seconds: None,
        delete_while_inactive: Some(false),
    }));
    let mut no_max = v6b_settings();
    no_max
        .value
        .as_mut()
        .unwrap()
        .delete_inactive_topics_max_inactive_duration_secs = None;
    let value = resolve_before_open(&only_flag, Some(&no_max))
        .value
        .unwrap();
    assert_eq!(value.max_inactive_seconds, None, "neither level has it");
    assert!(!value.deletes);
}

#[test]
fn negative_and_fractional_max_inactive_durations_parse_to_unknown() {
    for bad in [json!(-5), json!(1.5)] {
        let parsed = parse_inactive_topic_policies(Some(&json!({
            "maxInactiveDurationSeconds": bad,
            "deleteWhileInactive": true
        })))
        .unwrap()
        .unwrap();
        assert_eq!(parsed.max_inactive_seconds, None);
    }
}

#[test]
fn effective_policy_wire_shape_matches_the_golden_file() {
    let value = resolve_before_open(&Ok(None), Some(&v6b_settings()))
        .value
        .unwrap();
    crate::broker::wire_golden::assert_golden(
        "effective-inactive-policy.wire.json",
        &serde_json::to_value(&value).unwrap(),
    );
}

#[test]
fn mixed_source_policy_wire_shape_matches_the_golden_file() {
    let namespace = Ok(Some(InactiveTopicPolicies {
        mode: Some(InactiveTopicDeleteMode::DeleteWhenSubscriptionsCaughtUp),
        max_inactive_seconds: Some(900),
        delete_while_inactive: None,
    }));
    let value = resolve_before_open(&namespace, Some(&v6b_settings()))
        .value
        .unwrap();
    crate::broker::wire_golden::assert_golden(
        "effective-inactive-policy-mixed.wire.json",
        &serde_json::to_value(&value).unwrap(),
    );
}
