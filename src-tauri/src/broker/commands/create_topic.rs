//! Create Topic (spec §4.6, §6.2, §8; §7 supersedes B-07 for create only).
//! Order: write guard (Invariant 1, before any request) → name and
//! partition validation → existence from the topic lists (the partitioned
//! list is authoritative, so metadata left by GC counts as existing) → one
//! PUT, never retried. Only a definite answer may say "not created" (Ruling
//! B20): a connection that never opened, or a 4xx. A PUT that may have
//! reached the broker without one (no status back, or any 5xx) is resolved by
//! one more non-loading list read, never by sending it again (B14 M3). The
//! app never adds a subscription or changes a policy to keep a created topic
//! alive; the dialog shows the consequence instead.

use super::{
    admin_for_connection, admin_for_loaded_row, find_topic_in_lists, full_topic_name, load_row,
    stored_runtime_settings,
};
use crate::broker::adapters::pulsar::admin_rest::PulsarAdminRest;
use crate::broker::adapters::pulsar::admin_write::CREATE_TOPIC_ACTION;
use crate::broker::envelope::{BrokerError, BrokerErrorCode, BrokerSource, ResultEnvelope};
use crate::broker::inactive_policy::{read_policy_before_open, EffectiveInactivePolicy};
use crate::broker::observe::ObserveValue;
use crate::broker::ports::{BrokerAdmin, BrokerTopicCreator, CreateTopicOutcome, TopicRef};
use crate::broker::runtime_settings::BrokerRuntimeSettings;
use crate::broker::security::WriteGuard;
use crate::broker::store::ConnectionRow;
use serde::{Deserialize, Serialize};

/// The workspace reads at most 256 partitions (`PARTITIONED_STATS_MAX_PARTITIONS`);
/// a larger topic could be created but never opened (Ruling B14 M5).
pub const MAX_CREATE_PARTITIONS: u32 =
    crate::broker::stats::PARTITIONED_STATS_MAX_PARTITIONS as u32;
const MAX_NAME_LENGTH: usize = 255;

const READ_ONLY_MESSAGE: &str = "This connection is read-only; the topic was not created.";
const SEND_ONLY_MESSAGE: &str =
    "A Pulsar added on the Broker pages sends and reads; it does not create topics. The topic was not created.";
const ALREADY_EXISTS_MESSAGE: &str = "Already exists";
const FORBIDDEN_MESSAGE: &str = "The broker refused to create this topic (permission denied).";
const LIST_FORBIDDEN_MESSAGE: &str =
    "The topics in this namespace could not be listed (permission denied); nothing was created.";
const AUTHENTICATION_MESSAGE: &str =
    "The broker did not accept this connection's credentials; the topic was not created.";
const OUTCOME_UNKNOWN_MESSAGE: &str = "The topic may have been created; refresh the list to check.";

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
        partitioned: bool,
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

/// A definite refusal of the PUT itself: nothing was sent, or a 4xx.
fn create_refused(error: &BrokerError) -> CreateTopicResultDto {
    match error.code {
        BrokerErrorCode::AuthenticationFailed => {
            failed(CreateTopicErrorCode::Forbidden, AUTHENTICATION_MESSAGE)
        }
        BrokerErrorCode::Forbidden => failed(CreateTopicErrorCode::Forbidden, FORBIDDEN_MESSAGE),
        _ => failed(
            CreateTopicErrorCode::Transport,
            format!("The topic was not created: {}", error.message),
        ),
    }
}

/// The existence check before the PUT failed, so no create was attempted.
fn listing_failed(error: &BrokerError) -> CreateTopicResultDto {
    match error.code {
        BrokerErrorCode::AuthenticationFailed => {
            failed(CreateTopicErrorCode::Forbidden, AUTHENTICATION_MESSAGE)
        }
        BrokerErrorCode::Forbidden => {
            failed(CreateTopicErrorCode::Forbidden, LIST_FORBIDDEN_MESSAGE)
        }
        _ => failed(
            CreateTopicErrorCode::Transport,
            format!(
                "The topic list could not be read, so nothing was created: {}",
                error.message
            ),
        ),
    }
}

/// Ruling B20: resolves an unconfirmed PUT from the topic lists only
/// (non-loading). The topic was absent just before the PUT, so listed now
/// means created, reported with the layout the lists show. Absent, or a
/// list read that fails, proves nothing: the broker may still create it.
async fn resolve_unconfirmed(admin: &dyn BrokerAdmin, topic: &TopicRef) -> CreateTopicResultDto {
    match find_topic_in_lists(admin, topic).await {
        Ok(existence) if existence.exists => CreateTopicResultDto::Created {
            full_name: existence.full_name,
            partitioned: existence.partitioned,
            partitions: existence.partitions_listed,
        },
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
        Err(error) => return listing_failed(&error),
    }
    match creator
        .create_topic(&permit, &topic, request.partitions)
        .await
    {
        Ok(CreateTopicOutcome::Created) => CreateTopicResultDto::Created {
            full_name: full_topic_name(&topic),
            partitioned: request.partitions > 0,
            partitions: request.partitions,
        },
        Ok(CreateTopicOutcome::Unconfirmed { .. }) => resolve_unconfirmed(admin, &topic).await,
        Ok(CreateTopicOutcome::AlreadyExists { .. }) => {
            failed(CreateTopicErrorCode::AlreadyExists, ALREADY_EXISTS_MESSAGE)
        }
        Ok(CreateTopicOutcome::InvalidName { reason }) => {
            failed(CreateTopicErrorCode::InvalidName, reason)
        }
        Err(error) => create_refused(&error),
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

/// Create for a stored connection. A read-only row is refused from the row
/// alone, before `build_admin` resolves its secret (review m1): a missing
/// keychain entry must not turn the read-only answer into an error.
/// An any-topic connection (made by the Broker pages) is writable for sending
/// only, by its send token or because its Pulsar needs no token; that never
/// extends to Admin writes, so it is refused, and says so without calling it
/// read-only.
async fn create_for_row(
    row: &ConnectionRow,
    send_any_topic: bool,
    request: &CreateTopicRequestDto,
    build_admin: impl FnOnce(&ConnectionRow) -> Result<PulsarAdminRest, String>,
) -> Result<CreateTopicResultDto, String> {
    if row.read_only {
        return Ok(failed(CreateTopicErrorCode::ReadOnly, READ_ONLY_MESSAGE));
    }
    if send_any_topic {
        return Ok(failed(CreateTopicErrorCode::ReadOnly, SEND_ONLY_MESSAGE));
    }
    let admin = build_admin(row)?;
    let guard = WriteGuard::new(row.read_only);
    Ok(create_topic_with(&admin, &admin, &guard, request).await)
}

#[tauri::command]
pub async fn broker_create_topic(
    connection_id: String,
    request: CreateTopicRequestDto,
) -> Result<ResultEnvelope<CreateTopicResultDto>, String> {
    let row = load_row(&connection_id)?;
    let send_any_topic = crate::broker::connection_extras::get(
        &crate::db::open_product_db_shared()?,
        &connection_id,
    )
    .map_err(|e| e.message)?
    .send_any_topic;
    Ok(ResultEnvelope::ok(
        create_for_row(&row, send_any_topic, &request, admin_for_loaded_row).await?,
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

/// Golden wire shapes for every create answer (Plan 1b Task 8);
/// `tests/broker-console-workspace-contracts.test.mjs` parses the same file.
#[cfg(test)]
mod golden {
    use super::*;
    use crate::broker::wire_golden::assert_golden;

    fn json(result: CreateTopicResultDto) -> serde_json::Value {
        serde_json::to_value(result).unwrap()
    }

    #[test]
    fn create_results_match_the_golden_file() {
        use CreateTopicErrorCode::*;
        let cases = serde_json::json!({
            "created": json(CreateTopicResultDto::Created {
                full_name: "persistent://public/p1/fresh".into(),
                partitioned: false,
                partitions: 0,
            }),
            "createdPartitioned": json(CreateTopicResultDto::Created {
                full_name: "persistent://public/p1/fanout".into(),
                partitioned: true,
                partitions: 4,
            }),
            "alreadyExists": json(failed(AlreadyExists, ALREADY_EXISTS_MESSAGE)),
            "readOnly": json(failed(ReadOnly, READ_ONLY_MESSAGE)),
            "forbidden": json(failed(Forbidden, FORBIDDEN_MESSAGE)),
            "invalidName": json(failed(InvalidName, validate_topic_name("a/b").unwrap_err())),
            "invalidPartitions": json(failed(
                InvalidPartitions,
                format!("Partitions must be between 0 and {MAX_CREATE_PARTITIONS}."),
            )),
            "transport": json(failed(Transport, "The topic was not created: connection refused")),
            "outcomeUnknown": json(failed(OutcomeUnknown, OUTCOME_UNKNOWN_MESSAGE)),
        });
        assert_golden("create-topic-results.wire.json", &cases);
    }
}

/// Review m1 (Ruling G1): a read-only connection answers `readOnly` even when
/// its keychain secret is missing; nothing is resolved, built or sent.
#[cfg(test)]
mod read_only_row {
    use super::*;

    fn row(read_only: bool) -> ConnectionRow {
        ConnectionRow {
            id: "c1".into(),
            kind: "pulsar".into(),
            environment_kind: "unknown".into(),
            config_version: 1,
            name: "Local".into(),
            color: "green".into(),
            admin_url: "http://127.0.0.1:9".into(),
            broker_url: "pulsar://127.0.0.1:6650".into(),
            auth_type: "token".into(),
            secret_handle_id: Some("missing-handle".into()),
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 1_000,
            last_status: "unknown".into(),
            last_checked_at: None,
            broker_version: None,
            capabilities_json: None,
            created_at: 1,
            updated_at: 1,
        }
    }

    fn request() -> CreateTopicRequestDto {
        serde_json::from_value(serde_json::json!({
            "tenant": "public", "namespace": "p1", "name": "fresh", "persistent": true, "partitions": 0
        }))
        .unwrap()
    }

    fn missing_secret(_: &ConnectionRow) -> Result<PulsarAdminRest, String> {
        Err("no stored token for handle \"missing-handle\"".into())
    }

    #[tokio::test]
    async fn a_read_only_row_with_a_missing_secret_is_read_only() {
        let result = create_for_row(&row(true), false, &request(), missing_secret).await;
        assert_eq!(
            result,
            Ok(failed(CreateTopicErrorCode::ReadOnly, READ_ONLY_MESSAGE))
        );
    }

    #[tokio::test]
    async fn a_writable_row_with_a_missing_secret_still_reports_the_keychain_error() {
        let result = create_for_row(&row(false), false, &request(), missing_secret).await;
        assert!(result.unwrap_err().contains("no stored token"));
    }

    /// A writable any-topic connection (a send token, or a Pulsar that needs no
    /// token) is writable for sending only: Admin topic creation stays refused,
    /// before any secret is resolved, and the answer does not call it read-only.
    #[tokio::test]
    async fn an_any_topic_row_writable_for_sending_cannot_create_topics() {
        let result = create_for_row(&row(false), true, &request(), |_: &ConnectionRow| {
            panic!("no admin is built for an any-topic connection")
        })
        .await;
        assert_eq!(
            result,
            Ok(failed(CreateTopicErrorCode::ReadOnly, SEND_ONLY_MESSAGE))
        );
        // Read-only (a read token without a send token) still says read-only.
        let result = create_for_row(&row(true), true, &request(), |_: &ConnectionRow| {
            panic!("no admin is built for a read-only connection")
        })
        .await;
        assert_eq!(
            result,
            Ok(failed(CreateTopicErrorCode::ReadOnly, READ_ONLY_MESSAGE))
        );
    }
}
