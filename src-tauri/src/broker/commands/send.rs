//! Phase C Send Message commands.
//!
//! The renderer supplies only a structured topic selected from an observed
//! list and the editable draft. This module validates and binds the draft in
//! Rust, persists metadata before any binary send, and is the only caller of
//! the one-shot producer path. Prepared bytes remain in memory only; a process
//! restart therefore cannot silently resume a send.

use crate::broker::adapters::pulsar::binary::{
    self, BinaryClientConfig, BinaryError, ProduceOptions,
};
use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::ports::{BrokerAdmin, TopicRef};
use crate::broker::security::WriteGuard;
use crate::broker::send::{
    self, canonical_fingerprint, hash_confirmation_token, hex_digest, validate_prepare_request,
    ConfirmationToken, PayloadEncoding, PreparedSend, ProduceAllowlist, SendPrepareRequest,
    SendStatus, SendTopic,
};
use crate::broker::store::{self, ConnectionRow, ProducePolicyRow, SendRecordRow};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};

const MIN_SEND_INTERVAL_MS: i64 = 250;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendErrorDto {
    pub code: String,
    pub message: String,
    pub retryable: bool,
    pub may_have_published: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendPreviewDto {
    pub connection_id: String,
    pub config_version: i64,
    pub topic: SendTopic,
    pub payload_encoding: PayloadEncoding,
    pub payload_length: usize,
    pub payload_sha256: String,
    pub key_present: bool,
    pub key_length: usize,
    pub properties: Vec<send::SendProperty>,
    pub event_time_ms: Option<i64>,
    pub producer_name: String,
    pub allow_rule: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendPrepareResponse {
    pub request_id: String,
    pub status: SendStatus,
    pub expires_at: Option<i64>,
    pub confirmation_token: Option<String>,
    pub preview: Option<SendPreviewDto>,
    pub error: Option<SendErrorDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendExecuteRequest {
    pub request_id: String,
    pub confirmation_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendExecuteResponse {
    pub request_id: String,
    pub status: SendStatus,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub message_id: Option<String>,
    pub partition: Option<i32>,
    pub producer_name: Option<String>,
    pub close_confirmed: Option<bool>,
    pub error: Option<SendErrorDto>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SendHistoryEntry {
    pub request_id: String,
    pub status: SendStatus,
    pub connection_id: String,
    pub config_version: i64,
    pub environment_fingerprint: String,
    pub topic: SendTopic,
    pub payload_encoding: PayloadEncoding,
    pub payload_length: usize,
    pub payload_sha256: String,
    pub key_present: bool,
    pub key_length: usize,
    pub property_count: usize,
    pub event_time_ms: Option<i64>,
    pub producer_name: Option<String>,
    pub allow_rule: Option<String>,
    pub created_at: i64,
    pub started_at: Option<i64>,
    pub ended_at: Option<i64>,
    pub message_id: Option<String>,
    pub partition: Option<i32>,
    pub close_confirmed: Option<bool>,
    pub error: Option<SendErrorDto>,
}

#[derive(Clone)]
struct PendingPrepared {
    request: SendPrepareRequest,
    prepared: PreparedSend,
    fingerprint: String,
}

static PENDING_PREPARED: OnceLock<Mutex<HashMap<String, PendingPrepared>>> = OnceLock::new();
static SEND_GATES: OnceLock<Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>> = OnceLock::new();
static LAST_SEND: OnceLock<Mutex<HashMap<String, Instant>>> = OnceLock::new();
static SESSION_ID: OnceLock<String> = OnceLock::new();
static SEND_RECOVERY: OnceLock<()> = OnceLock::new();
static SEND_RECOVERY_LOCK: OnceLock<Mutex<()>> = OnceLock::new();

fn pending_prepared() -> &'static Mutex<HashMap<String, PendingPrepared>> {
    PENDING_PREPARED.get_or_init(|| Mutex::new(HashMap::new()))
}

fn send_gates() -> &'static Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>> {
    SEND_GATES.get_or_init(|| Mutex::new(HashMap::new()))
}

fn last_send() -> &'static Mutex<HashMap<String, Instant>> {
    LAST_SEND.get_or_init(|| Mutex::new(HashMap::new()))
}

fn session_id() -> &'static str {
    SESSION_ID
        .get_or_init(|| uuid::Uuid::new_v4().simple().to_string())
        .as_str()
}

fn recover_inflight_once(conn: &rusqlite::Connection, now: i64) -> Result<(), String> {
    let recovery_lock = SEND_RECOVERY_LOCK.get_or_init(|| Mutex::new(()));
    let _recovery_guard = recovery_lock
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if SEND_RECOVERY.get().is_some() {
        return Ok(());
    }
    store::recover_inflight_sends(conn, now).map_err(|error| error.message)?;
    let _ = SEND_RECOVERY.set(());
    Ok(())
}

fn producer_name(request_id: &str) -> String {
    format!("penguin-panel-{}-{}", session_id(), request_id)
}

fn policy_from_row(policy: Option<&ProducePolicyRow>) -> ProduceAllowlist {
    let namespaces = policy
        .and_then(|policy| {
            serde_json::from_str::<Vec<String>>(&policy.namespace_allowlist_json).ok()
        })
        .unwrap_or_default();
    let topics = policy
        .and_then(|policy| serde_json::from_str::<Vec<String>>(&policy.topic_allowlist_json).ok())
        .unwrap_or_default();
    ProduceAllowlist::new(namespaces, topics)
}

fn config_version(row: &ConnectionRow, _policy: Option<&ProducePolicyRow>) -> i64 {
    row.config_version
}

fn error(code: &str, message: &str, retryable: bool, may_have_published: bool) -> SendErrorDto {
    SendErrorDto {
        code: code.to_string(),
        message: message.to_string(),
        retryable,
        may_have_published,
    }
}

fn validation_error(validation: send::SendValidationError) -> SendErrorDto {
    let code = match validation.code {
        send::SendValidationCode::InvalidPayload => "invalidPayload",
        send::SendValidationCode::InvalidProperties => "invalidProperties",
        send::SendValidationCode::InvalidTarget => "invalidTarget",
    };
    error(code, validation.message, false, false)
}

fn execute_preflight_error(
    row: &ConnectionRow,
    policy: Option<&ProducePolicyRow>,
    record: &SendRecordRow,
    topic: &SendTopic,
) -> Option<SendErrorDto> {
    if config_version(row, policy) != record.config_version {
        return Some(error(
            "internal",
            "The connection or Produce policy changed; prepare again.",
            false,
            false,
        ));
    }
    if row.read_only {
        return Some(error(
            "readOnlyBlocked",
            "The connection is read-only; nothing was sent.",
            false,
            false,
        ));
    }
    let allowlist = policy_from_row(policy);
    if allowlist.matching_rule(topic).as_deref() != record.allow_rule.as_deref() {
        return Some(error(
            "targetNotAllowed",
            "The selected topic is no longer in the Produce allowlist.",
            false,
            false,
        ));
    }
    if !matches!(row.auth_type.as_str(), "none" | "jwt") {
        return Some(error(
            "unsupported",
            "This binary authentication type cannot produce messages.",
            false,
            false,
        ));
    }
    if row.auth_type == "jwt"
        && policy
            .and_then(|policy| policy.produce_secret_handle_id.as_ref())
            .is_none()
    {
        return Some(error(
            "produceCredentialMissing",
            "The separate Produce credential is missing.",
            false,
            false,
        ));
    }
    None
}

/// The final synchronous save/claim boundary. The save command starts its own
/// IMMEDIATE transaction before replacing credentials, so neither its row nor
/// its policy/secret-store replacement can cross this recheck and claim.
/// Once claimed, the immutable config/token may finish sending across later saves.
fn start_current_send<F, Resolve, Start, Clock>(
    conn: &mut rusqlite::Connection,
    record: &SendRecordRow,
    topic: &SendTopic,
    provided_hash: &str,
    claim_clock: Clock,
    resolve: Resolve,
    start: Start,
) -> Result<Result<(i64, F), SendErrorDto>, String>
where
    Resolve: FnOnce(Option<&str>) -> Result<Option<String>, String>,
    Start: FnOnce(ConnectionRow, Option<String>) -> F,
    Clock: FnOnce() -> i64,
{
    let transaction = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let Some(row) =
        store::get_connection(&transaction, &record.connection_id).map_err(|e| e.message)?
    else {
        return Ok(Err(error(
            "internal",
            "The connection no longer exists; prepare again.",
            false,
            false,
        )));
    };
    let policy =
        store::get_produce_policy(&transaction, &record.connection_id).map_err(|e| e.message)?;
    if let Some(send_error) = execute_preflight_error(&row, policy.as_ref(), record, topic) {
        return Ok(Err(send_error));
    }
    if crate::broker::cache::environment_fingerprint(&row) != record.environment_fingerprint {
        return Ok(Err(error(
            "internal",
            "The connection security identity changed; prepare again.",
            false,
            false,
        )));
    }
    let token = if row.auth_type == "jwt" {
        let handle = policy
            .as_ref()
            .and_then(|p| p.produce_secret_handle_id.as_deref());
        match resolve(handle) {
            Ok(token) => token,
            Err(message) => {
                return Ok(Err(error(
                    "produceCredentialMissing",
                    &message,
                    false,
                    false,
                )))
            }
        }
    } else {
        None
    };
    // Both writer-lock acquisition and platform credential resolution can
    // block. Sample only now, immediately before the expiry-guarded SQL claim.
    let claim_now = claim_clock();
    if !store::claim_send_for_execution(&transaction, &record.request_id, provided_hash, claim_now)
        .map_err(|e| e.message)?
    {
        return Ok(Err(error(
            "confirmationReplayed",
            "This confirmation was already consumed or expired.",
            false,
            false,
        )));
    }
    transaction.commit().map_err(|e| e.to_string())?;
    Ok(Ok((claim_now, start(row, token))))
}

/// Publish a confirmation only if the completed Admin observation still
/// belongs to the saved identity; serialize this check and insertion with saves.
fn persist_current_prepared(
    conn: &mut rusqlite::Connection,
    record: &SendRecordRow,
    topic: &SendTopic,
) -> Result<Option<SendErrorDto>, String> {
    let transaction = conn
        .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
        .map_err(|e| e.to_string())?;
    let Some(current) =
        store::get_connection(&transaction, &record.connection_id).map_err(|e| e.message)?
    else {
        return Ok(Some(error(
            "internal",
            "The connection no longer exists; prepare again.",
            false,
            false,
        )));
    };
    let policy =
        store::get_produce_policy(&transaction, &record.connection_id).map_err(|e| e.message)?;
    if let Some(err) = execute_preflight_error(&current, policy.as_ref(), record, topic) {
        return Ok(Some(err));
    }
    if crate::broker::cache::environment_fingerprint(&current) != record.environment_fingerprint {
        return Ok(Some(error(
            "internal",
            "The connection security identity changed; prepare again.",
            false,
            false,
        )));
    }
    store::insert_send_record(&transaction, record).map_err(|e| e.message)?;
    transaction.commit().map_err(|e| e.to_string())?;
    Ok(None)
}

fn rejected_prepare(request_id: String, err: SendErrorDto) -> SendPrepareResponse {
    SendPrepareResponse {
        request_id,
        status: SendStatus::Rejected,
        expires_at: None,
        confirmation_token: None,
        preview: None,
        error: Some(err),
    }
}

fn rejected_execute(request_id: String, err: SendErrorDto) -> SendExecuteResponse {
    SendExecuteResponse {
        request_id,
        status: SendStatus::Rejected,
        started_at: None,
        ended_at: Some(super::now_ms()),
        message_id: None,
        partition: None,
        producer_name: None,
        close_confirmed: None,
        error: Some(err),
    }
}

fn pending_execute(request_id: String, err: SendErrorDto) -> SendExecuteResponse {
    SendExecuteResponse {
        request_id,
        status: SendStatus::AwaitingConfirmation,
        started_at: None,
        ended_at: None,
        message_id: None,
        partition: None,
        producer_name: None,
        close_confirmed: None,
        error: Some(err),
    }
}

fn encoding_name(encoding: PayloadEncoding) -> String {
    match encoding {
        PayloadEncoding::Utf8 => "utf8",
        PayloadEncoding::Json => "json",
        PayloadEncoding::Base64 => "base64",
    }
    .to_string()
}

/// List-only existence, the same rule as the Send target chooser
/// (`summaries::find_topic_in_lists`, Invariant 9): never a loading read.
async fn topic_exists(
    row: &ConnectionRow,
    topic: &SendTopic,
    token: Option<String>,
) -> Result<bool, BrokerError> {
    let admin = super::admin_for_row(row, token)?;
    super::find_topic_in_lists(&admin, &send_topic_ref(topic))
        .await
        .map(|found| found.exists)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VerifyPhase {
    Prepare,
    Execute,
}

/// The existence gate both `broker_send_prepare` and `broker_send_execute`
/// pass before anything is produced. Fail closed: any list failure (either
/// the topic list or the partitioned list) is `topicVerificationFailed`,
/// never a guess that the topic exists.
async fn verify_topic_listed(
    row: &ConnectionRow,
    topic: &SendTopic,
    token: Option<String>,
    phase: VerifyPhase,
) -> Result<(), SendErrorDto> {
    match (topic_exists(row, topic, token).await, phase) {
        (Ok(true), _) => Ok(()),
        (Ok(false), VerifyPhase::Prepare) => Err(error(
            "topicNotFound",
            "The selected topic was not returned by the current Admin REST observation.",
            false,
            false,
        )),
        (Ok(false), VerifyPhase::Execute) => Err(error(
            "topicNotFound",
            "The selected topic is no longer returned by the current Admin observation.",
            false,
            false,
        )),
        (Err(broker_error), VerifyPhase::Prepare) => Err(error(
            "topicVerificationFailed",
            "The selected topic could not be verified; sending is blocked until observation succeeds.",
            broker_error.retryable,
            false,
        )),
        (Err(_), VerifyPhase::Execute) => Err(error(
            "topicVerificationFailed",
            "The selected topic could not be re-verified before send.",
            false,
            false,
        )),
    }
}

fn send_topic_ref(topic: &SendTopic) -> TopicRef {
    TopicRef {
        tenant: topic.tenant.clone(),
        namespace: topic.namespace.clone(),
        topic: topic.topic.clone(),
        persistent: topic.persistent,
    }
}

fn schema_allows_raw_payload(schema: &serde_json::Value) -> bool {
    schema
        .get("type")
        .and_then(serde_json::Value::as_str)
        .is_some_and(|schema_type| {
            schema_type.eq_ignore_ascii_case("NONE") || schema_type.eq_ignore_ascii_case("BYTES")
        })
}

async fn verify_raw_payload_schema(
    row: &ConnectionRow,
    topic: &SendTopic,
    token: Option<String>,
) -> Result<(), SendErrorDto> {
    let admin = super::admin_for_row(row, token).map_err(|_| {
        error(
            "topicVerificationFailed",
            "The selected topic schema could not be verified before send.",
            false,
            false,
        )
    })?;
    let topic_ref = send_topic_ref(topic);
    match admin.get_latest_schema(&topic_ref).await {
        Ok(schema) if schema_allows_raw_payload(&schema) => Ok(()),
        Ok(_) => Err(error(
            "unsupported",
            "Schema-producing topics are not supported by this send path.",
            false,
            false,
        )),
        Err(broker_error) if broker_error.code == BrokerErrorCode::NotFound => Ok(()),
        Err(_) => Err(error(
            "topicVerificationFailed",
            "The selected topic schema could not be verified before send.",
            false,
            false,
        )),
    }
}

fn record_from_prepared(
    request_id: &str,
    request: &SendPrepareRequest,
    prepared: &PreparedSend,
    row: &ConnectionRow,
    config_version: i64,
    status: &str,
    created_at: i64,
) -> SendRecordRow {
    SendRecordRow {
        request_id: request_id.to_string(),
        status: status.to_string(),
        connection_id: request.connection_id.clone(),
        config_version,
        environment_fingerprint: crate::broker::cache::environment_fingerprint(row),
        tenant: request.topic.tenant.clone(),
        namespace: request.topic.namespace.clone(),
        topic: request.topic.topic.clone(),
        persistent: request.topic.persistent,
        payload_encoding: encoding_name(prepared.payload_encoding),
        payload_length: prepared.payload_bytes.len() as i64,
        payload_sha256: hex_digest(&prepared.payload_bytes),
        request_fingerprint: canonical_fingerprint(request, &prepared.payload_bytes),
        key_present: prepared.key_bytes.is_some(),
        key_length: prepared.key_bytes.as_ref().map_or(0, Vec::len) as i64,
        property_count: prepared.properties.len() as i64,
        event_time_ms: prepared.event_time_ms.map(|value| value as i64),
        producer_name: None,
        allow_rule: None,
        confirmation_hash: None,
        confirmation_expires_at: None,
        created_at,
        started_at: None,
        ended_at: None,
        message_id: None,
        partition_id: None,
        close_confirmed: None,
        error_code: None,
        error_message: None,
        error_retryable: None,
        error_may_have_published: None,
    }
}

fn set_record_error(record: &mut SendRecordRow, err: &SendErrorDto) {
    record.error_code = Some(err.code.clone());
    record.error_message = Some(err.message.clone());
    record.error_retryable = Some(err.retryable);
    record.error_may_have_published = Some(err.may_have_published);
}

fn send_error_from_record(record: &SendRecordRow) -> Option<SendErrorDto> {
    Some(SendErrorDto {
        code: record.error_code.clone()?,
        message: record.error_message.clone().unwrap_or_default(),
        retryable: record.error_retryable.unwrap_or(false),
        may_have_published: record.error_may_have_published.unwrap_or(false),
    })
}

fn status_from_wire(status: &str) -> SendStatus {
    match status {
        "draft" => SendStatus::Draft,
        "validated" => SendStatus::Validated,
        "awaitingConfirmation" => SendStatus::AwaitingConfirmation,
        "sending" => SendStatus::Sending,
        "accepted" => SendStatus::Accepted,
        "cancelledBeforeSend" => SendStatus::CancelledBeforeSend,
        "unknownOutcome" => SendStatus::UnknownOutcome,
        _ => SendStatus::Rejected,
    }
}

fn history_from_record(record: SendRecordRow) -> SendHistoryEntry {
    let payload_encoding = match record.payload_encoding.as_str() {
        "json" => PayloadEncoding::Json,
        "base64" => PayloadEncoding::Base64,
        _ => PayloadEncoding::Utf8,
    };
    let record_error = send_error_from_record(&record);
    SendHistoryEntry {
        request_id: record.request_id,
        status: status_from_wire(&record.status),
        connection_id: record.connection_id,
        config_version: record.config_version,
        environment_fingerprint: record.environment_fingerprint,
        topic: SendTopic {
            tenant: record.tenant,
            namespace: record.namespace,
            topic: record.topic,
            persistent: record.persistent,
        },
        payload_encoding,
        payload_length: record.payload_length.max(0) as usize,
        payload_sha256: record.payload_sha256,
        key_present: record.key_present,
        key_length: record.key_length.max(0) as usize,
        property_count: record.property_count.max(0) as usize,
        event_time_ms: record.event_time_ms,
        producer_name: record.producer_name,
        allow_rule: record.allow_rule,
        created_at: record.created_at,
        started_at: record.started_at,
        ended_at: record.ended_at,
        message_id: record.message_id,
        partition: record
            .partition_id
            .and_then(|value| i32::try_from(value).ok()),
        close_confirmed: record.close_confirmed,
        error: record_error,
    }
}

fn binary_error(error_value: BinaryError) -> SendErrorDto {
    match error_value {
        BinaryError::UnknownOutcome(_) => error(
            "unknownSendOutcome",
            "The broker receipt was not confirmed. The message may have been published; do not retry automatically.",
            false,
            true,
        ),
        BinaryError::Produce(message)
            if message.to_ascii_lowercase().contains("fenced")
                || message.to_ascii_lowercase().contains("busy")
                || message.to_ascii_lowercase().contains("conflict") =>
        {
            error(
                "producerConflict",
                "The Shared Producer was rejected or is already busy.",
                false,
                false,
            )
        }
        BinaryError::Authentication(_) => error(
            "produceCredentialMissing",
            "The Produce credential was rejected by the broker.",
            false,
            false,
        ),
        BinaryError::Authorization(_) => error(
            "targetNotAllowed",
            "The Produce credential is not authorized for the selected topic.",
            false,
            false,
        ),
        BinaryError::Configuration(message) | BinaryError::Unsupported(message) => {
            error("unsupported", message, false, false)
        }
        BinaryError::Tls(_) => error("internal", "The broker TLS setup failed before send.", false, false),
        BinaryError::Connect(_) | BinaryError::Read(_) => {
            error("internal", "The broker connection failed before a receipt was available.", true, false)
        }
        BinaryError::Timeout(_) => error(
            "unknownSendOutcome",
            "The send timed out without a confirmed receipt. The message may have been published; do not retry automatically.",
            false,
            true,
        ),
        BinaryError::Produce(message) if message.contains("topic was not found") => error(
            "topicNotFound",
            "The selected topic was not found by the broker.",
            false,
            false,
        ),
        BinaryError::Produce(_) => error(
            "internal",
            "The broker rejected the send before a receipt was confirmed.",
            false,
            false,
        ),
    }
}

fn gate_for(key: &str) -> Arc<tokio::sync::Mutex<()>> {
    let mut gates = send_gates()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    Arc::clone(
        gates
            .entry(key.to_string())
            .or_insert_with(|| Arc::new(tokio::sync::Mutex::new(()))),
    )
}

fn rate_allowed(connection_id: &str) -> bool {
    let last = last_send()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    let now = Instant::now();
    !last.get(connection_id).is_some_and(|previous| {
        now.duration_since(*previous) < Duration::from_millis(MIN_SEND_INTERVAL_MS as u64)
    })
}

fn mark_send_attempt(connection_id: &str) {
    let mut last = last_send()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    last.insert(connection_id.to_string(), Instant::now());
}

fn remove_pending(request_id: &str) {
    let mut pending = pending_prepared()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    pending.remove(request_id);
}

fn load_pending(request_id: &str) -> Option<PendingPrepared> {
    pending_prepared()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .get(request_id)
        .cloned()
}

fn insert_pending(request_id: String, pending_value: PendingPrepared) {
    pending_prepared()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .insert(request_id, pending_value);
}

fn rejection_record(
    conn: &rusqlite::Connection,
    request_id: &str,
    request: &SendPrepareRequest,
    prepared: &PreparedSend,
    row: &ConnectionRow,
    policy: Option<&ProducePolicyRow>,
    err: &SendErrorDto,
    now: i64,
) -> Result<(), String> {
    let mut record = record_from_prepared(
        request_id,
        request,
        prepared,
        row,
        config_version(row, policy),
        "rejected",
        now,
    );
    record.ended_at = Some(now);
    set_record_error(&mut record, err);
    store::insert_send_record(conn, &record).map_err(|error| error.message)
}

#[tauri::command]
pub async fn broker_send_prepare(
    request: SendPrepareRequest,
) -> Result<SendPrepareResponse, String> {
    let request_id = uuid::Uuid::new_v4().to_string();
    let now = super::now_ms();
    let mut conn = crate::db::open_product_db_shared()?;
    recover_inflight_once(&conn, now)?;

    let prepared = match validate_prepare_request(&request) {
        Ok(prepared) => prepared,
        Err(validation) => return Ok(rejected_prepare(request_id, validation_error(validation))),
    };
    let row = match super::load_row(&request.connection_id) {
        Ok(row) => row,
        Err(message) => {
            return Ok(rejected_prepare(
                request_id,
                error("internal", &message, false, false),
            ))
        }
    };
    let policy =
        store::get_produce_policy(&conn, &request.connection_id).map_err(|error| error.message)?;
    let policy_allowlist = policy_from_row(policy.as_ref());

    if let Err(broker_error) = WriteGuard::new(row.read_only).authorize("broker.send.prepare") {
        let send_error = error("readOnlyBlocked", &broker_error.message, false, false);
        rejection_record(
            &conn,
            &request_id,
            &request,
            &prepared,
            &row,
            policy.as_ref(),
            &send_error,
            now,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }
    let Some(allow_rule) = policy_allowlist.matching_rule(&request.topic) else {
        let send_error = error(
            "targetNotAllowed",
            "The selected topic is not in the explicit Produce allowlist.",
            false,
            false,
        );
        rejection_record(
            &conn,
            &request_id,
            &request,
            &prepared,
            &row,
            policy.as_ref(),
            &send_error,
            now,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    };
    if !matches!(row.auth_type.as_str(), "none" | "jwt") {
        let send_error = error(
            "unsupported",
            "This binary authentication type cannot produce messages.",
            false,
            false,
        );
        rejection_record(
            &conn,
            &request_id,
            &request,
            &prepared,
            &row,
            policy.as_ref(),
            &send_error,
            now,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }
    if row.auth_type == "jwt"
        && policy
            .as_ref()
            .and_then(|policy| policy.produce_secret_handle_id.as_ref())
            .is_none()
    {
        let send_error = error(
            "produceCredentialMissing",
            "A separate Produce credential is required; the Observe credential is never reused.",
            false,
            false,
        );
        rejection_record(
            &conn,
            &request_id,
            &request,
            &prepared,
            &row,
            policy.as_ref(),
            &send_error,
            now,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }

    let observe_token = super::resolve_secret(row.secret_handle_id.as_deref())?;
    if let Err(send_error) = verify_topic_listed(
        &row,
        &request.topic,
        observe_token.clone(),
        VerifyPhase::Prepare,
    )
    .await
    {
        rejection_record(
            &conn,
            &request_id,
            &request,
            &prepared,
            &row,
            policy.as_ref(),
            &send_error,
            now,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }
    if let Err(send_error) = verify_raw_payload_schema(&row, &request.topic, observe_token).await {
        rejection_record(
            &conn,
            &request_id,
            &request,
            &prepared,
            &row,
            policy.as_ref(),
            &send_error,
            now,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }

    let fingerprint = canonical_fingerprint(&request, &prepared.payload_bytes);
    let token = ConfirmationToken::issue(now, send::CONFIRMATION_TTL_MS);
    let producer_name = producer_name(&request_id);
    let version = config_version(&row, policy.as_ref());
    let mut record = record_from_prepared(
        &request_id,
        &request,
        &prepared,
        &row,
        version,
        "awaitingConfirmation",
        now,
    );
    record.producer_name = Some(producer_name.clone());
    record.allow_rule = Some(allow_rule.clone());
    record.confirmation_hash = Some(token.digest().to_string());
    record.confirmation_expires_at = Some(token.expires_at);
    if let Some(send_error) = persist_current_prepared(&mut conn, &record, &request.topic)? {
        return Ok(rejected_prepare(request_id, send_error));
    }
    insert_pending(
        request_id.clone(),
        PendingPrepared {
            request: request.clone(),
            prepared: prepared.clone(),
            fingerprint,
        },
    );

    Ok(SendPrepareResponse {
        request_id,
        status: SendStatus::AwaitingConfirmation,
        expires_at: Some(token.expires_at),
        confirmation_token: Some(token.plaintext().to_string()),
        preview: Some(SendPreviewDto {
            connection_id: request.connection_id,
            config_version: version,
            topic: request.topic,
            payload_encoding: prepared.payload_encoding,
            payload_length: prepared.payload_bytes.len(),
            payload_sha256: hex_digest(&prepared.payload_bytes),
            key_present: prepared.key_bytes.is_some(),
            key_length: prepared.key_bytes.as_ref().map_or(0, Vec::len),
            properties: request.properties,
            event_time_ms: request.event_time_ms,
            producer_name,
            allow_rule,
        }),
        error: None,
    })
}

fn update_rejected(
    conn: &rusqlite::Connection,
    record: &mut SendRecordRow,
    send_error: SendErrorDto,
    now: i64,
) -> Result<SendExecuteResponse, String> {
    let expected_status = record.status.clone();
    record.status = "rejected".into();
    record.ended_at = Some(now);
    record.confirmation_hash = None;
    record.confirmation_expires_at = None;
    set_record_error(record, &send_error);
    let updated =
        store::update_send_record(conn, record, &expected_status).map_err(|error| error.message)?;
    if !updated {
        return Err("send record changed before its terminal state could be recorded".into());
    }
    remove_pending(&record.request_id);
    Ok(SendExecuteResponse {
        request_id: record.request_id.clone(),
        status: SendStatus::Rejected,
        started_at: record.started_at,
        ended_at: record.ended_at,
        message_id: None,
        partition: None,
        producer_name: record.producer_name.clone(),
        close_confirmed: None,
        error: Some(send_error),
    })
}

#[tauri::command]
pub async fn broker_send_execute(
    request: SendExecuteRequest,
) -> Result<SendExecuteResponse, String> {
    let now = super::now_ms();
    let mut conn = crate::db::open_product_db_shared()?;
    recover_inflight_once(&conn, now)?;
    let Some(mut record) =
        store::get_send_record(&conn, &request.request_id).map_err(|error| error.message)?
    else {
        return Ok(rejected_execute(
            request.request_id,
            error(
                "confirmationReplayed",
                "The confirmation request is not known.",
                false,
                false,
            ),
        ));
    };
    if record.status != "awaitingConfirmation" {
        let code = if record.status == "unknownOutcome" {
            "unknownSendOutcome"
        } else {
            "confirmationReplayed"
        };
        return Ok(rejected_execute(
            request.request_id,
            error(
                code,
                "This confirmation cannot be used again.",
                false,
                code == "unknownSendOutcome",
            ),
        ));
    }
    let Some(expires_at) = record.confirmation_expires_at else {
        return Ok(rejected_execute(
            request.request_id,
            error(
                "confirmationReplayed",
                "The confirmation token is no longer available.",
                false,
                false,
            ),
        ));
    };
    if now >= expires_at {
        store::expire_send(&conn, &request.request_id, now).map_err(|error| error.message)?;
        return Ok(rejected_execute(
            request.request_id,
            error(
                "confirmationExpired",
                "The confirmation token has expired; prepare again.",
                false,
                false,
            ),
        ));
    }
    let provided_hash = hash_confirmation_token(&request.confirmation_token);
    if record.confirmation_hash.as_deref() != Some(provided_hash.as_str()) {
        return Ok(rejected_execute(
            request.request_id,
            error(
                "confirmationReplayed",
                "The confirmation token does not match this prepared send.",
                false,
                false,
            ),
        ));
    }
    let Some(pending) = load_pending(&request.request_id) else {
        return update_rejected(
            &conn,
            &mut record,
            error(
                "confirmationReplayed",
                "The prepared bytes are no longer available; prepare again.",
                false,
                false,
            ),
            now,
        );
    };
    if pending.request.connection_id != record.connection_id
        || pending.request.topic.tenant != record.tenant
        || pending.request.topic.namespace != record.namespace
        || pending.request.topic.topic != record.topic
        || pending.fingerprint != record.request_fingerprint
    {
        return update_rejected(
            &conn,
            &mut record,
            error(
                "internal",
                "The prepared send metadata no longer matches its audit record.",
                false,
                false,
            ),
            now,
        );
    }

    let row = match super::load_row(&record.connection_id) {
        Ok(row) => row,
        Err(message) => {
            return Ok(rejected_execute(
                request.request_id,
                error("internal", &message, false, false),
            ))
        }
    };
    let policy =
        store::get_produce_policy(&conn, &record.connection_id).map_err(|error| error.message)?;
    let topic = SendTopic {
        tenant: record.tenant.clone(),
        namespace: record.namespace.clone(),
        topic: record.topic.clone(),
        persistent: record.persistent,
    };
    if let Some(send_error) = execute_preflight_error(&row, policy.as_ref(), &record, &topic) {
        return update_rejected(&conn, &mut record, send_error, now);
    }

    let observe_token = match super::resolve_secret(row.secret_handle_id.as_deref()) {
        Ok(token) => token,
        Err(message) => {
            return update_rejected(
                &conn,
                &mut record,
                error("topicVerificationFailed", &message, false, false),
                now,
            )
        }
    };
    if let Err(send_error) =
        verify_topic_listed(&row, &topic, observe_token.clone(), VerifyPhase::Execute).await
    {
        return update_rejected(&conn, &mut record, send_error, now);
    }
    if let Err(send_error) = verify_raw_payload_schema(&row, &topic, observe_token).await {
        return update_rejected(&conn, &mut record, send_error, now);
    }

    let gate = gate_for(&format!("{}:{}", record.connection_id, topic.full_name()));
    let _gate_guard = gate.lock().await;
    let Some(latest_record) =
        store::get_send_record(&conn, &request.request_id).map_err(|error| error.message)?
    else {
        return Ok(rejected_execute(
            request.request_id,
            error(
                "confirmationReplayed",
                "The prepared send is no longer known.",
                false,
                false,
            ),
        ));
    };
    if latest_record.status != "awaitingConfirmation" {
        let code = if latest_record.status == "unknownOutcome" {
            "unknownSendOutcome"
        } else {
            "confirmationReplayed"
        };
        return Ok(rejected_execute(
            request.request_id,
            error(
                code,
                "This confirmation cannot be used again.",
                false,
                code == "unknownSendOutcome",
            ),
        ));
    }
    if latest_record.config_version != record.config_version {
        record = latest_record;
        return update_rejected(
            &conn,
            &mut record,
            error(
                "internal",
                "The connection or Produce policy changed; prepare again.",
                false,
                false,
            ),
            now,
        );
    }
    record = latest_record;
    if !rate_allowed(&record.connection_id) {
        return Ok(pending_execute(
            request.request_id,
            error(
                "rateLimited",
                "A send for this connection was attempted too recently; the confirmation remains available.",
                true,
                false,
            ),
        ));
    }

    let options = ProduceOptions {
        producer_name: record
            .producer_name
            .clone()
            .unwrap_or_else(|| producer_name(&record.request_id)),
        key: pending.prepared.key_bytes.clone(),
        event_time_ms: pending.prepared.event_time_ms,
    };
    let producer = start_current_send(
        &mut conn,
        &record,
        &topic,
        &provided_hash,
        super::now_ms,
        super::resolve_secret,
        |current, produce_token| async move {
            let config = BinaryClientConfig {
                broker_url: current.broker_url,
                auth_type: current.auth_type,
                token: produce_token,
                tls_verify: current.tls_verify,
                tls_ca_path: current.tls_ca_path,
                timeout_ms: current.timeout_ms.max(1) as u64,
            };
            binary::produce_one_with_options_receipt(
                &config,
                &pending.prepared.topic,
                pending.prepared.payload_bytes,
                pending.prepared.properties,
                options,
            )
            .await
        },
    )?;
    let (claim_now, producer) = match producer {
        Ok(claimed) => claimed,
        Err(send_error) if send_error.code == "confirmationReplayed" => {
            return Ok(rejected_execute(request.request_id, send_error));
        }
        Err(send_error) => return update_rejected(&conn, &mut record, send_error, super::now_ms()),
    };
    record.status = "sending".into();
    record.started_at = Some(claim_now);
    record.confirmation_hash = None;
    record.confirmation_expires_at = None;
    mark_send_attempt(&record.connection_id);
    let adapter_result = producer.await;
    let ended_at = super::now_ms();
    match adapter_result {
        Ok(receipt) => {
            record.status = "accepted".into();
            record.ended_at = Some(ended_at);
            record.message_id = Some(receipt.message_id.clone());
            record.partition_id = receipt.partition.map(i64::from);
            record.close_confirmed = Some(receipt.producer_closed);
            let updated = store::update_send_record(&conn, &record, "sending")
                .map_err(|error| error.message)?;
            if !updated {
                return Err("send record changed before Accepted could be recorded".into());
            }
            remove_pending(&record.request_id);
            Ok(SendExecuteResponse {
                request_id: record.request_id,
                status: SendStatus::Accepted,
                started_at: record.started_at,
                ended_at: record.ended_at,
                message_id: Some(receipt.message_id),
                partition: receipt.partition,
                producer_name: record.producer_name,
                close_confirmed: Some(receipt.producer_closed),
                error: None,
            })
        }
        Err(adapter_error) => {
            let send_error = binary_error(adapter_error);
            record.status = if send_error.may_have_published {
                "unknownOutcome".into()
            } else {
                "rejected".into()
            };
            record.ended_at = Some(ended_at);
            set_record_error(&mut record, &send_error);
            let updated = store::update_send_record(&conn, &record, "sending")
                .map_err(|error| error.message)?;
            if !updated {
                return Err(
                    "send record changed before its terminal error could be recorded".into(),
                );
            }
            remove_pending(&record.request_id);
            Ok(SendExecuteResponse {
                request_id: record.request_id,
                status: status_from_wire(&record.status),
                started_at: record.started_at,
                ended_at: record.ended_at,
                message_id: None,
                partition: None,
                producer_name: record.producer_name,
                close_confirmed: None,
                error: Some(send_error),
            })
        }
    }
}

#[tauri::command]
pub async fn broker_cancel_send(
    request: SendExecuteRequest,
) -> Result<SendExecuteResponse, String> {
    let now = super::now_ms();
    let conn = crate::db::open_product_db_shared()?;
    let Some(record) =
        store::get_send_record(&conn, &request.request_id).map_err(|error| error.message)?
    else {
        return Ok(rejected_execute(
            request.request_id,
            error(
                "confirmationReplayed",
                "The prepared send is not known.",
                false,
                false,
            ),
        ));
    };
    let provided_hash = hash_confirmation_token(&request.confirmation_token);
    if !store::cancel_send(&conn, &request.request_id, &provided_hash, now)
        .map_err(|error| error.message)?
    {
        let code = if record
            .confirmation_expires_at
            .is_some_and(|expires| now >= expires)
        {
            "confirmationExpired"
        } else {
            "confirmationReplayed"
        };
        return Ok(rejected_execute(
            request.request_id,
            error(
                code,
                "The confirmation can no longer be cancelled.",
                false,
                false,
            ),
        ));
    }
    remove_pending(&request.request_id);
    Ok(SendExecuteResponse {
        request_id: record.request_id,
        status: SendStatus::CancelledBeforeSend,
        started_at: None,
        ended_at: Some(now),
        message_id: None,
        partition: None,
        producer_name: record.producer_name,
        close_confirmed: None,
        error: None,
    })
}

#[tauri::command]
pub async fn broker_list_send_history(
    connection_id: String,
    limit: Option<usize>,
) -> Result<Vec<SendHistoryEntry>, String> {
    let now = super::now_ms();
    let conn = crate::db::open_product_db_shared()?;
    recover_inflight_once(&conn, now)?;
    let current = store::get_connection(&conn, &connection_id)
        .map_err(|error| error.message)?
        .ok_or_else(|| "connection not found".to_string())?;
    let environment_fingerprint = crate::broker::cache::environment_fingerprint(&current);
    store::list_send_records_for_environment(
        &conn,
        &connection_id,
        &environment_fingerprint,
        limit.unwrap_or(100),
    )
    .map_err(|error| error.message)
    .map(|records| records.into_iter().map(history_from_record).collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    use tokio::net::TcpListener;

    fn test_row(admin_url: String) -> ConnectionRow {
        ConnectionRow {
            id: "c1".into(),
            kind: "pulsar".into(),
            environment_kind: "unknown".into(),
            config_version: 1,
            name: "test".into(),
            color: "blue".into(),
            admin_url,
            broker_url: "pulsar://localhost:6650".into(),
            auth_type: "none".into(),
            secret_handle_id: None,
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: false,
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

    fn topic(persistent: bool) -> SendTopic {
        SendTopic {
            tenant: "public".into(),
            namespace: "default".into(),
            topic: "orders".into(),
            persistent,
        }
    }

    async fn read_request(stream: &mut tokio::net::TcpStream) -> String {
        let mut request = Vec::new();
        let mut buffer = [0_u8; 1024];
        while request.len() < 64 * 1024 {
            let read = stream
                .read(&mut buffer)
                .await
                .expect("server read succeeds");
            if read == 0 {
                break;
            }
            request.extend_from_slice(&buffer[..read]);
            if request.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
        String::from_utf8_lossy(&request).into_owned()
    }

    async fn serve_json(listener: TcpListener, expected_path: &'static str, body: &'static str) {
        serve_json_sequence(listener, vec![(expected_path, body)]).await;
    }

    async fn serve_status_json(
        listener: TcpListener,
        expected_path: &'static str,
        status: u16,
        body: &'static str,
    ) {
        let (mut stream, _) = listener.accept().await.expect("server accepts request");
        let request = read_request(&mut stream).await;
        assert_eq!(
            request.lines().next().unwrap_or_default(),
            format!("GET {expected_path} HTTP/1.1")
        );
        let reason = match status {
            404 => "Not Found",
            500 => "Internal Server Error",
            _ => "OK",
        };
        let response = format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
            body.len(),
            body
        );
        stream
            .write_all(response.as_bytes())
            .await
            .expect("server writes response");
    }

    async fn serve_json_sequence(
        listener: TcpListener,
        responses: Vec<(&'static str, &'static str)>,
    ) {
        serve_status_sequence(
            listener,
            responses
                .into_iter()
                .map(|(path, body)| (path, 200, body))
                .collect(),
        )
        .await;
    }

    async fn serve_status_sequence(
        listener: TcpListener,
        responses: Vec<(&'static str, u16, &'static str)>,
    ) {
        for (expected_path, status, body) in responses {
            let (mut stream, _) = listener.accept().await.expect("server accepts request");
            let request = read_request(&mut stream).await;
            assert_eq!(
                request.lines().next().unwrap_or_default(),
                format!("GET {expected_path} HTTP/1.1")
            );
            let reason = if status == 200 { "OK" } else { "Error" };
            let response = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(), body
            );
            stream
                .write_all(response.as_bytes())
                .await
                .expect("server writes response");
        }
    }

    #[test]
    fn probe_timestamps_do_not_expire_the_frozen_monotonic_revision() {
        let mut row = test_row("http://fixture.invalid".into());
        row.config_version = 7;
        row.updated_at = 9000;
        row.last_checked_at = Some(9000);
        let policy = ProducePolicyRow {
            updated_at: 8000,
            ..Default::default()
        };
        assert_eq!(config_version(&row, Some(&policy)), 7);
        row.config_version = 8;
        assert_eq!(config_version(&row, Some(&policy)), 8);
    }

    fn claim_fixture() -> (rusqlite::Connection, ConnectionRow, SendRecordRow) {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        let row = test_row("http://fixture.invalid".into());
        store::upsert_connection(&conn, &row).unwrap();
        store::upsert_produce_policy(
            &conn,
            &ProducePolicyRow {
                connection_id: row.id.clone(),
                namespace_allowlist_json: r#"["public/default"]"#.into(),
                topic_allowlist_json: "[]".into(),
                ..Default::default()
            },
        )
        .unwrap();
        let record = SendRecordRow {
            request_id: uuid::Uuid::new_v4().to_string(),
            status: "awaitingConfirmation".into(),
            connection_id: row.id.clone(),
            config_version: 1,
            environment_fingerprint: crate::broker::cache::environment_fingerprint(&row),
            tenant: "public".into(),
            namespace: "default".into(),
            topic: "orders".into(),
            persistent: true,
            allow_rule: Some("namespace:public/default".into()),
            confirmation_hash: Some("fixture-hash".into()),
            confirmation_expires_at: Some(i64::MAX),
            ..Default::default()
        };
        store::insert_send_record(&conn, &record).unwrap();
        (conn, row, record)
    }

    #[test]
    fn prepare_completion_after_revision_save_has_no_confirmation_record() {
        let (mut conn, mut row, mut record) = claim_fixture();
        record.request_id = "late-prepare".into();
        row.config_version += 1;
        store::upsert_connection(&conn, &row).unwrap();
        let error = persist_current_prepared(&mut conn, &record, &topic(true))
            .unwrap()
            .unwrap();
        assert_eq!(error.code, "internal");
        assert!(store::get_send_record(&conn, &record.request_id)
            .unwrap()
            .is_none());
    }

    #[test]
    fn resolver_expiry_does_not_start_producer_or_consume_confirmation() {
        let (mut conn, mut row, mut record) = claim_fixture();
        row.auth_type = "jwt".into();
        row.secret_handle_id = Some("fixture-observe".into());
        store::upsert_connection(&conn, &row).unwrap();
        let mut policy = store::get_produce_policy(&conn, &row.id).unwrap().unwrap();
        policy.produce_secret_handle_id = Some("fixture-produce".into());
        store::upsert_produce_policy(&conn, &policy).unwrap();
        record.request_id = "resolver-expiry".into();
        record.environment_fingerprint = crate::broker::cache::environment_fingerprint(&row);
        record.confirmation_expires_at = Some(150);
        store::insert_send_record(&conn, &record).unwrap();
        let clock = std::cell::Cell::new(100);
        let producer_calls = std::cell::Cell::new(0);
        let result = start_current_send(
            &mut conn,
            &record,
            &topic(true),
            "fixture-hash",
            || clock.get(),
            |handle| {
                assert_eq!(handle, Some("fixture-produce"));
                clock.set(200);
                Ok(Some("fixture-only-token".into()))
            },
            |_, _| producer_calls.set(producer_calls.get() + 1),
        )
        .unwrap();
        assert_eq!(clock.get(), 200);
        assert_eq!(result.unwrap_err().code, "confirmationReplayed");
        assert_eq!(producer_calls.get(), 0);
        let stored = store::get_send_record(&conn, &record.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "awaitingConfirmation");
        assert_eq!(stored.started_at, None);
        assert_eq!(stored.confirmation_hash.as_deref(), Some("fixture-hash"));
        assert_eq!(stored.confirmation_expires_at, Some(150));
    }

    #[test]
    fn resolved_claim_time_is_shared_by_sql_record_and_producer_start_result() {
        let (mut conn, mut row, mut record) = claim_fixture();
        row.auth_type = "jwt".into();
        store::upsert_connection(&conn, &row).unwrap();
        let mut policy = store::get_produce_policy(&conn, &row.id).unwrap().unwrap();
        policy.produce_secret_handle_id = Some("fixture-produce".into());
        store::upsert_produce_policy(&conn, &policy).unwrap();
        record.request_id = "resolver-valid-claim-time".into();
        record.environment_fingerprint = crate::broker::cache::environment_fingerprint(&row);
        record.confirmation_expires_at = Some(250);
        store::insert_send_record(&conn, &record).unwrap();
        let clock = std::cell::Cell::new(100);
        let producer_calls = std::cell::Cell::new(0);
        let (claimed_at, ()) = start_current_send(
            &mut conn,
            &record,
            &topic(true),
            "fixture-hash",
            || clock.get(),
            |handle| {
                assert_eq!(handle, Some("fixture-produce"));
                clock.set(200);
                Ok(Some("fixture-only-token".into()))
            },
            |_, token| {
                assert_eq!(token.as_deref(), Some("fixture-only-token"));
                producer_calls.set(producer_calls.get() + 1)
            },
        )
        .unwrap()
        .unwrap();
        assert_eq!(claimed_at, 200);
        assert_eq!(producer_calls.get(), 1);
        let stored = store::get_send_record(&conn, &record.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "sending");
        assert_eq!(stored.started_at, Some(200));
        assert_eq!(stored.confirmation_hash, None);
        assert_eq!(stored.confirmation_expires_at, None);
    }

    #[test]
    fn cancelled_confirmation_cannot_start_producer_at_final_claim() {
        let (mut conn, _, record) = claim_fixture();
        assert!(store::cancel_send(&conn, &record.request_id, "fixture-hash", 100).unwrap());
        let producer_calls = std::cell::Cell::new(0);
        let result = start_current_send(
            &mut conn,
            &record,
            &topic(true),
            "fixture-hash",
            || 101,
            |_| Ok(None),
            |_, _| producer_calls.set(producer_calls.get() + 1),
        )
        .unwrap();
        assert_eq!(result.unwrap_err().code, "confirmationReplayed");
        assert_eq!(producer_calls.get(), 0);
        let stored = store::get_send_record(&conn, &record.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "cancelledBeforeSend");
        assert_eq!(stored.started_at, None);
        assert_eq!(stored.ended_at, Some(100));
        assert_eq!(stored.confirmation_hash, None);
    }

    #[test]
    fn final_revision_recheck_rejects_config_saved_while_queued_before_producer() {
        for change in ["display", "credential", "policy", "endpoint"] {
            let (mut conn, mut row, record) = claim_fixture();
            // The Admin preflight used this revision before waiting for the send gate.
            assert!(execute_preflight_error(
                &row,
                store::get_produce_policy(&conn, &row.id).unwrap().as_ref(),
                &record,
                &topic(true)
            )
            .is_none());
            row.config_version += 1;
            match change {
                "display" => row.name = "saved while queued".into(),
                "credential" => row.secret_handle_id = Some("same-handle".into()),
                "endpoint" => row.broker_url = "pulsar://other.fixture.invalid:6650".into(),
                _ => {}
            }
            store::upsert_connection(&conn, &row).unwrap();
            let producer_calls = std::cell::Cell::new(0);
            let result = start_current_send(
                &mut conn,
                &record,
                &topic(true),
                "fixture-hash",
                || 2,
                |_| panic!("rejected revision must not resolve credentials"),
                |_, _| producer_calls.set(producer_calls.get() + 1),
            )
            .unwrap();
            assert_eq!(result.unwrap_err().code, "internal");
            assert_eq!(producer_calls.get(), 0);
            let current = store::get_send_record(&conn, &record.request_id)
                .unwrap()
                .unwrap();
            assert_eq!(current.status, "awaitingConfirmation");
            assert_eq!(current.confirmation_hash.as_deref(), Some("fixture-hash"));
        }
    }
    #[test]
    fn final_claim_is_single_use_and_probe_only_change_can_start_producer_once() {
        let (mut conn, mut row, record) = claim_fixture();
        row.updated_at = 99000;
        row.last_checked_at = Some(99000);
        store::upsert_connection(&conn, &row).unwrap();
        let producer_calls = std::cell::Cell::new(0);
        let first = start_current_send(
            &mut conn,
            &record,
            &topic(true),
            "fixture-hash",
            || 2,
            |_| Ok(None),
            |_, _| producer_calls.set(producer_calls.get() + 1),
        )
        .unwrap();
        assert!(first.is_ok());
        let second = start_current_send(
            &mut conn,
            &record,
            &topic(true),
            "fixture-hash",
            || 3,
            |_| Ok(None),
            |_, _| producer_calls.set(producer_calls.get() + 1),
        )
        .unwrap();
        assert_eq!(second.unwrap_err().code, "confirmationReplayed");
        assert_eq!(producer_calls.get(), 1);
        let stored = store::get_send_record(&conn, &record.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "sending");
        assert_eq!(stored.confirmation_hash, None);
    }

    #[test]
    fn credential_save_transaction_blocks_old_revision_claim_until_commit() {
        use std::sync::{
            atomic::{AtomicUsize, Ordering},
            mpsc,
        };
        let path = std::env::temp_dir().join(format!(
            "penguin-send-fence-{}.sqlite",
            uuid::Uuid::new_v4()
        ));
        let (memory, mut row, record) = claim_fixture();
        let mut writer = rusqlite::Connection::open(&path).unwrap();
        crate::db::apply_schema(&writer).unwrap();
        store::upsert_connection(&writer, &row).unwrap();
        store::upsert_produce_policy(
            &writer,
            &store::get_produce_policy(&memory, &row.id)
                .unwrap()
                .unwrap(),
        )
        .unwrap();
        store::insert_send_record(&writer, &record).unwrap();
        // This is the save command's ordering: acquire writer transaction, run
        // the synthetic credential-store hook, then persist revision and policy.
        let transaction = writer
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .unwrap();
        let synthetic_credential_revision = Arc::new(AtomicUsize::new(2));
        let producer_calls = Arc::new(AtomicUsize::new(0));
        let (entered_tx, entered_rx) = mpsc::channel();
        let (done_tx, done_rx) = mpsc::channel();
        let worker_path = path.clone();
        let calls = producer_calls.clone();
        let credential = synthetic_credential_revision.clone();
        let worker = std::thread::spawn(move || {
            let mut reader = rusqlite::Connection::open(worker_path).unwrap();
            reader.busy_timeout(Duration::from_secs(2)).unwrap();
            entered_tx.send(()).unwrap();
            let result = start_current_send(
                &mut reader,
                &record,
                &topic(true),
                "fixture-hash",
                || 2,
                |_| {
                    assert_eq!(credential.load(Ordering::SeqCst), 2);
                    Ok(Some("fixture-only".into()))
                },
                |_, _| {
                    calls.fetch_add(1, Ordering::SeqCst);
                },
            )
            .unwrap();
            let stored = store::get_send_record(&reader, &record.request_id)
                .unwrap()
                .unwrap();
            done_tx.send((result.map(|_| ()), stored)).unwrap();
        });
        entered_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert!(
            matches!(
                done_rx.recv_timeout(Duration::from_millis(40)),
                Err(mpsc::RecvTimeoutError::Timeout)
            ),
            "claim must wait for the credential/revision save transaction"
        );
        row.config_version = 2;
        store::upsert_connection(&transaction, &row).unwrap();
        transaction.commit().unwrap();
        let (result, stored) = done_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        assert_eq!(result.unwrap_err().code, "internal");
        assert_eq!(producer_calls.load(Ordering::SeqCst), 0);
        assert_eq!(stored.status, "awaitingConfirmation");
        assert_eq!(stored.confirmation_hash.as_deref(), Some("fixture-hash"));
        worker.join().unwrap();
        drop(writer);
        std::fs::remove_file(path).unwrap();
    }

    #[test]
    fn binary_unknown_outcome_is_terminal_and_may_have_published() {
        let mapped = binary_error(BinaryError::UnknownOutcome("receipt missing"));
        assert_eq!(mapped.code, "unknownSendOutcome");
        assert!(mapped.may_have_published);
        assert!(!mapped.retryable);
    }

    #[test]
    fn fenced_producer_is_not_reported_as_unknown() {
        let mapped = binary_error(BinaryError::Produce("producer was fenced"));
        assert_eq!(mapped.code, "producerConflict");
        assert!(!mapped.may_have_published);
    }

    #[test]
    fn busy_producer_is_classified_as_a_non_retryable_conflict() {
        let mapped = binary_error(BinaryError::Produce("producer is busy"));
        assert_eq!(mapped.code, "producerConflict");
        assert!(!mapped.retryable);
        assert!(!mapped.may_have_published);
    }

    #[test]
    fn only_none_and_bytes_schema_types_allow_raw_payloads() {
        assert!(schema_allows_raw_payload(
            &serde_json::json!({"type": "NONE"})
        ));
        assert!(schema_allows_raw_payload(
            &serde_json::json!({"type": "bytes"})
        ));
        assert!(!schema_allows_raw_payload(
            &serde_json::json!({"type": "JSON"})
        ));
        assert!(!schema_allows_raw_payload(&serde_json::json!({})));
    }

    #[test]
    fn rate_limit_response_keeps_confirmation_pending() {
        let response = pending_execute(
            "request-rate-limited".into(),
            error("rateLimited", "try again shortly", true, false),
        );
        assert_eq!(response.status, SendStatus::AwaitingConfirmation);
        assert!(response.ended_at.is_none());
        assert_eq!(
            response.error.as_ref().map(|value| value.code.as_str()),
            Some("rateLimited")
        );
    }

    #[test]
    fn execute_preflight_rejects_drift_and_unsafe_policy_before_claim() {
        let row = test_row("http://localhost:8080".into());
        let topic = topic(true);
        let policy = ProducePolicyRow {
            connection_id: "c1".into(),
            namespace_allowlist_json: r#"["public/default"]"#.into(),
            topic_allowlist_json: "[]".into(),
            updated_at: 1,
            ..Default::default()
        };
        let mut record = SendRecordRow::default();
        record.connection_id = "c1".into();
        record.config_version = 1;
        record.allow_rule = Some("namespace:public/default".into());

        assert!(execute_preflight_error(&row, Some(&policy), &record, &topic).is_none());

        let mut read_only = row.clone();
        read_only.read_only = true;
        assert_eq!(
            execute_preflight_error(&read_only, Some(&policy), &record, &topic)
                .expect("read-only policy must block")
                .code,
            "readOnlyBlocked"
        );

        let mut changed_policy = policy.clone();
        changed_policy.namespace_allowlist_json = "[]".into();
        assert_eq!(
            execute_preflight_error(&row, Some(&changed_policy), &record, &topic)
                .expect("changed allowlist must block")
                .code,
            "targetNotAllowed"
        );
    }

    #[test]
    fn policy_timestamp_does_not_replace_the_connection_revision() {
        let row = ConnectionRow {
            id: "c1".into(),
            kind: "pulsar".into(),
            environment_kind: "unknown".into(),
            config_version: 1,
            name: "test".into(),
            color: "blue".into(),
            admin_url: "http://localhost:8080".into(),
            broker_url: "pulsar://localhost:6650".into(),
            auth_type: "none".into(),
            secret_handle_id: None,
            default_tenant: "public".into(),
            default_namespace: "default".into(),
            read_only: false,
            tls_verify: true,
            tls_ca_path: None,
            timeout_ms: 1_000,
            last_status: "unknown".into(),
            last_checked_at: None,
            broker_version: None,
            capabilities_json: None,
            created_at: 1,
            updated_at: 10,
        };
        let policy = ProducePolicyRow {
            updated_at: 11,
            ..Default::default()
        };
        assert_eq!(config_version(&row, Some(&policy)), 1);
    }

    #[tokio::test]
    async fn topic_verification_uses_observe_admin_list_only() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_json_sequence(
            listener,
            vec![
                (
                    "/admin/v2/persistent/public/default",
                    r#"["persistent://public/default/orders"]"#,
                ),
                ("/admin/v2/persistent/public/default/partitioned", "[]"),
            ],
        ));

        let exists = topic_exists(&test_row(admin_url), &topic(true), None)
            .await
            .expect("Admin list should be enough to verify an existing topic");
        server.await.expect("server task completes");
        assert!(exists);
    }

    #[tokio::test]
    async fn topic_prepare_verification_uses_only_registered_get_reads() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_json_sequence(
            listener,
            vec![
                (
                    "/admin/v2/persistent/public/default",
                    r#"["persistent://public/default/orders"]"#,
                ),
                ("/admin/v2/persistent/public/default/partitioned", "[]"),
                (
                    "/admin/v2/schemas/public/default/orders/schema",
                    r#"{"type":"NONE"}"#,
                ),
            ],
        ));

        let row = test_row(admin_url);
        let observe_token = None;
        assert!(topic_exists(&row, &topic(true), observe_token.clone())
            .await
            .expect("Admin topic list should succeed"));
        verify_raw_payload_schema(&row, &topic(true), observe_token)
            .await
            .expect("NONE schema should allow raw payloads");
        server.await.expect("server task completes");
    }

    #[tokio::test]
    async fn schema_producing_topic_is_rejected_before_send() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_json(
            listener,
            "/admin/v2/schemas/public/default/orders/schema",
            r#"{"type":"JSON"}"#,
        ));

        let result = verify_raw_payload_schema(&test_row(admin_url), &topic(true), None).await;
        server.await.expect("server task completes");
        let error = result.expect_err("Schema-producing topics must be rejected");
        assert_eq!(error.code, "unsupported");
        assert!(!error.may_have_published);
    }

    #[tokio::test]
    async fn missing_schema_is_treated_as_raw_safe() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_status_json(
            listener,
            "/admin/v2/schemas/public/default/orders/schema",
            404,
            r#"{"reason":"schema not found"}"#,
        ));

        verify_raw_payload_schema(&test_row(admin_url), &topic(true), None)
            .await
            .expect("a missing schema should allow raw payloads");
        server.await.expect("server task completes");
    }

    #[tokio::test]
    async fn topic_verification_checks_partitioned_list_without_creating_a_topic() {
        let first = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind first test server");
        let first_url = format!("http://{}", first.local_addr().expect("listener address"));
        let first_server = tokio::spawn(serve_json_sequence(
            first,
            vec![
                ("/admin/v2/persistent/public/default", "[]"),
                ("/admin/v2/persistent/public/default/partitioned", "[]"),
            ],
        ));

        let exists = topic_exists(&test_row(first_url), &topic(true), None)
            .await
            .expect("empty persistent list should continue with partitioned observation");
        first_server.await.expect("first server task completes");
        assert!(!exists);
    }

    #[tokio::test]
    async fn non_persistent_topic_verification_uses_the_non_persistent_list() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_json_sequence(
            listener,
            vec![
                (
                    "/admin/v2/non-persistent/public/default",
                    r#"["non-persistent://public/default/orders"]"#,
                ),
                ("/admin/v2/non-persistent/public/default/partitioned", "[]"),
            ],
        ));

        let exists = topic_exists(&test_row(admin_url), &topic(false), None)
            .await
            .expect("non-persistent Admin list should verify the topic");
        server.await.expect("server task completes");
        assert!(exists);
    }

    #[tokio::test]
    async fn non_persistent_partitioned_topic_verification_is_read_only() {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_json_sequence(
            listener,
            vec![
                ("/admin/v2/non-persistent/public/default", "[]"),
                (
                    "/admin/v2/non-persistent/public/default/partitioned",
                    r#"["non-persistent://public/default/heartbeats"]"#,
                ),
            ],
        ));

        let exists = topic_exists(
            &test_row(admin_url),
            &SendTopic {
                topic: "heartbeats".into(),
                persistent: false,
                ..topic(false)
            },
            None,
        )
        .await
        .expect("partitioned non-persistent observation should succeed");
        server.await.expect("server task completes");
        assert!(exists);
    }

    /// Serves the topic list (which names the topic) and then fails the
    /// partitioned-topic list, exactly once each.
    async fn partitioned_list_failure_server() -> (String, tokio::task::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind local test server");
        let admin_url = format!(
            "http://{}",
            listener.local_addr().expect("listener address")
        );
        let server = tokio::spawn(serve_status_sequence(
            listener,
            vec![
                (
                    "/admin/v2/persistent/public/default",
                    200,
                    r#"["persistent://public/default/orders"]"#,
                ),
                (
                    "/admin/v2/persistent/public/default/partitioned",
                    500,
                    r#"{"reason":"partitioned list unavailable"}"#,
                ),
            ],
        ));
        (admin_url, server)
    }

    #[tokio::test]
    async fn prepare_fails_closed_when_the_partitioned_list_fails() {
        let (admin_url, server) = partitioned_list_failure_server().await;
        let result = verify_topic_listed(
            &test_row(admin_url),
            &topic(true),
            None,
            VerifyPhase::Prepare,
        )
        .await;
        server.await.expect("server task completes");
        let error = result.expect_err("a failed partitioned list must block the send");
        assert_eq!(error.code, "topicVerificationFailed");
        assert!(!error.may_have_published);
    }

    #[tokio::test]
    async fn execute_fails_closed_when_the_partitioned_list_fails() {
        let (admin_url, server) = partitioned_list_failure_server().await;
        let result = verify_topic_listed(
            &test_row(admin_url),
            &topic(true),
            None,
            VerifyPhase::Execute,
        )
        .await;
        server.await.expect("server task completes");
        let error = result.expect_err("a failed partitioned list must block the send");
        assert_eq!(error.code, "topicVerificationFailed");
        assert!(!error.may_have_published);
    }

    /// The commands open the product database and keychain, so they are not
    /// driven end to end here. This pins that both pass the existence gate
    /// above, return on its error, and do so before the schema check and
    /// before any producer is opened.
    #[test]
    fn prepare_and_execute_return_on_the_existence_gate_before_producing() {
        let source = include_str!("send.rs");
        let production = source.split("#[cfg(test)]").next().unwrap();
        let body = |name: &str| {
            let start = production
                .find(&format!("pub async fn {name}("))
                .unwrap_or_else(|| panic!("{name} exists"));
            let rest = &production[start..];
            let end = rest[1..]
                .find("\n#[tauri::command]")
                .map_or(rest.len(), |offset| offset + 1);
            &rest[..end]
        };
        for (name, phase) in [
            ("broker_send_prepare", "VerifyPhase::Prepare"),
            ("broker_send_execute", "VerifyPhase::Execute"),
        ] {
            let body = body(name);
            let gate = body
                .find("if let Err(send_error) =")
                .and_then(|at| body[at..].find("verify_topic_listed(").map(|o| at + o))
                .unwrap_or_else(|| panic!("{name} returns on the existence gate"));
            assert!(body[gate..].contains(phase), "{name} uses {phase}");
            assert!(!body.contains("topic_exists("), "{name} bypasses the gate");
            let schema = body
                .find("verify_raw_payload_schema(")
                .unwrap_or_else(|| panic!("{name} checks the schema"));
            assert!(gate < schema, "{name} verifies existence before the schema");
            if let Some(produce) = body.find("binary::produce_") {
                assert!(gate < produce, "{name} verifies existence before producing");
            }
        }
    }
}
