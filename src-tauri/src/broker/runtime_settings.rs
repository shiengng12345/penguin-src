//! The seven broker runtime-configuration keys Phase 1 reads (spec §6.1,
//! "Broker settings read"; the seventh, `topicLevelPoliciesEnabled`, is
//! Ruling F5). `GET /admin/v2/brokers/configuration/runtime`
//! returns every runtime key, some of them secrets; this module keeps only
//! the named keys and the raw response never leaves the adapter call that
//! reduced it. It needs superuser on secured clusters, so 401/403 is an
//! expected outcome that dependent values must show as assumed or unknown.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::{observe_error_value, ObserveFreshness, ObserveValue};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum InactiveTopicDeleteMode {
    #[serde(rename = "delete_when_no_subscriptions")]
    DeleteWhenNoSubscriptions,
    #[serde(rename = "delete_when_subscriptions_caught_up")]
    DeleteWhenSubscriptionsCaughtUp,
}

impl InactiveTopicDeleteMode {
    pub fn parse(value: &str) -> Option<Self> {
        match value.trim() {
            "delete_when_no_subscriptions" => Some(Self::DeleteWhenNoSubscriptions),
            "delete_when_subscriptions_caught_up" => Some(Self::DeleteWhenSubscriptionsCaughtUp),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BrokerRuntimeSettings {
    pub stats_update_frequency_secs: Option<u64>,
    pub delete_inactive_topics_enabled: Option<bool>,
    pub delete_inactive_topics_mode: Option<InactiveTopicDeleteMode>,
    pub delete_inactive_topics_frequency_secs: Option<u64>,
    pub delete_inactive_topics_max_inactive_duration_secs: Option<u64>,
    pub delete_inactive_partitioned_topic_metadata_enabled: Option<bool>,
    /// Whether a topic can carry its own inactive-topic policy (Ruling F5).
    /// Before a topic is opened that policy is unread (its only source,
    /// `?applied=true`, is a loading read), so the namespace/broker policy
    /// is the topic's policy only when this is known `false`. `None` (unset,
    /// unreadable, or a snapshot stored before this key) is unknown.
    pub topic_level_policies_enabled: Option<bool>,
}

fn scalar_text(object: &serde_json::Map<String, Value>, key: &str) -> Option<String> {
    let text = match object.get(key)? {
        Value::String(value) => value.trim().to_string(),
        Value::Number(value) => value.to_string(),
        Value::Bool(value) => value.to_string(),
        _ => return None,
    };
    (!text.is_empty()).then_some(text)
}

pub fn reduce_runtime_configuration(raw: &Value) -> Result<BrokerRuntimeSettings, BrokerError> {
    let object = raw.as_object().ok_or_else(|| BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: "broker runtime configuration must be a JSON object".to_string(),
        retryable: false,
    })?;
    let number = |key: &str| scalar_text(object, key).and_then(|text| text.parse::<u64>().ok());
    let flag = |key: &str| match scalar_text(object, key).as_deref() {
        Some("true") => Some(true),
        Some("false") => Some(false),
        _ => None,
    };
    let frequency = number("brokerDeleteInactiveTopicsFrequencySeconds");
    Ok(BrokerRuntimeSettings {
        stats_update_frequency_secs: number("statsUpdateFrequencyInSecs"),
        delete_inactive_topics_enabled: flag("brokerDeleteInactiveTopicsEnabled"),
        delete_inactive_topics_mode: scalar_text(object, "brokerDeleteInactiveTopicsMode")
            .and_then(|text| InactiveTopicDeleteMode::parse(&text)),
        delete_inactive_topics_frequency_secs: frequency,
        delete_inactive_topics_max_inactive_duration_secs: match scalar_text(
            object,
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds",
        ) {
            // Pulsar's fallback applies only when the key is unset.
            None => frequency,
            Some(text) => text.parse::<u64>().ok(),
        },
        delete_inactive_partitioned_topic_metadata_enabled: flag(
            "brokerDeleteInactivePartitionedTopicMetadataEnabled",
        ),
        topic_level_policies_enabled: flag("topicLevelPoliciesEnabled"),
    })
}

pub fn settings_observation(
    result: Result<BrokerRuntimeSettings, BrokerError>,
) -> ObserveValue<BrokerRuntimeSettings> {
    match result {
        Ok(settings) => ObserveValue::known(
            settings,
            ObserveFreshness::Live,
            chrono::Utc::now().to_rfc3339(),
        ),
        Err(error) => observe_error_value(&error, false),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::envelope::BrokerErrorCode;
    use crate::broker::observe::ObserveStatus;
    use serde_json::json;

    /// The broker policy Phase 0 V6b recorded, plus keys that must be dropped.
    fn v6b_runtime() -> serde_json::Value {
        json!({
            "statsUpdateFrequencyInSecs": "60",
            "brokerDeleteInactiveTopicsEnabled": "true",
            "brokerDeleteInactiveTopicsMode": "delete_when_no_subscriptions",
            "brokerDeleteInactiveTopicsFrequencySeconds": "60",
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "",
            "brokerDeleteInactivePartitionedTopicMetadataEnabled": "false",
            "topicLevelPoliciesEnabled": "true",
            "tokenSecretKey": "data:SECRET-RUNTIME-VALUE",
            "superUserRoles": "admin"
        })
    }

    #[test]
    fn reduces_exactly_the_seven_named_keys() {
        let settings = reduce_runtime_configuration(&v6b_runtime()).expect("reduces");
        assert_eq!(settings.stats_update_frequency_secs, Some(60));
        assert_eq!(settings.delete_inactive_topics_enabled, Some(true));
        assert_eq!(
            settings.delete_inactive_topics_mode,
            Some(InactiveTopicDeleteMode::DeleteWhenNoSubscriptions)
        );
        assert_eq!(settings.delete_inactive_topics_frequency_secs, Some(60));
        assert_eq!(
            settings.delete_inactive_partitioned_topic_metadata_enabled,
            Some(false)
        );
        assert_eq!(settings.topic_level_policies_enabled, Some(true));
        let wire = serde_json::to_value(&settings).expect("serializes");
        assert_eq!(wire.as_object().map(|o| o.len()), Some(7));
        let printed = format!("{settings:?} {wire}");
        assert!(!printed.contains("SECRET-RUNTIME-VALUE"));
        assert!(!printed.contains("superUserRoles"));
    }

    #[test]
    fn runtime_settings_wire_shape_matches_the_golden_file() {
        let settings = reduce_runtime_configuration(&v6b_runtime()).unwrap();
        crate::broker::wire_golden::assert_golden(
            "broker-runtime-settings.wire.json",
            &serde_json::to_value(&settings).unwrap(),
        );
    }

    #[test]
    fn an_unset_max_inactive_duration_falls_back_to_the_check_frequency() {
        // Pulsar's fallback; Phase 0 V6b read `maxInactiveDurationSeconds: 60`
        // through `?applied=true` with this key empty and frequency 60.
        let settings = reduce_runtime_configuration(&v6b_runtime()).unwrap();
        assert_eq!(
            settings.delete_inactive_topics_max_inactive_duration_secs,
            Some(60)
        );
        let explicit = reduce_runtime_configuration(&json!({
            "brokerDeleteInactiveTopicsFrequencySeconds": "60",
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "300"
        }))
        .unwrap();
        assert_eq!(
            explicit.delete_inactive_topics_max_inactive_duration_secs,
            Some(300)
        );
    }

    #[test]
    fn an_unparsable_max_inactive_duration_stays_unknown_not_the_frequency() {
        let settings = reduce_runtime_configuration(&json!({
            "brokerDeleteInactiveTopicsFrequencySeconds": "60",
            "brokerDeleteInactiveTopicsMaxInactiveDurationSeconds": "abc"
        }))
        .unwrap();
        assert_eq!(settings.delete_inactive_topics_frequency_secs, Some(60));
        assert_eq!(
            settings.delete_inactive_topics_max_inactive_duration_secs,
            None
        );
    }

    #[test]
    fn unreadable_values_stay_unknown_instead_of_becoming_defaults() {
        let settings = reduce_runtime_configuration(&json!({
            "statsUpdateFrequencyInSecs": "sixty",
            "brokerDeleteInactiveTopicsEnabled": "yes",
            "brokerDeleteInactiveTopicsMode": "delete_sometimes"
        }))
        .unwrap();
        assert_eq!(settings.stats_update_frequency_secs, None);
        assert_eq!(settings.delete_inactive_topics_enabled, None);
        assert_eq!(settings.delete_inactive_topics_mode, None);
        assert_eq!(settings.delete_inactive_topics_frequency_secs, None);
        assert_eq!(
            settings.delete_inactive_topics_max_inactive_duration_secs,
            None
        );
    }

    #[test]
    fn topic_level_policies_are_known_only_from_an_explicit_flag() {
        // Ruling F5: whether a topic's own inactive policy can override the
        // namespace/broker one. Unset or unreadable stays unknown (`None`),
        // never `false`: `false` is what lets a topic open without a confirm.
        let flag = |value: serde_json::Value| {
            reduce_runtime_configuration(&json!({ "topicLevelPoliciesEnabled": value }))
                .unwrap()
                .topic_level_policies_enabled
        };
        assert_eq!(flag(json!("false")), Some(false));
        assert_eq!(flag(json!(false)), Some(false));
        assert_eq!(flag(json!("true")), Some(true));
        assert_eq!(flag(json!("")), None);
        assert_eq!(flag(json!("no")), None);
        let unset = reduce_runtime_configuration(&json!({})).unwrap();
        assert_eq!(unset.topic_level_policies_enabled, None);
    }

    #[test]
    fn a_six_key_snapshot_stored_before_ruling_f5_reads_back_as_unknown() {
        // Capability snapshots persisted before the seventh key existed must
        // still deserialize (`stored_runtime_settings`), and the missing key
        // is unknown, not `false`.
        let stored: BrokerRuntimeSettings = serde_json::from_value(json!({
            "statsUpdateFrequencySecs": 60,
            "deleteInactiveTopicsEnabled": true,
            "deleteInactiveTopicsMode": "delete_when_no_subscriptions",
            "deleteInactiveTopicsFrequencySecs": 60,
            "deleteInactiveTopicsMaxInactiveDurationSecs": 60,
            "deleteInactivePartitionedTopicMetadataEnabled": false
        }))
        .expect("six-key snapshot still reads");
        assert_eq!(stored.topic_level_policies_enabled, None);
    }

    #[test]
    fn a_non_object_runtime_configuration_is_malformed() {
        let error = reduce_runtime_configuration(&json!(["a"])).unwrap_err();
        assert_eq!(error.code, BrokerErrorCode::MalformedResponse);
    }

    #[test]
    fn settings_observation_keeps_401_and_403_distinct() {
        let denied = |code| BrokerError {
            code,
            message: "denied".into(),
            retryable: false,
        };
        assert_eq!(
            settings_observation(Err(denied(BrokerErrorCode::AuthenticationFailed))).status,
            ObserveStatus::Unauthorized
        );
        assert_eq!(
            settings_observation(Err(denied(BrokerErrorCode::Forbidden))).status,
            ObserveStatus::Forbidden
        );
        let known = settings_observation(reduce_runtime_configuration(&v6b_runtime()));
        assert_eq!(known.status, ObserveStatus::Known);
        known.validate().expect("valid observation");
    }
}
