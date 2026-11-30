//! 「讯息去向」: where one send went, step by step, ending at the dead-letter topic:
//! 发出前检查 → Broker 收下（ACK + messageId）→ 每个订阅 → 失败区（DLQ）.
//!
//! Each step says only what Penguin read, and from where: `verified` (with its source and time),
//! `unconfirmed` (with why) or `notApplicable`. A later step never borrows an earlier one's proof: a receipt alone
//! leaves the subscriptions and the dead-letter topic 未确认. Nothing here reads a consumer's logs or claims what a
//! consumer did beyond Pulsar's own cursors.
//!
//! Nothing here sends, resends or decides. 核对 of an UNKNOWN looks for the send's own producer among the topic's
//! newest entries and writes only what it found (`verified_json`); the row stays UNKNOWN and its decision stays the
//! person's. A look in the dead-letter topics writes only `dead_letter_json`. An idle topic is never opened here:
//! the owner opens it in Penguin. The UI command and the MCP tool are the same function (`commands::send_journey`).

use std::future::Future;

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

use crate::broker::commands::EntryAnswer;
use crate::broker::envelope::BrokerError;
use crate::broker::queue::{parse_message_id, ProgressReason, ProgressState, SubscriptionProgressDto};
use crate::broker::send_ledger::SendLedgerRow;

/// At most this many dead-letter topics are looked in for one send.
pub const MAX_DEAD_LETTER_TOPICS: usize = 3;
/// At most this many entries (one GET each) one look in the dead-letter topics reads.
pub const MAX_DEAD_LETTER_READS: u32 = 200;
/// At most this many of the topic's newest entries (one GET each) a 核对 of an UNKNOWN reads, newest first, within
/// `VERIFY_BUDGET`; the answer says how many it read.
pub const MAX_VERIFY_READS: u32 = 1000;
pub const VERIFY_BUDGET: std::time::Duration = std::time::Duration::from_secs(20);
/// Other namespaces of the tenant listed for a dead-letter topic at most, and for how long together.
pub const MAX_DEAD_LETTER_NAMESPACES: usize = 20;
pub const DEAD_LETTER_LIST_BUDGET: std::time::Duration = std::time::Duration::from_secs(10);
/// The property a Pulsar client's dead-letter producer names the original message by.
pub const ORIGIN_MESSAGE_ID: &str = "ORIGIN_MESSAGE_ID";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StepName {
    Check,
    BrokerAck,
    Subscriptions,
    DeadLetter,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum StepState {
    Verified,
    Unconfirmed,
    NotApplicable,
}

/// One subscription under the subscriptions step.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Part {
    pub name: String,
    pub state: StepState,
    pub reason: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub ahead_estimate: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Step {
    pub step: StepName,
    pub state: StepState,
    /// What was found or why not, as a code the pages put in words.
    pub reason: &'static str,
    /// Where the evidence came from: `ledger`, `pulsarCursors` or `deadLetterScan`.
    pub source: &'static str,
    /// When it was read or happened (epoch ms), and the same in Malaysia time.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub at_text: Option<String>,
    #[serde(skip_serializing_if = "Value::is_null")]
    pub facts: Value,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub parts: Vec<Part>,
}

/// What a read-only 核对 of an UNKNOWN found among the topic's newest entries.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyRecord {
    pub found: bool,
    pub message_id: Option<String>,
    pub partition: Option<i64>,
    pub read: u32,
    pub complete: bool,
    pub at: i64,
}

/// What the last look in the dead-letter topics found: how many copies of this send, out of how many entries read.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeadLetterRecord {
    pub topics: Vec<String>,
    pub read: u32,
    pub complete: bool,
    pub matched: u32,
    pub at: i64,
    /// `deadLetterNotLoaded` (idle: the owner opens it first) or a read error; nothing was concluded.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// The subscriptions' read for the journey.
#[derive(Debug, Clone, PartialEq)]
pub enum SubsRead {
    /// No message id to look for.
    NoMessage,
    /// Not read, and why (`topicNotLoaded`, `topicNotFound`, `readFailed`, `connectionUnavailable`).
    NotRead(&'static str),
    Read { subscriptions: Vec<SubscriptionProgressDto>, reason: Option<ProgressReason>, at: i64 },
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct JourneyAsk {
    pub request_id: String,
    /// The topic session to read in (the page's); none: one of the call's own, ended with it.
    #[serde(default)]
    pub session_id: Option<String>,
    /// 核对: an UNKNOWN is looked for among the topic's newest entries; any other send's steps are read again.
    #[serde(default)]
    pub verify: bool,
    /// 查失败区: look for this send in its dead-letter topics (only those already loaded, or opened by the owner).
    #[serde(default)]
    pub find_in_dead_letter: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Journey {
    pub request_id: String,
    pub connection_id: String,
    pub topic: String,
    pub state: String,
    pub resolution: Option<String>,
    pub message_id: Option<String>,
    pub partition: Option<i64>,
    pub partition_recorded: bool,
    pub steps: Vec<Step>,
    pub dead_letter_topics: Vec<String>,
    /// What a person may do here, all read only: `verify`, `findInDeadLetter`, `openDeadLetter`.
    pub actions: Vec<&'static str>,
    pub read_at: i64,
    pub read_at_text: Option<String>,
    pub elapsed_ms: u64,
    pub note: &'static str,
}

pub const NOTE: &str = "Each step says only what Penguin read: verified (with its source and time in MYT), unconfirmed (reason says why) or notApplicable. The journey ends at the dead-letter topic; no consumer log is read. Nothing here sends, resends or decides an UNKNOWN: verify and findInDeadLetter only read, and an idle topic is never opened (the owner opens it in Penguin).";

/// Malaysia time (UTC+8), as every Penguin page shows it.
pub fn myt(ms: i64) -> Option<String> {
    let at = chrono::DateTime::from_timestamp_millis(ms)?;
    Some(at.with_timezone(&chrono::FixedOffset::east_opt(8 * 3600)?).format("%Y-%m-%d %H:%M:%S MYT").to_string())
}

fn step(name: StepName, state: StepState, reason: &'static str, source: &'static str, at: Option<i64>, facts: Value) -> Step {
    Step { step: name, state, reason, source, at, at_text: at.and_then(myt), facts, parts: Vec::new() }
}

/// The message the later steps follow: the receipt's, or the one a 核对 found for an UNKNOWN.
pub fn message_of(row: &SendLedgerRow, verified: Option<&VerifyRecord>) -> Option<(String, Option<i64>)> {
    match row.state.as_str() {
        "ACKED" => row.message_id.clone().map(|id| (id, row.partition)),
        "UNKNOWN" => verified.filter(|v| v.found).and_then(|v| v.message_id.clone().map(|id| (id, v.partition))),
        _ => None,
    }
}

/// The buttons, all read only. A sent message: 核对, 查失败区, 打开失败区. An UNKNOWN: 核对 alone, nothing that sends.
pub fn actions(row: &SendLedgerRow) -> Vec<&'static str> {
    match row.state.as_str() {
        "ACKED" => vec!["verify", "findInDeadLetter", "openDeadLetter"],
        "UNKNOWN" => vec!["verify"],
        _ => Vec::new(),
    }
}

fn check_step(row: &SendLedgerRow) -> Step {
    let Some(check) = &row.check else {
        // Sent before Penguin's check existed, or from a path that kept none.
        return step(StepName::Check, StepState::NotApplicable, "noCheckRecord", "ledger", None, Value::Null);
    };
    let findings: u32 = check.rules.iter().map(|rule| rule.count).sum();
    let reason = if check.rules.is_empty() { "clean" } else if check.as_is { "sentAsIs" } else { "warned" };
    step(StepName::Check, StepState::Verified, reason, "ledger", Some(row.created_at), json!({ "findings": findings }))
}

fn id_facts(id: &str, partition: Option<i64>, recorded: bool) -> Value {
    let at = parse_message_id(id).map(|(p, _)| p);
    json!({
        "messageId": id,
        "ledger": at.map(|p| p.ledger_id),
        "entry": at.map(|p| p.entry_id),
        "partition": partition,
        "partitionRecorded": recorded || partition.is_some(),
    })
}

fn ack_step(row: &SendLedgerRow, verified: Option<&VerifyRecord>) -> Step {
    let name = StepName::BrokerAck;
    match row.state.as_str() {
        "ACKED" => match &row.message_id {
            Some(id) => step(name, StepState::Verified, "acked", "ledger", Some(row.updated_at), id_facts(id, row.partition, row.partition_recorded)),
            None => step(name, StepState::Unconfirmed, "noMessageId", "ledger", None, Value::Null),
        },
        "UNKNOWN" => match verified {
            Some(v) if v.found => {
                let mut facts = id_facts(v.message_id.as_deref().unwrap_or_default(), v.partition, true);
                // The person said it never went, and Penguin found it: both stay, side by side.
                facts["conflict"] = json!(row.resolution.as_deref() == Some("ABANDONED"));
                step(name, StepState::Verified, "foundByVerify", "verifyScan", Some(v.at), facts)
            }
            Some(v) => step(name, StepState::Unconfirmed, "verifyNotFound", "verifyScan", Some(v.at), json!({ "read": v.read, "complete": v.complete })),
            None => step(name, StepState::Unconfirmed, "outcomeUnknown", "ledger", None, Value::Null),
        },
        "SENDING" => step(name, StepState::Unconfirmed, "sending", "ledger", None, Value::Null),
        _ => step(name, StepState::NotApplicable, "notSent", "ledger", None, Value::Null),
    }
}

/// Why a later step has nothing to follow, when it has not.
fn no_message(row: &SendLedgerRow, name: StepName, message: bool) -> Option<Step> {
    if row.state != "ACKED" && row.state != "UNKNOWN" && row.state != "SENDING" {
        return Some(step(name, StepState::NotApplicable, "notSent", "ledger", None, Value::Null));
    }
    if !row.topic.starts_with("persistent://") {
        return Some(step(name, StepState::NotApplicable, "nonPersistent", "ledger", None, Value::Null));
    }
    (!message).then(|| step(name, StepState::Unconfirmed, "noMessageId", "ledger", None, Value::Null))
}

fn progress_reason(reason: ProgressReason) -> &'static str {
    match reason {
        ProgressReason::BadMessageId => "badMessageId",
        ProgressReason::PartitionUnknown => "partitionUnknown",
        ProgressReason::CursorsUnread => "cursorsUnread",
        ProgressReason::LedgerTrimmed => "ledgerTrimmed",
        ProgressReason::NotInPartition => "notInPartition",
        ProgressReason::NoCursor => "noCursor",
        ProgressReason::NoBaseline => "noBaseline",
    }
}

fn part_of(sub: &SubscriptionProgressDto) -> Part {
    let (state, reason) = match sub.state {
        ProgressState::Read => (StepState::Verified, "read"),
        ProgressState::Delivered => (StepState::Verified, "delivered"),
        ProgressState::Waiting => (StepState::Verified, "waiting"),
        // At or past it with nothing to show a consumer had it: skipped, cleared, reset and expired move it too.
        ProgressState::Passed => (StepState::Unconfirmed, "passed"),
        ProgressState::Unknown => (StepState::Unconfirmed, sub.reason.map_or("unknown", progress_reason)),
    };
    Part { name: sub.subscription.clone(), state, reason: reason.to_owned(), ahead_estimate: sub.ahead_estimate }
}

fn subscriptions_step(row: &SendLedgerRow, message: bool, subs: &SubsRead) -> Step {
    let name = StepName::Subscriptions;
    if let Some(step) = no_message(row, name, message) {
        return step;
    }
    let (subscriptions, reason, at) = match subs {
        SubsRead::NoMessage => return step(name, StepState::Unconfirmed, "noMessageId", "ledger", None, Value::Null),
        SubsRead::NotRead(why) => return step(name, StepState::Unconfirmed, why, "pulsarCursors", None, Value::Null),
        SubsRead::Read { subscriptions, reason, at } => (subscriptions, reason, *at),
    };
    let parts: Vec<Part> = subscriptions.iter().map(part_of).collect();
    let count = |state: StepState| parts.iter().filter(|p| p.state == state).count();
    let facts = json!({ "subscriptions": parts.len(), "verified": count(StepState::Verified) });
    let mut out = match reason {
        Some(reason) => step(name, StepState::Unconfirmed, progress_reason(*reason), "pulsarCursors", Some(at), facts),
        None if parts.is_empty() => step(name, StepState::NotApplicable, "noSubscriptions", "pulsarCursors", Some(at), facts),
        None if count(StepState::Verified) == parts.len() => step(name, StepState::Verified, "cursorsRead", "pulsarCursors", Some(at), facts),
        None => step(name, StepState::Unconfirmed, "notAllProven", "pulsarCursors", Some(at), facts),
    };
    out.parts = parts;
    out
}

fn dead_letter_step(row: &SendLedgerRow, message: bool, record: Option<&DeadLetterRecord>, topics: &[String]) -> Step {
    let name = StepName::DeadLetter;
    if let Some(step) = no_message(row, name, message) {
        return step;
    }
    let Some(record) = record else {
        let (reason, facts) = if topics.is_empty() { ("noDeadLetterTopic", Value::Null) } else { ("deadLetterNotChecked", json!({ "topics": topics })) };
        return step(name, StepState::Unconfirmed, reason, "deadLetterScan", None, facts);
    };
    let facts = json!({ "topics": record.topics, "read": record.read, "matched": record.matched, "complete": record.complete });
    let (state, reason) = match &record.error {
        Some(error) if error == "deadLetterNotLoaded" => (StepState::Unconfirmed, "deadLetterNotLoaded"),
        Some(_) => (StepState::Unconfirmed, "readFailed"),
        None if record.matched > 0 => (StepState::Verified, "inDeadLetter"),
        None if record.complete => (StepState::Verified, "notInDeadLetter"),
        None => (StepState::Unconfirmed, "deadLetterPartial"),
    };
    step(name, state, reason, "deadLetterScan", Some(record.at), facts)
}

/// The four steps, from what was read. Pure: the same inputs always say the same.
pub fn steps(
    row: &SendLedgerRow,
    subs: &SubsRead,
    dead_letter: Option<&DeadLetterRecord>,
    dead_letter_topics: &[String],
    verified: Option<&VerifyRecord>,
) -> Vec<Step> {
    let message = message_of(row, verified).is_some();
    vec![
        check_step(row),
        ack_step(row, verified),
        subscriptions_step(row, message, subs),
        dead_letter_step(row, message, dead_letter, dead_letter_topics),
    ]
}

/// How far the dead-letter topics were looked for beyond the topic's own namespace.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Others {
    /// Found in its own namespace (or nothing was looked for).
    NotNeeded,
    /// Every other namespace of the tenant was listed.
    Searched,
    /// More namespaces than MAX_DEAD_LETTER_NAMESPACES, or the time ran out.
    Cut,
    /// The connection may not list the tenant's namespaces.
    Forbidden,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DeadLetterScope {
    /// Namespaces whose topics were listed, its own included.
    pub namespaces: u32,
    pub others: Others,
}

impl Default for DeadLetterScope {
    fn default() -> Self {
        DeadLetterScope { namespaces: 1, others: Others::NotNeeded }
    }
}

/// The dead-letter topics of `source` (`tenant`/`namespace`): its own namespace's first; when none is there, the
/// tenant's other namespaces (`list_namespaces`: `tenant/ns` names, the connection's own rights) one by one, at most
/// MAX_DEAD_LETTER_NAMESPACES within DEAD_LETTER_LIST_BUDGET, only when `wide` (查失败区 asked). `list_names(namespace)`
/// gives a namespace's topics.
pub async fn find_dead_letter_topics<N, NF, T, TF>(source: &str, tenant: &str, namespace: &str, wide: bool, list_namespaces: N, mut list_names: T) -> (Vec<String>, DeadLetterScope)
where
    N: FnOnce() -> NF,
    NF: Future<Output = Result<Vec<String>, BrokerError>>,
    T: FnMut(String) -> TF,
    TF: Future<Output = Result<Vec<String>, BrokerError>>,
{
    use crate::broker::envelope::BrokerErrorCode;
    let mut names = list_names(namespace.to_owned()).await.unwrap_or_default();
    let found = dead_letter_candidates(source, names.clone());
    let mut scope = DeadLetterScope::default();
    if !found.is_empty() || !wide {
        return (found, scope);
    }
    let deadline = tokio::time::Instant::now() + DEAD_LETTER_LIST_BUDGET;
    let all = match tokio::time::timeout_at(deadline, list_namespaces()).await {
        Err(_) => {
            scope.others = Others::Failed;
            return (found, scope);
        }
        Ok(Ok(all)) => all,
        Ok(Err(e)) => {
            scope.others = if matches!(e.code, BrokerErrorCode::Forbidden | BrokerErrorCode::AuthenticationFailed) { Others::Forbidden } else { Others::Failed };
            return (found, scope);
        }
    };
    let prefix = format!("{tenant}/");
    let others: Vec<String> = all.iter().map(|n| n.strip_prefix(&prefix).unwrap_or(n).to_owned()).filter(|n| n != namespace && !n.contains('/')).collect();
    scope.others = if others.len() > MAX_DEAD_LETTER_NAMESPACES { Others::Cut } else { Others::Searched };
    for ns in others.into_iter().take(MAX_DEAD_LETTER_NAMESPACES) {
        let Ok(listed) = tokio::time::timeout_at(deadline, list_names(ns)).await else {
            scope.others = Others::Cut;
            break;
        };
        scope.namespaces += 1;
        // A namespace that cannot be listed is one fewer to look in, not a failure of the whole look.
        names.extend(listed.unwrap_or_default());
        if dead_letter_candidates(source, names.iter().cloned()).len() >= MAX_DEAD_LETTER_TOPICS {
            break;
        }
    }
    (dead_letter_candidates(source, names), scope)
}

/// The dead-letter step with no topic found says how far it was looked for.
fn scoped(mut step: Step, scope: DeadLetterScope) -> Step {
    if step.step != StepName::DeadLetter || step.reason != "noDeadLetterTopic" {
        return step;
    }
    step.reason = match scope.others {
        Others::NotNeeded => return step,
        Others::Searched => "noDeadLetterTopicInTenant",
        Others::Cut => "noDeadLetterTopicCut",
        Others::Forbidden => "noDeadLetterTopicOwnOnlyForbidden",
        Others::Failed => "noDeadLetterTopicOwnOnlyFailed",
    };
    step.facts = json!({ "namespaces": scope.namespaces });
    step
}

/// The whole answer the page and the MCP tool both get.
#[allow(clippy::too_many_arguments)]
pub fn journey(
    row: SendLedgerRow,
    subs: &SubsRead,
    dead_letter: Option<&DeadLetterRecord>,
    dead_letter_topics: Vec<String>,
    scope: DeadLetterScope,
    verified: Option<&VerifyRecord>,
    read_at: i64,
    elapsed_ms: u64,
) -> Journey {
    let steps = steps(&row, subs, dead_letter, &dead_letter_topics, verified).into_iter().map(|s| scoped(s, scope)).collect();
    let message = message_of(&row, verified);
    let actions = actions(&row);
    Journey {
        partition_recorded: row.partition_recorded || message.as_ref().is_some_and(|(_, p)| p.is_some()),
        partition: message.as_ref().and_then(|(_, p)| *p),
        message_id: message.map(|(id, _)| id),
        request_id: row.request_id,
        connection_id: row.connection_id,
        topic: row.topic,
        state: row.state,
        resolution: row.resolution,
        steps,
        dead_letter_topics,
        actions,
        read_at,
        read_at_text: myt(read_at),
        elapsed_ms,
        note: NOTE,
    }
}

/// Dead-letter topics of `source` by Pulsar's naming alone: `<topic>` then `.`, `-` or `_`, ending in `dlq` (any
/// case), as the clients' default `<topic>-<subscription>-DLQ` is, in any namespace of the same tenant (same scheme),
/// the source's own namespace first. No company name.
pub fn dead_letter_candidates(source: &str, names: impl IntoIterator<Item = String>) -> Vec<String> {
    // `scheme://tenant/` and the topic's own name (after its namespace).
    let split = |full: &str| -> Option<(String, String, String)> {
        let lower = full.to_ascii_lowercase();
        let (scheme, rest) = lower.split_once("://")?;
        let mut parts = rest.splitn(3, '/');
        let (tenant, ns, topic) = (parts.next()?, parts.next()?, parts.next()?);
        Some((format!("{scheme}://{tenant}/"), ns.to_owned(), topic.to_owned()))
    };
    let Some((home, home_ns, base)) = split(source) else { return Vec::new() };
    let names: Vec<(String, String, String, String)> = names.into_iter().filter_map(|name| split(&name).map(|(at, ns, lower)| (at, ns, lower, name))).collect();
    // Another namespace with its own topic of this name: its dead-letter topics are that topic's, not this one's.
    let owned: std::collections::HashSet<&str> = names.iter().filter(|(at, ns, lower, _)| *at == home && *ns != home_ns && *lower == base).map(|(_, ns, _, _)| ns.as_str()).collect();
    let mut found: Vec<(bool, String)> = names
        .iter()
        .filter_map(|(at, ns, lower, name)| {
            let ok = *at == home
                && !owned.contains(ns.as_str())
                && lower.len() > base.len() + 3
                && lower.starts_with(&base)
                && lower.ends_with("dlq")
                && matches!(lower.as_bytes()[base.len()], b'.' | b'-' | b'_')
                && !lower.contains("-partition-");
            ok.then(|| (*ns != home_ns, name.clone()))
        })
        .collect();
    found.sort_by_key(|(elsewhere, _)| *elsewhere);
    found.into_iter().map(|(_, name)| name).take(MAX_DEAD_LETTER_TOPICS).collect()
}

/// A dead-letter copy whose origin is the message at `want` (ledger, entry): ledger ids are cluster-wide, so these
/// two name it; a partition is compared only when both sides name one.
pub fn origin_matches(entry: &EntryAnswer, want: (i64, i64), partition: Option<u32>) -> bool {
    entry
        .properties
        .iter()
        .chain(entry.messages.iter().flat_map(|m| m.properties.iter()))
        .filter(|kv| kv.key.eq_ignore_ascii_case(ORIGIN_MESSAGE_ID))
        .any(|kv| {
            parse_message_id(&kv.value).is_some_and(|(at, own)| {
                (at.ledger_id, at.entry_id) == want && (partition.is_none() || own.is_none() || own == partition)
            })
        })
}

/// What a scan read.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scan {
    pub read: u32,
    /// Every topic was read to its end.
    pub complete: bool,
    pub matched: u32,
    /// The first match: the topic it was in and its entry id.
    pub first: Option<(String, Option<String>)>,
    pub error: Option<String>,
}

/// Reads `topics` newest first, a position of each in turn, at most `cap` entries in all; `read(topic, position)` is
/// one GET answering `None` past the topic's end. `complete` only when every topic was read to its end.
pub async fn scan_entries<F, Fut>(topics: &[String], cap: u32, read: F, wants: impl Fn(&EntryAnswer) -> bool) -> Scan
where
    F: FnMut(String, u32) -> Fut,
    Fut: Future<Output = Result<Option<EntryAnswer>, BrokerError>>,
{
    scan_entries_until(topics, cap, None, read, wants).await
}

/// `scan_entries` that also stops (not complete) at `deadline`.
pub async fn scan_entries_until<F, Fut>(topics: &[String], cap: u32, deadline: Option<tokio::time::Instant>, mut read: F, wants: impl Fn(&EntryAnswer) -> bool) -> Scan
where
    F: FnMut(String, u32) -> Fut,
    Fut: Future<Output = Result<Option<EntryAnswer>, BrokerError>>,
{
    let mut scan = Scan { read: 0, complete: true, matched: 0, first: None, error: None };
    let mut open: Vec<&String> = topics.iter().collect();
    let mut at = 1u32;
    while !open.is_empty() {
        let mut still = Vec::with_capacity(open.len());
        for topic in open {
            if scan.read >= cap || deadline.is_some_and(|d| tokio::time::Instant::now() >= d) {
                scan.complete = false;
                return scan;
            }
            match read(topic.clone(), at).await {
                Ok(None) => {}
                Ok(Some(entry)) => {
                    scan.read += 1;
                    if wants(&entry) {
                        scan.matched += 1;
                        scan.first.get_or_insert_with(|| (topic.clone(), entry.entry_id.clone()));
                    }
                    still.push(topic);
                }
                Err(error) => {
                    scan.complete = false;
                    scan.error = Some(error.message);
                    return scan;
                }
            }
        }
        open = still;
        at += 1;
    }
    scan
}

#[cfg(test)]
#[path = "journey_tests.rs"]
mod tests;
