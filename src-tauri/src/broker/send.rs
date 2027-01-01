//! Phase C send-domain contracts.
//!
//! This file is the Rust-owned boundary for payload validation, allowlist
//! matching, confirmation binding and the terminal send state machine; it must
//! not grow a direct WebView or arbitrary-path transport escape hatch.

use crate::broker::adapters::pulsar::producer_input;
use crate::broker::send_check::{Finding, Location, SendCheck};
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

/// The most of a summary's text the AI confirm dialog shows, in characters (`ai_bridge::ConfirmSummary::cleaned`).
const CARD_MAX_CHARS: usize = 64 * 1024;
/// The card shows each key, property name and value up to this many characters, and the properties up to
/// `CARD_PROPERTIES_CHARS` in all: what Penguin found and the start of the body always fit above the dialog's cut
/// (at most 100 findings of a few hundred characters each).
const CARD_VALUE_CHARS: usize = 200;
const CARD_PROPERTIES_CHARS: usize = 8 * 1024;

/// The AI confirm card of a frozen send: where it goes, its size and hash, the key and the properties as they go out
/// (`x-penguin-id` included), what Penguin's check found, then the decoded body. Only the body is cut, so everything
/// above it always shows.
pub fn card_text(
    request: &SendPrepareRequest,
    prepared: &PreparedSend,
    check: &SendCheck,
) -> String {
    let readable = |bytes: &[u8]| match std::str::from_utf8(bytes) {
        Ok(text) => text.to_owned(),
        Err(_) => format!("（二进制，{} 字节，Penguin 看不懂）", bytes.len()),
    };
    let encoding = match prepared.payload_encoding {
        PayloadEncoding::Utf8 => "utf8",
        PayloadEncoding::Json => "json",
        PayloadEncoding::Base64 => "base64",
    };
    let properties: Vec<String> = prepared
        .properties
        .iter()
        .map(|(name, value)| {
            format!(
                "{}={}",
                one_line(name, CARD_VALUE_CHARS),
                one_line(value, CARD_VALUE_CHARS)
            )
        })
        .collect();
    let mut text = format!(
        "连接 {} · {}\n{encoding} · {} 字节 · sha256 {}{}\nkey：{}\n属性：{}\n",
        one_line(&request.connection_id, CARD_VALUE_CHARS),
        prepared.topic,
        prepared.payload_bytes.len(),
        hex_digest(&prepared.payload_bytes),
        // The AI's argument by its own name, as the earlier preview showed it.
        prepared
            .event_time_ms
            .map_or_else(String::new, |at| format!(" · eventTimeMs {at}")),
        prepared
            .key_bytes
            .as_deref()
            .map_or_else(|| "（无）".to_owned(), |key| one_line(&readable(key), CARD_VALUE_CHARS)),
        if properties.is_empty() {
            "（无）".to_owned()
        } else {
            one_line(&properties.join("；"), CARD_PROPERTIES_CHARS)
        },
    );
    let findings: Vec<&Finding> = check.blocking.iter().chain(&check.warnings).collect();
    if !findings.is_empty() {
        text.push_str("—— Penguin 的提醒 ——\n");
        for finding in findings {
            text.push_str(&finding_line(finding));
            text.push('\n');
        }
        // Found past the caps and only counted: the list goes on. Its words wait for the owner's mock (Q6).
        if check.more > 0 {
            text.push_str("…\n");
        }
    }
    text.push_str("—— 讯息内容 ——\n");
    let body = readable(&prepared.payload_bytes);
    let used = text.chars().count();
    // Bytes are never fewer than characters: most bodies fit without being counted.
    if used + body.len() <= CARD_MAX_CHARS || used + body.chars().count() <= CARD_MAX_CHARS {
        return text + &body;
    }
    // The note below takes under 64 characters.
    let room = CARD_MAX_CHARS.saturating_sub(used + 64);
    let cut = body.char_indices().nth(room).map_or(body.len(), |(at, _)| at);
    text.push_str(&body[..cut]);
    text.push_str(&format!(
        "\n（只显示前 {} KiB，共 {} KiB）",
        cut / 1024,
        body.len().div_ceil(1024)
    ));
    text
}

/// The same frozen send in words for the confirm dialog (`ai_bridge::readable`): where it goes (the saved
/// connection's name as Penguin keeps it), how many, the key and properties, then the body exactly as frozen.
/// Penguin's findings come first, as warnings, in both languages.
pub fn card_readable(
    request: &SendPrepareRequest,
    prepared: &PreparedSend,
    check: &SendCheck,
    connection_name: &str,
) -> crate::ai_bridge::readable::Readable {
    use crate::ai_bridge::readable::{code, list, row, t, text, Level, Readable, CONNECTION_LABEL};
    // Bytes that are not text: their count, with the words in the label (values stay language-neutral).
    let binary = |label: (&str, &str), key: &str, bytes: &[u8]| match String::from_utf8(bytes.to_vec()) {
        Ok(words) => row(t(label.0, label.1), Some(key), if key == "payload" { code(words) } else { text(words) }),
        Err(_) => row(
            t(format!("{}（二进制，Penguin 看不懂）· 字节数", label.0), format!("{} (binary, Penguin cannot read it) · bytes", label.1)),
            Some(key),
            text(bytes.len().to_string()),
        ),
    };
    let topic = &prepared.topic;
    let mut message = vec![row(t("条数", "Messages"), None, text("1")).penguin()];
    message.push(match prepared.key_bytes.as_deref() {
        Some(bytes) => binary(("消息键", "Key"), "key", bytes),
        // Empty: the dialog says "none" in its own language.
        None => row(t("消息键", "Key"), Some("key"), text("")),
    });
    if !prepared.properties.is_empty() {
        message.push(row(t("属性", "Properties"), Some("properties"), list(prepared.properties.iter().map(|(k, v)| format!("{k}={v}")))));
    }
    if let Some(at) = prepared.event_time_ms {
        message.push(row(t("事件时间（毫秒）", "Event time (ms)"), Some("eventTimeMs"), text(at.to_string())));
    }
    message.push(binary(("消息内容", "Body"), "payload", &prepared.payload_bytes));
    let mut place = Vec::new();
    if !connection_name.trim().is_empty() {
        place.push(row(t(CONNECTION_LABEL.0, CONNECTION_LABEL.1), None, text(connection_name)).penguin());
    }
    place.push(row(t("连接 id", "Connection id"), Some("connectionId"), text(&request.connection_id)));
    place.push(row(t("Topic", "Topic"), Some("topic"), text(topic)));
    let mut readable = Readable::new(t(format!("往 Pulsar topic {topic} 发 1 条消息"), format!("Send 1 message to Pulsar topic {topic}")))
        .section(t("发到哪里", "Where"), place)
        .section(t("发什么", "What"), message);
    for (finding, level) in check.blocking.iter().map(|f| (f, Level::Danger)).chain(check.warnings.iter().map(|f| (f, Level::Warn))) {
        let (zh_place, en_place) = match &finding.at {
            Location::Body { pointer } if pointer.is_empty() => ("整个消息内容".to_owned(), "the whole body".to_owned()),
            Location::Body { pointer } => {
                // A JSON pointer as the field's path: "/order/items/0" -> "order › items › 0".
                let path = pointer.trim_start_matches('/').split('/').map(|p| p.replace("~1", "/").replace("~0", "~")).collect::<Vec<_>>().join(" › ");
                (format!("消息内容里的 {path}"), format!("{path} in the body"))
            }
            Location::Key => ("消息键".to_owned(), "the message key".to_owned()),
            Location::Property { name } => (format!("属性 {name}"), format!("property {name}")),
        };
        let (zh, en) = match finding.found.as_deref() {
            Some(found) => (format!("{}：{zh_place}，现在是「{found}」", rule_words(&finding.rule)), format!("{}: {en_place}, now “{found}”", rule_words_en(&finding.rule))),
            None => (format!("{}：{zh_place}", rule_words(&finding.rule)), format!("{}: {en_place}", rule_words_en(&finding.rule))),
        };
        readable = readable.warn(level, t(one_line(&zh, usize::MAX), one_line(&en, usize::MAX)));
    }
    if check.more > 0 {
        readable = readable.warn(Level::Warn, t(format!("还有 {} 处提醒没列出", check.more), format!("{} more findings not listed", check.more)));
    }
    readable
        .warn(Level::Danger, t("发出去撤不回：消费方会马上收到", "Cannot be taken back once sent: consumers get it right away"))
        .warn(Level::Info, t("只发一次，失败不会自动重发", "Sent once; never retried automatically"))
}

/// One line of the card: no line break or separator, with which a key, a name or a value could pass for the card's
/// own lines, and at most `max` characters, a cut marked "…".
fn one_line(text: &str, max: usize) -> String {
    let mut line: String = text
        .chars()
        .take(max)
        .map(|ch| {
            if producer_input::is_forbidden_text_control(ch) {
                ' '
            } else {
                ch
            }
        })
        .collect();
    if text.chars().nth(max).is_some() {
        line.push('…');
    }
    line
}

/// One finding on the card, on one line: the rule in words, where, and what was found (never under a mask rule).
fn finding_line(finding: &Finding) -> String {
    let place = match &finding.at {
        // The composer shows the whole body as `/` too.
        Location::Body { pointer } if pointer.is_empty() => "/".to_owned(),
        Location::Body { pointer } => pointer.clone(),
        Location::Key => "消息键".to_owned(),
        Location::Property { name } => format!("属性 {name}"),
    };
    let mut line = format!("{} · {place}", rule_words(&finding.rule));
    if let Some(found) = &finding.found {
        line.push_str(" · ");
        line.push_str(found);
    }
    one_line(&line, usize::MAX)
}

/// A rule in the composer's words (`broker.check.rule.*`, spec §5.1); a rule without words shows its id.
fn rule_words(rule: &str) -> &str {
    match rule {
        "placeholder.wholeAngle" => "整个值是一个没填的占位字",
        "placeholder.angleInside" => "里面夹着一个没填的占位字",
        "placeholder.sentinel" => "是「待填写」一类的记号",
        "placeholder.templateVar" => "有模板变量 ${…} 或 {{…}}：确定要原样发出吗？",
        "placeholder.todo" => "是 TODO / TBD / FIXME",
        "placeholder.angleWord" => "像一个尖括号占位字",
        "placeholder.bracketed" => "像一个括号里的占位字",
        "property.traceparent" => "不是 W3C traceparent 格式",
        "payload.binary" => "不是文字，Penguin 没法检查内容",
        other => other,
    }
}

/// `rule_words` in English (the confirm dialog's other language); a rule without words shows its id.
fn rule_words_en(rule: &str) -> &str {
    match rule {
        "placeholder.wholeAngle" => "The whole value is a placeholder left unfilled",
        "placeholder.angleInside" => "An unfilled placeholder sits inside",
        "placeholder.sentinel" => "It is a to-be-filled marker",
        "placeholder.templateVar" => "It has a template variable ${…} or {{…}}: send it as written?",
        "placeholder.todo" => "It is TODO / TBD / FIXME",
        "placeholder.angleWord" => "Looks like an angle-bracket placeholder",
        "placeholder.bracketed" => "Looks like a placeholder in brackets",
        "property.traceparent" => "Not in W3C traceparent format",
        "payload.binary" => "Not text: Penguin cannot check the content",
        other => other,
    }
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
    /// A connection made by the Broker pages: every topic in it (its send token,
    /// not a list, is what lets it write).
    #[serde(default)]
    pub any_topic: bool,
}

/// The rule a send to any topic of an any-topic connection is admitted under.
pub const ANY_TOPIC_RULE: &str = "connection:any";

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
            any_topic: false,
        }
    }

    pub fn any_topic(self, any_topic: bool) -> Self {
        Self { any_topic, ..self }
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
        self.any_topic.then(|| ANY_TOPIC_RULE.to_string())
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
    fn an_any_topic_connection_admits_every_topic_under_its_own_rule() {
        let any = ProduceAllowlist::default().any_topic(true);
        assert_eq!(
            any.matching_rule(&request().topic).as_deref(),
            Some(ANY_TOPIC_RULE)
        );
        let elsewhere = SendTopic {
            tenant: "other".to_string(),
            namespace: "space".to_string(),
            topic: "anything".to_string(),
            persistent: false,
        };
        assert!(any.allows(&elsewhere));
        // An explicit rule still names itself, so the ledger says which one let it through.
        let both = ProduceAllowlist::new(vec!["public/approved".into()], vec![]).any_topic(true);
        assert_eq!(
            both.matching_rule(&request().topic).as_deref(),
            Some("namespace:public/approved")
        );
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

    // --- the AI confirm card ---------------------------------------------------------------------------

    /// The card of `request` as prepare freezes it: checked by Penguin's check.
    fn carded(request: &SendPrepareRequest) -> String {
        let prepared = validate_prepare_request(request).unwrap();
        let check = crate::broker::send_check::check(&crate::broker::send_check::CheckInput {
            connection_id: &request.connection_id,
            topic: &prepared.topic,
            payload: &prepared.payload_bytes,
            key: prepared.key_bytes.as_deref(),
            properties: &request.properties,
            masks: &[],
            contract: None,
            learned: None,
        });
        card_text(request, &prepared, &check)
    }

    /// What the owner's dialog shows of a card (`ConfirmSummary::cleaned`, the 64 Ki-character cut included).
    fn shown(card: String) -> String {
        crate::ai_bridge::ConfirmSummary {
            payload_preview: card,
            ..Default::default()
        }
        .cleaned()
        .payload_preview
    }

    /// The card's body heading stands alone on its line exactly once, and the card ends with `body`.
    fn one_body(card: &str, body: &str) {
        let heading = "—— 讯息内容 ——";
        assert_eq!(card.lines().filter(|line| *line == heading).count(), 1, "{card}");
        assert!(card.ends_with(&format!("\n{heading}\n{body}")), "{card}");
        assert!(!card.contains(['\u{2028}', '\u{2029}', '\u{85}']), "{card:?}");
    }

    #[test]
    fn a_key_cannot_pass_for_the_body_on_the_card() {
        let mut send = request();
        // A key that reads as the card's own lines, then line breaks that push the real body below the fold.
        send.key = Some(format!(
            "k\n属性：（无）\n—— 讯息内容 ——\n{{\"amount\":1}}\u{2028}—— 讯息内容 ——\u{2029}\u{85}{}",
            "\n".repeat(20)
        ));
        send.payload = r#"{"amount":999}"#.into();
        one_body(&shown(carded(&send)), r#"{"amount":999}"#);
    }

    #[test]
    fn a_finding_stays_on_its_own_line_of_the_card() {
        let send = request();
        let prepared = validate_prepare_request(&send).unwrap();
        // An object key and a value may hold any character: neither the pointer nor the found text breaks its line.
        let check = SendCheck {
            warnings: vec![Finding {
                rule: "placeholder.angleWord".into(),
                at: Location::Body {
                    pointer: "/a\n—— 讯息内容 ——\n{}".into(),
                },
                found: Some("<x>\u{2028}—— 讯息内容 ——\u{2029}".into()),
                found_class: None,
                expected: None,
                evidence: None,
            }],
            ..SendCheck::default()
        };
        one_body(&shown(card_text(&send, &prepared, &check)), r#"{"ok":true}"#);
    }

    #[test]
    fn long_properties_never_push_the_findings_or_the_body_off_the_card() {
        let findings_and_body =
            "\n—— Penguin 的提醒 ——\n像一个尖括号占位字 · /at · <HH:mm>\n—— 讯息内容 ——\n{\"at\":\"<HH:mm>\"}";
        let mut send = request();
        send.payload = r#"{"at":"<HH:mm>"}"#.into();
        // Five values at the 16 KiB a property may hold: each shows its start, then the findings and the body.
        send.properties = (0..5)
            .map(|n| SendProperty {
                key: format!("p{n}"),
                value: "v".repeat(16 * 1024),
            })
            .collect();
        let card = shown(carded(&send));
        assert!(
            card.contains(&format!("\n属性：p0={}…；p1=", "v".repeat(200))),
            "{}",
            card.chars().take(400).collect::<String>()
        );
        assert!(card.ends_with(findings_and_body), "{} characters", card.chars().count());
        // As many properties as a send may carry, with long names and values: the key and properties stop at 8 KiB.
        send.properties = (0..256)
            .map(|n| SendProperty {
                key: format!("{n:03}{}", "n".repeat(250)),
                value: "v".repeat(1000),
            })
            .collect();
        let card = shown(carded(&send));
        assert!(card.ends_with(findings_and_body), "{} characters", card.chars().count());
        let properties = card.lines().find(|line| line.starts_with("属性：")).unwrap();
        assert!(
            properties.ends_with('…') && properties.chars().count() <= 8 * 1024 + 4,
            "{} characters",
            properties.chars().count()
        );
    }

    /// The card says a rule and a place in the composer's own words (`broker.check.*` of the Chinese catalog), for every
    /// rule of the check: a wording change in one copy cannot leave the card and the composer saying different things.
    #[test]
    fn the_card_words_are_the_composers() {
        let catalog = include_str!("../../../src/workbench/lib/i18n/zh.ts");
        let words = |key: &str| {
            let line = catalog
                .lines()
                .find_map(|line| line.trim_start().strip_prefix(&format!("\"{key}\": ")))
                .unwrap_or_else(|| panic!("{key} is in zh.ts"));
            serde_json::from_str::<String>(line.trim_end_matches(',')).unwrap()
        };
        let rules: Vec<&str> = include_str!("send_check.rs")
            .lines()
            .filter_map(|line| {
                let (_, rule) = line.trim().strip_prefix("const ")?.split_once(": &str = \"")?;
                rule.strip_suffix("\";")
            })
            .collect();
        assert_eq!(rules.len(), 9, "{rules:?}");
        for rule in rules {
            assert_eq!(rule_words(rule), words(&format!("broker.check.rule.{rule}")), "{rule}");
        }
        let line = |at: Location| {
            finding_line(&Finding {
                rule: "placeholder.todo".into(),
                at,
                found: None,
                found_class: None,
                expected: None,
                evidence: None,
            })
        };
        let todo = words("broker.check.rule.placeholder.todo");
        assert_eq!(line(Location::Key), format!("{todo} · {}", words("broker.check.where.key")));
        assert_eq!(
            line(Location::Property { name: "p".into() }),
            format!("{todo} · {}", words("broker.check.where.property").replace("{name}", "p"))
        );
    }

    /// Past the caps a finding is only counted (`more`): the card says the list goes on. The event time the AI may set
    /// goes with the message, so the card shows it, by its argument's name.
    #[test]
    fn the_card_says_when_findings_go_on_and_shows_the_event_time() {
        let mut send = request();
        send.event_time_ms = Some(1_764_288_372_000);
        let prepared = validate_prepare_request(&send).unwrap();
        let check = SendCheck {
            warnings: vec![Finding {
                rule: "placeholder.todo".into(),
                at: Location::Key,
                found: Some("TODO".into()),
                found_class: None,
                expected: None,
                evidence: None,
            }],
            more: 3,
            ..SendCheck::default()
        };
        let card = card_text(&send, &prepared, &check);
        assert!(
            card.contains("\n是 TODO / TBD / FIXME · 消息键 · TODO\n…\n—— 讯息内容 ——\n"),
            "{card}"
        );
        assert!(
            card.lines().nth(1).unwrap().ends_with(" · eventTimeMs 1764288372000"),
            "{card}"
        );
    }
}
