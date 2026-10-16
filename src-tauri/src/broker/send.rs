//! Phase C send-domain contracts.
//!
//! This file is the Rust-owned boundary for payload validation, allowlist
//! matching, confirmation binding and the terminal send state machine; it must
//! not grow a direct WebView or arbitrary-path transport escape hatch.

use crate::broker::adapters::pulsar::producer_input;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fmt;

pub const CONFIRMATION_TTL_MS: i64 = 5 * 60 * 1_000;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct SendTopic {
    pub tenant: String,
    pub namespace: String,
    pub topic: String,
    pub persistent: bool,
}

impl SendTopic {
    pub fn full_name(&self) -> String {
        format!(
            "{}://{}/{}/{}",
            if self.persistent {
                "persistent"
            } else {
                "non-persistent"
            },
            self.tenant,
            self.namespace,
            self.topic
        )
    }

    pub fn namespace_name(&self) -> String {
        format!("{}/{}", self.tenant, self.namespace)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum PayloadEncoding {
    Utf8,
    Json,
    Base64,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum KeyEncoding {
    Utf8,
    Base64,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct SendProperty {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
#[serde(deny_unknown_fields)]
pub struct SendPrepareRequest {
    pub connection_id: String,
    pub topic: SendTopic,
    pub payload: String,
    pub payload_encoding: PayloadEncoding,
    pub key: Option<String>,
    pub key_encoding: KeyEncoding,
    pub properties: Vec<SendProperty>,
    pub event_time_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PreparedSend {
    pub topic: String,
    pub payload_bytes: Vec<u8>,
    pub payload_encoding: PayloadEncoding,
    pub key_bytes: Option<Vec<u8>>,
    pub key_encoding: KeyEncoding,
    pub properties: Vec<(String, String)>,
    pub event_time_ms: Option<u64>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendValidationCode {
    InvalidPayload,
    InvalidProperties,
    InvalidTarget,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SendValidationError {
    pub code: SendValidationCode,
    pub message: &'static str,
}

impl fmt::Display for SendValidationError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.message)
    }
}

fn decode_key(request: &SendPrepareRequest) -> Result<Option<Vec<u8>>, SendValidationError> {
    let Some(key) = request.key.as_deref() else {
        return Ok(None);
    };
    let bytes = match request.key_encoding {
        KeyEncoding::Utf8 => key.as_bytes().to_vec(),
        KeyEncoding::Base64 => base64::engine::general_purpose::STANDARD
            .decode(key)
            .map_err(|_| SendValidationError {
                code: SendValidationCode::InvalidPayload,
                message: "message key is not valid base64",
            })?,
    };
    Ok(Some(bytes))
}

fn decode_payload(request: &SendPrepareRequest) -> Result<Vec<u8>, SendValidationError> {
    match request.payload_encoding {
        PayloadEncoding::Utf8 => Ok(request.payload.as_bytes().to_vec()),
        PayloadEncoding::Json => {
            serde_json::from_str::<serde_json::Value>(&request.payload).map_err(|_| {
                SendValidationError {
                    code: SendValidationCode::InvalidPayload,
                    message: "payload is not valid JSON",
                }
            })?;
            Ok(request.payload.as_bytes().to_vec())
        }
        PayloadEncoding::Base64 => base64::engine::general_purpose::STANDARD
            .decode(&request.payload)
            .map_err(|_| SendValidationError {
                code: SendValidationCode::InvalidPayload,
                message: "payload is not valid base64",
            }),
    }
}

pub fn validate_prepare_request(
    request: &SendPrepareRequest,
) -> Result<PreparedSend, SendValidationError> {
    if request.connection_id.trim().is_empty() {
        return Err(SendValidationError {
            code: SendValidationCode::InvalidTarget,
            message: "connection id is required",
        });
    }
    let topic = request.topic.full_name();
    if request.topic.tenant.trim().is_empty()
        || request.topic.namespace.trim().is_empty()
        || request.topic.topic.trim().is_empty()
    {
        return Err(SendValidationError {
            code: SendValidationCode::InvalidTarget,
            message: "topic tenant, namespace and name are required",
        });
    }
    let payload_bytes = decode_payload(request)?;
    let key_bytes = decode_key(request)?;
    let properties = request
        .properties
        .iter()
        .map(|property| (property.key.clone(), property.value.clone()))
        .collect::<Vec<_>>();
    producer_input::validate_message_input(
        &topic,
        &payload_bytes,
        &properties,
        key_bytes.as_deref(),
    )
    .map_err(|message| SendValidationError {
        code: SendValidationCode::InvalidProperties,
        message,
    })?;
    let event_time_ms = request
        .event_time_ms
        .map(|value| {
            u64::try_from(value).map_err(|_| SendValidationError {
                code: SendValidationCode::InvalidPayload,
                message: "event time must be a non-negative Unix millisecond value",
            })
        })
        .transpose()?;
    Ok(PreparedSend {
        topic,
        payload_bytes,
        payload_encoding: request.payload_encoding,
        key_bytes,
        key_encoding: request.key_encoding,
        properties,
        event_time_ms,
    })
}

fn append_field(buffer: &mut Vec<u8>, field: &[u8]) {
    buffer.extend_from_slice(&(field.len() as u64).to_be_bytes());
    buffer.extend_from_slice(field);
}

fn append_bool(buffer: &mut Vec<u8>, value: bool) {
    buffer.push(u8::from(value));
}

fn key_bytes_for_fingerprint(request: &SendPrepareRequest) -> Vec<u8> {
    match request.key.as_deref() {
        None => Vec::new(),
        Some(key) => match request.key_encoding {
            KeyEncoding::Utf8 => key.as_bytes().to_vec(),
            KeyEncoding::Base64 => base64::engine::general_purpose::STANDARD
                .decode(key)
                .unwrap_or_else(|_| {
                    // Invalid base64 is rejected before this helper is used.
                    // Keep a domain-separated fallback for defensive callers;
                    // never pretend the invalid text was the wire bytes.
                    let mut invalid = b"<invalid-base64-key>".to_vec();
                    invalid.extend_from_slice(key.as_bytes());
                    invalid
                }),
        },
    }
}

/// Returns a SHA-256 fingerprint over an unambiguous, length-delimited
/// representation. It binds every value that the broker sees, including the
/// distinction between an unset key and an explicit empty key.
pub(crate) fn canonical_fingerprint(request: &SendPrepareRequest, payload_bytes: &[u8]) -> String {
    let mut canonical = Vec::new();
    append_field(&mut canonical, b"penguin-phase-c-v1");
    append_field(&mut canonical, request.connection_id.as_bytes());
    append_field(&mut canonical, request.topic.full_name().as_bytes());
    append_field(
        &mut canonical,
        match request.payload_encoding {
            PayloadEncoding::Utf8 => b"utf8".as_slice(),
            PayloadEncoding::Json => b"json".as_slice(),
            PayloadEncoding::Base64 => b"base64".as_slice(),
        },
    );
    append_field(&mut canonical, payload_bytes);
    append_bool(&mut canonical, request.key.is_some());
    append_field(
        &mut canonical,
        match request.key_encoding {
            KeyEncoding::Utf8 => b"utf8".as_slice(),
            KeyEncoding::Base64 => b"base64".as_slice(),
        },
    );
    append_field(&mut canonical, &key_bytes_for_fingerprint(request));
    append_field(
        &mut canonical,
        request
            .event_time_ms
            .map(|value| value.to_string())
            .unwrap_or_default()
            .as_bytes(),
    );
    append_field(
        &mut canonical,
        &(request.properties.len() as u64).to_be_bytes(),
    );
    for property in &request.properties {
        append_field(&mut canonical, property.key.as_bytes());
        append_field(&mut canonical, property.value.as_bytes());
    }
    hex_digest(&canonical)
}

pub fn hex_digest(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    digest.iter().map(|byte| format!("{byte:02x}")).collect()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ProduceAllowlist {
    pub namespaces: Vec<String>,
    pub topics: Vec<String>,
}

impl ProduceAllowlist {
    pub fn new(namespaces: Vec<String>, topics: Vec<String>) -> Self {
        Self {
            namespaces: namespaces
                .into_iter()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .collect(),
            topics: topics
                .into_iter()
                .map(|value| value.trim().to_string())
                .filter(|value| !value.is_empty())
                .collect(),
        }
    }

    pub fn matching_rule(&self, topic: &SendTopic) -> Option<String> {
        let full_name = topic.full_name();
        if self.topics.iter().any(|allowed| allowed == &full_name) {
            return Some(format!("topic:{full_name}"));
        }
        let namespace = topic.namespace_name();
        if self.namespaces.iter().any(|allowed| allowed == &namespace) {
            return Some(format!("namespace:{namespace}"));
        }
        None
    }

    pub fn allows(&self, topic: &SendTopic) -> bool {
        self.matching_rule(topic).is_some()
    }
}

#[derive(Debug, Clone)]
pub struct ConfirmationToken {
    plaintext: String,
    digest: String,
    pub expires_at: i64,
    consumed: bool,
}

impl ConfirmationToken {
    pub fn issue(now_ms: i64, ttl_ms: i64) -> Self {
        let plaintext = uuid::Uuid::new_v4().to_string();
        let digest = hash_confirmation_token(&plaintext);
        Self {
            plaintext,
            digest,
            expires_at: now_ms.saturating_add(ttl_ms.max(1)),
            consumed: false,
        }
    }

    pub fn plaintext(&self) -> &str {
        &self.plaintext
    }

    pub fn digest(&self) -> &str {
        &self.digest
    }

    pub fn verify(&self, now_ms: i64) -> bool {
        !self.consumed && now_ms < self.expires_at
    }

    pub fn consume(&mut self, now_ms: i64) -> bool {
        if !self.verify(now_ms) {
            return false;
        }
        self.consumed = true;
        true
    }
}

pub fn hash_confirmation_token(token: &str) -> String {
    hex_digest(token.as_bytes())
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum SendStatus {
    Draft,
    Validated,
    AwaitingConfirmation,
    Sending,
    Accepted,
    Rejected,
    CancelledBeforeSend,
    UnknownOutcome,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendEvent {
    Confirm,
    Cancel,
    Receipt,
    Reject,
    Unknown,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SendTransitionError {
    Invalid,
    Terminal,
}

impl SendStatus {
    pub fn transition(self, event: SendEvent) -> Result<Self, SendTransitionError> {
        use SendEvent::*;
        use SendStatus::*;
        match (self, event) {
            (AwaitingConfirmation, Confirm) => Ok(Sending),
            (AwaitingConfirmation, Cancel) => Ok(CancelledBeforeSend),
            (Sending, Receipt) => Ok(Accepted),
            (Sending, Reject) => Ok(Rejected),
            (Sending, Unknown) => Ok(UnknownOutcome),
            (Accepted | Rejected | CancelledBeforeSend | UnknownOutcome, _) => {
                Err(SendTransitionError::Terminal)
            }
            _ => Err(SendTransitionError::Invalid),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    fn request() -> SendPrepareRequest {
        SendPrepareRequest {
            connection_id: "conn-1".into(),
            topic: SendTopic {
                tenant: "public".into(),
                namespace: "approved".into(),
                topic: "orders".into(),
                persistent: true,
            },
            payload: "{\"ok\":true}".into(),
            payload_encoding: PayloadEncoding::Json,
            key: None,
            key_encoding: KeyEncoding::Utf8,
            properties: vec![SendProperty {
                key: "request-id".into(),
                value: "r-1".into(),
            }],
            event_time_ms: None,
        }
    }

    #[test]
    fn prepare_validation_preserves_utf8_and_base64_bytes() {
        let mut json = request();
        let prepared = validate_prepare_request(&json).expect("valid JSON payload");
        assert_eq!(prepared.payload_bytes, br#"{"ok":true}"#);

        json.payload_encoding = PayloadEncoding::Base64;
        json.payload = base64::engine::general_purpose::STANDARD.encode([0, 1, 255]);
        let prepared = validate_prepare_request(&json).expect("valid base64 payload");
        assert_eq!(prepared.payload_bytes, vec![0, 1, 255]);
    }

    #[test]
    fn canonical_fingerprint_is_length_delimited_and_binds_all_send_fields() {
        let first = canonical_fingerprint(&request(), b"a");
        let mut second_request = request();
        second_request.topic.topic = "orders-v2".into();
        let second = canonical_fingerprint(&second_request, b"a");
        assert_ne!(first, second);

        let mut third_request = request();
        third_request.properties[0].value = "r-2".into();
        assert_ne!(first, canonical_fingerprint(&third_request, b"a"));
    }

    #[test]
    fn allowlist_is_fail_closed_and_does_not_treat_observed_as_write_permission() {
        let allowlist = ProduceAllowlist::new(
            vec!["public/approved".into()],
            vec!["persistent://public/other/exact".into()],
        );
        assert!(allowlist.allows(&request().topic));
        assert!(!allowlist.allows(&SendTopic {
            namespace: "not-approved".into(),
            topic: "not-approved".into(),
            ..request().topic
        }));
        assert!(!ProduceAllowlist::default().allows(&request().topic));
    }

    #[test]
    fn confirmation_token_is_one_time_and_expiry_is_enforced() {
        let now = 1_000;
        let mut issued = ConfirmationToken::issue(now, 5_000);
        assert!(issued.verify(now + 4_999));
        assert!(!issued.verify(now + 5_000));
        assert!(issued.consume(now + 1));
        assert!(!issued.consume(now + 2));
    }

    #[test]
    fn send_status_machine_rejects_implicit_resend() {
        assert_eq!(
            SendStatus::AwaitingConfirmation.transition(SendEvent::Confirm),
            Ok(SendStatus::Sending)
        );
        assert_eq!(
            SendStatus::Sending.transition(SendEvent::Receipt),
            Ok(SendStatus::Accepted)
        );
        assert_eq!(
            SendStatus::Accepted.transition(SendEvent::Confirm),
            Err(SendTransitionError::Terminal)
        );
        assert_eq!(
            SendStatus::UnknownOutcome.transition(SendEvent::Confirm),
            Err(SendTransitionError::Terminal)
        );
    }
}
