//! The Broker queue view's numbers (one Rust implementation for the page and
//! the MCP tools `broker_queue_snapshot` / `broker_message_progress`).
//!
//! What is real and what is not, stated once here and carried on the wire:
//! - Per partition, per subscription backlog (`msgBacklog`), rates and the
//!   consumer count are the broker's own numbers. Only the topic's own
//!   subscriptions count: a Reader's temporary cursor (`isDurable: false`;
//!   Penguin's live view and search read through `penguin-live-*`) and
//!   Pulsar's `__compaction` cursor are listed apart (`others`), never judged.
//! - Where a subscription stands for one message comes only from its cursor in
//!   that message's partition, and only for an id in that partition's ledgers
//!   (ledger ids are cluster-wide: a wrong partition or another topic's id
//!   would sit behind every newer cursor):
//!   - `read`, proven: its acknowledged position (`markDeletePosition`) is at
//!     or past the message, and Penguin's own reads saw it get there
//!     (`CursorMemory`; nothing a caller passes counts). Between a read that
//!     saw the position still behind the message and the next one, an
//!     acknowledgement moved it (`lastMarkDeleteAdvancedTimestamp` went up,
//!     `totalMsgExpired` did not, `msgOutCounter` did not restart), and the
//!     message was in a consumer's hands: already handed out at the first read
//!     (as `delivered` below), or read since by a read position that moved over
//!     no more entries than the subscription dispatched meanwhile. Pulsar also
//!     moves the position with no acknowledgement: skip, clear-backlog,
//!     reset-cursor and a subscription created after the message leave the
//!     timestamp as it was, an expiry counts in `totalMsgExpired` (measured on
//!     4.2.4), and a skip or clear over entries nobody was handed moves the read
//!     position with no dispatch. Pulsar records no acknowledgement per
//!     message, so two things stay out of reach: a message already handed to a
//!     consumer, then skipped or cleared while another acknowledgement moves the
//!     position, still reads as read; redeliveries and batched entries in the
//!     same window can hide a jump of the read position no longer than theirs.
//!     Every read Penguin keeps that looks at the cursors (the page's first
//!     look, its look at a press of Send, a follow read, an AI call) takes the
//!     numbers just before its cursors too. A window counts an acknowledgement
//!     or a dispatch only from the earlier read's numbers after its cursors to
//!     the later read's numbers before them, and an expiry from the earlier
//!     read's numbers before to the later one's after: one landing while a
//!     read runs may sit on either side of its cursors, so it proves nothing
//!     (a message acknowledged that fast can stay `passed`).
//!   - `passed`, not proven: at or past the message without that (including no
//!     earlier read of Penguin's that saw the position behind it).
//!   - `delivered`, proven: its read position is past the message, it has a
//!     consumer, it is not Key_Shared (which reads ahead and parks the entries
//!     of a busy key) and Pulsar says nothing waits for redelivery
//!     (`msgInReplay` 0; unreported withholds it). With no consumer the read
//!     position proves nothing: Pulsar rewinds it to redeliver.
//!   - `waiting`: otherwise, with an entry-count estimate counted in the
//!     partition's ledgers as its cursors' read listed them (none when a ledger
//!     between the two is missing), never above its backlog.
//!   - `unknown`: cursors unread, the partition or the subscription missing, or
//!     an id that cannot be placed.
//!
//! A Shared subscription that acknowledged the message out of order still reads
//! as `delivered`/`waiting`: individual acknowledgements are not read.
//!
//! Nothing here creates a Consumer, Reader, Producer or Subscription.

use crate::broker::envelope::{BrokerError, BrokerErrorCode};
use crate::broker::internal_stats::{parse_internal_stats, InternalStats, LedgerSpan, Position};
use crate::broker::stats::{ConsumerTimestamp, SubscriptionType, TopicStats};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, HashMap, HashSet, VecDeque};
use std::sync::{Mutex, OnceLock, PoisonError};
use std::time::Instant;

/// At most this many messages are followed in one read.
pub const MAX_FOLLOWED_MESSAGES: usize = 20;

/// Subscriptions (one per partition) and topics `CursorMemory` keeps; the least recently read goes first.
const MAX_REMEMBERED: usize = 4096;
/// Windows kept per subscription and partition: neighbours with one verdict merge, the oldest goes first.
const MAX_WINDOWS: usize = 32;

/// Pulsar's compactor: a durable cursor that is nobody's subscription.
const COMPACTION_CURSOR: &str = "__compaction";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSubscriptionDto {
    pub name: String,
    /// Dispatcher type as Pulsar names it; `None` when unset or withheld.
    pub sub_type: Option<String>,
    pub msg_backlog: Option<u64>,
    pub msg_rate_out: Option<f64>,
    /// `None` when Pulsar did not say who is attached.
    pub consumers: Option<u32>,
    /// The newest acknowledgement any attached consumer made (epoch ms; 0 = none of them ever did, or nobody is
    /// attached); `None` when a consumer did not say. "Acknowledged nothing in between" is told from this, never from
    /// `msg_rate_out`: a consumer with a full receive queue is handed nothing for minutes while it acknowledges.
    pub last_acked_at: Option<i64>,
    /// When an acknowledgement (or an expiry) last moved its acknowledged position on this partition, broker clock,
    /// epoch ms; 0 = never. This, `total_msg_expired`, `msg_out_counter` and `msg_in_replay` decide `read` and
    /// `delivered` here, off the wire.
    #[serde(skip)]
    pub last_mark_delete_advanced_timestamp: Option<i64>,
    /// Messages Pulsar expired on it so far (TTL, or an expire request).
    #[serde(skip)]
    pub total_msg_expired: Option<u64>,
    /// Messages dispatched to its consumers so far, redeliveries included; it restarts when the topic reloads.
    #[serde(skip)]
    pub msg_out_counter: Option<u64>,
    /// Entries waiting for redelivery (Shared, Key_Shared), when the broker says.
    #[serde(skip)]
    pub msg_in_replay: Option<u64>,
    /// `last_mark_delete_advanced_timestamp`, `total_msg_expired` and `msg_out_counter` as a read made just before the
    /// cursors saw them (any read Penguin keeps that looks at the cursors, `note_before`); `None` otherwise. Off the
    /// wire.
    #[serde(skip)]
    pub advanced_before: Option<i64>,
    #[serde(skip)]
    pub expired_before: Option<u64>,
    #[serde(skip)]
    pub dispatched_before: Option<u64>,
    /// How Penguin's own reads saw its acknowledged position move on this partition (`CursorMemory`). Off the wire.
    #[serde(skip)]
    pub moved: Vec<Moved>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueCursorDto {
    pub subscription: String,
    pub mark_delete_position: Position,
    pub read_position: Position,
}

/// A cursor on the topic that is nobody's subscription: listed, never counted or judged.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueOtherDto {
    pub name: String,
    pub kind: OtherCursor,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum OtherCursor {
    /// A Reader's temporary cursor (`isDurable: false`): it acknowledges nothing and goes when the Reader closes.
    Reader,
    /// Pulsar's compactor.
    Compaction,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuePartitionDto {
    /// 0.. for a partitioned topic; 0 for a plain topic.
    pub index: u32,
    pub name: String,
    pub msg_rate_in: Option<f64>,
    /// The subscriptions' own `msgRateOut` added up (Pulsar's partition rate also counts Readers, compaction and
    /// replication); `None` when one of them is unreported.
    pub msg_rate_out: Option<f64>,
    /// Cumulative; a decimal string on the wire (it can pass 2^53).
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub msg_in_counter: Option<u64>,
    /// Entries the partition's ledger took since the broker opened it, read with the cursors (`None` otherwise): the
    /// unit `msgBacklog` counts, where a producer's batch is one entry and `msgInCounter` counts its messages.
    /// Cumulative; a decimal string on the wire.
    #[serde(serialize_with = "crate::broker::wire_u64::serialize")]
    pub entries_added_counter: Option<u64>,
    /// The topic's own subscriptions.
    pub subscriptions: Vec<QueueSubscriptionDto>,
    /// Readers and compaction on this partition (see `QueueOtherDto`).
    pub others: Vec<QueueOtherDto>,
    /// `None` when cursors were not read (or that partition was missing).
    pub cursors: Option<Vec<QueueCursorDto>>,
    pub last_confirmed_entry: Option<Position>,
    /// The partition's ledgers, read with the cursors: a message id is placed only inside them. Off the wire.
    #[serde(skip)]
    pub ledgers: Option<Vec<LedgerSpan>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum CursorRead {
    NotRequested,
    Read,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressState {
    /// Acknowledged: the acknowledged position is at or past the message, and Penguin's own reads saw a consumer have
    /// it and an acknowledgement move the position there. Proven.
    Read,
    /// The acknowledged position is at or past the message, with nothing to show an acknowledgement moved it (it may
    /// have been skipped, cleared, reset or expired, the subscription began after it, or no read of Penguin's saw the
    /// position behind it). Not proven.
    Passed,
    /// Handed to a consumer of the subscription, not acknowledged yet. Proven.
    Delivered,
    /// Still queued for this subscription.
    Waiting,
    /// Cursors unread, the partition or the subscription missing, or an id that cannot be placed.
    Unknown,
}

/// Why a message (or one subscription's state for it) is not proven, for the cases worth saying.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressReason {
    /// Not a message id.
    BadMessageId,
    /// A partitioned topic, with no partition given whose ledgers hold the id, or one the topic does not have.
    PartitionUnknown,
    /// The partition's cursors (and so its ledger list) were not read.
    CursorsUnread,
    /// The id's ledger is older than every ledger the partition still lists: trimmed (or another partition's).
    LedgerTrimmed,
    /// Not an entry of this partition: a ledger it does not list that is not older than all, or past its last entry.
    NotInPartition,
    /// The subscription has no cursor in the read.
    NoCursor,
    /// Passed, and no read of Penguin's saw the acknowledged position behind the message first.
    NoBaseline,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SubscriptionProgressDto {
    pub subscription: String,
    pub state: ProgressState,
    /// True for `read` and `delivered` (the broker's numbers prove it); false otherwise.
    pub proven: bool,
    /// Entries still ahead of the message for this subscription, counted in the
    /// partition's ledgers (none when one between them is not listed), never
    /// above its backlog. An estimate: an entry may hold a batch, and
    /// out-of-order acknowledgements are not counted.
    pub ahead_estimate: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProgressReason>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MessageProgressDto {
    pub message_id: String,
    pub partition: Option<u32>,
    pub position: Option<Position>,
    pub subscriptions: Vec<SubscriptionProgressDto>,
    /// Why no subscription's state could be placed (all unknown); none when the message was placed.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<ProgressReason>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QueueSnapshotDto {
    pub full_name: String,
    pub partitioned: bool,
    /// Partitions the broker declared (partitioned topics); `None` when unreported.
    pub partition_count: Option<u32>,
    /// Fewer partitions came back than were declared: totals are lower bounds.
    pub metrics_are_lower_bounds: bool,
    pub partitions: Vec<QueuePartitionDto>,
    pub cursors: CursorRead,
    pub cursor_error: Option<String>,
    pub progress: Vec<MessageProgressDto>,
    pub observed_at: String,
    pub stats_elapsed_ms: u64,
}

fn malformed(message: String) -> BrokerError {
    BrokerError { code: BrokerErrorCode::MalformedResponse, message, retryable: false }
}

/// The index Pulsar gives a partition by its name (`…-partition-N`).
pub fn partition_index(name: &str) -> Option<u32> {
    name.rsplit_once("-partition-").and_then(|(_, n)| n.parse().ok())
}

pub fn subscriptions_of(stats: &TopicStats) -> Vec<QueueSubscriptionDto> {
    stats
        .subscriptions
        .iter()
        .map(|sub| QueueSubscriptionDto {
            name: sub.name.clone(),
            sub_type: match &sub.sub_type {
                SubscriptionType::Named { name } => Some(name.clone()),
                _ => None,
            },
            msg_backlog: sub.msg_backlog,
            msg_rate_out: sub.msg_rate_out,
            consumers: sub.consumers.as_ref().map(|c| c.len() as u32),
            last_acked_at: sub.consumers.as_ref().and_then(|consumers| {
                consumers.iter().try_fold(0_i64, |newest, c| match c.last_acked_timestamp {
                    ConsumerTimestamp::Millis { millis } => Some(newest.max(millis)),
                    ConsumerTimestamp::Never => Some(newest),
                    ConsumerTimestamp::Unknown => None,
                })
            }),
            last_mark_delete_advanced_timestamp: None,
            total_msg_expired: None,
            msg_out_counter: None,
            msg_in_replay: None,
            advanced_before: None,
            expired_before: None,
            dispatched_before: None,
            moved: Vec::new(),
        })
        .collect()
}

/// Puts on each subscription the numbers a stats read made just before the cursors saw (`raw`: that read as Pulsar
/// sent it, per partition for a partitioned topic). One that read did not answer for keeps none.
pub fn note_before(partitions: &mut [QueuePartitionDto], raw: &Value, partitioned: bool) {
    for row in partitions.iter_mut() {
        let at = if partitioned { &raw["partitions"][row.name.as_str()] } else { raw };
        for sub in row.subscriptions.iter_mut() {
            let seen = &at["subscriptions"][sub.name.as_str()];
            sub.advanced_before = seen.get("lastMarkDeleteAdvancedTimestamp").and_then(Value::as_i64);
            sub.expired_before = seen.get("totalMsgExpired").and_then(Value::as_u64);
            sub.dispatched_before = seen.get("msgOutCounter").and_then(Value::as_u64);
        }
    }
}

/// Nobody's subscription: Pulsar's compactor, or a Reader (an older broker that does not say `isDurable`: Penguin's
/// own live view and search read through `penguin-live-*`).
fn other_cursor(name: &str, durable: Option<bool>) -> Option<OtherCursor> {
    if name == COMPACTION_CURSOR {
        Some(OtherCursor::Compaction)
    } else if durable == Some(false) || (durable.is_none() && name.starts_with("penguin-live-")) {
        Some(OtherCursor::Reader)
    } else {
        None
    }
}

/// One partition's row from its parsed stats and the same stats as Pulsar sent them (`raw`: what `TopicStats` does
/// not map, which the topic workspace's pinned wire shape keeps out of it). A field of the wrong type reads as
/// unknown: that can only withhold a claim, never make one.
pub fn partition_of(index: u32, name: String, stats: &TopicStats, raw: &Value) -> QueuePartitionDto {
    let (mut subscriptions, mut others) = (Vec::new(), Vec::new());
    for mut sub in subscriptions_of(stats) {
        let seen = &raw["subscriptions"][sub.name.as_str()];
        match other_cursor(&sub.name, seen.get("isDurable").and_then(Value::as_bool)) {
            Some(kind) => others.push(QueueOtherDto { name: sub.name, kind }),
            None => {
                sub.last_mark_delete_advanced_timestamp = seen.get("lastMarkDeleteAdvancedTimestamp").and_then(Value::as_i64);
                sub.total_msg_expired = seen.get("totalMsgExpired").and_then(Value::as_u64);
                sub.msg_out_counter = seen.get("msgOutCounter").and_then(Value::as_u64);
                sub.msg_in_replay = seen.get("msgInReplay").and_then(Value::as_u64);
                subscriptions.push(sub);
            }
        }
    }
    QueuePartitionDto {
        index,
        name,
        msg_rate_in: stats.msg_rate_in,
        msg_rate_out: subscriptions.iter().try_fold(0.0, |total, sub| sub.msg_rate_out.map(|rate| total + rate)),
        msg_in_counter: stats.msg_in_counter,
        entries_added_counter: None,
        subscriptions,
        others,
        cursors: None,
        last_confirmed_entry: None,
        ledgers: None,
    }
}

/// Partitions parsed, and why the others did not (by partition name).
pub type PartitionCursors = (BTreeMap<String, InternalStats>, BTreeMap<String, String>);

/// `partitioned-internalStats`: `{metadata, partitions: {name: internalStats}}`. A partition that does not parse
/// costs only its own cursors: it is kept apart with the reason, and the others are read.
pub fn parse_partitioned_internal_stats(raw: &Value) -> Result<PartitionCursors, BrokerError> {
    let partitions = raw
        .get("partitions")
        .and_then(Value::as_object)
        .ok_or_else(|| malformed("partitioned internal stats have no `partitions` map".into()))?;
    let (mut parsed, mut failed) = (BTreeMap::new(), BTreeMap::new());
    for (name, value) in partitions {
        match parse_internal_stats(value) {
            Ok(stats) => {
                parsed.insert(name.clone(), stats);
            }
            Err(e) => {
                failed.insert(name.clone(), e.message);
            }
        }
    }
    Ok((parsed, failed))
}

/// Puts each partition's cursors (by partition name) on the snapshot rows.
pub fn attach_cursors(partitions: &mut [QueuePartitionDto], internal: &BTreeMap<String, InternalStats>) {
    for row in partitions.iter_mut() {
        if let Some(stats) = internal.get(&row.name) {
            row.last_confirmed_entry = stats.last_confirmed_entry;
            row.entries_added_counter = stats.entries_added_counter;
            row.ledgers.clone_from(&stats.ledgers);
            row.cursors = Some(
                stats
                    .cursors
                    .iter()
                    .map(|c| QueueCursorDto {
                        subscription: c.subscription.clone(),
                        mark_delete_position: c.mark_delete_position,
                        read_position: c.read_position,
                    })
                    .collect(),
            );
        }
    }
}

/// A receipt's message id: `ledger=…;entry=…;partition=…;…` (binary.rs) or `ledger:entry[:partition]`, or the C++
/// and Node clients' `(ledger,entry,partition,batch)` (a dead-letter copy's `ORIGIN_MESSAGE_ID`).
pub fn parse_message_id(id: &str) -> Option<(Position, Option<u32>)> {
    if let Some(inner) = id.trim().strip_prefix('(').and_then(|rest| rest.strip_suffix(')')) {
        return parse_message_id(&inner.split(',').map(str::trim).collect::<Vec<_>>().join(":"));
    }
    let field = |name: &str| {
        id.split(';').find_map(|part| part.strip_prefix(name).and_then(|v| v.strip_prefix('=')).map(str::to_owned))
    };
    let (ledger, entry, partition) = match field("ledger") {
        Some(ledger) => (ledger, field("entry")?, field("partition")),
        None => {
            let mut parts = id.split(':');
            (parts.next()?.to_owned(), parts.next()?.to_owned(), parts.next().map(str::to_owned))
        }
    };
    let position = Position { ledger_id: ledger.parse().ok()?, entry_id: entry.parse().ok()? };
    if position.ledger_id < 0 || position.entry_id < 0 {
        return None;
    }
    // Pulsar's "not partitioned" is -1.
    let partition = partition.and_then(|p| p.parse::<i64>().ok()).and_then(|p| u32::try_from(p).ok());
    Some((position, partition))
}

const fn key(p: Position) -> (i64, i64) {
    (p.ledger_id, p.entry_id)
}

/// One subscription's state for a message at `at`, from its cursor and its numbers on the message's partition, and
/// (for `read`) how Penguin's own reads saw its acknowledged position move (`sub.moved`). `ledgers` and `last`: the
/// partition's, as its cursors' read listed them; without them an estimate is made inside one ledger only.
pub fn progress_of(
    cursor: &QueueCursorDto,
    at: Position,
    sub: &QueueSubscriptionDto,
    ledgers: Option<&[LedgerSpan]>,
    last: Option<Position>,
) -> SubscriptionProgressDto {
    let (state, ahead, reason) = if key(cursor.mark_delete_position) >= key(at) {
        let x = key(at);
        let window = sub.moved.iter().rev().find(|m| m.after < x && x <= m.upto);
        // No window over the message: no read of Penguin's saw the position behind it first.
        let reason = window.is_none().then_some(ProgressReason::NoBaseline);
        (if window.is_some_and(|m| m.read) { ProgressState::Read } else { ProgressState::Passed }, None, reason)
    } else if key(cursor.read_position) > key(at) && handed_out(sub) {
        (ProgressState::Delivered, None, None)
    } else {
        // The entries after the acknowledged position and before the message, across a ledger rollover too.
        let ahead = entries_between(ledgers, last, key(cursor.mark_delete_position), key(at))
            .and_then(|n| n.checked_sub(1))
            .map(|n| n.min(sub.msg_backlog.unwrap_or(u64::MAX)));
        (ProgressState::Waiting, ahead, None)
    };
    SubscriptionProgressDto {
        subscription: cursor.subscription.clone(),
        state,
        proven: matches!(state, ProgressState::Read | ProgressState::Delivered),
        ahead_estimate: ahead,
        reason,
    }
}

/// Whether a read position past a message means a consumer of `sub` holds it: one is attached (with none, Pulsar
/// rewinds to redeliver), the dispatcher is not Key_Shared (it reads ahead and parks a busy key's entries) and
/// nothing is parked for redelivery. Anything unreported withholds the claim.
fn handed_out(sub: &QueueSubscriptionDto) -> bool {
    sub.consumers.is_some_and(|n| n > 0)
        && sub.sub_type.as_deref().is_some_and(|kind| kind != "Key_Shared")
        && sub.msg_in_replay.is_some_and(|n| n == 0)
}

/// A sent message to follow: the receipt's message id and, separately, the partition the send answered (a
/// receipt's own id says `partition=-1` when the producer wrote to the partition directly).
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FollowedMessage {
    pub message_id: String,
    #[serde(default)]
    pub partition: Option<u32>,
}

/// Between two of Penguin's reads the acknowledged position moved from `after` to `upto` (positions as
/// `(ledgerId, entryId)`); `read`: for a message in `(after, upto]` that window shows a consumer had it and an
/// acknowledgement moved the position past it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Moved {
    after: (i64, i64),
    upto: (i64, i64),
    read: bool,
}

/// One read's look at a subscription on one partition: its cursor, and its numbers read right after (and right before,
/// when that read took them: `advanced_before`, `expired_before`, `dispatched_before`).
#[derive(Debug, Clone, Copy)]
struct Look {
    at: Instant,
    mark: (i64, i64),
    read: (i64, i64),
    advanced_at: Option<i64>,
    expired: Option<u64>,
    advanced_before: Option<i64>,
    expired_before: Option<u64>,
    dispatched: Option<u64>,
    dispatched_before: Option<u64>,
    handed_out: bool,
}

#[derive(Debug, Default)]
struct Seen {
    last: Option<Look>,
    moved: VecDeque<Moved>,
    used: u64,
}

impl Seen {
    fn push(&mut self, after: (i64, i64), upto: (i64, i64), read: bool) {
        if after >= upto {
            return;
        }
        if let Some(back) = self.moved.back_mut().filter(|back| back.upto == after && back.read == read) {
            back.upto = upto;
            return;
        }
        if self.moved.len() == MAX_WINDOWS {
            self.moved.pop_front();
        }
        self.moved.push_back(Moved { after, upto, read });
    }

    /// A newer look; the window since the last one says how the acknowledged position moved. `travelled`: entries
    /// between two read positions on this partition, when they can be counted. A position moved back (a reset) needs
    /// nothing here: a message past it waits again, and the window that next passes it is newer than any before.
    fn see(&mut self, now: Look, travelled: impl Fn((i64, i64), (i64, i64)) -> Option<u64>) {
        if let Some(then) = self.last {
            if now.at <= then.at {
                return; // an older read finishing late
            }
            if now.mark > then.mark {
                // An acknowledgement moves the timestamp and an expiry counts itself; skip, clear and reset do neither.
                // What lands while a look runs may sit on either side of its cursors, so an acknowledgement or a
                // dispatch counts only from `then`'s numbers after its cursors to `now`'s before them, and an expiry
                // from `then`'s before to `now`'s after rules the window out. Without those numbers, nothing is proven.
                let acked = matches!((then.advanced_at, now.advanced_before), (Some(a), Some(b)) if b > a)
                    && then.expired_before.is_some()
                    && then.expired_before == now.expired;
                // The same subscription all along: its dispatch count only grows (a reload or a new one restarts it),
                // from `then`'s numbers before its cursors to `now`'s after them, a reload while a look ran included;
                // what it dispatched counts only from `then`'s after to `now`'s before.
                let grows = |a: Option<u64>, b: Option<u64>| a.zip(b).is_some_and(|(a, b)| a <= b);
                let sent = (grows(then.dispatched_before, then.dispatched) && grows(now.dispatched_before, now.dispatched))
                    .then(|| then.dispatched.zip(now.dispatched_before).and_then(|(a, b)| b.checked_sub(a)))
                    .flatten();
                // `x > split` is `x >= then.read`.
                let split = (then.read.0, then.read.1 - 1);
                // Read by the first look: in a consumer's hands if one was attached and nothing was parked (`delivered`).
                self.push(then.mark, now.mark.min(split), acked && sent.is_some() && then.handed_out);
                // Read since: handed out only if the read position moved over no more entries than were dispatched.
                let dispatched = travelled(then.read, now.read).zip(sent).is_some_and(|(entries, sent)| entries <= sent);
                self.push(then.mark.max(split), now.mark, acked && dispatched);
            }
        }
        self.last = Some(now);
    }
}

#[derive(Debug, Default)]
struct Memory {
    /// By (scope, partition, subscription).
    seen: HashMap<(String, String, String), Seen>,
    /// (scope, topic) a read has looked at the cursors of.
    looked: HashSet<(String, String)>,
    uses: u64,
}

/// What Penguin's own reads saw of each subscription's cursor, by `scope` (a connection at one config version),
/// partition and subscription, and how they saw it move: a read is proven against this, never against anything a
/// caller says. Held for the app's run; a few thousand subscriptions at most.
#[derive(Debug, Default)]
pub struct CursorMemory(Mutex<Memory>);

impl CursorMemory {
    pub fn global() -> &'static CursorMemory {
        static MEMORY: OnceLock<CursorMemory> = OnceLock::new();
        MEMORY.get_or_init(CursorMemory::default)
    }

    /// True for the first read of `topic` under `scope`: it reads the cursors too, so the next message sent there
    /// has a look from before it.
    pub fn first_look(&self, scope: &str, topic: &str) -> bool {
        let mut memory = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        if memory.looked.len() >= MAX_REMEMBERED {
            memory.looked.clear();
        }
        memory.looked.insert((scope.to_owned(), topic.to_owned()))
    }

    /// Keeps what one read saw (cursors read at `at`, the numbers right after) and puts on each subscription how
    /// Penguin's reads saw its acknowledged position move.
    pub fn record(&self, scope: &str, at: Instant, partitions: &mut [QueuePartitionDto]) {
        let mut memory = self.0.lock().unwrap_or_else(PoisonError::into_inner);
        for row in partitions.iter_mut() {
            let Some(cursors) = row.cursors.as_ref() else { continue };
            let (ledgers, last) = (row.ledgers.as_deref(), row.last_confirmed_entry);
            for sub in row.subscriptions.iter_mut() {
                let Some(cursor) = cursors.iter().find(|c| c.subscription == sub.name) else { continue };
                let look = Look {
                    at,
                    mark: key(cursor.mark_delete_position),
                    read: key(cursor.read_position),
                    advanced_at: sub.last_mark_delete_advanced_timestamp,
                    expired: sub.total_msg_expired,
                    advanced_before: sub.advanced_before,
                    expired_before: sub.expired_before,
                    dispatched: sub.msg_out_counter,
                    dispatched_before: sub.dispatched_before,
                    handed_out: handed_out(sub),
                };
                let seen = memory.entry(scope, &row.name, &sub.name);
                seen.see(look, |from, to| entries_between(ledgers, last, from, to));
                sub.moved = seen.moved.iter().copied().collect();
            }
        }
    }
}

impl Memory {
    fn entry(&mut self, scope: &str, partition: &str, subscription: &str) -> &mut Seen {
        self.uses += 1;
        let id = (scope.to_owned(), partition.to_owned(), subscription.to_owned());
        if !self.seen.contains_key(&id) && self.seen.len() >= MAX_REMEMBERED {
            if let Some(oldest) = self.seen.iter().min_by_key(|(_, seen)| seen.used).map(|(id, _)| id.clone()) {
                self.seen.remove(&oldest);
            }
        }
        let seen = self.seen.entry(id).or_default();
        seen.used = self.uses;
        seen
    }
}

/// Entries from read position `from` up to `to` on one partition, in its ledgers as its cursors' read listed them
/// (Pulsar trims ledgers oldest first, so every one after a listed ledger is listed); `None` when one is missing.
fn entries_between(ledgers: Option<&[LedgerSpan]>, last: Option<Position>, from: (i64, i64), to: (i64, i64)) -> Option<u64> {
    if to <= from {
        return Some(0);
    }
    if from.0 == to.0 {
        return u64::try_from(to.1 - from.1).ok();
    }
    let ledgers = ledgers?;
    // A closed ledger reports its entry count; the open one reports 0 and holds the last entry.
    let size = |id: i64| match last {
        Some(last) if last.ledger_id == id => Some(last.entry_id + 1),
        _ => ledgers.iter().find(|l| l.ledger_id == id)?.entries.and_then(|n| i64::try_from(n).ok()),
    };
    let between: Option<i64> = ledgers.iter().filter(|l| from.0 < l.ledger_id && l.ledger_id < to.0).map(|l| size(l.ledger_id)).sum();
    u64::try_from(size(from.0)? - from.1 + between? + to.1).ok()
}

/// Why `at` is not an entry of this partition (`None`: it is one, in one of its ledgers at or before its last
/// entry). Without the ledger list (cursors unread) nothing is placed.
fn not_held(row: &QueuePartitionDto, at: Position) -> Option<ProgressReason> {
    let Some(ledgers) = row.ledgers.as_deref() else { return Some(ProgressReason::CursorsUnread) };
    let Some(ledger) = ledgers.iter().find(|l| l.ledger_id == at.ledger_id) else {
        // Pulsar trims ledgers oldest first: one older than every listed ledger is gone (or another partition's).
        let older = !ledgers.is_empty() && ledgers.iter().all(|l| at.ledger_id < l.ledger_id);
        return Some(if older { ProgressReason::LedgerTrimmed } else { ProgressReason::NotInPartition });
    };
    let held = match row.last_confirmed_entry {
        Some(last) if last.ledger_id == at.ledger_id => at.entry_id <= last.entry_id,
        // A closed ledger reports its entry count; the open one reports 0 and holds the last entry.
        _ => ledger.entries.is_some_and(|n| u64::try_from(at.entry_id).is_ok_and(|entry| entry < n)),
    };
    (!held).then_some(ProgressReason::NotInPartition)
}

/// Where a followed message stands for every subscription of its partition.
pub fn locate(message: &FollowedMessage, partitioned: bool, partitions: &[QueuePartitionDto]) -> MessageProgressDto {
    let message_id = message.message_id.as_str();
    let parsed = parse_message_id(message_id);
    // Ledger ids are cluster-wide: an id with no partition (a send to a partitioned topic's parent keeps none) is
    // in the one partition whose ledgers hold it.
    let index = parsed.and_then(|(at, p)| match (partitioned, message.partition.or(p)) {
        (false, _) => Some(0),
        (true, Some(i)) => Some(i),
        (true, None) => partitions.iter().find(|row| not_held(row, at).is_none()).map(|row| row.index),
    });
    let row = index.and_then(|i| partitions.iter().find(|row| row.index == i));
    let unknown = |name: &str, reason: Option<ProgressReason>| SubscriptionProgressDto {
        subscription: name.to_owned(),
        state: ProgressState::Unknown,
        proven: false,
        ahead_estimate: None,
        reason,
    };
    let all_unknown = |row: Option<&QueuePartitionDto>| row.map(|row| row.subscriptions.iter().map(|s| unknown(&s.name, None)).collect()).unwrap_or_default();
    let (subscriptions, reason) = match (parsed, row) {
        (None, _) => (all_unknown(partitions.first()), Some(ProgressReason::BadMessageId)),
        (Some((at, p)), None) => {
            // No partition given and none holds the id: when every partition says the same why (all trimmed, as on a
            // 1-partition topic; all unread), that is the why, not a missing partition.
            let mut whys = partitions.iter().map(|row| not_held(row, at));
            let agreed = if partitioned && message.partition.or(p).is_none() { whys.next().flatten().filter(|why| whys.all(|w| w == Some(*why))) } else { None };
            (all_unknown(partitions.first()), agreed.or(Some(ProgressReason::PartitionUnknown)))
        }
        (Some((at, _)), Some(row)) => match not_held(row, at) {
            // Not this partition's entry (trimmed, a wrong partition, another topic's id, past its last entry), or cursors unread.
            Some(reason) => (all_unknown(Some(row)), Some(reason)),
            None => {
                let placed = row.subscriptions.iter().map(|sub| {
                    row.cursors
                        .as_ref()
                        .and_then(|cursors| cursors.iter().find(|c| c.subscription == sub.name))
                        .map_or_else(|| unknown(&sub.name, Some(ProgressReason::NoCursor)), |cursor| progress_of(cursor, at, sub, row.ledgers.as_deref(), row.last_confirmed_entry))
                });
                (placed.collect(), None)
            }
        },
    };
    MessageProgressDto {
        message_id: message_id.to_owned(),
        partition: if partitioned { index } else { None },
        position: parsed.map(|(at, _)| at),
        subscriptions,
        reason,
    }
}
