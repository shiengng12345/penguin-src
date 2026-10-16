//! Inactive-topic policy (spec §4.2, §4.6, §6.2; Phase 0 V6b). The broker
//! deletes a loaded topic with no subscriptions (or with caught-up
//! subscriptions, by mode) once it has been inactive for
//! `maxInactiveDurationSeconds`, checked every
//! `brokerDeleteInactiveTopicsFrequencySeconds`. The app reads the effective
//! policy with GETs only and shows the consequence; it never sets a policy.
//! Before a topic is opened, only the namespace policy and the broker keys
//! are non-loading sources (`?applied=true` is a loading read).

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::{observe_error_value, ObserveFreshness, ObserveStatus, ObserveValue};
use crate::broker::runtime_settings::{BrokerRuntimeSettings, InactiveTopicDeleteMode};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InactiveTopicPolicies {
    pub mode: Option<InactiveTopicDeleteMode>,
    pub max_inactive_seconds: Option<u64>,
    pub delete_while_inactive: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum InactivePolicySource {
    Topic,
    Namespace,
    Broker,
    Undetermined,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct EffectiveInactivePolicy {
    pub deletes: bool,
    pub mode: Option<InactiveTopicDeleteMode>,
    pub max_inactive_seconds: Option<u64>,
    pub check_frequency_seconds: Option<u64>,
    pub source: InactivePolicySource,
    pub partitioned_metadata_deleted: Option<bool>,
}

fn malformed(message: impl Into<String>) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: message.into(),
        retryable: false,
    }
}

/// `GET …/inactiveTopicPolicies` answers 200 with an empty body when unset
/// (Phase 0 V6b), which the adapter returns as `None`.
pub fn parse_inactive_topic_policies(
    body: Option<&Value>,
) -> Result<Option<InactiveTopicPolicies>, BrokerError> {
    let Some(value) = body else { return Ok(None) };
    if value.is_null() {
        return Ok(None);
    }
    let object = value
        .as_object()
        .ok_or_else(|| malformed("inactive-topic policy must be a JSON object"))?;
    if object.is_empty() {
        return Ok(None);
    }
    let mode = match object.get("inactiveTopicDeleteMode") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) => Some(
            InactiveTopicDeleteMode::parse(text)
                .ok_or_else(|| malformed(format!("unknown inactiveTopicDeleteMode {text:?}")))?,
        ),
        Some(_) => return Err(malformed("inactiveTopicDeleteMode must be a string")),
    };
    let max_inactive_seconds = match object.get("maxInactiveDurationSeconds") {
        None | Some(Value::Null) => None,
        Some(Value::Number(number)) => number
            .as_i64()
            .filter(|value| *value >= 0)
            .map(|value| value as u64),
        Some(_) => return Err(malformed("maxInactiveDurationSeconds must be a number")),
    };
    let delete_while_inactive = match object.get("deleteWhileInactive") {
        None | Some(Value::Null) => None,
        Some(Value::Bool(flag)) => Some(*flag),
        Some(_) => return Err(malformed("deleteWhileInactive must be a boolean")),
    };
    Ok(Some(InactiveTopicPolicies {
        mode,
        max_inactive_seconds,
        delete_while_inactive,
    }))
}

fn known(policy: EffectiveInactivePolicy) -> ObserveValue<EffectiveInactivePolicy> {
    ObserveValue::known(
        policy,
        ObserveFreshness::Live,
        chrono::Utc::now().to_rfc3339(),
    )
}

fn known_settings(
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> Result<&BrokerRuntimeSettings, String> {
    match settings {
        None => Err("broker runtime settings were not probed for this connection".to_string()),
        Some(observation) if observation.status == ObserveStatus::Known => observation
            .value
            .as_ref()
            .ok_or_else(|| "broker runtime settings observation carried no value".to_string()),
        Some(observation) => Err(observation
            .reason
            .clone()
            .unwrap_or_else(|| format!("broker runtime settings {:?}", observation.status))),
    }
}

fn broker_policy(settings: &BrokerRuntimeSettings) -> Option<EffectiveInactivePolicy> {
    Some(EffectiveInactivePolicy {
        deletes: settings.delete_inactive_topics_enabled?,
        mode: settings.delete_inactive_topics_mode,
        max_inactive_seconds: settings.delete_inactive_topics_max_inactive_duration_secs,
        check_frequency_seconds: settings.delete_inactive_topics_frequency_secs,
        source: InactivePolicySource::Broker,
        partitioned_metadata_deleted: settings.delete_inactive_partitioned_topic_metadata_enabled,
    })
}

pub fn resolve_before_open(
    namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    let settings = known_settings(settings);
    match namespace {
        Err(error) => observe_error_value(error, false),
        Ok(Some(policy)) if policy.delete_while_inactive.is_some() => {
            let broker = settings.as_ref().ok();
            known(EffectiveInactivePolicy {
                deletes: policy.delete_while_inactive.unwrap_or(false),
                mode: policy.mode,
                max_inactive_seconds: policy.max_inactive_seconds,
                check_frequency_seconds: broker
                    .and_then(|s| s.delete_inactive_topics_frequency_secs),
                source: InactivePolicySource::Namespace,
                partitioned_metadata_deleted: broker
                    .and_then(|s| s.delete_inactive_partitioned_topic_metadata_enabled),
            })
        }
        Ok(_) => match settings {
            Err(reason) => ObserveValue::unknown(format!(
                "Broker inactive-topic settings unreadable: {reason}"
            )),
            Ok(settings) => match broker_policy(settings) {
                Some(policy) => known(policy),
                None => ObserveValue::unknown(
                    "The broker did not report brokerDeleteInactiveTopicsEnabled.",
                ),
            },
        },
    }
}

pub fn resolve_applied(
    applied: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    let policy = match applied {
        Err(error) => return observe_error_value(error, false),
        Ok(None) => {
            return ObserveValue::unknown("The broker returned no applied inactive-topic policy.")
        }
        Ok(Some(policy)) => policy,
    };
    let Some(deletes) = policy.delete_while_inactive else {
        return ObserveValue::unknown(
            "The applied inactive-topic policy omitted deleteWhileInactive.",
        );
    };
    let broker_settings = known_settings(settings).ok();
    let broker = broker_settings.and_then(broker_policy);
    let matches_broker = broker.as_ref().is_some_and(|b| {
        b.deletes == deletes
            && b.mode == policy.mode
            && b.max_inactive_seconds == policy.max_inactive_seconds
    });
    let source = match namespace {
        Ok(Some(level)) if level == policy => InactivePolicySource::Namespace,
        Ok(None) if matches_broker => InactivePolicySource::Broker,
        Ok(None) if broker.is_none() => InactivePolicySource::Undetermined,
        Ok(_) => InactivePolicySource::Topic,
        Err(_) => InactivePolicySource::Undetermined,
    };
    known(EffectiveInactivePolicy {
        deletes,
        mode: policy.mode,
        max_inactive_seconds: policy.max_inactive_seconds,
        check_frequency_seconds: broker_settings
            .and_then(|s| s.delete_inactive_topics_frequency_secs),
        source,
        partitioned_metadata_deleted: broker_settings
            .and_then(|s| s.delete_inactive_partitioned_topic_metadata_enabled),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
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
                delete_inactive_topics_mode: Some(
                    InactiveTopicDeleteMode::DeleteWhenNoSubscriptions,
                ),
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
        let bad =
            parse_inactive_topic_policies(Some(&json!({"inactiveTopicDeleteMode": "sometimes"})));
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
        let source =
            |applied: &InactiveTopicPolicies,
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
}
