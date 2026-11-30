//! The Broker's messages view: one stored entry of a topic opened in this
//! session, read through Admin REST. Nothing here consumes, acknowledges,
//! creates a subscription or moves a cursor, and nothing read is kept: the
//! answer goes to the page that asked and lives there only.
//!
//! Three reads, all GET and all loading (Invariant 9: only for a topic opened
//! in this session, or a partition of a partitioned topic opened in it):
//! - `examine`: `examinemessage`, the Nth message from either end;
//! - `ledger_entry`: `ledger/{l}/entry/{e}`;
//! - `peek`: the Nth message a subscription has not acknowledged. Pulsar's own
//!   peek (`subscription/{s}/position/{n}`) creates a missing durable
//!   subscription even when the namespace forbids it (Phase 0 P0-7), so it is
//!   never called. The position is worked out from `internalStats` (the
//!   cursor's mark-delete position and its individually deleted ranges) and
//!   the entry read by ledger and entry id: no request names a subscription.
//!
//! Exact numbers (phase0/exact-number-ipc.md, Rule 1): the request comes as
//! JSON text and the answer goes back as JSON text. A body is text, shown as
//! the producer wrote it; a long id in it keeps every digit.

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{admin_for_connection, full_topic_name};
use crate::broker::adapters::pulsar::batch_frame::parse_batch;
use crate::broker::connection_extras::{self, MaskRule};
use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::ports::{BrokerAdmin, EntryResponse, TopicRef};
use crate::broker::topic_session::{not_opened_error, TopicSessionRegistry};

pub const VIEW_NOTICE: &str = "This is a limited view, not a complete history: deleted messages cannot be seen and retention decides what remains.";
/// A batch shows at most this many of its messages.
pub const MAX_BATCH_MESSAGES: u32 = 1000;
/// A partitioned topic lists at most this many partitions to choose from.
pub const MAX_LISTED_PARTITIONS: u64 = 100;

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ViewFrom {
    Earliest,
    Latest,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ViewRead {
    Examine { from: ViewFrom, position: u32 },
    LedgerEntry { ledger_id: u64, entry_id: u64 },
    Peek { subscription: String, position: u32 },
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ViewInput {
    pub connection_id: String,
    pub session_id: String,
    pub tenant: String,
    pub namespace: String,
    pub topic: String,
    pub persistent: bool,
    pub read: ViewRead,
    /// An opaque body shows its size; its hex only when asked for.
    #[serde(default)]
    pub reveal_opaque: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KeyValue {
    pub key: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BodyAnswer {
    /// JSON as the producer wrote it, with masked values as `"***"`.
    Json {
        text: String,
    },
    /// Not JSON. `withheld`: text holding a masking-rule or credential word,
    /// whose hex is never given.
    Opaque {
        size: u64,
        hex: Option<String>,
        withheld: bool,
    },
    Absent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct MessageAnswer {
    pub index: u32,
    pub key: Option<String>,
    pub properties: Vec<KeyValue>,
    pub size: u64,
    pub sha256: String,
    pub body: BodyAnswer,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EntryAnswer {
    pub entry_id: Option<String>,
    pub publish_time: Option<String>,
    pub producer_name: Option<String>,
    pub properties: Vec<KeyValue>,
    pub messages: Vec<MessageAnswer>,
    /// Empty only when this is the whole entry; each says how it falls short.
    pub limits: Vec<serde_json::Value>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ViewAnswer {
    pub limited: bool,
    pub notice: &'static str,
    /// `ENTRY`, `EXPAND_BY_PARTITION`, `NO_SUCH_SUBSCRIPTION`, `NOT_FOUND` or `UNSUPPORTED`.
    pub result: &'static str,
    pub entry: Option<EntryAnswer>,
    pub partitions: Vec<String>,
    pub partitions_total: Option<u64>,
    pub subscription: Option<String>,
    pub reason: Option<&'static str>,
}

impl ViewAnswer {
    fn empty(result: &'static str) -> Self {
        Self {
            limited: true,
            notice: VIEW_NOTICE,
            result,
            entry: None,
            partitions: Vec::new(),
            partitions_total: None,
            subscription: None,
            reason: None,
        }
    }

    fn unsupported(reason: &'static str) -> Self {
        Self {
            reason: Some(reason),
            ..Self::empty("UNSUPPORTED")
        }
    }
}

fn refused(message: impl Into<String>) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::ReadOnlyBlocked,
        message: message.into(),
        retryable: false,
    }
}

fn malformed(message: &str) -> BrokerError {
    BrokerError {
        code: BrokerErrorCode::MalformedResponse,
        message: message.to_string(),
        retryable: false,
    }
}

/// `X-partition-N`'s parent `X`, if the name is a partition's.
pub(crate) fn partition_parent(full_name: &str) -> Option<&str> {
    let (parent, index) = full_name.rsplit_once("-partition-")?;
    (!index.is_empty() && index.bytes().all(|b| b.is_ascii_digit())).then_some(parent)
}

/// Invariant 9: the topic itself was opened in this session, or it is a
/// partition of a partitioned topic that was. Answers whether the opened
/// topic is a partitioned parent.
pub(crate) fn opened_gate(
    registry: &TopicSessionRegistry,
    session_id: &str,
    connection_id: &str,
    config_version: i64,
    full_name: &str,
) -> Result<bool, BrokerError> {
    if let Some(partitioned) =
        registry.opened_partitioned(session_id, connection_id, config_version, full_name)
    {
        return Ok(partitioned);
    }
    let parent_opened = partition_parent(full_name).is_some_and(|parent| {
        registry.opened_partitioned(session_id, connection_id, config_version, parent) == Some(true)
    });
    if parent_opened {
        Ok(false)
    } else {
        Err(not_opened_error(full_name))
    }
}

/// Reads one entry for an opened topic. `rules` are the connection's masking
/// rules; `reveal_opaque` asks for an opaque body's hex.
pub async fn view_with(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
    partitioned_parent: bool,
    read: &ViewRead,
    rules: &[MaskRule],
    reveal_opaque: bool,
) -> Result<ViewAnswer, BrokerError> {
    if !topic.persistent {
        return Ok(ViewAnswer::unsupported(
            "non-persistent topics store no messages",
        ));
    }
    if matches!(
        read,
        ViewRead::Examine { position: 0, .. } | ViewRead::Peek { position: 0, .. }
    ) {
        return Err(refused("message positions start at 1"));
    }
    if partitioned_parent {
        return expand_by_partition(admin, topic).await;
    }
    let response = match read {
        ViewRead::Examine { from, position } => {
            if *position > crate::broker::observe::EXAMINE_MAX_POSITION {
                return Err(refused(format!(
                    "a position is at most {}",
                    crate::broker::observe::EXAMINE_MAX_POSITION
                )));
            }
            let response = admin
                .examine_message(topic, *from == ViewFrom::Latest, *position)
                .await?;
            // The broker's answer to examining a topic with nothing in it.
            if response.status == 412 {
                return Ok(ViewAnswer::empty("NOT_FOUND"));
            }
            response
        }
        ViewRead::LedgerEntry {
            ledger_id,
            entry_id,
        } => admin.get_ledger_entry(topic, *ledger_id, *entry_id).await?,
        ViewRead::Peek {
            subscription,
            position,
        } => {
            if *position > crate::broker::observe::EXAMINE_MAX_POSITION {
                return Err(refused(format!(
                    "a position is at most {}",
                    crate::broker::observe::EXAMINE_MAX_POSITION
                )));
            }
            let stats = admin.get_topic_internal_stats(topic).await?;
            match unacknowledged_position(&stats, subscription, *position)? {
                Unacknowledged::NoSuchSubscription => {
                    return Ok(ViewAnswer {
                        subscription: Some(subscription.clone()),
                        ..ViewAnswer::empty("NO_SUCH_SUBSCRIPTION")
                    })
                }
                Unacknowledged::NotThatMany => return Ok(ViewAnswer::empty("NOT_FOUND")),
                Unacknowledged::At(ledger, entry) => {
                    let response = admin.get_ledger_entry(topic, ledger, entry).await?;
                    if response.status == 200
                        && message_id(&response) != Some(format!("{ledger}:{entry}"))
                    {
                        return Err(malformed(
                            "the broker answered a different entry than the one asked for",
                        ));
                    }
                    response
                }
            }
        }
    };
    match response.status {
        200 => Ok(ViewAnswer {
            entry: Some(entry_answer(&response, rules, reveal_opaque)?),
            ..ViewAnswer::empty("ENTRY")
        }),
        204 | 404 => Ok(ViewAnswer::empty("NOT_FOUND")),
        405 => Ok(ViewAnswer::unsupported(
            "the broker does not allow this read here",
        )),
        // Anything else is not "nothing there": say it, never show an empty result.
        status => Err(malformed(&format!(
            "the broker answered this read with HTTP {status}, which is not a message or \"nothing there\""
        ))),
    }
}

async fn expand_by_partition(
    admin: &dyn BrokerAdmin,
    topic: &TopicRef,
) -> Result<ViewAnswer, BrokerError> {
    let metadata = admin.get_topic_partition_metadata(topic).await?;
    let total = metadata
        .get("partitions")
        .and_then(serde_json::Value::as_u64)
        .ok_or_else(|| malformed("the partition count is missing"))?;
    let full = full_topic_name(topic);
    Ok(ViewAnswer {
        partitions: (0..total.min(MAX_LISTED_PARTITIONS))
            .map(|index| format!("{full}-partition-{index}"))
            .collect(),
        partitions_total: Some(total),
        ..ViewAnswer::empty("EXPAND_BY_PARTITION")
    })
}

#[derive(Debug, PartialEq, Eq)]
enum Unacknowledged {
    NoSuchSubscription,
    NotThatMany,
    At(u64, u64),
}

fn position(text: &str) -> Option<(u64, i64)> {
    let (ledger, entry) = text.split_once(':')?;
    Some((ledger.trim().parse().ok()?, entry.trim().parse().ok()?))
}

/// `[(3:1..3:4], (3:7..3:9]]`: each range is open at its start, closed at its end.
/// `(ledger, entry)` bounds of one deleted range: open at its start, closed at its end.
type DeletedRange = ((u64, i64), (u64, i64));

fn deleted_ranges(text: &str) -> Option<Vec<DeletedRange>> {
    let inner = text.trim().strip_prefix('[')?.strip_suffix(']')?;
    inner
        .split(']')
        .map(str::trim)
        .map(|part| part.trim_start_matches(',').trim())
        .filter(|part| !part.is_empty())
        .map(|part| {
            let (low, high) = part.strip_prefix('(')?.split_once("..")?;
            Some((position(low)?, position(high)?))
        })
        .collect()
}

/// The `position`th entry (from 1) a cursor has not acknowledged, from the
/// topic's `internalStats` alone. A partly acknowledged batch counts as one
/// entry (V10b): acknowledgement state is kept per entry here.
fn unacknowledged_position(
    stats: &serde_json::Value,
    subscription: &str,
    position_wanted: u32,
) -> Result<Unacknowledged, BrokerError> {
    let unreadable = || malformed("the topic's internal stats are unreadable");
    let Some(cursor) = stats
        .get("cursors")
        .and_then(|cursors| cursors.get(subscription))
    else {
        return Ok(Unacknowledged::NoSuchSubscription);
    };
    let mark_delete = cursor
        .get("markDeletePosition")
        .and_then(serde_json::Value::as_str)
        .and_then(position)
        .ok_or_else(unreadable)?;
    let deleted = deleted_ranges(
        cursor
            .get("individuallyDeletedMessages")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("[]"),
    )
    .ok_or_else(unreadable)?;
    let last = stats
        .get("lastConfirmedEntry")
        .and_then(serde_json::Value::as_str)
        .and_then(position)
        .ok_or_else(unreadable)?;
    let ledgers = stats
        .get("ledgers")
        .and_then(serde_json::Value::as_array)
        .ok_or_else(unreadable)?;
    let acknowledged = |at: (u64, i64)| {
        at <= mark_delete || deleted.iter().any(|(low, high)| *low < at && at <= *high)
    };
    let mut left = position_wanted;
    for ledger in ledgers {
        let id = ledger
            .get("ledgerId")
            .and_then(serde_json::Value::as_u64)
            .ok_or_else(unreadable)?;
        let end = if id == last.0 {
            last.1
        } else {
            ledger
                .get("entries")
                .and_then(serde_json::Value::as_i64)
                .ok_or_else(unreadable)?
                - 1
        };
        if id > last.0 {
            break;
        }
        // Whole acknowledged ledgers are passed without counting their entries.
        let mut entry = if id == mark_delete.0 {
            mark_delete.1 + 1
        } else if id < mark_delete.0 {
            end + 1
        } else {
            0
        };
        while entry <= end {
            // An individually acknowledged range is passed in one step, so the walk is bounded by the position
            // asked for (capped like examine) plus the number of ranges, never by the backlog's size.
            if let Some((_, high)) = deleted.iter().find(|(low, high)| *low < (id, entry) && (id, entry) <= *high) {
                entry = if high.0 == id { high.1 + 1 } else { end + 1 };
                continue;
            }
            if !acknowledged((id, entry)) {
                left -= 1;
                if left == 0 {
                    return Ok(Unacknowledged::At(id, entry as u64));
                }
            }
            entry += 1;
        }
    }
    Ok(Unacknowledged::NotThatMany)
}

fn header<'a>(response: &'a EntryResponse, name: &str) -> Option<&'a str> {
    response
        .headers
        .iter()
        .find(|(key, _)| key.eq_ignore_ascii_case(name))
        .map(|(_, value)| value.as_str())
}

fn message_id(response: &EntryResponse) -> Option<String> {
    header(response, "X-Pulsar-Message-ID").map(str::to_string)
}

fn number(response: &EntryResponse, name: &str) -> Result<Option<u64>, BrokerError> {
    header(response, name)
        .map(|value| {
            value
                .trim()
                .parse::<u64>()
                .map_err(|_| malformed("a numeric header is not a number"))
        })
        .transpose()
}

/// `X-Pulsar-PROPERTY` is a JSON object on 4.2.4; a per-key
/// `X-Pulsar-PROPERTY-<key>` form is accepted as well.
fn entry_properties(response: &EntryResponse) -> Result<Vec<(String, String)>, BrokerError> {
    let mut properties = Vec::new();
    for (name, value) in &response.headers {
        let name = name.to_ascii_lowercase();
        if name == "x-pulsar-property" {
            let object = serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(value)
                .map_err(|_| malformed("the properties header is not a JSON object"))?;
            for (key, value) in object {
                let value = value
                    .as_str()
                    .map_or_else(|| value.to_string(), str::to_string);
                properties.push((key, value));
            }
        } else if let Some(key) = name.strip_prefix("x-pulsar-property-") {
            properties.push((key.to_string(), value.clone()));
        }
    }
    Ok(properties)
}

/// A key set as bytes is stored base64: text comes back as the text it was;
/// bytes that are not text stay base64, the only way to show them.
pub(crate) fn shown_key(key: &str, base64_encoded: bool) -> String {
    use base64::Engine as _;
    base64_encoded
        .then(|| base64::engine::general_purpose::STANDARD.decode(key).ok())
        .flatten()
        .and_then(|bytes| String::from_utf8(bytes).ok())
        .unwrap_or_else(|| key.to_string())
}

pub const MASKED: &str = "***";
/// Words that mark a credential whatever the rules say.
const CREDENTIAL_WORDS: &[&str] = &["token", "secret", "password", "apikey", "api_key"];

fn masks(rules: &[MaskRule], key: &str) -> bool {
    rules.iter().any(|rule| rule.matches(key))
}

pub(crate) fn masked_properties(properties: Vec<(String, String)>, rules: &[MaskRule]) -> Vec<KeyValue> {
    properties
        .into_iter()
        .map(|(key, value)| KeyValue {
            value: if masks(rules, &key) {
                MASKED.to_string()
            } else {
                value
            },
            key,
        })
        .collect()
}

fn string_end(text: &[u8], start: usize) -> usize {
    let mut at = start + 1;
    while at < text.len() && text[at] != b'"' {
        at += if text[at] == b'\\' { 2 } else { 1 };
    }
    (at + 1).min(text.len())
}

fn value_end(text: &[u8], start: usize) -> usize {
    let mut at = start;
    let mut depth = 0_usize;
    while at < text.len() {
        match text[at] {
            b'"' => at = string_end(text, at),
            b'{' | b'[' => {
                depth += 1;
                at += 1;
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
                at += 1;
            }
            _ if depth > 0 => at += 1,
            _ => {
                while at < text.len() && !b",}] \t\r\n".contains(&text[at]) {
                    at += 1;
                }
                return at;
            }
        }
        if depth == 0 {
            return at;
        }
    }
    at
}

/// Masks the values of matching keys in valid JSON text, leaving every other
/// byte as written: a long number keeps its digits, a spelling stays.
pub(crate) fn mask_json_text(text: &str, rules: &[MaskRule]) -> String {
    if rules.is_empty() {
        return text.to_string();
    }
    let bytes = text.as_bytes();
    let mut masked = String::with_capacity(text.len());
    let mut in_object = Vec::new();
    let mut key_next = false;
    let mut copied = 0;
    let mut at = 0;
    while at < bytes.len() {
        match bytes[at] {
            b'{' | b'[' => {
                key_next = bytes[at] == b'{';
                in_object.push(key_next);
            }
            b'}' | b']' => {
                in_object.pop();
            }
            b',' => key_next = in_object.last() == Some(&true),
            b'"' if key_next => {
                let end = string_end(bytes, at);
                let key: Option<String> = serde_json::from_str(&text[at..end]).ok();
                key_next = false;
                at = end;
                if key.is_some_and(|key| masks(rules, &key)) {
                    while at < bytes.len() && bytes[at] != b':' {
                        at += 1;
                    }
                    at += 1;
                    while at < bytes.len() && bytes[at].is_ascii_whitespace() {
                        at += 1;
                    }
                    masked.push_str(&text[copied..at]);
                    masked.push('"');
                    masked.push_str(MASKED);
                    masked.push('"');
                    at = value_end(bytes, at);
                    copied = at;
                }
                continue;
            }
            b'"' => {
                at = string_end(bytes, at);
                continue;
            }
            _ => {}
        }
        at += 1;
    }
    masked.push_str(&text[copied..]);
    masked
}

/// Text has no keys to mask, so it shows only if no rule's word and no
/// credential word is anywhere in it.
pub(crate) fn text_is_clear(text: &str, rules: &[MaskRule]) -> bool {
    let text = text.to_ascii_lowercase();
    let has = |word: &str| text.contains(&word.to_ascii_lowercase());
    !CREDENTIAL_WORDS.iter().any(|word| has(word))
        && !rules.iter().any(|rule| match rule {
            MaskRule::Exact { exact } => has(exact),
            MaskRule::Contains { contains } => has(contains),
        })
}

fn body_answer(bytes: &[u8], rules: &[MaskRule], reveal_opaque: bool) -> BodyAnswer {
    if let Ok(text) = std::str::from_utf8(bytes) {
        if serde_json::from_str::<serde::de::IgnoredAny>(text).is_ok() {
            return BodyAnswer::Json {
                text: mask_json_text(text, rules),
            };
        }
    }
    let withheld = std::str::from_utf8(bytes).is_ok_and(|text| !text_is_clear(text, rules));
    BodyAnswer::Opaque {
        size: bytes.len() as u64,
        hex: (reveal_opaque && !withheld)
            .then(|| bytes.iter().map(|byte| format!("{byte:02x}")).collect()),
        withheld,
    }
}

fn message(
    index: u32,
    key: Option<String>,
    bytes: &[u8],
    rules: &[MaskRule],
    reveal: bool,
) -> MessageAnswer {
    MessageAnswer {
        index,
        key,
        properties: Vec::new(),
        size: bytes.len() as u64,
        sha256: hex_digest(bytes),
        body: body_answer(bytes, rules, reveal),
    }
}

fn hex_digest(bytes: &[u8]) -> String {
    Sha256::digest(bytes)
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect()
}

/// One entry as the messages view shows it: decoded, split into its batch,
/// masked. An entry this view cannot decode says why, never shows nothing.
fn entry_answer(
    response: &EntryResponse,
    rules: &[MaskRule],
    reveal_opaque: bool,
) -> Result<EntryAnswer, BrokerError> {
    let mut answer = EntryAnswer {
        entry_id: message_id(response),
        publish_time: header(response, "X-Pulsar-publish-time").map(str::to_string),
        producer_name: header(response, "X-Pulsar-producer-name").map(str::to_string),
        properties: masked_properties(entry_properties(response)?, rules),
        messages: Vec::new(),
        limits: Vec::new(),
    };
    if let Some(limit) = response.capped {
        answer
            .limits
            .push(serde_json::json!({ "kind": "response_capped", "limit": limit }));
        return Ok(answer);
    }
    let body = response.body.as_slice();
    let key = header(response, "X-Pulsar-partition-key").map(|key| {
        let b64 = header(response, "X-Pulsar-partition-key-b64-encoded")
            .is_some_and(|flag| flag.eq_ignore_ascii_case("true"));
        shown_key(key, b64)
    });
    if header(response, "X-Pulsar-Is-Encrypted")
        .is_some_and(|flag| flag.eq_ignore_ascii_case("true"))
    {
        answer
            .limits
            .push(serde_json::json!({ "kind": "encrypted" }));
        answer
            .messages
            .push(message(0, key, body, rules, reveal_opaque));
        return Ok(answer);
    }
    let chunks = number(response, "X-Pulsar-num-chunks-from-msg")?.unwrap_or(1);
    if chunks > 1 {
        let chunk_id = number(response, "X-Pulsar-chunk-id")?;
        answer
            .limits
            .push(serde_json::json!({ "kind": "chunk", "chunk_id": chunk_id, "chunks": chunks }));
        answer
            .messages
            .push(message(0, key, body, rules, reveal_opaque));
        return Ok(answer);
    }
    // 4.2.4 decodes an entry before answering and still names the stored
    // codec: a body of exactly the declared size is that decoded form.
    // shortcut: a body still compressed (another broker version) is shown opaque with a note, not decoded here; decode it when such a broker is in use.
    let codec = header(response, "X-Pulsar-compression")
        .filter(|codec| !codec.eq_ignore_ascii_case("NONE"));
    let declared = number(response, "X-Pulsar-uncompressed-size")?;
    if codec.is_some() && declared != Some(body.len() as u64) {
        answer
            .limits
            .push(serde_json::json!({ "kind": "unknown_compression" }));
        answer
            .messages
            .push(message(0, key, body, rules, reveal_opaque));
        return Ok(answer);
    }
    let total = u32::try_from(number(response, "X-Pulsar-num-batch-message")?.unwrap_or(0))
        .map_err(|_| malformed("the batch count is out of range"))?;
    // A count of one does not prove a frame: some producers set it on a plain message.
    let framed = match total {
        0 => None,
        1 => parse_batch(body, 1).ok(),
        _ => Some(
            parse_batch(body, total)
                .map_err(|error| malformed(&format!("the batch does not decode: {error}")))?,
        ),
    };
    let Some(members) = framed else {
        answer
            .messages
            .push(message(0, key, body, rules, reveal_opaque));
        return Ok(answer);
    };
    let shown = total.min(MAX_BATCH_MESSAGES);
    for member in members.into_iter().take(shown as usize) {
        let member_key = member
            .partition_key
            .as_deref()
            .map(|key| shown_key(key, member.partition_key_b64));
        let mut one = message(
            member.index,
            member_key,
            &member.payload,
            rules,
            reveal_opaque,
        );
        one.properties = masked_properties(member.properties, rules);
        if member.absent {
            one.body = BodyAnswer::Absent;
        }
        answer.messages.push(one);
    }
    if shown < total {
        answer
            .limits
            .push(serde_json::json!({ "kind": "batch_capped", "shown": shown, "total": total }));
    }
    Ok(answer)
}

/// `bodyText` is a `ViewInput` as JSON text; the answer is a `ViewAnswer` as
/// JSON text (Rule 1). Refused before any request when the topic was not
/// opened in this session or the connection is archived.
#[tauri::command]
pub async fn broker_view_messages(body_text: String) -> Result<String, super::CommandError> {
    let input: ViewInput = serde_json::from_str(&body_text)
        .map_err(|e| format!("the view request is not valid: {e}"))?;
    let (row, admin) = admin_for_connection(&input.connection_id)?;
    let extras = {
        let conn = crate::db::open_product_db_shared()?;
        connection_extras::get(&conn, &row.id)?
    };
    // An archived connection was already refused by admin_for_connection (load_row).
    let topic = TopicRef {
        tenant: input.tenant,
        namespace: input.namespace,
        topic: input.topic,
        persistent: input.persistent,
    };
    let partitioned = opened_gate(
        TopicSessionRegistry::global(),
        &input.session_id,
        &row.id,
        row.config_version,
        &full_topic_name(&topic),
    )?;
    let answer = view_with(
        &admin,
        &topic,
        partitioned,
        &input.read,
        &extras.mask_rules,
        input.reveal_opaque,
    )
    .await?;
    Ok(serde_json::to_string(&answer).map_err(|e| e.to_string())?)
}

#[cfg(test)]
#[path = "messages_tests.rs"]
mod tests;
