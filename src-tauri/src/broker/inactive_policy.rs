//! Inactive-topic policy (spec §4.2, §4.6, §6.2; Phase 0 V6b). The broker
//! deletes a loaded topic with no subscriptions (or with caught-up
//! subscriptions, by mode) once it has been inactive for
//! `maxInactiveDurationSeconds`, checked every
//! `brokerDeleteInactiveTopicsFrequencySeconds`. The app reads the effective
//! policy with GETs only and shows the consequence; it never sets a policy.
//! Before a topic is opened, only the namespace policy and the broker keys
//! are non-loading sources (`?applied=true` is a loading read), so a
//! topic-level policy is unread then: `topic_policy_may_differ` says whether
//! one can exist (Ruling F5).

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::observe::{observe_error_value, ObserveFreshness, ObserveStatus, ObserveValue};
use crate::broker::ports::BrokerAdmin;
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
    /// Some fields come from the namespace policy and others from the broker.
    Mixed,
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
    /// Ruling F5: `true` when a topic-level policy the app has not read may
    /// override this one — before open, unless the broker reports
    /// `topicLevelPoliciesEnabled=false`. Unknown counts as `true`. Always
    /// `false` for an applied policy, which already includes the topic level.
    pub topic_policy_may_differ: bool,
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
        // A present value the app cannot read is malformed, never `None`:
        // `None` would let the broker's duration stand in for it (Ruling F2).
        Some(Value::Number(number)) => Some(number.as_u64().ok_or_else(|| {
            malformed(format!(
                "maxInactiveDurationSeconds must be a non-negative integer, got {number}"
            ))
        })?),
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
        topic_policy_may_differ: settings.topic_level_policies_enabled != Some(false),
    })
}

pub fn resolve_before_open(
    namespace: &Result<Option<InactiveTopicPolicies>, BrokerError>,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    let settings = known_settings(settings);
    let namespace = match namespace {
        Err(error) => return observe_error_value(error, false),
        Ok(policy) => policy.as_ref(),
    };
    let broker = settings.as_ref().ok();
    // Field by field: a namespace field wins, a missing one comes from the
    // broker keys, and a field neither has stays unknown (Invariant 6).
    let flag = namespace.and_then(|n| n.delete_while_inactive);
    let mode = namespace.and_then(|n| n.mode);
    let max = namespace.and_then(|n| n.max_inactive_seconds);
    let broker_flag = broker.and_then(|s| s.delete_inactive_topics_enabled);
    let broker_mode = broker.and_then(|s| s.delete_inactive_topics_mode);
    let broker_max = broker.and_then(|s| s.delete_inactive_topics_max_inactive_duration_secs);
    let Some(deletes) = flag.or(broker_flag) else {
        return match settings {
            Err(reason) => ObserveValue::unknown(format!(
                "Broker inactive-topic settings unreadable: {reason}"
            )),
            Ok(_) => ObserveValue::unknown(
                "The broker did not report brokerDeleteInactiveTopicsEnabled.",
            ),
        };
    };
    let from_namespace = [flag.is_some(), mode.is_some(), max.is_some()];
    let from_broker = [
        flag.is_none(),
        mode.is_none() && broker_mode.is_some(),
        max.is_none() && broker_max.is_some(),
    ];
    let source = match (from_namespace.contains(&true), from_broker.contains(&true)) {
        (true, true) => InactivePolicySource::Mixed,
        (true, false) => InactivePolicySource::Namespace,
        _ => InactivePolicySource::Broker,
    };
    known(EffectiveInactivePolicy {
        deletes,
        mode: mode.or(broker_mode),
        max_inactive_seconds: max.or(broker_max),
        check_frequency_seconds: broker.and_then(|s| s.delete_inactive_topics_frequency_secs),
        source,
        partitioned_metadata_deleted: broker
            .and_then(|s| s.delete_inactive_partitioned_topic_metadata_enabled),
        topic_policy_may_differ: broker.and_then(|s| s.topic_level_policies_enabled) != Some(false),
    })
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
        topic_policy_may_differ: false,
    })
}

/// The namespace's inactive-topic policy, read and parsed (non-loading,
/// Phase 0 V6c). The one read+parse sequence shared by the open rule, the
/// workspace query (with `resolve_applied`) and the create dialog (Ruling B10).
pub async fn read_namespace_inactive_policy(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
) -> Result<Option<InactiveTopicPolicies>, BrokerError> {
    admin
        .get_namespace_inactive_topic_policies(tenant, namespace)
        .await
        .and_then(|body| parse_inactive_topic_policies(body.as_ref()))
}

/// The effective policy from non-loading sources only — the namespace
/// policy and the stored broker keys — as the open rule and the create
/// dialog need it before any topic read (spec §4.2, §4.6; Ruling B10).
pub async fn read_policy_before_open(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    resolve_before_open(
        &read_namespace_inactive_policy(admin, tenant, namespace).await,
        settings,
    )
}
