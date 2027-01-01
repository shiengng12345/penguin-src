//! Phase C Send Message commands.
//!
//! The renderer supplies only a structured topic selected from an observed
//! list and the editable draft. This module validates and binds the draft in
//! Rust, persists metadata before any binary send, and is the only caller of
//! the one-shot producer path. Prepared bytes remain in memory only; a process
//! restart therefore cannot silently resume a send.
//!
//! Every prepare runs Penguin's check (`send_check`) on the bytes the broker
//! would get, before anything reaches a broker: a block stops it, and only the
//! owner's own press can go on past what the check found (`SendGate`).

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
use crate::broker::send_check::{self, CheckRecord, SendCheck};
use crate::broker::send_ledger::{self, KeyDecision, SendLedgerRow, SentIdentity};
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
    /// The identity this send carries (`send_ledger::IDENTITY`), once it was stamped.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub identity: Option<SentIdentity>,
    /// Sent already under this idempotency key (the `request_id`): its ledger row, and nothing sent now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replay: Option<SendLedgerRow>,
    /// What Penguin's check found (`send_check`): on every admitted prepare and on a check's refusal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub check: Option<SendCheck>,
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
    /// The receipt's sequence id, as text (a u64).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sequence_id: Option<String>,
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
    /// Its confirmation's end: the next insert after it drops the entry.
    expires_at: i64,
    /// The contracts the send was checked against (`NO_BINDING` until contracts can be bound).
    binding_digest: String,
    /// What the check found, for the AI card.
    check: SendCheck,
    /// The saved connection's name, for the confirm dialog.
    connection_name: String,
}

impl PendingPrepared {
    /// What it holds: the payload as given and as bytes, and the key and properties of both copies.
    fn bytes(&self) -> usize {
        let properties: usize = self
            .request
            .properties
            .iter()
            .map(|p| p.key.len() + p.value.len())
            .sum();
        let key = self.request.key.as_ref().map_or(0, String::len);
        self.request.payload.len() + self.prepared.payload_bytes.len() + 2 * (properties + key)
    }
}

/// At most this many frozen sends wait in memory for their execute, and this many bytes of them in all.
const PENDING_MAX_ENTRIES: usize = 64;
const PENDING_MAX_BYTES: usize = 256 * 1024 * 1024;

/// The binding digest of a send no contract applies to.
const NO_BINDING: &str = "none";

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

/// What the ledger commands read through: a send a restart cut off is UNKNOWN before any page sees it.
pub(super) fn recover_sends_once(conn: &rusqlite::Connection, now: i64) -> Result<(), String> {
    recover_inflight_once(conn, now)
}

fn producer_name(request_id: &str) -> String {
    format!("penguin-panel-{}-{}", session_id(), request_id)
}

/// Whether the connection may send to any of its topics (made by the Broker pages).
fn sends_to_any_topic(conn: &rusqlite::Connection, connection_id: &str) -> Result<bool, String> {
    crate::broker::connection_extras::get(conn, connection_id)
        .map(|extras| extras.send_any_topic)
        .map_err(|error| error.message)
}

fn no_send_token() -> SendErrorDto {
    error(
        "produceCredentialMissing",
        "This connection has no send token, so it is read-only; nothing was sent.",
        false,
        false,
    )
}

fn policy_from_row(policy: Option<&ProducePolicyRow>, any_topic: bool) -> ProduceAllowlist {
    let namespaces = policy
        .and_then(|policy| {
            serde_json::from_str::<Vec<String>>(&policy.namespace_allowlist_json).ok()
        })
        .unwrap_or_default();
    let topics = policy
        .and_then(|policy| serde_json::from_str::<Vec<String>>(&policy.topic_allowlist_json).ok())
        .unwrap_or_default();
    ProduceAllowlist::new(namespaces, topics).any_topic(any_topic)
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

/// A connection whose sending is stopped or that is archived takes no send
/// (`connection_extras`); read before every prepare and every execute.
fn sending_refusal(
    conn: &rusqlite::Connection,
    connection_id: &str,
) -> Result<Option<SendErrorDto>, String> {
    let extras =
        crate::broker::connection_extras::get(conn, connection_id).map_err(|e| e.message)?;
    Ok(crate::broker::connection_extras::sending_refusal(&extras)
        .map(|(code, message)| error(code, message, false, false)))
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
    any_topic: bool,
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
        // An any-topic connection is read-only exactly while it holds a read token but no send token: say that.
        return Some(if any_topic {
            no_send_token()
        } else {
            error(
                "readOnlyBlocked",
                "The connection is read-only; nothing was sent.",
                false,
                false,
            )
        });
    }
    let allowlist = policy_from_row(policy, any_topic);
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
#[allow(clippy::too_many_arguments)]
fn start_current_send<F, Resolve, Start, Clock>(
    conn: &mut rusqlite::Connection,
    record: &SendRecordRow,
    topic: &SendTopic,
    provided_hash: &str,
    expected_binding: &str,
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
    let any_topic = sends_to_any_topic(&transaction, &record.connection_id)?;
    if let Some(send_error) =
        execute_preflight_error(&row, policy.as_ref(), any_topic, record, topic)
    {
        return Ok(Err(send_error));
    }
    // The contracts the send was checked against still apply (spec §1.2), compared inside this transaction so no
    // bind lands between them and the claim. No topic can have one yet: only a send checked against none goes.
    if expected_binding != NO_BINDING {
        return Ok(Err(error(
            "CONTRACT_CHANGED",
            "This topic's contract changed after the send was prepared; prepare it again.",
            false,
            false,
        )));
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
    // Claimed only after the owner allowed it: warnings frozen with it were looked at (spec §1.1).
    send_ledger::ack_warnings(&transaction, &record.request_id).map_err(|e| e.message)?;
    transaction.commit().map_err(|e| e.to_string())?;
    Ok(Ok((claim_now, start(row, token))))
}

/// Publish a confirmation only if the completed Admin observation still
/// belongs to the saved identity; serialize this check and insertion with saves.
fn persist_current_prepared(
    conn: &mut rusqlite::Connection,
    record: &SendRecordRow,
    topic: &SendTopic,
    admitted: Option<(&SentIdentity, Option<&str>, Option<i64>, bool)>,
    check: Option<&CheckRecord>,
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
    let any_topic = sends_to_any_topic(&transaction, &record.connection_id)?;
    if let Some(err) = execute_preflight_error(&current, policy.as_ref(), any_topic, record, topic)
    {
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
    if let Some((identity, traceparent, token_version, readmit)) = admitted {
        // The same key again: its row is replaced only while it still has sent nothing.
        if readmit
            && !store::delete_readmittable_send(&transaction, &record.request_id)
                .map_err(|e| e.message)?
        {
            return Ok(Some(error(
                "ALREADY_SENDING",
                send_ledger::ALREADY_SENDING,
                false,
                false,
            )));
        }
        send_ledger::put_identity(
            &transaction,
            &record.request_id,
            identity,
            traceparent,
            token_version,
        )
        .map_err(|e| e.message)?;
    }
    if let Some(check) = check {
        send_ledger::put_check(&transaction, &record.request_id, check).map_err(|e| e.message)?;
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
        identity: None,
        replay: None,
        check: None,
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
        sequence_id: None,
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
        sequence_id: None,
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
async fn topic_exists(admin: &impl BrokerAdmin, topic: &SendTopic) -> Result<bool, BrokerError> {
    super::find_topic_in_lists(admin, &send_topic_ref(topic))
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
/// never a guess that the topic exists. `admin` is the one admin client the
/// prepare or the execute built (spec §3.2), or why it could not be built.
async fn verify_topic_listed(
    admin: Result<&impl BrokerAdmin, &BrokerError>,
    topic: &SendTopic,
    phase: VerifyPhase,
) -> Result<(), SendErrorDto> {
    let listed = match admin {
        Ok(admin) => topic_exists(admin, topic).await,
        Err(broker_error) => Err(broker_error.clone()),
    };
    match (listed, phase) {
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
    admin: Result<&impl BrokerAdmin, &BrokerError>,
    topic: &SendTopic,
) -> Result<(), SendErrorDto> {
    let admin = admin.map_err(|_| {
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

fn insert_pending(request_id: String, pending_value: PendingPrepared, now: i64) {
    let mut pending = pending_prepared()
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    pending.insert(request_id.clone(), pending_value);
    bound_pending(
        &mut pending,
        &request_id,
        now,
        PENDING_MAX_ENTRIES,
        PENDING_MAX_BYTES,
    );
}

/// Drops what expired, then the oldest others while either cap is passed; the one just frozen stays. Executing a
/// dropped send answers "prepare again" (`load_pending`).
fn bound_pending(
    pending: &mut HashMap<String, PendingPrepared>,
    newest: &str,
    now: i64,
    max_entries: usize,
    max_bytes: usize,
) {
    pending.retain(|_, entry| entry.expires_at > now);
    let mut bytes: usize = pending.values().map(PendingPrepared::bytes).sum();
    while pending.len() > max_entries || bytes > max_bytes {
        let Some(oldest) = pending
            .iter()
            .filter(|(id, _)| id.as_str() != newest)
            .min_by_key(|(_, entry)| entry.expires_at)
            .map(|(id, _)| id.clone())
        else {
            break;
        };
        bytes -= pending.remove(&oldest).map_or(0, |entry| entry.bytes());
    }
}

/// The AI confirm card of a frozen send (`send::card_text`), built from the bytes frozen for it; none once it was
/// executed, cancelled or dropped from memory.
pub fn send_card_text(request_id: &str) -> Option<String> {
    load_pending(request_id)
        .map(|pending| send::card_text(&pending.request, &pending.prepared, &pending.check))
}

/// The same send in words for the confirm dialog (`send::card_readable`); none once it is gone, as the card.
pub fn send_readable(request_id: &str) -> Option<crate::ai_bridge::readable::Readable> {
    load_pending(request_id).map(|pending| send::card_readable(&pending.request, &pending.prepared, &pending.check, &pending.connection_name))
}

/// What a refused prepare is recorded from.
struct Refused<'a> {
    request_id: &'a str,
    request: &'a SendPrepareRequest,
    prepared: &'a PreparedSend,
    row: &'a ConnectionRow,
    policy: Option<&'a ProducePolicyRow>,
    now: i64,
}

fn rejection_record(conn: &rusqlite::Connection, refused: &Refused<'_>, err: &SendErrorDto) -> Result<(), String> {
    let Refused { request_id, request, prepared, row, policy, now } = *refused;
    // Only the same key's admitted row can be here (a refusal row was cleared before): a refusal leaves it as it was.
    if store::get_send_record(conn, request_id)
        .map_err(|error| error.message)?
        .is_some()
    {
        return Ok(());
    }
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

/// Who may go on past what Penguin's check found (spec §1.2). The owner's gate is built in one place only, the
/// owner's Tauri command below: its `OwnerPress` cannot be made outside this module, and the AI bridge never calls
/// that command (`the_ai_bridge_never_builds_an_owner_gate`).
pub(crate) enum SendGate {
    /// The owner's press in Penguin.
    Owner(OwnerPress),
    /// An AI prepare: a block refuses it; warnings are frozen with it and shown on the confirm card.
    Ai,
}

/// The owner's own press, with the `ackDigest` of a check Penguin showed the owner when they went on past it. Its field
/// is private: only this module (`broker_send_prepare`) makes one.
pub(crate) struct OwnerPress {
    ack: Option<String>,
}

/// What the check lets through, and what the ledger then records (spec §1.2, §1.5). A block goes on only with the
/// owner's go-on naming this very check; warnings stop the owner's press until that go-on, and go with an AI's frozen
/// send to its confirm card. The refusal's words hold counts only: the records keep no payload.
fn admitted_check(gate: &SendGate, check: &SendCheck) -> Result<CheckRecord, SendErrorDto> {
    let acked = matches!(
        gate,
        SendGate::Owner(OwnerPress { ack: Some(ack) }) if check.ack_digest.as_deref() == Some(ack.as_str())
    );
    let (blocks, warnings) = (check.blocking.len(), check.warnings.len());
    if blocks > 0 && !acked {
        let message = if blocks == 1 {
            "Nothing was sent: 1 value looks like an unfilled placeholder (see check).".to_string()
        } else {
            format!(
                "Nothing was sent: {blocks} values look like unfilled placeholders (see check)."
            )
        };
        return Err(error("SEND_CHECK_BLOCKED", &message, false, false));
    }
    if warnings > 0 && !acked && matches!(gate, SendGate::Owner(_)) {
        let message = format!(
            "Not sent yet: {warnings} warning{} to look at first (see check).",
            if warnings == 1 { "" } else { "s" }
        );
        return Err(error("SEND_CHECK_WARNINGS", &message, false, false));
    }
    Ok(CheckRecord {
        as_is: acked && blocks > 0,
        warnings_acked: acked && warnings > 0,
        ..CheckRecord::of(check)
    })
}

/// The owner's press. `requestId` is the idempotency key the pages give a send; without one a fresh id is used, as
/// before. `ownerAck` is the owner's go-on past the check ("我知道，照样发送" / "仍然发送").
#[tauri::command]
pub async fn broker_send_prepare(
    request: SendPrepareRequest,
    request_id: Option<String>,
    owner_ack: Option<String>,
) -> Result<SendPrepareResponse, String> {
    // Only the owner's own press can go on past the check: never a call the AI made.
    if owner_ack.is_some() && crate::ai_bridge::CALL.try_with(|_| ()).is_ok() {
        return Err("only the owner can go on past Penguin's check".into());
    }
    let mut conn = crate::db::open_product_db_shared()?;
    send_prepare_checked(
        &mut conn,
        request,
        request_id,
        super::now_ms(),
        SendGate::Owner(OwnerPress { ack: owner_ack }),
    )
    .await
}

/// The AI's prepare (the `broker_send_prepare` tool): Penguin's check stops a block, and freezes warnings with the
/// send for the owner's confirm card.
pub async fn send_prepare_for_ai(
    request: SendPrepareRequest,
    key: String,
) -> Result<SendPrepareResponse, String> {
    let mut conn = crate::db::open_product_db_shared()?;
    send_prepare_in(&mut conn, request, Some(key), super::now_ms()).await
}

/// A prepare over a given database, under the AI's gate.
pub async fn send_prepare_in(
    conn: &mut rusqlite::Connection,
    request: SendPrepareRequest,
    request_id: Option<String>,
    now: i64,
) -> Result<SendPrepareResponse, String> {
    send_prepare_checked(conn, request, request_id, now, SendGate::Ai).await
}

/// `broker_send_prepare` over a given database. The same key again is decided by `send_ledger::decide`
/// before anything is checked against the broker: an UNKNOWN or a send under way is never sent again,
/// a sent one answers with its row, and one that never left may go again with the same bytes.
pub(crate) async fn send_prepare_checked(
    conn: &mut rusqlite::Connection,
    mut request: SendPrepareRequest,
    request_id: Option<String>,
    now: i64,
    gate: SendGate,
) -> Result<SendPrepareResponse, String> {
    recover_inflight_once(conn, now)?;
    // Only the ported composer names a key; the older Send tab's prepare stays as it was, unstamped.
    let keyed = request_id.is_some();
    let request_id = match request_id {
        None => uuid::Uuid::new_v4().to_string(),
        Some(key) => match send_ledger::valid_key(&key) {
            Ok(()) => key,
            Err(message) => {
                return Ok(rejected_prepare(
                    key,
                    error("invalidTarget", message, false, false),
                ))
            }
        },
    };
    let existing = store::get_send_record(conn, &request_id).map_err(|error| error.message)?;
    let stored_identity = match &existing {
        Some(record) if send_ledger::admitted(record) => {
            send_ledger::get(conn, &request_id)
                .map_err(|error| error.message)?
                .identity
        }
        _ => None,
    };
    let identity = if !keyed {
        None
    } else {
        match send_ledger::stamp_identity(&mut request.properties, stored_identity.as_ref(), || {
            send_ledger::fresh_id(now)
        }) {
            Ok(identity) => Some(identity),
            Err(message) => {
                return Ok(rejected_prepare(
                    request_id,
                    error("invalidProperties", message, false, false),
                ))
            }
        }
    };
    let traceparent = send_ledger::traceparent_of(&request.properties);

    let prepared = match validate_prepare_request(&request) {
        Ok(prepared) => prepared,
        Err(validation) => return Ok(rejected_prepare(request_id, validation_error(validation))),
    };
    let fingerprint = canonical_fingerprint(&request, &prepared.payload_bytes);
    let readmit = match send_ledger::decide(
        existing.as_ref(),
        &request.connection_id,
        (
            request.topic.tenant.as_str(),
            request.topic.namespace.as_str(),
            request.topic.topic.as_str(),
            request.topic.persistent,
        ),
        &fingerprint,
        now,
    ) {
        KeyDecision::Fresh => {
            // A refusal row claims no key.
            if existing.is_some() {
                store::delete_refusal_send(conn, &request_id).map_err(|error| error.message)?;
            }
            false
        }
        KeyDecision::Readmit => {
            remove_pending(&request_id);
            true
        }
        KeyDecision::Replay => {
            let row =
                send_ledger::get_row(conn, &request_id, now).map_err(|error| error.message)?;
            return Ok(SendPrepareResponse {
                request_id,
                status: SendStatus::Accepted,
                expires_at: None,
                confirmation_token: None,
                preview: None,
                error: None,
                identity,
                replay: row,
                check: None,
            });
        }
        // Refused like any refusal: what it would have carried is not an answer about a send.
        KeyDecision::Refuse(code, message) => {
            return Ok(rejected_prepare(
                request_id,
                error(code, message, false, code == "OUTCOME_UNKNOWN"),
            ));
        }
    };
    let row = match super::stored_row(conn, &request.connection_id) {
        Ok(row) => row,
        Err(message) => {
            return Ok(rejected_prepare(
                request_id,
                error("internal", &message, false, false),
            ))
        }
    };
    let policy =
        store::get_produce_policy(conn, &request.connection_id).map_err(|error| error.message)?;
    let any_topic = sends_to_any_topic(conn, &request.connection_id)?;
    let policy_allowlist = policy_from_row(policy.as_ref(), any_topic);

    if let Some(send_error) = sending_refusal(conn, &request.connection_id)? {
        rejection_record(
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }
    if let Err(broker_error) = WriteGuard::new(row.read_only).authorize("broker.send.prepare") {
        let send_error = if any_topic {
            no_send_token()
        } else {
            error("readOnlyBlocked", &broker_error.message, false, false)
        };
        rejection_record(
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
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
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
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
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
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
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }

    // Penguin's check of the bytes the broker would get (spec §1.2): after the key's decision, so a sent key still
    // replays, and after the connection's refusals; before a token is read or a broker is asked anything.
    let masks = crate::broker::connection_extras::get(conn, &request.connection_id)
        .map_err(|error| error.message)?
        .mask_rules;
    let check = send_check::check(&send_check::CheckInput {
        connection_id: &request.connection_id,
        topic: &prepared.topic,
        payload: &prepared.payload_bytes,
        key: prepared.key_bytes.as_deref(),
        properties: &request.properties,
        masks: &masks,
        contract: None,
        learned: None,
    });
    let check_record = match admitted_check(&gate, &check) {
        Ok(record) => record,
        Err(send_error) => {
            rejection_record(
                conn,
                &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
                &send_error,
            )?;
            return Ok(SendPrepareResponse {
                check: Some(check),
                ..rejected_prepare(request_id, send_error)
            });
        }
    };

    let observe_token = super::resolve_secret(row.secret_handle_id.as_deref())?;
    // One admin client for this prepare's reads, the topic lists then the schema (spec §3.2).
    let admin = super::admin_for_row(&row, observe_token);
    if let Err(send_error) =
        verify_topic_listed(admin.as_ref(), &request.topic, VerifyPhase::Prepare).await
    {
        rejection_record(
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }
    if let Err(send_error) = verify_raw_payload_schema(admin.as_ref(), &request.topic).await {
        rejection_record(
            conn,
            &Refused { request_id: &request_id, request: &request, prepared: &prepared, row: &row, policy: policy.as_ref(), now },
            &send_error,
        )?;
        return Ok(rejected_prepare(request_id, send_error));
    }

    // The send token's version it goes with (a token saved before versions were counted is version 1).
    let send_token_version = if row.auth_type == "jwt" {
        Some(
            crate::broker::connection_extras::get(conn, &request.connection_id)
                .map_err(|error| error.message)?
                .send_token_sets
                .max(1),
        )
    } else {
        None
    };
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
    if let Some(send_error) = persist_current_prepared(
        conn,
        &record,
        &request.topic,
        identity.as_ref().map(|identity| {
            (
                identity,
                traceparent.as_deref(),
                send_token_version,
                readmit,
            )
        }),
        Some(&check_record),
    )? {
        return Ok(rejected_prepare(request_id, send_error));
    }
    insert_pending(
        request_id.clone(),
        PendingPrepared {
            request: request.clone(),
            prepared: prepared.clone(),
            fingerprint,
            expires_at: token.expires_at,
            binding_digest: NO_BINDING.to_string(),
            check: check.clone(),
            connection_name: row.name.clone(),
        },
        now,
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
        identity,
        replay: None,
        check: Some(check),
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
        sequence_id: None,
    })
}

#[tauri::command]
pub async fn broker_send_execute(
    request: SendExecuteRequest,
) -> Result<SendExecuteResponse, String> {
    // 强制更新 waits for it (or warns that a stopped one is not sent again) while it runs.
    let _busy = crate::app_update::busy::hold("broker_send");
    let mut conn = crate::db::open_product_db_shared()?;
    send_execute_in(&mut conn, request, super::now_ms()).await
}

/// `broker_send_execute` over a given database.
pub async fn send_execute_in(
    conn: &mut rusqlite::Connection,
    request: SendExecuteRequest,
    now: i64,
) -> Result<SendExecuteResponse, String> {
    recover_inflight_once(conn, now)?;
    let Some(mut record) =
        store::get_send_record(conn, &request.request_id).map_err(|error| error.message)?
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
        store::expire_send(conn, &request.request_id, now).map_err(|error| error.message)?;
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
    // Stopped or archived after the prepare: the bytes still go nowhere.
    if let Some(send_error) = sending_refusal(conn, &record.connection_id)? {
        return update_rejected(conn, &mut record, send_error, now);
    }
    let Some(pending) = load_pending(&request.request_id) else {
        return update_rejected(
            conn,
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
            conn,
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

    let row = match super::stored_row(conn, &record.connection_id) {
        Ok(row) => row,
        Err(message) => {
            return Ok(rejected_execute(
                request.request_id,
                error("internal", &message, false, false),
            ))
        }
    };
    let policy =
        store::get_produce_policy(conn, &record.connection_id).map_err(|error| error.message)?;
    let topic = SendTopic {
        tenant: record.tenant.clone(),
        namespace: record.namespace.clone(),
        topic: record.topic.clone(),
        persistent: record.persistent,
    };
    let any_topic = sends_to_any_topic(conn, &record.connection_id)?;
    if let Some(send_error) =
        execute_preflight_error(&row, policy.as_ref(), any_topic, &record, &topic)
    {
        return update_rejected(conn, &mut record, send_error, now);
    }

    let observe_token = match super::resolve_secret(row.secret_handle_id.as_deref()) {
        Ok(token) => token,
        Err(message) => {
            return update_rejected(
                conn,
                &mut record,
                error("topicVerificationFailed", &message, false, false),
                now,
            )
        }
    };
    // One admin client for this execute's reads, the topic lists then the schema (spec §3.2).
    let admin = super::admin_for_row(&row, observe_token);
    if let Err(send_error) =
        verify_topic_listed(admin.as_ref(), &topic, VerifyPhase::Execute).await
    {
        return update_rejected(conn, &mut record, send_error, now);
    }
    if let Err(send_error) = verify_raw_payload_schema(admin.as_ref(), &topic).await {
        return update_rejected(conn, &mut record, send_error, now);
    }

    let gate = gate_for(&format!("{}:{}", record.connection_id, topic.full_name()));
    let _gate_guard = gate.lock().await;
    let Some(latest_record) =
        store::get_send_record(conn, &request.request_id).map_err(|error| error.message)?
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
            conn,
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
        conn,
        &record,
        &topic,
        &provided_hash,
        &pending.binding_digest,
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
        Err(send_error) => return update_rejected(conn, &mut record, send_error, super::now_ms()),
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
            let updated = store::update_send_record(conn, &record, "sending")
                .map_err(|error| error.message)?;
            if !updated {
                return Err("send record changed before Accepted could be recorded".into());
            }
            remove_pending(&record.request_id);
            // Only what the ledger shows beside the receipt; the send is recorded above whatever this says.
            if let Err(ledger_error) =
                send_ledger::put_sequence_id(conn, &record.request_id, receipt.sequence_id)
            {
                eprintln!(
                    "broker/send: the receipt's sequence id was not kept: {}",
                    ledger_error.message
                );
            }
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
                sequence_id: Some(receipt.sequence_id.to_string()),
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
            let updated = store::update_send_record(conn, &record, "sending")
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
                sequence_id: None,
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
        sequence_id: None,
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

    /// The one admin client a prepare or an execute builds for `row`.
    fn admin(row: &ConnectionRow) -> impl BrokerAdmin {
        super::super::admin_for_row(row, None).unwrap()
    }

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
        let error = persist_current_prepared(&mut conn, &record, &topic(true), None, None)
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
            NO_BINDING,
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
            NO_BINDING,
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

    /// The contracts a send was checked against must still be the ones that apply when it is claimed (spec §1.2). No
    /// topic has one yet, so a send checked against any is refused, and its confirmation is left as it was.
    #[test]
    fn a_send_checked_against_a_contract_that_no_longer_applies_is_refused_at_the_claim() {
        let (mut conn, _, record) = claim_fixture();
        let producer_calls = std::cell::Cell::new(0);
        let result = start_current_send(
            &mut conn,
            &record,
            &topic(true),
            "fixture-hash",
            "a-binding-digest",
            || 2,
            |_| Ok(None),
            |_, _| producer_calls.set(producer_calls.get() + 1),
        )
        .unwrap();
        assert_eq!(result.unwrap_err().code, "CONTRACT_CHANGED");
        assert_eq!(producer_calls.get(), 0);
        let stored = store::get_send_record(&conn, &record.request_id)
            .unwrap()
            .unwrap();
        assert_eq!(stored.status, "awaitingConfirmation");
    }

    /// The owner's Allow is the acknowledgement (spec §1.1): a send frozen with warnings is claimed only after the owner
    /// allowed it (an AI's on its card, which lists them), so its ledger says they were looked at. A block sent as it
    /// is, a clean send and a send with no record stay as they were.
    #[test]
    fn a_claimed_send_records_its_frozen_warnings_as_acknowledged() {
        let frozen = |as_is: bool| CheckRecord {
            rules: vec![crate::broker::send_check::RuleCount {
                rule: "placeholder.angleWord".into(),
                kind: "body".into(),
                count: 1,
            }],
            as_is,
            ..CheckRecord::default()
        };
        for (check, acked) in [
            (Some(frozen(false)), Some(true)),
            (Some(frozen(true)), Some(false)),
            (Some(CheckRecord::default()), Some(false)),
            (None, None),
        ] {
            let (mut conn, _, record) = claim_fixture();
            if let Some(check) = &check {
                send_ledger::put_check(&conn, &record.request_id, check).unwrap();
            }
            start_current_send(&mut conn, &record, &topic(true), "fixture-hash", NO_BINDING, || 2, |_| Ok(None), |_, _| ())
                .unwrap()
                .unwrap();
            let kept = send_ledger::get(&conn, &record.request_id).unwrap().check;
            assert_eq!(kept.map(|check| check.warnings_acked), acked, "{check:?}");
        }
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
            NO_BINDING,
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
                false,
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
                NO_BINDING,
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
            NO_BINDING,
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
            NO_BINDING,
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
        // The save command's writer transaction: it publishes the new revision and
        // handle reference (staged in the credential store before it) on commit.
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
                NO_BINDING,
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
        let record = SendRecordRow {
            connection_id: "c1".into(),
            config_version: 1,
            allow_rule: Some("namespace:public/default".into()),
            ..Default::default()
        };

        assert!(execute_preflight_error(&row, Some(&policy), false, &record, &topic).is_none());

        let mut read_only = row.clone();
        read_only.read_only = true;
        assert_eq!(
            execute_preflight_error(&read_only, Some(&policy), false, &record, &topic)
                .expect("read-only policy must block")
                .code,
            "readOnlyBlocked"
        );

        let mut changed_policy = policy.clone();
        changed_policy.namespace_allowlist_json = "[]".into();
        assert_eq!(
            execute_preflight_error(&row, Some(&changed_policy), false, &record, &topic)
                .expect("changed allowlist must block")
                .code,
            "targetNotAllowed"
        );

        // An any-topic connection admits the topic under its own rule, and only that rule.
        let mut any = record.clone();
        any.allow_rule = Some(crate::broker::send::ANY_TOPIC_RULE.into());
        assert!(execute_preflight_error(&row, Some(&changed_policy), true, &any, &topic).is_none());
        assert_eq!(
            execute_preflight_error(&row, Some(&changed_policy), false, &any, &topic)
                .expect("a connection that is not any-topic must block that rule")
                .code,
            "targetNotAllowed"
        );
        assert_eq!(
            execute_preflight_error(&read_only, Some(&changed_policy), true, &any, &topic)
                .expect("read-only still blocks an any-topic connection")
                .code,
            "produceCredentialMissing",
            "an any-topic connection is read-only for want of a send token, and says so"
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

        let exists = topic_exists(&admin(&test_row(admin_url)), &topic(true))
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

        // One admin client for both, as a prepare builds it.
        let admin = admin(&test_row(admin_url));
        assert!(topic_exists(&admin, &topic(true))
            .await
            .expect("Admin topic list should succeed"));
        verify_raw_payload_schema(Ok(&admin), &topic(true))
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

        let result = verify_raw_payload_schema(Ok(&admin(&test_row(admin_url))), &topic(true)).await;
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

        verify_raw_payload_schema(Ok(&admin(&test_row(admin_url))), &topic(true))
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

        let exists = topic_exists(&admin(&test_row(first_url)), &topic(true))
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

        let exists = topic_exists(&admin(&test_row(admin_url)), &topic(false))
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
            &admin(&test_row(admin_url)),
            &SendTopic {
                topic: "heartbeats".into(),
                persistent: false,
                ..topic(false)
            },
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
        let result =
            verify_topic_listed(Ok(&admin(&test_row(admin_url))), &topic(true), VerifyPhase::Prepare)
                .await;
        server.await.expect("server task completes");
        let error = result.expect_err("a failed partitioned list must block the send");
        assert_eq!(error.code, "topicVerificationFailed");
        assert!(!error.may_have_published);
    }

    #[tokio::test]
    async fn execute_fails_closed_when_the_partitioned_list_fails() {
        let (admin_url, server) = partitioned_list_failure_server().await;
        let result =
            verify_topic_listed(Ok(&admin(&test_row(admin_url))), &topic(true), VerifyPhase::Execute)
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
                .find(&format!("async fn {name}("))
                .unwrap_or_else(|| panic!("{name} exists"));
            let rest = &production[start..];
            let end = rest[1..]
                .find("\n#[tauri::command]")
                .map_or(rest.len(), |offset| offset + 1);
            &rest[..end]
        };
        for (name, phase) in [
            ("send_prepare_checked", "VerifyPhase::Prepare"),
            ("send_execute_in", "VerifyPhase::Execute"),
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
    #[test]
    fn a_stopped_or_archived_connection_gives_its_refusal_and_a_sending_one_none() {
        let conn = rusqlite::Connection::open_in_memory().unwrap();
        crate::db::apply_schema(&conn).unwrap();
        assert!(sending_refusal(&conn, "c1").unwrap().is_none());
        crate::broker::connection_extras::update(&conn, "c1", 1, |extras| {
            extras.stopped_at = Some(1);
            Ok(())
        })
        .unwrap();
        let stopped = sending_refusal(&conn, "c1").unwrap().unwrap();
        assert_eq!(stopped.code, "sendingStopped");
        assert!(!stopped.may_have_published && !stopped.retryable);
        crate::broker::connection_extras::update(&conn, "c1", 2, |extras| {
            extras.archived_at = Some(2);
            Ok(())
        })
        .unwrap();
        assert_eq!(
            sending_refusal(&conn, "c1").unwrap().unwrap().code,
            "connectionArchived"
        );
    }

    /// Stopping refuses every new send at once: both commands read the stop
    /// before they verify the topic, resolve a token or open a producer.
    #[test]
    fn prepare_and_execute_check_the_stop_before_anything_reaches_the_broker() {
        let source = include_str!("send.rs");
        let production = source.split("#[cfg(test)]").next().unwrap();
        for name in ["send_prepare_checked", "send_execute_in"] {
            let start = production.find(&format!("async fn {name}(")).unwrap();
            let rest = &production[start..];
            let end = rest[1..]
                .find("\n#[tauri::command]")
                .map_or(rest.len(), |o| o + 1);
            let body = &rest[..end];
            let stop = body
                .find("sending_refusal(")
                .unwrap_or_else(|| panic!("{name} reads the stop"));
            for later in ["verify_topic_listed(", "resolve_secret(", "load_pending("] {
                if let Some(at) = body.find(later) {
                    assert!(stop < at, "{name}: the stop is read before {later}");
                }
            }
        }
    }

    /// The frozen sends waiting in memory drop what expired, then the oldest past either cap; the one just frozen
    /// stays. (The bridge test `prepared_maps_stay_bounded_in_bytes` runs the real caps through prepares.)
    #[test]
    fn pending_sends_drop_the_expired_then_the_oldest_past_either_cap() {
        let entry = |expires_at: i64| {
            let request = SendPrepareRequest {
                connection_id: "c1".into(),
                topic: topic(true),
                payload: "x".repeat(1000),
                payload_encoding: PayloadEncoding::Utf8,
                key: None,
                key_encoding: send::KeyEncoding::Utf8,
                properties: vec![],
                event_time_ms: None,
            };
            let prepared = validate_prepare_request(&request).unwrap();
            PendingPrepared {
                request,
                prepared,
                fingerprint: String::new(),
                expires_at,
                binding_digest: NO_BINDING.into(),
                check: SendCheck::default(),
                connection_name: String::new(),
            }
        };
        let kept = |pending: &HashMap<String, PendingPrepared>| {
            let mut ids: Vec<String> = pending.keys().cloned().collect();
            ids.sort();
            ids
        };
        let mut pending: HashMap<String, PendingPrepared> =
            [("expired", 50), ("old", 200), ("mid", 300), ("new", 400)]
                .into_iter()
                .map(|(id, at)| (id.to_string(), entry(at)))
                .collect();
        assert_eq!(entry(1).bytes(), 2000, "the text and its bytes");
        // 5000 bytes hold two of them.
        bound_pending(&mut pending, "new", 100, 64, 5000);
        assert_eq!(kept(&pending), ["mid", "new"]);
        bound_pending(&mut pending, "new", 100, 1, usize::MAX);
        assert_eq!(kept(&pending), ["new"]);
        // The one just frozen stays even alone past the byte cap.
        bound_pending(&mut pending, "new", 100, 64, 10);
        assert_eq!(kept(&pending), ["new"]);
    }
}

#[cfg(test)]
#[path = "send_keyed_tests.rs"]
mod keyed;

#[cfg(test)]
#[path = "send_any_topic_tests.rs"]
mod any_topic;

#[cfg(test)]
#[path = "send_token_less_tests.rs"]
mod token_less;
