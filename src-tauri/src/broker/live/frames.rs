//! What a page reads from a live session or a search, and how a message becomes one of them.
//! Pure: no database, no network, no clock. A body only gets here through the mask.

use serde::Serialize;
use serde_json::Value;

use super::queue::LiveMessage;
use super::search::{Position, SearchMatch, SearchReport};
use crate::broker::commands::{mask_json_text, masked_properties, text_is_clear, KeyValue};
use crate::broker::connection_extras::MaskRule;

/// Why a Reader could not open or stopped. Carries no text from the broker.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum StateError {
    /// The broker or this app refused it: a credential, a setting, a limit.
    Refused(String),
    NotFound,
    /// The broker sent a frame above the Reader's cap; it was not read.
    ResponseCapped {
        limit: u64,
    },
    Unavailable(String),
    /// The broker sent more than the Reader granted, or something that cannot be read.
    Malformed(String),
}

impl std::fmt::Display for StateError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::Refused(reason) | Self::Unavailable(reason) | Self::Malformed(reason) => {
                f.write_str(reason)
            }
            Self::NotFound => f.write_str("the topic does not exist"),
            Self::ResponseCapped { limit } => {
                write!(f, "the broker sent a message larger than {limit} bytes")
            }
        }
    }
}

/// The kind of a reader's failure. Stable, and carries no text from the broker.
pub fn state_class(error: &StateError) -> &'static str {
    match error {
        StateError::Refused(_) => "REFUSED",
        StateError::NotFound => "NOT_FOUND",
        StateError::ResponseCapped { .. } => "RESPONSE_CAPPED",
        StateError::Unavailable(_) => "UNAVAILABLE",
        StateError::Malformed(_) => "MALFORMED",
    }
}

/// One entry could not be delivered; the Reader carries on. The vendored client's own type,
/// so every cap it holds a Reader to is said here.
pub use pulsar::consumer::EntryRefusal;

fn refusal_words(refusal: EntryRefusal) -> (&'static str, Option<u64>) {
    match refusal {
        EntryRefusal::DecompressedTooLarge { limit } => ("DECOMPRESSED_TOO_LARGE", Some(limit)),
        EntryRefusal::BatchTooLarge { limit } => ("BATCH_TOO_LARGE", Some(u64::from(limit))),
        EntryRefusal::Corrupt => ("CORRUPT", None),
        EntryRefusal::UnknownCodec => ("UNKNOWN_CODEC", None),
        EntryRefusal::DecoderFailed => ("DECODER_FAILED", None),
    }
}

/// How a session ended. The code is what the page words.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LiveEnd {
    DurationReached,
    /// The connection was changed, archived or removed: a new session starts from what is true then.
    ConnectionChanged,
    /// The app is quitting.
    ServerClosing,
    ReaderEnded(StateError),
    /// The page stopped, left, or its window closed.
    ClientClosed,
    SlowClient,
    /// A search has read every range there was to read.
    SearchCompleted,
    /// A search found as many as one may, and stopped there.
    SearchMatchesCapped,
    /// A search read as many bytes as one may, and stopped there.
    SearchBytesCapped,
}

impl LiveEnd {
    pub fn code(&self) -> &'static str {
        match self {
            Self::DurationReached => "DURATION_REACHED",
            Self::ConnectionChanged => "CONNECTION_CHANGED",
            Self::ServerClosing => "SERVER_CLOSING",
            Self::ReaderEnded(_) => "READER_ENDED",
            Self::ClientClosed => "CLIENT_CLOSED",
            Self::SlowClient => "SLOW_CLIENT",
            Self::SearchCompleted => "SEARCH_COMPLETED",
            Self::SearchMatchesCapped => "MATCHES_CAPPED",
            Self::SearchBytesCapped => "BYTES_CAPPED",
        }
    }
}

#[derive(Debug, Default, Clone, Copy, Serialize)]
pub struct LiveCounts {
    pub received: u64,
    pub sent: u64,
    pub dropped: u64,
    pub skipped: u64,
    pub gaps: u64,
    pub bytes_sent: u64,
}

#[derive(Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum LiveBody {
    /// `text` is the masked body as the sender wrote it, as the messages view gives it.
    Json {
        value: Value,
        text: String,
    },
    Text {
        value: String,
    },
    /// Size only: an unknown encoding, or text that may hold a rule's word. The stream has no hex.
    Opaque,
    /// Above the session's message limit.
    TooLarge,
}

/// One partition in a search's progress.
#[derive(Serialize)]
pub struct ProgressPartition {
    pub topic: String,
    pub read: u64,
    pub last_read: Option<Position>,
}

/// Each variant is one SSE event, named by [`LiveFrame::event`].
#[derive(Serialize)]
#[serde(untagged)]
pub enum LiveFrame {
    Opened {
        request_id: String,
        /// `broker.topic.live` or `broker.search.open`: the page believes only its own operation's stream.
        operation_id: &'static str,
        bodies: bool,
        ends_at_ms: u64,
        messages_per_second: u32,
    },
    Message {
        topic: String,
        ledger_id: u64,
        entry_id: u64,
        batch_index: Option<i32>,
        publish_time_ms: u64,
        producer_name: Option<String>,
        key: Option<String>,
        properties: Vec<KeyValue>,
        size: u64,
        body: LiveBody,
        /// Why these bytes are not the message itself: encrypted, or one chunk of it.
        limit: Option<Value>,
    },
    Stats {
        #[serde(flatten)]
        counts: LiveCounts,
        queued: u64,
        received_per_second: u64,
        sent_per_second: u64,
    },
    /// Messages were missed: `QUEUE_FULL` with how many, or `RECONNECTED` on a partition, which
    /// starts again at the latest. The list does not fill the hole; a message can be read by place.
    Gap {
        reason: &'static str,
        topic: Option<String>,
        dropped: u64,
        class: Option<&'static str>,
    },
    /// One entry could not be delivered; reading carries on.
    Skipped {
        topic: String,
        reason: &'static str,
        limit: Option<u64>,
    },
    Heartbeat {
        at_ms: u64,
    },
    /// The last frame. `admin_detail` is always empty here: this app has no address guard to name.
    Closing {
        reason: &'static str,
        class: Option<&'static str>,
        message: Option<String>,
        admin_detail: Option<Value>,
    },
    /// A message a search matched, masked as a live message is, and what it matched on.
    Found {
        evidence: Vec<SearchMatch>,
        message: Box<LiveFrame>,
    },
    /// How far a search has read: positions and counts that are true now, never a share of a whole.
    SearchProgress {
        read: u64,
        not_scanned: u64,
        bytes_read: u64,
        partitions: Vec<ProgressPartition>,
    },
    /// A search's last frame, with the range it covered.
    SearchEnd(Box<SearchReport>),
}

/// One frame as the page's SSE reader takes it: the event name and its one `data:` line.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct Frame {
    pub event: &'static str,
    pub data: String,
}

impl Frame {
    /// What it costs to send, as an SSE body would count it.
    pub fn len(&self) -> usize {
        "event: \ndata: \n\n".len() + self.event.len() + self.data.len()
    }
}

impl LiveFrame {
    pub fn event(&self) -> &'static str {
        match self {
            Self::Opened { .. } => "opened",
            Self::Message { .. } => "message",
            Self::Stats { .. } => "stats",
            Self::Gap { .. } => "gap",
            Self::Skipped { .. } => "skipped",
            Self::Heartbeat { .. } => "heartbeat",
            Self::Closing { .. } => "closing",
            Self::Found { .. } => "found",
            Self::SearchProgress { .. } => "search_progress",
            Self::SearchEnd(_) => "search_end",
        }
    }

    /// JSON has no raw newline, so one `data:` line carries it whole.
    pub fn encode(&self) -> Frame {
        // A frame holds strings, numbers and JSON values, which always serialize.
        let data = serde_json::to_string(self).unwrap_or_else(|_| "{}".to_owned());
        Frame {
            event: self.event(),
            data,
        }
    }

    pub fn skipped(topic: String, refusal: EntryRefusal) -> Self {
        let (reason, limit) = refusal_words(refusal);
        Self::Skipped {
            topic,
            reason,
            limit,
        }
    }

    pub fn closing(end: &LiveEnd) -> Self {
        let (class, message) = match end {
            LiveEnd::ReaderEnded(error) => (Some(state_class(error)), Some(error.to_string())),
            _ => (None, None),
        };
        Self::Closing {
            reason: end.code(),
            class,
            message,
            admin_detail: None,
        }
    }
}

/// How this session shows a message. It does not change: a changed connection ends the session.
#[derive(Debug, Clone)]
pub struct LiveView {
    /// Registered as text in a catalog. This app has no catalog, so text shows as opaque.
    pub text_registered: bool,
    pub rules: Vec<MaskRule>,
    pub max_message_bytes: usize,
}

/// A body as the page may see it: JSON masked (the document, and the text as written), anything
/// else opaque unless it is registered text holding no rule's word.
pub enum Rendered {
    Json(Value, String),
    Opaque,
}

pub fn render_body(bytes: &[u8], rules: &[MaskRule]) -> Rendered {
    let Ok(text) = std::str::from_utf8(bytes) else {
        return Rendered::Opaque;
    };
    match serde_json::from_str::<Value>(text) {
        Ok(value) => {
            let masked = mask_json_text(text, rules);
            // The masked text is JSON whenever the text was: only values become `"***"`.
            let value = serde_json::from_str(&masked).unwrap_or(value);
            Rendered::Json(value, masked)
        }
        Err(_) => Rendered::Opaque,
    }
}

fn body_of(bytes: &[u8], view: &LiveView) -> LiveBody {
    match render_body(bytes, &view.rules) {
        Rendered::Json(value, text) => LiveBody::Json { value, text },
        Rendered::Opaque if view.text_registered => match std::str::from_utf8(bytes) {
            Ok(text) if text_is_clear(text, &view.rules) => LiveBody::Text {
                value: text.to_owned(),
            },
            _ => LiveBody::Opaque,
        },
        Rendered::Opaque => LiveBody::Opaque,
    }
}

/// The only way a message leaves for the page. A message above the limit shows no producer, key
/// or properties either, or they would go round the limit.
pub fn message_frame(message: LiveMessage, view: &LiveView) -> LiveFrame {
    let too_large = message.held_bytes() > view.max_message_bytes;
    let LiveMessage {
        topic,
        ledger_id,
        entry_id,
        batch_index,
        batch_size: _,
        publish_time_ms,
        producer_name,
        key,
        properties,
        bytes,
        opaque,
    } = message;
    let size = bytes.len() as u64;
    let (producer_name, key, properties, body) = if too_large {
        (None, None, Vec::new(), LiveBody::TooLarge)
    } else {
        let body = match &opaque {
            Some(_) => LiveBody::Opaque,
            None => body_of(&bytes, view),
        };
        (
            Some(producer_name),
            key,
            masked_properties(properties, &view.rules),
            body,
        )
    };
    LiveFrame::Message {
        topic,
        ledger_id,
        entry_id,
        batch_index,
        publish_time_ms,
        producer_name,
        key,
        properties,
        size,
        body,
        limit: opaque.map(|opaque| opaque.words()),
    }
}

#[cfg(test)]
mod tests {
    use super::super::queue::Opaque;
    use super::*;
    use serde_json::json;

    fn view() -> LiveView {
        LiveView {
            text_registered: false,
            rules: vec![MaskRule::Exact {
                exact: "password".into(),
            }],
            max_message_bytes: 1024,
        }
    }

    fn message(bytes: &[u8]) -> LiveMessage {
        LiveMessage {
            topic: "persistent://t/n/x-partition-1".into(),
            ledger_id: 7,
            entry_id: 8,
            batch_index: Some(2),
            batch_size: 1,
            publish_time_ms: 99,
            producer_name: "canary-producer".into(),
            key: Some("canary-key".into()),
            properties: vec![
                ("password".into(), "canary-prop".into()),
                ("trace".into(), "t-1".into()),
            ],
            bytes: bytes.to_vec(),
            opaque: None,
        }
    }

    fn json_of(frame: &LiveFrame) -> Value {
        let encoded = frame.encode();
        assert_eq!(encoded.event, frame.event());
        assert!(!encoded.data.contains('\n'), "one data line");
        serde_json::from_str(&encoded.data).unwrap()
    }

    #[test]
    fn a_json_body_and_its_properties_are_masked() {
        // As the sender wrote it: this crate's JSON maps sort their keys, so the text is literal.
        let body = r#"{"password":"canary-body","id":1}"#.to_owned();
        let frame = json_of(&message_frame(message(body.as_bytes()), &view()));
        assert_eq!(frame["body"]["kind"], "json");
        assert_eq!(frame["body"]["value"], json!({"password": "***", "id": 1}));
        assert_eq!(frame["body"]["text"], r#"{"password":"***","id":1}"#);
        assert_eq!(
            frame["properties"][0],
            json!({"key": "password", "value": "***"})
        );
        assert_eq!(
            frame["properties"][1],
            json!({"key": "trace", "value": "t-1"})
        );
        assert_eq!(frame["key"], "canary-key");
        assert_eq!(frame["producer_name"], "canary-producer");
        assert_eq!(frame["size"], body.len());
        assert_eq!(frame["topic"], "persistent://t/n/x-partition-1");
    }

    /// A big number or a float's spelling would not survive the document; the text keeps them.
    #[test]
    fn the_text_keeps_what_the_document_would_round() {
        let body = r#"{"amount":12345678901234567890.10,"password":"canary-body"}"#;
        let frame = json_of(&message_frame(message(body.as_bytes()), &view()));
        let text = frame["body"]["text"].as_str().unwrap();
        assert!(text.contains("12345678901234567890.10"), "{text}");
        assert!(!text.contains("canary-body"), "{text}");
    }

    #[test]
    fn text_shows_only_when_registered_as_text_and_clear_of_rule_words() {
        let registered = LiveView {
            text_registered: true,
            ..view()
        };
        let shown = json_of(&message_frame(message(b"order shipped"), &registered));
        assert_eq!(
            shown["body"],
            json!({"kind": "text", "value": "order shipped"})
        );
        for (bytes, label) in [
            (&b"password=canary-body"[..], "a rule word"),
            (&b"token=canary-body"[..], "a credential word"),
            (&[0xff, 0xfe, 0x01][..], "not text"),
        ] {
            let hidden = json_of(&message_frame(message(bytes), &registered));
            assert_eq!(hidden["body"], json!({"kind": "opaque"}), "{label}");
        }
        let unregistered = json_of(&message_frame(message(b"order shipped"), &view()));
        assert_eq!(unregistered["body"], json!({"kind": "opaque"}));
        assert!(!unregistered.to_string().contains("shipped"));
    }

    #[test]
    fn a_message_above_the_limit_is_only_its_place_and_size() {
        let body = format!("{{\"x\":\"canary-{}\"}}", "a".repeat(2000));
        let frame = json_of(&message_frame(message(body.as_bytes()), &view()));
        assert_eq!(frame["body"], json!({"kind": "too_large"}));
        assert_eq!(frame["size"], body.len());
        assert_eq!(frame["properties"], json!([]));
        assert_eq!(frame["key"], Value::Null);
        assert!(!frame.to_string().contains("canary"));
        let mut big_property = message(b"{}");
        big_property.properties = vec![("trace".into(), "canary".repeat(1000))];
        let frame = json_of(&message_frame(big_property, &view()));
        assert_eq!(
            frame["body"],
            json!({"kind": "too_large"}),
            "properties count"
        );
        let mut big_producer = message(b"{}");
        big_producer.producer_name = "canary".repeat(1000);
        let frame = json_of(&message_frame(big_producer, &view()));
        assert_eq!(
            frame["body"],
            json!({"kind": "too_large"}),
            "the producer counts"
        );
        assert_eq!(frame["producer_name"], Value::Null);
        assert!(!frame.to_string().contains("canary"));
    }

    #[test]
    fn encrypted_bytes_say_why_and_are_never_parsed() {
        let mut held = message(b"{\"id\":\"canary-body\"}");
        held.opaque = Some(Opaque::Encrypted);
        let frame = json_of(&message_frame(held, &view()));
        assert_eq!(frame["body"], json!({"kind": "opaque"}));
        assert_eq!(frame["limit"], json!({"kind": "encrypted"}));
        assert!(!frame.to_string().contains("canary-body"));
    }

    /// The page's closing words read `admin_detail` and `class`: both are always there.
    #[test]
    fn a_closing_frame_names_the_end_and_never_an_address() {
        let end = LiveEnd::ReaderEnded(StateError::Refused(
            "the broker refused the read credential".into(),
        ));
        let frame = json_of(&LiveFrame::closing(&end));
        assert_eq!(frame["reason"], "READER_ENDED");
        assert_eq!(frame["class"], "REFUSED");
        assert_eq!(frame["admin_detail"], Value::Null);
        let plain = json_of(&LiveFrame::closing(&LiveEnd::DurationReached));
        assert_eq!(
            plain,
            json!({"reason": "DURATION_REACHED", "class": null, "message": null, "admin_detail": null})
        );
    }

    #[test]
    fn each_frame_has_the_console_s_event_name() {
        let names: Vec<&str> = [
            LiveFrame::Heartbeat { at_ms: 1 },
            LiveFrame::Gap {
                reason: "QUEUE_FULL",
                topic: None,
                dropped: 2,
                class: None,
            },
            LiveFrame::skipped("t".into(), EntryRefusal::UnknownCodec),
            LiveFrame::closing(&LiveEnd::SlowClient),
            LiveFrame::SearchProgress {
                read: 0,
                not_scanned: 0,
                bytes_read: 0,
                partitions: Vec::new(),
            },
        ]
        .iter()
        .map(LiveFrame::event)
        .collect();
        assert_eq!(
            names,
            ["heartbeat", "gap", "skipped", "closing", "search_progress"]
        );
    }
}
