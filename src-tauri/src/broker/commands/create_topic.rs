//! Create Topic (spec §4.6, §6.2, §8; §7 supersedes B-07 for create only).
//! Order: write guard (Invariant 1, before any request) → name and
//! partition validation → existence from the topic lists (the partitioned
//! list is authoritative, so metadata left by GC counts as existing) → one
//! PUT, never retried. A PUT whose outcome the client never saw (a timeout,
//! a dropped connection, a 5xx) is resolved by one more list read, never by
//! sending it again (Ruling B14 M3). The app never adds a subscription or
//! changes a policy to keep a created topic alive; the dialog shows the
//! consequence instead.

use super::{admin_for_connection, find_topic_in_lists, full_topic_name, stored_runtime_settings};
use crate::broker::adapters::pulsar::admin_write::CREATE_TOPIC_ACTION;
use crate::broker::envelope::{BrokerError, BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::{read_policy_before_open, EffectiveInactivePolicy};
use crate::broker::observe::ObserveValue;
use crate::broker::ports::{BrokerAdmin, BrokerTopicCreator, CreateTopicOutcome, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::security::WriteGuard;
use serde::{Deserialize, Serialize};

/// The workspace reads at most 256 partitions (`PARTITIONED_STATS_MAX_PARTITIONS`);
/// a larger topic could be created but never opened (Ruling B14 M5).
pub const MAX_CREATE_PARTITIONS: u32 =
    crate::broker::stats::PARTITIONED_STATS_MAX_PARTITIONS as u32;
const MAX_NAME_LENGTH: usize = 255;

const READ_ONLY_MESSAGE: &str = "This connection is read-only; the topic was not created.";
const ALREADY_EXISTS_MESSAGE: &str = "Already exists";
const FORBIDDEN_MESSAGE: &str = "The broker refused to create this topic (permission denied).";
const OUTCOME_UNKNOWN_MESSAGE: &str = "The create did not finish; the topic may have been created.";

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateTopicRequestDto {
    pub tenant: String,
    pub namespace: String,
    pub name: String,
    pub persistent: bool,
    pub partitions: u32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CreateTopicErrorCode {
    AlreadyExists,
    ReadOnly,
    Forbidden,
    InvalidName,
    InvalidPartitions,
    Transport,
    /// The PUT was sent but its answer never arrived and the lists do not
    /// show the topic yet: it may still have been created (Ruling B14 M3).
    /// Never retried automatically.
    OutcomeUnknown,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", rename_all = "camelCase")]
pub enum CreateTopicResultDto {
    Created {
        #[serde(rename = "fullName")]
        full_name: String,
        partitions: u32,
    },
    Failed {
        code: CreateTopicErrorCode,
        message: String,
    },
}

fn failed(code: CreateTopicErrorCode, message: impl Into<String>) -> CreateTopicResultDto {
    CreateTopicResultDto::Failed {
        code,
        message: message.into(),
    }
}

/// Pulsar's naming character set for tenants and namespaces (`[-=:.\w]`,
/// ASCII), applied to the topic name so it is always one safe path segment;
/// plus the spec's `-partition-N` rule.
pub fn validate_topic_name(name: &str) -> Result<(), String> {
    if name.is_empty() {
        return Err("Enter a topic name.".to_string());
    }
    if name.len() > MAX_NAME_LENGTH {
        return Err(format!(
            "Topic names are at most {MAX_NAME_LENGTH} characters."
        ));
    }
    if name == "." || name == ".." {
        return Err("A topic name cannot be . or ..".to_string());
    }
    if !name
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '=' | ':'))
    {
        return Err("Use letters, digits, - _ . = : only.".to_string());
    }
    if let Some((_, digits)) = name.rsplit_once("-partition-") {
        if !digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit()) {
            return Err("A topic name must not end in -partition-N.".to_string());
        }
    }
    Ok(())
}

fn broker_failure(error: &BrokerError) -> CreateTopicResultDto {
    match error.code {
        BrokerErrorCode::AuthenticationFailed | BrokerErrorCode::Forbidden => {
            failed(CreateTopicErrorCode::Forbidden, FORBIDDEN_MESSAGE)
        }
        _ => failed(
            CreateTopicErrorCode::Transport,
            format!("The topic was not created: {}", error.message),
        ),
    }
}

/// Whether the PUT may have reached the broker and changed it although no
/// answer saying so arrived: no status (timeout, dropped connection, cut-off
/// body) or a 5xx. Every other refusal is definite.
fn outcome_may_be_unknown(error: &BrokerError) -> bool {
    matches!(
        error.code,
        BrokerErrorCode::Timeout
            | BrokerErrorCode::SourceUnavailable
            | BrokerErrorCode::MalformedResponse
    )
}

/// Ruling B14 M3: resolves an unconfirmed PUT from the topic lists only
/// (non-loading). The topic was absent just before the PUT, so present now
/// means created. Absent after a timeout may still be in flight; absent after
/// an answered failure (5xx) is that failure.
async fn resolve_unconfirmed(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
    partitions: u32,
    error: &BrokerError,
) -> CreateTopicResultDto {
    match find_topic_in_lists(admin, topic).await {
        Ok(existence) if existence.exists => CreateTopicResultDto::Created {
            full_name: existence.full_name,
            partitions,
        },
        Ok(_) if error.code != BrokerErrorCode::Timeout => broker_failure(error),
        _ => failed(
            CreateTopicErrorCode::OutcomeUnknown,
            OUTCOME_UNKNOWN_MESSAGE,
        ),
    }
}

pub async fn create_topic_with(
    admin: &dyn BrokerAdmin,
    creator: &dyn BrokerTopicCreator,
    guard: &WriteGuard,
    request: &CreateTopicRequestDto,
) -> CreateTopicResultDto {
    let Ok(permit) = guard.authorize(CREATE_TOPIC_ACTION) else {
        return failed(CreateTopicErrorCode::ReadOnly, READ_ONLY_MESSAGE);
    };
    if let Err(message) = validate_topic_name(&request.name) {
        return failed(CreateTopicErrorCode::InvalidName, message);
    }
    if request.partitions > MAX_CREATE_PARTITIONS {
        return failed(
            CreateTopicErrorCode::InvalidPartitions,
            format!("Partitions must be between 0 and {MAX_CREATE_PARTITIONS}."),
        );
    }
    let topic = TopicRef {
        tenant: request.tenant.clone(),
        namespace: request.namespace.clone(),
        topic: request.name.clone(),
        persistent: request.persistent,
    };
    match find_topic_in_lists(admin, &topic).await {
        Ok(existence) if existence.exists => {
            return failed(CreateTopicErrorCode::AlreadyExists, ALREADY_EXISTS_MESSAGE)
        }
        Ok(_) => {}
        Err(error) => return broker_failure(&error),
    }
    match creator
        .create_topic(&permit, &topic, request.partitions)
        .await
    {
        Ok(CreateTopicOutcome::Created) => CreateTopicResultDto::Created {
            full_name: full_topic_name(&topic),
            partitions: request.partitions,
        },
        Ok(CreateTopicOutcome::AlreadyExists { .. }) => {
            failed(CreateTopicErrorCode::AlreadyExists, ALREADY_EXISTS_MESSAGE)
        }
        Ok(CreateTopicOutcome::InvalidName { reason }) => {
            failed(CreateTopicErrorCode::InvalidName, reason)
        }
        Err(error) if outcome_may_be_unknown(&error) => {
            resolve_unconfirmed(admin, &topic, request.partitions, &error).await
        }
        Err(error) => broker_failure(&error),
    }
}

/// The create dialog's inactive-topic consequence, from the namespace policy
/// and the stored broker keys only (spec §4.6; Invariant 9; Ruling B10).
pub async fn create_topic_policy_with(
    admin: &dyn BrokerAdmin,
    tenant: &str,
    namespace: &str,
    settings: Option<&ObserveValue<BrokerRuntimeSettings>>,
) -> ObserveValue<EffectiveInactivePolicy> {
    read_policy_before_open(admin, tenant, namespace, settings).await
}

/// The read-only refusal happens inside `create_topic_with`, before any
/// request (building the pooled adapter sends nothing).
#[tauri::command]
pub async fn broker_create_topic(
    connection_id: String,
    request: CreateTopicRequestDto,
) -> Result<ResultEnvelope<CreateTopicResultDto>, String> {
    let (row, admin) = admin_for_connection(&connection_id)?;
    let guard = WriteGuard::new(row.read_only);
    Ok(ResultEnvelope::ok(
        create_topic_with(&admin, &admin, &guard, &request).await,
        BrokerSource::AdminRest,
    ))
}

#[tauri::command]
pub async fn broker_get_create_topic_policy(
    connection_id: String,
    tenant: String,
    namespace: String,
) -> Result<ResultEnvelope<ObserveValue<EffectiveInactivePolicy>>, String> {
    let (row, admin) = admin_for_connection(&connection_id)?;
    let settings = stored_runtime_settings(&row);
    Ok(ResultEnvelope::ok(
        create_topic_policy_with(&admin, &tenant, &namespace, settings.as_ref()).await,
        BrokerSource::AdminRest,
    ))
}
